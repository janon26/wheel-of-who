// Fixed-window rate limiter kept in memory inside the Durable Object.
// If the object is evicted the counters reset; that is acceptable here because
// the hard caps (300 entries, one entry per ID and per device) live in the state.

export function createLimiter({ windowMs, max, maxKeys = 2000 }) {
  /** @type {Map<string, {start: number, count: number}>} */
  const buckets = new Map();

  function prune(now) {
    for (const [k, b] of buckets) if (now - b.start >= windowMs) buckets.delete(k);
  }

  return {
    /** Record one hit. Returns { ok, retryAfterMs }. */
    hit(key, now) {
      if (buckets.size >= maxKeys) prune(now);
      // Still full after pruning: refuse new keys rather than grow without bound.
      if (buckets.size >= maxKeys && !buckets.has(key)) return { ok: false, retryAfterMs: windowMs };
      let b = buckets.get(key);
      if (!b || now - b.start >= windowMs) {
        b = { start: now, count: 0 };
        buckets.set(key, b);
      }
      b.count++;
      return b.count <= max ? { ok: true, retryAfterMs: 0 } : { ok: false, retryAfterMs: b.start + windowMs - now };
    },
    /** Is this key still under its limit? Does not count a hit (used to count only failures). */
    peek(key, now) {
      const b = buckets.get(key);
      if (!b || now - b.start >= windowMs || b.count < max) return { ok: true, retryAfterMs: 0 };
      return { ok: false, retryAfterMs: b.start + windowMs - now };
    },
    size: () => buckets.size,
  };
}
