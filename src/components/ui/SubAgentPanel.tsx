import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, Copy } from 'lucide-react';
import type { SubAgentRun } from '../../types';
import { cn } from '../../lib/utils';
import { formatElapsedSeconds } from '../../utils/timer';
import { copyText } from '../../utils/clipboard';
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

const StatusDot: React.FC<{ status: SubAgentRun['status'] }> = ({ status }) => {
  if (status === 'running') {
    return (
      <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--color-brand-primary)] opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--color-brand-primary)]" />
      </span>
    );
  }
  if (status === 'completed') {
    return <span className="inline-flex h-2 w-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />;
  }
  if (status === 'failed') {
    return <span className="inline-flex h-2 w-2 shrink-0 rounded-full bg-red-500" aria-hidden="true" />;
  }
  return <span className="inline-flex h-2 w-2 shrink-0 rounded-full bg-[var(--color-text-tertiary)]/50" aria-hidden="true" />;
};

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
  const kindLabel = agent.kind === 'explorer' ? 'Explorer' : 'General';
  const title = (agent.label || '').trim() || (agent.task || '').trim() || kindLabel;
  const hasDetail = Boolean((agent.report && agent.report.trim()) || (agent.error && agent.error.trim()) || (agent.task && agent.task.trim() !== title));
  const duration = formatDuration(agent.startedAt, agent.endedAt, isRunning ? now : undefined);

  const statusText = isRunning
    ? 'Running'
    : isFailed
      ? 'Failed'
      : isCancelled
        ? 'Cancelled'
        : 'Done';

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
    <div className="border-t border-[var(--color-border-subtle)]/75 first:border-t-0">
      <div
        role={hasDetail ? 'button' : undefined}
        tabIndex={hasDetail ? 0 : undefined}
        aria-expanded={hasDetail ? expanded : undefined}
        aria-controls={hasDetail ? detailsId : undefined}
        onClick={() => hasDetail && setExpanded((prev) => !prev)}
        onKeyDown={(event) => {
          if (hasDetail && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            setExpanded((prev) => !prev);
          }
        }}
        className={cn(
          'group/subagent flex w-full items-start gap-2.5 py-2.5 text-left transition-colors duration-150',
          hasDetail && 'cursor-pointer hover:bg-[var(--color-bg-hover)]/35 -mx-2 px-2 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)]'
        )}
      >
        <div className="mt-[6px] shrink-0">
          <StatusDot status={agent.status} />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="shrink-0 text-[11px] font-medium tracking-[0.01em] text-[var(--color-text-tertiary)]">
              {kindLabel}
            </span>
            <span className="text-[var(--color-text-tertiary)]/50 text-[10px]" aria-hidden="true">
              ·
            </span>
            <span
              className={cn(
                'min-w-0 truncate text-[13px] font-medium leading-[1.35]',
                isFailed
                  ? 'text-red-600 dark:text-red-400'
                  : isRunning
                    ? 'text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-primary)]/90'
              )}
            >
              {title}
            </span>
          </div>

          {isRunning && agent.activity && (
            <p className="mt-0.5 truncate text-[12px] leading-[1.4] text-[var(--color-text-tertiary)]">
              {agent.activity}
            </p>
          )}
          {!isRunning && isFailed && agent.error && !expanded && (
            <p className="mt-0.5 truncate text-[12px] leading-[1.4] text-red-600/85 dark:text-red-400/85">
              {agent.error}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 pt-[2px] text-[11.5px] tabular-nums text-[var(--color-text-tertiary)]">
          {agent.steps > 0 && (
            <span className="hidden sm:inline">
              {agent.steps} {agent.steps === 1 ? 'step' : 'steps'}
            </span>
          )}
          {duration && <span>{duration}</span>}
          <span
            className={cn(
              'text-[11px] font-medium',
              isFailed
                ? 'text-red-500'
                : isRunning
                  ? 'text-[var(--color-brand-primary)]'
                  : 'text-[var(--color-text-tertiary)]'
            )}
          >
            {statusText}
          </span>
          {hasDetail && (
            <ChevronRight
              size={13}
              className={cn(
                'opacity-50 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/subagent:opacity-100 motion-reduce:transition-none',
                expanded && 'rotate-90 opacity-100'
              )}
            />
          )}
        </div>
      </div>

      {hasDetail && (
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
            <div className="pb-3.5 pl-[18px] pt-0.5">
              {agent.task && agent.task.trim() !== title && (
                <p className="mb-2.5 text-[12px] leading-[1.5] text-[var(--color-text-tertiary)]">
                  {agent.task}
                </p>
              )}

              {agent.error && (
                <p className="whitespace-pre-wrap break-words text-[12.5px] leading-[1.55] text-red-600 dark:text-red-400">
                  {agent.error}
                </p>
              )}

              {agent.report && agent.report.trim() && (
                <div className="relative">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[var(--color-text-tertiary)]">
                      Report
                    </span>
                    <button
                      type="button"
                      onClick={handleCopy}
                      title="Copy report"
                      aria-label="Copy sub-agent report"
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                    >
                      {copied ? <Check size={11} /> : <Copy size={11} />}
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div className="markdown-body max-h-96 overflow-y-auto custom-scrollbar pr-1 text-[13px] leading-[1.6] text-[var(--color-text-secondary)]">
                    <MemoizedMarkdown content={agent.report} workspaceSessionId={workspaceSessionId} />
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
  const anyRunning = Boolean(subAgents?.some((agent) => agent.status === 'running'));
  const now = useLiveNow(anyRunning);

  if (!hasRuns) return null;

  return (
    <section
      aria-label="Sub-agents"
      className="my-3 w-full max-w-full border-y border-[var(--color-border-subtle)] py-1"
    >
      {batches.map((batch, batchIndex) => {
        const effectiveTotal = Math.max(batch.total, batch.agents.length);
        const completedCount = batch.agents.filter((a) => a.status === 'completed').length;
        const failedCount = batch.agents.filter((a) => a.status === 'failed').length;
        const cancelledCount = batch.agents.filter((a) => a.status === 'cancelled').length;
        const runningCount = batch.agents.filter((a) => a.status === 'running').length;
        const settledCount = completedCount + failedCount + cancelledCount;
        const batchRunning = runningCount > 0;

        let summary: string;
        if (batchRunning) {
          if (effectiveTotal === 1) {
            summary = 'Running sub-agent';
          } else {
            summary = `${settledCount}/${effectiveTotal} complete — waiting for remaining sub-agents`;
          }
        } else if (failedCount > 0 && completedCount > 0) {
          summary = `${completedCount}/${effectiveTotal} complete · ${failedCount} failed`;
        } else if (failedCount > 0) {
          summary = failedCount === 1 ? 'Sub-agent failed' : `${failedCount} sub-agents failed`;
        } else if (cancelledCount > 0 && completedCount === 0) {
          summary = cancelledCount === 1 ? 'Sub-agent cancelled' : `${cancelledCount} sub-agents cancelled`;
        } else {
          summary = effectiveTotal === 1 ? 'Sub-agent completed' : `${completedCount} sub-agents completed`;
        }

        const earliestStart = batch.agents.reduce<number | undefined>(
          (min, a) => (a.startedAt && (!min || a.startedAt < min) ? a.startedAt : min),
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
            className={cn(batchIndex > 0 && 'mt-2 border-t border-[var(--color-border-subtle)] pt-2')}
          >
            <div className="flex items-center justify-between gap-3 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="text-[11.5px] font-medium tracking-[0.01em] text-[var(--color-text-secondary)]">
                  Sub-agents
                </span>
                <span className="text-[var(--color-text-tertiary)]/50 text-[10px]" aria-hidden="true">
                  ·
                </span>
                <span
                  className={cn(
                    'truncate text-[12px] leading-[1.35]',
                    batchRunning ? 'thinking-shimmer-text' : 'text-[var(--color-text-tertiary)]'
                  )}
                >
                  {summary}
                </span>
              </div>
              {batchDuration && (
                <span className="shrink-0 text-[11.5px] tabular-nums text-[var(--color-text-tertiary)]">
                  {batchDuration}
                </span>
              )}
            </div>

            <div className="divide-y-0">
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
