import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vaultKeyStore from '../services/vaultKeyStore';
import { resetVaultKeyCache } from './useByokStore';
import {
  resetSearchStoreForTests,
  searchEncryptedStorage,
  useSearchStore,
} from './useSearchStore';

function connectedKey(apiKey: string) {
  return { apiKey, validationStatus: 'idle' as const, validationError: null };
}

let memVaultKey: Uint8Array | null = null;

beforeEach(() => {
  memVaultKey = null;
  resetVaultKeyCache();
  vi.spyOn(vaultKeyStore, 'readVaultKeyBytes').mockImplementation(async () => memVaultKey);
  vi.spyOn(vaultKeyStore, 'writeVaultKeyBytes').mockImplementation(async (bytes) => {
    memVaultKey = new Uint8Array(bytes);
  });
  resetSearchStoreForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('key validation', () => {
  it('ignores validation results after the key is replaced', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    useSearchStore.getState().setApiKey('exa', 'old-key');
    const validation = useSearchStore.getState().validateKey('exa');
    useSearchStore.getState().setApiKey('exa', 'new-key');
    finish(new Response('{}', { status: 200 }));
    expect(await validation).toBe(false);
    expect(useSearchStore.getState().engines.exa).toMatchObject({ apiKey: 'new-key', validationStatus: 'idle' });
  });
});

describe('encrypted persistence', () => {
  it('stores keys encrypted, restores them, and never restores a stale Verified badge', async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (name: string) => saved.get(name) ?? null,
      setItem: (name: string, value: string) => saved.set(name, value),
      removeItem: (name: string) => saved.delete(name),
    });
    vi.stubGlobal('crypto', webcrypto);

    await searchEncryptedStorage.setItem('aetheio-search-store', {
      state: { engine: 'exa', maxResults: 5, engines: { exa: connectedKey('exa-secret') } },
      version: 1,
    } as any);

    const raw = saved.get('aetheio-search-store')!;
    expect(raw).not.toContain('exa-secret');
    expect(raw).toContain('enc:v1:');

    const restored: any = await searchEncryptedStorage.getItem('aetheio-search-store');
    expect(restored.state.engines.exa.apiKey).toBe('exa-secret');
    // 'valid' was written by a previous session for a key we cannot re-prove.
    expect(restored.state.engines.exa.validationStatus).toBe('idle');
  });
});
