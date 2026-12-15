// Rules every page and script in public/ must follow, checked by reading the
// source. They back the non-negotiables on untrusted text, the strict CSP and
// the Employee ID field, so a later edit cannot quietly break them.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = join(fileURLToPath(new URL('..', import.meta.url)), 'public');
const files = readdirSync(PUBLIC).filter((f) => /\.(html|js|css)$/.test(f));
const read = (f) => readFileSync(join(PUBLIC, f), 'utf8');
const byType = (ext) => files.filter((f) => f.endsWith(ext));

/** Remove comments so rules are checked against code, not prose. */
const stripJsComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

describe('scripts never turn text into markup', () => {
  const forbidden = [
    [/\.innerHTML\b/, 'innerHTML'],
    [/\.outerHTML\b/, 'outerHTML'],
    [/insertAdjacentHTML/, 'insertAdjacentHTML'],
    [/document\.write/, 'document.write'],
    [/\beval\s*\(/, 'eval'],
    [/new\s+Function\s*\(/, 'new Function'],
    [/setTimeout\s*\(\s*['"`]/, 'setTimeout with a string'],
    [/setInterval\s*\(\s*['"`]/, 'setInterval with a string'],
    [/javascript:/i, 'javascript: URLs'],
    [/\.srcdoc\b/, 'srcdoc'],
    [/createContextualFragment/, 'createContextualFragment'],
    [/DOMParser/, 'DOMParser'],
  ];
  for (const file of byType('.js')) {
    test(`${file} uses none of the HTML-injecting APIs`, () => {
      const code = stripJsComments(read(file));
      for (const [re, name] of forbidden) assert.doesNotMatch(code, re, `${file} uses ${name}`);
    });
  }

  test('there is at least one script to check', () => {
    assert.ok(byType('.js').length >= 3);
  });
});

describe('pages stay inside the strict CSP', () => {
  for (const file of byType('.html')) {
    test(`${file}: no inline scripts, inline styles or inline event handlers`, () => {
      const html = read(file);
      for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        assert.match(m[1], /\bsrc=/, `${file} has an inline <script>`);
        assert.equal(m[2].trim(), '', `${file} has a <script src> with a body`);
      }
      assert.doesNotMatch(html, /<style\b/i, `${file} has a <style> block`);
      assert.doesNotMatch(html, /\sstyle\s*=/i, `${file} has a style attribute`);
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${file} has an inline event handler`);
    });

    test(`${file}: loads nothing from another origin`, () => {
      const html = read(file);
      assert.doesNotMatch(html, /(src|href|action)\s*=\s*["']?(https?:)?\/\//i);
    });
  }

  test('scripts and styles make no requests to other origins', () => {
    for (const file of [...byType('.js'), ...byType('.css')]) {
      const code = file.endsWith('.js') ? stripJsComments(read(file)) : read(file).replace(/\/\*[\s\S]*?\*\//g, '');
      // The only absolute URL allowed is the SVG namespace identifier in the QR renderer.
      const urls = [...code.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0]).filter((u) => u !== 'http://www.w3.org/2000/svg');
      assert.deepEqual(urls, [], `${file} references ${urls}`);
      assert.doesNotMatch(code, /@import|url\(\s*['"]?https?:/i, `${file} imports from elsewhere`);
    }
  });

  test('the shared DOM helper refuses inline styles', () => {
    assert.match(read('dom.js'), /key === 'style'\) throw/);
  });

  test('no script sets an inline style, in any form', () => {
    for (const file of byType('.js')) {
      const code = stripJsComments(read(file));
      assert.doesNotMatch(code, /\.style\b/, `${file} touches .style`);
      assert.doesNotMatch(code, /setAttribute\(\s*['"]style/, `${file} sets a style attribute`);
      assert.doesNotMatch(code, /\bstyle\s*:/, `${file} passes a style property`);
      assert.doesNotMatch(code, /cssText/, `${file} sets cssText`);
    }
  });
});

describe('the Employee ID field', () => {
  test('is text with a numeric keypad and 8 characters, never type=number', () => {
    const js = stripJsComments(read('join.js'));
    const block = js.slice(js.indexOf("id: 'empId'"));
    const field = block.slice(0, block.indexOf('});'));
    assert.match(field, /type: 'text'/);
    assert.match(field, /inputmode: 'numeric'/);
    assert.match(field, /maxlength: '8'/);
    assert.match(field, /autocomplete: 'off'/);
    for (const file of [...byType('.js'), ...byType('.html')]) {
      const src = stripJsComments(read(file));
      assert.doesNotMatch(src, /type\s*[:=]\s*['"]number['"]/, `${file} has a number input`);
      assert.doesNotMatch(src, /\.valueAsNumber/, `${file} reads a field as a number`);
      // Any line that handles an Employee ID must not also turn something into a number
      // (parseInt on hex colour codes elsewhere is fine).
      for (const line of src.split('\n').filter((l) => /emp_?id/i.test(l))) {
        assert.doesNotMatch(line, /\b(parseInt|parseFloat|Number)\s*\(|Math\.\w+\(|\+\s*[a-z.]*emp_?id/i, `${file} converts an Employee ID to a number: ${line.trim()}`);
      }
    }
  });

  test('the ID is always sent as a string', () => {
    const js = stripJsComments(read('join.js'));
    assert.match(js, /empId: f\.fields\.empId\.control\.value\.trim\(\)/);
  });
});

describe('page basics', () => {
  test('join.html is mobile-ready and accessible', () => {
    const html = read('join.html');
    assert.match(html, /<html lang="en">/);
    assert.match(html, /name="viewport" content="width=device-width, initial-scale=1"/);
    assert.doesNotMatch(html, /maximum-scale|user-scalable\s*=\s*no/i, 'pinch-zoom must stay available');
    assert.match(html, /<title>[^<]+<\/title>/);
    assert.match(html, /<main\b/);
    assert.match(html, /<noscript>/);
    assert.match(html, /<script type="module" src="\/join\.js"><\/script>/);
  });

  test('every form control is built with a label', () => {
    const js = read('join.js');
    for (const id of ['name', 'empId', 'division']) assert.match(js, new RegExp(`field\\(\\{ id: '${id}', label:`), id);
    assert.match(js, /h\('label', \{ for: id/);
  });

  test('the stylesheet respects reduced motion and keeps a visible focus ring', () => {
    const css = read('ui.css');
    assert.match(css, /prefers-reduced-motion/);
    assert.match(css, /:focus-visible/);
    assert.match(css, /prefers-color-scheme: dark/);
    assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
  });
});
