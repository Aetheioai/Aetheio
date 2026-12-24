import { create } from 'zustand';
import { syncTauriPermissionMode } from '../services/chat-engine/tauriAgent';
import { useChatStore } from './useChatStore';
import { useWorkspaceStore } from './useWorkspaceStore';

export type PermissionMode = 'request_review' | 'auto' | 'turbo';
export type PermissionDecision = 'allow_once' | 'allow_session' | 'deny';

export interface PermissionModeMeta {
  id: PermissionMode;
  label: string;
  description: string;
}

export const PERMISSION_MODES: readonly PermissionModeMeta[] = [
  {
    id: 'request_review',
    label: 'Request Review',
    description: 'Every command requires approval.',
  },
  {
    id: 'auto',
    label: 'Auto',
    description: 'Automatically decide if commands run.',
  },
  {
    id: 'turbo',
    label: 'Turbo',
    description: 'Run all commands without restrictions.',
  },
] as const;

export interface PendingPermissionRequest {
  id: string;
  sessionId: string;
  toolName: string;
  summary: string;
  detail?: string;
  scopeKey: string;
  createdAt: number;
}

const DEFAULT_MODE_KEY = 'aetheio_permission_default_mode';
const PENDING_SESSION_KEY = '__pending__';

function isPermissionMode(value: unknown): value is PermissionMode {
  // 'default' was a duplicate of request_review; keep reading it so a stored
  // preference from an older build still resolves.
  if (value === 'default') return true;
  return value === 'request_review' || value === 'auto' || value === 'turbo';
}

function loadDefaultMode(): PermissionMode {
  try {
    const raw = localStorage.getItem(DEFAULT_MODE_KEY);
    if (raw === 'default') return 'request_review';
    if (isPermissionMode(raw)) return raw;
  } catch { /* storage unavailable */ }
  return 'request_review';
}

function persistDefaultMode(mode: PermissionMode): void {
  try {
    localStorage.setItem(DEFAULT_MODE_KEY, mode);
  } catch { /* ignore */ }
}

const waiters = new Map<string, (decision: PermissionDecision) => void>();

interface PermissionState {
  defaultMode: PermissionMode;
  sessionModes: Record<string, PermissionMode>;
  sessionAllowlist: Record<string, string[]>;
  pendingRequests: PendingPermissionRequest[];

  setDefaultMode: (mode: PermissionMode) => void;
  setSessionMode: (sessionId: string | null | undefined, mode: PermissionMode) => void;
  promotePendingMode: (sessionId: string) => void;
  getEffectiveMode: (sessionId?: string | null) => PermissionMode;
  isScopeAllowed: (sessionId: string, scopeKey: string) => boolean;
  requestApproval: (
    req: Omit<PendingPermissionRequest, 'id' | 'createdAt'>,
    signal?: AbortSignal
  ) => Promise<PermissionDecision>;
  resolveRequest: (id: string, decision: PermissionDecision) => void;
  clearSessionRequests: (sessionId: string) => void;
}

let reqSeq = 0;

export const usePermissionStore = create<PermissionState>((set, get) => ({
  defaultMode: loadDefaultMode(),
  sessionModes: {},
  sessionAllowlist: {},
  pendingRequests: [],

  setDefaultMode(mode) {
    persistDefaultMode(mode);
    set({ defaultMode: mode });
    const activeIds = new Set<string>();
    const activeWorkspaceSessionId = useWorkspaceStore.getState().activeSessionId;
    if (activeWorkspaceSessionId) activeIds.add(activeWorkspaceSessionId);
    for (const [sid, generating] of Object.entries(useChatStore.getState().generatingSessionIds)) {
      if (generating) activeIds.add(sid);
    }
    for (const req of get().pendingRequests) {
      if (req.sessionId) activeIds.add(req.sessionId);
    }
    const { sessionModes } = get();
    for (const sid of activeIds) {
      if (!sessionModes[sid]) {
        syncTauriPermissionMode(sid, mode);
        if (mode === 'turbo' || mode === 'auto') {
          const matching = get().pendingRequests.filter((r) => r.sessionId === sid);
          for (const req of matching) {
            get().resolveRequest(req.id, 'allow_once');
          }
        }
      }
    }
  },

  setSessionMode(sessionId, mode) {
    const key = sessionId || PENDING_SESSION_KEY;
    set((state) => ({
      sessionModes: { ...state.sessionModes, [key]: mode },
    }));
    if (sessionId) {
      syncTauriPermissionMode(sessionId, mode);
      if (mode === 'turbo' || mode === 'auto') {
        const matching = get().pendingRequests.filter((r) => r.sessionId === sessionId);
        for (const req of matching) {
          get().resolveRequest(req.id, 'allow_once');
        }
      }
    }
  },

  promotePendingMode(sessionId) {
    if (!sessionId) return;
    let promotedMode: PermissionMode | null = null;
    set((state) => {
      const pending = state.sessionModes[PENDING_SESSION_KEY];
      if (!pending) return state;
      const next = { ...state.sessionModes };
      delete next[PENDING_SESSION_KEY];
      if (!next[sessionId]) {
        next[sessionId] = pending;
        promotedMode = pending;
      }
      return { sessionModes: next };
    });
    if (promotedMode) {
      syncTauriPermissionMode(sessionId, promotedMode);
    }
  },

  getEffectiveMode(sessionId) {
    const { sessionModes, defaultMode } = get();
    if (sessionId && sessionModes[sessionId]) return sessionModes[sessionId];
    if (!sessionId && sessionModes[PENDING_SESSION_KEY]) return sessionModes[PENDING_SESSION_KEY];
    return defaultMode;
  },

  isScopeAllowed(sessionId, scopeKey) {
    const list = get().sessionAllowlist[sessionId];
    return Array.isArray(list) && list.includes(scopeKey);
  },

  requestApproval(req, signal) {
    if (signal?.aborted) return Promise.resolve('deny');
    const id = `perm_${Date.now()}_${++reqSeq}`;
    const entry: PendingPermissionRequest = {
      ...req,
      id,
      createdAt: Date.now(),
    };

    return new Promise<PermissionDecision>((resolve) => {
      let settled = false;
      const finish = (decision: PermissionDecision) => {
        if (settled) return;
        settled = true;
        waiters.delete(id);
        signal?.removeEventListener('abort', onAbort);
        set((state) => ({
          pendingRequests: state.pendingRequests.filter((r) => r.id !== id),
        }));
        resolve(decision);
      };

      const onAbort = () => finish('deny');
      signal?.addEventListener('abort', onAbort, { once: true });

      waiters.set(id, finish);
      set((state) => ({
        pendingRequests: [...state.pendingRequests, entry],
      }));
    });
  },

  resolveRequest(id, decision) {
    const pending = get().pendingRequests.find((r) => r.id === id);
    if (decision === 'allow_session' && pending) {
      set((state) => {
        const existing = state.sessionAllowlist[pending.sessionId] ?? [];
        if (existing.includes(pending.scopeKey)) return state;
        return {
          sessionAllowlist: {
            ...state.sessionAllowlist,
            [pending.sessionId]: [...existing, pending.scopeKey],
          },
        };
      });
    }
    const resolve = waiters.get(id);
    if (resolve) resolve(decision);
  },

  clearSessionRequests(sessionId) {
    if (!sessionId) return;
    const matching = get().pendingRequests.filter((r) => r.sessionId === sessionId);
    for (const req of matching) {
      const resolve = waiters.get(req.id);
      if (resolve) resolve('deny');
    }
    set((state) => ({
      pendingRequests: state.pendingRequests.filter((r) => r.sessionId !== sessionId),
    }));
  },
}));
