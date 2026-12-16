// Hostile-input and hardening checks against the real Worker and Durable Object:
// security headers on every kind of response, the create-key throttle, refusal
// to run with weak secrets, a fuzz run over every route and role, and proof that
// deleted data is really gone from the database files.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CREATE_KEY, client, openSocket, sleep, startWorker } from './harness.js';
import { CSP, SECURITY_HEADERS } from '../src/http.js';

let w;
before(async () => {
  w = await startWorker();
}, { timeout: 180_000 });
after(async () => {
  await w?.stop();
});

// ---------------------------------------------------------------- helpers

async function newEvent(base = w.base) {
  const r = await client(base).req('POST', '/new', { headers: { Authorization: `Bearer ${CREATE_KEY}`, Accept: 'application/json' } });
  assert.equal(r.status, 201, r.text);
  const { eventId, hostUrl, screenUrl } = r.json;
  const host = client(base);
  const screen = client(base);
  await host.get(new URL(hostUrl).pathname);
  await screen.get(new URL(screenUrl).pathname);
  return { id: eventId, host, screen, hostUrl, screenUrl };
}

const qrToken = async (ev) => (await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.qr.token;

async function newPhone(ev) {
  const p = client(w.base);
  assert.equal((await p.get(`/j/${ev.id}?t=${await qrToken(ev)}`)).status, 302);
  return p;
}

const sameHeaders = (res, where) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(k), v, `${where}: missing or wrong ${k}`);
};

// -------------------------------------------------------------- the headers

describe('security headers on every kind of response', () => {
  test('pages, assets, API answers, redirects, downloads and errors all carry them', async () => {
    const ev = await newEvent();
    const phone = await newPhone(ev);
    await phone.post(`/api/${ev.id}/register`, { name: 'Mark Ross', empId: '00002991', division: 'OR' });
    const token = await qrToken(ev);
    const c = client(w.base);

    const cases = [
      ['GET /new', await c.get('/new')],
      ['POST /new, wrong key', await c.req('POST', '/new', { json: { key: 'wrong' } })],
      ['page /h/<id>', await c.get(`/h/${ev.id}`)],
      ['page /s/<id>', await c.get(`/s/${ev.id}`)],
      ['page /j/<id>', await c.get(`/j/${ev.id}`)],
      ['asset /qr.js', await c.get('/qr.js')],
      ['asset /ui.css', await c.get('/ui.css')],
      ['asset /host.js', await c.get('/host.js')],
      ['asset that does not exist', await c.get('/nothing-here.js')],
      ['a scan (redirect)', await c.get(`/j/${ev.id}?t=${token}`)],
      ['a bad scan (redirect)', await c.get(`/j/${ev.id}?t=nope`)],
      ['host link (redirect)', await client(w.base).get(new URL(ev.hostUrl).pathname)],
      ['bad host link', await c.get(`/h/${ev.id}/wrong`)],
      ['API 401', await c.get(`/api/${ev.id}/state?role=host`)],
      ['API ok (host)', await ev.host.get(`/api/${ev.id}/state?role=host`)],
      ['API 404 (unknown event)', await c.get('/api/zzzzzzzzzzzz/state?role=host')],
      ['API 404 (malformed id)', await c.get('/api/x/state')],
      ['API 400 (bad body)', await phone.req('POST', `/api/${ev.id}/register`, { body: '{nope', headers: { 'Content-Type': 'application/json' } })],
      ['audit', await ev.host.get(`/api/${ev.id}/audit`)],
      ['JSON export', await ev.host.get(`/api/${ev.id}/host/export`)],
      ['CSV export', await ev.host.get(`/api/${ev.id}/host/export?format=csv`)],
      ['unknown route', await c.get('/no/such/route/at/all')],
    ];
    for (const [where, res] of cases) {
      sameHeaders(res, where);
      assert.equal(res.headers.get('x-frame-options'), 'DENY', where);
    }
    // Pages also have the strict Content-Security-Policy, and nothing is cached.
    for (const [where, res] of cases.filter(([n]) => n.startsWith('page') || n === 'GET /new')) {
      assert.equal(res.headers.get('content-security-policy'), CSP, where);
    }
    for (const [where, res] of cases.filter(([n]) => !n.startsWith('asset'))) assert.equal(res.headers.get('cache-control'), 'no-store', where);
  });

  test('a WebSocket upgrade is refused to a cross-site page and accepted from the same origin', async () => {
    const ev = await newEvent();
    const evil = openSocket(w.base, `/api/${ev.id}/ws?role=host`, ev.host.jar, { headers: { Origin: 'https://evil.example' } });
    await assert.rejects(evil.opened, (e) => e.status === 403);
    const good = openSocket(w.base, `/api/${ev.id}/ws?role=host`, ev.host.jar, { headers: { Origin: w.base } });
    await good.opened;
    good.close();
  });
});

// ------------------------------------------------------------ the create key

describe('the create key', () => {
  test('guessing is slowed down: after 10 wrong tries even the right key is refused for a while', { timeout: 90_000 }, async () => {
    const own = await startWorker(); // its own worker: the counts must not leak into the other tests
    try {
      const c = client(own.base);
      for (let i = 0; i < 10; i++) {
        const r = await c.req('POST', '/new', { json: { key: `wrong-guess-${i}-0123456789` } });
        assert.equal(r.status, 401, `try ${i + 1}`);
      }
      const eleventh = await c.req('POST', '/new', { json: { key: 'one-more-wrong-guess-0123456789' } });
      assert.equal(eleventh.status, 429);
      assert.ok(Number(eleventh.headers.get('retry-after')) > 0, 'says when to try again');
      assert.equal(eleventh.json.error, 'rate_limited');
      sameHeaders(eleventh, '429 from /new');

      const rightButBlocked = await c.req('POST', '/new', { json: { key: CREATE_KEY }, headers: { Accept: 'application/json' } });
      assert.equal(rightButBlocked.status, 429, 'the right key does not get past the block');
      assert.equal((await c.get('/new')).status, 200, 'the form itself is still shown');
    } finally {
      await own.stop();
    }
  });

  test('a correct key never counts against you', { timeout: 60_000 }, async () => {
    const own = await startWorker();
    try {
      for (let i = 0; i < 15; i++) {
        const r = await client(own.base).req('POST', '/new', { json: { key: CREATE_KEY }, headers: { Accept: 'application/json' } });
        assert.equal(r.status, 201, `creation ${i + 1}`);
      }
    } finally {
      await own.stop();
    }
  });

  test('the Worker refuses to run with weak secrets: a short create key, a short master secret', { timeout: 90_000 }, async () => {
    const shortKey = await startWorker({ vars: { CREATE_KEY: 'x'.repeat(23) }, anyStatusIsReady: true });
    try {
      const r = await client(shortKey.base).req('POST', '/new', { json: { key: 'x'.repeat(23) } });
      assert.equal(r.status, 500);
      assert.equal(r.json.error, 'not_configured');
    } finally {
      await shortKey.stop();
    }
    const shortMaster = await startWorker({ vars: { MASTER_SECRET: 'm'.repeat(31) }, anyStatusIsReady: true });
    try {
      const r = await client(shortMaster.base).req('POST', '/new', { json: { key: CREATE_KEY } });
      assert.equal(r.status, 500, 'no event, no links, with a weak master secret');
      assert.equal(r.json.error, 'not_configured');
    } finally {
      await shortMaster.stop();
    }
  });
});

// ------------------------------------------------------------------- the fuzz

describe('hostile requests never break anything', () => {
  /** Hostile bodies of every shape. */
  const bodies = [
    '', '{', '}', '[]', '{}', 'null', '0', 'true', '"x"', '123456789012345678901234567890', '[[[[[[[[[[]]]]]]]]]]',
    '[' .repeat(900) + ']'.repeat(900),
    '{"__proto__":{"polluted":1}}', '{"constructor":{"prototype":{"polluted":1}}}', '{"a":{"__proto__":{"x":1}}}',
    '{"name":"\\u0000"}', '{"name":"\\ud800"}', '{"name":"\\u202e\\u200b"}', '{"name":"' + 'A'.repeat(1500) + '"}', '{"name":"' + '\u{1F600}'.repeat(300) + '"}',
    '{"name":null,"empId":null,"division":null}', '{"name":[],"empId":{},"division":[[]]}', '{"name":1,"empId":2991,"division":3}',
    '{"empId":["00002991"]}', '{"empId":"00002991\\u0000"}', '{"empId":"\\uff10\\uff10\\uff10\\uff10\\uff12\\uff19\\uff19\\uff11"}',
    '{"division":{"toString":"x"}}', '{"division":"OR\\u0000"}', '{"name":"x","empId":"00002991","division":"OR","deviceId":"forged"}',
    '{"entryId":"../../x","reason":"r"}', '{"entryId":{"$ne":null},"reason":"r"}', '{"reason":"' + 'r'.repeat(1900) + '"}',
    '{"resolution":"confirmed","reason":{"a":1}}', '{"resolution":["no_show"]}', '{"confirm":["DELETE"]}', '{"confirm":"DELETE\\u0000"}',
    '{"divisions":"OR"}', '{"divisions":[1,2,3]}', '{"divisions":[null]}', '{"divisions":["a","a"]}', '{"divisions":[' + '"d",'.repeat(400) + '"d"]}',
    '{"ban":"yes","entryId":"x","reason":"y"}', "{'single':'quotes'}", '<script>alert(1)</script>', "'; DROP TABLE entry; --", '{"name":"\'); DROP TABLE entry; --"}',
    '\u{1F600}'.repeat(400), '﻿{"name":"bom"}', '{"a":1}{"b":2}', '{"name":"a"} trailing',
  ];
  const contentTypes = [undefined, 'application/json', 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/json; charset=utf-16', 'x'.repeat(300)];
  const methods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'];
  const hostCmds = ['lock', 'unlock', 'spin', 'resolve', 'remove', 'divisions', 'rotate-link', 'purge', 'export', 'nonsense', '', '..', '%2e%2e', 'lock%00', 'LOCK', 'lock/extra'];

  const assertSane = (res, where) => {
    assert.ok(res.status < 500, `${where}: server error ${res.status}: ${res.text.slice(0, 200)}`);
    assert.ok(!/node_modules|\.js:\d+|at [A-Za-z.<>]+ \(|Error: |stack/i.test(res.text), `${where}: leaks internals: ${res.text.slice(0, 200)}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${where}: missing nosniff`);
  };

  async function checkEventHealthy(ev, label) {
    const hs = await ev.host.get(`/api/${ev.id}/state?role=host`);
    assert.equal(hs.status, 200, `${label}: host state`);
    const audit = (await ev.host.get(`/api/${ev.id}/audit`)).json;
    assert.equal(audit.chain.ok, true, `${label}: the audit chain must still verify`);
    for (const e of hs.json.view.entries) assert.match(e.empId, /^[0-9]{8}$/, `${label}: stored ID is not 8 digits`);
    const liveIds = hs.json.view.entries.filter((e) => e.status !== 'removed').map((e) => e.empId);
    assert.equal(new Set(liveIds).size, liveIds.length, `${label}: duplicate live Employee ID`);
    const text = JSON.stringify(audit);
    assert.ok(!/emp_?id/i.test(text), `${label}: an Employee ID field reached the audit log`);
    return hs.json;
  }

  test('anonymous callers: every route, method, body, content type and path', { timeout: 180_000 }, async () => {
    const ev = await newEvent();
    const phone = await newPhone(ev);
    await phone.post(`/api/${ev.id}/register`, { name: 'Mark Ross', empId: '00002991', division: 'OR' });
    const anon = client(w.base);
    let sent = 0;
    const routes = [
      ...['state?role=host', 'state?role=screen', 'state?role=phone', 'me', 'register', 'edit', 'audit', 'ws?role=host'].map((r) => `/api/${ev.id}/${r}`),
      ...hostCmds.map((c) => `/api/${ev.id}/host/${c}`),
      `/h/${ev.id}`, `/s/${ev.id}`, `/j/${ev.id}`, `/j/${ev.id}?t=x`, `/h/${ev.id}/token`,
    ]; // (/new is fuzzed on its own worker below: failed guesses trip the create-key throttle for this one)
    for (const path of routes) {
      for (const method of methods) {
        for (const body of method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? [undefined] : bodies) {
          const ct = contentTypes[sent % contentTypes.length];
          const res = await anon.req(method, path, { body, headers: ct ? { 'Content-Type': ct } : {} });
          assertSane(res, `${method} ${path} body ${JSON.stringify(body)?.slice(0, 40)}`);
          sent++;
        }
      }
    }
    // The same callers, but hostile paths, queries and cookies.
    const weird = [
      `/api/${ev.id}/../../etc/passwd`, `/api/${ev.id}/%2e%2e/%2e%2e`, `/api/${ev.id}//host//lock`, `/api/${ev.id}/host/lock%00`, `/api/${ev.id}/` + 'a'.repeat(9000),
      `/api/${ev.id}/state?role=__proto__`, `/api/${ev.id}/state?role[]=host`, `/api/${ev.id}/state?role=host&role=screen`, `/api/${ev.id}/host/export?format=csv&sheet=<script>`,
      `/j/${ev.id}?t=${'x'.repeat(5000)}`, `/j/${ev.id}?t[]=a&t[]=b`, `/j/${ev.id}?t=%00%ff`, `/api/éè/state`, `/api/${'a'.repeat(200)}/state`, `/%2f%2f%2f`, `/api`, `/api/`, `/h/`, `/s//`,
    ];
    for (const path of weird) {
      const res = await anon.get(path);
      assertSane(res, `GET ${path.slice(0, 60)}`);
      sent++;
    }
    for (const cookie of ['', 'a', '=', ';;;', 'wow_h_x=y', `wow_d_${ev.id}=` + 'a'.repeat(8000), `wow_t_${ev.id}=a.b.c`, `wow_h_${ev.id}=` + 'é', `wow_d_${ev.id}=x.y; wow_d_${ev.id}=z.w`, '__proto__=1; constructor=2']) {
      const res = await anon.req('GET', `/api/${ev.id}/state?role=host`, { headers: { Cookie: cookie } });
      assertSane(res, `cookie ${cookie.slice(0, 30)}`);
      // 401, or 429 once the failed-attempt limiter has already been tripped by the thousands of bad requests above.
      assert.ok(res.status === 401 || res.status === 429, `garbage cookies are never accepted (got ${res.status})`);
      sent++;
    }
    assert.ok(sent > 1500, `only ${sent} requests were sent`);
    const hs = await checkEventHealthy(ev, 'anonymous fuzz');
    assert.equal(hs.view.phase, 'REGISTRATION', 'an anonymous caller changed the phase');
    assert.equal(hs.view.entries.length, 1, 'an anonymous caller changed who is on the list');
    console.log(`  (${sent} anonymous hostile requests, none broke anything)`);
  });

  test('/new with hostile bodies: nothing is created, nothing breaks, and the throttle takes over', { timeout: 120_000 }, async () => {
    const own = await startWorker();
    try {
      const c = client(own.base);
      let sent = 0;
      for (const body of bodies) {
        for (const ct of ['application/json', 'application/x-www-form-urlencoded', 'text/plain', undefined]) {
          const res = await c.req('POST', '/new', { body, headers: ct ? { 'Content-Type': ct } : {} });
          assertSane(res, `POST /new ${JSON.stringify(body).slice(0, 40)}`);
          assert.ok([400, 401, 413, 429].includes(res.status), `unexpected ${res.status} for ${JSON.stringify(body).slice(0, 40)}`);
          sent++;
        }
      }
      for (const method of ['PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
        const res = await c.req(method, '/new');
        assertSane(res, `${method} /new`);
        assert.equal(res.status, 405);
      }
      // A huge body is refused before it is read in full.
      const huge = await c.req('POST', '/new', { body: 'k'.repeat(10_000), headers: { 'Content-Type': 'text/plain' } });
      assert.ok([413, 429].includes(huge.status));
      console.log(`  (${sent} hostile /new requests, nothing created)`);
    } finally {
      await own.stop();
    }
  });

  test('a phone with a valid ticket: hostile registration and edit bodies', { timeout: 120_000 }, async () => {
    const ev = await newEvent();
    const phone = await newPhone(ev);
    let sent = 0;
    for (const route of ['register', 'edit']) {
      for (const body of bodies) {
        // The per-device limit (10/min) would answer 429 after a few; both outcomes must be sane. Use a fresh phone per batch.
        if (sent % 8 === 0) {
          const p2 = await newPhone(ev);
          Object.assign(phone, { jar: p2.jar, req: p2.req, get: p2.get, post: p2.post });
        }
        const res = await phone.req('POST', `/api/${ev.id}/${route}`, { body, headers: { 'Content-Type': 'application/json' } });
        assertSane(res, `phone ${route} ${JSON.stringify(body).slice(0, 40)}`);
        assert.ok([200, 201, 400, 401, 403, 404, 409, 413, 422, 429].includes(res.status), `unexpected status ${res.status}`);
        sent++;
      }
    }
    const hs = await checkEventHealthy(ev, 'phone fuzz');
    for (const e of hs.view.entries) {
      assert.ok(!/[\u0000-\u001f‪-‮​]/.test(e.name), 'a control or bidi character reached a stored name');
      assert.ok(Array.from(e.name).length <= 60);
    }
    console.log(`  (${sent} hostile sign-up bodies; ${hs.view.entries.length} entries stored, all clean)`);
  });

  test('the host: hostile command bodies leave the event consistent (even when some are accidentally valid)', { timeout: 180_000 }, async () => {
    const ev = await newEvent();
    for (const [n, id, d] of [['Mark Ross', '00002991', 'OR'], ['Priya Nair', '00000042', 'CSSR'], ['Tom Baker', '12345678', 'Warehouse']]) {
      const p = await newPhone(ev);
      await p.post(`/api/${ev.id}/register`, { name: n, empId: id, division: d });
    }
    let sent = 0;
    // Everything except rotate-link and purge (those would end the session this test is using).
    for (const cmd of ['lock', 'unlock', 'spin', 'resolve', 'remove', 'divisions']) {
      for (const body of bodies) {
        const res = await ev.host.req('POST', `/api/${ev.id}/host/${cmd}`, { body, headers: { 'Content-Type': 'application/json' } });
        assertSane(res, `host ${cmd} ${JSON.stringify(body).slice(0, 40)}`);
        sent++;
      }
    }
    // Purge must refuse everything that is not exactly the typed word.
    for (const body of bodies) {
      const res = await ev.host.req('POST', `/api/${ev.id}/host/purge`, { body, headers: { 'Content-Type': 'application/json' } });
      assertSane(res, 'purge');
      assert.notEqual(res.status, 200, `purge accepted ${JSON.stringify(body).slice(0, 60)}`);
      sent++;
    }
    const hs = await checkEventHealthy(ev, 'host fuzz');
    assert.notEqual(hs.view.phase, 'PURGED', 'hostile bodies must never delete the event');
    // The rules still hold: no draw without a lock, and an open draw blocks another.
    assert.ok(['REGISTRATION', 'LOCKED', 'DRAWN', 'FINISHED'].includes(hs.view.phase));
    if (hs.view.phase === 'DRAWN') assert.equal((await ev.host.post(`/api/${ev.id}/host/spin`, {})).json.error, 'draw_pending');
    console.log(`  (${sent} hostile host commands; the event ended in phase ${hs.view.phase}, chain intact)`);
  });

  test('WebSocket frames of every kind: binary, huge, malformed, unknown', { timeout: 60_000 }, async () => {
    const ev = await newEvent();
    const phone = await newPhone(ev);
    for (const [role, jar] of [['host', ev.host.jar], ['screen', ev.screen.jar], ['phone', phone.jar]]) {
      const sock = openSocket(w.base, `/api/${ev.id}/ws?role=${role}`, jar);
      await sock.opened;
      for (const frame of ['', 'x', '{', 'null', '[]', '{"t":null}', '{"t":{"toString":1}}', '{"t":"__proto__"}', '{"t":"ping","c":{"a":1}}', '{"t":"ping","c":1e999}', '{"t":"snapshot"}'.repeat(3)]) {
        try {
          sock.send(frame);
        } catch {
          break;
        }
      }
      sock.ws.send(Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]), { binary: true }); // invalid UTF-8 as a binary frame
      await sleep(400);
      sock.close();
    }
    sock_closed: {
      const big = openSocket(w.base, `/api/${ev.id}/ws?role=host`, ev.host.jar);
      await big.opened;
      big.ws.send('x'.repeat(100_000));
      assert.equal(await big.waitClosed(5000), 1009, 'an oversized frame closes the socket');
      break sock_closed;
    }
    await checkEventHealthy(ev, 'websocket fuzz');
  });
});

// --------------------------------------------------- deleted data is really gone

describe('deleting the data really deletes it', () => {
  /** Every byte of every file under a folder, as one string (latin1 keeps byte values intact for searching). */
  function filesText(dir) {
    let out = '';
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) out += filesText(p);
      else if (st.size < 64 * 1024 * 1024) out += readFileSync(p).toString('latin1');
    }
    return out;
  }
  const bytes = (s) => Buffer.from(s, 'utf8').toString('latin1');

  test('after "delete everything", no name, Employee ID or reason can be found in the database files', { timeout: 90_000 }, async () => {
    const own = await startWorker();
    try {
      const ev = await newEvent(own.base);
      const NAME = 'Zzyzx Sentinelname';
      const ID = '77771234';
      const REASON = 'reason-sentinel-pangram-quux';
      const p = client(own.base);
      const tok = (await ev.screen.get(`/api/${ev.id}/state?role=screen`)).json.qr.token;
      await p.get(`/j/${ev.id}?t=${tok}`);
      assert.equal((await p.post(`/api/${ev.id}/register`, { name: NAME, empId: ID, division: 'OR' })).status, 201);
      await ev.host.post(`/api/${ev.id}/host/lock`, {});
      const spin = await ev.host.post(`/api/${ev.id}/host/spin`, {});
      assert.equal(spin.status, 200);
      await ev.host.post(`/api/${ev.id}/host/resolve`, { resolution: 'no_show', reason: REASON });

      // Control: the sentinels really are in the files while the event exists (proves this search works).
      await sleep(500);
      const before = filesText(own.persist);
      assert.ok(before.includes(bytes(NAME)), 'control: the name should be in the database files before deleting');
      assert.ok(before.includes(bytes(ID)), 'control: the Employee ID should be in the database files before deleting');

      const purge = await ev.host.post(`/api/${ev.id}/host/purge`, { confirm: 'DELETE' });
      assert.equal(purge.status, 200, purge.text);
      await sleep(1500);
      const after = filesText(own.persist);
      const found = [NAME, ID, REASON, 'Sentinelname'].filter((s) => after.includes(bytes(s)));
      assert.deepEqual(found, [], `still present in the database files after deleting: ${found.join(', ')}`);
    } finally {
      await own.stop();
    }
  });
});
