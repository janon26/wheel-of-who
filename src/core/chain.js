// Hash-chained audit log and list/pool hashes. Pure JS.
//
// SHA-256 is implemented here, synchronously, instead of using
// crypto.subtle.digest. Reason: the Durable Object must read state, decide,
// and write state with no `await` in between, so no other request can
// interleave. WebCrypto is async-only. The implementation is checked against
// the NIST vectors and against node:crypto in the tests.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

/** SHA-256 of a byte array, returned as lowercase hex. */
export function sha256HexBytes(bytes) {
  const len = bytes.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(len / 0x20000000), false); // high word of bit length
  view.setUint32(padded.length - 4, (len << 3) >>> 0, false); // low word of bit length

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e;
      e = (d + t1) >>> 0;
      d = c; c = b; b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, '0')).join('');
}

/** SHA-256 of a string (UTF-8), lowercase hex. */
export function sha256Hex(text) {
  return sha256HexBytes(new TextEncoder().encode(text));
}

/**
 * Deterministic JSON: object keys sorted, no whitespace. Anything JSON cannot
 * represent exactly (undefined, functions, NaN, Infinity, Dates, class
 * instances) throws, so two different values can never share a canonical form.
 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError('canonicalJson: only plain objects are allowed');
      }
      const keys = Object.keys(value).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

export const GENESIS_HASH = '0'.repeat(64);

/** Every event type the log accepts. Anything else is a bug and is refused. */
export const EVENT_TYPES = Object.freeze([
  'event_created',
  'registered',
  'edited',
  'removed',
  'device_banned',
  'divisions_changed',
  'locked',
  'unlocked',
  'draw',
  'resolved',
  'host_link_rotated',
  'purged',
]);

// Employee IDs must never reach the audit log (it is public). Refuse payloads
// that carry one under any of the usual key spellings.
const FORBIDDEN_KEY = /^(emp_?id|employee_?id|empid)$/i;

function assertNoEmployeeId(value, path = 'payload') {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoEmployeeId(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(k)) throw new Error(`audit payload must not contain an Employee ID (${path}.${k})`);
    assertNoEmployeeId(v, `${path}.${k}`);
  }
}

/** hash = SHA-256(prev_hash || canonical_json({seq, ts, type, payload})) */
function hashRecord(prevHash, seq, ts, type, payload) {
  return sha256Hex(prevHash + canonicalJson({ seq, ts, type, payload }));
}

/**
 * Build the next log record. `prev` is the last record, or null for the first.
 * Returns a new plain object; the caller stores it.
 */
export function makeRecord(prev, { ts, type, payload }) {
  if (!EVENT_TYPES.includes(type)) throw new Error(`unknown audit event type: ${type}`);
  if (!Number.isInteger(ts) || ts < 0) throw new TypeError('audit ts must be a non-negative integer (ms)');
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('audit payload must be an object');
  }
  assertNoEmployeeId(payload);
  const seq = prev ? prev.seq + 1 : 1;
  const prev_hash = prev ? prev.hash : GENESIS_HASH;
  return { seq, ts, type, payload, prev_hash, hash: hashRecord(prev_hash, seq, ts, type, payload) };
}

/**
 * Verify a whole log from the first record. Detects an edited field, a
 * deleted/inserted/reordered record, and (when `expectedHead` is given,
 * e.g. the short hash shown on the projector) a truncated tail.
 *
 * @returns {{ok: true, length: number, head: string} | {ok: false, at: number, reason: string}}
 */
export function verifyChain(records, { expectedHead } = {}) {
  let prevHash = GENESIS_HASH;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r || typeof r !== 'object') return { ok: false, at: i, reason: 'malformed' };
    if (r.seq !== i + 1) return { ok: false, at: i, reason: 'bad_seq' };
    if (r.prev_hash !== prevHash) return { ok: false, at: i, reason: 'bad_prev_hash' };
    let expected;
    try {
      expected = hashRecord(r.prev_hash, r.seq, r.ts, r.type, r.payload);
    } catch {
      return { ok: false, at: i, reason: 'malformed' };
    }
    if (r.hash !== expected) return { ok: false, at: i, reason: 'bad_hash' };
    prevHash = r.hash;
  }
  if (expectedHead !== undefined && !prevHash.startsWith(expectedHead)) {
    return { ok: false, at: records.length, reason: 'head_mismatch' };
  }
  return { ok: true, length: records.length, head: prevHash };
}

/** Short form shown in the projector footer. */
export function shortHash(hash, len = 8) {
  return hash.slice(0, len);
}

/**
 * Hash of the locked list, in wheel order. Covers (entry_id, name, label,
 * division), i.e. what the room sees, and nothing else. Employee IDs are excluded on purpose: 8-digit IDs could be brute-forced
 * from a published hash.
 */
export function listHash(entries) {
  const rows = entries.map((e) => [e.id, e.name, e.label, e.division]);
  return sha256Hex(`wheel-of-who:list:v1:${canonicalJson(rows)}`);
}

/** Hash of the pool a draw was made from (entry ids in wheel order). */
export function poolHash(entryIds) {
  return sha256Hex(`wheel-of-who:pool:v1:${canonicalJson(entryIds)}`);
}
