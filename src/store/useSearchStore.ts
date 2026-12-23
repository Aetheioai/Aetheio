/**
 * Web-search engine selection and encrypted keys.
 * Switching engines deactivates the previous one so two half-configured
 * engines cannot fire tool calls.
 */

import { create } from 'zustand';
import { persist, type PersistStorage, type StorageValue } from 'zustand/middleware';
import {
  SEARCH_ENGINE_IDS,
  SEARCH_ENGINES,
  getSearchEngine,
  type SearchEngineId,
  type SearchEngineKeyCheck,
} from '../config/searchProviders';
import { encryptApiKey, type ValidationStatus } from './useByokStore';
import { decryptStoredApiKey, forgetUndecryptableCiphertext, preservedCiphertext } from './byokVault';
import { useChatStore } from './useChatStore';

interface SearchEngineState {
  apiKey: string;
  validationStatus: ValidationStatus;
  validationError: string | null;
}

interface SearchStore {
  engine: SearchEngineId | null;
  maxResults: number;
  engines: Record<SearchEngineId, SearchEngineState>;

  setEngine: (id: SearchEngineId) => void;
  setMaxResults: (maxResults: number) => void;
  setApiKey: (id: SearchEngineId, apiKey: string) => void;
  clearApiKey: (id: SearchEngineId) => void;
  clearAllApiKeys: () => void;
  validateKey: (id: SearchEngineId) => Promise<boolean>;
}

const STORAGE_KEY = 'aetheio-search-store';
const VALIDATION_TIMEOUT_MS = 15_000;

function emptyEngineState(): SearchEngineState {
  return { apiKey: '', validationStatus: 'idle', validationError: null };
}

function emptyEngines(): Record<SearchEngineId, SearchEngineState> {
  return SEARCH_ENGINE_IDS.reduce((acc, id) => {
    acc[id] = emptyEngineState();
    return acc;
  }, {} as Record<SearchEngineId, SearchEngineState>);
}

/** Serializes writes so an older snapshot can never land after a newer one. */
let writeChain: Promise<void> = Promise.resolve();

export function flushSearchStorageWrites(): Promise<void> {
  return writeChain;
}

function backupKey(name: string): string {
  return `${name}:backup`;
}

export const searchEncryptedStorage: PersistStorage<any> = {
  getItem: async (name: string): Promise<StorageValue<any> | null> => {
    if (typeof localStorage === 'undefined') return null;
    for (const key of [name, backupKey(name)]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const parsed: StorageValue<any> = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') continue;
        const engines = parsed?.state?.engines;
        if (engines && typeof engines === 'object') {
          for (const id of Object.keys(engines)) {
            const entry = engines[id];
            if (entry && typeof entry.apiKey === 'string' && entry.apiKey) {
              entry.apiKey = await decryptStoredApiKey(name, id, entry.apiKey);
            }
            // A validation result is a statement about a key we no longer have,
            // so never restore a 'valid' badge from storage.
            if (entry) {
              if (!entry.apiKey) {
                entry.validationStatus = 'idle';
                entry.validationError = null;
              } else if (entry.validationStatus === 'validating') {
                entry.validationStatus = 'idle';
              }
            }
          }
        }
        return parsed;
      } catch {
        // Try backup snapshot
      }
    }
    return null;
  },
  setItem: (name: string, value: StorageValue<any>): Promise<void> => {
    const run = writeChain.then(() => doWrite(name, value)).catch((err) => {
      console.warn('[useSearchStore] Failed to save search settings:', err);
    });
    writeChain = run.then(() => undefined);
    return run;
  },
  removeItem: (name: string): void => {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(name);
        localStorage.removeItem(backupKey(name));
      } catch {}
    }
    forgetUndecryptableCiphertext(name);
  },
};

async function doWrite(name: string, value: StorageValue<any>): Promise<void> {
  if (typeof localStorage === 'undefined') return;
  const stateToSave = JSON.parse(JSON.stringify(value));
  const engines = stateToSave?.state?.engines;
  if (engines && typeof engines === 'object') {
    for (const id of Object.keys(engines)) {
      const entry = engines[id];
      if (!entry || typeof entry.apiKey !== 'string') continue;
      if (entry.apiKey.trim()) {
        const encrypted = await encryptApiKey(entry.apiKey.trim());
        if (encrypted) {
          forgetUndecryptableCiphertext(name, id);
          entry.apiKey = encrypted;
        } else {
          entry.apiKey = preservedCiphertext(name, id) ?? '';
        }
        continue;
      }
      const preserved = preservedCiphertext(name, id);
      if (preserved) entry.apiKey = preserved;
    }
  }
  const serialized = JSON.stringify(stateToSave);
  try {
    const current = localStorage.getItem(name);
    if (current !== null) {
      JSON.parse(current);
      localStorage.setItem(backupKey(name), current);
    }
  } catch {}
  try {
    localStorage.setItem(name, serialized);
  } catch (err) {
    try {
      localStorage.removeItem(backupKey(name));
      localStorage.setItem(name, serialized);
      return;
    } catch {}
    throw err;
  }
}

async function probeEngine(id: SearchEngineId, apiKey: string): Promise<SearchEngineKeyCheck> {
  const def = getSearchEngine(id);
  if (!def) return { ok: false, error: 'Unknown search engine' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VALIDATION_TIMEOUT_MS);
  try {
    return await def.validateKey(apiKey, controller.signal);
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    return { ok: false, error: aborted ? 'The request timed out' : err?.message || 'Network error' };
  } finally {
    clearTimeout(timer);
  }
}

export const useSearchStore = create<SearchStore>()(
  persist(
    (set, get) => ({
      engine: null,
      maxResults: 5,
      engines: emptyEngines(),

      setEngine: (id) => {
        if (!SEARCH_ENGINES[id]) return;
        set((state) => ({
          engine: id,
          engines: {
            ...state.engines,
            [id]: { ...state.engines[id], validationError: state.engines[id]?.validationError ?? null },
          },
        }));
      },

      setMaxResults: (maxResults) =>
        set({ maxResults: Math.min(Math.max(Math.round(maxResults) || 5, 1), 10) }),

      setApiKey: (id, apiKey) => {
        const next = (apiKey || '').trim();
        set((state) => ({
          engines: {
            ...state.engines,
            [id]: {
              apiKey: next,
              validationStatus: 'idle' as ValidationStatus,
              validationError: null,
            },
          },
        }));
        // Saving a key for an engine the user has not activated yet makes that
        // engine the active one — otherwise the key silently does nothing.
        if (next && get().engine === null) {
          set({ engine: id });
        }
      },

      clearApiKey: (id) => set((state) => ({ engines: { ...state.engines, [id]: emptyEngineState() } })),

      clearAllApiKeys: () => set({ engines: emptyEngines() }),

      validateKey: async (id) => {
        const apiKey = (get().engines[id]?.apiKey || '').trim();
        if (!apiKey) {
          set((state) => ({
            engines: {
              ...state.engines,
              [id]: { ...emptyEngineState(), validationStatus: 'invalid', validationError: 'Add an API key first' },
            },
          }));
          return false;
        }
        set((state) => ({
          engines: { ...state.engines, [id]: { ...state.engines[id], validationStatus: 'validating', validationError: null } },
        }));
        const result = await probeEngine(id, apiKey);
        if (get().engines[id]?.apiKey !== apiKey) return false;
        set((state) => ({
          engines: {
            ...state.engines,
            [id]: {
              ...state.engines[id],
              validationStatus: result.ok ? 'valid' : 'invalid',
              validationError: result.ok ? null : result.error || 'Key check failed',
            },
          },
        }));
        return result.ok;
      },
    }),
    {
      name: STORAGE_KEY,
      version: 1,
      storage: searchEncryptedStorage,
      /**
       * Fill in engines added after a user's last save. zustand's default merge
       * is shallow, so a persisted `engines` map would otherwise replace the
       * whole object and leave a newly added engine undefined for exactly the
       * users who have been around longest.
       */
      merge: (persisted, current) => {
        const saved = (persisted || {}) as Partial<SearchStore>;
        return {
          ...current,
          ...saved,
          engines: SEARCH_ENGINE_IDS.reduce((acc, id) => {
            acc[id] = { ...emptyEngineState(), ...(saved.engines?.[id] || {}) };
            return acc;
          }, {} as Record<SearchEngineId, SearchEngineState>),
        };
      },
      partialize: (state) => ({
        engine: state.engine,
        maxResults: state.maxResults,
        engines: state.engines,
      }) as any,
    }
  )
);

export function getActiveSearchEngine(): SearchEngineId | null {
  const { engine } = useSearchStore.getState();
  return engine && SEARCH_ENGINES[engine] ? engine : null;
}

interface WebSearchState {
  engine: SearchEngineId | null;
  status: 'active' | 'unconfigured';
  configured: boolean;
  forced: boolean;
}

export function getWebSearchState(): WebSearchState {
  const { engine, engines } = useSearchStore.getState();
  const selected = engine && SEARCH_ENGINES[engine] ? engine : null;
  const configured = Boolean(selected && (engines[selected]?.apiKey || '').trim());
  const forced = Boolean(useChatStore.getState().webSearchOn);
  return {
    engine: selected,
    configured,
    forced,
    status: configured ? 'active' : 'unconfigured',
  };
}

/**
 * Deliberately independent of the per-chat force switch: a connected engine
 * is always callable, and the model judges when to use it.
 */
export function isWebSearchReady(): boolean {
  return getWebSearchState().configured;
}

/** TinyFish is the only engine whose key unlocks page fetching. */
export function isTinyFishReady(): boolean {
  const { engine, engines } = useSearchStore.getState();
  return engine === 'tinyfish' && Boolean((engines.tinyfish?.apiKey || '').trim());
}

export function resetSearchStoreForTests(): void {
  useSearchStore.setState({ engine: null, maxResults: 5, engines: emptyEngines() });
  useChatStore.setState({ webSearchOn: false });
}
