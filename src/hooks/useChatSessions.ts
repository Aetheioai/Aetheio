import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { dbService } from '../services/supabaseService';
import type { AppAuthUser } from './useAppAuth';
import { localFileService } from '../services/localFileService';
import { storageManager } from '../services/storageManager';
import { deleteWorkspace } from '../services/workspace/workspaceService';
import { deleteTauriAgent, deleteAllTauriAgents } from '../services/chat-engine/tauriAgent';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useOverviewTabsStore } from '../store/useOverviewTabsStore';
import { useSubAgentTraceStore } from '../store/useSubAgentTraceStore';
import { useSessionDiffStore } from '../store/useSessionDiffStore';
import { useContextUsageStore } from '../store/useContextUsageStore';
import { useTurnStatusStore } from '../store/useTurnStatusStore';
import { clearTurnContextCache, clearAllTurnContextCaches } from './chat/turnContext';
import { ChatSession } from '../types';
import { useChatStore } from '../store/useChatStore';
import { useByokStore } from '../store/useByokStore';
import { useLocalFolderStore } from '../services/native/localFolders';
import { isProviderReady } from '../store/byokSelectors';
import type { AnyProviderId } from '../config/byokProviders';

/** The composer toggles a chat owns, read from the live store. */
function composerToggles() {
  const chat = useChatStore.getState();
  const byok = useByokStore.getState();
  return {
    webSearchOn: chat.webSearchOn === true,
    byokProvider: byok.activeProvider,
    byokModel: byok.selectedModelByProvider[byok.activeProvider] ?? '',
  };
}

interface UseChatSessionsOptions {
  authUser: AppAuthUser | null;
  isAuthReady: boolean;
  navigateToView: (view: any, pushToHistory?: boolean) => void;
  setIsSidebarOpen: (open: boolean) => void;
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning', action?: any) => void;
  onAbortGeneration?: (sessionId?: string) => void;
  onResetMessages?: () => void;
}

export function useChatSessions({
  authUser,
  isAuthReady,
  navigateToView,
  setIsSidebarOpen,
  showToast,
  onAbortGeneration,
  onResetMessages,
}: UseChatSessionsOptions) {
  const [activeChatId, setActiveChatId] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      const parts = window.location.pathname.replace(/^\//, '').split('/');
      if (parts[0] === 'chat' && parts[1]) {
        return parts[1];
      }
    }
    return null;
  });
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const [isFetchingSessions, setIsFetchingSessions] = useState(true);
  const [hasMoreSessions, setHasMoreSessions] = useState(true);
  const hasMoreSessionsRef = useRef(true);
  const [isFetchingMoreSessions, setIsFetchingMoreSessions] = useState(false);
  const isFetchingMoreRef = useRef(false);
  const lastSessionDocRef = useRef<any>(null);
  const paginatedSessionIdsRef = useRef<Set<string>>(new Set());
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionsInitialized, setSessionsInitialized] = useState(false);

  const sessionsUnsubRef = useRef<(() => void) | null>(null);

  const sessionUpdateTimeoutRef = useRef<any>(null);
  const pendingSessionDataRef = useRef<{ id: string; data: Partial<ChatSession> } | null>(null);
  const pendingDeleteTimersRef = useRef<Map<ReturnType<typeof setTimeout>, () => Promise<void>>>(new Map());

  useEffect(() => {
    return () => {
      if (sessionUpdateTimeoutRef.current) {
        clearTimeout(sessionUpdateTimeoutRef.current);
        sessionUpdateTimeoutRef.current = null;
      }
      if (pendingSessionDataRef.current) {
        const { id, data } = pendingSessionDataRef.current;
        pendingSessionDataRef.current = null;
        void dbService.updateSession(id, data).catch((error) => {
          console.error('Failed to flush session update on cleanup:', id, error);
        });
      }
      for (const [timer, runDelete] of pendingDeleteTimersRef.current.entries()) {
        clearTimeout(timer);
        void runDelete().catch((error) => {
          console.error('Failed to execute pending delete on cleanup:', error);
        });
      }
      pendingDeleteTimersRef.current.clear();
    };
  }, [authUser?.uid]);

  const flushPendingSessionUpdate = useCallback(async () => {
    if (sessionUpdateTimeoutRef.current) {
      clearTimeout(sessionUpdateTimeoutRef.current);
      sessionUpdateTimeoutRef.current = null;
    }

    if (pendingSessionDataRef.current) {
      const { id, data } = pendingSessionDataRef.current;
      pendingSessionDataRef.current = null;
      try {
        await dbService.updateSession(id, data);
      } catch (error) {
        console.error('Failed to flush session update:', id, error);
      }
    }
  }, []);

  const persistSessionLocally = useCallback((sessionId: string, data: Partial<ChatSession>) => {
    setSessions((current) =>
      current.map((session) => (session.id === sessionId ? { ...session, ...data } : session))
    );
  }, []);

  const persistSessionBestEffort = useCallback(
    async (sessionId: string, data: Partial<ChatSession>) => {
      if (data.title) {
        await flushPendingSessionUpdate();
        try {
          await dbService.updateSession(sessionId, data);
        } catch (error) {
          console.error('Failed to persist session title:', sessionId, error);
        }
        return;
      }

      if (pendingSessionDataRef.current && pendingSessionDataRef.current.id === sessionId) {
        pendingSessionDataRef.current.data = {
          ...pendingSessionDataRef.current.data,
          ...data,
        };
      } else {
        await flushPendingSessionUpdate();
        pendingSessionDataRef.current = { id: sessionId, data };
      }

      if (sessionUpdateTimeoutRef.current) {
        clearTimeout(sessionUpdateTimeoutRef.current);
      }

      sessionUpdateTimeoutRef.current = setTimeout(() => {
        void flushPendingSessionUpdate();
      }, 10000);
    },
    [flushPendingSessionUpdate]
  );

  // Subscribe to sessions — per-account state is reset on every auth change
  // so one account's chats never leak into another's list (or linger while
  // the next account loads) across logout / account switch.
  useEffect(() => {
    paginatedSessionIdsRef.current = new Set();
    lastSessionDocRef.current = null;
    if (!isAuthReady || !authUser) {
      setSessions([]);
      setSessionsInitialized(false);
      setSessionError(null);
      setHasMoreSessions(true);
      hasMoreSessionsRef.current = true;
      setIsFetchingSessions(false);
      return;
    }

    const cached = dbService.getCachedSessions(authUser.uid);
    if (cached.length > 0) {
      setSessions(cached);
      setIsFetchingSessions(false);
      setSessionsInitialized(true);
    } else {
      setIsFetchingSessions(true);
    }

    sessionsUnsubRef.current = dbService.subscribeToSessions(
      authUser.uid,
      (fetchedSessions, lastDoc) => {
        lastSessionDocRef.current = lastDoc;
        setHasMoreSessions(lastDoc !== null);
        hasMoreSessionsRef.current = lastDoc !== null;
        setSessions((prev) => {
          const prevById = new Map(prev.map((p) => [p.id, p]));
          const paginated = paginatedSessionIdsRef.current;
          const merged = new Map<string, ChatSession>();
          for (const s of prev) {
            if (paginated.has(s.id)) {
              merged.set(s.id, s);
            }
          }
          for (const s of fetchedSessions) {
            const prevSession = prevById.get(s.id);
            merged.set(s.id, { ...prevSession, ...s });
          }
          return Array.from(merged.values()).sort(
            (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
          );
        });
        setSessionError(null);
        setIsFetchingSessions(false);
        setSessionsInitialized(true);
      },
      (error) => {
        setSessionError(error?.message || 'Failed to load chats');
        const cachedSessions = dbService.getCachedSessions(authUser.uid);
        if (cachedSessions.length > 0) {
          setSessions(cachedSessions);
        }
        setIsFetchingSessions(false);
        setSessionsInitialized(true);
      }
    );

    return () => {
      if (sessionsUnsubRef.current) {
        sessionsUnsubRef.current();
        sessionsUnsubRef.current = null;
      }
    };
  }, [isAuthReady, authUser]);

  // A restored archive (or the legacy JSON import) writes sessions straight to
  // IndexedDB. Re-read them so the sidebar reflects the restore immediately
  // instead of waiting for the next launch.
  useEffect(() => {
    if (!isAuthReady || !authUser) return;
    const refreshFromLocal = () => {
      void dbService
        .getLocalSessions(authUser.uid)
        .then((restored) => {
          paginatedSessionIdsRef.current = new Set();
          lastSessionDocRef.current = null;
          setSessions(
            [...restored].sort(
              (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
            )
          );
          setSessionError(null);
          setHasMoreSessions(false);
          hasMoreSessionsRef.current = false;
          setIsFetchingSessions(false);
          setSessionsInitialized(true);
        })
        .catch(() => {});
    };
    window.addEventListener('aetheio-chats-updated', refreshFromLocal);
    return () => window.removeEventListener('aetheio-chats-updated', refreshFromLocal);
  }, [isAuthReady, authUser]);

  const handleLoadMoreSessions = useCallback(async () => {
    if (
      !authUser ||
      isFetchingMoreRef.current ||
      !hasMoreSessionsRef.current ||
      !lastSessionDocRef.current
    )
      return;
    isFetchingMoreRef.current = true;
    setIsFetchingMoreSessions(true);
    try {
      const result = await dbService.fetchMoreSessions(authUser.uid, lastSessionDocRef.current, 10);
      if (result.sessions.length > 0) {
        const active = result.sessions;
        setSessions((prev) => {
          const existingIds = new Set(prev.map((s) => s.id));
          const newSessions = active.filter((s) => !existingIds.has(s.id));
          for (const s of newSessions) {
            paginatedSessionIdsRef.current.add(s.id);
          }
          return [...prev, ...newSessions].sort(
            (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
          );
        });
        lastSessionDocRef.current = result.lastDoc;
      }
      setHasMoreSessions(result.lastDoc !== null);
      hasMoreSessionsRef.current = result.lastDoc !== null;
    } catch {
    } finally {
      isFetchingMoreRef.current = false;
      setIsFetchingMoreSessions(false);
    }
  }, [authUser]);

  const sessionCacheTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!sessionsInitialized || !authUser) return;
    if (sessionCacheTimerRef.current) clearTimeout(sessionCacheTimerRef.current);
    sessionCacheTimerRef.current = setTimeout(() => {
      sessionCacheTimerRef.current = null;
      dbService.saveSessionsCache(authUser.uid, sessions);
    }, 1000);
    return () => {
      if (sessionCacheTimerRef.current) clearTimeout(sessionCacheTimerRef.current);
    };
  }, [sessions, sessionsInitialized, authUser]);

  useEffect(() => {
    const handleUnloadAndFlush = () => {
      void flushPendingSessionUpdate();
      if (sessionCacheTimerRef.current) {
        clearTimeout(sessionCacheTimerRef.current);
        sessionCacheTimerRef.current = null;
        const uid = authUser?.uid;
        const latest = sessionsRef.current;
        if (uid && latest.length > 0) {
          dbService.saveSessionsCache(uid, latest);
        }
      }
    };

    window.addEventListener('beforeunload', handleUnloadAndFlush);
    window.addEventListener('pagehide', handleUnloadAndFlush);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleUnloadAndFlush();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('beforeunload', handleUnloadAndFlush);
      window.removeEventListener('pagehide', handleUnloadAndFlush);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [authUser, flushPendingSessionUpdate]);

  const activeChatIdRef = useRef<string | null>(activeChatId);
  useEffect(() => {
    activeChatIdRef.current = activeChatId;
  }, [activeChatId]);

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeChatId),
    [sessions, activeChatId]
  );

  /**
   * Puts the composer back into the state this chat was saved with: web
   * search, Agent mode and its context window, and the model it last ran.
   *
   * These are per-chat contracts — a chat that was running Agent mode with a
   * 128k window must reopen that way, and a chat on GPT must not inherit the
   * model picked in a different chat. Restoring used to happen only on a
   * sidebar click; a refresh restored the active chat id straight from storage
   * and left the global toggles at their defaults, which silently switched
   * Agent mode off.
   */
  const applySessionToggles = useCallback((session: ChatSession) => {
    const chat = useChatStore.getState();
    chat.setWebSearchOn(session.webSearchOn === true);
    // A provider that is no longer configured cannot serve the chat, so the
    // saved model is left alone rather than pinned to a dead route. It stays on
    // the session and restores once the key is added back.
    const savedProvider = session.byokProvider as AnyProviderId | undefined;
    if (savedProvider && session.byokModel && isProviderReady(savedProvider)) {
      const byok = useByokStore.getState();
      byok.setActiveProvider(savedProvider);
      byok.setSelectedModelForProvider(savedProvider, session.byokModel);
    }
  }, []);

  // Restore the toggles whenever the ACTIVE CHAT changes, however it changed:
  // sidebar click, browser back, or a reload that restored the id from storage.
  // Keyed on the id so an in-session toggle is never overwritten by a later
  // sessions update (the send path writes agentMode back to the session).
  const togglesSyncedForRef = useRef<string | null>(null);
  /*
   * The composer state as it stood when this chat became active. The persisted
   * session is applied only if nothing changed since: sessions load
   * asynchronously after a reload, and a toggle the user flips in that window
   * must win over the stale saved value.
   */
  const togglesBaselineRef = useRef<{ id: string; toggles: ReturnType<typeof composerToggles> } | null>(
    null
  );
  useEffect(() => {
    if (!activeChatId) {
      togglesSyncedForRef.current = null;
      togglesBaselineRef.current = null;
      return;
    }
    if (togglesSyncedForRef.current === activeChatId) return;
    if (togglesBaselineRef.current?.id !== activeChatId) {
      togglesBaselineRef.current = { id: activeChatId, toggles: composerToggles() };
    }
    // Sessions load asynchronously after a reload; wait until this one exists.
    const session = sessions.find((entry) => entry.id === activeChatId);
    if (!session) return;
    togglesSyncedForRef.current = activeChatId;
    const baseline = togglesBaselineRef.current?.toggles;
    const current = composerToggles();
    // The BYOK vault decrypts asynchronously, so an empty baseline model means
    // "not loaded yet", not a pick the user made — comparing it would block
    // restoring the chat's model on a fresh page load.
    const byokChanged =
      baseline !== undefined &&
      Boolean(baseline.byokModel) &&
      (baseline.byokProvider !== current.byokProvider ||
        baseline.byokModel !== current.byokModel);
    const userChanged =
      baseline !== undefined &&
      (baseline.webSearchOn !== current.webSearchOn || byokChanged);
    if (userChanged) return;
    applySessionToggles(session);
  }, [activeChatId, sessions, applySessionToggles]);

  const handleSelectChat = useCallback(
    (
      id: string | null,
      options?: { inPlace?: boolean }
    ) => {
      const inPlace = options?.inPlace === true;
      // Opening an existing chat abandons a folder picked for an unsent one.
      if (id) useLocalFolderStore.getState().setPendingWorkspace(null);
      if (id && id === activeChatIdRef.current) {
        if (!inPlace) {
          navigateToView('chat');
          if (window.innerWidth < 1024) setIsSidebarOpen(false);
        }
        return;
      }
      void flushPendingSessionUpdate();
      if (onResetMessages) {
        onResetMessages();
      }
      setActiveChatId(id);
      if (!inPlace) {
        navigateToView('chat');
        if (window.innerWidth < 1024) setIsSidebarOpen(false);
      }

      if (id && authUser) {
        const session = sessionsRef.current.find((s) => s.id === id);
        if (session) {
          togglesSyncedForRef.current = id;
          applySessionToggles(session);
          void dbService.resurrectSession(session);
        }
      } else if (!id) {
        // New (unsaved) chat: search resets to off.
        useChatStore.getState().setWebSearchOn(false);
        useChatStore.getState().resetToDefaultModel();
      }
    },
    [navigateToView, flushPendingSessionUpdate, onResetMessages, setIsSidebarOpen, authUser, applySessionToggles]
  );

  const handleNewChat = useCallback(() => {
    // Forced web search is off by default in new chats — pinning it on is a
    // per-chat decision made from the plus menu, never a carried-over state.
    // Search itself stays available either way.
    useChatStore.getState().setWebSearchOn(false);
    useChatStore.getState().resetToDefaultModel();
    if (activeChatIdRef.current === null) {
      navigateToView('chat');
      if (window.innerWidth < 1024) setIsSidebarOpen(false);
      return null;
    }
    void flushPendingSessionUpdate();
    if (onResetMessages) {
      onResetMessages();
    }
    setActiveChatId(null);
    navigateToView('chat');
    if (window.innerWidth < 1024) setIsSidebarOpen(false);
    return null;
  }, [navigateToView, flushPendingSessionUpdate, onResetMessages, setIsSidebarOpen]);

  const handleDeleteChat = useCallback(
    async (id: string) => {
      if (!authUser) return;
      const deletedSession = sessionsRef.current.find((s) => s.id === id);
      if (!deletedSession) return;

      // Clear first: Stop dequeues the pending message and schedules a send,
      // which would write a turn into a chat that is being deleted.
      useChatStore.getState().clearQueuedMessages(id);

      if (onAbortGeneration) {
        onAbortGeneration(id);
      }

      if (activeChatId === id) {
        if (onResetMessages) {
          onResetMessages();
        }
        setActiveChatId(null);
        useChatStore.getState().setWebSearchOn(false);
        useChatStore.getState().resetToDefaultModel();
      }
      setSessions((prev) => prev.filter((s) => s.id !== id));
      clearTurnContextCache(id);
      useContextUsageStore.getState().clear(id);
      useOverviewTabsStore.getState().resetSession(id);
      useSubAgentTraceStore.getState().clearSession(id);

      let confirmed = false;
      const runDelete = async () => {
        if (confirmed) return;
        try {
          await dbService.deleteSession(id);
        } catch (error) {
          console.error('Failed to delete session:', id, error);
          showToast('Failed to delete chat from database.', 'error');
        }
        // Clean up local agent transcript and workspace even if remote delete failed.
        await deleteTauriAgent(id).catch((error) => {
          console.warn('[pi-agent] failed to delete chat transcript:', id, error);
        });
        try {
          await deleteWorkspace(id);
        } catch (error) {
          console.warn('[workspace] failed to delete chat workspace:', id, error);
        }
        useWorkspaceStore.getState().handleSessionDeleted(id);
        await useLocalFolderStore.getState().detach(id).catch((error) => {
          console.warn('[native] failed to unlink folder:', error);
        });
      };
      const timer = setTimeout(() => {
        pendingDeleteTimersRef.current.delete(timer);
        void runDelete();
      }, 5000);

      pendingDeleteTimersRef.current.set(timer, runDelete);

      showToast('Chat deleted.', 'success', {
        label: 'Undo',
        onClick: () => {
          confirmed = true;
          clearTimeout(timer);
          pendingDeleteTimersRef.current.delete(timer);
          setSessions((prev) => {
            if (prev.some((s) => s.id === id)) return prev;
            return [...prev, deletedSession].sort(
              (a, b) =>
                new Date(b.updatedAt || b.createdAt).getTime() -
                new Date(a.updatedAt || a.createdAt).getTime()
            );
          });
        },
      });
    },
    [authUser, activeChatId, showToast, onAbortGeneration, onResetMessages]
  );

  const handleRenameChat = useCallback(
    async (id: string, newTitle: string) => {
      if (!authUser) return;
      try {
        await dbService.updateSession(id, { title: newTitle });
        persistSessionLocally(id, { title: newTitle });
        showToast('Name changed.', 'success');
      } catch (error) {
        showToast('Failed.', 'error');
      }
    },
    [authUser, persistSessionLocally, showToast]
  );

  const abortAndClearAllSessions = useCallback((extraIds?: Iterable<string>) => {
    const chatState = useChatStore.getState();
    const ids = new Set<string>([
      ...sessionsRef.current.map((session) => session.id),
      ...Object.keys(chatState.queuedMessages),
      ...Object.keys(chatState.generatingSessionIds),
    ]);
    if (extraIds) {
      for (const id of extraIds) {
        if (id) ids.add(id);
      }
    }
    for (const id of ids) {
      chatState.clearQueuedMessages(id);
      onAbortGeneration?.(id);
    }
    useChatStore.setState({ queuedMessages: {} });
  }, [onAbortGeneration]);

  const handleDeleteChatHistory = useCallback(async () => {
    if (!authUser) return;
    const targetUid = authUser.uid;

    abortAndClearAllSessions();
    const idSet = new Set(sessionsRef.current.map((session) => session.id));
    try {
      const localSessions = await dbService.getLocalSessions(targetUid).catch(() => []);
      for (const s of localSessions) {
        if (s?.id) idSet.add(s.id);
      }
      const deletedIds = Array.from(idSet);
      abortAndClearAllSessions(deletedIds);
      await dbService.deleteAllSessions(targetUid);
      // Each chat has its own native agent transcript; drop them with the chats.
      await deleteAllTauriAgents(deletedIds);
      await Promise.all(
        deletedIds.map(async (id) => {
          await deleteWorkspace(id).catch((error) => {
            console.warn('[workspace] failed to delete chat workspace:', id, error);
          });
          useWorkspaceStore.getState().handleSessionDeleted(id);
          useOverviewTabsStore.getState().resetSession(id);
          useSubAgentTraceStore.getState().clearSession(id);
          await useLocalFolderStore.getState().detach(id).catch((error) => {
            console.warn('[native] failed to unlink folder:', error);
          });
          useContextUsageStore.getState().clear(id);
          useTurnStatusStore.getState().clear(id);
        })
      );
      useSubAgentTraceStore.getState().clearAll();
      // Free the attachment bytes too — sessions/messages are gone, so every
      // offloaded file for them is now an orphan. The orphan-aware prune keeps
      // files still referenced by other accounts' chats on shared devices.
      await storageManager.pruneOrphanedFiles();
      setSessions([]);
      dbService.clearSessionsCache(targetUid);
      if (onResetMessages) {
        onResetMessages();
      }
      setActiveChatId(null);
      clearAllTurnContextCaches();
      useSessionDiffStore.getState().clearAll();
      showToast('All chat history deleted.', 'success');
    } catch (error) {
      console.error('[Storage] Failed to complete chat history deletion:', error);
      showToast('Failed to delete chat history.', 'error');
    }
  }, [authUser, showToast, abortAndClearAllSessions, onResetMessages]);

  const handlePurgeAllData = useCallback(async () => {
    if (!authUser) return;
    const targetUid = authUser.uid;
    abortAndClearAllSessions();
    try {
      const idSet = new Set(sessionsRef.current.map((session) => session.id));
      const localSessions = await dbService.getLocalSessions(targetUid).catch(() => []);
      for (const s of localSessions) {
        if (s?.id) idSet.add(s.id);
      }
      const deletedIds = Array.from(idSet);
      abortAndClearAllSessions(deletedIds);
      await dbService.deleteAllSessions(targetUid);
      await deleteAllTauriAgents(deletedIds);
      await Promise.all(
        deletedIds.map(async (id) => {
          await deleteWorkspace(id).catch((error) => {
            console.warn('[workspace] failed to delete chat workspace:', id, error);
          });
          useWorkspaceStore.getState().handleSessionDeleted(id);
          useOverviewTabsStore.getState().resetSession(id);
          useSubAgentTraceStore.getState().clearSession(id);
          await useLocalFolderStore.getState().detach(id).catch((error) => {
            console.warn('[native] failed to unlink folder:', error);
          });
          useContextUsageStore.getState().clear(id);
          useTurnStatusStore.getState().clear(id);
        })
      );
      useSubAgentTraceStore.getState().clearAll();
      const fileService = localFileService as typeof localFileService & {
        clearUserFiles?: (uid: string) => Promise<void>;
      };
      if (typeof fileService.clearUserFiles === 'function') {
        await fileService.clearUserFiles(targetUid);
      } else {
        await localFileService.clearAllFiles(new Set());
      }
      clearAllTurnContextCaches();
      useSessionDiffStore.getState().clearAll();
      setSessions([]);
      dbService.clearSessionsCache(targetUid);
      if (onResetMessages) {
        onResetMessages();
      }
      setActiveChatId(null);
      showToast('All conversations permanently deleted.', 'success');
    } catch (error) {
      console.error('[Storage] Failed to complete data purge:', error);
      showToast('Failed to complete data purge.', 'error');
    }
  }, [authUser, showToast, abortAndClearAllSessions, onResetMessages]);

  return {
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
    handleNewChat,
    handleDeleteChat,
    handleRenameChat,
    handleDeleteChatHistory,
    handlePurgeAllData,
  };
}
