/**
 * Privacy-conscious in-memory ring buffer for Agent turn diagnostics.
 * Never records message text, tool output, argument values, or API keys.
 * Opt into console dumps via `localStorage.setItem('aetheio-agent-trace', '1')`.
 */
import type { PiTurnChunk } from './runTurn';

function canonicalByteLength(value: unknown): number {
  if (value === null || typeof value !== 'object') {
    return (JSON.stringify(value) ?? 'undefined').length;
  }
  if (Array.isArray(value)) {
    let total = 2;
    for (let index = 0; index < value.length; index++) {
      if (index > 0) total += 1;
      total += canonicalByteLength(value[index]);
    }
    return total;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  let total = 2;
  for (let index = 0; index < keys.length; index++) {
    if (index > 0) total += 1;
    const key = keys[index];
    total += JSON.stringify(key).length + 1 + canonicalByteLength(record[key]);
  }
  return total;
}

interface TracedToolCall {
  name: string;
  status: string;
  step?: number;
  argsBytes: number;
  argsKeys: string[];
  durationMs?: number;
}

export interface TurnTraceSnapshot {
  id: string;
  sessionId: string;
  provider: string | null;
  model: string | null;
  startedAt: number;
  durationMs: number;
  outcome: 'running' | 'done' | 'error' | 'aborted';
  // Constructor name only; error messages can echo request bodies.
  errorName?: string;
  chunks: { text: number; thought: number; tool: number; usage: number; sources: number };
  textChars: number;
  thoughtChars: number;
  tools: TracedToolCall[];
  usage?: { promptTokens: number; completionTokens: number; cachedTokens: number };
}

export interface TurnTrace {
  observe(chunk: PiTurnChunk): void;
  finish(outcome: 'done' | 'error' | 'aborted', error?: unknown): TurnTraceSnapshot;
  snapshot(): TurnTraceSnapshot;
}

interface TurnTraceOptions {
  sessionId: string;
  provider?: string | null;
  model?: string | null;
}

const MAX_TRACES = 20;
const TRACE_FLAG_KEY = 'aetheio-agent-trace';

const traces: TurnTraceSnapshot[] = [];

export function getRecentTurnTraces(): readonly TurnTraceSnapshot[] {
  return traces;
}

export function clearTurnTraces(): void {
  traces.length = 0;
}

function traceEnabled(): boolean {
  try {
    return localStorage.getItem(TRACE_FLAG_KEY) === '1';
  } catch {
    return false;
  }
}

export function describeArgs(args: unknown): { argsBytes: number; argsKeys: string[] } {
  if (args === null || typeof args !== 'object') {
    const size = typeof args === 'string' ? args.length : 0;
    return { argsBytes: size, argsKeys: [] };
  }
  let argsBytes = 0;
  try {
    argsBytes = canonicalByteLength(args);
  } catch {
    // A value JSON cannot serialize is measured as empty, as before.
  }
  return {
    argsBytes,
    argsKeys: Array.isArray(args) ? ['[]'] : Object.keys(args as Record<string, unknown>).sort(),
  };
}

function recordTurnTrace(snapshot: TurnTraceSnapshot): void {
  traces.push(snapshot);
  while (traces.length > MAX_TRACES) traces.shift();
  if (traceEnabled()) {
    console.debug('[pi-agent:turn]', snapshot);
  }
}

export function createTurnTrace(options: TurnTraceOptions): TurnTrace {
  const startedAt = Date.now();
  const openTools = new Map<string, { index: number; startedAt: number }>();
  const state: TurnTraceSnapshot = {
    id: `turn-${startedAt}-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: options.sessionId,
    provider: options.provider ?? null,
    model: options.model ?? null,
    startedAt,
    durationMs: 0,
    outcome: 'running',
    chunks: { text: 0, thought: 0, tool: 0, usage: 0, sources: 0 },
    textChars: 0,
    thoughtChars: 0,
    tools: [],
  };

  const snapshot = (): TurnTraceSnapshot => ({
    ...state,
    chunks: { ...state.chunks },
    tools: state.tools.map((tool) => ({ ...tool, argsKeys: [...tool.argsKeys] })),
    durationMs: Math.max(0, Date.now() - startedAt),
  });

  const trace: TurnTrace = {
    observe(chunk) {
      if (chunk.type === 'text') {
        state.chunks.text += 1;
        state.textChars += chunk.content?.length ?? 0;
        return;
      }
      if (chunk.type === 'thought') {
        state.chunks.thought += 1;
        state.thoughtChars += chunk.content?.length ?? 0;
        return;
      }
      if (chunk.type === 'sources') {
        state.chunks.sources += 1;
        return;
      }
      if (chunk.type === 'sub_agent' || chunk.type === 'sub_agent_event') {
        return;
      }
      if (chunk.type === 'usage') {
        state.chunks.usage += 1;
        state.usage = {
          promptTokens: chunk.promptTokens ?? 0,
          completionTokens: chunk.completionTokens ?? 0,
          cachedTokens: chunk.cachedTokens ?? 0,
        };
        return;
      }
      if (chunk.type !== 'tool') return;
      state.chunks.tool += 1;
      const callId = chunk.id ?? '';
      if (chunk.status === 'executing') {
        const shape = describeArgs(chunk.args);
        if (callId && openTools.has(callId)) {
          const existing = state.tools[openTools.get(callId)!.index];
          if (existing) {
            existing.step = chunk.step ?? existing.step;
            existing.argsBytes = shape.argsBytes;
            existing.argsKeys = shape.argsKeys;
          }
          return;
        }
        if (callId) {
          openTools.set(callId, { index: state.tools.length, startedAt: Date.now() });
        }
        state.tools.push({
          name: chunk.name ?? 'unknown',
          status: 'executing',
          step: chunk.step,
          argsBytes: shape.argsBytes,
          argsKeys: shape.argsKeys,
        });
        return;
      }
      const open = callId ? openTools.get(callId) : undefined;
      const durationMs = open ? Math.max(0, Date.now() - open.startedAt) : undefined;
      const entry = open ? state.tools[open.index] : undefined;
      if (entry) {
        entry.status = chunk.status ?? 'completed';
        entry.durationMs = durationMs;
      } else {
        state.tools.push({
          name: chunk.name ?? 'unknown',
          status: chunk.status ?? 'completed',
          step: chunk.step,
          argsBytes: 0,
          argsKeys: [],
          durationMs,
        });
      }
      if (callId) openTools.delete(callId);
    },
    snapshot,
    finish(outcome, error) {
      const finished = snapshot();
      finished.outcome = outcome;
      if (error instanceof Error) finished.errorName = error.name;
      else if (error !== undefined) finished.errorName = typeof error;
      recordTurnTrace(finished);
      return finished;
    },
  };
  return trace;
}

