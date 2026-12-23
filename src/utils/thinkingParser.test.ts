import { describe, expect, it } from 'vitest';
import { extractThinkingFromText, stripDuplicateReasoning } from './thinkingParser';

const TRACE =
  'I need to inspect the file first, then fix the layout constants and rebuild the page.';

describe('stripDuplicateReasoning', () => {
  it('removes a verbatim copy of the trace and keeps the answer', () => {
    expect(stripDuplicateReasoning(`${TRACE}\n\nDone — the page is rebuilt.`, TRACE)).toBe(
      'Done — the page is rebuilt.'
    );
  });

  it('hides a copy that is still streaming as a prefix of the trace', () => {
    const partial = 'I need to inspect the file first, then fix';
    expect(stripDuplicateReasoning(partial, TRACE, { streaming: true })).toBe('');
    expect(stripDuplicateReasoning(partial, TRACE)).toBe(partial);
  });

  it('leaves unrelated prose untouched', () => {
    expect(stripDuplicateReasoning('The page now uses the new margins.', TRACE)).toBe(
      'The page now uses the new margins.'
    );
  });

  it('drops a Thinking Process header when a thought trace exists, but keeps it when thought is empty', () => {
    expect(stripDuplicateReasoning('Thinking Process:\n\nHere is the result.', TRACE)).toBe(
      'Here is the result.'
    );
    expect(stripDuplicateReasoning('## Thinking Process\n\nStep 1: gather data.', '')).toBe(
      '## Thinking Process\n\nStep 1: gather data.'
    );
  });
});

describe('extractThinkingFromText', () => {
  it('ignores thinking tags inside inline code and fenced code blocks', () => {
    const reply = 'Wrap notes in `<reasoning>` tags.\n\n```xml\n<thought>example</thought>\n```\n\nDone.';
    const out = extractThinkingFromText(reply);
    expect(out.cleanText).toBe(reply);
    expect(out.thought).toBe('');
  });

  it('extracts closed thinking blocks in reverse order without losing trailing prose', () => {
    const out = extractThinkingFromText('<thought>first</thought>Answer <think>second</think>end.');
    expect(out.cleanText).toBe('Answer end.');
    expect(out.thought).toContain('first');
    expect(out.thought).toContain('second');
  });
});
