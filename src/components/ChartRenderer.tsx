import React, { memo, useMemo, useContext, useRef } from 'react';
import { isDarkTheme, parseStructuredJson } from '../lib/utils';
import { ResponsiveContainer } from 'recharts';
import { RenderContext } from './RenderContext';
import { GeneratingCard } from './ui/GeneratingCard';
import { AXIS, ChartError, TEXT, TEXT_SECONDARY, TEXT_STRONG, useHiddenSeries, useWheelZoom } from './charts/shared';
import { ChartExportButtons } from './charts/ChartExport';
import { validateGeometryObjects } from './charts/GeometryCanvas';
import {
  CHART_TYPES,
  resolveXAxisKey,
  resolveSeries,
  type ChartConfig,
  type ChartType,
  type LegendControl,
} from './charts/chartData';
import { renderChart } from './charts/rechartsChart';
import { CUSTOM_RENDERERS } from './charts/customChartRenderers';

export type { ChartSeries } from './charts/shared';
export type { ChartType, FunctionExpressionDef } from './charts/chartData';
export {
  resolveXAxisKey,
  resolveSeries,
  sanitizeChartData,
  pivotLongFormatData,
  detectSecondaryAxis,
} from './charts/chartData';

interface ChartRendererProps {
  code: string;
}

type ParseResult = { ok: true; config: ChartConfig } | { ok: false; error: string };

/** Scans for a balanced, string-aware JSON object — the streaming completeness gate. */
function isBalancedJson(trimmed: string): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of trimmed) {
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return depth === 0 && !inString;
}

const hasRows = (arr: unknown): arr is Record<string, any>[] =>
  Array.isArray(arr) && arr.length > 0 && arr.every((row) => !!row && typeof row === 'object' && !Array.isArray(row));

/**
 * True when the chart config is COMPLETE enough to render for real. This gates
 * rendering while streaming: `parseStructuredJson` happily auto-closes a
 * truncated object, so a lenient parse alone would draw a half-chart and then
 * flip back to the skeleton on the next tick.
 */
export function isChartConfigComplete(code: string): boolean {
  const trimmed = (code || '').trim();
  if (!trimmed || !isBalancedJson(trimmed)) return false;

  let parsed: Partial<ChartConfig>;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed.type) return false;

  switch (parsed.type) {
    // Function charts carry expressions instead of data rows.
    case 'function':
      return Array.isArray(parsed.expressions) && parsed.expressions.length > 0 && parsed.expressions.every(
        (e) => typeof e === 'string' ? e.trim().length > 0 : !!e && typeof e.expr === 'string' && e.expr.trim().length > 0,
      );
    // Histogram/boxplot accept raw numbers OR pre-binned/grouped data rows.
    case 'histogram':
    case 'boxplot':
      return (Array.isArray(parsed.values) && parsed.values.length > 0) || hasRows(parsed.data);
    case 'geometry':
      return Array.isArray(parsed.objects) && parsed.objects.length > 0;
    default:
      return hasRows(parsed.data);
  }
}

const firstBadRow = (data: Record<string, any>[], ok: (row: any) => boolean) =>
  data.findIndex((row) => !ok(row));

// Pie/treemap/donut read a single value column, scatter reads x/y columns,
// so none of them require a declared series array.
const SERIES_OPTIONAL: ChartType[] = ['pie', 'donut', 'treemap', 'scatter'];

/** Validates the model-supplied config and resolves its X axis and series. */
function parseChartConfig(code: string): ParseResult {
  try {
    const config = parseStructuredJson(code.trim()) as ChartConfig;
    if (!config.type) return { ok: false, error: 'Missing "type" field' };
    if (!CHART_TYPES.includes(config.type)) {
      return { ok: false, error: `Unknown chart type "${config.type}". Valid: ${CHART_TYPES.join(', ')}` };
    }

    // Function charts trade the data array for expressions; the renderer samples
    // the curves itself and surfaces its own compile errors.
    if (config.type === 'function') {
      return Array.isArray(config.expressions) && config.expressions.length > 0
        ? { ok: true, config }
        : { ok: false, error: 'Function charts need a non-empty "expressions" array, e.g. ["sin(x)"]' };
    }

    // Geometry figures declare objects; the renderer computes all measurements.
    if (config.type === 'geometry') {
      const invalid = validateGeometryObjects(config.objects);
      return invalid ? { ok: false, error: invalid } : { ok: true, config };
    }

    if (config.type === 'histogram' || config.type === 'boxplot') {
      const ok = (Array.isArray(config.values) && config.values.length > 0)
        || (Array.isArray(config.data) && config.data.length > 0);
      return ok ? { ok: true, config } : { ok: false, error: 'Needs a non-empty "values" array (or grouped "data" rows)' };
    }

    if (!Array.isArray(config.data) || config.data.length === 0) {
      return { ok: false, error: 'Missing or empty "data" array' };
    }

    if (config.type === 'candlestick') {
      const bad = firstBadRow(config.data, (r) => !!r && typeof r === 'object'
        && ['open', 'high', 'low', 'close'].every((k) => Number.isFinite(Number(r[k]))));
      if (bad >= 0) return { ok: false, error: `candlestick row ${bad + 1} needs numeric open, high, low and close` };
    }

    if (config.type === 'heatmap') {
      const bad = firstBadRow(config.data, (r) => !!r && typeof r === 'object' && Number.isFinite(Number(r.value)));
      if (bad >= 0) return { ok: false, error: `heatmap row ${bad + 1} needs "x", "y" and a numeric "value"` };
    }

    const xAxisKey = resolveXAxisKey(config, config.data);
    const series = resolveSeries(config, config.data, xAxisKey);
    if (series.length === 0 && !SERIES_OPTIONAL.includes(config.type)) {
      return { ok: false, error: 'Missing or empty "series" array' };
    }
    return { ok: true, config: { ...config, xAxisKey, series } };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Invalid JSON' };
  }
}

/** Page color baked into exported chart files, matched to the app theme. */
const exportBackground = () => (isDarkTheme() ? '#141416' : '#ffffff');

export const ChartRenderer: React.FC<ChartRendererProps> = memo(({ code }) => {
  const { isStreaming } = useContext(RenderContext);

  /*
   * Anti-flicker commit: the first tick whose JSON is complete is frozen, so the
   * stream can keep appending rows behind the scenes while the visible chart
   * stays still. Without it, every partial-parse tick flips skeleton → chart →
   * skeleton.
   */
  const committedCodeRef = useRef<string | null>(null);
  const codeIsComplete = useMemo(() => isChartConfigComplete(code), [code]);
  if (!isStreaming) {
    committedCodeRef.current = null;
  } else if (codeIsComplete && committedCodeRef.current === null) {
    committedCodeRef.current = code;
  }
  const effectiveCode = committedCodeRef.current ?? code;

  // One parse of the committed code drives everything below; the streaming
  // code is never parsed twice through divergent paths.
  const parsed = useMemo(() => parseChartConfig(effectiveCode), [effectiveCode]);

  const [hidden, toggleHidden] = useHiddenSeries();
  const legendCtl = useMemo<LegendControl>(() => ({ hidden, toggle: toggleHidden }), [hidden, toggleHidden]);
  const chartRef = useRef<HTMLDivElement>(null);

  // Scroll-to-zoom for scatter charts, seeded from numeric x extents.
  const scatterSeed = useMemo<[number, number] | null>(() => {
    if (!parsed.ok || parsed.config.type !== 'scatter') return null;
    const { data, xAxisKey } = parsed.config;
    if (!Array.isArray(data) || data.length < 2) return null;
    const xs = data.map((d) => Number(d?.[xAxisKey!]));
    if (!xs.every(Number.isFinite)) return null;
    const min = Math.min(...xs);
    const max = Math.max(...xs);
    return max > min ? [min, max] : null;
  }, [parsed]);
  const zoom = useWheelZoom(scatterSeed ?? [0, 1], scatterSeed !== null);

  // Every hook above runs before these returns: the chart flips from streaming
  // to complete mid-life, and an early return above a hook would break rules.
  if (isStreaming && !codeIsComplete) return <GeneratingCard kind="chart" className="my-6 max-w-none rounded-xl" />;
  if (parsed.ok === false) return <ChartError message={parsed.error} />;

  const config = parsed.config;
  const Custom = CUSTOM_RENDERERS[config.type];
  const isScatter = config.type === 'scatter';
  const body = Custom
    ? Custom(config)
    : (
      <div
        className={`p-3${config.title ? '' : ' pt-2'}`}
        onWheel={isScatter ? zoom.onWheel : undefined}
        onDoubleClick={isScatter ? zoom.onDoubleClick : undefined}
      >
        <ResponsiveContainer width="100%" height={config.height || 320}>
          {renderChart(config, legendCtl, zoom.domain) ?? (
            <div className="flex h-full items-center justify-center text-sm" style={{ color: TEXT }}>
              Unsupported chart type: {config.type}
            </div>
          )}
        </ResponsiveContainer>
      </div>
    );

  return (
    <div
      className="group relative my-6 rounded-xl overflow-hidden"
      style={{ border: `1px solid ${AXIS}`, backgroundColor: 'var(--color-bg-primary, #fff)' }}
      role="figure"
      aria-label={config.title || `${config.type} chart`}
    >
      {config.title && (
        <div className="px-5 pt-4 pb-0 text-sm font-semibold" style={{ color: TEXT_STRONG }}>
          {config.title}
        </div>
      )}

      {/* Export controls mirror the diagram card's. They target the chart body
          specifically, not the card, so the toolbar's own icons can't be
          mistaken for the chart. */}
      <div className="absolute top-2 right-2 z-10 flex items-center gap-1 opacity-90 transition-opacity group-hover:opacity-100">
        <ChartExportButtons targetRef={chartRef} title={config.title} resolveBackground={exportBackground} hideSvg={config.type === 'geometry'} />
      </div>

      <div ref={chartRef}>{body}</div>

      {isScatter && zoom.isZoomed && (
        <div className="flex justify-end px-3 pb-2 -mt-1">
          <button
            type="button"
            onClick={zoom.reset}
            className="rounded-full px-2 py-0.5 text-[10px]"
            style={{ border: `1px solid ${AXIS}`, color: TEXT_SECONDARY }}
          >
            Reset zoom
          </button>
        </div>
      )}
    </div>
  );
});

ChartRenderer.displayName = 'ChartRenderer';
