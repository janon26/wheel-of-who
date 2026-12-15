import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  DEVICE_ID_RE,
  MIN_CREATE_KEY,
  MIN_MASTER_SECRET,
  deriveLinkToken,
  newDeviceId,
  secretIsUsable,
  signDevice,
  signTicket,
  verifyDevice,
  verifyLinkToken,
  verifyTicket,
} from '../src/auth.js';
import { TICKET_TTL_MS } from '../src/core/state.js';

const SECRET = 'test-master-secret-0123456789-abcdefghij';
const ID = 'EventId_1234';
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('link tokens', () => {
  test('hostToken = base64url(HMAC-SHA256(secret, eventId + ":host:" + epoch))', async () => {
    const expected = b64url(createHmac('sha256', SECRET).update(`${ID}:host:0`).digest());
    assert.equal(await deriveLinkToken(SECRET, ID, 'host', 0), expected);
    const expectedScreen = b64url(createHmac('sha256', SECRET).update(`${ID}:screen:3`).digest());
    assert.equal(await deriveLinkToken(SECRET, ID, 'screen', 3), expectedScreen);
  });

  test('host and screen tokens differ, as do events, epochs and secrets', async () => {
    const base = await deriveLinkToken(SECRET, ID, 'host', 0);
    assert.notEqual(await deriveLinkToken(SECRET, ID, 'screen', 0), base);
    assert.notEqual(await deriveLinkToken(SECRET, 'OtherEvent1', 'host', 0), base);
    assert.notEqual(await deriveLinkToken(SECRET, ID, 'host', 1), base);
    assert.notEqual(await deriveLinkToken('another-secret-0123456789', ID, 'host', 0), base);
  });

  test('verify accepts the right token and rejects every other kind', async () => {
    const host = await deriveLinkToken(SECRET, ID, 'host', 0);
    assert.equal(await verifyLinkToken(SECRET, ID, 'host', 0, host), true);
    assert.equal(await verifyLinkToken(SECRET, ID, 'screen', 0, host), false, 'host token is not a screen token');
    assert.equal(await verifyLinkToken(SECRET, ID, 'host', 1, host), false, 'rotating the epoch kills the old link');
    for (const bad of ['', 'x', host + 'a', host.slice(1), undefined, null, 5, 'a'.repeat(500)]) {
      assert.equal(await verifyLinkToken(SECRET, ID, 'host', 0, bad), false, String(bad));
    }
  });

  test('an unknown role cannot be derived', async () => {
    await assert.rejects(deriveLinkToken(SECRET, ID, 'admin', 0));
  });

  test('secret usability: long enough, and a string', () => {
    assert.equal(secretIsUsable(SECRET), true);
    for (const s of [undefined, '', 'short', 5, null, {}, ['x'.repeat(40)]]) assert.equal(secretIsUsable(s), false);
  });

  test('minimum lengths: 32 for the master secret, 24 for the create key (the setup makes 64 characters)', () => {
    assert.equal(MIN_MASTER_SECRET, 32);
    assert.equal(MIN_CREATE_KEY, 24);
    assert.equal(secretIsUsable('x'.repeat(31)), false);
    assert.equal(secretIsUsable('x'.repeat(32)), true);
    assert.equal(secretIsUsable('x'.repeat(23), MIN_CREATE_KEY), false);
    assert.equal(secretIsUsable('x'.repeat(24), MIN_CREATE_KEY), true);
    // What the setup instructions generate (48 random bytes as base64url) comfortably passes both.
    const generated = Buffer.from(Array.from({ length: 48 }, (_, i) => i * 5)).toString('base64url');
    assert.equal(generated.length, 64);
    assert.equal(secretIsUsable(generated), true);
    assert.equal(secretIsUsable(generated, MIN_CREATE_KEY), true);
  });
});

describe('device cookie', () => {
  test('round trips and is bound to the event', async () => {
    const id = newDeviceId();
    assert.match(id, DEVICE_ID_RE);
    const cookie = await signDevice(SECRET, ID, id);
    assert.equal(await verifyDevice(SECRET, ID, cookie), id);
    assert.equal(await verifyDevice(SECRET, 'OtherEvent1', cookie), null);
    assert.equal(await verifyDevice('another-secret-0123456789', ID, cookie), null);
  });

  test('forged, truncated and malformed values are rejected', async () => {
    const id = newDeviceId();
    const cookie = await signDevice(SECRET, ID, id);
    const [, sig] = cookie.split('.');
    for (const bad of [id, `${id}.`, `${id}.AAAA`, `${newDeviceId()}.${sig}`, `${cookie}.x`, '', 'a.b', undefined, null, 7]) {
      assert.equal(await verifyDevice(SECRET, ID, bad), null, String(bad));
    }
  });

  test('device ids are unique', () => {
    assert.equal(new Set(Array.from({ length: 500 }, newDeviceId)).size, 500);
  });
});

describe('ticket cookie', () => {
  const T0 = 1_700_000_000_000;

  test('is valid for 5 minutes from the scan, not a moment longer', async () => {
    const id = newDeviceId();
    const ticket = await signTicket(SECRET, ID, id, T0);
    assert.deepEqual(await verifyTicket(SECRET, ID, ticket, T0), { deviceId: id, issuedAt: T0 });
    assert.notEqual(await verifyTicket(SECRET, ID, ticket, T0 + TICKET_TTL_MS - 1), null);
    assert.equal(await verifyTicket(SECRET, ID, ticket, T0 + TICKET_TTL_MS), null);
    assert.equal(await verifyTicket(SECRET, ID, ticket, T0 - 1), null, 'not valid before it was issued');
  });

  test('is bound to its device, event and issue time', async () => {
    const id = newDeviceId();
    const ticket = await signTicket(SECRET, ID, id, T0);
    const [d, t, sig] = ticket.split('.');
    assert.equal(await verifyTicket(SECRET, 'OtherEvent1', ticket, T0), null);
    assert.equal(await verifyTicket(SECRET, ID, `${newDeviceId()}.${t}.${sig}`, T0), null, 'cannot swap in another device');
    assert.equal(await verifyTicket(SECRET, ID, `${d}.${T0 + 100_000}.${sig}`, T0 + 100_000), null, 'cannot extend the issue time');
  });

  test('malformed tickets are rejected', async () => {
    for (const bad of ['', 'a.b', 'a.b.c.d', undefined, null, `${newDeviceId()}.abc.sig`, `${newDeviceId()}.${T0}.`]) {
      assert.equal(await verifyTicket(SECRET, ID, bad, T0), null, String(bad));
    }
  });
});
