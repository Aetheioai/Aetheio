import { create } from 'zustand';

/**
 * Live context fill for the composer indicator, kept outside React state so
 * streaming updates re-render only the meter, never the memoized ChatInput.
 */
type ContextUsageMode = 'chat' | 'agent';

interface ContextUsage {
  usedTokens: number;
  windowTokens: number;
  mode: ContextUsageMode;
  compacting?: boolean;
  compactedAt?: number;
}

interface ContextUsageStore {
  sessions: Record<string, ContextUsage>;
  publish: (sessionId: string, patch: Partial<ContextUsage>) => void;
  clear: (sessionId: string) => void;
}

const toNonNegInt = (value: number | undefined, fallback: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.round(value));
};

export const useContextUsageStore = create<ContextUsageStore>((set) => ({
  sessions: {},
  publish: (sessionId, patch) => {
    if (!sessionId) return;
    set((state) => {
      const prev = state.sessions[sessionId];
      const next: ContextUsage = {
        usedTokens: toNonNegInt(patch.usedTokens, prev?.usedTokens ?? 0),
        windowTokens: toNonNegInt(patch.windowTokens, prev?.windowTokens ?? 0),
        mode: patch.mode ?? prev?.mode ?? 'chat',
        compacting: patch.compacting ?? prev?.compacting,
        compactedAt: patch.compactedAt ?? prev?.compactedAt,
      };
      if (
        prev &&
        prev.usedTokens === next.usedTokens &&
        prev.windowTokens === next.windowTokens &&
        prev.mode === next.mode &&
        Boolean(prev.compacting) === Boolean(next.compacting) &&
        prev.compactedAt === next.compactedAt
      ) {
        return state;
      }
      return { sessions: { ...state.sessions, [sessionId]: next } };
    });
  },
  clear: (sessionId) =>
    set((state) => {
      if (!state.sessions[sessionId]) return state;
      const next = { ...state.sessions };
      delete next[sessionId];
      return { sessions: next };
    }),
}));

export function publishContextUsage(sessionId: string | null | undefined, patch: Partial<ContextUsage>): void {
  if (!sessionId) return;
  useContextUsageStore.getState().publish(sessionId, patch);
}

/**
 * Fills in an estimate when a stored conversation is opened before any turn
 * in this session has reported real usage. Never overwrites live data.
 */
export function seedContextUsage(
  sessionId: string | null | undefined,
  usage: { usedTokens: number; windowTokens: number; mode: ContextUsageMode }
): void {
  if (
    !sessionId ||
    !Number.isFinite(usage.usedTokens) ||
    usage.usedTokens <= 0 ||
    !Number.isFinite(usage.windowTokens) ||
    usage.windowTokens <= 0
  ) {
    return;
  }
  const current = useContextUsageStore.getState().sessions[sessionId];
  // Do not overwrite live usage or a freshly compacted session (whose fill was reset to 0).
  if (current && (current.compacting || current.usedTokens > 0 || current.compactedAt)) return;
  publishContextUsage(sessionId, usage);
}

export function contextUsagePercent(entry: ContextUsage | undefined): number | null {
  if (!entry || !Number.isFinite(entry.windowTokens) || entry.windowTokens <= 0) return null;
  if (!Number.isFinite(entry.usedTokens)) return null;
  return Math.min(100, Math.max(0, Math.round((entry.usedTokens / entry.windowTokens) * 100)));
}
