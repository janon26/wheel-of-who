// CSV export for the host. Pure JS.
//
// Two dangers when a spreadsheet opens a CSV:
//
//  1. Leading zeros. Excel and Sheets turn 00002991 into the number 2991. The
//     Employee ID is therefore written as ="00002991": a formula that yields the
//     TEXT 00002991. (It is the only place a formula is written, and the value
//     is checked to be exactly 8 digits first, so nothing else can sneak in.)
//
//  2. Formula injection. A name is untrusted. One that starts with =, +, - or @
//     (or a tab or carriage return) is run as a formula when the file is opened,
//     which can read other cells or call out to the internet. Every untrusted
//     text cell is prefixed with an apostrophe when it starts with one of those,
//     as OWASP recommends. The apostrophe stays visible: that is the price of
//     safety, and these characters almost never start a real name.
//
// The file is UTF-8 with a byte order mark (so Excel reads accents and emoji
// correctly) and CRLF line ends, with every text cell quoted.

export const CSV_BOM = '﻿';

// Characters that make a spreadsheet read a cell as a formula. Includes the full-width look-alikes.
const FORMULA_START = /^[=+\-@\t\r＝＋－＠]/;

/** One untrusted text cell, made safe and quoted. */
export function textCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  // Leading spaces do not hide a formula from every spreadsheet, so look past them.
  if (FORMULA_START.test(s.replace(/^[ \u00A0]+/, ''))) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/** A number cell (integers only; nothing a spreadsheet could treat as text). */
export function numberCell(value) {
  if (value === null || value === undefined || value === '') return '';
  if (!Number.isFinite(value)) throw new TypeError('numberCell: not a number');
  return String(value);
}

/** The Employee ID as a formula that yields text, so leading zeros survive. Refuses anything but 8 digits. */
export function idCell(empId) {
  if (typeof empId !== 'string' || !/^[0-9]{8}$/.test(empId)) throw new TypeError('idCell: an Employee ID must be exactly 8 digits');
  return `"=""${empId}"""`;
}

/** A timestamp (ms since the epoch) as ISO 8601 text, or empty. */
export function timeCell(ms) {
  return Number.isInteger(ms) ? textCell(new Date(ms).toISOString()) : '';
}

const line = (cells) => cells.join(',');
const file = (rows) => CSV_BOM + rows.map(line).join('\r\n') + '\r\n';

const STATUS_WORDS = { active: 'On the wheel', winner: 'Winner', removed: 'Removed' };

/**
 * Everyone who signed up, in the order they signed up, with their Employee ID.
 * `view` is the host view (it carries the IDs).
 */
export function peopleCsv(view) {
  const winnerOf = new Map(view.winners.map((w) => [w.entryId, w.n]));
  const header = ['Wheel place', 'Name', 'Short name on the wheel', 'Employee ID', 'Division', 'Status', 'Reason removed', 'Signed up at', 'Won draw number'].map(textCell);
  const rows = view.entries.map((e) =>
    [
      numberCell(e.slot === null || e.slot === undefined || e.status === 'removed' ? null : e.slot + 1),
      textCell(e.name),
      textCell(e.label),
      idCell(e.empId),
      textCell(e.division),
      textCell(STATUS_WORDS[e.status] ?? e.status),
      textCell(e.removedReason ?? ''),
      timeCell(e.createdAt),
      numberCell(winnerOf.get(e.id) ?? null),
    ],
  );
  return file([header, ...rows]);
}

/** Every draw, in order, with its result, the person's Employee ID, and the reason for a no-show. */
export function drawsCsv(view) {
  const byId = new Map(view.entries.map((e) => [e.id, e]));
  const header = ['Draw number', 'Result', 'Name', 'Employee ID', 'Division', 'Reason', 'People on the wheel', 'Drawn at', 'Settled at'].map(textCell);
  const resultWord = { confirmed: 'Winner confirmed', no_show: 'No-show' };
  const rows = view.draws.map((d) => {
    const e = byId.get(d.entryId);
    return [
      numberCell(d.n),
      textCell(d.resolution ? resultWord[d.resolution] : 'Not settled yet'),
      textCell(d.name),
      e ? idCell(e.empId) : '""',
      textCell(d.division),
      textCell(d.reason ?? ''),
      numberCell(d.poolSize),
      timeCell(d.drawnAt),
      timeCell(d.resolvedAt),
    ];
  });
  return file([header, ...rows]);
}
