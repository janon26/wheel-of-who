// Pure decisions for the projector page: clock alignment, spin playback, what
// to show where, and how audit records read. No DOM and no network, so it is
// unit-tested in Node.

import { colorForDivision, textColorFor, TAU, finalRotation, rotationAt, normalizeAngle } from './wheel.js';

export const BRAND = 'Wheel Of Who?';
/** Default QR rotation. The server reports the real interval with every code; this is only a fallback. Must equal the core's. */
export const QR_ROTATE_MS = 120_000;

export function parseEventId(pathname) {
  const m = /^\/s\/([A-Za-z0-9_-]{8,32})\/?$/.exec(pathname);
  return m ? m[1] : null;
}

// ------------------------------------------------------------ clock sync

/**
 * Aligns this computer's clock with the server's, using ping/pong round trips.
 * The sample with the shortest round trip is the most trustworthy (the delay
 * is least likely to be lopsided), so the best of the recent samples wins.
 */
export class ClockSync {
  constructor({ maxSamples = 8 } = {}) {
    this.maxSamples = maxSamples;
    this.samples = [];
    this.offset = 0; // server time minus local time, in ms
    this.synced = false;
  }

  /** `sentAt` and `receivedAt` are local times, `serverTime` is the server's clock when it answered. */
  addSample({ sentAt, serverTime, receivedAt }) {
    const rtt = receivedAt - sentAt;
    if (![sentAt, serverTime, receivedAt].every(Number.isFinite) || rtt < 0 || rtt > 10_000) return false;
    this.samples.push({ rtt, offset: serverTime - (sentAt + rtt / 2) });
    if (this.samples.length > this.maxSamples) this.samples.shift();
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this.offset = best.offset;
    this.synced = true;
    return true;
  }

  /** A rough first guess from a snapshot's timestamp, used only until a real ping/pong sample arrives. */
  seed(serverTime, localNow) {
    if (this.synced || !Number.isFinite(serverTime) || !Number.isFinite(localNow)) return;
    this.offset = serverTime - localNow;
  }

  serverNow(localNow) {
    return localNow + this.offset;
  }
}

// ------------------------------------------------------------ spin playback

/**
 * One shape for a draw whether it came from a `draw_start` message or from
 * `pendingDraw` in a snapshot.
 */
export function normalizePlan(src) {
  if (!src) return null;
  const plan = {
    n: src.n,
    winnerSlot: src.winnerSlot ?? src.winnerIndex,
    poolSize: src.poolSize,
    u: src.u ?? src.params?.u,
    spins: src.spins ?? src.params?.spins,
    durationMs: src.durationMs ?? src.params?.durationMs,
    startAt: src.startAt,
  };
  return Object.values(plan).every(Number.isFinite) ? plan : null;
}

/** Where a spin is at a given server time: not started, under way (t in 0-1), or finished. */
export function spinProgress(plan, serverNow) {
  if (serverNow < plan.startAt) return { state: 'waiting', t: 0 };
  const t = (serverNow - plan.startAt) / plan.durationMs;
  return t >= 1 ? { state: 'done', t: 1 } : { state: 'spinning', t };
}

/**
 * The wheel's rotation at a server time. `from` is where it sat before the
 * spin, in [0, 2pi); the target is the server's pick. A screen that connects
 * late just starts from 0, which is the same pick seen from a different start.
 */
export function rotationFor(plan, serverNow, from = 0) {
  const to = finalRotation({ index: plan.winnerSlot, u: plan.u, spins: plan.spins, count: plan.poolSize });
  const p = spinProgress(plan, serverNow);
  return { ...p, rotation: rotationAt({ from: normalizeAngle(from), to, t: p.t }), final: to };
}

/** A small flick of the pointer as each slice boundary goes past, stronger while the wheel is fast. */
export function pointerTilt(rotation, count, speed) {
  const pos = (normalizeAngle(-rotation) / TAU) * count;
  const phase = pos - Math.floor(pos); // 0 at a boundary
  const flick = Math.max(0, 1 - phase * 5);
  return -flick * Math.min(1, speed) * 0.35;
}

// ------------------------------------------------------------ what to show

/** Slices for the wheel: the entries still in the pool, in wheel order, coloured by division. */
export function wheelSlices(view) {
  const colors = new Map(view.divisions.map((d, i) => [d, colorForDivision(i)]));
  return view.entries
    .filter((e) => e.status === 'active')
    .map((e) => {
      const color = colors.get(e.division) ?? '#888888';
      return { id: e.id, label: e.label, color, textColor: textColorFor(color) };
    });
}

/** Legend rows: every division with its colour and how many entrants are on the wheel. */
export function legendFor(view) {
  const counts = new Map();
  for (const e of view.entries) if (e.status === 'active') counts.set(e.division, (counts.get(e.division) ?? 0) + 1);
  return view.divisions.map((d, i) => ({ division: d, color: colorForDivision(i), count: counts.get(d) ?? 0 }));
}

/**
 * What the right-hand column shows.
 *   register  the QR code to scan
 *   list      the locked list, before the first draw
 *   results   winners and no-shows, once drawing has begun
 *   finished  everyone has been drawn
 *   ended     the event's data was deleted
 */
export function panelFor(view) {
  switch (view.phase) {
    case 'REGISTRATION':
      return 'register';
    case 'LOCKED':
      return view.drawCount === 0 ? 'list' : 'results';
    case 'DRAWN':
      return 'results';
    case 'FINISHED':
      return 'finished';
    case 'PURGED':
      return 'ended';
    default:
      return 'register';
  }
}

/**
 * The result of draw `n`, once it has been resolved, for the card on screen:
 * { kind: 'confirmed' | 'no_show', name, label, division, reason }.
 */
export function resultFor(view, n) {
  const win = view.winners.find((w) => w.n === n);
  if (win) return { kind: 'confirmed', name: win.name, label: win.label, division: win.division, reason: null };
  const miss = view.noShows.find((w) => w.n === n);
  if (miss) return { kind: 'no_show', name: miss.name, label: miss.label, division: miss.division, reason: miss.reason };
  return null;
}

/** Entry list for the locked-list panel: everyone still in play or already drawn, in wheel order. */
export function listedEntries(view) {
  return view.entries.map((e) => ({ id: e.id, name: e.name, label: e.label, division: e.division, status: e.status }));
}

/** "ab12cd34" from a full hash. */
export const shortHash = (hash, len = 8) => (typeof hash === 'string' ? hash.slice(0, len) : '');

/** Countdown to the next QR rotation as a fraction left (1 = just rotated, 0 = about to rotate). */
export function qrFractionLeft(issuedAt, serverNow, rotateMs = QR_ROTATE_MS) {
  const left = 1 - (serverNow - issuedAt) / rotateMs;
  return Math.min(1, Math.max(0, left));
}

/** A duration in plain words for the room: "2 minutes", "90 seconds", "1 minute". */
export function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s % 60 === 0) {
    const m = s / 60;
    return `${m} ${m === 1 ? 'minute' : 'minutes'}`;
  }
  return `${s} seconds`;
}

/** The URL a phone opens: the origin, the event, and the current token. */
export function joinUrl(origin, eventId, token) {
  return `${origin}/j/${eventId}?t=${token}`;
}

// ----------------------------------------------------------------- the log

/**
 * One audit record as a sentence for the log panel. Names, labels and
 * divisions only: the log never holds an Employee ID.
 */
export function describeRecord(rec) {
  const p = rec.payload ?? {};
  const who = p.name ? `${p.name} (${p.division})` : (p.label ?? 'someone');
  switch (rec.type) {
    case 'event_created':
      return 'Event created';
    case 'registered':
      return `${who} signed up as ${p.label}`;
    case 'edited':
      return `${who} updated their details`;
    case 'removed':
      return `${who} was removed: ${p.reason}`;
    case 'device_banned':
      return 'A phone was blocked from signing up again';
    case 'divisions_changed':
      return `Divisions changed: ${(p.divisions ?? []).join(', ')}`;
    case 'locked':
      return `List locked with ${p.count} ${p.count === 1 ? 'person' : 'people'}. List hash ${shortHash(p.list_hash)}`;
    case 'unlocked':
      return 'List unlocked, registration reopened';
    case 'draw':
      return `Draw ${p.n}: ${who} picked from ${p.pool_size}`;
    case 'resolved':
      return p.resolution === 'confirmed'
        ? `Draw ${p.draw_n}: ${who} confirmed as a winner`
        : `Draw ${p.draw_n}: ${who} was a no-show: ${p.reason}`;
    case 'host_link_rotated':
      return 'Host and projector links were replaced';
    case 'purged':
      return 'All event data was deleted';
    default:
      return rec.type;
  }
}
