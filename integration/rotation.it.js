// Real-time checks of the rotating QR, run with a SHORT interval so they take
// seconds instead of minutes. Production rotates every 2 minutes (a scan is
// valid for 2-4 minutes); here the optional QR_ROTATE_MS setting makes it 8 s
// (valid 8-16 s) and every assertion is written in terms of that interval.
// A separate check, in api.it.js, proves the real default is 2 minutes.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import jsQR from 'jsqr';
import { CREATE_KEY, client, openSocket, sleep, startWorker } from './harness.js';

const ROTATE = 8000;
const TTL = 2 * ROTATE;

let w;
let browser;
before(async () => {
  w = await startWorker({ vars: { QR_ROTATE_MS: String(ROTATE) } });
  browser = await chromium.launch();
}, { timeout: 180_000 });
after(async () => {
  await browser?.close();
  await w?.stop();
});

async function newEvent() {
  const r = await client(w.base).req('POST', '/new', { headers: { Authorization: `Bearer ${CREATE_KEY}`, Accept: 'application/json' } });
  const { eventId, hostUrl, screenUrl } = r.json;
  const host = client(w.base);
  const screen = client(w.base);
  await host.get(new URL(hostUrl).pathname);
  await screen.get(new URL(screenUrl).pathname);
  return { id: eventId, host, screen, screenUrl };
}

const scan = async (ev, token) => (await client(w.base).get(`/j/${ev.id}?t=${token}`)).headers.get('location');
const currentToken = async (ev) => (await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.qr?.token;

test('the code rotates every interval, a scan lives one to two intervals, and the alarm stops at lock', { timeout: 90_000 }, async () => {
  const ev = await newEvent();
  const locked = await newEvent();
  const ok = `/j/${ev.id}`;
  const expired = `/j/${ev.id}?e=expired`;

  const screenWs = openSocket(w.base, `/api/${ev.id}/ws?role=screen`, ev.screen.jar);
  const lockedScreenWs = openSocket(w.base, `/api/${locked.id}/ws?role=screen`, locked.screen.jar);
  await Promise.all([screenWs.opened, lockedScreenWs.opened]);

  // The second event gets one registrant and is locked straight away: no more rotation for it.
  const lp = client(w.base);
  await lp.get(`/j/${locked.id}?t=${await currentToken(locked)}`);
  await lp.post(`/api/${locked.id}/register`, { name: 'Mark Ross', empId: '00002991', division: 'OR' });
  assert.equal((await locked.host.post(`/api/${locked.id}/host/lock`, {})).status, 200);

  const first = await screenWs.waitFor((m) => m.t === 'snapshot');
  const T0 = first.qr.token;
  assert.match(T0, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(first.qr.rotateMs, ROTATE, 'the server tells the projector the interval it is using');
  assert.equal(await scan(ev, T0), ok, 'a fresh token works at once');

  // One interval later the alarm rotates it and tells the projector.
  const m1 = await screenWs.waitFor((m) => m.t === 'token', ROTATE + 10_000);
  const T1 = m1.token;
  assert.notEqual(T1, T0);
  assert.equal(m1.rotateMs, ROTATE);
  const gap1 = m1.issuedAt - first.qr.issuedAt;
  assert.ok(gap1 >= ROTATE - 1000 && gap1 <= ROTATE + 6000, `first rotation after ${gap1} ms (interval ${ROTATE})`);
  assert.equal(await scan(ev, T1), ok);
  assert.equal(await scan(ev, T0), ok, 'the previous code is still accepted for another interval');
  assert.equal(await currentToken(ev), T1);

  // One more interval and the original code is gone for good.
  const m2 = await screenWs.waitFor((m) => m.t === 'token' && m.token !== T1, ROTATE + 10_000);
  const T2 = m2.token;
  const gap2 = m2.issuedAt - m1.issuedAt;
  assert.ok(gap2 >= ROTATE - 1000 && gap2 <= ROTATE + 6000, `second rotation after ${gap2} ms`);
  assert.equal(await scan(ev, T0), expired, 'a code older than two intervals is refused');
  assert.equal(await scan(ev, T1), ok, 'the previous code still works');
  assert.equal(await scan(ev, T2), ok);
  const lifetime = m2.issuedAt - first.qr.issuedAt;
  assert.ok(lifetime >= TTL - 1000, `T0 was refused ${lifetime} ms after it was minted (limit ${TTL})`);

  // The locked event's projector never heard another token.
  assert.equal(lockedScreenWs.messages.filter((m) => m.t === 'token').length, 0, 'no rotation after lock');
  assert.equal((await locked.screen.get(`/api/${locked.id}/state?role=screen`)).json.qr, null);
  screenWs.close();
  lockedScreenWs.close();
});

test('the projector shows each new code promptly, and what is on screen is the current one', { timeout: 90_000 }, async () => {
  const ev = await newEvent();
  // Open the projector a little after the event exists, so the page's own 30 s resync timer cannot line up with
  // a rotation and hide a broken token handler (a periodic resync would eventually catch up, "eventually" proves nothing).
  await sleep(2500);
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  await page.goto(ev.screenUrl);
  await page.locator('.qr svg').waitFor();
  const dataToken = () => page.locator('#wheel').getAttribute('data-qr-token');
  const first = await dataToken();
  assert.equal(first, await currentToken(ev));
  assert.match(await page.locator('.sub').textContent(), /changes every 8 seconds/, 'the screen states the real interval');

  // Wait for the server to rotate (watching the server itself), then see how fast the screen follows.
  let second = first;
  const deadline = Date.now() + ROTATE + 15_000;
  while (second === first && Date.now() < deadline) {
    await sleep(150);
    second = await currentToken(ev);
  }
  assert.notEqual(second, first, 'the server never rotated the token');
  const rotatedAt = Date.now();
  await page.waitForFunction((t) => document.getElementById('wheel').dataset.qrToken === t, second, { timeout: 4000 });
  const lag = Date.now() - rotatedAt;
  assert.ok(lag < 2500, `the screen took ${lag} ms to show the new QR code`);

  // The picture on screen decodes to the NEW code, as a phone camera would read it.
  const pixels = await page.evaluate(async () => {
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
  assert.equal(jsQR(Uint8ClampedArray.from(pixels), 720, 720)?.data, `${w.base}/j/${ev.id}?t=${second}`, 'the QR on screen is the current one');
  // The countdown bar starts over after a rotation...
  const barNow = Number(await page.locator('.qr-timer').getAttribute('value'));
  const elapsed = Date.now() - rotatedAt + 400; // time since the rotation, with a margin for polling
  const expectedAtLeast = 1000 * (1 - elapsed / ROTATE);
  assert.ok(barNow >= expectedAtLeast - 50 && barNow > 250, `the bar reads ${barNow}/1000, ${elapsed} ms after a rotation (expected at least ${Math.round(expectedAtLeast)}): it did not restart`);
  // ...and both the new and the previous code work for a phone.
  for (const t of [first, second]) assert.equal(await scan(ev, t), `/j/${ev.id}`);
  await ctx.close();
});
