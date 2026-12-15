// State lives in SQLite, so killing the process loses nothing: after a restart
// the same cookies still work and the event carries on exactly where it was.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREATE_KEY, client, openSocket, startWorker } from './harness.js';

test('an event survives a hard restart of the runtime', { timeout: 240_000 }, async () => {
  const persistDir = mkdtempSync(join(tmpdir(), 'wow-persist-'));
  let w1;
  let w2;
  try {
    w1 = await startWorker({ persistDir });
    const r = await client(w1.base).req('POST', '/new', { headers: { Authorization: `Bearer ${CREATE_KEY}`, Accept: 'application/json' } });
    const { eventId: id, hostUrl, screenUrl } = r.json;
    const hostJar = client(w1.base);
    const screenJar = client(w1.base);
    await hostJar.get(new URL(hostUrl).pathname);
    await screenJar.get(new URL(screenUrl).pathname);

    // A second event stays in REGISTRATION to prove the QR token survives too.
    const r2 = await client(w1.base).req('POST', '/new', { headers: { Authorization: `Bearer ${CREATE_KEY}`, Accept: 'application/json' } });
    const open = r2.json;
    const openScreen = client(w1.base);
    await openScreen.get(new URL(open.screenUrl).pathname);
    const openToken = (await openScreen.get(`/api/${open.eventId}/state?role=screen`)).json.qr.token;

    const people = [['Mark Ross', '00002991'], ['Priya Nair', '00000042'], ['Tom Baker', '12345678']];
    const phones = [];
    for (const [name, empId] of people) {
      const p = client(w1.base);
      const qr = (await screenJar.get(`/api/${id}/state?role=screen`)).json.qr.token;
      await p.get(`/j/${id}?t=${qr}`);
      assert.equal((await p.post(`/api/${id}/register`, { name, empId, division: 'OR' })).status, 201);
      phones.push(p);
    }
    assert.equal((await hostJar.post(`/api/${id}/host/lock`, {})).status, 200);
    const spin = await hostJar.post(`/api/${id}/host/spin`, {});
    assert.equal(spin.status, 200);
    const before = (await hostJar.get(`/api/${id}/state?role=host`)).json;
    assert.equal(before.view.phase, 'DRAWN');
    const auditBefore = (await hostJar.get(`/api/${id}/audit`)).json;
    assert.equal(auditBefore.chain.ok, true);

    await w1.stop(); // hard kill
    w1 = null;
    w2 = await startWorker({ persistDir });

    // Same cookies, new process (and new port).
    const host = client(w2.base, hostJar.jar);
    const screen = client(w2.base, screenJar.jar);
    const after = (await host.get(`/api/${id}/state?role=host`)).json;
    assert.equal(after.view.phase, 'DRAWN');
    assert.deepEqual(after.view.entries, before.view.entries, 'entries, labels, slots and IDs are identical');
    assert.equal(after.view.entries.find((e) => e.name === 'Mark Ross').empId, '00002991', 'leading zeros survived the database');
    assert.equal(after.view.listHash, before.view.listHash);
    assert.deepEqual(after.view.pendingDraw.params, before.view.pendingDraw.params);
    assert.equal(after.view.pendingDraw.winnerIndex, spin.json.draw.winnerIndex, 'the pick did not change');
    assert.equal(after.head, before.head, 'audit chain head is unchanged');

    const auditAfter = (await host.get(`/api/${id}/audit`)).json;
    assert.equal(auditAfter.chain.ok, true);
    assert.deepEqual(auditAfter.records, auditBefore.records);

    // Phones' device cookies still identify them.
    const me = await client(w2.base, phones[0].jar).get(`/api/${id}/me`);
    assert.equal(me.json.entry.name, 'Mark Ross');
    assert.equal(me.json.entry.empId, '00002991');

    // Still enforced after restart: no re-roll, no late joiners.
    assert.equal((await host.post(`/api/${id}/host/spin`, {})).json.error, 'draw_pending');
    const late = client(w2.base);
    assert.equal((await late.get(`/j/${id}?t=whatever`)).headers.get('location'), `/j/${id}?e=closed`);

    // The projector reconnects mid-draw and is told what is happening.
    const sock = openSocket(w2.base, `/api/${id}/ws?role=screen`, screen.jar);
    await sock.opened;
    const snap = await sock.waitFor((m) => m.t === 'snapshot');
    assert.equal(snap.view.pendingDraw.winnerIndex, spin.json.draw.winnerIndex);
    sock.close();

    // And the host can finish the draw.
    const resolved = await host.post(`/api/${id}/host/resolve`, { resolution: 'confirmed' });
    assert.equal(resolved.status, 200, resolved.text);
    assert.equal((await host.get(`/api/${id}/state?role=host`)).json.view.winners.length, 1);

    // The still-open event kept its QR token across the restart.
    const openScreen2 = client(w2.base, openScreen.jar);
    const tokenAfter = (await openScreen2.get(`/api/${open.eventId}/state?role=screen`)).json.qr?.token;
    assert.ok(tokenAfter, 'a QR token exists after restart');
    const scanned = await client(w2.base).get(`/j/${open.eventId}?t=${tokenAfter}`);
    assert.equal(scanned.headers.get('location'), `/j/${open.eventId}`);
    assert.ok(openToken, 'sanity');
  } finally {
    await w1?.stop();
    await w2?.stop();
    rmSync(persistDir, { recursive: true, force: true });
  }
});
