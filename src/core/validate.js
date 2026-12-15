// Input validation and text hygiene. Pure JS, no platform imports.
//
// Everything a phone or the host can send passes through here before it
// touches state. The Employee ID is ALWAYS a string (never a number) so
// leading zeros survive: "00002991" must never become 2991.

/** The 7 Pharmacy divisions, in dropdown order. Default for every new event. */
export const DIVISIONS = Object.freeze([
  'CSSR',
  'Inpatient',
  'Outpatient',
  'OR',
  'MedExpress',
  'Clinical Pharmacy',
  'Warehouse',
]);

/** Exactly 8 ASCII digits. JS `$` (no `m` flag) only matches at the true end of input. */
export const EMP_ID_PATTERN = /^[0-9]{8}$/;

export const NAME_MAX = 60;
export const EVENT_NAME_MAX = 60;
export const REASON_MAX = 200;
export const DIVISION_MAX = 40;
export const MAX_DIVISIONS = 20;
export const MAX_BODY_BYTES = 2048;
export const MAX_ENTRIES = 300;
export const DEVICE_ID_MAX = 128;

// Bidi controls, zero-width / invisible formatting characters, soft hyphen,
// BOM, tag characters. ZWNJ (U+200C) and ZWJ (U+200D) are kept on purpose:
// some scripts (e.g. Persian) need them inside real names.
const INVISIBLE =
  /[­؜᠎​‎‏‪-‮⁠-⁤⁦-⁯﻿\u{E0000}-\u{E007F}]/gu;
// Remaining control characters, lone surrogates, private-use code points.
const CONTROL = /[\p{Cc}\p{Cs}\p{Co}]/gu;
// All whitespace (includes tab, newline, NBSP, U+2028/2029) plus NEL (U+0085, a control).
const WHITESPACE = /[\s\u0085]+/gu;

/**
 * Normalize untrusted user text: whitespace becomes single spaces, control
 * and bidi/invisible characters are removed, result is NFC and trimmed.
 * Returns null when the input is not a string.
 */
export function cleanText(input) {
  if (typeof input !== 'string') return null;
  return input
    .replace(WHITESPACE, ' ')
    .replace(INVISIBLE, '')
    .replace(CONTROL, '')
    .replace(/ {2,}/g, ' ')
    .trim()
    .normalize('NFC');
}

const codePointLength = (s) => Array.from(s).length;

const good = (value) => ({ ok: true, value });
const bad = (error) => ({ ok: false, error });

/** Display name: 1-60 code points after cleaning. */
export function validateName(raw) {
  const s = cleanText(raw);
  if (s === null) return bad('name_invalid');
  if (s.length === 0) return bad('name_required');
  if (codePointLength(s) > NAME_MAX) return bad('name_too_long');
  // Names are shown on the projector. A run of 8 digits is almost certainly
  // someone typing their Employee ID into the wrong box, which would publish it.
  if (/[0-9]{8}/.test(s)) return bad('name_looks_like_id');
  return good(s);
}

/**
 * Employee ID: must arrive as a string (a JS number has already lost its
 * leading zeros). Surrounding whitespace is trimmed, then it must be exactly
 * 8 ASCII digits. Inner spaces and full-width digits are rejected, not "fixed".
 */
export function validateEmpId(raw) {
  if (typeof raw !== 'string') return bad('emp_id_not_text');
  const s = raw.trim();
  if (s.length === 0) return bad('emp_id_required');
  if (!EMP_ID_PATTERN.test(s)) return bad('emp_id_invalid');
  return good(s);
}

/** Division must be exactly (case and spacing) one of the event's dropdown values. */
export function validateDivision(raw, divisions) {
  if (typeof raw !== 'string' || raw.length === 0) return bad('division_required');
  if (!Array.isArray(divisions) || !divisions.includes(raw)) return bad('division_invalid');
  return good(raw);
}

/** Free-text reason (removals, no-shows): 1-200 code points after cleaning. */
export function validateReason(raw) {
  const s = cleanText(raw);
  if (s === null || s.length === 0) return bad('reason_required');
  if (codePointLength(s) > REASON_MAX) return bad('reason_too_long');
  return good(s);
}

export function validateEventName(raw) {
  const s = cleanText(raw);
  if (s === null || s.length === 0) return bad('event_name_required');
  if (codePointLength(s) > EVENT_NAME_MAX) return bad('event_name_too_long');
  return good(s);
}

/**
 * Host-edited division list: 1-20 unique (case-insensitive) names of up to 40
 * characters each. Returns the cleaned list in the order given.
 */
export function validateDivisionList(list) {
  if (!Array.isArray(list) || list.length === 0) return bad('divisions_required');
  if (list.length > MAX_DIVISIONS) return bad('divisions_too_many');
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const s = cleanText(raw);
    if (s === null || s.length === 0) return bad('division_name_invalid');
    if (codePointLength(s) > DIVISION_MAX) return bad('division_name_too_long');
    const key = s.toLowerCase();
    if (seen.has(key)) return bad('division_duplicate');
    seen.add(key);
    out.push(s);
  }
  return good(out);
}

/** Device id as issued by the server: a non-empty string of limited length. */
export function validateDeviceId(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > DEVICE_ID_MAX) {
    return bad('device_invalid');
  }
  return good(raw);
}

/**
 * Validate a registration payload. Reports every failing field at once so the
 * form can show them together. `deviceId` is not part of the body; it comes
 * from the signed ticket.
 */
export function validateRegistration(body, { divisions }) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: { body: 'invalid_body' } };
  }
  const errors = {};
  const name = validateName(body.name);
  const empId = validateEmpId(body.empId);
  const division = validateDivision(body.division, divisions);
  if (!name.ok) errors.name = name.error;
  if (!empId.ok) errors.empId = empId.error;
  if (!division.ok) errors.division = division.error;
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { name: name.value, empId: empId.value, division: division.value } };
}

/** Enforce the 2 KB body cap (measured in bytes, not characters) and parse JSON. */
export function parseBody(text, maxBytes = MAX_BODY_BYTES) {
  if (typeof text !== 'string') return bad('invalid_body');
  if (new TextEncoder().encode(text).length > maxBytes) return bad('body_too_large');
  try {
    return good(JSON.parse(text));
  } catch {
    return bad('invalid_json');
  }
}

/**
 * Compare two secret strings without exiting early on the first differing
 * character. Length differences are folded into the result, not short-circuited.
 */
export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}
