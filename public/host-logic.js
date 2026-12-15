// Pure decisions for the host console: what step the event is at, which
// buttons make sense, how to describe an error in plain words, and which
// entrant the wheel chose. No DOM and no network, so it is unit-tested in Node.
//
// The wording is deliberate. The host is a volunteer who may not be
// comfortable with technology, so every message says what happened and what
// to do next, in everyday words, with no codes or jargon.

export function parseEventId(pathname) {
  const m = /^\/h\/([A-Za-z0-9_-]{8,32})\/?$/.exec(pathname);
  return m ? m[1] : null;
}

// ------------------------------------------------------------------ wheel order

const bySlot = (a, b) => (a.slot ?? Infinity) - (b.slot ?? Infinity);

/**
 * Everyone still on the wheel, in WHEEL order (the order frozen at lock).
 * The server's pick is an index into exactly this list. The host's own
 * `entries` are in registration order, so they must be sorted by slot first.
 */
export function wheelOrder(view) {
  return view.entries
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.status === 'active')
    .sort((a, b) => bySlot(a.e, b.e) || a.i - b.i)
    .map(({ e }) => e);
}

/** The entrant the wheel chose in the draw that is waiting to be resolved, or null. */
export function pendingWinner(view) {
  if (view.phase !== 'DRAWN' || !view.pendingDraw) return null;
  return wheelOrder(view)[view.pendingDraw.winnerIndex] ?? null;
}

// ------------------------------------------------------------------- the list

/** Case-insensitive match on name, short label, division or any part of the Employee ID (leading zeros optional). */
export function matchesQuery(entry, query) {
  const q = (query ?? '').trim().toLowerCase();
  if (q === '') return true;
  return [entry.name, entry.label, entry.division, entry.empId].some((v) => String(v).toLowerCase().includes(q));
}

/**
 * Rows for the entrant table. Once the list is locked the order is the wheel's;
 * before that it is the order people signed up. Removed entries sit at the end.
 */
export function listRows(view, query = '') {
  const locked = view.phase !== 'REGISTRATION';
  const winnerOf = new Map(view.winners.map((w) => [w.entryId, w.n]));
  const all = view.entries.map((e, i) => ({ e, i }));
  const ordered = all.sort((a, b) => {
    const ra = a.e.status === 'removed' ? 1 : 0;
    const rb = b.e.status === 'removed' ? 1 : 0;
    if (ra !== rb) return ra - rb;
    return locked ? bySlot(a.e, b.e) || a.i - b.i : a.i - b.i;
  });
  let place = 0;
  return ordered
    .map(({ e }) => {
      const onWheel = e.status === 'active';
      if (onWheel || e.status === 'winner') place += 1;
      return {
        id: e.id,
        name: e.name,
        label: e.label,
        empId: e.empId,
        division: e.division,
        status: e.status,
        position: e.status === 'removed' ? null : place,
        statusText: statusText(e, winnerOf.get(e.id)),
        canRemove: view.phase === 'REGISTRATION' && e.status !== 'removed',
      };
    })
    .filter((r) => matchesQuery(r, query));
}

function statusText(e, drawN) {
  if (e.status === 'winner') return `Winner (draw ${drawN ?? '?'})`;
  if (e.status === 'removed') return e.removedReason ? `Removed: ${e.removedReason}` : 'Removed';
  return 'On the wheel';
}

// ------------------------------------------------------------------ the steps

/** Where the event is, in plain words: a step number, a headline, and what to do. */
export function stepFor(view, { revealed = true } = {}) {
  switch (view.phase) {
    case 'REGISTRATION':
      return {
        step: 1,
        title: 'People are signing up',
        help: 'The QR code is on the projector. When everyone who is coming has signed up, lock the list.',
      };
    case 'LOCKED':
      return view.drawCount === 0
        ? { step: 2, title: 'The list is locked', help: 'Nobody else can join. Everyone can see the list on the projector. Spin the wheel when you are ready.' }
        : { step: 3, title: 'Drawing winners', help: 'Spin again whenever you are ready.' };
    case 'DRAWN':
      return revealed
        ? { step: 3, title: 'Check the winner’s ID', help: 'Ask them to show their ID card, then compare the number below with the card.' }
        : { step: 3, title: 'The wheel is spinning', help: 'The winner will appear here when the wheel stops, at the same moment as on the projector.' };
    case 'FINISHED':
      return { step: 3, title: 'All done', help: 'Everyone has been drawn. When you are finished, download a copy of the event and delete the data.' };
    case 'PURGED':
      return { step: 3, title: 'The event data has been deleted', help: 'Nothing about this event is stored any more.' };
    default:
      return { step: 1, title: '', help: '' };
  }
}

/**
 * The buttons for the current step. Each has an id, a label, a kind, and
 * either `enabled` or a plain-words reason it is not (`why`).
 */
export function actionsFor(view, { revealed = true } = {}) {
  const onWheel = wheelOrder(view).length;
  switch (view.phase) {
    case 'REGISTRATION': {
      const n = view.registeredCount;
      return [
        n === 0
          ? { id: 'lock', label: 'Lock the list', kind: 'primary', enabled: false, why: 'Wait for at least one person to sign up first.' }
          : { id: 'lock', label: 'Lock the list', kind: 'primary', enabled: true },
      ];
    }
    case 'LOCKED': {
      const spin = onWheel === 0
        ? { id: 'spin', label: 'Spin the wheel', kind: 'primary', enabled: false, why: 'There is nobody left on the wheel.' }
        : { id: 'spin', label: 'Spin the wheel', kind: 'primary', enabled: true };
      const out = [spin];
      // Unlocking is only possible before the first spin.
      if (view.drawCount === 0) out.push({ id: 'unlock', label: 'Unlock so more people can join', kind: 'secondary', enabled: true });
      return out;
    }
    case 'DRAWN':
      return revealed
        ? [
            { id: 'confirm', label: 'Their ID matches: confirm the winner', kind: 'primary', enabled: true },
            { id: 'noshow', label: 'Not here, or the ID does not match', kind: 'secondary', enabled: true },
          ]
        : [{ id: 'spin', label: 'Spin the wheel', kind: 'primary', enabled: false, why: 'Wait for the wheel to stop.' }];
    default:
      return [];
  }
}

// ----------------------------------------------------------------- reasons

/** Quick reasons for removing someone before the list is locked. */
export const REMOVE_REASONS = Object.freeze([
  'Used someone else’s Employee ID',
  'Signed up twice',
  'Not part of this draw',
  'Test entry',
]);

/** Quick reasons for a no-show, shown beside the draw on the projector. */
export const NO_SHOW_REASONS = Object.freeze([
  'Not in the room',
  'Their ID card did not match',
  'Left early',
  'Chose not to take part',
]);

export const OTHER = '__other__';

/** The reason to send, from a chosen preset or the free text; '' when nothing usable was given. */
export function reasonFrom(choice, otherText) {
  if (choice === OTHER) return (otherText ?? '').trim();
  return typeof choice === 'string' ? choice : '';
}

// ---------------------------------------------------------------- divisions

/** One division per line; blank lines and stray spaces are dropped. */
export function divisionsFromText(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
}

export const divisionsToText = (divisions) => divisions.join('\n');

// ------------------------------------------------------------------- purge

export const PURGE_WORD = 'DELETE';

/** The delete button works only once the copy has been saved and the word is typed exactly. */
export function purgeReady({ saved, typed }) {
  return Boolean(saved) && typed === PURGE_WORD;
}

// -------------------------------------------------------------------- errors

/**
 * Plain-words message for a failed request. `res` is { status, data }; `ctx`
 * can carry the thing being acted on, so the message can name it.
 */
export function hostErrorMessage(res, ctx = {}) {
  const code = res.status === 0 ? 'network' : res.data?.error;
  switch (code) {
    case 'network':
      return 'No connection. Check the internet connection and try again. Nothing was changed.';
    case 'unauthorized':
      return 'This host link is no longer valid. Open the newest host link you were given.';
    case 'rate_limited':
      return 'That was too fast. Wait a few seconds and try again.';
    case 'no_entries':
      return 'Nobody has signed up yet, so there is nothing to lock.';
    case 'wrong_phase':
      return 'That is not possible at this stage. The page has been refreshed; look at the current step.';
    case 'draw_pending':
      return 'The last draw has not been settled yet. Confirm the winner or record a no-show first.';
    case 'draw_started':
      return 'The list can only be unlocked before the first spin.';
    case 'empty_pool':
      return 'Nobody is left on the wheel.';
    case 'reason_required':
      return 'Please give a reason. It is shown to the room and kept in the log.';
    case 'reason_too_long':
      return 'That reason is too long. Please shorten it.';
    case 'not_found':
      return ctx.name ? `${ctx.name} is no longer on the list.` : 'That person is no longer on the list.';
    case 'division_in_use':
      return `These divisions still have people in them: ${(res.data.divisions ?? []).join(', ')}. Remove those people first, or keep the division.`;
    case 'divisions_required':
      return 'Add at least one division.';
    case 'division_duplicate':
      return 'The same division appears twice. Each one should be listed once.';
    case 'divisions_too_many':
      return 'That is too many divisions (20 is the most).';
    case 'division_name_too_long':
      return 'One division name is too long (40 letters is the most).';
    case 'division_name_invalid':
      return 'One of the lines is not a usable division name.';
    case 'confirmation_required':
      return 'Type the word exactly as shown to confirm.';
    case 'purged':
      return 'The event data has already been deleted.';
    case 'body_too_large':
      return 'That is too much text.';
    default:
      return 'Something went wrong on our side. Nothing was lost. Please try again.';
  }
}

// ------------------------------------------------------------------- wording

/** "1 person" / "12 people". */
export const peopleText = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** What the log panel's check says, in words. */
export function logCheckText(chain) {
  if (!chain) return '';
  return chain.ok ? `The log is complete and unchanged (${chain.length} entries).` : 'The log check found a problem. Download a copy of the event and keep it.';
}
