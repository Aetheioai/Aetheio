import { create } from 'zustand';
import { workspaceBasename } from '../services/workspace/paths';

export type OverviewTabKind =
  | 'overview'
  | 'review'
  | 'files'
  | 'file'
  | 'terminal'
  | 'artifact'
  | 'preview'
  | 'subagent';

export interface InlineArtifactPayload {
  id: string;
  title: string;
  code?: string;
  language?: string;
  dataUrl?: string;
  mimeType?: string;
}

export interface OverviewTab {
  id: string;
  kind: OverviewTabKind;
  title: string;
  /** File path for `file` tabs. */
  path?: string;
  /** Initial view mode for `file` tabs. */
  initialView?: 'source' | 'diff';
  /** Process ID for `terminal` tabs. */
  processId?: string;
  /** Inline artifact payload for `artifact` tabs. */
  artifact?: InlineArtifactPayload;
  /** Localhost URL for `preview` tabs. */
  previewUrl?: string;
  /** Sub-agent identity for `subagent` tabs. */
  subAgent?: { batchId: string; id: string };
}

export interface SessionTabsState {
  tabs: OverviewTab[];
  activeTabId: string;
}

const OVERVIEW_TAB: OverviewTab = {
  id: 'overview',
  kind: 'overview',
  title: 'Overview',
};

function createDefaultSessionTabs(): SessionTabsState {
  return {
    tabs: [OVERVIEW_TAB],
    activeTabId: OVERVIEW_TAB.id,
  };
}

interface OverviewTabsStore {
  bySession: Record<string, SessionTabsState>;
  getSessionState: (sessionId: string) => SessionTabsState;
  setActiveTab: (sessionId: string, tabId: string) => void;
  openOverviewTab: (sessionId: string) => void;
  openReviewTab: (sessionId: string) => void;
  openFilesTab: (sessionId: string) => void;
  openFileTab: (sessionId: string, path: string, initialView?: 'source' | 'diff') => void;
  openArtifactTab: (sessionId: string, artifact: InlineArtifactPayload) => void;
  openPreviewTab: (sessionId: string, url: string, title?: string) => void;
  openTerminalTab: (sessionId: string, processId?: string, title?: string) => void;
  bindTerminalProcess: (sessionId: string, tabId: string, processId: string) => void;
  openSubAgentTab: (sessionId: string, payload: { batchId: string; id: string; title: string }) => void;
  closeTab: (sessionId: string, tabId: string) => void;
  closeOtherTabs: (sessionId: string, keepTabId: string) => void;
  closeAllTabs: (sessionId: string) => void;
  resetSession: (sessionId: string) => void;
}

function upsertAndActivate(
  state: SessionTabsState,
  tab: OverviewTab
): SessionTabsState {
  const existingIndex = state.tabs.findIndex((t) => t.id === tab.id);
  if (existingIndex >= 0) {
    const updated = [...state.tabs];
    updated[existingIndex] = { ...updated[existingIndex], ...tab };
    return { tabs: updated, activeTabId: tab.id };
  }
  return {
    tabs: [...state.tabs, tab],
    activeTabId: tab.id,
  };
}

export const useOverviewTabsStore = create<OverviewTabsStore>((set, get) => ({
  bySession: {},

  getSessionState: (sessionId) => {
    return get().bySession[sessionId] ?? createDefaultSessionTabs();
  },

  setActiveTab: (sessionId, tabId) => {
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      if (current.activeTabId === tabId || !current.tabs.some((t) => t.id === tabId)) return store;
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: { ...current, activeTabId: tabId },
        },
      };
    });
  },

  openOverviewTab: (sessionId) => {
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: upsertAndActivate(current, OVERVIEW_TAB),
        },
      };
    });
  },

  openReviewTab: (sessionId) => {
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: upsertAndActivate(current, {
            id: 'review',
            kind: 'review',
            title: 'Review',
          }),
        },
      };
    });
  },

  openFilesTab: (sessionId) => {
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: upsertAndActivate(current, {
            id: 'files',
            kind: 'files',
            title: 'Files',
          }),
        },
      };
    });
  },

  openFileTab: (sessionId, path, initialView = 'source') => {
    const cleanPath = path.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (!cleanPath) return;
    const id = `file:${cleanPath}`;
    const title = workspaceBasename(cleanPath) || cleanPath;
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: upsertAndActivate(current, {
            id,
            kind: 'file',
            title,
            path: cleanPath,
            initialView,
          }),
        },
      };
    });
  },

  openArtifactTab: (sessionId, artifact) => {
    const cleanId = artifact.id.trim();
    if (!cleanId) return;
    const id = `artifact:${cleanId}`;
    const title = artifact.title.trim() || 'Artifact';
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: upsertAndActivate(current, {
            id,
            kind: 'artifact',
            title,
            artifact: { ...artifact, id: cleanId, title },
          }),
        },
      };
    });
  },

  openPreviewTab: (sessionId, url, title) => {
    const cleanUrl = url.trim();
    if (!cleanUrl) return;
    const id = `preview:${cleanUrl}`;
    const label = title?.trim() || cleanUrl.replace(/^https?:\/\//i, '');
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: upsertAndActivate(current, {
            id,
            kind: 'preview',
            title: label,
            previewUrl: cleanUrl,
          }),
        },
      };
    });
  },

  openTerminalTab: (sessionId, processId, title) => {
    const cleanProcessId = processId?.trim() || undefined;
    const id = cleanProcessId ? `terminal:${cleanProcessId}` : 'terminal:main';
    const label = title?.trim() || 'Terminal';
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: upsertAndActivate(current, {
            id,
            kind: 'terminal',
            title: label,
            processId: cleanProcessId,
          }),
        },
      };
    });
  },

  bindTerminalProcess: (sessionId, tabId, processId) => {
    const cleanProcessId = processId.trim();
    if (!cleanProcessId) return;
    set((store) => {
      const current = store.bySession[sessionId];
      if (!current) return store;
      const index = current.tabs.findIndex((t) => t.id === tabId && t.kind === 'terminal');
      if (index === -1 || current.tabs[index].processId === cleanProcessId) return store;
      const tabs = [...current.tabs];
      tabs[index] = { ...tabs[index], processId: cleanProcessId };
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: { ...current, tabs },
        },
      };
    });
  },

  openSubAgentTab: (sessionId, payload) => {
    const batchId = payload.batchId.trim();
    const agentId = payload.id.trim();
    if (!batchId || !agentId) return;
    const id = `subagent:${batchId}:${agentId}`;
    const label = payload.title.trim() || 'Sub-agent';
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: upsertAndActivate(current, {
            id,
            kind: 'subagent',
            title: label,
            subAgent: { batchId, id: agentId },
          }),
        },
      };
    });
  },

  closeTab: (sessionId, tabId) => {
    if (tabId === OVERVIEW_TAB.id) return;
    set((store) => {
      const current = store.bySession[sessionId] ?? createDefaultSessionTabs();
      const index = current.tabs.findIndex((t) => t.id === tabId);
      if (index === -1) return store;
      const nextTabs = current.tabs.filter((t) => t.id !== tabId);
      const ensuredTabs = nextTabs.length > 0 ? nextTabs : [OVERVIEW_TAB];
      let nextActive = current.activeTabId;
      if (current.activeTabId === tabId) {
        const fallback = ensuredTabs[Math.min(index, ensuredTabs.length - 1)] ?? OVERVIEW_TAB;
        nextActive = fallback.id;
      }
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: {
            tabs: ensuredTabs,
            activeTabId: nextActive,
          },
        },
      };
    });
  },

  closeOtherTabs: (sessionId, keepTabId) => {
    set((store) => {
      const current = store.bySession[sessionId];
      if (!current) return store;
      const kept = current.tabs.find((t) => t.id === keepTabId);
      const nextTabs =
        kept && kept.id !== OVERVIEW_TAB.id
          ? [OVERVIEW_TAB, kept]
          : [OVERVIEW_TAB];
      const nextActive = nextTabs.some((t) => t.id === keepTabId)
        ? keepTabId
        : OVERVIEW_TAB.id;
      if (
        current.activeTabId === nextActive &&
        current.tabs.length === nextTabs.length &&
        current.tabs.every((t, i) => t.id === nextTabs[i].id)
      ) {
        return store;
      }
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: {
            tabs: nextTabs,
            activeTabId: nextActive,
          },
        },
      };
    });
  },

  closeAllTabs: (sessionId) => {
    set((store) => {
      const current = store.bySession[sessionId];
      if (
        !current ||
        (current.tabs.length === 1 &&
          current.tabs[0].id === OVERVIEW_TAB.id &&
          current.activeTabId === OVERVIEW_TAB.id)
      ) {
        return store;
      }
      return {
        bySession: {
          ...store.bySession,
          [sessionId]: createDefaultSessionTabs(),
        },
      };
    });
  },

  resetSession: (sessionId) => {
    set((store) => {
      if (!(sessionId in store.bySession)) return store;
      const next = { ...store.bySession };
      delete next[sessionId];
      return { bySession: next };
    });
  },
}));
