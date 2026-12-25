import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  ExternalLink,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  Layers,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import {
  useSessionDiffStore,
  type SessionFileChange,
} from '../../store/useSessionDiffStore';
import { useOverviewTabsStore, type OverviewTab } from '../../store/useOverviewTabsStore';
import {
  WORKSPACE_PANEL_DEFAULT_WIDTH,
  WORKSPACE_PANEL_KEYBOARD_STEP,
  WORKSPACE_PANEL_MAX_WIDTH,
  WORKSPACE_PANEL_MIN_WIDTH,
  clampWorkspacePanelWidth,
  dragWorkspacePanelWidth,
  readStoredWorkspacePanelWidth,
  storeWorkspacePanelWidth,
} from '../../services/workspace/panelWidth';
import {
  nativeBridge,
  type NativeEnvContext,
  type NativeGitDiffFile,
  type NativeProcessInfo,
} from '../../services/native/bridge';
import { useIsMobile } from '../../hooks/useIsMobile';
import {
  UnifiedFileViewer,
  UnifiedInlineArtifactViewer,
  UnifiedLivePreviewViewer,
} from './UnifiedArtifactViewer';
import { OverviewLauncherView } from './OverviewLauncherView';
import { OverviewReviewView } from './OverviewReviewView';
import { OverviewTerminalView } from './OverviewTerminalView';
import { OverviewSubAgentView } from './OverviewSubAgentView';
import {
  FileIcon,
  TreeRow,
  buildTree,
  filterWorkspaceFiles,
  folderBasename,
  normalizePathKey,
  type UnifiedChangeItem,
} from './workspaceHelpers';

interface OverviewPanelProps {
  sessionId: string;
  exiting?: boolean;
  onClose: () => void;
}

interface GitDiffCacheEntry {
  diffText: string;
  additions: number;
  deletions: number;
}

interface PanelUiState {
  envContext: NativeEnvContext | null;
  gitFiles: NativeGitDiffFile[];
  gitDiffsByPath: Record<string, GitDiffCacheEntry>;
  loadingGitDiffPaths: Record<string, boolean>;
  sessionChanges: Record<string, SessionFileChange>;
  processes: NativeProcessInfo[];
  processesLoaded: boolean;
}

interface TabContextMenuState {
  tab: OverviewTab;
  x: number;
  y: number;
}

const EMPTY_SESSION_CHANGES: Record<string, SessionFileChange> = {};
const FALLBACK_OVERVIEW_TAB: OverviewTab = { id: 'overview', kind: 'overview', title: 'Overview' };
const FALLBACK_OVERVIEW_TABS: OverviewTab[] = [FALLBACK_OVERVIEW_TAB];

function createDefaultPanelUi(sessionId?: string): PanelUiState {
  const initialChanges = sessionId
    ? useSessionDiffStore.getState().bySession[sessionId] ?? EMPTY_SESSION_CHANGES
    : EMPTY_SESSION_CHANGES;
  return {
    envContext: null,
    gitFiles: [],
    gitDiffsByPath: {},
    loadingGitDiffPaths: {},
    sessionChanges: initialChanges,
    processes: [],
    processesLoaded: false,
  };
}

function TabIcon({ tab }: { tab: OverviewTab }) {
  const cls = 'w-3.5 h-3.5 shrink-0';
  switch (tab.kind) {
    case 'overview':
      return <LayoutGrid className={cls} strokeWidth={1.8} />;
    case 'review':
      return <FileDiff className={cls} strokeWidth={1.8} />;
    case 'files':
      return <FolderOpen className={cls} strokeWidth={1.8} />;
    case 'terminal':
      return <Terminal className={cls} strokeWidth={1.8} />;
    case 'artifact':
      return <Layers className={cls} strokeWidth={1.8} />;
    case 'preview':
      return <Globe className={cls} strokeWidth={1.8} />;
    case 'subagent':
      return <Activity className={cls} strokeWidth={1.8} />;
    case 'file':
      return <FileIcon path={tab.path || tab.title} className={cls} />;
  }
}

export const OverviewPanel: React.FC<OverviewPanelProps> = React.memo(({
  sessionId,
  exiting = false,
  onClose,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [focusedFolder, setFocusedFolder] = useState<string | null>(null);
  const [treeExpandSignal, setTreeExpandSignal] = useState({ expanded: false, nonce: 0 });
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState('');
  const [quickActiveIdx, setQuickActiveIdx] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [panelEntered, setPanelEntered] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false });
  const [tabMenu, setTabMenu] = useState<TabContextMenuState | null>(null);
  const [copiedPathNotice, setCopiedPathNotice] = useState(false);
  const quickOpenRef = useRef<HTMLDivElement>(null);
  const quickInputRef = useRef<HTMLInputElement>(null);
  const tabStripRef = useRef<HTMLDivElement>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeSessionIdRef = useRef(sessionId);
  const gitMetaEpochRef = useRef(0);
  const lastAutoOpenedFileRef = useRef<string | null>(null);
  activeSessionIdRef.current = sessionId;
  const [panelUi, setPanelUi] = useState<PanelUiState>(() => createDefaultPanelUi(sessionId));
  const [panelWidth, setPanelWidth] = useState<number>(() =>
    clampWorkspacePanelWidth(
      readStoredWorkspacePanelWidth() ?? WORKSPACE_PANEL_DEFAULT_WIDTH,
      typeof window === 'undefined' ? undefined : window.innerWidth
    )
  );
  const isMobile = useIsMobile();

  const patchPanelUi = useCallback(
    (patch: Partial<PanelUiState> | ((prev: PanelUiState) => PanelUiState)) => {
      setPanelUi((prev) => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }));
    },
    []
  );

  const files = useWorkspaceStore((state) => state.files);
  const filesVersion = useWorkspaceStore((state) => state.filesVersion);
  const isLoading = useWorkspaceStore((state) => state.isLoading);
  const error = useWorkspaceStore((state) => state.error);
  const selectedPath = useWorkspaceStore((state) => state.selectedPath);
  const selectedContent = useWorkspaceStore((state) => state.selectedContent);
  const selectedIsBinary = useWorkspaceStore((state) => state.selectedIsBinary);
  const isFileLoading = useWorkspaceStore((state) => state.isFileLoading);
  const refresh = useWorkspaceStore((state) => state.refresh);
  const openFile = useWorkspaceStore((state) => state.openFile);
  const clearError = useWorkspaceStore((state) => state.clearError);
  const reportError = useWorkspaceStore((state) => state.reportError);

  const tabsState = useOverviewTabsStore((state) => (sessionId ? state.bySession[sessionId] : undefined));
  const tabs = tabsState?.tabs ?? FALLBACK_OVERVIEW_TABS;
  const activeTabId = tabsState?.activeTabId ?? FALLBACK_OVERVIEW_TAB.id;
  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId]
  );

  const setActiveTab = useOverviewTabsStore((s) => s.setActiveTab);
  const openOverviewTab = useOverviewTabsStore((s) => s.openOverviewTab);
  const openReviewTab = useOverviewTabsStore((s) => s.openReviewTab);
  const openFilesTab = useOverviewTabsStore((s) => s.openFilesTab);
  const openFileTab = useOverviewTabsStore((s) => s.openFileTab);
  const openTerminalTab = useOverviewTabsStore((s) => s.openTerminalTab);
  const bindTerminalProcess = useOverviewTabsStore((s) => s.bindTerminalProcess);
  const closeTab = useOverviewTabsStore((s) => s.closeTab);
  const closeOtherTabs = useOverviewTabsStore((s) => s.closeOtherTabs);
  const closeAllTabs = useOverviewTabsStore((s) => s.closeAllTabs);

  const sessionChangesMap = panelUi.sessionChanges;
  const gitBranch = panelUi.envContext?.git?.branch ?? null;
  const isDesktop = Boolean(nativeBridge());

  useEffect(() => {
    if (!sessionId) return;
    const sync = () => {
      const next = useSessionDiffStore.getState().bySession[sessionId] ?? EMPTY_SESSION_CHANGES;
      patchPanelUi((prev) => (prev.sessionChanges === next ? prev : { ...prev, sessionChanges: next }));
    };
    sync();
    return useSessionDiffStore.subscribe(sync);
  }, [sessionId, patchPanelUi]);

  useEffect(() => {
    const onResize = () => {
      setPanelWidth((current) => clampWorkspacePanelWidth(current, window.innerWidth));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    return () => {
      clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    activeSessionIdRef.current = sessionId;
    gitMetaEpochRef.current += 1;
    lastAutoOpenedFileRef.current = null;
    const store = useWorkspaceStore.getState();
    if (!sessionId) {
      store.setPanelOpen(false);
      return;
    }
    store.setActiveSession(sessionId);
    store.setPanelOpen(true);
    store.clearError();
    setSearchQuery('');
    setFocusedFolder(null);
    setQuickOpen(false);
    setQuickQuery('');
    setTabMenu(null);
    setIsFullscreen(false);
    setIsResizing(false);
    patchPanelUi({
      envContext: null,
      gitFiles: [],
      gitDiffsByPath: {},
      loadingGitDiffPaths: {},
      processes: [],
      processesLoaded: false,
    });

    return () => {
      useWorkspaceStore.getState().setPanelOpen(false);
    };
  }, [sessionId, patchPanelUi]);

  useEffect(() => {
    if (isMobile || isFullscreen) {
      setIsResizing(false);
    }
  }, [isMobile, isFullscreen]);

  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !quickOpen && !tabMenu) {
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFullscreen, quickOpen, tabMenu]);

  const updateTabOverflow = useCallback(() => {
    const el = tabStripRef.current;
    if (!el) {
      setTabOverflow({ left: false, right: false });
      return;
    }
    const maxScroll = el.scrollWidth - el.clientWidth;
    const left = el.scrollLeft > 2;
    const right = maxScroll - el.scrollLeft > 2;
    setTabOverflow((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right }
    );
  }, []);

  useEffect(() => {
    const activeEl = tabStripRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateTabOverflow();
  }, [activeTab.id, tabs.length, updateTabOverflow]);

  useEffect(() => {
    const el = tabStripRef.current;
    if (!el) return;
    updateTabOverflow();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateTabOverflow);
    observer.observe(el);
    return () => observer.disconnect();
  }, [updateTabOverflow]);

  useEffect(() => {
    if (!tabMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (tabMenuRef.current && !tabMenuRef.current.contains(e.target as Node)) {
        setTabMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTabMenu(null);
    };
    const dismiss = () => setTabMenu(null);
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [tabMenu]);

  useEffect(() => {
    if (!quickOpen) return;
    requestAnimationFrame(() => quickInputRef.current?.focus());
    const onPointerDown = (e: MouseEvent) => {
      if (quickOpenRef.current && !quickOpenRef.current.contains(e.target as Node)) {
        setQuickOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setQuickOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [quickOpen]);

  useEffect(() => {
    if (!sessionId) return;
    const bridge = nativeBridge();
    if (!bridge) return;

    let cancelled = false;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;

    const loadNativeMeta = async () => {
      const epoch = gitMetaEpochRef.current;
      const [env, git, procs] = await Promise.all([
        bridge.envContext?.(sessionId).catch(() => null),
        bridge.gitDiff?.(sessionId).catch(() => null),
        bridge.listProcesses?.(sessionId).catch(() => []),
      ]);
      if (cancelled || activeSessionIdRef.current !== sessionId || epoch !== gitMetaEpochRef.current) {
        return;
      }
      patchPanelUi({
        envContext: env ?? null,
        gitFiles: git?.isRepo ? git.files : [],
        gitDiffsByPath: {},
        processes: Array.isArray(procs) ? procs : [],
        processesLoaded: true,
      });
    };

    void loadNativeMeta();
    void bridge.watchFolder?.(sessionId).catch(() => undefined);

    const unsubFs = bridge.onFsChanged?.((event) => {
      if (event.sessionId !== sessionId) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (cancelled || activeSessionIdRef.current !== sessionId) return;
        const epoch = ++gitMetaEpochRef.current;
        void useWorkspaceStore.getState().refresh();
        void bridge.gitDiff?.(sessionId)
          .then((git) => {
            if (!cancelled && activeSessionIdRef.current === sessionId && epoch === gitMetaEpochRef.current && git) {
              patchPanelUi({
                gitFiles: git.isRepo ? git.files : [],
                gitDiffsByPath: {},
                loadingGitDiffPaths: {},
              });
            }
          })
          .catch(() => undefined);
      }, 180);
    });

    const unsubProc = bridge.onProcessUpdated?.((payload) => {
      if (payload?.sessionId && payload.sessionId !== sessionId) return;
      void bridge.listProcesses?.(sessionId)
        .then((procs) => {
          if (!cancelled && activeSessionIdRef.current === sessionId && Array.isArray(procs)) {
            patchPanelUi({ processes: procs });
          }
        })
        .catch(() => undefined);
    });

    return () => {
      cancelled = true;
      clearTimeout(debounceTimer);
      unsubFs?.();
      unsubProc?.();
      void bridge.unwatchFolder?.(sessionId).catch(() => undefined);
    };
  }, [sessionId, patchPanelUi]);

  // Auto-open once per (session, tab, path) so refreshing a deleted file tab does not loop.
  useEffect(() => {
    if (activeTab.kind !== 'file' || !activeTab.path) {
      lastAutoOpenedFileRef.current = null;
      return;
    }
    const openKey = `${sessionId}:${activeTab.id}:${activeTab.path}`;
    if (lastAutoOpenedFileRef.current === openKey) return;
    lastAutoOpenedFileRef.current = openKey;
    if (selectedPath !== activeTab.path) {
      void openFile(activeTab.path);
    }
  }, [sessionId, activeTab.id, activeTab.kind, activeTab.path, selectedPath, openFile]);

  const activeRoot = panelUi.envContext?.activeRoot ?? null;
  const unifiedChanges = useMemo<UnifiedChangeItem[]>(() => {
    const merged = new Map<string, UnifiedChangeItem>();

    for (const gitFile of panelUi.gitFiles) {
      const key = normalizePathKey(gitFile.path, activeRoot);
      const cached = panelUi.gitDiffsByPath[key];
      const kind: UnifiedChangeItem['kind'] =
        gitFile.status === 'added'
          ? 'created'
          : gitFile.status === 'deleted'
            ? 'deleted'
            : gitFile.status === 'renamed'
              ? 'renamed'
              : 'modified';
      merged.set(key, {
        path: key,
        kind,
        additions: cached?.additions ?? gitFile.additions,
        deletions: cached?.deletions ?? gitFile.deletions,
        diffText: cached?.diffText ?? gitFile.diff ?? '',
        source: 'git',
      });
    }

    for (const change of Object.values(sessionChangesMap)) {
      const key = normalizePathKey(change.path, activeRoot);
      merged.set(key, {
        path: key,
        kind: change.kind,
        additions: change.additions,
        deletions: change.deletions,
        diffText: change.diffText,
        source: 'session',
      });
    }

    return [...merged.values()].sort((a, b) => a.path.localeCompare(b.path));
  }, [panelUi.gitFiles, panelUi.gitDiffsByPath, sessionChangesMap, activeRoot]);

  const changesByPath = useMemo(() => {
    const map = new Map<string, UnifiedChangeItem>();
    for (const item of unifiedChanges) {
      map.set(item.path, item);
    }
    return map;
  }, [unifiedChanges]);

  const tree = useMemo(
    () => buildTree(filterWorkspaceFiles(files, searchQuery), focusedFolder ?? ''),
    [files, searchQuery, focusedFolder]
  );
  const quickMatches = useMemo(() => {
    const trimmed = quickQuery.trim();
    if (!trimmed) return [];
    return filterWorkspaceFiles(files, trimmed).slice(0, 12);
  }, [files, quickQuery]);
  const activeFileChange =
    activeTab.kind === 'file' && activeTab.path
      ? changesByPath.get(normalizePathKey(activeTab.path, activeRoot)) ?? null
      : null;
  const isActiveFileSelected =
    activeTab.kind === 'file' && Boolean(activeTab.path) && selectedPath === activeTab.path;

  const fileKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const file of files) {
      set.add(normalizePathKey(file.path, activeRoot));
    }
    return set;
  }, [files, activeRoot]);

  const hasFileInTree = useCallback(
    (path: string) => fileKeySet.has(normalizePathKey(path, activeRoot)),
    [fileKeySet, activeRoot]
  );

  const missingFileTabIds = useMemo(() => {
    const missing = new Set<string>();
    if (isLoading || filesVersion === 0) return missing;
    for (const tab of tabs) {
      if (tab.kind === 'file' && tab.path) {
        const key = normalizePathKey(tab.path, activeRoot);
        if (!fileKeySet.has(key)) {
          missing.add(tab.id);
        }
      }
    }
    return missing;
  }, [tabs, isLoading, filesVersion, fileKeySet, activeRoot]);

  const numericPanelWidth = Number(panelWidth) || WORKSPACE_PANEL_DEFAULT_WIDTH;

  const applyPanelWidth = (next: number) => {
    const width = clampWorkspacePanelWidth(
      next,
      typeof window === 'undefined' ? undefined : window.innerWidth
    );
    setPanelWidth(width);
    storeWorkspacePanelWidth(width);
  };

  const beginPanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.dataset.startX = String(event.clientX);
    handle.dataset.startWidth = String(numericPanelWidth);
    handle.dataset.pointerId = String(event.pointerId);
    setIsResizing(true);
    try {
      handle.setPointerCapture?.(event.pointerId);
    } catch {
      // Some webviews reject pointer capture for synthetic events.
    }
  };

  const movePanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const handle = event.currentTarget;
    if (handle.dataset.pointerId !== undefined && Number(handle.dataset.pointerId) !== event.pointerId) {
      return;
    }
    const startX = Number(handle.dataset.startX);
    const startWidth = Number(handle.dataset.startWidth);
    if (!Number.isFinite(startX) || !Number.isFinite(startWidth)) return;
    const width = dragWorkspacePanelWidth(
      startWidth,
      startX,
      event.clientX,
      typeof window === 'undefined' ? undefined : window.innerWidth
    );
    handle.dataset.currentWidth = String(width);
    setPanelWidth(width);
  };

  const endPanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const handle = event.currentTarget;
    if (handle.dataset.pointerId !== undefined && Number(handle.dataset.pointerId) !== event.pointerId) {
      return;
    }
    if (handle.dataset.startX === undefined) {
      setIsResizing(false);
      return;
    }
    const finalWidth = Number(handle.dataset.currentWidth);
    delete handle.dataset.startX;
    delete handle.dataset.startWidth;
    delete handle.dataset.currentWidth;
    delete handle.dataset.pointerId;
    setIsResizing(false);
    try {
      if (handle.hasPointerCapture?.(event.pointerId)) {
        handle.releasePointerCapture?.(event.pointerId);
      }
    } catch {
      // Capture may already have been released by the browser.
    }
    storeWorkspacePanelWidth(Number.isFinite(finalWidth) ? finalWidth : numericPanelWidth);
  };

  const keyPanelResize = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const direction = event.key === 'ArrowLeft' ? 1 : -1;
      applyPanelWidth(numericPanelWidth + direction * WORKSPACE_PANEL_KEYBOARD_STEP);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      applyPanelWidth(WORKSPACE_PANEL_MIN_WIDTH);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      applyPanelWidth(WORKSPACE_PANEL_MAX_WIDTH);
    }
  };

  const reloadWorkspace = useCallback(() => {
    const store = useWorkspaceStore.getState();
    if (store.activeSessionId !== sessionId) {
      store.setActiveSession(sessionId);
      store.setPanelOpen(true);
      return;
    }
    void refresh();
    const bridge = nativeBridge();
    if (bridge) {
      const epoch = ++gitMetaEpochRef.current;
      void bridge.gitDiff?.(sessionId)
        .then((git) => {
          if (activeSessionIdRef.current === sessionId && epoch === gitMetaEpochRef.current && git) {
            patchPanelUi({
              gitFiles: git.isRepo ? git.files : [],
              gitDiffsByPath: {},
              loadingGitDiffPaths: {},
            });
          }
        })
        .catch(() => undefined);
      void bridge.envContext?.(sessionId)
        .then((env) => {
          if (activeSessionIdRef.current === sessionId && epoch === gitMetaEpochRef.current && env) {
            patchPanelUi({ envContext: env });
          }
        })
        .catch(() => undefined);
    }
  }, [sessionId, refresh, patchPanelUi]);

  const loadGitDiff = useCallback(
    async (rawPath: string) => {
      const bridge = nativeBridge();
      if (!bridge?.gitDiff) return;
      const key = normalizePathKey(rawPath, activeRoot);
      const epoch = gitMetaEpochRef.current;
      let shouldFetch = false;
      patchPanelUi((prev) => {
        if (prev.gitDiffsByPath[key] || prev.loadingGitDiffPaths[key]) return prev;
        shouldFetch = true;
        return {
          ...prev,
          loadingGitDiffPaths: { ...prev.loadingGitDiffPaths, [key]: true },
        };
      });
      if (!shouldFetch) return;
      try {
        const res = await bridge.gitDiff(sessionId, key);
        if (activeSessionIdRef.current !== sessionId || epoch !== gitMetaEpochRef.current) return;
        const match = res?.files?.find(
          (f) => normalizePathKey(f.path, activeRoot) === key
        );
        patchPanelUi((prev) => {
          const nextLoading = { ...prev.loadingGitDiffPaths };
          delete nextLoading[key];
          return {
            ...prev,
            loadingGitDiffPaths: nextLoading,
            gitDiffsByPath: {
              ...prev.gitDiffsByPath,
              [key]: {
                diffText: match?.diff ?? '',
                additions: match?.additions ?? 0,
                deletions: match?.deletions ?? 0,
              },
            },
          };
        });
      } catch {
        if (activeSessionIdRef.current !== sessionId || epoch !== gitMetaEpochRef.current) return;
        patchPanelUi((prev) => {
          const nextLoading = { ...prev.loadingGitDiffPaths };
          delete nextLoading[key];
          return { ...prev, loadingGitDiffPaths: nextLoading };
        });
      }
    },
    [sessionId, activeRoot, patchPanelUi]
  );

  const handleOpenFileTab = useCallback(
    (path: string, initialView: 'source' | 'diff' = 'source') => {
      openFileTab(sessionId, path, initialView);
      void openFile(path);
    },
    [sessionId, openFileTab, openFile]
  );

  const handleStopProcess = useCallback(
    async (procId: string) => {
      const bridge = nativeBridge();
      if (!bridge?.stopProcess) return;
      await bridge.stopProcess(procId, sessionId).catch(() => undefined);
      const procs = (await bridge.listProcesses?.(sessionId).catch(() => [])) ?? [];
      if (activeSessionIdRef.current !== sessionId) return;
      patchPanelUi({ processes: Array.isArray(procs) ? procs : [] });
    },
    [sessionId, patchPanelUi]
  );

  const stopTerminalTab = useCallback(
    (tab: OverviewTab) => {
      if (tab.kind !== 'terminal') return;
      const bridge = nativeBridge();
      if (!bridge?.stopProcess) return;
      let processId =
        tab.processId && tab.processId.startsWith('term_') ? tab.processId : undefined;
      if (!processId && !tab.processId) {
        const bound = new Set(
          tabs
            .filter((t) => t.kind === 'terminal' && t.id !== tab.id && t.processId)
            .map((t) => t.processId!)
        );
        processId = panelUi.processes.find(
          (p) =>
            p.status === 'running' &&
            p.processId.startsWith('term_') &&
            !bound.has(p.processId)
        )?.processId;
      }
      if (processId) void bridge.stopProcess(processId, sessionId).catch(() => undefined);
    },
    [sessionId, tabs, panelUi.processes]
  );

  const handleCloseTab = useCallback(
    (tab: OverviewTab) => {
      stopTerminalTab(tab);
      closeTab(sessionId, tab.id);
    },
    [sessionId, closeTab, stopTerminalTab]
  );

  const handleCloseOtherTabs = useCallback(
    (keepTabId: string) => {
      for (const tab of tabs) {
        if (tab.id !== keepTabId) stopTerminalTab(tab);
      }
      closeOtherTabs(sessionId, keepTabId);
    },
    [sessionId, tabs, closeOtherTabs, stopTerminalTab]
  );

  const handleCloseAllTabs = useCallback(() => {
    for (const tab of tabs) stopTerminalTab(tab);
    closeAllTabs(sessionId);
  }, [sessionId, tabs, closeAllTabs, stopTerminalTab]);

  const handleBindTerminalProcess = useCallback(
    (processId: string) => {
      bindTerminalProcess(sessionId, activeTab.id, processId);
    },
    [sessionId, activeTab.id, bindTerminalProcess]
  );

  const handleRevealInExplorer = (targetPath?: string) => {
    const bridge = nativeBridge();
    if (!bridge?.revealPath) return;
    void bridge.revealPath(sessionId, targetPath || '').catch(() => undefined);
  };

  const handleCopyPath = useCallback(async (targetPath: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(targetPath);
        setCopiedPathNotice(true);
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => setCopiedPathNotice(false), 1600);
      }
    } catch {
      // Clipboard permission may be denied in restricted contexts.
    }
  }, []);

  const handleTabStripWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = tabStripRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  };

  const openTabContextMenu = (e: React.MouseEvent<HTMLElement>, tab: OverviewTab) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 176;
    const menuHeight = 168;
    const maxX = typeof window === 'undefined' ? e.clientX : window.innerWidth - menuWidth - 8;
    const maxY = typeof window === 'undefined' ? e.clientY : window.innerHeight - menuHeight - 8;
    setTabMenu({
      tab,
      x: Math.max(8, Math.min(e.clientX, maxX)),
      y: Math.max(8, Math.min(e.clientY, maxY)),
    });
  };

  const activeFolderLabel = panelUi.envContext?.isAttachedFolder
    ? folderBasename(panelUi.envContext.activeRoot)
    : 'Workspace';
  const activeFolderTooltip = panelUi.envContext?.activeRoot || undefined;

  const toggleQuickOpen = useCallback(() => {
    setTabMenu(null);
    setQuickOpen((prev) => {
      if (!prev) {
        setQuickQuery('');
        setQuickActiveIdx(0);
      }
      return !prev;
    });
  }, []);

  const handlePanelKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    const isMod = e.ctrlKey || e.metaKey;
    const target = e.target as HTMLElement | null;
    if (isMod && target?.closest?.('.xterm')) return;
    if (isMod && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      e.stopPropagation();
      toggleQuickOpen();
      return;
    }
    if (
      isMod &&
      e.key.toLowerCase() === 'w' &&
      activeTab.kind !== 'overview' &&
      activeTab.kind !== 'terminal'
    ) {
      e.preventDefault();
      e.stopPropagation();
      handleCloseTab(activeTab);
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLElement>, index: number, tab: OverviewTab) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setActiveTab(sessionId, tab.id);
      return;
    }
    if (e.key === 'Delete' && tab.kind !== 'overview') {
      e.preventDefault();
      handleCloseTab(tab);
      requestAnimationFrame(() => {
        tabStripRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
      });
      return;
    }
    if (tabs.length <= 1) return;
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (index + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const target = tabs[nextIdx];
      if (target) {
        setActiveTab(sessionId, target.id);
        const tabEls = tabStripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
        tabEls?.[nextIdx]?.focus();
      }
    }
  };

  const closableTabCount = tabs.filter((t) => t.kind !== 'overview').length;
  const menuCanCloseOthers = Boolean(
    tabMenu &&
      (tabMenu.tab.kind === 'overview' ? closableTabCount > 0 : closableTabCount > 1)
  );

  const panelStyle = isMobile || isFullscreen
    ? undefined
    : ({
        width: numericPanelWidth,
        '--workspace-panel-width': `${numericPanelWidth}px`,
      } as React.CSSProperties);
  const panelInnerStyle = isMobile || isFullscreen ? undefined : { width: numericPanelWidth };
  const panelMotionClass = isFullscreen
    ? ''
    : isMobile
      ? exiting
        ? 'anim-workspace-sheet-out pointer-events-none'
        : panelEntered
          ? ''
          : 'anim-workspace-sheet-in'
      : exiting
        ? 'anim-workspace-panel-out pointer-events-none'
        : panelEntered
          ? ''
          : 'anim-workspace-panel-in';

  const handlePanelAnimationEnd = (event: React.AnimationEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || exiting) return;
    setPanelEntered(true);
  };

  if (!sessionId) {
    return (
      <aside
        className={cn(
          'fixed inset-0 z-[70] flex flex-col bg-[var(--color-bg-primary)] md:relative md:inset-auto md:z-auto md:shrink-0 md:border-l md:border-[var(--color-border-subtle)]',
          panelMotionClass
        )}
        style={panelStyle}
        onAnimationEnd={handlePanelAnimationEnd}
        aria-label="Overview panel"
      >
        <div
          className="flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden"
          style={panelInnerStyle}
        >
          <div className="h-[calc(2.75rem+env(safe-area-inset-top,0px))] sm:h-11 pt-safe shrink-0 flex items-center justify-between gap-2 px-3 border-b border-[var(--color-border-subtle)]">
            <span className="text-[12px] font-medium text-[var(--color-text-secondary)]">Overview</span>
            <button
              type="button"
              onClick={onClose}
              title="Close Overview"
              aria-label="Close Overview"
              className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
            >
              <X size={14} strokeWidth={1.8} />
            </button>
          </div>
          <div className="flex-1 flex flex-col items-center justify-center px-8 text-center">
            <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">No active session</p>
            <p className="text-[11.5px] text-[var(--color-text-tertiary)] mt-1.5 leading-relaxed max-w-[220px]">
              Start or select a conversation to inspect workspace files, changes, and terminals.
            </p>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <>
      <aside
        className={cn(
          isFullscreen
            ? 'fixed inset-0 z-[9990] flex flex-col bg-[var(--color-bg-primary)]'
            : 'fixed inset-0 z-[70] flex flex-col bg-[var(--color-bg-primary)] md:relative md:inset-auto md:z-auto md:shrink-0 md:border-l md:border-[var(--color-border-subtle)]',
          !isFullscreen && !isResizing && 'md:transition-[width] md:duration-150 md:ease-out',
          !isFullscreen && panelMotionClass
        )}
        style={panelStyle}
        onAnimationEnd={handlePanelAnimationEnd}
        onKeyDown={handlePanelKeyDown}
        aria-label="Overview panel"
      >
        {!isMobile && !isFullscreen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize overview panel"
            aria-valuemin={WORKSPACE_PANEL_MIN_WIDTH}
            aria-valuemax={WORKSPACE_PANEL_MAX_WIDTH}
            aria-valuenow={numericPanelWidth}
            aria-valuetext={`${numericPanelWidth} pixels`}
            tabIndex={0}
            title="Drag to resize · Double-click to reset"
            onPointerDown={beginPanelResize}
            onPointerMove={movePanelResize}
            onPointerUp={endPanelResize}
            onPointerCancel={endPanelResize}
            onLostPointerCapture={endPanelResize}
            onDoubleClick={() => applyPanelWidth(WORKSPACE_PANEL_DEFAULT_WIDTH)}
            onKeyDown={keyPanelResize}
            className="group absolute left-0 top-0 bottom-0 z-20 hidden md:flex w-2.5 -translate-x-1/2 cursor-col-resize touch-none items-center justify-center focus:outline-none"
          >
            <span
              className={cn(
                'w-[2px] rounded-full transition-all duration-150',
                isResizing
                  ? 'h-full bg-[var(--color-brand-primary)]/75'
                  : 'h-10 bg-transparent group-hover:h-16 group-hover:bg-[var(--color-brand-primary)]/60 group-focus-visible:h-16 group-focus-visible:bg-[var(--color-brand-primary)]'
              )}
            />
          </div>
        )}

        <div
          className="flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden"
          style={panelInnerStyle}
        >
        {/* Top Bar: Folder context + panel actions */}
        <div className="h-[calc(2.75rem+env(safe-area-inset-top,0px))] sm:h-11 pt-safe shrink-0 flex items-center justify-between gap-2 px-3 border-b border-[var(--color-border-subtle)]">
          <div className="min-w-0 flex items-center gap-2" title={activeFolderTooltip}>
            <span className="text-[12px] font-medium text-[var(--color-text-primary)] truncate">
              {activeFolderLabel}
            </span>
            {gitBranch && (
              <span
                className="min-w-0 max-w-[120px] inline-flex items-center gap-1 text-[10.5px] font-mono text-[var(--color-text-tertiary)] truncate"
                title={`Branch: ${gitBranch}`}
              >
                <GitBranch size={10.5} strokeWidth={1.8} className="shrink-0" />
                <span className="truncate">{gitBranch}</span>
              </span>
            )}
            {copiedPathNotice && (
              <span
                role="status"
                aria-live="polite"
                className="text-[10.5px] font-medium text-[var(--color-brand-primary)] shrink-0"
              >
                Copied
              </span>
            )}
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            {isDesktop && (
              <button
                type="button"
                onClick={() => handleRevealInExplorer('')}
                title="Open folder in File Explorer"
                aria-label="Open folder in File Explorer"
                className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <ExternalLink size={13} strokeWidth={1.8} />
              </button>
            )}
            <button
              type="button"
              onClick={reloadWorkspace}
              title="Refresh workspace"
              aria-label="Refresh workspace"
              className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
            >
              <RefreshCw size={13} strokeWidth={1.8} className={cn(isLoading && 'animate-spin')} />
            </button>
            <button
              type="button"
              onClick={() => setIsFullscreen((v) => !v)}
              title={isFullscreen ? 'Exit full screen (Esc)' : 'Full screen'}
              aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
              className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
            >
              {isFullscreen ? <Minimize2 size={13} strokeWidth={1.8} /> : <Maximize2 size={13} strokeWidth={1.8} />}
            </button>
            <button
              type="button"
              onClick={() => {
                setIsFullscreen(false);
                onClose();
              }}
              title="Close Overview (Ctrl+Alt+O)"
              aria-label="Close Overview"
              className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
            >
              <X size={14} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        {/* Multi-Tab Strip */}
        <div className="relative shrink-0 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)]" ref={quickOpenRef}>
          {tabOverflow.left && (
            <div
              className="pointer-events-none absolute left-0 top-0 bottom-0 w-6 z-10 bg-gradient-to-r from-[var(--color-bg-primary)] to-transparent"
              aria-hidden="true"
            />
          )}
          {tabOverflow.right && (
            <div
              className="pointer-events-none absolute right-0 top-0 bottom-0 w-6 z-10 bg-gradient-to-l from-[var(--color-bg-primary)] to-transparent"
              aria-hidden="true"
            />
          )}
          <div
            ref={tabStripRef}
            role="tablist"
            aria-label="Overview tabs"
            onScroll={updateTabOverflow}
            onWheel={handleTabStripWheel}
            className="flex items-center gap-1 px-2.5 h-10 overflow-x-auto no-scrollbar scroll-smooth"
          >
            {tabs.map((tab, index) => {
              const isActive = tab.id === activeTab.id;
              const isOverview = tab.kind === 'overview';
              const isMissing = missingFileTabIds.has(tab.id);
              const tabTooltip = isMissing
                ? `${tab.path || tab.title} (not found in workspace)`
                : tab.path || tab.title;
              return (
                <React.Fragment key={tab.id}>
                  <div
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => setActiveTab(sessionId, tab.id)}
                    onKeyDown={(e) => handleTabKeyDown(e, index, tab)}
                    onContextMenu={(e) => openTabContextMenu(e, tab)}
                    onMouseDown={(e) => {
                      if (e.button === 1 && !isOverview) {
                        e.preventDefault();
                      }
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1 && !isOverview) {
                        e.preventDefault();
                        handleCloseTab(tab);
                      }
                    }}
                    title={tabTooltip}
                    className={cn(
                      'group relative flex items-center gap-1.5 h-7 rounded-lg px-2.5 text-[11.5px] shrink-0 max-w-[165px] cursor-pointer select-none transition-[background-color,color] duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--color-brand-primary)]',
                      isActive
                        ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)] font-medium'
                        : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/45',
                      isMissing && 'opacity-65'
                    )}
                  >
                    <TabIcon tab={tab} />
                    <span className={cn('truncate', isMissing && 'line-through')}>{tab.title}</span>
                    {tab.kind === 'review' && unifiedChanges.length > 0 && (
                      <span className="text-[10px] font-mono tabular-nums text-[var(--color-text-tertiary)]">
                        {unifiedChanges.length}
                      </span>
                    )}
                    {!isOverview && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleCloseTab(tab);
                        }}
                        aria-label={`Close ${tab.title}`}
                        className={cn(
                          'w-4 h-4 -mr-0.5 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-opacity shrink-0',
                          isActive
                            ? 'opacity-85 hover:opacity-100'
                            : 'opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100'
                        )}
                      >
                        <X size={10.5} strokeWidth={2} />
                      </button>
                    )}
                  </div>
                  {isOverview && index === 0 && tabs.length > 1 && (
                    <span className="h-4 w-px bg-[var(--color-border-subtle)] shrink-0 mx-0.5" aria-hidden="true" />
                  )}
                </React.Fragment>
              );
            })}
            <button
              type="button"
              onClick={toggleQuickOpen}
              aria-expanded={quickOpen}
              aria-haspopup="listbox"
              title="Quick open file or view (Ctrl+P)"
              aria-label="Quick open file or view"
              className={cn(
                'w-6 h-6 ml-1 rounded-md flex items-center justify-center cursor-pointer shrink-0 transition-colors',
                quickOpen
                  ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
                  : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]'
              )}
            >
              <Plus size={13} strokeWidth={1.8} />
            </button>
          </div>

          {quickOpen && (
            <div className="absolute left-2 right-2 top-full mt-1 z-40 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] shadow-md overflow-hidden">
              <div className="flex items-center gap-2 px-2.5 h-9 border-b border-[var(--color-border-subtle)]">
                <Search size={12.5} strokeWidth={1.8} className="text-[var(--color-text-tertiary)] shrink-0" />
                <input
                  ref={quickInputRef}
                  type="text"
                  value={quickQuery}
                  onChange={(e) => {
                    setQuickQuery(e.target.value);
                    setQuickActiveIdx(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown' && quickMatches.length > 0) {
                      e.preventDefault();
                      setQuickActiveIdx((i) => (i + 1) % quickMatches.length);
                    } else if (e.key === 'ArrowUp' && quickMatches.length > 0) {
                      e.preventDefault();
                      setQuickActiveIdx((i) => (i - 1 + quickMatches.length) % quickMatches.length);
                    } else if (e.key === 'Enter' && quickMatches.length > 0) {
                      e.preventDefault();
                      const chosen = quickMatches[quickActiveIdx] ?? quickMatches[0];
                      if (chosen) {
                        handleOpenFileTab(chosen.path, 'source');
                        setQuickOpen(false);
                      }
                    }
                  }}
                  placeholder="Jump to file…"
                  aria-label="Jump to file"
                  spellCheck={false}
                  autoCapitalize="off"
                  className="flex-1 min-w-0 bg-transparent text-[12px] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none"
                />
                {quickQuery && (
                  <button
                    type="button"
                    onClick={() => setQuickQuery('')}
                    aria-label="Clear quick open"
                    className="w-4 h-4 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] cursor-pointer"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div role="listbox" aria-label="Quick open suggestions" className="max-h-64 overflow-y-auto custom-scrollbar py-1">
                {quickQuery.trim() ? (
                  quickMatches.length === 0 ? (
                    <p className="px-3 py-3 text-[11px] text-[var(--color-text-tertiary)] text-center">
                      No matching files
                    </p>
                  ) : (
                    quickMatches.map((file, idx) => {
                      const parts = file.path.split('/');
                      const name = parts[parts.length - 1] ?? file.path;
                      const dir = parts.slice(0, -1).join('/');
                      return (
                        <button
                          key={file.path}
                          type="button"
                          role="option"
                          aria-selected={idx === quickActiveIdx}
                          onClick={() => {
                            handleOpenFileTab(file.path, 'source');
                            setQuickOpen(false);
                          }}
                          className={cn(
                            'w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[11.5px] cursor-pointer transition-colors',
                            idx === quickActiveIdx
                              ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
                              : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/70'
                          )}
                          title={file.path}
                        >
                          <FileIcon path={file.path} />
                          <span className="font-medium text-[var(--color-text-primary)] shrink-0 max-w-[60%] truncate">
                            {name}
                          </span>
                          {dir && (
                            <span className="truncate font-mono text-[10px] text-[var(--color-text-tertiary)] flex-1 min-w-0">
                              {dir}
                            </span>
                          )}
                        </button>
                      );
                    })
                  )
                ) : (
                  <>
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      onClick={() => {
                        setFocusedFolder(null);
                        openFilesTab(sessionId);
                        setQuickOpen(false);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[11.5px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
                    >
                      <FolderOpen size={13.5} className="text-[var(--color-text-tertiary)] shrink-0" />
                      <span className="flex-1">Browse files</span>
                      {files.length > 0 && (
                        <span className="text-[10px] font-mono tabular-nums text-[var(--color-text-tertiary)]">
                          {files.length}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      onClick={() => {
                        openReviewTab(sessionId);
                        setQuickOpen(false);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[11.5px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
                    >
                      <FileDiff size={13.5} className="text-[var(--color-text-tertiary)] shrink-0" />
                      <span className="flex-1">Review changes</span>
                      {unifiedChanges.length > 0 && (
                        <span className="text-[10px] font-mono tabular-nums text-[var(--color-text-tertiary)]">
                          {unifiedChanges.length}
                        </span>
                      )}
                    </button>
                    {isDesktop && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={false}
                        onClick={() => {
                          openTerminalTab(sessionId);
                          setQuickOpen(false);
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[11.5px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
                      >
                        <Terminal size={13.5} className="text-[var(--color-text-tertiary)] shrink-0" />
                        <span className="flex-1">Open terminal</span>
                      </button>
                    )}
                    {activeTab.kind !== 'overview' && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={false}
                        onClick={() => {
                          openOverviewTab(sessionId);
                          setQuickOpen(false);
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[11.5px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
                      >
                        <LayoutGrid size={13.5} className="text-[var(--color-text-tertiary)] shrink-0" />
                        <span className="flex-1">Overview</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        {tabMenu && (
          <div
            ref={tabMenuRef}
            role="menu"
            aria-label="Tab actions"
            style={{ left: tabMenu.x, top: tabMenu.y }}
            className="fixed z-[9995] min-w-[168px] py-1 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] shadow-md text-[11.5px]"
          >
            {tabMenu.tab.kind !== 'overview' && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  handleCloseTab(tabMenu.tab);
                  setTabMenu(null);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <X size={12.5} className="text-[var(--color-text-tertiary)] shrink-0" />
                <span>Close</span>
              </button>
            )}
            {menuCanCloseOthers && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  handleCloseOtherTabs(tabMenu.tab.id);
                  setTabMenu(null);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <span className="w-[12.5px] shrink-0" aria-hidden="true" />
                <span>Close others</span>
              </button>
            )}
            {closableTabCount > 0 && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  handleCloseAllTabs();
                  setTabMenu(null);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <span className="w-[12.5px] shrink-0" aria-hidden="true" />
                <span>Close all</span>
              </button>
            )}
            {tabMenu.tab.kind === 'file' && tabMenu.tab.path && (
              <>
                <div className="my-1 h-px bg-[var(--color-border-subtle)]" aria-hidden="true" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    void handleCopyPath(tabMenu.tab.path!);
                    setTabMenu(null);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                >
                  <Copy size={12.5} className="text-[var(--color-text-tertiary)] shrink-0" />
                  <span>Copy path</span>
                </button>
                {isDesktop && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      handleRevealInExplorer(tabMenu.tab.path);
                      setTabMenu(null);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                  >
                    <ExternalLink size={12.5} className="text-[var(--color-text-tertiary)] shrink-0" />
                    <span>Reveal in Explorer</span>
                  </button>
                )}
              </>
            )}
            {tabMenu.tab.kind === 'overview' && closableTabCount === 0 && (
              <p className="px-3 py-1.5 text-[11px] text-[var(--color-text-tertiary)]">
                Overview stays pinned
              </p>
            )}
          </div>
        )}

        {error && (
          <div className="shrink-0 flex items-start gap-2 px-3 py-2 border-b border-[var(--color-border-subtle)] bg-red-500/5">
            <p className="flex-1 text-[10.5px] leading-snug text-red-500/90">{error}</p>
            <button
              type="button"
              onClick={clearError}
              aria-label="Dismiss workspace error"
              className="p-0.5 text-red-500/70 hover:text-red-500 cursor-pointer shrink-0"
            >
              <X size={12} />
            </button>
          </div>
        )}

        {/* Active Tab Body */}
        <div className="flex-1 min-h-0 flex flex-col">
          {activeTab.kind === 'overview' && (
            <OverviewLauncherView
              key={sessionId}
              files={files}
              changesCount={unifiedChanges.length}
              processes={panelUi.processes}
              isDesktop={isDesktop}
              onOpenReview={() => openReviewTab(sessionId)}
              onOpenFiles={() => openFilesTab(sessionId)}
              onOpenFile={(path) => handleOpenFileTab(path, 'source')}
              onOpenTerminal={(processId, title) => openTerminalTab(sessionId, processId, title)}
              onStopProcess={(procId) => void handleStopProcess(procId)}
            />
          )}

          {activeTab.kind === 'review' && (
            <OverviewReviewView
              key={sessionId}
              sessionId={sessionId}
              changes={unifiedChanges}
              loadingDiffPaths={panelUi.loadingGitDiffPaths}
              hasFileInTree={hasFileInTree}
              onRequestDiff={loadGitDiff}
              onOpenFile={handleOpenFileTab}
              onRefresh={reloadWorkspace}
              isRefreshing={isLoading}
            />
          )}

          {activeTab.kind === 'files' && (
            <div className="flex-1 min-h-0 flex flex-col anim-tab-panel">
              {isLoading && files.length === 0 ? (
                <div className="flex-1 flex items-center justify-center gap-2 px-6 text-[11.5px] text-[var(--color-text-tertiary)]">
                  <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
                  Loading files…
                </div>
              ) : files.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center px-8 text-center">
                  <div className="w-11 h-11 rounded-2xl flex items-center justify-center border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] mb-3">
                    <Folder size={18} strokeWidth={1.5} className="text-[var(--color-text-tertiary)]" />
                  </div>
                  <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
                    No files in workspace yet
                  </p>
                  <p className="text-[11px] text-[var(--color-text-tertiary)] mt-1.5 leading-relaxed max-w-[240px]">
                    Ask Aetheio to build an app or attach a folder to browse files here.
                  </p>
                </div>
              ) : (
                <>
                  <div className="shrink-0 px-3 py-2 border-b border-[var(--color-border-subtle)] space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      <div className="relative flex-1 flex items-center">
                        <Search
                          size={12}
                          strokeWidth={1.8}
                          className="absolute left-2 text-[var(--color-text-tertiary)] pointer-events-none"
                        />
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          placeholder={focusedFolder ? `Filter in ${folderBasename(focusedFolder)}…` : 'Filter files…'}
                          aria-label="Filter workspace files"
                          spellCheck={false}
                          autoCapitalize="off"
                          className="w-full h-7 rounded-lg pl-7 pr-7 border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] text-[11px] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:border-[var(--color-border-strong)]"
                        />
                        {searchQuery && (
                          <button
                            type="button"
                            onClick={() => setSearchQuery('')}
                            aria-label="Clear file filter"
                            className="absolute right-1 w-5 h-5 rounded-md flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] cursor-pointer"
                          >
                            <X size={11} strokeWidth={2} />
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setTreeExpandSignal((prev) => ({
                            expanded: !prev.expanded,
                            nonce: prev.nonce + 1,
                          }))
                        }
                        title={treeExpandSignal.expanded ? 'Collapse all folders' : 'Expand all folders'}
                        aria-label={treeExpandSignal.expanded ? 'Collapse all folders' : 'Expand all folders'}
                        className="w-7 h-7 shrink-0 rounded-lg border border-[var(--color-border-subtle)] flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                      >
                        {treeExpandSignal.expanded ? (
                          <ChevronsDownUp size={12.5} strokeWidth={1.8} />
                        ) : (
                          <ChevronsUpDown size={12.5} strokeWidth={1.8} />
                        )}
                      </button>
                    </div>

                    {focusedFolder && (
                      <div className="flex items-center gap-1 text-[10.5px] font-mono min-w-0">
                        <button
                          type="button"
                          onClick={() => setFocusedFolder(null)}
                          className="shrink-0 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] cursor-pointer"
                        >
                          All files
                        </button>
                        {focusedFolder.split('/').filter(Boolean).map((seg, idx, arr) => {
                          const target = arr.slice(0, idx + 1).join('/');
                          const isLast = idx === arr.length - 1;
                          return (
                            <React.Fragment key={target}>
                              <ChevronRight size={10} className="shrink-0 text-[var(--color-text-tertiary)]/55" />
                              <button
                                type="button"
                                onClick={() => !isLast && setFocusedFolder(target)}
                                className={cn(
                                  'truncate',
                                  isLast
                                    ? 'text-[var(--color-text-primary)] font-medium'
                                    : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] cursor-pointer'
                                )}
                                title={target}
                              >
                                {seg}
                              </button>
                            </React.Fragment>
                          );
                        })}
                        <button
                          type="button"
                          onClick={() => setFocusedFolder(null)}
                          aria-label="Clear folder scope"
                          title="Show all files"
                          className="ml-auto shrink-0 w-4 h-4 rounded flex items-center justify-center text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] cursor-pointer"
                        >
                          <X size={10} />
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="flex-1 overflow-y-auto custom-scrollbar py-1">
                    {tree.length === 0 ? (
                      <p className="px-4 py-6 text-center text-[11px] text-[var(--color-text-tertiary)]">
                        No matching files.
                      </p>
                    ) : (
                      tree.map((node) => (
                        <TreeRow
                          key={`${node.path}:${node.isDir}`}
                          node={node}
                          depth={0}
                          selectedPath={selectedPath}
                          changesByPath={changesByPath}
                          activeRoot={activeRoot}
                          forceOpen={Boolean(searchQuery.trim())}
                          expandSignal={treeExpandSignal}
                          onSelect={(path) => handleOpenFileTab(path, 'source')}
                        />
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {activeTab.kind === 'terminal' && (
            <OverviewTerminalView
              key={`${sessionId}:${activeTab.id}`}
              sessionId={sessionId}
              initialProcessId={activeTab.processId}
              processes={panelUi.processes}
              processesLoaded={panelUi.processesLoaded}
              activeFolderLabel={activeFolderLabel}
              onSelectProcess={handleBindTerminalProcess}
            />
          )}

          {activeTab.kind === 'file' && activeTab.path && (
            <UnifiedFileViewer
              key={`${sessionId}:${activeTab.id}`}
              sessionId={sessionId}
              path={activeTab.path}
              content={isActiveFileSelected ? selectedContent : null}
              isBinary={isActiveFileSelected ? selectedIsBinary : false}
              isLoading={
                isActiveFileSelected
                  ? isFileLoading
                  : !missingFileTabIds.has(activeTab.id) && !error
              }
              previewVersion={filesVersion}
              initialView={activeTab.initialView}
              fileChange={activeFileChange}
              isDiffLoading={Boolean(
                panelUi.loadingGitDiffPaths[normalizePathKey(activeTab.path, activeRoot)]
              )}
              onRequestDiff={loadGitDiff}
              activeFolderLabel={activeFolderLabel}
              isAttachedFolder={Boolean(panelUi.envContext?.isAttachedFolder)}
              isDesktop={isDesktop}
              onReportError={reportError}
              onNavigateToFolder={(folderPath) => {
                setFocusedFolder(folderPath || null);
                openFilesTab(sessionId);
              }}
              isFullscreen={isFullscreen}
              onToggleFullscreen={() => setIsFullscreen((v) => !v)}
              onRefresh={() => void openFile(activeTab.path!)}
            />
          )}

          {activeTab.kind === 'artifact' && activeTab.artifact && (
            <UnifiedInlineArtifactViewer
              key={`${sessionId}:${activeTab.id}`}
              artifact={activeTab.artifact}
              isFullscreen={isFullscreen}
              onToggleFullscreen={() => setIsFullscreen((v) => !v)}
            />
          )}

          {activeTab.kind === 'preview' && activeTab.previewUrl && (
            <UnifiedLivePreviewViewer
              key={`${sessionId}:${activeTab.id}`}
              url={activeTab.previewUrl}
              isFullscreen={isFullscreen}
              onToggleFullscreen={() => setIsFullscreen((v) => !v)}
            />
          )}

          {activeTab.kind === 'subagent' && activeTab.subAgent && (
            <OverviewSubAgentView
              key={`${sessionId}:${activeTab.id}`}
              sessionId={sessionId}
              batchId={activeTab.subAgent.batchId}
              agentId={activeTab.subAgent.id}
            />
          )}
        </div>
        </div>
      </aside>
    </>
  );
});

OverviewPanel.displayName = 'OverviewPanel';
