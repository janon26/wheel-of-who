import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  backoffDelay,
  canEdit,
  errorMessage,
  fieldMessage,
  firstInvalid,
  parseEventId,
  precheck,
  scanMessage,
  screenFor,
  shouldApply,
  shouldApplySnapshot,
  statusFor,
  youWon,
} from '../public/join-logic.js';
import { DIVISIONS } from '../src/core/validate.js';

const me = { id: 'e1', name: 'Mark Ross', label: 'Mark R.', division: 'OR', status: 'active' };
const base = {
  id: 'ev', name: 'Friday', phase: 'REGISTRATION', divisions: [...DIVISIONS], registeredCount: 3,
  me: null, banned: false, lockedAt: null, listHash: null, drawCount: 0, winners: [], noShows: [], pendingWinner: null,
};
const v = (over) => ({ ...base, ...over });

describe('event id', () => {
  test('parses /j/<id> in the shape the server accepts', () => {
    assert.equal(parseEventId('/j/ugvMaLhygbWu'), 'ugvMaLhygbWu');
    assert.equal(parseEventId('/j/ugvMaLhygbWu/'), 'ugvMaLhygbWu');
    for (const bad of ['/j/short', '/j/', '/h/ugvMaLhygbWu', '/j/has space12', '/j/a.b.c.d.e.f.g', '/j/ugvMaLhygbWu/extra', '', '/']) {
      assert.equal(parseEventId(bad), null, bad);
    }
  });
});

describe('messages', () => {
  test('every code the server can return for a field has a specific message', () => {
    for (const code of ['name_required', 'name_invalid', 'name_too_long', 'name_looks_like_id', 'emp_id_required', 'emp_id_invalid', 'emp_id_not_text', 'division_required', 'division_invalid']) {
      assert.notEqual(fieldMessage(code), 'Please check this field.', code);
    }
    assert.equal(fieldMessage('something_new'), 'Please check this field.');
  });

  test('the "ID already used" message sends people to the host, as designed', () => {
    assert.equal(errorMessage('emp_id_taken'), 'That ID is already registered. Please see the host.');
  });

  test('every top-level error has a human message and unknown codes fall back politely', () => {
    for (const code of ['emp_id_taken', 'device_has_entry', 'device_banned', 'registration_closed', 'ticket_required', 'rate_limited', 'body_too_large', 'purged', 'unauthorized', 'internal', 'network', 'no_such_event']) {
      assert.match(errorMessage(code), /\S{3}/);
      assert.ok(!errorMessage(code).includes('_'), `${code} leaks a code name`);
    }
    assert.equal(errorMessage('made_up'), 'Something went wrong. Please try again.');
    assert.equal(errorMessage(undefined), 'Something went wrong. Please try again.');
  });

  test('messages never mention internals', () => {
    const all = ['ticket_required', 'rate_limited', 'internal', 'bad_origin'].map(errorMessage).join(' ');
    assert.ok(!/ticket|cookie|token|HMAC|500|403|401/i.test(all.replace('scan the QR code', '')), all);
  });

  test('scan messages: expired, closed, and first visit', () => {
    assert.match(scanMessage('expired').title, /expired/);
    assert.match(scanMessage('closed').title, /closed/);
    assert.match(scanMessage(null).title, /Scan the QR code/);
    assert.match(scanMessage('whatever').title, /Scan the QR code/);
  });

  test('the messages are patient and tell people what to do, with no time pressure and no jargon', () => {
    const text = ['expired', 'closed', null].map((r) => { const m = scanMessage(r); return `${m.title} ${m.body}`; }).join(' ');
    assert.ok(!/\b\d+ seconds\b|hurry|quickly|fast\b|before it|ticket|token|cookie/i.test(text), text);
    assert.match(scanMessage('expired').body, /not a problem/i, 'reassures');
    assert.match(scanMessage('expired').body, /screen/, 'says where to look');
    assert.match(scanMessage(null).body, /camera/, 'says what to open');
    assert.match(scanMessage(null).body, /tap the link/i, 'says what happens next');
  });
});

describe('local pre-check', () => {
  const ok = { name: 'Mark Ross', empId: '00002991', division: 'OR' };

  test('a good form passes, and the leading zeros are untouched', () => {
    assert.deepEqual(precheck(ok, DIVISIONS), {});
    assert.deepEqual(precheck({ ...ok, empId: ' 00002991 ' }, DIVISIONS), {}, 'surrounding spaces are trimmed');
  });

  test('flags each bad field', () => {
    assert.deepEqual(precheck({ name: '  ', empId: '123', division: '' }, DIVISIONS), {
      name: 'name_required',
      empId: 'emp_id_invalid',
      division: 'division_required',
    });
    assert.equal(precheck({ ...ok, empId: '' }, DIVISIONS).empId, 'emp_id_required');
    assert.equal(precheck({ ...ok, division: 'Cardiology' }, DIVISIONS).division, 'division_invalid');
  });

  test('Employee ID must be exactly 8 ASCII digits', () => {
    for (const id of ['0000299', '000029911', '0000299a', '0000 2991', '００００２９９１', '+0002991']) {
      assert.equal(precheck({ ...ok, empId: id }, DIVISIONS).empId, 'emp_id_invalid', id);
    }
    for (const id of ['00000000', '99999999', '00002991']) assert.deepEqual(precheck({ ...ok, empId: id }, DIVISIONS), {});
  });

  test('a number instead of text is not accepted', () => {
    assert.equal(precheck({ ...ok, empId: 2991 }, DIVISIONS).empId, 'emp_id_required');
  });

  test('firstInvalid follows the order of the form', () => {
    assert.equal(firstInvalid({ division: 'x', empId: 'y' }), 'empId');
    assert.equal(firstInvalid({ division: 'x', name: 'y', empId: 'z' }), 'name');
    assert.equal(firstInvalid({ division: 'x' }), 'division');
    assert.equal(firstInvalid({}), null);
  });
});

describe('which screen to show', () => {
  test('open registration with no entry: the form', () => {
    assert.equal(screenFor(v({})), 'form');
  });

  test('with an entry: the registered screen, in any phase', () => {
    for (const phase of ['REGISTRATION', 'LOCKED', 'DRAWN', 'FINISHED']) assert.equal(screenFor(v({ me, phase })), 'registered', phase);
  });

  test('after lock without an entry: closed. Latecomers can never see the form', () => {
    for (const phase of ['LOCKED', 'DRAWN', 'FINISHED']) assert.equal(screenFor(v({ phase })), 'closed', phase);
  });

  test('banned, removed, and purged', () => {
    assert.equal(screenFor(v({ banned: true })), 'banned');
    assert.equal(screenFor(v({}), { everRegistered: true }), 'removed');
    assert.equal(screenFor(v({ phase: 'PURGED' })), 'ended');
    assert.equal(screenFor(v({ phase: 'PURGED', me }), {}), 'ended', 'purged beats everything');
  });

  test('editing is for the entry\'s owner while registration is open, and only then', () => {
    assert.equal(canEdit(v({ me })), true);
    assert.equal(canEdit(v({})), false);
    for (const phase of ['LOCKED', 'DRAWN', 'FINISHED', 'PURGED']) assert.equal(canEdit(v({ me, phase })), false, phase);
  });
});

describe('status for a registered phone', () => {
  test('open, locked, between draws, finished', () => {
    assert.equal(statusFor(v({ me })).kind, 'open');
    assert.equal(statusFor(v({ me, phase: 'LOCKED' })).kind, 'locked');
    assert.equal(statusFor(v({ me, phase: 'LOCKED', drawCount: 2 })).kind, 'between');
    assert.equal(statusFor(v({ me, phase: 'FINISHED' })).kind, 'finished');
  });

  test('during the spin nothing about the winner is shown', () => {
    const s = statusFor(v({ me, phase: 'DRAWN', pendingWinner: null }));
    assert.equal(s.kind, 'spinning');
    assert.equal(s.winner, undefined);
  });

  test('after the reveal the winner is shown, and the winner is told it is them', () => {
    const pendingWinner = { n: 1, name: 'Priya Nair', label: 'Priya N.', division: 'CSSR' };
    const other = statusFor(v({ me, phase: 'DRAWN', pendingWinner }));
    assert.equal(other.kind, 'winner');
    assert.equal(other.winner.name, 'Priya Nair');
    assert.equal(other.you, false);
    assert.doesNotMatch(other.title, /you/i);

    const mine = statusFor(v({ me, phase: 'DRAWN', pendingWinner: { ...pendingWinner, label: 'Mark R.', name: 'Mark Ross' } }));
    assert.equal(mine.you, true);
    assert.match(mine.title, /you/i);
    assert.match(mine.body, /ID/);
  });

  test('youWon needs both an entry and a revealed winner with the same label', () => {
    const pw = { n: 1, name: 'Mark Ross', label: 'Mark R.', division: 'OR' };
    assert.equal(youWon(v({ me, pendingWinner: pw })), true);
    assert.equal(youWon(v({ me: null, pendingWinner: pw })), false);
    assert.equal(youWon(v({ me, pendingWinner: null })), false);
    assert.equal(youWon(v({ me, pendingWinner: { ...pw, label: 'Mark T.' } })), false);
  });
});

describe('connection helpers', () => {
  test('snapshots apply when they are as new or newer', () => {
    assert.equal(shouldApply(null, 0), true);
    assert.equal(shouldApply(5, 5), true, 'equal versions apply: the reveal changes with time, not version');
    assert.equal(shouldApply(5, 6), true);
    assert.equal(shouldApply(5, 4), false, 'an older snapshot never overwrites a newer one');
    assert.equal(shouldApply(5, undefined), false);
    assert.equal(shouldApply(5, '6'), false);
  });

  test('a snapshot of a DELETED event is always shown, even though deleting restarts the log and the version goes backwards', () => {
    const purged = { v: 1, view: { phase: 'PURGED' } };
    assert.equal(shouldApplySnapshot(57, purged), true);
    assert.equal(shouldApplySnapshot(null, purged), true);
    assert.equal(shouldApplySnapshot(57, { v: 1, view: { phase: 'LOCKED' } }), false, 'an ordinary older snapshot is still ignored');
    assert.equal(shouldApplySnapshot(5, { v: 5, view: { phase: 'LOCKED' } }), true);
    assert.equal(shouldApplySnapshot(5, { v: 6, view: { phase: 'LOCKED' } }), true);
    assert.equal(shouldApplySnapshot(5, {}), false);
    assert.equal(shouldApplySnapshot(5, null), false);
  });

  test('reconnect delay doubles from 1 s to a 15 s cap, with +-20% jitter', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 10, 50].map((n) => backoffDelay(n, 0.5)), [1000, 2000, 4000, 8000, 15000, 15000, 15000, 15000]);
    assert.equal(backoffDelay(2, 0), 3200);
    assert.equal(backoffDelay(2, 1), 4800);
    assert.equal(backoffDelay(-3, 0.5), 1000);
  });
});
