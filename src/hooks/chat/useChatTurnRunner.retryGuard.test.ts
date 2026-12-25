/**
 * Retry deletes every message after the target, including the live placeholder
 * of a turn that is still streaming. It must refuse to start while the chat is
 * generating, or two turns run on one chat and the aborted one's checkpoint
 * re-inserts the deleted rows.
 */
import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatTurnRunner } from './useChatTurnRunner';
import { useChatStore } from '../../store/useChatStore';
import { useTurnStatusStore } from '../../store/useTurnStatusStore';
import { dbService } from '../../services/supabaseService';
import { Sender, type ChatMessage } from '../../types';

vi.mock('../../services/chat-engine/runTurn', () => ({
  runAgentTurn: vi.fn(async function* () {
    return;
  }),
}));

type Runner = ReturnType<typeof useChatTurnRunner>;

const userMessage: ChatMessage = {
  id: 'user-1',
  sender: Sender.USER,
  text: 'hello',
  timestamp: 1_760_000_000_000,
};
const aiMessage: ChatMessage = {
  id: 'ai-1',
  sender: Sender.AI,
  text: 'hi',
  timestamp: 1_760_000_000_001,
};

function renderRunner() {
  const setMessages = vi.fn();
  const showToast = vi.fn();
  const upsertOptimisticMessage = vi.fn();
  const persistMessageBestEffort = vi.fn(async () => {});
  const generationControllersRef = { current: new Map<string, AbortController>() };
  let captured: Runner | undefined;
  const Probe = () => {
    captured = useChatTurnRunner({
      activeChatId: 'chat-a',
      activeChatIdRef: { current: 'chat-a' },
      activeSession: undefined,
      authUser: { uid: 'user-1' } as never,
      userProfile: null,
      sessions: [],
      sessionsRef: { current: [] },
      messages: [],
      setMessages,
      displayedMessagesRef: { current: [userMessage, aiMessage] },
      setOptimisticMessages: () => {},
      setActiveChatId: () => {},
      setSessions: () => {},
      persistSessionLocally: () => {},
      persistSessionBestEffort: async () => {},
      showToast,
      generationControllersRef,
      optimisticMessagesBySessionRef: { current: new Map() },
      onSelectSessionRef: { current: undefined },
      currentNavViewRef: { current: 'chat' },
      upsertOptimisticMessage,
      persistMessageBestEffort,
      buildSystemContext: () => '',
    });
    return null;
  };
  renderToString(React.createElement(Probe));
  if (!captured) throw new Error('useChatTurnRunner did not render');
  return {
    runner: captured,
    setMessages,
    showToast,
    upsertOptimisticMessage,
    persistMessageBestEffort,
    generationControllersRef,
  };
}

describe('handleRetry during a live turn', () => {
  beforeEach(() => {
    useChatStore.setState({ generatingSessionIds: {}, queuedMessages: {} });
  });

  it('refuses to start while the chat is still generating', async () => {
    const { runner, setMessages, showToast } = renderRunner();
    useChatStore.getState().setSessionGenerating('chat-a', true);

    await runner.handleRetry('ai-1');

    expect(showToast).toHaveBeenCalledWith(
      'Stop the current reply before retrying this message.',
      'warning'
    );
    // Nothing deleted, no controller claimed for the chat.
    expect(setMessages).not.toHaveBeenCalled();
  });

  it('refuses to start while a controller is still registered or a queued send is pending drain', async () => {
    const { runner, setMessages, showToast, generationControllersRef } = renderRunner();
    generationControllersRef.current.set('chat-a', new AbortController());

    await runner.handleRetry('ai-1');
    expect(setMessages).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      'Stop the current reply before retrying this message.',
      'warning'
    );

    generationControllersRef.current.clear();
    showToast.mockClear();
    useChatStore.getState().enqueueQueuedMessage('chat-a', {
      ...userMessage,
      id: 'queued-retry-guard',
      text: 'queued next',
    });
    runner.resumeQueuedMessage('chat-a');
    try {
      await runner.handleRetry('ai-1');
      expect(setMessages).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledWith(
        'Stop the current reply before retrying this message.',
        'warning'
      );
    } finally {
      runner.cancelQueuedSends('chat-a');
    }
  });
});

describe('handleSendMessage while generating', () => {
  beforeEach(() => {
    useChatStore.setState({ generatingSessionIds: {}, queuedMessages: {} });
  });

  it('queues the message instead of starting a second turn', async () => {
    const { runner, generationControllersRef } = renderRunner();
    useChatStore.getState().setSessionGenerating('chat-a', true);
    const followUp = { ...userMessage, id: 'queued-1', text: 'follow up' };

    await runner.handleSendMessage(followUp);

    expect(useChatStore.getState().queuedMessages['chat-a']?.map((m) => m.id)).toEqual(['queued-1']);
    expect(generationControllersRef.current.has('chat-a')).toBe(false);
  });

  it('queues while an earlier controller is still winding down', async () => {
    const { runner, generationControllersRef } = renderRunner();
    generationControllersRef.current.set('chat-a', new AbortController());
    const followUp = { ...userMessage, id: 'queued-2', text: 'follow up' };

    await runner.handleSendMessage(followUp);

    expect(useChatStore.getState().queuedMessages['chat-a']?.map((m) => m.id)).toEqual(['queued-2']);
  });

  it('ignores empty whitespace messages and deduplicates repeated message ids', async () => {
    const { runner } = renderRunner();
    useChatStore.getState().setSessionGenerating('chat-a', true);

    await runner.handleSendMessage({ ...userMessage, id: 'empty-1', text: '   \n\t ' });
    expect(useChatStore.getState().queuedMessages['chat-a']).toBeUndefined();

    const first = { ...userMessage, id: 'dup-1', text: 'first' };
    const second = { ...userMessage, id: 'dup-2', text: 'second' };
    await runner.handleSendMessage(first);
    await runner.handleSendMessage(first);
    await runner.handleSendMessage(second);

    expect(useChatStore.getState().queuedMessages['chat-a']?.map((m) => m.id)).toEqual([
      'dup-1',
      'dup-2',
    ]);
    expect(useChatStore.getState().dequeueQueuedMessage('chat-a')?.id).toBe('dup-1');
    expect(useChatStore.getState().dequeueQueuedMessage('chat-a')?.id).toBe('dup-2');
    expect(useChatStore.getState().dequeueQueuedMessage('chat-a')).toBeUndefined();
  });
});

/**
 * A retry reuses the previous answer's id for its placeholder. Aborting it
 * before any output used to run the empty-placeholder cleanup, which deletes
 * that id from storage — destroying the answer the retry was replacing.
 */
const priorAnswer: ChatMessage = {
  id: 'ai-1',
  sender: Sender.AI,
  text: 'the prior answer',
  timestamp: 1_760_000_000_001,
  thinkingStartTime: 1_760_000_000_000,
  thinkingEndTime: 1_760_000_000_500,
};

const systemContext = {
  extraSystemInstruction: '',
  projectContext: null,
  systemOverheadTokens: 0,
  carriedContext: { skills: [], workspaceFiles: [], projectFiles: [] },
};

async function abortTurnWithoutOutput(
  runner: Runner,
  restoreOnEmptyAbort?: ChatMessage
): Promise<void> {
  const controller = new AbortController();
  controller.abort();
  await runner.executeTurn({
    sessionId: 'chat-a',
    controller,
    placeholder: { ...priorAnswer, text: '', thought: '', isLoading: true },
    loadedContextMessages: [],
    userMessage,
    thinkingStartTime: Date.now(),
    systemTimeContext: '',
    systemContext,
    restoreOnEmptyAbort,
    getSessionTitle: () => 'Chat',
  });
}

describe('aborted turn with no output', () => {
  beforeEach(() => {
    useChatStore.setState({ generatingSessionIds: {}, queuedMessages: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('restores the prior answer a retry was replacing', async () => {
    const deleteMessage = vi.spyOn(dbService, 'deleteMessage').mockResolvedValue(undefined as never);
    const { runner, upsertOptimisticMessage, persistMessageBestEffort } = renderRunner();

    await abortTurnWithoutOutput(runner, priorAnswer);

    expect(deleteMessage).not.toHaveBeenCalled();
    expect(upsertOptimisticMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ai-1', text: 'the prior answer', isLoading: false }),
      'chat-a'
    );
    expect(persistMessageBestEffort).toHaveBeenCalledWith(
      'chat-a',
      expect.objectContaining({ id: 'ai-1', text: 'the prior answer' })
    );
  });

  it('still drops an empty placeholder on a normal send', async () => {
    const deleteMessage = vi.spyOn(dbService, 'deleteMessage').mockResolvedValue(undefined as never);
    const { runner, persistMessageBestEffort } = renderRunner();

    await abortTurnWithoutOutput(runner);

    expect(deleteMessage).toHaveBeenCalledWith('chat-a', 'ai-1');
    expect(persistMessageBestEffort).not.toHaveBeenCalled();
  });

  it('does not clear turn status if a newer controller owns the session', async () => {
    vi.spyOn(dbService, 'deleteMessage').mockResolvedValue(undefined as never);
    const { runner, generationControllersRef } = renderRunner();
    const olderController = new AbortController();
    const newerController = new AbortController();
    olderController.abort();
    generationControllersRef.current.set('chat-a', newerController);
    useTurnStatusStore.getState().publish('chat-a', { phase: 'streaming' });

    await runner.executeTurn({
      sessionId: 'chat-a',
      controller: olderController,
      placeholder: { ...priorAnswer, text: '', thought: '', isLoading: true },
      loadedContextMessages: [],
      userMessage,
      thinkingStartTime: Date.now(),
      systemTimeContext: '',
      systemContext,
      getSessionTitle: () => 'Chat',
    });

    expect(useTurnStatusStore.getState().sessions['chat-a']).toBeDefined();
  });
});
