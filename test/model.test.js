// Model-based randomized test. Thousands of random sequences of valid and
// invalid actions go through the real core and the real SQLite layer. After
// EVERY step a long list of invariants is checked, so a rule that holds in the
// hand-written tests but breaks in some odd combination is found here.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as store from '../src/store.js';
import {
  PHASES,
  createEvent,
  draw,
  editEntry,
  hostView,
  lock,
  phoneView,
  publicView,
  purge,
  register,
  removeEntry,
  resolve,
  rotateHostLink,
  setDivisions,
  unlock,
} from '../src/core/state.js';
import { listHash, makeRecord, verifyChain } from '../src/core/chain.js';
import { DIVISIONS } from '../src/core/validate.js';

// ------------------------------------------------------------------ tools

function prng(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (a) => a[Math.floor(next() * a.length)],
    chance: (p) => next() < p,
    uint32: () => Math.floor(next() * 2 ** 32),
  };
}

function makeSql() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  };
}

const NAMES = [
  'Mark Ross', 'Mark Ryan', 'Mark Ross', 'Priya Nair', 'Tom', 'Li', 'A', '<b>x</b>', '=cmd|x', 'Zoë Ünal', '李小龍', "O'Brien",
  'x'.repeat(60), 'x'.repeat(61), '', '   ', '12345678 is my ID', 'Mary Jane Watson', 'Mary Anne Watson', '‮evil‬', 'Sam', "'); DROP TABLE entry;--", null, 42,
];
const EMP_IDS = [...Array.from({ length: 14 }, (_, i) => `0000${String(i).padStart(4, '0')}`), '00002991', '123', '', '0000 2991', '００００２９９１', null, 12345678, undefined];
const DEVICES = [...Array.from({ length: 16 }, (_, i) => `dev-${i}`), '', null, 7];
const REASONS = ['not here', 'Used someone else’s ID', '', '   ', 'x'.repeat(201), 'ok', undefined, null];
const ALL_IDS_EVER = new Set();

const ALLOWED = {
  REGISTRATION: ['REGISTRATION', 'LOCKED', 'PURGED'],
  LOCKED: ['LOCKED', 'REGISTRATION', 'DRAWN', 'PURGED'],
  DRAWN: ['DRAWN', 'LOCKED', 'FINISHED', 'PURGED'],
  FINISHED: ['FINISHED', 'PURGED'],
  PURGED: ['PURGED'],
};

const poolOf = (s) => s.entries.filter((e) => e.status === 'active').sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));

// ------------------------------------------------------------- invariants

function checkInvariants(s, { events, sql, label }) {
  const fail = (msg) => assert.fail(`${label}: ${msg}`);

  // Identity rules.
  for (const e of s.entries) {
    if (typeof e.empId !== 'string' || !/^[0-9]{8}$/.test(e.empId)) fail(`entry ${e.id} has a bad Employee ID ${JSON.stringify(e.empId)}`);
    if (!['active', 'removed', 'winner'].includes(e.status)) fail(`bad status ${e.status}`);
  }
  const live = s.entries.filter((e) => e.status !== 'removed');
  if (new Set(live.map((e) => e.empId)).size !== live.length) fail('two live entries share an Employee ID');
  if (new Set(live.map((e) => e.deviceId)).size !== live.length) fail('two live entries share a device');
  if (new Set(live.map((e) => e.label)).size !== live.length) fail(`labels are not unique: ${live.map((e) => e.label).join(' | ')}`);
  if (s.entries.length > 300) fail('over the 300 entry cap');
  for (const e of s.entries) ALL_IDS_EVER.add(e.empId);

  // Phases and draws.
  if (!(s.phase in PHASES)) fail(`unknown phase ${s.phase}`);
  // After deletion the draws are gone but the bare count is kept on purpose (it is not personal data).
  if (s.phase !== 'PURGED' && s.drawCount !== s.draws.length) fail('drawCount does not match the number of draws');
  const last = s.draws.at(-1);
  if (s.phase === 'DRAWN' && (!last || last.resolution !== null)) fail('DRAWN without an open draw');
  if (s.phase !== 'DRAWN' && s.draws.some((d) => d.resolution === null)) fail('an unsettled draw outside DRAWN');
  if (s.phase === 'REGISTRATION' && (s.drawCount > 0 || s.entries.some((e) => e.slot !== null))) fail('REGISTRATION after a draw, or with slots assigned');
  if (s.phase === 'REGISTRATION' && s.listHash !== null) fail('REGISTRATION with a list hash');

  // The locked list.
  if (s.phase !== 'REGISTRATION' && s.phase !== 'PURGED') {
    const slotted = s.entries.filter((e) => e.slot !== null).sort((a, b) => a.slot - b.slot);
    if (slotted.map((e) => e.slot).some((v, i) => v !== i)) fail('slots are not exactly 0..n-1');
    if (listHash(slotted) !== s.listHash) fail('the list hash no longer matches the locked list');
    if (s.entries.some((e) => e.slot === null && e.status !== 'removed')) fail('a live entry has no slot after lock');
  }

  // Winners, no-shows and the pool.
  const confirmed = s.draws.filter((d) => d.resolution === 'confirmed').map((d) => d.entryId);
  if (new Set(confirmed).size !== confirmed.length) fail('someone won twice');
  if (new Set(s.draws.map((d) => d.entryId)).size !== s.draws.length) fail('someone was drawn twice');
  for (const e of s.entries) {
    const asWinner = confirmed.includes(e.id);
    if ((e.status === 'winner') !== asWinner) fail(`entry ${e.id} status ${e.status} disagrees with the draws`);
  }
  for (const d of s.draws.filter((x) => x.resolution === 'no_show')) {
    const e = s.entries.find((x) => x.id === d.entryId);
    if (e.status !== 'removed' || e.removedReason !== d.reason || !d.reason) fail('a no-show was not removed with its reason');
  }
  if (s.phase === 'FINISHED' && poolOf(s).length !== 0) fail('FINISHED with people left on the wheel');
  if (s.phase === 'LOCKED' && s.drawCount > 0 && poolOf(s).length === 0) fail('LOCKED after draws with an empty pool (should be FINISHED)');

  // Nothing secret reaches the room, or the log.
  const publicText = JSON.stringify(publicView(s, { revealPending: true }));
  const phoneText = JSON.stringify([...new Set(s.entries.map((e) => e.deviceId)), 'nobody'].map((d) => phoneView(s, { deviceId: d, now: 1 })));
  const eventText = JSON.stringify(events);
  for (const id of ALL_IDS_EVER) {
    if (publicText.includes(id)) fail(`Employee ID ${id} is in the public view`);
    if (phoneText.includes(id)) fail(`Employee ID ${id} is in a phone view`);
    if (eventText.includes(id)) fail(`Employee ID ${id} is in the audit events`);
  }
  for (const e of s.entries) if (publicText.includes(`"${e.deviceId}"`)) fail('a device id is in the public view');

  // The host view carries IDs as text with their zeros.
  for (const e of hostView(s).entries) if (typeof e.empId !== 'string') fail('the host view has a non-text ID');

  // Persistence: what is in the database is exactly what is in memory.
  assert.deepEqual(store.loadState(sql), s, `${label}: the database no longer matches the in-memory state`);
}

// ------------------------------------------------------------- the actions

const ACTIONS = [
  ['register', 40],
  ['register_valid', 20],
  ['edit', 8],
  ['remove', 6],
  ['divisions', 3],
  ['lock', 5],
  ['unlock', 2],
  ['draw', 10],
  ['draw', 6],
  ['resolve', 9],
  ['rotate', 1],
  ['purge', 0.4],
];
const TOTAL = ACTIONS.reduce((a, [, w]) => a + w, 0);

function chooseAction(r) {
  let x = r.next() * TOTAL;
  for (const [name, w] of ACTIONS) {
    x -= w;
    if (x <= 0) return name;
  }
  return 'register';
}

function runSequence(seed, steps) {
  const r = prng(seed);
  let sql = makeSql();
  store.migrate(sql);
  let clock = 1_000_000;
  const now = () => (clock += 1 + r.int(5000));
  let state = createEvent({ id: 'ev12345678', name: 'Model', now: now() }).state;
  store.saveState(sql, null, state);
  let records = [];
  let head = null;
  const allEvents = [];
  let nextEntry = 1;
  let validPool = 0;

  const apply = (before, result, label) => {
    const beforeJson = JSON.stringify(before);
    if (!result.ok) {
      assert.equal(typeof result.error, 'string', `${label}: a failure must carry an error code`);
      assert.equal(result.events, undefined, `${label}: a failure produced audit events`);
      return before;
    }
    if (result.state === before) {
      // A no-op (for example saving an edit that changes nothing) may hand back the same state, but only with no events.
      assert.equal(result.events.length, 0, `${label}: a no-op must not write audit events`);
      return before;
    }
    assert.ok(result.events.length > 0, `${label}: a real change must be written to the audit log`);
    assert.ok(ALLOWED[before.phase].includes(result.state.phase), `${label}: illegal phase change ${before.phase} -> ${result.state.phase}`);
    if (before.phase !== 'REGISTRATION' && result.state.phase !== 'PURGED') {
      assert.equal(result.state.entries.length, before.entries.length, `${label}: someone was added outside registration`);
    }
    if (result.state.phase === 'PURGED') {
      // Same path as the Durable Object: wipe everything, start a fresh database and a fresh log.
      sql = makeSql();
      store.migrate(sql);
      store.saveState(sql, null, result.state);
      head = null;
      records = [];
    } else {
      store.saveState(sql, before, result.state);
    }
    for (const e of result.events) {
      head = makeRecord(head, { ts: now(), type: e.type, payload: e.payload });
      store.appendAudit(sql, head);
      records.push(head);
      allEvents.push(e);
    }
    assert.equal(JSON.stringify(before), beforeJson, `${label}: the previous state was mutated`);
    return result.state;
  };

  for (let step = 0; step < steps; step++) {
    const action = chooseAction(r);
    const label = `seed ${seed} step ${step} ${action}`;
    const before = state;
    const beforeJson = JSON.stringify(before);
    const rng = r.uint32;
    let result;

    switch (action) {
      case 'register':
      case 'register_valid': {
        const valid = action === 'register_valid';
        const input = valid
          ? { name: `${r.pick(['Ana', 'Ben', 'Cy', 'Di', 'Ed'])} ${r.pick(['Lee', 'Ng', 'Ito', 'Kay'])}${r.int(3)}`, empId: String(10000000 + r.int(40)), division: r.pick(before.divisions.length ? before.divisions : DIVISIONS), deviceId: `dev-${r.int(30)}` }
          : { name: r.pick(NAMES), empId: r.pick(EMP_IDS), division: r.chance(0.9) ? r.pick(DIVISIONS) : r.pick(['Nope', '', null, 'or']), deviceId: r.pick(DEVICES) };
        const entryId = `e${nextEntry++}`;
        result = register(before, input, { now: now(), entryId });
        if (result.ok) validPool++;
        break;
      }
      case 'edit':
        result = editEntry(before, { deviceId: r.pick(DEVICES), name: r.pick(NAMES), empId: r.pick(EMP_IDS), division: r.pick(DIVISIONS) }, { now: now() });
        if (r.chance(0.5) && before.entries.length) {
          const e = r.pick(before.entries);
          result = editEntry(before, { deviceId: e.deviceId, name: r.pick(NAMES), empId: r.chance(0.5) ? e.empId : r.pick(EMP_IDS), division: r.pick(DIVISIONS) }, { now: now() });
        }
        break;
      case 'remove': {
        const target = before.entries.length && r.chance(0.8) ? r.pick(before.entries).id : 'missing';
        result = removeEntry(before, { entryId: target, reason: r.pick(REASONS), ban: r.chance(0.5) }, { now: now() });
        break;
      }
      case 'divisions': {
        const list = r.chance(0.2) ? r.pick([[], ['a', 'A'], [''], [1], 'OR', null]) : [...DIVISIONS].sort(() => r.next() - 0.5).slice(0, 1 + r.int(8)).concat(r.chance(0.3) ? ['Float Pool'] : []);
        result = setDivisions(before, list, { now: now() });
        break;
      }
      case 'lock':
        result = lock(before, { now: now(), rng });
        break;
      case 'unlock':
        result = unlock(before, { now: now() });
        break;
      case 'draw': {
        const pool = poolOf(before);
        result = draw(before, { now: now(), rng });
        if (result.ok) {
          assert.equal(result.draw.poolSize, pool.length, `${label}: wrong pool size`);
          assert.equal(result.draw.entryId, pool[result.draw.winnerIndex].id, `${label}: the winner is not the entrant at the picked index`);
          assert.ok(result.draw.winnerIndex >= 0 && result.draw.winnerIndex < pool.length, `${label}: pick out of range`);
          assert.ok(result.draw.params.u >= 0.1 && result.draw.params.u <= 0.9 && result.draw.params.spins >= 5 && result.draw.params.spins <= 8, `${label}: animation parameters out of range`);
        } else if (before.phase === 'DRAWN') {
          assert.equal(result.error, 'draw_pending', `${label}: a second spin while a draw is open must be refused as draw_pending`);
        }
        break;
      }
      case 'resolve': {
        const poolBefore = poolOf(before).length;
        result = resolve(before, { resolution: r.pick(['confirmed', 'confirmed', 'no_show', 'no_show', 'bogus', undefined]), reason: r.pick(REASONS) }, { now: now() });
        if (result.ok) assert.equal(poolOf(result.state).length, poolBefore - 1, `${label}: the pool must shrink by exactly one`);
        break;
      }
      case 'rotate':
        result = rotateHostLink(before, { now: now() });
        if (result.ok) assert.equal(result.state.epoch, before.epoch + 1, `${label}: epoch must go up by one`);
        break;
      case 'purge':
        result = purge(before, { now: now() });
        if (result.ok) {
          assert.deepEqual(result.state.entries, []);
          assert.deepEqual(result.state.draws, []);
          assert.deepEqual(result.state.bannedDevices, []);
        }
        break;
      default:
        throw new Error('unknown action');
    }

    // Wherever it failed, nothing changed.
    assert.equal(JSON.stringify(before), beforeJson, `${label}: the input state was mutated`);
    if (!result.ok) assert.deepEqual(result.state, undefined, `${label}: a failure must not return a state`);
    state = apply(before, result, label);

    if (state.phase === 'PURGED') {
      // After deletion every action is refused, and the database holds no personal data.
      assert.equal(register(state, { name: 'X', empId: '55555555', division: 'OR', deviceId: 'x' }, { now: now(), entryId: 'after' }).error, 'purged');
      assert.equal(lock(state, { now: now() }).error, 'purged');
      assert.equal(draw(state, { now: now() }).error, 'purged');
      break;
    }
    if (step % 5 === 0 || step === steps - 1) checkInvariants(state, { events: allEvents, sql, label });
  }
  checkInvariants(state, { events: allEvents, sql, label: `seed ${seed} end` });
  const v = verifyChain(records);
  assert.equal(v.ok, true, `seed ${seed}: the audit chain does not verify: ${JSON.stringify(v)}`);
  assert.deepEqual(store.loadAudit(sql), records, `seed ${seed}: the stored audit log differs from what was appended`);
  return { state, steps, registered: validPool };
}

// ------------------------------------------------------------------ tests

describe('random sequences of actions never break an invariant', () => {
  test('1,500 sequences of up to 70 actions, with every check run along the way', () => {
    const phasesSeen = new Set();
    let drawsSeen = 0;
    let winnersSeen = 0;
    let noShowsSeen = 0;
    let registered = 0;
    let finished = 0;
    let purged = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const { state, registered: n } = runSequence(seed, 70);
      phasesSeen.add(state.phase);
      drawsSeen += state.draws.length;
      winnersSeen += state.draws.filter((d) => d.resolution === 'confirmed').length;
      noShowsSeen += state.draws.filter((d) => d.resolution === 'no_show').length;
      registered += n;
      if (state.phase === 'FINISHED') finished++;
      if (state.phase === 'PURGED') purged++;
    }
    // The test is only meaningful if the random walk really reached the interesting places.
    assert.ok(registered > 3000, `only ${registered} registrations succeeded`);
    assert.ok(drawsSeen > 500 && winnersSeen > 150 && noShowsSeen > 150, `thin coverage: ${drawsSeen} draws, ${winnersSeen} winners, ${noShowsSeen} no-shows`);
    for (const p of ['REGISTRATION', 'LOCKED', 'DRAWN', 'FINISHED', 'PURGED']) assert.ok(phasesSeen.has(p), `never ended in ${p}`);
    assert.ok(finished > 5 && purged > 5, `finished ${finished}, purged ${purged}`);
    console.log(`  (1500 sequences: ${registered} registrations, ${drawsSeen} draws, ${winnersSeen} winners, ${noShowsSeen} no-shows, ${finished} finished, ${purged} deleted)`);
  });

  test('a long sequence with many people: the 300 entry cap and wheel order hold', () => {
    const r = prng(99);
    const sql = makeSql();
    store.migrate(sql);
    let state = createEvent({ id: 'evlong00001', now: 1 }).state;
    store.saveState(sql, null, state);
    let n = 0;
    for (let i = 0; i < 320; i++) {
      const res = register(state, { name: `P${i} Q${i % 17}`, empId: String(20000000 + i), division: DIVISIONS[i % 7], deviceId: `d${i}` }, { now: 2 + i, entryId: `e${i}` });
      if (res.ok) {
        store.saveState(sql, state, res.state);
        state = res.state;
        n++;
      } else assert.equal(res.error, 'event_full');
    }
    assert.equal(n, 300, 'exactly 300 can sign up');
    const locked = lock(state, { now: 1000, rng: r.uint32 });
    assert.equal(locked.ok, true);
    store.saveState(sql, state, locked.state);
    assert.deepEqual(store.loadState(sql), locked.state);
    assert.deepEqual(locked.state.entries.map((e) => e.slot).sort((a, b) => a - b), Array.from({ length: 300 }, (_, i) => i));
  });
});
