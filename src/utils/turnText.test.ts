import { describe, expect, it } from 'vitest';
import {
  appendTurnText,
  beginTurnToolStep,
  confirmTurnPassAnswer,
  createTurnTextState,
  finalizeTurnText,
  resolveLiveTurnFields,
} from './turnText';

describe('turn text segmentation', () => {
  it('keeps a tool-free turn whole', () => {
    const state = createTurnTextState();
    appendTurnText(state, 'Here is the answer');
    appendTurnText(state, ' in two chunks.');
    expect(finalizeTurnText(state)).toEqual({
      answer: 'Here is the answer in two chunks.',
      notes: [],
    });
  });

  it('moves the lead-in narration into the round that follows it', () => {
    const state = createTurnTextState();
    appendTurnText(state, "I'll build the page now.");
    expect(beginTurnToolStep(state, 1)).toBe(true);
    expect(state.segment).toBe('');
    appendTurnText(state, 'Now I will verify it.');
    expect(beginTurnToolStep(state, 2)).toBe(true);
    appendTurnText(state, 'Built and verified.');

    const { answer, notes } = finalizeTurnText(state);
    expect(answer).toBe('Built and verified.');
    // Every note carries the wall-clock moment its round opened, so the trail
    // can time the steps.
    expect(notes.map(({ step, text }) => ({ step, text }))).toEqual([
      { step: 1, text: "I'll build the page now." },
      { step: 2, text: 'Now I will verify it.' },
    ]);
    expect(notes.every((note) => typeof note.at === 'number' && note.at > 0)).toBe(true);
  });

  it('captures a round once, not on every tool event in the batch', () => {
    const state = createTurnTextState();
    appendTurnText(state, 'Checking the project.');
    expect(beginTurnToolStep(state, 1)).toBe(true);
    expect(beginTurnToolStep(state, 1)).toBe(false);
    appendTurnText(state, 'All checks passed.');
    expect(finalizeTurnText(state).notes).toHaveLength(1);
    expect(finalizeTurnText(state).answer).toBe('All checks passed.');
  });

  it('does not invent a note when a round starts mid-stream', () => {
    const state = createTurnTextState();
    expect(beginTurnToolStep(state, 1)).toBe(false);
    appendTurnText(state, 'Final.');
    expect(finalizeTurnText(state)).toEqual({ answer: 'Final.', notes: [] });
  });

  it('treats round zero as a real first round', () => {
    const state = createTurnTextState();
    appendTurnText(state, 'Narration.');
    expect(beginTurnToolStep(state, 0)).toBe(true);
    const [{ step, text }] = finalizeTurnText(state).notes;
    expect({ step, text }).toEqual({ step: 0, text: 'Narration.' });
  });
});

describe('live mid-turn narration staging', () => {
  it('streams plain chat directly to text when no thought or tools are active', () => {
    const state = createTurnTextState();
    appendTurnText(state, 'Hello there!');
    expect(
      resolveLiveTurnFields(state, { hasThought: false, hasTools: false, anyToolRunning: false })
    ).toEqual({ text: 'Hello there!', liveNote: undefined });
  });

  it('keeps short mid-turn notes in liveNote instead of leaking to chat text', () => {
    const state = createTurnTextState();
    appendTurnText(state, 'Let me check the package.json first.');
    expect(
      resolveLiveTurnFields(state, { hasThought: true, hasTools: false, anyToolRunning: false })
    ).toEqual({ text: '', liveNote: 'Let me check the package.json first.' });

    // Committing into tool round clears liveNote without ever flashing in text.
    beginTurnToolStep(state, 1);
    expect(
      resolveLiveTurnFields(state, { hasThought: true, hasTools: true, anyToolRunning: true })
    ).toEqual({ text: '', liveNote: undefined });
  });

  it('promotes short final replies when the pass ends without tool calls', () => {
    const state = createTurnTextState();
    appendTurnText(state, 'Checking files.');
    beginTurnToolStep(state, 1);
    appendTurnText(state, 'Done, updated the file.');
    expect(
      resolveLiveTurnFields(state, { hasThought: true, hasTools: true, anyToolRunning: false })
    ).toEqual({ text: '', liveNote: 'Done, updated the file.' });

    confirmTurnPassAnswer(state);
    expect(
      resolveLiveTurnFields(state, { hasThought: true, hasTools: true, anyToolRunning: false })
    ).toEqual({ text: 'Done, updated the file.', liveNote: undefined });
  });

  it('streams substantial structured replies immediately once tools finish', () => {
    const state = createTurnTextState();
    beginTurnToolStep(state, 1);
    appendTurnText(state, '## Summary\n\nEverything built cleanly.');
    // While a tool is still running, never leak.
    expect(
      resolveLiveTurnFields(state, { hasThought: true, hasTools: true, anyToolRunning: true })
    ).toEqual({ text: '', liveNote: '## Summary\n\nEverything built cleanly.' });

    // Once tools finish, a structured heading promotes directly to chat text.
    expect(
      resolveLiveTurnFields(state, { hasThought: true, hasTools: true, anyToolRunning: false })
    ).toEqual({ text: '## Summary\n\nEverything built cleanly.', liveNote: undefined });
  });
});

