// The projector page.
//
// The server decides everything. This page only shows it: the wheel's slices,
// the QR code, the draw. The spin is played back from the server's own timing
// (`startAt`, the winner's slot, `u`, `spins`) with this computer's clock
// aligned to the server's, so every screen lands on the same slice at the same
// moment and nothing here can influence who wins.
//
// All text from the server goes in with textContent or a text node. The wheel
// labels are drawn on a canvas, which cannot execute anything.

import { backoffDelay, shouldApplySnapshot } from './join-logic.js';
import { dot, h } from './dom.js';
import { encode, toSvgElement } from './qr.js';
import { createWheel } from './wheel.js';
import {
  BRAND,
  ClockSync,
  QR_ROTATE_MS,
  describeRecord,
  joinUrl,
  legendFor,
  listedEntries,
  normalizePlan,
  panelFor,
  parseEventId,
  pointerTilt,
  formatDuration,
  qrFractionLeft,
  resultFor,
  rotationFor,
  shortHash,
  wheelSlices,
} from './screen-logic.js';

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const canvas = $('wheel');
const panelEl = $('panel');
const legendEl = $('legend');
const titleEl = $('event-title');
const phaseEl = $('phase-line');
const footLog = $('foot-log');
const footList = $('foot-list');
const logEl = $('log');
const logList = $('log-list');
const logStatus = $('log-status');
const announceEl = $('announce');
const connectionEl = $('connection');

const eventId = parseEventId(location.pathname);
const clock = new ClockSync();
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const wheel = createWheel(canvas, { reducedMotion });

// ------------------------------------------------------------------- state

let view = null; // the latest publicView
let version = null;
let head = null; // short audit chain head
let qr = null; // { token, issuedAt } while registration is open
let plan = null; // the draw being played back
let spinFrom = 0; // rotation before the current spin, in [0, 2pi)
let restRotation = 0; // where the wheel last came to rest
let spinDone = false;
let spinState = 'idle'; // idle | waiting (before startAt) | spinning | done
let rafId = null;
let panelKind = null;
let ui = {};
let logOpen = false;
let stopped = false; // the link is dead; stop reconnecting

// ----------------------------------------------------------------- helpers

const activeEntries = () => view.entries.filter((e) => e.status === 'active');
const announce = (text) => {
  announceEl.textContent = text;
};

/** Replace a slot's content only when what it shows has changed. */
function keyed(slot, key, build) {
  if (slot.dataset.key === key) return;
  slot.dataset.key = key;
  slot.replaceChildren(...[build()].filter(Boolean));
}

function showFatal(title, body) {
  stopped = true;
  stage.replaceChildren(h('section', { class: 'fatal', role: 'alert' }, h('h1', { text: title }), h('p', { text: body })));
}

async function api(path) {
  try {
    const res = await fetch(path, { credentials: 'same-origin' });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* no body */
    }
    return { status: res.status, data: data ?? {} };
  } catch {
    return { status: 0, data: {} };
  }
}

// -------------------------------------------------------------- the wheel

function syncDataset() {
  const under = wheel.underPointer();
  canvas.dataset.count = String(wheel.layout().count);
  canvas.dataset.rotation = wheel.getRotation().toFixed(5);
  canvas.dataset.underPointer = under.id ?? '';
  canvas.dataset.draw = plan ? String(plan.n) : '';
  canvas.dataset.state = plan ? spinState : 'idle';
  canvas.dataset.winnerSlot = plan ? String(plan.winnerSlot) : '';
}

function schedule() {
  if (rafId === null) rafId = requestAnimationFrame(frame);
}

function frame() {
  rafId = null;
  if (!plan) return;
  const now = clock.serverNow(Date.now());
  const r = rotationFor(plan, now, spinFrom);
  spinState = r.state;
  wheel.setRotation(r.rotation);
  if (r.state === 'done') {
    wheel.setPointerTilt(0);
    if (!spinDone) {
      spinDone = true;
      restRotation = r.final;
      reveal();
    }
  } else {
    wheel.setPointerTilt(r.state === 'spinning' ? pointerTilt(r.rotation, plan.poolSize, (1 - r.t) ** 3) : 0);
    schedule();
  }
  syncDataset();
}

function startSpin(next) {
  wheel.settle(); // the spin's geometry assumes the final, equal slices
  plan = next;
  spinDone = false;
  spinState = 'waiting';
  spinFrom = ((restRotation % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  wheel.highlight(null);
  renderPanel();
  frame(); // work out the true state right now (a late-joining screen is already mid-spin); it schedules the rest
}

/** The animation has ended: show who it landed on. */
function reveal() {
  const winner = activeEntries()[plan.winnerSlot];
  if (winner) {
    wheel.highlight(winner.id);
    announce(`The wheel landed on ${winner.name}, ${winner.division}.`);
  }
  renderPanel();
}

/** The draw was resolved: the wheel stays where it stopped and the winner's slice shrinks away. */
function endDraw() {
  if (!spinDone) {
    restRotation = rotationFor(plan, Infinity, spinFrom).final;
    wheel.setRotation(restRotation);
  }
  plan = null;
  spinDone = false;
  spinState = 'idle';
  wheel.highlight(null);
}

function syncDraw() {
  const next = view.phase === 'DRAWN' ? normalizePlan(view.pendingDraw) : null;
  if (next && (!plan || plan.n !== next.n)) startSpin(next);
  else if (!next && plan) endDraw();
}

// ------------------------------------------------------------------- panels

function phaseText() {
  switch (view.phase) {
    case 'REGISTRATION':
      return 'Registration is open';
    case 'LOCKED':
      return view.drawCount > 0 ? `List locked · ${view.drawCount} drawn` : 'List locked';
    case 'DRAWN':
      return plan && spinDone ? 'Checking the winner’s ID' : 'Drawing…';
    case 'FINISHED':
      return 'All done';
    case 'PURGED':
      return 'This event has ended';
    default:
      return '';
  }
}

function countBlock(v) {
  const n = v.registeredCount;
  return [h('p', { class: 'count' }, String(n), h('small', { text: n === 1 ? 'person has joined' : 'people have joined' }))];
}

function buildRegister() {
  const qrBox = h('div', { class: 'qr' });
  const timer = h('progress', { class: 'qr-timer', max: '1000', value: '1000', 'aria-hidden': 'true' });
  const count = h('div', { class: 'count-slot' });
  const sub = h('p', { class: 'sub' });
  panelEl.replaceChildren(
    h('div', { class: 'qr-block' }, h('p', { class: 'scan-title', text: 'Scan to join' }), qrBox, timer, sub, count),
  );
  ui = { qrBox, timer, count, sub, token: null };
}

function updateRegister() {
  if (qr && qr.token !== ui.token) {
    ui.token = qr.token;
    ui.qrBox.replaceChildren(toSvgElement(document, encode(joinUrl(location.origin, eventId, qr.token)), { label: 'QR code to join this draw' }));
    canvas.dataset.qrToken = qr.token;
  }
  if (qr) ui.sub.textContent = `The code changes every ${formatDuration(qr.rotateMs ?? QR_ROTATE_MS)}. Take your time.`;
  keyed(ui.count, String(view.registeredCount), () => h('div', {}, ...countBlock(view)));
  tickTimer();
}

function tickTimer() {
  if (panelKind !== 'register' || !qr || !ui.timer) return;
  ui.timer.setAttribute('value', String(Math.round(qrFractionLeft(qr.issuedAt, clock.serverNow(Date.now()), qr.rotateMs ?? QR_ROTATE_MS) * 1000)));
}

function buildList() {
  const title = h('h2', { class: 'panel-title' });
  const hash = h('p', { class: 'hash' });
  const list = h('ul', { class: 'entry-list' });
  panelEl.replaceChildren(title, hash, list);
  ui = { title, hash, list };
}

function updateList() {
  const n = view.registeredCount;
  ui.title.textContent = `The list is locked · ${n} ${n === 1 ? 'person' : 'people'}`;
  ui.hash.textContent = `List hash ${shortHash(view.listHash, 12)} · this is the list the wheel will use`;
  const colors = new Map(legendFor(view).map((l) => [l.division, l.color]));
  const entries = listedEntries(view);
  const MAX = 120;
  const shown = entries.slice(0, MAX);
  // Up to 24 names there is room for the division beside each; beyond that it is name and colour dot only
  // (the legend names the colours), so nothing is ever cut off mid-word.
  const withDivision = entries.length <= 24;
  ui.list.className = `entry-list${entries.length > 90 ? ' denser' : entries.length > 24 ? ' dense' : ''}`;
  keyed(ui.list, JSON.stringify(shown) + entries.length, () => {
    const frag = document.createDocumentFragment();
    for (const e of shown) {
      frag.append(h('li', {}, dot(colors.get(e.division) ?? '#888888'), h('strong', { text: e.name }), withDivision ? h('span', { class: 'reason', text: ` ${e.division}` }) : null));
    }
    if (entries.length > MAX) frag.append(h('li', { class: 'more', text: `and ${entries.length - MAX} more` }));
    return frag;
  });
}

function buildResults() {
  const card = h('div', { class: 'card-slot' });
  const winners = h('div', { class: 'winners-slot' });
  const misses = h('div', { class: 'misses-slot' });
  panelEl.replaceChildren(card, winners, misses);
  ui = { card, winners, misses };
}

/** The card above the lists: spinning, the revealed winner, or the last result. */
function cardState() {
  if (view.phase === 'DRAWN' && plan) {
    if (!spinDone) return { kind: 'spinning' };
    const w = activeEntries()[plan.winnerSlot];
    return w ? { kind: 'revealed', name: w.name, division: w.division } : null;
  }
  if (view.drawCount > 0) {
    const r = resultFor(view, view.drawCount);
    if (r) return r;
  }
  return null;
}

function buildCard(c, colors) {
  if (!c) return null;
  if (c.kind === 'spinning') {
    return h('div', { class: 'card spinning' }, h('p', { class: 'kicker', text: 'Drawing' }), h('p', { class: 'who', text: 'Good luck!' }));
  }
  const kicker = { revealed: 'The wheel chose', confirmed: 'Winner confirmed', no_show: 'No-show' }[c.kind];
  const card = h(
    'div',
    { class: `card ${c.kind}` },
    h('p', { class: 'kicker', text: kicker }),
    h('p', { class: 'who', text: c.name }),
    h('p', { class: 'where' }, dot(colors.get(c.division) ?? '#888888'), c.division),
  );
  if (c.kind === 'revealed') card.append(h('p', { class: 'note', text: 'The host is checking their ID.' }));
  if (c.kind === 'no_show') card.append(h('p', { class: 'note', text: `${c.reason}. Drawing again.` }));
  return card;
}

function resultsList(title, items, colors, withReason) {
  if (!items.length) return null;
  const MAX = 8;
  const shown = items.slice(-MAX).reverse();
  const list = h('ul', { class: 'results-list' });
  for (const it of shown) {
    list.append(
      h('li', {}, dot(colors.get(it.division) ?? '#888888'), h('strong', { text: it.name }), withReason ? h('span', { class: 'reason', text: ` – ${it.reason}` }) : h('span', { class: 'reason', text: ` ${it.division}` })),
    );
  }
  if (items.length > MAX) list.append(h('li', { class: 'more', text: `and ${items.length - MAX} earlier` }));
  return h('section', { class: 'results-block' }, h('h2', { class: 'results-title', text: title }), list);
}

function updateResults() {
  const colors = new Map(legendFor(view).map((l) => [l.division, l.color]));
  const c = cardState();
  keyed(ui.card, JSON.stringify(c), () => buildCard(c, colors));
  keyed(ui.winners, JSON.stringify(view.winners), () => resultsList('Winners', view.winners, colors, false));
  keyed(ui.misses, JSON.stringify(view.noShows), () => resultsList('No-shows', view.noShows, colors, true));
}

function buildFinished() {
  const winners = h('div', { class: 'winners-slot' });
  panelEl.replaceChildren(h('h2', { class: 'finished-title', text: 'All done' }), h('p', { class: 'sub', text: 'Everyone has been drawn. Thanks for taking part.' }), winners);
  ui = { winners };
}

function updateFinished() {
  const colors = new Map(legendFor(view).map((l) => [l.division, l.color]));
  keyed(ui.winners, JSON.stringify(view.winners), () => resultsList('Winners', view.winners, colors, false));
}

function renderPanel() {
  const kind = panelFor(view);
  if (kind !== panelKind) {
    panelKind = kind;
    ui = {};
    panelEl.dataset.key = '';
    if (kind === 'register') buildRegister();
    else if (kind === 'list') buildList();
    else if (kind === 'results') buildResults();
    else if (kind === 'finished') buildFinished();
    else panelEl.replaceChildren(h('h2', { class: 'ended-title', text: 'This event has ended' }), h('p', { class: 'sub', text: 'The event data has been deleted.' }));
  }
  if (kind === 'register') updateRegister();
  else if (kind === 'list') updateList();
  else if (kind === 'results') updateResults();
  else if (kind === 'finished') updateFinished();
  phaseEl.textContent = phaseText();
}

function renderLegend() {
  const rows = legendFor(view);
  keyed(legendEl, JSON.stringify(rows), () => {
    const frag = document.createDocumentFragment();
    for (const r of rows) {
      frag.append(h('div', { class: `legend-item${r.count === 0 ? ' empty' : ''}` }, dot(r.color), h('span', { text: r.division }), h('span', { class: 'legend-count', text: String(r.count) })));
    }
    return frag;
  });
}

function renderFooter() {
  footLog.textContent = `Log ${head ? shortHash(head) : '–'}`;
  footList.textContent = view.listHash ? `List ${shortHash(view.listHash)}` : 'List not locked yet';
}

// ------------------------------------------------------------------- apply

function render() {
  titleEl.textContent = view.name && view.name !== BRAND ? view.name : BRAND;
  syncDraw();
  wheel.setSlices(wheelSlices(view));
  renderPanel();
  renderLegend();
  renderFooter();
  syncDataset();
  if (logOpen) refreshLog();
}

function applySnapshot(m) {
  if (!shouldApplySnapshot(version, m)) return;
  if (!clock.synced && Number.isFinite(m.serverTime)) clock.seed(m.serverTime, Date.now()); // a rough guess until a ping answers
  view = m.view;
  version = m.v;
  head = m.head;
  qr = m.qr ?? null;
  lastSnapshotAt = Date.now();
  render();
}

// -------------------------------------------------------------- the log panel

async function refreshLog() {
  const res = await api(`/api/${eventId}/audit`);
  if (res.status !== 200) {
    logStatus.textContent = 'The log could not be loaded.';
    return;
  }
  const { records, chain } = res.data;
  logStatus.textContent = chain.ok ? `${records.length} entries · chain verified · head ${shortHash(chain.head)}` : `Chain check FAILED at entry ${chain.at + 1}: ${chain.reason}`;
  const fmt = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  logList.replaceChildren(
    ...records
      .slice()
      .reverse()
      .map((r) => h('li', {}, h('time', { datetime: new Date(r.ts).toISOString(), text: fmt.format(new Date(r.ts)) }), h('span', { text: describeRecord(r) }))),
  );
}

function toggleLog(force) {
  logOpen = force ?? !logOpen;
  logEl.hidden = !logOpen;
  if (logOpen) refreshLog();
}

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const key = e.key.toLowerCase();
  if (key === 'l') toggleLog();
  else if (key === 'escape' && logOpen) toggleLog(false);
  else if (key === 'f') {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  }
});

// ------------------------------------------------------------------ live link

let socket = null;
let attempt = 0;
let reconnectTimer = null;
let offlineTimer = null;
let lastSnapshotAt = 0;
let pingTimer = null;
let resyncTimer = null;

function setConnected(ok) {
  clearTimeout(offlineTimer);
  if (ok) {
    connectionEl.hidden = true;
    return;
  }
  offlineTimer = setTimeout(() => {
    connectionEl.textContent = 'Reconnecting…';
    connectionEl.hidden = false;
  }, 3000);
}

const sendJson = (o) => socket?.readyState === 1 && socket.send(JSON.stringify(o));
const ping = () => sendJson({ t: 'ping', c: Date.now() });

function connect() {
  if (stopped || (socket && socket.readyState <= 1)) return;
  clearTimeout(reconnectTimer);
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${scheme}://${location.host}/api/${eventId}/ws?role=screen`);
  socket = ws;
  ws.addEventListener('open', () => {
    attempt = 0;
    setConnected(true);
    ping(); // the first message also tells the server this is a live client
    setTimeout(ping, 300);
    setTimeout(ping, 800);
  });
  ws.addEventListener('message', (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m.t === 'snapshot') applySnapshot(m);
    else if (m.t === 'pong') clock.addSample({ sentAt: m.c, serverTime: m.s, receivedAt: Date.now() });
    else if (m.t === 'token' && qr) {
      qr = { token: m.token, issuedAt: m.issuedAt, rotateMs: m.rotateMs ?? qr.rotateMs };
      if (panelKind === 'register') updateRegister();
    } else if (m.t === 'draw_start') {
      const next = normalizePlan(m);
      if (next && view && (!plan || plan.n !== next.n)) startSpin(next);
    } else if (m.t === 'purged') {
      refresh();
    }
  });
  ws.addEventListener('close', async (ev) => {
    if (socket !== ws || stopped) return;
    setConnected(false);
    if (ev.code === 4001 || attempt >= 2) {
      // Is the link itself dead (replaced by the host)? Only a plain request can tell.
      const res = await api(`/api/${eventId}/state?role=screen`);
      if (res.status === 401 || res.status === 404) {
        showFatal('This projector link is no longer valid', 'The host has replaced the links. Open the new projector link from the host.');
        return;
      }
    }
    reconnectTimer = setTimeout(connect, backoffDelay(attempt++, Math.random()));
  });
}

function startTimers() {
  clearInterval(pingTimer);
  clearInterval(resyncTimer);
  pingTimer = setInterval(ping, 10_000);
  // Ask for a fresh snapshot now and then. A socket that has silently gone stale (for example after the
  // host replaced the links) gets no answer, and that is how we find out.
  resyncTimer = setInterval(() => {
    if (!socket || socket.readyState !== 1) return;
    if (Date.now() - lastSnapshotAt > 75_000) {
      socket.close();
      return;
    }
    sendJson({ t: 'snapshot' });
  }, 30_000);
  setInterval(tickTimer, 250);
}

async function refresh() {
  const res = await api(`/api/${eventId}/state?role=screen`);
  if (res.status === 200) applySnapshot(res.data);
}

window.addEventListener('online', () => view && (!socket || socket.readyState > 1 ? connect() : sendJson({ t: 'snapshot' })));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && view) {
    if (!socket || socket.readyState > 1) connect();
    else sendJson({ t: 'snapshot' });
    schedule(); // the spin is recomputed from the clock, so a sleeping tab catches up at once
  }
});

// --------------------------------------------------------------------- start

new ResizeObserver(() => {
  wheel.resize();
  syncDataset();
}).observe($('wheel-area'));

async function init() {
  if (!eventId) {
    showFatal('This link is not valid', 'Open the projector link from the host.');
    return;
  }
  const res = await api(`/api/${eventId}/state?role=screen`);
  if (res.status === 200) {
    applySnapshot(res.data);
    wheel.resize();
    connect();
    startTimers();
    navigator.wakeLock?.request('screen').catch(() => {}); // keep the projector from sleeping
  } else if (res.status === 401 || res.status === 404) {
    showFatal('This projector link is not valid', 'Open the projector link from the host. If it was replaced, ask for the new one.');
  } else {
    showFatal('Cannot reach the server', 'Check the network connection and reload this page.');
  }
}

init();
