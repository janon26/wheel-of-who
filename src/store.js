// SQLite persistence for one event. Works against any `sql` object shaped like
// the Durable Object's `ctx.storage.sql`: `sql.exec(query, ...bindings)`
// returning a cursor with `.toArray()`. Tests drive it with node:sqlite.
//
// The core state is a plain JSON object; this module maps it to the tables in
// the technical plan and back. Callers wrap `saveState` + `appendAudit` in one
// `transactionSync` so state and audit log never diverge.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS event (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     state TEXT NOT NULL,
     epoch INTEGER NOT NULL,
     divisions_json TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     locked_at INTEGER,
     list_hash TEXT,
     draw_count INTEGER NOT NULL
   )`,
  // emp_id is TEXT and the CHECK keeps it exactly 8 ASCII digits, so leading
  // zeros survive and nothing else can be stored, even by a buggy caller.
  `CREATE TABLE IF NOT EXISTS entry (
     id TEXT PRIMARY KEY,
     ord INTEGER NOT NULL,
     name TEXT NOT NULL,
     display_label TEXT NOT NULL,
     division TEXT NOT NULL,
     emp_id TEXT NOT NULL CHECK (typeof(emp_id) = 'text' AND length(emp_id) = 8 AND emp_id NOT GLOB '*[^0-9]*'),
     device_id TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     slot INTEGER,
     status TEXT NOT NULL CHECK (status IN ('active', 'removed', 'winner')),
     removed_reason TEXT
   )`,
  // One live entry per Employee ID and per device. A removed entry releases both
  // (the squatter case), which a plain UNIQUE column could not do.
  `CREATE UNIQUE INDEX IF NOT EXISTS entry_emp_id_live ON entry(emp_id) WHERE status != 'removed'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS entry_device_live ON entry(device_id) WHERE status != 'removed'`,
  `CREATE TABLE IF NOT EXISTS device_ban (device_id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS draw (
     n INTEGER PRIMARY KEY,
     entry_id TEXT NOT NULL,
     name TEXT NOT NULL,
     label TEXT NOT NULL,
     division TEXT NOT NULL,
     winner_index INTEGER NOT NULL,
     pool_size INTEGER NOT NULL,
     pool_hash TEXT NOT NULL,
     params_json TEXT NOT NULL,
     drawn_at INTEGER NOT NULL,
     resolution TEXT,
     reason TEXT,
     resolved_at INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS audit (
     seq INTEGER PRIMARY KEY,
     ts INTEGER NOT NULL,
     type TEXT NOT NULL,
     payload_json TEXT NOT NULL,
     prev_hash TEXT NOT NULL,
     hash TEXT NOT NULL
   )`,
  // The audit log is append-only at the database level too.
  `CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END`,
  `CREATE TABLE IF NOT EXISTS token (
     token TEXT PRIMARY KEY,
     issued_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
];

const rows = (sql, query, ...bindings) => sql.exec(query, ...bindings).toArray();

export function migrate(sql) {
  for (const stmt of SCHEMA) sql.exec(stmt);
}

/** True once the event row exists. A read only: probing an unknown id writes nothing. */
export function exists(sql) {
  const t = rows(sql, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event'`);
  if (t.length === 0) return false;
  return rows(sql, `SELECT id FROM event LIMIT 1`).length > 0;
}

// ------------------------------------------------------------------ state

const entryFromRow = (r) => ({
  id: r.id,
  name: r.name,
  label: r.display_label,
  division: r.division,
  empId: r.emp_id,
  deviceId: r.device_id,
  createdAt: r.created_at,
  slot: r.slot,
  status: r.status,
  removedReason: r.removed_reason,
});

const drawFromRow = (r) => ({
  n: r.n,
  entryId: r.entry_id,
  name: r.name,
  label: r.label,
  division: r.division,
  winnerIndex: r.winner_index,
  poolSize: r.pool_size,
  poolHash: r.pool_hash,
  params: JSON.parse(r.params_json),
  drawnAt: r.drawn_at,
  resolution: r.resolution,
  reason: r.reason,
  resolvedAt: r.resolved_at,
});

/** Read the whole core state back. Entry order is registration order. */
export function loadState(sql) {
  const [ev] = rows(sql, `SELECT * FROM event LIMIT 1`);
  if (!ev) return null;
  return {
    id: ev.id,
    name: ev.name,
    phase: ev.state,
    epoch: ev.epoch,
    divisions: JSON.parse(ev.divisions_json),
    entries: rows(sql, `SELECT * FROM entry ORDER BY ord`).map(entryFromRow),
    bannedDevices: rows(sql, `SELECT device_id FROM device_ban ORDER BY rowid`).map((r) => r.device_id),
    draws: rows(sql, `SELECT * FROM draw ORDER BY n`).map(drawFromRow),
    drawCount: ev.draw_count,
    createdAt: ev.created_at,
    lockedAt: ev.locked_at,
    listHash: ev.list_hash,
  };
}

const eventKey = (s) =>
  s && JSON.stringify([s.name, s.phase, s.epoch, s.divisions, s.createdAt, s.lockedAt, s.listHash, s.drawCount]);

/**
 * Persist the difference between `prev` (or null) and `next`. Only changed rows
 * are written, which keeps Durable Object row-write usage small. Entries and
 * draws are never deleted here; a purge recreates the database instead.
 */
export function saveState(sql, prev, next) {
  if (eventKey(prev) !== eventKey(next)) {
    sql.exec(
      `INSERT INTO event (id, name, state, epoch, divisions_json, created_at, locked_at, list_hash, draw_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, state = excluded.state, epoch = excluded.epoch,
         divisions_json = excluded.divisions_json, locked_at = excluded.locked_at,
         list_hash = excluded.list_hash, draw_count = excluded.draw_count`,
      next.id,
      next.name,
      next.phase,
      next.epoch,
      JSON.stringify(next.divisions),
      next.createdAt,
      next.lockedAt,
      next.listHash,
      next.drawCount,
    );
  }

  const prevEntries = new Map((prev?.entries ?? []).map((e) => [e.id, JSON.stringify(e)]));
  let ord = prev?.entries.length ?? 0;
  next.entries.forEach((e, i) => {
    const before = prevEntries.get(e.id);
    if (before === JSON.stringify(e)) return;
    // New entries append at the end; existing ones keep the position they were loaded with.
    const position = before === undefined ? ord++ : i;
    sql.exec(
      `INSERT INTO entry (id, ord, name, display_label, division, emp_id, device_id, created_at, slot, status, removed_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, display_label = excluded.display_label,
         division = excluded.division, emp_id = excluded.emp_id, slot = excluded.slot,
         status = excluded.status, removed_reason = excluded.removed_reason`,
      e.id,
      position,
      e.name,
      e.label,
      e.division,
      e.empId,
      e.deviceId,
      e.createdAt,
      e.slot,
      e.status,
      e.removedReason,
    );
  });

  const banned = new Set(prev?.bannedDevices ?? []);
  for (const d of next.bannedDevices) if (!banned.has(d)) sql.exec(`INSERT OR IGNORE INTO device_ban (device_id) VALUES (?)`, d);

  const prevDraws = new Map((prev?.draws ?? []).map((d) => [d.n, JSON.stringify(d)]));
  for (const d of next.draws) {
    if (prevDraws.get(d.n) === JSON.stringify(d)) continue;
    sql.exec(
      `INSERT INTO draw (n, entry_id, name, label, division, winner_index, pool_size, pool_hash, params_json, drawn_at, resolution, reason, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(n) DO UPDATE SET resolution = excluded.resolution, reason = excluded.reason, resolved_at = excluded.resolved_at`,
      d.n,
      d.entryId,
      d.name,
      d.label,
      d.division,
      d.winnerIndex,
      d.poolSize,
      d.poolHash,
      JSON.stringify(d.params),
      d.drawnAt,
      d.resolution,
      d.reason,
      d.resolvedAt,
    );
  }
}

// ------------------------------------------------------------------ audit

const recordFromRow = (r) => ({
  seq: r.seq,
  ts: r.ts,
  type: r.type,
  payload: JSON.parse(r.payload_json),
  prev_hash: r.prev_hash,
  hash: r.hash,
});

export function appendAudit(sql, rec) {
  sql.exec(
    `INSERT INTO audit (seq, ts, type, payload_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?)`,
    rec.seq,
    rec.ts,
    rec.type,
    JSON.stringify(rec.payload),
    rec.prev_hash,
    rec.hash,
  );
}

export function loadAudit(sql) {
  return rows(sql, `SELECT * FROM audit ORDER BY seq`).map(recordFromRow);
}

export function lastAudit(sql) {
  const [r] = rows(sql, `SELECT * FROM audit ORDER BY seq DESC LIMIT 1`);
  return r ? recordFromRow(r) : null;
}

// ----------------------------------------------------------------- tokens

/** Current and previous QR token (the two newest rows). */
export function loadTokens(sql) {
  const [cur, prev] = rows(sql, `SELECT token, issued_at FROM token ORDER BY issued_at DESC, rowid DESC LIMIT 2`);
  if (!cur) return null;
  return {
    current: { token: cur.token, issuedAt: cur.issued_at },
    previous: prev ? { token: prev.token, issuedAt: prev.issued_at } : null,
  };
}

/** Keep exactly the tokens in `tokens` (current + previous); `null` clears all. */
export function saveTokens(sql, tokens, ttlMs) {
  if (!tokens) {
    sql.exec(`DELETE FROM token`);
    return;
  }
  const keep = [tokens.current, tokens.previous].filter(Boolean);
  for (const t of keep) {
    sql.exec(`INSERT OR IGNORE INTO token (token, issued_at, expires_at) VALUES (?, ?, ?)`, t.token, t.issuedAt, t.issuedAt + ttlMs);
  }
  const marks = keep.map(() => '?').join(', ');
  sql.exec(`DELETE FROM token WHERE token NOT IN (${marks})`, ...keep.map((t) => t.token));
}
