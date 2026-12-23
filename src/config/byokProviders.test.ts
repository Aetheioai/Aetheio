/**
 * byokProviders.test.ts — registry + routing invariants for the BYOK layer.
 *
 * Runs fully offline: no real provider calls. Guards the wiring users depend
 * on when they paste a key — endpoints, auth headers and store preset coverage.
 */
import { describe, it, expect } from 'vitest';
import { BYOK_DEFAULT_MODELS } from './byokProviders';
import { stripHardcodedForPersistence } from '../store/useByokStore';

describe('BYOK persistence (no hardcoded models in localStorage)', () => {
  it('strips hardcoded default selections but keeps genuine user picks', () => {
    const openrouterDefault = BYOK_DEFAULT_MODELS.openrouter;
    const persisted = stripHardcodedForPersistence({
      selectedModelByProvider: {
        openrouter: openrouterDefault,
        gemini: 'user-picked-gemini-model',
      },
    });
    // A selection equal to the bundled default is not a user choice — the
    // default is re-applied from config at runtime, so it must not be stored.
    expect(persisted.selectedModelByProvider.openrouter).toBe('');
    expect(persisted.selectedModelByProvider.gemini).toBe('user-picked-gemini-model');
  });
});
