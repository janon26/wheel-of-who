#!/usr/bin/env node
// Last-resort draw, for when the venue network is down.
//
//   node scripts/fallback-draw.js <export.json> [--log <file>]
//
// <export.json> is the host's "Download everything" file (taken before the
// network went away). The script runs entirely on this computer, with no
// network and no dependencies. It uses the SAME random code as the website
// (crypto.getRandomValues with rejection sampling) and the SAME rules:
//
//   * the pick is made first, by the random source, and nothing else can change it;
//   * once someone is drawn, that draw must be settled (winner confirmed, or a
//     no-show with a reason) before the next one; there is no re-roll;
//   * everything is written to a log file as a hash chain, so it cannot be
//     quietly edited afterwards, and so quitting and starting again cannot be
//     used to re-roll: the log is replayed on start.
//
// The Employee ID is shown on this screen for the host to check against the
// person's physical ID. It is never written to the log.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { poolHash, makeRecord, verifyChain } from '../src/core/chain.js';
import { cryptoNext, pickWinner } from '../src/core/rng.js';

const EMP_ID = /^[0-9]{8}$/;
const MAX_REASON = 200;

// ------------------------------------------------------------- pure rules

/** Read the people still on the wheel out of an export. Throws a plain-English Error if it is not one. */
export function loadPool(data) {
  const entries = data?.event?.entries;
  if (!Array.isArray(entries)) throw new Error('This does not look like a Wheel Of Who export (it has no list of people).');
  const clean = entries.map((e, i) => {
    const ok = e && typeof e === 'object' && typeof e.id === 'string' && typeof e.name === 'string' && typeof e.division === 'string' && typeof e.empId === 'string' && EMP_ID.test(e.empId) && typeof e.status === 'string';
    if (!ok) throw new Error(`Person number ${i + 1} in the export is damaged (missing a name, an 8-digit Employee ID, or a status).`);
    return e;
  });
  if (new Set(clean.map((e) => e.id)).size !== clean.length) throw new Error('The export lists the same person twice.');
  const live = clean.filter((e) => e.status !== 'removed');
  if (new Set(live.map((e) => e.empId)).size !== live.length) throw new Error('Two people in the export share an Employee ID.');
  const draws = Array.isArray(data.event.draws) ? data.event.draws : [];

  // Wheel order: by slot, then by who signed up first (the sort is stable).
  const active = clean.filter((e) => e.status === 'active').sort((a, b) => (a.slot ?? Infinity) - (b.slot ?? Infinity));

  // A draw that was open when the export was taken is still open here.
  const open = draws.find((d) => d && d.resolution === null);
  let pending = null;
  let pool = active;
  if (open) {
    const entry = active.find((e) => e.id === open.entryId);
    if (!entry) throw new Error('The export has an open draw for someone who is not on the wheel.');
    pool = active.filter((e) => e.id !== entry.id);
    pending = { n: open.n, entry, winnerIndex: open.winnerIndex, poolSize: open.poolSize };
  }
  const nextN = draws.reduce((m, d) => Math.max(m, Number.isInteger(d?.n) ? d.n : 0), 0) + 1;
  return { pool, pending, done: [], nextN };
}

/** Draw one person. Returns {ok, state, record} or {ok:false, error}. Never changes the state it is given. */
export function drawNext(state, next = cryptoNext) {
  if (state.pending) return { ok: false, error: 'draw_pending' };
  if (state.pool.length === 0) return { ok: false, error: 'empty' };
  const { index } = pickWinner(state.pool.length, next);
  const entry = state.pool[index];
  const record = {
    type: 'draw',
    payload: { n: state.nextN, entry_id: entry.id, name: entry.name, division: entry.division, winner_index: index, pool_size: state.pool.length, pool_hash: poolHash(state.pool.map((e) => e.id)) },
  };
  return {
    ok: true,
    record,
    state: { ...state, pool: state.pool.filter((_, i) => i !== index), pending: { n: state.nextN, entry, winnerIndex: index, poolSize: state.pool.length }, nextN: state.nextN + 1 },
  };
}

/** Settle the open draw. A no-show needs a reason. */
export function settle(state, resolution, reason) {
  if (!state.pending) return { ok: false, error: 'nothing_to_settle' };
  if (resolution !== 'confirmed' && resolution !== 'no_show') return { ok: false, error: 'bad_resolution' };
  let why = null;
  if (resolution === 'no_show') {
    why = typeof reason === 'string' ? reason.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ').trim() : '';
    if (!why) return { ok: false, error: 'reason_required' };
    if (why.length > MAX_REASON) return { ok: false, error: 'reason_too_long' };
  }
  const { n, entry } = state.pending;
  return {
    ok: true,
    record: { type: 'resolved', payload: { n, entry_id: entry.id, resolution, reason: why } },
    state: { ...state, pending: null, done: [...state.done, { n, entry, resolution, reason: why }] },
  };
}

/** Bring a fresh state up to date with a log written by an earlier run. Throws if the log does not fit this export. */
export function replay(state, records) {
  let s = state;
  for (const r of records) {
    const p = r.payload;
    if (r.type === 'draw') {
      if (s.pending) throw new Error(`Log record ${r.seq}: a draw was recorded while another was still open.`);
      const i = s.pool.findIndex((e) => e.id === p.entry_id);
      if (i < 0) throw new Error(`Log record ${r.seq}: the person drawn is not on the wheel in this export.`);
      if (p.winner_index !== i || p.pool_size !== s.pool.length || p.pool_hash !== poolHash(s.pool.map((e) => e.id))) {
        throw new Error(`Log record ${r.seq}: the wheel in this export is not the wheel that log was drawn from.`);
      }
      s = { ...s, pool: s.pool.filter((_, k) => k !== i), pending: { n: p.n, entry: s.pool[i], winnerIndex: i, poolSize: s.pool.length }, nextN: p.n + 1 };
    } else if (r.type === 'resolved') {
      if (!s.pending || s.pending.n !== p.n || s.pending.entry.id !== p.entry_id) throw new Error(`Log record ${r.seq}: it settles a draw that is not open.`);
      s = { ...s, pending: null, done: [...s.done, { n: p.n, entry: s.pending.entry, resolution: p.resolution, reason: p.reason }] };
    } else {
      throw new Error(`Log record ${r.seq}: unexpected record type ${r.type}.`);
    }
  }
  return s;
}

// ------------------------------------------------------------------- log

export function readLog(path) {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim());
  let records;
  try {
    records = lines.map((l) => JSON.parse(l));
  } catch {
    throw new Error(`The log file ${path} is damaged (a line is not readable). It has not been changed.`);
  }
  const v = verifyChain(records);
  if (!v.ok) throw new Error(`The log file ${path} has been altered or is damaged (record ${v.at + 1}: ${v.reason}). It has not been changed.`);
  return records;
}

// ------------------------------------------------------------- the screen

function makePrompter(input) {
  const rl = createInterface({ input, terminal: false });
  const queue = [];
  const waiting = [];
  let closed = false;
  rl.on('line', (line) => (waiting.length ? waiting.shift()(line) : queue.push(line)));
  rl.on('close', () => {
    closed = true;
    while (waiting.length) waiting.shift()(null);
  });
  return {
    ask: () => (queue.length ? Promise.resolve(queue.shift()) : closed ? Promise.resolve(null) : new Promise((res) => waiting.push(res))),
    close: () => rl.close(),
  };
}

const settledWord = (d) => (d.resolution === 'confirmed' ? 'WINNER' : `no-show (${d.reason})`);

/**
 * The interactive loop. Returns an exit code: 0 finished or quit cleanly,
 * 2 stopped with a draw still open (run again to settle it), 1 a problem.
 */
export async function run({ exportPath, logPath, input = process.stdin, output = process.stdout, next = cryptoNext, now = Date.now }) {
  const say = (text = '') => output.write(`${text}\n`);
  let state;
  let records;
  try {
    let data;
    try {
      data = JSON.parse(readFileSync(exportPath, 'utf8'));
    } catch (e) {
      throw new Error(`Could not read the export file ${exportPath}. ${e.code === 'ENOENT' ? 'It does not exist.' : 'It is not a valid export.'}`);
    }
    records = readLog(logPath);
    state = replay(loadPool(data), records);
  } catch (e) {
    say(`Cannot start: ${e.message}`);
    return 1;
  }

  const prompter = makePrompter(input);
  let head = records.at(-1) ?? null;
  const commit = (r) => {
    head = makeRecord(head, { ts: now(), type: r.record.type, payload: r.record.payload });
    appendFileSync(logPath, `${JSON.stringify(head)}\n`);
    state = r.state;
  };

  say('Wheel Of Who? offline draw');
  say(`Log file: ${logPath}`);
  if (state.done.length) {
    say(`Already settled in this log:`);
    for (const d of state.done) say(`  #${d.n} ${d.entry.name} (${d.entry.division}): ${settledWord(d)}`);
  }
  say(`${state.pool.length + (state.pending ? 1 : 0)} people on the wheel.`);

  try {
    for (;;) {
      if (state.pending) {
        const { n, entry, winnerIndex, poolSize } = state.pending;
        say('');
        say(`Draw #${n}: ${entry.name}  (${entry.division})`);
        say(`  Employee ID to check against their physical ID: ${entry.empId}`);
        say(`  (wheel place ${winnerIndex + 1} of ${poolSize})`);
        say('This draw must be settled before the next one. There is no re-roll.');
        say('Is this person here with a matching ID?  y = winner confirmed   n = no-show');
        const answer = ((await prompter.ask()) ?? null)?.trim().toLowerCase();
        if (answer === null || answer === undefined) {
          say('Input ended with a draw still open. It is saved in the log; run the script again to settle it.');
          return 2;
        }
        if (answer === 'y') {
          commit(settle(state, 'confirmed'));
          say(`Confirmed: ${entry.name} wins.`);
        } else if (answer === 'n') {
          let r;
          for (;;) {
            say('Reason for the no-show (required, e.g. "not in the room"):');
            const reason = await prompter.ask();
            if (reason === null) {
              say('Input ended with a draw still open. It is saved in the log; run the script again to settle it.');
              return 2;
            }
            r = settle(state, 'no_show', reason);
            if (r.ok) break;
            say(r.error === 'reason_too_long' ? `That reason is too long (the limit is ${MAX_REASON} characters). Try again.` : 'A reason is required. Try again.');
          }
          commit(r);
          say(`Recorded: ${entry.name} removed as a no-show.`);
        } else {
          say('Please type y or n.');
        }
        continue;
      }
      if (state.pool.length === 0) {
        say('');
        say('Everyone has been drawn. Final results:');
        for (const d of state.done) say(`  #${d.n} ${d.entry.name} (${d.entry.division}): ${settledWord(d)}`);
        return 0;
      }
      say('');
      say(`Press Enter to spin (${state.pool.length} on the wheel), or type q to quit.`);
      const line = await prompter.ask();
      if (line === null || line.trim().toLowerCase() === 'q') {
        say('Stopped. Nothing is open. Run the script again with the same log file to continue.');
        return 0;
      }
      commit(drawNext(state, next));
    }
  } finally {
    prompter.close();
  }
}

// --------------------------------------------------------------- command line

function parseArgs(argv) {
  const args = { exportPath: null, logPath: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--log') args.logPath = argv[++i] ?? null;
    else if (!args.exportPath) args.exportPath = argv[i];
    else return null;
  }
  if (!args.exportPath) return null;
  args.logPath ??= join(dirname(resolve(args.exportPath)), `${basename(args.exportPath, '.json')}.fallback-log.jsonl`);
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error('Usage: node scripts/fallback-draw.js <export.json> [--log <file>]');
    process.exit(1);
  }
  process.exitCode = await run({ ...args });
}
