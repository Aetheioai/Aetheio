// Local-first device prefs; free-text custom instructions live on the profile instead so they follow the account.
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  DEFAULT_PERSONALIZATION_STYLE,
  type PersonalizationStyle,
  type SliderLevel,
  type StylePresetId,
  type StyleSliderId,
} from '../config/personalStyle';

interface PersonalizationStore extends PersonalizationStyle {
  setPreset: (preset: StylePresetId) => void;
  setSlider: (slider: StyleSliderId, level: SliderLevel) => void;
  resetStyle: () => void;
}

export const usePersonalizationStore = create<PersonalizationStore>()(
  persist(
    (set) => ({
      ...DEFAULT_PERSONALIZATION_STYLE,
      setPreset: (preset) => set({ preset }),
      setSlider: (slider, level) => set({ [slider]: level } as Partial<PersonalizationStore>),
      resetStyle: () => set({ ...DEFAULT_PERSONALIZATION_STYLE }),
    }),
    {
      name: 'aetheio-personalization-store',
      version: 1,
    }
  )
);
