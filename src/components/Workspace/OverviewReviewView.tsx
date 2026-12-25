import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileDiff,
  Loader2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { isTauriRuntime } from '../../services/native/bridge';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useSessionDiffStore } from '../../store/useSessionDiffStore';
import { copyText } from '../../utils/clipboard';
import { useToast } from '../ui/Toast';
import { WorkspaceDiffViewer } from './WorkspaceDiffViewer';
import {
  FileIcon,
  changeKindLabel,
  changeMarker,
  type UnifiedChangeItem,
} from './workspaceHelpers';

interface OverviewReviewViewProps {
  sessionId?: string | null;
  changes: UnifiedChangeItem[];
  loadingDiffPaths?: Record<string, boolean>;
  hasFileInTree: (path: string) => boolean;
  onRequestDiff?: (path: string) => void;
  onOpenFile: (path: string, initialView?: 'source' | 'diff') => void;
  onRefresh: () => void;
  isRefreshing?: boolean;
}

type SourceFilter = 'all' | 'session' | 'git';

const MAX_BULK_EXPAND = 20;

function splitPath(fullPath: string): { name: string; dir: string } {
  const normalized = fullPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) return { name: normalized, dir: '' };
  return { name: normalized.slice(idx + 1), dir: normalized.slice(0, idx) };
}

function markerBadgeClass(kind: UnifiedChangeItem['kind']): string {
  switch (kind) {
    case 'created':
      return 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
    case 'deleted':
      return 'bg-red-500/12 text-red-700 dark:text-red-300';
    case 'renamed':
      return 'bg-sky-500/12 text-sky-700 dark:text-sky-300';
    default:
      return 'bg-amber-500/12 text-amber-700 dark:text-amber-300';
  }
}

const ReviewAccordionItem = memo<{
  item: UnifiedChangeItem;
  expanded: boolean;
  isDiffLoading: boolean;
  canOpenFile: boolean;
  canRevert: boolean;
  showSourceTag: boolean;
  onToggle: (path: string) => void;
  onOpenFile: (path: string, initialView?: 'source' | 'diff') => void;
  onRevertFile: (path: string) => Promise<void>;
}>(({
  item,
  expanded,
  isDiffLoading,
  canOpenFile,
  canRevert,
  showSourceTag,
  onToggle,
  onOpenFile,
  onRevertFile,
}) => {
  const [copiedPath, setCopiedPath] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [isReverting, setIsReverting] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!confirmRevert) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setConfirmRevert(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [confirmRevert]);

  const marker = changeMarker(item.kind);
  const label = changeKindLabel(item.kind);
  const { name, dir } = splitPath(item.path);

  const handleCopyPath = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (await copyText(item.path)) {
      setCopiedPath(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedPath(false), 1600);
    }
  };

  const handleConfirmRevert = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (isReverting) return;
    setIsReverting(true);
    try {
      await onRevertFile(item.path);
      setConfirmRevert(false);
    } finally {
      setIsReverting(false);
    }
  };

  return (
    <div className="border-b border-[var(--color-border-subtle)]/75">
      <div className="group flex items-center gap-1 px-2.5 py-2 hover:bg-[var(--color-bg-hover)]/50 transition-colors">
        <button
          type="button"
          onClick={() => onToggle(item.path)}
          aria-expanded={expanded}
          className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer rounded focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)]"
          title={`${label}: ${item.path}`}
        >
          {expanded ? (
            <ChevronDown size={13} strokeWidth={1.8} className="shrink-0 text-[var(--color-text-tertiary)]" />
          ) : (
            <ChevronRight size={13} strokeWidth={1.8} className="shrink-0 text-[var(--color-text-tertiary)]" />
          )}
          <FileIcon path={item.path} />
          <div className="flex items-baseline gap-1.5 min-w-0 flex-1">
            <span
              className={cn(
                'font-medium text-[12px] truncate shrink-0 max-w-[70%]',
                item.kind === 'deleted'
                  ? 'text-[var(--color-text-tertiary)] line-through decoration-[var(--color-text-tertiary)]/60'
                  : 'text-[var(--color-text-primary)]'
              )}
            >
              {name}
            </span>
            {dir && (
              <span className="truncate font-mono text-[10.5px] text-[var(--color-text-tertiary)] min-w-0 flex-1">
                {dir}
              </span>
            )}
          </div>

          {showSourceTag && (
            <span className="hidden sm:inline-flex shrink-0 text-[9.5px] font-medium text-[var(--color-text-tertiary)] px-1 py-px rounded bg-[var(--color-bg-secondary)]">
              {item.source === 'session' ? 'Agent' : 'Git'}
            </span>
          )}

          <span
            className={cn(
              'w-4 h-4 rounded shrink-0 font-mono text-[9.5px] font-semibold inline-flex items-center justify-center',
              markerBadgeClass(item.kind)
            )}
            title={label}
            aria-label={label}
          >
            {marker.letter}
          </span>

          <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10.5px] tabular-nums pl-0.5">
            <span
              className={cn(
                item.additions > 0
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-[var(--color-text-tertiary)]/45'
              )}
            >
              +{item.additions}
            </span>
            <span
              className={cn(
                item.deletions > 0
                  ? 'text-red-700 dark:text-red-400'
                  : 'text-[var(--color-text-tertiary)]/45'
              )}
            >
              -{item.deletions}
            </span>
          </div>
        </button>

        <div className="flex items-center gap-0.5 shrink-0 pl-0.5">
          <button
            type="button"
            onClick={(e) => void handleCopyPath(e)}
            title={copiedPath ? 'Path copied' : `Copy path: ${item.path}`}
            aria-label={`Copy path ${item.path}`}
            className={cn(
              'w-6 h-6 rounded flex items-center justify-center cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)]',
              copiedPath
                ? 'text-[var(--color-brand-primary)]'
                : 'text-[var(--color-text-tertiary)] opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]'
            )}
          >
            {copiedPath ? <Check size={11.5} strokeWidth={2} /> : <Copy size={11} strokeWidth={1.8} />}
          </button>

          {canRevert && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setConfirmRevert((open) => !open);
              }}
              title={`Revert ${item.path}`}
              aria-label={`Revert ${item.path}`}
              aria-expanded={confirmRevert}
              className={cn(
                'w-6 h-6 rounded flex items-center justify-center cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)]',
                confirmRevert
                  ? 'text-red-600 dark:text-red-400 bg-red-500/10'
                  : 'text-[var(--color-text-tertiary)] opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-500/10'
              )}
            >
              <RotateCcw size={11.5} strokeWidth={1.8} />
            </button>
          )}

          {canOpenFile && (
            <button
              type="button"
              onClick={() => onOpenFile(item.path, 'source')}
              title={`Open ${item.path}`}
              aria-label={`Open ${item.path}`}
              className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
            >
              <ExternalLink size={11.5} strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>

      {confirmRevert && (
        <div
          role="region"
          aria-label={`Confirm revert ${name}`}
          className="flex items-center justify-between gap-2 border-t border-[var(--color-border-subtle)]/60 bg-[var(--color-bg-secondary)]/35 px-3 py-1.5 text-[11px]"
        >
          <span className="truncate text-[var(--color-text-secondary)]">
            {item.kind === 'created' ? (
              <>Delete <span className="font-medium text-[var(--color-text-primary)]">{name}</span>?</>
            ) : (
              <>Revert <span className="font-medium text-[var(--color-text-primary)]">{name}</span>?</>
            )}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={isReverting}
              onClick={(e) => {
                e.stopPropagation();
                setConfirmRevert(false);
              }}
              className="rounded px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isReverting}
              onClick={(e) => void handleConfirmRevert(e)}
              className="inline-flex items-center gap-1 rounded bg-red-600 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-red-700 cursor-pointer transition-colors disabled:opacity-60"
            >
              {isReverting && <Loader2 size={10} className="animate-spin" />}
              Revert
            </button>
          </div>
        </div>
      )}

      {/* Diff lines are only parsed & mounted while expanded so long edits stay lag-free. */}
      {expanded && (
        <div className="border-t border-[var(--color-border-subtle)]/60 bg-[var(--color-bg-secondary)]/25">
          {isDiffLoading && !item.diffText ? (
            <div className="flex items-center justify-center gap-2 px-6 py-5 text-[11px] text-[var(--color-text-tertiary)]">
              <div className="w-3 h-3 border-2 border-current border-t-transparent rounded-full animate-spin" />
              Loading diff…
            </div>
          ) : (
            <WorkspaceDiffViewer
              path={item.path}
              diffText={item.diffText}
              statusLabel={label}
              additions={item.additions}
              deletions={item.deletions}
              onOpenSource={canOpenFile ? () => onOpenFile(item.path, 'source') : undefined}
              embedded
            />
          )}
        </div>
      )}
    </div>
  );
});

export const OverviewReviewView: React.FC<OverviewReviewViewProps> = memo(({
  sessionId,
  changes,
  loadingDiffPaths,
  hasFileInTree,
  onRequestDiff,
  onOpenFile,
  onRefresh,
  isRefreshing = false,
}) => {
  const { showToast } = useToast();
  const storeSessionId = useWorkspaceStore((state) => state.activeSessionId);
  const activeSessionId = sessionId ?? storeSessionId;
  const canRevert = isTauriRuntime() && Boolean(activeSessionId);
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({});
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const revertingPathsRef = useRef<Set<string>>(new Set());

  const handleRevertFile = useCallback(
    async (relativePath: string) => {
      if (!activeSessionId || !isTauriRuntime()) return;
      // Two rows reverting the same path would race the same baseline blob.
      if (revertingPathsRef.current.has(relativePath)) return;
      revertingPathsRef.current.add(relativePath);
      try {
        const result = await invoke<{ restored: boolean; deleted: boolean }>(
          'native_revert_file',
          {
            sessionId: activeSessionId,
            relativePath,
            messageId: null,
          }
        );
        const { name } = splitPath(relativePath);
        if (!result.restored && !result.deleted) {
          showToast(`No snapshot for ${name} — nothing to revert to.`, 'info');
        } else {
          showToast(result.deleted ? `Removed ${name}` : `Reverted ${name}`, 'check_circle');
        }
        useSessionDiffStore.getState().dropChange(activeSessionId, relativePath);
        onRefresh();
      } catch (err) {
        const message =
          typeof err === 'string' && err.trim()
            ? err.trim()
            : err instanceof Error && err.message.trim()
              ? err.message.trim()
              : 'Could not revert file.';
        showToast(message, 'error');
      } finally {
        revertingPathsRef.current.delete(relativePath);
      }
    },
    [activeSessionId, onRefresh, showToast]
  );

  const sourceCounts = useMemo(() => {
    let session = 0;
    let git = 0;
    for (const item of changes) {
      if (item.source === 'session') session++;
      else git++;
    }
    return { session, git, hasBoth: session > 0 && git > 0 };
  }, [changes]);

  useEffect(() => {
    if (!sourceCounts.hasBoth && sourceFilter !== 'all') {
      setSourceFilter('all');
    }
  }, [sourceCounts.hasBoth, sourceFilter]);

  const filteredChanges = useMemo(() => {
    if (sourceFilter === 'all') return changes;
    return changes.filter((item) => item.source === sourceFilter);
  }, [changes, sourceFilter]);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const item of filteredChanges) {
      additions += item.additions;
      deletions += item.deletions;
    }
    return { additions, deletions };
  }, [filteredChanges]);

  const expandedPathsRef = useRef(expandedPaths);
  expandedPathsRef.current = expandedPaths;

  const togglePath = useCallback(
    (path: string) => {
      const opening = !expandedPathsRef.current[path];
      if (opening) {
        const item = changes.find((entry) => entry.path === path);
        if (item && item.source === 'git' && !item.diffText) {
          onRequestDiff?.(path);
        }
      }
      setExpandedPaths((prev) => ({ ...prev, [path]: opening }));
    },
    [changes, onRequestDiff]
  );

  const anyExpanded = useMemo(
    () => filteredChanges.some((item) => Boolean(expandedPaths[item.path])),
    [filteredChanges, expandedPaths]
  );

  const toggleAll = useCallback(() => {
    if (anyExpanded) {
      setExpandedPaths((prev) => {
        const next = { ...prev };
        for (const item of filteredChanges) {
          delete next[item.path];
        }
        return next;
      });
      return;
    }
    const next: Record<string, boolean> = { ...expandedPaths };
    filteredChanges.slice(0, MAX_BULK_EXPAND).forEach((item) => {
      next[item.path] = true;
      if (item.source === 'git' && !item.diffText) {
        onRequestDiff?.(item.path);
      }
    });
    setExpandedPaths(next);
  }, [anyExpanded, expandedPaths, filteredChanges, onRequestDiff]);

  if (changes.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center px-8 text-center anim-tab-panel">
        <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-[var(--color-bg-secondary)] mb-3">
          <FileDiff size={17} strokeWidth={1.6} className="text-[var(--color-text-tertiary)]" />
        </div>
        <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
          No changes yet
        </p>
        <p className="text-[11px] text-[var(--color-text-tertiary)] mt-1 leading-relaxed max-w-[250px]">
          Files modified during this session or in your Git working tree will appear here.
        </p>
        <button
          type="button"
          onClick={onRefresh}
          disabled={isRefreshing}
          className="mt-3.5 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] disabled:opacity-50 cursor-pointer transition-colors"
        >
          <RefreshCw size={11.5} strokeWidth={1.8} className={cn(isRefreshing && 'animate-spin')} />
          Refresh
        </button>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col anim-tab-panel">
      <div className="shrink-0 flex flex-col gap-2 px-3 py-2 border-b border-[var(--color-border-subtle)]">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 text-[11px] min-w-0">
            <span className="font-medium text-[var(--color-text-primary)] tabular-nums shrink-0">
              {filteredChanges.length} file{filteredChanges.length === 1 ? '' : 's'}
            </span>
            <span className="font-mono text-[10.5px] tabular-nums text-emerald-700 dark:text-emerald-400 shrink-0">
              +{totals.additions}
            </span>
            <span className="font-mono text-[10.5px] tabular-nums text-red-700 dark:text-red-400 shrink-0">
              -{totals.deletions}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={toggleAll}
              disabled={filteredChanges.length === 0}
              className="rounded px-2 py-0.5 text-[10.5px] text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] disabled:opacity-40 cursor-pointer transition-colors"
            >
              {anyExpanded ? 'Collapse all' : 'Expand all'}
            </button>
            <button
              type="button"
              onClick={onRefresh}
              disabled={isRefreshing}
              title="Refresh diffs"
              aria-label="Refresh diffs"
              className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] disabled:opacity-50 cursor-pointer transition-colors"
            >
              <RefreshCw size={12} strokeWidth={1.8} className={cn(isRefreshing && 'animate-spin')} />
            </button>
          </div>
        </div>

        {sourceCounts.hasBoth && (
          <div
            className="inline-flex self-start items-center gap-0.5 p-0.5 rounded-lg bg-[var(--color-bg-secondary)]"
            role="tablist"
            aria-label="Filter changes by source"
          >
            {([
              { id: 'all', label: 'All', count: changes.length },
              { id: 'session', label: 'Agent', count: sourceCounts.session },
              { id: 'git', label: 'Git', count: sourceCounts.git },
            ] as const).map((tab) => {
              const active = sourceFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setSourceFilter(tab.id)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)]',
                    active
                      ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)] dark:shadow-none'
                      : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-secondary)]'
                  )}
                >
                  {tab.label}
                  <span className="font-mono text-[9.5px] tabular-nums opacity-75">
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
        {filteredChanges.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-8 text-center">
            <p className="text-[11.5px] text-[var(--color-text-secondary)]">
              No {sourceFilter === 'session' ? 'agent' : 'Git'} changes found.
            </p>
            <button
              type="button"
              onClick={() => setSourceFilter('all')}
              className="mt-1.5 rounded px-2 py-0.5 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
            >
              Show all
            </button>
          </div>
        ) : (
          filteredChanges.map((item) => (
            <ReviewAccordionItem
              key={item.path}
              item={item}
              expanded={Boolean(expandedPaths[item.path])}
              isDiffLoading={Boolean(loadingDiffPaths?.[item.path])}
              canOpenFile={item.kind !== 'deleted' && hasFileInTree(item.path)}
              canRevert={canRevert}
              showSourceTag={sourceCounts.hasBoth && sourceFilter === 'all'}
              onToggle={togglePath}
              onOpenFile={onOpenFile}
              onRevertFile={handleRevertFile}
            />
          ))
        )}
      </div>
    </div>
  );
});
