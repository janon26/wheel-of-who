// Wheel labels with automatic disambiguation. Pure JS.
//
//   "Mark Ross", "Mark Thomas"           -> "Mark R.", "Mark T."
//   "Mark Ross", "Mark Ryan"             -> "Mark Ro.", "Mark Ry."   (letter by letter)
//   "Mark Ross", "Mark Ross"             -> "Mark Ross", "Mark Ross (2)"
//
// Labels are recomputed live while registration is open and FROZEN at lock
// (the caller simply stops recomputing). Input order decides who gets the
// "(2)" suffix, so pass entries in registration order.

const segmenter =
  typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;

/** Split into user-perceived characters so emoji and combining marks are not cut in half. */
function graphemes(s) {
  return segmenter ? Array.from(segmenter.segment(s), (x) => x.segment) : Array.from(s);
}

/**
 * Comparison key: case-insensitive, and a trailing dot does not count, so a
 * last name that is a single letter ("Mark R") still collides with the
 * abbreviation "Mark R.".
 */
function keyOf(label) {
  return label.toLowerCase().replace(/\.$/, '');
}

/**
 * Candidate labels for one name, from shortest to most specific:
 * "First L.", "First La.", ... "First Last", then the whole name (middle
 * names) if that differs.
 */
function candidatesFor(name) {
  const tokens = name.split(' ');
  if (tokens.length === 1) return [name];
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  const g = graphemes(last);
  const out = [];
  for (let k = 1; k < g.length; k++) out.push(`${first} ${g.slice(0, k).join('')}.`);
  out.push(`${first} ${last}`);
  if (name !== `${first} ${last}`) out.push(name);
  return out;
}

/**
 * @param {{id: string, name: string}[]} entries in registration order
 * @returns {Map<string, string>} entry id -> unique label
 */
export function buildLabels(entries) {
  const items = entries.map((e) => ({ id: e.id, cands: candidatesFor(e.name), at: 0 }));
  const label = (it) => it.cands[it.at];

  // Extend only the entries that collide, one letter at a time, until unique
  // or out of candidates. Pointers only move forward, so this terminates.
  for (;;) {
    const groups = new Map();
    for (const it of items) {
      const k = keyOf(label(it));
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(it);
    }
    let changed = false;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const it of group) {
        if (it.at < it.cands.length - 1) {
          it.at++;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Whatever still collides is an identical full name: first registrant keeps
  // the plain label, later ones get " (2)", " (3)", ... skipping any suffix
  // that would clash with a real label.
  const groups = new Map();
  for (const it of items) {
    const k = keyOf(label(it));
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const used = new Set(groups.keys());
  const result = new Map();
  for (const group of groups.values()) {
    result.set(group[0].id, label(group[0]));
    let n = 2;
    for (const it of group.slice(1)) {
      let candidate;
      do {
        candidate = `${label(it)} (${n++})`;
      } while (used.has(keyOf(candidate)));
      used.add(keyOf(candidate));
      result.set(it.id, candidate);
    }
  }
  return result;
}
