/**
 * ThoughtProcess.test.tsx — trail fold state transitions.
 */
import { describe, expect, it } from 'vitest';
import { nextTrailOpen, type TrailSignal } from './ThoughtProcess';

describe('trail fold', () => {
  const signal = (over: Partial<TrailSignal> = {}): TrailSignal => ({
    live: true,
    answering: false,
    toolCount: 2,
    interrupted: false,
    ...over,
  });

  it('folds the moment the answer starts, not when the turn ends', () => {
    expect(nextTrailOpen(signal(), signal({ answering: true }), false)).toBe(false);
  });

  it('stays folded while the answer keeps typing', () => {
    expect(nextTrailOpen(signal({ answering: true }), signal({ answering: true }), false)).toBeNull();
  });

  it('stays closed when another tool round takes the prose back as narration', () => {
    expect(nextTrailOpen(signal({ answering: true }), signal({ toolCount: 3 }), false)).toBeNull();
  });

  it('leaves the fold alone when a round grows but no answer was retracted', () => {
    expect(nextTrailOpen(signal(), signal({ toolCount: 3 }), false)).toBeNull();
  });

  it('folds on settle and leaves restored history untouched', () => {
    expect(nextTrailOpen(signal({ answering: true }), signal({ live: false, answering: true }), false)).toBe(false);
    expect(nextTrailOpen(signal({ live: false }), signal({ live: false }), false)).toBeNull();
  });

  it('stays closed on retry and cut-off turns by default', () => {
    expect(nextTrailOpen(signal({ live: false }), signal(), false)).toBeNull();
    expect(nextTrailOpen(signal(), signal({ answering: true, interrupted: true }), false)).toBeNull();
  });

  it('never overrides a reader who toggled the header', () => {
    expect(nextTrailOpen(signal(), signal({ answering: true }), true)).toBeNull();
    expect(nextTrailOpen(signal(), signal({ live: false }), true)).toBeNull();
  });

  it('never folds while tools are actively running', () => {
    expect(
      nextTrailOpen(
        signal({ runningTools: true }),
        signal({ answering: true, runningTools: true }),
        false
      )
    ).toBeNull();
  });
});
