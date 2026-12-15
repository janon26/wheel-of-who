// The phone page. Plain DOM, no framework, no build step.
//
// Every piece of text from the server (names, labels, divisions, reasons) goes
// in with textContent or a text node, never as HTML. There is no innerHTML and
// no inline style anywhere, which is what lets the strict CSP stay strict.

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
  statusFor,
  youWon,
} from './join-logic.js';

const app = document.getElementById('app');
const eventNameEl = document.getElementById('event-name');
const connectionEl = document.getElementById('connection');

// ------------------------------------------------------------------ DOM helper

/** Build an element. Strings become text nodes. `style` is refused on purpose (CSP). */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'style') throw new Error('inline styles are not allowed; use a class');
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

// ------------------------------------------------------------------- state

const BRAND = 'Wheel Of Who?';
const eventId = parseEventId(location.pathname);
let view = null; // the latest phoneView from the server
let version = null; // its snapshot version
let everRegistered = false;
let screen = null; // key of what is on screen: scan | form | registered | edit | banned | removed | closed | ended
let editing = false;
let busy = false;
let ui = {}; // live references for in-place updates, replaced on every screen change

async function api(path, { method = 'GET', body } = {}) {
  try {
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* no JSON body */
    }
    return { status: res.status, data: data ?? {} };
  } catch {
    return { status: 0, data: { error: 'network' } };
  }
}

// --------------------------------------------------------------- rendering

function show(key, ...nodes) {
  screen = key;
  ui = {};
  app.replaceChildren(...nodes);
}

function heading(text) {
  return h('h1', { id: 'screen-title', tabindex: '-1', text });
}

function focusHeading() {
  document.getElementById('screen-title')?.focus({ preventScroll: false });
}

function messageScreen(key, title, body, extra = []) {
  show(key, h('section', { class: 'card', 'aria-labelledby': 'screen-title' }, heading(title), h('p', { text: body }), ...extra));
}

function showScan(reason) {
  const m = scanMessage(reason);
  messageScreen('scan', m.title, m.body);
}

function winnersList(list) {
  if (!list.length) return null;
  return h(
    'section',
    { class: 'winners', 'aria-labelledby': 'winners-title' },
    h('h2', { id: 'winners-title', text: 'Drawn so far' }),
    h('ol', {}, ...list.map((w) => h('li', {}, h('strong', { text: w.name }), ` – ${w.division}`))),
  );
}

/** The status block: spinning, the revealed winner, and so on. Rebuilt in place on every snapshot. */
function statusBlock(v, { skipLocked = false } = {}) {
  const s = statusFor(v);
  if (skipLocked && (s.kind === 'locked' || s.kind === 'open')) return null;
  const box = h('div', { class: `status status-${s.kind}${s.you ? ' you' : ''}`, role: 'status' }, h('h2', { text: s.title }));
  if (s.winner) {
    box.append(h('p', { class: 'winner-name' }, h('strong', { text: s.winner.name }), ` – ${s.winner.division}`));
  }
  if (s.body) box.append(h('p', { text: s.body }));
  return box;
}

function countText(v) {
  const n = v.registeredCount;
  return `${n} ${n === 1 ? 'person has' : 'people have'} signed up so far.`;
}

function renderRegistered(v) {
  const status = h('div', { class: 'status-slot' });
  const winners = h('div', { class: 'winners-slot' });
  const count = h('p', { class: 'muted', text: countText(v) });
  const editButton = h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => startEdit() }, 'Edit my details');
  editButton.hidden = !canEdit(v);
  show(
    'registered',
    h(
      'section',
      { class: 'card', 'aria-labelledby': 'screen-title' },
      heading('You are in!'),
      h('p', { class: 'lead' }, 'You are on the wheel as ', h('strong', { class: 'label', text: v.me.label })),
      h('dl', { class: 'details' }, h('dt', { text: 'Name' }), h('dd', { class: 'me-name', text: v.me.name }), h('dt', { text: 'Division' }), h('dd', { class: 'me-division', text: v.me.division })),
      count,
      status,
      winners,
      editButton,
    ),
  );
  ui = { count, status, winners, editButton };
  updateRegistered(v);
}

/** Replace a slot's content only if what it shows changed, so other people joining does not re-animate it. */
function setSlot(slot, key, build) {
  if (slot.dataset.key === key) return;
  slot.dataset.key = key;
  slot.replaceChildren(...[build()].filter(Boolean));
}

function updateRegistered(v) {
  ui.count.textContent = countText(v);
  setSlot(ui.status, JSON.stringify(statusFor(v)), () => statusBlock(v));
  setSlot(ui.winners, JSON.stringify(v.winners), () => winnersList(v.winners));
  ui.editButton.hidden = !canEdit(v);
}

function renderClosed(v) {
  const m = scanMessage('closed');
  const status = h('div', { class: 'status-slot' });
  const winners = h('div', { class: 'winners-slot' });
  show('closed', h('section', { class: 'card', 'aria-labelledby': 'screen-title' }, heading(m.title), h('p', { text: m.body }), status, winners));
  ui = { status, winners };
  updateClosed(v);
}

function updateClosed(v) {
  setSlot(ui.status, JSON.stringify(statusFor(v)), () => statusBlock(v, { skipLocked: true }));
  setSlot(ui.winners, JSON.stringify(v.winners), () => winnersList(v.winners));
}

// ------------------------------------------------------------------- forms

function field({ id, label, hint, control }) {
  const hintId = `${id}-hint`;
  const errId = `${id}-error`;
  const err = h('p', { class: 'field-error', id: errId, hidden: true });
  control.setAttribute('aria-describedby', hint ? `${hintId} ${errId}` : errId);
  return {
    err,
    control,
    node: h('div', { class: 'field' }, h('label', { for: id, text: label }), control, hint ? h('p', { class: 'hint', id: hintId, text: hint }) : null, err),
  };
}

function buildForm({ mode, divisions, values }) {
  const name = h('input', { id: 'name', name: 'name', type: 'text', autocomplete: 'name', autocapitalize: 'words', maxlength: '60', enterkeyhint: 'next', required: true });
  // The Employee ID is text, never a number: type=number would drop the leading zeros (00002991 -> 2991).
  const empId = h('input', {
    id: 'empId',
    name: 'empId',
    type: 'text',
    inputmode: 'numeric',
    maxlength: '8',
    pattern: '[0-9]*',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    enterkeyhint: 'next',
    required: true,
  });
  const division = h('select', { id: 'division', name: 'division', required: true });
  fillDivisions(division, divisions, values.division);
  name.value = values.name;
  empId.value = values.empId;

  const fields = {
    name: field({ id: 'name', label: 'Name', control: name }),
    empId: field({ id: 'empId', label: 'Employee ID', hint: '8 digits, for example 00002991', control: empId }),
    division: field({ id: 'division', label: 'Division', control: division }),
  };
  const formAlert = h('p', { class: 'alert', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn', text: mode === 'edit' ? 'Save changes' : 'Sign me up' });
  const form = h('form', { class: 'form', novalidate: true, 'aria-labelledby': 'screen-title' }, fields.name.node, fields.empId.node, fields.division.node, formAlert, submit);
  const parts = { form, fields, formAlert, submit, mode };
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitForm(parts);
  });
  return parts;
}

function fillDivisions(select, divisions, selected) {
  select.replaceChildren(
    h('option', { value: '', disabled: true, selected: !selected, text: 'Choose your division' }),
    ...divisions.map((d) => h('option', { value: d, selected: d === selected, text: d })),
  );
}

function clearErrors(f) {
  f.formAlert.hidden = true;
  f.formAlert.textContent = '';
  for (const [, fld] of Object.entries(f.fields)) {
    fld.err.hidden = true;
    fld.err.textContent = '';
    fld.control.removeAttribute('aria-invalid');
  }
}

function showFieldErrors(f, errors) {
  for (const [name, code] of Object.entries(errors)) {
    const fld = f.fields[name];
    if (!fld) continue;
    fld.err.textContent = fieldMessage(code);
    fld.err.hidden = false;
    fld.control.setAttribute('aria-invalid', 'true');
  }
  const first = firstInvalid(errors);
  if (first) f.fields[first].control.focus();
}

function showFormAlert(f, text) {
  f.formAlert.textContent = text;
  f.formAlert.hidden = false;
}

function setBusy(f, on) {
  busy = on;
  f.submit.disabled = on;
  f.submit.textContent = on ? 'Please wait…' : f.mode === 'edit' ? 'Save changes' : 'Sign me up';
}

async function submitForm(f) {
  if (busy) return;
  clearErrors(f);
  const values = {
    name: f.fields.name.control.value,
    empId: f.fields.empId.control.value.trim(),
    division: f.fields.division.control.value,
  };
  const pre = precheck(values, view.divisions);
  if (Object.keys(pre).length) {
    showFieldErrors(f, pre);
    return;
  }

  setBusy(f, true);
  const res = await api(`/api/${eventId}/${f.mode === 'edit' ? 'edit' : 'register'}`, { method: 'POST', body: values });
  setBusy(f, false);

  const error = res.data?.error;
  if (res.status === 200 || res.status === 201) {
    editing = false;
    await refresh();
    focusHeading();
    return;
  }
  if (res.status === 422 && res.data.fields) {
    showFieldErrors(f, res.data.fields);
    return;
  }
  if (error === 'emp_id_taken') {
    showFieldErrors(f, {});
    const fld = f.fields.empId;
    fld.err.textContent = errorMessage(error);
    fld.err.hidden = false;
    fld.control.setAttribute('aria-invalid', 'true');
    fld.control.focus();
    return;
  }
  if (error === 'device_has_entry' || error === 'registration_closed' || error === 'device_banned' || error === 'purged') {
    editing = false;
    await refresh();
    return;
  }
  showFormAlert(f, errorMessage(res.status === 0 ? 'network' : error));
}

function renderForm(v, note) {
  const f = buildForm({ mode: 'register', divisions: v.divisions, values: { name: '', empId: '', division: '' } });
  const count = h('p', { class: 'muted', text: countText(v) });
  show(
    'form',
    h(
      'section',
      { class: 'card', 'aria-labelledby': 'screen-title' },
      heading('Join the draw'),
      h('p', { class: 'lead', text: 'Fill in your details to get on the wheel. Please use your own Employee ID.' }),
      note ? h('p', { class: 'notice', text: note }) : null,
      f.form,
      count,
    ),
  );
  ui = { count, division: f.fields.division.control, divisionsKey: v.divisions.join('\n') };
}

function updateForm(v) {
  ui.count.textContent = countText(v);
  // The host can edit the list until lock: keep the visitor's choice if it still exists.
  const key = v.divisions.join('\n');
  if (key !== ui.divisionsKey) {
    const chosen = ui.division.value;
    fillDivisions(ui.division, v.divisions, v.divisions.includes(chosen) ? chosen : '');
    ui.divisionsKey = key;
  }
}

async function startEdit() {
  if (!canEdit(view) || busy) return;
  editing = true;
  messageScreen('edit', 'Edit my details', 'Loading…');
  const res = await api(`/api/${eventId}/me`);
  if (!editing) return; // locked or cancelled while loading
  if (res.status !== 200 || !res.data.entry) {
    editing = false;
    await refresh();
    return;
  }
  const e = res.data.entry;
  const f = buildForm({ mode: 'edit', divisions: view.divisions, values: { name: e.name, empId: e.empId, division: e.division } });
  const cancel = h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => stopEdit() }, 'Cancel');
  f.form.append(cancel);
  show('edit', h('section', { class: 'card', 'aria-labelledby': 'screen-title' }, heading('Edit my details'), h('p', { class: 'lead', text: 'Fix a typo. You can do this until the host locks the list.' }), f.form));
  ui = { division: f.fields.division.control, divisionsKey: view.divisions.join('\n') };
  focusHeading();
}

function stopEdit() {
  editing = false;
  render();
  focusHeading();
}

// --------------------------------------------------------------- applying state

function setView(next, v, { initial = false } = {}) {
  view = next;
  version = v;
  if (view.me) everRegistered = true;
  eventNameEl.textContent = view.name && view.name !== BRAND ? view.name : '';
  render({ initial });
}

function render({ initial = false } = {}) {
  let key = screenFor(view, { everRegistered });
  if (key === 'registered' && editing) {
    if (canEdit(view)) key = 'edit';
    else {
      editing = false; // locked while editing: fall back to the status view
    }
  }

  if (key === screen) {
    // Same screen: update in place so a half-typed form is never thrown away.
    if (key === 'registered') updateRegistered(view);
    else if (key === 'form') updateForm(view);
    else if (key === 'closed') updateClosed(view);
    return;
  }
  switch (key) {
    case 'form':
      renderForm(view, initial && new URLSearchParams(location.search).get('e') === 'expired' ? 'That QR code had expired. If signing up fails, scan the one showing now.' : null);
      break;
    case 'registered':
      renderRegistered(view);
      break;
    case 'closed':
      renderClosed(view);
      break;
    case 'banned':
      messageScreen('banned', 'This phone cannot sign up', 'Please see the host.');
      break;
    case 'removed':
      messageScreen('removed', 'Your entry was removed', 'You are no longer on the list. Please see the host if you think this is a mistake.');
      break;
    case 'ended':
      messageScreen('ended', 'This event has ended', 'The event data has been deleted.');
      break;
    default:
      break; // 'edit' is built by startEdit
  }
  if (!initial) focusHeading();
}

async function refresh() {
  const res = await api(`/api/${eventId}/state?role=phone`);
  if (res.status === 200) setView(res.data.view, res.data.v);
  else if (res.status === 404) messageScreen('ended', 'This event does not exist', errorMessage('no_such_event'));
  else showScan(null);
}

// ------------------------------------------------------------------ live link

let socket = null;
let attempt = 0;
let reconnectTimer = null;
let pingTimer = null;
let awaitingPongSince = null;
let offlineTimer = null;

function setConnected(ok) {
  clearTimeout(offlineTimer);
  if (ok) {
    connectionEl.hidden = true;
    return;
  }
  // Only say something if it lasts; a quick reconnect should not flicker.
  offlineTimer = setTimeout(() => {
    connectionEl.textContent = 'Reconnecting…';
    connectionEl.hidden = false;
  }, 3000);
}

function connect() {
  if (socket && socket.readyState <= 1) return;
  clearTimeout(reconnectTimer);
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${scheme}://${location.host}/api/${eventId}/ws?role=phone`);
  socket = ws;
  ws.addEventListener('open', () => {
    attempt = 0;
    awaitingPongSince = null;
    setConnected(true);
    ws.send(JSON.stringify({ t: 'ping', c: Date.now() })); // the server expects a first message from a live client
  });
  ws.addEventListener('message', (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m.t === 'snapshot' && shouldApply(version, m.v)) setView(m.view, m.v);
    else if (m.t === 'pong') awaitingPongSince = null;
    else if (m.t === 'purged') refresh();
  });
  ws.addEventListener('close', () => {
    if (socket !== ws) return;
    setConnected(false);
    reconnectTimer = setTimeout(connect, backoffDelay(attempt++, Math.random()));
  });
}

// Keep-alive that also notices a dead connection (phones often lose one silently).
function startPinging() {
  clearInterval(pingTimer);
  pingTimer = setInterval(() => {
    if (!socket || socket.readyState !== 1) return;
    if (awaitingPongSince !== null && Date.now() - awaitingPongSince > 10_000) {
      socket.close();
      return;
    }
    if (awaitingPongSince === null) awaitingPongSince = Date.now();
    socket.send(JSON.stringify({ t: 'ping', c: Date.now() }));
  }, 25_000);
}

function resumeNow() {
  if (!socket || socket.readyState > 1) {
    clearTimeout(reconnectTimer);
    connect();
  } else if (socket.readyState === 1) {
    socket.send(JSON.stringify({ t: 'snapshot' })); // resync after the phone was asleep
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && view) resumeNow();
});
window.addEventListener('online', () => {
  if (view) resumeNow();
});

// ------------------------------------------------------------------- start

async function init() {
  if (!eventId) {
    messageScreen('ended', 'This link is not valid', 'Please scan the QR code on the screen.');
    return;
  }
  const reason = new URLSearchParams(location.search).get('e');
  const res = await api(`/api/${eventId}/state?role=phone`);
  if (res.status === 200) {
    setView(res.data.view, res.data.v, { initial: true });
    connect();
    startPinging();
  } else if (res.status === 404) {
    messageScreen('ended', 'This event does not exist', errorMessage('no_such_event'));
  } else if (res.status === 0) {
    messageScreen('scan', 'No connection', errorMessage('network'));
  } else {
    showScan(reason); // no valid scan yet: say why
  }
}

init();
