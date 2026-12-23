import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import * as vaultKeyStore from '../services/vaultKeyStore';
import { byokEncryptedStorage, decryptApiKey, encryptApiKey, getVaultKey, resetVaultKeyCache } from './useByokStore';
import { isVaultLocked } from './byokVault';
import { storageManager } from '../services/storageManager';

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
});

 afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('does not resurrect a cleared key when an older encrypted write finishes late', async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => saved.set(name, value),
    removeItem: (name: string) => saved.delete(name),
  });
  vi.stubGlobal('crypto', webcrypto);
  await getVaultKey();
  const encrypt = webcrypto.subtle.encrypt.bind(webcrypto.subtle);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(webcrypto.subtle, 'encrypt').mockImplementation(async (...args) => {
    await blocked;
    return encrypt(...args);
  });
  const oldWrite = byokEncryptedStorage.setItem('test-vault', {
    state: { providers: { openai: { apiKey: 'old-secret' } } }, version: 5,
  });
  const clearWrite = byokEncryptedStorage.setItem('test-vault', {
    state: { providers: { openai: { apiKey: '' } } }, version: 5,
  });
  release();
  await Promise.all([oldWrite, clearWrite]);
  expect(JSON.parse(saved.get('test-vault')!).state.providers.openai.apiKey).toBe('');
});

it('never treats malformed encrypted values as usable API keys', async () => {
  vi.stubGlobal('crypto', webcrypto);
  expect(await decryptApiKey('enc:v1:broken')).toBe('');
  expect(await decryptApiKey('enc:v1::broken')).toBe('');
});

it('clears the :backup snapshot alongside the primary entry', () => {
  const saved = new Map<string, string>();
  saved.set('vault', '{"state":{}}');
  saved.set('vault:backup', '{"state":{"providers":{"openai":{"apiKey":"enc:v1:aaa:bbb"}}}}');
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => saved.set(name, value),
    removeItem: (name: string) => saved.delete(name),
  });

  byokEncryptedStorage.removeItem('vault');

  // The backup is a second copy of the ciphertext; dropping only the primary
  // leaves every key recoverable after a "clear all keys" request.
  expect(saved.has('vault')).toBe(false);
  expect(saved.has('vault:backup')).toBe(false);
});

it('falls back to the backup snapshot when the primary entry is corrupt', async () => {
  const saved = new Map<string, string>();
  const snapshot = { state: { providers: { openai: { apiKey: 'sk-live-key' } } }, version: 5 };
  saved.set('vault', '{not json');
  saved.set('vault:backup', JSON.stringify(snapshot));
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => saved.set(name, value),
    removeItem: (name: string) => saved.delete(name),
  });

  const restored = await byokEncryptedStorage.getItem('vault');
  expect(restored?.state.providers.openai.apiKey).toBe('sk-live-key');
});

it('keeps undecryptable ciphertext on write instead of blanking it', async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => saved.set(name, value),
    removeItem: (name: string) => saved.delete(name),
  });
  vi.stubGlobal('crypto', webcrypto);
  // No vault key anywhere: the key below cannot be read.
  resetVaultKeyCache();
  const cipher = 'enc:v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBB';
  saved.set('vault', JSON.stringify({ state: { providers: { openai: { apiKey: cipher } } }, version: 6 }));

  const restored = await byokEncryptedStorage.getItem('vault');
  expect(restored?.state.providers.openai.apiKey).toBe('');

  // A later snapshot must not overwrite the unreadable key with ''.
  await byokEncryptedStorage.setItem('vault', {
    state: { providers: { openai: { apiKey: '' } } },
    version: 6,
  });
  expect(JSON.parse(saved.get('vault')!).state.providers.openai.apiKey).toBe(cipher);
});

it('C4: never caches or encrypts with a vault key whose writeVaultKeyBytes failed', async () => {
  vi.stubGlobal('crypto', webcrypto);
  vi.spyOn(vaultKeyStore, 'writeVaultKeyBytes').mockRejectedValue(new Error('IDB write failed'));

  await expect(getVaultKey()).rejects.toThrow('IDB write failed');
  expect(await encryptApiKey('secret')).toBe('');
});

it('C4: treats importKey failure on existing key bytes as locked instead of regenerating', async () => {
  vi.stubGlobal('crypto', webcrypto);
  memVaultKey = new Uint8Array([1, 2, 3]); // invalid length for AES-256
  const genSpy = vi.spyOn(webcrypto.subtle, 'generateKey');

  await expect(getVaultKey()).rejects.toThrow();
  expect(isVaultLocked()).toBe(true);
  expect(genSpy).not.toHaveBeenCalled();
});

it('C5: clearAllApiKeys serializes behind pending writes and removes :backup keys', async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => saved.set(name, value),
    removeItem: (name: string) => saved.delete(name),
  });
  vi.stubGlobal('crypto', webcrypto);
  await getVaultKey();

  const pendingWrite = byokEncryptedStorage.setItem('aetheio-byok-store', {
    state: { providers: { openai: { apiKey: 'sk-in-flight' } } },
    version: 8,
  });
  saved.set('aetheio-byok-store:backup', '{"state":{}}');
  saved.set('aetheio-search-store:backup', '{"state":{}}');

  await Promise.all([pendingWrite, storageManager.clearAllApiKeys()]);

  expect(saved.has('aetheio-byok-store:backup')).toBe(false);
  expect(saved.has('aetheio-search-store:backup')).toBe(false);
  expect(memVaultKey).toBeNull();
});
