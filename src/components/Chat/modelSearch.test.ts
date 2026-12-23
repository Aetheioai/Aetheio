import { describe, expect, it } from 'vitest';
import { cleanModelName } from './modelSearch';
import { modelDisplayName } from './compactModels';

describe('cleanModelName & modelDisplayName', () => {
  it('strips vendor display prefixes with a space after colon', () => {
    expect(cleanModelName('OpenAI: GPT-5')).toBe('GPT-5');
    expect(cleanModelName('Anthropic: Claude Sonnet 4')).toBe('Claude Sonnet 4');
  });

  it('preserves model IDs containing variant suffixes like :free', () => {
    expect(cleanModelName('deepseek/deepseek-v4.1-flash-1214:free')).toBe(
      'deepseek/deepseek-v4.1-flash-1214:free'
    );
    expect(
      modelDisplayName('deepseek/deepseek-v4.1-flash-1214:free', 'deepseek/deepseek-v4.1-flash-1214:free')
    ).toBe('Deepseek V4.1 Flash 1214 (Free)');
  });
});
