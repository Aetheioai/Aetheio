/**
 * BYOK vault: AES-GCM encryption for stored provider keys plus the persisted
 * storage adapter that encrypts on write and decrypts on read.
 */
import type { PersistStorage, StorageValue } from 'zustand/middleware';
import { readVaultKeyBytes, writeVaultKeyBytes } from '../services/vaultKeyStore';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let cachedCryptoKey: CryptoKey | null = null;
// Single-flight guard for key generation. Two concurrent getVaultKey() calls
// would each generate a DIFFERENT AES key; the loser's encrypted keys become
// undecryptable forever (the winner's key is the only one persisted).
let vaultKeyPromise: Promise<CryptoKey | null> | null = null;
// Read path for the persisted key; never generates one.
let storedKeyPromise: Promise<CryptoKey | null> | null = null;
let vaultLocked = false;
let vaultPersistenceError: string | null = null;
/** Last serialized snapshot passed to doWrite per store name, to skip redundant re-encryption. */
const lastWrittenSnapshotJson = new Map<string, string>();

export const VAULT_PERSISTENCE_ERROR_EVENT = 'aetheio:vault-persistence-error';

function notifyVaultPersistenceError(message: string, locked = false): void {
  vaultPersistenceError = message;
  if (locked) vaultLocked = true;
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(VAULT_PERSISTENCE_ERROR_EVENT, { detail: { message, locked } })
      );
    }
  } catch {}
}

export function isVaultLocked(): boolean {
  return vaultLocked;
}

export function getVaultPersistenceError(): string | null {
  return vaultPersistenceError;
}

/**
 * Ciphertext this session could not decrypt, keyed `<store>:<entry>`.
 *
 * A missing vault key must NOT be repaired by generating a new one: the new
 * key cannot read the old ciphertext, and the next write would replace every
 * saved key with an empty string. Writes restore these values verbatim so the
 * keys stay recoverable if the original vault key ever comes back.
 */
const undecryptableCiphertext = new Map<string, string>();

const undecryptableKey = (store: string, id: string) => `${store}:${id}`;

/** How many persisted keys this store could not decrypt this session. */
export function undecryptableApiKeyCount(store?: string): number {
  if (!store) return undecryptableCiphertext.size;
  let count = 0;
  for (const key of undecryptableCiphertext.keys()) {
    if (key.startsWith(`${store}:`)) count++;
  }
  return count;
}

/** Forgets preserved ciphertext for one entry, or every entry of a store. */
export function forgetUndecryptableCiphertext(store: string, id?: string): void {
  if (id !== undefined) {
    undecryptableCiphertext.delete(undecryptableKey(store, id));
    return;
  }
  for (const key of [...undecryptableCiphertext.keys()]) {
    if (key.startsWith(`${store}:`)) undecryptableCiphertext.delete(key);
  }
}

/** Ciphertext preserved for an entry this session could not decrypt. */
export function preservedCiphertext(store: string, id: string): string | undefined {
  return undecryptableCiphertext.get(undecryptableKey(store, id));
}

/** Drops every preserved ciphertext. Only for an explicit "delete my keys". */
export function clearUndecryptableKeys(): void {
  undecryptableCiphertext.clear();
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isEncryptedApiKey(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('enc:v1:');
}

/**
 * True when this origin can persist keys at all.
 *
 * AES-GCM (Web Crypto) is only exposed in a secure context, so key storage
 * silently produces empty strings on `http://` LAN hosts and some in-app
 * browsers. Keys still work for the current session, then vanish on reload —
 * a support ticket waiting to happen. Callers surface this instead of letting
 * the failure look like "the app forgot my key".
 */
export function isVaultEncryptionAvailable(): boolean {
  return typeof crypto !== 'undefined' && Boolean(crypto.subtle);
}

export function getVaultKey(): Promise<CryptoKey | null> {
  if (cachedCryptoKey) return Promise.resolve(cachedCryptoKey);
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return Promise.resolve(null);
  }
  // Coalesce concurrent callers onto one generation/lookup. Every awaited
  // encrypt/decrypt shares the exact same key.
  if (!vaultKeyPromise) {
    vaultKeyPromise = loadOrCreateVaultKey().catch((err) => {
      // Clear the slot on failure so a later call can retry once storage/crypto recovers.
      vaultKeyPromise = null;
      throw err;
    });
  }
  return vaultKeyPromise;
}

/**
 * Drops the in-memory vault key after the persisted copy has been deleted.
 * Without this, keys saved later in the same SPA session are encrypted with a
 * key that is no longer stored anywhere and are unreadable after a reload.
 */
export function resetVaultKeyCache(): void {
  cachedCryptoKey = null;
  vaultKeyPromise = null;
  storedKeyPromise = null;
  vaultLocked = false;
  vaultPersistenceError = null;
  lastWrittenSnapshotJson.clear();
  undecryptableCiphertext.clear();
}

/**
 * Loads the persisted vault key without ever creating one. Decryption must use
 * this: a freshly generated key cannot read existing ciphertext, so falling
 * back to it only destroys the data it was supposed to protect.
 */
async function getStoredVaultKey(): Promise<CryptoKey | null> {
  if (cachedCryptoKey) return cachedCryptoKey;
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  if (!storedKeyPromise) {
    storedKeyPromise = readVaultKeyBytes()
      .then((bytes) =>
        bytes
          ? crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM', length: 256 }, true, [
              'encrypt',
              'decrypt',
            ])
          : null
      )
      .catch(() => null);
  }
  const key = await storedKeyPromise;
  if (key) {
    cachedCryptoKey = key;
  } else {
    // Do not poison future reads if IndexedDB transiently failed or the key is written later.
    storedKeyPromise = null;
  }
  return key;
}

/** Decrypts one envelope, or null when the stored key cannot read it. */
async function decryptWithStoredKey(trimmed: string): Promise<string | null> {
  const key = await getStoredVaultKey();
  if (!key) return null;
  try {
    const payload = trimmed.slice('enc:v1:'.length);
    const colonIndex = payload.indexOf(':');
    if (colonIndex === -1) return null;
    const ivB64 = payload.slice(0, colonIndex);
    const cipherB64 = payload.slice(colonIndex + 1);
    if (!ivB64 || !cipherB64) return null;

    const iv = base64ToBytes(ivB64);
    const cipherBytes = base64ToBytes(cipherB64);
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBytes);
    return textDecoder.decode(decrypted);
  } catch {
    return null;
  }
}

/**
 * Decrypts a persisted key and records the ciphertext when it cannot be read,
 * so a later write restores it untouched instead of saving ''.
 */
export async function decryptStoredApiKey(
  store: string,
  id: string,
  ciphertext: string
): Promise<string> {
  const trimmed = typeof ciphertext === 'string' ? ciphertext.trim() : '';
  if (!trimmed) return '';
  if (!isEncryptedApiKey(trimmed)) return trimmed;
  const plaintext = await decryptWithStoredKey(trimmed);
  if (plaintext !== null) {
    undecryptableCiphertext.delete(undecryptableKey(store, id));
    return plaintext;
  }
  undecryptableCiphertext.set(undecryptableKey(store, id), trimmed);
  console.warn('[useByokStore] A saved API key could not be decrypted; it was left untouched.');
  return '';
}

async function loadOrCreateVaultKey(): Promise<CryptoKey | null> {
  if (cachedCryptoKey) return cachedCryptoKey;
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return null;
  }
  // IndexedDB first, legacy `localStorage` as the migration fallback.
  const savedKeyBytes = await readVaultKeyBytes();
  if (savedKeyBytes) {
    try {
      cachedCryptoKey = await crypto.subtle.importKey(
        'raw',
        savedKeyBytes,
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt']
      );
      vaultLocked = false;
      vaultPersistenceError = null;
      return cachedCryptoKey;
    } catch (err) {
      // Existing key bytes could not be imported — treat as locked/recovery
      // state rather than generating a new key and orphaning existing ciphertext.
      const msg = 'Existing vault key could not be imported; vault is locked for recovery.';
      notifyVaultPersistenceError(msg, true);
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  // Generate a fresh 256-bit AES-GCM symmetric key
  const newKey = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
  const exported = await crypto.subtle.exportKey('raw', newKey);
  try {
    await writeVaultKeyBytes(new Uint8Array(exported));
  } catch (err) {
    // Never cache or encrypt with a key whose persistence failed.
    const msg = 'Could not persist the vault key to storage.';
    notifyVaultPersistenceError(msg, false);
    console.warn('[useByokStore] Could not persist the vault key:', err);
    throw err instanceof Error ? err : new Error(msg);
  }
  vaultLocked = false;
  vaultPersistenceError = null;
  cachedCryptoKey = newKey;
  storedKeyPromise = null;
  return cachedCryptoKey;
}

export async function encryptApiKey(plaintext: string): Promise<string> {
  if (!plaintext || typeof plaintext !== 'string' || !plaintext.trim()) {
    return '';
  }
  const trimmed = plaintext.trim();
  if (isEncryptedApiKey(trimmed)) {
    return trimmed;
  }
  try {
    const key = await getVaultKey();
    if (!key || typeof crypto === 'undefined' || !crypto.getRandomValues) {
      // Never write a provider secret in plaintext when Web Crypto is unavailable.
      return '';
    }
    // 12-byte random IV
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = textEncoder.encode(trimmed);
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      encoded
    );
    const ivB64 = bytesToBase64(iv);
    const cipherB64 = bytesToBase64(new Uint8Array(ciphertext));
    return `enc:v1:${ivB64}:${cipherB64}`;
  } catch (err) {
    // Failing closed prevents an API key from being persisted in plaintext.
    console.warn('[useByokStore] Encryption failed; key was not persisted:', err);
    return '';
  }
}

export async function decryptApiKey(ciphertext: string): Promise<string> {
  if (!ciphertext || typeof ciphertext !== 'string' || !ciphertext.trim()) {
    return '';
  }
  const trimmed = ciphertext.trim();
  if (!isEncryptedApiKey(trimmed)) {
    // Legacy plaintext key: return as-is for transparent migration
    return trimmed;
  }
  // An encrypted value that cannot be decrypted is not a usable API key. The
  // lookup never generates a replacement key — see getStoredVaultKey.
  return (await decryptWithStoredKey(trimmed)) ?? '';
}

export const byokEncryptedStorage: PersistStorage<any> = {
  getItem: async (name: string): Promise<StorageValue<any> | null> => {
    if (typeof localStorage === 'undefined') return null;
    // Corrupt primary → try the last-known-good backup before giving up, so
    // a torn/interrupted write or a partially-cleared store doesn't wipe the
    // user's keys (zustand would rehydrate defaults and the next write
    // overwrites the vault permanently).
    for (const key of [name, backupKey(name)]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const parsed: StorageValue<any> = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') continue;
        if (parsed.state?.providers && typeof parsed.state.providers === 'object') {
          for (const id of Object.keys(parsed.state.providers)) {
            const p = parsed.state.providers[id];
            if (p && typeof p.apiKey === 'string' && p.apiKey) {
              p.apiKey = await decryptStoredApiKey(name, id, p.apiKey);
            }
          }
        }
        return parsed;
      } catch {
        // Try the next source (backup); fall out to null if none parse.
      }
    }
    return null;
  },
  setItem: async (name: string, value: StorageValue<any>): Promise<void> => {
    if (typeof localStorage === 'undefined') return;
    // Serialization: each write awaits the previous one, so writes always
    // complete in the order they were issued. Without this, an older
    // snapshot's (slow) encryption finishing after a newer write resurrects
    // stale keys / undoes clears — the last CALLER must win, not the last
    // promise to settle.
    const run = storageWriteChain.then(() => doWrite(name, value)).catch((err) => {
      console.warn('[useByokStore] Failed to save encrypted state to localStorage:', err);
    });
    storageWriteChain = run.then(() => undefined);
    return run;
  },
  removeItem: (name: string): void => {
    lastWrittenSnapshotJson.delete(name);
    if (typeof localStorage !== 'undefined') {
      try {
        // The `:backup` snapshot is a real second copy of the ciphertext, so
        // dropping only the primary leaves the keys recoverable.
        localStorage.removeItem(name);
        localStorage.removeItem(backupKey(name));
      } catch (_) {}
    }
    forgetUndecryptableCiphertext(name);
  },
};

let storageWriteChain: Promise<void> = Promise.resolve();

/**
 * Serializes a vault maintenance task (such as full key wipe) onto the same
 * write chain used by `byokEncryptedStorage.setItem`.
 */
export function runWithByokWriteLock(task: () => Promise<void> | void): Promise<void> {
  const run = storageWriteChain.then(() => task()).catch((err) => {
    console.warn('[useByokStore] Vault write task failed:', err);
  });
  storageWriteChain = run.then(() => undefined);
  return run;
}

/** Key of the last-known-good backup snapshot for a storage entry. */
function backupKey(name: string): string {
  return `${name}:backup`;
}

async function doWrite(name: string, value: StorageValue<any>): Promise<void> {
  try {
    const rawJson = JSON.stringify(value);
    if (lastWrittenSnapshotJson.get(name) === rawJson) {
      return;
    }
    const stateToSave = JSON.parse(rawJson);
    if (stateToSave?.state?.providers && typeof stateToSave.state.providers === 'object') {
      for (const id of Object.keys(stateToSave.state.providers)) {
        const p = stateToSave.state.providers[id];
        if (!p || typeof p.apiKey !== 'string') continue;
        if (p.apiKey.trim()) {
          const encrypted = await encryptApiKey(p.apiKey.trim());
          // Encryption failing must not blank an existing key either.
          p.apiKey = encrypted || undecryptableCiphertext.get(undecryptableKey(name, id)) || '';
          if (encrypted) forgetUndecryptableCiphertext(name, id);
          continue;
        }
        // Never replace an unreadable key with '' — keep its ciphertext as-is.
        const preserved = undecryptableCiphertext.get(undecryptableKey(name, id));
        if (preserved) p.apiKey = preserved;
      }
    }
    const serialized = JSON.stringify(stateToSave);
    // Keep the previous good snapshot before overwriting it. Reads fall back
    // to it when the primary entry is corrupt (torn write, quota, etc.).
    try {
      const current = localStorage.getItem(name);
      if (current !== null) {
        JSON.parse(current);
        localStorage.setItem(backupKey(name), current);
      }
    } catch (_) {}
    try {
      localStorage.setItem(name, serialized);
      lastWrittenSnapshotJson.set(name, rawJson);
    } catch (writeErr) {
      // Catalog bloat + :backup can hit the 5MB localStorage ceiling. Free the
      // backup first, then drop cached catalogs if needed so encrypted API keys
      // always survive.
      try {
        localStorage.removeItem(backupKey(name));
        localStorage.setItem(name, serialized);
        lastWrittenSnapshotJson.set(name, rawJson);
        return;
      } catch (_) {}
      if (stateToSave?.state?.catalogs && Object.keys(stateToSave.state.catalogs).length > 0) {
        stateToSave.state.catalogs = {};
        stateToSave.state.catalogFetchedAtMs = {};
        localStorage.setItem(name, JSON.stringify(stateToSave));
        lastWrittenSnapshotJson.set(name, rawJson);
        return;
      }
      throw writeErr;
    }
  } catch (err) {
    console.warn('[useByokStore] Failed to save encrypted state to localStorage:', err);
  }
}
