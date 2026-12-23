/**
 * interruptedTurn.test.ts — the load-time repair for a turn whose tab died.
 *
 * The runner writes checkpoints with `isLoading: true` while streaming. On the
 * next load those rows are the only survivors of the turn, so they must be
 * settled rather than dropped: content kept, spinner stopped, interruption
 * stated, and no tool row left spinning forever.
 */
import { describe, expect, it } from 'vitest';
import { Sender, type ChatMessage } from '../types';
import {
  STREAM_CHECKPOINT_STALE_MS,
  isStalledCheckpoint,
  repairInterruptedMessages,
  settleInterruptedMessage,
} from './interruptedTurn';

const ai = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'ai-1',
  sender: Sender.AI,
  text: '',
  timestamp: 1_000,
  ...over,
});

const user = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'u-1',
  sender: Sender.USER,
  text: 'What is the latest model from Anthropic',
  timestamp: 500,
  ...over,
});

describe('settling an interrupted turn', () => {
  it('keeps the traces and stops the spinner', () => {
    const settled = settleInterruptedMessage(
      ai({
        text: 'The latest model is',
        thought: 'I should search for this.',
        isLoading: true,
        thinkingStartTime: 1_000,
      }),
      5_000
    );
    expect(settled.isLoading).toBe(false);
    expect(settled.interrupted).toBe(true);
    // Never the amber "unable to complete" card — there is real content here.
    expect(settled.isError).toBe(false);
    expect(settled.text).toBe('The latest model is');
    expect(settled.thought).toBe('I should search for this.');
    expect(settled.thinkingEndTime).toBe(5_000);
    // The stamp keeps moving forward so a late checkpoint cannot overwrite it.
    expect(settled.streamCheckpointAt).toBe(5_000);
  });

  it('settles tool rows that were still executing, so no spinner survives', () => {
    const settled = settleInterruptedMessage(
      ai({
        isLoading: true,
        toolCalls: [
          { id: 't1', name: 'web_search', status: 'executing', step: 1 },
          { id: 't2', name: 'read_file', status: 'completed', step: 1, output: 'ok' },
        ],
      }),
      5_000
    );
    expect(settled.toolCalls?.[0].status).toBe('error');
    expect(settled.toolCalls?.[0].output).toBeTruthy();
    expect(settled.toolCalls?.[1].status).toBe('completed');
  });
});

describe('repairing a loaded timeline', () => {
  it('repairs in-flight rows when no stream in this tab owns them', () => {
    const timeline = [user(), ai({ isLoading: true, thought: 'Thinking…' })];
    const { messages, repaired } = repairInterruptedMessages(timeline, { isGenerating: false });
    expect(repaired).toHaveLength(1);
    expect(messages[1].interrupted).toBe(true);
    expect(messages[1].isLoading).toBe(false);
    // The user's own message is untouched.
    expect(messages[0]).toBe(timeline[0]);
  });

  it('repairs a turn that died before its first token', () => {
    // The send path anchors an empty checkpoint, so this row exists even when
    // the refresh landed in the first second — it must not render as blank.
    const { repaired } = repairInterruptedMessages([user(), ai({ isLoading: true })], {
      isGenerating: false,
    });
    expect(repaired).toHaveLength(1);
    expect(repaired[0].interrupted).toBe(true);
  });

  it('leaves a live turn alone while its checkpoints keep beating', () => {
    const now = 100_000;
    const timeline = [user(), ai({ isLoading: true, streamCheckpointAt: now - 500 })];
    const { messages, repaired } = repairInterruptedMessages(timeline, { isGenerating: true, now });
    expect(repaired).toHaveLength(0);
    expect(messages).toBe(timeline);
  });

  it('still repairs a stale checkpoint while this tab thinks it is generating', () => {
    // A crashed worker can leave the flag set; the heartbeat is the tie-breaker.
    const now = 100_000;
    const timeline = [ai({ isLoading: true, streamCheckpointAt: now - STREAM_CHECKPOINT_STALE_MS - 1 })];
    const { repaired } = repairInterruptedMessages(timeline, { isGenerating: true, now });
    expect(repaired).toHaveLength(1);
  });

  it('never touches settled messages', () => {
    const timeline = [user(), ai({ text: 'Done.', isLoading: false })];
    const { messages, repaired } = repairInterruptedMessages(timeline, { isGenerating: false });
    expect(repaired).toHaveLength(0);
    expect(messages).toBe(timeline);
  });

  it('only treats in-flight AI rows as stalled checkpoints', () => {
    expect(isStalledCheckpoint(user({ isLoading: true }))).toBe(false);
    expect(isStalledCheckpoint(ai({ isLoading: false }))).toBe(false);
    expect(isStalledCheckpoint(ai({ isLoading: true, streamCheckpointAt: 1 }), 60_000)).toBe(true);
  });
});
