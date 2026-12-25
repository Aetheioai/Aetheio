import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, ChevronRight, Copy } from 'lucide-react';
import { cn } from '../../lib/utils';
import { formatElapsedSeconds } from '../../utils/timer';
import { copyText } from '../../utils/clipboard';
import {
  subAgentTraceKey,
  useSubAgentTraceStore,
  type SubAgentTraceItem,
} from '../../store/useSubAgentTraceStore';
import { describeToolCall, isToolCallExpandable } from '../Chat/ToolCallBadge';
import { ToolMotionIcon } from '../ui/ToolMotionIcons';
import { MemoizedMarkdown } from '../message/MemoizedMarkdown';
import type { ToolCallItem } from '../../types';

const NEAR_BOTTOM_PX = 48;
const EMPTY_ITEMS: SubAgentTraceItem[] = [];

interface OverviewSubAgentViewProps {
  sessionId: string;
  batchId: string;
  agentId: string;
}

function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

function formatDuration(startedAt?: number, endedAt?: number, now?: number): string | null {
  if (!startedAt || startedAt <= 0) return null;
  const end = endedAt && endedAt >= startedAt ? endedAt : now;
  if (!end || end < startedAt) return null;
  const secs = Math.max(1, Math.round((end - startedAt) / 1000));
  return formatElapsedSeconds(secs);
}

function formatToolArgs(args: unknown): string {
  if (!args) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

const ToolEventRow: React.FC<{ tool: ToolCallItem }> = React.memo(({ tool }) => {
  const [open, setOpen] = useState(false);
  const meta = useMemo(() => describeToolCall(tool), [tool]);
  const isRunning = tool.status === 'executing';
  const isError = tool.status === 'error';
  const argsText = useMemo(() => (open ? formatToolArgs(tool.args) : ''), [open, tool.args]);
  const outputText = typeof tool.output === 'string' && tool.output.trim() ? tool.output : '';
  const hasDetail = isToolCallExpandable(tool);
  const duration =
    tool.startedAt && tool.startedAt > 0 && tool.endedAt && tool.endedAt >= tool.startedAt
      ? formatElapsedSeconds(Math.max(1, Math.round((tool.endedAt - tool.startedAt) / 1000)))
      : null;

  return (
    <div className="min-w-0">
      <button
        type="button"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? open : undefined}
        onClick={() => hasDetail && setOpen((prev) => !prev)}
        className={cn(
          'group/tool flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition-[background-color,transform] duration-150',
          hasDetail
            ? 'cursor-pointer hover:bg-[var(--color-bg-hover)]/55 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--color-brand-primary)]/45 active:scale-[0.995]'
            : 'cursor-default'
        )}
      >
        <span
          className={cn(
            'flex h-5 w-5 shrink-0 items-center justify-center rounded-md ring-1 ring-inset',
            isError
              ? 'bg-red-500/10 text-red-500 ring-red-500/15'
              : isRunning
                ? 'bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)] ring-[var(--color-brand-primary)]/15'
                : 'bg-[var(--color-bg-secondary)] text-[var(--color-text-tertiary)] ring-[var(--color-border-subtle)]'
          )}
        >
          <ToolMotionIcon kind={meta.iconKind} size={12.5} live={isRunning} />
        </span>

        <span className="min-w-0 flex-1 truncate text-[12px] leading-[1.4]">
          <span
            className={cn(
              'font-medium',
              isError ? 'text-red-600 dark:text-red-400' : 'text-[var(--color-text-primary)]/90'
            )}
          >
            {meta.label}
          </span>
          {meta.detail && (
            <span className="ml-1.5 text-[var(--color-text-tertiary)] font-normal">
              {meta.detail}
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
          {isError && (
            <span className="inline-flex items-center rounded-full bg-red-500/10 px-1.5 py-[3px] text-[10px] font-medium leading-none text-red-600 ring-1 ring-inset ring-red-500/15 dark:text-red-400">
              Error
            </span>
          )}
          {!isError && duration && <span>{duration}</span>}
          {hasDetail && (
            <ChevronRight
              size={11}
              className={cn(
                'opacity-40 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/tool:opacity-80',
                open && 'rotate-90 opacity-80'
              )}
            />
          )}
        </span>
      </button>

      {hasDetail && open && (
        <div className="anim-reveal-down ml-9 mb-2 mt-1 space-y-2.5 rounded-xl border border-[var(--color-border-subtle)]/80 bg-[var(--color-bg-secondary)]/55 p-2.5">
          {argsText && (
            <pre className="max-h-40 overflow-auto custom-scrollbar whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.55] text-[var(--color-text-tertiary)]">
              {argsText}
            </pre>
          )}
          {outputText && (
            <pre
              className={cn(
                'max-h-56 overflow-auto custom-scrollbar whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.55]',
                isError ? 'text-red-600/90 dark:text-red-400/90' : 'text-[var(--color-text-secondary)]'
              )}
            >
              {outputText}
            </pre>
          )}
        </div>
      )}
    </div>
  );
});
ToolEventRow.displayName = 'ToolEventRow';

const TraceBlock: React.FC<{ item: SubAgentTraceItem; sessionId: string }> = React.memo(
  ({ item, sessionId }) => {
    if (item.kind === 'tool') {
      return <ToolEventRow tool={item.tool} />;
    }
    if (item.kind === 'thought') {
      return (
        <div className="rounded-xl border border-[var(--color-border-subtle)]/70 bg-[var(--color-bg-secondary)]/45 px-3 py-2">
          <p className="whitespace-pre-wrap break-words text-[12px] leading-[1.6] text-[var(--color-text-tertiary)]">
            {item.text}
          </p>
        </div>
      );
    }
    return (
      <div className="markdown-body max-w-full break-words px-1.5 text-[12.5px] leading-[1.65] text-[var(--color-text-primary)]/90">
        <MemoizedMarkdown content={item.text} workspaceSessionId={sessionId} />
      </div>
    );
  }
);
TraceBlock.displayName = 'TraceBlock';

export const OverviewSubAgentView: React.FC<OverviewSubAgentViewProps> = ({
  sessionId,
  batchId,
  agentId,
}) => {
  const key = subAgentTraceKey(sessionId, batchId, agentId);
  const entry = useSubAgentTraceStore((state) => state.entries[key]);
  const meta = entry?.meta;
  const config = entry?.config;
  const items = entry?.items ?? EMPTY_ITEMS;

  const configSummary = useMemo(() => {
    if (!config) return '';
    const parts: string[] = [];
    if (config.provider) {
      parts.push(config.openRouterTag ? `${config.provider} (${config.openRouterTag})` : config.provider);
    }
    if (config.model) parts.push(config.model);
    if (config.reasoning) parts.push(`reasoning: ${config.reasoning}`);
    return parts.join(' · ');
  }, [config]);

  const isRunning = meta?.status === 'running';
  const isFailed = meta?.status === 'failed';
  const isCancelled = meta?.status === 'cancelled';
  const isCompleted = meta?.status === 'completed';
  const now = useLiveNow(Boolean(isRunning && meta?.startedAt && meta.startedAt > 0));

  const [promptOpen, setPromptOpen] = useState(false);
  const [copiedReport, setCopiedReport] = useState(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  // OverviewPanel reuses this component across tab/session switches without a key.
  useEffect(() => {
    window.clearTimeout(copyTimerRef.current);
    setPromptOpen(false);
    setCopiedReport(false);
    setShowJumpToBottom(false);
    stickRef.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [key]);

  useEffect(() => {
    if (!isRunning) {
      setShowJumpToBottom(false);
    }
  }, [isRunning]);

  const title = (meta?.label || '').trim() || (meta?.task || '').trim() || 'Sub-agent';
  const duration = formatDuration(meta?.startedAt, meta?.endedAt, isRunning ? now : undefined);
  const stateLabel = isRunning
    ? (meta?.activity || '').trim() || 'Running'
    : isFailed
      ? 'Failed'
      : isCancelled
        ? 'Cancelled'
        : meta?.status === 'completed'
          ? 'Done'
          : '';

  const showReport = useMemo(() => {
    const report = meta?.report?.trim();
    if (!report) return false;
    const lastText = [...items].reverse().find((item) => item.kind === 'text');
    if (lastText && lastText.kind === 'text' && lastText.text.trim() === report) {
      return false;
    }
    return true;
  }, [meta?.report, items]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickRef.current = true;
    setShowJumpToBottom(false);
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    stickRef.current = nearBottom;
    setShowJumpToBottom(!nearBottom && Boolean(isRunning));
  }, [isRunning]);

  const updateSignature = entry?.updatedAt ?? 0;
  useEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [items, updateSignature, key]);

  const handleCopyReport = async () => {
    if (!meta?.report) return;
    if (!(await copyText(meta.report))) return;
    setCopiedReport(true);
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedReport(false), 2000);
  };

  const hasPrompt = Boolean(meta?.task && meta.task.trim());

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-[var(--color-bg-primary)]">
      {/* Status header */}
      <div className="shrink-0 px-3.5 pb-2.5 pt-3.5">
        <div className="rounded-2xl border border-[var(--color-border-subtle)]/90 bg-[var(--color-bg-secondary)]/55 px-3 py-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-2.5">
              <span
                className={cn(
                  'mt-px flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset',
                  isRunning && 'bg-[var(--color-brand-primary)]/10 ring-[var(--color-brand-primary)]/15',
                  isCompleted && 'bg-emerald-500/10 ring-emerald-500/15',
                  isFailed && 'bg-red-500/10 ring-red-500/15',
                  isCancelled && 'bg-[var(--color-bg-hover)] ring-[var(--color-border-subtle)]',
                  !meta && 'bg-[var(--color-bg-hover)] ring-[var(--color-border-subtle)]'
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'inline-block h-1.5 w-1.5 shrink-0 rounded-full',
                    isRunning && 'animate-pulse bg-[var(--color-brand-primary)] motion-reduce:animate-none',
                    isCompleted && 'bg-emerald-500',
                    isFailed && 'bg-red-500',
                    isCancelled && 'bg-[var(--color-text-tertiary)]/55',
                    !meta && 'bg-[var(--color-text-tertiary)]/40'
                  )}
                />
              </span>
              <div className="min-w-0">
                <p className="truncate text-[13px] font-medium leading-[1.4] text-[var(--color-text-primary)]">
                  {title}
                </p>
                {configSummary && (
                  <p className="mt-0.5 truncate text-[11px] leading-[1.4] text-[var(--color-text-tertiary)]">
                    {configSummary}
                  </p>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 pt-0.5 text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
              {stateLabel && (
                <span
                  className={cn(
                    'inline-flex items-center rounded-full px-1.5 py-[3px] text-[10px] font-medium leading-none ring-1 ring-inset',
                    isRunning && 'bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)] ring-[var(--color-brand-primary)]/15',
                    isCompleted && 'bg-emerald-500/10 text-emerald-700 ring-emerald-500/15 dark:text-emerald-300',
                    isFailed && 'bg-red-500/10 text-red-600 ring-red-500/15 dark:text-red-400',
                    isCancelled && 'bg-[var(--color-bg-hover)] text-[var(--color-text-tertiary)] ring-[var(--color-border-subtle)]'
                  )}
                >
                  {stateLabel}
                </span>
              )}
              {duration && <span>{duration}</span>}
            </div>
          </div>
        </div>
      </div>

      {/* Live Activity Stream */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-3.5 pb-4 pt-1 space-y-3"
      >
        {hasPrompt && (
          <div className="min-w-0">
            <button
              type="button"
              aria-expanded={promptOpen}
              onClick={() => setPromptOpen((prev) => !prev)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-medium text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)]/60 hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--color-brand-primary)]/45"
            >
              <ChevronRight
                size={12}
                className={cn(
                  'transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
                  promptOpen && 'rotate-90'
                )}
              />
              <span>Prompt</span>
            </button>
            {promptOpen && (
              <div className="anim-reveal-down mt-1.5 rounded-xl border border-[var(--color-border-subtle)]/80 bg-[var(--color-bg-secondary)]/45 px-3 py-2.5">
                <p className="whitespace-pre-wrap break-words text-[12px] leading-[1.6] text-[var(--color-text-tertiary)]">
                  {meta?.task}
                </p>
              </div>
            )}
          </div>
        )}

        {items.length > 0 && (
          <div className="space-y-1.5">
            {items.map((item) => (
              <TraceBlock key={item.id} item={item} sessionId={sessionId} />
            ))}
          </div>
        )}

        {isRunning && items.length === 0 && (
          <div className="flex items-center gap-2 rounded-xl border border-[var(--color-border-subtle)]/80 bg-[var(--color-bg-secondary)]/45 px-3 py-2.5">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--color-brand-primary)] motion-reduce:animate-none"
            />
            <p className="text-[12.5px] thinking-shimmer-text">
              {stateLabel || 'Starting'}…
            </p>
          </div>
        )}

        {!isRunning && items.length === 0 && !showReport && !meta?.error && (
          <p className="rounded-xl border border-[var(--color-border-subtle)]/80 bg-[var(--color-bg-secondary)]/45 px-3 py-2.5 text-[12.5px] text-[var(--color-text-tertiary)]">
            No live activity recorded for this run.
          </p>
        )}

        {meta?.error && (
          <div className="rounded-xl border border-red-500/15 bg-red-500/5 px-3 py-2.5">
            <p className="whitespace-pre-wrap break-words text-[12.5px] leading-[1.6] text-red-600 dark:text-red-400">
              {meta.error}
            </p>
          </div>
        )}

        {showReport && meta?.report && (
          <div className="rounded-2xl border border-[var(--color-border-subtle)]/90 bg-[var(--color-bg-secondary)]/45 p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-[var(--color-text-secondary)]">
                Final report
              </span>
              <button
                type="button"
                onClick={handleCopyReport}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--color-bg-primary)]/80 px-2 py-1 text-[11px] font-medium text-[var(--color-text-tertiary)] ring-1 ring-inset ring-[var(--color-border-subtle)] transition-[background-color,color,transform] duration-150 hover:text-[var(--color-text-primary)] hover:ring-[var(--color-border)] active:scale-95 focus-visible:outline-none focus-visible:ring-[var(--color-brand-primary)]/45"
              >
                {copiedReport ? <Check size={11} /> : <Copy size={11} />}
                {copiedReport ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="markdown-body max-w-full break-words text-[12.5px] leading-[1.65] text-[var(--color-text-secondary)]">
              <MemoizedMarkdown content={meta.report} workspaceSessionId={sessionId} />
            </div>
          </div>
        )}
      </div>

      {showJumpToBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          aria-label="Jump to latest activity"
          className="anim-pop absolute bottom-4 right-4 inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--color-text-secondary)] shadow-[0_8px_24px_-10px_rgba(0,0,0,0.28)] transition-[color,transform] duration-150 hover:-translate-y-0.5 hover:text-[var(--color-text-primary)] active:scale-95"
        >
          <ArrowDown size={11} />
          Latest
        </button>
      )}
    </div>
  );
};
