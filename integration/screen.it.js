// The wheel and the projector page in a real Chromium, against the real Worker
// and Durable Object. Set WOW_SHOTS=<folder> to save screenshots of each state.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join as pathJoin } from 'node:path';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import jsQR from 'jsqr';
import { CREATE_KEY, client, sleep, startWorker } from './harness.js';
import { colorForDivision } from '../public/wheel.js';
import { DIVISIONS } from '../src/core/validate.js';

const require = createRequire(import.meta.url);
const AXE = require.resolve('axe-core');
const SHOTS = process.env.WOW_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

let w;
let browser;
before(async () => {
  w = await startWorker();
  browser = await chromium.launch();
}, { timeout: 180_000 });
after(async () => {
  await browser?.close();
  await w?.stop();
});

// ---------------------------------------------------------------- helpers

async function newEvent() {
  const r = await client(w.base).req('POST', '/new', { headers: { Authorization: `Bearer ${CREATE_KEY}`, Accept: 'application/json' } });
  const { eventId, hostUrl, screenUrl } = r.json;
  const host = client(w.base);
  const screen = client(w.base);
  await host.get(new URL(hostUrl).pathname);
  await screen.get(new URL(screenUrl).pathname);
  return { id: eventId, host, screen, screenUrl };
}

const qrToken = async (ev) => (await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.qr.token;
const hostCmd = (ev, cmd, body = {}) => ev.host.post(`/api/${ev.id}/host/${cmd}`, body);
const hostState = async (ev) => (await ev.host.get(`/api/${ev.id}/state?role=host`)).json;
/** Entrants still on the wheel, in WHEEL order (the order frozen at lock). The host's own list is in registration order. */
const wheelOrder = async (ev) => (await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.view.entries.filter((e) => e.status === 'active');

async function join(ev, name, empId, division) {
  const p = client(w.base);
  await p.get(`/j/${ev.id}?t=${await qrToken(ev)}`);
  const r = await p.post(`/api/${ev.id}/register`, { name, empId, division });
  assert.equal(r.status, 201, r.text);
  return p;
}

const PEOPLE = [
  ['Mark Ross', '00002991', 'OR'],
  ['Priya Nair', '00000042', 'CSSR'],
  ['Tom Baker', '12345678', 'Warehouse'],
];
const joinAll = async (ev, people = PEOPLE) => {
  for (const [n, id, d] of people) await join(ev, n, id, d);
};

function watch(page) {
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    if (/^Failed to load resource/.test(m.text())) return;
    if (/willReadFrequently/.test(m.text())) return; // the tests read pixels back; the page itself never does
    problems.push(`console ${m.type()}: ${m.text()}`);
  });
  return problems;
}

async function openScreen(ev, { viewport = { width: 1920, height: 1080 }, bypassCSP = false, skewMs = 0, scheme = 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, bypassCSP });
  ctx.setDefaultTimeout(15_000);
  if (skewMs) {
    // A projector computer whose clock is wrong. The page must still play the spin on the server's schedule.
    await ctx.addInitScript((skew) => {
      const real = Date.now.bind(Date);
      Date.now = () => real() + skew;
    }, skewMs);
  }
  const page = await ctx.newPage();
  const problems = watch(page);
  await page.goto(ev.screenUrl);
  await page.locator('#wheel').waitFor();
  await page.waitForFunction(() => document.getElementById('phase-line').textContent !== 'Loading…');
  return { ctx, page, problems };
}

const data = (page, name) => page.locator('#wheel').getAttribute(`data-${name}`);
const waitSpin = (page, state, timeout = 20_000) =>
  page.waitForFunction((s) => document.getElementById('wheel').dataset.state === s, state, { timeout });
const bodyText = (page) => page.locator('body').innerText();
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: pathJoin(SHOTS, `${name}.png`) });
};

/** Colour of one pixel of the wheel canvas, at a fraction of the wheel's radius straight above the centre (where the pointer is). */
async function pixelAtPointer(page, radiusFraction) {
  return page.evaluate((f) => {
    const c = document.getElementById('wheel');
    const S = c.clientWidth;
    const R = S / 2 - S * 0.045;
    const ratio = c.width / S;
    const d = c.getContext('2d').getImageData(Math.round((S / 2) * ratio), Math.round((S / 2 - R * f) * ratio), 1, 1).data;
    return [d[0], d[1], d[2], d[3]];
  }, radiusFraction);
}

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const near = (a, b, tol = 6) => a.slice(0, 3).every((v, i) => Math.abs(v - b[i]) <= tol);

// ------------------------------------------------------ the wheel by itself

describe('the wheel renderer', () => {
  /** Open any same-origin page and give the test a blank canvas to build a wheel on. */
  async function wheelPage() {
    const ctx = await browser.newContext({ viewport: { width: 900, height: 900 } });
    const page = await ctx.newPage();
    const problems = watch(page);
    await page.goto(`${w.base}/new`);
    return { ctx, page, problems };
  }

  test('for 1 to 300 slices the pixel under the pointer is the slice the server picked', { timeout: 120_000 }, async () => {
    const { ctx, page, problems } = await wheelPage();
    const report = await page.evaluate(async () => {
      const { createWheel, finalRotation } = await import('/wheel.js');
      const out = [];
      for (const count of [1, 2, 3, 7, 12, 50, 99, 100, 101, 200, 300]) {
        const canvas = document.createElement('canvas');
        canvas.setAttribute('width', '800');
        canvas.className = 'probe';
        document.body.append(canvas);
        canvas.getBoundingClientRect = () => ({ width: 800, height: 800 });
        const wheel = createWheel(canvas, { reducedMotion: true });
        wheel.resize();
        // Unique colour per slice: golden-angle hues in three lightness bands, so neighbours always differ.
        const hsl = (i) => `hsl(${Math.round((i * 137.508) % 360)} 75% ${[38, 52, 66][i % 3]}%)`;
        const slices = Array.from({ length: count }, (_, i) => ({ id: `s${i}`, label: '', color: hsl(i), textColor: '#000' }));
        wheel.setSlices(slices, { animate: false });
        // Which slices to check: a spread, always including the first and last.
        const picks = [...new Set([0, count - 1, Math.floor(count / 2), Math.floor(count / 3), Math.floor((count * 2) / 3)])];
        const ctx2 = canvas.getContext('2d');
        const S = 800;
        const R = S / 2 - S * 0.045;
        for (const index of picks) {
          for (const [u, spins] of [[0.5, 5], [0.25, 7], [0.75, 8]]) {
            wheel.setRotation(finalRotation({ index, u, spins, count }));
            const px = ctx2.getImageData(S / 2, Math.round(S / 2 - R * 0.8), 1, 1).data;
            // The expected colour, as the browser itself resolves it.
            const probe = document.createElement('canvas');
            probe.width = probe.height = 1;
            const pctx = probe.getContext('2d');
            pctx.fillStyle = hsl(index);
            pctx.fillRect(0, 0, 1, 1);
            const want = pctx.getImageData(0, 0, 1, 1).data;
            const claimed = wheel.underPointer();
            out.push({ count, index, u, got: [px[0], px[1], px[2]], want: [want[0], want[1], want[2]], claimed: claimed.index });
          }
        }
        canvas.remove();
      }
      return out;
    });
    assert.ok(report.length > 100);
    for (const r of report) {
      assert.equal(r.claimed, r.index, `geometry: count ${r.count} index ${r.index}`);
      // Fractions u = 0.25-0.75 are well inside the slice, so the pixel is the slice's own colour. For 300 slices a slice is only a few px wide
      // at this radius, so allow the closest of its neighbours' antialiasing only at u = 0.5.
      if (r.count <= 200 || r.u === 0.5) {
        assert.ok(near(r.got, r.want, 8), `pixel for count ${r.count} index ${r.index} u ${r.u}: got ${r.got} want ${r.want}`);
      }
    }
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('no empty slices: every slice is drawn, in order, at every size', { timeout: 120_000 }, async () => {
    const { ctx, page } = await wheelPage();
    const bad = await page.evaluate(async () => {
      const { createWheel, TAU } = await import('/wheel.js');
      const hsl = (i) => `hsl(${Math.round((i * 137.508) % 360)} 75% ${[38, 52, 66][i % 3]}%)`;
      const want = (css) => {
        const p = document.createElement('canvas');
        p.width = p.height = 1;
        const x = p.getContext('2d');
        x.fillStyle = css;
        x.fillRect(0, 0, 1, 1);
        return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const problems = [];
      for (const count of [1, 2, 5, 8, 33, 50, 100, 150, 300]) {
        for (const rotation of [0, 1.234]) {
          const canvas = document.createElement('canvas');
          canvas.getBoundingClientRect = () => ({ width: 900, height: 900 });
          document.body.append(canvas);
          const wheel = createWheel(canvas, { reducedMotion: true });
          wheel.resize();
          wheel.setSlices(Array.from({ length: count }, (_, i) => ({ id: `s${i}`, label: '', color: hsl(i), textColor: '#000' })), { animate: false });
          wheel.setRotation(rotation);
          const ctx2 = canvas.getContext('2d');
          const S = 900;
          const R = S / 2 - S * 0.045;
          for (let i = 0; i < count; i++) {
            // Centre of slice i at 70% of the radius, turned by the rotation.
            const a = -Math.PI / 2 + rotation + ((i + 0.5) / count) * TAU;
            const x = Math.round(S / 2 + Math.cos(a) * R * 0.7);
            const y = Math.round(S / 2 + Math.sin(a) * R * 0.7);
            const px = ctx2.getImageData(x, y, 1, 1).data;
            const w2 = want(hsl(i));
            if (Math.abs(px[0] - w2[0]) > 10 || Math.abs(px[1] - w2[1]) > 10 || Math.abs(px[2] - w2[2]) > 10) problems.push(`count ${count} rotation ${rotation} slice ${i}: got ${[px[0], px[1], px[2]]} want ${w2}`);
          }
          canvas.remove();
        }
      }
      return problems;
    });
    assert.deepEqual(bad, [], `slices missing or misplaced: ${bad.slice(0, 5).join(' | ')}`);
    await ctx.close();
  });

  test('labels fit their slices, and nothing is ever drawn outside the wheel', { timeout: 120_000 }, async () => {
    const { ctx, page } = await wheelPage();
    const result = await page.evaluate(async () => {
      const { createWheel } = await import('/wheel.js');
      const first = ['Mark', 'Priya', 'Tom', 'Maximilian', 'Sue', 'Wolfgang', 'Li', 'Anastasia', 'Omar', 'Ng'];
      const last = ['Ross', 'Nair-Thompson', 'B', 'Ravenscroft-Whitfield', 'Park', 'Hernandez-Gutierrez', 'Cho', 'W'.repeat(40), 'Haddad', 'Ivanov'];
      const out = [];
      for (const count of [2, 7, 50, 100]) {
        const canvas = document.createElement('canvas');
        canvas.getBoundingClientRect = () => ({ width: 1000, height: 1000 });
        document.body.append(canvas);
        const wheel = createWheel(canvas, { reducedMotion: true });
        wheel.resize();
        const slices = Array.from({ length: count }, (_, i) => ({
          id: `s${i}`,
          label: `${first[i % 10]} ${last[(i * 3) % 10].slice(0, i % 4 === 0 ? 60 : 12)}.`,
          color: ['#E69F00', '#56B4E9', '#009E73', '#F0E442', '#0072B2', '#D55E00', '#CC79A7'][i % 7],
        }));
        wheel.setSlices(slices, { animate: false });
        wheel.setRotation(0.7);
        const info = wheel.layout();
        // Any pixel outside the wheel (apart from the pointer at the top) must be transparent.
        const S = 1000;
        const R = info.radius;
        const img = canvas.getContext('2d').getImageData(0, 0, S, S).data;
        let stray = 0;
        for (let y = 0; y < S; y += 1) {
          for (let x = 0; x < S; x += 1) {
            const dx = x - S / 2;
            const dy = y - S / 2;
            if (Math.hypot(dx, dy) <= R * 1.035) continue; // the wheel and its rim
            if (Math.abs(dx) < R * 0.09 && dy < -R * 0.9) continue; // the pointer
            if (img[(y * S + x) * 4 + 3] !== 0) stray++;
          }
        }
        out.push({
          count,
          mode: info.mode,
          stray,
          labelled: info.labels.length,
          overflowing: info.labels.filter((l) => l.width > l.maxWidth + 0.5).length,
          minFont: Math.min(...info.labels.map((l) => l.fontSize)),
          truncated: info.labels.filter((l) => l.truncated).length,
          emptyText: info.labels.filter((l) => l.text === '').length,
        });
        canvas.remove();
      }
      return out;
    });
    for (const r of result) {
      assert.equal(r.stray, 0, `count ${r.count}: ${r.stray} stray pixels outside the wheel`);
      assert.equal(r.overflowing, 0, `count ${r.count}: labels wider than their slice's room`);
      assert.equal(r.labelled, r.count, `count ${r.count}: every slice is labelled`);
      assert.ok(r.minFont >= 12, `count ${r.count}: font ${r.minFont}px is too small to read on a 1000px wheel`);
      assert.equal(r.emptyText, 0, `count ${r.count}: a label was cut down to nothing`);
    }
    assert.ok(result.find((r) => r.count === 7).truncated > 0, 'very long names are cut with an ellipsis, not allowed to overflow');
    await ctx.close();
  });

  test('beyond 100 slices the slice under the pointer is called out instead of unreadable radial labels', async () => {
    const { ctx, page } = await wheelPage();
    const r = await page.evaluate(async () => {
      const { createWheel } = await import('/wheel.js');
      const canvas = document.createElement('canvas');
      canvas.getBoundingClientRect = () => ({ width: 800, height: 800 });
      document.body.append(canvas);
      const wheel = createWheel(canvas, { reducedMotion: true });
      wheel.resize();
      wheel.setSlices(Array.from({ length: 150 }, (_, i) => ({ id: `s${i}`, label: `Person ${i}`, color: '#56B4E9' })), { animate: false });
      const info = wheel.layout();
      return { mode: info.mode, labels: info.labels.length, count: info.count };
    });
    assert.deepEqual(r, { mode: 'callout', labels: 0, count: 150 });
    await ctx.close();
  });

  test('slices that join or leave animate their width, then settle', { timeout: 30_000 }, async () => {
    const { ctx, page } = await wheelPage();
    const r = await page.evaluate(async () => {
      const { createWheel } = await import('/wheel.js');
      const canvas = document.createElement('canvas');
      canvas.getBoundingClientRect = () => ({ width: 600, height: 600 });
      document.body.append(canvas);
      const wheel = createWheel(canvas, { reducedMotion: false });
      wheel.resize();
      const mk = (ids) => ids.map((id) => ({ id, label: id, color: '#56B4E9' }));
      wheel.setSlices(mk(['a', 'b', 'c']), { animate: false });
      wheel.setSlices(mk(['a', 'c']), { animate: true }); // b leaves
      const during = wheel.layout().slices.map((s) => ({ id: s.id, weight: s.weight }));
      await new Promise((res) => setTimeout(res, 1500));
      const after = wheel.layout().slices.map((s) => s.id);
      wheel.setSlices(mk(['a', 'x', 'c']), { animate: true }); // x joins in the middle
      const joining = wheel.layout().slices.find((s) => s.id === 'x').weight;
      await new Promise((res) => setTimeout(res, 1500));
      return { during, after, joining, final: wheel.layout().slices.map((s) => `${s.id}:${s.weight}`), settled: wheel.isSettled() };
    });
    assert.deepEqual(r.during.map((s) => s.id), ['a', 'b', 'c'], 'the leaving slice keeps its place while it shrinks');
    assert.equal(r.during[1].weight, 1, 'it has only just started to shrink');
    assert.deepEqual(r.after, ['a', 'c']);
    assert.ok(r.joining < 0.5, 'a new slice starts narrow');
    assert.deepEqual(r.final, ['a:1', 'x:1', 'c:1']);
    assert.equal(r.settled, true);
    await ctx.close();
  });
});

// ------------------------------------------------------------ the projector

describe('the projector page', () => {
  test('before anyone joins: the QR code, a live count, and a working join link read off the screen itself', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openScreen(ev);
    await page.locator('.qr svg').waitFor();
    assert.equal(await page.locator('#event-title').textContent(), 'Wheel Of Who?');
    assert.equal(await page.locator('#phase-line').textContent(), 'Registration is open');
    assert.equal(await page.getByText('Scan to join').count(), 1);
    assert.equal(await data(page, 'count'), '0');
    await shot(page, '01-register-empty');

    // Read the QR code the way a phone camera would: render the on-screen SVG and decode it.
    const decode = async () => {
      const img = await page.evaluate(async () => {
        const svg = document.querySelector('.qr svg');
        const el = new Image();
        el.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
        await el.decode();
        const c = document.createElement('canvas');
        c.width = c.height = 720;
        const x = c.getContext('2d');
        x.fillStyle = '#fff';
        x.fillRect(0, 0, 720, 720);
        x.drawImage(el, 0, 0, 720, 720);
        return Array.from(x.getImageData(0, 0, 720, 720).data);
      });
      return jsQR(Uint8ClampedArray.from(img), 720, 720)?.data;
    };
    const url = await decode();
    const token = await data(page, 'qr-token');
    assert.equal(url, `${w.base}/j/${ev.id}?t=${token}`, 'the QR code on screen encodes the current join link');

    // A phone follows it and signs up; the projector counts it live.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
    const pp = await phone.newPage();
    await pp.goto(url);
    await pp.getByLabel('Name', { exact: true }).fill('Mark Ross');
    await pp.getByLabel('Employee ID', { exact: true }).fill('00002991');
    await pp.getByLabel('Division', { exact: true }).selectOption('OR');
    await pp.getByRole('button', { name: 'Sign me up' }).click();
    await pp.getByRole('heading', { name: 'You are in!' }).waitFor();

    await page.getByText('person has joined').waitFor();
    assert.equal(await data(page, 'count'), '1');
    await shot(page, '02-register-one');
    assert.deepEqual(problems, []);
    await phone.close();
    await ctx.close();
  });

  test('the QR code really changes every 30 seconds, the screen shows the new one, and the countdown follows', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    // Open the projector 12 s after the event exists, so the page's own 30 s resync timer and the server's
    // 30 s rotation are out of step (opened at the same moment they would coincide and hide a broken handler).
    await sleep(12_000);
    const { ctx, page } = await openScreen(ev);
    await page.locator('.qr svg').waitFor();
    const first = await data(page, 'qr-token');

    // The countdown bar drains.
    const before = await page.locator('.qr-timer').getAttribute('value');
    await sleep(2200);
    const after = await page.locator('.qr-timer').getAttribute('value');
    assert.ok(Number(after) < Number(before), `timer ${before} -> ${after}`);

    // The server rotates the token about 30 s after creation and tells the projector. Wait for the real thing,
    // watching the server itself, then check how quickly the screen follows. (A periodic resync would
    // eventually catch up too, so "it changes eventually" proves nothing: it has to be prompt.)
    let second = first;
    const deadline = Date.now() + 45_000;
    while (second === first && Date.now() < deadline) {
      await sleep(200);
      second = await qrToken(ev);
    }
    assert.notEqual(second, first, 'the server never rotated the token');
    const rotatedAt = Date.now();
    await page.waitForFunction((t) => document.getElementById('wheel').dataset.qrToken === t, second, { timeout: 4000 });
    const lag = Date.now() - rotatedAt;
    assert.ok(lag < 2500, `the screen took ${lag} ms to show the new QR code`);

    // What is on screen is the NEW code: decode the picture, as a phone camera would.
    const decoded = await page.evaluate(async () => {
      const svg = document.querySelector('.qr svg');
      const el = new Image();
      el.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
      await el.decode();
      const c = document.createElement('canvas');
      c.width = c.height = 720;
      const x = c.getContext('2d');
      x.fillStyle = '#fff';
      x.fillRect(0, 0, 720, 720);
      x.drawImage(el, 0, 0, 720, 720);
      return Array.from(x.getImageData(0, 0, 720, 720).data);
    });
    assert.equal(jsQR(Uint8ClampedArray.from(decoded), 720, 720)?.data, `${w.base}/j/${ev.id}?t=${second}`, 'the QR on screen is the current one');
    // ...and the countdown restarted.
    assert.ok(Number(await page.locator('.qr-timer').getAttribute('value')) > 800, 'the countdown starts over after a rotation');
    // Both the new and the previous code work for a phone (the 30-60 s window).
    for (const t of [first, second]) assert.equal((await client(w.base).get(`/j/${ev.id}?t=${t}`)).headers.get('location'), `/j/${ev.id}`);
    await ctx.close();
  });

  test('live names on the wheel, no Employee ID anywhere, then the locked list and its hash', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openScreen(ev);
    await joinAll(ev);
    await page.getByText('people have joined').waitFor();
    assert.equal(await data(page, 'count'), '3');

    assert.equal((await hostCmd(ev, 'lock')).status, 200);
    await page.getByText('The list is locked').waitFor();
    const hs = await hostState(ev);
    const hash = hs.view.listHash;
    assert.match(await page.locator('.hash').textContent(), new RegExp(hash.slice(0, 12)));
    assert.match(await page.locator('#foot-list').textContent(), new RegExp(`List ${hash.slice(0, 8)}`));
    assert.equal(await page.locator('.qr').count(), 0, 'the QR code is gone once locked');

    const names = await page.locator('.entry-list li strong').allTextContents();
    assert.deepEqual([...names].sort(), ['Mark Ross', 'Priya Nair', 'Tom Baker']);
    // With room to spare (24 names or fewer) each name carries its division in words as well as colour.
    assert.deepEqual((await page.locator('.entry-list li .reason').allTextContents()).map((t) => t.trim()).sort(), ['CSSR', 'OR', 'Warehouse']);
    // The list is in wheel order: the same order the server froze at lock, not registration order.
    assert.deepEqual(names, (await wheelOrder(ev)).map((e) => e.name));

    const everything = (await bodyText(page)) + (await page.content()) + JSON.stringify(await page.evaluate(() => ({ ...document.getElementById('wheel').dataset })));
    for (const [, id] of PEOPLE) assert.ok(!everything.includes(id), `Employee ID ${id} is on the projector`);
    await shot(page, '03-locked-list');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('a full draw: spinning, the winner revealed only at the end and matching the server, then confirm, no-show, and finish', { timeout: 120_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openScreen(ev);
    await joinAll(ev);
    assert.equal((await hostCmd(ev, 'lock')).status, 200);
    await page.getByText('The list is locked').waitFor();
    const order = await wheelOrder(ev); // wheel order after the shuffle at lock

    const t0 = Date.now();
    const spin = await hostCmd(ev, 'spin');
    assert.equal(spin.status, 200);
    const d = spin.json.draw;
    await page.waitForFunction(() => document.getElementById('wheel').dataset.state === 'waiting' || document.getElementById('wheel').dataset.state === 'spinning');
    assert.equal(await page.locator('#phase-line').textContent(), 'Drawing…');
    assert.equal(await page.locator('.card .who').textContent(), 'Good luck!');
    await waitSpin(page, 'spinning'); // the 1.5 s lead-in is over and the wheel is moving
    await sleep(800);
    assert.ok(!(await bodyText(page)).includes(d.name), 'the winner is not on screen while the wheel is turning');
    const mid = Number(await data(page, 'rotation'));
    assert.ok(mid > 0.5, `the wheel is turning (rotation ${mid})`);
    await shot(page, '04-spinning');

    await waitSpin(page, 'done');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed > 8000, `the reveal came after only ${elapsed} ms: it must wait for the animation`);
    assert.ok(elapsed < 14_000, `the reveal took ${elapsed} ms`);

    // It landed where the server said.
    assert.equal(await data(page, 'winner-slot'), String(d.winnerIndex));
    assert.equal(await data(page, 'under-pointer'), order[d.winnerIndex].id, 'the slice under the pointer is the server\'s pick');
    assert.equal(order[d.winnerIndex].name, d.name);
    assert.equal(await page.locator('.card .who').textContent(), d.name);
    assert.match(await page.locator('.card .where').textContent(), new RegExp(d.division));
    assert.equal(await page.locator('.card .kicker').textContent(), 'The wheel chose');
    assert.equal(await page.locator('#phase-line').textContent(), 'Checking the winner’s ID');
    // ...and the pixels agree: the colour at the pointer is the winner's division colour.
    const px = await pixelAtPointer(page, 0.17);
    assert.ok(near(px, hex(colorForDivision(DIVISIONS.indexOf(d.division))), 8), `pixel at the pointer ${px} is not the colour of ${d.division}`);
    await shot(page, '05-winner-revealed');

    // The host rejects this one as a no-show.
    assert.equal((await hostCmd(ev, 'resolve', { resolution: 'no_show', reason: 'not in the room' })).status, 200);
    await page.getByText('No-show', { exact: true }).first().waitFor();
    assert.match(await page.locator('.card .note').textContent(), /not in the room\. Drawing again/);
    await page.waitForFunction(() => document.getElementById('wheel').dataset.count === '2');
    await sleep(900); // the slice shrinks away
    assert.equal((await page.evaluate(() => document.getElementById('wheel').dataset.count)), '2');
    assert.match(await page.locator('.results-block').first().textContent(), new RegExp(`${d.name}.*not in the room`));
    await shot(page, '06-no-show');

    // Second draw: from where the wheel stopped, over the two that are left.
    const spin2 = await hostCmd(ev, 'spin');
    const d2 = spin2.json.draw;
    assert.notEqual(d2.entryId, d.entryId);
    await waitSpin(page, 'spinning');
    assert.equal(await page.locator('.card .who').textContent(), 'Good luck!', 'the old result is cleared when the next spin starts');
    await waitSpin(page, 'done');
    const pool = await wheelOrder(ev);
    assert.equal(await data(page, 'under-pointer'), pool[d2.winnerIndex].id);
    assert.equal(await page.locator('.card .who').textContent(), d2.name);

    assert.equal((await hostCmd(ev, 'resolve', { resolution: 'confirmed' })).status, 200);
    await page.getByText('Winner confirmed').waitFor();
    assert.match(await page.locator('.results-block').first().textContent(), new RegExp(d2.name));
    await shot(page, '07-confirmed');

    // The last one standing.
    const spin3 = await hostCmd(ev, 'spin');
    assert.equal(spin3.json.draw.poolSize, 1);
    await waitSpin(page, 'done');
    assert.equal((await hostCmd(ev, 'resolve', { resolution: 'confirmed' })).status, 200);
    await page.getByRole('heading', { name: 'All done' }).waitFor();
    assert.equal(await page.locator('#phase-line').textContent(), 'All done');
    await shot(page, '08-all-done');
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('a computer with the wrong clock still plays the spin on the server\'s schedule', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    await joinAll(ev);
    await hostCmd(ev, 'lock');
    // 90 seconds fast: without clock alignment the spin would be "over" the moment it started.
    const { ctx, page } = await openScreen(ev, { skewMs: 90_000 });
    await page.getByText('The list is locked').waitFor();
    await sleep(2500); // let the ping/pong samples arrive
    const t0 = Date.now();
    const spin = await hostCmd(ev, 'spin');
    await waitSpin(page, 'spinning');
    await sleep(1200);
    assert.equal(await data(page, 'state'), 'spinning', 'a fast clock must not skip the spin');
    await waitSpin(page, 'done');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed > 8000 && elapsed < 14_000, `done after ${elapsed} ms`);
    assert.equal(await page.locator('.card .who').textContent(), spin.json.draw.name);
    await ctx.close();
  });

  test('a screen opened mid-spin, or after the spin, shows the same pick', { timeout: 90_000 }, async () => {
    const ev = await newEvent();
    await joinAll(ev);
    await hostCmd(ev, 'lock');
    const first = await openScreen(ev);
    await first.page.getByText('The list is locked').waitFor();
    const spin = await hostCmd(ev, 'spin');
    const d = spin.json.draw;
    await waitSpin(first.page, 'spinning');
    await sleep(3000);

    const late = await openScreen(ev); // joins 4 s into the spin
    assert.equal(await data(late.page, 'state'), 'spinning', 'it resumes mid-spin');
    assert.ok(!(await bodyText(late.page)).includes(d.name), 'and still does not give the winner away early');
    await Promise.all([waitSpin(first.page, 'done'), waitSpin(late.page, 'done')]);
    assert.equal(await data(late.page, 'under-pointer'), await data(first.page, 'under-pointer'));
    assert.equal(await data(late.page, 'rotation'), await data(first.page, 'rotation'), 'both screens end at exactly the same angle');
    assert.equal(await late.page.locator('.card .who').textContent(), d.name);

    // Opening one after the animation has ended shows the result straight away.
    const after = await openScreen(ev);
    assert.equal(await data(after.page, 'state'), 'done');
    assert.equal(await after.page.locator('.card .who').textContent(), d.name);
    assert.equal(await data(after.page, 'under-pointer'), await data(first.page, 'under-pointer'));
    for (const p of [first, late, after]) await p.ctx.close();
  });

  test('untrusted names are shown as text on the projector and never run', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openScreen(ev);
    const nasty = '<img src=x onerror=window.__pwned=1>';
    await join(ev, nasty, '00002991', 'OR');
    await join(ev, '<script>window.__pwned=2</script> & "q"', '00000042', 'CSSR');
    await hostCmd(ev, 'lock');
    await page.getByText('The list is locked').waitFor();
    const names = await page.locator('.entry-list li strong').allTextContents();
    assert.ok(names.includes(nasty));
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.equal(await page.locator('aside img, aside script, .panel img, .panel script').count(), 0);
    await hostCmd(ev, 'spin');
    await waitSpin(page, 'done');
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    await sleep(300);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('the log panel (key L): everything that happened, verified, no Employee IDs, head matches the footer', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openScreen(ev);
    await joinAll(ev);
    await hostCmd(ev, 'lock');
    await page.getByText('The list is locked').waitFor();
    assert.equal(await page.locator('#log').isVisible(), false);
    await page.keyboard.press('l');
    await page.locator('#log').waitFor({ state: 'visible' });
    await page.locator('.log-list li').first().waitFor();
    const lines = await page.locator('.log-list li span').allTextContents();
    assert.ok(lines.some((l) => /Mark Ross \(OR\) signed up as Mark R\./.test(l)));
    assert.ok(lines.some((l) => /^List locked with 3 people\. List hash [0-9a-f]{8}$/.test(l)));
    assert.equal(lines.at(-1), 'Event created', 'oldest entry is last');
    assert.match(await page.locator('#log-status').textContent(), /chain verified/);
    const audit = (await ev.host.get(`/api/${ev.id}/audit`)).json;
    assert.match(await page.locator('#log-status').textContent(), new RegExp(`head ${audit.chain.head.slice(0, 8)}`));
    assert.match(await page.locator('#foot-log').textContent(), new RegExp(audit.chain.head.slice(0, 8)));
    for (const [, id] of PEOPLE) assert.ok(!(await bodyText(page)).includes(id), `Employee ID ${id} in the log`);
    await shot(page, '09-log-panel');

    // It stays current while open.
    await hostCmd(ev, 'spin');
    await page.getByText(/Draw 1: .* picked from 3/).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#log').isVisible(), false);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  test('replacing the links turns the old projector into a clear message', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page } = await openScreen(ev);
    await joinAll(ev, PEOPLE.slice(0, 1));
    await hostCmd(ev, 'rotate-link');
    await page.getByRole('heading', { name: 'This projector link is no longer valid' }).waitFor({ timeout: 20_000 });
    await ctx.close();
  });

  test('a wrong or missing link says so', async () => {
    const ev = await newEvent();
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${w.base}/s/${ev.id}`);
    await page.getByRole('heading', { name: 'This projector link is not valid' }).waitFor();
    await page.goto(`${w.base}/s/zzzzzzzzzzzz`);
    await page.getByRole('heading', { name: 'This projector link is not valid' }).waitFor();
    await ctx.close();
  });
});

describe('real-world sizes', () => {
  async function fiftyPeople(ev) {
    const first = ['Mark', 'Priya', 'Tom', 'Sue', 'Omar', 'Li', 'Ana', 'Ivan', 'Nora', 'Raj'];
    const last = ['Ross', 'Nair', 'Baker', 'Park', 'Haddad', 'Cho', 'Silva', 'Petrov', 'Olsen', 'Rao'];
    const people = Array.from({ length: 50 }, (_, i) => [`${first[i % 10]} ${last[Math.floor(i / 5) % 10]}${i >= 10 && i % 10 === 0 ? ' Jr' : ''}`.replace(/ +/g, ' '), String(10000000 + i), DIVISIONS[i % 7]]);
    // The first token is reused for everyone: it is valid for 30-60 seconds.
    const token = await qrToken(ev);
    for (const [name, empId, division] of people) {
      const p = client(w.base);
      await p.get(`/j/${ev.id}?t=${token}`);
      const r = await p.post(`/api/${ev.id}/register`, { name, empId, division });
      assert.equal(r.status, 201, r.text);
    }
  }

  test('50 people on a 1080p projector: readable labels, a list that fits, nothing cut off', { timeout: 120_000 }, async () => {
    const ev = await newEvent();
    const { ctx, page, problems } = await openScreen(ev);
    await fiftyPeople(ev);
    await page.waitForFunction(() => document.getElementById('wheel').dataset.count === '50');
    await sleep(1200); // let the slices finish growing in
    await shot(page, '10-fifty-wheel');
    await hostCmd(ev, 'lock');
    await page.getByText('The list is locked').waitFor();
    await sleep(500);

    const fit = await page.evaluate(() => {
      const panel = document.getElementById('panel');
      const side = document.querySelector('.side');
      return {
        panelOverflow: panel.scrollHeight - panel.clientHeight,
        pageScrollY: document.documentElement.scrollHeight - window.innerHeight,
        pageScrollX: document.documentElement.scrollWidth - window.innerWidth,
        sideOverflow: side.scrollHeight - side.clientHeight,
        listItems: document.querySelectorAll('.entry-list li').length,
        clipped: [...document.querySelectorAll('.entry-list li')].filter((li) => li.scrollWidth > li.clientWidth + 1).length,
        wheel: document.getElementById('wheel').getBoundingClientRect().height,
      };
    });
    assert.ok(fit.panelOverflow <= 1, `the list overflows its panel by ${fit.panelOverflow}px`);
    assert.ok(fit.sideOverflow <= 1, `the side column overflows by ${fit.sideOverflow}px`);
    assert.ok(fit.pageScrollY <= 0 && fit.pageScrollX <= 0, `the page scrolls (${fit.pageScrollX}, ${fit.pageScrollY})`);
    assert.equal(fit.listItems, 50);
    assert.equal(fit.clipped, 0, `${fit.clipped} names in the locked list are cut off`);
    assert.ok(fit.wheel >= 1000, `the wheel is only ${fit.wheel}px tall on a 1080p screen`);
    await shot(page, '11-fifty-locked');

    // Text size on the wheel itself.
    const info = await page.evaluate(async () => {
      const { labelFontSize } = await import('/wheel.js');
      const c = document.getElementById('wheel');
      const S = c.clientWidth;
      return { fontPx: labelFontSize({ radius: S / 2 - S * 0.045, count: 50 }) };
    });
    assert.ok(info.fontPx >= 24, `labels are ${info.fontPx.toFixed(1)}px on a 1080p projector`);
    assert.deepEqual(problems, []);
    await ctx.close();
  });

  for (const [width, height] of [[1280, 720], [1366, 768], [3840, 2160]]) {
    test(`${width}x${height}: no scrolling, no clipped panel, a big wheel`, { timeout: 60_000 }, async () => {
      const ev = await newEvent();
      const { ctx, page } = await openScreen(ev, { viewport: { width, height } });
      await joinAll(ev);
      await page.getByText('people have joined').waitFor();
      for (const stage of ['register', 'locked', 'drawn']) {
        if (stage === 'locked') {
          await hostCmd(ev, 'lock');
          await page.getByText('The list is locked').waitFor();
        }
        if (stage === 'drawn') {
          await hostCmd(ev, 'spin');
          await waitSpin(page, 'done');
        }
        await sleep(300);
        const fit = await page.evaluate(() => {
          const panel = document.getElementById('panel');
          return {
            panelOverflow: panel.scrollHeight - panel.clientHeight,
            scrollY: document.documentElement.scrollHeight - window.innerHeight,
            scrollX: document.documentElement.scrollWidth - window.innerWidth,
            wheel: document.getElementById('wheel').getBoundingClientRect().height,
            vh: window.innerHeight,
          };
        });
        assert.ok(fit.panelOverflow <= 1, `${stage}: panel overflows by ${fit.panelOverflow}px`);
        assert.ok(fit.scrollY <= 0 && fit.scrollX <= 0, `${stage}: page scrolls`);
        assert.ok(fit.wheel >= fit.vh * 0.85, `${stage}: wheel ${fit.wheel}px on a ${fit.vh}px screen`);
      }
      await shot(page, `12-size-${width}x${height}`);
      await ctx.close();
    });
  }
});

describe('accessibility of the projector page', () => {
  test('no axe violations in the register, locked, results and log states', { timeout: 120_000 }, async () => {
    const ev = await newEvent();
    // bypassCSP only so the test can inject the checker; the CSP is verified everywhere else.
    const { ctx, page } = await openScreen(ev, { bypassCSP: true });
    const run = async () => {
      await page.waitForFunction(() => document.getAnimations().length === 0);
      await page.addScriptTag({ path: AXE });
      return page.evaluate(async () => {
        const r = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] } });
        return r.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
      });
    };
    await page.locator('.qr svg').waitFor();
    assert.deepEqual(await run(), [], 'register');
    await joinAll(ev);
    await page.getByText('people have joined').waitFor();
    await hostCmd(ev, 'lock');
    await page.getByText('The list is locked').waitFor();
    assert.deepEqual(await run(), [], 'locked list');
    await hostCmd(ev, 'spin');
    await waitSpin(page, 'done');
    assert.deepEqual(await run(), [], 'winner revealed');
    await hostCmd(ev, 'resolve', { resolution: 'no_show', reason: 'gone home' });
    await page.getByText('No-show', { exact: true }).first().waitFor();
    assert.deepEqual(await run(), [], 'no-show');
    await page.keyboard.press('l');
    await page.locator('.log-list li').first().waitFor();
    assert.deepEqual(await run(), [], 'log open');
    await ctx.close();
  });
});
