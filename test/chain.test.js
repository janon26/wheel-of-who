import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  EVENT_TYPES,
  GENESIS_HASH,
  canonicalJson,
  listHash,
  makeRecord,
  poolHash,
  sha256Hex,
  sha256HexBytes,
  shortHash,
  verifyChain,
} from '../src/core/chain.js';

const nodeSha = (buf) => createHash('sha256').update(buf).digest('hex');

describe('sha256', () => {
  test('matches the NIST / well-known test vectors', () => {
    assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(
      sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    assert.equal(
      sha256Hex('a'.repeat(1_000_000)),
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });

  test('matches node:crypto for every length around the block boundaries (0-200 bytes)', () => {
    for (let len = 0; len <= 200; len++) {
      const buf = randomBytes(len);
      assert.equal(sha256HexBytes(buf), nodeSha(buf), `length ${len}`);
    }
  });

  test('matches node:crypto for random strings with multibyte characters', () => {
    const samples = ['😀', 'José', '李小龍', 'مرحبا', 'a\u0000b', '😀 mixed ascii and ✓'];
    for (const s of samples) assert.equal(sha256Hex(s), nodeSha(Buffer.from(s, 'utf8')), s);
    for (let i = 0; i < 200; i++) {
      const s = randomBytes(1 + (i % 150)).toString('base64');
      assert.equal(sha256Hex(s), nodeSha(s));
    }
  });
});

describe('canonicalJson', () => {
  test('sorts keys at every depth and drops whitespace', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
  });

  test('key order in the source never changes the output', () => {
    assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  });

  test('escapes strings exactly like JSON', () => {
    assert.equal(canonicalJson('he said "hi"\n'), JSON.stringify('he said "hi"\n'));
  });

  test('refuses values with no exact JSON form', () => {
    assert.throws(() => canonicalJson({ a: undefined }), TypeError);
    assert.throws(() => canonicalJson([undefined]), TypeError);
    assert.throws(() => canonicalJson(NaN), TypeError);
    assert.throws(() => canonicalJson(Infinity), TypeError);
    assert.throws(() => canonicalJson(() => 1), TypeError);
    assert.throws(() => canonicalJson(new Date()), TypeError);
    assert.throws(() => canonicalJson(10n), TypeError);
  });
});

/** Build a small, valid log. */
function sampleLog() {
  const log = [];
  const add = (type, payload, ts) => log.push(makeRecord(log.at(-1) ?? null, { ts, type, payload }));
  add('event_created', { event_id: 'ev1', name: 'Test' }, 1000);
  add('registered', { entry_id: 'a', label: 'Mark R.', division: 'OR' }, 2000);
  add('registered', { entry_id: 'b', label: 'Priya N.', division: 'CSSR' }, 3000);
  add('locked', { count: 2, list_hash: 'abc' }, 4000);
  add('draw', { n: 1, entry_id: 'a' }, 5000);
  add('resolved', { draw_n: 1, resolution: 'confirmed' }, 6000);
  return log;
}

describe('hash chain', () => {
  test('first record links to the genesis hash, then each links to the one before', () => {
    const log = sampleLog();
    assert.equal(log[0].seq, 1);
    assert.equal(log[0].prev_hash, GENESIS_HASH);
    for (let i = 1; i < log.length; i++) {
      assert.equal(log[i].seq, i + 1);
      assert.equal(log[i].prev_hash, log[i - 1].hash);
    }
  });

  test('hash is SHA-256(prev_hash || canonical_json({seq, ts, type, payload}))', () => {
    const [r] = sampleLog();
    const expected = nodeSha(GENESIS_HASH + canonicalJson({ seq: 1, ts: r.ts, type: r.type, payload: r.payload }));
    assert.equal(r.hash, expected);
  });

  test('a valid log verifies and reports its head', () => {
    const log = sampleLog();
    const v = verifyChain(log);
    assert.deepEqual(v, { ok: true, length: 6, head: log.at(-1).hash });
  });

  test('an empty log verifies', () => {
    assert.deepEqual(verifyChain([]), { ok: true, length: 0, head: GENESIS_HASH });
  });

  test('survives being stored as JSON and read back', () => {
    const log = JSON.parse(JSON.stringify(sampleLog()));
    assert.equal(verifyChain(log).ok, true);
  });

  test('payload key order does not matter after a storage round trip', () => {
    const r = makeRecord(null, { ts: 1, type: 'registered', payload: { entry_id: 'a', label: 'X', division: 'OR' } });
    const shuffled = { ...r, payload: { division: 'OR', label: 'X', entry_id: 'a' } };
    assert.equal(verifyChain([shuffled]).ok, true);
  });

  describe('tamper detection', () => {
    test('editing a payload value is caught at that record', () => {
      const log = sampleLog();
      log[2].payload.label = 'Someone Else';
      assert.deepEqual(verifyChain(log), { ok: false, at: 2, reason: 'bad_hash' });
    });

    test('editing a timestamp, type or seq is caught', () => {
      let log = sampleLog();
      log[1].ts += 1;
      assert.equal(verifyChain(log).reason, 'bad_hash');
      log = sampleLog();
      log[1].type = 'edited';
      assert.equal(verifyChain(log).reason, 'bad_hash');
      log = sampleLog();
      log[1].seq = 7;
      assert.equal(verifyChain(log).reason, 'bad_seq');
    });

    test('rewriting a record AND its hash breaks the next link', () => {
      const log = sampleLog();
      const forged = makeRecord(log[1], { ts: 3000, type: 'registered', payload: { entry_id: 'b', label: 'Forged', division: 'OR' } });
      log[2] = forged; // internally consistent, but record 3 still points at the old hash
      assert.deepEqual(verifyChain(log), { ok: false, at: 3, reason: 'bad_prev_hash' });
    });

    test('deleting a record from the middle is caught', () => {
      const log = sampleLog();
      log.splice(2, 1);
      assert.equal(verifyChain(log).ok, false);
      assert.equal(verifyChain(log).at, 2);
    });

    test('deleting the first record is caught', () => {
      const log = sampleLog();
      log.shift();
      assert.equal(verifyChain(log).ok, false);
      assert.equal(verifyChain(log).at, 0);
    });

    test('inserting a record is caught', () => {
      const log = sampleLog();
      log.splice(2, 0, makeRecord(log[1], { ts: 2500, type: 'registered', payload: { entry_id: 'x' } }));
      assert.equal(verifyChain(log).ok, false);
    });

    test('reordering records is caught', () => {
      const log = sampleLog();
      [log[2], log[3]] = [log[3], log[2]];
      assert.equal(verifyChain(log).ok, false);
    });

    test('truncating the tail is caught only when the expected head is known', () => {
      const log = sampleLog();
      const head = shortHash(log.at(-1).hash); // what the projector footer shows
      assert.equal(verifyChain(log, { expectedHead: head }).ok, true);
      const truncated = log.slice(0, -1);
      assert.equal(verifyChain(truncated).ok, true, 'a truncated chain is internally consistent');
      assert.deepEqual(verifyChain(truncated, { expectedHead: head }), {
        ok: false,
        at: truncated.length,
        reason: 'head_mismatch',
      });
    });

    test('garbage records are reported, not thrown', () => {
      assert.equal(verifyChain([null]).reason, 'malformed');
      const log = sampleLog();
      log[1].payload = { x: undefined };
      assert.equal(verifyChain(log).ok, false);
    });
  });

  describe('what the log accepts', () => {
    test('only known event types', () => {
      assert.ok(EVENT_TYPES.includes('draw'));
      assert.throws(() => makeRecord(null, { ts: 1, type: 'made_up', payload: {} }), /unknown audit event type/);
    });

    test('ts must be an integer and payload a plain object', () => {
      assert.throws(() => makeRecord(null, { ts: 1.5, type: 'draw', payload: {} }), TypeError);
      assert.throws(() => makeRecord(null, { ts: -1, type: 'draw', payload: {} }), TypeError);
      assert.throws(() => makeRecord(null, { ts: 1, type: 'draw', payload: null }), TypeError);
      assert.throws(() => makeRecord(null, { ts: 1, type: 'draw', payload: [] }), TypeError);
    });

    test('Employee IDs can never be written to the public log, at any depth', () => {
      for (const payload of [
        { empId: '00002991' },
        { emp_id: '00002991' },
        { employeeId: '00002991' },
        { Employee_ID: '00002991' },
        { entry: { nested: [{ empId: '00002991' }] } },
      ]) {
        assert.throws(() => makeRecord(null, { ts: 1, type: 'registered', payload }), /Employee ID/);
      }
    });
  });
});

describe('list hash', () => {
  const list = [
    { id: 'e1', name: 'Mark Ross', label: 'Mark R.', division: 'OR' },
    { id: 'e2', name: 'Priya Nair', label: 'Priya N.', division: 'CSSR' },
  ];

  test('is stable and 64 hex chars', () => {
    assert.match(listHash(list), /^[0-9a-f]{64}$/);
    assert.equal(listHash(list), listHash(structuredClone(list)));
  });

  test('Employee IDs do not influence it (they are excluded on purpose)', () => {
    const withIds = list.map((e, i) => ({ ...e, empId: `0000000${i}` }));
    const otherIds = list.map((e, i) => ({ ...e, empId: `9999999${i}` }));
    assert.equal(listHash(withIds), listHash(list));
    assert.equal(listHash(otherIds), listHash(list));
  });

  test('changes with order, label, division, or membership', () => {
    const base = listHash(list);
    assert.notEqual(listHash([list[1], list[0]]), base);
    assert.notEqual(listHash([{ ...list[0], label: 'Mark T.' }, list[1]]), base);
    assert.notEqual(listHash([{ ...list[0], name: 'Mark Rossi' }, list[1]]), base);
    assert.notEqual(listHash([{ ...list[0], division: 'CSSR' }, list[1]]), base);
    assert.notEqual(listHash([list[0]]), base);
    assert.notEqual(listHash([{ ...list[0], id: 'e9' }, list[1]]), base);
  });

  test('field boundaries are unambiguous', () => {
    assert.notEqual(
      listHash([{ id: 'a', name: 'x', label: 'bc', division: 'd' }]),
      listHash([{ id: 'ab', name: 'x', label: 'c', division: 'd' }]),
    );
  });

  test('pool hash depends on membership and order, and differs from a list hash', () => {
    assert.notEqual(poolHash(['a', 'b']), poolHash(['b', 'a']));
    assert.notEqual(poolHash(['a', 'b']), poolHash(['a']));
    assert.notEqual(poolHash(['e1', 'e2']), listHash([]));
  });

  test('shortHash is a prefix', () => {
    const h = listHash(list);
    assert.equal(shortHash(h), h.slice(0, 8));
    assert.equal(shortHash(h, 12), h.slice(0, 12));
  });
});
