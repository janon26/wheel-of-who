import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAW_DURATION_MS,
  PHASES,
  QR_ROTATE_MAX_MS,
  QR_ROTATE_MIN_MS,
  QR_ROTATE_MS,
  QR_TOKEN_TTL_MS,
  TICKET_TTL_MS,
  createEvent,
  draw,
  editEntry,
  hostView,
  isTicketFresh,
  DRAW_LEAD_MS,
  drawTiming,
  isTokenValid,
  nextAlarmAt,
  phoneView,
  lock,
  publicView,
  purge,
  register,
  removeEntry,
  resolve,
  rotateHostLink,
  resolveRotateMs,
  rotateTokens,
  setDivisions,
  tokenTtlFor,
  unlock,
} from '../src/core/state.js';
import { listHash, makeRecord, verifyChain } from '../src/core/chain.js';
import { DIVISIONS } from '../src/core/validate.js';

// ------------------------------------------------------------- test helpers

let clock = 1_000_000;
const tick = () => (clock += 1000);
const ctx = (extra = {}) => ({ now: tick(), ...extra });

/** Replays fixed uint32 values, then throws if over-consumed. */
function seq(values) {
  let i = 0;
  return () => {
    if (i >= values.length) throw new Error('stub source exhausted');
    return values[i++];
  };
}

/** Unwrap a transition that must succeed. */
function must(result) {
  assert.equal(result.ok, true, `expected ok, got ${JSON.stringify(result)}`);
  return result;
}

const NAMES = ['Mark Ross', 'Priya Nair', 'Tom Baker', 'Lena Cho', 'Omar Haddad', 'Sue Park', 'Ivan Petrov'];
const IDS = ['00002991', '00000042', '12345678', '00100200', '99999999', '00000007', '10000001'];

/** An event in REGISTRATION with `n` entries, entry ids e0..e{n-1}, devices d0..d{n-1}. */
function registered(n = 3, { id = 'ev1' } = {}) {
  let state = must(createEvent({ id, name: 'Test', now: clock })).state;
  const events = [];
  for (let i = 0; i < n; i++) {
    const r = must(
      register(
        state,
        {
          name: NAMES[i % NAMES.length] + (i >= NAMES.length ? ` ${i}` : ''),
          empId: i < IDS.length ? IDS[i] : String(20000000 + i),
          division: DIVISIONS[i % DIVISIONS.length],
          deviceId: `d${i}`,
        },
        ctx({ entryId: `e${i}` }),
      ),
    );
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
}

const locked = (n = 3) => must(lock(registered(n).state, ctx({ rng: seq(identityShuffle(n)) }))).state;

/** rng values that make shuffle() leave the order unchanged: j = i each time. */
function identityShuffle(n) {
  const out = [];
  for (let i = n - 1; i > 0; i--) out.push(i); // randomIndex(i+1) -> i
  return out;
}

/** A state in LOCKED whose next draw picks wheel index `k` (rng value k % n). */
const drawAt = (state, k) => must(draw(state, ctx({ rng: seq([k, 0, 0]) })));

/** Bring a fresh event to each phase. */
const AT = {
  REGISTRATION: () => registered(3).state,
  LOCKED: () => locked(3),
  LOCKED_AFTER_DRAW: () => {
    const s1 = drawAt(locked(3), 0).state;
    return must(resolve(s1, { resolution: 'confirmed' }, ctx())).state;
  },
  DRAWN: () => drawAt(locked(3), 0).state,
  FINISHED: () => {
    const s = drawAt(locked(1), 0).state;
    return must(resolve(s, { resolution: 'confirmed' }, ctx())).state;
  },
  PURGED: () => must(purge(registered(3).state, ctx())).state,
};

// ------------------------------------------------------------------ tests

describe('event creation', () => {
  test('starts in REGISTRATION with the 7 default divisions and nothing else', () => {
    const r = must(createEvent({ id: 'ev1', now: 5 }));
    assert.equal(r.state.phase, PHASES.REGISTRATION);
    assert.deepEqual(r.state.divisions, [...DIVISIONS]);
    assert.equal(r.state.divisions.length, 7);
    assert.equal(r.state.epoch, 0);
    assert.deepEqual(r.state.entries, []);
    assert.equal(r.events[0].type, 'event_created');
  });

  test('each event gets its own copy of the divisions', () => {
    const a = must(createEvent({ id: 'a', now: 1 })).state;
    const b = must(createEvent({ id: 'b', now: 1 })).state;
    a.divisions.push('X');
    assert.equal(b.divisions.length, 7);
    assert.equal(DIVISIONS.length, 7);
  });

  test('rejects a missing id and a bad name', () => {
    assert.equal(createEvent({ id: '', now: 1 }).error, 'bad_event_id');
    assert.equal(createEvent({ id: 'x', name: '   ', now: 1 }).error, 'event_name_required');
  });
});

describe('every illegal move is rejected, and rejections change nothing', () => {
  // [action name, how to call it, phases where it is legal]
  const actions = [
    ['register', (s) => register(s, { name: 'New Person', empId: '55555555', division: 'OR', deviceId: 'dX' }, ctx({ entryId: 'eX' })), ['REGISTRATION']],
    ['editEntry', (s) => editEntry(s, { deviceId: 'd0', name: 'Mark Rossx', empId: '00002991', division: 'OR' }, ctx()), ['REGISTRATION']],
    ['removeEntry', (s) => removeEntry(s, { entryId: 'e0', reason: 'squatter' }, ctx()), ['REGISTRATION']],
    ['setDivisions', (s) => setDivisions(s, [...DIVISIONS, 'Extra'], ctx()), ['REGISTRATION']],
    ['lock', (s) => lock(s, ctx()), ['REGISTRATION']],
    ['unlock', (s) => unlock(s, ctx()), ['LOCKED']],
    ['draw', (s) => draw(s, ctx()), ['LOCKED', 'LOCKED_AFTER_DRAW']],
    ['resolve confirmed', (s) => resolve(s, { resolution: 'confirmed' }, ctx()), ['DRAWN']],
    ['resolve no_show', (s) => resolve(s, { resolution: 'no_show', reason: 'not here' }, ctx()), ['DRAWN']],
    ['rotateHostLink', (s) => rotateHostLink(s, ctx()), ['REGISTRATION', 'LOCKED', 'LOCKED_AFTER_DRAW', 'DRAWN', 'FINISHED']],
    ['purge', (s) => purge(s, ctx()), ['REGISTRATION', 'LOCKED', 'LOCKED_AFTER_DRAW', 'DRAWN', 'FINISHED']],
  ];

  for (const [name, call, legalIn] of actions) {
    for (const [phaseName, make] of Object.entries(AT)) {
      const legal = legalIn.includes(phaseName);
      test(`${name} in ${phaseName} is ${legal ? 'allowed' : 'rejected'}`, () => {
        const state = make();
        const before = JSON.stringify(state);
        const r = call(state);
        assert.equal(r.ok, legal, `${name} in ${phaseName}: ${JSON.stringify(r.error ?? 'ok')}`);
        assert.equal(JSON.stringify(state), before, 'input state must never be mutated');
        if (!r.ok) {
          assert.equal(typeof r.error, 'string');
          assert.equal(r.events, undefined, 'a rejection produces no audit events');
        }
      });
    }
  }
});

describe('registration', () => {
  test('stores the Employee ID as text with leading zeros, through a JSON round trip', () => {
    const { state } = registered(1);
    assert.equal(state.entries[0].empId, '00002991');
    assert.equal(typeof state.entries[0].empId, 'string');
    const stored = JSON.parse(JSON.stringify(state));
    assert.equal(stored.entries[0].empId, '00002991');
    assert.equal(hostView(stored).entries[0].empId, '00002991');
  });

  test('refuses a numeric Employee ID', () => {
    const { state } = registered(0);
    const r = register(state, { name: 'Mark', empId: 2991, division: 'OR', deviceId: 'd9' }, ctx({ entryId: 'e9' }));
    assert.equal(r.ok, false);
    assert.equal(r.error, 'invalid');
    assert.equal(r.fields.empId, 'emp_id_not_text');
  });

  test('refuses a division that is not in the event list', () => {
    const { state } = registered(0);
    const r = register(state, { name: 'Mark', empId: '00002991', division: 'Cardiology', deviceId: 'd9' }, ctx({ entryId: 'e9' }));
    assert.equal(r.fields.division, 'division_invalid');
  });

  test('one entry per Employee ID', () => {
    const { state } = registered(1);
    const r = register(state, { name: 'Someone Else', empId: '00002991', division: 'OR', deviceId: 'dZ' }, ctx({ entryId: 'eZ' }));
    assert.equal(r.error, 'emp_id_taken');
    assert.equal(state.entries.length, 1);
  });

  test('one entry per device', () => {
    const { state } = registered(1);
    const r = register(state, { name: 'Another One', empId: '55555555', division: 'OR', deviceId: 'd0' }, ctx({ entryId: 'eZ' }));
    assert.equal(r.error, 'device_has_entry');
  });

  test('hard cap of 300 entries', () => {
    let { state } = registered(0);
    for (let i = 0; i < 300; i++) {
      state = must(
        register(state, { name: `Person ${String.fromCharCode(65 + (i % 26))}x${i}`, empId: String(30000000 + i), division: 'OR', deviceId: `dev${i}` }, ctx({ entryId: `id${i}` })),
      ).state;
    }
    const r = register(state, { name: 'One More', empId: '77777777', division: 'OR', deviceId: 'devX' }, ctx({ entryId: 'idX' }));
    assert.equal(r.error, 'event_full');
  });

  test('labels update live as people register', () => {
    let { state } = registered(0);
    const add = (name, empId, deviceId, entryId) =>
      (state = must(register(state, { name, empId, division: 'OR', deviceId }, ctx({ entryId }))).state);
    add('Mark Ross', '00000001', 'd1', 'a');
    assert.equal(state.entries[0].label, 'Mark R.');
    add('Mark Ryan', '00000002', 'd2', 'b');
    assert.deepEqual(state.entries.map((e) => e.label), ['Mark Ro.', 'Mark Ry.']);
    add('Mark Thomas', '00000003', 'd3', 'c');
    assert.deepEqual(state.entries.map((e) => e.label), ['Mark Ro.', 'Mark Ry.', 'Mark T.']);
  });

  test('a device can fix its own entry before lock, and it is logged without the ID value', () => {
    const { state } = registered(2);
    const r = must(editEntry(state, { deviceId: 'd0', name: 'Mark Rosss', empId: '00002992', division: 'OR' }, ctx()));
    assert.equal(r.state.entries[0].empId, '00002992');
    assert.equal(r.events[0].type, 'edited');
    assert.equal(r.events[0].payload.id_changed, true);
    assert.ok(!JSON.stringify(r.events).includes('00002992'));
  });

  test('editing cannot steal another entry\'s ID, and an unknown device has no entry', () => {
    const { state } = registered(2);
    assert.equal(editEntry(state, { deviceId: 'd0', name: 'Mark Ross', empId: '00000042', division: 'OR' }, ctx()).error, 'emp_id_taken');
    assert.equal(editEntry(state, { deviceId: 'nobody', name: 'X', empId: '55555555', division: 'OR' }, ctx()).error, 'no_entry_for_device');
  });

  test('editing with no change is a no-op with no event', () => {
    const { state } = registered(1);
    const r = must(editEntry(state, { deviceId: 'd0', name: 'Mark Ross', empId: '00002991', division: 'CSSR' }, ctx()));
    assert.deepEqual(r.events, []);
  });
});

describe('ID squatting', () => {
  test('host removes the squatter, bans the device, and frees the ID for its real owner', () => {
    let { state } = registered(0);
    // Squatter registers the real owner's ID first.
    state = must(register(state, { name: 'Squatter Sam', empId: '00002991', division: 'OR', deviceId: 'sq' }, ctx({ entryId: 'sam' }))).state;
    // The real owner is blocked.
    const blocked = register(state, { name: 'Mark Ross', empId: '00002991', division: 'OR', deviceId: 'real' }, ctx({ entryId: 'mark' }));
    assert.equal(blocked.error, 'emp_id_taken');

    // Host removes the squatter.
    const removed = must(removeEntry(state, { entryId: 'sam', reason: 'ID checked at the door: not theirs' }, ctx()));
    state = removed.state;
    assert.deepEqual(removed.events.map((e) => e.type), ['removed', 'device_banned']);
    assert.deepEqual(state.bannedDevices, ['sq']);

    // The owner can now register.
    state = must(register(state, { name: 'Mark Ross', empId: '00002991', division: 'OR', deviceId: 'real' }, ctx({ entryId: 'mark' }))).state;
    assert.equal(state.entries.find((e) => e.id === 'mark').status, 'active');

    // The squatter's device cannot come back, with any ID.
    const back = register(state, { name: 'Sam Again', empId: '11111111', division: 'OR', deviceId: 'sq' }, ctx({ entryId: 'sam2' }));
    assert.equal(back.error, 'device_banned');
    assert.equal(editEntry(state, { deviceId: 'sq', name: 'Sam', empId: '11111111', division: 'OR' }, ctx()).error, 'device_banned');
  });

  test('removal needs a reason, and ban can be switched off', () => {
    const { state } = registered(2);
    assert.equal(removeEntry(state, { entryId: 'e0', reason: '  ' }, ctx()).error, 'reason_required');
    assert.equal(removeEntry(state, { entryId: 'nope', reason: 'x' }, ctx()).error, 'not_found');
    const r = must(removeEntry(state, { entryId: 'e0', reason: 'duplicate test entry', ban: false }, ctx()));
    assert.deepEqual(r.state.bannedDevices, []);
    assert.deepEqual(r.events.map((e) => e.type), ['removed']);
  });

  test('a removed entry cannot be removed twice and labels recompute without it', () => {
    let { state } = registered(0);
    const add = (name, empId, deviceId, entryId) =>
      (state = must(register(state, { name, empId, division: 'OR', deviceId }, ctx({ entryId }))).state);
    add('Mark Ross', '00000001', 'd1', 'a');
    add('Mark Ryan', '00000002', 'd2', 'b');
    state = must(removeEntry(state, { entryId: 'b', reason: 'test' }, ctx())).state;
    assert.equal(state.entries[0].label, 'Mark R.');
    assert.equal(removeEntry(state, { entryId: 'b', reason: 'again' }, ctx()).error, 'not_found');
  });
});

describe('division editing', () => {
  test('host can edit the list before lock; new list is what the server enforces', () => {
    let { state } = registered(1); // entry 0 is in CSSR
    state = must(setDivisions(state, ['CSSR', 'Night Shift'], ctx())).state;
    assert.deepEqual(state.divisions, ['CSSR', 'Night Shift']);
    assert.equal(register(state, { name: 'N', empId: '55555555', division: 'Night Shift', deviceId: 'n' }, ctx({ entryId: 'n' })).ok, true);
    assert.equal(register(state, { name: 'N', empId: '55555555', division: 'OR', deviceId: 'n' }, ctx({ entryId: 'n' })).fields.division, 'division_invalid');
  });

  test('cannot drop a division that live entries use', () => {
    const { state } = registered(2); // CSSR, Inpatient in use
    const r = setDivisions(state, ['CSSR', 'OR'], ctx());
    assert.equal(r.error, 'division_in_use');
    assert.deepEqual(r.divisions, ['Inpatient']);
  });

  test('rejects an empty or duplicate list', () => {
    const { state } = registered(0);
    assert.equal(setDivisions(state, [], ctx()).ok, false);
    assert.equal(setDivisions(state, ['A', 'a'], ctx()).ok, false);
  });
});

describe('lock', () => {
  test('needs at least one entrant', () => {
    assert.equal(lock(registered(0).state, ctx()).error, 'no_entries');
  });

  test('assigns every active entry a unique slot 0..n-1 and freezes the phase', () => {
    const rng = seq([6, 5, 4, 3, 2, 1]); // arbitrary valid shuffle values for n=7
    const r = must(lock(registered(7).state, ctx({ rng })));
    assert.equal(r.state.phase, PHASES.LOCKED);
    assert.deepEqual(r.state.entries.map((e) => e.slot).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(r.events[0].type, 'locked');
    assert.equal(r.events[0].payload.count, 7);
  });

  test('slot order really is shuffled by the rng (not registration order)', () => {
    // rng values 0,0,0 -> every swap takes index 0, which reorders the list.
    const s = must(lock(registered(4).state, ctx({ rng: seq([0, 0, 0]) }))).state;
    assert.notDeepEqual(s.entries.map((e) => e.slot), [0, 1, 2, 3]);
  });

  test('removed entries are not on the locked list', () => {
    let { state } = registered(3);
    state = must(removeEntry(state, { entryId: 'e1', reason: 'squatter' }, ctx())).state;
    const r = must(lock(state, ctx({ rng: seq(identityShuffle(2)) })));
    assert.equal(r.events[0].payload.count, 2);
    assert.equal(r.state.entries.find((e) => e.id === 'e1').slot, null);
  });

  test('list hash covers the locked list in wheel order and ignores Employee IDs', () => {
    const a = must(lock(registered(3).state, ctx({ rng: seq([2, 1]) })));
    const ordered = [...a.state.entries].sort((x, y) => x.slot - y.slot);
    assert.equal(a.state.listHash, listHash(ordered));
    assert.equal(a.events[0].payload.list_hash, a.state.listHash);

    // Same people, same entry ids, same shuffle, different Employee IDs -> same hash.
    const other = registered(3).state;
    other.entries.forEach((e, i) => (e.empId = `9000000${i}`));
    const b = must(lock(other, ctx({ rng: seq([2, 1]) })));
    assert.equal(b.state.listHash, a.state.listHash);
  });

  test('labels are frozen at lock: later removals do not relabel anyone', () => {
    let { state } = registered(0);
    for (const [name, id] of [['Mark Ross', 'a'], ['Mark Ryan', 'b']]) {
      state = must(register(state, { name, empId: id === 'a' ? '00000001' : '00000002', division: 'OR', deviceId: id }, ctx({ entryId: id }))).state;
    }
    state = must(lock(state, ctx({ rng: seq([1]) }))).state;
    assert.deepEqual(state.entries.map((e) => e.label), ['Mark Ro.', 'Mark Ry.']);

    // Remove one via no-show. Without freezing, the survivor would collapse back to "Mark R.".
    const target = state.entries.find((e) => e.slot === 0);
    state = drawAt(state, 0).state;
    state = must(resolve(state, { resolution: 'no_show', reason: 'not present' }, ctx())).state;
    const survivor = state.entries.find((e) => e.status === 'active');
    assert.notEqual(survivor.id, target.id);
    assert.ok(['Mark Ro.', 'Mark Ry.'].includes(survivor.label), `label changed to ${survivor.label}`);
  });

  test('nobody can be added after lock', () => {
    const r = register(AT.LOCKED(), { name: 'Late Larry', empId: '55555555', division: 'OR', deviceId: 'late' }, ctx({ entryId: 'late' }));
    assert.equal(r.error, 'registration_closed');
  });
});

describe('unlock', () => {
  test('allowed before the first draw: back to registration, slots cleared, logged', () => {
    const r = must(unlock(AT.LOCKED(), ctx()));
    assert.equal(r.state.phase, PHASES.REGISTRATION);
    assert.equal(r.state.listHash, null);
    assert.equal(r.state.lockedAt, null);
    assert.ok(r.state.entries.every((e) => e.slot === null));
    assert.equal(r.events[0].type, 'unlocked');
  });

  test('registration works again after unlock', () => {
    const s = must(unlock(AT.LOCKED(), ctx())).state;
    assert.equal(register(s, { name: 'Late Larry', empId: '55555555', division: 'OR', deviceId: 'late' }, ctx({ entryId: 'late' })).ok, true);
  });

  test('refused once any draw has happened, even if it was resolved', () => {
    assert.equal(unlock(AT.LOCKED_AFTER_DRAW(), ctx()).error, 'draw_started');
  });

  test('refused while a draw is pending', () => {
    assert.equal(unlock(AT.DRAWN(), ctx()).ok, false);
  });
});

describe('draw: the server picks first', () => {
  test('the pick is a pure function of the first random value drawn', () => {
    const s = locked(5);
    const byWheelOrder = [...s.entries].sort((a, b) => a.slot - b.slot);
    for (let k = 0; k < 5; k++) {
      // Same first value, wildly different "animation" values after it.
      for (const rest of [[0, 0], [4294967295, 3], [77, 1]]) {
        const r = must(draw(s, ctx({ rng: seq([k, ...rest]) })));
        assert.equal(r.draw.entryId, byWheelOrder[k].id);
        assert.equal(r.draw.winnerIndex, k);
      }
    }
  });

  test('uses rejection sampling: a value in the biased tail is discarded', () => {
    // n=3 -> 4294967295 is rejected; the next value 5 gives index 2.
    const s = locked(3);
    const sorted = [...s.entries].sort((a, b) => a.slot - b.slot);
    const r = must(draw(s, ctx({ rng: seq([4294967295, 5, 0, 0]) })));
    assert.equal(r.draw.winnerIndex, 2);
    assert.equal(r.draw.entryId, sorted[2].id);
  });

  test('records the pool, the animation parameters and an audit event; moves to DRAWN', () => {
    const r = drawAt(locked(4), 2);
    assert.equal(r.state.phase, PHASES.DRAWN);
    assert.equal(r.state.drawCount, 1);
    assert.equal(r.draw.poolSize, 4);
    assert.match(r.draw.poolHash, /^[0-9a-f]{64}$/);
    assert.equal(r.draw.params.durationMs, DRAW_DURATION_MS);
    assert.ok(r.draw.params.u >= 0.1 && r.draw.params.u <= 0.9);
    assert.ok([5, 6, 7, 8].includes(r.draw.params.spins));
    assert.equal(r.events[0].type, 'draw');
    assert.equal(r.events[0].payload.winner_index, 2);
    assert.equal(r.events[0].payload.pool_size, 4);
  });

  test('the winner stays on the wheel until the draw is resolved', () => {
    const r = drawAt(locked(3), 1);
    assert.equal(r.state.entries.filter((e) => e.status === 'active').length, 3);
  });
});

describe('no re-rolling', () => {
  test('a second spin is refused until the first draw is resolved', () => {
    const s = drawAt(locked(4), 0).state;
    const r = draw(s, ctx());
    assert.equal(r.ok, false);
    assert.equal(r.error, 'draw_pending');
  });

  test('confirm re-enables spinning', () => {
    let s = drawAt(locked(4), 0).state;
    s = must(resolve(s, { resolution: 'confirmed' }, ctx())).state;
    assert.equal(draw(s, ctx()).ok, true);
  });

  test('no-show re-enables spinning, but only with a reason', () => {
    const s = drawAt(locked(4), 0).state;
    for (const reason of [undefined, '', '   ', null, '​\u0000']) {
      const r = resolve(s, { resolution: 'no_show', reason }, ctx());
      assert.equal(r.ok, false, `reason ${JSON.stringify(reason)} should be refused`);
      assert.equal(r.error, 'reason_required');
    }
    const ok = must(resolve(s, { resolution: 'no_show', reason: 'ID did not match' }, ctx()));
    assert.equal(ok.state.phase, PHASES.LOCKED);
    assert.equal(draw(ok.state, ctx()).ok, true);
  });

  test('only "confirmed" and "no_show" are valid resolutions', () => {
    const s = drawAt(locked(3), 0).state;
    for (const resolution of [undefined, '', 'skip', 'reroll', 'CONFIRMED']) {
      assert.equal(resolve(s, { resolution }, ctx()).error, 'bad_resolution');
    }
  });

  test('every resolution is in the audit events', () => {
    const s = drawAt(locked(3), 0).state;
    const c = must(resolve(s, { resolution: 'confirmed' }, ctx()));
    assert.equal(c.events[0].type, 'resolved');
    assert.equal(c.events[0].payload.resolution, 'confirmed');
    const n = must(resolve(s, { resolution: 'no_show', reason: 'left early' }, ctx()));
    assert.equal(n.events[0].payload.resolution, 'no_show');
    assert.equal(n.events[0].payload.reason, 'left early');
  });
});

describe('resolution', () => {
  test('confirm: the winner leaves the pool and is listed as a winner', () => {
    const drawn = drawAt(locked(3), 1);
    const r = must(resolve(drawn.state, { resolution: 'confirmed' }, ctx()));
    const winner = r.state.entries.find((e) => e.id === drawn.draw.entryId);
    assert.equal(winner.status, 'winner');
    assert.equal(r.state.entries.filter((e) => e.status === 'active').length, 2);
    assert.equal(r.state.phase, PHASES.LOCKED);
    assert.equal(r.state.draws[0].resolution, 'confirmed');
  });

  test('no-show: the entrant is removed with the reason and the pool shrinks by one', () => {
    const drawn = drawAt(locked(3), 2);
    const r = must(resolve(drawn.state, { resolution: 'no_show', reason: 'not in the room' }, ctx()));
    const gone = r.state.entries.find((e) => e.id === drawn.draw.entryId);
    assert.equal(gone.status, 'removed');
    assert.equal(gone.removedReason, 'not in the room');
    assert.equal(r.state.draws[0].reason, 'not in the room');
    assert.equal(r.state.entries.filter((e) => e.status === 'active').length, 2);
  });

  test('the next draw is uniform over the remaining pool and never includes past winners or no-shows', () => {
    let s = locked(5);
    const gone = new Set();
    for (let round = 0; round < 5; round++) {
      const remaining = s.entries.filter((e) => e.status === 'active').sort((a, b) => a.slot - b.slot);
      const d = drawAt(s, 0); // index 0 of whatever is left
      assert.equal(d.draw.poolSize, remaining.length);
      assert.equal(d.draw.entryId, remaining[0].id);
      assert.ok(!gone.has(d.draw.entryId), 'a removed or won entrant was drawn again');
      gone.add(d.draw.entryId);
      s = must(
        resolve(d.state, round % 2 ? { resolution: 'no_show', reason: 'absent' } : { resolution: 'confirmed' }, ctx()),
      ).state;
    }
    assert.equal(s.phase, PHASES.FINISHED);
  });

  test('draining the pool ends in FINISHED and nothing more can be drawn', () => {
    const s = AT.FINISHED();
    assert.equal(s.phase, PHASES.FINISHED);
    assert.equal(draw(s, ctx()).ok, false);
    assert.equal(lock(s, ctx()).ok, false);
    assert.equal(unlock(s, ctx()).ok, false);
  });

  test('a pool of one: the final draw finishes the event', () => {
    const r = must(resolve(drawAt(locked(1), 0).state, { resolution: 'confirmed' }, ctx()));
    assert.equal(r.state.phase, PHASES.FINISHED);
    assert.equal(r.events[0].payload.finished, true);
    assert.equal(r.events[0].payload.pool_remaining, 0);
  });

  test('wheel slots do not reshuffle when someone leaves', () => {
    const before = locked(5);
    const slots = Object.fromEntries(before.entries.map((e) => [e.id, e.slot]));
    const drawn = drawAt(before, 2);
    const after = must(resolve(drawn.state, { resolution: 'confirmed' }, ctx())).state;
    for (const e of after.entries) assert.equal(e.slot, slots[e.id]);
  });

  test('the rng is the only source of the pick: same state and same stub give the same winner', () => {
    const s = locked(6);
    const a = must(draw(s, ctx({ rng: seq([4, 10, 2]) })));
    const b = must(draw(s, ctx({ rng: seq([4, 99, 3]) })));
    assert.equal(a.draw.entryId, b.draw.entryId);
  });
});

describe('Employee IDs never leave the host', () => {
  /** A complete event run, collecting every audit event and every view. */
  function fullRun() {
    const events = [];
    let { state, events: e0 } = registered(7);
    events.push(...e0);
    const steps = [
      (s) => editEntry(s, { deviceId: 'd1', name: 'Priya Nairr', empId: '00000042', division: 'Inpatient' }, ctx()),
      (s) => removeEntry(s, { entryId: 'e6', reason: 'squatter' }, ctx()),
      (s) => setDivisions(s, [...s.divisions, 'Float Pool'], ctx()),
      (s) => lock(s, ctx({ rng: seq([5, 4, 3, 2, 1]) })),
      (s) => draw(s, ctx({ rng: seq([1, 0, 0]) })),
      (s) => resolve(s, { resolution: 'no_show', reason: 'absent' }, ctx()),
      (s) => draw(s, ctx({ rng: seq([0, 0, 0]) })),
      (s) => resolve(s, { resolution: 'confirmed' }, ctx()),
      (s) => rotateHostLink(s, ctx()),
    ];
    const views = [];
    for (const step of steps) {
      const r = must(step(state));
      state = r.state;
      events.push(...r.events);
      views.push(publicView(state), publicView(state, { revealPending: true }));
    }
    return { state, events, views };
  }

  test('no audit event contains any Employee ID', () => {
    const { events } = fullRun();
    const text = JSON.stringify(events);
    for (const id of [...IDS, '00002991']) assert.ok(!text.includes(id), `audit events leak ${id}`);
    assert.ok(!/emp_?id/i.test(text));
  });

  test('the whole run produces a valid hash chain', () => {
    const { events } = fullRun();
    const log = [];
    for (const e of events) log.push(makeRecord(log.at(-1) ?? null, { ts: 1 + log.length, type: e.type, payload: e.payload }));
    assert.equal(verifyChain(log).ok, true);
    assert.ok(log.length > 15);
  });

  test('public views contain no Employee IDs or device ids', () => {
    const { views, state } = fullRun();
    // Device ids are matched quoted so a short id like d1 cannot false-match inside a hex hash.
    const secrets = [...state.entries.map((e) => e.empId), ...state.entries.map((e) => `"${e.deviceId}"`), ...IDS];
    for (const v of views) {
      const text = JSON.stringify(v);
      for (const s of secrets) assert.ok(!text.includes(s), `public view leaks ${s}`);
      assert.ok(!/empId|deviceId|bannedDevices/.test(text));
    }
    // Full names and wheel labels are both public.
    const afterEdit = views[0]; // view right after Priya's name was corrected
    assert.deepEqual(afterEdit.entries.find((e) => e.name === 'Priya Nairr')?.label, 'Priya N.');
  });

  test('the host view does include the IDs, as text', () => {
    const { state } = fullRun();
    const h = hostView(state);
    assert.equal(h.entries[0].empId, '00002991');
    assert.ok(h.entries.every((e) => typeof e.empId === 'string' && /^[0-9]{8}$/.test(e.empId)));
    assert.equal(h.epoch, 1);
  });

  test('phones learn nothing about a pending draw; screen and host do', () => {
    const s = drawAt(locked(4), 3);
    const phone = publicView(s.state);
    assert.equal(phone.pendingDraw, null);
    assert.deepEqual(phone.winners, []);
    assert.ok(!JSON.stringify(phone).includes('winnerIndex'));
    assert.ok(phone.entries.every((e) => e.status === 'active'), 'the pending winner is not marked in any way');
    const screen = publicView(s.state, { revealPending: true });
    assert.equal(screen.pendingDraw.winnerIndex, 3);
    assert.equal(screen.pendingDraw.n, 1);
  });

  test('removed entries do not appear in the public view; no-shows are listed with the reason', () => {
    let { state } = registered(3);
    state = must(removeEntry(state, { entryId: 'e1', reason: 'squatter' }, ctx())).state;
    assert.equal(publicView(state).entries.length, 2);
    assert.ok(!publicView(state).entries.some((e) => e.id === 'e1'));

    state = must(lock(state, ctx({ rng: seq([1]) }))).state;
    state = drawAt(state, 0).state;
    state = must(resolve(state, { resolution: 'no_show', reason: 'went home' }, ctx())).state;
    const v = publicView(state);
    assert.equal(v.noShows.length, 1);
    assert.equal(v.noShows[0].reason, 'went home');
    assert.equal(v.entries.length, 1);
  });
});

describe('host link and purge', () => {
  test('rotating the host link bumps the epoch and logs it', () => {
    const r = must(rotateHostLink(registered(1).state, ctx()));
    assert.equal(r.state.epoch, 1);
    assert.deepEqual(r.events, [{ type: 'host_link_rotated', payload: { epoch: 1 } }]);
    assert.equal(must(rotateHostLink(r.state, ctx())).state.epoch, 2);
  });

  test('purge wipes names, IDs, devices and draws, and locks the event for good', () => {
    const drawn = AT.DRAWN();
    const r = must(purge(drawn, ctx()));
    assert.equal(r.state.phase, PHASES.PURGED);
    assert.deepEqual(r.state.entries, []);
    assert.deepEqual(r.state.draws, []);
    assert.deepEqual(r.state.bannedDevices, []);
    assert.deepEqual(r.events[0].payload, { entries_deleted: 3, draws_deleted: 1 });
    const text = JSON.stringify(r.state);
    for (const id of IDS) assert.ok(!text.includes(id));
    assert.equal(register(r.state, { name: 'X', empId: '55555555', division: 'OR', deviceId: 'x' }, ctx({ entryId: 'x' })).error, 'purged');
    assert.equal(purge(r.state, ctx()).error, 'purged');
  });
});

describe('QR token window', () => {
  const T0 = 1_000_000;

  const R = QR_ROTATE_MS;

  test('constants: the code changes every 2 minutes, a scan is valid for two rotations (2-4 minutes), the ticket lasts 5', () => {
    assert.equal(QR_ROTATE_MS, 120_000);
    assert.equal(QR_TOKEN_TTL_MS, 240_000);
    assert.equal(QR_TOKEN_TTL_MS, 2 * QR_ROTATE_MS);
    assert.equal(TICKET_TTL_MS, 300_000);
  });

  test('a fresh token is valid immediately and for its whole rotation as the current one', () => {
    const t = rotateTokens(null, 'A', T0);
    assert.equal(isTokenValid(t, 'A', T0), true);
    assert.equal(isTokenValid(t, 'A', T0 + R - 1), true);
  });

  test('after one rotation it is still valid as the previous token, for another full rotation', () => {
    let t = rotateTokens(null, 'A', T0);
    t = rotateTokens(t, 'B', T0 + R);
    assert.equal(isTokenValid(t, 'A', T0 + R), true);
    assert.equal(isTokenValid(t, 'A', T0 + 2 * R - 1), true);
    assert.equal(isTokenValid(t, 'B', T0 + R), true);
  });

  test('someone who scans just before the code changes still has at least a full rotation', () => {
    // Scan at the last moment of the current code: the ticket is minted then, so what matters is the
    // scan itself being accepted, and it is, right up to the instant of rotation and beyond.
    let t = rotateTokens(null, 'A', T0);
    assert.equal(isTokenValid(t, 'A', T0 + R - 1), true);
    t = rotateTokens(t, 'B', T0 + R);
    assert.equal(isTokenValid(t, 'A', T0 + R + 1), true, 'the old code still works right after it changes');
    assert.equal(isTokenValid(t, 'A', T0 + R + 60_000), true, 'and for a good while after');
  });

  test('after two rotations it is gone', () => {
    let t = rotateTokens(null, 'A', T0);
    t = rotateTokens(t, 'B', T0 + R);
    t = rotateTokens(t, 'C', T0 + 2 * R);
    assert.equal(isTokenValid(t, 'A', T0 + 2 * R), false);
    assert.equal(isTokenValid(t, 'B', T0 + 2 * R), true);
    assert.equal(isTokenValid(t, 'C', T0 + 2 * R), true);
  });

  test('a late alarm cannot stretch a token past its limit (4 minutes)', () => {
    const t = rotateTokens(null, 'A', T0); // alarm never fired again
    assert.equal(isTokenValid(t, 'A', T0 + QR_TOKEN_TTL_MS - 1), true);
    assert.equal(isTokenValid(t, 'A', T0 + QR_TOKEN_TTL_MS), false);
  });

  test('the limit follows the interval it is given', () => {
    const t = rotateTokens(null, 'A', T0);
    assert.equal(isTokenValid(t, 'A', T0 + 15_999, tokenTtlFor(8000)), true);
    assert.equal(isTokenValid(t, 'A', T0 + 16_000, tokenTtlFor(8000)), false);
  });

  describe('the optional rotation override (for tests; production leaves it unset)', () => {
    test('unset, empty or null gives the 2-minute default', () => {
      for (const v of [undefined, null, '']) assert.equal(resolveRotateMs(v), QR_ROTATE_MS);
    });

    test('a sensible whole number of milliseconds is used, as a number or a string', () => {
      assert.equal(resolveRotateMs('8000'), 8000);
      assert.equal(resolveRotateMs(10_000), 10_000);
      assert.equal(resolveRotateMs(QR_ROTATE_MIN_MS), QR_ROTATE_MIN_MS);
      assert.equal(resolveRotateMs(QR_ROTATE_MAX_MS), QR_ROTATE_MAX_MS);
    });

    test('anything else is ignored rather than trusted: too small, too large, not a whole number, not a number', () => {
      for (const bad of [0, 1, 4999, QR_ROTATE_MAX_MS + 1, '-5000', 'abc', '8000.5', NaN, Infinity, '1e9', {}, [], true]) {
        assert.equal(resolveRotateMs(bad), QR_ROTATE_MS, String(bad));
      }
    });

    test('a scan always stays valid for two rotations whatever the interval', () => {
      for (const ms of [5000, 8000, 120_000, 600_000]) assert.equal(tokenTtlFor(ms), 2 * ms);
    });
  });

  test('wrong, empty, missing and non-string tokens are rejected', () => {
    const t = rotateTokens(null, 'A', T0);
    for (const p of ['B', '', 'a', 'AA', undefined, null, 5]) assert.equal(isTokenValid(t, p, T0), false, String(p));
    assert.equal(isTokenValid(null, 'A', T0), false);
  });

  test('tokens from the future (clock oddities) are not accepted', () => {
    const t = rotateTokens(null, 'A', T0 + 5000);
    assert.equal(isTokenValid(t, 'A', T0), false);
  });

  test('ticket cookie lasts 5 minutes from the scan', () => {
    assert.equal(isTicketFresh(T0, T0), true);
    assert.equal(isTicketFresh(T0, T0 + 299_999), true);
    assert.equal(isTicketFresh(T0, T0 + 300_000), false);
    assert.equal(isTicketFresh(T0 + 10, T0), false);
  });
});

describe('full names are public (names, never IDs)', () => {
  test('audit events, the draw record and public lists carry the full name and the label', () => {
    const reg = registered(2);
    assert.deepEqual(reg.events[0].payload, { entry_id: 'e0', name: 'Mark Ross', label: 'Mark R.', division: 'CSSR' });

    const drawn = drawAt(locked(2), 0);
    assert.equal(drawn.draw.name, drawn.events[0].payload.name);
    assert.ok(NAMES.includes(drawn.draw.name));

    const done = must(resolve(drawn.state, { resolution: 'confirmed' }, ctx())).state;
    const w = publicView(done).winners[0];
    assert.equal(w.name, drawn.draw.name);
    assert.equal(w.label, drawn.draw.label);

    const drawn2 = drawAt(done, 0);
    const noShow = must(resolve(drawn2.state, { resolution: 'no_show', reason: 'absent' }, ctx())).state;
    assert.equal(publicView(noShow).noShows[0].name, drawn2.draw.name);
  });

  test('the locked-list hash covers names: renaming someone changes it', () => {
    const a = registered(2).state;
    const b = structuredClone(a);
    b.entries[0].name = 'Mark Rossi';
    const rng = () => seq([1]);
    assert.notEqual(must(lock(a, ctx({ rng: rng() }))).state.listHash, must(lock(b, ctx({ rng: rng() }))).state.listHash);
  });
});

describe('draw timing, alarms and the phone view', () => {
  test('timing: the animation starts 1.5s after the spin and lasts 8s', () => {
    const d = drawAt(locked(3), 0).draw;
    const t = drawTiming(d);
    assert.equal(DRAW_LEAD_MS, 1500);
    assert.equal(t.startAt, d.drawnAt + 1500);
    assert.equal(t.endAt, d.drawnAt + 1500 + 8000);
  });

  test('the screen and host see the timing in pendingDraw', () => {
    const s = drawAt(locked(3), 1);
    const p = publicView(s.state, { revealPending: true }).pendingDraw;
    assert.deepEqual({ startAt: p.startAt, endAt: p.endAt }, drawTiming(s.draw));
  });

  test('alarm: REGISTRATION rotates the QR token every 2 minutes, immediately when there is none', () => {
    const s = registered(1).state;
    assert.equal(nextAlarmAt(s, null, 5000), 5000);
    assert.equal(nextAlarmAt(s, rotateTokens(null, 'A', 1000), 5000), 1000 + QR_ROTATE_MS);
    assert.equal(nextAlarmAt(s, rotateTokens(null, 'A', 1000), 5000, 8000), 9000, 'follows an overridden interval');
  });

  test('alarm: a late rotation fires at once (the time is in the past)', () => {
    const s = registered(1).state;
    const lateNow = 1000 + QR_ROTATE_MS + 90_000; // the alarm should have fired 90 s ago
    assert.ok(nextAlarmAt(s, rotateTokens(null, 'A', 1000), lateNow) <= lateNow);
  });

  test('alarm: LOCKED, FINISHED and PURGED need none', () => {
    for (const make of [AT.LOCKED, AT.LOCKED_AFTER_DRAW, AT.FINISHED, AT.PURGED]) {
      assert.equal(nextAlarmAt(make(), null, 5000), null);
    }
  });

  test('alarm: DRAWN wakes at the end of the animation, and never again afterwards (no alarm loop)', () => {
    const s = drawAt(locked(3), 0);
    const { endAt } = drawTiming(s.draw);
    assert.equal(nextAlarmAt(s.state, null, s.draw.drawnAt), endAt);
    assert.equal(nextAlarmAt(s.state, null, endAt - 1), endAt);
    assert.equal(nextAlarmAt(s.state, null, endAt), null);
    assert.equal(nextAlarmAt(s.state, null, endAt + 60_000), null);
  });

  describe('phoneView', () => {
    test('holds back the winner until the animation ends', () => {
      const s = drawAt(locked(4), 2);
      const { endAt } = drawTiming(s.draw);
      const before = phoneView(s.state, { deviceId: 'd0', now: endAt - 1 });
      assert.equal(before.pendingWinner, null);
      const after = phoneView(s.state, { deviceId: 'd0', now: endAt });
      assert.equal(after.pendingWinner.label, s.draw.label);
      assert.equal(after.pendingWinner.name, s.draw.name);
    });

    test('contains no entry list, no Employee IDs, no device ids, and no pending-draw internals', () => {
      const s = drawAt(locked(4), 2);
      const v = phoneView(s.state, { deviceId: 'd0', now: drawTiming(s.draw).endAt + 1 });
      const text = JSON.stringify(v);
      assert.equal('entries' in v, false);
      for (const id of IDS) assert.ok(!text.includes(id));
      assert.ok(!/empId|deviceId|"d[0-9]"|winnerIndex|poolHash/.test(text));
    });

    test('includes only this device\'s own entry', () => {
      const { state } = registered(3);
      const mine = phoneView(state, { deviceId: 'd1', now: 1 });
      assert.equal(mine.me.id, 'e1');
      assert.equal(mine.me.name, 'Priya Nair');
      assert.equal(mine.registeredCount, 3);
      assert.equal(phoneView(state, { deviceId: 'stranger', now: 1 }).me, null);
    });

    test('shows a removed, banned device that it is banned and has no entry', () => {
      let { state } = registered(2);
      state = must(removeEntry(state, { entryId: 'e0', reason: 'squatter' }, ctx())).state;
      const v = phoneView(state, { deviceId: 'd0', now: 1 });
      assert.equal(v.me, null);
      assert.equal(v.banned, true);
      assert.equal(phoneView(state, { deviceId: 'd1', now: 1 }).banned, false);
    });

    test('lists resolved winners and no-shows with names', () => {
      let s = drawAt(locked(3), 0);
      s = must(resolve(s.state, { resolution: 'confirmed' }, ctx()));
      const d2 = drawAt(s.state, 0);
      const done = must(resolve(d2.state, { resolution: 'no_show', reason: 'gone' }, ctx())).state;
      const v = phoneView(done, { deviceId: 'dX', now: 1 });
      assert.equal(v.winners.length, 1);
      assert.equal(v.noShows[0].reason, 'gone');
      assert.ok(v.winners[0].name);
    });
  });
});
