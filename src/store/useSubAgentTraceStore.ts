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
const MAX_ITEMS = 200;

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

function capItems(items: SubAgentTraceItem[]): SubAgentTraceItem[] {
  if (items.length <= MAX_ITEMS) return items;
  return items.slice(items.length - MAX_ITEMS);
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
}

export const useSubAgentTraceStore = create<SubAgentTraceStore>((set) => ({
  entries: {},

  setMeta: (sessionId, run, config) => {
    if (!sessionId) return;
    const key = subAgentTraceKey(sessionId, run.batchId, run.id);
    set((state) => {
      const prev = state.entries[key];
      const mergedMeta: SubAgentRun = {
        ...prev?.meta,
        ...run,
        activity: run.status !== 'running' ? undefined : (run.activity ?? prev?.meta?.activity),
        report: run.report !== undefined ? run.report : prev?.meta?.report,
        error: run.error !== undefined ? run.error : prev?.meta?.error,
        startedAt: prev?.meta?.startedAt ?? run.startedAt,
        endedAt: run.status !== 'running' ? (prev?.meta?.endedAt ?? run.endedAt) : undefined,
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
        entries: {
          ...state.entries,
          [key]: {
            meta: mergedMeta,
            config: mergedConfig,
            items: prev?.items ?? [],
            updatedAt: Date.now(),
          },
        },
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
              id: `${event.kind}-${items.length}-${now}`,
              kind: event.kind,
              text: capText(event.content),
            },
          ]);
        }
      } else if (event.kind === 'rollback') {
        items = trimTail(items, 'text', event.textLength);
        items = trimTail(items, 'thought', event.thoughtLength);
      } else if (event.kind === 'tool') {
        const status: ToolCallItem['status'] =
          event.status === 'error'
            ? 'error'
            : event.status === 'completed' || event.status === 'success'
              ? 'completed'
              : 'executing';
        const existingIdx = items.findIndex(
          (item) => item.kind === 'tool' && item.tool.id === event.toolId
        );
        if (existingIdx >= 0) {
          const existing = items[existingIdx] as Extract<SubAgentTraceItem, { kind: 'tool' }>;
          items = items.slice();
          items[existingIdx] = {
            ...existing,
            tool: {
              ...existing.tool,
              name: event.name || existing.tool.name,
              args: event.args !== undefined ? event.args : existing.tool.args,
              output: event.output,
              status,
              step: event.step ?? existing.tool.step,
              endedAt: status === 'executing' ? undefined : now,
            },
          };
        } else {
          items = capItems([
            ...items,
            {
              id: `tool-${event.toolId}`,
              kind: 'tool',
              tool: {
                id: event.toolId,
                name: event.name,
                args: event.args,
                output: event.output,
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
        entries: {
          ...state.entries,
          [key]: {
            meta: prev?.meta,
            config: prev?.config,
            items,
            updatedAt: now,
          },
        },
      };
    });
  },

  settleSession: (sessionId, fallbackStatus, now = Date.now()) => {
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
                endedAt: entry.meta.endedAt ?? now,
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
                        endedAt: now,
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
}));
