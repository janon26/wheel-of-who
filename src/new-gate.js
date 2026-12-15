// A tiny Durable Object that slows down guessing of the create key at /new.
//
// /new is the one unauthenticated route that can create anything. The create
// key is long and random, so guessing is hopeless anyway; this makes it
// slower still, and stops a script from hammering the route. It counts FAILED
// attempts only (a correct key never counts), per visitor address and over
// the whole deployment, in memory. If the object is evicted the counts reset,
// which is fine for a rate limit. Trade-off, accepted: someone who fails 50
// times can lock the deployer out of /new for ten minutes. Events that already
// exist are not affected.

import { DurableObject } from 'cloudflare:workers';
import { createLimiter } from './ratelimit.js';

export const NEW_FAIL_WINDOW_MS = 10 * 60_000;
export const NEW_FAIL_MAX_PER_IP = 10;
export const NEW_FAIL_MAX_TOTAL = 50;

export class NewGateDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.perIp = createLimiter({ windowMs: NEW_FAIL_WINDOW_MS, max: NEW_FAIL_MAX_PER_IP });
    this.total = createLimiter({ windowMs: NEW_FAIL_WINDOW_MS, max: NEW_FAIL_MAX_TOTAL });
  }

  /** May this visitor try a key now? */
  async check(ip) {
    const now = Date.now();
    const a = this.perIp.peek(ip, now);
    const b = this.total.peek('all', now);
    return a.ok && b.ok ? { ok: true, retryAfterMs: 0 } : { ok: false, retryAfterMs: Math.max(a.retryAfterMs, b.retryAfterMs) };
  }

  /** A wrong key was tried. */
  async recordFailure(ip) {
    const now = Date.now();
    this.perIp.hit(ip, now);
    this.total.hit('all', now);
  }
}
