import { create } from 'zustand';
import { persist } from 'zustand/middleware';


import { DEFAULT_MODEL } from '../config/models';
import { isReasoningLevel, type ReasoningLevel } from '../config/reasoningLevels';
import { MAX_ACTIVE_SKILLS, MAX_DEFAULT_SKILLS, DEFAULT_INITIAL_SKILLS, ALL_SKILLS, getToggleMeta, ToggleableToolId } from '../config/tools';
import type { ChatMessage } from '../types';

// Old model ID used before the migration to xiaomi/mimo-v2.5
const OLD_DEEPSEEK_FLASH_MODEL = 'deepseek/deepseek-v4-flash';

function validSkillIdSet(): Set<string> {
  return new Set(ALL_SKILLS.map((s) => s.id));
}

function sanitizeSkillIds(skillIds: string[]): string[] {
  const valid = validSkillIdSet();
  return skillIds.filter((id) => valid.has(id as any)).slice(0, MAX_DEFAULT_SKILLS);
}

interface ChatStore {
  /**
   * Web search for the CURRENT chat. Mirrors the per-chat toggle lifecycle:
   * off by default in new chats (connecting an engine only makes search
   * *available*), reset when the user starts a new chat, restored from the
   * session when an old one is reopened, and stamped onto the session so the
   * choice survives reloads. The engine + key choice itself lives in
   * useSearchStore and is global — only the on/off switch is per chat.
   */
  webSearchOn: boolean;
  setWebSearchOn: (on: boolean) => void;

  resetToDefaultModel: () => void;

  selectedInteractiveModel: string;
  setSelectedInteractiveModel: (model: string) => void;

  /** Universal reasoning selector level ('auto' = provider default). */
  reasoningLevel: ReasoningLevel;
  setReasoningLevel: (level: ReasoningLevel) => void;

  enabledTools: string[];
  toggleTool: (toolId: string) => boolean;
  clearEnabledTools: () => void;

  defaultSkills: string[];
  setDefaultSkills: (skillIds: string[]) => void;
  toggleDefaultSkill: (skillId: string) => boolean;

  generatingSessionIds: Record<string, boolean>;
  setSessionGenerating: (sessionId: string, isGenerating: boolean) => void;
  clearAllGeneratingSessions: () => void;

  /** Drafts accepted while a reply is running, per chat, in send order. */
  queuedMessages: Record<string, ChatMessage[]>;
  enqueueQueuedMessage: (sessionId: string, message: ChatMessage) => void;
  removeQueuedMessage: (sessionId: string, messageId: string) => void;
  dequeueQueuedMessage: (sessionId: string) => ChatMessage | undefined;
  clearQueuedMessages: (sessionId: string) => void;

  sessionCount: number;
  incrementSessionCount: () => void;
}

function migratePersistedChatState(persistedState: any, version: number): any {
  let state = persistedState;
  if (version < 2) {
    if (state?.selectedInteractiveModel === OLD_DEEPSEEK_FLASH_MODEL) {
      state = { ...state, selectedInteractiveModel: DEFAULT_MODEL };
    }
  }
  if (version < 3) {
    if (state?.isCQEnabled) {
      state = { ...state, isCQEnabled: false };
    }
  }
  if (version < 4) {
    const tools = Array.isArray(state?.enabledTools) ? state.enabledTools : [];
    state = { ...state, enabledTools: tools.filter((t: string) => t !== 'web_search') };
  }
  if (version < 5) {
    if (!Array.isArray(state?.defaultSkills)) {
      state = { ...state, defaultSkills: DEFAULT_INITIAL_SKILLS };
    }
  }
  if (version < 6) {
    if (state && 'enabledTools' in state) {
      state = { ...state, enabledTools: [] };
    }
  }
  if (version < 7) {
    if (state && typeof state === 'object') {
      state = { ...state };
      delete (state as any).isStudyToolsEnabled;
      delete (state as any).isFlashcardEnabled;
      delete (state as any).isMCQEnabled;
      delete (state as any).isCQEnabled;
    }
  }
  if (version < 9) {
    if (state && typeof state === 'object') {
      const p = state as any;
      const legacy = (p.proReasoningLevel || p.turboReasoningLevel) as string | undefined;
      const next: ReasoningLevel = legacy === 'off' ? 'off' : legacy === 'high' ? 'high' : legacy === 'low' ? 'low' : legacy === 'minimal' ? 'minimal' : 'auto';
      state = { ...p, reasoningLevel: isReasoningLevel(p.reasoningLevel) ? p.reasoningLevel : next };
      delete (state as any).turboReasoningLevel;
      delete (state as any).proReasoningLevel;
    }
  }
  if (version < 10) {
    if (state && typeof state === 'object') {
      state = { ...state };
      delete (state as any).appMode;
      delete (state as any).activePresetId;
    }
  }
  return state;
}

function mergePersistedChatState(persisted: unknown, current: ChatStore): ChatStore {
  // Persisted state from before v10 still carries these; never rehydrate them.
  const { appMode: _legacyMode, activePresetId: _legacyPreset, ...p } = (persisted ?? {}) as Partial<ChatStore> & {
    appMode?: unknown;
    activePresetId?: unknown;
  };

  const enabledTools: string[] = [];

  let defaultSkills: string[];
  if (Array.isArray((p as any).defaultSkills)) {
    defaultSkills = sanitizeSkillIds((p as any).defaultSkills as string[]);
  } else {
    defaultSkills = [...current.defaultSkills];
  }

  const reasoningLevel: ReasoningLevel = isReasoningLevel((p as any).reasoningLevel)
    ? ((p as any).reasoningLevel as ReasoningLevel)
    : current.reasoningLevel;

  return {
    ...current,
    ...p,
    // Only an explicit true survives a reload so stale truthy values never enable search.
    webSearchOn: p.webSearchOn === true,
    enabledTools,
    defaultSkills,
    reasoningLevel,
  };
}

export const useChatStore = create<ChatStore>()(
  persist(
    (set, get) => ({
      webSearchOn: false,
      setWebSearchOn: (on) => set({ webSearchOn: Boolean(on) }),

      enabledTools: [],
      toggleTool: (toolId: string) => {
        const state = get();
        const exists = state.enabledTools.includes(toolId);
        if (exists) {
          const nextTools = state.enabledTools.filter((id) => id !== toolId);
          set({ enabledTools: nextTools });
          return true;
        }
        const meta = getToggleMeta(toolId as ToggleableToolId);
        if (!meta) {
          return false;
        }
        if (state.enabledTools.length >= MAX_ACTIVE_SKILLS) {
          return false;
        }
        const nextTools = [...state.enabledTools, toolId];
        set({ enabledTools: nextTools });
        return true;
      },
      clearEnabledTools: () => set({ enabledTools: [] }),

      defaultSkills: DEFAULT_INITIAL_SKILLS,
      setDefaultSkills: (skillIds: string[]) => {
        set({ defaultSkills: sanitizeSkillIds(skillIds) });
      },
      toggleDefaultSkill: (skillId: string) => {
        const state = get();
        if (!validSkillIdSet().has(skillId as any)) return false;

        const exists = state.defaultSkills.includes(skillId);
        if (exists) {
          set({ defaultSkills: state.defaultSkills.filter((id) => id !== skillId) });
          return true;
        }
        if (state.defaultSkills.length >= MAX_DEFAULT_SKILLS) {
          return false;
        }
        set({ defaultSkills: [...state.defaultSkills, skillId] });
        return true;
      },

      resetToDefaultModel: () =>
        set(() => ({
          selectedInteractiveModel: DEFAULT_MODEL,
        })),

      selectedInteractiveModel: DEFAULT_MODEL,
      setSelectedInteractiveModel: (model) => set({ selectedInteractiveModel: model }),

      reasoningLevel: 'auto',
      setReasoningLevel: (level) => set({ reasoningLevel: isReasoningLevel(level) ? level : 'auto' }),

      generatingSessionIds: {},
      setSessionGenerating: (sessionId, isGenerating) =>
        set((state) => {
          if (!sessionId) return state;
          if (Boolean(state.generatingSessionIds[sessionId]) === isGenerating) return state;
          const next = { ...state.generatingSessionIds };
          if (isGenerating) {
            next[sessionId] = true;
          } else {
            delete next[sessionId];
          }
          return { generatingSessionIds: next };
        }),
      clearAllGeneratingSessions: () => set({ generatingSessionIds: {} }),

      queuedMessages: {},
      enqueueQueuedMessage: (sessionId, message) => {
        if (!sessionId || !message?.id) return;
        set((state) => {
          const current = state.queuedMessages[sessionId] ?? [];
          if (current.some((entry) => entry.id === message.id)) return state;
          return {
            queuedMessages: {
              ...state.queuedMessages,
              [sessionId]: [...current, message],
            },
          };
        });
      },
      removeQueuedMessage: (sessionId, messageId) =>
        set((state) => {
          if (!sessionId) return state;
          const current = state.queuedMessages[sessionId];
          if (!current) return state;
          const next = current.filter((message) => message.id !== messageId);
          if (next.length === current.length) return state;
          const queuedMessages = { ...state.queuedMessages };
          if (next.length > 0) queuedMessages[sessionId] = next;
          else delete queuedMessages[sessionId];
          return { queuedMessages };
        }),
      dequeueQueuedMessage: (sessionId) => {
        if (!sessionId) return undefined;
        let next: ChatMessage | undefined;
        set((state) => {
          const current = state.queuedMessages[sessionId];
          if (!current?.length) return state;
          next = current[0];
          const rest = current.slice(1);
          const queuedMessages = { ...state.queuedMessages };
          if (rest.length > 0) queuedMessages[sessionId] = rest;
          else delete queuedMessages[sessionId];
          return { queuedMessages };
        });
        return next;
      },
      clearQueuedMessages: (sessionId) =>
        set((state) => {
          if (!sessionId || !state.queuedMessages[sessionId]) return state;
          const queuedMessages = { ...state.queuedMessages };
          delete queuedMessages[sessionId];
          return { queuedMessages };
        }),

      sessionCount: 0,
      incrementSessionCount: () => set((state) => ({ sessionCount: state.sessionCount + 1 })),
    }),
    {
      name: 'aetheio-chat-store',
      partialize: (state) => ({
        webSearchOn: state.webSearchOn,
        selectedInteractiveModel: state.selectedInteractiveModel,

        reasoningLevel: state.reasoningLevel,
        sessionCount: state.sessionCount,
        defaultSkills: state.defaultSkills,
      }),
      migrate: migratePersistedChatState,
      version: 10,
      merge: mergePersistedChatState,
    }
  )
);
