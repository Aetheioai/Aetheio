import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileDiff,
  FileText,
  Search,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import type { NativeProcessInfo } from '../../services/native/bridge';
import type { WorkspaceFileEntry } from '../../services/workspace/types';
import { FileIcon, filterWorkspaceFiles, formatBytes } from './workspaceHelpers';

interface OverviewLauncherViewProps {
  files: WorkspaceFileEntry[];
  changesCount: number;
  processes: NativeProcessInfo[];
  isDesktop: boolean;
  onOpenReview: () => void;
  onOpenFiles: () => void;
  onOpenFile: (path: string) => void;
  onOpenTerminal: (processId?: string, title?: string) => void;
  onStopProcess: (processId: string) => void;
}

const MAX_SEARCH_RESULTS = 16;
const DEFAULT_VISIBLE_PROCESSES = 6;

function splitPath(fullPath: string): { name: string; dir: string } {
  const normalized = fullPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) return { name: normalized, dir: '' };
  return { name: normalized.slice(idx + 1), dir: normalized.slice(0, idx) };
}

export const OverviewLauncherView: React.FC<OverviewLauncherViewProps> = memo(({
  files,
  changesCount,
  processes,
  isDesktop,
  onOpenReview,
  onOpenFiles,
  onOpenFile,
  onOpenTerminal,
  onStopProcess,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [showAllProcesses, setShowAllProcesses] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const trimmed = query.trim();

  const allMatchingFiles = useMemo(() => {
    if (!trimmed) return [];
    return filterWorkspaceFiles(files, trimmed);
  }, [files, trimmed]);

  const matchingFiles = useMemo(
    () => allMatchingFiles.slice(0, MAX_SEARCH_RESULTS),
    [allMatchingFiles]
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [trimmed]);

  const runningCount = useMemo(
    () => processes.filter((p) => p.status === 'running').length,
    [processes]
  );

  const filteredProcesses = useMemo(() => {
    if (!trimmed) return processes;
    const lower = trimmed.toLowerCase();
    return processes.filter((p) => p.command.toLowerCase().includes(lower));
  }, [processes, trimmed]);

  const visibleProcesses = useMemo(
    () => (showAllProcesses ? filteredProcesses : filteredProcesses.slice(0, DEFAULT_VISIBLE_PROCESSES)),
    [filteredProcesses, showAllProcesses]
  );

  const clearSearch = () => {
    setQuery('');
    setActiveIndex(0);
    inputRef.current?.focus();
  };

  const openSelectedFile = (path: string) => {
    onOpenFile(path);
    setQuery('');
    setActiveIndex(0);
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!trimmed || matchingFiles.length === 0) return;
    const target = matchingFiles[activeIndex] ?? matchingFiles[0];
    if (target) openSelectedFile(target.path);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && query) {
      event.preventDefault();
      clearSearch();
      return;
    }
    if (matchingFiles.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % matchingFiles.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + matchingFiles.length) % matchingFiles.length);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-3.5 py-3.5 anim-tab-panel">
      <form onSubmit={handleSubmit} className="relative">
        <Search
          size={13.5}
          strokeWidth={1.75}
          className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-tertiary)] pointer-events-none"
        />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search files or commands…"
          aria-label="Search files or commands"
          spellCheck={false}
          autoCapitalize="off"
          className="w-full h-9 rounded-lg pl-8.5 pr-16 border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/65 text-[12px] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:bg-[var(--color-bg-primary)] transition-colors"
        />
        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
          {trimmed && (
            <span
              className="text-[10px] font-mono tabular-nums text-[var(--color-text-tertiary)] select-none"
              aria-live="polite"
            >
              {allMatchingFiles.length}
            </span>
          )}
          {query && (
            <button
              type="button"
              onClick={clearSearch}
              aria-label="Clear search"
              className="w-5 h-5 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
            >
              <X size={12} strokeWidth={1.85} />
            </button>
          )}
        </div>
      </form>

      {trimmed && (
        <div className="mt-3 pb-3 border-b border-[var(--color-border-subtle)]/80">
          <div className="flex items-center justify-between px-2 pb-1.5">
            <span className="text-[11px] font-medium text-[var(--color-text-tertiary)]">
              Matches
            </span>
            {allMatchingFiles.length > MAX_SEARCH_RESULTS && (
              <span className="text-[10px] tabular-nums text-[var(--color-text-tertiary)]">
                Top {MAX_SEARCH_RESULTS} of {allMatchingFiles.length}
              </span>
            )}
          </div>

          {matchingFiles.length === 0 ? (
            <div className="px-2.5 py-4 text-center">
              <p className="text-[11.5px] text-[var(--color-text-secondary)]">
                No files match &ldquo;{trimmed}&rdquo;
              </p>
              <button
                type="button"
                onClick={clearSearch}
                className="mt-1.5 inline-flex items-center rounded px-2 py-0.5 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
              >
                Clear search
              </button>
            </div>
          ) : (
            <div className="space-y-0.5" role="listbox" aria-label="Matching files">
              {matchingFiles.map((file, idx) => {
                const { name, dir } = splitPath(file.path);
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={file.path}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => openSelectedFile(file.path)}
                    title={file.path}
                    className={cn(
                      'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-[12px] cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)]',
                      isActive
                        ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
                        : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/70 hover:text-[var(--color-text-primary)]'
                    )}
                  >
                    <FileIcon path={file.path} />
                    <span className="font-medium text-[var(--color-text-primary)] shrink-0 max-w-[65%] truncate">
                      {name}
                    </span>
                    {dir && (
                      <span className="truncate flex-1 font-mono text-[10.5px] text-[var(--color-text-tertiary)]">
                        {dir}
                      </span>
                    )}
                    {typeof file.size === 'number' && (
                      <span className="text-[10px] text-[var(--color-text-tertiary)] tabular-nums shrink-0 pl-1">
                        {formatBytes(file.size)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <nav className="mt-3 space-y-0.5" aria-label="Workspace views">
        <button
          type="button"
          onClick={onOpenReview}
          className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[12.5px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
        >
          <FileDiff size={15} strokeWidth={1.7} className="text-[var(--color-text-tertiary)] shrink-0" />
          <span className="flex-1 min-w-0 truncate">Review</span>
          {changesCount > 0 && (
            <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-md bg-amber-500/12 text-amber-700 dark:text-amber-300 text-[10.5px] font-mono font-medium tabular-nums shrink-0">
              {changesCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onOpenFiles}
          className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[12.5px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
        >
          <FileText size={15} strokeWidth={1.7} className="text-[var(--color-text-tertiary)] shrink-0" />
          <span className="flex-1 min-w-0 truncate">Files</span>
          {files.length > 0 && (
            <span className="text-[11px] font-mono tabular-nums text-[var(--color-text-tertiary)] shrink-0">
              {files.length}
            </span>
          )}
        </button>

        {isDesktop && (
          <button
            type="button"
            onClick={() => onOpenTerminal()}
            className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[12.5px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
          >
            <Terminal size={15} strokeWidth={1.7} className="text-[var(--color-text-tertiary)] shrink-0" />
            <span className="flex-1 min-w-0 truncate">Terminal</span>
            {runningCount > 0 && (
              <span className="inline-flex items-center gap-1.5 text-[10.5px] font-mono tabular-nums text-emerald-700 dark:text-emerald-400 shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                {runningCount}
              </span>
            )}
          </button>
        )}
      </nav>

      {isDesktop && (
        <section className="mt-5 pt-4 border-t border-[var(--color-border-subtle)]/80" aria-label="Background tasks">
          <div className="flex items-center justify-between px-2.5 pb-1.5">
            <span className="text-[11px] font-medium text-[var(--color-text-tertiary)]">
              Background tasks
            </span>
            {processes.length > 0 && (
              <span className="text-[10.5px] font-mono tabular-nums text-[var(--color-text-tertiary)]">
                {runningCount > 0 ? `${runningCount} active · ${processes.length}` : processes.length}
              </span>
            )}
          </div>

          {processes.length === 0 ? (
            <p className="px-2.5 py-1.5 text-[11px] text-[var(--color-text-tertiary)]">
              No active terminal or background commands.
            </p>
          ) : filteredProcesses.length === 0 ? (
            <p className="px-2.5 py-1.5 text-[11px] text-[var(--color-text-tertiary)]">
              No commands match &ldquo;{trimmed}&rdquo;.
            </p>
          ) : (
            <div className="space-y-0.5">
              {visibleProcesses.map((proc) => {
                const isRunning = proc.status === 'running';
                const hasFailed = !isRunning && typeof proc.exitCode === 'number' && proc.exitCode !== 0;
                return (
                  <div
                    key={proc.processId}
                    className="group flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg hover:bg-[var(--color-bg-hover)]/75 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenTerminal(proc.processId, proc.command)}
                      className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] rounded"
                      title={proc.command}
                    >
                      <span
                        className={cn(
                          'w-1.5 h-1.5 rounded-full shrink-0',
                          isRunning
                            ? 'bg-emerald-500 animate-pulse'
                            : hasFailed
                              ? 'bg-red-500/85'
                              : 'bg-[var(--color-text-tertiary)]/50'
                        )}
                      />
                      <span className="truncate font-mono text-[11.5px] text-[var(--color-text-secondary)] group-hover:text-[var(--color-text-primary)]">
                        {proc.command}
                      </span>
                    </button>
                    {hasFailed && (
                      <span
                        className="shrink-0 font-mono text-[10px] tabular-nums text-red-600 dark:text-red-400"
                        title={`Exited with code ${proc.exitCode}`}
                      >
                        exit {proc.exitCode}
                      </span>
                    )}
                    {isRunning && (
                      <button
                        type="button"
                        onClick={() => onStopProcess(proc.processId)}
                        title="Stop process"
                        aria-label={`Stop ${proc.command}`}
                        className="shrink-0 w-5 h-5 rounded flex items-center justify-center text-[var(--color-text-tertiary)] opacity-70 group-hover:opacity-100 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-500/10 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
                      >
                        <Square size={9.5} strokeWidth={2.1} />
                      </button>
                    )}
                  </div>
                );
              })}

              {filteredProcesses.length > DEFAULT_VISIBLE_PROCESSES && (
                <button
                  type="button"
                  onClick={() => setShowAllProcesses((v) => !v)}
                  className="mt-0.5 px-2.5 py-1 rounded text-[11px] text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-border-strong)] cursor-pointer transition-colors"
                >
                  {showAllProcesses
                    ? 'Show less'
                    : `Show all (${filteredProcesses.length})`}
                </button>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
});
