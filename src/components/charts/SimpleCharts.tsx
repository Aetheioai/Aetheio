import React, { useMemo } from 'react';
import { fiveNumberSummary, validateOhlcRows, type OhlcRow } from '../../utils/chartStats';
import {
  ACCENT, AXIS, ChartError, DOWN_COLOR, GRID, paletteAt, TEXT, UP_COLOR,
} from './shared';

const VW = 640;
const DEFAULT_VH = 340;
const PAD = { top: 14, right: 16, bottom: 40, left: 52 };

const viewHeight = (requested?: number) =>
  Number.isFinite(requested) && requested! >= 160 && requested! <= 900 ? requested! : DEFAULT_VH;

function niceBounds(min: number, max: number): [number, number] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) return [min - 1, max + 1];
  const pad = (max - min) * 0.05;
  return [min - pad, max + pad];
}

function ticksFor(min: number, max: number, n = 4): number[] {
  return Array.from({ length: n + 1 }, (_, i) => min + ((max - min) * i) / n);
}

function fmtTick(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e6 || (abs > 0 && abs < 1e-3)) return n.toExponential(1);
  return Number(n.toFixed(2)).toString();
}

function Frame({
  vh,
  label,
  yTicks,
  yOf,
  children,
}: {
  vh: number;
  label: string;
  yTicks: number[];
  yOf: (v: number) => number;
  children: React.ReactNode;
}) {
  return (
    <svg viewBox={`0 0 ${VW} ${vh}`} width="100%" role="img" aria-label={label} style={{ display: 'block' }}>
      {yTicks.map((t, i) => (
        <g key={i}>
          <line x1={PAD.left} x2={VW - PAD.right} y1={yOf(t)} y2={yOf(t)} stroke={GRID} strokeWidth={1} />
          <text x={PAD.left - 8} y={yOf(t) + 3} textAnchor="end" fontSize={10} fill={TEXT}>{fmtTick(t)}</text>
        </g>
      ))}
      <line x1={PAD.left} x2={VW - PAD.right} y1={vh - PAD.bottom} y2={vh - PAD.bottom} stroke={AXIS} />
      {children}
    </svg>
  );
}

export interface HeatmapConfig {
  type: 'heatmap';
  title?: string;
  data: Array<Record<string, unknown>>;
  height?: number;
}

export function HeatmapChart({ config }: { config: HeatmapConfig }) {
  const grid = useMemo(() => {
    const rows = Array.isArray(config.data) ? config.data : [];
    const xs: string[] = [];
    const ys: string[] = [];
    const cells: Array<{ x: number; y: number; value: number }> = [];
    let vMin = Infinity, vMax = -Infinity;
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      const xv = String(r.x ?? r.col ?? '');
      const yv = String(r.y ?? r.row ?? '');
      const n = Number(r.value);
      if (!xv || !yv || !Number.isFinite(n)) continue;
      if (!xs.includes(xv)) xs.push(xv);
      if (!ys.includes(yv)) ys.push(yv);
      cells.push({ x: xs.indexOf(xv), y: ys.indexOf(yv), value: n });
      vMin = Math.min(vMin, n);
      vMax = Math.max(vMax, n);
    }
    if (cells.length === 0) return null;
    if (vMin === vMax) { vMin -= 1; vMax += 1; }
    return { xs, ys, cells, vMin, vMax };
  }, [config.data]);

  if (!grid) return <ChartError message='heatmap rows need "x", "y" and numeric "value" fields' />;

  const { xs, ys, cells, vMin, vMax } = grid;
  const vh = viewHeight(config.height);
  const plotW = VW - PAD.left - PAD.right - 34; // right margin for the legend bar
  const plotH = vh - PAD.top - PAD.bottom;
  const cw = plotW / xs.length;
  const ch = plotH / ys.length;
  const showEveryX = Math.ceil(xs.length / 12);
  const showEveryY = Math.ceil(ys.length / 14);

  return (
    <svg viewBox={`0 0 ${VW} ${vh}`} width="100%" role="img" aria-label={config.title || 'Heatmap'} style={{ display: 'block' }}>
      {cells.map((c, i) => {
        const t = (c.value - vMin) / (vMax - vMin);
        return (
          <rect
            key={i}
            x={PAD.left + c.x * cw}
            y={PAD.top + c.y * ch}
            width={Math.max(cw - 1.5, 1)}
            height={Math.max(ch - 1.5, 1)}
            rx={3}
            fill={ACCENT}
            fillOpacity={0.12 + 0.85 * t}
          >
            <title>{`${xs[c.x]} × ${ys[c.y]}: ${Number(c.value.toFixed(4))}`}</title>
          </rect>
        );
      })}
      {xs.map((x, i) => i % showEveryX === 0 && (
        <text key={`x${i}`} x={PAD.left + i * cw + cw / 2} y={vh - PAD.bottom + 16} textAnchor="middle" fontSize={10} fill={TEXT}>
          {x.length > 9 ? `${x.slice(0, 8)}…` : x}
        </text>
      ))}
      {ys.map((y, i) => i % showEveryY === 0 && (
        <text key={`y${i}`} x={PAD.left - 8} y={PAD.top + i * ch + ch / 2 + 3} textAnchor="end" fontSize={10} fill={TEXT}>
          {y.length > 12 ? `${y.slice(0, 11)}…` : y}
        </text>
      ))}
      <defs>
        <linearGradient id="hm-legend" x1="0" y1="1" x2="0" y2="0">
          <stop offset="0%" stopColor={ACCENT} stopOpacity={0.12} />
          <stop offset="100%" stopColor={ACCENT} stopOpacity={0.97} />
        </linearGradient>
      </defs>
      <rect x={VW - 26} y={PAD.top} width={10} height={plotH} rx={3} fill="url(#hm-legend)" stroke={AXIS} strokeWidth={0.5} />
      <text x={VW - 12} y={PAD.top + 8} fontSize={9} fill={TEXT}>{fmtTick(vMax)}</text>
      <text x={VW - 12} y={PAD.top + plotH} fontSize={9} fill={TEXT}>{fmtTick(vMin)}</text>
    </svg>
  );
}

export interface BoxPlotConfig {
  type: 'boxplot';
  title?: string;
  data: Array<{ label?: string; name?: string; values?: unknown }>;
  values?: unknown;
  height?: number;
}

const MAX_OUTLIERS = 30;

export function BoxPlotChart({ config }: { config: BoxPlotConfig }) {
  const groups = useMemo(() => {
    const raw = Array.isArray(config.data) && config.data.length > 0
      ? config.data
      : (config.values !== undefined ? [{ label: 'Data', values: config.values }] : []);
    const out: Array<{ label: string; s: NonNullable<ReturnType<typeof fiveNumberSummary>> }> = [];
    for (const g of raw) {
      if (!g || typeof g !== 'object') continue;
      const values = (Array.isArray(g.values) ? g.values : []).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const s = fiveNumberSummary(values);
      if (s) out.push({ label: String(g.label ?? g.name ?? `Group ${out.length + 1}`), s });
    }
    return out.slice(0, 12);
  }, [config.data, config.values]);

  if (groups.length === 0) {
    return <ChartError message={'boxplot needs "data": [{"label": "A", "values": […numbers…]}]'} />;
  }

  let lo = Infinity, hi = -Infinity;
  for (const g of groups) {
    lo = Math.min(lo, g.s.whiskerLow, ...g.s.outliers.slice(0, MAX_OUTLIERS));
    hi = Math.max(hi, g.s.whiskerHigh, ...g.s.outliers.slice(0, MAX_OUTLIERS));
  }
  const [yMin, yMax] = niceBounds(lo, hi);
  const vh = viewHeight(config.height);
  const plotW = VW - PAD.left - PAD.right;
  const plotH = vh - PAD.top - PAD.bottom;
  const yOf = (v: number) => PAD.top + ((yMax - v) / (yMax - yMin)) * plotH;
  const slot = plotW / groups.length;
  const bw = Math.min(slot * 0.5, 64);

  return (
    <Frame vh={vh} label={config.title || 'Box plot'} yTicks={ticksFor(yMin, yMax)} yOf={yOf}>
      {groups.map((g, i) => {
        const cx = PAD.left + slot * i + slot / 2;
        const { q1, median, q3, whiskerLow, whiskerHigh, outliers } = g.s;
        const color = paletteAt(i);
        const cap = bw * 0.3;
        return (
          <g key={i}>
            <line x1={cx} x2={cx} y1={yOf(whiskerLow)} y2={yOf(q1)} stroke={color} strokeWidth={1.5} />
            <line x1={cx} x2={cx} y1={yOf(q3)} y2={yOf(whiskerHigh)} stroke={color} strokeWidth={1.5} />
            <line x1={cx - cap} x2={cx + cap} y1={yOf(whiskerLow)} y2={yOf(whiskerLow)} stroke={color} strokeWidth={1.5} />
            <line x1={cx - cap} x2={cx + cap} y1={yOf(whiskerHigh)} y2={yOf(whiskerHigh)} stroke={color} strokeWidth={1.5} />
            <rect
              x={cx - bw / 2} y={yOf(q3)} width={bw} height={Math.max(yOf(q1) - yOf(q3), 2)}
              fill={color} fillOpacity={0.25} stroke={color} strokeWidth={1.5} rx={3}
            />
            <line x1={cx - bw / 2} x2={cx + bw / 2} y1={yOf(median)} y2={yOf(median)} stroke={color} strokeWidth={2.5} />
            {outliers.slice(0, MAX_OUTLIERS).map((v, oi) => (
              <circle key={oi} cx={cx} cy={yOf(v)} r={2.5} fill={color} fillOpacity={0.7}>
                <title>{`${g.label} outlier: ${v}`}</title>
              </circle>
            ))}
            <rect x={cx - bw / 2} y={yOf(whiskerHigh)} width={bw} height={yOf(whiskerLow) - yOf(whiskerHigh)} fill="transparent">
              <title>{`${g.label}\nmax: ${fmtTick(g.s.max)}\nQ3: ${fmtTick(q3)}\nmedian: ${fmtTick(median)}\nQ1: ${fmtTick(q1)}\nmin: ${fmtTick(g.s.min)}${outliers.length ? `\n${outliers.length} outlier(s)` : ''}`}</title>
            </rect>
            <text x={cx} y={vh - PAD.bottom + 16} textAnchor="middle" fontSize={10} fill={TEXT}>
              {g.label.length > 10 ? `${g.label.slice(0, 9)}…` : g.label}
            </text>
          </g>
        );
      })}
    </Frame>
  );
}

export interface CandlestickConfig {
  type: 'candlestick';
  title?: string;
  data: unknown;
  height?: number;
}

const MAX_CANDLES = 120;

export function CandlestickChart({ config }: { config: CandlestickConfig }) {
  const { rows, error } = useMemo<{ rows: Array<OhlcRow> | null; error: string | null }>(() => {
    try {
      return { rows: validateOhlcRows(config.data).slice(0, MAX_CANDLES), error: null };
    } catch (e) {
      return { rows: null, error: e instanceof Error ? e.message : 'candlestick needs OHLC rows' };
    }
  }, [config.data]);

  if (!rows) {
    return <ChartError message={error ?? 'candlestick needs OHLC rows'} />;
  }

  let lo = Infinity, hi = -Infinity;
  for (const r of rows) { lo = Math.min(lo, r.low); hi = Math.max(hi, r.high); }
  const [yMin, yMax] = niceBounds(lo, hi);
  const vh = viewHeight(config.height);
  const plotW = VW - PAD.left - PAD.right;
  const plotH = vh - PAD.top - PAD.bottom;
  const yOf = (v: number) => PAD.top + ((yMax - v) / (yMax - yMin)) * plotH;
  const slot = plotW / rows.length;
  const bodyW = Math.max(Math.min(slot * 0.6, 34), 2);
  const showEvery = Math.ceil(rows.length / 9);

  return (
    <Frame vh={vh} label={config.title || 'Candlestick chart'} yTicks={ticksFor(yMin, yMax)} yOf={yOf}>
      {rows.map((r, i) => {
        const cx = PAD.left + slot * i + slot / 2;
        const up = r.close >= r.open;
        const color = up ? UP_COLOR : DOWN_COLOR;
        return (
          <g key={i}>
            <line x1={cx} x2={cx} y1={yOf(r.high)} y2={yOf(r.low)} stroke={color} strokeWidth={1} />
            <rect
              x={cx - bodyW / 2}
              y={yOf(Math.max(r.open, r.close))}
              width={bodyW}
              height={Math.max(Math.abs(yOf(r.open) - yOf(r.close)), 1.5)}
              fill={up ? 'transparent' : color}
              stroke={color}
              strokeWidth={1.2}
            >
              <title>{`${r.label}\nopen: ${fmtTick(r.open)}\nhigh: ${fmtTick(r.high)}\nlow: ${fmtTick(r.low)}\nclose: ${fmtTick(r.close)}`}</title>
            </rect>
            {i % showEvery === 0 && (
              <text x={cx} y={vh - PAD.bottom + 16} textAnchor="middle" fontSize={10} fill={TEXT}>
                {r.label.length > 8 ? `${r.label.slice(0, 7)}…` : r.label}
              </text>
            )}
          </g>
        );
      })}
    </Frame>
  );
}
