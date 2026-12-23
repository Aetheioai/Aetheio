/**
 * Answer blocks: compare, stats and timeline fences.
 *
 * These cover the three shapes a plain table serves badly — a two-way
 * trade-off, a row of key figures, and a dated sequence. They share one
 * line-based format (`Label | A | B`, never JSON) so a partially streamed
 * fence degrades cleanly instead of dumping source at the reader.
 */
import React, { useContext, useMemo } from 'react';
import { RenderContext } from '../RenderContext';
import { InlineMarkdown } from '../MarkdownRenderers';

const KEY_LINE = /^(title|header)\s*:\s*(.+)$/i;
const TABLE_DELIMITER = /^\|?\s*:?-{3,}[:\s|-]*$/;
const BULLET = /^[-*+]\s+/;

/** Split a row on unescaped pipes; a `\|` stays inside its cell. */
export function splitRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);

  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (text[i] === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += text[i];
  }
  cells.push(current.trim());
  return cells;
}

function scanFence(code: string): {
  title: string | null;
  header: string[] | null;
  rows: string[][];
} {
  let title: string | null = null;
  let header: string[] | null = null;
  const rows: string[][] = [];

  for (const raw of code.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || TABLE_DELIMITER.test(line)) continue;

    const key = KEY_LINE.exec(line);
    if (key) {
      const k = key[1].toLowerCase();
      if (k === 'title' && !title) title = key[2].trim();
      else if (k === 'header' && !header) header = splitRow(key[2]);
      continue;
    }

    const cells = splitRow(line.replace(BULLET, ''));
    if (cells.length >= 2) rows.push(cells);
  }

  return { title, header, rows };
}

interface CompareRow {
  label: string;
  left: string;
  right: string;
}

interface ParsedCompare {
  title: string | null;
  leftHeader: string;
  rightHeader: string;
  rows: CompareRow[];
}

export function parseCompareFence(code: string): ParsedCompare | null {
  const { title, header, rows } = scanFence(code);
  if (!header || header.length < 2 || !header[0] || !header[1]) return null;

  const parsedRows: CompareRow[] = [];
  for (const cells of rows) {
    if (cells.length >= 3 && cells[0] && cells[1]) {
      parsedRows.push({
        label: cells[0],
        left: cells[1],
        right: cells.slice(2).join(' | '),
      });
    }
  }

  if (parsedRows.length < 2) return null;
  return { title, leftHeader: header[0], rightHeader: header[1], rows: parsedRows };
}

export const CompareRenderer: React.FC<{ code: string; title?: string | null }> = ({ code, title: titleAttr }) => {
  const parsed = useMemo(() => parseCompareFence(code), [code]);

  if (!parsed) return <MissingFence code={code} />;
  const title = parsed.title || titleAttr;

  return (
    <div className="my-4 rounded-2xl bg-[var(--color-bg-secondary)]/50 overflow-hidden">
      {title && (
        <div className="px-4 pt-3 text-[13px] font-medium leading-snug text-[var(--color-text-secondary)]">
          <InlineMarkdown content={title} />
        </div>
      )}
      <div className="overflow-x-auto custom-scrollbar touch-scroll-x px-2 pb-2.5 pt-1">
        <table className="w-full table-fixed border-collapse">
          <thead className="md-table-head">
            <tr>
              <th scope="col" className="w-[30%] px-2.5 pb-2 pt-2">
                <span className="sr-only">Attribute</span>
              </th>
              <th scope="col" className="px-2.5 pb-2 pt-2 text-left text-[12px] font-semibold text-[var(--color-text-primary)]">
                <InlineMarkdown content={parsed.leftHeader} />
              </th>
              <th scope="col" className="px-2.5 pb-2 pt-2 text-left text-[12px] font-semibold text-[var(--color-text-primary)]">
                <InlineMarkdown content={parsed.rightHeader} />
              </th>
            </tr>
          </thead>
          <tbody>
            {parsed.rows.map((row, index) => (
              <tr key={index} className="align-top hover:bg-[var(--color-bg-hover)]/45 transition-colors">
                <th
                  scope="row"
                  className="px-2.5 py-2 text-left text-[12.5px] font-medium leading-relaxed text-[var(--color-text-secondary)] break-words"
                >
                  <InlineMarkdown content={row.label} />
                </th>
                <td className="px-2.5 py-2 text-[14px] leading-relaxed text-[var(--color-text-primary)] break-words">
                  <InlineMarkdown content={row.left} />
                </td>
                <td className="px-2.5 py-2 text-[14px] leading-relaxed text-[var(--color-text-primary)] break-words">
                  <InlineMarkdown content={row.right} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

interface StatItem {
  label: string;
  value: string;
  delta?: string;
}

interface ParsedStats {
  title: string | null;
  items: StatItem[];
}

export function parseStatsFence(code: string): ParsedStats | null {
  const { title, rows } = scanFence(code);
  const items: StatItem[] = [];
  for (const cells of rows) {
    if (cells.length >= 2 && cells[0] && cells[1]) {
      items.push({
        label: cells[0],
        value: cells[1],
        delta: cells.slice(2).join(' | ') || undefined,
      });
    }
  }

  if (items.length < 2) return null;
  return { title, items };
}

export const StatsRenderer: React.FC<{ code: string; title?: string | null }> = ({ code, title: titleAttr }) => {
  const parsed = useMemo(() => parseStatsFence(code), [code]);

  if (!parsed) return <MissingFence code={code} />;
  const title = parsed.title || titleAttr;

  return (
    <div className="my-4 rounded-2xl bg-[var(--color-bg-secondary)]/50 px-4 py-3.5">
      {title && (
        <div className="mb-3 text-[13px] font-medium leading-snug text-[var(--color-text-secondary)]">
          <InlineMarkdown content={title} />
        </div>
      )}
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3">
        {parsed.items.map((item, index) => (
          <div key={index} className="min-w-0">
            <div className="text-[11.5px] font-medium leading-snug text-[var(--color-text-tertiary)] break-words">
              <InlineMarkdown content={item.label} />
            </div>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <span className="text-[1.3rem] font-medium leading-none tracking-[-0.02em] tabular-nums text-[var(--color-text-primary)] break-words">
                <InlineMarkdown content={item.value} />
              </span>
              {item.delta && (
                <span className="text-[11px] font-medium tabular-nums leading-none text-[var(--color-text-secondary)]">
                  <InlineMarkdown content={item.delta} />
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

interface TimelineEvent {
  when: string;
  what: string;
}

interface ParsedTimeline {
  title: string | null;
  events: TimelineEvent[];
}

export function parseTimelineFence(code: string): ParsedTimeline | null {
  const { title, rows } = scanFence(code);
  const events: TimelineEvent[] = [];
  for (const cells of rows) {
    if (cells.length >= 2 && cells[0] && cells[1]) {
      events.push({ when: cells[0], what: cells.slice(1).join(' | ') });
    }
  }

  if (events.length < 2) return null;
  return { title, events };
}

export const TimelineRenderer: React.FC<{ code: string; title?: string | null }> = ({ code, title: titleAttr }) => {
  const parsed = useMemo(() => parseTimelineFence(code), [code]);

  if (!parsed) return <MissingFence code={code} />;
  const title = parsed.title || titleAttr;

  return (
    <div className="my-4">
      {title && (
        <div className="mb-2.5 text-[13px] font-medium leading-snug text-[var(--color-text-secondary)]">
          <InlineMarkdown content={title} />
        </div>
      )}
      <ol className="m-0 p-0 list-none space-y-2.5">
        {parsed.events.map((event, index) => (
          <li key={index} className="grid grid-cols-[minmax(4.5rem,6rem)_1fr] items-baseline gap-x-4">
            <div className="text-right text-[12px] font-medium leading-snug tabular-nums text-[var(--color-text-tertiary)] break-words">
              {event.when}
            </div>
            <div className="min-w-0 text-[14.5px] leading-relaxed text-[var(--color-text-primary)]">
              <InlineMarkdown content={event.what} />
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
};

function MissingFence({ code }: { code: string }) {
  const { isStreaming } = useContext(RenderContext);
  if (isStreaming) return null;
  return (
    <pre className="my-3 overflow-x-auto rounded-xl bg-[var(--color-bg-secondary)]/60 p-3.5 text-[13px] leading-relaxed text-[var(--color-text-primary)] custom-scrollbar">
      <code>{code}</code>
    </pre>
  );
}
