import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as store from '../src/store.js';
import { createEvent, draw, editEntry, lock, register, removeEntry, resolve, rotateHostLink, rotateTokens, setDivisions } from '../src/core/state.js';
import { makeRecord, verifyChain } from '../src/core/chain.js';

/** A `sql` object shaped like a Durable Object's ctx.storage.sql, backed by node:sqlite. Counts statements. */
function makeSql() {
  const db = new DatabaseSync(':memory:');
  const log = [];
  return {
    log,
    exec(query, ...bindings) {
      log.push(query.trim().split(/\s+/).slice(0, 3).join(' '));
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  };
}

let clock = 1_000_000;
const now = () => (clock += 1000);
const seq = (vals) => {
  let i = 0;
  return () => vals[i++];
};

/** Applies a core transition, persists it the way the DO does, and returns the new state. */
function persist(sql, prev, result, head = { v: null }) {
  assert.equal(result.ok, true, JSON.stringify(result));
  store.saveState(sql, prev, result.state);
  let last = head.v;
  for (const e of result.events) {
    last = makeRecord(last, { ts: now(), type: e.type, payload: e.payload });
    store.appendAudit(sql, last);
  }
  head.v = last;
  return result.state;
}

function fresh() {
  const sql = makeSql();
  store.migrate(sql);
  const head = { v: null };
  const state = persist(sql, null, createEvent({ id: 'ev12345678', name: 'Test', now: now() }), head);
  return { sql, state, head };
}

const reg = (state, i, extra = {}) =>
  register(
    state,
    { name: `Person ${String.fromCharCode(65 + i)}`, empId: `0000000${i}`, division: 'OR', deviceId: `dev${i}`, ...extra },
    { now: now(), entryId: `e${i}` },
  );

describe('schema', () => {
  test('migrate is idempotent', () => {
    const sql = makeSql();
    store.migrate(sql);
    store.migrate(sql);
    assert.equal(store.exists(sql), false);
  });

  test('exists is false before the event row, true after, and reading never writes', () => {
    const sql = makeSql();
    assert.equal(store.exists(sql), false); // no tables at all
    assert.deepEqual(sql.log.filter((q) => /^(CREATE|INSERT|UPDATE|DELETE)/i.test(q)), []);
    const { sql: s2 } = fresh();
    assert.equal(store.exists(s2), true);
  });
});

describe('state round trip', () => {
  test('a full event survives save and load, in every phase', () => {
    const { sql, head, state: s0 } = fresh();
    let s = s0;
    for (let i = 0; i < 4; i++) s = persist(sql, s, reg(s, i), head);
    assert.deepEqual(store.loadState(sql), s);

    s = persist(sql, s, editEntry(s, { deviceId: 'dev1', name: 'Person Bee', empId: '00000001', division: 'CSSR' }, { now: now() }), head);
    s = persist(sql, s, removeEntry(s, { entryId: 'e3', reason: 'squatter' }, { now: now() }), head);
    s = persist(sql, s, setDivisions(s, [...s.divisions, 'Float Pool'], { now: now() }), head);
    assert.deepEqual(store.loadState(sql), s);

    s = persist(sql, s, lock(s, { now: now(), rng: seq([2, 1]) }), head);
    assert.deepEqual(store.loadState(sql), s);

    const drawn = draw(s, { now: now(), rng: seq([1, 5, 2]) });
    s = persist(sql, s, drawn, head);
    assert.equal(store.loadState(sql).phase, 'DRAWN');
    assert.deepEqual(store.loadState(sql), s);

    s = persist(sql, s, resolve(s, { resolution: 'no_show', reason: 'absent' }, { now: now() }), head);
    s = persist(sql, s, rotateHostLink(s, { now: now() }), head);
    s = persist(sql, s, draw(s, { now: now(), rng: seq([0, 1, 1]) }), head);
    s = persist(sql, s, resolve(s, { resolution: 'confirmed' }, { now: now() }), head);
    assert.deepEqual(store.loadState(sql), s);
    assert.equal(s.epoch, 1);
    assert.equal(s.draws.length, 2);
  });

  test('registration order is preserved (labels depend on it), even after edits', () => {
    const { sql, head, state: s0 } = fresh();
    let s = s0;
    for (let i = 0; i < 5; i++) s = persist(sql, s, reg(s, i), head);
    s = persist(sql, s, editEntry(s, { deviceId: 'dev0', name: 'Person Zed', empId: '00000000', division: 'OR' }, { now: now() }), head);
    assert.deepEqual(store.loadState(sql).entries.map((e) => e.id), ['e0', 'e1', 'e2', 'e3', 'e4']);
  });

  test('Employee IDs are stored as TEXT with leading zeros', () => {
    const { sql, head, state } = fresh();
    persist(sql, state, register(state, { name: 'Mark Ross', empId: '00002991', division: 'OR', deviceId: 'd0' }, { now: now(), entryId: 'm' }), head);
    const [row] = sql.exec(`SELECT emp_id, typeof(emp_id) AS t FROM entry`).toArray();
    assert.equal(row.emp_id, '00002991');
    assert.equal(row.t, 'text');
    assert.equal(store.loadState(sql).entries[0].empId, '00002991');
  });

  test('only changed rows are written', () => {
    const { sql, head, state } = fresh();
    let s = persist(sql, state, reg(state, 0), head);
    s = persist(sql, s, reg(s, 1), head);
    sql.log.length = 0;
    s = persist(sql, s, reg(s, 2), head); // adds one entry; labels of the others do not change
    const writes = sql.log.filter((q) => /^INSERT INTO (entry|event|draw)/.test(q));
    assert.deepEqual(writes, ['INSERT INTO entry']);
  });
});

describe('database-level guarantees', () => {
  const insertEntry = (sql, over = {}) => {
    const e = { id: 'x', emp_id: '12345678', device_id: 'd', status: 'active', ...over };
    sql.exec(
      `INSERT INTO entry (id, ord, name, display_label, division, emp_id, device_id, created_at, status) VALUES (?, 0, 'N', 'N', 'OR', ?, ?, 1, ?)`,
      e.id,
      e.emp_id,
      e.device_id,
      e.status,
    );
  };

  test('the CHECK refuses anything but 8 ASCII digits', () => {
    const { sql } = fresh();
    for (const bad of ['1234567', '123456789', '1234567a', '1234 567', '００００２９９１', '']) {
      assert.throws(() => insertEntry(sql, { emp_id: bad }), /CHECK/i, bad);
    }
    assert.throws(() => insertEntry(sql, { emp_id: 12345678 }), /CHECK|constraint/i, 'a number is coerced to text, but 2991-style loss is caught by length');
    insertEntry(sql, { id: 'ok', emp_id: '00002991' });
  });

  test('a number that lost its leading zeros cannot be stored', () => {
    const { sql } = fresh();
    assert.throws(() => insertEntry(sql, { emp_id: 2991 }), /CHECK/i);
  });

  test('one live entry per Employee ID, and per device', () => {
    const { sql } = fresh();
    insertEntry(sql, { id: 'a', emp_id: '00002991', device_id: 'd1' });
    assert.throws(() => insertEntry(sql, { id: 'b', emp_id: '00002991', device_id: 'd2' }), /UNIQUE/i);
    assert.throws(() => insertEntry(sql, { id: 'c', emp_id: '00000001', device_id: 'd1' }), /UNIQUE/i);
  });

  test('a removed entry releases its ID and device (the squatter case)', () => {
    const { sql } = fresh();
    insertEntry(sql, { id: 'squatter', emp_id: '00002991', device_id: 'sq' });
    sql.exec(`UPDATE entry SET status = 'removed' WHERE id = 'squatter'`);
    insertEntry(sql, { id: 'owner', emp_id: '00002991', device_id: 'real' });
    assert.equal(sql.exec(`SELECT count(*) AS n FROM entry`).toArray()[0].n, 2);
    // ...but two live ones still cannot coexist
    assert.throws(() => insertEntry(sql, { id: 'again', emp_id: '00002991', device_id: 'x' }), /UNIQUE/i);
  });

  test('winners still hold their ID', () => {
    const { sql } = fresh();
    insertEntry(sql, { id: 'w', emp_id: '00002991', device_id: 'w', status: 'winner' });
    assert.throws(() => insertEntry(sql, { id: 'dup', emp_id: '00002991', device_id: 'z' }), /UNIQUE/i);
  });

  test('status must be a known value', () => {
    const { sql } = fresh();
    assert.throws(() => insertEntry(sql, { status: 'banana' }), /CHECK/i);
  });
});

describe('audit table', () => {
  test('records round trip and the loaded chain verifies', () => {
    const { sql, head, state } = fresh();
    let s = state;
    for (let i = 0; i < 3; i++) s = persist(sql, s, reg(s, i), head);
    const records = store.loadAudit(sql);
    assert.equal(records.length, 4);
    assert.equal(verifyChain(records).ok, true);
    assert.deepEqual(store.lastAudit(sql), records.at(-1));
  });

  test('is append-only: UPDATE and DELETE are refused by the database', () => {
    const { sql } = fresh();
    assert.throws(() => sql.exec(`UPDATE audit SET type = 'x' WHERE seq = 1`), /append-only/);
    assert.throws(() => sql.exec(`DELETE FROM audit WHERE seq = 1`), /append-only/);
    assert.equal(store.loadAudit(sql).length, 1);
  });

  test('a failed state write leaves nothing half-applied when wrapped in a transaction', () => {
    const { sql, head, state } = fresh();
    sql.exec('BEGIN');
    const s = reg(state, 0);
    store.saveState(sql, state, s.state);
    assert.throws(() => insertDuplicateAudit(sql));
    sql.exec('ROLLBACK');
    assert.equal(store.loadState(sql).entries.length, 0);
    assert.equal(head.v.seq, 1);
  });

  function insertDuplicateAudit(sql) {
    sql.exec(`INSERT INTO audit (seq, ts, type, payload_json, prev_hash, hash) VALUES (1, 1, 'x', '{}', 'a', 'b')`);
  }

  test('lastAudit is null for an empty log', () => {
    const sql = makeSql();
    store.migrate(sql);
    assert.equal(store.lastAudit(sql), null);
  });
});

describe('qr tokens', () => {
  test('saves current and previous, loads them newest first', () => {
    const sql = makeSql();
    store.migrate(sql);
    assert.equal(store.loadTokens(sql), null);
    let t = rotateTokens(null, 'A', 1000);
    store.saveTokens(sql, t, 60_000);
    assert.deepEqual(store.loadTokens(sql), { current: { token: 'A', issuedAt: 1000 }, previous: null });
    t = rotateTokens(t, 'B', 31_000);
    store.saveTokens(sql, t, 60_000);
    assert.deepEqual(store.loadTokens(sql), { current: { token: 'B', issuedAt: 31_000 }, previous: { token: 'A', issuedAt: 1000 } });
  });

  test('older tokens are deleted, so only the two newest rows exist', () => {
    const sql = makeSql();
    store.migrate(sql);
    let t = null;
    for (let i = 0; i < 6; i++) {
      t = rotateTokens(t, `T${i}`, 1000 + i * 30_000);
      store.saveTokens(sql, t, 60_000);
    }
    assert.deepEqual(sql.exec(`SELECT token FROM token ORDER BY issued_at`).toArray().map((r) => r.token), ['T4', 'T5']);
  });

  test('null clears them (lock)', () => {
    const sql = makeSql();
    store.migrate(sql);
    store.saveTokens(sql, rotateTokens(null, 'A', 1), 60_000);
    store.saveTokens(sql, null);
    assert.equal(store.loadTokens(sql), null);
  });
});

describe('hostile text cannot change the SQL', () => {
  // Validation already rejects most of these. This goes around it on purpose,
  // so the store is safe even if a future change lets odd text through.
  const NASTY = [
    "'); DROP TABLE entry;--",
    "Robert'); DELETE FROM draw; --",
    '" OR 1=1 --',
    "x'; UPDATE event SET state='PURGED'; --",
    "\\; SELECT * FROM sqlite_master; --",
    '%_[]{}$?:@name',
    'multi\nline\r\nwith\ttab',
    'emoji \u{1F600} and ‮bidi‬',
    'a'.repeat(5000),
  ];

  test('names, reasons, divisions, device ids and labels round-trip exactly and the tables survive', () => {
    const sql = makeSql();
    store.migrate(sql);
    let state = createEvent({ id: 'evinject001', name: NASTY[0], now: 1 }).state;
    state.divisions = [...NASTY.slice(0, 5)];
    state.bannedDevices = [NASTY[1], NASTY[2]];
    state.entries = NASTY.map((text, i) => ({
      id: `e${i}`,
      name: text,
      label: text,
      division: text,
      empId: String(10000000 + i),
      deviceId: `${text}${i}`,
      createdAt: 5 + i,
      slot: null,
      status: i % 3 === 0 ? 'removed' : 'active',
      removedReason: i % 3 === 0 ? text : null,
    }));
    state.draws = [
      { n: 1, entryId: 'e1', name: NASTY[3], label: NASTY[3], division: NASTY[3], winnerIndex: 0, poolSize: 1, poolHash: NASTY[4], params: { u: 0.5, spins: 5, durationMs: 8000, note: NASTY[5] }, drawnAt: 9, resolution: 'no_show', reason: NASTY[6], resolvedAt: 10 },
    ];
    state.drawCount = 1;
    store.saveState(sql, null, state);
    assert.deepEqual(store.loadState(sql), state);

    for (const [i, text] of NASTY.entries()) {
      store.appendAudit(sql, makeRecord(store.lastAudit(sql), { ts: 100 + i, type: 'edited', payload: { text, note: NASTY[(i + 1) % NASTY.length] } }));
    }
    const log = store.loadAudit(sql);
    assert.equal(log.length, NASTY.length);
    assert.equal(verifyChain(log).ok, true);
    assert.deepEqual(log.map((r) => r.payload.text), NASTY);

    // Every table is still there with its rows, and the event is still in its real state.
    const tables = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).toArray().map((r) => r.name);
    for (const t of ['audit', 'device_ban', 'draw', 'entry', 'event']) assert.ok(tables.includes(t), `table ${t} is missing`);
    assert.equal(sql.exec(`SELECT count(*) AS n FROM entry`).toArray()[0].n, NASTY.length);
    assert.equal(sql.exec(`SELECT count(*) AS n FROM draw`).toArray()[0].n, 1);
    assert.equal(store.loadState(sql).phase, 'REGISTRATION');
  });

  test('hostile tokens go through the token table safely too', () => {
    const sql = makeSql();
    store.migrate(sql);
    const real = rotateTokens(null, 'A', 1);
    store.saveTokens(sql, real, 60_000);
    store.saveTokens(sql, rotateTokens(real, "'); DROP TABLE token;--", 2), 60_000);
    assert.ok(store.loadTokens(sql));
  });
});
