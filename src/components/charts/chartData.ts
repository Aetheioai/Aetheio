import { paletteAt, type ChartSeries, type SliderConfig, type ToggleSeries } from './shared';
import type { GeometryObjectDef } from './GeometryCanvas';

export interface FunctionExpressionDef {
  expr: string;
  color?: string;
  name?: string;
}

export const CHART_TYPES = [
  'line', 'bar', 'pie', 'area', 'scatter', 'radar', 'composed', 'radialBar', 'treemap',
  'funnel', 'gauge', 'function', 'stackedBar', 'percentBar', 'donut', 'histogram',
  'boxplot', 'heatmap', 'candlestick', 'geometry',
] as const;

export type ChartType = (typeof CHART_TYPES)[number];

export interface ChartConfig {
  type: ChartType;
  title?: string;
  data: Record<string, any>[];
  series: ChartSeries[];
  xAxisKey?: string;
  yAxisKey?: string;
  nameKey?: string;
  height?: number;
  max?: number;
  unit?: string;
  expressions?: (string | FunctionExpressionDef)[];
  domain?: { min: number; max: number } | [number, number];
  yRange?: { min: number; max: number } | [number, number];
  sliders?: SliderConfig[];
  showDerivative?: boolean;
  showTangent?: boolean;
  tangentAt?: number;
  samples?: number;
  values?: number[];
  bins?: number;
  objects?: GeometryObjectDef[];
  showMeasurements?: boolean;
  showAngles?: boolean;
  showGrid?: boolean;
  showAxes?: boolean;
}

const CURRENCY_STRIP_RE = /[$€£¥%,]/g;
const CURRENCY_WS_STRIP_RE = /[$€£¥%,\s]/g;

const COMMON_X_KEYS = [
  'quarter', 'month', 'label', 'name', 'date', 'year', 'period',
  'time', 'day', 'week', 'category', 'item', 'x', 'id', 'title',
  'key', 'group', 'metric', 'type', 'stage', 'phase'
];

/**
 * Picks the X axis when the model omits `xAxisKey`: an explicit key first
 * (exact, then case-insensitive), then a well-known name, then the first
 * non-series column that isn't numeric.
 */
export function resolveXAxisKey(config: Partial<ChartConfig>, data: Record<string, any>[]): string {
  const sample = Array.isArray(data) ? data.find((d) => d && typeof d === 'object' && Object.keys(d).length > 0) : null;
  const keys = sample ? Object.keys(sample) : [];
  if (keys.length === 0) return config.xAxisKey || 'name';

  if (config.xAxisKey) {
    const wanted = config.xAxisKey.toLowerCase();
    return keys.find((k) => k === config.xAxisKey)
      || keys.find((k) => k.toLowerCase() === wanted)
      || keys.find((k) => COMMON_X_KEYS.includes(k.toLowerCase()))
      || keys.find((k) => !isSeriesKey(config, k) && typeof sample[k] === 'string' && isNaN(Number(sample[k])))
      || keys.find((k) => !isSeriesKey(config, k))
      || config.xAxisKey;
  }

  return keys.find((k) => COMMON_X_KEYS.includes(k.toLowerCase()))
    || keys.find((k) => !isSeriesKey(config, k) && typeof sample[k] === 'string' && isNaN(Number(sample[k])))
    || keys.find((k) => !isSeriesKey(config, k))
    || keys[0];
}

const isSeriesKey = (config: Partial<ChartConfig>, key: string) =>
  (config.series || []).some((s) => s?.dataKey && s.dataKey.toLowerCase() === key.toLowerCase());

/**
 * Maps declared series onto real columns (exact → case-insensitive → by
 * `name`), colors them, and falls back to inferring numeric columns when the
 * model declared none that match the data.
 */
export function resolveSeries(
  config: Partial<ChartConfig>,
  data: Record<string, any>[],
  resolvedXKey: string
): ChartSeries[] {
  const declared = (Array.isArray(config.series) ? config.series : []).filter((s) => s && typeof s === 'object');
  const sample = Array.isArray(data) ? data.find((d) => d && typeof d === 'object' && Object.keys(d).length > 0) : null;
  const keys = sample ? Object.keys(sample) : [];
  const colorAt = (i: number) => declared[i]?.color || paletteAt(i);

  if (!sample || keys.length === 0) {
    return declared.map((s, i) => ({ dataKey: s.dataKey, name: s.name || s.dataKey, color: colorAt(i) }));
  }

  const resolved: ChartSeries[] = [];
  const push = (dataKey: string, name?: string, i = resolved.length) => {
    resolved.push({ dataKey, name: name || dataKey, color: colorAt(i) });
  };

  for (const s of declared) {
    const byKey = s.dataKey && (s.dataKey in sample
      ? s.dataKey
      : keys.find((k) => k.toLowerCase() === s.dataKey.toLowerCase()));
    if (byKey) {
      push(byKey, s.name);
    } else if (s.name) {
      const byName = keys.find((k) => k.toLowerCase() === s.name.toLowerCase());
      if (byName) push(byName, s.name);
      else if (s.dataKey) push(s.dataKey, s.name);
    } else if (s.dataKey) {
      push(s.dataKey);
    }
  }

  if (resolved.some((s) => s.dataKey in sample)) return resolved;

  // Nothing matched: treat every numeric column as its own series.
  const numeric = keys.filter((k) => {
    if (k.toLowerCase() === resolvedXKey.toLowerCase()) return false;
    const v = sample[k];
    if (typeof v === 'number') return true;
    if (typeof v !== 'string') return false;
    const cleaned = v.replace(CURRENCY_STRIP_RE, '').trim();
    return cleaned !== '' && !isNaN(parseFloat(cleaned));
  });

  return numeric.length > 0
    ? numeric.map((key, i) => ({
        dataKey: key,
        name: declared[i]?.name || key.charAt(0).toUpperCase() + key.slice(1),
        color: colorAt(i),
      }))
    : resolved;
}

/** Coerces every series column to a finite number and stringifies the X axis. */
export function sanitizeChartData(
  data: Record<string, any>[],
  resolvedXKey: string,
  resolvedSeries: ChartSeries[]
): Record<string, any>[] {
  if (!Array.isArray(data)) return [];

  return data.map((d, index) => {
    const item = { ...d };
    const rawX = item[resolvedXKey];
    item[resolvedXKey] = rawX === undefined || rawX === null || rawX === '' ? `Item ${index + 1}` : String(rawX);

    for (const s of resolvedSeries) {
      const raw = item[s.dataKey];
      if (typeof raw === 'number') item[s.dataKey] = isFinite(raw) ? raw : 0;
      else if (typeof raw === 'string') {
        const parsed = parseFloat(raw.replace(CURRENCY_STRIP_RE, '').trim());
        item[s.dataKey] = isNaN(parsed) ? 0 : parsed;
      } else if (raw === undefined || raw === null) item[s.dataKey] = 0;
      else item[s.dataKey] = Number.isNaN(Number(raw)) ? 0 : Number(raw);
    }
    return item;
  });
}

export interface LegendControl { hidden: Set<string>; toggle: ToggleSeries }

export function coerceNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const cleaned = v.replace(CURRENCY_WS_STRIP_RE, '').trim();
    if (cleaned === '' || cleaned === '-') return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function pivotLongFormatData(
  data: Record<string, any>[],
  xKey: string,
): { data: Record<string, any>[]; series: ChartSeries[] } | null {
  if (!Array.isArray(data) || data.length < 4) return null;
  const sample = data.find((d) => d && typeof d === 'object') || {};
  const keys = Object.keys(sample).filter((k) => k !== xKey);

  // Find a string dimension key with 2–10 distinct values whose rows repeat
  // across the x-axis (i.e. category cycles, not unique labels).
  for (const k of keys) {
    const values = data.map((d) => d?.[k]);
    if (!values.every((v) => typeof v === 'string' && v !== '')) continue;
    const distinct = Array.from(new Set(values));
    if (distinct.length < 2 || distinct.length > 10 || distinct.length >= data.length) continue;

    // Group rows by x; every group must cover ALL distinct category values.
    const byX = new Map<string, Record<string, any>[]>()
    for (const d of data) {
      const xv = String(d?.[xKey] ?? '');
      const bucket = byX.get(xv) ?? [];
      bucket.push(d);
      byX.set(xv, bucket);
    }
    if (byX.size < 2) continue;
    const complete = Array.from(byX.values()).every((rows) => rows.length === distinct.length);
    if (!complete) continue;

    // The remaining numeric key is the value field (must exist for every row).
    const valueKeys = keys.filter((kk) => kk !== k && data.every((d) => coerceNumber(d?.[kk]) !== null));
    if (valueKeys.length === 0) continue;
    const valueKey = valueKeys[0];

    const melted = Array.from(byX.entries()).map(([xv, rows]) => {
      const row: Record<string, any> = { [xKey]: xv };
      for (const r of rows) row[String(r[k])] = coerceNumber(r[valueKey]) ?? 0;
      return row;
    });
    const series = distinct.map((cat, i) => ({
      dataKey: cat,
      name: cat,
      color: paletteAt(i),
    }));
    return { data: melted, series };
  }
  return null;
}

/**
 * Dual-axis detection for composed charts: when one series' magnitudes are an
 * order of magnitude off the others (e.g. revenue in dollars vs margin in
 * percent), plotting both on one axis buries the small series or absurdly
 * inflates the large one. Returns the series whose scale should ride the
 * right-hand axis, or null when a single axis is fine.
 */
export function detectSecondaryAxis(series: ChartSeries[], data: Record<string, any>[]): ChartSeries | null {
  if (series.length < 2 || data.length === 0) return null;
  const spans = series.map((s) => {
    let min = Infinity, max = -Infinity, finite = 0;
    for (const d of data) {
      const v = coerceNumber(d?.[s.dataKey]);
      if (v === null) continue;
      finite++;
      min = Math.min(min, v); max = Math.max(max, v);
    }
    return { s, span: finite > 0 ? max - min : 0, max: finite > 0 ? max : 0 };
  });
  const valid = spans.filter((x) => x.span >= 0 && Number.isFinite(x.span));
  if (valid.length < 2) return null;
  const sorted = [...valid].sort((a, b) => b.span - a.span);
  const largest = sorted[0];
  const rest = sorted.slice(1);
  // The biggest series dominates by ≥8× and the remaining series are
  // internally consistent (within 8× of each other) → those ride the 2nd axis.
  if (largest.span > 0 && rest.every((r) => r.span > 0 && largest.span / r.span >= 8)) {
    return largest.s;
  }
  return null;
}
