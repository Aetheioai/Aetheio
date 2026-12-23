import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, FileCode2 } from 'lucide-react';
import { cn } from '../../lib/utils';
import { copyText } from '../../utils/clipboard';
import { parseUnifiedDiffLines } from '../../store/useSessionDiffStore';

const DIFF_PAGE_SIZE = 400;

interface WorkspaceDiffViewerProps {
  path: string;
  diffText: string;
  statusLabel?: string;
  additions?: number;
  deletions?: number;
  onOpenSource?: () => void;
  /** Embedded mode omits the outer header & flex-1 scroll wrapper for accordion rows. */
  embedded?: boolean;
}

type ParsedLine = ReturnType<typeof parseUnifiedDiffLines>[number];

function isBinaryDiff(diffText: string): boolean {
  if (!diffText) return false;
  return (
    diffText.includes('\0') ||
    /^Binary files .+ differ$/m.test(diffText) ||
    /^GIT binary patch$/m.test(diffText)
  );
}

function emptyDiffMessage(statusLabel?: string): string {
  const lower = statusLabel?.toLowerCase() ?? '';
  if (lower === 'added') return 'New file with no textual diff to display.';
  if (lower === 'deleted') return 'File was deleted.';
  if (lower === 'renamed') return 'File was renamed with no content changes.';
  return 'No textual diff available for this file.';
}

const DiffLineRow = memo<{ line: ParsedLine }>(({ line }) => {
  if (line.type === 'hunk') {
    return (
      <div className="diff-row-virtual mt-1 first:mt-0 border-y border-[var(--color-border-subtle)]/70 bg-[var(--color-bg-secondary)]/85 px-3 py-1 text-[10.5px] font-mono text-[var(--color-text-tertiary)] select-none">
        {line.text}
      </div>
    );
  }
  const isAdd = line.type === 'add';
  const isDel = line.type === 'del';
  return (
    <div
      className={cn(
        'diff-row-virtual flex items-stretch',
        isAdd && 'bg-emerald-500/[0.09] dark:bg-emerald-500/[0.12] text-emerald-950 dark:text-emerald-100',
        isDel && 'bg-red-500/[0.09] dark:bg-red-500/[0.12] text-red-950 dark:text-red-100',
        !isAdd && !isDel && 'text-[var(--color-text-secondary)]'
      )}
    >
      <span className="w-10 shrink-0 select-none pr-2 pl-2 text-right text-[10px] tabular-nums text-[var(--color-text-tertiary)]/65">
        {line.oldLine ?? ''}
      </span>
      <span className="w-10 shrink-0 select-none pr-2 text-right text-[10px] tabular-nums text-[var(--color-text-tertiary)]/65 border-r border-[var(--color-border-subtle)]/50">
        {line.newLine ?? ''}
      </span>
      <span
        className={cn(
          'w-5 shrink-0 select-none text-center font-semibold',
          isAdd && 'text-emerald-700 dark:text-emerald-400',
          isDel && 'text-red-700 dark:text-red-400',
          !isAdd && !isDel && 'text-transparent'
        )}
      >
        {isAdd ? '+' : isDel ? '−' : ' '}
      </span>
      <span className="whitespace-pre pr-4">{line.text || ' '}</span>
    </div>
  );
});

export const WorkspaceDiffViewer: React.FC<WorkspaceDiffViewerProps> = ({
  path,
  diffText,
  statusLabel,
  additions,
  deletions,
  onOpenSource,
  embedded = false,
}) => {
  const [copied, setCopied] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(DIFF_PAGE_SIZE);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setVisibleLimit(DIFF_PAGE_SIZE);
  }, [path, diffText]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const binary = useMemo(() => isBinaryDiff(diffText), [diffText]);
  const lines = useMemo(
    () => (binary ? [] : parseUnifiedDiffLines(diffText)),
    [binary, diffText]
  );

  const counts = useMemo(() => {
    if (typeof additions === 'number' && typeof deletions === 'number') {
      return { additions, deletions };
    }
    let add = 0;
    let del = 0;
    for (const line of lines) {
      if (line.type === 'add') add++;
      else if (line.type === 'del') del++;
    }
    return { additions: add, deletions: del };
  }, [lines, additions, deletions]);

  const visibleLines = useMemo(
    () => (lines.length > visibleLimit ? lines.slice(0, visibleLimit) : lines),
    [lines, visibleLimit]
  );
  const remaining = lines.length - visibleLines.length;

  const handleCopy = async () => {
    if (!diffText) return;
    if (await copyText(diffText)) {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    }
  };

  const renderEmptyNotice = (message: string) => (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-6 text-center text-[11.5px] text-[var(--color-text-tertiary)]">
      <span>{message}</span>
      {onOpenSource && (
        <button
          type="button"
          onClick={onOpenSource}
          className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
        >
          <FileCode2 size={11.5} strokeWidth={1.8} />
          Open file
        </button>
      )}
    </div>
  );

  const diffBody = binary
    ? renderEmptyNotice('Binary file changed — inline diff is not available.')
    : lines.length === 0
      ? renderEmptyNotice(emptyDiffMessage(statusLabel))
      : (
        <div
          className={cn(
            embedded ? 'min-w-0 overflow-x-auto custom-scrollbar' : 'flex-1 min-h-0 min-w-0 overflow-auto custom-scrollbar',
            'font-mono text-[11px] leading-[1.58]'
          )}
        >
          <div className="min-w-max py-1">
            {visibleLines.map((line, index) => (
              <DiffLineRow key={index} line={line} />
            ))}
          </div>
          {remaining > 0 && (
            <div className="sticky left-0 flex flex-wrap items-center gap-1.5 border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/85 px-3 py-2 text-[10.5px] font-sans">
              <span className="text-[var(--color-text-tertiary)] tabular-nums">
                Showing {visibleLines.length} of {lines.length} lines
              </span>
              <button
                type="button"
                onClick={() => setVisibleLimit((limit) => limit + DIFF_PAGE_SIZE)}
                className="rounded px-2 py-0.5 text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer font-medium transition-colors"
              >
                Show {Math.min(DIFF_PAGE_SIZE, remaining)} more
              </button>
              <button
                type="button"
                onClick={() => setVisibleLimit(lines.length)}
                className="rounded px-2 py-0.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
              >
                Show all
              </button>
              {onOpenSource && (
                <button
                  type="button"
                  onClick={onOpenSource}
                  className="ml-auto inline-flex items-center gap-1 rounded px-2 py-0.5 text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
                >
                  <FileCode2 size={11} strokeWidth={1.8} />
                  Open file
                </button>
              )}
            </div>
          )}
        </div>
      );

  if (embedded) {
    return diffBody;
  }

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col">
      <div className="shrink-0 flex items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] px-3 py-1.5">
        <div className="min-w-0 flex items-center gap-2 text-[10.5px]">
          {statusLabel && (
            <span className="font-medium text-[var(--color-text-secondary)]">{statusLabel}</span>
          )}
          <span
            className={cn(
              'font-mono tabular-nums',
              counts.additions > 0
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-[var(--color-text-tertiary)]/50'
            )}
          >
            +{counts.additions}
          </span>
          <span
            className={cn(
              'font-mono tabular-nums',
              counts.deletions > 0
                ? 'text-red-700 dark:text-red-400'
                : 'text-[var(--color-text-tertiary)]/50'
            )}
          >
            -{counts.deletions}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {onOpenSource && (
            <button
              type="button"
              onClick={onOpenSource}
              title={`Open ${path}`}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--color-text-tertiary)] transition-colors duration-150 hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer"
            >
              <FileCode2 size={11} strokeWidth={1.8} />
              Source
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            disabled={!diffText || binary}
            title={binary ? 'Binary diff cannot be copied' : 'Copy diff'}
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--color-text-tertiary)] transition-colors duration-150 hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] disabled:opacity-40 cursor-pointer"
          >
            {copied ? (
              <Check size={11} className="text-[var(--color-brand-primary)]" />
            ) : (
              <Copy size={11} />
            )}
            {copied ? 'Copied' : 'Copy diff'}
          </button>
        </div>
      </div>

      {diffBody}
    </div>
  );
};
