import { useCallback, useMemo, useState } from 'react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceDot,
} from 'recharts';
import {
  compileExpression, MathEvalError, sampleFunction, derivativeAt, findRoots, findIntersections,
  percentileFinite,
} from '../../utils/mathEval';
import {
  ACCENT, AXIS, ChartError, DERIVATIVE_COLOR, GRID, InteractiveLegend, paletteAt, TANGENT_COLOR,
  TEXT, TEXT_SECONDARY, useHiddenSeries, useWheelZoom, type SliderConfig,
} from './shared';

interface FunctionExpressionDef {
  expr: string;
  color?: string;
  name?: string;
}

export interface FunctionPlotConfig {
  type: 'function';
  title?: string;
  expressions: (string | FunctionExpressionDef)[];
  domain?: { min: number; max: number } | [number, number];
  yRange?: { min: number; max: number } | [number, number];
  sliders?: SliderConfig[];
  showDerivative?: boolean;
  showTangent?: boolean;
  tangentAt?: number;
  height?: number;
  /** Sample points per curve (default 480). */
  samples?: number;
}

type Sample = { x: number; y: number };

interface CompiledCurve {
  def: FunctionExpressionDef;
  compiled: ReturnType<typeof compileExpression>;
}

const IDENT_RE = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
const MAX_SLIDERS = 4;
const MAX_EXPRESSIONS = 6;
const MAX_MARKERS = 10;
const MAX_SAMPLES = 1500;
const MIN_SAMPLES = 60;
const DEFAULT_SAMPLES = 480;
/** Half-width of the drawn tangent line, as a fraction of the visible window. */
const TANGENT_SPAN = 0.18;
/** A jump beyond 8× the local range is an asymptote, not a steep curve. */
const ASYMPTOTE_FACTOR = 8;

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e5 || (abs > 0 && abs < 1e-3)) return n.toExponential(2);
  return Number(n.toFixed(4)).toString();
}

function FunctionTooltip({ active, payload, label }: any) {
  if (!active || !payload?.length) return null;
  return (
    <div
      className="rounded-lg px-4 py-3 shadow-lg text-sm"
      style={{
        backgroundColor: 'var(--color-bg-elevated, #fff)',
        border: `1px solid ${AXIS}`,
        color: 'var(--color-text-primary, #1a1a1a)',
      }}
    >
      <div className="mb-1 font-medium" style={{ color: TEXT_SECONDARY }}>
        x = {fmt(Number(label))}
      </div>
      {payload.map((entry: any, i: number) => (
        <div key={i} className="font-semibold" style={{ color: entry.color ?? entry.stroke }}>
          {entry.name}: {fmt(Number(entry.value))}
        </div>
      ))}
    </div>
  );
}

function markerShape(props: any, tip: string, filled: boolean) {
  const { cx, cy, color } = props;
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  return (
    <g>
      <circle cx={cx} cy={cy} r={filled ? 4 : 5} fill={filled ? color : 'transparent'} stroke={color} strokeWidth={2} />
      <title>{tip}</title>
    </g>
  );
}

/**
 * Compiles every expression and checks that each free variable is backed by a
 * declared slider. Returns a discriminated result instead of throwing so the
 * caller can show the model's own error message verbatim.
 */
function compileExpressions(config: FunctionPlotConfig):
  | { error: string; curves: null; sliderDefs: null }
  | { error: null; curves: CompiledCurve[]; sliderDefs: SliderConfig[] } {
  const list: FunctionExpressionDef[] = (Array.isArray(config.expressions) ? config.expressions : [])
    .map((e) => (typeof e === 'string' ? { expr: e } : e))
    .filter((e) => e && typeof e.expr === 'string' && e.expr.trim())
    .slice(0, MAX_EXPRESSIONS);

  if (list.length === 0) {
    return { error: 'Add at least one expression, e.g. "expressions": ["sin(x)"]', curves: null, sliderDefs: null };
  }

  const sliderDefs = (Array.isArray(config.sliders) ? config.sliders : [])
    .filter((s) => s && IDENT_RE.test(s.name))
    .slice(0, MAX_SLIDERS);

  try {
    const curves = list.map((def) => ({ def, compiled: compileExpression(def.expr) }));
    const sliderNames = new Set(sliderDefs.map((s) => s.name));
    for (const { def, compiled } of curves) {
      for (const v of compiled.variables) {
        if (v !== 'x' && !sliderNames.has(v)) {
          return {
            error: `Expression "${def.expr}" uses "${v}" — declare it in "sliders": [{"name":"${v}","min":…,"max":…}]`,
            curves: null,
            sliderDefs: null,
          };
        }
      }
    }
    return { error: null, curves, sliderDefs };
  } catch (err) {
    const message = err instanceof MathEvalError
      ? `${err.message}${err.position ? ` (at position ${err.position})` : ''} in "${(err as any).source ?? list[0].expr}"`
      : (err instanceof Error ? err.message : 'Invalid expression');
    return { error: message, curves: null, sliderDefs: null };
  }
}

function readRange(range: unknown, fallback?: [number, number]): [number, number] | undefined {
  if (Array.isArray(range)) {
    const [min, max] = [Number(range[0]), Number(range[1])];
    return Number.isFinite(min) && Number.isFinite(max) ? [min, max] : undefined;
  }
  if (range && typeof range === 'object') {
    const { min, max } = range as { min?: unknown; max?: unknown };
    const lo = Number(min);
    const hi = Number(max);
    return Number.isFinite(lo) && Number.isFinite(hi) ? [lo, hi] : undefined;
  }
  return fallback;
}

function safeEval(curve: CompiledCurve, vars: Record<string, number>, x: number): number {
  try {
    const y = curve.compiled.evaluate({ ...vars, x });
    return Number.isFinite(y) ? y : 0;
  } catch {
    return 0;
  }
}

export function FunctionPlot({ config }: { config: FunctionPlotConfig }) {
  const compiled = useMemo(() => compileExpressions(config), [config.expressions, config.sliders]);
  if (compiled.error) return <ChartError title="Function plot error" message={compiled.error} />;
  return <FunctionPlotCanvas config={config} curves={compiled.curves} sliderDefs={compiled.sliderDefs} />;
}

// Split out so compile-error early return above stays out of hook order.
function FunctionPlotCanvas({
  config,
  curves,
  sliderDefs,
}: {
  config: FunctionPlotConfig;
  curves: CompiledCurve[];
  sliderDefs: SliderConfig[];
}) {
  const chartHeight = config.height || 340;
  const sampleCount = Math.min(Math.max(config.samples || DEFAULT_SAMPLES, MIN_SAMPLES), MAX_SAMPLES);
  const showDerivative = config.showDerivative === true;

  const seedDomain = useMemo<[number, number]>(() => {
    const parsed = readRange(config.domain, [-10, 10])!;
    return parsed[1] > parsed[0] ? parsed : [-10, 10];
  }, [config.domain]);

  const zoom = useWheelZoom(seedDomain);
  const [xMin, xMax] = zoom.domain ?? seedDomain;

  const [sliderValues, setSliderValues] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    for (const s of sliderDefs) {
      initial[s.name] = Number.isFinite(s.value) ? Number(s.value) : (Number(s.min) + Number(s.max)) / 2;
    }
    return initial;
  });

  const vars = useMemo(() => {
    const base: Record<string, number> = {};
    for (const s of sliderDefs) base[s.name] = sliderValues[s.name] ?? 0;
    return base;
  }, [sliderDefs, sliderValues]);

  const curveColor = useCallback(
    (i: number) => curves[i]?.def.color || paletteAt(i),
    [curves],
  );

  const tangentSliderActive = config.showTangent === true && !sliderDefs.some((s) => s.name === 'x0');
  const fixedTangentAt = Number.isFinite(config.tangentAt) ? Number(config.tangentAt) : undefined;
  const x0 = tangentSliderActive
    ? (sliderValues.x0 ?? fixedTangentAt ?? (xMin + xMax) / 2)
    : fixedTangentAt;

  const { rows, yDomain, roots, intersections } = useMemo(() => {
    const width = xMax - xMin;
    const sampled = curves.map(({ compiled }) =>
      sampleFunction((x) => compiled.evaluate({ ...vars, x }), xMin, xMax, sampleCount),
    );
    const derivative = showDerivative
      ? sampleFunction((x) => derivativeAt((t) => curves[0].compiled.evaluate({ ...vars, x: t }), x), xMin, xMax, sampleCount)
      : null;

    const out: Record<string, number | null>[] = [];
    const ys: number[] = [];
    for (let i = 0; i < sampleCount; i++) {
      out.push({ _x: xMin + (i * width) / Math.max(1, sampleCount - 1) });
    }

    const writeSeries = (samples: Sample[], key: string, collect: boolean) => {
      const values = samples.map((p) => p.y);
      const threshold = ASYMPTOTE_FACTOR * Math.max(
        Math.abs(percentileFinite(values, 0.98) - percentileFinite(values, 0.02)),
        1,
      ) + 10;
      let prev: number | null = null;
      samples.forEach((p, i) => {
        const finite = Number.isFinite(p.y);
        const jump = prev !== null && finite && Math.abs(p.y - prev) > threshold;
        const value = finite && !jump ? p.y : null;
        out[i][key] = value;
        if (collect && value !== null) ys.push(value);
        prev = finite ? p.y : null;
      });
    };

    curves.forEach((_, ci) => {
      // With the derivative on the same axes, f's own range must set the scale too.
      writeSeries(sampled[ci], `e${ci}`, !showDerivative);
      if (showDerivative) sampled[ci].forEach((p) => Number.isFinite(p.y) && ys.push(p.y));
    });
    if (derivative) writeSeries(derivative, 'd0', true);

    let range = readRange(config.yRange, undefined);
    if (!range && ys.length > 0) {
      const lo = percentileFinite(ys, 0.02);
      const hi = percentileFinite(ys, 0.98);
      const pad = Math.max((hi - lo) * 0.08, 1e-6);
      range = [lo - pad, hi + pad];
    }

    const evalAt = (ci: number) => (x: number) => curves[ci].compiled.evaluate({ ...vars, x });
    const curveRoots = curves.map((_, ci) => findRoots(evalAt(ci), xMin, xMax, 600, MAX_MARKERS));
    const crosses: Array<{ x: number; y: number; color: string }> = [];
    for (let ci = 1; ci < curves.length; ci++) {
      for (const x of findIntersections(evalAt(ci - 1), evalAt(ci), xMin, xMax, 600, MAX_MARKERS)) {
        let y = 0;
        try { y = evalAt(ci)(x); } catch { continue; }
        if (Number.isFinite(y)) crosses.push({ x, y, color: curveColor(ci) });
      }
    }

    return { rows: out, yDomain: range, roots: curveRoots, intersections: crosses };
  }, [curves, vars, xMin, xMax, sampleCount, showDerivative, curveColor, config.yRange]);

  // Tangent endpoints (two evals) — appended to the sampled rows so recharts
  // connects only where the values exist.
  const tangent = useMemo(() => {
    if (config.showTangent !== true || x0 === undefined) return null;
    const first = curves[0];
    try {
      const f0 = first.compiled.evaluate({ ...vars, x: x0 });
      const slope = derivativeAt((t) => first.compiled.evaluate({ ...vars, x: t }), x0);
      if (!Number.isFinite(f0) || !Number.isFinite(slope)) return null;
      const w = (xMax - xMin) * TANGENT_SPAN;
      return { xa: x0 - w, ya: f0 - slope * w, xb: x0 + w, yb: f0 + slope * w };
    } catch {
      return null;
    }
  }, [config.showTangent, x0, vars, curves, xMin, xMax]);

  const data = useMemo(
    () => (tangent
      ? [...rows, { _x: tangent.xa, t0: tangent.ya }, { _x: tangent.xb, t0: tangent.yb } as Record<string, number | null>]
      : rows),
    [rows, tangent],
  );

  const [hidden, toggleHidden] = useHiddenSeries();

  const legendPayload = [
    ...curves.map((c, i) => ({ value: c.def.name || c.def.expr, dataKey: `e${i}`, color: curveColor(i) })),
    ...(showDerivative ? [{ value: 'f′(x) (derivative)', dataKey: 'd0', color: DERIVATIVE_COLOR }] : []),
    ...(tangent ? [{ value: `tangent at x₀=${fmt(x0!)}`, dataKey: 't0', color: TANGENT_COLOR }] : []),
  ].filter((p) => !hidden.has(String(p.dataKey)));

  const rootCount = roots.reduce((n, r) => n + r.length, 0);
  const axis = { tick: { fill: TEXT, fontSize: 11 }, stroke: AXIS, tickLine: false };

  return (
    <div>
      <div onWheel={zoom.onWheel} onDoubleClick={zoom.onDoubleClick} style={{ touchAction: 'pan-y' }}>
        <ResponsiveContainer width="100%" height={chartHeight}>
          <LineChart data={data} margin={{ top: 10, right: 18, left: -6, bottom: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={GRID} />
            <XAxis
              dataKey="_x"
              type="number"
              domain={[xMin, xMax]}
              allowDataOverflow
              tickFormatter={(v: number) => fmt(v)}
              {...axis}
            />
            <YAxis
              {...(yDomain ? { domain: yDomain, allowDataOverflow: true } : {})}
              tickFormatter={(v: number) => fmt(v)}
              {...axis}
            />
            <Tooltip content={<FunctionTooltip />} isAnimationActive={false} />

            {roots.map((xs, ci) =>
              xs.map((x, ri) => (
                <ReferenceDot
                  key={`r${ci}-${ri}`}
                  x={x}
                  y={safeEval(curves[ci], vars, x)}
                  r={4}
                  ifOverflow="extendDomain"
                  fill={curveColor(ci)}
                  stroke="var(--color-bg-primary, #fff)"
                  shape={(props: any) => markerShape({ ...props, color: curveColor(ci) }, `root: x = ${fmt(x)}`, true)}
                />
              )),
            )}
            {intersections.map((p, i) => (
              <ReferenceDot
                key={`i${i}`}
                x={p.x}
                y={p.y}
                r={5}
                ifOverflow="extendDomain"
                fill="none"
                shape={(props: any) => markerShape({ ...props, color: p.color }, `intersection: x = ${fmt(p.x)}`, false)}
              />
            ))}

            {curves.map((c, i) => hidden.has(`e${i}`) ? null : (
              <Line
                key={`e${i}`}
                type="monotone"
                dataKey={`e${i}`}
                name={c.def.name || c.def.expr}
                stroke={curveColor(i)}
                strokeWidth={2}
                dot={false}
                connectNulls={false}
                isAnimationActive={false}
              />
            ))}
            {showDerivative && !hidden.has('d0') && (
              <Line
                type="monotone"
                dataKey="d0"
                name="f′(x) (derivative)"
                stroke={DERIVATIVE_COLOR}
                strokeWidth={1.5}
                strokeDasharray="5 4"
                dot={false}
                connectNulls={false}
                isAnimationActive={false}
              />
            )}
            {tangent && !hidden.has('t0') && (
              <Line
                type="linear"
                dataKey="t0"
                name={`tangent at x₀=${fmt(x0!)}`}
                stroke={TANGENT_COLOR}
                strokeWidth={1.5}
                dot={false}
                connectNulls={false}
                isAnimationActive={false}
              />
            )}
          </LineChart>
        </ResponsiveContainer>
      </div>

      <div className="px-3">
        <InteractiveLegend payload={legendPayload} hidden={hidden} onToggle={toggleHidden} />
      </div>

      {(sliderDefs.length > 0 || tangentSliderActive) && (
        <div className="flex flex-wrap gap-x-6 gap-y-2 px-4 pt-2 pb-1">
          {sliderDefs.map((s) => (
            <Slider
              key={s.name}
              label={s.name}
              accent={ACCENT}
              min={Number.isFinite(s.min) ? Number(s.min) : -10}
              max={Number.isFinite(s.max) && Number(s.max) > Number(s.min) ? Number(s.max) : Number(s.min) + 10}
              step={Number.isFinite(s.step) && Number(s.step)! > 0 ? Number(s.step) : undefined}
              value={sliderValues[s.name] ?? 0}
              onChange={(v) => setSliderValues((prev) => ({ ...prev, [s.name]: v }))}
            />
          ))}
          {tangentSliderActive && (
            <Slider
              label="x₀"
              accent={TANGENT_COLOR}
              min={xMin}
              max={xMax}
              step={(xMax - xMin) / 200}
              value={x0}
              onChange={(v) => setSliderValues((prev) => ({ ...prev, x0: v }))}
            />
          )}
        </div>
      )}

      <div className="flex items-center justify-between px-4 pb-2 pt-1 text-[10px]" style={{ color: TEXT }}>
        <span>scroll to zoom · double-click to reset</span>
        {rootCount > 0 && (
          <span>
            {rootCount} root{rootCount === 1 ? '' : 's'}
            {intersections.length > 0 ? ` · ${intersections.length} intersection${intersections.length === 1 ? '' : 's'}` : ''}
          </span>
        )}
      </div>
    </div>
  );
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  accent,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  accent: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-xs" style={{ color: TEXT_SECONDARY }}>
      <span className="font-mono">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step ?? (max - min) / 100}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-28"
        style={{ accentColor: accent }}
      />
      <span className="font-mono tabular-nums w-12" style={{ color: 'var(--color-text-primary, #1a1a1a)' }}>{fmt(value)}</span>
    </label>
  );
}
