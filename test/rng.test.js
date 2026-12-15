import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  UINT32_RANGE,
  bufferedCryptoSource,
  cryptoNext,
  pickWinner,
  randomIndex,
  randomToken,
  randomUnit,
  shuffle,
} from '../src/core/rng.js';

/** Source that replays a fixed list, then throws if over-consumed. */
function seq(values) {
  let i = 0;
  const next = () => {
    if (i >= values.length) throw new Error('stub source exhausted');
    return values[i++];
  };
  next.used = () => i;
  return next;
}

/** Pearson chi-square statistic against a uniform expectation. */
function chiSquare(counts) {
  const total = counts.reduce((a, b) => a + b, 0);
  const expected = total / counts.length;
  return counts.reduce((sum, c) => sum + (c - expected) ** 2 / expected, 0);
}

describe('rejection sampling', () => {
  test('is exactly unbiased: exhaustive check over an 8-bit source (range 256)', () => {
    // For every n, feed every possible source value once. Accepted values must
    // land on each index exactly floor(256/n) times. A plain `v % n` would give
    // the first (256 mod n) indices one extra hit.
    for (let n = 1; n <= 256; n++) {
      const counts = new Array(n).fill(0);
      let rejected = 0;
      for (let v = 0; v < 256; v++) {
        const limit = Math.floor(256 / n) * n;
        if (v >= limit) {
          // randomIndex must reject this value and take the next one; give it 0.
          const r = randomIndex(n, seq([v, 0]), 256);
          assert.equal(r, 0);
          rejected++;
        } else {
          counts[randomIndex(n, seq([v]), 256)]++;
        }
      }
      const per = Math.floor(256 / n);
      assert.ok(counts.every((c) => c === per), `n=${n}: counts not uniform: ${counts}`);
      assert.equal(rejected, 256 - per * n);
    }
  });

  test('the exhaustive test has teeth: naive modulo is biased on the same range', () => {
    const n = 7;
    const counts = new Array(n).fill(0);
    for (let v = 0; v < 256; v++) counts[v % n]++;
    assert.ok(!counts.every((c) => c === counts[0]));
  });

  test('values at or above the limit are discarded and the next value is used', () => {
    // n=3: limit = floor(2^32/3)*3 = 4294967295, so 2^32-1 must be rejected.
    assert.equal(randomIndex(3, seq([4294967295, 5])), 2); // 5 % 3
    const s = seq([4294967295, 4294967295, 7]);
    assert.equal(randomIndex(3, s), 1); // 7 % 3
    assert.equal(s.used(), 3);
  });

  test('values just under the limit are accepted', () => {
    assert.equal(randomIndex(3, seq([4294967294])), 4294967294 % 3);
  });

  test('n = 1 always returns 0; n = 2^32 never rejects', () => {
    assert.equal(randomIndex(1, seq([123456])), 0);
    assert.equal(randomIndex(UINT32_RANGE, seq([4294967295])), 4294967295);
  });

  test('result is always within [0, n)', () => {
    const next = bufferedCryptoSource();
    for (const n of [1, 2, 3, 7, 50, 100, 300, 1000, 65537, 2 ** 31 + 1]) {
      for (let i = 0; i < 2000; i++) {
        const r = randomIndex(n, next);
        assert.ok(Number.isInteger(r) && r >= 0 && r < n, `n=${n} gave ${r}`);
      }
    }
  });

  test('rejects invalid n', () => {
    for (const n of [0, -1, 1.5, NaN, Infinity, UINT32_RANGE + 1, '7', null, undefined]) {
      assert.throws(() => randomIndex(n, seq([0])), RangeError, `n=${n}`);
    }
  });

  test('rejects a broken source rather than looping forever or returning garbage', () => {
    assert.throws(() => randomIndex(7, () => -1), RangeError);
    assert.throws(() => randomIndex(7, () => 1.5), RangeError);
    assert.throws(() => randomIndex(7, () => UINT32_RANGE), RangeError);
    assert.throws(() => randomIndex(3, () => 4294967295), /rejected 1000 values/);
  });
});

describe('uniformity over 1,000,000 CSPRNG draws', () => {
  // Chi-square critical values at p ~ 1e-6, so a correct generator essentially
  // never fails here: df=6 -> 40, df=49 -> 110.
  test('n = 7', () => {
    const next = bufferedCryptoSource();
    const counts = new Array(7).fill(0);
    for (let i = 0; i < 1_000_000; i++) counts[randomIndex(7, next)]++;
    const x2 = chiSquare(counts);
    assert.ok(x2 < 40, `chi-square ${x2.toFixed(2)} (df=6) too high; counts=${counts}`);
  });

  test('n = 50', () => {
    const next = bufferedCryptoSource();
    const counts = new Array(50).fill(0);
    for (let i = 0; i < 1_000_000; i++) counts[randomIndex(50, next)]++;
    const x2 = chiSquare(counts);
    assert.ok(x2 < 110, `chi-square ${x2.toFixed(2)} (df=49) too high`);
  });

  test('the unbuffered production source (cryptoNext) is also uniform', () => {
    const counts = new Array(7).fill(0);
    for (let i = 0; i < 100_000; i++) counts[randomIndex(7, cryptoNext)]++;
    assert.ok(chiSquare(counts) < 40);
  });
});

describe('shuffle', () => {
  test('returns a permutation and does not touch the input', () => {
    const input = Array.from({ length: 50 }, (_, i) => i);
    const copy = [...input];
    const out = shuffle(input, bufferedCryptoSource());
    assert.deepEqual(input, copy);
    assert.deepEqual([...out].sort((a, b) => a - b), copy);
  });

  test('handles empty and single-element arrays without consuming randomness', () => {
    assert.deepEqual(shuffle([], seq([])), []);
    assert.deepEqual(shuffle(['a'], seq([])), ['a']);
  });

  test('is deterministic for a fixed source', () => {
    // i=3, j=0: [d,b,c,a]   i=2, j=1: [d,c,b,a]   i=1, j=1: no-op
    assert.deepEqual(shuffle(['a', 'b', 'c', 'd'], seq([0, 1, 1])), ['d', 'c', 'b', 'a']);
  });

  test('all 6 orderings of 3 items are equally likely (120,000 shuffles)', () => {
    const next = bufferedCryptoSource();
    const tally = new Map();
    for (let i = 0; i < 120_000; i++) {
      const key = shuffle([1, 2, 3], next).join('');
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    assert.equal(tally.size, 6);
    // df=5, p ~ 1e-6 -> about 37
    assert.ok(chiSquare([...tally.values()]) < 37);
  });
});

describe('pickWinner', () => {
  test('the pick comes from the FIRST value drawn; animation values come after and cannot change it', () => {
    // First value 3 -> index 3 (n=5). Whatever follows, the index stays 3.
    for (const rest of [[0, 0], [4294967295, 3], [123, 2]]) {
      const r = pickWinner(5, seq([3, ...rest]));
      assert.equal(r.index, 3);
    }
  });

  test('animation params stay in range: u in [0.1, 0.9], spins an integer 5-8', () => {
    const next = bufferedCryptoSource();
    const seen = new Set();
    for (let i = 0; i < 20_000; i++) {
      const { index, u, spins } = pickWinner(50, next);
      assert.ok(index >= 0 && index < 50);
      assert.ok(u >= 0.1 && u <= 0.9, `u=${u}`);
      assert.ok(Number.isInteger(spins) && spins >= 5 && spins <= 8, `spins=${spins}`);
      seen.add(spins);
    }
    assert.deepEqual([...seen].sort(), [5, 6, 7, 8]);
  });

  test('extreme source values map to the ends of the ranges', () => {
    assert.equal(pickWinner(2, seq([0, 0, 0])).u, 0.1);
    assert.equal(pickWinner(2, seq([0, 0, 0])).spins, 5);
    const hi = pickWinner(2, seq([0, 4294967295, 3]));
    assert.ok(hi.u < 0.9 && hi.u > 0.8999999);
    assert.equal(hi.spins, 8);
  });

  test('randomUnit is in [0, 1)', () => {
    assert.equal(randomUnit(seq([0])), 0);
    assert.ok(randomUnit(seq([4294967295])) < 1);
  });
});

describe('randomToken', () => {
  test('is URL-safe, the right length, and unique', () => {
    const seen = new Set();
    for (let i = 0; i < 1000; i++) {
      const t = randomToken();
      assert.match(t, /^[A-Za-z0-9_-]{22}$/); // 16 bytes -> 22 base64url chars
      seen.add(t);
    }
    assert.equal(seen.size, 1000);
  });

  test('length follows the byte count', () => {
    assert.equal(randomToken(32).length, 43);
  });
});
