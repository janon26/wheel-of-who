// The Event Durable Object: one per event, the single source of truth.
//
// Thin adapter over src/core. Every handler follows the same shape:
//   1. await any async work (HMAC checks, reading the body)
//   2. then, with NO await in between: read state -> core transition -> write
//      SQLite (state + audit chain in one transaction) -> update memory
//   3. then broadcast and reschedule the alarm
// Because step 2 is synchronous, no other request can interleave with it, so
// "is this ID taken?", "is the list locked?" and "who won?" have no races.

import { DurableObject } from 'cloudflare:workers';
import {
  createEvent,
  draw,
  drawTiming,
  editEntry,
  hostView,
  isTokenValid,
  lock,
  nextAlarmAt,
  phoneView,
  publicView,
  purge,
  register,
  removeEntry,
  resolve,
  rotateHostLink,
  resolveRotateMs,
  rotateTokens,
  setDivisions,
  tokenTtlFor,
  unlock,
} from './core/state.js';
import { makeRecord, shortHash, verifyChain } from './core/chain.js';
import { MAX_BODY_BYTES } from './core/validate.js';
import { drawsCsv, peopleCsv } from './core/export.js';
import { randomToken } from './core/rng.js';
import * as store from './store.js';
import {
  deriveLinkToken,
  newDeviceId,
  secretIsUsable,
  signDevice,
  signTicket,
  verifyDevice,
  verifyLinkToken,
  verifyTicket,
} from './auth.js';
import {
  deviceCookieName,
  hostCookieName,
  json,
  originAllowed,
  safeErrorText,
  parseCookies,
  screenCookieName,
  serializeCookie,
  statusFor,
  ticketCookieName,
  BASE_HEADERS,
} from './http.js';
import { createLimiter } from './ratelimit.js';

const LINK_COOKIE_MAX_AGE = 12 * 60 * 60;
const DEVICE_COOKIE_MAX_AGE = 24 * 60 * 60;
const TICKET_COOKIE_MAX_AGE = 5 * 60;
const MAX_SOCKETS = 400;
const WS_MAX_MESSAGE = 256;
const PURGE_CONFIRMATION = 'DELETE';

const fail = (r) => {
  const { ok, ...rest } = r;
  return json({ ok: false, ...rest }, statusFor(r.error));
};

/** Read a request body, refusing anything over `limit` bytes without buffering it all. */
async function readLimited(request, limit = MAX_BODY_BYTES) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.length;
  }
  return new TextDecoder().decode(bytes);
}

/** Parse a JSON object body; an empty body is `{}`. Returns { ok, value } or { ok: false, response }. */
async function readJsonBody(request) {
  const text = await readLimited(request);
  if (text === null) return { ok: false, response: json({ ok: false, error: 'body_too_large' }, 413) };
  if (text.trim() === '') return { ok: true, value: {} };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, response: json({ ok: false, error: 'invalid_json' }, 400) };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, response: json({ ok: false, error: 'invalid_body' }, 400) };
  }
  return { ok: true, value };
}

export class EventDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // 2 minutes unless a test sets QR_ROTATE_MS (clamped to 5 s - 10 min); a scan stays valid for two rotations.
    this.rotateMs = resolveRotateMs(env.QR_ROTATE_MS);
    this.ttlMs = tokenTtlFor(this.rotateMs);
    this.loaded = false;
    this.purging = false;
    this.state = null; // core state, mirrored from SQLite
    this.head = null; // last audit record
    this.tokens = null; // { current, previous } QR tokens
    this.limits = {
      registerDevice: createLimiter({ windowMs: 60_000, max: 10 }), // strict, per device
      registerIp: createLimiter({ windowMs: 60_000, max: 300 }), // loose: the room shares one NAT
      scanIp: createLimiter({ windowMs: 60_000, max: 120 }),
      authFailIp: createLimiter({ windowMs: 60_000, max: 30 }),
    };
    this.socketLimits = new WeakMap();
  }

  // ------------------------------------------------------------ lifecycle

  /** Load from SQLite once. Reading an id that was never created writes nothing. */
  #ensure() {
    if (this.loaded) return true;
    if (!store.exists(this.sql)) return false;
    this.state = store.loadState(this.sql);
    this.head = store.lastAudit(this.sql);
    this.tokens = store.loadTokens(this.sql);
    this.loaded = true;
    return true;
  }

  /** RPC from the Worker's /new route. Creates the event and the first QR token. */
  async init({ eventId, name }) {
    if (this.#ensure()) return { ok: false, error: 'exists' };
    const now = Date.now();
    const created = createEvent({ id: eventId, name, now });
    if (!created.ok) return { ok: false, error: created.error };
    store.migrate(this.sql);
    this.state = null;
    this.head = null;
    this.tokens = null;
    this.#commit(created, now);
    this.#mintToken(now);
    await this.#reschedule(now);
    return { ok: true, epoch: created.state.epoch, name: created.state.name };
  }

  /**
   * Persist a successful core transition: state rows and audit records in one
   * transaction, then swap the in-memory copies. `extra` runs inside the same
   * transaction.
   */
  #commit(result, now, extra) {
    let prev = this.head;
    const records = [];
    for (const e of result.events) {
      prev = makeRecord(prev, { ts: now, type: e.type, payload: e.payload });
      records.push(prev);
    }
    this.ctx.storage.transactionSync(() => {
      store.saveState(this.sql, this.state, result.state);
      for (const r of records) store.appendAudit(this.sql, r);
      if (extra) extra();
    });
    this.state = result.state;
    this.head = prev;
    this.loaded = true;
  }

  #mintToken(now) {
    const next = rotateTokens(this.tokens, randomToken(16), now);
    this.ctx.storage.transactionSync(() => store.saveTokens(this.sql, next, this.ttlMs));
    this.tokens = next;
    const msg = JSON.stringify({ t: 'token', token: next.current.token, issuedAt: now, rotateMs: this.rotateMs, serverTime: now });
    for (const ws of this.#liveSockets('screen')) this.#send(ws, msg);
  }

  async #reschedule(now) {
    const at = nextAlarmAt(this.state, this.tokens, now, this.rotateMs);
    const current = await this.ctx.storage.getAlarm();
    if (at == null) {
      if (current != null) await this.ctx.storage.deleteAlarm();
    } else if (current !== at) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  /** One alarm does two jobs: rotate the QR token while registering, reveal the winner to phones after a spin. */
  async alarm() {
    if (this.purging || !this.#ensure()) return;
    const now = Date.now();
    if (this.state.phase === 'REGISTRATION') this.#mintToken(now);
    else if (this.state.phase === 'DRAWN') this.#broadcast(now); // phones now pass the reveal time
    await this.#reschedule(now);
  }

  // ------------------------------------------------------------ messaging

  /**
   * Host and screen sockets are tied to the link epoch they connected under.
   * After a rotation they are stale: they get no more data, whether or not the
   * runtime manages to deliver our close frame. Phones are not epoch-bound.
   */
  #isLive(att) {
    return !!att && (att.role === 'phone' || att.epoch === this.state.epoch);
  }

  /** Sockets with this tag that may still receive data. */
  #liveSockets(tag) {
    const out = [];
    for (const ws of this.ctx.getWebSockets(tag)) {
      if (this.#isLive(ws.deserializeAttachment())) out.push(ws);
      else this.#dropStale(ws);
    }
    return out;
  }

  #dropStale(ws) {
    try {
      ws.close(4001, 'link rotated');
    } catch {
      /* already closing */
    }
  }

  #send(ws, text) {
    try {
      ws.send(text);
    } catch {
      /* socket already gone */
    }
  }

  #snapshot(att, now) {
    const base = {
      t: 'snapshot',
      v: this.head?.seq ?? 0,
      serverTime: now,
      role: att.role,
      head: this.head ? shortHash(this.head.hash) : null,
    };
    if (att.role === 'host') return { ...base, view: hostView(this.state) };
    if (att.role === 'screen') {
      const live = this.state.phase === 'REGISTRATION' && this.tokens;
      return {
        ...base,
        view: publicView(this.state, { revealPending: true }),
        qr: live ? { token: this.tokens.current.token, issuedAt: this.tokens.current.issuedAt, rotateMs: this.rotateMs } : null,
      };
    }
    return { ...base, view: phoneView(this.state, { deviceId: att.deviceId, now }) };
  }

  #broadcast(now) {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att) continue;
      if (!this.#isLive(att)) this.#dropStale(ws);
      else this.#send(ws, JSON.stringify(this.#snapshot(att, now)));
    }
  }

  // ----------------------------------------------------------------- auth

  #cookies(request) {
    return parseCookies(request.headers.get('Cookie'));
  }

  async #hasLink(request, role) {
    const id = this.state.id;
    const name = role === 'host' ? hostCookieName(id) : screenCookieName(id);
    return verifyLinkToken(this.env.MASTER_SECRET, id, role, this.state.epoch, this.#cookies(request)[name]);
  }

  async #deviceOf(request) {
    const id = this.state.id;
    return verifyDevice(this.env.MASTER_SECRET, id, this.#cookies(request)[deviceCookieName(id)]);
  }

  /** @returns {Promise<{role: string, deviceId?: string}|null>} */
  async #authenticate(request, role) {
    if (role === 'host' || role === 'screen') return (await this.#hasLink(request, role)) ? { role } : null;
    if (role === 'phone') {
      const deviceId = await this.#deviceOf(request);
      return deviceId ? { role, deviceId } : null;
    }
    return null;
  }

  #unauthorized(ip) {
    const l = this.limits.authFailIp.hit(ip, Date.now());
    return l.ok
      ? json({ ok: false, error: 'unauthorized' }, 401)
      : json({ ok: false, error: 'rate_limited' }, 429, { 'Retry-After': String(Math.ceil(l.retryAfterMs / 1000)) });
  }

  #rateLimited(l) {
    return json({ ok: false, error: 'rate_limited' }, 429, { 'Retry-After': String(Math.max(1, Math.ceil(l.retryAfterMs / 1000))) });
  }

  // -------------------------------------------------------------- routing

  async fetch(request) {
    try {
      return await this.#route(request);
    } catch (err) {
      // Never log request bodies or entrant data, only the error kind.
      console.error('event-do error:', safeErrorText(err));
      return json({ ok: false, error: 'internal' }, 500);
    }
  }

  async #route(request) {
    if (this.purging) return json({ ok: false, error: 'busy' }, 503);
    if (!this.#ensure()) return json({ ok: false, error: 'no_such_event' }, 404);
    if (!secretIsUsable(this.env.MASTER_SECRET)) return json({ ok: false, error: 'not_configured' }, 500);

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
    const now = Date.now();
    let m;

    if ((m = path.match(/^\/([hs])\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/))) {
      if (request.method !== 'GET' || m[2] !== this.state.id) return json({ ok: false, error: 'not_found' }, 404);
      return this.#linkExchange(m[1] === 'h' ? 'host' : 'screen', m[3], url, ip);
    }
    if ((m = path.match(/^\/j\/([A-Za-z0-9_-]+)$/))) {
      if (request.method !== 'GET' || m[1] !== this.state.id) return json({ ok: false, error: 'not_found' }, 404);
      return this.#scan(request, url, ip, now);
    }
    if ((m = path.match(/^\/api\/([A-Za-z0-9_-]+)\/(.+)$/))) {
      if (m[1] !== this.state.id) return json({ ok: false, error: 'not_found' }, 404);
      return this.#api(request, url, m[2], ip, now);
    }
    return json({ ok: false, error: 'not_found' }, 404);
  }

  /** /h/<id>/<token> and /s/<id>/<token>: swap the secret link for an HttpOnly cookie and strip it from the URL. */
  async #linkExchange(role, token, url, ip) {
    const id = this.state.id;
    if (!(await verifyLinkToken(this.env.MASTER_SECRET, id, role, this.state.epoch, token))) {
      const l = this.limits.authFailIp.hit(ip, Date.now());
      return l.ok ? json({ ok: false, error: 'not_found' }, 404) : this.#rateLimited(l);
    }
    const name = role === 'host' ? hostCookieName(id) : screenCookieName(id);
    const cookie = serializeCookie(name, token, {
      maxAge: LINK_COOKIE_MAX_AGE,
      sameSite: 'Strict',
      secure: url.protocol === 'https:',
    });
    return new Response(null, {
      status: 302,
      headers: { ...BASE_HEADERS, Location: `/${role === 'host' ? 'h' : 's'}/${id}`, 'Set-Cookie': cookie },
    });
  }

  /** /j/<id>?t=<qr token>: a fresh QR token buys a device cookie and a 5-minute ticket. */
  async #scan(request, url, ip, now) {
    const id = this.state.id;
    const to = (query = '') => new Response(null, { status: 302, headers: { ...BASE_HEADERS, Location: `/j/${id}${query}` } });
    const l = this.limits.scanIp.hit(ip, now);
    if (!l.ok) return this.#rateLimited(l);
    if (this.state.phase !== 'REGISTRATION') return to('?e=closed');
    if (!isTokenValid(this.tokens, url.searchParams.get('t'), now, this.ttlMs)) return to('?e=expired');

    const secure = url.protocol === 'https:';
    const secret = this.env.MASTER_SECRET;
    const deviceId = (await this.#deviceOf(request)) ?? newDeviceId();
    const deviceCookie = serializeCookie(deviceCookieName(id), await signDevice(secret, id, deviceId), {
      maxAge: DEVICE_COOKIE_MAX_AGE,
      secure,
    });
    const ticketCookie = serializeCookie(ticketCookieName(id), await signTicket(secret, id, deviceId, now), {
      maxAge: TICKET_COOKIE_MAX_AGE,
      secure,
    });
    const headers = new Headers({ ...BASE_HEADERS, Location: `/j/${id}` });
    headers.append('Set-Cookie', deviceCookie);
    headers.append('Set-Cookie', ticketCookie);
    return new Response(null, { status: 302, headers });
  }

  async #api(request, url, sub, ip, now) {
    const method = request.method;
    if (method === 'POST' && !originAllowed(request, url)) return json({ ok: false, error: 'bad_origin' }, 403);

    if (sub === 'ws' && method === 'GET') return this.#ws(request, url, ip);
    if (sub === 'state' && method === 'GET') {
      const att = await this.#authenticate(request, url.searchParams.get('role'));
      return att ? json(this.#snapshot(att, Date.now())) : this.#unauthorized(ip);
    }
    if (sub === 'me' && method === 'GET') return this.#me(request, ip);
    if (sub === 'register' && method === 'POST') return this.#register(request, ip);
    if (sub === 'edit' && method === 'POST') return this.#edit(request, ip);
    if (sub === 'audit' && method === 'GET') return this.#audit(request, ip);
    if (sub.startsWith('host/')) return this.#host(request, sub.slice(5), ip);
    return json({ ok: false, error: 'not_found' }, 404);
  }

  // ------------------------------------------------------------ websocket

  async #ws(request, url, ip) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return json({ ok: false, error: 'expected_websocket' }, 426);
    }
    if (!originAllowed(request, url)) return json({ ok: false, error: 'bad_origin' }, 403);
    const att = await this.#authenticate(request, url.searchParams.get('role'));
    if (!att) return this.#unauthorized(ip);
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) return json({ ok: false, error: 'too_many_connections' }, 503);

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [att.role]);
    server.serializeAttachment({ ...att, epoch: this.state.epoch });
    this.#send(server, JSON.stringify(this.#snapshot(att, Date.now())));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Clients send only {t:'ping', c} (clock sync) and {t:'snapshot'} (resync). Everything else is ignored. */
  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > WS_MAX_MESSAGE) {
      ws.close(1009, 'message too large');
      return;
    }
    const now = Date.now();
    let limiter = this.socketLimits.get(ws);
    if (!limiter) this.socketLimits.set(ws, (limiter = createLimiter({ windowMs: 60_000, max: 60 })));
    if (!limiter.hit('m', now).ok) {
      ws.close(1008, 'rate limit');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (msg?.t === 'ping') {
      this.#send(ws, JSON.stringify({ t: 'pong', c: typeof msg.c === 'number' ? msg.c : null, s: now }));
    } else if (msg?.t === 'snapshot' && this.#ensure() && !this.purging) {
      const att = ws.deserializeAttachment();
      if (!att) return;
      if (!this.#isLive(att)) this.#dropStale(ws);
      else this.#send(ws, JSON.stringify(this.#snapshot(att, now)));
    }
  }

  async webSocketClose(ws, code) {
    const ok = Number.isInteger(code) && code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code);
    try {
      ws.close(ok ? code : 1000, 'closing');
    } catch {
      /* already closed */
    }
  }

  async webSocketError() {}

  // ---------------------------------------------------------- phone routes

  async #me(request, ip) {
    const deviceId = await this.#deviceOf(request);
    if (!deviceId) return this.#unauthorized(ip);
    const e = this.state.entries.find((x) => x.status !== 'removed' && x.deviceId === deviceId);
    return json({
      ok: true,
      banned: this.state.bannedDevices.includes(deviceId),
      // A device may read back its own entry, including its own ID, for the edit form.
      entry: e ? { id: e.id, name: e.name, label: e.label, division: e.division, empId: e.empId, status: e.status } : null,
    });
  }

  async #register(request, ip) {
    const now = Date.now();
    const lip = this.limits.registerIp.hit(ip, now);
    if (!lip.ok) return this.#rateLimited(lip);
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const ticket = await verifyTicket(
      this.env.MASTER_SECRET,
      this.state.id,
      this.#cookies(request)[ticketCookieName(this.state.id)],
      now,
    );
    if (!ticket) return json({ ok: false, error: 'ticket_required' }, 401);
    const ld = this.limits.registerDevice.hit(ticket.deviceId, now);
    if (!ld.ok) return this.#rateLimited(ld);

    // Synchronous from here: read state, transition, persist.
    const r = register(
      this.state,
      { name: body.value.name, empId: body.value.empId, division: body.value.division, deviceId: ticket.deviceId },
      { now, entryId: crypto.randomUUID() },
    );
    if (!r.ok) return fail(r);
    this.#commit(r, now);
    this.#broadcast(now);
    const e = r.state.entries.find((x) => x.id === r.entryId);
    return json({ ok: true, entry: { id: e.id, name: e.name, label: e.label, division: e.division } }, 201);
  }

  async #edit(request, ip) {
    const now = Date.now();
    const lip = this.limits.registerIp.hit(ip, now);
    if (!lip.ok) return this.#rateLimited(lip);
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const deviceId = await this.#deviceOf(request);
    if (!deviceId) return this.#unauthorized(ip);
    const ld = this.limits.registerDevice.hit(deviceId, now);
    if (!ld.ok) return this.#rateLimited(ld);

    const r = editEntry(
      this.state,
      { name: body.value.name, empId: body.value.empId, division: body.value.division, deviceId },
      { now },
    );
    if (!r.ok) return fail(r);
    if (r.events.length > 0) {
      this.#commit(r, now);
      this.#broadcast(now);
    }
    const e = r.state.entries.find((x) => x.id === r.entryId);
    return json({ ok: true, entry: { id: e.id, name: e.name, label: e.label, division: e.division } });
  }

  // ------------------------------------------------------- audit and host

  async #audit(request, ip) {
    if (!(await this.#hasLink(request, 'host')) && !(await this.#hasLink(request, 'screen'))) return this.#unauthorized(ip);
    const records = store.loadAudit(this.sql);
    return json({ ok: true, records, chain: verifyChain(records), head: this.head ? shortHash(this.head.hash) : null });
  }

  async #host(request, cmd, ip) {
    if (!(await this.#hasLink(request, 'host'))) return this.#unauthorized(ip);

    if (cmd === 'export' && request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      const format = params.get('format') ?? 'json';
      if (format === 'csv') {
        // A spreadsheet of the people, or of the draws. Employee IDs are written so leading zeros survive,
        // and every untrusted text cell is made safe against formula injection (see core/export.js).
        const sheet = params.get('sheet') ?? 'people';
        if (sheet !== 'people' && sheet !== 'draws') return json({ ok: false, error: 'bad_sheet' }, 400);
        const view = hostView(this.state);
        const csv = sheet === 'people' ? peopleCsv(view) : drawsCsv(view);
        return new Response(csv, {
          headers: {
            ...BASE_HEADERS,
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="wheel-of-who-${this.state.id}-${sheet}.csv"`,
          },
        });
      }
      if (format !== 'json') return json({ ok: false, error: 'bad_format' }, 400);
      const records = store.loadAudit(this.sql);
      const body = { exportedAt: Date.now(), event: hostView(this.state), audit: records, chain: verifyChain(records) };
      return json(body, 200, { 'Content-Disposition': `attachment; filename="wheel-of-who-${this.state.id}.json"` });
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'not_found' }, 404);

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const b = body.value;
    const now = Date.now();

    // Everything below up to the commit is synchronous.
    switch (cmd) {
      case 'lock': {
        const r = lock(this.state, { now });
        if (!r.ok) return fail(r);
        this.#commit(r, now, () => store.saveTokens(this.sql, null)); // QR tokens die with registration
        this.tokens = null;
        return this.#done(now, { v: this.head.seq, listHash: r.state.listHash });
      }
      case 'unlock': {
        const r = unlock(this.state, { now });
        if (!r.ok) return fail(r);
        this.#commit(r, now);
        this.#mintToken(now);
        return this.#done(now, { v: this.head.seq });
      }
      case 'spin': {
        const r = draw(this.state, { now });
        if (!r.ok) return fail(r);
        this.#commit(r, now);
        const d = r.draw;
        const msg = JSON.stringify({
          t: 'draw_start',
          n: d.n,
          winnerSlot: d.winnerIndex,
          poolSize: d.poolSize,
          u: d.params.u,
          spins: d.params.spins,
          durationMs: d.params.durationMs,
          startAt: drawTiming(d).startAt,
          serverTime: now,
        });
        for (const tag of ['screen', 'host']) for (const ws of this.#liveSockets(tag)) this.#send(ws, msg);
        return this.#done(now, { v: this.head.seq, draw: { ...d, ...drawTiming(d) } });
      }
      case 'resolve': {
        const r = resolve(this.state, { resolution: b.resolution, reason: b.reason }, { now });
        if (!r.ok) return fail(r);
        this.#commit(r, now);
        return this.#done(now, { v: this.head.seq, phase: r.state.phase });
      }
      case 'remove': {
        const r = removeEntry(
          this.state,
          { entryId: b.entryId, reason: b.reason, ban: b.ban === undefined ? true : b.ban === true },
          { now },
        );
        if (!r.ok) return fail(r);
        this.#commit(r, now);
        return this.#done(now, { v: this.head.seq });
      }
      case 'divisions': {
        const r = setDivisions(this.state, b.divisions, { now });
        if (!r.ok) return fail(r);
        this.#commit(r, now);
        return this.#done(now, { v: this.head.seq, divisions: r.state.divisions });
      }
      case 'rotate-link':
        return this.#rotateLink(request, now);
      case 'purge':
        if (b.confirm !== PURGE_CONFIRMATION) return json({ ok: false, error: 'confirmation_required' }, 400);
        return this.#purge(now);
      default:
        return json({ ok: false, error: 'not_found' }, 404);
    }
  }

  async #done(now, extra) {
    this.#broadcast(now);
    await this.#reschedule(now);
    return json({ ok: true, ...extra });
  }

  /** New epoch: the old host and projector links die. Phones stay connected. The response carries the new links. */
  async #rotateLink(request, now) {
    const r = rotateHostLink(this.state, { now });
    if (!r.ok) return fail(r);
    this.#commit(r, now);
    for (const tag of ['host', 'screen']) this.#liveSockets(tag); // closes every socket from the old epoch
    const id = this.state.id;
    const secret = this.env.MASTER_SECRET;
    const [hostToken, screenToken] = await Promise.all([
      deriveLinkToken(secret, id, 'host', this.state.epoch),
      deriveLinkToken(secret, id, 'screen', this.state.epoch),
    ]);
    const cookie = serializeCookie(hostCookieName(id), hostToken, {
      maxAge: LINK_COOKIE_MAX_AGE,
      sameSite: 'Strict',
      secure: new URL(request.url).protocol === 'https:',
    });
    return json(
      { ok: true, epoch: this.state.epoch, hostPath: `/h/${id}/${hostToken}`, screenPath: `/s/${id}/${screenToken}` },
      200,
      { 'Set-Cookie': cookie },
    );
  }

  /** Export is a separate, earlier step. This removes every name, ID and log entry, then leaves a bare tombstone. */
  async #purge(now) {
    const r = purge(this.state, { now });
    if (!r.ok) return fail(r);
    this.purging = true;
    try {
      for (const ws of this.ctx.getWebSockets()) {
        this.#send(ws, JSON.stringify({ t: 'purged' }));
        try {
          ws.close(1000, 'purged');
        } catch {
          /* already closed */
        }
      }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      store.migrate(this.sql);
      const rec = makeRecord(null, { ts: now, type: 'purged', payload: r.events[0].payload });
      this.ctx.storage.transactionSync(() => {
        store.saveState(this.sql, null, r.state);
        store.appendAudit(this.sql, rec);
      });
      this.state = r.state;
      this.head = rec;
      this.tokens = null;
    } finally {
      this.purging = false;
    }
    return json({ ok: true, purged: r.events[0].payload });
  }
}
