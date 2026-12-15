import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RADIAL_LABELS,
  PALETTE,
  TAU,
  colorForDivision,
  contrastRatio,
  easeOutQuart,
  finalRotation,
  fitText,
  labelFontSize,
  labelPlan,
  luminance,
  normalizeAngle,
  rotationAt,
  shade,
  sliceAngles,
  sliceAtPointer,
  textColorFor,
} from '../public/wheel.js';

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('easing', () => {
  test('ease-out quart: 0 -> 0, 1 -> 1, clamped outside', () => {
    assert.equal(easeOutQuart(0), 0);
    assert.equal(easeOutQuart(1), 1);
    assert.equal(easeOutQuart(-5), 0);
    assert.equal(easeOutQuart(7), 1);
    assert.equal(easeOutQuart(0.5), 1 - 0.5 ** 4);
  });

  test('it only ever moves forward, and slows down towards the end', () => {
    let prev = -1;
    let prevStep = Infinity;
    for (let i = 0; i <= 1000; i++) {
      const v = easeOutQuart(i / 1000);
      assert.ok(v >= prev, `went backwards at ${i}`);
      if (i > 0) {
        const step = v - prev;
        assert.ok(step <= prevStep + 1e-12, `sped up at ${i}`);
        prevStep = step;
      }
      prev = v;
    }
  });
});

describe('landing on the server\'s pick', () => {
  test('the final rotation puts fraction u of the chosen slice under the pointer: every slice, every size up to 300', () => {
    for (const count of [1, 2, 3, 4, 5, 7, 12, 50, 99, 100, 101, 150, 300]) {
      for (let index = 0; index < count; index++) {
        for (const [u, spins] of [[0.1, 5], [0.5, 6], [0.9, 8], [0.37, 7]]) {
          const at = sliceAtPointer(finalRotation({ index, u, spins, count }), count);
          assert.equal(at.index, index, `count ${count}, index ${index}, u ${u}`);
          assert.ok(Math.abs(at.fraction - u) < 1e-9, `fraction ${at.fraction} vs ${u}`);
        }
      }
    }
  });

  test('20,000 random draws all land on their slice, never on a boundary', () => {
    const rnd = prng(2026);
    for (let i = 0; i < 20_000; i++) {
      const count = 1 + Math.floor(rnd() * 300);
      const index = Math.floor(rnd() * count);
      const u = 0.1 + 0.8 * rnd();
      const spins = 5 + Math.floor(rnd() * 4);
      const at = sliceAtPointer(finalRotation({ index, u, spins, count }), count);
      assert.equal(at.index, index);
      assert.ok(at.fraction >= 0.099 && at.fraction <= 0.901, `landed ${at.fraction} of the way through the slice`);
    }
  });

  test('the wheel always turns forward by several whole turns, from any resting point', () => {
    const rnd = prng(5);
    for (let i = 0; i < 5000; i++) {
      const count = 1 + Math.floor(rnd() * 100);
      const to = finalRotation({ index: Math.floor(rnd() * count), u: 0.1 + 0.8 * rnd(), spins: 5 + Math.floor(rnd() * 4), count });
      const from = rnd() * TAU; // any resting rotation in [0, 2pi)
      assert.ok(to - from > 3 * TAU, `only ${(to - from) / TAU} turns`);
    }
  });

  test('rotationAt starts at `from`, ends at `to`, and never goes backwards', () => {
    const from = 1.2;
    const to = finalRotation({ index: 3, u: 0.4, spins: 6, count: 10 });
    assert.equal(rotationAt({ from, to, t: 0 }), from);
    assert.equal(rotationAt({ from, to, t: 1 }), to);
    let prev = from;
    for (let i = 1; i <= 500; i++) {
      const r = rotationAt({ from, to, t: i / 500 });
      assert.ok(r >= prev);
      prev = r;
    }
  });

  test('the start position cannot change where it ends up', () => {
    const to = finalRotation({ index: 4, u: 0.3, spins: 5, count: 9 });
    for (const from of [0, 0.1, 3, 6.2]) {
      assert.equal(sliceAtPointer(rotationAt({ from, to, t: 1 }), 9).index, 4);
    }
  });
});

describe('slice geometry', () => {
  test('equal weights split the circle into equal slices with no gaps or overlaps', () => {
    for (const n of [1, 2, 7, 50, 100, 300]) {
      const a = sliceAngles(new Array(n).fill(1));
      assert.equal(a.length, n);
      assert.equal(a[0].start, 0);
      assert.ok(Math.abs(a[n - 1].end - TAU) < 1e-9);
      for (let i = 0; i < n; i++) {
        assert.ok(Math.abs(a[i].end - a[i].start - TAU / n) < 1e-9, `slice ${i} of ${n} is not ${TAU / n} wide`);
        if (i > 0) assert.ok(Math.abs(a[i].start - a[i - 1].end) < 1e-12, 'a gap or overlap');
      }
    }
  });

  test('a slice that is shrinking away has a proportionally smaller angle, and zero weight takes no space', () => {
    const a = sliceAngles([1, 0.5, 0, 1]);
    assert.ok(Math.abs(a[1].end - a[1].start - (0.5 / 2.5) * TAU) < 1e-9);
    assert.equal(a[2].end - a[2].start, 0);
    assert.ok(Math.abs(a[3].end - TAU) < 1e-9);
    assert.deepEqual(sliceAngles([]), []);
    assert.deepEqual(sliceAngles([0, 0]).map((s) => s.end), [0, 0]);
  });

  test('rotation 0 puts slice 0 under the pointer; turning clockwise by one slice brings the last one up', () => {
    assert.deepEqual(sliceAtPointer(0, 8), { index: 0, fraction: 0 });
    assert.equal(sliceAtPointer(TAU / 8, 8).index, 7);
    assert.equal(sliceAtPointer(-TAU / 8 - 0.0001, 8).index, 1, 'turning the other way brings slice 1 up');
  });

  test('any rotation works, negative or huge', () => {
    assert.equal(sliceAtPointer(-100 * TAU, 6).index, 0);
    assert.equal(sliceAtPointer(37.1 * TAU, 5).index, 4); // 37 whole turns plus a tenth: pointer at 90% round, slice 4 of 5
    for (let i = 0; i < 1000; i++) {
      const at = sliceAtPointer(i * 1.7 - 400, 13);
      assert.ok(at.index >= 0 && at.index < 13 && at.fraction >= 0 && at.fraction <= 1);
    }
  });

  test('weighted lookups never land on a slice that has shrunk to nothing', () => {
    for (let i = 0; i < 2000; i++) {
      const at = sliceAtPointer(i * 0.0031, [1, 0, 1, 0, 1]);
      assert.ok([0, 2, 4].includes(at.index), `landed on empty slice ${at.index}`);
    }
  });

  test('empty wheel', () => {
    assert.deepEqual(sliceAtPointer(1, 0), { index: -1, fraction: 0 });
    assert.deepEqual(sliceAtPointer(1, []), { index: -1, fraction: 0 });
  });

  test('normalizeAngle', () => {
    assert.equal(normalizeAngle(0), 0);
    assert.ok(Math.abs(normalizeAngle(-0.5) - (TAU - 0.5)) < 1e-12);
    assert.ok(Math.abs(normalizeAngle(3 * TAU + 1) - 1) < 1e-9);
  });
});

describe('colours', () => {
  test('seven distinct palette colours, one per default division', () => {
    assert.equal(PALETTE.length, 7);
    assert.equal(new Set(PALETTE).size, 7);
    for (let i = 0; i < 7; i++) assert.equal(colorForDivision(i), PALETTE[i]);
    for (const c of PALETTE) assert.match(c, /^#[0-9A-F]{6}$/);
  });

  test('a longer division list reuses the palette lighter, then darker, and no two of the first 21 match', () => {
    const colors = Array.from({ length: 21 }, (_, i) => colorForDivision(i));
    assert.equal(new Set(colors).size, 21);
    for (const c of colors) assert.match(c, /^#[0-9A-F]{6}$/);
    assert.ok(luminance(colors[7]) > luminance(colors[0]), 'second round is lighter');
    assert.ok(luminance(colors[14]) < luminance(colors[0]), 'third round is darker');
  });

  test('label text is readable (4.5:1) on every slice colour, in black or white', () => {
    for (let i = 0; i < 40; i++) {
      const bg = colorForDivision(i);
      const fg = textColorFor(bg);
      assert.ok(contrastRatio(fg, bg) >= 4.5, `${bg} with ${fg} is ${contrastRatio(fg, bg).toFixed(2)}:1`);
    }
  });

  test('contrast maths', () => {
    assert.ok(Math.abs(contrastRatio('#000000', '#FFFFFF') - 21) < 1e-9);
    assert.equal(contrastRatio('#123456', '#123456'), 1);
    assert.equal(textColorFor('#000000'), '#FFFFFF');
    assert.equal(textColorFor('#FFFFFF'), '#000000');
  });

  test('shade moves towards white or black', () => {
    assert.equal(shade('#808080', 1), '#FFFFFF');
    assert.equal(shade('#808080', -1), '#000000');
    assert.equal(shade('#808080', 0), '#808080');
  });

  // Simulate the three kinds of colour blindness and check every pair of division colours stays apart.
  const LIN = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const toRgbLin = (hex) => [1, 3, 5].map((i) => LIN(parseInt(hex.slice(i, i + 2), 16)));
  const SIM = {
    protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
    deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
    tritanopia: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]],
  };
  const lab = (rgb) => {
    const [r, g, b] = rgb.map((c) => Math.min(1, Math.max(0, c)));
    const X = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
    const Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
    const Z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
  };
  const dE = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
  const simulate = (hex, m) => lab(m.map((row) => row[0] * toRgbLin(hex)[0] + row[1] * toRgbLin(hex)[1] + row[2] * toRgbLin(hex)[2]));

  test('the seven division colours stay distinguishable for normal vision and all three kinds of colour blindness', () => {
    const results = {};
    const normal = PALETTE.map((c) => lab(toRgbLin(c)));
    let min = Infinity;
    for (let i = 0; i < 7; i++) for (let j = i + 1; j < 7; j++) min = Math.min(min, dE(normal[i], normal[j]));
    results.normal = min;
    assert.ok(min >= 20, `normal vision: closest pair is only ${min.toFixed(1)} apart`);
    for (const [kind, m] of Object.entries(SIM)) {
      const sim = PALETTE.map((c) => simulate(c, m));
      let worst = Infinity;
      for (let i = 0; i < 7; i++) for (let j = i + 1; j < 7; j++) worst = Math.min(worst, dE(sim[i], sim[j]));
      results[kind] = worst;
      assert.ok(worst >= 10, `${kind}: closest pair is only ${worst.toFixed(1)} apart`);
    }
    console.log('closest palette pair (CIELAB deltaE):', Object.entries(results).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', '));
  });
});

describe('labels', () => {
  test('font size is the smaller of 10% of the radius and 80% of the slice width at the label radius', () => {
    const R = 500;
    assert.equal(labelFontSize({ radius: R, count: 2 }), 0.1 * R);
    for (const n of [10, 50, 100]) {
      const arc = (TAU / n) * 0.65 * R * 0.8;
      assert.equal(labelFontSize({ radius: R, count: n }), Math.min(0.1 * R, arc));
    }
  });

  test('at 1080p with 50 names the text is large enough to read across a room', () => {
    const R = 1080 / 2 - 1080 * 0.045;
    const px = labelFontSize({ radius: R, count: 50 });
    assert.ok(px >= 24, `${px.toFixed(1)}px`);
  });

  test('more names mean smaller text, never larger', () => {
    let prev = Infinity;
    for (let n = 1; n <= 100; n++) {
      const px = labelFontSize({ radius: 500, count: n });
      assert.ok(px <= prev + 1e-9);
      prev = px;
    }
  });

  test('radial labels up to 100 slices; beyond that the slice under the pointer is called out', () => {
    assert.equal(MAX_RADIAL_LABELS, 100);
    assert.equal(labelPlan({ radius: 500, count: 100 }).mode, 'radial');
    assert.equal(labelPlan({ radius: 500, count: 101 }).mode, 'callout');
    assert.equal(labelPlan({ radius: 500, count: 300 }).fontSize, 0);
    const p = labelPlan({ radius: 500, count: 20 });
    assert.ok(p.maxWidth > 0 && p.maxWidth < 500 && p.outerRadius < 500);
  });

  const measure = (t) => Array.from(t).length * 10;

  test('fitText keeps what fits and cuts the rest with an ellipsis', () => {
    assert.equal(fitText(measure, 'Mark R.', 100), 'Mark R.');
    assert.equal(fitText(measure, 'Maximilian Ravenscroft', 100), 'Maximilia…');
    assert.ok(measure(fitText(measure, 'Maximilian Ravenscroft', 100)) <= 100);
  });

  test('fitText never overflows, for every width', () => {
    const text = 'Clinical Pharmacy Lead';
    for (let w = 0; w <= 300; w += 7) {
      const out = fitText(measure, text, w);
      assert.ok(measure(out) <= w, `width ${w}: "${out}" is ${measure(out)}`);
    }
  });

  test('fitText gives up (empty) when not even an ellipsis fits, and never leaves a bare ellipsis', () => {
    assert.equal(fitText(measure, 'Anything', 5), '');
    assert.equal(fitText(measure, 'Anything', 0), '');
    assert.notEqual(fitText(measure, 'Anything long', 10), '…');
  });

  test('fitText does not split emoji or trailing spaces', () => {
    const out = fitText(measure, '\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}', 35);
    assert.equal(out, '\u{1F600}\u{1F600}…');
    assert.equal(fitText(measure, 'ab cdefgh', 45), 'ab…', 'no space left before the ellipsis');
  });
});
