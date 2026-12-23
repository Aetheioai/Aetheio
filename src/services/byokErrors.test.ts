/**
 * byokErrors.test.ts — offline tests for the unified BYOK chat-error
 * classifier and the hardened provider error-body extractor.
 *
 * Everything is exercised through formatByokChatError, the single entry point
 * the chat hook uses; the parser and classifier behind it are private.
 */
import { describe, expect, it } from 'vitest';
import { formatByokChatError } from './byokErrors';

const structured = (label: string, status: number | undefined, message: string) =>
  new Error(`${label} error! ${status !== undefined ? `status: ${status}, ` : ''}message: ${message}`);

describe('formatByokChatError', () => {
  it('tells a missing key from a wrong key', () => {
    const missing = formatByokChatError(structured('OpenRouter', 401, 'No API key provided'));
    expect(missing.kind).toBe('auth');
    expect(missing.message).toContain('needs an API key');

    const wrong = formatByokChatError(structured('OpenRouter', 401, 'Invalid credentials'));
    expect(wrong.kind).toBe('auth');
    expect(wrong.message).toContain('rejected the API key');
  });

  it('separates out-of-credits and daily limits from transient rate limiting', () => {
    const credits = formatByokChatError(structured('OpenAI', 402, 'Insufficient quota'));
    expect(credits.kind).toBe('quota');
    expect(credits.message).toContain('out of credits');

    const rate = formatByokChatError(structured('Anthropic', 429, 'Number of requests too high'));
    expect(rate.kind).toBe('rate_limit');
    expect(rate.message).toContain('rate-limiting');

    const daily = formatByokChatError(structured('OpenRouter', 429, 'Daily quota exhausted'));
    expect(daily.kind).toBe('quota');
    expect(daily.message).toContain('daily limit');
  });

  it('extracts HTTP status codes from Rust format_http_error messages', () => {
    expect(formatByokChatError(new Error('Authentication failed (401). Check your API key in Settings. (timeout detail)')).kind).toBe('auth');
    expect(formatByokChatError(new Error('Model or endpoint not found (404). Verify the model name.')).kind).toBe('model');
    expect(formatByokChatError(new Error('Request timeout (408).')).kind).toBe('network');
    expect(formatByokChatError(new Error('Payload too large (413).')).kind).toBe('context');
    expect(formatByokChatError(new Error('Upstream failed (502).')).kind).toBe('server');
  });

  it('classifies context errors before loose insufficient/credit text matches and keeps long messages up to 500 chars', () => {
    expect(formatByokChatError(structured('OpenAI', 400, 'Insufficient context length for request')).kind).toBe('context');
    const detail = 'x'.repeat(360);
    const out = formatByokChatError(new Error(detail));
    expect(out.kind).toBe('unknown');
    expect(out.message).toBe(detail);
  });

  it('never throws on garbage input', () => {
    expect(() => formatByokChatError(undefined)).not.toThrow();
    expect(() => formatByokChatError({ weird: true })).not.toThrow();
    expect(formatByokChatError(null).message).toBeTruthy();
  });
});

