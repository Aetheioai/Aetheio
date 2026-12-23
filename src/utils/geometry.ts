export interface Pt {
  x: number;
  y: number;
}

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function dist(a: Pt, b: Pt): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function shoelaceSignedArea(points: Pt[]): number {
  if (!Array.isArray(points)) return NaN;
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const q = points[(i + 1) % points.length];
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(q.x) || !Number.isFinite(q.y)) return NaN;
    sum += p.x * q.y - q.x * p.y;
  }
  return sum / 2;
}

export function polygonArea(points: Pt[]): number {
  return Math.abs(shoelaceSignedArea(points));
}

/**
 * Expand bounds by `frac` on every side (0.08 = 8%). Zero-span axes get a
 * unit of padding so a single point or horizontal line still renders.
 */
export function padBounds(b: Bounds, frac = 0.08): Bounds {
  let spanX = b.maxX - b.minX;
  let spanY = b.maxY - b.minY;
  if (!(spanX > 0)) spanX = Math.max(Math.abs(b.maxX), 1) * 0.5;
  if (!(spanY > 0)) spanY = Math.max(Math.abs(b.maxY), 1) * 0.5;
  return {
    minX: b.minX - spanX * frac,
    maxX: b.maxX + spanX * frac,
    minY: b.minY - spanY * frac,
    maxY: b.maxY + spanY * frac,
  };
}

/**
 * Stretch bounds (center-preserving) so one data unit is the SAME number of
 * pixels on both axes given the pixel plot size — circles stay circles and
 * right angles stay right. Essential for geometry; also available for
 * function plots via `equalAspect`.
 */
export function equalizeBounds(b: Bounds, plotW: number, plotH: number): Bounds {
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  let spanX = b.maxX - b.minX;
  let spanY = b.maxY - b.minY;
  if (!(spanX > 0)) spanX = Math.max(Math.abs(cx), 1);
  if (!(spanY > 0)) spanY = Math.max(Math.abs(cy), 1);
  const scale = Math.max(spanX / plotW, spanY / plotH);
  const halfW = (scale * plotW) / 2;
  const halfH = (scale * plotH) / 2;
  return {
    minX: cx - halfW,
    maxX: cx + halfW,
    minY: cy - halfH,
    maxY: cy + halfH,
  };
}

/**
 * "Nice" tick values (1/2/5 × 10^k steps) covering [min, max], with ~`target`
 * ticks. Always includes neither endpoint unless it lands on a tick.
 */
export function niceTicks(min: number, max: number, target = 6): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return [];
  const rawStep = (max - min) / Math.max(1, target);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  // Smallest nice value ≥ norm (so ~4.8 rounds UP to 5, never down to 2).
  const nice = norm > 5 ? 10 : norm > 2 ? 5 : norm > 1 ? 2 : 1;
  const step = nice * mag;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) {
    out.push(Number(v.toFixed(10)));
  }
  return out;
}

/** Compact tick label: trims float noise, uses exponential for extremes. */
export function tickLabel(n: number): string {
  if (!Number.isFinite(n)) return '';
  const abs = Math.abs(n);
  if (abs !== 0 && (abs >= 1e5 || abs < 1e-3)) return n.toExponential(1);
  return Number(n.toFixed(6)).toString();
}
