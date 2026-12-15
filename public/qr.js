// QR Code encoder. Byte mode, error correction level M, versions 1-10
// (up to 213 bytes). No dependencies, no build step: an ES module for the
// browser (projector) and for Node (tests).
//
//   import { encode, toSvgElement } from '/qr.js';
//   const qr = encode('https://example.com/j/abc?t=xyz');
//   svgParent.append(toSvgElement(document, qr));
//
// Steps follow ISO/IEC 18004: build the bit stream, split into blocks, add
// Reed-Solomon error correction, interleave, place the modules in the zigzag
// order around the function patterns, then try all 8 masks and keep the one
// with the lowest penalty score.

// ------------------------------------------------------------- constants

/** Level M only. [blocks, data codewords per block] per group; `ec` = EC codewords per block. */
const VERSIONS = {
  1: { ec: 10, groups: [[1, 16]] },
  2: { ec: 16, groups: [[1, 28]] },
  3: { ec: 26, groups: [[1, 44]] },
  4: { ec: 18, groups: [[2, 32]] },
  5: { ec: 24, groups: [[2, 43]] },
  6: { ec: 16, groups: [[4, 27]] },
  7: { ec: 18, groups: [[4, 31]] },
  8: { ec: 22, groups: [[2, 38], [2, 39]] },
  9: { ec: 22, groups: [[3, 36], [2, 37]] },
  10: { ec: 26, groups: [[4, 43], [1, 44]] },
};

/** Alignment pattern centre coordinates per version. */
const ALIGNMENT = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

export const MIN_VERSION = 1;
export const MAX_VERSION = 10;
export const EC_LEVEL = 'M';
const EC_LEVEL_BITS = 0b00; // level M in the format information

const dataCodewords = (v) => VERSIONS[v].groups.reduce((sum, [n, d]) => sum + n * d, 0);
const blockCount = (v) => VERSIONS[v].groups.reduce((sum, [n]) => sum + n, 0);

/** Total codewords (data + error correction) in a symbol of this version. */
export const totalCodewords = (v) => dataCodewords(v) + blockCount(v) * VERSIONS[v].ec;

/** Most bytes of UTF-8 text a version can hold in byte mode at level M. */
export function capacityBytes(v) {
  const countBits = v <= 9 ? 8 : 16;
  return Math.floor((dataCodewords(v) * 8 - 4 - countBits) / 8);
}

const sizeOf = (v) => 17 + 4 * v;
const getBit = (x, i) => ((x >>> i) & 1) !== 0;

// --------------------------------------------------- Reed-Solomon, GF(256)

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d; // x^8 + x^4 + x^3 + x^2 + 1
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

const generatorCache = new Map();

/** Coefficients of (x - a^0)(x - a^1)...(x - a^(degree-1)), highest power first, leading 1 dropped. */
function generator(degree) {
  let g = generatorCache.get(degree);
  if (g) return g;
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  g = poly.slice(1);
  generatorCache.set(degree, g);
  return g;
}

/** The `ecLength` Reed-Solomon error correction codewords for `data`. */
export function reedSolomon(data, ecLength) {
  const gen = generator(ecLength);
  const rem = new Array(ecLength).fill(0);
  for (const b of data) {
    const factor = b ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < ecLength; i++) rem[i] ^= gfMul(gen[i], factor);
  }
  return rem;
}

// ------------------------------------------------------ format / version info

/** 15-bit format information (level M + mask), BCH(15,5) with the 0x5412 XOR mask. */
export function formatBits(mask) {
  const data = (EC_LEVEL_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18-bit version information (versions 7+), BCH(18,6). */
export function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

// -------------------------------------------------------------- data stream

/** Mode indicator, character count, data, terminator and padding, as codewords. */
function buildDataCodewords(bytes, version) {
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4); // byte mode
  put(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const capacityBits = dataCodewords(version) * 8;
  put(0, Math.min(4, capacityBits - bits.length)); // terminator
  put(0, (8 - (bits.length % 8)) % 8); // to a byte boundary
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) put(pad, 8);

  const out = new Array(capacityBits / 8).fill(0);
  bits.forEach((bit, i) => {
    out[i >>> 3] |= bit << (7 - (i & 7));
  });
  return out;
}

/** Split into blocks, add error correction to each, then interleave. */
function buildCodewords(data, version) {
  const { ec, groups } = VERSIONS[version];
  const blocks = [];
  let offset = 0;
  for (const [count, length] of groups) {
    for (let i = 0; i < count; i++) {
      blocks.push(data.slice(offset, offset + length));
      offset += length;
    }
  }
  const ecBlocks = blocks.map((b) => reedSolomon(b, ec));
  const longest = Math.max(...blocks.map((b) => b.length));
  const out = [];
  for (let i = 0; i < longest; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ec; i++) for (const b of ecBlocks) out.push(b[i]);
  if (out.length !== totalCodewords(version)) throw new Error('internal: codeword count mismatch');
  return out;
}

// ------------------------------------------------------------------- masks

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0,
];

// ---------------------------------------------------------------- penalty

const FINDER_LIKE_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
const FINDER_LIKE_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];

function lineRuns(line) {
  let score = 0;
  let run = 1;
  for (let i = 1; i < line.length; i++) {
    if (line[i] === line[i - 1]) {
      run++;
    } else {
      if (run >= 5) score += 3 + (run - 5);
      run = 1;
    }
  }
  if (run >= 5) score += 3 + (run - 5);
  return score;
}

function lineFinderLike(line) {
  // The quiet zone is light, so pad four light modules on each side.
  const padded = [0, 0, 0, 0, ...line, 0, 0, 0, 0];
  let count = 0;
  for (let i = 0; i + 11 <= padded.length; i++) {
    let a = true;
    let b = true;
    for (let k = 0; k < 11 && (a || b); k++) {
      if (padded[i + k] !== FINDER_LIKE_A[k]) a = false;
      if (padded[i + k] !== FINDER_LIKE_B[k]) b = false;
    }
    if (a) count++;
    if (b) count++;
  }
  return count;
}

/**
 * The four ISO 18004 mask penalty rules for a matrix of 0/1 rows (any size):
 * N1 runs of 5+ same-colour modules in a line, N2 2x2 same-colour blocks,
 * N3 finder-like 1:1:3:1:1 patterns with four light modules beside them,
 * N4 deviation of the dark proportion from 50% in 5% steps.
 */
export function penaltyRules(modules) {
  const h = modules.length;
  const w = modules[0].length;
  let n1 = 0;
  let n3 = 0;
  let dark = 0;
  for (let y = 0; y < h; y++) {
    n1 += lineRuns(modules[y]);
    n3 += lineFinderLike(modules[y]) * 40;
    for (let x = 0; x < w; x++) dark += modules[y][x];
  }
  for (let x = 0; x < w; x++) {
    const col = [];
    for (let y = 0; y < h; y++) col.push(modules[y][x]);
    n1 += lineRuns(col);
    n3 += lineFinderLike(col) * 40;
  }
  let n2 = 0;
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const c = modules[y][x];
      if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) n2 += 3;
    }
  }
  const total = w * h;
  const n4 = 10 * Math.floor(Math.abs(dark * 20 - total * 10) / total);
  return { n1, n2, n3, n4, total: n1 + n2 + n3 + n4 };
}

export const penaltyScore = (modules) => penaltyRules(modules).total;

// ------------------------------------------------------------------ matrix

function buildMatrix(version, codewords, requestedMask) {
  const size = sizeOf(version);
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunction = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunction = (x, y, dark) => {
    modules[y][x] = dark ? 1 : 0;
    isFunction[y][x] = 1;
  };

  // Timing patterns.
  for (let i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }
  // Finder patterns with their light separators.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunction(x, y, dist !== 2 && dist !== 4);
      }
    }
  }
  // Alignment patterns (skipping the three that would overlap a finder).
  const centres = ALIGNMENT[version];
  const last = centres.length - 1;
  for (let i = 0; i <= last; i++) {
    for (let j = 0; j <= last; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunction(centres[i] + dx, centres[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  const drawFormat = (mask) => {
    const bits = formatBits(mask);
    for (let i = 0; i <= 5; i++) setFunction(8, i, getBit(bits, i));
    setFunction(8, 7, getBit(bits, 6));
    setFunction(8, 8, getBit(bits, 7));
    setFunction(7, 8, getBit(bits, 8));
    for (let i = 9; i < 15; i++) setFunction(14 - i, 8, getBit(bits, i));
    for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, getBit(bits, i));
    for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, getBit(bits, i));
    setFunction(8, size - 8, true); // the always-dark module
  };
  drawFormat(0); // reserve the area; rewritten once the mask is chosen

  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(a, b, getBit(bits, i));
      setFunction(b, a, getBit(bits, i));
    }
  }

  // Data modules, zigzag in 2-wide columns from the bottom right, skipping column 6.
  const totalBits = codewords.length * 8;
  let bit = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && bit < totalBits) {
          modules[y][x] = getBit(codewords[bit >>> 3], 7 - (bit & 7)) ? 1 : 0;
          bit++;
        }
      }
    }
  }
  if (bit !== totalBits) throw new Error('internal: not every codeword was placed');

  const applyMask = (mask) => {
    const test = MASKS[mask];
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!isFunction[y][x] && test(x, y)) modules[y][x] ^= 1;
  };

  let mask = requestedMask;
  if (mask === undefined) {
    let best = Infinity;
    for (let m = 0; m < 8; m++) {
      applyMask(m);
      drawFormat(m);
      const score = penaltyScore(modules);
      if (score < best) {
        best = score;
        mask = m;
      }
      applyMask(m); // XOR again to undo
    }
  }
  applyMask(mask);
  drawFormat(mask);
  return { size, modules, mask };
}

// ------------------------------------------------------------------ public

/**
 * Encode text (as UTF-8 bytes) into a QR symbol.
 *
 * @param {string} text
 * @param {{version?: number, minVersion?: number, maxVersion?: number, mask?: number}} [options]
 *   `version` forces one version; `mask` forces one of the 8 masks (tests use this);
 *   by default the smallest fitting version and the lowest-penalty mask are chosen.
 * @returns {{version: number, size: number, mask: number, ecLevel: 'M', modules: Uint8Array[], get: (x: number, y: number) => boolean}}
 */
export function encode(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('encode: text must be a string');
  const lo = options.version ?? options.minVersion ?? MIN_VERSION;
  const hi = options.version ?? options.maxVersion ?? MAX_VERSION;
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < MIN_VERSION || hi > MAX_VERSION || lo > hi) {
    throw new RangeError(`encode: versions must be integers within ${MIN_VERSION}-${MAX_VERSION}`);
  }
  if (options.mask !== undefined && !(Number.isInteger(options.mask) && options.mask >= 0 && options.mask <= 7)) {
    throw new RangeError('encode: mask must be an integer from 0 to 7');
  }

  const bytes = new TextEncoder().encode(text);
  let version = lo;
  while (version <= hi && bytes.length > capacityBytes(version)) version++;
  if (version > hi) {
    throw new RangeError(`encode: ${bytes.length} bytes do not fit in version ${hi} (capacity ${capacityBytes(hi)} bytes)`);
  }

  const codewords = buildCodewords(buildDataCodewords(bytes, version), version);
  const { size, modules, mask } = buildMatrix(version, codewords, options.mask);
  return {
    version,
    size,
    mask,
    ecLevel: EC_LEVEL,
    modules,
    /** Dark module at (x, y); anything outside the symbol (the quiet zone) is light. */
    get: (x, y) => x >= 0 && y >= 0 && x < size && y < size && modules[y][x] === 1,
  };
}

// --------------------------------------------------------------- rendering

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Horizontal runs of dark modules, as [x, y, length]. */
function* darkRuns(qr) {
  for (let y = 0; y < qr.size; y++) {
    let x = 0;
    while (x < qr.size) {
      if (qr.modules[y][x]) {
        const start = x;
        while (x < qr.size && qr.modules[y][x]) x++;
        yield [start, y, x - start];
      } else {
        x++;
      }
    }
  }
}

/** SVG path data covering every dark module; coordinates include the quiet-zone `border`. */
export function toSvgPath(qr, border = 4) {
  let d = '';
  for (const [x, y, len] of darkRuns(qr)) d += `M${x + border} ${y + border}h${len}v1h${-len}z`;
  return d;
}

/**
 * Build an <svg> element with DOM calls only (no innerHTML). Modules are
 * crisp squares; the 4-module quiet zone is part of the viewBox. Presentation
 * attributes are used instead of inline styles so a strict CSP is fine. Pass
 * `label` to expose it to screen readers as an image; without one it is hidden.
 */
export function toSvgElement(doc, qr, { border = 4, dark = '#000', light = '#fff', label } = {}) {
  const n = qr.size + 2 * border;
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else {
    svg.setAttribute('aria-hidden', 'true'); // a bare image with no text alternative would fail accessibility checks
  }
  const bg = doc.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(n));
  bg.setAttribute('height', String(n));
  bg.setAttribute('fill', light);
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', toSvgPath(qr, border));
  path.setAttribute('fill', dark);
  svg.append(bg, path);
  return svg;
}

/**
 * Draw onto a 2D canvas context with a whole number of pixels per module, so
 * edges stay sharp. Returns the pixel size actually used (set the canvas to
 * that width and height).
 */
export function drawCanvas(ctx, qr, { size, border = 4, dark = '#000', light = '#fff' }) {
  const n = qr.size + 2 * border;
  const px = Math.max(1, Math.floor(size / n));
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, n * px, n * px);
  ctx.fillStyle = dark;
  for (const [x, y, len] of darkRuns(qr)) ctx.fillRect((x + border) * px, (y + border) * px, len * px, px);
  return n * px;
}
