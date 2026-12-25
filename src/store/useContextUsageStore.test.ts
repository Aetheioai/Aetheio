import { beforeEach, describe, expect, it } from 'vitest';
import {
  publishContextUsage,
  seedContextUsage,
  useContextUsageStore,
} from './useContextUsageStore';

describe('useContextUsageStore', () => {
  beforeEach(() => {
    useContextUsageStore.setState({ sessions: {} });
  });

  it('ignores non-finite token updates instead of poisoning the meter with NaN', () => {
    publishContextUsage('s1', { usedTokens: 5_000, windowTokens: 128_000, mode: 'agent' });
    publishContextUsage('s1', { usedTokens: Number.NaN, windowTokens: Number.POSITIVE_INFINITY });

    expect(useContextUsageStore.getState().sessions.s1).toEqual({
      usedTokens: 5_000,
      windowTokens: 128_000,
      mode: 'agent',
      compacting: undefined,
      compactedAt: undefined,
    });
  });

  it('does not seed over a freshly compacted session whose fill was reset to 0', () => {
    publishContextUsage('s1', {
      usedTokens: 0,
      windowTokens: 128_000,
      mode: 'agent',
      compacting: false,
      compactedAt: 123456,
    });

    seedContextUsage('s1', { usedTokens: 90_000, windowTokens: 128_000, mode: 'agent' });

    expect(useContextUsageStore.getState().sessions.s1?.usedTokens).toBe(0);
  });

  it('ignores invalid seed values', () => {
    seedContextUsage('s1', { usedTokens: Number.NaN, windowTokens: 128_000, mode: 'agent' });
    seedContextUsage('s1', { usedTokens: 1000, windowTokens: 0, mode: 'agent' });
    expect(useContextUsageStore.getState().sessions.s1).toBeUndefined();
  });
});
