// Fair randomness. Pure JS; the only platform dependency is the standard
// `crypto.getRandomValues`, available in Node 20+ and in Workers.
//
// Every function that consumes randomness takes a `next` source: a function
// returning a uniform integer in [0, range). The default is the OS CSPRNG.
// Tests inject deterministic sources.

export const UINT32_RANGE = 2 ** 32;

const one = new Uint32Array(1);

/** One uniform 32-bit integer straight from the CSPRNG. */
export function cryptoNext() {
  crypto.getRandomValues(one);
  return one[0];
}

/**
 * A CSPRNG-backed source that refills a buffer in bulk. Same distribution as
 * `cryptoNext`, just faster for tests that need millions of values.
 */
export function bufferedCryptoSource(words = 1024) {
  const buf = new Uint32Array(words);
  let i = words;
  return function next() {
    if (i >= words) {
      crypto.getRandomValues(buf);
      i = 0;
    }
    return buf[i++];
  };
}

/**
 * Uniform integer in [0, n) by rejection sampling, with no modulo bias.
 *
 *   limit = floor(range / n) * n
 *   draw v until v < limit, then return v % n
 *
 * Every residue class in [0, limit) has exactly limit/n members, so each
 * index is equally likely. `range` is the size of the source's output space
 * (2^32 for the CSPRNG); it is a parameter so the algorithm can be checked
 * exhaustively on a tiny range in tests.
 */
export function randomIndex(n, next = cryptoNext, range = UINT32_RANGE) {
  if (!Number.isInteger(n) || n < 1 || n > range) {
    throw new RangeError(`randomIndex: n must be an integer in [1, ${range}], got ${n}`);
  }
  const limit = Math.floor(range / n) * n;
  // Rejection probability is below 1/2 for every n, so 1000 straight rejections
  // means the source is broken, not unlucky.
  for (let attempts = 0; attempts < 1000; attempts++) {
    const v = next();
    if (!Number.isInteger(v) || v < 0 || v >= range) {
      throw new RangeError(`randomIndex: source returned ${v}, outside [0, ${range})`);
    }
    if (v < limit) return v % n;
  }
  throw new Error('randomIndex: random source rejected 1000 values in a row');
}

/** Uniform float in [0, 1) with 32 bits of resolution. */
export function randomUnit(next = cryptoNext) {
  return next() / UINT32_RANGE;
}

/** Fisher-Yates shuffle using unbiased indices. Returns a new array. */
export function shuffle(items, next = cryptoNext) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1, next);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export const SPIN_MIN = 5;
export const SPIN_MAX = 8;
export const POINTER_MIN = 0.1;
export const POINTER_MAX = 0.9;

/**
 * Pick a winner index in [0, n) FIRST, then derive the animation parameters
 * from the same source: `u` (where in the winning slice the pointer lands,
 * in [0.1, 0.9)) and `spins` (whole extra turns, 5-8). The index is decided
 * by the first value drawn, before any animation parameter exists, so the
 * animation can never influence the pick.
 */
export function pickWinner(n, next = cryptoNext) {
  const index = randomIndex(n, next);
  const u = POINTER_MIN + (POINTER_MAX - POINTER_MIN) * randomUnit(next);
  const spins = SPIN_MIN + randomIndex(SPIN_MAX - SPIN_MIN + 1, next);
  return { index, u, spins };
}

/** Random URL-safe token (base64url, no padding) with `bytes` bytes of entropy. */
export function randomToken(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let bin = '';
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
