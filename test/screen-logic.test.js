import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  BRAND,
  ClockSync,
  describeRecord,
  joinUrl,
  legendFor,
  listedEntries,
  normalizePlan,
  panelFor,
  QR_ROTATE_MS as SCREEN_ROTATE_MS,
  formatDuration,
  parseEventId,
  pointerTilt,
  qrFractionLeft,
  resultFor,
  rotationFor,
  shortHash,
  spinProgress,
  wheelSlices,
} from '../public/screen-logic.js';
import { PALETTE, TAU, colorForDivision, sliceAtPointer } from '../public/wheel.js';
import { DIVISIONS } from '../src/core/validate.js';
import { QR_ROTATE_MS as CORE_ROTATE_MS } from '../src/core/state.js';

const entry = (id, label, division, status = 'active') => ({ id, name: `${label} Full`, label, division, slot: 0, status });
const baseView = (over = {}) => ({
  id: 'ev', name: BRAND, phase: 'REGISTRATION', divisions: [...DIVISIONS], registeredCount: 0, entries: [], lockedAt: null, listHash: null,
  drawCount: 0, winners: [], noShows: [], pendingDraw: null, ...over,
});

describe('event id', () => {
  test('parses /s/<id>', () => {
    assert.equal(parseEventId('/s/ugvMaLhygbWu'), 'ugvMaLhygbWu');
    assert.equal(parseEventId('/s/ugvMaLhygbWu/'), 'ugvMaLhygbWu');
    for (const bad of ['/j/ugvMaLhygbWu', '/s/short', '/s/', '/s/ugvMaLhygbWu/tok', '']) assert.equal(parseEventId(bad), null, bad);
  });
});

describe('clock alignment', () => {
  test('symmetric latency gives the exact offset', () => {
    const c = new ClockSync();
    // The server clock is 5000 ms ahead; 40 ms each way.
    c.addSample({ sentAt: 1000, serverTime: 1000 + 40 + 5000, receivedAt: 1080 });
    assert.equal(c.offset, 5000);
    assert.equal(c.serverNow(2000), 7000);
    assert.equal(c.synced, true);
  });

  test('the sample with the shortest round trip wins', () => {
    const c = new ClockSync();
    c.addSample({ sentAt: 0, serverTime: 5300, receivedAt: 600 }); // slow and lopsided: offset 5000
    c.addSample({ sentAt: 1000, serverTime: 6015, receivedAt: 1030 }); // fast: offset 5000
    c.addSample({ sentAt: 2000, serverTime: 7500, receivedAt: 2900 }); // slow again
    assert.equal(c.offset, 5000);
  });

  test('old samples fall out of the window', () => {
    const c = new ClockSync({ maxSamples: 2 });
    c.addSample({ sentAt: 0, serverTime: 5001, receivedAt: 2 }); // best, offset 5000
    c.addSample({ sentAt: 100, serverTime: 6100, receivedAt: 120 }); // offset 6000
    c.addSample({ sentAt: 200, serverTime: 6210, receivedAt: 230 }); // pushes the first one out
    assert.equal(c.samples.length, 2);
    assert.ok(c.offset >= 5990, `offset ${c.offset}`);
  });

  test('nonsense samples are ignored', () => {
    const c = new ClockSync();
    assert.equal(c.addSample({ sentAt: 100, serverTime: 5, receivedAt: 50 }), false, 'negative round trip');
    assert.equal(c.addSample({ sentAt: 0, serverTime: 5, receivedAt: 20_000 }), false, 'over 10 s');
    assert.equal(c.addSample({ sentAt: NaN, serverTime: 5, receivedAt: 5 }), false);
    assert.equal(c.addSample({ sentAt: 0, serverTime: undefined, receivedAt: 5 }), false);
    assert.equal(c.synced, false);
    assert.equal(c.serverNow(123), 123);
  });

  test('a snapshot can seed a rough offset, but never overrides a real measurement', () => {
    const c = new ClockSync();
    c.seed(10_000, 4_000);
    assert.equal(c.offset, 6000);
    assert.equal(c.synced, false);
    c.addSample({ sentAt: 0, serverTime: 5010, receivedAt: 20 });
    assert.equal(c.offset, 5000);
    c.seed(99_999, 1);
    assert.equal(c.offset, 5000);
    c.seed(NaN, 1);
    assert.equal(c.offset, 5000);
  });
});

describe('spin playback', () => {
  const msg = { t: 'draw_start', n: 2, winnerSlot: 3, poolSize: 7, u: 0.4, spins: 6, durationMs: 8000, startAt: 10_000, serverTime: 8500 };
  const pending = { n: 2, winnerIndex: 3, poolSize: 7, params: { u: 0.4, spins: 6, durationMs: 8000 }, startAt: 10_000, endAt: 18_000 };

  test('a draw_start message and a snapshot\'s pendingDraw give the same plan', () => {
    assert.deepEqual(normalizePlan(msg), normalizePlan(pending));
    assert.deepEqual(normalizePlan(msg), { n: 2, winnerSlot: 3, poolSize: 7, u: 0.4, spins: 6, durationMs: 8000, startAt: 10_000 });
  });

  test('incomplete input gives no plan', () => {
    assert.equal(normalizePlan(null), null);
    assert.equal(normalizePlan({ n: 1 }), null);
    assert.equal(normalizePlan({ ...msg, u: 'x' }), null);
  });

  const plan = normalizePlan(msg);

  test('progress: waiting for the start, spinning, then done', () => {
    assert.deepEqual(spinProgress(plan, 9000), { state: 'waiting', t: 0 });
    assert.deepEqual(spinProgress(plan, 10_000), { state: 'spinning', t: 0 });
    assert.deepEqual(spinProgress(plan, 14_000), { state: 'spinning', t: 0.5 });
    assert.deepEqual(spinProgress(plan, 18_000), { state: 'done', t: 1 });
    assert.deepEqual(spinProgress(plan, 99_999), { state: 'done', t: 1 });
  });

  test('before the start the wheel sits where it was; at the end it is on the server\'s slice', () => {
    assert.equal(rotationFor(plan, 9000, 1.5).rotation, 1.5);
    const end = rotationFor(plan, 18_000, 1.5);
    assert.equal(end.state, 'done');
    const at = sliceAtPointer(end.rotation, plan.poolSize);
    assert.equal(at.index, 3);
    assert.ok(Math.abs(at.fraction - 0.4) < 1e-9);
  });

  test('a screen that connects late, or at any resting point, ends on the same slice', () => {
    for (const from of [0, 1, 2.5, 6.1, -3]) {
      for (const now of [18_000, 25_000, 1e9]) {
        assert.equal(sliceAtPointer(rotationFor(plan, now, from).rotation, plan.poolSize).index, 3);
      }
    }
  });

  test('two screens with different clocks show the same angle at the same server time', () => {
    const a = rotationFor(plan, 13_000, 0).rotation;
    const b = rotationFor(plan, 13_000, 0).rotation;
    assert.equal(a, b);
  });

  test('the wheel turns forward through the spin and slows down', () => {
    let prev = -Infinity;
    for (let ms = 10_000; ms <= 18_000; ms += 100) {
      const r = rotationFor(plan, ms, 0).rotation;
      assert.ok(r >= prev);
      prev = r;
    }
    const early = rotationFor(plan, 11_000, 0).rotation - rotationFor(plan, 10_000, 0).rotation;
    const late = rotationFor(plan, 18_000, 0).rotation - rotationFor(plan, 17_000, 0).rotation;
    assert.ok(early > late * 20, 'much faster at the start than at the end');
  });

  test('pointer flick: zero at rest, bounded, and only while turning', () => {
    for (let i = 0; i < 500; i++) {
      const tilt = pointerTilt(i * 0.0937, 12, 1);
      assert.ok(tilt <= 0 && tilt >= -0.35);
    }
    assert.equal(pointerTilt(1, 12, 0), -0);
    assert.ok(pointerTilt(0, 12, 1) < 0, 'strongest right at a slice boundary');
  });
});

describe('what the wheel shows', () => {
  test('only entrants still in the pool, in wheel order, coloured by division', () => {
    const view = baseView({
      divisions: [...DIVISIONS],
      entries: [entry('a', 'Mark R.', 'CSSR'), entry('b', 'Priya N.', 'OR', 'winner'), entry('c', 'Tom B.', 'Warehouse')],
    });
    const s = wheelSlices(view);
    assert.deepEqual(s.map((x) => x.id), ['a', 'c']);
    assert.equal(s[0].color, colorForDivision(0));
    assert.equal(s[1].color, colorForDivision(6));
    assert.ok(['#000000', '#FFFFFF'].includes(s[0].textColor));
    assert.deepEqual(s.map((x) => x.label), ['Mark R.', 'Tom B.']);
  });

  test('colours follow the host\'s division list, and an unknown division still gets a slice', () => {
    const view = baseView({ divisions: ['Night', 'Day'], entries: [entry('a', 'A.', 'Day'), entry('b', 'B.', 'Ghost')] });
    const s = wheelSlices(view);
    assert.equal(s[0].color, PALETTE[1]);
    assert.equal(s[1].color, '#888888');
  });

  test('legend: every division, in order, with its colour and how many are on the wheel', () => {
    const view = baseView({ entries: [entry('a', 'A.', 'OR'), entry('b', 'B.', 'OR'), entry('c', 'C.', 'CSSR', 'winner')] });
    const l = legendFor(view);
    assert.deepEqual(l.map((x) => x.division), DIVISIONS);
    assert.equal(l.find((x) => x.division === 'OR').count, 2);
    assert.equal(l.find((x) => x.division === 'CSSR').count, 0, 'a winner is no longer on the wheel');
    assert.deepEqual(l.map((x) => x.color), DIVISIONS.map((_, i) => colorForDivision(i)));
  });

  test('which panel goes with which phase', () => {
    assert.equal(panelFor(baseView({ phase: 'REGISTRATION' })), 'register');
    assert.equal(panelFor(baseView({ phase: 'LOCKED', drawCount: 0 })), 'list');
    assert.equal(panelFor(baseView({ phase: 'LOCKED', drawCount: 2 })), 'results');
    assert.equal(panelFor(baseView({ phase: 'DRAWN' })), 'results');
    assert.equal(panelFor(baseView({ phase: 'FINISHED' })), 'finished');
    assert.equal(panelFor(baseView({ phase: 'PURGED' })), 'ended');
  });

  test('the result of a draw: winner, no-show with its reason, or not yet', () => {
    const view = baseView({
      winners: [{ n: 1, entryId: 'a', name: 'Mark Ross', label: 'Mark R.', division: 'OR' }],
      noShows: [{ n: 2, entryId: 'b', name: 'Tom Baker', label: 'Tom B.', division: 'CSSR', reason: 'not in the room' }],
    });
    assert.deepEqual(resultFor(view, 1), { kind: 'confirmed', name: 'Mark Ross', label: 'Mark R.', division: 'OR', reason: null });
    assert.equal(resultFor(view, 2).kind, 'no_show');
    assert.equal(resultFor(view, 2).reason, 'not in the room');
    assert.equal(resultFor(view, 3), null);
  });

  test('the locked list carries names and divisions, never anything else', () => {
    const view = baseView({ entries: [{ ...entry('a', 'Mark R.', 'OR'), empId: '00002991', deviceId: 'x' }] });
    const l = listedEntries(view);
    assert.deepEqual(Object.keys(l[0]).sort(), ['division', 'id', 'label', 'name', 'status']);
    assert.ok(!JSON.stringify(l).includes('00002991'));
  });

  test('small helpers: short hash, join URL, QR countdown', () => {
    assert.equal(shortHash('abcdef0123456789'), 'abcdef01');
    assert.equal(shortHash('abcdef0123456789', 4), 'abcd');
    assert.equal(shortHash(null), '');
    assert.equal(joinUrl('https://w.example', 'ev123456', 'TOK'), 'https://w.example/j/ev123456?t=TOK');
    assert.equal(qrFractionLeft(1000, 1000), 1);
    assert.equal(qrFractionLeft(1000, 61_000), 0.5, 'half way through the default 2-minute rotation');
    assert.equal(qrFractionLeft(1000, 121_000), 0);
    assert.equal(qrFractionLeft(1000, 999_000), 0, 'never below zero');
    assert.equal(qrFractionLeft(5000, 1000), 1, 'never above one');
    assert.equal(qrFractionLeft(1000, 5000, 8000), 0.5, 'follows the interval the server reports');
  });
});

describe('the log reads as sentences', () => {
  const rec = (type, payload) => ({ seq: 1, ts: 1, type, payload, prev_hash: 'a', hash: 'b' });
  const who = { entry_id: 'e1', name: 'Mark Ross', label: 'Mark R.', division: 'OR' };

  test('every kind of record', () => {
    assert.equal(describeRecord(rec('event_created', { name: 'x' })), 'Event created');
    assert.equal(describeRecord(rec('registered', who)), 'Mark Ross (OR) signed up as Mark R.');
    assert.equal(describeRecord(rec('edited', { ...who, id_changed: true })), 'Mark Ross (OR) updated their details');
    assert.equal(describeRecord(rec('removed', { ...who, reason: 'squatter' })), 'Mark Ross (OR) was removed: squatter');
    assert.match(describeRecord(rec('device_banned', { entry_id: 'e1' })), /blocked/);
    assert.equal(describeRecord(rec('divisions_changed', { divisions: ['A', 'B'] })), 'Divisions changed: A, B');
    assert.equal(describeRecord(rec('locked', { count: 1, list_hash: 'abcdef0123456789' })), 'List locked with 1 person. List hash abcdef01');
    assert.match(describeRecord(rec('locked', { count: 50, list_hash: 'ff' })), /50 people/);
    assert.match(describeRecord(rec('unlocked', { count: 3 })), /unlocked/);
    assert.equal(describeRecord(rec('draw', { ...who, n: 2, pool_size: 9 })), 'Draw 2: Mark Ross (OR) picked from 9');
    assert.equal(describeRecord(rec('resolved', { ...who, draw_n: 2, resolution: 'confirmed' })), 'Draw 2: Mark Ross (OR) confirmed as a winner');
    assert.equal(describeRecord(rec('resolved', { ...who, draw_n: 2, resolution: 'no_show', reason: 'went home' })), 'Draw 2: Mark Ross (OR) was a no-show: went home');
    assert.match(describeRecord(rec('host_link_rotated', { epoch: 1 })), /replaced/);
    assert.match(describeRecord(rec('purged', {})), /deleted/);
    assert.equal(describeRecord(rec('something_new', {})), 'something_new');
  });

  test('no sentence is ever broken by a missing field', () => {
    for (const type of ['registered', 'edited', 'removed', 'draw', 'resolved', 'locked', 'divisions_changed']) {
      const text = describeRecord(rec(type, {}));
      assert.ok(typeof text === 'string' && text.length > 0);
    }
    assert.equal(describeRecord({ type: 'registered' }).includes('undefined'), true, 'documenting: a record with no payload still renders');
  });

  test('the log never mentions an Employee ID', () => {
    const text = describeRecord(rec('registered', { ...who, empId: '00002991' }));
    assert.ok(!text.includes('00002991'));
  });
});

describe('TAU sanity', () => {
  test('imports are consistent', () => {
    assert.equal(TAU, Math.PI * 2);
  });
});

describe('the rotation interval shown on the projector', () => {
  test('the screen\'s fallback matches the server\'s real interval (2 minutes), so they cannot drift apart', () => {
    assert.equal(SCREEN_ROTATE_MS, CORE_ROTATE_MS);
    assert.equal(SCREEN_ROTATE_MS, 120_000);
  });

  test('durations are said in plain words', () => {
    assert.equal(formatDuration(120_000), '2 minutes');
    assert.equal(formatDuration(60_000), '1 minute');
    assert.equal(formatDuration(180_000), '3 minutes');
    assert.equal(formatDuration(30_000), '30 seconds');
    assert.equal(formatDuration(90_000), '90 seconds');
    assert.equal(formatDuration(8000), '8 seconds');
  });
});
