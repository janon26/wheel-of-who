// Event state machine. Pure JS: no clock, no I/O, no Cloudflare imports.
//
//   REGISTRATION --lock--> LOCKED --draw--> DRAWN --resolve--> LOCKED
//        ^                    |                 |                 |
//        +--unlock (only      |                 +--> FINISHED <---+ (pool empty)
//           before 1st draw)  +--purge (any phase) --> PURGED
//
// Every transition takes the current state plus a context and returns either
//   { ok: true,  state, events, ...extra }   (new state, audit events to append)
//   { ok: false, error, ...details }         (state untouched, nothing to log)
// The input state is never mutated. The adapter (Durable Object) persists the
// new state and appends `events` to the hash chain in one synchronous step.
//
// Context: { now: ms since epoch, rng?: () => uint32 }, plus `entryId` for register.
// Audit payloads carry names, labels and divisions, never Employee IDs.

import {
  DIVISIONS,
  MAX_ENTRIES,
  constantTimeEqual,
  validateDeviceId,
  validateDivisionList,
  validateEventName,
  validateReason,
  validateRegistration,
} from './validate.js';
import { buildLabels } from './labels.js';
import { listHash, poolHash } from './chain.js';
import { pickWinner, shuffle } from './rng.js';

export const PHASES = Object.freeze({
  REGISTRATION: 'REGISTRATION',
  LOCKED: 'LOCKED',
  DRAWN: 'DRAWN',
  FINISHED: 'FINISHED',
  PURGED: 'PURGED',
});

export const DRAW_DURATION_MS = 8000;
/** Delay between the spin command and the animation start, so screen and host can prepare. */
export const DRAW_LEAD_MS = 1500;
export const DEFAULT_EVENT_NAME = 'Wheel Of Who?';

// ---------------------------------------------------------------- helpers

const ok = (state, events = [], extra = {}) => ({ ok: true, state, events, ...extra });
const fail = (error, extra = {}) => ({ ok: false, error, ...extra });
const ev = (type, payload) => ({ type, payload });

/** Reject if the event is purged or not in one of the allowed phases. */
function guard(state, allowed, code = 'wrong_phase') {
  if (state.phase === PHASES.PURGED) return fail('purged');
  return allowed.includes(state.phase) ? null : fail(code);
}

function requireNow(ctx) {
  if (!ctx || !Number.isInteger(ctx.now)) throw new TypeError('ctx.now (integer ms) is required');
  return ctx.now;
}

/** Entries still in play before lock, or active in the pool after lock, in wheel order. */
function poolOf(state) {
  return state.entries
    .filter((e) => e.status === 'active')
    .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));
}

/** Recompute labels for everyone not removed. Only called while registration is open. */
function relabel(s) {
  const live = s.entries.filter((e) => e.status !== 'removed');
  const labels = buildLabels(live.map((e) => ({ id: e.id, name: e.name })));
  for (const e of live) e.label = labels.get(e.id);
}

const entryAudit = (e) => ({ entry_id: e.id, name: e.name, label: e.label, division: e.division });

// --------------------------------------------------------------- creation

export function createEvent({ id, name, now }) {
  if (typeof id !== 'string' || id.length === 0) return fail('bad_event_id');
  if (!Number.isInteger(now)) throw new TypeError('now (integer ms) is required');
  let eventName = DEFAULT_EVENT_NAME;
  if (name !== undefined && name !== null) {
    const v = validateEventName(name);
    if (!v.ok) return fail(v.error);
    eventName = v.value;
  }
  const state = {
    id,
    name: eventName,
    phase: PHASES.REGISTRATION,
    epoch: 0,
    divisions: [...DIVISIONS],
    entries: [],
    bannedDevices: [],
    draws: [],
    drawCount: 0,
    createdAt: now,
    lockedAt: null,
    listHash: null,
  };
  return ok(state, [ev('event_created', { event_id: id, name: eventName, divisions: [...DIVISIONS] })]);
}

// ----------------------------------------------------------- registration

/**
 * Add an entry. `input`: { name, empId, division, deviceId } where empId is
 * a TEXT string. `ctx.entryId` is the new entry's id (a random uuid from the adapter).
 */
export function register(state, input, ctx) {
  const g = guard(state, [PHASES.REGISTRATION], 'registration_closed');
  if (g) return g;
  const now = requireNow(ctx);
  if (typeof ctx.entryId !== 'string' || !ctx.entryId) throw new TypeError('ctx.entryId is required');

  const dev = validateDeviceId(input?.deviceId);
  if (!dev.ok) return fail(dev.error);
  const v = validateRegistration(input, { divisions: state.divisions });
  if (!v.ok) return fail('invalid', { fields: v.errors });

  if (state.bannedDevices.includes(dev.value)) return fail('device_banned');
  if (state.entries.some((e) => e.status !== 'removed' && e.deviceId === dev.value)) {
    return fail('device_has_entry');
  }
  if (state.entries.filter((e) => e.status !== 'removed').length >= MAX_ENTRIES) return fail('event_full');
  // A removed entry frees its Employee ID (the squatter case), so only live entries count.
  if (state.entries.some((e) => e.status !== 'removed' && e.empId === v.value.empId)) {
    return fail('emp_id_taken');
  }

  const s = structuredClone(state);
  const entry = {
    id: ctx.entryId,
    name: v.value.name,
    label: v.value.name,
    division: v.value.division,
    empId: v.value.empId, // text, always. "00002991" stays "00002991".
    deviceId: dev.value,
    createdAt: now,
    slot: null,
    status: 'active',
    removedReason: null,
  };
  s.entries.push(entry);
  relabel(s);
  const saved = s.entries[s.entries.length - 1];
  return ok(s, [ev('registered', entryAudit(saved))], { entryId: saved.id, label: saved.label });
}

/** A device fixes typos in its own entry. Only while registration is open. */
export function editEntry(state, input, ctx) {
  const g = guard(state, [PHASES.REGISTRATION], 'registration_closed');
  if (g) return g;
  requireNow(ctx);

  const dev = validateDeviceId(input?.deviceId);
  if (!dev.ok) return fail(dev.error);
  if (state.bannedDevices.includes(dev.value)) return fail('device_banned');
  const current = state.entries.find((e) => e.status !== 'removed' && e.deviceId === dev.value);
  if (!current) return fail('no_entry_for_device');

  const v = validateRegistration(input, { divisions: state.divisions });
  if (!v.ok) return fail('invalid', { fields: v.errors });
  if (state.entries.some((e) => e.status !== 'removed' && e.id !== current.id && e.empId === v.value.empId)) {
    return fail('emp_id_taken');
  }

  const idChanged = current.empId !== v.value.empId;
  const changed = idChanged || current.name !== v.value.name || current.division !== v.value.division;
  if (!changed) return ok(state, [], { entryId: current.id, label: current.label });

  const s = structuredClone(state);
  const e = s.entries.find((x) => x.id === current.id);
  e.name = v.value.name;
  e.division = v.value.division;
  e.empId = v.value.empId;
  relabel(s);
  return ok(s, [ev('edited', { ...entryAudit(e), id_changed: idChanged })], { entryId: e.id, label: e.label });
}

/**
 * Host removes an entry before lock (e.g. an ID squatter). `ban` (default
 * true) also blocks that device from registering again. The Employee ID is
 * freed for its real owner.
 */
export function removeEntry(state, { entryId, reason, ban = true }, ctx) {
  const g = guard(state, [PHASES.REGISTRATION]);
  if (g) return g;
  requireNow(ctx);

  const target = state.entries.find((e) => e.id === entryId && e.status !== 'removed');
  if (!target) return fail('not_found');
  const r = validateReason(reason);
  if (!r.ok) return fail(r.error);

  const s = structuredClone(state);
  const e = s.entries.find((x) => x.id === entryId);
  e.status = 'removed';
  e.removedReason = r.value;
  const events = [ev('removed', { ...entryAudit(e), reason: r.value })];
  if (ban) {
    if (!s.bannedDevices.includes(e.deviceId)) s.bannedDevices.push(e.deviceId);
    events.push(ev('device_banned', { entry_id: e.id }));
  }
  relabel(s);
  return ok(s, events);
}

/** Host edits the division dropdown. Only before lock. */
export function setDivisions(state, list, ctx) {
  const g = guard(state, [PHASES.REGISTRATION]);
  if (g) return g;
  requireNow(ctx);
  const v = validateDivisionList(list);
  if (!v.ok) return fail(v.error);
  const inUse = [...new Set(state.entries.filter((e) => e.status !== 'removed').map((e) => e.division))].filter(
    (d) => !v.value.includes(d),
  );
  if (inUse.length > 0) return fail('division_in_use', { divisions: inUse });
  const s = structuredClone(state);
  s.divisions = v.value;
  return ok(s, [ev('divisions_changed', { divisions: v.value })]);
}

// -------------------------------------------------------- lock and unlock

/**
 * Freeze the list. Slice order is shuffled once here with the CSPRNG and then
 * never changes; labels are frozen (no more relabeling after this point).
 */
export function lock(state, ctx) {
  const g = guard(state, [PHASES.REGISTRATION]);
  if (g) return g;
  const now = requireNow(ctx);
  if (!state.entries.some((e) => e.status === 'active')) return fail('no_entries');

  const s = structuredClone(state);
  relabel(s);
  const order = shuffle(
    s.entries.filter((e) => e.status === 'active'),
    ctx.rng,
  );
  order.forEach((e, i) => {
    e.slot = i;
  });
  s.phase = PHASES.LOCKED;
  s.lockedAt = now;
  s.listHash = listHash(order);
  return ok(s, [
    ev('locked', { count: order.length, list_hash: s.listHash, entries: order.map(entryAudit) }),
  ]);
}

/** Back to registration. Only while LOCKED and before the first draw. Logged. */
export function unlock(state, ctx) {
  const g = guard(state, [PHASES.LOCKED]);
  if (g) return g;
  requireNow(ctx);
  if (state.drawCount > 0) return fail('draw_started');
  const s = structuredClone(state);
  s.phase = PHASES.REGISTRATION;
  s.lockedAt = null;
  s.listHash = null;
  for (const e of s.entries) e.slot = null;
  relabel(s);
  return ok(s, [ev('unlocked', { count: s.entries.filter((e) => e.status === 'active').length })]);
}

// --------------------------------------------------------- draw / resolve

/**
 * Spin. The winner index is picked first, uniformly, by the CSPRNG with
 * rejection sampling; animation parameters come afterwards. While a draw is
 * unresolved (DRAWN) another spin is refused: the host cannot re-roll.
 */
export function draw(state, ctx) {
  if (state.phase === PHASES.DRAWN) return fail('draw_pending');
  const g = guard(state, [PHASES.LOCKED]);
  if (g) return g;
  const now = requireNow(ctx);
  const pool = poolOf(state);
  if (pool.length === 0) return fail('empty_pool');

  const { index, u, spins } = pickWinner(pool.length, ctx.rng);
  const winner = pool[index];
  const n = state.drawCount + 1;
  const record = {
    n,
    entryId: winner.id,
    name: winner.name,
    label: winner.label,
    division: winner.division,
    winnerIndex: index,
    poolSize: pool.length,
    poolHash: poolHash(pool.map((e) => e.id)),
    params: { u, spins, durationMs: DRAW_DURATION_MS },
    drawnAt: now,
    resolution: null,
    reason: null,
    resolvedAt: null,
  };
  const s = structuredClone(state);
  s.draws.push(record);
  s.drawCount = n;
  s.phase = PHASES.DRAWN;
  return ok(
    s,
    [
      ev('draw', {
        n,
        pool_size: pool.length,
        pool_hash: record.poolHash,
        winner_index: index,
        params: record.params,
        ...entryAudit(winner),
      }),
    ],
    { draw: record },
  );
}

/**
 * Close the pending draw. `confirmed`: the winner leaves the pool. `no_show`:
 * the entrant is removed (a reason is mandatory) and the host may spin again
 * over the rest. Either way the pool shrinks by exactly one, and when it is
 * empty the event is FINISHED.
 */
export function resolve(state, { resolution, reason } = {}, ctx) {
  const g = guard(state, [PHASES.DRAWN]);
  if (g) return g;
  const now = requireNow(ctx);
  if (resolution !== 'confirmed' && resolution !== 'no_show') return fail('bad_resolution');
  let cleanReason = null;
  if (resolution === 'no_show') {
    const r = validateReason(reason);
    if (!r.ok) return fail(r.error);
    cleanReason = r.value;
  }

  const s = structuredClone(state);
  const d = s.draws[s.draws.length - 1];
  const e = s.entries.find((x) => x.id === d.entryId);
  if (resolution === 'confirmed') {
    e.status = 'winner';
  } else {
    e.status = 'removed';
    e.removedReason = cleanReason;
  }
  d.resolution = resolution;
  d.reason = cleanReason;
  d.resolvedAt = now;
  const remaining = poolOf(s).length;
  s.phase = remaining > 0 ? PHASES.LOCKED : PHASES.FINISHED;
  return ok(s, [
    ev('resolved', {
      draw_n: d.n,
      resolution,
      reason: cleanReason,
      pool_remaining: remaining,
      finished: remaining === 0,
      ...entryAudit(e),
    }),
  ]);
}

// ------------------------------------------------------- admin and purge

/** Bump the epoch so the old host/projector links stop working. */
export function rotateHostLink(state, ctx) {
  const g = guard(state, [PHASES.REGISTRATION, PHASES.LOCKED, PHASES.DRAWN, PHASES.FINISHED]);
  if (g) return g;
  requireNow(ctx);
  const s = structuredClone(state);
  s.epoch += 1;
  return ok(s, [ev('host_link_rotated', { epoch: s.epoch })]);
}

/**
 * Wipe personal data from the state (the adapter then calls storage.deleteAll()).
 * The returned tombstone keeps only the event id, name and counters.
 */
export function purge(state, ctx) {
  const g = guard(state, [PHASES.REGISTRATION, PHASES.LOCKED, PHASES.DRAWN, PHASES.FINISHED]);
  if (g) return g;
  requireNow(ctx);
  const s = {
    id: state.id,
    name: state.name,
    phase: PHASES.PURGED,
    epoch: state.epoch,
    divisions: [],
    entries: [],
    bannedDevices: [],
    draws: [],
    drawCount: state.drawCount,
    createdAt: state.createdAt,
    lockedAt: null,
    listHash: null,
  };
  return ok(s, [ev('purged', { entries_deleted: state.entries.length, draws_deleted: state.draws.length })]);
}

// ----------------------------------------------------------------- views

const bySlot = (a, b) => (a.slot ?? Infinity) - (b.slot ?? Infinity);

/**
 * What the projector and phones may see: full names, wheel labels and
 * divisions. Never Employee IDs or device ids. The pending draw (who is about to win) is
 * included only when `revealPending` is set (projector and host). Phones use
 * `phoneView` instead, which holds the winner back until the animation ends.
 */
export function publicView(state, { revealPending = false } = {}) {
  const shown = state.entries.filter((e) => e.status !== 'removed');
  const pending = state.phase === PHASES.DRAWN ? state.draws[state.draws.length - 1] : null;
  return {
    id: state.id,
    name: state.name,
    phase: state.phase,
    divisions: [...state.divisions],
    registeredCount: shown.length,
    entries: shown
      .map((e, i) => ({ e, i }))
      .sort((a, b) => bySlot(a.e, b.e) || a.i - b.i)
      .map(({ e }) => ({ id: e.id, name: e.name, label: e.label, division: e.division, slot: e.slot, status: e.status })),
    lockedAt: state.lockedAt,
    listHash: state.listHash,
    drawCount: state.drawCount,
    winners: state.draws
      .filter((d) => d.resolution === 'confirmed')
      .map((d) => ({ n: d.n, entryId: d.entryId, name: d.name, label: d.label, division: d.division })),
    noShows: state.draws
      .filter((d) => d.resolution === 'no_show')
      .map((d) => ({ n: d.n, entryId: d.entryId, name: d.name, label: d.label, division: d.division, reason: d.reason })),
    pendingDraw:
      revealPending && pending
        ? {
            n: pending.n,
            winnerIndex: pending.winnerIndex,
            poolSize: pending.poolSize,
            params: pending.params,
            ...drawTiming(pending),
          }
        : null,
  };
}

/** Everything the host console and the host export need, including Employee IDs (as text). */
export function hostView(state) {
  return {
    ...publicView(state, { revealPending: true }),
    epoch: state.epoch,
    entries: state.entries.map((e) => ({
      id: e.id,
      name: e.name,
      label: e.label,
      empId: e.empId,
      division: e.division,
      createdAt: e.createdAt,
      slot: e.slot,
      status: e.status,
      removedReason: e.removedReason,
    })),
    draws: structuredClone(state.draws),
  };
}

// ------------------------------------------------------------ QR tokens

/** How often the QR code on the projector changes. Two minutes, so people who are not used to this have time. */
export const QR_ROTATE_MS = 120_000;
/** A scan is accepted for up to two rotations: while the code is current, and while it is the previous one. */
export const QR_TOKEN_TTL_MS = 2 * QR_ROTATE_MS;
export const TICKET_TTL_MS = 5 * 60_000;

/** Smallest and largest interval the optional QR_ROTATE_MS setting may take (for tests; production uses the default). */
export const QR_ROTATE_MIN_MS = 5_000;
export const QR_ROTATE_MAX_MS = 10 * 60_000;

/**
 * The rotation interval to use. Production never sets the override, so this is
 * QR_ROTATE_MS. An override outside 5 s - 10 min, or not a whole number, is ignored
 * rather than trusted, so a typo cannot make the code change every millisecond or never.
 */
export function resolveRotateMs(raw) {
  if (raw === undefined || raw === null || raw === '') return QR_ROTATE_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= QR_ROTATE_MIN_MS && n <= QR_ROTATE_MAX_MS ? n : QR_ROTATE_MS;
}

/** How long a scan stays valid for a given rotation interval: the current code plus the previous one. */
export const tokenTtlFor = (rotateMs) => 2 * rotateMs;

/**
 * Mint rotation. `tokens` is { current, previous } where each is
 * { token, issuedAt } or null. The old current becomes previous; the old
 * previous is dropped.
 */
export function rotateTokens(tokens, newToken, now) {
  return { current: { token: newToken, issuedAt: now }, previous: tokens?.current ?? null };
}

/**
 * A scanned token is good if it is the current or previous one AND younger
 * than `ttlMs` (two rotations, 4 minutes by default). The age check matters
 * when an alarm fires late: a token never outlives its limit even if it has
 * not been rotated out yet. A scan is therefore valid for 2-4 minutes
 * depending on when in the rotation it was made.
 */
export function isTokenValid(tokens, presented, now, ttlMs = QR_TOKEN_TTL_MS) {
  if (!tokens || typeof presented !== 'string') return false;
  let valid = false;
  for (const t of [tokens.current, tokens.previous]) {
    if (!t) continue;
    const age = now - t.issuedAt;
    const match = constantTimeEqual(t.token, presented); // no early exit between the two
    if (match && age >= 0 && age < ttlMs) valid = true;
  }
  return valid;
}

/** The signed ticket cookie from a successful scan lasts 5 minutes. */
export function isTicketFresh(issuedAt, now) {
  const age = now - issuedAt;
  return age >= 0 && age < TICKET_TTL_MS;
}

// ------------------------------------------------- timing, alarms, phones

/** When the wheel animation starts and ends for a draw, in server time (ms). */
export function drawTiming(draw) {
  const startAt = draw.drawnAt + DRAW_LEAD_MS;
  return { startAt, endAt: startAt + draw.params.durationMs };
}

/**
 * When the single Durable Object alarm should next fire, or null for none.
 * REGISTRATION: rotate the QR token every `rotateMs` (2 minutes; right away if there is none).
 * DRAWN: wake at the end of the animation so phones can be told the winner.
 * Every other phase needs no alarm, which keeps usage minimal.
 */
export function nextAlarmAt(state, tokens, now, rotateMs = QR_ROTATE_MS) {
  if (state.phase === PHASES.REGISTRATION) {
    const issued = tokens?.current?.issuedAt;
    return issued == null ? now : issued + rotateMs;
  }
  if (state.phase === PHASES.DRAWN) {
    // Once the reveal time has passed there is nothing left to wake for (and no alarm loop).
    const { endAt } = drawTiming(state.draws[state.draws.length - 1]);
    return endAt > now ? endAt : null;
  }
  return null;
}

/**
 * What one phone may see. No entry list, no other people's data. Its own
 * entry (`me`) is included. The pending winner is revealed only once the
 * animation has finished (`now >= endAt`), so a phone never spoils the spin.
 */
export function phoneView(state, { deviceId, now }) {
  const mine = state.entries.find((e) => e.status !== 'removed' && e.deviceId === deviceId);
  const pending = state.phase === PHASES.DRAWN ? state.draws[state.draws.length - 1] : null;
  const revealed = pending && now >= drawTiming(pending).endAt;
  return {
    id: state.id,
    name: state.name,
    phase: state.phase,
    divisions: [...state.divisions],
    registeredCount: state.entries.filter((e) => e.status !== 'removed').length,
    me: mine ? { id: mine.id, name: mine.name, label: mine.label, division: mine.division, status: mine.status } : null,
    banned: state.bannedDevices.includes(deviceId),
    lockedAt: state.lockedAt,
    listHash: state.listHash,
    drawCount: state.drawCount,
    winners: state.draws
      .filter((d) => d.resolution === 'confirmed')
      .map((d) => ({ n: d.n, name: d.name, label: d.label, division: d.division })),
    noShows: state.draws
      .filter((d) => d.resolution === 'no_show')
      .map((d) => ({ n: d.n, name: d.name, label: d.label, division: d.division, reason: d.reason })),
    pendingWinner: revealed ? { n: pending.n, name: pending.name, label: pending.label, division: pending.division } : null,
  };
}
