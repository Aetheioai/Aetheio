import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Check,
  Copy,
  CornerDownLeft,
  ExternalLink,
  Plus,
  RefreshCw,
  RotateCw,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { nativeBridge, type NativeProcessInfo } from '../../services/native/bridge';
import { copyText } from '../../utils/clipboard';

const MAX_OUTPUT_CHARS = 32_000;
const NEAR_BOTTOM_PX = 48;

interface OverviewTerminalViewProps {
  sessionId: string;
  initialProcessId?: string;
  processes: NativeProcessInfo[];
  processesLoaded: boolean;
  activeFolderLabel: string;
  onSelectProcess?: (processId: string) => void;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return `${min}m ${String(sec).padStart(2, '0')}s`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hrs}h ${String(remMin).padStart(2, '0')}m`;
}

function normalizeTerminalOutput(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export const OverviewTerminalView: React.FC<OverviewTerminalViewProps> = ({
  sessionId,
  initialProcessId,
  processes,
  processesLoaded,
  activeFolderLabel,
  onSelectProcess,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(initialProcessId ?? null);
  const [output, setOutput] = useState('');
  const [clearOffset, setClearOffset] = useState(0);
  const [input, setInput] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [spawning, setSpawning] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const outputRef = useRef<HTMLPreElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const autoSpawnedRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const lastOutputLengthRef = useRef(0);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hasNativeTerminal = Boolean(nativeBridge()?.openTerminal);

  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
  }, []);

  useEffect(() => {
    if (initialProcessId) setSelectedId(initialProcessId);
  }, [initialProcessId]);

  const activeProcess = useMemo(() => {
    if (selectedId) {
      const match = processes.find((p) => p.processId === selectedId);
      if (match) return match;
    }
    const runningTerminal = processes.find(
      (p) => p.status === 'running' && p.processId.startsWith('term_')
    );
    return runningTerminal ?? processes[0] ?? null;
  }, [processes, selectedId]);

  const isRunning = activeProcess?.status === 'running';
  const isErrorExit =
    Boolean(activeProcess) &&
    activeProcess!.status !== 'running' &&
    (activeProcess!.status === 'killed' || (activeProcess!.exitCode ?? 0) !== 0);
  const isInteractiveShell = Boolean(activeProcess?.processId.startsWith('term_'));

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning, activeProcess?.processId]);

  const scrollToBottom = useCallback(() => {
    const el = outputRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
  }, []);

  const spawnTerminal = useCallback(async () => {
    const api = nativeBridge();
    if (!api?.openTerminal) {
      setError('Interactive terminal is only available in the desktop app.');
      return;
    }
    setSpawning(true);
    setError(null);
    try {
      const proc = await api.openTerminal(sessionId);
      setSelectedId(proc.processId);
      setClearOffset(0);
      isNearBottomRef.current = true;
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      onSelectProcess?.(proc.processId);
      const read = await api.readProcess?.(proc.processId, MAX_OUTPUT_CHARS, sessionId);
      if (read) {
        lastOutputLengthRef.current = read.outputLength;
        setOutput(read.output);
      }
      requestAnimationFrame(() => {
        scrollToBottom();
        inputRef.current?.focus();
      });
    } catch {
      setError('Unable to start terminal session.');
    } finally {
      setSpawning(false);
    }
  }, [sessionId, onSelectProcess, scrollToBottom]);

  useEffect(() => {
    if (!processesLoaded || autoSpawnedRef.current || !hasNativeTerminal) return;
    const hasRunningTerminal = processes.some(
      (p) => p.status === 'running' && p.processId.startsWith('term_')
    );
    if (!initialProcessId && !hasRunningTerminal) {
      autoSpawnedRef.current = true;
      void spawnTerminal();
    }
  }, [initialProcessId, processes, processesLoaded, hasNativeTerminal, spawnTerminal]);

  const reloadActiveOutput = useCallback(async (showSpinner = false) => {
    const api = nativeBridge();
    const activeProcessId = activeProcess?.processId;
    if (!api?.readProcess || !activeProcessId) return;
    if (showSpinner) setRefreshing(true);
    try {
      const res = await api.readProcess(activeProcessId, MAX_OUTPUT_CHARS, sessionId);
      lastOutputLengthRef.current = res.outputLength;
      setOutput(res.output);
      setClearOffset((prev) => (prev > res.output.length ? 0 : prev));
    } catch {
      if (showSpinner) setError('Unable to refresh output.');
    } finally {
      if (showSpinner) setRefreshing(false);
    }
  }, [activeProcess?.processId, sessionId]);

  useEffect(() => {
    const api = nativeBridge();
    const activeProcessId = activeProcess?.processId;
    lastOutputLengthRef.current = 0;
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);

    if (!api?.readProcess || !activeProcessId) {
      setOutput('');
      return;
    }

    let cancelled = false;
    const loadFull = async () => {
      try {
        const res = await api.readProcess!(activeProcessId, MAX_OUTPUT_CHARS, sessionId);
        if (!cancelled) {
          lastOutputLengthRef.current = res.outputLength;
          setOutput(res.output);
        }
      } catch {
        // ignore if process was pruned
      }
    };
    const loadIncremental = async (nextLength: number) => {
      const prevLength = lastOutputLengthRef.current;
      if (nextLength === prevLength) return;
      if (nextLength < prevLength || prevLength === 0) {
        await loadFull();
        return;
      }
      const delta = nextLength - prevLength;
      if (delta >= MAX_OUTPUT_CHARS) {
        await loadFull();
        return;
      }
      try {
        const tailChars = Math.min(MAX_OUTPUT_CHARS, Math.max(500, delta + 64));
        const res = await api.readProcess!(activeProcessId, tailChars, sessionId);
        if (cancelled) return;
        const actualDelta = res.outputLength - prevLength;
        lastOutputLengthRef.current = res.outputLength;
        if (actualDelta > 0 && actualDelta <= res.output.length) {
          const chunk = res.output.slice(-actualDelta);
          setOutput((prev) => {
            const combined = prev + chunk;
            if (combined.length > MAX_OUTPUT_CHARS) {
              const dropped = combined.length - MAX_OUTPUT_CHARS;
              setClearOffset((c) => Math.max(0, c - dropped));
              return combined.slice(-MAX_OUTPUT_CHARS);
            }
            return combined;
          });
        } else if (actualDelta !== 0) {
          setOutput(res.output);
        }
      } catch {
        // ignore if process was pruned
      }
    };
    void loadFull();

    const unsub = api.onProcessUpdated?.((updated) => {
      if (updated.processId === activeProcessId) {
        void loadIncremental(updated.outputLength);
      }
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [activeProcess?.processId, sessionId]);

  const visibleOutput = useMemo(() => {
    const sliced = clearOffset > 0 && clearOffset <= output.length ? output.slice(clearOffset) : output;
    return normalizeTerminalOutput(sliced);
  }, [output, clearOffset]);

  useEffect(() => {
    const el = outputRef.current;
    if (!el) return;
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setHasUnreadBelow(false);
    } else {
      setHasUnreadBelow(true);
    }
  }, [visibleOutput]);

  const handleOutputScroll = () => {
    const el = outputRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < NEAR_BOTTOM_PX;
    isNearBottomRef.current = nearBottom;
    setShowJumpToBottom(!nearBottom);
    if (nearBottom) setHasUnreadBelow(false);
  };

  const handleCopyOutput = async () => {
    if (!visibleOutput) return;
    if (await copyText(visibleOutput)) {
      setCopiedOutput(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedOutput(false), 1600);
    }
  };

  const handleClearOutput = () => {
    setClearOffset(output.length);
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    inputRef.current?.focus();
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const api = nativeBridge();
    if (!api?.sendProcessInput || !activeProcess || !isRunning) return;

    setError(null);
    const cmd = input;
    const trimmed = cmd.trim();
    setInput('');
    setHistoryIndex(-1);
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);

    if (trimmed) {
      setHistory((prev) => (prev[0] === trimmed ? prev : [trimmed, ...prev.slice(0, 49)]));
    }

    try {
      if (isInteractiveShell) {
        const lower = trimmed.toLowerCase();
        if (lower === 'cls' || lower === 'clear') {
          setClearOffset(output.length);
          await api.sendProcessInput(
            activeProcess.processId,
            '[Console]::Out.Write("PS " + (Get-Location).Path + "> ")\n',
            undefined,
            sessionId
          );
          return;
        }
        if (lower === 'exit') {
          await api.sendProcessInput(activeProcess.processId, 'exit\n', 'exit\n', sessionId);
          return;
        }
        const wrapped = trimmed
          ? `${cmd}\n[Console]::Out.Write("\`nPS " + (Get-Location).Path + "> ")\n`
          : '[Console]::Out.Write("`nPS " + (Get-Location).Path + "> ")\n';
        await api.sendProcessInput(activeProcess.processId, wrapped, `${cmd}\n`, sessionId);
      } else {
        await api.sendProcessInput(activeProcess.processId, `${cmd}\n`, `${cmd}\n`, sessionId);
      }
    } catch {
      setError('Unable to send command.');
    }
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowUp') {
      if (history.length === 0) return;
      event.preventDefault();
      const nextIdx = Math.min(history.length - 1, historyIndex + 1);
      setHistoryIndex(nextIdx);
      setInput(history[nextIdx] ?? '');
    } else if (event.key === 'ArrowDown') {
      if (historyIndex <= 0) {
        setHistoryIndex(-1);
        setInput('');
        return;
      }
      event.preventDefault();
      const nextIdx = historyIndex - 1;
      setHistoryIndex(nextIdx);
      setInput(history[nextIdx] ?? '');
    }
  };

  const handleStop = async () => {
    const api = nativeBridge();
    if (!api?.stopProcess || !activeProcess) return;
    try {
      await api.stopProcess(activeProcess.processId, sessionId);
    } catch {
      setError('Unable to stop process.');
    }
  };

  const elapsedLabel = activeProcess?.startedAt
    ? formatDuration((activeProcess.endedAt ?? nowMs) - activeProcess.startedAt)
    : null;

  const commandTooltip = activeProcess
    ? [activeProcess.command, activeProcess.cwd ? `Folder: ${activeProcess.cwd}` : '']
        .filter(Boolean)
        .join('\n')
    : activeFolderLabel;

  const statusText = activeProcess
    ? isRunning
      ? 'Running'
      : activeProcess.status === 'killed'
        ? 'Stopped'
        : `Exit ${activeProcess.exitCode ?? 0}`
    : activeFolderLabel;

  const hasProcesses = processes.length > 0;

  return (
    <div className="flex-1 min-h-0 flex flex-col anim-tab-panel bg-[var(--color-bg-primary)]">
      {/* Process Header */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 h-9 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/30">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span
            aria-hidden="true"
            className={cn(
              'shrink-0 w-1.5 h-1.5 rounded-full',
              !activeProcess
                ? 'bg-[var(--color-text-tertiary)]/40'
                : isRunning
                  ? 'bg-emerald-500'
                  : isErrorExit
                    ? 'bg-red-500'
                    : 'bg-[var(--color-text-tertiary)]/55'
            )}
          />
          <Terminal
            size={12.5}
            strokeWidth={1.75}
            className="shrink-0 text-[var(--color-text-tertiary)]"
          />
          {processes.length > 1 ? (
            <select
              value={activeProcess?.processId ?? ''}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedId(nextId);
                setClearOffset(0);
                onSelectProcess?.(nextId);
              }}
              aria-label="Select terminal or process"
              title={commandTooltip}
              className="min-w-0 max-w-[220px] truncate rounded bg-transparent text-[11px] font-mono text-[var(--color-text-primary)] focus:outline-none cursor-pointer"
            >
              {processes.map((proc) => (
                <option key={proc.processId} value={proc.processId}>
                  {proc.command} (
                  {proc.status === 'running'
                    ? 'running'
                    : proc.status === 'killed'
                      ? 'stopped'
                      : `exit ${proc.exitCode ?? 0}`}
                  )
                </option>
              ))}
            </select>
          ) : (
            <span
              title={commandTooltip}
              className="truncate font-mono text-[11px] text-[var(--color-text-primary)]"
            >
              {activeProcess ? activeProcess.command : 'Terminal'}
            </span>
          )}

          <span
            className={cn(
              'shrink-0 text-[10.5px] font-mono tabular-nums',
              !activeProcess
                ? 'text-[var(--color-text-tertiary)]'
                : isRunning
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : isErrorExit
                    ? 'text-red-500'
                    : 'text-[var(--color-text-tertiary)]'
            )}
          >
            {statusText}
          </span>

          {elapsedLabel && (
            <span className="hidden sm:inline shrink-0 text-[10px] font-mono tabular-nums text-[var(--color-text-tertiary)]/80">
              {elapsedLabel}
            </span>
          )}
          {activeProcess?.pid != null && (
            <span className="hidden md:inline shrink-0 text-[10px] font-mono tabular-nums text-[var(--color-text-tertiary)]/70">
              PID {activeProcess.pid}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {activeProcess?.urls[0] && (
            <a
              href={activeProcess.urls[0]}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--color-brand-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors mr-0.5"
              title={`Open ${activeProcess.urls[0]}`}
            >
              <ExternalLink size={11} />
              <span className="hidden sm:inline">Open</span>
            </a>
          )}
          <button
            type="button"
            onClick={() => void handleCopyOutput()}
            disabled={!visibleOutput}
            title={copiedOutput ? 'Output copied' : 'Copy output'}
            aria-label="Copy output"
            className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-35 disabled:pointer-events-none cursor-pointer transition-colors"
          >
            {copiedOutput ? (
              <Check size={12} className="text-[var(--color-brand-primary)]" />
            ) : (
              <Copy size={11.5} strokeWidth={1.8} />
            )}
          </button>
          <button
            type="button"
            onClick={handleClearOutput}
            disabled={!visibleOutput}
            title="Clear output"
            aria-label="Clear output"
            className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-35 disabled:pointer-events-none cursor-pointer transition-colors"
          >
            <Trash2 size={11.5} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            onClick={() => void reloadActiveOutput(true)}
            disabled={!activeProcess || refreshing}
            title="Refresh output"
            aria-label="Refresh output"
            className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-35 disabled:pointer-events-none cursor-pointer transition-colors"
          >
            <RefreshCw size={11.5} strokeWidth={1.8} className={refreshing ? 'animate-spin' : ''} />
          </button>
          {isRunning ? (
            <button
              type="button"
              onClick={() => void handleStop()}
              title="Stop process"
              aria-label="Stop process"
              className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-red-500 hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
            >
              <Square size={10.5} strokeWidth={2} />
            </button>
          ) : (
            hasNativeTerminal && (
              <button
                type="button"
                onClick={() => void spawnTerminal()}
                disabled={spawning}
                title="Start new terminal"
                aria-label="Start new terminal"
                className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-40 cursor-pointer transition-colors"
              >
                <RotateCw size={11.5} strokeWidth={1.8} className={spawning ? 'animate-spin' : ''} />
              </button>
            )
          )}
          {hasNativeTerminal && (
            <button
              type="button"
              onClick={() => void spawnTerminal()}
              disabled={spawning}
              title="New terminal session"
              aria-label="New terminal session"
              className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-40 cursor-pointer transition-colors"
            >
              <Plus size={13} strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] text-red-500 border-b border-[var(--color-border-subtle)] bg-red-500/5">
          <span className="min-w-0 break-words">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
            className="shrink-0 rounded p-0.5 text-red-500/80 hover:bg-red-500/10 hover:text-red-500 cursor-pointer"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Output Area */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        {!processesLoaded && !hasProcesses ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-[11.5px] text-[var(--color-text-tertiary)]">
            <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
            Checking active sessions…
          </div>
        ) : !hasProcesses && !spawning ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
              No active terminal
            </p>
            <p className="text-[11px] text-[var(--color-text-tertiary)] max-w-[260px] leading-relaxed">
              {hasNativeTerminal
                ? `Start a shell in ${activeFolderLabel} to run commands and inspect output.`
                : 'Interactive terminals are available in the desktop app.'}
            </p>
            {hasNativeTerminal && (
              <button
                type="button"
                onClick={() => void spawnTerminal()}
                className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <Terminal size={12} strokeWidth={1.8} />
                Start terminal
              </button>
            )}
          </div>
        ) : (
          <pre
            ref={outputRef}
            onScroll={handleOutputScroll}
            onClick={() => {
              const sel = window.getSelection();
              if (!sel || sel.toString().length === 0) inputRef.current?.focus();
            }}
            className="flex-1 min-h-0 overflow-auto custom-scrollbar px-3.5 py-2.5 font-mono text-[11.5px] leading-[1.6] text-[var(--color-text-primary)] whitespace-pre-wrap break-words select-text cursor-text m-0"
          >
            {visibleOutput ? (
              visibleOutput
            ) : (
              <span className="text-[var(--color-text-tertiary)]">
                {spawning
                  ? `Starting terminal in ${activeFolderLabel}…`
                  : isRunning
                    ? 'Waiting for output…'
                    : 'No output recorded.'}
              </span>
            )}
          </pre>
        )}

        {showJumpToBottom && visibleOutput && (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute right-3 bottom-3 inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
          >
            {hasUnreadBelow && (
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--color-brand-primary)]" />
            )}
            <ArrowDown size={11} strokeWidth={2} />
            Jump to bottom
          </button>
        )}
      </div>

      {/* Input Bar */}
      <form
        onSubmit={handleSubmit}
        className="shrink-0 flex items-center gap-2 px-3 py-2 border-t border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/25"
      >
        <span
          className={cn(
            'font-mono text-[11.5px] select-none shrink-0',
            isRunning ? 'text-[var(--color-brand-primary)]' : 'text-[var(--color-text-tertiary)]/60'
          )}
        >
          PS&gt;
        </span>
        <input
          ref={inputRef}
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleInputKeyDown}
          disabled={!isRunning}
          placeholder={
            isRunning
              ? 'Type a command and press Enter…'
              : activeProcess
                ? 'Session ended — start a new terminal to run commands'
                : 'Start a terminal to run commands'
          }
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          className="flex-1 min-w-0 bg-transparent font-mono text-[11.5px] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none disabled:opacity-55"
        />
        <button
          type="submit"
          disabled={!isRunning}
          title="Send command (Enter)"
          aria-label="Send command"
          className="w-6 h-6 shrink-0 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors"
        >
          <CornerDownLeft size={12} strokeWidth={1.9} />
        </button>
      </form>
    </div>
  );
};
