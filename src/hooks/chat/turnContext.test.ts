import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Sender, type ChatMessage } from '../../types';

const mockChatState = {
  webSearchOn: false,
  enabledTools: [] as string[],
};
const mockSearchState = {
  status: 'off' as 'off' | 'active',
  engine: 'none',
  apiKey: '',
};

vi.mock('../../services/systemInstructions', () => ({
  composeExtraSystemInstruction: vi.fn(() => 'PERSONA'),
  WEB_SEARCH_FORCED_SECTION: '[FORCED WEB SEARCH]',
}));
vi.mock('../../store/useChatStore', () => ({
  useChatStore: { getState: () => mockChatState },
}));
vi.mock('../../store/useSearchStore', () => ({
  getWebSearchState: () => mockSearchState,
}));
let mockLanguage = 'en';
let mockProjectContext: string | null = null;

vi.mock('../../store/useLanguageStore', () => ({
  useLanguageStore: { getState: () => ({ language: mockLanguage }) },
  buildLanguageRule: () => 'Reply in English.',
}));
vi.mock('../../services/projectContext', () => ({
  buildProjectContext: () => mockProjectContext,
}));
vi.mock('../../store/useProjectStore', () => ({
  getProjectById: (id?: string | null) => (id ? { id } : undefined),
}));

import { composeExtraSystemInstruction } from '../../services/systemInstructions';
import {
  buildTurnSystemContext,
  loadFrozenNativeEnv,
  resetTurnContextCacheForTests,
  saveFrozenNativeEnv,
} from './turnContext';

const userMessage: ChatMessage = {
  id: 'u1',
  sender: Sender.USER,
  text: 'hello',
  timestamp: 0,
};

function baseArgs() {
  return {
    userProfile: { name: 'Sam' } as never,
    userMessage,
    sessionId: 's1',
    systemTimeContext: '[TIME] Today is Monday.',
    loadedContextMessages: [],
  };
}

describe('buildTurnSystemContext cache split', () => {
  beforeEach(() => {
    resetTurnContextCacheForTests();
    mockLanguage = 'en';
    mockProjectContext = null;
    vi.mocked(composeExtraSystemInstruction).mockReturnValue('PERSONA');
  });

  it('freezes chat-stable tail fields per sessionId while keeping extraSystemInstruction and carriedContext live', async () => {
    mockProjectContext = 'PROJECT_V1';
    const first = await buildTurnSystemContext({
      ...baseArgs(),
      sessionId: 'freeze-chat',
      projectId: 'p1',
      systemTimeContext: '[TIME] Day 1',
    });

    mockLanguage = 'bn';
    mockProjectContext = 'PROJECT_V2';
    vi.mocked(composeExtraSystemInstruction).mockReturnValue('PERSONA_V2');

    const second = await buildTurnSystemContext({
      ...baseArgs(),
      userProfile: { name: 'Changed Name' } as never,
      sessionId: 'freeze-chat',
      projectId: 'p1',
      systemTimeContext: '[TIME] Day 2',
    });

    expect(second.userName).toBe(first.userName);
    expect(second.talkingStyle).toBe(first.talkingStyle);
    expect(second.language).toBe(first.language);
    expect(second.projectContext).toBe(first.projectContext);
    expect(second.extraSystemInstruction).toContain('[TIME] Day 2');
    expect(second.carriedContext).toEqual({ skills: [], workspaceFiles: [], projectFiles: [] });
  });

  it('restores frozen tail from localStorage across app reloads', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      get length() { return store.size; },
    });
    try {
      const first = await buildTurnSystemContext({
        ...baseArgs(),
        sessionId: 'reload-chat',
      });
      // Simulate reload: clear only the in-memory map by re-seeding localStorage
      // after reset, or verify localStorage was written and survives memory clear.
      const savedRaw = store.get('aetheio_turn_tail_v1_reload-chat');
      expect(savedRaw).toBeTruthy();
      resetTurnContextCacheForTests();
      store.set('aetheio_turn_tail_v1_reload-chat', savedRaw!);

      mockLanguage = 'bn';
      vi.mocked(composeExtraSystemInstruction).mockReturnValue('PERSONA_V2');

      const reloaded = await buildTurnSystemContext({
        ...baseArgs(),
        userProfile: { name: 'Reloaded Name' } as never,
        sessionId: 'reload-chat',
      });

      expect(reloaded.userName).toBe(first.userName);
      expect(reloaded.talkingStyle).toBe(first.talkingStyle);
      expect(reloaded.language).toBe(first.language);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('persists and restores frozenNativeEnv per sessionId across reloads', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      get length() { return store.size; },
    });
    try {
      const env = {
        platform: 'win32',
        osRelease: '10.0',
        arch: 'x64',
        shellKind: 'pwsh' as const,
        shellName: 'PowerShell 7',
        homeDir: 'C:\\Users\\test',
        activeRoot: 'C:\\repo',
        activeName: 'repo',
        isAttachedFolder: true,
        allowCommands: true,
        git: { isRepo: true, branch: 'main', detached: false, unborn: false, hasChanges: false, branches: ['main'] },
        repoInstructions: [{ filename: 'AGENTS.md', path: 'C:\\repo\\AGENTS.md', content: 'Rule v1' }],
      };
      saveFrozenNativeEnv('env-chat', env);
      const savedRaw = store.get('aetheio_native_env_v1_env-chat');
      expect(savedRaw).toBeTruthy();

      resetTurnContextCacheForTests();
      expect(loadFrozenNativeEnv('env-chat')).toBeUndefined();

      store.set('aetheio_native_env_v1_env-chat', savedRaw!);
      expect(loadFrozenNativeEnv('env-chat')).toEqual(env);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
