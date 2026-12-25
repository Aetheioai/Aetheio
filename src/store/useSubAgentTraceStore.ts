import { create } from 'zustand';
import type { SubAgentRun, SubAgentStatus, ToolCallItem } from '../types';
import type { SubAgentTraceEventPayload } from '../services/chat-engine/runTurn';

export type SubAgentTraceItem =
  | { id: string; kind: 'thought'; text: string }
  | { id: string; kind: 'text'; text: string }
  | { id: string; kind: 'tool'; tool: ToolCallItem };

export interface SubAgentConfig {
  provider?: string;
  model?: string;
  openRouterTag?: string;
  reasoning?: string;
}

export interface SubAgentTraceEntry {
  meta?: SubAgentRun;
  config?: SubAgentConfig;
  items: SubAgentTraceItem[];
  updatedAt: number;
}

const MAX_TEXT_CHARS = 150_000;
const MAX_TOOL_OUTPUT_CHARS = 32_768;
const MAX_ITEMS = 200;
const MAX_ENTRIES = 100;

let nextTraceItemId = 0;

export function subAgentTraceKey(sessionId: string, batchId: string, agentId: string): string {
  return `${sessionId}:${batchId}:${agentId}`;
}

function trimTail(items: SubAgentTraceItem[], kind: 'thought' | 'text', length: number): SubAgentTraceItem[] {
  if (length <= 0) return items;
  let remaining = length;
  const next = items.slice();
  for (let i = next.length - 1; i >= 0 && remaining > 0; i--) {
    const item = next[i];
    if (item.kind !== kind) continue;
    if (item.text.length <= remaining) {
      remaining -= item.text.length;
      next.splice(i, 1);
    } else {
      next[i] = { ...item, text: item.text.slice(0, item.text.length - remaining) };
      remaining = 0;
    }
  }
  return next;
}

function capText(text: string): string {
  if (text.length <= MAX_TEXT_CHARS) return text;
  return text.slice(text.length - MAX_TEXT_CHARS);
}

function capToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output;
  return output.slice(0, MAX_TOOL_OUTPUT_CHARS);
}

function capItems(items: SubAgentTraceItem[]): SubAgentTraceItem[] {
  if (items.length <= MAX_ITEMS) return items;
  return items.slice(items.length - MAX_ITEMS);
}

function isEntryActive(entry: SubAgentTraceEntry): boolean {
  if (entry.meta?.status === 'running') return true;
  return entry.items.some((item) => item.kind === 'tool' && item.tool.status === 'executing');
}

function pruneEntries(
  entries: Record<string, SubAgentTraceEntry>,
  keepKey: string
): Record<string, SubAgentTraceEntry> {
  const keys = Object.keys(entries);
  if (keys.length <= MAX_ENTRIES) return entries;
  const evictable = keys
    .filter((k) => k !== keepKey && !isEntryActive(entries[k]))
    .sort((a, b) => entries[a].updatedAt - entries[b].updatedAt);
  const toRemove = keys.length - MAX_ENTRIES;
  if (evictable.length === 0) return entries;
  const next = { ...entries };
  for (let i = 0; i < Math.min(toRemove, evictable.length); i++) {
    delete next[evictable[i]];
  }
  return next;
}

interface SubAgentTraceStore {
  entries: Record<string, SubAgentTraceEntry>;
  setMeta: (sessionId: string, run: SubAgentRun, config?: SubAgentConfig) => void;
  applyEvent: (
    sessionId: string,
    batchId: string,
    agentId: string,
    event: SubAgentTraceEventPayload,
    now?: number
  ) => void;
  settleSession: (
    sessionId: string,
    fallbackStatus: Extract<SubAgentStatus, 'failed' | 'cancelled'>,
    now?: number
  ) => void;
  clearSession: (sessionId: string) => void;
  clearAll: () => void;
}

export const useSubAgentTraceStore = create<SubAgentTraceStore>((set) => ({
  entries: {},

  setMeta: (sessionId, run, config) => {
    if (!sessionId) return;
    const key = subAgentTraceKey(sessionId, run.batchId, run.id);
    set((state) => {
      const prev = state.entries[key];
      const prevMeta = prev?.meta;
      // Never let a stale/out-of-order `running` event reopen a settled run.
      const keepSettled = Boolean(prevMeta && prevMeta.status !== 'running' && run.status === 'running');
      const status: SubAgentStatus = keepSettled ? prevMeta!.status : run.status;
      const startedAt = prevMeta?.startedAt ?? run.startedAt;
      const rawEndedAt = status !== 'running' ? (prevMeta?.endedAt ?? run.endedAt) : undefined;
      const endedAt =
        rawEndedAt !== undefined && startedAt !== undefined && rawEndedAt < startedAt
          ? startedAt
          : rawEndedAt;
      const mergedMeta: SubAgentRun = {
        ...prevMeta,
        ...run,
        status,
        label: keepSettled ? (prevMeta!.label || run.label) : run.label,
        task: keepSettled ? (prevMeta!.task || run.task) : run.task,
        activity: status !== 'running' ? undefined : (run.activity ?? prevMeta?.activity),
        report: run.report !== undefined ? run.report : prevMeta?.report,
        error: run.error !== undefined ? run.error : prevMeta?.error,
        steps: Math.max(prevMeta?.steps ?? 0, run.steps),
        toolCalls: Math.max(prevMeta?.toolCalls ?? 0, run.toolCalls),
        batchTotal: Math.max(prevMeta?.batchTotal ?? 1, run.batchTotal || 1),
        startedAt,
        endedAt,
      };
      const mergedConfig = config
        ? {
            provider: config.provider ?? prev?.config?.provider,
            model: config.model ?? prev?.config?.model,
            openRouterTag: config.openRouterTag ?? prev?.config?.openRouterTag,
            reasoning: config.reasoning ?? prev?.config?.reasoning,
          }
        : prev?.config;
      return {
        entries: pruneEntries(
          {
            ...state.entries,
            [key]: {
              meta: mergedMeta,
              config: mergedConfig,
              items: prev?.items ?? [],
              updatedAt: Date.now(),
            },
          },
          key
        ),
      };
    });
  },

  applyEvent: (sessionId, batchId, agentId, event, now = Date.now()) => {
    if (!sessionId) return;
    const key = subAgentTraceKey(sessionId, batchId, agentId);
    set((state) => {
      const prev = state.entries[key];
      let items = prev?.items ?? [];

      if (event.kind === 'thought' || event.kind === 'text') {
        if (!event.content) return state;
        const last = items[items.length - 1];
        if (last && last.kind === event.kind) {
          items = items.slice();
          items[items.length - 1] = {
            ...last,
            text: capText(last.text + event.content),
          };
        } else {
          items = capItems([
            ...items,
            {
              id: `${event.kind}-${++nextTraceItemId}-${now}`,
              kind: event.kind,
              text: capText(event.content),
            },
          ]);
        }
      } else if (event.kind === 'rollback') {
        if (!prev) return state;
        const afterText = trimTail(items, 'text', event.textLength);
        const afterThought = trimTail(afterText, 'thought', event.thoughtLength);
        if (afterThought === items) return state;
        items = afterThought;
      } else if (event.kind === 'tool') {
        const status: ToolCallItem['status'] =
          event.status === 'error' || event.status === 'cancelled'
            ? 'error'
            : event.status === 'completed' || event.status === 'success'
              ? 'completed'
              : 'executing';
        const output = typeof event.output === 'string' ? capToolOutput(event.output) : '';
        const existingIdx = event.toolId
          ? items.findIndex((item) => item.kind === 'tool' && item.tool.id === event.toolId)
          : -1;
        if (existingIdx >= 0) {
          const existing = items[existingIdx] as Extract<SubAgentTraceItem, { kind: 'tool' }>;
          const alreadySettled = existing.tool.status !== 'executing';
          if (alreadySettled && status === 'executing') return state;
          const endedAt =
            status === 'executing'
              ? undefined
              : alreadySettled
                ? (existing.tool.endedAt ?? now)
                : existing.tool.startedAt !== undefined
                  ? Math.max(existing.tool.startedAt, now)
                  : now;
          items = items.slice();
          items[existingIdx] = {
            ...existing,
            tool: {
              ...existing.tool,
              name: event.name || existing.tool.name,
              args: event.args !== undefined ? event.args : existing.tool.args,
              output: output || existing.tool.output,
              status,
              step: event.step ?? existing.tool.step,
              endedAt,
            },
          };
        } else {
          // Ignore late tool starts for a sub-agent that has already settled.
          if (status === 'executing' && prev?.meta && prev.meta.status !== 'running') {
            return state;
          }
          items = capItems([
            ...items,
            {
              id: event.toolId ? `tool-${event.toolId}` : `tool-${++nextTraceItemId}`,
              kind: 'tool',
              tool: {
                id: event.toolId,
                name: event.name,
                args: event.args,
                output,
                status,
                step: event.step,
                startedAt: now,
                endedAt: status === 'executing' ? undefined : now,
              },
            },
          ]);
        }
      }

      return {
        entries: pruneEntries(
          {
            ...state.entries,
            [key]: {
              meta: prev?.meta,
              config: prev?.config,
              items,
              updatedAt: now,
            },
          },
          key
        ),
      };
    });
  },

  settleSession: (sessionId, fallbackStatus, now = Date.now()) => {
    if (!sessionId) return;
    const prefix = `${sessionId}:`;
    set((state) => {
      let changed = false;
      const nextEntries = { ...state.entries };
      for (const [key, entry] of Object.entries(state.entries)) {
        if (!key.startsWith(prefix)) continue;
        const metaRunning = entry.meta?.status === 'running';
        const hasExecutingTool = entry.items.some(
          (item) => item.kind === 'tool' && item.tool.status === 'executing'
        );
        if (!metaRunning && !hasExecutingTool) continue;
        changed = true;
        const metaEndedAt =
          entry.meta?.endedAt ??
          (entry.meta?.startedAt !== undefined ? Math.max(entry.meta.startedAt, now) : now);
        nextEntries[key] = {
          ...entry,
          meta: metaRunning && entry.meta
            ? {
                ...entry.meta,
                status: fallbackStatus,
                activity: undefined,
                error:
                  entry.meta.error ||
                  (fallbackStatus === 'cancelled'
                    ? 'Stopped before completing.'
                    : 'Turn ended before this sub-agent finished.'),
                endedAt: metaEndedAt,
              }
            : entry.meta,
          items: hasExecutingTool
            ? entry.items.map((item) =>
                item.kind === 'tool' && item.tool.status === 'executing'
                  ? {
                      ...item,
                      tool: {
                        ...item.tool,
                        status: 'error' as const,
                        output:
                          item.tool.output ||
                          (fallbackStatus === 'cancelled'
                            ? 'Stopped before completing.'
                            : 'Turn ended before this tool finished.'),
                        endedAt:
                          item.tool.startedAt !== undefined
                            ? Math.max(item.tool.startedAt, now)
                            : now,
                      },
                    }
                  : item
              )
            : entry.items,
          updatedAt: now,
        };
      }
      return changed ? { entries: nextEntries } : state;
    });
  },

  clearSession: (sessionId) => {
    if (!sessionId) return;
    const prefix = `${sessionId}:`;
    set((state) => {
      let changed = false;
      const nextEntries: Record<string, SubAgentTraceEntry> = {};
      for (const [key, entry] of Object.entries(state.entries)) {
        if (key.startsWith(prefix)) {
          changed = true;
        } else {
          nextEntries[key] = entry;
        }
      }
      return changed ? { entries: nextEntries } : state;
    });
  },

  clearAll: () => {
    set((state) => (Object.keys(state.entries).length === 0 ? state : { entries: {} }));
  },
}));
