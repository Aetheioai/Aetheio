/**
 * replyPolicy.test.ts — what the user reads when a turn produced no
 * visible text.
 *
 * The bug this pins down: models answer inside their reasoning (an unclosed
 * <thought> tag, or a pure reasoning channel), which leaves the reply body
 * empty while the real answer sits folded away behind "Thought for 2s" — and
 * the old code then showed raw tool output (search results!) as the answer.
 */
import { describe, expect, it } from 'vitest';
import { recoverEmptyReply } from './replyPolicy';
import type { ChatMessage } from '../../types';

const tools = (...statuses: NonNullable<ChatMessage['toolCalls']>[number]['status'][]) =>
  statuses.map((status, i) => ({ id: `t${i}`, name: 'web_search', status })) as ChatMessage['toolCalls'];

describe('recoverEmptyReply', () => {
  it('promotes the reasoning and clears the trail when the reply is empty', () => {
    // The model wrote its answer inside the trace: it must appear as the answer,
    // and must not also stay in the trail (the same text twice).
    const result = recoverEmptyReply({
      text: '',
      thought: '## Anthropic latest model\n\nClaude Fable 5.1 shipped on Sep 1, 2026.',
      toolCalls: tools('completed'),
    });
    expect(result.text).toContain('Claude Fable 5.1');
    expect(result.thought).toBe('');
  });

  it('never falls back to a bare "tool completed" line while reasoning exists', () => {
    const result = recoverEmptyReply({
      text: '   ',
      thought: 'The user asked X, so the answer is Y.',
      toolCalls: tools('completed', 'completed'),
    });
    expect(result.text).toBe('The user asked X, so the answer is Y.');
  });

  it('is honest when a tool failed and nothing was written', () => {
    const result = recoverEmptyReply({ text: '', thought: '', toolCalls: tools('error') });
    expect(result.text).toContain('could not complete');
    expect(result.text).not.toContain('completed.');
  });
});
