import {
  composeExtraSystemInstruction,
  WEB_SEARCH_FORCED_SECTION,
} from '../../services/systemInstructions';
import { useChatStore } from '../../store/useChatStore';
import { useLanguageStore, type Language } from '../../store/useLanguageStore';
import { getWebSearchState } from '../../store/useSearchStore';
import type { CarriedContextManifest } from '../../services/agent/carriedContext';
import { type NativeEnvContext } from '../../services/native/bridge';
import { buildProjectContext } from '../../services/projectContext';
import { getProjectById } from '../../store/useProjectStore';
import {
  type ChatMessage,
  type UserProfile,
} from '../../types';

export interface TurnSystemContext {
  /** Per-turn ephemeral directives appended to [Current turn context] in unified mode. */
  extraSystemInstruction: string;
  projectContext: string | null;
  /** Chat-stable fields placed in the tail of the cached unified system prompt. */
  userName?: string | null;
  talkingStyle?: string | null;
  language?: Language | null;
  /**
   * What the carried block actually contains. Seeded into the turn so the
   * read tools can answer a redundant call with a pointer instead of I/O.
   */
  carriedContext: CarriedContextManifest;
}

interface FrozenTurnTail {
  userName: string | null;
  talkingStyle: string | null;
  language: Language;
  projectContext: string | null;
}

const FROZEN_TAIL_KEY_PREFIX = 'aetheio_turn_tail_v1_';
const FROZEN_NATIVE_ENV_KEY_PREFIX = 'aetheio_native_env_v1_';
const frozenTailBySession = new Map<string, FrozenTurnTail>();
const frozenNativeEnvBySession = new Map<string, NativeEnvContext>();

function loadFrozenTail(sessionId: string): FrozenTurnTail | undefined {
  const cached = frozenTailBySession.get(sessionId);
  if (cached) return cached;
  try {
    if (typeof localStorage === 'undefined') return undefined;
    const raw = localStorage.getItem(FROZEN_TAIL_KEY_PREFIX + sessionId);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as FrozenTurnTail;
    if (parsed && typeof parsed === 'object' && typeof parsed.language === 'string') {
      frozenTailBySession.set(sessionId, parsed);
      return parsed;
    }
  } catch {}
  return undefined;
}

function saveFrozenTail(sessionId: string, tail: FrozenTurnTail): void {
  frozenTailBySession.set(sessionId, tail);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(FROZEN_TAIL_KEY_PREFIX + sessionId, JSON.stringify(tail));
    }
  } catch {}
}

export function loadFrozenNativeEnv(sessionId: string): NativeEnvContext | undefined {
  const cached = frozenNativeEnvBySession.get(sessionId);
  if (cached) return cached;
  try {
    if (typeof localStorage === 'undefined') return undefined;
    const raw = localStorage.getItem(FROZEN_NATIVE_ENV_KEY_PREFIX + sessionId);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as NativeEnvContext;
    if (parsed && typeof parsed === 'object' && typeof parsed.activeRoot === 'string') {
      frozenNativeEnvBySession.set(sessionId, parsed);
      return parsed;
    }
  } catch {}
  return undefined;
}

export function saveFrozenNativeEnv(sessionId: string, env: NativeEnvContext): void {
  frozenNativeEnvBySession.set(sessionId, env);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(FROZEN_NATIVE_ENV_KEY_PREFIX + sessionId, JSON.stringify(env));
    }
  } catch {}
}

export function clearTurnContextCache(sessionId?: string | null): void {
  if (!sessionId) return;
  frozenTailBySession.delete(sessionId);
  frozenNativeEnvBySession.delete(sessionId);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(FROZEN_TAIL_KEY_PREFIX + sessionId);
      localStorage.removeItem(FROZEN_NATIVE_ENV_KEY_PREFIX + sessionId);
    }
  } catch {}
}

export function clearAllTurnContextCaches(): void {
  frozenTailBySession.clear();
  frozenNativeEnvBySession.clear();
  try {
    if (typeof localStorage === 'undefined') return;
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (
        k &&
        (k.startsWith(FROZEN_TAIL_KEY_PREFIX) || k.startsWith(FROZEN_NATIVE_ENV_KEY_PREFIX))
      ) {
        doomed.push(k);
      }
    }
    for (const k of doomed) localStorage.removeItem(k);
  } catch {}
}

export function resetTurnContextCacheForTests(sessionId?: string): void {
  if (sessionId) clearTurnContextCache(sessionId);
  else clearAllTurnContextCaches();
}

export async function buildTurnSystemContext(args: {
  userProfile: UserProfile | null;
  userMessage: ChatMessage;
  sessionId: string;
  projectId?: string | null;
  systemTimeContext: string;
  loadedContextMessages?: ChatMessage[];
}): Promise<TurnSystemContext> {
  const {
    userProfile,
    sessionId,
    projectId,
    systemTimeContext,
  } = args;

  let frozen = sessionId ? loadFrozenTail(sessionId) : undefined;
  if (!frozen) {
    const personalizationInstructions = composeExtraSystemInstruction(userProfile);
    const project = projectId ? getProjectById(projectId) : undefined;
    frozen = {
      userName: userProfile?.name?.trim() || null,
      talkingStyle: personalizationInstructions.trim() || null,
      language: useLanguageStore.getState().language,
      projectContext: project ? buildProjectContext(project) : null,
    };
    if (sessionId) saveFrozenTail(sessionId, frozen);
  }

  const webSearchForced =
    useChatStore.getState().webSearchOn && getWebSearchState().status === 'active'
      ? WEB_SEARCH_FORCED_SECTION
      : '';

  const turnContext = [
    webSearchForced,
    systemTimeContext,
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    extraSystemInstruction: turnContext,
    projectContext: frozen.projectContext,
    userName: frozen.userName,
    talkingStyle: frozen.talkingStyle,
    language: frozen.language,
    carriedContext: { skills: [], workspaceFiles: [], projectFiles: [] },
  };
}
