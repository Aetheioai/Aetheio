import { create } from 'zustand';
import { persist } from 'zustand/middleware';

// ── Context window user settings ─────────────────────────────────────────────
// Single global context window setting with automatic compaction at 82%.

export const CONTEXT_WINDOW_PRESETS = [128_000, 272_000, 512_000, 1_000_000] as const;
export type ContextWindowPreset = (typeof CONTEXT_WINDOW_PRESETS)[number] | 'custom';

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 272_000;
export const COMPACTION_TRIGGER_RATIO = 0.82;

export const CONTEXT_LIMITS = {
  contextWindowTokens: { min: 32_000, max: 2_000_000, step: 1_000 },
} as const;

export interface ContextSettings {
  contextWindowPreset: ContextWindowPreset;
  /** Custom context window (tokens). Used when contextWindowPreset === 'custom'. */
  customContextTokens: number;
}

const CONTEXT_DEFAULTS: ContextSettings = {
  contextWindowPreset: DEFAULT_CONTEXT_WINDOW_TOKENS,
  customContextTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
};

const clamp = (v: number, min: number, max: number): number => {
  if (!Number.isFinite(v)) return DEFAULT_CONTEXT_WINDOW_TOKENS;
  return Math.min(max, Math.max(min, Math.round(v)));
};

function isPresetValue(value: unknown): value is (typeof CONTEXT_WINDOW_PRESETS)[number] {
  return (
    typeof value === 'number' &&
    (CONTEXT_WINDOW_PRESETS as readonly number[]).includes(value)
  );
}

export function sanitizeContextSettings(raw: unknown): ContextSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const { min, max } = CONTEXT_LIMITS.contextWindowTokens;

  if (s.contextWindowPreset === 'custom') {
    const rawCustom =
      typeof s.customContextTokens === 'number'
        ? s.customContextTokens
        : DEFAULT_CONTEXT_WINDOW_TOKENS;
    return {
      contextWindowPreset: 'custom',
      customContextTokens: clamp(rawCustom, min, max),
    };
  }

  if (isPresetValue(s.contextWindowPreset)) {
    const rawCustom =
      typeof s.customContextTokens === 'number'
        ? s.customContextTokens
        : s.contextWindowPreset;
    return {
      contextWindowPreset: s.contextWindowPreset,
      customContextTokens: clamp(rawCustom, min, max),
    };
  }

  // Legacy v1 migration: `{ contextMode: 'manual', customContextTokens }`
  if (s.contextMode === 'manual' && typeof s.customContextTokens === 'number') {
    const clamped = clamp(s.customContextTokens, min, max);
    return {
      contextWindowPreset: isPresetValue(clamped) ? clamped : 'custom',
      customContextTokens: clamped,
    };
  }

  return { ...CONTEXT_DEFAULTS };
}

export function resolveConfiguredContextWindow(
  s: Pick<ContextSettings, 'contextWindowPreset' | 'customContextTokens'>
): number {
  if (s.contextWindowPreset === 'custom') {
    return clamp(
      s.customContextTokens,
      CONTEXT_LIMITS.contextWindowTokens.min,
      CONTEXT_LIMITS.contextWindowTokens.max
    );
  }
  return isPresetValue(s.contextWindowPreset)
    ? s.contextWindowPreset
    : DEFAULT_CONTEXT_WINDOW_TOKENS;
}

export function getConfiguredContextWindow(): number {
  return resolveConfiguredContextWindow(useContextStore.getState());
}

interface ContextStore extends ContextSettings {
  set: (patch: Partial<ContextSettings>) => void;
  resetDefaults: () => void;
}

export const useContextStore = create<ContextStore>()(
  persist(
    (set) => ({
      ...CONTEXT_DEFAULTS,
      set: (patch) =>
        set((state) => ({ ...sanitizeContextSettings({ ...state, ...patch }) })),
      resetDefaults: () => set({ ...CONTEXT_DEFAULTS }),
    }),
    {
      name: 'aetheio-context-store',
      version: 2,
      partialize: (state) => ({
        contextWindowPreset: state.contextWindowPreset,
        customContextTokens: state.customContextTokens,
      }),
      migrate: (persisted: unknown) => sanitizeContextSettings(persisted),
      merge: (persisted, current) => ({
        ...current,
        ...sanitizeContextSettings(persisted),
      }),
    }
  )
);
