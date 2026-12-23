import {
  LineChart, Line, BarChart, Bar, PieChart, Pie, AreaChart, Area,
  ScatterChart, Scatter, RadarChart, Radar, ComposedChart,
  XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  PolarGrid, PolarAngleAxis, PolarRadiusAxis, Cell,
  RadialBarChart, RadialBar, Treemap, FunnelChart, Funnel, LabelList,
  Brush,
} from 'recharts';
import {
  ACCENT, AXIS, GRID, InteractiveLegend, paletteAt, seriesColor, TEXT, TEXT_SECONDARY, TEXT_STRONG,
} from './shared';
import { computeHistogram } from '../../utils/chartStats';
import {
  coerceNumber,
  detectSecondaryAxis,
  pivotLongFormatData,
  resolveSeries,
  resolveXAxisKey,
  sanitizeChartData,
  type ChartConfig,
  type LegendControl,
} from './chartData';

function DefaultTooltip({ active, payload, label }: any) {
  if (!active || !payload?.length) return null;
  return (
    <div
      className="rounded-lg px-4 py-3 shadow-lg text-sm"
      style={{
        backgroundColor: 'var(--color-bg-elevated, #fff)',
        border: `1px solid ${AXIS}`,
        color: TEXT_STRONG,
      }}
    >
      <div className="mb-1 font-medium" style={{ color: TEXT_SECONDARY }}>
        {label}
      </div>
      {payload.map((entry: any, i: number) => (
        <div key={i} className="font-semibold" style={{ color: entry.color }}>
          {entry.name}: {typeof entry.value === 'number' ? entry.value.toLocaleString() : entry.value}
        </div>
      ))}
    </div>
  );
}

function DefaultLegend({ payload }: any) {
  return (
    <div className="flex flex-wrap justify-center gap-x-5 gap-y-1.5 mt-3 text-xs" style={{ color: TEXT_SECONDARY }}>
      {payload?.map((entry: any, i: number) => (
        <div key={i} className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: entry.color }} />
          <span>{entry.value}</span>
        </div>
      ))}
    </div>
  );
}

const axisStyles = {
  stroke: 'var(--color-border-strong, #d1d5db)',
  tick: { fill: TEXT, fontSize: 12 },
  axisLine: { stroke: AXIS },
  tickLine: false as const,
};

const gridStyles = {
  strokeDasharray: '3 3' as const,
  stroke: GRID,
};

function CustomizedTreemapContent(props: any) {
  const { x, y, width, height, index, name, value } = props;
  const i = typeof index === 'number' && !isNaN(index) ? Math.abs(index) : 0;
  return (
    <g>
      <rect
        x={x}
        y={y}
        width={width}
        height={height}
        style={{
          fill: paletteAt(i),
          stroke: 'var(--color-bg-primary, #fff)',
          strokeWidth: 2,
          strokeOpacity: 1,
        }}
      />
      {width > 45 && height > 30 && (
        <>
          <text x={x + 6} y={y + 18} fill="#fff" fontSize={12} fontWeight="600">{name}</text>
          <text x={x + 6} y={y + 32} fill="#fff" fontSize={10} style={{ opacity: 0.8 }}>
            {typeof value === 'number' ? value.toLocaleString() : value}
          </text>
        </>
      )}
    </g>
  );
}

const legendEl = (ctl?: LegendControl) =>
  ctl
    ? <Legend content={<InteractiveLegend hidden={ctl.hidden} onToggle={ctl.toggle} />} />
    : <Legend content={<DefaultLegend />} />;

const isVisible = (ctl: LegendControl | undefined, dataKey: string) => !ctl?.hidden.has(dataKey);

const brushEl = (xKey: string, count: number) => (count < 8 ? null : (
  <Brush
    dataKey={xKey}
    height={22}
    travellerWidth={10}
    tickFormatter={() => ''}
    stroke="var(--color-brand-primary, #3b82f6)"
    fill="var(--color-bg-secondary, #f4f6f8)"
  />
));

export function renderChart(config: ChartConfig, legendCtl?: LegendControl, zoomDomain?: [number, number] | null) {
  const finalXKey = resolveXAxisKey(config, config.data);
  let finalSeries = resolveSeries(config, config.data, finalXKey);
  let safeData = sanitizeChartData(config.data, finalXKey, finalSeries);
  const { type, nameKey, yAxisKey } = config;

  // Long-format rows (category per row) melt into a true multi-series matrix;
  // without this, "expenses by category over months" renders one bar per row.
  if (
    (type === 'bar' || type === 'line' || type === 'area' || type === 'stackedBar' || type === 'percentBar') &&
    finalSeries.length <= 1 &&
    (config.series?.length ?? 0) <= 1
  ) {
    const pivoted = pivotLongFormatData(config.data, finalXKey);
    if (pivoted) {
      safeData = pivoted.data.map((row) => {
        const out: Record<string, any> = { ...row };
        out[finalXKey] = String(out[finalXKey]);
        return out;
      });
      finalSeries = pivoted.series;
    }
  }

  const secondary = type === 'composed' ? detectSecondaryAxis(finalSeries, safeData) : null;
  const a = axisStyles;
  const g = gridStyles;
  const chartMargin = { top: 10, right: 16, left: -10, bottom: 5 };

  switch (type) {
    case 'line':
      return (
        <LineChart data={safeData} margin={chartMargin}>
          <CartesianGrid {...g} />
          <XAxis dataKey={finalXKey} {...a} />
          <YAxis {...a} />
          <Tooltip content={<DefaultTooltip />} />
          {legendEl(legendCtl)}
          {finalSeries.map((s, i) => isVisible(legendCtl, s.dataKey) && (
            <Line
              key={s.dataKey}
              type="monotone"
              dataKey={s.dataKey}
              name={s.name || s.dataKey}
              stroke={seriesColor(s, i)}
              strokeWidth={2}
              dot={{ r: 3, fill: seriesColor(s, i), strokeWidth: 0 }}
              activeDot={{ r: 5 }}
              isAnimationActive={false}
            />
          ))}
          {brushEl(finalXKey, safeData.length)}
        </LineChart>
      );

    case 'bar':
    case 'stackedBar':
    case 'percentBar': {
      const stacked = config.type !== 'bar';
      const expand = config.type === 'percentBar';
      return (
        <BarChart data={safeData} margin={chartMargin} stackOffset={expand ? 'expand' : undefined}>
          <CartesianGrid {...g} />
          <XAxis dataKey={finalXKey} {...a} />
          <YAxis
            {...a}
            tickFormatter={expand ? (v: number) => `${Math.round(v * 100)}%` : undefined}
          />
          <Tooltip content={<DefaultTooltip />} />
          {legendEl(legendCtl)}
          {finalSeries.map((s, i) => isVisible(legendCtl, s.dataKey) && (
            <Bar
              key={s.dataKey}
              dataKey={s.dataKey}
              name={s.name || s.dataKey}
              fill={seriesColor(s, i)}
              radius={expand ? [0, 0, 0, 0] : [4, 4, 0, 0]}
              stackId={stacked ? 'a' : undefined}
              maxBarSize={48}
              isAnimationActive={false}
            />
          ))}
          {brushEl(finalXKey, safeData.length)}
        </BarChart>
      );
    }

    case 'pie':
    case 'donut': {
      const isDonut = config.type === 'donut';
      const valueKey = yAxisKey || finalSeries[0]?.dataKey || 'value';
      const total = safeData.reduce((sum, d) => sum + (Number(d[valueKey]) || 0), 0);
      return (
        <PieChart>
          <Tooltip content={<DefaultTooltip />} />
          <Legend content={<DefaultLegend />} />
          <Pie
            data={safeData}
            dataKey={valueKey}
            nameKey={finalXKey || nameKey || 'name'}
            cx="50%"
            cy="50%"
            innerRadius={isDonut ? 95 : 60}
            outerRadius={isDonut ? 145 : 140}
            paddingAngle={2}
            stroke="var(--color-bg-primary, #fff)"
            strokeWidth={2}
            isAnimationActive={false}
          >
            {safeData.map((_, i) => (
              <Cell key={i} fill={paletteAt(i)} />
            ))}
          </Pie>
          {isDonut && (
            <text
              x="50%"
              y="50%"
              textAnchor="middle"
              dominantBaseline="middle"
              className="text-lg font-bold"
              style={{ fill: 'var(--color-text-primary, #1a1a1a)' }}
            >
              {total.toLocaleString()}{config.unit || ''}
            </text>
          )}
        </PieChart>
      );
    }

    case 'area':
      return (
        <AreaChart data={safeData} margin={chartMargin}>
          <CartesianGrid {...g} />
          <XAxis dataKey={finalXKey} {...a} />
          <YAxis {...a} />
          <Tooltip content={<DefaultTooltip />} />
          {legendEl(legendCtl)}
          {finalSeries.map((s, i) => {
            const color = seriesColor(s, i);
            if (!isVisible(legendCtl, s.dataKey)) return null;
            return (
              <Area
                key={s.dataKey}
                type="monotone"
                dataKey={s.dataKey}
                name={s.name || s.dataKey}
                stroke={color}
                fill={color}
                fillOpacity={0.12}
                strokeWidth={2}
                isAnimationActive={false}
              />
            );
          })}
          {brushEl(finalXKey, safeData.length)}
        </AreaChart>
      );

    case 'scatter':
      {
        // Scatter wants TWO numeric columns. resolveXAxisKey prefers
        // categorical keys, so pick X/Y from the numeric columns explicitly:
        // a numeric resolved xKey wins, otherwise the first two numeric
        // columns; with fewer than two numeric columns fall back to index-
        // anchored placement so the plot is never silently empty (the
        // "grid renders, no dots" bug).
        const allKeys = Object.keys(safeData[0] || {});
        const isNumericCol = (k: string) => {
          const vals = safeData.slice(0, 10).map((d) => coerceNumber(d[k]));
          return vals.length > 0 && vals.every((v) => v !== null);
        };
        const numericKeys = allKeys.filter(isNumericCol);
        const xKey = numericKeys.includes(finalXKey)
          ? finalXKey
          : numericKeys[0] ?? finalXKey;
        const yKey = (yAxisKey && yAxisKey !== xKey && numericKeys.includes(yAxisKey) ? yAxisKey : undefined)
          ?? numericKeys.find((k) => k !== xKey)
          ?? 'y';

        const useIndex = numericKeys.length < 2;
        const scatterData = useIndex
          ? safeData.map((d, i) => ({
              ...d,
              __idx: i,
              __val: coerceNumber(d[yKey]) ?? coerceNumber(d[finalSeries[0]?.dataKey]) ?? 0,
            }))
          : safeData.map((d) => {
              const out = { ...d };
              for (const k of numericKeys) out[k] = coerceNumber(d[k]) ?? 0;
              return out;
            });

        return (
          <ScatterChart margin={chartMargin}>
            <CartesianGrid {...g} />
            <XAxis
              type="number"
              dataKey={useIndex ? '__idx' : xKey}
              name={useIndex ? 'index' : xKey}
              {...a}
              domain={zoomDomain || undefined}
              allowDataOverflow={!!zoomDomain}
            />
            <YAxis type="number" dataKey={useIndex ? '__val' : yKey} name={yKey} {...a} />
            <Tooltip content={<DefaultTooltip />} cursor={{ strokeDasharray: '3 3' }} />
            {legendEl(legendCtl)}
            {finalSeries.map((s, i) => isVisible(legendCtl, s.dataKey) && (
              <Scatter
                key={s.dataKey}
                data={scatterData}
                name={s.name || s.dataKey}
                fill={seriesColor(s, i)}
                isAnimationActive={false}
              />
            ))}
          </ScatterChart>
        );
      }

    case 'radar':
      // outerRadius as a px-capped percent: fills small cards without the
      // huge empty ring the fixed "65%" left on wide containers.
      return (
        <RadarChart data={safeData} cx="50%" cy="50%" outerRadius="85%">
          <PolarGrid stroke="var(--color-border-subtle, #f3f4f6)" />
          <PolarAngleAxis
            dataKey={finalXKey}
            tick={{ fill: 'var(--color-text-tertiary, #999)', fontSize: 12 }}
            stroke="var(--color-border, #e5e7eb)"
          />
          <PolarRadiusAxis
            stroke="var(--color-border, #e5e7eb)"
            tick={{ fill: 'var(--color-text-muted, #999)', fontSize: 10 }}
          />
          <Tooltip content={<DefaultTooltip />} />
          {legendEl(legendCtl)}
          {finalSeries.map((s, i) => {
            const color = seriesColor(s, i);
            if (!isVisible(legendCtl, s.dataKey)) return null;
            return (
              <Radar
                key={s.dataKey}
                dataKey={s.dataKey}
                name={s.name || s.dataKey}
                stroke={color}
                fill={color}
                fillOpacity={0.15}
                strokeWidth={2}
                isAnimationActive={false}
              />
            );
          })}
        </RadarChart>
      );

    case 'composed':
      return (
        <ComposedChart data={safeData} margin={chartMargin}>
          <CartesianGrid {...g} />
          <XAxis dataKey={finalXKey} {...a} />
          <YAxis yAxisId="left" {...a} />
          {secondary && <YAxis yAxisId="right" orientation="right" {...a} />}
          <Tooltip content={<DefaultTooltip />} />
          {legendEl(legendCtl)}
          {finalSeries.map((s, i) => {
            const color = seriesColor(s, i);
            if (!isVisible(legendCtl, s.dataKey)) return null;
            const axisProps = secondary && s.dataKey === secondary.dataKey ? { yAxisId: 'right' } : { yAxisId: 'left' };
            if (i === 0) {
              return (
                <Bar
                  key={s.dataKey}
                  dataKey={s.dataKey}
                  name={s.name || s.dataKey}
                  fill={color}
                  radius={[4, 4, 0, 0]}
                  maxBarSize={48}
                  isAnimationActive={false}
                  {...axisProps}
                />
              );
            }
            return (
              <Line
                key={s.dataKey}
                type="monotone"
                dataKey={s.dataKey}
                name={s.name || s.dataKey}
                stroke={color}
                strokeWidth={2}
                dot={{ r: 3 }}
                isAnimationActive={false}
                {...axisProps}
              />
            );
          })}
          {brushEl(finalXKey, safeData.length)}
        </ComposedChart>
      );

    case 'radialBar':
      return (
        <RadialBarChart
          cx="50%"
          cy="50%"
          innerRadius="30%"
          outerRadius="100%"
          barSize={15}
          data={safeData}
        >
          <RadialBar
            background={{ fill: 'var(--color-bg-secondary, #f4f6f8)' }}
            dataKey={finalSeries[0]?.dataKey || 'value'}
            label={{ position: 'insideStart', fill: '#fff', fontSize: 10, fontWeight: 'bold' }}
            isAnimationActive={false}
          >
            {safeData.map((_, i) => (
              <Cell key={i} fill={paletteAt(i)} />
            ))}
          </RadialBar>
          <Tooltip content={<DefaultTooltip />} />
          <Legend
            iconSize={10}
            layout="vertical"
            verticalAlign="middle"
            align="right"
            content={<DefaultLegend />}
          />
        </RadialBarChart>
      );

    case 'treemap':
      return (
        <Treemap
          data={safeData}
          dataKey={finalSeries[0]?.dataKey || 'value'}
          stroke="var(--color-bg-primary, #fff)"
          fill={ACCENT}
          isAnimationActive={false}
          content={<CustomizedTreemapContent />}
        />
      );

    case 'funnel':
      return (
        <FunnelChart>
          <Tooltip content={<DefaultTooltip />} />
          <Funnel
            dataKey={finalSeries[0]?.dataKey || 'value'}
            data={safeData}
            isAnimationActive={false}
          >
            <LabelList
              position="right"
              fill="var(--color-text-primary, #1a1a1a)"
              stroke="none"
              dataKey={finalXKey}
              style={{ fontSize: 11, fontWeight: '500' }}
            />
            {safeData.map((_, i) => (
              <Cell key={i} fill={paletteAt(i)} />
            ))}
          </Funnel>
        </FunnelChart>
      );

    case 'gauge':
      {
        const val = Number(safeData[0]?.[finalSeries[0]?.dataKey || 'value']) || 0;
        const maxVal = Number(config.max || 100);
        const gaugeData = [
          { value: val, fill: seriesColor(finalSeries[0] ?? {}, 0) },
          { value: Math.max(0, maxVal - val), fill: 'var(--color-border-subtle, #f3f4f6)' }
        ];

        return (
          <PieChart>
            <Pie
              dataKey="value"
              startAngle={180}
              endAngle={0}
              data={gaugeData}
              cx="50%"
              cy="70%"
              innerRadius={75}
              outerRadius={105}
              stroke="none"
              isAnimationActive={false}
            >
              {gaugeData.map((entry, index) => (
                <Cell key={`cell-${index}`} fill={entry.fill} />
              ))}
            </Pie>
            <text
              x="50%"
              y="60%"
              textAnchor="middle"
              dominantBaseline="middle"
              className="text-2xl font-bold"
              style={{ fill: 'var(--color-text-primary, #1a1a1a)' }}
            >
              {val.toLocaleString()}{config.unit || ''}
            </text>
            <text
              x="50%"
              y="75%"
              textAnchor="middle"
              dominantBaseline="middle"
              className="text-xs font-medium animate-pulse"
              style={{ fill: 'var(--color-text-muted, #999)' }}
            >
              of {maxVal.toLocaleString()}{config.unit || ''}
            </text>
          </PieChart>
        );
      }

    case 'histogram': {
      // Raw numbers → client-side binning (the model never counts bins
      // correctly); pre-binned/grouped rows pass straight through.
      const histData = Array.isArray(config.values) && config.values.length > 0
        ? computeHistogram(config.values, config.bins).bins.map((b) => ({ label: b.label, count: b.count }))
        : safeData.map((d) => ({
            label: String(d[finalXKey]),
            count: Number(d[finalSeries[0]?.dataKey || 'count']) || 0,
          }));
      const rotated = histData.length > 8;
      return (
        <BarChart data={histData} margin={chartMargin}>
          <CartesianGrid {...g} />
          <XAxis
            dataKey="label"
            {...a}
            interval={0}
            angle={rotated ? -35 : 0}
            textAnchor={rotated ? 'end' : 'middle'}
            height={rotated ? 52 : 30}
          />
          <YAxis {...a} allowDecimals={false} />
          <Tooltip content={<DefaultTooltip />} />
          <Bar
            dataKey="count"
            name="count"
            fill={seriesColor(finalSeries[0] ?? {}, 0)}
            radius={[3, 3, 0, 0]}
            maxBarSize={60}
            isAnimationActive={false}
          />
        </BarChart>
      );
    }

    default:
      return null;
  }
}
