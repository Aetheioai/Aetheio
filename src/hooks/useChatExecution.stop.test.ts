/**
 * Stop must act on the chat it was given. The composer used to hand the click
 * event to `handleStopGeneration`, which is truthy but no key in the
 * controller map — so every Stop fell through to the stop-ALL branch and
 * aborted background chats (and skipped the active chat's queued message).
 */
import React from 'react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatExecution } from './useChatExecution';
import { useChatStore } from '../store/useChatStore';
import { subAgentTraceKey, useSubAgentTraceStore } from '../store/useSubAgentTraceStore';
import { Sender, type ChatMessage } from '../types';

type Execution = ReturnType<typeof useChatExecution>;

/** Hooks need a renderer; this repo has no DOM test env, so capture the
 *  handlers from a server render instead. */
function renderExecution(): Execution {
  let captured: Execution | undefined;
  const Probe = () => {
    captured = useChatExecution({
      authUser: null,
      isAuthReady: false,
      userProfile: null,
      activeChatId: null,
      setActiveChatId: () => {},
      activeSession: undefined,
      sessions: [],
      setSessions: () => {},
      persistSessionLocally: () => {},
      persistSessionBestEffort: async () => {},
      flushPendingSessionUpdate: async () => {},
      showToast: () => {},
    });
    return null;
  };
  renderToString(React.createElement(Probe));
  if (!captured) throw new Error('useChatExecution did not render');
  return captured;
}

const queuedMessage: ChatMessage = {
  id: 'queued-1',
  sender: Sender.USER,
  text: 'next question',
  timestamp: 1_760_000_000_000,
};

describe('handleStopGeneration', () => {
  beforeEach(() => {
    useChatStore.setState({ generatingSessionIds: {}, queuedMessages: {} });
    useSubAgentTraceStore.getState().clearAll();
  });

  it('aborts only the named chat and dequeues its queued message', () => {
    const execution = renderExecution();
    const active = new AbortController();
    const background = new AbortController();
    execution.generationControllersRef.current.set('chat-a', active);
    execution.generationControllersRef.current.set('chat-b', background);
    useChatStore.getState().setSessionGenerating('chat-a', true);
    useChatStore.getState().setSessionGenerating('chat-b', true);
    useChatStore.getState().enqueueQueuedMessage('chat-a', queuedMessage);
    useSubAgentTraceStore.getState().setMeta('chat-a', {
      batchId: 'b1',
      id: 'a1',
      kind: 'explorer',
      label: 'Scout',
      task: 'search',
      status: 'running',
      steps: 1,
      toolCalls: 0,
      batchTotal: 1,
    });

    execution.handleStopGeneration('chat-a');

    expect(active.signal.aborted).toBe(true);
    expect(background.signal.aborted).toBe(false);
    expect(useChatStore.getState().generatingSessionIds).toEqual({ 'chat-b': true });
    expect(useChatStore.getState().queuedMessages['chat-a']).toBeUndefined();
    const settled = useSubAgentTraceStore.getState().entries[subAgentTraceKey('chat-a', 'b1', 'a1')];
    expect(settled?.meta?.status).toBe('cancelled');
  });

  it('leaves background chats alone when the named chat has no controller', () => {
    const execution = renderExecution();
    const background = new AbortController();
    execution.generationControllersRef.current.set('chat-b', background);
    useChatStore.getState().setSessionGenerating('chat-b', true);

    execution.handleStopGeneration('chat-missing');

    expect(background.signal.aborted).toBe(false);
    expect(useChatStore.getState().generatingSessionIds['chat-b']).toBe(true);
  });

  it('cancels a pending queued send during the drain window when stopped without a controller', () => {
    vi.useFakeTimers();
    try {
      const execution = renderExecution();
      const active = new AbortController();
      execution.generationControllersRef.current.set('chat-a', active);
      useChatStore.getState().setSessionGenerating('chat-a', true);
      useChatStore.getState().enqueueQueuedMessage('chat-a', queuedMessage);

      // First stop aborts active turn and schedules queuedMessage on setTimeout(0).
      execution.handleStopGeneration('chat-a');
      expect(execution.generationControllersRef.current.has('chat-a')).toBe(false);

      // Second stop (or delete) before the timer fires must cancel the pending send.
      execution.handleStopGeneration('chat-a');
      vi.runAllTimers();

      expect(useChatStore.getState().generatingSessionIds['chat-a']).toBeUndefined();
      expect(execution.generationControllersRef.current.has('chat-a')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears all queued messages when called with no target', () => {
    const execution = renderExecution();
    const a = new AbortController();
    const b = new AbortController();
    execution.generationControllersRef.current.set('chat-a', a);
    execution.generationControllersRef.current.set('chat-b', b);
    useChatStore.getState().setSessionGenerating('chat-a', true);
    useChatStore.getState().setSessionGenerating('chat-b', true);
    useChatStore.getState().enqueueQueuedMessage('chat-a', queuedMessage);
    useChatStore.getState().enqueueQueuedMessage('chat-b', queuedMessage);

    execution.handleStopGeneration();

    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(true);
    expect(useChatStore.getState().queuedMessages).toEqual({});
    expect(useChatStore.getState().generatingSessionIds).toEqual({});
  });

  it('clears all queued messages in handleStopAllGenerations', () => {
    const execution = renderExecution();
    const a = new AbortController();
    const b = new AbortController();
    execution.generationControllersRef.current.set('chat-a', a);
    execution.generationControllersRef.current.set('chat-b', b);
    useChatStore.getState().setSessionGenerating('chat-a', true);
    useChatStore.getState().setSessionGenerating('chat-b', true);
    useChatStore.getState().enqueueQueuedMessage('chat-a', queuedMessage);
    useChatStore.getState().enqueueQueuedMessage('chat-b', queuedMessage);

    execution.handleStopAllGenerations();

    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(true);
    expect(useChatStore.getState().queuedMessages).toEqual({});
  });
});
