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

  it('adds the variant suffix when a catalog supplies a display name', () => {
    expect(
      modelDisplayName('DeepSeek: DeepSeek V4.1 Flash 1214', 'deepseek/deepseek-v4.1-flash-1214:free')
    ).toBe('DeepSeek V4.1 Flash 1214 (Free)');
  });

  it('normalizes a lowercase variant already in the display name', () => {
    expect(
      modelDisplayName('DeepSeek V4.1 Flash 1214 (free)', 'deepseek/deepseek-v4.1-flash-1214:free')
    ).toBe('DeepSeek V4.1 Flash 1214 (Free)');
  });

  it('formats other variants and handles multiple colons', () => {
    expect(modelDisplayName('', 'x-ai/grok-4:nitro')).toBe('Grok 4 (Nitro)');
    expect(modelDisplayName('', 'vendor/model:free:online')).toBe('Model (Free) (Online)');
  });

  it('keeps the default model brand plus its variant', () => {
    expect(modelDisplayName('', 'inclusionai/ling-3.0-flash-sante:free')).toBe('Aetheio (Free)');
  });
});
