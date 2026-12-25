import React, { useCallback } from 'react';
import type { AppAuthUser } from '../useAppAuth';
import { dbService } from '../../services/supabaseService';
import { extractAndStripSourcesList } from '../../services/streamParser';
import { useChatStore } from '../../store/useChatStore';
import { getActiveByok } from '../../store/useByokStore';
import { getByokForProvider } from '../../store/byokSelectors';
import { extractThinkingFromText, stripDuplicateReasoning } from '../../utils/thinkingParser';
import { stripToolCallsFromText, stripWebSearchResultBlocks } from '../../utils/stripToolCalls';
import { getConfiguredContextWindow } from '../../store/useContextStore';
import { publishContextUsage } from '../../store/useContextUsageStore';
import { publishTurnStatus, clearTurnStatus } from '../../store/useTurnStatusStore';
import { getStreamThrottleFactor } from '../../utils/devicePerformance';
import {
  appendTurnText,
  beginTurnToolStep,
  confirmTurnPassAnswer,
  createTurnTextState,
  finalizeTurnText,
  resolveLiveTurnFields,
} from '../../utils/turnText';
import { noteStreamingStarted, noteStreamingEnded } from '../../utils/fpsGovernor';
import { notifyGenerationComplete, requestNotificationPermission } from '../../utils/notifications';
import {
  ChatMessage,
  ChatSession,
  Sender,
  UserProfile,
} from '../../types';
import type { AnyProviderId } from '../../config/byokProviders';
import { buildTurnPromptSuffix } from '../../services/systemInstructions';
import { useLocalFolderStore } from '../../services/native/localFolders';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useSubAgentTraceStore } from '../../store/useSubAgentTraceStore';
import { isWorkspaceToolName } from '../../services/workspace/types';
import { recoverEmptyReply } from '../../services/agent/replyPolicy';
import { runAgentTurn } from '../../services/chat-engine/runTurn';
import { formatChatError } from './chatErrors';
import {
  finalizeSubAgentRuns,
  finalizeToolCalls,
  upsertSubAgentRun,
  upsertToolCallItem,
  sanitizeToolCallsOnAbort,
} from './messageHelpers';
import { buildTurnSystemContext, type TurnSystemContext } from './turnContext';

const MOBILE_UA_RE = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i;

function localDayKey(timestamp: number): string {
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/**
 * Emits the date block on turn 1, when the local calendar day changes, when
 * web search is forced, or every 6 user turns so long/compacted chats never
 * lose today's year. Rides only in the new user turn so the cached prefix
 * stays untouched.
 */
function shouldEmitSystemDate(priorMessages: readonly ChatMessage[], forceRefresh = false): boolean {
  if (forceRefresh) return true;
  let userCount = 0;
  let lastUserTimestamp = 0;
  for (let i = priorMessages.length - 1; i >= 0; i -= 1) {
    const msg = priorMessages[i];
    if (msg.sender === Sender.USER) {
      userCount += 1;
      if (!lastUserTimestamp && msg.timestamp) lastUserTimestamp = msg.timestamp;
    }
  }
  if (userCount === 0 || !lastUserTimestamp) return true;
  if (localDayKey(lastUserTimestamp) !== localDayKey(Date.now())) return true;
  return userCount % 6 === 0;
}

interface ChatTurnRunnerContext {
  activeChatId: string | null;
  activeChatIdRef: React.MutableRefObject<string | null>;
  activeSession: ChatSession | undefined;
  authUser: AppAuthUser | null;
  userProfile: UserProfile | null;
  sessions: ChatSession[];
  sessionsRef: React.MutableRefObject<ChatSession[]>;
  messages: ChatMessage[];
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  displayedMessagesRef: React.MutableRefObject<ChatMessage[]>;
  setOptimisticMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  setActiveChatId: (id: string | null) => void;
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  persistSessionLocally: (sessionId: string, data: Partial<ChatSession>) => void;
  persistSessionBestEffort: (sessionId: string, data: Partial<ChatSession>) => Promise<void>;
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning', action?: any) => void;
  generationControllersRef: React.MutableRefObject<Map<string, AbortController>>;
  optimisticMessagesBySessionRef: React.MutableRefObject<Map<string, ChatMessage[]>>;
  onSelectSessionRef: React.MutableRefObject<((sessionId: string) => void) | undefined>;
  currentNavViewRef: React.MutableRefObject<string | undefined>;
  upsertOptimisticMessage: (message: ChatMessage, sessionId: string | null, immediate?: boolean) => void;
  persistMessageBestEffort: (
    sessionId: string,
    message: ChatMessage,
    opts?: { quiet?: boolean }
  ) => Promise<void>;
  buildSystemContext: (
    metadata?: unknown,
    isFirstMessage?: boolean,
    sessionCreatedAt?: string
  ) => string;
}

export function useChatTurnRunner(ctx: ChatTurnRunnerContext) {
  // Lets the turn's own finally start the next queued message without the
  // callback referring to itself before it is defined.
  const queuedSendRef = React.useRef<((message: ChatMessage, sessionId: string) => void) | null>(null);
  const queuedTimersRef = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // Sessions whose next queued message is already dequeued and about to send.
  // A new send in that window must join the queue tail instead of starting a
  // turn ahead of it.
  const pendingQueuedSessionsRef = React.useRef<Set<string>>(new Set());
  // Tracks a newly created session id before React commits activeChatId so a
  // rapid second send queues into it instead of creating a duplicate chat.
  const pendingNewChatIdRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    return () => {
      for (const timer of queuedTimersRef.current.values()) {
        clearTimeout(timer);
      }
      queuedTimersRef.current.clear();
      pendingQueuedSessionsRef.current.clear();
    };
  }, []);

  // Hands the next queued message to the runner after a turn settles. Dequeues
  // synchronously so a fast second send can never pick the same entry twice.
  const resumeQueuedMessage = useCallback((sessionId: string) => {
    if (pendingQueuedSessionsRef.current.has(sessionId)) return;
    const nextQueued = useChatStore.getState().dequeueQueuedMessage(sessionId);
    if (!nextQueued) return;
    pendingQueuedSessionsRef.current.add(sessionId);
    const timer = setTimeout(() => {
      queuedTimersRef.current.delete(sessionId);
      pendingQueuedSessionsRef.current.delete(sessionId);
      queuedSendRef.current?.(nextQueued, sessionId);
    }, 0);
    queuedTimersRef.current.set(sessionId, timer);
  }, []);

  const cancelQueuedSends = useCallback((sessionId?: string) => {
    if (sessionId) {
      const timer = queuedTimersRef.current.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        queuedTimersRef.current.delete(sessionId);
      }
      pendingQueuedSessionsRef.current.delete(sessionId);
      return;
    }
    for (const timer of queuedTimersRef.current.values()) {
      clearTimeout(timer);
    }
    queuedTimersRef.current.clear();
    pendingQueuedSessionsRef.current.clear();
  }, []);
  const {
    activeChatId,
    activeChatIdRef,
    activeSession,
    authUser,
    userProfile,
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
  } = ctx;

  React.useEffect(() => {
    if (activeChatId && pendingNewChatIdRef.current === activeChatId) {
      pendingNewChatIdRef.current = null;
    }
  }, [activeChatId]);

  /**
   * Runs one prepared streaming model turn (shared by send and retry).
   */
  const executeTurn = useCallback(
    async (params: {
      sessionId: string;
      controller: AbortController;
      /** Assistant placeholder; mutated in place during streaming. */
      placeholder: ChatMessage;
      /**
       * The full, uncompacted chat timeline. Tool outputs are not part of
       * `history`, so they are read from here and carried into the system
       * prompt — otherwise later turns re-read every skill and file. This
       * must be the full timeline (not the compacted window): after
       * compaction, the turns that produced loaded skills/files are no
       * longer in the model history, but their carry-over must survive.
       */
      loadedContextMessages?: ChatMessage[];
      /** The turn's user message — source of attachments + enabled tools. */
      userMessage: ChatMessage;
      modelId?: string;
      target?: { provider: AnyProviderId; model: string };
      quiet?: boolean;
      thinkingStartTime: number;
      systemTimeContext: string;
      /**
       * Precomputed prompt context from the send path. Passing it guarantees
       * the measured 90%-trigger overhead and the request use the same bytes.
       */
      systemContext?: TurnSystemContext;
      /** Project chat: selects the project persona and exposes project files. */
      projectId?: string | null;
      /** Retry: Pi rebuilds its model context from the handoff before this message. */
      retry?: boolean;
      /**
       * Retry: the answer this placeholder replaces. The placeholder reuses its
       * id, so an abort with no output must restore it instead of deleting it.
       */
      restoreOnEmptyAbort?: ChatMessage;
      /** Resolved lazily so background-completion toasts see fresh titles. */
      getSessionTitle: () => string;
    }) => {
      const {
        sessionId,
        controller,
        placeholder,
        loadedContextMessages,
        userMessage,
        modelId,
        target,
        quiet,
        thinkingStartTime,
        systemTimeContext,
        systemContext,
        projectId,
        retry,
        restoreOnEmptyAbort,
        getSessionTitle,
      } = params;

      // Attribute the reply to the model that actually ran it. Auto resolves a
      // tier per turn, so the picker's current selection is not the answer.
      placeholder.model = modelId || getActiveByok()?.model || placeholder.model;

      // Only the text still open when the stream ends is the reply; prose
      // written before a tool round is process commentary (see turnText.ts).
      const turnText = createTurnTextState();
      let fullThought = '';
      // Short mid-turn prose stays in `liveNote` (inside ThoughtProcess) until
      // confirmed as the final answer or long enough to be the reply body,
      // preventing narration from leaking into the chat bubble and vanishing.
      const liveFields = () => {
        const tools = placeholder.toolCalls ?? [];
        const anyToolRunning = tools.some((t) => !t.status || t.status === 'executing');
        return resolveLiveTurnFields(turnText, {
          hasThought: fullThought.trim().length > 0,
          hasTools: tools.length > 0,
          anyToolRunning,
        });
      };
      let usageData: {
        promptTokens?: number;
        completionTokens?: number;
        cachedTokens?: number;
        exactCost?: number;
        cached?: boolean;
      } | null = null;

      const isMobileClient =
        typeof window !== 'undefined' &&
        (MOBILE_UA_RE.test(navigator.userAgent) || window.innerWidth < 768);
      const deviceThrottleFactor = getStreamThrottleFactor();
      let lastUIUpdate = 0;

      const getUiThrottleMs = (len: number) => {
        const base =
          len < 400
            ? isMobileClient
              ? 60
              : 24
            : len < 1500
            ? isMobileClient
              ? 70
              : 50
            : len < 4000
            ? isMobileClient
              ? 100
              : 90
            : isMobileClient
            ? 130
            : 120;
        return Math.round(base * deviceThrottleFactor);
      };

      const usageWindow = getConfiguredContextWindow();
      const publishUsedContext = (usedTokens: number) => {
        if (!sessionId || !Number.isFinite(usedTokens) || usedTokens <= 0) return;
        publishContextUsage(sessionId, {
          usedTokens,
          windowTokens: usageWindow,
          mode: 'agent',
        });
      };

      const resolvedSystemContext =
        systemContext ??
        (await buildTurnSystemContext({
          userProfile,
          userMessage,
          sessionId,
          projectId: projectId ?? null,
          systemTimeContext,
          loadedContextMessages: loadedContextMessages ?? [],
        }));
      const {
        extraSystemInstruction,
        projectContext,
        carriedContext,
        userName,
        talkingStyle,
        language,
      } = resolvedSystemContext;

      let pendingTrailingTimer: ReturnType<typeof setTimeout> | null = null;

      /**
       * Crash-safe checkpoint. The streaming message only ever existed in the
       * optimistic buffer (memory), so a refresh mid-turn lost the whole
       * answer and left the turn looking empty. Writing the partial message —
       * still flagged in-flight — every couple of seconds is what lets the
       * next load recover the traces instead of a blank bubble. The final
       * message overwrites this same row, so a normal turn is unaffected.
       */
      const CHECKPOINT_MIN_INTERVAL_MS = 3000;
      let lastCheckpointAt = 0;
      /**
       * Checkpoints are written in order, and every terminal write waits for
       * the queue. Without that ordering a slow checkpoint can land after the
       * final message and overwrite a finished answer with a half-streamed
       * snapshot that still claims to be in flight.
       */
      let checkpointChain: Promise<void> = Promise.resolve();
      const checkpointStream = (force = false) => {
        if (!sessionId) return;
        const at = Date.now();
        if (!force && at - lastCheckpointAt < CHECKPOINT_MIN_INTERVAL_MS) return;
        lastCheckpointAt = at;
        const snapshot: ChatMessage = {
          ...placeholder,
          text: turnText.segment,
          liveNote: undefined,
          thought: fullThought || undefined,
          roundNotes: turnText.notes.length > 0 ? [...turnText.notes] : undefined,
          thinkingStartTime,
          thinkingEndTime: placeholder.thinkingEndTime,
          isLoading: true,
          streamCheckpointAt: at,
        };
        const target = sessionId;
        checkpointChain = checkpointChain
          .then(() => persistMessageBestEffort(target, snapshot, { quiet: true }))
          .catch(() => {});
      };
      const flushCheckpoints = () => checkpointChain;

      const clearTrailingTimer = () => {
        if (pendingTrailingTimer) {
          clearTimeout(pendingTrailingTimer);
          pendingTrailingTimer = null;
        }
      };

      const buildOptimisticSnapshot = (resolved = liveFields()): ChatMessage => ({
        ...placeholder,
        ...resolved,
        thought: fullThought,
        roundNotes: turnText.notes.length > 0 ? [...turnText.notes] : undefined,
        thinkingStartTime,
        thinkingEndTime: placeholder.thinkingEndTime,
      });

      const flushPendingUpdate = () => {
        clearTrailingTimer();
        lastUIUpdate = Date.now();
        upsertOptimisticMessage(buildOptimisticSnapshot(), sessionId);
        checkpointStream();
      };

      const scheduleThrottledUpdate = (chunkTime: number, len: number, resolved = liveFields()) => {
        const throttleMs = getUiThrottleMs(len);
        if (chunkTime - lastUIUpdate > throttleMs) {
          clearTrailingTimer();
          lastUIUpdate = chunkTime;
          upsertOptimisticMessage(buildOptimisticSnapshot(resolved), sessionId);
        } else if (!pendingTrailingTimer) {
          const remaining = Math.max(10, throttleMs - (chunkTime - lastUIUpdate));
          pendingTrailingTimer = setTimeout(flushPendingUpdate, remaining);
        }
      };

      /** Nothing streamed: drop the placeholder everywhere, including a
       * background session's in-flight buffer, so the pre-existing messages
       * show through instead of an empty shell. The checkpoint row goes with
       * it — otherwise the next load would recover a turn that produced
       * nothing at all. */
      const dropEmptyPlaceholder = () => {
        setOptimisticMessages((current) => current.filter((m) => m.id !== placeholder.id));
        const buffered = optimisticMessagesBySessionRef.current.get(sessionId);
        if (buffered) {
          const remaining = buffered.filter((m) => m.id !== placeholder.id);
          if (remaining.length > 0) optimisticMessagesBySessionRef.current.set(sessionId, remaining);
          else optimisticMessagesBySessionRef.current.delete(sessionId);
        }
        if (sessionId) void dbService.deleteMessage(sessionId, placeholder.id);
      };

      const persistAbortedPartial = async () => {
        const cleanedTools = finalizeToolCalls(sanitizeToolCallsOnAbort(placeholder.toolCalls));
        const cleanedSubAgents = finalizeSubAgentRuns(placeholder.subAgents, 'cancelled');
        const activeController = generationControllersRef.current.get(sessionId);
        // Only settle the session's live trace store if no newer turn owns it.
        if (!activeController || activeController === controller) {
          useSubAgentTraceStore.getState().settleSession(sessionId, 'cancelled');
        }
        const abortText = placeholder.text || placeholder.liveNote || '';
        if (
          (abortText ||
            placeholder.thought ||
            (cleanedTools && cleanedTools.length > 0) ||
            (cleanedSubAgents && cleanedSubAgents.length > 0)) &&
          sessionId
        ) {
          const partialMessage = {
            ...placeholder,
            text: stripToolCallsFromText(abortText),
            liveNote: undefined,
            thought: placeholder.thought ? stripToolCallsFromText(placeholder.thought) : undefined,
            toolCalls: cleanedTools,
            subAgents: cleanedSubAgents,
            isLoading: false,
            streamCheckpointAt: Date.now(),
          };
          upsertOptimisticMessage(partialMessage, sessionId);
          await flushCheckpoints();
          await persistMessageBestEffort(sessionId, partialMessage);
        } else if (restoreOnEmptyAbort) {
          // The retry placeholder wears the previous answer's id, so dropping it
          // would delete an answer the user still has. Put the original back.
          const restored = {
            ...restoreOnEmptyAbort,
            isLoading: false,
            streamCheckpointAt: Date.now(),
          };
          upsertOptimisticMessage(restored, sessionId);
          await flushCheckpoints();
          await persistMessageBestEffort(sessionId, restored);
        } else {
          dropEmptyPlaceholder();
        }
      };

      try {
        // The indicator's first honest label: from here until output arrives the
        // turn is waiting on the model (or, before this line, on context prep).
        publishTurnStatus(sessionId, 'waiting', target?.model || modelId || getActiveByok()?.model || undefined);
        if ((import.meta as any).env?.DEV) {
          console.log(
            `%c[LATENCY]%c turn prepared in ${Math.max(0, Date.now() - thinkingStartTime)}ms — dispatching request`,
            'color:#22c55e;font-weight:bold', 'color:#9ca3af'
          );
        }
        const routedByok = target
          ? getByokForProvider(target.provider, target.model)
          : undefined;
        const stream: AsyncGenerator<any, void, unknown> = runAgentTurn({
          sessionId,
          userMessage,
          historyMessages: loadedContextMessages ?? [],
          instructions: extraSystemInstruction,
          carriedContext,
          projectContext,
          projectId,
          signal: controller.signal,
          ...(routedByok ? { route: routedByok } : {}),
          retry,
          userName,
          talkingStyle,
          language,
        });
        for await (const chunk of stream) {
          const chunkTime = Date.now();
          if (chunk.type === 'rollback') {
            const textLength = chunk.textLength ?? 0;
            const thoughtLength = chunk.thoughtLength ?? 0;
            const noteTextLength = Math.max(0, textLength - turnText.segment.length);
            const noteThoughtLength = Math.max(0, thoughtLength - (fullThought.length - turnText.thoughtAssigned));
            const lastNote = turnText.notes.at(-1);
            if (lastNote && (noteTextLength || noteThoughtLength)) {
              const note = { ...lastNote };
              note.text = note.text.slice(0, Math.max(0, note.text.length - noteTextLength));
              if (note.thought) note.thought = note.thought.slice(0, Math.max(0, note.thought.length - noteThoughtLength));
              turnText.notes = [...turnText.notes.slice(0, -1), ...(note.text || note.thought ? [note] : [])];
            }
            turnText.segment = turnText.segment.slice(0, Math.max(0, turnText.segment.length - textLength));
            fullThought = fullThought.slice(0, Math.max(0, fullThought.length - thoughtLength));
            turnText.thoughtAssigned = Math.min(turnText.thoughtAssigned, fullThought.length);
            placeholder.roundNotes = turnText.notes.length ? [...turnText.notes] : undefined;
            Object.assign(placeholder, liveFields());
            placeholder.thought = fullThought;
            placeholder.thinkingEndTime = undefined;
            flushPendingUpdate();
          } else if (chunk.type === 'thought') {
            publishTurnStatus(sessionId, 'streaming');
            fullThought += chunk.content;
            placeholder.thought = fullThought;
            scheduleThrottledUpdate(chunkTime, fullThought.length);
          } else if (chunk.type === 'text') {
            publishTurnStatus(sessionId, 'streaming');
            appendTurnText(turnText, chunk.content);
            const resolved = liveFields();
            if (!placeholder.thinkingEndTime && fullThought && resolved.text) {
              placeholder.thinkingEndTime = Date.now();
            }
            Object.assign(placeholder, resolved);
            scheduleThrottledUpdate(chunkTime, turnText.segment.length, resolved);
          } else if (chunk.type === 'tool_pending') {
            publishTurnStatus(sessionId, 'streaming');
            clearTrailingTimer();
            const nextStep = (chunk as any).step || (placeholder.toolCalls?.length ?? 0) + 1;
            const moved = beginTurnToolStep(turnText, nextStep, fullThought);
            if (turnText.notes.length > 0) {
              placeholder.roundNotes = [...turnText.notes];
            }
            const resolved = liveFields();
            Object.assign(placeholder, resolved);
            if (moved) {
              lastUIUpdate = chunkTime;
              upsertOptimisticMessage(buildOptimisticSnapshot(resolved), sessionId);
            }
          } else if (chunk.type === 'pass_end') {
            if (!(chunk as any).hasToolCalls && turnText.segment.trim()) {
              confirmTurnPassAnswer(turnText);
              const resolved = liveFields();
              if (!placeholder.thinkingEndTime && fullThought && resolved.text) {
                placeholder.thinkingEndTime = Date.now();
              }
              Object.assign(placeholder, resolved);
              clearTrailingTimer();
              lastUIUpdate = chunkTime;
              upsertOptimisticMessage(buildOptimisticSnapshot(resolved), sessionId);
            }
          } else if (chunk.type === 'sources') {
            try {
              if (chunk.content) placeholder.sources = JSON.parse(chunk.content);
            } catch {}
          } else if (chunk.type === 'sub_agent') {
            publishTurnStatus(sessionId, 'streaming');
            clearTrailingTimer();
            const batchId = chunk.batchId ?? 'default';
            const id = chunk.id ?? 'agent-1';
            const status =
              chunk.status === 'completed' || chunk.status === 'failed' || chunk.status === 'cancelled'
                ? chunk.status
                : 'running';
            const kind = chunk.kind === 'general' ? 'general' : 'explorer';
            const priorAgent = placeholder.subAgents?.find(
              (a) => a.batchId === batchId && a.id === id
            );
            placeholder.subAgents = upsertSubAgentRun(
              placeholder.subAgents,
              {
                batchId,
                id,
                kind,
                label: chunk.label ?? priorAgent?.label ?? '',
                task: chunk.task ?? priorAgent?.task ?? '',
                status,
                activity: chunk.activity,
                report: chunk.report,
                error: chunk.error,
                steps: typeof chunk.steps === 'number' ? chunk.steps : (priorAgent?.steps ?? 0),
                toolCalls: typeof chunk.toolCalls === 'number' ? chunk.toolCalls : (priorAgent?.toolCalls ?? 0),
                batchTotal: typeof chunk.batchTotal === 'number' ? chunk.batchTotal : (priorAgent?.batchTotal ?? 1),
              },
              chunkTime
            );
            const updatedAgent = placeholder.subAgents.find(
              (a) => a.batchId === batchId && a.id === id
            );
            if (updatedAgent) {
              useSubAgentTraceStore.getState().setMeta(
                sessionId,
                updatedAgent,
                chunk.provider || chunk.model || chunk.reasoning
                  ? {
                      provider: chunk.provider,
                      model: chunk.model,
                      openRouterTag: chunk.openRouterTag,
                      reasoning: chunk.reasoning,
                    }
                  : undefined
              );
            }
            lastUIUpdate = chunkTime;
            upsertOptimisticMessage(buildOptimisticSnapshot(), sessionId);
            if (!priorAgent || priorAgent.status !== status) {
              checkpointStream(true);
            }
          } else if (chunk.type === 'sub_agent_event' && chunk.event) {
            publishTurnStatus(sessionId, 'streaming');
            clearTrailingTimer();
            useSubAgentTraceStore
              .getState()
              .applyEvent(
                sessionId,
                chunk.batchId ?? 'default',
                chunk.id ?? 'agent-1',
                chunk.event,
                chunkTime
              );
          } else if (chunk.type === 'tool') {
            publishTurnStatus(sessionId, 'streaming');
            clearTrailingTimer();
            const priorTools = placeholder.toolCalls ?? [];
            const toolStep = (chunk as any).step || priorTools.length + 1;
            // The first call of a round closes the narration that led into it:
            // that prose is commentary, not the reply the user asked for. The
            // reasoning streamed so far is filed under the same round.
            if (beginTurnToolStep(turnText, toolStep, fullThought)) {
              // The round's note owns that narration now; the body lets go of it.
              Object.assign(placeholder, liveFields());
            }
            if (turnText.notes.length > 0) {
              placeholder.roundNotes = [...turnText.notes];
            }
            // A row is upserted wholesale (no merge), so the completion event
            // has to carry the start stamp the executing event recorded.
            const now = Date.now();
            const priorTool = priorTools.find((t) =>
              (chunk as any).id ? t.id === (chunk as any).id : t.step === toolStep && t.name === (chunk.name ?? 'unknown')
            );
            const startedAt =
              !(chunk as any).status || (chunk as any).status === 'executing'
                ? now
                : priorTool?.startedAt;
            const endedAt =
              (chunk as any).status && (chunk as any).status !== 'executing' ? now : priorTool?.endedAt;
            const toolItem = {
              id: (chunk as any).id,
              name: chunk.name ?? 'unknown',
              args: (chunk as any).args,
              output: (chunk as any).output,
              status: (chunk as any).status || 'completed',
              step: toolStep,
              ...(startedAt !== undefined ? { startedAt } : {}),
              ...(endedAt !== undefined ? { endedAt } : {}),
            };
            placeholder.toolCalls = upsertToolCallItem(priorTools, toolItem);

            const chunkFiles = (chunk as any).files;
            if (Array.isArray(chunkFiles) && chunkFiles.length > 0) {
              const existingFiles = placeholder.agentFiles || [];
              placeholder.agentFiles = [
                ...existingFiles,
                ...chunkFiles.filter(
                  (f: any) =>
                    !existingFiles.some(
                      (x) =>
                        x.name === f.name &&
                        (x.workspace?.path ?? '') === (f.workspace?.path ?? '')
                    )
                ),
              ];
            }
            // Workspace writes and preview requests update the file panel as
            // the model works, without a separate polling loop.
            if (isWorkspaceToolName(toolItem.name)) {
              useWorkspaceStore.getState().handleToolActivity(
                sessionId,
                toolItem.name,
                toolItem.status,
                toolItem.args
              );
            }
            upsertOptimisticMessage(buildOptimisticSnapshot(), sessionId);
            // A tool row is the most valuable thing to survive a reload, and
            // tool events are naturally rare — write through every time.
            checkpointStream(true);
          } else if (chunk.type === 'usage') {
            usageData = chunk;
            // Provider-reported prompt size is the truest measure of the
            // active context; `contextTokens` is the last pass for Agent mode,
            // where promptTokens sums every pass of the turn for billing.
            publishUsedContext(Number(chunk.contextTokens ?? chunk.promptTokens ?? 0));
          }
        }

        clearTrailingTimer();

        if (controller.signal.aborted) {
          await persistAbortedPartial();
          return;
        }

        // ── Post-stream cleanup (shared by send and retry) ──
        const settled = finalizeTurnText(turnText);
        const roundNotes = [...settled.notes];
        let turnAnswer = settled.answer;
        /**
         * The model ran tools and then produced no closing prose at all.
         *
         * A real turn ends with an answer; this one ended on a tool result, so
         * the last narration is all there is. It is promoted below (better than
         * an empty bubble) but the turn is flagged: without the flag the plan
         * the model wrote before its final call was presented as the finished
         * reply, which is what "the response got cut off" looked like.
         */
        const endedWithoutAnswer =
          !turnAnswer.trim() && (placeholder.toolCalls?.length ?? 0) > 0;
        // If the final pass wrote no prose, the last narration is the closest
        // thing to a reply — promote it instead of showing a generic notice.
        // A note may hold only reasoning (no prose), which is not a reply.
        if (!turnAnswer) {
          for (let i = roundNotes.length - 1; i >= 0; i -= 1) {
            if (!roundNotes[i].text.trim()) continue;
            turnAnswer = roundNotes[i].text;
            roundNotes.splice(i, 1);
            break;
          }
        }
        const { text: cleanedResponse, sources: extractedSources } =
          extractAndStripSourcesList(turnAnswer);
        const extractedThinking = extractThinkingFromText(cleanedResponse, fullThought);
        fullThought = extractedThinking.thought ? stripToolCallsFromText(extractedThinking.thought) : '';
        let prunedResponse = stripWebSearchResultBlocks(
          stripToolCallsFromText(stripDuplicateReasoning(extractedThinking.cleanText, fullThought))
        );

        // A turn with no visible text still owes the user an answer: if the
        // model wrote its reply inside the reasoning trace, that trace *is* the
        // answer and moves into the body (and out of the trail). See
        // recoverEmptyReply for the full rule.
        const recovered = recoverEmptyReply({
          text: prunedResponse,
          thought: fullThought,
          toolCalls: placeholder.toolCalls,
          agentFiles: placeholder.agentFiles,
        });
        prunedResponse = recovered.text;
        fullThought = recovered.thought;

        const combinedSources = [...(placeholder.sources || [])];
        extractedSources.forEach((s) => {
          if (!combinedSources.some((x) => x.url === s.url)) {
            combinedSources.push(s);
          }
        });

        const endTime = placeholder.thinkingEndTime || (fullThought ? Date.now() : undefined);

        const finalAssistantMessage: ChatMessage = {
          ...placeholder,
          toolCalls: finalizeToolCalls(placeholder.toolCalls),
          subAgents: finalizeSubAgentRuns(placeholder.subAgents, 'cancelled'),
          text: prunedResponse,
          liveNote: undefined,
          thought: fullThought,
          roundNotes: roundNotes.length > 0 ? roundNotes : undefined,
          thinkingStartTime,
          thinkingEndTime: endTime,
          isLoading: false,
          isError: false,
          interrupted: endedWithoutAnswer || undefined,
          isCached: usageData?.cached || undefined,
          sources: combinedSources.length > 0 ? combinedSources.slice(0, 10) : undefined,
          // Newest stamp wins at the storage layer, so a checkpoint still in
          // flight cannot land on top of this finished message.
          streamCheckpointAt: Date.now(),
        };
        upsertOptimisticMessage(finalAssistantMessage, sessionId);
        useSubAgentTraceStore.getState().settleSession(sessionId, 'cancelled');
        // Let any in-flight checkpoint land first, so the finished answer is
        // the last write for this row.
        await flushCheckpoints();
        await persistMessageBestEffort(sessionId, finalAssistantMessage);

        const sessionUpdate: Partial<ChatSession> = {
          updatedAt: new Date().toISOString(),
          hasAetheioModel: true,
        };
        persistSessionLocally(sessionId, sessionUpdate);
        void persistSessionBestEffort(sessionId, sessionUpdate);

        const isSessionCurrentlyActive =
          activeChatIdRef.current === sessionId &&
          (!currentNavViewRef.current || currentNavViewRef.current === 'chat') &&
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible' &&
          document.hasFocus();

        if (!isSessionCurrentlyActive && !quiet) {
          const sessionTitle = getSessionTitle();
          notifyGenerationComplete(sessionTitle, () => {
            onSelectSessionRef.current?.(sessionId);
          });
          showToast(`Response ready in "${sessionTitle}"`, 'info', {
            label: 'View',
            onClick: () => {
              onSelectSessionRef.current?.(sessionId);
            },
          });
        }
      } catch (err) {
        // A trailing throttle timer would otherwise fire after the error row is
        // persisted and checkpoint the row back to isLoading.
        clearTrailingTimer();
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          await persistAbortedPartial();
          return;
        }
        const { errorMessage, toastAction } = await formatChatError(err);

        if (!quiet) {
          showToast(errorMessage, 'error', toastAction);
        }

        if (sessionId) {
          const partialText = placeholder.text || placeholder.liveNote || '';
          const hasPartialContent = Boolean(partialText.trim().length > 0);
          const errorAssistantMessage = {
            ...placeholder,
            liveNote: undefined,
            isLoading: false,
            // Partial text is kept as the body, so the amber card (which
            // reprints the text) stays off; the interrupted flag is what tells
            // the reader the answer stops mid-thought. Without it a dropped
            // stream looked like a complete reply that simply ended early.
            isError: !hasPartialContent,
            interrupted: hasPartialContent,
            text: hasPartialContent ? stripToolCallsFromText(partialText) : errorMessage,
            thought: placeholder.thought ? stripToolCallsFromText(placeholder.thought) : undefined,
            // A tool row left 'executing' must never be persisted — the turn is
            // over, so re-loading this message would resurrect a spinner that
            // no completion event will ever clear.
            toolCalls: (placeholder.toolCalls || []).map((tc) =>
              tc.status === 'executing' ? { ...tc, status: 'error' as const, output: tc.output || 'Turn failed before this tool finished.' } : tc
            ),
            subAgents: finalizeSubAgentRuns(placeholder.subAgents, 'failed'),
            streamCheckpointAt: Date.now(),
          };
          useSubAgentTraceStore.getState().settleSession(sessionId, 'failed');
          upsertOptimisticMessage(errorAssistantMessage, sessionId);
          await flushCheckpoints();
          await persistMessageBestEffort(sessionId, errorAssistantMessage);
        }
      } finally {
        if (generationControllersRef.current.get(sessionId) === controller) {
          clearTurnStatus(sessionId);
        }
      }
    },
    [userProfile, upsertOptimisticMessage, persistMessageBestEffort, persistSessionLocally, persistSessionBestEffort, showToast]
  )

  const handleSendMessage = useCallback(
    async (
      msg: ChatMessage,
      sessionIdOverride?: string | null,
      initialHistory?: ChatMessage[]
    ) => {
      if (!authUser) {
        showToast('Please login.', 'error');
        return;
      }

      if (userProfile?.banned) {
        showToast('Your account has been suspended.', 'error');
        return;
      }

      // A message sent while this chat is still answering is queued and sent
      // automatically once the whole turn settles.
      const queuedSessionId =
        sessionIdOverride !== undefined
          ? sessionIdOverride
          : activeChatId ?? pendingNewChatIdRef.current;
      const hasMessageContent =
        Boolean(msg.text?.trim()) ||
        Boolean(msg.file) ||
        Boolean(msg.additionalFiles?.length) ||
        Boolean(msg.quotes?.length) ||
        Boolean(msg.liveSession);
      if (
        queuedSessionId &&
        (useChatStore.getState().generatingSessionIds[queuedSessionId] ||
          generationControllersRef.current.has(queuedSessionId) ||
          pendingQueuedSessionsRef.current.has(queuedSessionId))
      ) {
        if (!hasMessageContent) return;
        useChatStore.getState().enqueueQueuedMessage(queuedSessionId, msg);
        return;
      }

      // An explicit null forces a new chat (project workspaces use this when
      // no project chat is currently selected). An omitted value keeps the
      // shell's active chat (or a just-created chat before re-render).
      let currentSessionId = queuedSessionId;
      const isBackgroundSession =
        Boolean(currentSessionId) && currentSessionId !== activeChatIdRef.current;

      const preExistingSession = currentSessionId
        ? sessionsRef.current.find((s) => s.id === currentSessionId)
        : undefined;
      // Preserve a background chat's own route/search settings instead of
      // letting the currently open other chat's global toggles clobber them.
      const savedProvider = preExistingSession?.byokProvider as AnyProviderId | undefined;
      const savedModel = preExistingSession?.byokModel;
      const routedBackgroundByok =
        isBackgroundSession && savedProvider && savedModel
          ? getByokForProvider(savedProvider, savedModel)
          : null;
      const sessionTarget =
        !msg.model && routedBackgroundByok
          ? { provider: routedBackgroundByok.provider, model: routedBackgroundByok.model }
          : undefined;
      const targetModel = msg.model || sessionTarget?.model || getActiveByok()?.model || undefined;
      const effectiveWebSearchOn =
        isBackgroundSession && preExistingSession
          ? preExistingSession.webSearchOn === true
          : useChatStore.getState().webSearchOn;

      void requestNotificationPermission();

      // FPS governor: begin a frame-rate sampling window for this turn (see
      // fpsGovernor.ts — downgrades the device tier if the phone measures a
      // sustained sub-floor frame rate during streaming).
      noteStreamingStarted();

      let sessionCreatedAt: string | undefined = undefined;
      let createdNewSessionObj: ChatSession | null = null;

      // A session's own project is authoritative once it exists; new sessions
      // inherit the project they were started from.
      const projectId = preExistingSession?.projectId || msg.projectId;

      const userMsg: ChatMessage = {
        ...msg,
        timestamp: Date.now(),
        projectId: projectId || undefined,
      };
      // Compute the turn-level reminders once, at send time, and persist them
      // on the user message. Appending them only to the outgoing copy (the old
      // behaviour) meant every later turn's history lacked the suffix, so the
      // cached prefix broke at the previous user message on every request.
      const promptSuffix = buildTurnPromptSuffix();
      if (promptSuffix) userMsg.promptSuffix = promptSuffix;
      const thinkingStartTime = Date.now();
      const assistantId = crypto.randomUUID();
      const assistantPlaceholders: ChatMessage[] = [
        {
          id: assistantId,
          sender: Sender.AI,
          text: '',
          timestamp: thinkingStartTime + 1,
          thinkingStartTime,
          isLoading: true,
        },
      ];

      // Persist the session BEFORE any message save: chat_messages.session_id
      // has an FK to chat_sessions.id, so racing this causes 409s on saves.
      let ensureSessionPersisted: Promise<void> = Promise.resolve();
      // The route this turn is about to run on. Stamped onto the session so
      // reopening the chat restores its own model instead of whichever model
      // was picked most recently in another chat.
      const activeByok = getActiveByok();
      const sessionByok = {
        byokProvider: activeByok?.provider,
        byokModel: activeByok?.model || undefined,
      };
      if (!currentSessionId) {
        const id = crypto.randomUUID();
        pendingNewChatIdRef.current = id;
        const nowIso = new Date().toISOString();
        const newSession: ChatSession = {
          id,
          userId: authUser.uid,
          title: msg.text.slice(0, 30) || 'New Chat',
          createdAt: nowIso,
          updatedAt: nowIso,
          hasAetheioModel: true,
          projectId: projectId || undefined,
          // The user may have flipped the plus-menu toggle before sending —
          // persist it so reopening this chat restores the same search state.
          webSearchOn: useChatStore.getState().webSearchOn || undefined,
          ...sessionByok,
        };
        createdNewSessionObj = newSession;
        setSessions((current) => [newSession, ...current.filter((session) => session.id !== id)]);
        currentSessionId = id;
        sessionCreatedAt = nowIso;
        ensureSessionPersisted = dbService.createSession(newSession).catch((err) => {
          console.warn('Failed to create session:', id, err);
        });
        // Started from a folder row: link before the turn builds its prompt so
        // the agent already sees the folder on the very first message.
        const pendingWorkspaceId = useLocalFolderStore.getState().pendingWorkspaceId;
        if (pendingWorkspaceId) {
          try {
            await useLocalFolderStore.getState().join(id, pendingWorkspaceId);
            useLocalFolderStore.getState().setPendingWorkspace(null);
          } catch (err) {
            console.warn('Failed to attach folder:', err);
          }
        }
        // Pre-populate optimistic buffer so activeChatId switch immediately retains messages
        optimisticMessagesBySessionRef.current.set(id, [userMsg, ...assistantPlaceholders]);
        setActiveChatId(id);
        activeChatIdRef.current = id;
      } else {
        const existingSession = sessionsRef.current.find((s) => s.id === currentSessionId);
        if (existingSession) {
          let sessionForResurrect = existingSession;
          if (
            !isBackgroundSession &&
            (existingSession.webSearchOn !== effectiveWebSearchOn ||
              existingSession.agentMode !== true ||
              existingSession.byokProvider !== sessionByok.byokProvider ||
              existingSession.byokModel !== sessionByok.byokModel)
          ) {
            sessionForResurrect = {
              ...existingSession,
              webSearchOn: effectiveWebSearchOn,
              agentMode: true,
              ...sessionByok,
            };
            setSessions((current) =>
              current.map((s) =>
                s.id === currentSessionId
                  ? {
                      ...s,
                      webSearchOn: effectiveWebSearchOn,
                      agentMode: true,
                      ...sessionByok,
                    }
                  : s
              )
            );
            void dbService
              .updateSession(currentSessionId, {
                webSearchOn: effectiveWebSearchOn,
                agentMode: true,
                ...sessionByok,
              })
              .catch(console.warn);
          }
          ensureSessionPersisted = dbService.resurrectSession(sessionForResurrect);
        } else {
          ensureSessionPersisted = dbService.touchSession(currentSessionId);
        }
      }

      const existingSessionController = generationControllersRef.current.get(currentSessionId);
      if (existingSessionController) {
        existingSessionController.abort();
        generationControllersRef.current.delete(currentSessionId);
      }

      const controller = new AbortController();
      generationControllersRef.current.set(currentSessionId, controller);

      upsertOptimisticMessage(userMsg, currentSessionId, true);
      // Wait for the parent session row before persisting messages (FK ordering)
      const anchorPromise = ensureSessionPersisted.then(async () => {
        // Strictly in order: the prompt is written first, then the turn is
        // anchored on disk. A refresh in between must never leave the reply
        // without the message it belongs to.
        await persistMessageBestEffort(currentSessionId, userMsg);
        if (controller.signal.aborted) return;
        // Anchor the turn on disk before the first token arrives. Without this
        // a refresh in the first seconds left no assistant row at all; with it,
        // the load-time repair can at least say the turn was interrupted and
        // offer a retry.
        const firstAssistant = assistantPlaceholders[0];
        if (firstAssistant) {
          await persistMessageBestEffort(
            currentSessionId,
            { ...firstAssistant, streamCheckpointAt: Date.now() },
            { quiet: true }
          );
        }
      });

      for (const ph of assistantPlaceholders) {
        upsertOptimisticMessage(ph, currentSessionId, true);
      }
      useChatStore.getState().setSessionGenerating(currentSessionId, true);

      try {
        if (!createdNewSessionObj && currentSessionId === activeChatIdRef.current && messages.length === 0) {
          const currentSession = sessionsRef.current.find((s) => s.id === currentSessionId);
          const isDefaultTitle = !currentSession || currentSession.title === 'New Chat';

          if (isDefaultTitle) {
            const titleUpdate = {
              title: msg.text.slice(0, 30) || 'New Chat',
              updatedAt: new Date().toISOString(),
            };
            persistSessionLocally(currentSessionId, titleUpdate);
            setSessions((current) => {
              const existing = current.find((s) => s.id === currentSessionId);
              if (existing) {
                return current.map((s) => (s.id === currentSessionId ? { ...s, ...titleUpdate } : s));
              }
              return [
                {
                  id: currentSessionId!,
                  userId: authUser!.uid,
                  title: titleUpdate.title,
                  createdAt: titleUpdate.updatedAt,
                  updatedAt: titleUpdate.updatedAt,
                },
                ...current,
              ];
            });
            void persistSessionBestEffort(currentSessionId, titleUpdate);
          }
        }

        if (!sessionCreatedAt && currentSessionId) {
          const existingSession = sessionsRef.current.find((s) => s.id === currentSessionId);
          if (existingSession) {
            sessionCreatedAt = existingSession.createdAt;
          }
        }

        const allHistory = initialHistory
          ? initialHistory
          : currentSessionId === activeChatIdRef.current && displayedMessagesRef.current.length > 0
          ? displayedMessagesRef.current
          : await dbService.getMessages(currentSessionId);

        const rawHistoryList = allHistory.filter(
          (m) => m.id !== userMsg.id && m.id !== assistantId
        );
        const isFirstMessage = rawHistoryList.filter((m) => m.sender === Sender.USER).length === 0;
        const systemTimeContext = shouldEmitSystemDate(
          rawHistoryList,
          effectiveWebSearchOn
        )
          ? buildSystemContext(undefined, isFirstMessage, sessionCreatedAt)
          : '';

        const turnModel = targetModel;
        const loadedContextMessagesForTurn = [...rawHistoryList, userMsg];
        const turnSystemContext = await buildTurnSystemContext({
          userProfile,
          userMessage: userMsg,
          sessionId: currentSessionId!,
          projectId: projectId ?? null,
          systemTimeContext,
          loadedContextMessages: loadedContextMessagesForTurn,
        });

        publishContextUsage(currentSessionId, {
          windowTokens: getConfiguredContextWindow(),
          mode: 'agent',
        });

        await executeTurn({
          sessionId: currentSessionId,
          controller,
          placeholder: assistantPlaceholders[0],
          loadedContextMessages: loadedContextMessagesForTurn,
          systemContext: turnSystemContext,
          userMessage: userMsg,
          modelId: turnModel,
          target: sessionTarget,
          thinkingStartTime,
          systemTimeContext,
          projectId: projectId ?? null,
          getSessionTitle: () =>
            sessionsRef.current.find((s) => s.id === currentSessionId)?.title ||
            createdNewSessionObj?.title ||
            msg.text.slice(0, 30) ||
            'Chat',
        });
      } catch (error) {
        // Prep (history load, context build, compaction, Pi reseed) threw before
        // executeTurn ran, so nothing settled the anchor row it wrote to disk.
        // Without this the chat reloads with a spinner that can never resolve.
        if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
          const abortedPlaceholder = assistantPlaceholders[0];
          if (currentSessionId && abortedPlaceholder) {
            setOptimisticMessages((current) => current.filter((m) => m.id !== abortedPlaceholder.id));
            const buffered = optimisticMessagesBySessionRef.current.get(currentSessionId);
            if (buffered) {
              const remaining = buffered.filter((m) => m.id !== abortedPlaceholder.id);
              if (remaining.length > 0) optimisticMessagesBySessionRef.current.set(currentSessionId, remaining);
              else optimisticMessagesBySessionRef.current.delete(currentSessionId);
            }
            await anchorPromise.catch(() => {});
            await dbService.deleteMessage(currentSessionId, abortedPlaceholder.id).catch(() => {});
          }
          return;
        }
        const { errorMessage, toastAction } = await formatChatError(error);
        const failedPlaceholder = assistantPlaceholders[0];
        if (currentSessionId && failedPlaceholder) {
          const settledError: ChatMessage = {
            ...failedPlaceholder,
            text: errorMessage,
            isLoading: false,
            isError: true,
            streamCheckpointAt: Date.now(),
          };
          upsertOptimisticMessage(settledError, currentSessionId);
          await anchorPromise.catch(() => {});
          await persistMessageBestEffort(currentSessionId, settledError);
          if (generationControllersRef.current.get(currentSessionId) === controller) {
            useChatStore.getState().setSessionGenerating(currentSessionId, false);
          }
        }
        showToast(errorMessage, 'error', toastAction);
      } finally {
        noteStreamingEnded();
        if (currentSessionId) {
          if (generationControllersRef.current.get(currentSessionId) === controller) {
            generationControllersRef.current.delete(currentSessionId);
            useChatStore.getState().setSessionGenerating(currentSessionId, false);
            resumeQueuedMessage(currentSessionId);
          }
        }
      }
    },
    [
      authUser,
      userProfile,
      activeChatId,
      showToast,
      messages.length,
      buildSystemContext,
      executeTurn,
      setActiveChatId,
      setSessions,
      setOptimisticMessages,
      upsertOptimisticMessage,
      persistMessageBestEffort,
      resumeQueuedMessage,
    ]
  )

  queuedSendRef.current = (message, sessionId) => {
    void handleSendMessage(message, sessionId);
  };

  const handleRetry = useCallback(
    /**
     * Regenerates one assistant reply.
     *
     * `timelineOverride` exists for "Save & Resend": the edited user text is
     * written to the store in the same tick the retry starts, so the rendered
     * timeline (and the ref synced to it in an effect) still holds the OLD
     * text. Regenerating from that stale copy answered the previous prompt,
     * which is why an edit appeared to change nothing.
     */
    async (messageIdToRetry?: string, timelineOverride?: ChatMessage[]) => {
      if (!authUser || !activeChatId) return;

      if (userProfile?.banned) {
        showToast('Your account has been suspended.', 'error');
        return;
      }

      const targetSessionId = activeChatId;

      // Retry deletes everything after the target, which includes the live
      // placeholder of an open turn. Running both leaves two streams on one
      // chat, and the aborted turn's checkpoint can re-insert the deleted row.
      if (
        useChatStore.getState().generatingSessionIds[targetSessionId] ||
        generationControllersRef.current.has(targetSessionId) ||
        pendingQueuedSessionsRef.current.has(targetSessionId)
      ) {
        showToast('Stop the current reply before retrying this message.', 'warning');
        return;
      }

      const timeline =
        timelineOverride && timelineOverride.length > 0
          ? timelineOverride
          : displayedMessagesRef.current;
      if (timeline.length === 0) return;

      let targetAiMessageIndex = -1;
      if (messageIdToRetry && typeof messageIdToRetry === 'string') {
        const clickedIndex = timeline.findIndex((m) => m.id === messageIdToRetry);
        if (clickedIndex === -1) return;

        if (timeline[clickedIndex].sender === Sender.AI) {
          targetAiMessageIndex = clickedIndex;
        } else {
          for (let k = clickedIndex + 1; k < timeline.length; k++) {
            if (timeline[k].sender === Sender.AI) {
              targetAiMessageIndex = k;
              break;
            }
          }
        }
      } else {
        targetAiMessageIndex = [...timeline].reverse().findIndex((m) => m.sender === Sender.AI);
        if (targetAiMessageIndex !== -1)
          targetAiMessageIndex = timeline.length - 1 - targetAiMessageIndex;
      }

      if (targetAiMessageIndex === -1) {
        return;
      }

      let targetUserMessageIndex = -1;
      for (let k = targetAiMessageIndex - 1; k >= 0; k--) {
        if (timeline[k].sender === Sender.USER) {
          targetUserMessageIndex = k;
          break;
        }
      }

      if (targetUserMessageIndex === -1) {
        // Nothing to regenerate FROM. Silence here is the worst outcome: the
        // button looks broken. (This is what a chat whose prompt failed to
        // persist used to hit — the reply survived, the question did not.)
        showToast('Cannot retry — the prompt for this reply is missing.', 'error');
        return;
      }

      const targetUserMessage = timeline[targetUserMessageIndex];
      const targetAiMessage = timeline[targetAiMessageIndex];

      const targetAiIndex = timeline.findIndex((m) => m.id === targetAiMessage.id);
      const messagesToDelete = targetAiIndex === -1 ? [] : timeline.slice(targetAiIndex + 1);
      const deleteIds = new Set(messagesToDelete.map((m) => m.id));
      setMessages((prev) => prev.filter((m) => !deleteIds.has(m.id)));
      // The rendered timeline re-overlays the optimistic copies over the stored
      // list, so pruning only `messages` left the deleted turns on screen — and
      // in the history the retry is about to send.
      setOptimisticMessages((current) => current.filter((m) => !deleteIds.has(m.id)));
      const optimisticBuffer = optimisticMessagesBySessionRef.current.get(targetSessionId);
      if (optimisticBuffer) {
        const remaining = optimisticBuffer.filter((m) => !deleteIds.has(m.id));
        if (remaining.length > 0) optimisticMessagesBySessionRef.current.set(targetSessionId, remaining);
        else optimisticMessagesBySessionRef.current.delete(targetSessionId);
      }
      for (const m of messagesToDelete) {
        try {
          await dbService.deleteMessage(targetSessionId, m.id);
        } catch (error) {
          console.error('Failed to delete message during retry:', m.id, error);
        }
      }

      const retryThinkingStartTime = Date.now();
      const assistantPlaceholder: ChatMessage = {
        ...targetAiMessage,
        text: '',
        thought: '',
        thinkingStartTime: retryThinkingStartTime,
        thinkingEndTime: undefined,
        isLoading: true,
        isError: false,
        // A retry is a clean attempt: the previous run's interruption notice
        // must not survive into the new one.
        interrupted: undefined,
        isCached: undefined,
        // A retry is a fresh turn: stale tool rows, sources, and files from
        // the previous attempt must not survive into the new run. Without
        // this the old badges stay visible while regenerating and linger if
        // the new turn uses fewer tools.
        toolCalls: [],
        subAgents: undefined,
        sources: undefined,
        agentFiles: undefined,
      };

      const existingSessionController = generationControllersRef.current.get(targetSessionId);
      if (existingSessionController) {
        existingSessionController.abort();
        generationControllersRef.current.delete(targetSessionId);
      }
      const controller = new AbortController();
      generationControllersRef.current.set(targetSessionId, controller);
      useChatStore.getState().setSessionGenerating(targetSessionId, true);
      noteStreamingStarted();

      try {
        showToast('Retrying response...', 'info');
        upsertOptimisticMessage(assistantPlaceholder, targetSessionId);

        // Retry must also honor the chat's saved search switch, not whatever
        // the toggle happened to be left on in some other chat.
        const retryWebSearchOn = activeSession?.webSearchOn === true;
        if (useChatStore.getState().webSearchOn !== retryWebSearchOn) {
          useChatStore.getState().setWebSearchOn(retryWebSearchOn);
        }
        const rawHistory = timeline.slice(0, targetUserMessageIndex + 1);
        const priorBeforeTarget = rawHistory.slice(0, -1);
        const isFirstMessage =
          priorBeforeTarget.filter((m) => m.sender === Sender.USER).length === 0;
        const sessionCreatedAt = activeSession?.createdAt;
        const systemTimeContext = shouldEmitSystemDate(
          priorBeforeTarget,
          retryWebSearchOn
        )
          ? buildSystemContext(undefined, isFirstMessage, sessionCreatedAt)
          : '';
        const loadedContextMessagesForTurn = rawHistory;
        const retryModel = targetUserMessage.model || getActiveByok()?.model;
        const turnSystemContext = await buildTurnSystemContext({
          userProfile,
          userMessage: targetUserMessage,
          sessionId: targetSessionId,
          projectId: activeSession?.projectId ?? null,
          systemTimeContext,
          loadedContextMessages: loadedContextMessagesForTurn,
        });
        publishContextUsage(targetSessionId, {
          windowTokens: getConfiguredContextWindow(),
          mode: 'agent',
        });

        await executeTurn({
          sessionId: targetSessionId,
          controller,
          placeholder: assistantPlaceholder,
          loadedContextMessages: loadedContextMessagesForTurn,
          systemContext: turnSystemContext,
          userMessage: targetUserMessage,
          modelId: retryModel,
          thinkingStartTime: retryThinkingStartTime,
          systemTimeContext,
          projectId: activeSession?.projectId ?? null,
          retry: true,
          restoreOnEmptyAbort: targetAiMessage,
          getSessionTitle: () =>
            sessionsRef.current.find((s) => s.id === targetSessionId)?.title || activeSession?.title || 'Chat',
        });
      } catch (error) {
        if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
          const restored: ChatMessage = {
            ...targetAiMessage,
            isLoading: false,
            streamCheckpointAt: Date.now(),
          };
          upsertOptimisticMessage(restored, targetSessionId);
          await persistMessageBestEffort(targetSessionId, restored);
          return;
        }
        const { errorMessage, toastAction } = await formatChatError(error);
        const settledError: ChatMessage = {
          ...assistantPlaceholder,
          text: errorMessage,
          isLoading: false,
          isError: true,
          streamCheckpointAt: Date.now(),
        };
        upsertOptimisticMessage(settledError, targetSessionId);
        await persistMessageBestEffort(targetSessionId, settledError);
        if (generationControllersRef.current.get(targetSessionId) === controller) {
          useChatStore.getState().setSessionGenerating(targetSessionId, false);
        }
        showToast(errorMessage, 'error', toastAction);
      } finally {
        noteStreamingEnded();
        if (generationControllersRef.current.get(targetSessionId) === controller) {
          generationControllersRef.current.delete(targetSessionId);
          useChatStore.getState().setSessionGenerating(targetSessionId, false);
          resumeQueuedMessage(targetSessionId);
        }
      }
    },
    [
      authUser,
      userProfile,
      activeChatId,
      activeSession,
      showToast,
      setMessages,
      setOptimisticMessages,
      upsertOptimisticMessage,
      persistMessageBestEffort,
      buildSystemContext,
      executeTurn,
      resumeQueuedMessage,
    ]
  )

  const hasPendingQueuedSend = useCallback(
    (sessionId: string) => pendingQueuedSessionsRef.current.has(sessionId),
    []
  );

  return {
    executeTurn,
    handleSendMessage,
    handleRetry,
    resumeQueuedMessage,
    cancelQueuedSends,
    hasPendingQueuedSend,
  };
}
