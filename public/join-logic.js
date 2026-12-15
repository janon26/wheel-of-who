// Pure decisions for the join page: what to show, which message goes with
// which server error, and local pre-checks. No DOM, no network, so it is
// unit-tested in Node. The server stays the authority on every rule; the
// local checks only give instant feedback.

/** The event id from /j/<id>, or null. Same shape the server accepts. */
export function parseEventId(pathname) {
  const m = /^\/j\/([A-Za-z0-9_-]{8,32})\/?$/.exec(pathname);
  return m ? m[1] : null;
}

// ------------------------------------------------------------- messages

const FIELD_MESSAGES = {
  name_required: 'Enter your name.',
  name_invalid: 'Enter your name.',
  name_too_long: 'Your name must be 60 characters or fewer.',
  name_looks_like_id: 'That looks like an Employee ID. Please type your name here.',
  emp_id_required: 'Enter your 8-digit Employee ID.',
  emp_id_invalid: 'Your Employee ID must be exactly 8 digits, for example 00002991.',
  emp_id_not_text: 'Your Employee ID must be exactly 8 digits, for example 00002991.',
  division_required: 'Choose your division.',
  division_invalid: 'Choose your division from the list.',
};

/** Message for one field error code from the server (or the local pre-check). */
export function fieldMessage(code) {
  return FIELD_MESSAGES[code] ?? 'Please check this field.';
}

const ERROR_MESSAGES = {
  emp_id_taken: 'That ID is already registered. Please see the host.',
  device_has_entry: 'This phone is already signed up.',
  device_banned: 'This phone cannot sign up. Please see the host.',
  registration_closed: 'Registration is closed.',
  ticket_required: 'Your sign-up time ran out. Please scan the QR code on the screen again.',
  rate_limited: 'Too many attempts. Wait a moment and try again.',
  body_too_large: 'That is too much text. Please shorten it.',
  invalid_json: 'Something went wrong. Please try again.',
  invalid_body: 'Something went wrong. Please try again.',
  bad_origin: 'Something went wrong. Please reload the page.',
  no_entry_for_device: 'We could not find your entry. Please see the host.',
  purged: 'This event has ended.',
  unauthorized: 'Please scan the QR code on the screen to sign up.',
  internal: 'Something went wrong on our side. Please try again.',
  no_such_event: 'This event does not exist.',
  network: 'No connection. Check your signal and try again.',
};

/** Message for a top-level error code from the server. */
export function errorMessage(code) {
  return ERROR_MESSAGES[code] ?? 'Something went wrong. Please try again.';
}

/** Why the visitor landed without a valid scan (the server redirects with ?e=...). */
export function scanMessage(reason) {
  if (reason === 'expired') {
    return {
      title: 'That QR code has expired',
      body: 'That is not a problem. Look at the screen for the QR code that is showing now, and scan it again.',
    };
  }
  if (reason === 'closed') {
    return {
      title: 'Registration is closed',
      body: 'The list has been locked, so no one else can join. Please see the host if you think this is a mistake.',
    };
  }
  return {
    title: 'Scan the QR code to join',
    body: 'Open your phone’s camera and point it at the QR code on the screen. Then tap the link that appears.',
  };
}

// ------------------------------------------------------- local pre-check

const EMP_ID = /^[0-9]{8}$/;

/**
 * Instant feedback before sending. Mirrors the server's rules at a glance
 * (the server re-checks everything and wins any disagreement). Returns a map
 * of field -> error code; empty when the form looks fine.
 */
export function precheck({ name, empId, division }, divisions) {
  const errors = {};
  if (typeof name !== 'string' || name.trim() === '') errors.name = 'name_required';
  const id = typeof empId === 'string' ? empId.trim() : '';
  if (id === '') errors.empId = 'emp_id_required';
  else if (!EMP_ID.test(id)) errors.empId = 'emp_id_invalid';
  if (!division) errors.division = 'division_required';
  else if (!divisions.includes(division)) errors.division = 'division_invalid';
  return errors;
}

/** The first field with an error, in form order, so focus can jump to it. */
export function firstInvalid(errors) {
  return ['name', 'empId', 'division'].find((f) => f in errors) ?? null;
}

// ---------------------------------------------------------- what to show

/**
 * Which screen the phone shows for a snapshot of its view.
 *   scan      no valid scan yet (handled before a snapshot exists)
 *   form      registration is open and this phone has no entry
 *   registered this phone has an entry
 *   banned    the host removed this phone's entry and banned it
 *   removed   this phone had an entry and it is gone
 *   closed    registration is over and this phone never signed up
 *   ended     the event's data was deleted
 */
export function screenFor(view, { everRegistered = false } = {}) {
  if (view.phase === 'PURGED') return 'ended';
  if (view.me) return 'registered';
  if (view.banned) return 'banned';
  if (everRegistered) return 'removed';
  if (view.phase === 'REGISTRATION') return 'form';
  return 'closed';
}

/** Only the entry's owner can edit, and only while registration is open. */
export function canEdit(view) {
  return Boolean(view.me) && view.phase === 'REGISTRATION';
}

/** True when the winner being revealed (or just revealed) is this phone's own entry. */
export function youWon(view) {
  // Labels are unique among live entries and frozen at lock, so they identify an entry.
  return Boolean(view.me && view.pendingWinner && view.pendingWinner.label === view.me.label);
}

/**
 * The status block shown to a registered phone, as plain data:
 *   { kind, title, body? , winner? , you? }
 */
export function statusFor(view) {
  switch (view.phase) {
    case 'REGISTRATION':
      return {
        kind: 'open',
        title: 'Registration is open',
        body: 'You can fix typos until the host locks the list. Watch the screen for the draw.',
      };
    case 'LOCKED':
      return view.drawCount > 0
        ? { kind: 'between', title: 'Next draw coming up', body: 'Watch the screen. Have your ID ready in case you are called.' }
        : { kind: 'locked', title: 'The list is locked', body: 'No one else can join. Watch the screen. Have your ID ready in case you are called.' };
    case 'DRAWN':
      if (view.pendingWinner) {
        return {
          kind: 'winner',
          title: youWon(view) ? 'That is you!' : 'The wheel has stopped',
          body: youWon(view) ? 'Show your ID card to the host.' : 'The host is checking the winner’s ID.',
          winner: view.pendingWinner,
          you: youWon(view),
        };
      }
      return { kind: 'spinning', title: 'The wheel is spinning', body: 'Watch the screen.' };
    case 'FINISHED':
      return { kind: 'finished', title: 'All done', body: 'Everyone has been drawn. Thanks for taking part.' };
    case 'PURGED':
      return { kind: 'ended', title: 'This event has ended', body: 'The event data has been deleted.' };
    default:
      return { kind: 'open', title: 'Registration is open', body: '' };
  }
}

// ------------------------------------------------------------- connection

/**
 * Whether to show an incoming snapshot message. Normally only if it is at least as new as the one on
 * screen. A snapshot of a deleted event is ALWAYS shown: deleting restarts the audit log, so its version
 * number goes backwards, and ignoring it would leave the old names on screen.
 */
export function shouldApplySnapshot(currentVersion, msg) {
  if (msg?.view?.phase === 'PURGED') return true;
  return shouldApply(currentVersion, msg?.v);
}

/** Whether an incoming snapshot is at least as new as the one on screen. Equal versions still apply (reveal is time-based). */
export function shouldApply(currentVersion, incomingVersion) {
  return typeof incomingVersion === 'number' && (currentVersion === null || incomingVersion >= currentVersion);
}

/** Reconnect delay in ms: 1 s, 2 s, 4 s ... capped at 15 s, with a little jitter (pass 0-1). */
export function backoffDelay(attempt, jitter = 0) {
  const base = Math.min(15_000, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.8 + 0.4 * jitter));
}
