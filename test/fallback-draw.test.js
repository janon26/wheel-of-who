import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { drawNext, loadPool, readLog, replay, run, settle } from '../scripts/fallback-draw.js';
import { createEvent, draw, hostView, lock, register, resolve } from '../src/core/state.js';
import { verifyChain } from '../src/core/chain.js';

const SCRIPT = fileURLToPath(new URL('../scripts/fallback-draw.js', import.meta.url));

/** A real host-view export, produced by the real core, with `n` people. */
function makeExport(n = 4, { lockIt = true, drawn = 0, settleAs = [] } = {}) {
  let s = createEvent({ id: 'evfallback1', name: 'Offline', now: 1 }).state;
  for (let i = 0; i < n; i++) {
    const r = register(s, { name: `Person ${String.fromCharCode(65 + i)} Test`, empId: `0000${String(2991 + i).padStart(4, '0')}`, division: 'OR', deviceId: `dev${i}` }, { now: 10 + i, entryId: `e${i}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    s = r.state;
  }
  if (lockIt) s = lock(s, { now: 100, rng: () => 7 }).state;
  for (let k = 0; k < drawn; k++) {
    s = draw(s, { now: 200 + k, rng: () => k + 3 }).state;
    if (settleAs[k]) s = resolve(s, settleAs[k] === 'y' ? { resolution: 'confirmed' } : { resolution: 'no_show', reason: 'not here' }, { now: 300 + k }).state;
  }
  return { exportedAt: 1, event: hostView(s), audit: [], chain: { ok: true } };
}

const sink = () => {
  const o = { text: '', write(s) { o.text += s; } };
  return o;
};
const feed = (...lines) => Readable.from(lines.map((l) => `${l}\n`));

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wow-fallback-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (name, value) => {
  const p = join(dir, name);
  writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
  return p;
};

describe('reading an export', () => {
  test('a real export becomes a pool in wheel order, with nobody removed or already a winner', () => {
    const exp = makeExport(5, { drawn: 2, settleAs: ['y', 'n'] });
    const s = loadPool(exp);
    const live = exp.event.entries.filter((e) => e.status === 'active').sort((a, b) => a.slot - b.slot);
    assert.deepEqual(s.pool.map((e) => e.id), live.map((e) => e.id));
    assert.equal(s.pool.length, 3);
    assert.equal(s.pending, null);
    assert.equal(s.nextN, 3);
  });

  test('a draw that was still open when the export was taken is still open', () => {
    const exp = makeExport(4, { drawn: 1, settleAs: [] });
    const s = loadPool(exp);
    assert.ok(s.pending, 'the open draw is carried over');
    assert.equal(s.pending.n, 1);
    assert.equal(s.pool.length, 3, 'the open person is not in the pool');
    assert.equal(drawNext(s).error, 'draw_pending', 'no spinning until it is settled');
  });

  test('damaged or foreign files are refused in plain words', () => {
    assert.throws(() => loadPool({}), /does not look like/);
    assert.throws(() => loadPool({ event: { entries: [{ id: 'a', name: 'x', division: 'OR', empId: '123', status: 'active' }] } }), /damaged/);
    assert.throws(() => loadPool({ event: { entries: [{ id: 'a', name: 'x', division: 'OR', empId: 2991, status: 'active' }] } }), /damaged/);
    const e = (id, empId) => ({ id, name: 'N', division: 'OR', empId, status: 'active', slot: 0 });
    assert.throws(() => loadPool({ event: { entries: [e('a', '00000001'), e('b', '00000001')] } }), /share an Employee ID/);
    assert.throws(() => loadPool({ event: { entries: [e('a', '00000001'), e('a', '00000002')] } }), /twice/);
  });
});

describe('the rules', () => {
  test('the pick comes from the random source and nothing else; the drawn person leaves the pool', () => {
    const s = loadPool(makeExport(5));
    for (const v of [0, 1, 2, 3, 4]) {
      const r = drawNext(s, () => v);
      assert.equal(r.ok, true);
      assert.equal(r.state.pending.entry.id, s.pool[v % 5].id);
      assert.equal(r.state.pool.length, 4);
      assert.equal(r.record.payload.winner_index, v % 5);
      assert.equal(r.record.payload.pool_size, 5);
    }
    assert.equal(s.pool.length, 5, 'the input state is never changed');
  });

  test('no second spin while a draw is open; no spin on an empty wheel', () => {
    const s = loadPool(makeExport(2));
    const first = drawNext(s, () => 0);
    assert.equal(drawNext(first.state, () => 0).error, 'draw_pending');
    const done = settle(first.state, 'confirmed');
    const second = drawNext(done.state, () => 0);
    const finished = settle(second.state, 'confirmed');
    assert.equal(drawNext(finished.state, () => 0).error, 'empty');
  });

  test('a no-show needs a reason; control and bidi characters are cleaned; long reasons are refused', () => {
    const s = drawNext(loadPool(makeExport(2)), () => 0).state;
    assert.equal(settle(s, 'no_show', '').error, 'reason_required');
    assert.equal(settle(s, 'no_show', '   ').error, 'reason_required');
    assert.equal(settle(s, 'no_show', undefined).error, 'reason_required');
    assert.equal(settle(s, 'no_show', 'x'.repeat(201)).error, 'reason_too_long');
    assert.equal(settle(s, 'maybe', 'x').error, 'bad_resolution');
    const clean = settle(s, 'no_show', 'gone‮ home\u0000');
    assert.equal(clean.ok, true);
    assert.ok(!/[‮\u0000]/.test(clean.record.payload.reason));
    assert.equal(settle(loadPool(makeExport(2)), 'confirmed').error, 'nothing_to_settle');
  });

  test('every person is equally likely with the real random source (chi-square, 6 people)', () => {
    const s = loadPool(makeExport(6));
    const counts = new Array(6).fill(0);
    const N = 12000;
    for (let i = 0; i < N; i++) counts[drawNext(s).record.payload.winner_index]++;
    const expected = N / 6;
    const chi = counts.reduce((a, c) => a + (c - expected) ** 2 / expected, 0);
    assert.ok(chi < 20.5, `chi-square ${chi.toFixed(1)} is too high for 5 degrees of freedom (counts ${counts})`);
  });
});

describe('a whole session', () => {
  test('draws until the wheel is empty; the log is a valid chain and carries no Employee ID', async () => {
    const exportPath = write('ex.json', makeExport(3));
    const logPath = join(dir, 'ex.log.jsonl');
    const out = sink();
    // Enter, y | Enter, n + a missing reason (refused), then a reason | Enter, y
    const code = await run({ exportPath, logPath, input: feed('', 'y', '', 'n', '', 'not in the room', '', 'y'), output: out, next: () => 0, now: () => 5000 });
    assert.equal(code, 0, out.text);
    assert.match(out.text, /A reason is required/);
    assert.match(out.text, /Everyone has been drawn/);
    const records = readLog(logPath);
    assert.equal(verifyChain(records).ok, true);
    assert.deepEqual(records.map((r) => r.type), ['draw', 'resolved', 'draw', 'resolved', 'draw', 'resolved']);
    const text = readFileSync(logPath, 'utf8');
    assert.ok(!/0000299\d/.test(text), 'no Employee ID in the log');
    assert.ok(/not in the room/.test(text));
    assert.match(out.text, /Employee ID to check against their physical ID: 00002991/, 'but the host sees it on screen');
  });

  test('quitting with a draw open, then starting again, shows the SAME person: there is no re-roll', async () => {
    const exportPath = write('ex.json', makeExport(5));
    const logPath = join(dir, 'ex.log.jsonl');
    const out1 = sink();
    // Spin, then the input ends before the draw is settled.
    const code1 = await run({ exportPath, logPath, input: feed(''), output: out1, next: () => 2, now: () => 1 });
    assert.equal(code1, 2);
    assert.match(out1.text, /run the script again to settle it/);
    const first = out1.text.match(/Draw #1: (.+?)\s{2}\(/)[1];

    // A different random source this time: it must not be consulted at all.
    const out2 = sink();
    let consulted = 0;
    const code2 = await run({ exportPath, logPath, input: feed('y', 'q'), output: out2, next: () => { consulted++; return 4; }, now: () => 2 });
    assert.equal(code2, 0, out2.text);
    assert.equal(consulted, 0, 'the open draw was not re-rolled');
    assert.match(out2.text, new RegExp(`Draw #1: ${first}`));
    assert.match(out2.text, /Confirmed/);
    const log = readLog(logPath);
    assert.deepEqual(log.map((r) => r.type), ['draw', 'resolved']);
    assert.equal(log[0].payload.name, first);
  });

  test('a restart remembers who has already been settled and keeps going', async () => {
    const exportPath = write('ex.json', makeExport(4));
    const logPath = join(dir, 'ex.log.jsonl');
    await run({ exportPath, logPath, input: feed('', 'y', 'q'), output: sink(), next: () => 0, now: () => 1 });
    const out = sink();
    const code = await run({ exportPath, logPath, input: feed('', 'y', 'q'), output: out, next: () => 0, now: () => 2 });
    assert.equal(code, 0, out.text);
    assert.match(out.text, /Already settled in this log/);
    assert.match(out.text, /3 people on the wheel/);
    const log = readLog(logPath);
    assert.equal(log.length, 4);
    const names = log.filter((r) => r.type === 'draw').map((r) => r.payload.entry_id);
    assert.equal(new Set(names).size, 2, 'the same person was not drawn twice');
  });

  test('an export taken with a draw open continues from it', async () => {
    const exp = makeExport(4, { drawn: 1 });
    const open = exp.event.draws[0];
    const out = sink();
    const code = await run({ exportPath: write('ex.json', exp), logPath: join(dir, 'l.jsonl'), input: feed('y', 'q'), output: out, next: () => 0, now: () => 1 });
    assert.equal(code, 0, out.text);
    assert.match(out.text, new RegExp(`Draw #${open.n}: ${open.name}`));
  });

  test('a log that has been edited is refused, and is left untouched', async () => {
    const exportPath = write('ex.json', makeExport(3));
    const logPath = join(dir, 'ex.log.jsonl');
    await run({ exportPath, logPath, input: feed('', 'y', 'q'), output: sink(), next: () => 0, now: () => 1 });
    const original = readFileSync(logPath, 'utf8');
    const tampered = original.replace('"confirmed"', '"no_show"');
    assert.notEqual(tampered, original);
    writeFileSync(logPath, tampered);
    const out = sink();
    const code = await run({ exportPath, logPath, input: feed('', 'y'), output: out, next: () => 0, now: () => 2 });
    assert.equal(code, 1);
    assert.match(out.text, /altered or is damaged/);
    assert.equal(readFileSync(logPath, 'utf8'), tampered, 'nothing was appended');
  });

  test('a log from a different wheel is refused', async () => {
    const logPath = join(dir, 'l.jsonl');
    await run({ exportPath: write('a.json', makeExport(4)), logPath, input: feed('', 'y', 'q'), output: sink(), next: () => 0, now: () => 1 });
    const other = makeExport(4);
    other.event.entries[0].status = 'removed'; // a different pool
    const out = sink();
    const code = await run({ exportPath: write('b.json', other), logPath, input: feed('q'), output: out, next: () => 0, now: () => 2 });
    assert.equal(code, 1);
    assert.match(out.text, /not the wheel that log was drawn from|not on the wheel/);
  });

  test('a missing or unreadable export, and garbage on the keyboard, are handled', async () => {
    const out = sink();
    assert.equal(await run({ exportPath: join(dir, 'nope.json'), logPath: join(dir, 'l'), input: feed('q'), output: out }), 1);
    assert.match(out.text, /does not exist/);
    const bad = write('bad.json', '{not json');
    const out2 = sink();
    assert.equal(await run({ exportPath: bad, logPath: join(dir, 'l'), input: feed('q'), output: out2 }), 1);
    assert.match(out2.text, /not a valid export/);

    const exportPath = write('ex.json', makeExport(2));
    const out3 = sink();
    const code = await run({ exportPath, logPath: join(dir, 'g.jsonl'), input: feed('', 'maybe', '???', 'y', 'q'), output: out3, next: () => 0, now: () => 1 });
    assert.equal(code, 0, out3.text);
    assert.equal((out3.text.match(/Please type y or n/g) ?? []).length, 2);
  });
});

describe('as a real command', () => {
  test('node scripts/fallback-draw.js runs end to end on scripted keystrokes with the real random source', () => {
    const exportPath = write('ex.json', makeExport(4));
    const r = spawnSync(process.execPath, [SCRIPT, exportPath], { input: '\ny\n\nn\nleft early\n\ny\n\nn\nno ID\n', encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Everyone has been drawn/);
    const logPath = join(dir, 'ex.fallback-log.jsonl');
    const log = readLog(logPath);
    assert.equal(verifyChain(log).ok, true);
    assert.equal(log.filter((x) => x.type === 'draw').length, 4);
    assert.equal(new Set(log.filter((x) => x.type === 'draw').map((x) => x.payload.entry_id)).size, 4);
    // The log replays cleanly against the same export.
    const s = replay(loadPool(JSON.parse(readFileSync(exportPath, 'utf8'))), log);
    assert.equal(s.pool.length, 0);
    assert.equal(s.pending, null);
  });

  test('no arguments prints usage and fails', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Usage/);
  });

  test('it imports nothing outside the project and Node itself', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    const specs = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
    for (const spec of specs) assert.ok(spec.startsWith('node:') || spec.startsWith('../src/core/'), `unexpected import ${spec}`);
  });
});
