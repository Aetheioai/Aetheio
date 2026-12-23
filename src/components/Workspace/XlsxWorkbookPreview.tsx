import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  ChevronDown,
  ChevronUp,
  FunctionSquare,
  Minus,
  Plus,
  Search,
  X,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { cn } from '../../lib/utils';
import { describeWorkbookError } from '../../services/workspace/previewErrors';
import {
  parseWorkbookPreview,
  type WorkbookPreview,
  type WorkbookPreviewChart,
} from '../../services/workspace/previewExcel';

const CHART_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#06b6d4'];

function columnLabel(index: number): string {
  let label = '';
  let value = Math.max(1, Math.floor(index));
  while (value > 0) {
    const remainder = (value - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
}

/** Picks dark or light ink so explicitly filled cells stay readable regardless of app theme. */
function contrastTextForBg(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#111827';
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.45 ? '#0F172A' : '#F8FAFC';
}

const WorkbookChartCard: React.FC<{ chart: WorkbookPreviewChart }> = ({ chart }) => {
  const data = useMemo(() => {
    const categories = chart.series[0]?.categories ?? [];
    const maxLen = Math.max(categories.length, ...chart.series.map((s) => s.values.length));
    return Array.from({ length: maxLen }, (_, idx) => {
      const row: Record<string, string | number> = {
        name: categories[idx] ?? String(idx + 1),
      };
      chart.series.forEach((s, sIdx) => {
        row[`s${sIdx}`] = s.values[idx] ?? 0;
      });
      return row;
    });
  }, [chart]);

  const isPie = chart.kind === 'pie' || chart.kind === 'doughnut';
  const pieData = useMemo(() => {
    if (!isPie || !chart.series[0]) return [];
    const s = chart.series[0];
    return s.values.map((value, idx) => ({
      name: s.categories[idx] ?? String(idx + 1),
      value: Math.abs(value),
    }));
  }, [chart.series, isPie]);

  return (
    <div className="rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] p-3">
      <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--color-text-primary)]">
        <BarChart3 size={13} className="shrink-0 text-[var(--color-brand-primary)]" />
        <span className="truncate">{chart.title}</span>
      </div>
      <div className="h-[220px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          {isPie ? (
            <PieChart>
              <Pie
                data={pieData}
                dataKey="value"
                nameKey="name"
                innerRadius={chart.kind === 'doughnut' ? 42 : 0}
                outerRadius={76}
                paddingAngle={2}
              >
                {pieData.map((_, idx) => (
                  <Cell key={idx} fill={CHART_COLORS[idx % CHART_COLORS.length]} />
                ))}
              </Pie>
              <Tooltip
                contentStyle={{
                  backgroundColor: 'var(--color-bg-elevated)',
                  borderColor: 'var(--color-border-subtle)',
                  borderRadius: 8,
                  fontSize: 11,
                }}
              />
              <Legend wrapperStyle={{ fontSize: 11 }} />
            </PieChart>
          ) : chart.kind === 'line' ? (
            <LineChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
              <XAxis dataKey="name" tick={{ fontSize: 10, fill: 'var(--color-text-tertiary)' }} />
              <YAxis tick={{ fontSize: 10, fill: 'var(--color-text-tertiary)' }} />
              <Tooltip
                contentStyle={{
                  backgroundColor: 'var(--color-bg-elevated)',
                  borderColor: 'var(--color-border-subtle)',
                  borderRadius: 8,
                  fontSize: 11,
                }}
              />
              {chart.series.length > 1 && <Legend wrapperStyle={{ fontSize: 11 }} />}
              {chart.series.map((s, idx) => (
                <Line
                  key={idx}
                  type="monotone"
                  dataKey={`s${idx}`}
                  name={s.name}
                  stroke={CHART_COLORS[idx % CHART_COLORS.length]}
                  strokeWidth={2}
                  dot={{ r: 2.5 }}
                />
              ))}
            </LineChart>
          ) : chart.kind === 'area' ? (
            <AreaChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
              <XAxis dataKey="name" tick={{ fontSize: 10, fill: 'var(--color-text-tertiary)' }} />
              <YAxis tick={{ fontSize: 10, fill: 'var(--color-text-tertiary)' }} />
              <Tooltip
                contentStyle={{
                  backgroundColor: 'var(--color-bg-elevated)',
                  borderColor: 'var(--color-border-subtle)',
                  borderRadius: 8,
                  fontSize: 11,
                }}
              />
              {chart.series.length > 1 && <Legend wrapperStyle={{ fontSize: 11 }} />}
              {chart.series.map((s, idx) => (
                <Area
                  key={idx}
                  type="monotone"
                  dataKey={`s${idx}`}
                  name={s.name}
                  stroke={CHART_COLORS[idx % CHART_COLORS.length]}
                  fill={CHART_COLORS[idx % CHART_COLORS.length]}
                  fillOpacity={0.2}
                />
              ))}
            </AreaChart>
          ) : (
            <BarChart
              data={data}
              layout={chart.kind === 'horizontalBar' ? 'vertical' : 'horizontal'}
              margin={{ top: 8, right: 12, left: 0, bottom: 8 }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
              {chart.kind === 'horizontalBar' ? (
                <>
                  <XAxis type="number" tick={{ fontSize: 10, fill: 'var(--color-text-tertiary)' }} />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={90}
                    tick={{ fontSize: 10, fill: 'var(--color-text-tertiary)' }}
                  />
                </>
              ) : (
                <>
                  <XAxis dataKey="name" tick={{ fontSize: 10, fill: 'var(--color-text-tertiary)' }} />
                  <YAxis tick={{ fontSize: 10, fill: 'var(--color-text-tertiary)' }} />
                </>
              )}
              <Tooltip
                contentStyle={{
                  backgroundColor: 'var(--color-bg-elevated)',
                  borderColor: 'var(--color-border-subtle)',
                  borderRadius: 8,
                  fontSize: 11,
                }}
              />
              {chart.series.length > 1 && <Legend wrapperStyle={{ fontSize: 11 }} />}
              {chart.series.map((s, idx) => (
                <Bar
                  key={idx}
                  dataKey={`s${idx}`}
                  name={s.name}
                  fill={CHART_COLORS[idx % CHART_COLORS.length]}
                  radius={[3, 3, 0, 0]}
                />
              ))}
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
    </div>
  );
};

export const XlsxWorkbookPreview: React.FC<{ bytes: Uint8Array }> = ({ bytes }) => {
  const [preview, setPreview] = useState<WorkbookPreview | null>(null);
  const [activeSheet, setActiveSheet] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [showFormulas, setShowFormulas] = useState(false);
  const [selectedCell, setSelectedCell] = useState<{ row: number; col: number } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [matchIdx, setMatchIdx] = useState(0);
  const [zoom, setZoom] = useState(1);
  const chartsSectionRef = useRef<HTMLDivElement>(null);
  const gridContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setActiveSheet(0);
    setError(null);
    setSelectedCell(null);
    setSearchQuery('');
    setMatchIdx(0);

    (async () => {
      const parsed = await parseWorkbookPreview(bytes);
      if (!cancelled) setPreview(parsed);
    })().catch((caught: unknown) => {
      if (cancelled) return;
      console.error('[XlsxWorkbookPreview] failed to parse:', caught);
      setError(describeWorkbookError(caught));
    });

    return () => {
      cancelled = true;
    };
  }, [bytes]);

  const sheet = preview?.sheets[Math.min(activeSheet, Math.max(0, (preview?.sheets.length ?? 1) - 1))];

  useEffect(() => {
    setSelectedCell(null);
    setMatchIdx(0);
  }, [activeSheet]);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !sheet) return [];
    const hits: Array<{ row: number; col: number }> = [];
    for (let r = 0; r < sheet.rows.length; r++) {
      const row = sheet.rows[r];
      for (let c = 0; c < row.length; c++) {
        const cell = row[c];
        if (cell.covered) continue;
        const hay = `${cell.text} ${cell.formulaText ?? ''}`.toLowerCase();
        if (hay.includes(q)) hits.push({ row: r, col: c });
      }
    }
    return hits;
  }, [searchQuery, sheet]);

  const matchSet = useMemo(() => {
    const set = new Set<string>();
    for (const m of searchMatches) set.add(`${m.row}:${m.col}`);
    return set;
  }, [searchMatches]);

  const activeMatch = searchMatches.length > 0 ? searchMatches[matchIdx % searchMatches.length] : null;

  useEffect(() => {
    if (!activeMatch || !gridContainerRef.current) return;
    const el = gridContainerRef.current.querySelector<HTMLElement>(
      `[data-cell="${activeMatch.row}:${activeMatch.col}"]`
    );
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeMatch]);

  const activeCellInfo = useMemo(() => {
    if (!sheet || !selectedCell) return null;
    const cell = sheet.rows[selectedCell.row]?.[selectedCell.col];
    if (!cell) return null;
    return {
      ref: `${columnLabel(selectedCell.col + 1)}${selectedCell.row + 1}`,
      cell,
    };
  }, [selectedCell, sheet]);

  if (error) {
    return (
      <div className="mx-auto mt-4 max-w-md rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-3 text-center">
        <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">Preview unavailable</p>
        <p className="mt-1 text-[11.5px] leading-snug text-[var(--color-text-secondary)]">{error}</p>
        <p className="mt-2 text-[11px] text-[var(--color-text-tertiary)]">
          Download the file to open it in Excel.
        </p>
      </div>
    );
  }

  if (!preview) {
    return (
      <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-[var(--color-text-tertiary)]">
        <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
        Reading workbook…
      </div>
    );
  }

  const hasMedia = Boolean(sheet && (sheet.charts.length > 0 || sheet.images.length > 0));
  const frozenColOffsets = (() => {
    if (!sheet || sheet.frozenColumns <= 0) return [];
    const offsets: number[] = [];
    let left = 44;
    for (let c = 0; c < sheet.frozenColumns; c++) {
      offsets.push(left);
      left += sheet.columnWidths[c] ?? 96;
    }
    return offsets;
  })();

  return (
    <div className="flex h-full flex-col bg-[var(--color-bg-primary)]">
      {/* Sheet Tabs + Toolbar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] px-2.5 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar">
          {preview.sheets.map((item, index) => (
            <button
              key={`${item.name}-${index}`}
              type="button"
              onClick={() => setActiveSheet(index)}
              className={cn(
                'flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium cursor-pointer transition-colors',
                index === activeSheet
                  ? 'border-[var(--color-brand-primary)]/40 bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)]'
                  : 'border-[var(--color-border-subtle)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]'
              )}
            >
              {item.tabColor && (
                <span className="h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: item.tabColor }} />
              )}
              {item.name}
            </button>
          ))}
        </div>

        {sheet && (
          <div className="flex shrink-0 items-center gap-1">
            <span className="hidden sm:inline font-mono text-[10px] text-[var(--color-text-tertiary)] tabular-nums mr-1">
              {sheet.totalRows}×{sheet.totalColumns}
            </span>

            {sheet.formulaErrors.length > 0 && (
              <span
                title={sheet.formulaErrors.map((e) => `${e.cell}: ${e.error}`).join(', ')}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-red-500/10 text-red-500"
              >
                <AlertTriangle size={11} />
                {sheet.formulaErrors.length}
              </span>
            )}

            {hasMedia && (
              <button
                type="button"
                onClick={() => chartsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                title="Jump to charts & media"
                className="inline-flex items-center gap-1 rounded border border-[var(--color-border-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
              >
                <BarChart3 size={11} />
                <span>{sheet.charts.length + sheet.images.length}</span>
              </button>
            )}

            {sheet.hasFormulas && (
              <button
                type="button"
                onClick={() => setShowFormulas((v) => !v)}
                title={showFormulas ? 'Show evaluated values' : 'Show raw formulas'}
                className={cn(
                  'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px] font-mono cursor-pointer transition-colors',
                  showFormulas
                    ? 'border-[var(--color-brand-primary)]/40 bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)]'
                    : 'border-[var(--color-border-subtle)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]'
                )}
              >
                <FunctionSquare size={11} />
                <span>fx</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              title="Find in sheet"
              aria-label="Find in sheet"
              className={cn(
                'flex h-6 w-6 items-center justify-center rounded cursor-pointer transition-colors',
                searchOpen
                  ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
                  : 'text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]'
              )}
            >
              <Search size={12} />
            </button>

            <div className="hidden sm:inline-flex items-center rounded border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] px-0.5 text-[10px] text-[var(--color-text-secondary)]">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.75, +(z - 0.1).toFixed(2)))}
                aria-label="Zoom out"
                className="flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--color-bg-hover)] cursor-pointer"
              >
                <Minus size={10} />
              </button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                title="Reset zoom"
                className="min-w-[34px] text-center font-mono cursor-pointer"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(1.5, +(z + 0.1).toFixed(2)))}
                aria-label="Zoom in"
                className="flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--color-bg-hover)] cursor-pointer"
              >
                <Plus size={10} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Search Bar */}
      {searchOpen && sheet && (
        <div className="shrink-0 flex items-center gap-1.5 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/50 px-2.5 py-1">
          <Search size={11.5} className="text-[var(--color-text-tertiary)] shrink-0" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setMatchIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && searchMatches.length > 0) {
                e.preventDefault();
                setMatchIdx((i) => (i + (e.shiftKey ? -1 : 1) + searchMatches.length) % searchMatches.length);
              } else if (e.key === 'Escape') {
                setSearchOpen(false);
              }
            }}
            placeholder="Find text, numbers, or formulas…"
            autoFocus
            className="flex-1 min-w-0 bg-transparent text-[11.5px] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none"
          />
          {searchQuery && (
            <span className="font-mono text-[10px] text-[var(--color-text-tertiary)] tabular-nums shrink-0">
              {searchMatches.length === 0
                ? '0'
                : `${(matchIdx % searchMatches.length) + 1}/${searchMatches.length}`}
            </span>
          )}
          <button
            type="button"
            disabled={searchMatches.length === 0}
            onClick={() => setMatchIdx((i) => (i - 1 + searchMatches.length) % searchMatches.length)}
            className="flex h-5 w-5 items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] disabled:opacity-40 cursor-pointer"
            aria-label="Previous match"
          >
            <ChevronUp size={12} />
          </button>
          <button
            type="button"
            disabled={searchMatches.length === 0}
            onClick={() => setMatchIdx((i) => (i + 1) % searchMatches.length)}
            className="flex h-5 w-5 items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] disabled:opacity-40 cursor-pointer"
            aria-label="Next match"
          >
            <ChevronDown size={12} />
          </button>
          <button
            type="button"
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery('');
            }}
            className="flex h-5 w-5 items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] cursor-pointer"
            aria-label="Close find"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Formula / Cell Inspector Bar */}
      {activeCellInfo && (
        <div className="shrink-0 flex items-center gap-2 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/40 px-2.5 py-1 text-[11px] font-mono">
          <span className="shrink-0 rounded bg-[var(--color-bg-elevated)] border border-[var(--color-border-subtle)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--color-text-primary)]">
            {activeCellInfo.ref}
          </span>
          {activeCellInfo.cell.formulaText ? (
            <div className="min-w-0 flex-1 flex items-center gap-2 truncate">
              <span className="text-[var(--color-brand-primary)] truncate">
                {activeCellInfo.cell.formulaText}
              </span>
              <span className="text-[var(--color-text-tertiary)] shrink-0">→</span>
              <span
                className={cn(
                  'truncate',
                  activeCellInfo.cell.formulaError ? 'text-red-500 font-semibold' : 'text-[var(--color-text-primary)]'
                )}
              >
                {activeCellInfo.cell.text || '""'}
              </span>
            </div>
          ) : (
            <span className="min-w-0 flex-1 truncate text-[var(--color-text-secondary)]">
              {activeCellInfo.cell.text || '(empty)'}
            </span>
          )}
        </div>
      )}

      {/* Grid & Charts */}
      <div ref={gridContainerRef} className="flex-1 min-h-0 overflow-auto custom-scrollbar">
        {!sheet || sheet.rows.length === 0 ? (
          <div className="py-16 text-center text-[12px] text-[var(--color-text-tertiary)]">
            Empty sheet
          </div>
        ) : (
          <div style={zoom !== 1 ? ({ zoom } as React.CSSProperties) : undefined}>
            <table className="min-w-full border-collapse text-[12px] font-mono tabular-nums">
              <colgroup>
                <col style={{ width: 44 }} />
                {sheet.columnWidths.map((width, index) => (
                  <col key={`col-${index}`} style={{ width }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th
                    scope="col"
                    className="sticky left-0 top-0 z-30 border-b border-r border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2 py-1 text-[10px] font-normal text-right text-[var(--color-text-tertiary)]"
                  >
                    #
                  </th>
                  {sheet.columnWidths.map((_width, index) => {
                    const isFrozenCol = index < sheet.frozenColumns;
                    return (
                      <th
                        key={`head-${index}`}
                        scope="col"
                        style={isFrozenCol ? { left: frozenColOffsets[index] } : undefined}
                        className={cn(
                          'sticky top-0 border-b border-r border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2 py-1 text-[10px] font-normal text-center text-[var(--color-text-tertiary)]',
                          isFrozenCol ? 'z-30' : 'z-20'
                        )}
                      >
                        {columnLabel(index + 1)}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {sheet.rows.map((row, rowIndex) => {
                  const pinnedRow = rowIndex < sheet.frozenRows;
                  return (
                    <tr key={`row-${rowIndex}`}>
                      <th
                        scope="row"
                        className={cn(
                          'sticky left-0 z-10 border-b border-r border-[var(--color-border-subtle)] px-2 py-1 text-right text-[10px] font-normal text-[var(--color-text-tertiary)]',
                          pinnedRow ? 'bg-[var(--color-bg-elevated)]' : 'bg-[var(--color-bg-secondary)]'
                        )}
                      >
                        {rowIndex + 1}
                      </th>
                      {row.map((cell, cellIndex) => {
                        if (cell.covered) return null;
                        const isSelected =
                          selectedCell?.row === rowIndex && selectedCell?.col === cellIndex;
                        const isMatch = matchSet.has(`${rowIndex}:${cellIndex}`);
                        const isActiveMatch =
                          activeMatch?.row === rowIndex && activeMatch?.col === cellIndex;
                        const isFrozenCol = cellIndex < sheet.frozenColumns;

                        // Guarantee readable text whenever a cell defines an explicit fill without an explicit font color.
                        const resolvedTextColor =
                          cell.textColor ??
                          (cell.bgColor ? contrastTextForBg(cell.bgColor) : undefined);

                        const displayContent =
                          showFormulas && cell.formulaText ? cell.formulaText : cell.text;

                        return (
                          <td
                            key={`cell-${rowIndex}-${cellIndex}`}
                            data-cell={`${rowIndex}:${cellIndex}`}
                            colSpan={cell.colSpan}
                            rowSpan={cell.rowSpan}
                            onClick={() => setSelectedCell({ row: rowIndex, col: cellIndex })}
                            title={
                              cell.formulaText
                                ? `${cell.formulaText} → ${cell.text}`
                                : cell.text
                            }
                            style={{
                              ...(cell.bgColor ? { backgroundColor: cell.bgColor } : {}),
                              ...(resolvedTextColor ? { color: resolvedTextColor } : {}),
                              ...(cell.borderTop ? { borderTop: cell.borderTop } : {}),
                              ...(cell.borderBottom ? { borderBottom: cell.borderBottom } : {}),
                              ...(cell.borderLeft ? { borderLeft: cell.borderLeft } : {}),
                              ...(cell.borderRight ? { borderRight: cell.borderRight } : {}),
                              ...(isFrozenCol ? { left: frozenColOffsets[cellIndex] } : {}),
                            }}
                            className={cn(
                              'max-w-[360px] whitespace-pre-wrap break-words border-b border-r border-[var(--color-border-subtle)] px-2.5 py-1.5 leading-snug cursor-cell',
                              isFrozenCol && 'sticky z-10',
                              !cell.bgColor &&
                                (pinnedRow
                                  ? 'bg-[var(--color-bg-elevated)] text-[var(--color-text-primary)]'
                                  : rowIndex % 2 === 0
                                    ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-secondary)]'
                                    : 'bg-[var(--color-bg-secondary)]/45 text-[var(--color-text-secondary)]'),
                              cell.bold && 'font-semibold',
                              cell.italic && 'italic',
                              cell.underline && 'underline',
                              cell.strike && 'line-through',
                              cell.formulaError && '!text-red-500 font-semibold',
                              cell.vAlign === 'top'
                                ? 'align-top'
                                : cell.vAlign === 'bottom'
                                  ? 'align-bottom'
                                  : 'align-middle',
                              cell.align === 'center' && 'text-center',
                              cell.align === 'right' && 'text-right',
                              !cell.align && cell.numeric && !showFormulas && 'text-right',
                              isMatch && !isSelected && 'ring-1 ring-inset ring-amber-400/80',
                              isActiveMatch && 'ring-2 ring-inset ring-amber-500',
                              isSelected && 'ring-2 ring-inset ring-[var(--color-brand-primary)]'
                            )}
                          >
                            {displayContent || '\u00a0'}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>

            {sheet.truncated && (
              <div className="border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/40 px-3 py-1.5 text-[11px] text-[var(--color-text-tertiary)]">
                Showing {sheet.rows.length} of {sheet.totalRows} rows (download for full workbook).
              </div>
            )}

            {hasMedia && (
              <div
                ref={chartsSectionRef}
                className="border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/30 p-3 sm:p-4 space-y-3"
              >
                <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--color-text-tertiary)]">
                  Charts & Visuals
                </div>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                  {sheet.charts.map((chart, idx) => (
                    <WorkbookChartCard key={`chart-${idx}`} chart={chart} />
                  ))}
                  {sheet.images.map((img, idx) => (
                    <div
                      key={`img-${idx}`}
                      className="rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] p-3 flex items-center justify-center"
                    >
                      <img
                        src={img.dataUrl}
                        alt={img.name}
                        className="max-h-[260px] w-auto object-contain rounded"
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
