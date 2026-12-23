/**
 * Renderer mirror of attached local folders; the main process owns the
 * canonical registry so it can resolve paths.
 */
import { create } from 'zustand';
import { nativeBridge, type NativeWorkspaceInfo } from './bridge';

interface LocalFolderState {
  workspaces: Record<string, NativeWorkspaceInfo>;
  sessionWorkspaces: Record<string, string>;
  /** Folder a brand-new chat joins when its first message creates the session. */
  pendingWorkspaceId: string | null;
  hydrated: boolean;
  hydrate: (force?: boolean) => Promise<void>;
  addFolder: () => Promise<NativeWorkspaceInfo | null>;
  attach: (sessionId: string) => Promise<NativeWorkspaceInfo | null>;
  join: (sessionId: string, workspaceId: string) => Promise<void>;
  detach: (sessionId: string) => Promise<void>;
  removeWorkspace: (workspaceId: string) => Promise<void>;
  setAllowCommands: (workspaceId: string, allow: boolean) => Promise<void>;
  setPendingWorkspace: (workspaceId: string | null) => void;
}

export const useLocalFolderStore = create<LocalFolderState>((set, get) => ({
  workspaces: {},
  sessionWorkspaces: {},
  pendingWorkspaceId: null,
  hydrated: false,

  async hydrate(force = false) {
    const api = nativeBridge();
    if (!api || (get().hydrated && !force)) return;
    try {
      const state = await api.state();
      set({ workspaces: state.workspaces, sessionWorkspaces: state.sessions, hydrated: true });
    } catch {
      // Do not mark hydrated: one IPC failure must not route every later read
      // and write to the browser workspace for the rest of the session.
    }
  },

  async addFolder() {
    const api = nativeBridge();
    if (!api) return null;
    let workspace: NativeWorkspaceInfo | null = null;
    let usedFallback = false;
    if (typeof api.addFolder === 'function') {
      try {
        workspace = await api.addFolder();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('No handler registered')) throw err;
        usedFallback = true;
      }
    } else {
      usedFallback = true;
    }
    if (usedFallback) {
      // Fallback if Electron hasn't restarted with the updated main/preload yet.
      // Keep the temp session linked so older main processes that prune unlinked
      // workspaces don't immediately delete the folder before a chat joins it.
      const tempId = `__add_folder_${Date.now()}`;
      const picked = await api.chooseFolder(tempId);
      if (picked) {
        workspace = picked.workspace;
      }
    }
    if (!workspace) return null;
    set((state) => ({
      workspaces: { ...state.workspaces, [workspace.id]: workspace },
    }));
    return workspace;
  },

  async attach(sessionId) {
    const api = nativeBridge();
    if (!api) return null;
    const result = await api.chooseFolder(sessionId);
    if (!result) return null;
    set((state) => ({
      workspaces: { ...state.workspaces, [result.workspace.id]: result.workspace },
      sessionWorkspaces: { ...state.sessionWorkspaces, [sessionId]: result.workspace.id },
    }));
    return result.workspace;
  },

  async join(sessionId, workspaceId) {
    const api = nativeBridge();
    if (!api) return;
    try {
      const workspace = await api.linkSession(sessionId, workspaceId);
      set((state) => ({
        workspaces: { ...state.workspaces, [workspace.id]: workspace },
        sessionWorkspaces: { ...state.sessionWorkspaces, [sessionId]: workspace.id },
      }));
    } catch (err) {
      await get().hydrate(true);
      throw err;
    }
  },

  async detach(sessionId) {
    const api = nativeBridge();
    if (!api) return;
    await api.unlinkSession(sessionId);
    set((state) => {
      const sessionWorkspaces = { ...state.sessionWorkspaces };
      delete sessionWorkspaces[sessionId];
      return { sessionWorkspaces };
    });
  },

  async removeWorkspace(workspaceId) {
    const api = nativeBridge();
    if (!api) return;
    await api.removeWorkspace(workspaceId);
    set((state) => {
      const workspaces = { ...state.workspaces };
      delete workspaces[workspaceId];
      const sessionWorkspaces = { ...state.sessionWorkspaces };
      for (const [sid, wid] of Object.entries(sessionWorkspaces)) {
        if (wid === workspaceId) delete sessionWorkspaces[sid];
      }
      return {
        workspaces,
        sessionWorkspaces,
        pendingWorkspaceId: state.pendingWorkspaceId === workspaceId ? null : state.pendingWorkspaceId,
      };
    });
  },

  async setAllowCommands(workspaceId, allow) {
    const api = nativeBridge();
    if (!api) return;
    const workspace = await api.setAllowCommands(workspaceId, allow);
    set((state) => ({ workspaces: { ...state.workspaces, [workspace.id]: workspace } }));
  },

  setPendingWorkspace(workspaceId) {
    set({ pendingWorkspaceId: workspaceId });
  },
}));

let hydratePromise: Promise<void> | null = null;

export function ensureLocalFolders(): Promise<void> {
  if (!hydratePromise) {
    // Clear the memo when it settles so a failed attempt is retried instead of
    // being cached for the session; a successful one no-ops on `hydrated`.
    hydratePromise = useLocalFolderStore
      .getState()
      .hydrate()
      .catch(() => undefined)
      .finally(() => {
        hydratePromise = null;
      });
  }
  return hydratePromise;
}

export function workspaceForSession(
  sessionId: string | null | undefined
): NativeWorkspaceInfo | undefined {
  if (!sessionId) return undefined;
  const state = useLocalFolderStore.getState();
  const workspaceId = state.sessionWorkspaces[sessionId];
  return workspaceId ? state.workspaces[workspaceId] : undefined;
}

export const localFolderFor = workspaceForSession;

export function isLocalSession(sessionId: string | null | undefined): boolean {
  return workspaceForSession(sessionId) !== undefined;
}
