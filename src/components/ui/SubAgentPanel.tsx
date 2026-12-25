import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, Copy, Layers } from 'lucide-react';
import type { SubAgentRun } from '../../types';
import { cn } from '../../lib/utils';
import { formatElapsedSeconds } from '../../utils/timer';
import { copyText } from '../../utils/clipboard';
import { useOverviewTabsStore } from '../../store/useOverviewTabsStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useSubAgentTraceStore } from '../../store/useSubAgentTraceStore';
import { MemoizedMarkdown } from '../message/MemoizedMarkdown';

interface SubAgentBatch {
  batchId: string;
  total: number;
  agents: SubAgentRun[];
}

function groupByBatch(runs: readonly SubAgentRun[]): SubAgentBatch[] {
  const batches: SubAgentBatch[] = [];
  const byId = new Map<string, SubAgentBatch>();
  for (const run of runs) {
    let batch = byId.get(run.batchId);
    if (!batch) {
      batch = { batchId: run.batchId, total: run.batchTotal || 1, agents: [] };
      byId.set(run.batchId, batch);
      batches.push(batch);
    }
    if (run.batchTotal && run.batchTotal > batch.total) {
      batch.total = run.batchTotal;
    }
    batch.agents.push(run);
  }
  for (const batch of batches) {
    if (batch.agents.length > batch.total) {
      batch.total = batch.agents.length;
    }
  }
  return batches;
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

const StatusDot: React.FC<{ status: SubAgentRun['status'] }> = ({ status }) => (
  <span
    aria-hidden="true"
    className={cn(
      'flex h-5 w-5 shrink-0 items-center justify-center rounded-md ring-1 ring-inset',
      status === 'running' && 'bg-[var(--color-brand-primary)]/10 ring-[var(--color-brand-primary)]/20',
      status === 'completed' && 'bg-emerald-500/10 ring-emerald-500/15',
      status === 'failed' && 'bg-red-500/10 ring-red-500/15',
      status === 'cancelled' && 'bg-[var(--color-bg-hover)] ring-[var(--color-border-subtle)]'
    )}
  >
    <span
      className={cn(
        'h-1.5 w-1.5 rounded-full',
        status === 'running' && 'animate-pulse bg-[var(--color-brand-primary)] motion-reduce:animate-none',
        status === 'completed' && 'bg-emerald-500',
        status === 'failed' && 'bg-red-500',
        status === 'cancelled' && 'bg-[var(--color-text-tertiary)]/55'
      )}
    />
  </span>
);

const SubAgentRow: React.FC<{
  agent: SubAgentRun;
  now: number;
  workspaceSessionId?: string;
}> = React.memo(({ agent, now, workspaceSessionId }) => {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const detailsId = useId();

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const isRunning = agent.status === 'running';
  const isFailed = agent.status === 'failed';
  const isCancelled = agent.status === 'cancelled';
  const title = (agent.label || '').trim() || (agent.task || '').trim() || 'Sub-agent';
  const hasTask = Boolean(agent.task && agent.task.trim() !== title);
  const hasReport = Boolean(agent.report && agent.report.trim());
  const hasError = Boolean(agent.error && agent.error.trim());
  const opensSidebar = Boolean(workspaceSessionId);
  const hasDetail = opensSidebar || hasTask || hasReport || hasError;
  const duration = formatDuration(agent.startedAt, agent.endedAt, isRunning ? now : undefined);

  const activityText = isRunning ? (agent.activity || '').trim() : '';
  const stateLabel = isRunning
    ? 'Running'
    : isFailed
      ? 'Failed'
      : isCancelled
        ? 'Cancelled'
        : null;

  const handleClick = () => {
    if (!hasDetail) return;
    if (workspaceSessionId) {
      useSubAgentTraceStore.getState().setMeta(workspaceSessionId, agent);
      useOverviewTabsStore.getState().openSubAgentTab(workspaceSessionId, {
        batchId: agent.batchId,
        id: agent.id,
        title,
      });
      useWorkspaceStore.getState().setPanelOpen(true);
      return;
    }
    setExpanded((prev) => !prev);
  };

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    const text = agent.report || agent.error || '';
    if (!text) return;
    if (!(await copyText(text))) return;
    setCopied(true);
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="min-w-0">
      <button
        type="button"
        disabled={!hasDetail}
        aria-label={opensSidebar ? `Open ${title} in sidebar` : undefined}
        aria-expanded={!opensSidebar && hasDetail ? expanded : undefined}
        aria-controls={!opensSidebar && hasDetail ? detailsId : undefined}
        onClick={handleClick}
        className={cn(
          'group/subagent flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-[background-color,box-shadow,transform] duration-150',
          hasDetail
            ? 'cursor-pointer hover:bg-[var(--color-bg-hover)]/55 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--color-brand-primary)]/45 active:scale-[0.995]'
            : 'cursor-default'
        )}
      >
        <StatusDot status={agent.status} />

        <span className="min-w-0 flex-1">
          <span
            className={cn(
              'block truncate text-[12.5px] font-medium leading-[1.4]',
              isFailed
                ? 'text-red-600 dark:text-red-400'
                : 'text-[var(--color-text-primary)]/90'
            )}
          >
            {title}
          </span>
          {activityText && (
            <span className="mt-0.5 block truncate text-[11px] leading-[1.4] text-[var(--color-text-tertiary)]">
              {activityText}
            </span>
          )}
          {!isRunning && isFailed && hasError && !expanded && (
            <span className="mt-0.5 block truncate text-[11px] leading-[1.4] text-red-600/80 dark:text-red-400/80">
              {agent.error}
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1.5">
          {stateLabel && (
            <span
              className={cn(
                'inline-flex items-center rounded-full px-1.5 py-[3px] text-[10px] font-medium leading-none ring-1 ring-inset',
                isRunning && 'bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)] ring-[var(--color-brand-primary)]/15',
                isFailed && 'bg-red-500/10 text-red-600 ring-red-500/15 dark:text-red-400',
                isCancelled && 'bg-[var(--color-bg-hover)] text-[var(--color-text-tertiary)] ring-[var(--color-border-subtle)]'
              )}
            >
              {stateLabel}
            </span>
          )}
          {duration && (
            <span className="text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
              {duration}
            </span>
          )}
          {!stateLabel && !duration && (
            <span className="text-[11px] text-[var(--color-text-tertiary)]">Done</span>
          )}
          {hasDetail && (
            <ChevronRight
              size={12}
              className={cn(
                'opacity-40 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/subagent:opacity-80 motion-reduce:transition-none',
                !opensSidebar && expanded && 'rotate-90 opacity-80'
              )}
            />
          )}
        </span>
      </button>

      {!opensSidebar && hasDetail && (
        <div
          id={detailsId}
          inert={!expanded}
          aria-hidden={!expanded}
          className={cn(
            'grid transition-[grid-template-rows] duration-[200ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
            expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
          )}
        >
          <div className={cn('min-h-0 overflow-hidden', !expanded && 'invisible')}>
            <div className="mb-1.5 ml-9 mt-1 space-y-2.5 rounded-xl border border-[var(--color-border-subtle)]/80 bg-[var(--color-bg-primary)]/65 p-3">
              {hasTask && (
                <p className="whitespace-pre-wrap break-words text-[12px] leading-[1.55] text-[var(--color-text-tertiary)]">
                  {agent.task}
                </p>
              )}

              {hasError && (
                <p className="whitespace-pre-wrap break-words text-[12.5px] leading-[1.55] text-red-600 dark:text-red-400">
                  {agent.error}
                </p>
              )}

              {hasReport && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[var(--color-text-tertiary)]">
                      Report
                    </span>
                    <button
                      type="button"
                      onClick={handleCopy}
                      title="Copy report"
                      aria-label="Copy sub-agent report"
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--color-brand-primary)]/45"
                    >
                      {copied ? <Check size={11} /> : <Copy size={11} />}
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div className="markdown-body max-h-96 overflow-y-auto custom-scrollbar pr-1 text-[13px] leading-[1.6] text-[var(--color-text-secondary)]">
                    <MemoizedMarkdown content={agent.report!} workspaceSessionId={workspaceSessionId} />
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
SubAgentRow.displayName = 'SubAgentRow';

export const SubAgentPanel: React.FC<{
  subAgents?: SubAgentRun[];
  workspaceSessionId?: string;
}> = React.memo(({ subAgents, workspaceSessionId }) => {
  const hasRuns = Boolean(subAgents && subAgents.length > 0);
  const batches = useMemo(() => (subAgents ? groupByBatch(subAgents) : []), [subAgents]);
  // Status alone decides liveness: a reloaded turn can settle while a row is
  // still marked running, and gating on isLoading froze every duration.
  const anyRunning = Boolean(
    subAgents?.some((agent) => agent.status === 'running' && agent.startedAt && agent.startedAt > 0)
  );
  const now = useLiveNow(anyRunning);

  if (!hasRuns) return null;

  return (
    <section aria-label="Sub-agents" className="my-2 w-full max-w-full space-y-2">
      {batches.map((batch) => {
        const effectiveTotal = Math.max(batch.total, batch.agents.length);
        const showBatchHeader = effectiveTotal > 1;
        const completedCount = batch.agents.filter((a) => a.status === 'completed').length;
        const failedCount = batch.agents.filter((a) => a.status === 'failed').length;
        const cancelledCount = batch.agents.filter((a) => a.status === 'cancelled').length;
        const runningCount = batch.agents.filter((a) => a.status === 'running').length;
        const settledCount = completedCount + failedCount + cancelledCount;
        const batchRunning = runningCount > 0;

        const plural = (n: number) => (n === 1 ? 'sub-agent' : 'sub-agents');
        let summary: string;
        if (batchRunning) {
          summary =
            failedCount > 0 || cancelledCount > 0
              ? `${settledCount}/${effectiveTotal} finished`
              : `${settledCount}/${effectiveTotal} ${plural(effectiveTotal)} done`;
        } else if (completedCount === effectiveTotal) {
          summary = `${completedCount} ${plural(completedCount)} done`;
        } else if (failedCount === effectiveTotal) {
          summary = `${failedCount} ${plural(failedCount)} failed`;
        } else if (cancelledCount === effectiveTotal) {
          summary = `${cancelledCount} ${plural(cancelledCount)} cancelled`;
        } else {
          const parts: string[] = [];
          if (completedCount > 0) parts.push(`${completedCount}/${effectiveTotal} done`);
          if (failedCount > 0) parts.push(`${failedCount} failed`);
          if (cancelledCount > 0) parts.push(`${cancelledCount} cancelled`);
          summary = parts.length > 0 ? parts.join(' · ') : `${effectiveTotal} ${plural(effectiveTotal)}`;
        }

        const earliestStart = batch.agents.reduce<number | undefined>(
          (min, a) => (a.startedAt && a.startedAt > 0 && (!min || a.startedAt < min) ? a.startedAt : min),
          undefined
        );
        const latestEnd = batchRunning
          ? undefined
          : batch.agents.reduce<number | undefined>(
              (max, a) => (a.endedAt && (!max || a.endedAt > max) ? a.endedAt : max),
              undefined
            );
        const batchDuration = formatDuration(earliestStart, latestEnd, batchRunning ? now : undefined);

        return (
          <div
            key={batch.batchId}
            className="w-full min-w-0 overflow-hidden rounded-2xl border border-[var(--color-border-subtle)]/90 bg-[var(--color-bg-secondary)]/55"
          >
            {showBatchHeader && (
              <div className="border-b border-[var(--color-border-subtle)]/70 px-3 py-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--color-bg-primary)]/80 text-[var(--color-text-tertiary)] ring-1 ring-[var(--color-border-subtle)]">
                      <Layers size={11} strokeWidth={1.9} />
                    </span>
                    <span className="text-[11.5px] font-medium text-[var(--color-text-secondary)]">
                      Sub-agents
                    </span>
                    <span className="rounded-full bg-[var(--color-bg-hover)] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-[var(--color-text-tertiary)]">
                      {effectiveTotal}
                    </span>
                  </div>
                  <div className="flex min-w-0 items-center gap-2 text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
                    <span className={cn('truncate', batchRunning && 'thinking-shimmer-text')}>
                      {summary}
                    </span>
                    {batchDuration && <span className="shrink-0">{batchDuration}</span>}
                  </div>
                </div>
                {batchRunning && (
                  <div className="mt-2 h-1 overflow-hidden rounded-full bg-[var(--color-bg-hover)]">
                    <div
                      className="h-full w-full origin-left rounded-full bg-[var(--color-brand-primary)]/65 transition-transform duration-500 ease-out motion-reduce:transition-none"
                      style={{ transform: `scaleX(${effectiveTotal > 0 ? settledCount / effectiveTotal : 0})` }}
                    />
                  </div>
                )}
              </div>
            )}

            <div className={cn('space-y-0.5', showBatchHeader ? 'p-1.5' : 'p-1')}>
              {batch.agents.map((agent) => (
                <SubAgentRow
                  key={`${agent.batchId}:${agent.id}`}
                  agent={agent}
                  now={now}
                  workspaceSessionId={workspaceSessionId}
                />
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
});
SubAgentPanel.displayName = 'SubAgentPanel';
