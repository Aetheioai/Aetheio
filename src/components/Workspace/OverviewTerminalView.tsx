import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Check,
  Copy,
  CornerDownLeft,
  ExternalLink,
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
const ANSI_ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

interface OutputState {
  text: string;
  clearOffset: number;
}

function trimTailSafe(text: string): { text: string; dropped: number } {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, dropped: 0 };
  let start = text.length - MAX_OUTPUT_CHARS;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;
  return { text: text.slice(start), dropped: start };
}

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
  return raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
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
  const [outputState, setOutputState] = useState<OutputState>({ text: '', clearOffset: 0 });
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
  const mountedRef = useRef(true);
  const activeProcessIdRef = useRef<string | null>(null);
  const autoSpawnedRef = useRef(false);
  const spawnInFlightRef = useRef(false);
  const loadedProcessIdRef = useRef<string | null>(null);
  const isNearBottomRef = useRef(true);
  const lastOutputLengthRef = useRef(0);
  const prevVisibleLenRef = useRef(0);
  const inputChainRef = useRef<Promise<void>>(Promise.resolve());
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hasNativeTerminal = Boolean(nativeBridge()?.openTerminal);
  const output = outputState.text;
  const clearOffset = outputState.clearOffset;
  const isAlive = (processId?: string) =>
    mountedRef.current && (!processId || activeProcessIdRef.current === processId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (initialProcessId) setSelectedId(initialProcessId);
  }, [initialProcessId]);

  const sessionProcesses = useMemo(
    () => processes.filter((p) => !p.sessionId || p.sessionId === sessionId),
    [processes, sessionId]
  );

  const activeProcess = useMemo(() => {
    if (selectedId) {
      const match = sessionProcesses.find((p) => p.processId === selectedId);
      if (match) return match;
    }
    const runningTerminal = sessionProcesses.find(
      (p) => p.status === 'running' && p.processId.startsWith('term_')
    );
    return runningTerminal ?? sessionProcesses[0] ?? null;
  }, [sessionProcesses, selectedId]);

  activeProcessIdRef.current = activeProcess?.processId ?? null;

  const isRunning = activeProcess?.status === 'running';
  const hasRunningShell = sessionProcesses.some(
    (p) => p.status === 'running' && p.processId.startsWith('term_')
  );
  const isErrorExit =
    Boolean(activeProcess) &&
    activeProcess!.status !== 'running' &&
    (activeProcess!.status === 'killed' || (activeProcess!.exitCode ?? 0) !== 0);
  const isInteractiveShell = Boolean(activeProcess?.processId.startsWith('term_'));
  const isPowerShell =
    isInteractiveShell && /pwsh|powershell/i.test(activeProcess?.command ?? '');
  const hasProcesses = sessionProcesses.length > 0;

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
    if (spawnInFlightRef.current) return;
    spawnInFlightRef.current = true;
    setSpawning(true);
    setError(null);
    try {
      const proc = await api.openTerminal(sessionId);
      if (!mountedRef.current) return;
      loadedProcessIdRef.current = proc.processId;
      setSelectedId(proc.processId);
      isNearBottomRef.current = true;
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      onSelectProcess?.(proc.processId);
      const read = await api.readProcess?.(proc.processId, MAX_OUTPUT_CHARS, sessionId);
      if (!mountedRef.current) return;
      if (read) {
        lastOutputLengthRef.current = read.outputLength;
        setOutputState({ text: read.output, clearOffset: 0 });
      }
      requestAnimationFrame(() => {
        if (!mountedRef.current) return;
        scrollToBottom();
        inputRef.current?.focus();
      });
    } catch {
      if (mountedRef.current) setError('Unable to start terminal session.');
    } finally {
      spawnInFlightRef.current = false;
      if (mountedRef.current) setSpawning(false);
    }
  }, [sessionId, onSelectProcess, scrollToBottom]);

  useEffect(() => {
    if (!processesLoaded || autoSpawnedRef.current || !hasNativeTerminal) return;
    // Decide once per mount: an exited shell must not respawn itself.
    autoSpawnedRef.current = true;
    const hasRunningTerminal = sessionProcesses.some(
      (p) => p.status === 'running' && p.processId.startsWith('term_')
    );
    const boundProcessExists =
      Boolean(initialProcessId) && sessionProcesses.some((p) => p.processId === initialProcessId);
    const isTerminalTab = !initialProcessId || initialProcessId.startsWith('term_');
    if (isTerminalTab && !hasRunningTerminal && !boundProcessExists) {
      void spawnTerminal();
    }
  }, [initialProcessId, sessionProcesses, processesLoaded, hasNativeTerminal, spawnTerminal]);

  const reloadActiveOutput = useCallback(async (showSpinner = false) => {
    const api = nativeBridge();
    const activeProcessId = activeProcess?.processId;
    if (!api?.readProcess || !activeProcessId) return;
    if (showSpinner) setRefreshing(true);
    try {
      const res = await api.readProcess(activeProcessId, MAX_OUTPUT_CHARS, sessionId);
      if (!isAlive(activeProcessId)) return;
      lastOutputLengthRef.current = res.outputLength;
      setOutputState((prev) => ({
        text: res.output,
        clearOffset: prev.clearOffset > res.output.length ? 0 : prev.clearOffset,
      }));
    } catch {
      if (showSpinner && isAlive(activeProcessId)) setError('Unable to refresh output.');
    } finally {
      if (showSpinner && isAlive(activeProcessId)) setRefreshing(false);
    }
  }, [activeProcess?.processId, sessionId]);

  useEffect(() => {
    const api = nativeBridge();
    const activeProcessId = activeProcess?.processId;
    const processChanged = loadedProcessIdRef.current !== (activeProcessId ?? null);
    loadedProcessIdRef.current = activeProcessId ?? null;
    if (processChanged) {
      lastOutputLengthRef.current = 0;
      prevVisibleLenRef.current = 0;
      isNearBottomRef.current = true;
      inputChainRef.current = Promise.resolve();
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      setError(null);
      setOutputState({ text: '', clearOffset: 0 });
    }

    if (!api?.readProcess || !activeProcessId) {
      setOutputState({ text: '', clearOffset: 0 });
      return;
    }

    let cancelled = false;
    let inFlight = false;
    let pendingFull = false;
    let pendingLength: number | null = null;

    const runLoadFull = async () => {
      try {
        const res = await api.readProcess!(activeProcessId, MAX_OUTPUT_CHARS, sessionId);
        if (cancelled) return;
        lastOutputLengthRef.current = res.outputLength;
        setOutputState((prev) => ({
          text: res.output,
          clearOffset: prev.clearOffset > res.output.length ? 0 : prev.clearOffset,
        }));
      } catch {
        // ignore if process was pruned
      }
    };

    const runLoadIncremental = async (nextLength: number) => {
      const prevLength = lastOutputLengthRef.current;
      if (nextLength === prevLength) return;
      if (nextLength < prevLength || prevLength === 0) {
        await runLoadFull();
        return;
      }
      const delta = nextLength - prevLength;
      if (delta >= MAX_OUTPUT_CHARS) {
        await runLoadFull();
        return;
      }
      try {
        const tailChars = Math.min(MAX_OUTPUT_CHARS, Math.max(500, Math.floor(delta) + 64));
        const res = await api.readProcess!(activeProcessId, tailChars, sessionId);
        if (cancelled) return;
        const currentPrev = lastOutputLengthRef.current;
        const actualDelta = res.outputLength - currentPrev;
        if (actualDelta === 0) return;
        if (actualDelta < 0 || actualDelta >= MAX_OUTPUT_CHARS) {
          await runLoadFull();
          return;
        }
        // Backend outputLength and tailChars count Unicode scalar values, not UTF-16 code units.
        const codePoints = Array.from(res.output);
        if (actualDelta > codePoints.length) {
          await runLoadFull();
          return;
        }
        lastOutputLengthRef.current = res.outputLength;
        const chunk = codePoints.slice(-actualDelta).join('');
        setOutputState((prev) => {
          const { text, dropped } = trimTailSafe(prev.text + chunk);
          return {
            text,
            clearOffset: dropped > 0 ? Math.max(0, prev.clearOffset - dropped) : prev.clearOffset,
          };
        });
      } catch {
        // ignore if process was pruned
      }
    };

    const pump = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        while (!cancelled) {
          if (pendingFull) {
            pendingFull = false;
            pendingLength = null;
            await runLoadFull();
          } else if (pendingLength !== null) {
            const target = pendingLength;
            pendingLength = null;
            await runLoadIncremental(target);
          } else {
            break;
          }
        }
      } finally {
        inFlight = false;
      }
    };

    pendingFull = true;
    void pump();

    const unsub = api.onProcessUpdated?.((updated) => {
      if (updated.processId === activeProcessId && updated.sessionId === sessionId) {
        pendingLength = updated.outputLength;
        void pump();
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

  const syncScrollState = useCallback((el: HTMLPreElement) => {
    if (el.clientHeight === 0 || el.clientWidth === 0) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < NEAR_BOTTOM_PX;
    isNearBottomRef.current = nearBottom;
    setShowJumpToBottom(!nearBottom && el.scrollHeight - el.clientHeight > 2);
    if (nearBottom) setHasUnreadBelow(false);
  }, []);

  useEffect(() => {
    const el = outputRef.current;
    if (!el) return;
    if (el.clientHeight === 0 || el.clientWidth === 0) {
      prevVisibleLenRef.current = visibleOutput.length;
      return;
    }
    const grew = visibleOutput.length > prevVisibleLenRef.current;
    prevVisibleLenRef.current = visibleOutput.length;
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setHasUnreadBelow(false);
      setShowJumpToBottom(false);
    } else if (el.scrollHeight - el.clientHeight <= 2) {
      isNearBottomRef.current = true;
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
    } else if (grew) {
      setHasUnreadBelow(true);
    }
  }, [visibleOutput]);

  useEffect(() => {
    const el = outputRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (el.clientHeight === 0 || el.clientWidth === 0) return;
      if (isNearBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        setShowJumpToBottom(false);
        setHasUnreadBelow(false);
      } else {
        syncScrollState(el);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasProcesses, spawning, syncScrollState]);

  const handleOutputScroll = () => {
    const el = outputRef.current;
    if (!el) return;
    syncScrollState(el);
  };

  const handleCopyOutput = async () => {
    if (!visibleOutput) return;
    if (await copyText(visibleOutput)) {
      if (!mountedRef.current) return;
      setCopiedOutput(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedOutput(false);
      }, 1600);
    }
  };

  const handleClearOutput = () => {
    setOutputState((prev) => ({ text: prev.text, clearOffset: prev.text.length }));
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    inputRef.current?.focus();
  };

  const enqueueInput = (
    processId: string,
    originalCmd: string,
    text: string,
    echoText?: string
  ) => {
    const api = nativeBridge();
    if (!api?.sendProcessInput) return;
    inputChainRef.current = inputChainRef.current
      .then(() => api.sendProcessInput!(processId, text, echoText, sessionId).then(() => undefined))
      .catch(() => {
        if (!isAlive(processId)) return;
        setError('Unable to send command.');
        if (originalCmd) setInput((prev) => (prev === '' ? originalCmd : prev));
      });
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const api = nativeBridge();
    if (!api?.sendProcessInput || !activeProcess || !isRunning) return;

    setError(null);
    const cmd = input;
    const trimmed = cmd.trim();
    const processId = activeProcess.processId;
    setInput('');
    setHistoryIndex(-1);
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);

    if (trimmed) {
      setHistory((prev) => (prev[0] === trimmed ? prev : [trimmed, ...prev.slice(0, 49)]));
    }

    if (isInteractiveShell) {
      const lower = trimmed.toLowerCase();
      if (lower === 'cls' || lower === 'clear') {
        setOutputState((prev) => ({ text: prev.text, clearOffset: prev.text.length }));
        enqueueInput(
          processId,
          '',
          isPowerShell ? '[Console]::Out.Write("PS " + (Get-Location).Path + "> ")\n' : '\n'
        );
        return;
      }
      if (isPowerShell && lower !== 'exit') {
        const wrapped = trimmed
          ? `${cmd}\n[Console]::Out.Write("\`nPS " + (Get-Location).Path + "> ")\n`
          : '[Console]::Out.Write("`nPS " + (Get-Location).Path + "> ")\n';
        enqueueInput(processId, cmd, wrapped, `${cmd}\n`);
        return;
      }
    }
    enqueueInput(processId, cmd, `${cmd}\n`, `${cmd}\n`);
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === 'Enter') event.preventDefault();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      handleClearOutput();
      return;
    }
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
      if (isAlive()) setError('Unable to stop process.');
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
          {sessionProcesses.length > 1 ? (
            <select
              value={activeProcess?.processId ?? ''}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedId(nextId);
                setOutputState((prev) => ({ text: prev.text, clearOffset: 0 }));
                onSelectProcess?.(nextId);
              }}
              aria-label="Select terminal or process"
              title={commandTooltip}
              className="min-w-0 max-w-[220px] truncate rounded bg-transparent text-[11px] font-mono text-[var(--color-text-primary)] focus:outline-none cursor-pointer"
            >
              {sessionProcesses.map((proc) => (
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
          {isRunning && (
            <button
              type="button"
              onClick={() => void handleStop()}
              title="Stop process"
              aria-label="Stop process"
              className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-red-500 hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
            >
              <Square size={10.5} strokeWidth={2} />
            </button>
          )}
          {!hasRunningShell && hasNativeTerminal && (
            <button
              type="button"
              onClick={() => void spawnTerminal()}
              disabled={spawning}
              title="Start terminal"
              aria-label="Start terminal"
              className="w-6 h-6 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-40 cursor-pointer transition-colors"
            >
              <RotateCw size={11.5} strokeWidth={1.8} className={spawning ? 'animate-spin' : ''} />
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
          {isPowerShell ? 'PS>' : isInteractiveShell ? '$' : '>'}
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
