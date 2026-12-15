// Real-time check of the rotating QR: the alarm mints a token every 30 s, a
// scan is valid for 30-60 s, and the alarm stops once registration closes.
// Takes about 70 s because it waits on the real clock.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { CREATE_KEY, client, openSocket, sleep, startWorker } from './harness.js';

let w;
before(async () => {
  w = await startWorker();
}, { timeout: 120_000 });
after(async () => {
  await w?.stop();
});

async function newEvent() {
  const r = await client(w.base).req('POST', '/new', { headers: { Authorization: `Bearer ${CREATE_KEY}`, Accept: 'application/json' } });
  const { eventId, hostUrl, screenUrl } = r.json;
  const host = client(w.base);
  const screen = client(w.base);
  await host.get(new URL(hostUrl).pathname);
  await screen.get(new URL(screenUrl).pathname);
  return { id: eventId, host, screen };
}

const scan = async (ev, token) => (await client(w.base).get(`/j/${ev.id}?t=${token}`)).headers.get('location');

test('tokens rotate every 30 s; a scan lives 30-60 s; the alarm stops at lock', { timeout: 180_000 }, async () => {
  const ev = await newEvent();
  const locked = await newEvent();
  const ok = `/j/${ev.id}`;
  const expired = `/j/${ev.id}?e=expired`;

  const screenWs = openSocket(w.base, `/api/${ev.id}/ws?role=screen`, ev.screen.jar);
  const lockedScreenWs = openSocket(w.base, `/api/${locked.id}/ws?role=screen`, locked.screen.jar);
  await Promise.all([screenWs.opened, lockedScreenWs.opened]);

  // The second event gets one registrant and is locked straight away: no more rotation for it.
  const lp = client(w.base);
  const lqr = (await locked.screen.get(`/api/${locked.id}/state?role=screen`)).json.qr.token;
  await lp.get(`/j/${locked.id}?t=${lqr}`);
  await lp.post(`/api/${locked.id}/register`, { name: 'Mark Ross', empId: '00002991', division: 'OR' });
  assert.equal((await locked.host.post(`/api/${locked.id}/host/lock`, {})).status, 200);

  const first = await screenWs.waitFor((m) => m.t === 'snapshot');
  const T0 = first.qr.token;
  assert.match(T0, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(await scan(ev, T0), ok, 'a fresh token works at once');

  // ~30 s later the alarm rotates it and tells the projector.
  const m1 = await screenWs.waitFor((m) => m.t === 'token', 50_000);
  const T1 = m1.token;
  assert.notEqual(T1, T0);
  const gap1 = m1.issuedAt - first.qr.issuedAt;
  assert.ok(gap1 >= 29_000 && gap1 <= 36_000, `first rotation after ${gap1} ms`);
  assert.equal(await scan(ev, T1), ok);
  assert.equal(await scan(ev, T0), ok, 'the previous token is still accepted (30-60 s window)');
  assert.equal((await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.qr.token, T1);

  // ~30 s after that, the original token is gone for good.
  const m2 = await screenWs.waitFor((m) => m.t === 'token' && m.token !== T1, 50_000);
  const T2 = m2.token;
  const gap2 = m2.issuedAt - m1.issuedAt;
  assert.ok(gap2 >= 29_000 && gap2 <= 36_000, `second rotation after ${gap2} ms`);
  assert.equal(await scan(ev, T0), expired, 'a token older than 60 s is refused');
  assert.equal(await scan(ev, T1), ok, 'the previous token still works');
  assert.equal(await scan(ev, T2), ok);
  const lifetime = m2.issuedAt - first.qr.issuedAt;
  assert.ok(lifetime >= 59_000, `T0 was rejected ${lifetime} ms after it was minted`);

  // The locked event's projector never heard another token.
  assert.equal(lockedScreenWs.messages.filter((m) => m.t === 'token').length, 0, 'no rotation after lock');
  assert.equal((await locked.screen.get(`/api/${locked.id}/state?role=screen`)).json.qr, null);
  screenWs.close();
  lockedScreenWs.close();
});
