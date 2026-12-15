import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_SHOW_REASONS,
  OTHER,
  PURGE_WORD,
  REMOVE_REASONS,
  actionsFor,
  divisionsFromText,
  divisionsToText,
  hostErrorMessage,
  listRows,
  logCheckText,
  matchesQuery,
  parseEventId,
  peopleText,
  pendingWinner,
  purgeReady,
  reasonFrom,
  stepFor,
  wheelOrder,
} from '../public/host-logic.js';
import { createEvent, draw, hostView, lock, register, removeEntry, resolve } from '../src/core/state.js';

let clock = 1_000_000;
const now = () => (clock += 1000);
const seq = (values) => {
  let i = 0;
  return () => values[i++];
};
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

const PEOPLE = [
  ['Mark Ross', '00002991', 'OR'],
  ['Priya Nair', '00000042', 'CSSR'],
  ['Tom Baker', '12345678', 'Warehouse'],
  ['Lena Cho', '00100200', 'Inpatient'],
];

/** A real event in the core, in registration order e0..e3. */
function event(n = 4) {
  let s = must(createEvent({ id: 'ev12345678', name: 'Test', now: now() })).state;
  for (let i = 0; i < n; i++) {
    const [name, empId, division] = PEOPLE[i];
    s = must(register(s, { name, empId, division, deviceId: `dev${i}` }, { now: now(), entryId: `e${i}` })).state;
  }
  return s;
}

/** Locked with a shuffle that definitely differs from registration order. */
function locked(n = 4) {
  const s = event(n);
  // randomIndex values 0 each time: every swap takes index 0, which reorders the list.
  return must(lock(s, { now: now(), rng: seq(new Array(n).fill(0)) })).state;
}

describe('event id', () => {
  test('parses /h/<id>', () => {
    assert.equal(parseEventId('/h/ugvMaLhygbWu'), 'ugvMaLhygbWu');
    assert.equal(parseEventId('/h/ugvMaLhygbWu/'), 'ugvMaLhygbWu');
    for (const bad of ['/s/ugvMaLhygbWu', '/h/short', '/h/ugvMaLhygbWu/token', '/']) assert.equal(parseEventId(bad), null, bad);
  });
});

describe('wheel order and the winner (the server picks an index into the wheel order)', () => {
  test('the host\'s own entry list is in registration order, so wheel order must be sorted by slot', () => {
    const view = hostView(locked());
    assert.deepEqual(view.entries.map((e) => e.id), ['e0', 'e1', 'e2', 'e3'], 'registration order');
    const order = wheelOrder(view).map((e) => e.id);
    assert.notDeepEqual(order, ['e0', 'e1', 'e2', 'e3'], 'the shuffle really changed the order');
    assert.deepEqual(order, [...view.entries].sort((a, b) => a.slot - b.slot).map((e) => e.id));
  });

  test('for every possible pick the console shows exactly the entrant the server chose', () => {
    for (let pick = 0; pick < 4; pick++) {
      const drawn = must(draw(locked(), { now: now(), rng: seq([pick, 0, 0]) }));
      const view = hostView(drawn.state);
      assert.equal(drawn.draw.winnerIndex, pick);
      assert.equal(pendingWinner(view).id, drawn.draw.entryId, `pick ${pick}`);
      assert.equal(pendingWinner(view).name, drawn.draw.name);
    }
  });

  test('after a winner leaves, the next pick indexes the smaller pool in wheel order', () => {
    let s = must(draw(locked(), { now: now(), rng: seq([0, 0, 0]) })).state;
    s = must(resolve(s, { resolution: 'confirmed' }, { now: now() })).state;
    const second = must(draw(s, { now: now(), rng: seq([1, 0, 0]) }));
    assert.equal(pendingWinner(hostView(second.state)).id, second.draw.entryId);
    assert.equal(wheelOrder(hostView(second.state)).length, 3);
  });

  test('wheelOrder only lists people still on the wheel', () => {
    let s = locked();
    s = must(draw(s, { now: now(), rng: seq([0, 0, 0]) })).state;
    s = must(resolve(s, { resolution: 'no_show', reason: 'gone' }, { now: now() })).state;
    assert.equal(wheelOrder(hostView(s)).length, 3);
  });

  test('before lock (no slots yet) the order is registration order', () => {
    assert.deepEqual(wheelOrder(hostView(event())).map((e) => e.id), ['e0', 'e1', 'e2', 'e3']);
  });

  test('no pending winner unless a draw is waiting', () => {
    assert.equal(pendingWinner(hostView(locked())), null);
    assert.equal(pendingWinner(hostView(event())), null);
  });
});

describe('searching', () => {
  const e = { name: 'Mark Ross', label: 'Mark R.', division: 'Clinical Pharmacy', empId: '00002991' };

  test('matches name, short label, division and any part of the Employee ID, ignoring case', () => {
    for (const q of ['mark', 'ROSS', 'r.', 'pharm', '00002991', '2991', '0000', '9']) assert.equal(matchesQuery(e, q), true, q);
    for (const q of ['priya', '12345', 'warehouse']) assert.equal(matchesQuery(e, q), false, q);
  });

  test('an empty or blank search matches everyone', () => {
    for (const q of ['', '   ', undefined, null]) assert.equal(matchesQuery(e, q), true);
  });

  test('the Employee ID is searched as text, so leading zeros are meaningful', () => {
    assert.equal(matchesQuery(e, '00002'), true);
    assert.equal(matchesQuery({ ...e, empId: '12002991' }, '00002'), false);
  });
});

describe('the people list', () => {
  test('before lock: registration order, numbered, each removable', () => {
    const rows = listRows(hostView(event()));
    assert.deepEqual(rows.map((r) => r.name), PEOPLE.map((p) => p[0]));
    assert.deepEqual(rows.map((r) => r.position), [1, 2, 3, 4]);
    assert.ok(rows.every((r) => r.canRemove));
    assert.ok(rows.every((r) => r.statusText === 'On the wheel'));
  });

  test('Employee IDs come through as text with their leading zeros', () => {
    const rows = listRows(hostView(event()));
    assert.equal(rows[0].empId, '00002991');
    assert.equal(typeof rows[0].empId, 'string');
  });

  test('after lock: wheel order, and nobody can be removed from the list', () => {
    const view = hostView(locked());
    const rows = listRows(view);
    assert.deepEqual(rows.map((r) => r.id), wheelOrder(view).map((e) => e.id));
    assert.deepEqual(rows.map((r) => r.position), [1, 2, 3, 4]);
    assert.ok(rows.every((r) => !r.canRemove), 'removal after lock is only possible as a no-show');
  });

  test('removed people sit at the end with their reason, and are not numbered', () => {
    let s = event();
    s = must(removeEntry(s, { entryId: 'e1', reason: 'Used someone else’s ID' }, { now: now() })).state;
    const rows = listRows(hostView(s));
    assert.equal(rows.at(-1).id, 'e1');
    assert.equal(rows.at(-1).position, null);
    assert.equal(rows.at(-1).statusText, 'Removed: Used someone else’s ID');
    assert.equal(rows.at(-1).canRemove, false);
    assert.deepEqual(rows.filter((r) => r.status !== 'removed').map((r) => r.position), [1, 2, 3]);
  });

  test('winners and no-shows are labelled', () => {
    let s = must(draw(locked(), { now: now(), rng: seq([0, 0, 0]) })).state;
    const first = hostView(s).pendingDraw;
    assert.ok(first);
    s = must(resolve(s, { resolution: 'confirmed' }, { now: now() })).state;
    const winner = listRows(hostView(s)).find((r) => r.status === 'winner');
    assert.equal(winner.statusText, 'Winner (draw 1)');
    s = must(draw(s, { now: now(), rng: seq([0, 0, 0]) })).state;
    s = must(resolve(s, { resolution: 'no_show', reason: 'not in the room' }, { now: now() })).state;
    assert.ok(listRows(hostView(s)).some((r) => r.statusText === 'Removed: not in the room'));
  });

  test('the search filters rows', () => {
    const view = hostView(event());
    assert.deepEqual(listRows(view, '2991').map((r) => r.name), ['Mark Ross']);
    assert.deepEqual(listRows(view, 'a').length > 0, true);
    assert.deepEqual(listRows(view, 'zzz'), []);
  });
});

describe('the steps', () => {
  const view = (over) => ({ phase: 'REGISTRATION', drawCount: 0, registeredCount: 0, entries: [], winners: [], noShows: [], pendingDraw: null, ...over });

  test('each phase says where you are and what to do', () => {
    assert.equal(stepFor(view()).step, 1);
    assert.match(stepFor(view()).title, /signing up/);
    assert.equal(stepFor(view({ phase: 'LOCKED' })).step, 2);
    assert.match(stepFor(view({ phase: 'LOCKED' })).title, /locked/);
    assert.equal(stepFor(view({ phase: 'LOCKED', drawCount: 2 })).step, 3);
    assert.match(stepFor(view({ phase: 'FINISHED' })).title, /All done/);
    assert.match(stepFor(view({ phase: 'PURGED' })).title, /deleted/);
  });

  test('during a draw the step depends on whether the wheel has stopped', () => {
    assert.match(stepFor(view({ phase: 'DRAWN' }), { revealed: false }).title, /spinning/);
    assert.match(stepFor(view({ phase: 'DRAWN' }), { revealed: true }).title, /Check the winner/);
  });

  test('every step has a headline and help text', () => {
    for (const phase of ['REGISTRATION', 'LOCKED', 'DRAWN', 'FINISHED', 'PURGED']) {
      const s = stepFor(view({ phase }));
      assert.ok(s.title.length > 3 && s.help.length > 10, phase);
    }
  });
});

describe('the buttons', () => {
  const v = (over) => ({ phase: 'REGISTRATION', drawCount: 0, registeredCount: 0, entries: [], winners: [], noShows: [], pendingDraw: null, ...over });
  const active = (n) => Array.from({ length: n }, (_, i) => ({ id: `e${i}`, status: 'active', slot: i }));

  test('registration: lock, but only once someone has signed up, and it says why not', () => {
    const none = actionsFor(v());
    assert.equal(none.length, 1);
    assert.equal(none[0].id, 'lock');
    assert.equal(none[0].enabled, false);
    assert.match(none[0].why, /at least one person/);
    assert.equal(actionsFor(v({ registeredCount: 3 }))[0].enabled, true);
  });

  test('locked, nothing drawn yet: spin, and the option to unlock', () => {
    const a = actionsFor(v({ phase: 'LOCKED', registeredCount: 3, entries: active(3) }));
    assert.deepEqual(a.map((x) => x.id), ['spin', 'unlock']);
    assert.ok(a.every((x) => x.enabled));
  });

  test('once any draw has happened, unlock is no longer offered', () => {
    const a = actionsFor(v({ phase: 'LOCKED', drawCount: 1, entries: active(2) }));
    assert.deepEqual(a.map((x) => x.id), ['spin']);
  });

  test('nobody left on the wheel: spin is disabled with a reason', () => {
    const a = actionsFor(v({ phase: 'LOCKED', drawCount: 3, entries: [] }));
    assert.equal(a[0].enabled, false);
    assert.ok(a[0].why);
  });

  test('while the wheel spins there is nothing to press; once it stops: confirm or record a no-show', () => {
    const spinning = actionsFor(v({ phase: 'DRAWN', entries: active(3) }), { revealed: false });
    assert.deepEqual(spinning.map((x) => [x.id, x.enabled]), [['spin', false]]);
    const stopped = actionsFor(v({ phase: 'DRAWN', entries: active(3) }), { revealed: true });
    assert.deepEqual(stopped.map((x) => x.id), ['confirm', 'noshow']);
    assert.ok(stopped.every((x) => x.enabled));
  });

  test('NO re-rolling in the interface: there is never an enabled spin button while a draw is open', () => {
    for (const revealed of [false, true]) {
      const a = actionsFor(v({ phase: 'DRAWN', entries: active(3) }), { revealed });
      assert.ok(!a.some((x) => x.id === 'spin' && x.enabled), `revealed=${revealed}`);
    }
  });

  test('finished and deleted: no buttons', () => {
    assert.deepEqual(actionsFor(v({ phase: 'FINISHED' })), []);
    assert.deepEqual(actionsFor(v({ phase: 'PURGED' })), []);
  });

  test('the main button is labelled with a verb, and the careful ones say what they do', () => {
    const labels = [
      ...actionsFor(v({ registeredCount: 1 })),
      ...actionsFor(v({ phase: 'LOCKED', entries: active(2) })),
      ...actionsFor(v({ phase: 'DRAWN', entries: active(2) })),
    ].map((a) => a.label);
    assert.ok(labels.includes('Lock the list'));
    assert.ok(labels.includes('Spin the wheel'));
    assert.ok(labels.some((l) => /ID matches/.test(l)));
    assert.ok(labels.some((l) => /does not match/.test(l)));
  });
});

describe('reasons', () => {
  test('preset reasons exist, are short, and are everyday words', () => {
    for (const r of [...REMOVE_REASONS, ...NO_SHOW_REASONS]) assert.ok(r.length > 3 && r.length <= 60, r);
    assert.ok(REMOVE_REASONS.some((r) => /someone else/.test(r)));
    assert.ok(NO_SHOW_REASONS.some((r) => /Not in the room/.test(r)));
  });

  test('reasonFrom: a preset, or the free text when "something else" is chosen', () => {
    assert.equal(reasonFrom('Not in the room', 'ignored'), 'Not in the room');
    assert.equal(reasonFrom(OTHER, '  went to lunch  '), 'went to lunch');
    assert.equal(reasonFrom(OTHER, '   '), '');
    assert.equal(reasonFrom(undefined, 'text'), '');
    assert.equal(reasonFrom(null, 'text'), '');
  });
});

describe('the division list', () => {
  test('one per line; blank lines, stray spaces and Windows line endings are tidied', () => {
    assert.deepEqual(divisionsFromText('CSSR\r\n  Inpatient  \n\n\nClinical   Pharmacy\n'), ['CSSR', 'Inpatient', 'Clinical Pharmacy']);
    assert.deepEqual(divisionsFromText(''), []);
    assert.deepEqual(divisionsFromText(undefined), []);
  });

  test('round trip with the text box', () => {
    const d = ['CSSR', 'Inpatient', 'OR'];
    assert.deepEqual(divisionsFromText(divisionsToText(d)), d);
  });
});

describe('deleting everything', () => {
  test('needs the copy saved AND the word typed exactly', () => {
    assert.equal(PURGE_WORD, 'DELETE');
    assert.equal(purgeReady({ saved: true, typed: 'DELETE' }), true);
    assert.equal(purgeReady({ saved: false, typed: 'DELETE' }), false);
    assert.equal(purgeReady({ saved: true, typed: 'delete' }), false);
    assert.equal(purgeReady({ saved: true, typed: 'DELETE ' }), false);
    assert.equal(purgeReady({ saved: true, typed: ' DELETE' }), false);
    assert.equal(purgeReady({ saved: true, typed: 'DELET' }), false);
    assert.equal(purgeReady({ saved: true, typed: '' }), false);
    assert.equal(purgeReady({ saved: true }), false);
    assert.equal(purgeReady({}), false);
  });
});

describe('error messages are plain words', () => {
  const codes = [
    'network', 'unauthorized', 'rate_limited', 'no_entries', 'wrong_phase', 'draw_pending', 'draw_started', 'empty_pool', 'reason_required',
    'reason_too_long', 'not_found', 'division_in_use', 'divisions_required', 'division_duplicate', 'divisions_too_many',
    'division_name_too_long', 'division_name_invalid', 'confirmation_required', 'purged', 'body_too_large', 'internal', 'something_new',
  ];
  const msg = (code) => hostErrorMessage(code === 'network' ? { status: 0, data: {} } : { status: 409, data: { error: code, divisions: ['OR'] } }, { name: 'Mark Ross' });

  test('every code gets a full sentence ending in a full stop', () => {
    for (const c of codes) {
      const m = msg(c);
      assert.match(m, /^[A-Z].*[.!]$/, `${c}: ${m}`);
      assert.ok(m.length > 20, c);
    }
  });

  test('no jargon, no codes, no status numbers', () => {
    for (const c of codes) {
      const m = msg(c);
      assert.ok(!/token|cookie|epoch|hash|hmac|socket|json|\b[45]\d\d\b|_/i.test(m), `${c}: ${m}`);
    }
  });

  test('a failed action reassures when nothing was changed', () => {
    assert.match(msg('network'), /Nothing was changed/);
    assert.match(msg('internal'), /Nothing was lost/);
  });

  test('messages that depend on the situation name it', () => {
    assert.match(msg('not_found'), /Mark Ross/);
    assert.match(msg('division_in_use'), /OR/);
    assert.match(hostErrorMessage({ status: 404, data: { error: 'not_found' } }), /That person/);
  });

  test('each says what to do next', () => {
    assert.match(msg('draw_pending'), /Confirm the winner or record a no-show/);
    assert.match(msg('reason_required'), /give a reason/);
    assert.match(msg('unauthorized'), /newest host link/);
  });
});

describe('small wording helpers', () => {
  test('people', () => {
    assert.equal(peopleText(0), '0 people');
    assert.equal(peopleText(1), '1 person');
    assert.equal(peopleText(12), '12 people');
  });

  test('the log check in words', () => {
    assert.equal(logCheckText(null), '');
    assert.match(logCheckText({ ok: true, length: 7 }), /complete and unchanged \(7 entries\)/);
    assert.match(logCheckText({ ok: false }), /found a problem/);
  });
});
