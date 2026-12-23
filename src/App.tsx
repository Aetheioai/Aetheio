import React, { useState, useEffect, lazy, Suspense, useCallback, useRef } from 'react';
import { flushSync } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { motion, AnimatePresence, MotionConfig } from 'motion/react';
import Sidebar from './components/Sidebar';
import ChatInterface from './components/ChatInterface';
import { KeyQuickAddModal } from './components/Chat/KeyQuickAddModal';
import { useLanguageStore } from './store/useLanguageStore';
import { NavView } from './types';
import { ToastProvider, useToast } from './components/ui/Toast';
import { storageManager, STORAGE_SAVE_FAILED_EVENT } from './services/storageManager';
import { STORAGE_RECLAIMED_EVENT, type StorageReclaimedDetail } from './utils/quotaErrors';
import { requestAutoReload } from './utils/reloadGuard';
import { cn } from './lib/utils';
import { metricsCollector } from './utils/metricsCollector';
import PrivacyPage from './components/PrivacyPage';
import TermsPage from './components/TermsPage';
import { InitialLoadingScreen } from './components/InitialLoadingScreen';
import { UpdateModal } from './components/UpdateModal';
import { LogoutConfirmModal } from './components/LogoutConfirmModal';
import { BackupRestorePrompt } from './components/BackupRestorePrompt';
import { buildBackupArchive } from './services/backupArchive';
import { ErrorBoundary } from './components/ErrorBoundary';
import { isTauriRuntime } from './services/native/bridge';
import { useLocalFolderStore } from './services/native/localFolders';
import { useAppTheme } from './hooks/useAppTheme';
import { useAppAuth, updateLocalProfile } from './hooks/useAppAuth';
import { useAppNavigation } from './hooks/useAppNavigation';
import { useAppUpdates } from './hooks/useAppUpdates';
import { useChatSessions } from './hooks/useChatSessions';
import { useChatExecution } from './hooks/useChatExecution';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';

import {
  isRestorePromptDismissed,
  persistRestorePromptDismissal,
} from './lib/restorePromptDismissal';

// Helper to automatically reload the page if dynamic module loading fails (e.g. after a new deployment).
// Guarded: a stale chunk fixes itself on ONE reload. If the failure survives
// the reload budget, reloading again would loop forever on a blank screen —
// so we stop and surface the error to the surrounding ErrorBoundary instead.
const lazyWithRetry = <T extends React.ComponentType<any>>(
  componentImport: () => Promise<{ default: T }>
) => {
  return lazy(async () => {
    try {
      return await componentImport();
    } catch (error) {
      if (requestAutoReload()) {
        window.location.reload();
        return new Promise<{ default: T }>(() => {});
      }
      // Budget exhausted — rethrow so the view-level ErrorBoundary renders
      // its fallback (with a manual retry/reload) instead of hanging forever.
      throw error;
    }
  });
};

const SettingsView = lazyWithRetry(() => import('./components/Profile/SettingsView').then(m => ({ default: m.SettingsView })));

/**
 * Mobile speed: without this, the first tap on Settings triggers
 * the chunk download *at tap time* — a 0.5–3s stall on mobile networks at the
 * exact moment the user expects an instant transition. Prefetch all the lazy
 * view chunks once the app shell is idle (after first paint, never competing
 * with startup), so every view switch afterwards resolves from cache.
 */
let prefetchViewsFired = false;
const prefetchLazyViews = () => {
  if (prefetchViewsFired) return;
  prefetchViewsFired = true;
  void import('./components/Profile/SettingsView').catch(() => {});
};

// ── View mounting strategy ────────────────────────────────────────────────
// Performance fix: inactive views are UNMOUNTED instead of being kept
// mounted-but-invisible. Previously every view stayed mounted forever with
// `opacity-0 invisible` — ~19 full-screen subtrees (Admin tables, Settings
// panes, all tool workspaces) that kept layout, state and subscriptions,
// re-rendered on every AppContent render (none were memoized), and each
// carried a full-screen composited layer. That is what made scrolling and
// transitions janky, especially in the unbundled dev server. A tiny LRU
// cache keeps the current view + the last few visited views mounted so
// back-navigation is still instant and stateful, while everything else
// costs zero DOM / layout / paint.
const MOUNTED_VIEW_LIMIT = 6;
const MOTION_TRANSITION = { duration: 0.2, ease: [0.16, 1, 0.3, 1] } as const;

const ViewContainer: React.FC<{
  isActive: boolean;
  mounted: boolean;
  children: React.ReactNode;
}> = React.memo(({ isActive, mounted, children }) => {
  const containerRef = React.useRef<HTMLDivElement>(null);
  // First activation fades in fast (opacity-only: no transform/scale, so the
  // compositor never re-rasterizes the full-screen layer); cached
  // re-activations appear instantly via the `hidden` toggle below.
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (!mounted) return;
    const raf = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(raf);
  }, [mounted]);

  useEffect(() => {
    if (!isActive && containerRef.current && containerRef.current.contains(document.activeElement)) {
      (document.activeElement as HTMLElement)?.blur?.();
    }
  }, [isActive]);

  if (!mounted) return null;

  return (
    <div
      ref={containerRef}
      inert={!isActive ? true : undefined}
      aria-hidden={!isActive ? true : undefined}
      className={cn(
        'absolute inset-0 flex flex-col min-w-0 min-h-0',
        // A subtle rise + fade on first activation — every device now has the
        // motion layer, so view switches feel deliberate rather than like a flash.
        'transition-[opacity,transform] duration-200 ease-out',
        isActive
          ? entered
            ? 'opacity-100 visible pointer-events-auto z-[1]'
            : 'opacity-0 invisible pointer-events-none z-0 translate-y-2'
          : 'hidden'
      )}
    >
      {children}
    </div>
  );
});
ViewContainer.displayName = 'ViewContainer';

function AppContent() {
  const { showToast } = useToast();

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const raf = requestAnimationFrame(() => {
      void invoke('show_main_window').catch(() => {});
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  // Warm the lazy view chunks once the shell has painted (idle or 4s fallback
  // — mobile WebViews rarely go idle with streaming/animation activity).
  useEffect(() => {
    const warm = () => prefetchLazyViews();
    if ('requestIdleCallback' in window) {
      const idleId = window.requestIdleCallback(warm, { timeout: 4000 });
      return () => window.cancelIdleCallback(idleId);
    }
    const t = setTimeout(warm, 4000);
    return () => clearTimeout(t);
  }, []);

  const [isSplashFinished, setIsSplashFinished] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setIsSplashFinished(true);
    }, 1000);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    metricsCollector.startPeriodicLogging(300000);
    // The Memory Vault was removed; purge its old IndexedDB/localStorage data
    // so upgraded installs do not keep dead facts around forever.
    void storageManager.clearLegacyMemoryData();

    // Tell the user calmly when automatic cleanup removed old attachments.
    const onStorageReclaimed = (e: Event) => {
      const detail = (e as CustomEvent).detail as StorageReclaimedDetail;
      if (detail?.tier === 'attachments' && detail.attachmentsStripped) {
        showToast(
          `Storage was full — attachments removed from older chats to free space. Chat text was kept.`,
          'info'
        );
      }
      // 'orphaned-files' tier frees unreachable bytes — no UX impact, no toast.
    };
    window.addEventListener(STORAGE_RECLAIMED_EVENT, onStorageReclaimed);

    // A write that still fails after reclamation was NOT saved; saying nothing
    // would leave the user believing their chat is safely on disk.
    const onStorageSaveFailed = () => {
      showToast(
        'Storage is full — your latest changes could not be saved on this device. Export a backup from Settings.',
        'error'
      );
    };
    window.addEventListener(STORAGE_SAVE_FAILED_EVENT, onStorageSaveFailed);
    return () => {
      metricsCollector.stopPeriodicLogging();
      window.removeEventListener(STORAGE_RECLAIMED_EVENT, onStorageReclaimed);
      window.removeEventListener(STORAGE_SAVE_FAILED_EVENT, onStorageSaveFailed);
    };
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('u')) {
        url.searchParams.delete('u');
        window.history.replaceState({}, '', url.pathname + url.search);
      }
    }
  }, []);

  const abortActiveGenerationRef = React.useRef<(sessionId?: string) => void>(() => {});
  const abortAllGenerationsRef = React.useRef<() => void>(() => {});
  const resetExecutionMessagesRef = React.useRef<() => void>(() => {});
  const flushPendingSessionUpdateRef = React.useRef<() => Promise<void>>(async () => {});

  const handleClearUserState = useCallback(() => {
    abortAllGenerationsRef.current();
    resetExecutionMessagesRef.current();
  }, []);

  const handleFlushPendingSession = useCallback(async () => {
    await flushPendingSessionUpdateRef.current();
  }, []);

  const {
    authUser,
    userProfile,
    setUserProfile,
    isAuthReady,
    isLogoutModalOpen,
    setIsLogoutModalOpen,
    handleLogout,
    exitLocalMode,
  } = useAppAuth({
    showToast,
    onClearUserStateCallback: handleClearUserState,
    onFlushPendingSessionUpdate: handleFlushPendingSession,
  });

  const effectiveAuthUser = authUser;
  const effectiveProfile = userProfile;

  // Ask the browser for persistent storage, then free space by removing
  // orphaned files and old attachments. Whole chats are never deleted.
  useEffect(() => {
    void storageManager.requestPersistentStorage();
    void storageManager.enforceStorageBudget(effectiveAuthUser?.uid);
  }, [effectiveAuthUser?.uid]);

  const handleUpdateProfile = useCallback((profile: any) => {
    const localPatch: Partial<{ name: string; language: string; followUpSuggestionsEnabled: boolean }> = {};
    if (profile?.name !== undefined) localPatch.name = profile.name;
    if (profile?.language !== undefined) {
      localPatch.language = profile.language;
      useLanguageStore.getState().setLanguage(profile.language);
    }
    if (profile?.followUpSuggestionsEnabled !== undefined) {
      localPatch.followUpSuggestionsEnabled = profile.followUpSuggestionsEnabled;
    }
    if (Object.keys(localPatch).length > 0) {
      updateLocalProfile(localPatch);
    }
    setUserProfile((prev: any) => (prev ? { ...prev, ...profile } : profile));
  }, [setUserProfile]);

  const {
    activeChatId,
    setActiveChatId,
    activeSession,
    sessions,
    setSessions,
    isFetchingSessions,
    sessionsInitialized,
    hasMoreSessions,
    isFetchingMoreSessions,
    sessionError,
    flushPendingSessionUpdate,
    persistSessionLocally,
    persistSessionBestEffort,
    handleLoadMoreSessions,
    handleSelectChat,
    handleDeleteChat,
    handleRenameChat,
    handleDeleteChatHistory,
    handlePurgeAllData,
  } = useChatSessions({
    authUser: effectiveAuthUser,
    isAuthReady,
    navigateToView: (view, push) => navigation.navigateToView(view, push),
    setIsSidebarOpen: (open) => navigation.setIsSidebarOpen(open),
    showToast,
    onAbortGeneration: (sessionId) => abortActiveGenerationRef.current(sessionId),
    onResetMessages: () => resetExecutionMessagesRef.current(),
  });
  flushPendingSessionUpdateRef.current = flushPendingSessionUpdate;

  // Background turns keep writing after only the active one is aborted, so a
  // wipe must stop every generation before the storage it writes into is gone.
  const handlePurgeAllDataAndStop = useCallback(async () => {
    abortAllGenerationsRef.current();
    await handlePurgeAllData();
  }, [handlePurgeAllData]);
  const handleDeleteChatHistoryAndStop = useCallback(async () => {
    abortAllGenerationsRef.current();
    await handleDeleteChatHistory();
  }, [handleDeleteChatHistory]);

  const navigation = useAppNavigation({
    authUser: effectiveAuthUser,
    isAuthReady,
    isSplashFinished,
    activeChatId,
    setActiveChatId,
    activeSession,
    updateConfigOpen: false,
    isLogoutModalOpen,
    setIsLogoutModalOpen,
    showToast,
  });

  // Unified logout: resets navigation state and lands on '/' every time
  // rather than depending on stale routing state. Local chat/session state is
  // cleared inside handleLogout (via clearAllUserState) once sign-out succeeds.
  const [isRestorePromptOpen, setIsRestorePromptOpen] = useState(false);
  const [restoreDismissedUid, setRestoreDismissedUid] = useState<string | null>(() =>
    isRestorePromptDismissed(effectiveAuthUser?.uid) ? (effectiveAuthUser?.uid ?? null) : null
  );
  /** A dialog opened from Settings must not be auto-closed by session sync. */
  const restorePromptManualRef = React.useRef(false);

  // Re-read the persisted choice whenever the signed-in account changes.
  useEffect(() => {
    const uid = effectiveAuthUser?.uid;
    setRestoreDismissedUid(uid && isRestorePromptDismissed(uid) ? uid : null);
  }, [effectiveAuthUser?.uid]);

  const performLogout = useCallback(async (): Promise<boolean> => {
    setActiveChatId(null);
    navigation.setIsSettingsOpen(false);
    navigation.setIsSidebarOpen(false);
    restorePromptManualRef.current = false;
    setRestoreDismissedUid(null);
    const ok = await handleLogout();
    if (ok) {
      setIsRestorePromptOpen(false);
      navigation.navigateTo('/');
    }
    return ok;
  }, [handleLogout, setActiveChatId, navigation]);

  const handleExitLocalMode = useCallback(async () => {
    setActiveChatId(null);
    navigation.setIsSettingsOpen(false);
    navigation.setIsSidebarOpen(false);
    restorePromptManualRef.current = false;
    setIsRestorePromptOpen(false);
    await exitLocalMode();
    navigation.navigateTo('/');
  }, [exitLocalMode, setActiveChatId, navigation]);

  const prepareLogoutBackup = useCallback(async (): Promise<{ blob: Blob; filename: string }> => {
    if (!effectiveAuthUser?.uid) throw new Error('Sign in to create a backup.');
    // Session titles/updates are debounced; make sure they land before export.
    await flushPendingSessionUpdateRef.current();
    const { blob, filename } = await buildBackupArchive(effectiveAuthUser.uid);
    return { blob, filename };
  }, [effectiveAuthUser?.uid]);

  useAppTheme();

  const { updateConfig, dismissUpdate } = useAppUpdates();

  const execution = useChatExecution({
    authUser: effectiveAuthUser,
    isAuthReady,
    userProfile: effectiveProfile,
    activeChatId,
    setActiveChatId,
    activeSession,
    sessions,
    setSessions,
    persistSessionLocally,
    persistSessionBestEffort,
    flushPendingSessionUpdate,
    showToast,
    onSelectSession: (sessionId) => handleSelectChat(sessionId),
    currentNavView: navigation.currentView,
  });

  abortActiveGenerationRef.current = execution.handleStopGeneration;
  abortAllGenerationsRef.current = execution.handleStopAllGenerations;
  resetExecutionMessagesRef.current = execution.resetAllMessages;

  // Ask returning users to restore only when this account has no chats on this
  // device. Never interrupt a working account.
  useEffect(() => {
    if (!isAuthReady || !effectiveAuthUser) {
      restorePromptManualRef.current = false;
      setIsRestorePromptOpen(false);
      return;
    }
    if (effectiveAuthUser.isLocalOnly) return;
    if (restorePromptManualRef.current) return;
    if (restoreDismissedUid === effectiveAuthUser.uid) return;
    if (isRestorePromptDismissed(effectiveAuthUser.uid)) return;
    if (!sessionsInitialized || isFetchingSessions) return;
    if (sessions.length > 0) {
      setIsRestorePromptOpen(false);
      return;
    }
    setIsRestorePromptOpen(true);
  }, [
    isAuthReady,
    effectiveAuthUser,
    restoreDismissedUid,
    sessionsInitialized,
    isFetchingSessions,
    sessions.length,
  ]);

  const handleRestorePromptClose = useCallback(() => {
    restorePromptManualRef.current = false;
    setIsRestorePromptOpen(false);
    const uid = effectiveAuthUser?.uid;
    if (uid) {
      persistRestorePromptDismissal(uid);
      setRestoreDismissedUid(uid);
    }
  }, [effectiveAuthUser?.uid]);

  /** Settings → General can reopen the restore dialog at any time. */
  const handleOpenRestorePrompt = useCallback(() => {
    restorePromptManualRef.current = true;
    setIsRestorePromptOpen(true);
  }, []);

  // Stable callbacks for ChatInterface's memo: inline arrows here would be
  // fresh identities every AppContent render and defeat memo(ChatInterface),
  // re-rendering the whole chat subtree on unrelated state changes.
  /**
   * Starting a new chat swaps a whole conversation for an empty state. On
   * Chromium that swap is crossfaded through the View Transitions API, with
   * only the conversation canvas named so the sidebar, header and composer
   * stay perfectly still. Other engines keep the instant swap; reduced motion
   * gets an opacity-only fade (see index.css).
   */
  const chatTransitionRunningRef = useRef(false);
  const startNewChat = useCallback((workspaceId?: string) => {
    // The sidebar's folder rows arm the new chat with that workspace; a plain
    // New chat clears it. Handlers wired straight to onClick also land here, so
    // only a real id counts.
    useLocalFolderStore
      .getState()
      .setPendingWorkspace(typeof workspaceId === 'string' ? workspaceId : null);
    const doc = document as Document & {
      startViewTransition?: (update: () => void) => { finished: Promise<unknown> };
    };
    // The mobile drawer sits over the chat, so a frozen root snapshot would
    // stall its close animation. Let that path stay instant.
    const drawerCoveringChat =
      navigation.isSidebarOpen &&
      typeof window !== 'undefined' &&
      window.innerWidth < 1024;
    if (
      typeof doc.startViewTransition !== 'function' ||
      chatTransitionRunningRef.current ||
      drawerCoveringChat
    ) {
      handleSelectChat(null);
      return;
    }
    const root = document.documentElement;
    chatTransitionRunningRef.current = true;
    root.classList.add('chat-canvas-transition');
    const cleanup = () => {
      chatTransitionRunningRef.current = false;
      root.classList.remove('chat-canvas-transition');
    };
    try {
      const transition = doc.startViewTransition(() => {
        // The old snapshot is taken before this callback and the new one right
        // after it, so the state change has to be committed synchronously.
        flushSync(() => handleSelectChat(null));
      });
      void transition.finished.then(cleanup, cleanup);
    } catch {
      cleanup();
      handleSelectChat(null);
    }
  }, [handleSelectChat, navigation.isSidebarOpen]);

  const handleSidebarSelectChat = useCallback(
    (id: string | null) => {
      if (id) handleSelectChat(id);
      else startNewChat();
    },
    [handleSelectChat, startNewChat]
  );
  const handleNewChatInWorkspace = useCallback(
    (workspaceId: string) => startNewChat(workspaceId),
    [startNewChat]
  );
  const handleToggleSidebarFromChat = useCallback(
    () => navigation.setIsSidebarOpen((open) => !open),
    [navigation.setIsSidebarOpen]
  );
  // Sidebar props are identities too: App re-renders on every streamed token,
  // and inline arrows here re-rendered the whole session list each time.
  const handleCloseSidebar = useCallback(
    () => navigation.setIsSidebarOpen(false),
    [navigation.setIsSidebarOpen]
  );
  const handleSidebarNavigate = useCallback(
    (view: NavView) => navigation.navigateToView(view),
    [navigation.navigateToView]
  );
  const handleSidebarOpenSettings = useCallback(
    () => navigation.navigateToView('settings'),
    [navigation.navigateToView]
  );
  const handleSidebarLogin = useCallback(
    () => navigation.navigateTo('/login'),
    [navigation.navigateTo]
  );
  const handleSidebarLogout = useCallback(
    () => setIsLogoutModalOpen(true),
    [setIsLogoutModalOpen]
  );
  const handleDismissCompactionNotice = useCallback(
    () => execution.setCompactionNotice(null),
    [execution.setCompactionNotice]
  );

  // LRU of views that stay mounted (active first).
  const [mountedViews, setMountedViews] = useState<NavView[]>(() => [navigation.currentView]);
  useEffect(() => {
    setMountedViews((prev) => {
      if (prev[0] === navigation.currentView) return prev;
      const next = [navigation.currentView, ...prev.filter((v) => v !== navigation.currentView)];
      return next.length <= MOUNTED_VIEW_LIMIT ? next : next.slice(0, MOUNTED_VIEW_LIMIT);
    });
  }, [navigation.currentView]);
  const isViewMounted = useCallback((v: NavView) => mountedViews.includes(v), [mountedViews]);

  // ── Global PC keyboard shortcuts ──
  // Browser-safe chords + Gmail-style single keys (see useKeyboardShortcuts).
  // Composer focus and the model picker travel over DOM events because those
  // controls live inside ChatInterface / ChatInput.
  useKeyboardShortcuts({
    onNewChat: startNewChat,
    onToggleSidebar: () => navigation.setIsSidebarOpen((open) => !open),
    onOpenSettings: () => navigation.navigateToView('settings'),
    onFocusComposer: () =>
      window.dispatchEvent(new CustomEvent('aetheio-focus-composer')),
    onOpenModelSelector: () =>
      window.dispatchEvent(new CustomEvent('aetheio-open-model-selector')),
  });

  return (
    <AnimatePresence mode="wait">
        {!isAuthReady || !isSplashFinished ? (
          <motion.div
            key="loader"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="w-full h-screen"
          >
            <InitialLoadingScreen />
          </motion.div>
        ) : navigation.currentPath === '/privacy' ? (
          <motion.div
            key="privacy"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="w-full min-h-screen"
          >
            <PrivacyPage
              onBack={() => navigation.navigateTo(effectiveAuthUser ? '/chat' : '/')}
              onNavigate={(path) => navigation.navigateTo(path)}
            />
          </motion.div>
        ) : navigation.currentPath === '/terms' ? (
          <motion.div
            key="terms"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="w-full min-h-screen"
          >
            <TermsPage
              onBack={() => navigation.navigateTo(effectiveAuthUser ? '/chat' : '/')}
              onNavigate={(path) => navigation.navigateTo(path)}
            />
          </motion.div>
        ) : (
          <div
            key="main-app"
            className="flex h-screen h-[100dvh] w-full overflow-hidden bg-[var(--color-bg-primary)]"
          >
            {/* Component-level motion (popovers, message rows) inherits this ease. */}
            <MotionConfig transition={MOTION_TRANSITION} reducedMotion="user">
            <UpdateModal
              isOpen={updateConfig.isOpen}
              version={updateConfig.version}
              buildId={updateConfig.buildId}
              message={updateConfig.message}
              onClose={dismissUpdate}
            />
            <LogoutConfirmModal
              isOpen={isLogoutModalOpen}
              onClose={() => setIsLogoutModalOpen(false)}
              prepareBackup={prepareLogoutBackup}
              onLogout={performLogout}
            />
            <BackupRestorePrompt
              isOpen={isRestorePromptOpen}
              userId={effectiveAuthUser?.uid ?? ''}
              onClose={handleRestorePromptClose}
            />

            {/* A Sidebar crash must not blank the chat view — degrade to
                no-sidebar (the header's toggle still works after recovery). */}
            <ErrorBoundary name="Sidebar" fallback={null}>
            <Sidebar
              isOpen={navigation.isSidebarOpen}
              closeSidebar={handleCloseSidebar}
              chatSessions={sessions}
              activeChatId={activeChatId}
              onSelectChat={handleSidebarSelectChat}
              loading={isFetchingSessions}
              error={sessionError}
              onRenameChat={handleRenameChat}
              onDeleteChat={handleDeleteChat}
              onLoginClick={handleSidebarLogin}
              currentView={navigation.currentView}
              onNavigate={handleSidebarNavigate}
              userProfile={effectiveProfile}
              authUserEmail={effectiveAuthUser?.email}
              onOpenSettings={handleSidebarOpenSettings}
              onLogout={handleSidebarLogout}
              onLoadMore={handleLoadMoreSessions}
              hasMore={hasMoreSessions}
              isFetchingMore={isFetchingMoreSessions}
              onNewChatInWorkspace={handleNewChatInWorkspace}
              isLocalOnly={Boolean(effectiveAuthUser?.isLocalOnly)}
              onExitLocalMode={handleExitLocalMode}
            />
            </ErrorBoundary>

            <main className="flex-1 flex flex-col h-full min-w-0 relative">
              {navigation.isPending && (
                <div className="absolute top-0 left-0 right-0 h-1 z-[var(--z-max)] overflow-hidden bg-transparent pointer-events-none">
                  <div className="h-full w-full bg-gradient-to-r from-[var(--color-brand-primary)]/10 via-[var(--color-brand-primary)] to-[var(--color-brand-primary)]/10 animate-pulse relative">
                    <div
                      className="absolute top-0 left-0 bottom-0 bg-[var(--color-brand-primary)] shadow-[0_0_8px_var(--color-brand-primary)] animate-[shimmer_1.5s_infinite]"
                      style={{ width: '40%' }}
                    />
                  </div>
                </div>
              )}

              {/* View Containers — LRU-mounted; inactive views are unmounted (see ViewContainer) */}
              <ViewContainer
                isActive={navigation.currentView === 'chat'}
                mounted={isViewMounted('chat')}
              >
                <ErrorBoundary name="ChatInterface" resetKeys={[activeChatId]}>
                  <ChatInterface
                    messages={execution.displayedMessages}
                    isLoading={execution.isLoading}
                    isFetchingHistory={execution.isFetchingMessages}
                    onSendMessage={execution.handleSendMessage}
                    onRetry={execution.handleRetry}
                    onStopGeneration={execution.handleStopGeneration}
                    onEditMessage={execution.handleEditMessage}
                    userProfile={effectiveProfile}
                    onNewChat={startNewChat}
                    onToggleSidebar={handleToggleSidebarFromChat}
                    activeSession={activeSession}
                    activeChatId={activeChatId}
                    compactionNotice={execution.compactionNotice}
                    onDismissCompactionNotice={handleDismissCompactionNotice}
                    onCompactChat={execution.compactChatNow}
                    isCompacting={execution.isCompacting}
                  />
                </ErrorBoundary>
              </ViewContainer>

              <ErrorBoundary name="SettingsView" resetKeys={[navigation.isSettingsOpen]}>
                <Suspense fallback={null}>
                  <SettingsView
                    isOpen={navigation.isSettingsOpen}
                    onClose={() => navigation.setIsSettingsOpen(false)}
                    userProfile={effectiveProfile}
                    onUpdateProfile={handleUpdateProfile}
                    onPurgeAllData={handlePurgeAllDataAndStop}
                    onDeleteChatHistory={handleDeleteChatHistoryAndStop}
                    onRestoreBackup={handleOpenRestorePrompt}
                    initialTab={navigation.settingsInitialTab}
                    onMounted={() => navigation.setSettingsInitialTab(undefined)}
                  />
                </Suspense>
              </ErrorBoundary>
            </main>

            {/* Localized boundary: a crash in the key dialog must never blank
                the whole app — only its own subtree dies. */}
            <ErrorBoundary name="KeyQuickAddModal" fallback={null}>
              <KeyQuickAddModal />
            </ErrorBoundary>
            </MotionConfig>
          </div>
        )}
      </AnimatePresence>
  );
}

export default function App() {
  return (
    <ErrorBoundary name="RootApp" fullPage>
      <ToastProvider>
        <AppContent />
      </ToastProvider>
    </ErrorBoundary>
  );
}
