import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildLabels } from '../src/core/labels.js';

/** Build labels for a list of names (ids are the indexes) and return them in order. */
function labelsFor(...names) {
  const entries = names.map((name, i) => ({ id: `e${i}`, name }));
  const map = buildLabels(entries);
  return entries.map((e) => map.get(e.id));
}

describe('label disambiguation', () => {
  test('unique first names stay as plain first names or "First L."', () => {
    assert.deepEqual(labelsFor('Mark Ross'), ['Mark R.']);
    assert.deepEqual(labelsFor('Mark Ross', 'Priya Nair'), ['Mark R.', 'Priya N.']);
  });

  test('a single-word name is shown as is', () => {
    assert.deepEqual(labelsFor('Cher'), ['Cher']);
  });

  test('same first name, different last initial: Mark R. and Mark T.', () => {
    assert.deepEqual(labelsFor('Mark Ross', 'Mark Thomas'), ['Mark R.', 'Mark T.']);
  });

  test('same first name and initial: extend letter by letter until unique', () => {
    assert.deepEqual(labelsFor('Mark Ross', 'Mark Ryan'), ['Mark Ro.', 'Mark Ry.']);
    assert.deepEqual(labelsFor('Mark Rossi', 'Mark Rosen'), ['Mark Ross.', 'Mark Rose.']);
  });

  test('only the colliding entries are extended', () => {
    assert.deepEqual(labelsFor('Mark Ross', 'Mark Ryan', 'Mark Thomas'), ['Mark Ro.', 'Mark Ry.', 'Mark T.']);
  });

  test('extension stops at the full last name when one name is a prefix of the other', () => {
    assert.deepEqual(labelsFor('Ann Lee', 'Ann Leeds'), ['Ann Lee', 'Ann Leed.']);
  });

  test('a one-letter last name still does not collide with an abbreviation of another', () => {
    const [a, b] = labelsFor('Mark R', 'Mark Ross');
    assert.equal(a, 'Mark R');
    assert.equal(b, 'Mark Ro.');
  });

  test('identical full names get (2), (3) in registration order', () => {
    assert.deepEqual(labelsFor('Mark Ross', 'Mark Ross'), ['Mark Ross', 'Mark Ross (2)']);
    assert.deepEqual(labelsFor('Mark Ross', 'Mark Ross', 'Mark Ross'), ['Mark Ross', 'Mark Ross (2)', 'Mark Ross (3)']);
  });

  test('identical single-word names also get suffixes', () => {
    assert.deepEqual(labelsFor('Cher', 'Cher'), ['Cher', 'Cher (2)']);
  });

  test('comparison ignores case', () => {
    assert.deepEqual(labelsFor('Mark Ross', 'mark ross'), ['Mark Ross', 'mark ross (2)']);
  });

  test('middle names break a tie before falling back to (2)', () => {
    assert.deepEqual(labelsFor('Mary Jane Watson', 'Mary Anne Watson'), ['Mary Jane Watson', 'Mary Anne Watson']);
  });

  test('a suffix never clashes with a real label', () => {
    const out = labelsFor('Mark Ross', 'Mark Ross', 'Mark Ross (2)');
    assert.equal(new Set(out.map((l) => l.toLowerCase())).size, 3, `labels not unique: ${out}`);
    assert.equal(out[0], 'Mark Ross');
  });

  test('result is always unique across a crowd of look-alikes', () => {
    const names = [];
    for (const first of ['Mark', 'Maria']) {
      for (const last of ['Ross', 'Rossi', 'Ross', 'Ryan', 'Rowe', 'R', 'Thomas', 'Thompson']) names.push(`${first} ${last}`);
    }
    const out = labelsFor(...names);
    const keys = out.map((l) => l.toLowerCase().replace(/\.$/, ''));
    assert.equal(new Set(keys).size, names.length, `not unique: ${out.join(' | ')}`);
  });

  test('50 people with many duplicates: every label unique and every entry labelled', () => {
    const firsts = ['Mark', 'Maria', 'Mary', 'Marco', 'Marta'];
    const lasts = ['Reyes', 'Ramos', 'Rivera', 'Rojas', 'Romero', 'Ruiz', 'Rios', 'Rey', 'Rao', 'Rossi'];
    const names = [];
    for (const f of firsts) for (const l of lasts) names.push(`${f} ${l}`);
    names.push('Mark Reyes', 'Maria Ramos'); // 2 exact duplicates
    const out = labelsFor(...names);
    assert.equal(out.length, 52);
    const keys = out.map((l) => l.toLowerCase().replace(/\.$/, ''));
    assert.equal(new Set(keys).size, 52);
  });

  test('is deterministic and does not depend on the Map iteration of earlier calls', () => {
    const a = labelsFor('Mark Ross', 'Mark Ryan', 'Mark Ross');
    const b = labelsFor('Mark Ross', 'Mark Ryan', 'Mark Ross');
    assert.deepEqual(a, b);
  });

  test('does not split emoji or combining sequences when abbreviating', () => {
    const [x, y] = labelsFor('Mark 😀Ross', 'Mark 😀Ryan');
    assert.equal(x, 'Mark 😀Ro.');
    assert.equal(y, 'Mark 😀Ry.');
    const [e1, e2] = labelsFor('Eve éa', 'Eve éb');
    assert.ok(e1 !== e2);
  });

  test('empty list gives an empty map', () => {
    assert.equal(buildLabels([]).size, 0);
  });
});
