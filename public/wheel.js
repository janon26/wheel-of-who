// The wheel: pure geometry (unit-tested in Node) and a canvas renderer.
//
// Conventions. The pointer is fixed at the top. Slice 0 starts at the pointer
// when the rotation is 0 and slices run clockwise. A positive rotation turns
// the wheel clockwise, so the slice under the pointer is the one whose
// wheel-local angle is -rotation (mod 2pi).
//
// The server picks the winner first; the animation only has to land on it:
//   finalRotation = spins * 2pi - (index + u) * 2pi / count
// puts fraction u (0.1-0.9) of the way through slice `index` under the pointer.
// Nothing in this file can influence who wins.

export const TAU = Math.PI * 2;

// ------------------------------------------------------------------ math

/** Ease-out quart: fast start, long gentle stop. 0 -> 0, 1 -> 1. */
export function easeOutQuart(t) {
  const c = Math.min(1, Math.max(0, t));
  return 1 - (1 - c) ** 4;
}

export const normalizeAngle = (a) => ((a % TAU) + TAU) % TAU;

/** Resting rotation after a spin to `index` (equal slices). */
export function finalRotation({ index, u, spins, count }) {
  return spins * TAU - ((index + u) * TAU) / count;
}

/** Rotation at progress t (0-1) of a spin from `from` to `to`. */
export function rotationAt({ from, to, t }) {
  return from + (to - from) * easeOutQuart(t);
}

/** Angle ranges of slices with the given weights, as fractions of the full turn. Equal weights give equal slices. */
export function sliceAngles(weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  let at = 0;
  return weights.map((w) => {
    const start = at;
    at += total > 0 ? (w / total) * TAU : 0;
    return { start, end: at };
  });
}

/**
 * The slice under the pointer for a rotation, with the fraction (0-1) of the
 * way through it. `weights` may be a count (equal slices) or an array.
 */
export function sliceAtPointer(rotation, weights) {
  const w = typeof weights === 'number' ? new Array(weights).fill(1) : weights;
  if (w.length === 0) return { index: -1, fraction: 0 };
  const p = normalizeAngle(-rotation);
  const angles = sliceAngles(w);
  for (let i = 0; i < angles.length; i++) {
    const { start, end } = angles[i];
    if (w[i] > 0 && p >= start && p < end) return { index: i, fraction: (p - start) / (end - start) };
  }
  // Floating point at the very end of the turn: the last non-empty slice.
  let last = w.length - 1;
  while (last > 0 && w[last] <= 0) last--;
  return { index: last, fraction: 1 };
}

// ------------------------------------------------------------------ colours

/**
 * Okabe-Ito colours, chosen to stay distinguishable for the common kinds of
 * colour blindness. One per division, in the division list's order.
 */
export const PALETTE = Object.freeze(['#E69F00', '#56B4E9', '#009E73', '#F0E442', '#0072B2', '#D55E00', '#CC79A7']);

const toRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (rgb) => `#${rgb.map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('').toUpperCase()}`;

/** Mix a colour towards white (amount > 0) or black (amount < 0). */
export function shade(hex, amount) {
  const target = amount >= 0 ? 255 : 0;
  const k = Math.abs(amount);
  return toHex(toRgb(hex).map((c) => c + (target - c) * k));
}

/**
 * Colour for the Nth division. The first 7 are the palette; a longer list (the
 * host may add divisions) reuses it, lighter the second time round and darker
 * the third, so neighbours in the list still differ.
 */
export function colorForDivision(index) {
  const base = PALETTE[index % PALETTE.length];
  const cycle = Math.floor(index / PALETTE.length);
  if (cycle === 0) return base;
  return shade(base, cycle % 2 === 1 ? 0.45 : -0.4);
}

export function luminance(hex) {
  const [r, g, b] = toRgb(hex).map((c) => c / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Black or white, whichever reads better on this slice colour. */
export function textColorFor(hex) {
  return contrastRatio(hex, '#000000') >= contrastRatio(hex, '#FFFFFF') ? '#000000' : '#FFFFFF';
}

// ------------------------------------------------------------------- labels

/** Above this many slices the radial labels would be unreadable, so the slice under the pointer is shown in a callout instead. */
export const MAX_RADIAL_LABELS = 100;

const LABEL_OUTER = 0.95; // where the text starts, as a fraction of the radius
const LABEL_INNER = 0.22; // where it must stop
const LABEL_RADIUS = 0.65; // radius at which the slice's width is measured
const HUB = 0.13;

/** Font size in px: min(10% of the radius, 80% of the slice's width at the label radius). */
export function labelFontSize({ radius, count }) {
  const arc = (TAU / count) * LABEL_RADIUS * radius;
  return Math.min(0.1 * radius, arc * 0.8);
}

/** Longest prefix of `text` that fits `maxWidth` (as measured by `measure`), ending in an ellipsis when cut. */
export function fitText(measure, text, maxWidth) {
  if (measure(text) <= maxWidth) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length - 1;
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = `${chars.slice(0, mid).join('').trimEnd()}…`;
    if (measure(candidate) <= maxWidth) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best === '…' ? '' : best;
}

/** How labels are laid out for a wheel of this size and slice count. */
export function labelPlan({ radius, count }) {
  const radial = count <= MAX_RADIAL_LABELS;
  return {
    mode: radial ? 'radial' : 'callout',
    fontSize: radial ? labelFontSize({ radius, count }) : 0,
    outerRadius: LABEL_OUTER * radius,
    maxWidth: (LABEL_OUTER - LABEL_INNER) * radius,
  };
}

// ----------------------------------------------------------------- renderer

const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';

/**
 * A wheel on a canvas. Slices are {id, label, color, textColor?}. Adding or
 * removing slices animates their width; the rotation is set from outside
 * (`setRotation`), which is how the spin is played back from server timing.
 */
export function createWheel(canvas, { reducedMotion = false, background = '#10141b', rim = '#dfe5ee', hub = '#10141b' } = {}) {
  const ctx = canvas.getContext('2d');
  const doc = canvas.ownerDocument;
  const bitmap = doc.createElement('canvas');
  const bctx = bitmap.getContext('2d');

  let slices = []; // { id, label, color, textColor, weight, target }
  let rotation = 0;
  let highlightId = null;
  let pointerTilt = 0;
  let emptyMessage = 'Waiting for people to join';
  let css = 0;
  let dpr = 1;
  let dirty = true;
  let rafId = null;
  let lastTick = 0;
  let labelInfo = [];
  const fitCache = new Map();

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const size = Math.max(1, Math.floor(Math.min(rect.width, rect.height)));
    const ratio = canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1;
    if (size === css && ratio === dpr) return;
    css = size;
    dpr = ratio;
    canvas.width = bitmap.width = Math.round(css * dpr);
    canvas.height = bitmap.height = Math.round(css * dpr);
    fitCache.clear();
    dirty = true;
    render();
  }

  const weights = () => slices.map((s) => s.weight);
  const live = () => slices.filter((s) => s.target > 0);

  function drawStatic() {
    const R = css / 2 - css * 0.045; // leave room for the rim and the pointer
    const c = css / 2;
    bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bctx.clearRect(0, 0, css, css);
    labelInfo = [];

    const angles = sliceAngles(weights());
    const count = live().length;
    const plan = labelPlan({ radius: R, count: Math.max(1, count) });

    // Slices.
    slices.forEach((s, i) => {
      if (s.weight <= 0.0005) return;
      const a0 = -Math.PI / 2 + angles[i].start;
      const a1 = -Math.PI / 2 + angles[i].end;
      bctx.beginPath();
      bctx.moveTo(c, c);
      bctx.arc(c, c, R, a0, a1);
      bctx.closePath();
      bctx.fillStyle = s.color;
      bctx.fill();
      if (slices.length > 1 && slices.length <= MAX_RADIAL_LABELS) {
        bctx.lineWidth = Math.max(1, R * 0.006);
        bctx.strokeStyle = background;
        bctx.stroke();
      }
    });

    // Labels, radial, reading outwards from the hub, only on fully grown slices.
    if (plan.mode === 'radial') {
      bctx.font = `600 ${plan.fontSize}px ${FONT_FAMILY}`;
      bctx.textAlign = 'right';
      bctx.textBaseline = 'middle';
      const measure = (t) => bctx.measureText(t).width;
      slices.forEach((s, i) => {
        if (s.target === 0 || s.weight < 0.98) return;
        const key = `${s.label}|${plan.fontSize.toFixed(1)}|${plan.maxWidth.toFixed(1)}`;
        let text = fitCache.get(key);
        if (text === undefined) {
          text = fitText(measure, s.label, plan.maxWidth);
          fitCache.set(key, text);
        }
        const mid = -Math.PI / 2 + (angles[i].start + angles[i].end) / 2;
        bctx.save();
        bctx.translate(c, c);
        bctx.rotate(mid);
        bctx.fillStyle = s.textColor ?? textColorFor(s.color);
        bctx.fillText(text, plan.outerRadius, 0);
        bctx.restore();
        labelInfo.push({ id: s.id, text, fullText: s.label, fontSize: plan.fontSize, width: measure(text), maxWidth: plan.maxWidth, truncated: text !== s.label });
      });
    }

    // Rim and hub.
    bctx.beginPath();
    bctx.arc(c, c, R, 0, TAU);
    bctx.lineWidth = Math.max(2, R * 0.02);
    bctx.strokeStyle = rim;
    bctx.stroke();
    bctx.beginPath();
    bctx.arc(c, c, R * HUB, 0, TAU);
    bctx.fillStyle = hub;
    bctx.fill();
    bctx.lineWidth = Math.max(2, R * 0.015);
    bctx.strokeStyle = rim;
    bctx.stroke();
    dirty = false;
    return { R, c, plan, angles };
  }

  let geometry = { R: 0, c: 0, plan: null, angles: [] };

  function render() {
    if (!css) return;
    if (dirty) geometry = drawStatic();
    const { R, c, plan, angles } = geometry;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, css, css);

    if (live().length === 0 && slices.every((s) => s.weight <= 0.0005)) {
      ctx.beginPath();
      ctx.arc(c, c, R, 0, TAU);
      ctx.lineWidth = Math.max(2, R * 0.02);
      ctx.strokeStyle = rim;
      ctx.setLineDash([R * 0.06, R * 0.05]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = rim;
      ctx.font = `600 ${R * 0.07}px ${FONT_FAMILY}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(emptyMessage, c, c);
      drawPointer(c, R);
      return;
    }

    // The pre-drawn wheel, turned.
    ctx.save();
    ctx.translate(c, c);
    ctx.rotate(rotation);
    ctx.drawImage(bitmap, -c, -c, css, css);

    // Winner highlight: dim everything else, outline the winning slice.
    const hi = highlightId === null ? -1 : slices.findIndex((s) => s.id === highlightId);
    if (hi >= 0) {
      const a0 = -Math.PI / 2 + angles[hi].start;
      const a1 = -Math.PI / 2 + angles[hi].end;
      ctx.beginPath();
      ctx.arc(0, 0, R, 0, TAU);
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, R, a0, a1);
      ctx.closePath();
      ctx.fillStyle = 'rgba(8, 10, 14, 0.62)';
      ctx.fill('evenodd');
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, R, a0, a1);
      ctx.closePath();
      ctx.lineWidth = Math.max(3, R * 0.018);
      ctx.strokeStyle = '#ffffff';
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
    ctx.restore();

    drawPointer(c, R);

    // Too many slices for radial labels: say who is under the pointer.
    if (plan.mode === 'callout') {
      const under = sliceAtPointer(rotation, weights());
      const s = slices[under.index];
      if (s) {
        const fs = R * 0.075;
        ctx.font = `700 ${fs}px ${FONT_FAMILY}`;
        const text = fitText((t) => ctx.measureText(t).width, s.label, R * 1.1);
        const w = ctx.measureText(text).width + fs * 1.2;
        ctx.fillStyle = 'rgba(8, 10, 14, 0.85)';
        ctx.beginPath();
        ctx.roundRect(c - w / 2, c - fs * 0.95, w, fs * 1.9, fs * 0.4);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, c, c);
      }
    }
  }

  function drawPointer(c, R) {
    const tipY = c - R + R * 0.09;
    const half = R * 0.065;
    const baseY = c - R - R * 0.035;
    ctx.save();
    ctx.translate(c, c - R + R * 0.02);
    ctx.rotate(pointerTilt);
    ctx.translate(-c, -(c - R + R * 0.02));
    ctx.beginPath();
    ctx.moveTo(c - half, baseY);
    ctx.lineTo(c + half, baseY);
    ctx.lineTo(c, tipY);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = Math.max(2, R * 0.012);
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0b0e13';
    ctx.stroke();
    ctx.restore();
  }

  // Width animation for slices that join or leave.
  function tick(now) {
    rafId = null;
    const dt = Math.min(64, now - (lastTick || now));
    lastTick = now;
    const k = 1 - Math.exp(-dt / 110);
    let moving = false;
    for (const s of slices) {
      if (s.weight === s.target) continue;
      s.weight += (s.target - s.weight) * k;
      if (Math.abs(s.target - s.weight) < 0.004) s.weight = s.target;
      else moving = true;
    }
    slices = slices.filter((s) => !(s.target === 0 && s.weight === 0));
    dirty = true;
    render();
    if (moving) schedule();
    else lastTick = 0;
  }
  const schedule = () => {
    if (rafId === null) rafId = canvas.ownerDocument.defaultView.requestAnimationFrame(tick);
  };

  /** Snap every slice to its final width right now (before a spin, whose geometry assumes equal slices). */
  function settle() {
    for (const s of slices) s.weight = s.target;
    slices = slices.filter((s) => s.target > 0);
    dirty = true;
  }

  return {
    resize,
    render,
    settle,
    isSettled: () => slices.every((s) => s.weight === s.target),

    /** Replace the slices. Slices that disappear shrink away; new ones grow in. */
    setSlices(next, { animate = true } = {}) {
      const prev = new Map(slices.map((s) => [s.id, s]));
      const nextIds = new Set(next.map((s) => s.id));
      const merged = [];
      const pushed = new Set();
      const prevOrder = slices.map((s) => s.id);
      for (const n of next) {
        const at = prevOrder.indexOf(n.id);
        if (at >= 0) {
          // Keep slices that are leaving where they were, between their old neighbours.
          for (let j = 0; j < at; j++) {
            const id = prevOrder[j];
            if (!nextIds.has(id) && !pushed.has(id)) {
              const gone = prev.get(id);
              gone.target = 0;
              merged.push(gone);
              pushed.add(id);
            }
          }
        }
        const old = prev.get(n.id);
        merged.push({
          id: n.id,
          label: n.label,
          color: n.color,
          textColor: n.textColor,
          weight: old ? old.weight : animate && !reducedMotion ? 0 : 1,
          target: 1,
        });
        pushed.add(n.id);
      }
      for (const id of prevOrder) {
        if (!pushed.has(id)) {
          const gone = prev.get(id);
          gone.target = 0;
          merged.push(gone);
        }
      }
      slices = merged;
      if (!animate || reducedMotion) settle();
      dirty = true;
      fitCache.clear();
      render();
      if (!this.isSettled()) schedule();
    },

    setRotation(r) {
      rotation = r;
      render();
    },
    getRotation: () => rotation,
    setPointerTilt(t) {
      pointerTilt = t;
    },
    highlight(id) {
      highlightId = id;
      render();
    },
    setEmptyMessage(text) {
      emptyMessage = text;
      render();
    },

    /** What is on the wheel right now, for tests and the page's data attributes. */
    layout() {
      return {
        size: css,
        count: live().length,
        slices: slices.map((s) => ({ id: s.id, label: s.label, color: s.color, weight: s.weight, target: s.target })),
        labels: labelInfo,
        mode: geometry.plan?.mode ?? 'radial',
        radius: geometry.R,
        center: geometry.c,
      };
    },
    /** The slice under the pointer at the current rotation. */
    underPointer() {
      const idx = sliceAtPointer(rotation, weights());
      return { ...idx, id: slices[idx.index]?.id ?? null };
    },
  };
}
