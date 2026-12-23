import React, { useCallback, useState } from 'react';

const CHART_COLORS = [
  '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6',
  '#ec4899', '#06b6d4', '#f97316', '#14b8a6', '#6366f1',
];

export const ACCENT = CHART_COLORS[0];

export const UP_COLOR = '#10b981';
export const DOWN_COLOR = '#ef4444';
export const DERIVATIVE_COLOR = '#94a3b8';
export const TANGENT_COLOR = '#f43f5e';

export const TEXT = 'var(--color-text-tertiary, #999)';
export const TEXT_STRONG = 'var(--color-text-primary, #1a1a1a)';
export const TEXT_SECONDARY = 'var(--color-text-secondary, #666)';
export const GRID = 'var(--color-border-subtle, #f3f4f6)';
export const AXIS = 'var(--color-border, #e5e7eb)';

export interface ChartSeries {
  dataKey: string;
  name?: string;
  color?: string;
}

export const paletteAt = (i: number): string => CHART_COLORS[i % CHART_COLORS.length];

export const seriesColor = (series: Partial<ChartSeries> | undefined, i: number): string =>
  series?.color || paletteAt(i);

export interface SliderConfig {
  name: string;
  min: number;
  max: number;
  step?: number;
  value?: number;
}

export type ToggleSeries = (dataKey: string) => void;

export function useHiddenSeries(): [Set<string>, ToggleSeries] {
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const toggle = useCallback<ToggleSeries>((dataKey) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(dataKey)) next.delete(dataKey); else next.add(dataKey);
      return next;
    });
  }, []);
  return [hidden, toggle];
}

interface LegendEntry {
  value?: string;
  dataKey?: string | number;
  color?: string;
  inactive?: boolean;
}

export function InteractiveLegend({
  payload = [],
  hidden,
  onToggle,
}: {
  payload?: LegendEntry[];
  hidden: Set<string>;
  onToggle: ToggleSeries;
}) {
  return (
    <div className="flex flex-wrap justify-center gap-x-5 gap-y-1.5 mt-3 text-xs select-none" style={{ color: TEXT_SECONDARY }}>
      {payload?.map((entry, i) => {
        const key = String(entry.dataKey ?? entry.value ?? i);
        const isHidden = hidden.has(key);
        return (
          <button
            key={key}
            type="button"
            aria-pressed={!isHidden}
            title={isHidden ? `Show ${entry.value}` : `Hide ${entry.value}`}
            onClick={() => onToggle(key)}
            className="flex items-center gap-1.5 cursor-pointer transition-opacity duration-150"
            style={{ opacity: isHidden ? 0.35 : 1 }}
          >
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0"
              style={{ backgroundColor: entry.color, opacity: isHidden ? 0.4 : 1 }}
            />
            <span style={isHidden ? { textDecoration: 'line-through' } : undefined}>{entry.value}</span>
          </button>
        );
      })}
    </div>
  );
}

export function ChartError({ message, title = 'Chart render error' }: { message: string; title?: string }) {
  return (
    <div
      className="rounded-lg px-4 py-3 m-2 text-sm"
      style={{
        border: `1px solid ${AXIS}`,
        backgroundColor: 'var(--color-bg-secondary, #f4f6f8)',
        color: TEXT_SECONDARY,
      }}
    >
      <div className="font-semibold mb-0.5">{title}</div>
      <div className="font-mono text-xs" style={{ opacity: 0.7 }}>{message}</div>
    </div>
  );
}

interface ZoomControl {
  domain: [number, number] | null;
  isZoomed: boolean;
  onWheel: (e: React.WheelEvent) => void;
  onDoubleClick: () => void;
  reset: () => void;
  zoomBy: (factor: number, center?: number) => void;
}

const ZOOM_STEP = 1.12;

export function useWheelZoom(seed: [number, number], enabled = true): ZoomControl {
  const [domain, setDomain] = useState<[number, number] | null>(null);
  const [seedMin, seedMax] = seed;
  const seedSpan = Math.abs(seedMax - seedMin) || 1;

  const zoomBy = useCallback((factor: number, center?: number) => {
    if (!enabled) return;
    setDomain((prev) => {
      const [a, b] = prev ?? [seedMin, seedMax];
      const c = center !== undefined && Number.isFinite(center) ? center : (a + b) / 2;
      // Zoom-in floor: 1e-6 of the seed span; zoom-out ceiling: 64× the seed span.
      const width = Math.min(Math.max(Math.abs(b - a) * factor, seedSpan * 1e-6), seedSpan * 64 + 1e4);
      return [c - width / 2, c + width / 2];
    });
  }, [enabled, seedMin, seedMax, seedSpan]);

  const onWheel = useCallback((e: React.WheelEvent) => {
    if (!enabled) return;
    // Trackpad pinch emits ctrlKey wheel events; treat both as zoom.
    const delta = e.deltaY !== 0 ? e.deltaY : -e.deltaX;
    if (delta === 0) return;
    zoomBy(delta > 0 ? ZOOM_STEP : 1 / ZOOM_STEP);
  }, [enabled, zoomBy]);

  const reset = useCallback(() => setDomain(null), []);
  const onDoubleClick = useCallback(() => reset(), [reset]);

  return { domain, isZoomed: domain !== null, onWheel, onDoubleClick, reset, zoomBy };
}
