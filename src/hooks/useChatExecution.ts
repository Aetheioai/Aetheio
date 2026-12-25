import React, {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from 'react';
import type { AppAuthUser } from './useAppAuth';
import { dbService } from '../services/supabaseService';
import { useChatStore } from '../store/useChatStore';
import { usePermissionStore } from '../store/usePermissionStore';
import type { CompactionInfo } from '../services/contextCompaction';
import { estimatePayloadTokens } from '../utils/promptCompression';
import { publishContextUsage, seedContextUsage, useContextUsageStore } from '../store/useContextUsageStore';
import { clearTurnStatus } from '../store/useTurnStatusStore';
import { getConfiguredContextWindow } from '../store/useContextStore';
import { useSubAgentTraceStore } from '../store/useSubAgentTraceStore';
import { compactTauriAgent } from '../services/chat-engine/tauriAgent';
import {
  ChatMessage,
  ChatSession,
  Sender,
  UserProfile,
  type LiveSessionItem,
} from '../types';
import { showToastRef } from './chat/chatErrors';
import { useChatTurnRunner } from './chat/useChatTurnRunner';
import { trimPersistedToolCalls } from './chat/messageHelpers';
import { repairInterruptedMessages } from '../utils/interruptedTurn';

// Kept as exports from this module: tests and App.tsx import them here.
export { formatChatError } from './chat/chatErrors';
export {
  trimPersistedToolCalls,
  finalizeToolCalls,
  upsertToolCallItem,
  sanitizeToolCallsOnAbort,
} from './chat/messageHelpers';

interface UseChatExecutionOptions {
  authUser: AppAuthUser | null;
  isAuthReady: boolean;
  userProfile: UserProfile | null;
  activeChatId: string | null;
  setActiveChatId: (id: string | null) => void;
  activeSession: ChatSession | undefined;
  sessions: ChatSession[];
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  persistSessionLocally: (sessionId: string, data: Partial<ChatSession>) => void;
  persistSessionBestEffort: (sessionId: string, data: Partial<ChatSession>) => Promise<void>;
  flushPendingSessionUpdate: () => Promise<void>;
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning', action?: any) => void;
  onSelectSession?: (sessionId: string) => void;
  currentNavView?: string;
}

export function useChatExecution({
  authUser,
  isAuthReady,
  userProfile,
  activeChatId,
  setActiveChatId,
  activeSession,
  sessions,
  setSessions,
  persistSessionLocally,
  persistSessionBestEffort,
  showToast,
  onSelectSession,
  currentNavView,
}: UseChatExecutionOptions) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [optimisticMessages, setOptimisticMessages] = useState<ChatMessage[]>([]);
  const [failedOptimisticIds, setFailedOptimisticIds] = useState<Set<string>>(new Set());
  const [isFetchingMessages, setIsFetchingMessages] = useState(false);
  const [compactionNotice, setCompactionNotice] = useState<CompactionInfo | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  const compactingRef = useRef(false);

  const isLoading = useChatStore(
    useCallback((state) => Boolean(activeChatId && state.generatingSessionIds[activeChatId]), [activeChatId])
  );

  const generationControllersRef = useRef<Map<string, AbortController>>(new Map());
  const optimisticMessagesBySessionRef = useRef<Map<string, ChatMessage[]>>(new Map());
  const activeChatIdRef = useRef<string | null>(null);
  const messageBatchRef = useRef<{ message: ChatMessage; sessionId: string | null }[]>([]);
  const batchRafRef = useRef<number | null>(null);
  const onSelectSessionRef = useRef(onSelectSession);
  onSelectSessionRef.current = onSelectSession;
  const currentNavViewRef = useRef(currentNavView);
  currentNavViewRef.current = currentNavView;
  // Late-bound toast for formatChatError's network diagnosis (module scope).
  showToastRef.current = showToast;

  const [prevActiveChatId, setPrevActiveChatId] = useState<string | null>(activeChatId);
  if (activeChatId !== prevActiveChatId) {
    setPrevActiveChatId(activeChatId);
    const cachedDb = activeChatId ? dbService.getCachedMessages(activeChatId) : null;
    setMessages(cachedDb || []);
    const inFlight = activeChatId ? (optimisticMessagesBySessionRef.current.get(activeChatId) || []) : [];
    setOptimisticMessages(inFlight);
    setFailedOptimisticIds(new Set());
  }

  useEffect(() => {
    activeChatIdRef.current = activeChatId;
    if (batchRafRef.current !== null) {
      cancelAnimationFrame(batchRafRef.current);
      batchRafRef.current = null;
    }
    messageBatchRef.current = [];
  }, [activeChatId]);

  useEffect(() => {
    setCompactionNotice(null);
  }, [activeChatId]);

  useEffect(() => {
    if (!isAuthReady || !authUser || !activeChatId) {
      setIsFetchingMessages(false);
      return;
    }

    setIsFetchingMessages(true);
    const unsubscribe = dbService.subscribeToMessages(
      activeChatId,
      (fetchedMessages) => {
        // A row still flagged in-flight that no stream in this tab owns is the
        // remains of a turn whose tab went away (refresh, close, crash). Settle
        // it so the thought/tool traces and partial text stay on screen and the
        // bubble can offer a retry, instead of the turn rendering as blank.
        const isSessionGenerating = Boolean(
          activeChatId && useChatStore.getState().generatingSessionIds[activeChatId]
        );
        const { messages: settledMessages, repaired } = repairInterruptedMessages(fetchedMessages, {
          isGenerating: isSessionGenerating,
        });
        setMessages(settledMessages);
        // A reopened chat has no turn reporting usage yet, so estimate the
        // fill from the stored transcript instead of leaving the meter blank.
        if (settledMessages.length > 0 && !isSessionGenerating) {
          seedContextUsage(activeChatId, {
            usedTokens: estimatePayloadTokens(settledMessages),
            windowTokens: getConfiguredContextWindow(),
            mode: 'agent',
          });
        }
        // Persist the settled version once, so the next load starts clean and
        // no other reader sees a spinner that can never resolve.
        for (const message of repaired) {
          void dbService.saveMessage(activeChatId, trimPersistedToolCalls(message));
        }
        const fetchedIds = new Set(settledMessages.map((m) => m.id));
        setOptimisticMessages((current) => {
          const remaining = current.filter((m) => {
            if (isSessionGenerating && m.isLoading) return true;
            return !fetchedIds.has(m.id);
          });
          if (activeChatIdRef.current) {
            if (remaining.length > 0) {
              optimisticMessagesBySessionRef.current.set(activeChatIdRef.current, remaining);
            } else {
              optimisticMessagesBySessionRef.current.delete(activeChatIdRef.current);
            }
          }
          return remaining;
        });
        setIsFetchingMessages(false);
      },
      () => {
        setIsFetchingMessages(false);
      }
    );
    return () => unsubscribe();
  }, [isAuthReady, authUser, activeChatId]);

  const displayedMessages = useMemo(() => {
    if (optimisticMessages.length === 0 && failedOptimisticIds.size === 0) return messages;
    if (messages.length === 0) {
      return optimisticMessages.filter((o) => !failedOptimisticIds.has(o.id));
    }

    const messageMap = new Map<string, ChatMessage>();
    for (const m of messages) {
      messageMap.set(m.id, m);
    }
    for (const o of optimisticMessages) {
      if (!failedOptimisticIds.has(o.id)) {
        messageMap.set(o.id, o);
      } else {
        messageMap.delete(o.id);
      }
    }

    const merged = Array.from(messageMap.values());
    return merged.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  }, [messages, optimisticMessages, failedOptimisticIds]);

  // Callbacks read the timeline through this ref so they do not depend on
  // `displayedMessages`. Depending on it made handleRetry a new function on
  // every streamed token, which re-rendered every message row in the list.
  const displayedMessagesRef = useRef<ChatMessage[]>([]);
  useEffect(() => {
    displayedMessagesRef.current = displayedMessages;
  }, [displayedMessages]);

  const flushMessageBatch = useCallback(() => {
    batchRafRef.current = null;
    const batch = messageBatchRef.current;
    if (batch.length === 0) return;
    messageBatchRef.current = [];

    setOptimisticMessages((current) => {
      const currentSession = activeChatIdRef.current;
      const indexById = new Map<string, number>();
      for (let k = 0; k < current.length; k++) {
        indexById.set(current[k].id, k);
      }
      const next = current.slice();
      let needsSort = false;
      for (const { message, sessionId } of batch) {
        if (sessionId !== currentSession) continue;
        const idx = indexById.get(message.id);
        if (idx !== undefined) {
          next[idx] = message;
        } else {
          indexById.set(message.id, next.length);
          if (next.length > 0 && message.timestamp < next[next.length - 1].timestamp) {
            needsSort = true;
          }
          next.push(message);
        }
      }
      return needsSort ? next.sort((a, b) => a.timestamp - b.timestamp) : next;
    });
  }, []);

  const scheduleBatchFlush = useCallback(() => {
    if (batchRafRef.current === null) {
      batchRafRef.current = requestAnimationFrame(flushMessageBatch);
    }
  }, [flushMessageBatch]);

  const upsertOptimisticMessage = useCallback(
    (message: ChatMessage, sessionId: string | null, immediate = false) => {
      if (!sessionId) return;

      const currentList = optimisticMessagesBySessionRef.current.get(sessionId) || [];
      const idx = currentList.findIndex((m) => m.id === message.id);
      let nextList: ChatMessage[];
      if (idx >= 0) {
        nextList = currentList.slice();
        nextList[idx] = message;
      } else {
        nextList = [...currentList, message];
      }
      optimisticMessagesBySessionRef.current.set(sessionId, nextList);

      if (sessionId === activeChatIdRef.current) {
        messageBatchRef.current.push({ message, sessionId });
        if (immediate) {
          if (batchRafRef.current !== null) {
            cancelAnimationFrame(batchRafRef.current);
            batchRafRef.current = null;
          }
          flushMessageBatch();
        } else {
          scheduleBatchFlush();
        }
      }
    },
    [flushMessageBatch, scheduleBatchFlush]
  );

  const persistMessageBestEffort = useCallback(
    async (sessionId: string, message: ChatMessage, opts?: { quiet?: boolean }) => {
      try {
        await dbService.saveMessage(sessionId, trimPersistedToolCalls(message));
      } catch (error) {
        console.error('Failed to persist message:', message.id, error);
        // Streaming checkpoints are written every couple of seconds. A failed
        // one is not worth a toast, and it must never land in
        // failedOptimisticIds — that set hides the optimistic copy, which would
        // yank the answer off screen mid-stream over a single missed write.
        if (opts?.quiet) return;
        setFailedOptimisticIds((prev) => {
          if (prev.has(message.id)) return prev;
          showToast('Failed to save message. Some data may not persist.', 'error');
          return new Set(prev).add(message.id);
        });
      }
    },
    [showToast]
  );

  /**
   * Saves the one message that carries a Live voice session.
   *
   * Live does not run through the model loop, so its transcript is written
   * straight into the chat it started in. The caller reuses the same message
   * id on every exchange, so a session stays a single row instead of leaving
   * voice turns, pictures and delegated work scattered through the timeline.
   */
  const saveLiveSession = useCallback(
    async (
      sessionId: string | null,
      message: ChatMessage,
      options?: { activate?: boolean; onCreated?: (id: string) => void }
    ): Promise<string | null> => {
      if (!authUser) {
        showToast('Please login.', 'error');
        return null;
      }

      let target = sessionId;
      if (!target) {
        const id = crypto.randomUUID();
        const nowIso = new Date().toISOString();
        const firstTurn = message.liveSession?.items.find(
          (item): item is Extract<LiveSessionItem, { kind: 'turn' }> =>
            item.kind === 'turn' && item.user.trim().length > 0
        );
        const newSession: ChatSession = {
          id,
          userId: authUser.uid,
          title: (firstTurn?.user || 'Live conversation').slice(0, 30),
          createdAt: nowIso,
          updatedAt: nowIso,
          lastMessageAt: nowIso,
          hasAetheioModel: true,
        };
        // Reported before the first await: a second exchange saved while this
        // insert is in flight would otherwise still see no chat id and create
        // a duplicate chat — and the chat-switch watcher would end Live.
        options?.onCreated?.(id);
        await dbService.createSession(newSession).catch((error) => {
          console.warn('Failed to create live session:', id, error);
        });
        setSessions((current) => [newSession, ...current.filter((session) => session.id !== id)]);
        if (options?.activate !== false) {
          setActiveChatId(id);
          activeChatIdRef.current = id;
        }
        target = id;
      }

      upsertOptimisticMessage(message, target, true);
      await persistMessageBestEffort(target, message, { quiet: true });
      void dbService.touchSession(target);
      return target;
    },
    [
      authUser,
      setSessions,
      setActiveChatId,
      upsertOptimisticMessage,
      persistMessageBestEffort,
      showToast,
    ]
  );

  // The block rides at the tail of the request, after history (see
  // geminiService), so the real date cannot break the cached prefix. Using the
  // chat's creation time here made a week-old chat claim "Today's date is"
  // its first day. The parameters stay for the callers that pass them.
  const buildSystemContext = useCallback(
    (_metadata?: unknown, _isFirstMessage = false, _sessionCreatedAt?: string) => {
      const now = new Date();
      const todayFormatted = now.toLocaleDateString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });
      const year = now.getFullYear();
      const isoDate = `${year}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      return `[SYSTEM TIME]\nToday's date is: ${todayFormatted} (${isoDate}, current year: ${year}). Your training knowledge predates today — for anything "latest", "current", or changeable, search using this date/year rather than guessing from memory.`;
    },
    []
  );

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const {
    handleSendMessage,
    handleRetry,
    resumeQueuedMessage,
    cancelQueuedSends,
    hasPendingQueuedSend,
  } = useChatTurnRunner({
    activeChatId,
    activeChatIdRef,
    activeSession,
    authUser,
    userProfile,
    sessions,
    sessionsRef,
    messages,
    setMessages,
    displayedMessagesRef,
    setOptimisticMessages,
    setActiveChatId,
    setSessions,
    persistSessionLocally,
    persistSessionBestEffort,
    showToast,
    generationControllersRef,
    optimisticMessagesBySessionRef,
    onSelectSessionRef,
    currentNavViewRef,
    upsertOptimisticMessage,
    persistMessageBestEffort,
    buildSystemContext,
  });

  /**
   * Stop ends the visible "Thinking" state immediately, not when the provider
   * stream unwinds — an in-flight request can hang until the 120s transport
   * timeout before the abort surfaces as an error, and the user must not stare
   * at a counting clock through all of it. The runner's own abort path still
   * reconciles afterwards: it rewrites the partial content with isLoading
   * false, or drops the empty placeholder entirely.
   */
  const finalizeInFlightMessages = useCallback((sessionId: string) => {
    const settle = (m: ChatMessage) =>
      m.sender === Sender.AI && m.isLoading ? { ...m, isLoading: false } : m;
    if (sessionId === activeChatIdRef.current) {
      setOptimisticMessages((current) =>
        current.some((m) => m.sender === Sender.AI && m.isLoading)
          ? current.map(settle)
          : current
      );
    }
    const buffered = optimisticMessagesBySessionRef.current.get(sessionId);
    if (buffered?.some((m) => m.sender === Sender.AI && m.isLoading)) {
      optimisticMessagesBySessionRef.current.set(sessionId, buffered.map(settle));
    }
    clearTurnStatus(sessionId);
  }, []);

  const handleStopGeneration = useCallback((sessionId?: string) => {
    // Callers must hand over a session id, not the click event: a truthy
    // event object is no key in the controller map, so it used to fall into
    // the stop-ALL branch and kill background chats on every Stop.
    const targetId =
      typeof sessionId === 'string' && sessionId ? sessionId : activeChatIdRef.current;
    if (targetId && generationControllersRef.current.has(targetId)) {
      const controller = generationControllersRef.current.get(targetId);
      generationControllersRef.current.delete(targetId);
      if (controller) {
        controller.abort();
      }
      usePermissionStore.getState().clearSessionRequests(targetId);
      useChatStore.getState().setSessionGenerating(targetId, false);
      useSubAgentTraceStore.getState().settleSession(targetId, 'cancelled');
      finalizeInFlightMessages(targetId);
      cancelQueuedSends(targetId);
      // Stopping ends the turn, so the next queued message starts now.
      resumeQueuedMessage(targetId);
    } else if (targetId) {
      // If a queued message was already dequeued and waiting to fire (e.g.
      // stop/delete during the drain window), cancel it so it cannot run.
      cancelQueuedSends(targetId);
    } else {
      // Only a stop with no target at all falls back to stopping everything;
      // a named chat that merely has no live controller must not touch the
      // background chats.
      cancelQueuedSends();
      const entries = Array.from(generationControllersRef.current.entries());
      generationControllersRef.current.clear();
      for (const [id, controller] of entries) {
        controller.abort();
        usePermissionStore.getState().clearSessionRequests(id);
        useChatStore.getState().setSessionGenerating(id, false);
        useChatStore.getState().clearQueuedMessages(id);
        useSubAgentTraceStore.getState().settleSession(id, 'cancelled');
        finalizeInFlightMessages(id);
      }
      useChatStore.getState().clearAllGeneratingSessions();
      useChatStore.setState({ queuedMessages: {} });
    }
  }, [finalizeInFlightMessages, resumeQueuedMessage, cancelQueuedSends]);

  const handleStopAllGenerations = useCallback(() => {
    cancelQueuedSends();
    for (const [id, controller] of generationControllersRef.current.entries()) {
      controller.abort();
      usePermissionStore.getState().clearSessionRequests(id);
      useChatStore.getState().clearQueuedMessages(id);
      useSubAgentTraceStore.getState().settleSession(id, 'cancelled');
      finalizeInFlightMessages(id);
    }
    generationControllersRef.current.clear();
    useChatStore.getState().clearAllGeneratingSessions();
    useChatStore.setState({ queuedMessages: {} });
  }, [finalizeInFlightMessages, cancelQueuedSends]);

  const handleEditMessage = useCallback(
    async (id: string, newText: string) => {
      if (!authUser || !activeChatId) return;

      // Work from the merged timeline the user is looking at, not the persisted
      // list: a reply that has just streamed in may still be optimistic only,
      // and scanning the wrong list found no reply to regenerate.
      const timelineNow = displayedMessagesRef.current.length > 0 ? displayedMessagesRef.current : messages;
      const index = timelineNow.findIndex((m) => m.id === id);
      if (index === -1) return;

      const message = timelineNow[index];
      if (message.text === newText) return;

      const updatedMessage = { ...message, text: newText };

      upsertOptimisticMessage(updatedMessage, activeChatId);
      await persistMessageBestEffort(activeChatId, updatedMessage);

      if (message.sender === Sender.USER) {
        let nextAiMessageId: string | undefined;
        for (let k = index + 1; k < timelineNow.length; k++) {
          if (timelineNow[k].sender === Sender.AI) {
            nextAiMessageId = timelineNow[k].id;
            break;
          }
        }
        // The edited text has to travel WITH the retry: nothing has re-rendered
        // yet, so retrying from state regenerated the reply for the OLD wording
        // and the edit looked like it did nothing.
        const editedTimeline = timelineNow.map((m) => (m.id === id ? updatedMessage : m));
        if (nextAiMessageId) {
          void handleRetry(nextAiMessageId, editedTimeline);
        } else {
          // Nothing to regenerate (the last turn never answered). Retrying with
          // no id would target an older reply and delete this message with it,
          // so resend the edited message as a fresh turn instead.
          void handleSendMessage(updatedMessage, activeChatId);
        }
      }
    },
    [
      authUser,
      activeChatId,
      messages,
      upsertOptimisticMessage,
      persistMessageBestEffort,
      handleRetry,
      handleSendMessage,
    ]
  );

  const handleDeleteMessage = useCallback(
    async (id: string) => {
      if (!authUser || !activeChatId) return;

      const prevMessages = messages;
      const remaining = messages.filter((m) => m.id !== id);
      setMessages(remaining);
      // An optimistic copy of the same id is overlaid back onto the timeline,
      // so the delete would otherwise leave the message on screen.
      setOptimisticMessages((current) => current.filter((m) => m.id !== id));
      const buffered = optimisticMessagesBySessionRef.current.get(activeChatId);
      if (buffered) {
        const left = buffered.filter((m) => m.id !== id);
        if (left.length > 0) optimisticMessagesBySessionRef.current.set(activeChatId, left);
        else optimisticMessagesBySessionRef.current.delete(activeChatId);
      }
      try {
        await dbService.deleteMessage(activeChatId, id);
      } catch (error) {
        console.error('Failed to delete message:', id, error);
        setMessages(prevMessages);
        showToast('Failed to delete message. Please try again.', 'error');
      }
    },
    [authUser, activeChatId, messages, showToast]
  );

  /**
   * Manual compaction ("Compact chat now" in the + menu). Forces a summarizer
   * pass over whatever overflow exists right now, bypassing the batch/cooldown
   * hysteresis, and surfaces the result via the compaction notice + toast.
   */
  const compactChatNow = useCallback(async () => {
    if (!authUser || !activeChatId) return;
    if (compactingRef.current || isCompacting) return;
    const targetChatId = activeChatId;
    if (
      useChatStore.getState().generatingSessionIds[targetChatId] ||
      generationControllersRef.current.has(targetChatId) ||
      hasPendingQueuedSend(targetChatId)
    ) {
      showToast('Stop the current reply before compacting.', 'warning');
      return;
    }
    compactingRef.current = true;
    let claimedGenerating = false;
    try {
      const timeline =
        displayedMessagesRef.current.length > 0
          ? displayedMessagesRef.current
          : await dbService.getMessages(targetChatId);
      if (timeline.length === 0) {
        showToast('Nothing to compact yet — start chatting first.', 'info');
        return;
      }
      // Re-check after awaiting history: a turn may have started meanwhile.
      if (
        useChatStore.getState().generatingSessionIds[targetChatId] ||
        generationControllersRef.current.has(targetChatId) ||
        hasPendingQueuedSend(targetChatId)
      ) {
        showToast('Stop the current reply before compacting.', 'warning');
        return;
      }
      // Hold the session busy so new sends queue instead of racing compaction.
      useChatStore.getState().setSessionGenerating(targetChatId, true);
      claimedGenerating = true;
      setIsCompacting(true);
      publishContextUsage(targetChatId, { compacting: true, mode: 'agent' });
      const { compacted } = await compactTauriAgent(targetChatId);
      if (compacted) {
        // Pi does not expose the post-compaction projection here; drop the
        // stale fill so the meter reads "Compacted" rather than an old %,
        // and the next turn reports the real size.
        publishContextUsage(targetChatId, { compacting: false, compactedAt: Date.now(), usedTokens: 0 });
      } else {
        publishContextUsage(targetChatId, { compacting: false });
      }
      showToast(
        compacted
          ? 'Chat compacted — older turns folded into a summary.'
          : 'Chat already fits — nothing to compact.',
        compacted ? 'success' : 'info'
      );
    } catch {
      showToast('Compaction failed. Please try again.', 'error');
    } finally {
      compactingRef.current = false;
      setIsCompacting(false);
      if (claimedGenerating && !generationControllersRef.current.has(targetChatId)) {
        useChatStore.getState().setSessionGenerating(targetChatId, false);
        if (sessionsRef.current.some((s) => s.id === targetChatId)) {
          resumeQueuedMessage(targetChatId);
        }
      }
      // Only release when the usage entry still exists so a deleted chat is not
      // recreated in useContextUsageStore after compaction settles.
      if (useContextUsageStore.getState().sessions[targetChatId]?.compacting) {
        publishContextUsage(targetChatId, { compacting: false });
      }
    }
  }, [authUser, activeChatId, isCompacting, showToast, hasPendingQueuedSend, resumeQueuedMessage]);

  const resetAllMessages = useCallback(() => {
    setMessages([]);
    setOptimisticMessages([]);
    setFailedOptimisticIds(new Set());
    if (batchRafRef.current !== null) {
      cancelAnimationFrame(batchRafRef.current);
      batchRafRef.current = null;
    }
    messageBatchRef.current = [];
  }, []);

  return {
    messages,
    displayedMessages,
    optimisticMessages,
    isFetchingMessages,
    isLoading,
    compactionNotice,
    setCompactionNotice,
    isCompacting,
    compactChatNow,
    generationControllersRef,
    handleSendMessage,
    handleRetry,
    handleStopGeneration,
    handleStopAllGenerations,
    handleEditMessage,
    handleDeleteMessage,
    resetAllMessages,
    saveLiveSession,
  };
}
