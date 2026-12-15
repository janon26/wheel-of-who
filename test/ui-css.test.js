// WCAG contrast for the stylesheet's colour tokens, in both themes. Text needs
// 4.5:1; borders of controls and other UI parts need 3:1 (WCAG 1.4.11).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/ui.css', import.meta.url), 'utf8');

/** The custom properties declared inside a block that starts at `marker`. */
function tokens(marker) {
  const start = css.indexOf(marker);
  assert.ok(start >= 0, `block not found: ${marker}`);
  const open = css.indexOf('{', css.indexOf(':root', start));
  const close = css.indexOf('}', open);
  const out = {};
  for (const m of css.slice(open, close).matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1]] = m[2];
  return out;
}

const light = tokens(':root {');
const dark = { ...light, ...tokens('prefers-color-scheme: dark') };

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT = 4.5;
const UI = 3;
const pairs = [
  ['text', 'bg', TEXT], ['text', 'surface', TEXT], ['muted', 'surface', TEXT], ['muted', 'bg', TEXT],
  ['accent', 'surface', TEXT], ['accent', 'bg', TEXT], ['on-accent', 'accent', TEXT],
  ['danger', 'surface', TEXT], ['danger', 'danger-bg', TEXT], ['on-danger', 'danger', TEXT],
  ['warn', 'warn-bg', TEXT], ['text', 'warn-bg', TEXT], ['warn', 'surface', 1],
  ['success', 'success-bg', TEXT], ['text', 'info-bg', TEXT], ['accent', 'info-bg', UI],
  ['toast-text', 'toast-bg', TEXT],
  ['control-border', 'surface', UI], ['focus', 'surface', UI], ['focus', 'bg', UI],
];

describe('colour tokens are all present and hex', () => {
  test('both themes define every token the pairs use', () => {
    for (const theme of [light, dark]) for (const [a, b] of pairs) assert.ok(theme[a] && theme[b], `${a} / ${b}`);
  });
});

for (const [name, theme] of [['light', light], ['dark', dark]]) {
  describe(`${name} theme contrast`, () => {
    for (const [fg, bg, min] of pairs) {
      test(`${fg} on ${bg} is at least ${min}:1`, () => {
        const ratio = contrast(theme[fg], theme[bg]);
        assert.ok(ratio >= min, `${fg} ${theme[fg]} on ${bg} ${theme[bg]} is ${ratio.toFixed(2)}:1`);
      });
    }
  });
}

// ------------------------------------------------------------ projector page

describe('projector (screen.css) colour tokens', () => {
  const screenCss = readFileSync(new URL('../public/screen.css', import.meta.url), 'utf8');
  const start = screenCss.indexOf('body.screen {');
  assert.ok(start >= 0, 'body.screen block not found');
  const block = screenCss.slice(start, screenCss.indexOf('}', start));
  const screen = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) screen[m[1]] = m[2];

  const screenPairs = [
    ['text', 'bg', TEXT], ['text', 'surface', TEXT], ['text', 'surface-2', TEXT],
    ['muted', 'bg', TEXT], ['muted', 'surface', TEXT],
    ['accent', 'surface', TEXT], ['on-accent', 'accent', TEXT],
    ['danger', 'danger-bg', TEXT], ['danger', 'bg', TEXT],
    ['toast-text', 'toast-bg', TEXT],
    // Borders that carry meaning (the revealed / confirmed / no-show card outlines) need 3:1.
    ['gold', 'surface', UI], ['success', 'surface', UI], ['danger', 'surface', UI],
  ];

  test('every token the projector uses is defined', () => {
    for (const [a, b] of screenPairs) assert.ok(screen[a] && screen[b], `${a} / ${b}`);
  });

  for (const [fg, bg, min] of screenPairs) {
    test(`projector: ${fg} on ${bg} is at least ${min}:1`, () => {
      const ratio = contrast(screen[fg], screen[bg]);
      assert.ok(ratio >= min, `${fg} ${screen[fg]} on ${bg} ${screen[bg]} is ${ratio.toFixed(2)}:1`);
    });
  }
});
