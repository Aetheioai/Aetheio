/**
 * Stop must act on the chat it was given. The composer used to hand the click
 * event to `handleStopGeneration`, which is truthy but no key in the
 * controller map — so every Stop fell through to the stop-ALL branch and
 * aborted background chats (and skipped the active chat's queued message).
 */
import React from 'react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { useChatExecution } from './useChatExecution';
import { useChatStore } from '../store/useChatStore';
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

    execution.handleStopGeneration('chat-a');

    expect(active.signal.aborted).toBe(true);
    expect(background.signal.aborted).toBe(false);
    expect(useChatStore.getState().generatingSessionIds).toEqual({ 'chat-b': true });
    expect(useChatStore.getState().queuedMessages['chat-a']).toBeUndefined();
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
