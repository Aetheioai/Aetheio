import { create } from 'zustand';
import {
  listWorkspaceFiles,
  readWorkspaceTextFile,
  WorkspaceFsError,
} from '../services/workspace/workspaceService';
import { isHtmlWorkspacePath, normalizeWorkspacePath, workspaceBasename } from '../services/workspace/paths';
import {
  isWorkspaceToolName,
  type WorkspaceFileEntry,
} from '../services/workspace/types';
import { useSessionDiffStore } from './useSessionDiffStore';
import { useOverviewTabsStore } from './useOverviewTabsStore';

export interface WorkspacePreviewState {
  sessionId: string;
  /** Null lets the preview builder pick index.html (or the first HTML file). */
  entry: string | null;
  nonce: number;
}

interface WorkspaceStore {
  activeSessionId: string | null;
  files: WorkspaceFileEntry[];
  filesVersion: number;
  isLoading: boolean;
  error: string | null;
  selectedPath: string | null;
  selectedContent: string | null;
  selectedIsBinary: boolean;
  isFileLoading: boolean;
  panelOpen: boolean;
  preview: WorkspacePreviewState | null;

  setActiveSession: (sessionId: string | null) => void;
  setPanelOpen: (open: boolean) => void;
  clearError: () => void;
  reportError: (message: string) => void;
  refresh: () => Promise<void>;
  openFile: (path: string) => Promise<void>;
  reloadSelectedFile: () => Promise<void>;
  closeFile: () => void;
  openPreview: (entry?: string | null) => void;
  closePreview: () => void;
  handleToolActivity: (
    sessionId: string,
    name: string,
    status?: string,
    args?: { entry?: unknown; path?: unknown; target?: unknown } | null
  ) => void;
  handleSessionDeleted: (sessionId: string) => void;
  reset: () => void;
}

let refreshToken = 0;
let fileToken = 0;

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const LOCALHOST_URL_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/i;
const HTML_EXT_RE = /\.html?$/i;

const EMPTY_WORKSPACE_VIEW = {
  files: [] as WorkspaceFileEntry[],
  filesVersion: 0,
  isLoading: false,
  error: null as string | null,
  selectedPath: null as string | null,
  selectedContent: null as string | null,
  selectedIsBinary: false,
  isFileLoading: false,
  preview: null as WorkspacePreviewState | null,
};

function errorMessage(error: unknown): string {
  if (error instanceof WorkspaceFsError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

export function pickPreviewEntry(
  files: WorkspaceFileEntry[],
  selectedPath: string | null,
  requested?: string | null
): string | null {
  const requestedPath = requested?.trim();
  if (requestedPath) return requestedPath;
  if (selectedPath && isHtmlWorkspacePath(selectedPath)) return selectedPath;
  const index = files.find((file) => workspaceBasename(file.path).toLowerCase() === 'index.html');
  if (index) return index.path;
  return files.find((file) => isHtmlWorkspacePath(file.path))?.path ?? null;
}

export const useWorkspaceStore = create<WorkspaceStore>((set, get) => ({
  activeSessionId: null,
  ...EMPTY_WORKSPACE_VIEW,
  panelOpen: false,

  reset: () => {
    refreshToken++;
    fileToken++;
    set({ activeSessionId: null, ...EMPTY_WORKSPACE_VIEW });
  },

  setActiveSession: (sessionId) => {
    if (get().activeSessionId === sessionId) return;
    refreshToken++;
    fileToken++;
    set({ activeSessionId: sessionId, ...EMPTY_WORKSPACE_VIEW });
    if (sessionId && get().panelOpen) void get().refresh();
  },

  setPanelOpen: (open) => {
    set({ panelOpen: open });
    if (open && get().activeSessionId) void get().refresh();
  },

  clearError: () => set({ error: null }),

  reportError: (message) => set({ error: message }),

  refresh: async () => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    const token = ++refreshToken;
    const isFirstLoad = get().files.length === 0;
    if (isFirstLoad) set({ isLoading: true, error: null });
    try {
      const files = await listWorkspaceFiles(sessionId);
      if (token !== refreshToken || get().activeSessionId !== sessionId) return;
      const selectedPath = get().selectedPath;
      const droppedSelected = Boolean(selectedPath && !files.some((file) => file.path === selectedPath));
      if (droppedSelected) fileToken++;
      set((state) => ({
        files,
        filesVersion: state.filesVersion + 1,
        isLoading: false,
        error: null,
        ...(droppedSelected
          ? { selectedPath: null, selectedContent: null, selectedIsBinary: false, isFileLoading: false }
          : {}),
      }));
      // The agent may have rewritten the file the user is reading. Refreshing
      // only the tree left the code pane showing the pre-edit bytes until the
      // user navigated away and back.
      const stillSelected = get().selectedPath;
      if (stillSelected && !get().selectedIsBinary) {
        void get().reloadSelectedFile();
      }
    } catch (error) {
      if (token !== refreshToken || get().activeSessionId !== sessionId) return;
      set({ isLoading: false, error: errorMessage(error) });
    }
  },

  openFile: async (path) => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    let normalizedPath = path;
    try {
      normalizedPath = normalizeWorkspacePath(path);
    } catch {
      // Let readWorkspaceTextFile surface the validation error below.
    }
    const token = ++fileToken;
    set({ selectedPath: normalizedPath, selectedContent: null, selectedIsBinary: false, isFileLoading: true, error: null });
    try {
      const content = await readWorkspaceTextFile(sessionId, normalizedPath);
      if (token !== fileToken || get().activeSessionId !== sessionId) return;
      set({ selectedContent: content, isFileLoading: false });
    } catch (error) {
      if (token !== fileToken || get().activeSessionId !== sessionId) return;
      if (error instanceof WorkspaceFsError && error.code === 'binary') {
        set({ isFileLoading: false, selectedIsBinary: true, error: null });
        return;
      }
      set({ isFileLoading: false, error: errorMessage(error) });
    }
  },

  reloadSelectedFile: async () => {
    const sessionId = get().activeSessionId;
    const path = get().selectedPath;
    if (!sessionId || !path || get().selectedIsBinary) return;
    const token = ++fileToken;
    try {
      const content = await readWorkspaceTextFile(sessionId, path);
      if (
        token !== fileToken ||
        get().activeSessionId !== sessionId ||
        get().selectedPath !== path
      ) {
        return;
      }
      set({ selectedContent: content, isFileLoading: false });
    } catch (error) {
      if (
        token !== fileToken ||
        get().activeSessionId !== sessionId ||
        get().selectedPath !== path
      ) {
        return;
      }
      if (error instanceof WorkspaceFsError && error.code === 'binary') {
        set({ selectedIsBinary: true, selectedContent: null, isFileLoading: false });
      } else {
        // Keep the last good content on screen; the refresh that triggered
        // this read already surfaces storage errors in the panel.
        set({ isFileLoading: false });
      }
    }
  },

  closeFile: () => {
    fileToken++;
    set({ selectedPath: null, selectedContent: null, selectedIsBinary: false, isFileLoading: false, error: null });
  },

  openPreview: (entry) => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    const requested = entry?.trim() || null;
    const nextNonce = (get().preview?.nonce ?? 0) + 1;
    set({
      panelOpen: true,
      preview: {
        sessionId,
        entry: requested,
        nonce: nextNonce,
      },
    });
    const tabsStore = useOverviewTabsStore.getState();
    if (requested && LOCALHOST_URL_RE.test(requested)) {
      tabsStore.openPreviewTab(sessionId, requested);
      void get().refresh();
      return;
    }
    void get()
      .refresh()
      .then(() => {
        if (get().activeSessionId !== sessionId || get().preview?.nonce !== nextNonce) return;
        const target = requested || pickPreviewEntry(get().files, get().selectedPath);
        if (target) {
          tabsStore.openFileTab(sessionId, target, 'source');
          void get().openFile(target);
        } else {
          tabsStore.openFilesTab(sessionId);
        }
      });
  },

  closePreview: () => set({ preview: null }),

  handleToolActivity: (sessionId, name, status, args) => {
    if (!isWorkspaceToolName(name)) return;
    if (get().activeSessionId !== sessionId) return;
    if (status === 'executing' || status !== 'completed') return;

    if (
      name === 'write_file' ||
      name === 'edit_file' ||
      name === 'apply_patch' ||
      name === 'manage_file' ||
      name === 'run_command' ||
      name === 'run_python' ||
      name === 'run_shell'
    ) {
      void get().refresh();
      return;
    }
    if (name === 'preview_app' || name === 'preview_file') {
      const target = typeof args?.target === 'string' && args.target.trim() ? args.target.trim() : null;
      const entry = typeof args?.entry === 'string' && args.entry.trim() ? args.entry.trim() : null;
      const requested =
        target ?? entry ?? (typeof args?.path === 'string' && args.path.trim() ? args.path.trim() : null);
      const isExternalPath = Boolean(
        requested &&
          (WINDOWS_DRIVE_RE.test(requested) ||
            requested.startsWith('\\\\') ||
            requested.startsWith('//') ||
            requested.startsWith('~'))
      );
      if (
        !isExternalPath &&
        (name === 'preview_app' ||
          (requested && (LOCALHOST_URL_RE.test(requested) || HTML_EXT_RE.test(requested))))
      ) {
        get().openPreview(requested);
      }
    }
  },

  handleSessionDeleted: (sessionId) => {
    useSessionDiffStore.getState().clearSession(sessionId);
    useOverviewTabsStore.getState().resetSession(sessionId);
    if (get().activeSessionId !== sessionId) return;
    refreshToken++;
    fileToken++;
    set({ activeSessionId: null, ...EMPTY_WORKSPACE_VIEW });
  },
}));
