// The host console. Plain DOM, no framework, no build step.
//
// One thing to do at a time: the page shows the current step, the buttons that
// make sense right now, and (after a spin) the winner's Employee ID to compare
// with the physical ID card. Everything irreversible asks first, in words that
// say what will happen. All text from the server goes in with textContent only.

import { shouldApplySnapshot } from './join-logic.js';
import { h } from './dom.js';
import { createLiveLink } from './live.js';
import { ClockSync, describeRecord, normalizePlan, spinProgress } from './screen-logic.js';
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
  parseEventId,
  peopleText,
  pendingWinner,
  purgeReady,
  reasonFrom,
  stepFor,
} from './host-logic.js';

const $ = (id) => document.getElementById(id);
const app = $('app');
const eventNameEl = $('event-name');
const connectionEl = $('connection');

const eventId = parseEventId(location.pathname);
const clock = new ClockSync();
const BRAND = 'Wheel Of Who?';

// ------------------------------------------------------------------- state

let view = null;
let version = null;
let head = null;
let plan = null; // the draw being played on the projector
let revealTimer = null;
let search = '';
let busy = false;
let newLinks = null; // shown once after the links were replaced
let notice = null; // { kind, text, moment }
let activityOpen = false;
let toolsOpen = false;
let audit = null;
let link = null;
let slots = null;

// ----------------------------------------------------------------- helpers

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
      /* no body */
    }
    return { status: res.status, data: data ?? {} };
  } catch {
    return { status: 0, data: { error: 'network' } };
  }
}

const post = (cmd, body = {}) => api(`/api/${eventId}/host/${cmd}`, { method: 'POST', body });

/** Replace a slot's content only when what it shows has changed. */
function keyed(slot, key, build) {
  if (slot.dataset.key === key) return;
  slot.dataset.key = key;
  slot.replaceChildren(...[build()].filter(Boolean).flat());
}

function showFatal(title, body) {
  link?.stop();
  app.replaceChildren(h('section', { class: 'section', role: 'alert' }, h('h1', { text: title }), h('p', { text: body })));
}

/** The situation a message was written for. When it changes, an old "the wheel is spinning" must not linger. */
const momentNow = () => (view ? `${view.phase}:${view.drawCount}:${isRevealed()}` : '');

function setNotice(kind, text) {
  notice = text ? { kind, text, moment: kind === 'error' ? null : momentNow() } : null;
  paintNotice();
}

function paintNotice() {
  // Errors stay until the next action; a success message goes when the situation moves on.
  if (notice && notice.moment !== null && notice.moment !== momentNow()) notice = null;
  slots.notice.replaceChildren(notice ? h('p', { class: notice.kind === 'error' ? 'alert' : 'notice', role: notice.kind === 'error' ? 'alert' : null, text: notice.text }) : '');
}

function focusStep() {
  $('step-title')?.focus();
}

const isRevealed = () => {
  if (!view || view.phase !== 'DRAWN' || !plan) return true;
  return spinProgress(plan, clock.serverNow(Date.now())).state === 'done';
};

// ------------------------------------------------------------------ dialogs

/**
 * A modal question. Resolves to `result()` when confirmed, or null when
 * cancelled (Cancel, Escape). The confirm button stays disabled until `ready()`.
 */
function ask({ title, paragraphs = [], fields = [], confirmLabel, cancelLabel = 'Cancel', danger = false, ready = () => true, result = () => true, focus }) {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: 'dlg', 'aria-labelledby': 'dlg-title' });
    const confirmBtn = h('button', { type: 'submit', value: 'confirm', class: `btn${danger ? ' btn-danger' : ''}`, text: confirmLabel });
    const cancelBtn = h('button', { type: 'button', class: 'btn btn-secondary', text: cancelLabel, onclick: () => dlg.close('cancel') });
    const form = h(
      'form',
      { method: 'dialog' },
      h('h2', { id: 'dlg-title', text: title }),
      ...paragraphs.map((p) => (typeof p === 'string' ? h('p', { text: p }) : p)),
      fields.length ? h('div', { class: 'dlg-fields' }, ...fields) : null,
      h('div', { class: 'dlg-actions' }, cancelBtn, confirmBtn),
    );
    dlg.append(form);
    const update = () => {
      confirmBtn.disabled = !ready();
    };
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    update();
    dlg.addEventListener('close', () => {
      const ok = dlg.returnValue === 'confirm';
      const value = ok ? result() : null;
      dlg.remove();
      resolve(value);
    });
    document.body.append(dlg);
    dlg.showModal();
    // Dangerous questions start on Cancel; others on the first field, or the confirm button.
    (focus ?? (danger ? cancelBtn : (dlg.querySelector('input, textarea') ?? confirmBtn))).focus();
  });
}

/** Radio buttons for a list of preset reasons plus "Something else", with a text box for the latter. */
function reasonPicker(presets, legend) {
  const name = `reason-${Math.random().toString(36).slice(2, 8)}`;
  const radios = presets.map((p, i) => h('label', { class: 'choice' }, h('input', { type: 'radio', name, value: p, id: `${name}-${i}` }), h('span', { text: p })));
  const otherRadio = h('input', { type: 'radio', name, value: OTHER, id: `${name}-other` });
  const otherText = h('input', { type: 'text', maxlength: '200', 'aria-label': 'Write your own reason', placeholder: 'Write your own reason' });
  otherText.addEventListener('input', () => {
    otherRadio.checked = true;
  });
  const node = h('fieldset', { class: 'choices' }, h('legend', { text: legend }), ...radios, h('label', { class: 'choice' }, otherRadio, h('span', { text: 'Something else:' })), otherText);
  const value = () => reasonFrom(node.querySelector(`input[name="${name}"]:checked`)?.value, otherText.value);
  return { node, value };
}

// -------------------------------------------------------------- the actions

/** Start a flow, unless one is already under way (a double click, or a second click while a dialog is open). */
async function run(fn) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } finally {
    busy = false;
  }
}

/**
 * Buttons are greyed out only while a request is in flight, never while a dialog is open: a dialog
 * returns focus to the button that opened it, and a disabled button cannot take focus.
 */
function setRequestBusy(on) {
  app.querySelectorAll('[data-action]').forEach((b) => (b.disabled = on || b.dataset.locked === '1'));
}

/** Send a command, show the result in plain words, and refresh. Returns true on success. */
async function command(cmd, body, { ok, name } = {}) {
  setRequestBusy(true);
  let res;
  try {
    res = await post(cmd, body);
  } finally {
    setRequestBusy(false);
  }
  if (res.status === 200 && res.data.ok) {
    await refresh();
    if (ok) setNotice('ok', ok);
    return res;
  }
  setNotice('error', hostErrorMessage(res, { name }));
  if (['wrong_phase', 'draw_pending', 'draw_started', 'not_found'].includes(res.data?.error)) await refresh();
  return null;
}

const countLine = () => `${peopleText(view.registeredCount)} ${view.registeredCount === 1 ? 'has' : 'have'} signed up.`;

const flows = {
  async lock() {
    const yes = await ask({
      title: 'Lock the list?',
      paragraphs: [countLine(), 'After you lock the list, nobody else can join. You can unlock it again until you spin the wheel for the first time.'],
      confirmLabel: 'Lock the list',
    });
    if (yes && (await command('lock', {}, { ok: 'The list is locked. Everyone can see it on the projector.' }))) focusStep();
  },

  async unlock() {
    const yes = await ask({
      title: 'Let more people join?',
      paragraphs: ['The QR code comes back on the projector. When you lock the list again, the wheel is shuffled again.'],
      confirmLabel: 'Unlock the list',
    });
    if (yes && (await command('unlock', {}, { ok: 'The list is open again. People can sign up.' }))) focusStep();
  },

  async spin() {
    const res = await command('spin', {}, { ok: 'The wheel is spinning. The winner will appear here when it stops.' });
    if (res) focusStep();
  },

  async confirm() {
    const w = pendingWinner(view);
    if (!w) return;
    const yes = await ask({
      title: 'Confirm the winner?',
      paragraphs: [
        h('p', {}, h('strong', { text: w.name }), ` (${w.division})`),
        h('p', { class: 'idline' }, 'Employee ID: ', h('strong', { class: 'empid', text: w.empId })),
        'Only confirm if the number on their ID card is the same. This is recorded in the log, and they come off the wheel.',
      ],
      confirmLabel: 'Yes, confirm the winner',
    });
    if (yes && (await command('resolve', { resolution: 'confirmed' }, { ok: `${w.name} is confirmed as a winner. You can spin again.` }))) focusStep();
  },

  async noshow() {
    const w = pendingWinner(view);
    if (!w) return;
    const picker = reasonPicker(NO_SHOW_REASONS, 'Why?');
    const reason = await ask({
      title: `Record ${w.name} as a no-show?`,
      paragraphs: ['The reason is shown on the projector and kept in the log. They come off the wheel, and you can spin again.'],
      fields: [picker.node],
      confirmLabel: 'Record the no-show',
      ready: () => picker.value() !== '',
      result: picker.value,
    });
    if (reason && (await command('resolve', { resolution: 'no_show', reason }, { ok: `${w.name} was recorded as a no-show. You can spin again.` }))) focusStep();
  },

  async remove(row) {
    const picker = reasonPicker(REMOVE_REASONS, 'Why are you removing them?');
    const ban = h('input', { type: 'checkbox', id: 'ban-phone', checked: true });
    const out = await ask({
      title: `Remove ${row.name}?`,
      paragraphs: [
        h('p', { class: 'idline' }, 'Employee ID: ', h('strong', { class: 'empid', text: row.empId })),
        'They come off the list and the Employee ID becomes free again, so its real owner can sign up.',
      ],
      fields: [picker.node, h('label', { class: 'checkline', for: 'ban-phone' }, ban, h('span', { text: 'Also stop this phone from signing up again (recommended if they used someone else’s ID)' }))],
      confirmLabel: 'Remove from the list',
      danger: true,
      ready: () => picker.value() !== '',
      result: () => ({ reason: picker.value(), ban: ban.checked }),
    });
    // The row's button is gone afterwards, so put focus on the search box: the host is probably about to look for someone else.
    if (out && (await command('remove', { entryId: row.id, reason: out.reason, ban: out.ban }, { ok: `${row.name} was removed from the list.`, name: row.name }))) $('people-search')?.focus();
  },

  async saveDivisions(text) {
    const list = divisionsFromText(text);
    await command('divisions', { divisions: list }, { ok: 'The division list was saved. New sign-ups will use it.' });
  },

  async rotateLinks() {
    const yes = await ask({
      title: 'Replace the host and projector links?',
      paragraphs: [
        'Do this only if a link was shared by mistake. The old links stop working at once.',
        'The projector will show a message until you open the new projector link on it. This page keeps working, and you will be shown the new links to copy.',
      ],
      confirmLabel: 'Replace the links',
      danger: true,
    });
    if (!yes) return;
    const res = await post('rotate-link', {});
    if (res.status !== 200 || !res.data.ok) {
      setNotice('error', hostErrorMessage(res));
      return;
    }
    newLinks = { host: `${location.origin}${res.data.hostPath}`, screen: `${location.origin}${res.data.screenPath}` };
    toolsOpen = true;
    setNotice('ok', 'The links were replaced. Copy the new ones below.');
    link.reconnect(); // the cookie changed, so the live connection must start again
    await refresh();
  },

  async purge() {
    const saved = h('input', { type: 'checkbox', id: 'saved-copy' });
    const typed = h('input', { type: 'text', id: 'typed-word', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-describedby': 'typed-hint' });
    const out = await ask({
      title: 'Download a copy, then delete everything',
      paragraphs: [
        'This permanently deletes every name, Employee ID and log entry for this event. It cannot be undone, and nobody can get them back.',
        h('p', {}, h('strong', { text: 'Step 1. ' }), 'Download a copy and keep it somewhere safe.'),
        h('p', {}, h('a', { class: 'linkbtn', href: `/api/${eventId}/host/export`, download: '', text: 'Download a copy of the event' })),
        h('p', { class: 'hint', text: 'You can also download the people as a spreadsheet from "More tools" before you delete.' }),
      ],
      fields: [
        h('label', { class: 'checkline', for: 'saved-copy' }, saved, h('span', { text: 'Step 2. I downloaded the copy and saved it.' })),
        h('label', { for: 'typed-word', text: `Step 3. Type the word ${PURGE_WORD} here to confirm` }),
        typed,
        h('p', { class: 'hint', id: 'typed-hint', text: `Capital letters, exactly: ${PURGE_WORD}` }),
      ],
      confirmLabel: 'Delete everything',
      danger: true,
      ready: () => purgeReady({ saved: saved.checked, typed: typed.value }),
      result: () => typed.value,
    });
    if (!out) return;
    const res = await post('purge', { confirm: out });
    if (res.status === 200 && res.data.ok) {
      await refresh();
      setNotice('ok', 'All the names, Employee IDs and log entries were deleted.'); // after the refresh: it belongs to the deleted state
      focusStep();
    } else {
      setNotice('error', hostErrorMessage(res));
    }
  },
};

const handlers = {
  lock: () => flows.lock(),
  unlock: () => flows.unlock(),
  spin: () => flows.spin(),
  confirm: () => flows.confirm(),
  noshow: () => flows.noshow(),
};

// ---------------------------------------------------------------- rendering

function buildSkeleton() {
  slots = {
    banner: h('div', { class: 'banner-slot' }),
    notice: h('div', { class: 'notice-slot', role: 'status', 'aria-live': 'polite' }),
    step: h('div', { class: 'step-slot', 'aria-live': 'polite' }),
    results: h('div', { class: 'results-slot' }),
    divisions: h('div', { class: 'divisions-slot' }),
    people: h('div', { class: 'people-slot' }),
    tools: h('div', { class: 'tools-slot' }),
    activity: h('div', { class: 'activity-slot' }),
  };
  app.replaceChildren(...Object.values(slots));
}

function renderBanner() {
  keyed(slots.banner, view.phase === 'PURGED' ? 'none' : 'stored', () =>
    view.phase === 'PURGED'
      ? null
      : h(
          'section',
          { class: 'banner', 'aria-label': 'Reminder about stored data' },
          h('p', {}, h('strong', { text: 'Names and Employee IDs are still stored. ' }), 'When the event is over, download a copy and then delete them.'),
          h('button', { type: 'button', class: 'btn btn-secondary btn-small', text: 'Download a copy and delete…', onclick: () => run(() => flows.purge()) }),
        ),
  );
}

function actionButton(a) {
  const locked = !a.enabled;
  const btn = h('button', {
    type: 'button',
    class: `btn${a.kind === 'secondary' ? ' btn-secondary' : ''}`,
    'data-action': a.id,
    'data-locked': locked ? '1' : '0',
    'aria-describedby': locked && a.why ? `why-${a.id}` : null,
    text: a.label,
    onclick: () => run(() => handlers[a.id]?.()),
  });
  btn.disabled = locked || busy;
  return h('div', { class: 'action' }, btn, locked && a.why ? h('p', { class: 'why', id: `why-${a.id}`, text: a.why }) : null);
}

function winnerCheck(w) {
  return h(
    'div',
    { class: 'check' },
    h('p', { class: 'kicker', text: 'The wheel chose' }),
    h('p', { class: 'who', text: w.name }),
    h('p', { class: 'where', text: w.division }),
    h('p', { class: 'idlabel', text: 'Employee ID. Compare it with their ID card:' }),
    h('p', { class: 'id empid', text: w.empId }),
    h('p', { class: 'note', text: 'Only the host can see this number. It is not on the projector.' }),
  );
}

function renderStep() {
  const revealed = isRevealed();
  const s = stepFor(view, { revealed });
  const actions = actionsFor(view, { revealed });
  const w = view.phase === 'DRAWN' && revealed ? pendingWinner(view) : null;
  keyed(slots.step, JSON.stringify({ s, actions, w }), () =>
    h(
      'section',
      { class: 'section step', 'aria-labelledby': 'step-title' },
      h('p', { class: 'step-kicker', text: view.phase === 'PURGED' ? 'Finished' : `Step ${s.step} of 3` }),
      h('h1', { id: 'step-title', tabindex: '-1', text: s.title }),
      h('p', { class: 'help', text: s.help }),
      w ? winnerCheck(w) : null,
      actions.length ? h('div', { class: 'actions' }, ...actions.map(actionButton)) : null,
    ),
  );
}

function renderResults() {
  keyed(slots.results, JSON.stringify([view.winners, view.noShows, view.entries.map((e) => [e.id, e.empId])]), () => {
    if (!view.winners.length && !view.noShows.length) return null;
    const idOf = new Map(view.entries.map((e) => [e.id, e.empId]));
    const winners = view.winners.length
      ? h('div', {}, h('h2', { text: 'Winners' }), h('ol', { class: 'plain-list' }, ...view.winners.map((x) => h('li', {}, h('strong', { text: x.name }), ` (${x.division}) · ID `, h('span', { class: 'empid', text: idOf.get(x.entryId) ?? '' })))))
      : null;
    const misses = view.noShows.length
      ? h('div', {}, h('h2', { text: 'No-shows' }), h('ul', { class: 'plain-list' }, ...view.noShows.map((x) => h('li', {}, h('strong', { text: x.name }), ` · ${x.reason}`))))
      : null;
    return h('section', { class: 'section', 'aria-label': 'Results so far' }, h('div', { class: 'results-columns' }, winners, misses));
  });
}

function renderDivisions() {
  keyed(slots.divisions, view.phase === 'REGISTRATION' ? JSON.stringify(view.divisions) : 'off', () => {
    if (view.phase !== 'REGISTRATION') return null;
    const ta = h('textarea', { id: 'divisions-text', 'aria-describedby': 'divisions-hint', spellcheck: 'false' });
    ta.value = divisionsToText(view.divisions);
    return h(
      'section',
      { class: 'section' },
      h('h2', { text: 'Division list' }),
      h('p', { id: 'divisions-hint', text: 'The list people choose their division from when they sign up. One division per line. You can change it until you lock the list.' }),
      h('label', { class: 'sr-only', for: 'divisions-text', text: 'Divisions, one per line' }),
      ta,
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-small', 'data-action': 'divisions', 'data-locked': '0', text: 'Save the list', onclick: () => run(() => flows.saveDivisions(ta.value)) })),
    );
  });
}

function ensurePeopleShell() {
  if (slots.people.firstChild) return;
  const input = h('input', { type: 'search', id: 'people-search', autocomplete: 'off', spellcheck: 'false' });
  input.addEventListener('input', () => {
    search = input.value;
    paintPeople();
  });
  const heading = h('h2', { id: 'people-title' });
  const body = h('div', { class: 'people-body' });
  slots.people.append(
    h('section', { class: 'section', 'aria-labelledby': 'people-title' }, heading, h('div', { class: 'search' }, h('label', { for: 'people-search', text: 'Find someone by name or Employee ID' }), input), body),
  );
  slots.peopleHeading = heading;
  slots.peopleBody = body;
}

function paintPeople() {
  ensurePeopleShell();
  const rows = listRows(view, search);
  const locked = view.phase !== 'REGISTRATION';
  const total = view.entries.filter((e) => e.status !== 'removed').length;
  slots.peopleHeading.textContent = `People (${total})`;
  keyed(slots.peopleBody, JSON.stringify([rows, locked, search]), () => {
    if (!rows.length) return h('p', { class: 'empty', text: search.trim() ? 'No one matches that.' : 'No one has signed up yet.' });
    const head = h('tr', {}, ...[locked ? 'Wheel place' : 'Order', 'Name', 'Employee ID', 'Division', 'Status', 'Action'].map((t) => h('th', { scope: 'col', text: t })));
    const body = rows.map((r) =>
      h(
        'tr',
        { class: r.status === 'removed' ? 'gone' : '' },
        h('td', { class: 'pos', 'data-label': locked ? 'Wheel place' : 'Order', text: r.position ?? '' }),
        h('td', { 'data-label': 'Name' }, h('span', { class: 'name', text: r.name })),
        h('td', { 'data-label': 'Employee ID' }, h('span', { class: 'empid', text: r.empId })),
        h('td', { 'data-label': 'Division', text: r.division }),
        h('td', { 'data-label': 'Status' }, h('span', { class: `pill${r.status === 'winner' ? ' pill-win' : ''}`, text: r.statusText })),
        h(
          'td',
          { 'data-label': 'Action' },
          r.canRemove ? h('button', { type: 'button', class: 'btn btn-secondary btn-danger btn-small', 'data-action': 'remove', 'data-locked': '0', 'aria-label': `Remove ${r.name}`, text: 'Remove…', onclick: () => run(() => flows.remove(r)) }) : '',
        ),
      ),
    );
    return h('div', { class: 'table-wrap' }, h('table', { class: 'people' }, h('caption', { text: locked ? 'In wheel order: the order the wheel uses.' : 'In the order people signed up.' }), h('thead', {}, head), h('tbody', {}, ...body)));
  });
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Select the link and copy it';
  }
}

function linkBlock(label, url) {
  const copy = h('button', { type: 'button', class: 'btn btn-secondary btn-small', text: 'Copy the link' });
  copy.addEventListener('click', () => copyText(url, copy));
  return h('div', {}, h('p', { class: 'idlabel', text: label }), h('p', { class: 'linkbox', text: url }), copy);
}

function renderTools() {
  keyed(slots.tools, JSON.stringify({ off: view.phase === 'PURGED', newLinks }), () => {
    if (view.phase === 'PURGED') return null;
    const details = h('details', { class: 'more' }, h('summary', { text: 'More tools' }),
        h('div', { class: 'tool' },
          h('h3', { text: 'Download a copy of the event' }),
          h('p', { text: 'A file with everyone’s name, Employee ID and division, and everything that happened. Keep it somewhere safe.' }),
          h('a', { class: 'linkbtn', href: `/api/${eventId}/host/export`, download: '', text: 'Download a copy' }),
        ),
        h('div', { class: 'tool' },
          h('h3', { text: 'Download as a spreadsheet' }),
          h('p', { text: 'Opens in Excel or Google Sheets, with the Employee IDs kept exactly as they are (including the zeros at the start).' }),
          h('div', { class: 'actions' },
            h('a', { class: 'linkbtn', href: `/api/${eventId}/host/export?format=csv&sheet=people`, download: '', text: 'People' }),
            h('a', { class: 'linkbtn', href: `/api/${eventId}/host/export?format=csv&sheet=draws`, download: '', text: 'Draws and no-shows' }),
          ),
        ),
        h('div', { class: 'tool' },
          h('h3', { text: 'Replace the links' }),
          h('p', { text: 'If the host link or the projector link was shared by mistake, replace both. The old ones stop working at once.' }),
          h('button', { type: 'button', class: 'btn btn-secondary btn-danger', 'data-action': 'rotate', 'data-locked': '0', text: 'Replace the links…', onclick: () => run(() => flows.rotateLinks()) }),
          newLinks
            ? h('div', { class: 'newlinks' },
                h('p', { class: 'notice', text: 'These links are shown only now. Copy them before you leave this page.' }),
                linkBlock('New projector link (open it on the projector):', newLinks.screen),
                linkBlock('New host link (for your other devices):', newLinks.host),
              )
            : null,
        ),
        h('div', { class: 'tool' },
          h('h3', { text: 'Delete all event data' }),
          h('p', { text: 'Downloads a copy first, then permanently deletes every name, Employee ID and log entry.' }),
          h('button', { type: 'button', class: 'btn btn-secondary btn-danger', 'data-action': 'purge', 'data-locked': '0', text: 'Download a copy and delete…', onclick: () => run(() => flows.purge()) }),
        ),
    );
    details.open = toolsOpen || Boolean(newLinks);
    details.addEventListener('toggle', () => {
      toolsOpen = details.open;
    });
    return h('section', { class: 'section' }, details);
  });
}

async function refreshAudit() {
  const res = await api(`/api/${eventId}/audit`);
  if (res.status === 200) {
    audit = res.data;
    paintActivity(true);
  }
}

function paintActivity(force = false) {
  if (view.phase === 'PURGED') {
    keyed(slots.activity, 'off', () => null);
    return;
  }
  const key = JSON.stringify([activityOpen, audit?.head, audit?.records.length]);
  if (!force && slots.activity.dataset.key === key) return;
  slots.activity.dataset.key = key;
  const fmt = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const details = h('details', { class: 'more' }, h('summary', { text: 'What has happened so far' }));
  if (activityOpen) details.open = true;
  details.addEventListener('toggle', () => {
    // Re-opening the panel while repainting it (details.open = true above) fires this event too. Only a real
    // change by the host may fetch: otherwise each fetch repaints, which fires the event, which fetches again.
    const wasOpen = activityOpen;
    activityOpen = details.open;
    if (activityOpen && !wasOpen) refreshAudit();
  });
  if (audit) {
    details.append(
      h('p', { class: 'hint', text: logCheckText(audit.chain) }),
      h('ul', { class: 'activity' }, ...audit.records.slice().reverse().slice(0, 40).map((r) => h('li', {}, h('time', { datetime: new Date(r.ts).toISOString(), text: fmt.format(new Date(r.ts)) }), h('span', { text: describeRecord(r) })))),
    );
  } else {
    details.append(h('p', { class: 'hint', text: 'Open this to see the log.' }));
  }
  slots.activity.replaceChildren(h('section', { class: 'section' }, details));
}

function render() {
  eventNameEl.textContent = view.name && view.name !== BRAND ? view.name : '';
  paintNotice();
  renderBanner();
  renderStep();
  renderResults();
  renderDivisions();
  paintPeople();
  renderTools();
  paintActivity();
  if (activityOpen && audit?.head !== head) refreshAudit();
}

// ------------------------------------------------------------------- state in

function syncPlan() {
  plan = view.phase === 'DRAWN' ? normalizePlan(view.pendingDraw) : null;
  clearTimeout(revealTimer);
  if (plan) {
    const wait = plan.startAt + plan.durationMs - clock.serverNow(Date.now());
    if (wait > -1000) revealTimer = setTimeout(() => view && render(), Math.max(0, wait) + 40);
  }
}

function applySnapshot(m) {
  if (!shouldApplySnapshot(version, m)) return;
  if (!clock.synced && Number.isFinite(m.serverTime)) clock.seed(m.serverTime, Date.now());
  view = m.view;
  version = m.v;
  head = m.head;
  if (!slots) buildSkeleton();
  syncPlan();
  render();
}

async function refresh() {
  const res = await api(`/api/${eventId}/state?role=host`);
  if (res.status === 200) applySnapshot(res.data);
  else if (res.status === 401 || res.status === 404) showFatal('This host link is not valid', 'Open the newest host link you were given. If you replaced the links, use the new one.');
}

function onMessage(m) {
  if (m.t === 'snapshot') applySnapshot(m);
  else if (m.t === 'pong') clock.addSample({ sentAt: m.c, serverTime: m.s, receivedAt: Date.now() });
  else if (m.t === 'draw_start' && view) {
    const next = normalizePlan(m);
    if (next) {
      plan = next;
      clearTimeout(revealTimer);
      revealTimer = setTimeout(() => view && render(), Math.max(0, plan.startAt + plan.durationMs - clock.serverNow(Date.now())) + 40);
    }
  } else if (m.t === 'purged') refresh();
}

// --------------------------------------------------------------------- start

async function init() {
  if (!eventId) {
    showFatal('This link is not valid', 'Open the host link you were given.');
    return;
  }
  const res = await api(`/api/${eventId}/state?role=host`);
  if (res.status === 401 || res.status === 404) {
    showFatal('This host link is not valid', 'Open the newest host link you were given. If you replaced the links, use the new one.');
    return;
  }
  if (res.status !== 200) {
    showFatal('Cannot reach the server', 'Check the internet connection and reload this page.');
    return;
  }
  link = createLiveLink({
    eventId,
    role: 'host',
    onMessage,
    onStatus: ({ connected }) => {
      connectionEl.hidden = connected;
      if (!connected) connectionEl.textContent = 'Reconnecting… what you see may be out of date.';
    },
    isDead: async () => {
      const r = await api(`/api/${eventId}/state?role=host`);
      return r.status === 401 || r.status === 404;
    },
    onDead: () => showFatal('This host link is no longer valid', 'The links were replaced. Open the newest host link you were given.'),
  });
  applySnapshot(res.data);
  link.start();
}

init();
