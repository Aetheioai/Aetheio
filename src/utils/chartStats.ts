/**
 * chartStats.ts — Numeric preparations for Aetheio's newer chart types.
 *
 * The model describes data loosely (raw values, OHLC rows); these helpers do
 * the deterministic math client-side so the renderer only ever sees clean,
 * well-shaped series. All functions are pure and total (no throws for empty
 * input where a sane empty result exists).
 */

// ── Histogram ───────────────────────────────────────────────────────────────

interface HistogramBin {
  from: number;
  to: number;
  count: number;
  label: string;
}

interface HistogramResult {
  bins: HistogramBin[];
  min: number;
  max: number;
  binWidth: number;
  dropped: number;
}

function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const abs = Math.abs(n);
  const digits = abs >= 100 ? 0 : abs >= 1 ? 1 : 2;
  return Number(n.toFixed(digits)).toString();
}

export function computeHistogram(values: number[], binCount?: number): HistogramResult {
  const clean = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const dropped = (Array.isArray(values) ? values.length : 0) - clean.length;
  if (clean.length === 0) return { bins: [], min: 0, max: 0, binWidth: 1, dropped };

  let min = clean[0];
  let max = clean[0];
  for (let i = 1; i < clean.length; i++) {
    if (clean[i] < min) min = clean[i];
    if (clean[i] > max) max = clean[i];
  }

  let k = typeof binCount === 'number' && Number.isFinite(binCount) ? Math.floor(binCount) : 0;
  if (k <= 0) {
    // Freedman–Diaconis, falling back to square-root rule.
    const sorted = [...clean].sort((a, b) => a - b);
    const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
    const width = iqr > 0 ? (2 * iqr) / Math.cbrt(clean.length) : 0;
    k = width > 0
      ? Math.ceil((max - min) / width)
      : Math.ceil(Math.sqrt(clean.length));
    k = Math.min(Math.max(k, 1), 30);
  }

  if (max === min) {
    return {
      bins: [{ from: min, to: max, count: clean.length, label: formatNumber(min) }],
      min, max, binWidth: 1, dropped,
    };
  }

  const binWidth = (max - min) / k;
  const bins: HistogramBin[] = [];
  for (let i = 0; i < k; i++) {
    const from = min + i * binWidth;
    const to = from + binWidth;
    bins.push({ from, to, count: 0, label: `${formatNumber(from)}–${formatNumber(to)}` });
  }
  for (const v of clean) {
    let idx = Math.floor((v - min) / binWidth);
    if (idx >= k) idx = k - 1;
    if (idx < 0) idx = 0;
    bins[idx].count++;
  }
  return { bins, min, max, binWidth, dropped };
}

interface FiveNumberSummary {
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  iqr: number;
  whiskerLow: number;
  whiskerHigh: number;
  outliers: number[];
}

/** Linear-interpolation quantiles (R type 7). */
function quantile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function fiveNumberSummary(values: number[]): FiveNumberSummary | null {
  const clean = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (clean.length === 0) return null;
  const sorted = [...clean].sort((a, b) => a - b);
  const q1 = quantile(sorted, 0.25);
  const median = quantile(sorted, 0.5);
  const q3 = quantile(sorted, 0.75);
  const iqr = q3 - q1;
  const loFence = q1 - 1.5 * iqr;
  const hiFence = q3 + 1.5 * iqr;
  const outliers: number[] = [];
  let whiskerLow = Infinity;
  let whiskerHigh = -Infinity;
  for (const v of sorted) {
    if (v < loFence || v > hiFence) {
      outliers.push(v);
    } else {
      if (v < whiskerLow) whiskerLow = v;
      if (v > whiskerHigh) whiskerHigh = v;
    }
  }
  if (whiskerLow === Infinity) {
    // Fence-crossing boxplots with everything outside fall back to extremes so the glyph never collapses.
    whiskerLow = sorted[0];
    whiskerHigh = sorted[sorted.length - 1];
  }
  return {
    min: sorted[0],
    q1, median, q3, max: sorted[sorted.length - 1],
    iqr,
    whiskerLow, whiskerHigh,
    outliers,
  };
}

export interface OhlcRow {
  label: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

const CURRENCY_OR_COMMA_RE = /[$€£¥%,]/g;

function toNumberOrNaN(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string') {
    const n = parseFloat(v.replace(CURRENCY_OR_COMMA_RE, '').trim());
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/**
 * Normalize loose OHLC rows: string numbers accepted, high/low repaired to
 * bracket open/close (models occasionally emit a high that forgets one tail).
 * Throws a descriptive error when a row is unusable so the renderer can show
 * which label is broken instead of silently dropping data.
 */
export function validateOhlcRows(rows: unknown): OhlcRow[] {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('candlestick needs a non-empty "data" array');
  }
  return rows.map((raw, i) => {
    const row = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    const label = String(row.label ?? row.date ?? row.name ?? `Period ${i + 1}`);
    const open = toNumberOrNaN(row.open);
    const high = toNumberOrNaN(row.high);
    const low = toNumberOrNaN(row.low);
    const close = toNumberOrNaN(row.close);
    if ([open, high, low, close].some((n) => !Number.isFinite(n))) {
      throw new Error(`candlestick row ${i + 1} ("${label}") needs numeric open, high, low and close`);
    }
    return {
      label,
      open,
      close,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
    };
  });
}
