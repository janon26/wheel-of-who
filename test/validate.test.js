import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIVISIONS,
  MAX_BODY_BYTES,
  cleanText,
  constantTimeEqual,
  parseBody,
  validateDivision,
  validateDivisionList,
  validateEmpId,
  validateName,
  validateReason,
  validateRegistration,
} from '../src/core/validate.js';

describe('divisions', () => {
  test('the default list is exactly the 7 Pharmacy divisions, in order', () => {
    assert.deepEqual([...DIVISIONS], [
      'CSSR',
      'Inpatient',
      'Outpatient',
      'OR',
      'MedExpress',
      'Clinical Pharmacy',
      'Warehouse',
    ]);
  });

  test('accepts each of the 7 divisions', () => {
    for (const d of DIVISIONS) assert.deepEqual(validateDivision(d, DIVISIONS), { ok: true, value: d });
  });

  test('rejects anything not in the list, including near-misses', () => {
    for (const bad of ['Pharmacy', 'cssr', 'CSSR ', ' CSSR', 'Clinical  Pharmacy', 'OR;DROP', '', null, undefined, 3, ['CSSR']]) {
      assert.equal(validateDivision(bad, DIVISIONS).ok, false, `should reject ${JSON.stringify(bad)}`);
    }
  });

  test('uses the event list it is given, not the default', () => {
    assert.equal(validateDivision('Night Shift', ['Night Shift']).ok, true);
    assert.equal(validateDivision('CSSR', ['Night Shift']).ok, false);
  });
});

describe('employee id', () => {
  test('accepts 00002991 and keeps the leading zeros', () => {
    const r = validateEmpId('00002991');
    assert.deepEqual(r, { ok: true, value: '00002991' });
    assert.equal(typeof r.value, 'string');
  });

  test('accepts other 8-digit values, all zeros, all nines', () => {
    for (const id of ['12345678', '00000000', '99999999', '00000001']) {
      assert.equal(validateEmpId(id).value, id);
    }
  });

  test('trims surrounding whitespace only', () => {
    assert.equal(validateEmpId('  00002991  ').value, '00002991');
    assert.equal(validateEmpId('00002991\n').value, '00002991');
    assert.equal(validateEmpId('\t00002991').value, '00002991');
  });

  test('rejects 7 and 9 digits', () => {
    assert.equal(validateEmpId('0002991').error, 'emp_id_invalid');
    assert.equal(validateEmpId('000029911').error, 'emp_id_invalid');
  });

  test('rejects letters, symbols and spaces inside the number', () => {
    for (const id of ['0000299a', 'ABCDEFGH', '0000 2991', '00002 991', '0000-2991', '0000.2991', '+0002991', '-0002991', '0x002991']) {
      assert.equal(validateEmpId(id).ok, false, `should reject ${JSON.stringify(id)}`);
    }
  });

  test('rejects full-width and other non-ASCII digits instead of "fixing" them', () => {
    assert.equal(validateEmpId('００００２９９１').ok, false); // full-width
    assert.equal(validateEmpId('٠٠٠٠٢٩٩١').ok, false); // Arabic-Indic
  });

  test('rejects empty and whitespace-only', () => {
    assert.equal(validateEmpId('').error, 'emp_id_required');
    assert.equal(validateEmpId('   ').error, 'emp_id_required');
  });

  test('rejects numbers: a JS number has already lost its leading zeros', () => {
    assert.equal(validateEmpId(2991).error, 'emp_id_not_text');
    assert.equal(validateEmpId(12345678).error, 'emp_id_not_text');
    assert.equal(validateEmpId(null).error, 'emp_id_not_text');
    assert.equal(validateEmpId(undefined).error, 'emp_id_not_text');
    assert.equal(validateEmpId(['00002991']).error, 'emp_id_not_text');
  });
});

describe('name', () => {
  test('keeps an ordinary name', () => {
    assert.equal(validateName('Mark Ross').value, 'Mark Ross');
  });

  test('collapses runs of whitespace and trims', () => {
    assert.equal(validateName('  Mark \t\n  Ross  ').value, 'Mark Ross');
    assert.equal(validateName('Mark Ross').value, 'Mark Ross'); // NBSP
  });

  test('strips control characters', () => {
    assert.equal(validateName('Ma\u0000rk\u0007 Ro\u001Bss\u007F').value, 'Mark Ross');
    assert.equal(validateName('Mark\u0085Ross').value, 'Mark Ross'); // NEL counts as whitespace
  });

  test('strips bidi and invisible formatting characters', () => {
    const sneaky = 'Mark ‮sson‬ Ross‎‏⁦⁩​﻿⁠';
    assert.equal(validateName(sneaky).value, 'Mark sson Ross');
    assert.equal(validateName('؜Mark').value, 'Mark');
  });

  test('normalizes to NFC', () => {
    const decomposed = 'José'; // e + combining acute
    assert.equal(validateName(decomposed).value, 'José');
  });

  test('keeps legitimate non-Latin names and ZWNJ', () => {
    assert.equal(validateName('李小龍').value, '李小龍');
    assert.equal(validateName('می‌خواهم').value, 'می‌خواهم');
  });

  test('1 to 60 characters, counted in code points', () => {
    assert.equal(validateName('A').ok, true);
    assert.equal(validateName('A'.repeat(60)).ok, true);
    assert.equal(validateName('A'.repeat(61)).error, 'name_too_long');
    assert.equal(validateName('😀'.repeat(60)).ok, true); // 60 code points, 120 UTF-16 units
    assert.equal(validateName('😀'.repeat(61)).error, 'name_too_long');
  });

  test('rejects empty, invisible-only and non-string input', () => {
    assert.equal(validateName('').error, 'name_required');
    assert.equal(validateName('   ').error, 'name_required');
    assert.equal(validateName('​‮\u0000').error, 'name_required');
    assert.equal(validateName(null).error, 'name_invalid');
    assert.equal(validateName(42).error, 'name_invalid');
    assert.equal(validateName({}).error, 'name_invalid');
  });

  test('does not interpret markup (the UI uses textContent; the text is kept verbatim)', () => {
    assert.equal(validateName('<img src=x onerror=alert(1)>').value, '<img src=x onerror=alert(1)>');
  });

  test('refuses a name that contains a run of 8 digits (an ID typed into the wrong box)', () => {
    assert.equal(validateName('00002991').error, 'name_looks_like_id');
    assert.equal(validateName('Mark 00002991').error, 'name_looks_like_id');
    assert.equal(validateName('Mark 2991').ok, true);
  });
});

describe('cleanText and reason', () => {
  test('cleanText returns null for non-strings', () => {
    assert.equal(cleanText(5), null);
  });

  test('reason is required, cleaned and capped at 200', () => {
    assert.equal(validateReason('  no show  ').value, 'no show');
    assert.equal(validateReason('').error, 'reason_required');
    assert.equal(validateReason('   ').error, 'reason_required');
    assert.equal(validateReason(undefined).error, 'reason_required');
    assert.equal(validateReason('x'.repeat(200)).ok, true);
    assert.equal(validateReason('x'.repeat(201)).error, 'reason_too_long');
  });
});

describe('division list editing', () => {
  test('accepts a cleaned, unique list', () => {
    assert.deepEqual(validateDivisionList([' CSSR ', 'Night  Shift']).value, ['CSSR', 'Night Shift']);
  });

  test('rejects empty, duplicate (case-insensitive), blank, and oversize lists', () => {
    assert.equal(validateDivisionList([]).error, 'divisions_required');
    assert.equal(validateDivisionList('CSSR').error, 'divisions_required');
    assert.equal(validateDivisionList(['CSSR', 'cssr']).error, 'division_duplicate');
    assert.equal(validateDivisionList(['CSSR', '  ']).error, 'division_name_invalid');
    assert.equal(validateDivisionList(['x'.repeat(41)]).error, 'division_name_too_long');
    assert.equal(validateDivisionList(Array.from({ length: 21 }, (_, i) => `D${i}`)).error, 'divisions_too_many');
  });
});

describe('registration payload', () => {
  const ok = { name: 'Mark Ross', empId: '00002991', division: 'OR' };

  test('accepts a good payload and keeps the ID as text with its leading zeros', () => {
    const r = validateRegistration(ok, { divisions: DIVISIONS });
    assert.deepEqual(r, { ok: true, value: ok });
    assert.equal(r.value.empId, '00002991');
  });

  test('survives a JSON round trip with the ID intact', () => {
    const r = validateRegistration(JSON.parse(JSON.stringify(ok)), { divisions: DIVISIONS });
    assert.equal(r.value.empId, '00002991');
  });

  test('reports every bad field at once', () => {
    const r = validateRegistration({ name: '', empId: '123', division: 'Nope' }, { divisions: DIVISIONS });
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors, { name: 'name_required', empId: 'emp_id_invalid', division: 'division_invalid' });
  });

  test('rejects a numeric empId even if it looks right', () => {
    const r = validateRegistration({ ...ok, empId: 12345678 }, { divisions: DIVISIONS });
    assert.equal(r.errors.empId, 'emp_id_not_text');
  });

  test('rejects non-object bodies', () => {
    for (const body of [null, undefined, 'x', 5, []]) {
      assert.equal(validateRegistration(body, { divisions: DIVISIONS }).errors.body, 'invalid_body');
    }
  });
});

describe('request body', () => {
  test('accepts up to 2 KB, rejects above, measured in bytes', () => {
    assert.equal(MAX_BODY_BYTES, 2048);
    const pad = (n) => JSON.stringify({ x: 'a'.repeat(n) });
    const exactly = 2048 - JSON.stringify({ x: '' }).length;
    assert.equal(parseBody(pad(exactly)).ok, true);
    assert.equal(parseBody(pad(exactly + 1)).error, 'body_too_large');
    // 700 three-byte characters is 2100 bytes but only ~700 characters.
    assert.equal(parseBody(JSON.stringify({ x: '€'.repeat(700) })).error, 'body_too_large');
  });

  test('rejects bad JSON and non-strings', () => {
    assert.equal(parseBody('{nope').error, 'invalid_json');
    assert.equal(parseBody(undefined).error, 'invalid_body');
  });
});

describe('constantTimeEqual', () => {
  test('equal and unequal strings', () => {
    assert.equal(constantTimeEqual('abc', 'abc'), true);
    assert.equal(constantTimeEqual('abc', 'abd'), false);
    assert.equal(constantTimeEqual('abc', 'abcd'), false);
    assert.equal(constantTimeEqual('', ''), true);
    assert.equal(constantTimeEqual('abc', 5), false);
    assert.equal(constantTimeEqual(undefined, undefined), false);
  });
});
