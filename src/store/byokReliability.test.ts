/**
 * byokReliability.test.ts — offline tests for the BYOK hardening layer:
 * vault-key single-flight, corrupt-storage backup recovery, key-prefix
 * mismatch hints, and error classification.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import * as vaultKeyStore from '../services/vaultKeyStore';
import {
  byokEncryptedStorage,
  decryptApiKey,
  encryptApiKey,
  getVaultKey,
  resetVaultKeyCache,
} from './useByokStore';

let memVaultKey: Uint8Array | null = null;

beforeEach(() => {
  memVaultKey = null;
  resetVaultKeyCache();
  vi.spyOn(vaultKeyStore, 'readVaultKeyBytes').mockImplementation(async () => memVaultKey);
  vi.spyOn(vaultKeyStore, 'writeVaultKeyBytes').mockImplementation(async (bytes) => {
    memVaultKey = new Uint8Array(bytes);
  });
  vi.spyOn(vaultKeyStore, 'clearVaultKey').mockImplementation(async () => {
    memVaultKey = null;
  });
  vi.stubGlobal('crypto', webcrypto);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('vault key single-flight', () => {
  it('coalesces concurrent callers onto one key', async () => {
    // No cached key yet: two parallel calls must share one generation.
    const [a, b] = await Promise.all([getVaultKey(), getVaultKey()]);
    expect(a).toBeTruthy();
    expect(b).toBe(a);
    // Round-trip through encrypt/decrypt proves the shared key works.
    const enc = await encryptApiKey('round-trip-secret');
    expect(enc.startsWith('enc:v1:')).toBe(true);
    expect(await decryptApiKey(enc)).toBe('round-trip-secret');
  });
});

describe('quota recovery and key commit cache invalidation', () => {
  it('drops catalogs on localStorage quota overflow so encrypted keys still persist', async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (name: string) => saved.get(name) ?? null,
      setItem: (name: string, value: string) => {
        if (value.length > 500) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        saved.set(name, value);
      },
      removeItem: (name: string) => saved.delete(name),
    });
    const name = 'test-quota-vault';
    await byokEncryptedStorage.setItem(name, {
      state: {
        providers: { openai: { apiKey: 'must-survive-secret' } },
        catalogs: { openai: [{ id: 'big', name: 'x'.repeat(1000) }] },
        catalogFetchedAtMs: { openai: Date.now() },
      },
      version: 5,
    });
    const restored = await byokEncryptedStorage.getItem(name);
    expect(restored?.state?.providers?.openai?.apiKey).toBe('must-survive-secret');
    expect(restored?.state?.catalogs).toEqual({});
  });

  it('invalidates stale catalogs when commitProviderKey replaces a provider key', async () => {
    const { useByokStore } = await import('./useByokStore');
    const refreshSpy = vi.spyOn(useByokStore.getState(), 'refreshProviderCatalog').mockResolvedValue(true);
    useByokStore.setState({
      providers: {
        ...useByokStore.getState().providers,
        openai: { apiKey: 'old-key', validationStatus: 'valid', validationError: null, keyErrorKind: null, keyInfo: null },
      },
      catalogs: { openai: [{ id: 'stale-model', name: 'Stale' }] },
      catalogStatus: { openai: 'ok' },
      catalogFetchedAtMs: { openai: Date.now() },
    });

    useByokStore.getState().commitProviderKey('openai', 'new-key');
    expect(useByokStore.getState().catalogs.openai).toBeUndefined();
    expect(useByokStore.getState().catalogFetchedAtMs.openai).toBeUndefined();
    expect(refreshSpy).toHaveBeenCalledWith('openai', 'new-key');
  });
});
