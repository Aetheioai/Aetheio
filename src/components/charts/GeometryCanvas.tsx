import { useMemo } from 'react';
import {
  dist,
  equalizeBounds,
  niceTicks,
  padBounds,
  polygonArea,
  tickLabel,
  type Pt,
} from '../../utils/geometry';
import { ChartError, paletteAt, AXIS, GRID, TEXT, TEXT_STRONG } from './shared';

// ── Config surface (what the model emits) ───────────────────────────────────

export type GeometryObjectDef =
  | { kind: 'point'; x: number; y: number; label?: string; color?: string }
  | { kind: 'segment'; x1: number; y1: number; x2: number; y2: number; label?: string; color?: string; dashed?: boolean; arrow?: boolean }
  | { kind: 'circle'; cx: number; cy: number; r: number; label?: string; color?: string; dashed?: boolean; filled?: boolean }
  | { kind: 'polygon'; points: Array<Pt | [number, number]>; label?: string; color?: string; dashed?: boolean; filled?: boolean }
  | { kind: 'angle'; vertex: Pt | [number, number]; a: Pt | [number, number]; b: Pt | [number, number]; label?: string; color?: string }
  | { kind: 'label'; x: number; y: number; text: string; color?: string };

export interface GeometryConfig {
  type: 'geometry';
  title?: string;
  height?: number;
  objects: GeometryObjectDef[];
  showMeasurements?: boolean;
  showAngles?: boolean;
  showGrid?: boolean;
  showAxes?: boolean;
}

const GEOMETRY_KINDS = ['point', 'segment', 'circle', 'polygon', 'angle', 'label'];
const MAX_OBJECTS = 24;
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Accepts `{x, y}` objects or `[x, y]` tuples; null unless both are finite. */
function toPt(p: unknown): Pt | null {
  if (Array.isArray(p) && p.length >= 2) {
    const x = Number(p[0]);
    const y = Number(p[1]);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  if (p && typeof p === 'object') {
    const x = Number((p as Pt).x);
    const y = Number((p as Pt).y);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  return null;
}

export function validateGeometryObjects(objects: unknown): string | null {
  if (!Array.isArray(objects) || objects.length === 0) {
    return 'geometry needs a non-empty "objects" array';
  }
  if (objects.length > MAX_OBJECTS) return `geometry supports at most ${MAX_OBJECTS} objects`;
  for (let i = 0; i < objects.length; i++) {
    const o = objects[i] as Record<string, unknown> | null;
    const where = `objects[${i}]`;
    if (!o || typeof o !== 'object' || Array.isArray(o)) return `${where} must be an object`;
    const kind = o.kind;
    if (typeof kind !== 'string' || !GEOMETRY_KINDS.includes(kind)) {
      return `${where}: unknown kind "${String(kind)}" (expected ${GEOMETRY_KINDS.join(', ')})`;
    }
    switch (kind) {
      case 'point':
        if (!isFiniteNum(o.x) || !isFiniteNum(o.y)) return `${where}: point needs finite "x" and "y"`;
        break;
      case 'segment':
        if (![o.x1, o.y1, o.x2, o.y2].every(isFiniteNum)) return `${where}: segment needs finite x1, y1, x2, y2`;
        break;
      case 'circle':
        if (!isFiniteNum(o.cx) || !isFiniteNum(o.cy)) return `${where}: circle needs finite "cx" and "cy"`;
        if (!isFiniteNum(o.r) || o.r <= 0) return `${where}: circle needs a positive numeric "r"`;
        break;
      case 'polygon': {
        if (!Array.isArray(o.points) || o.points.length < 3) return `${where}: polygon needs at least 3 "points"`;
        if (o.points.some((p) => !toPt(p))) return `${where}: every polygon point needs finite coordinates`;
        break;
      }
      case 'angle':
        if (!toPt(o.vertex) || !toPt(o.a) || !toPt(o.b)) return `${where}: angle needs finite "vertex", "a" and "b" points`;
        break;
      case 'label':
        if (typeof o.text !== 'string' || !o.text.trim()) return `${where}: label needs non-empty "text"`;
        if (!isFiniteNum(o.x) || !isFiniteNum(o.y)) return `${where}: label needs finite "x" and "y"`;
        break;
    }
  }
  return null;
}

// ── Normalization ───────────────────────────────────────────────────────────

type NormalizedDef =
  | { kind: 'point'; p: Pt; label?: string; color?: string }
  | { kind: 'segment'; p1: Pt; p2: Pt; label?: string; color?: string; dashed?: boolean; arrow?: boolean }
  | { kind: 'circle'; c: Pt; r: number; label?: string; color?: string; dashed?: boolean; filled?: boolean }
  | { kind: 'polygon'; pts: Pt[]; label?: string; color?: string; dashed?: boolean; filled?: boolean }
  | { kind: 'angle'; v: Pt; a: Pt; b: Pt; label?: string; color?: string }
  | { kind: 'label'; p: Pt; text: string; color?: string };

function normalizeObject(o: GeometryObjectDef): NormalizedDef | null {
  switch (o.kind) {
    case 'point':
      return isFiniteNum(o.x) && isFiniteNum(o.y)
        ? { kind: 'point', p: { x: o.x, y: o.y }, label: o.label, color: o.color }
        : null;
    case 'segment':
      return [o.x1, o.y1, o.x2, o.y2].every(isFiniteNum)
        ? { kind: 'segment', p1: { x: o.x1, y: o.y1 }, p2: { x: o.x2, y: o.y2 }, label: o.label, color: o.color, dashed: o.dashed, arrow: o.arrow }
        : null;
    case 'circle':
      return isFiniteNum(o.cx) && isFiniteNum(o.cy) && isFiniteNum(o.r)
        ? { kind: 'circle', c: { x: o.cx, y: o.cy }, r: o.r, label: o.label, color: o.color, dashed: o.dashed, filled: o.filled }
        : null;
    case 'polygon': {
      const pts = (Array.isArray(o.points) ? o.points : []).map(toPt);
      if (pts.some((p) => p === null)) return null;
      return { kind: 'polygon', pts: pts as Pt[], label: o.label, color: o.color, dashed: o.dashed, filled: o.filled };
    }
    case 'angle': {
      const v = toPt(o.vertex);
      const a = toPt(o.a);
      const b = toPt(o.b);
      return v && a && b ? { kind: 'angle', v, a, b, label: o.label, color: o.color } : null;
    }
    case 'label':
      return isFiniteNum(o.x) && isFiniteNum(o.y) && typeof o.text === 'string' && o.text.trim() !== ''
        ? { kind: 'label', p: { x: o.x, y: o.y }, text: o.text, color: o.color }
        : null;
  }
}

const VW = 640;
const DEFAULT_VH = 360;
const PAD = { top: 16, right: 18, bottom: 30, left: 44 };

const viewHeight = (requested?: number) =>
  Number.isFinite(requested) && requested! >= 160 && requested! <= 900 ? requested! : DEFAULT_VH;

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return '';
  const abs = Math.abs(n);
  if (abs !== 0 && (abs >= 1e5 || abs < 1e-3)) return n.toExponential(1);
  return Number(n.toFixed(2)).toString();
}

interface TextBox {
  cx: number;
  cy: number;
  w: number;
  h: number;
}

const GUTTER = 2;

function textBoxFor(
  text: string,
  fontSize: number,
  x: number,
  y: number,
  anchor: 'start' | 'middle' | 'end' = 'start',
): TextBox {
  const w = Math.max(text.length * fontSize * 0.58, fontSize);
  const h = fontSize * 1.15;
  const cx = anchor === 'start' ? x + w / 2 : anchor === 'end' ? x - w / 2 : x;
  return { cx, cy: y - fontSize * 0.35, w: w + GUTTER, h: h + GUTTER };
}

function boxesOverlap(a: TextBox, b: TextBox): boolean {
  return Math.abs(a.cx - b.cx) * 2 < a.w + b.w && Math.abs(a.cy - b.cy) * 2 < a.h + b.h;
}

function rayAngles(v: Pt, a: Pt, b: Pt): { ta: number; tb: number; delta: number } {
  // SVG screen angles (y grows downward) keep arc paths, interior probes and label offsets consistent.
  const ta = Math.atan2(a.y - v.y, a.x - v.x);
  const tb = Math.atan2(b.y - v.y, b.x - v.x);
  let delta = tb - ta;
  while (delta > Math.PI) delta -= 2 * Math.PI;
  while (delta < -Math.PI) delta += 2 * Math.PI;
  return { ta, tb, delta };
}

// Mirror an arc onto the polygon-interior side when models declare exterior stub points.
function orientArcInside(
  ta: number,
  tb: number,
  delta: number,
  inside: (dir: number) => boolean,
): { ta: number; tb: number; delta: number } {
  if (!Number.isFinite(ta) || !Number.isFinite(tb) || !Number.isFinite(delta) || Math.abs(delta) < 1e-9) {
    return { ta, tb, delta };
  }
  const bis = ta + delta / 2;
  if (inside(bis) || !inside(bis + Math.PI)) return { ta, tb, delta };
  return { ta: ta + Math.PI, tb: tb + Math.PI, delta };
}

function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    const crosses = yi > p.y !== yj > p.y;
    if (crosses && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function arcPath(v: Pt, startAngle: number, endAngle: number, largeArc: 0 | 1, sweep: 0 | 1, radiusPx: number): string {
  const start = { x: v.x + radiusPx * Math.cos(startAngle), y: v.y + radiusPx * Math.sin(startAngle) };
  const end = { x: v.x + radiusPx * Math.cos(endAngle), y: v.y + radiusPx * Math.sin(endAngle) };
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${radiusPx} ${radiusPx} 0 ${largeArc} ${sweep} ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

function rightAnglePath(v: Pt, a1: number, a2: number, q: number): string {
  const p1 = { x: v.x + q * Math.cos(a1), y: v.y + q * Math.sin(a1) };
  const corner = { x: v.x + q * (Math.cos(a1) + Math.cos(a2)), y: v.y + q * (Math.sin(a1) + Math.sin(a2)) };
  const p2 = { x: v.x + q * Math.cos(a2), y: v.y + q * Math.sin(a2) };
  return `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)} L ${corner.x.toFixed(2)} ${corner.y.toFixed(2)} L ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
}

interface LabelItem {
  x: number;
  y: number;
  text: string;
  color: string;
  fontSize: number;
  weight?: number;
  anchor: 'start' | 'middle' | 'end';
}

interface ArcItem {
  d: string;
  color: string;
  title: string;
}

interface Candidate {
  x: number;
  y: number;
  anchor: LabelItem['anchor'];
}

type LabelSpec = Omit<LabelItem, 'x' | 'y' | 'anchor'>;

// ── Drawing ─────────────────────────────────────────────────────────────────

export function GeometryCanvas({ config }: { config: GeometryConfig }) {
  const vh = viewHeight(config.height);
  const scene = useMemo(() => {
    const err = validateGeometryObjects(config.objects);
    if (err) return { error: err };
    const defs = (config.objects as GeometryObjectDef[])
      .map(normalizeObject)
      .filter((d): d is NormalizedDef => d !== null);

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (x: number, y: number) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    };
    for (const d of defs) {
      switch (d.kind) {
        case 'point':
        case 'label':
          grow(d.p.x, d.p.y);
          break;
        case 'segment':
          grow(d.p1.x, d.p1.y); grow(d.p2.x, d.p2.y);
          break;
        case 'circle':
          grow(d.c.x - d.r, d.c.y - d.r); grow(d.c.x + d.r, d.c.y + d.r);
          break;
        case 'polygon':
          for (const p of d.pts) grow(p.x, p.y);
          break;
        case 'angle':
          grow(d.v.x, d.v.y); grow(d.a.x, d.a.y); grow(d.b.x, d.b.y);
          break;
      }
    }
    if (!Number.isFinite(minX)) return { error: 'geometry objects carry no finite coordinates' };

    const plotW = VW - PAD.left - PAD.right;
    const plotH = vh - PAD.top - PAD.bottom;
    const bounds = equalizeBounds(padBounds({ minX, minY, maxX, maxY }, 0.12), plotW, plotH);
    const xOf = (x: number) => PAD.left + ((x - bounds.minX) / (bounds.maxX - bounds.minX)) * plotW;
    const yOf = (y: number) => PAD.top + ((bounds.maxY - y) / (bounds.maxY - bounds.minY)) * plotH;
    return { defs, bounds, unit: plotW / (bounds.maxX - bounds.minX), xOf, yOf };
  }, [config.objects]);

  const layout = useMemo(() => {
    if ('error' in scene) return null;
    const { defs, xOf, yOf } = scene;
    const showM = config.showMeasurements !== false;

    const screenPolys: Pt[][] = defs
      .filter((d): d is Extract<NormalizedDef, { kind: 'polygon' }> => d.kind === 'polygon')
      .map((d) => d.pts.map((p) => ({ x: xOf(p.x), y: yOf(p.y) })));

    let sx = 0, sy = 0, n = 0;
    const acc = (p: Pt) => { sx += p.x; sy += p.y; n += 1; };
    for (const d of defs) {
      if (d.kind === 'point' || d.kind === 'label') acc(d.p);
      else if (d.kind === 'segment') { acc(d.p1); acc(d.p2); }
      else if (d.kind === 'circle') acc(d.c);
      else if (d.kind === 'polygon') for (const p of d.pts) acc(p);
      else if (d.kind === 'angle') { acc(d.v); acc(d.a); acc(d.b); }
    }
    const centroid: Pt = n > 0 ? { x: sx / n, y: sy / n } : { x: VW / 2, y: vh / 2 };

    const polyCentroid = (poly: Pt[]): Pt => ({
      x: poly.reduce((s, p) => s + p.x, 0) / poly.length,
      y: poly.reduce((s, p) => s + p.y, 0) / poly.length,
    });
    /** First polygon with a vertex within 6px (screen) of `p`. */
    const polyAtVertex = (p: Pt): Pt[] | null => {
      for (const poly of screenPolys) {
        for (const q of poly) if (Math.hypot(q.x - p.x, q.y - p.y) < 6) return poly;
      }
      return null;
    };
    const minEdgePx = (poly: Pt[]): number =>
      Math.min(...poly.map((p, i) => {
        const q = poly[(i + 1) % poly.length];
        return Math.hypot(q.x - p.x, q.y - p.y);
      }));

    const occupied: TextBox[] = [];
    const labels: LabelItem[] = [];
    const arcs: ArcItem[] = [];
    const collides = (box: TextBox) => occupied.some((o) => boxesOverlap(o, box));
    const claim = (box: TextBox) => occupied.push(box);

    const placeAt = (item: LabelSpec, c: Candidate): void => {
      labels.push({ ...item, x: c.x, y: c.y, anchor: c.anchor });
      claim(textBoxFor(item.text, item.fontSize, c.x, c.y, c.anchor));
    };
    /** First free candidate wins; false when every candidate collides. */
    const tryPlace = (item: LabelSpec, candidates: Candidate[]): boolean => {
      for (const c of candidates) {
        if (!collides(textBoxFor(item.text, item.fontSize, c.x, c.y, c.anchor))) {
          placeAt(item, c);
          return true;
        }
      }
      return false;
    };

    // ── Pass 1 — fixed semantic annotations: free labels, angle arcs. ──
    defs.forEach((d, i) => {
      const color = ('color' in d && d.color) || paletteAt(i);

      if (d.kind === 'label') {
        // Model-placed text is intent: never moved, never dropped.
        placeAt({ text: d.text, color: d.color || TEXT_STRONG, fontSize: 12 }, { x: xOf(d.p.x), y: yOf(d.p.y), anchor: 'start' });
        return;
      }

      if (d.kind === 'angle') {
        const v = { x: xOf(d.v.x), y: yOf(d.v.y) };
        const poly = polyAtVertex(v);
        let { ta, tb, delta } = rayAngles(v, { x: xOf(d.a.x), y: yOf(d.a.y) }, { x: xOf(d.b.x), y: yOf(d.b.y) });
        // Snap exterior stub rays to the polygon interior (angle preserved).
        if (poly) {
          ({ ta, tb, delta } = orientArcInside(ta, tb, delta, (dir) =>
            pointInPolygon({ x: v.x + 7 * Math.cos(dir), y: v.y + 7 * Math.sin(dir) }, poly)));
        }
        if (!Number.isFinite(delta) || Math.abs(delta) < 1e-3) return;
        // DEFAULT TO THE MINOR ANGLE: models often declare stub points that
        // trace the long way around (e.g. a 297° exterior sweep where the
        // reader expects the ~63° interior angle). rayAngles already normalizes
        // the sweep to (−π, π], so |delta| IS the minor angle — the reflex
        // (360−small) form is only ever emitted by the explicit showAngles
        // polygon pass, never by a declared angle object unless labeled.
        const degrees = (Math.abs(delta) * 180) / Math.PI;
        const bis = ta + delta / 2;
        const r = Math.max(10, Math.min(26, poly ? minEdgePx(poly) * 0.33 : 26));
        const text = d.label ?? (showM ? `${Math.round(degrees)}°` : '');
        if (Math.abs(degrees - 90) < 0.6) {
          arcs.push({ d: rightAnglePath(v, ta, tb, Math.max(8, Math.min(13, r))), color, title: `${text || '90°'} (right angle)` });
        } else {
          arcs.push({ d: arcPath(v, ta, ta + delta, 0, delta > 0 ? 1 : 0, r), color, title: text || `${Math.round(degrees)}°` });
        }
        if (text) {
          // Bias the bisector candidate ring toward the vertex's polygon
          // interior so degree labels don't collide with the arc stub itself
          // or with a vertex letter placed on the outside.
          const interiorDir = poly
            ? Math.atan2(
                polyCentroid(poly).y - v.y,
                polyCentroid(poly).x - v.x,
              )
            : bis;
          const lean = Math.abs(Math.atan2(Math.sin(bis - interiorDir), Math.cos(bis - interiorDir))) > Math.PI / 3
            ? bis
            : interiorDir;
          tryPlace(
            { text, color, fontSize: 10 },
            [
              ...[r + 12, r + 21, r + 5].map((dist2) => ({
                x: v.x + dist2 * Math.cos(bis),
                y: v.y + dist2 * Math.sin(bis) + 3,
                anchor: 'middle' as const,
              })),
              ...[r + 14, r + 24].map((dist2) => ({
                x: v.x + dist2 * Math.cos(lean),
                y: v.y + dist2 * Math.sin(lean) + 3,
                anchor: 'middle' as const,
              })),
            ],
          );
        }
        return;
      }

      if (d.kind === 'polygon' && config.showAngles) {
        const poly = d.pts.map((p) => ({ x: xOf(p.x), y: yOf(p.y) }));
        const r = Math.max(10, Math.min(18, minEdgePx(poly) * 0.33));
        poly.forEach((v, vi) => {
          const prev = poly[(vi - 1 + poly.length) % poly.length];
          const next = poly[(vi + 1) % poly.length];
          const { ta, tb, delta } = rayAngles(v, prev, next);
          if (!Number.isFinite(delta) || Math.abs(delta) < 1e-3) return;
          const small = (Math.abs(delta) * 180) / Math.PI;
          const bisDir = ta + delta / 2;
          const convex = pointInPolygon(
            { x: v.x + (r + 7) * Math.cos(bisDir), y: v.y + (r + 7) * Math.sin(bisDir) },
            poly,
          );
          const placeDeg = (text: string, dir: number) => {
            tryPlace(
              { text, color, fontSize: 10 },
              [r + 12, r + 21, r + 5].map((dist2) => ({
                x: v.x + dist2 * Math.cos(dir),
                y: v.y + dist2 * Math.sin(dir) + 3,
                anchor: 'middle' as const,
              })),
            );
          };
          if (Math.abs(small - 180) < 0.5) return; // collinear vertex: nothing to mark
          if (convex) {
            const text = `${Math.round(small)}°`;
            if (Math.abs(small - 90) < 0.6) {
              arcs.push({ d: rightAnglePath(v, ta, tb, Math.max(8, Math.min(13, r))), color, title: '90° (right angle)' });
            } else {
              arcs.push({ d: arcPath(v, ta, tb, 0, delta > 0 ? 1 : 0, r), color, title: text });
            }
            placeDeg(text, bisDir);
          } else {
            // Reflex vertex: interior angle is the large sweep.
            const text = `${Math.round(360 - small)}°`;
            arcs.push({ d: arcPath(v, ta, tb, 1, delta > 0 ? 0 : 1, r), color, title: text });
            placeDeg(text, bisDir + Math.PI);
          }
        });
      }
    });

    // ── Pass 2 — vertex letters: offset outward from their polygon. ──
    for (const d of defs) {
      if (d.kind !== 'point' || !d.label) continue;
      const p = { x: xOf(d.p.x), y: yOf(d.p.y) };
      const poly = polyAtVertex(p);
      const preferred = poly
        ? Math.atan2(p.y - polyCentroid(poly).y, p.x - polyCentroid(poly).x)
        : -Math.PI / 4;
      const candidates: Candidate[] = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => {
        const dir = preferred + k * Math.PI / 4;
        const ux = Math.cos(dir);
        return {
          x: p.x + ux * 13,
          y: p.y + Math.sin(dir) * 13 + 4,
          anchor: ux > 0.45 ? 'start' as const : ux < -0.45 ? 'end' as const : 'middle' as const,
        };
      });
      const item: LabelSpec = { text: d.label, color: d.color || TEXT_STRONG, fontSize: 12, weight: 600 };
      if (!tryPlace(item, candidates)) placeAt(item, candidates[0]);
    }

    // ── Pass 3 — auto measurements: find free space, drop when crowded. ──
    defs.forEach((d, i) => {
      const color = ('color' in d && d.color) || paletteAt(i);

      if (d.kind === 'segment') {
        const p1 = { x: xOf(d.p1.x), y: yOf(d.p1.y) };
        const p2 = { x: xOf(d.p2.x), y: yOf(d.p2.y) };
        const label = d.label ?? (showM ? fmtNum(dist(d.p1, d.p2)) : '');
        if (!label) return;
        const dl = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
        // Perpendicular side away from the figure centroid…
        let px = -(p2.y - p1.y) / dl;
        let py = (p2.x - p1.x) / dl;
        const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
        if ((mid.x - centroid.x) * px + (mid.y - centroid.y) * py < 0) { px = -px; py = -py; }
        // …then slide along the segment to escape crowded crossings (all
        // diagonals through one point no longer stack at the midpoint), and
        // finally hop FARTHER off the line — dense figures (hexagon diagonals
        // through one center) need the extra perpendicular distance.
        const candidates: Candidate[] = [
          ...[0.5, 0.36, 0.64, 0.24, 0.76, 0.14, 0.86].map((t) => ({
            x: p1.x + (p2.x - p1.x) * t + px * 11,
            y: p1.y + (p2.y - p1.y) * t + py * 11 + 3,
            anchor: 'middle' as const,
          })),
          ...[0.5, 0.38, 0.62].map((t) => ({
            x: p1.x + (p2.x - p1.x) * t + px * 22,
            y: p1.y + (p2.y - p1.y) * t + py * 22 + 3,
            anchor: 'middle' as const,
          })),
        ];
        if (!tryPlace({ text: label, color, fontSize: 10.5 }, candidates) && d.label) {
          placeAt({ text: label, color, fontSize: 10.5 }, candidates[0]);
        }
        return;
      }

      if (d.kind === 'circle') {
        const label = d.label ?? (showM ? `r = ${fmtNum(d.r)}` : '');
        if (!label) return;
        const c = { x: xOf(d.c.x), y: yOf(d.c.y) };
        const rPx = d.r * scene.unit;
        // Radius label rides a spoke near the rim instead of dead-center.
        const candidates: Candidate[] = [-Math.PI / 4, -3 * Math.PI / 4, 3 * Math.PI / 4, Math.PI / 4, -Math.PI / 2, Math.PI / 2].map((dir) => ({
          x: c.x + rPx * 0.72 * Math.cos(dir),
          y: c.y + rPx * 0.72 * Math.sin(dir) + 3,
          anchor: 'middle' as const,
        }));
        if (!tryPlace({ text: label, color, fontSize: 10.5 }, candidates) && d.label) {
          placeAt({ text: label, color, fontSize: 10.5 }, candidates[0]);
        }
        return;
      }

      if (d.kind === 'polygon') {
        const label = d.label ?? (showM ? `A = ${fmtNum(polygonArea(d.pts))}` : '');
        if (!label) return;
        const poly = d.pts.map((p) => ({ x: xOf(p.x), y: yOf(p.y) }));
        const cen = polyCentroid(poly);
        const candidates: Candidate[] = [];
        // When the centroid itself is taken (e.g. by a vertex label, an angle
        // arc or another polygon's label), radiate outward in an 8-direction
        // ring at THREE distances before giving up.
        for (const rad of [12, 24, 38]) {
          for (let k = 0; k < 8; k++) {
            const dir = (k * Math.PI) / 4;
            const q = { x: cen.x + rad * Math.cos(dir), y: cen.y + rad * Math.sin(dir) };
            if (pointInPolygon(q, poly)) candidates.push({ x: q.x, y: q.y + 3, anchor: 'middle' as const });
          }
        }
        if (!tryPlace({ text: label, color, fontSize: 10.5 }, candidates) && d.label) {
          placeAt({ text: label, color, fontSize: 10.5 }, candidates[0]);
        }
      }
    });

    return { labels, arcs };
  }, [scene, config.showAngles, config.showMeasurements]);

  if ('error' in scene) return <ChartError message={scene.error} />;

  const { defs, bounds, unit, xOf, yOf } = scene;
  const { labels, arcs } = layout!;
  const plotW = VW - PAD.left - PAD.right;
  const plotH = vh - PAD.top - PAD.bottom;
  const xTicks = niceTicks(bounds.minX, bounds.maxX, 8);
  const yTicks = niceTicks(bounds.minY, bounds.maxY, 6);
  const showGrid = config.showGrid !== false;
  const showAxes = config.showAxes !== false;
  const zeroX = xOf(Math.min(Math.max(0, bounds.minX), bounds.maxX));
  const zeroY = yOf(Math.min(Math.max(0, bounds.minY), bounds.maxY));

  return (
    <svg viewBox={`0 0 ${VW} ${vh}`} width="100%" role="img" aria-label={config.title || 'Geometry figure'} style={{ display: 'block' }}>
      {showGrid && (
        <g>
          {xTicks.map((t) => (
            <line key={`gx${t}`} x1={xOf(t)} x2={xOf(t)} y1={PAD.top} y2={PAD.top + plotH} stroke={GRID} strokeWidth={1} />
          ))}
          {yTicks.map((t) => (
            <line key={`gy${t}`} x1={PAD.left} x2={PAD.left + plotW} y1={yOf(t)} y2={yOf(t)} stroke={GRID} strokeWidth={1} />
          ))}
        </g>
      )}

      {showAxes && (
        <g>
          {/* Axis lines sit at 0 when visible, else clamp to the plot edge. */}
          <line x1={PAD.left} x2={PAD.left + plotW} y1={zeroY} y2={zeroY} stroke={AXIS} />
          <line x1={zeroX} x2={zeroX} y1={PAD.top} y2={PAD.top + plotH} stroke={AXIS} />
          <g fontSize={9.5} fill={TEXT}>
            {xTicks.map((t) => (
              <text key={`tx${t}`} x={xOf(t)} y={PAD.top + plotH + 13} textAnchor="middle">{tickLabel(t)}</text>
            ))}
            {yTicks.map((t) => (
              <text key={`ty${t}`} x={PAD.left - 6} y={yOf(t) + 3} textAnchor="end">{tickLabel(t)}</text>
            ))}
          </g>
        </g>
      )}

      {defs.map((d, i) => {
        const color = ('color' in d && d.color) || paletteAt(i);
        const dash = 'dashed' in d && d.dashed ? '5 4' : undefined;
        switch (d.kind) {
          case 'point':
            return <circle key={i} cx={xOf(d.p.x)} cy={yOf(d.p.y)} r={4} fill={color}><title>{d.label || 'point'}</title></circle>;

          case 'segment': {
            const x1 = xOf(d.p1.x), y1 = yOf(d.p1.y), x2 = xOf(d.p2.x), y2 = yOf(d.p2.y);
            const len = dist(d.p1, d.p2);
            const dl = Math.hypot(x2 - x1, y2 - y1) || 1;
            return (
              <g key={i}>
                <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeWidth={2} strokeDasharray={dash} />
                {d.arrow && (() => {
                  const ux = (x2 - x1) / dl, uy = (y2 - y1) / dl;
                  const left = { x: x2 - 9 * ux + 4.5 * uy, y: y2 - 9 * uy - 4.5 * ux };
                  const right = { x: x2 - 9 * ux - 4.5 * uy, y: y2 - 9 * uy + 4.5 * ux };
                  return <polygon points={`${x2},${y2} ${left.x.toFixed(2)},${left.y.toFixed(2)} ${right.x.toFixed(2)},${right.y.toFixed(2)}`} fill={color} />;
                })()}
                <title>{`length ${len}`}</title>
              </g>
            );
          }

          case 'circle': {
            const rPx = d.r * unit;
            return (
              <circle
                key={i}
                cx={xOf(d.c.x)} cy={yOf(d.c.y)} r={rPx}
                fill={d.filled ? color : 'none'} fillOpacity={0.1}
                stroke={color} strokeWidth={2} strokeDasharray={dash}
              >
                <title>{`radius ${d.r}`}</title>
              </circle>
            );
          }

          case 'polygon': {
            const screen = d.pts.map((p) => ({ x: xOf(p.x), y: yOf(p.y) }));
            return (
              <g key={i}>
                <polygon
                  points={screen.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ')}
                  fill={d.filled !== false ? color : 'none'} fillOpacity={0.12}
                  stroke={color} strokeWidth={2} strokeLinejoin="round" strokeDasharray={dash}
                >
                  <title>{`area ${polygonArea(d.pts)}`}</title>
                </polygon>
                {screen.map((p, vi) => <circle key={`v${vi}`} cx={p.x} cy={p.y} r={2.5} fill={color} />)}
              </g>
            );
          }

          case 'angle':
            return <circle key={i} cx={xOf(d.v.x)} cy={yOf(d.v.y)} r={2} fill={color} />;

          case 'label':
            return null;
        }
      })}

      {arcs.map((a, i) => (
        <path key={`arc${i}`} d={a.d} fill="none" stroke={a.color} strokeWidth={1.5} opacity={0.9}>
          <title>{a.title}</title>
        </path>
      ))}

      {labels.map((l, i) => (
        <text
          key={`lb${i}`}
          x={l.x} y={l.y}
          textAnchor={l.anchor}
          fontSize={l.fontSize}
          fontWeight={l.weight}
          fill={l.color}
        >
          {l.text}
        </text>
      ))}
    </svg>
  );
}
