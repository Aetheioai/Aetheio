import { describe, it, expect } from 'vitest';
import {
  scriptAwareTokensForChars,
  estimateMessageTokens,
} from './promptCompression';
import { ChatMessage, Sender } from '../types';

const msg = (text: string): ChatMessage => ({
  id: 'm1',
  sender: Sender.USER,
  text,
  timestamp: Date.now(),
});

describe('scriptAwareTokensForChars', () => {
  it('counts Bengali text at ~1.5 chars per token, NOT /4', () => {
    const bengali = 'আমি ভালো আছি। '.repeat(20);
    const tokens = scriptAwareTokensForChars(bengali);
    expect(tokens).toBeGreaterThan(150);
  });

  it('handles mixed-script text by summing per-script ratios', () => {
    const mixed = 'Hello আমি 你好';
    const expected = Math.ceil(6 / 4 + 3 / 1.5 + 2 / 1);
    expect(scriptAwareTokensForChars(mixed)).toBe(expected);
  });
});

describe('estimateMessageTokens (script-aware)', () => {
  it('budgets extracted attachment text instead of a flat media charge', () => {
    const doc = 'x'.repeat(60_000);
    const base = estimateMessageTokens(msg('summarize this'));
    const withText = estimateMessageTokens({
      ...msg('summarize this'),
      file: { name: 'report.pdf', type: 'application/pdf', textContent: doc },
    } as ChatMessage);
    expect(withText - base).toBe(scriptAwareTokensForChars(doc));
    expect(withText - base).toBeGreaterThan(10_000);
  });

  it('keeps the media charge for actual media even if text is attached', () => {
    const bare = estimateMessageTokens({
      ...msg('look'),
      file: { name: 'a.png', type: 'image/png' },
    } as ChatMessage);
    const withText = estimateMessageTokens({
      ...msg('look'),
      file: { name: 'a.png', type: 'image/png', textContent: 'x'.repeat(60_000) },
    } as ChatMessage);
    expect(withText).toBe(bare);
  });

  it('caps base64 PDF token estimates instead of linearly pricing raw binary bytes', () => {
    const base = estimateMessageTokens(msg('read this'));
    const withPdf = estimateMessageTokens({
      ...msg('read this'),
      file: { name: 'scan.pdf', type: 'application/pdf', base64: 'A'.repeat(400_000) },
    } as ChatMessage);
    expect(withPdf - base).toBe(50_000);
  });

  it('prices a scanned PDF by its bytes despite the scan placeholder text', () => {
    const base = estimateMessageTokens(msg('read this'));
    const withScan = estimateMessageTokens({
      ...msg('read this'),
      file: {
        name: 'scan.pdf',
        type: 'application/pdf',
        base64: 'A'.repeat(80_000),
        textContent: '[This PDF has 3 pages but no text layer — it is most likely a scan.]',
      },
    } as ChatMessage);
    expect(withScan - base).toBe(15_000);
  });
});
