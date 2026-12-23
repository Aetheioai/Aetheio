/**
 * useImageSearchStore.ts — API keys for image-search providers.
 *
 * Mirrors the web-search store's BYOK model: the user's own key, encrypted at
 * rest with the same AES-GCM vault the provider keys use. Kept separate from
 * useSearchStore because image providers have no "one active engine" toggle —
 * Wikimedia Commons always works without a key and Pixabay simply adds to it.
 */

import { create } from 'zustand';
import { persist, type PersistStorage, type StorageValue } from 'zustand/middleware';
import { encryptApiKey, type ValidationStatus } from './useByokStore';
import { decryptStoredApiKey, forgetUndecryptableCiphertext, preservedCiphertext } from './byokVault';

type ImageProviderId = 'pixabay';

interface ImageProviderState {
  apiKey: string;
  validationStatus: ValidationStatus;
  validationError: string | null;
}

interface ImageSearchStore {
  providers: Record<ImageProviderId, ImageProviderState>;
  setApiKey: (id: ImageProviderId, apiKey: string) => void;
  clearApiKey: (id: ImageProviderId) => void;
  clearAllApiKeys: () => void;
  validateKey: (id: ImageProviderId) => Promise<boolean>;
}

const STORAGE_KEY = 'aetheio-image-search-store';
const VALIDATION_TIMEOUT_MS = 15_000;
const PIXABAY_API = 'https://pixabay.com/api/';

function emptyProviderState(): ImageProviderState {
  return { apiKey: '', validationStatus: 'idle', validationError: null };
}

function emptyProviders(): Record<ImageProviderId, ImageProviderState> {
  return { pixabay: emptyProviderState() };
}

let writeChain: Promise<void> = Promise.resolve();

export function flushImageSearchStorageWrites(): Promise<void> {
  return writeChain;
}

function backupKey(name: string): string {
  return `${name}:backup`;
}

function encryptProviders(storeName: string, stateToSave: any): Promise<void> {
  const providers = stateToSave?.state?.providers;
  if (!providers || typeof providers !== 'object') return Promise.resolve();
  const jobs: Promise<void>[] = [];
  for (const id of Object.keys(providers)) {
    const entry = providers[id];
    if (!entry || typeof entry.apiKey !== 'string') continue;
    if (!entry.apiKey.trim()) {
      // An unreadable key keeps its ciphertext instead of being blanked.
      const preserved = preservedCiphertext(storeName, id);
      if (preserved) entry.apiKey = preserved;
      continue;
    }
    entry.apiKey = entry.apiKey.trim();
    jobs.push(
      encryptApiKey(entry.apiKey).then((encrypted) => {
        if (encrypted) {
          forgetUndecryptableCiphertext(storeName, id);
          entry.apiKey = encrypted;
        } else {
          entry.apiKey = preservedCiphertext(storeName, id) ?? '';
        }
      })
    );
  }
  return Promise.all(jobs).then(() => undefined);
}

const imageSearchEncryptedStorage: PersistStorage<any> = {
  getItem: async (name: string): Promise<StorageValue<any> | null> => {
    if (typeof localStorage === 'undefined') return null;
    for (const key of [name, backupKey(name)]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const parsed: StorageValue<any> = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') continue;
        const providers = parsed?.state?.providers;
        if (providers && typeof providers === 'object') {
          for (const id of Object.keys(providers)) {
            const entry = providers[id];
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
    const run = writeChain
      .then(async () => {
        if (typeof localStorage === 'undefined') return;
        const stateToSave = JSON.parse(JSON.stringify(value));
        await encryptProviders(name, stateToSave);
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
      })
      .catch((err) => {
        console.warn('[useImageSearchStore] Failed to save image search settings:', err);
      });
    writeChain = run.then(() => undefined) as Promise<void>;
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

async function probePixabay(apiKey: string): Promise<{ ok: boolean; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VALIDATION_TIMEOUT_MS);
  try {
    // Pixabay has no dedicated validation endpoint; a minimal real search is
    // the check. per_page's documented minimum is 3.
    const params = new URLSearchParams({ key: apiKey, q: 'sunset', image_type: 'photo', per_page: '3' });
    const res = await fetch(`${PIXABAY_API}?${params.toString()}`, { signal: controller.signal });
    if (res.ok) return { ok: true };
    return {
      ok: false,
      error: res.status === 400 || res.status === 401 ? 'Pixabay rejected this key' : `Pixabay returned status ${res.status}`,
    };
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    return { ok: false, error: aborted ? 'The request timed out' : err?.message || 'Network error' };
  } finally {
    clearTimeout(timer);
  }
}

export const useImageSearchStore = create<ImageSearchStore>()(
  persist(
    (set, get) => ({
      providers: emptyProviders(),

      setApiKey: (id, apiKey) =>
        set((state) => ({
          providers: {
            ...state.providers,
            [id]: { apiKey: (apiKey || '').trim(), validationStatus: 'idle' as ValidationStatus, validationError: null },
          },
        })),

      clearApiKey: (id) => set((state) => ({ providers: { ...state.providers, [id]: emptyProviderState() } })),

      clearAllApiKeys: () => set({ providers: emptyProviders() }),

      validateKey: async (id) => {
        const apiKey = (get().providers[id]?.apiKey || '').trim();
        if (!apiKey) {
          set((state) => ({
            providers: {
              ...state.providers,
              [id]: { ...emptyProviderState(), validationStatus: 'invalid' as ValidationStatus, validationError: 'Add an API key first' },
            },
          }));
          return false;
        }
        set((state) => ({
          providers: { ...state.providers, [id]: { ...state.providers[id], validationStatus: 'validating' as ValidationStatus, validationError: null } },
        }));
        const result = id === 'pixabay' ? await probePixabay(apiKey) : { ok: false, error: 'Unknown image provider' };
        if (get().providers[id]?.apiKey !== apiKey) return false;
        set((state) => ({
          providers: {
            ...state.providers,
            [id]: {
              ...state.providers[id],
              validationStatus: (result.ok ? 'valid' : 'invalid') as ValidationStatus,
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
      storage: imageSearchEncryptedStorage,
      merge: (persisted, current) => {
        const saved = (persisted || {}) as Partial<ImageSearchStore>;
        return {
          ...current,
          ...saved,
          providers: {
            ...current.providers,
            ...(saved.providers || {}),
          },
        };
      },
      partialize: (state) => ({ providers: state.providers }) as any,
    }
  )
);

export function isPixabayReady(): boolean {
  return Boolean((useImageSearchStore.getState().providers.pixabay?.apiKey || '').trim());
}
