import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type Language =
  | 'english'
  | 'bangla'
  | 'arabic'
  | 'chinese'
  | 'french'
  | 'german'
  | 'hindi'
  | 'italian'
  | 'japanese'
  | 'korean'
  | 'portuguese'
  | 'russian'
  | 'spanish'
  | 'turkish'
  | 'urdu';

export const LANGUAGE_NAMES: Record<Language, string> = {
  english: 'English',
  bangla: 'বাংলা (Bangla)',
  arabic: 'العربية (Arabic)',
  chinese: '中文 (Chinese)',
  french: 'Français (French)',
  german: 'Deutsch (German)',
  hindi: 'हिन्दी (Hindi)',
  italian: 'Italiano (Italian)',
  japanese: '日本語 (Japanese)',
  korean: '한국어 (Korean)',
  portuguese: 'Português (Portuguese)',
  russian: 'Русский (Russian)',
  spanish: 'Español (Spanish)',
  turkish: 'Türkçe (Turkish)',
  urdu: 'اردو (Urdu)',
};

export const LANGUAGE_INSTRUCTIONS: Record<Language, { instruction: string; behavior: string }> = {
  english: {
    instruction: 'Professional, clear English.',
    behavior: 'You normally respond in English; follow an explicit request to use another language.',
  },
  bangla: {
    instruction: 'Professional, clear Bangla (Bengali). Use Bengali script.',
    behavior: 'You normally respond in Bangla (Bengali); follow an explicit request to use another language.',
  },
  arabic: {
    instruction: 'Professional, clear Arabic. Use Arabic script.',
    behavior: 'You normally respond in Arabic; follow an explicit request to use another language.',
  },
  chinese: {
    instruction: 'Professional, clear Chinese. Use Chinese characters.',
    behavior: 'You normally respond in Chinese; follow an explicit request to use another language.',
  },
  french: {
    instruction: 'Professional, clear French.',
    behavior: 'You normally respond in French; follow an explicit request to use another language.',
  },
  german: {
    instruction: 'Professional, clear German.',
    behavior: 'You normally respond in German; follow an explicit request to use another language.',
  },
  hindi: {
    instruction: 'Professional, clear Hindi. Use Devanagari script.',
    behavior: 'You normally respond in Hindi; follow an explicit request to use another language.',
  },
  italian: {
    instruction: 'Professional, clear Italian.',
    behavior: 'You normally respond in Italian; follow an explicit request to use another language.',
  },
  japanese: {
    instruction: 'Professional, clear Japanese. Use Japanese script (kanji, hiragana, katakana).',
    behavior: 'You normally respond in Japanese; follow an explicit request to use another language.',
  },
  korean: {
    instruction: 'Professional, clear Korean. Use Hangul script.',
    behavior: 'You normally respond in Korean; follow an explicit request to use another language.',
  },
  portuguese: {
    instruction: 'Professional, clear Portuguese.',
    behavior: 'You normally respond in Portuguese; follow an explicit request to use another language.',
  },
  russian: {
    instruction: 'Professional, clear Russian. Use Cyrillic script.',
    behavior: 'You normally respond in Russian; follow an explicit request to use another language.',
  },
  spanish: {
    instruction: 'Professional, clear Spanish.',
    behavior: 'You normally respond in Spanish; follow an explicit request to use another language.',
  },
  turkish: {
    instruction: 'Professional, clear Turkish.',
    behavior: 'You normally respond in Turkish; follow an explicit request to use another language.',
  },
  urdu: {
    instruction: 'Professional, clear Urdu. Use Urdu script (Nastaliq).',
    behavior: 'You normally respond in Urdu; follow an explicit request to use another language.',
  },
};

/**
 * Languages a weak/cheap model is most likely to confuse with the selected
 * one — shared script families or strong geographic/lexical overlap (e.g.
 * Bangla vs Hindi/Urdu). Naming them explicitly in the prompt costs a few
 * tokens and stops drift that "write in Bangla" alone cannot.
 */
const CONFUSABLE_LANGUAGES: Partial<Record<Language, string[]>> = {
  bangla: ['Hindi', 'Urdu'],
  hindi: ['Bangla', 'Urdu'],
  urdu: ['Hindi', 'Bangla'],
  arabic: ['Urdu'],
};

/**
 * Builds the output-language rule embedded in the system prompt (right after
 * the skills, i.e. close to the end where weak models pay most attention).
 *
 * The chosen language is a DEFAULT, not a hard restriction. The guard stops
 * unprompted drift (the failure mode of weak models), while an explicit user
 * request for another language must always win — including translation,
 * quoting, or writing a document in that language.
 */
export function buildLanguageRule(language: Language): string {
  const meta = LANGUAGE_INSTRUCTIONS[language] || LANGUAGE_INSTRUCTIONS.english;
  const name = LANGUAGE_NAMES[language];
  const confusable = CONFUSABLE_LANGUAGES[language];
  const guard = confusable && confusable.length > 0
    ? ` Default to ${name} and keep each reply in ${name}; do not drift into ${confusable.join(', ')} or any other language on your own.`
    : ` Default to ${name} and keep each reply in ${name}; do not drift into another language on your own.`;
  return (
    `${meta.instruction}${guard} ` +
    `The language setting is a DEFAULT, not a restriction: when the user explicitly asks you to reply, translate, quote, or write a document in a different language ` +
    `(for example "reply in Bengali", "translate to Arabic", "write it in French"), do that fully for that content even though ${name} is selected. ` +
    `Never refuse such a request or force ${name} against it.`
  );
}

/**
 * One-line directive appended to the CURRENT user message at request time
 * (never persisted into chat history). The final user message is the single
 * strongest attention anchor for small/cheap models — repeating the output
 * language there stops them drifting to another language mid-conversation,
 * which the distant system prompt alone often cannot. The "unless explicitly
 * asked" clause keeps this default from overriding a language request in the
 * current message. English is skipped: the app's default already matches, and
 * skipping keeps English-only chats clean.
 */
export function buildTurnLanguageDirective(language: Language): string {
  if (language === 'english') return '';
  const name = LANGUAGE_NAMES[language];
  const confusable = CONFUSABLE_LANGUAGES[language];
  const avoid = confusable && confusable.length > 0
    ? ` Otherwise do not use ${confusable.join(', ')} or another language.`
    : ' Otherwise do not use another language.';
  return `\n\n[Language rule] Reply entirely in ${name} unless this message explicitly asks for a different language.${avoid}`;
}

function isValidLanguage(lang: unknown): lang is Language {
  return typeof lang === 'string' && Object.prototype.hasOwnProperty.call(LANGUAGE_NAMES, lang);
}

interface LanguageState {
  language: Language;
  setLanguage: (lang: Language) => void;
}

export const useLanguageStore = create<LanguageState>()(
  persist(
    (set) => ({
      language: 'english',
      setLanguage: (lang) => set({ language: isValidLanguage(lang) ? lang : 'english' }),
    }),
    {
      name: 'aetheio-language-storage',
      merge: (persisted, current) => {
        const saved = (persisted || {}) as Partial<LanguageState>;
        return {
          ...current,
          language: isValidLanguage(saved.language) ? saved.language : current.language,
        };
      },
    }
  )
);
