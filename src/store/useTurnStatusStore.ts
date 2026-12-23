import { create } from 'zustand';

// Kept outside React state so phase changes re-render only the indicator row.
type TurnPhase = 'waiting' | 'streaming' | 'retrying';

interface TurnStatus {
  phase: TurnPhase;
  detail?: string;
}

interface TurnStatusStore {
  sessions: Record<string, TurnStatus>;
  publish: (sessionId: string, status: TurnStatus) => void;
  clear: (sessionId: string) => void;
}

export const useTurnStatusStore = create<TurnStatusStore>((set) => ({
  sessions: {},
  publish: (sessionId, status) =>
    set((state) => {
      const prev = state.sessions[sessionId];
      if (prev && prev.phase === status.phase && prev.detail === status.detail) return state;
      return { sessions: { ...state.sessions, [sessionId]: status } };
    }),
  clear: (sessionId) =>
    set((state) => {
      if (!state.sessions[sessionId]) return state;
      const next = { ...state.sessions };
      delete next[sessionId];
      return { sessions: next };
    }),
}));

export function publishTurnStatus(
  sessionId: string | null | undefined,
  phase: TurnPhase,
  detail?: string
): void {
  if (!sessionId) return;
  useTurnStatusStore.getState().publish(sessionId, { phase, detail });
}

export function clearTurnStatus(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  useTurnStatusStore.getState().clear(sessionId);
}
