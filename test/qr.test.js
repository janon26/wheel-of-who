import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import QRCode from 'qrcode';
import {
  EC_LEVEL,
  MAX_VERSION,
  capacityBytes,
  drawCanvas,
  encode,
  formatBits,
  penaltyRules,
  penaltyScore,
  reedSolomon,
  toSvgElement,
  toSvgPath,
  totalCodewords,
  versionBits,
} from '../public/qr.js';

// ------------------------------------------------------------------ helpers

/** Small deterministic PRNG so failures are reproducible. */
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
const randomFrom = (rnd, alphabet, n) => Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');

/** What a phone camera sees: dark modules on white, with a quiet zone, `scale` pixels per module. */
function raster(qr, { scale = 4, border = 4 } = {}) {
  const n = qr.size + 2 * border;
  const w = n * scale;
  const data = new Uint8ClampedArray(w * w * 4).fill(255);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y][x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const i = (((y + border) * scale + dy) * w + (x + border) * scale + dx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }
  }
  return { data, width: w, height: w };
}

/** Decode with the independent decoder; returns the raw bytes it found, or null. */
function decodeBytes(qr, opts) {
  const { data, width, height } = raster(qr, opts);
  const found = jsQR(data, width, height, { inversionAttempts: 'dontInvert' });
  return found ? Uint8Array.from(found.binaryData) : null;
}

const utf8 = (s) => new TextEncoder().encode(s);

function assertDecodes(qr, text, label = '') {
  const got = decodeBytes(qr);
  assert.ok(got, `jsQR could not read the symbol ${label}`);
  assert.deepEqual([...got], [...utf8(text)], `decoded bytes differ ${label}`);
}

/** A realistic joining URL: https://<host>/j/<12-char id>?t=<22-char token>. */
function sampleUrl(rnd) {
  const hosts = [
    'wheel-of-who.example.workers.dev',
    'wheel.pharmacy.example.org',
    'w.example.com',
    'wheel-of-who.some-long-account-name.workers.dev',
    'localhost:8787',
    'events.hospital-pharmacy-department.example.org',
  ];
  const host = hosts[Math.floor(rnd() * hosts.length)];
  const scheme = host.startsWith('localhost') ? 'http' : 'https';
  return `${scheme}://${host}/j/${randomFrom(rnd, B64URL, 12)}?t=${randomFrom(rnd, B64URL, 22)}`;
}

// ------------------------------------------------------------ standard values

describe('standard constants', () => {
  test('total codewords per version (ISO 18004 table, level M)', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(totalCodewords), [26, 44, 70, 100, 134, 172, 196, 242, 292, 346]);
  });

  test('byte-mode capacity per version at level M', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(capacityBytes), [14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);
  });

  test('Reed-Solomon matches the published 1-M worked example', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    assert.deepEqual(reedSolomon(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  test('Reed-Solomon: zeros give zeros, and the output is always the requested length', () => {
    assert.deepEqual(reedSolomon(new Array(20).fill(0), 16), new Array(16).fill(0));
    for (const n of [7, 10, 16, 18, 22, 24, 26]) assert.equal(reedSolomon([1, 2, 3], n).length, n);
    // (Every block structure is checked in full by the module-for-module reference comparison below.)
  });

  test('format information strings for level M, masks 0-7', () => {
    const expected = [
      '101010000010010',
      '101000100100101',
      '101111001111100',
      '101101101001011',
      '100010111111001',
      '100000011001110',
      '100111110010111',
      '100101010100000',
    ];
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map((m) => formatBits(m).toString(2).padStart(15, '0')), expected);
  });

  test('version information for versions 7-10', () => {
    assert.deepEqual([7, 8, 9, 10].map(versionBits), [0x07c94, 0x085bc, 0x09a99, 0x0a4d3]);
  });
});

// ------------------------------------------------------------ structure

describe('symbol structure', () => {
  test('size is 17 + 4 x version, and the encoder reports level M', () => {
    for (let v = 1; v <= 10; v++) {
      const qr = encode('x', { version: v });
      assert.equal(qr.size, 17 + 4 * v);
      assert.equal(qr.version, v);
      assert.equal(qr.ecLevel, EC_LEVEL);
      assert.equal(qr.modules.length, qr.size);
      assert.ok(qr.modules.every((row) => row.length === qr.size));
    }
  });

  test('finder patterns, timing patterns and the dark module are where the spec puts them', () => {
    for (const v of [1, 5, 10]) {
      const qr = encode('structure', { version: v });
      const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
      for (const [ox, oy] of [[0, 0], [qr.size - 7, 0], [0, qr.size - 7]]) {
        for (let y = 0; y < 7; y++) {
          assert.equal([...qr.modules[oy + y].slice(ox, ox + 7)].join(''), finder[y], `finder at ${ox},${oy} row ${y}`);
        }
      }
      for (let i = 8; i < qr.size - 8; i++) {
        assert.equal(qr.modules[6][i], i % 2 === 0 ? 1 : 0, `timing row, v${v}`);
        assert.equal(qr.modules[i][6], i % 2 === 0 ? 1 : 0, `timing column, v${v}`);
      }
      assert.equal(qr.modules[qr.size - 8][8], 1, 'always-dark module');
    }
  });

  test('separators around the finders are light', () => {
    const qr = encode('separators', { version: 3 });
    const s = qr.size;
    for (let i = 0; i < 8; i++) {
      // top-left finder: row 7 and column 7
      assert.equal(qr.modules[7][i], 0);
      assert.equal(qr.modules[i][7], 0);
      // top-right finder: row 7 and column s-8
      assert.equal(qr.modules[7][s - 1 - i], 0);
      assert.equal(qr.modules[i][s - 8], 0);
      // bottom-left finder: row s-8 (x 0-7) and column 7
      assert.equal(qr.modules[s - 8][i], 0);
      assert.equal(qr.modules[s - 1 - i][7], 0);
    }
  });

  test('alignment patterns are present from version 2', () => {
    const qr = encode('alignment', { version: 2 });
    const [cx, cy] = [18, 18];
    const ring = (dx, dy) => qr.modules[cy + dy][cx + dx];
    assert.equal(ring(0, 0), 1);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]) assert.equal(ring(dx, dy), 0);
    for (const [dx, dy] of [[2, 0], [-2, 0], [0, 2], [0, -2], [2, 2], [-2, -2]]) assert.equal(ring(dx, dy), 1);
  });

  test('the format information is written twice and agrees with the chosen mask', () => {
    for (const mask of [0, 3, 7]) {
      const qr = encode('format', { version: 4, mask });
      const bits = formatBits(mask);
      for (let i = 0; i < 15; i++) {
        const want = (bits >>> i) & 1;
        // First copy, around the top-left finder.
        const [x1, y1] = i < 6 ? [8, i] : i === 6 ? [8, 7] : i === 7 ? [8, 8] : i === 8 ? [7, 8] : [14 - i, 8];
        // Second copy, split between the other two finders.
        const [x2, y2] = i < 8 ? [qr.size - 1 - i, 8] : [8, qr.size - 15 + i];
        assert.equal(qr.modules[y1][x1], want, `copy 1 bit ${i}`);
        assert.equal(qr.modules[y2][x2], want, `copy 2 bit ${i}`);
      }
    }
  });

  test('version information is written twice for versions 7+', () => {
    for (const v of [7, 8, 9, 10]) {
      const qr = encode('version', { version: v });
      const bits = versionBits(v);
      for (let i = 0; i < 18; i++) {
        const a = qr.size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        assert.equal(qr.modules[b][a], (bits >>> i) & 1);
        assert.equal(qr.modules[a][b], (bits >>> i) & 1);
      }
    }
  });
});

// ------------------------------------------------------- version selection

describe('version selection', () => {
  test('picks the smallest version that fits, at every boundary', () => {
    for (let v = 1; v <= MAX_VERSION; v++) {
      const exactly = encode('a'.repeat(capacityBytes(v)));
      assert.equal(exactly.version, v, `${capacityBytes(v)} bytes should fit version ${v}`);
      if (v < MAX_VERSION) {
        const over = encode('a'.repeat(capacityBytes(v) + 1));
        assert.equal(over.version, v + 1, `${capacityBytes(v) + 1} bytes should need version ${v + 1}`);
      }
    }
  });

  test('capacity is counted in UTF-8 bytes, not characters', () => {
    assert.equal(encode('é'.repeat(7)).version, 1); // 14 bytes
    assert.equal(encode('é'.repeat(8)).version, 2); // 16 bytes
    assert.equal(encode('😀'.repeat(3)).version, 1); // 12 bytes
  });

  test('refuses text that is too long, with a clear error', () => {
    assert.throws(() => encode('a'.repeat(214)), (e) => e instanceof RangeError && /214 bytes/.test(e.message));
    assert.throws(() => encode('é'.repeat(107)), RangeError);
    assert.throws(() => encode('a'.repeat(30), { version: 1 }), RangeError);
    assert.throws(() => encode('a'.repeat(100), { maxVersion: 5 }), RangeError);
  });

  test('rejects bad arguments', () => {
    assert.throws(() => encode(42), TypeError);
    assert.throws(() => encode(null), TypeError);
    assert.throws(() => encode('x', { version: 0 }), RangeError);
    assert.throws(() => encode('x', { version: 11 }), RangeError);
    assert.throws(() => encode('x', { minVersion: 5, maxVersion: 3 }), RangeError);
    assert.throws(() => encode('x', { mask: 8 }), RangeError);
    assert.throws(() => encode('x', { mask: -1 }), RangeError);
    assert.throws(() => encode('x', { mask: 1.5 }), RangeError);
  });

  test('minVersion raises the floor; an empty string still encodes', () => {
    assert.equal(encode('x', { minVersion: 4 }).version, 4);
    assert.equal(encode('').version, 1);
    assertDecodes(encode('x', { minVersion: 4 }), 'x');
  });
});

// ------------------------------------------------ independent decoder (jsQR)

describe('decodes with an independent decoder', () => {
  test('every version x every mask (80 symbols), filled to capacity', () => {
    const rnd = prng(1);
    for (let v = 1; v <= MAX_VERSION; v++) {
      for (let mask = 0; mask < 8; mask++) {
        const text = randomFrom(rnd, B64URL, capacityBytes(v));
        const qr = encode(text, { version: v, mask });
        assert.equal(qr.version, v);
        assert.equal(qr.mask, mask);
        assertDecodes(qr, text, `(v${v}, mask ${mask}, full)`);
      }
    }
  });

  test('every version x every mask, lightly filled (long padding runs)', () => {
    for (let v = 1; v <= MAX_VERSION; v++) {
      for (let mask = 0; mask < 8; mask++) {
        assertDecodes(encode('hi', { version: v, mask }), 'hi', `(v${v}, mask ${mask}, light)`);
      }
    }
  });

  test('300 realistic joining URLs, automatic version and mask', () => {
    const rnd = prng(2026);
    const seen = new Set();
    for (let i = 0; i < 300; i++) {
      const url = sampleUrl(rnd);
      const qr = encode(url);
      seen.add(qr.version);
      assertDecodes(qr, url, url);
    }
    assert.ok(seen.size >= 3, `expected a spread of versions, saw ${[...seen]}`);
  });

  test('a realistic URL lands in a small symbol (version 5 or below) that is easy to scan from a projector', () => {
    const qr = encode('https://wheel-of-who.example.workers.dev/j/ugvMaLhygbWu?t=BrrNO0YGvS8XMlBVjr3B04');
    assert.ok(qr.version <= 5, `version ${qr.version}`);
  });

  test('300 random texts of random length, including symbols and non-ASCII', () => {
    const rnd = prng(7);
    const alphabet = [...'abcXYZ019 :/?=&%#+-._~!*\'()@;,$[]{}|\\^`"<>é€李😀ß'];
    for (let i = 0; i < 300; i++) {
      let text = '';
      while (utf8(text).length < 1 + Math.floor(rnd() * 190)) text += alphabet[Math.floor(rnd() * alphabet.length)];
      while (utf8(text).length > capacityBytes(MAX_VERSION)) text = text.slice(0, -1);
      assertDecodes(encode(text), text, JSON.stringify(text));
    }
  });

  test('still reads at small sizes (3 px per module) and with a thin quiet zone (2 modules)', () => {
    const rnd = prng(11);
    for (let i = 0; i < 40; i++) {
      const url = sampleUrl(rnd);
      const qr = encode(url);
      const got = decodeBytes(qr, { scale: 3, border: 2 });
      assert.ok(got, `unreadable at 3px/module: ${url}`);
      assert.deepEqual([...got], [...utf8(url)]);
    }
  });

  test('a damaged symbol still reads (error correction works): 1% of modules flipped', () => {
    const rnd = prng(99);
    const url = 'https://wheel-of-who.example.workers.dev/j/ugvMaLhygbWu?t=BrrNO0YGvS8XMlBVjr3B04';
    const qr = encode(url);
    // Flip scattered modules away from the finders, format information and timing lines. Level M can
    // repair up to 12 bad codewords in each of this version's two blocks; 1% flips stay well inside that.
    let flipped = 0;
    const target = Math.floor(qr.size * qr.size * 0.01);
    while (flipped < target) {
      const x = Math.floor(rnd() * qr.size);
      const y = Math.floor(rnd() * qr.size);
      if ((x < 9 && y < 9) || (x > qr.size - 9 && y < 9) || (x < 9 && y > qr.size - 9) || x === 6 || y === 6) continue;
      // The decoder (not the code) uses the alignment pattern at (30,30) to find the symbol; damaging it
      // makes this particular reader lose the symbol 1 time in 6, which says nothing about error correction.
      if (Math.abs(x - 30) <= 3 && Math.abs(y - 30) <= 3) continue;
      qr.modules[y][x] ^= 1;
      flipped++;
    }
    assertDecodes(qr, url, '(1% of modules flipped)');
    // ...and the damage was real: the reference reader sees different modules from a clean encoding.
    assert.notDeepEqual(qr.modules, encode(url).modules);
  });
});

// -------------------------------------------- reference encoder, module by module

describe('matches a reference encoder module for module', () => {
  function reference(text, version, maskPattern) {
    const ref = QRCode.create([{ data: text, mode: 'byte' }], { errorCorrectionLevel: 'M', version, maskPattern });
    return { size: ref.modules.size, at: (x, y) => ref.modules.data[y * ref.modules.size + x] };
  }

  test('identical symbols for every version x mask (ASCII text, 3 payloads each)', () => {
    const rnd = prng(5);
    for (let v = 1; v <= MAX_VERSION; v++) {
      for (let mask = 0; mask < 8; mask++) {
        for (const fill of [1, 0.5, 0.97]) {
          const text = randomFrom(rnd, B64URL + ':/.?=', Math.max(1, Math.floor(capacityBytes(v) * fill)));
          const mine = encode(text, { version: v, mask });
          const ref = reference(text, v, mask);
          assert.equal(ref.size, mine.size);
          for (let y = 0; y < mine.size; y++) {
            for (let x = 0; x < mine.size; x++) {
              if (mine.modules[y][x] !== ref.at(x, y)) assert.fail(`v${v} mask ${mask} fill ${fill}: module (${x},${y}) differs`);
            }
          }
        }
      }
    }
  });

  test('identical for realistic URLs when the mask is forced to the reference mask choice', () => {
    const rnd = prng(31);
    for (let i = 0; i < 50; i++) {
      const url = sampleUrl(rnd);
      const mine = encode(url);
      const ref = reference(url, mine.version, mine.mask);
      for (let y = 0; y < mine.size; y++) for (let x = 0; x < mine.size; x++) assert.equal(mine.modules[y][x], ref.at(x, y));
    }
  });
});

// ----------------------------------------------------------------- penalty

describe('mask penalty rules', () => {
  const grid = (...rows) => rows.map((r) => [...r].map(Number));

  test('N1: runs of five or more cost 3 plus one per extra module', () => {
    assert.equal(penaltyRules(grid('11111')).n1, 3);
    assert.equal(penaltyRules(grid('111111')).n1, 4);
    assert.equal(penaltyRules(grid('1111111')).n1, 5);
    assert.equal(penaltyRules(grid('1111')).n1, 0);
    assert.equal(penaltyRules(grid('11111000001')).n1, 6, 'two runs of five');
    assert.equal(penaltyRules(grid('1', '1', '1', '1', '1', '1')).n1, 4, 'columns count too');
  });

  test('N2: every 2x2 block of one colour costs 3', () => {
    assert.equal(penaltyRules(grid('11', '11')).n2, 3);
    assert.equal(penaltyRules(grid('00', '00')).n2, 3);
    assert.equal(penaltyRules(grid('10', '01')).n2, 0);
    assert.equal(penaltyRules(grid('111', '111', '111')).n2, 12);
  });

  test('N3: 1:1:3:1:1 with four light modules beside it costs 40 each; the quiet zone counts as light', () => {
    // 10111010000: four lights after it, and the quiet zone before it: two matches.
    assert.equal(penaltyRules(grid('10111010000')).n3, 80);
    // Bare pattern: the quiet zone supplies the lights on both sides.
    assert.equal(penaltyRules(grid('1011101')).n3, 80);
    // Dark module right next to the pattern breaks the four-light requirement on that side.
    assert.equal(penaltyRules(grid('110111010000')).n3, 40, 'one side blocked by a dark module');
    assert.equal(penaltyRules(grid('11011101011')).n3, 0);
  });

  test('N4: deviation of the dark proportion from 50%, in 5% steps', () => {
    const ratio = (dark, total) => penaltyRules([[...Array(total).keys()].map((i) => (i < dark ? 1 : 0))]).n4;
    assert.equal(ratio(10, 20), 0, '50%');
    assert.equal(ratio(11, 20), 10, '55%');
    assert.equal(ratio(13, 25), 0, '52%');
    assert.equal(ratio(7, 10), 40, '70%');
    assert.equal(ratio(0, 20), 100, '0%');
    assert.equal(ratio(20, 20), 100, '100%');
  });

  test('a whole worked example adds up', () => {
    // 6x6 all light: 12 runs of 6 -> 12 x 4; 25 blocks x 3; no finder-like; 0% dark -> 100.
    const light = Array.from({ length: 6 }, () => new Array(6).fill(0));
    assert.deepEqual(penaltyRules(light), { n1: 48, n2: 75, n3: 0, n4: 100, total: 223 });
  });

  test('the automatic mask is the one with the lowest penalty', () => {
    const rnd = prng(77);
    for (let i = 0; i < 40; i++) {
      const url = sampleUrl(rnd);
      const auto = encode(url);
      const scores = Array.from({ length: 8 }, (_, m) => penaltyScore(encode(url, { version: auto.version, mask: m }).modules));
      assert.equal(scores[auto.mask], Math.min(...scores), `mask ${auto.mask} scores ${scores}`);
      assert.equal(auto.mask, scores.indexOf(Math.min(...scores)), 'ties go to the lowest mask number');
    }
  });

  test('the automatic choice varies, so scoring is actually discriminating', () => {
    const rnd = prng(123);
    const masks = new Set();
    for (let i = 0; i < 60; i++) masks.add(encode(sampleUrl(rnd)).mask);
    assert.ok(masks.size >= 4, `only masks ${[...masks]} were ever chosen`);
  });
});

// -------------------------------------------------------------- determinism

describe('behaviour', () => {
  test('encoding is deterministic and does not share state between calls', () => {
    const url = 'https://example.com/j/abcdefghijkl?t=0123456789012345678901';
    const a = encode(url);
    encode('something else entirely, to disturb any shared state');
    const b = encode(url);
    assert.deepEqual(a.modules, b.modules);
    assert.equal(a.mask, b.mask);
  });

  test('get() answers for any coordinate, with the quiet zone light', () => {
    const qr = encode('get');
    assert.equal(qr.get(0, 0), true, 'top-left finder corner is dark');
    assert.equal(qr.get(-1, 0), false);
    assert.equal(qr.get(0, -5), false);
    assert.equal(qr.get(qr.size, 0), false);
    for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) assert.equal(qr.get(x, y), qr.modules[y][x] === 1);
  });

  test('different text gives a different symbol; the same text with a different forced mask differs too', () => {
    assert.notDeepEqual(encode('aaaa').modules, encode('aaab').modules);
    assert.notDeepEqual(encode('same', { mask: 0 }).modules, encode('same', { mask: 1 }).modules);
  });
});

// --------------------------------------------------------------- rendering

describe('rendering', () => {
  const url = 'https://example.com/j/abcdefghijkl?t=0123456789012345678901';

  test('toSvgPath describes exactly the dark modules, offset by the border', () => {
    const qr = encode(url);
    for (const border of [0, 4]) {
      const grid = Array.from({ length: qr.size }, () => new Array(qr.size).fill(0));
      for (const m of toSvgPath(qr, border).matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
        const [x, y, len] = [Number(m[1]) - border, Number(m[2]) - border, Number(m[3])];
        assert.equal(Number(m[4]), len);
        for (let i = 0; i < len; i++) grid[y][x + i]++;
      }
      for (let y = 0; y < qr.size; y++) {
        for (let x = 0; x < qr.size; x++) assert.equal(grid[y][x], qr.modules[y][x], `border ${border} (${x},${y})`);
      }
    }
  });

  test('toSvgPath only contains path commands and numbers (nothing injectable)', () => {
    assert.match(toSvgPath(encode(url)), /^(M\d+ \d+h\d+v1h-\d+z)+$/);
  });

  /** A tiny stand-in for `document` that records calls and forbids innerHTML. */
  function fakeDocument() {
    const make = (tag) =>
      new Proxy(
        { tag, attrs: {}, children: [] },
        {
          get(t, k) {
            if (k === 'setAttribute') return (n, v) => (t.attrs[n] = v);
            if (k === 'append') return (...c) => t.children.push(...c);
            return t[k];
          },
          set(_t, k) {
            throw new Error(`forbidden property write: ${String(k)}`);
          },
        },
      );
    return { createElementNS: (_ns, tag) => make(tag) };
  }

  test('toSvgElement builds the SVG with DOM calls only (no innerHTML), including the quiet zone', () => {
    const qr = encode(url);
    const svg = toSvgElement(fakeDocument(), qr);
    const n = qr.size + 8;
    assert.equal(svg.tag, 'svg');
    assert.equal(svg.attrs.viewBox, `0 0 ${n} ${n}`);
    assert.equal(svg.attrs['shape-rendering'], 'crispEdges');
    const [bg, path] = svg.children;
    assert.equal(bg.attrs.fill, '#fff');
    assert.equal(bg.attrs.width, String(n));
    assert.equal(path.attrs.fill, '#000');
    assert.equal(path.attrs.d, toSvgPath(qr, 4));
    // Without a label the image is hidden from assistive tech; with one it is announced as an image.
    assert.equal(svg.attrs['aria-hidden'], 'true');
    assert.equal(svg.attrs.role, undefined);
    const labelled = toSvgElement(fakeDocument(), qr, { label: 'QR code to join' });
    assert.equal(labelled.attrs.role, 'img');
    assert.equal(labelled.attrs['aria-label'], 'QR code to join');
    assert.equal(labelled.attrs['aria-hidden'], undefined);
    const custom = toSvgElement(fakeDocument(), qr, { border: 2, dark: '#123', light: '#eee' });
    assert.equal(custom.attrs.viewBox, `0 0 ${qr.size + 4} ${qr.size + 4}`);
    assert.equal(custom.children[1].attrs.fill, '#123');
  });

  test('drawCanvas uses a whole number of pixels per module and paints every dark module', () => {
    const qr = encode(url);
    const n = qr.size + 8;
    const calls = [];
    const ctx = { fillRect: (...a) => calls.push([ctx.fillStyle, ...a]) };
    const used = drawCanvas(ctx, qr, { size: 500 });
    const px = Math.floor(500 / n);
    assert.equal(used, n * px);
    assert.deepEqual(calls[0], ['#fff', 0, 0, n * px, n * px]);
    const dark = calls.slice(1);
    assert.ok(dark.every((c) => c[0] === '#000' && c[4] === px && c[3] % px === 0));
    const painted = dark.reduce((sum, c) => sum + c[3] / px, 0);
    const expected = qr.modules.reduce((s, row) => s + row.reduce((a, b) => a + b, 0), 0);
    assert.equal(painted, expected);
    // Every painted rectangle starts inside the quiet zone border.
    assert.ok(dark.every((c) => c[1] >= 4 * px && c[2] >= 4 * px));
  });

  test('drawCanvas never goes below 1 pixel per module', () => {
    const qr = encode(url);
    const ctx = { fillRect() {} };
    assert.equal(drawCanvas(ctx, qr, { size: 10 }), qr.size + 8);
  });
});
