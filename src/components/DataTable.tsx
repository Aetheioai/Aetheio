import React, { useMemo, useState } from 'react';
import { cn } from '../lib/utils';

const TABLE_PAGE_SIZE = 50;

interface DataTableProps {
  children: React.ReactNode;
}

type ColumnAlign = 'left' | 'center' | 'right';

interface TableParsedData {
  headers: string[];
  headerNodes: React.ReactNode[];
  textRows: string[][];
  richRows: React.ReactNode[][];
  /** GFM column alignment; null means the model did not ask for one. */
  alignments: (ColumnAlign | null)[];
}

function collectText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!React.isValidElement(node)) return '';
  const childNodes = (node.props as any)?.children;
  if (childNodes == null) return '';
  return React.Children.toArray(childNodes).map(collectText).join('');
}

function isHtmlTag(node: React.ReactNode, tag: string): boolean {
  return React.isValidElement(node) && (node.type === tag || (typeof node.type === 'string' && node.type.toLowerCase() === tag));
}

function collectRows(section: React.ReactNode | undefined): React.ReactElement[] {
  if (!section || !React.isValidElement(section)) return [];
  return React.Children.toArray((section.props as any)?.children || []).filter((c) => isHtmlTag(c, 'tr')) as React.ReactElement[];
}

function extractTableData(children: React.ReactNode): TableParsedData {
  try {
    const headers: string[] = [];
    const headerNodes: React.ReactNode[] = [];
    const textRows: string[][] = [];
    const richRows: React.ReactNode[][] = [];
    const alignments: (ColumnAlign | null)[] = [];

    let effectiveChildArray = React.Children.toArray(children);
    const singleTable = effectiveChildArray.find((c) => isHtmlTag(c, 'table'));
    if (singleTable && React.isValidElement(singleTable)) {
      effectiveChildArray = React.Children.toArray((singleTable.props as any)?.children || []);
    }

    const thead = effectiveChildArray.find((c) => isHtmlTag(c, 'thead'));
    const tbody = effectiveChildArray.find((c) => isHtmlTag(c, 'tbody'));

    const headerRows = thead ? collectRows(thead) : [];
    const bodyRows = tbody ? collectRows(tbody) : [];

    const firstTr = headerRows.length > 0 ? headerRows[0] : bodyRows.length > 0 ? bodyRows[0] : null;
    if (firstTr) {
      const isThRow = React.Children.toArray((firstTr.props as any)?.children || []).some((c: any) => isHtmlTag(c, 'th'));
      if (isThRow || headerRows.length > 0) {
        React.Children.forEach((firstTr.props as any)?.children, (cell: any) => {
          if (React.isValidElement(cell)) {
            const text = collectText(cell).trim();
            headers.push(text);
            headerNodes.push((cell.props as any)?.children ?? text);

            const align = (cell.props as any)?.align ?? (cell.props as any)?.style?.textAlign ?? null;
            alignments.push(align === 'center' || align === 'right' || align === 'left' ? align : null);
          }
        });
      }
    }

    const processRows = (sectionRows: React.ReactElement[], skipFirst: boolean) => {
      sectionRows.forEach((tr, idx) => {
        if (skipFirst && idx === 0) return;
        const rowTexts: string[] = [];
        const rowNodes: React.ReactNode[] = [];

        React.Children.forEach((tr.props as any)?.children, (cell: any) => {
          if (React.isValidElement(cell)) {
            const text = collectText(cell).trim();
            rowTexts.push(text);
            rowNodes.push((cell.props as any)?.children ?? text);
          }
        });

        if (rowTexts.length > 0) {
          textRows.push(rowTexts);
          richRows.push(rowNodes);
        }
      });
    };

    processRows(headerRows, true);
    processRows(bodyRows, headers.length > 0 && headerRows.length === 0);

    return { headers, headerNodes, textRows, richRows, alignments };
  } catch (err) {
    console.warn('[DataTable] Table extraction fell back:', err);
    return { headers: [], headerNodes: [], textRows: [], richRows: [], alignments: [] };
  }
}

/** Numbers, currency, accounting negatives, percentages, ratios, and compact magnitudes. */
const NUMERIC_CELL_RE = /^\s*(?:[≈~±+\-−])?\s*(?:\(\s*[$€£¥₹]?\s*\d[\d,]*(?:\.\d+)?\s*%?\s*\)|[$€£¥₹]?\s*\d[\d,]*(?:\.\d+)?\s*(?:[%º°×]|(?:ms|µs|us|ns|s|min|hr|h|hz|khz|mhz|ghz|b|kb|mb|gb|tb|pb|k|m|bn|t|px|rem|em|pt|kg|g|mg|km|cm|mm|m|l|ml|w|kw|mw|v|ma|a|j|kj|ev|fps|mbps|gbps|x))?[+*]?)\s*$/i;
const RATIO_CELL_RE = /^\s*\d+(?:\.\d+)?\s*[:/]\s*\d+(?:\.\d+)?\s*$/;

function isNumericCell(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed === '—' || trimmed === '-' || trimmed === 'N/A' || trimmed === '–') return false;
  return trimmed.length <= 18 && (NUMERIC_CELL_RE.test(trimmed) || RATIO_CELL_RE.test(trimmed));
}

const SUMMARY_LABEL_RE = /^(?:total|sum|subtotal|overall|average|avg|mean|net|grand\s+total)\b/i;
const META_LEFT_HEADERS = new Set(['key', 'field', 'attribute', 'property', 'header', 'column', 'parameter', 'item', 'variable']);
const META_RIGHT_HEADERS = new Set(['value', 'val', 'description', 'desc', 'type', 'details', 'detail', 'content', 'info']);

/** One stray word should not flip column alignment, so require >=60% numeric cells. */
function numericColumns(textRows: string[][]): boolean[] {
  if (textRows.length === 0) return [];
  const colCount = textRows.reduce((max, row) => Math.max(max, row.length), 0);
  const flags: boolean[] = [];

  for (let col = 0; col < colCount; col++) {
    const values = textRows.map((row) => (row[col] || '').trim()).filter(Boolean);
    if (values.length === 0) {
      flags.push(false);
      continue;
    }
    const numericCount = values.filter(isNumericCell).length;
    flags.push(numericCount / values.length >= 0.6);
  }
  return flags;
}

function TableCell({
  nodes,
  numeric,
  align,
  className,
}: {
  nodes: React.ReactNode;
  numeric?: boolean;
  align?: ColumnAlign;
  className?: string;
}) {
  return (
    <td
      className={cn(
        'px-3 py-2.5 align-top text-[14.5px] leading-relaxed text-[var(--color-text-primary)] break-words',
        '[&_p]:m-0 [&_ul]:my-1 [&_ol]:my-1 [&_.katex]:text-[1.04em]',
        align === 'center' && 'text-center',
        align === 'right' && 'text-right',
        numeric && 'tabular-nums',
        className
      )}
    >
      {nodes}
    </td>
  );
}

export function DataTable({ children }: DataTableProps) {
  const [visibleCount, setVisibleCount] = useState(TABLE_PAGE_SIZE);
  const { headers, headerNodes, textRows, richRows, alignments } = useMemo(
    () => extractTableData(children),
    [children]
  );

  const isKeyValue = useMemo(() => {
    if (headers.length !== 2) return false;
    const h0 = (headers[0] || '').trim().toLowerCase();
    const h1 = (headers[1] || '').trim().toLowerCase();
    if (META_LEFT_HEADERS.has(h0) && META_RIGHT_HEADERS.has(h1)) return false;
    if ((headers[0] || '').trim().endsWith(':')) return true;
    if (textRows.length > 0) {
      const colonCount = textRows.filter((r) => (r[0] || '').trim().endsWith(':')).length;
      if (colonCount >= Math.ceil(textRows.length / 2)) return true;
    }
    return false;
  }, [headers, textRows]);

  const numeric = useMemo(() => numericColumns(textRows), [textRows]);
  const columnAlign = (col: number): ColumnAlign =>
    alignments[col] ?? (numeric[col] ? 'right' : 'left');

  if (headers.length === 0 && textRows.length === 0) {
    return (
      <div className="my-4 w-full overflow-x-auto custom-scrollbar touch-scroll-x">
        <table className="w-full border-collapse text-[14.5px]">{children}</table>
      </div>
    );
  }

  if (isKeyValue) {
    const rows = headerNodes.length === 2 ? [headerNodes, ...richRows] : [headers, ...richRows];
    return (
      <div className="my-4 w-full overflow-x-auto custom-scrollbar touch-scroll-x">
        <dl className="m-0 grid grid-cols-1 gap-0">
          {rows.map((row, index) => (
            <div
              key={index}
              className="group/row grid grid-cols-1 sm:grid-cols-[minmax(6rem,14rem)_1fr] gap-0.5 sm:gap-4 px-3 py-2.5 rounded-lg hover:bg-[var(--color-bg-hover)]/40 transition-colors"
            >
              <dt className="m-0 text-[14px] font-medium leading-relaxed text-[var(--color-text-secondary)] break-words">
                {row[0]}
              </dt>
              <dd className="m-0 text-[14.5px] leading-relaxed text-[var(--color-text-primary)] break-words [&_.katex]:text-[1.04em]">
                {row[1]}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    );
  }

  const colCount = Math.max(
    headers.length,
    textRows.reduce((max, row) => Math.max(max, row.length), 0)
  );
  const hasSummaryLastRow =
    textRows.length >= 3 && SUMMARY_LABEL_RE.test((textRows[textRows.length - 1]?.[0] || '').trim());
  const effectiveVisibleCount = Math.min(visibleCount, textRows.length);
  const visibleTextRows = textRows.slice(0, effectiveVisibleCount);
  const remainingRows = textRows.length - visibleTextRows.length;

  return (
    <div className="my-4 w-full overflow-x-auto custom-scrollbar touch-scroll-x">
      <table className="w-full border-collapse text-[14.5px]">
        <thead className="md-table-head">
          <tr>
            {Array.from({ length: colCount }, (_, col) => (
              <th
                key={col}
                scope="col"
                className={cn(
                  'px-3 pb-2.5 pt-1 align-bottom text-[12px] font-semibold tracking-[0.01em] text-[var(--color-text-tertiary)]',
                  columnAlign(col) === 'center' && 'text-center',
                  columnAlign(col) === 'right' && 'text-right'
                )}
              >
                {headerNodes[col] ?? headers[col] ?? ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleTextRows.map((rowText, rowIndex) => {
            const cells = Array.isArray(richRows[rowIndex]) ? richRows[rowIndex] : rowText;
            const isSummaryRow = hasSummaryLastRow && rowIndex === textRows.length - 1;
            return (
              <tr
                key={rowIndex}
                className={cn(
                  'group/row transition-colors',
                  isSummaryRow
                    ? 'bg-[var(--color-bg-secondary)]/35 font-medium'
                    : 'hover:bg-[var(--color-bg-hover)]/40'
                )}
              >
                {Array.from({ length: colCount }, (_, col) => (
                  <TableCell
                    key={col}
                    nodes={cells[col] ?? ''}
                    numeric={numeric[col]}
                    align={columnAlign(col)}
                    className={isSummaryRow ? 'font-medium' : undefined}
                  />
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {remainingRows > 0 && (
        <div className="mt-2 flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-[var(--color-text-tertiary)]">
          <span>
            Showing {visibleTextRows.length} of {textRows.length} rows
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setVisibleCount((c) => c + TABLE_PAGE_SIZE)}
              className="rounded-md border border-[var(--color-border-subtle)] px-2 py-1 text-xs font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
            >
              Show {Math.min(TABLE_PAGE_SIZE, remainingRows)} more
            </button>
            <button
              type="button"
              onClick={() => setVisibleCount(textRows.length)}
              className="rounded-md px-2 py-1 text-xs font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
            >
              Show all
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
