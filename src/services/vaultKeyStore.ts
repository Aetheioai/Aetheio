/**
 * vaultKeyStore.ts — Where the BYOK encryption key lives.
 *
 * The key used to sit in `localStorage` under `aetheio-vault-key`, directly
 * beside the ciphertext it decrypts. That means a single `localStorage` dump —
 * a support export, a browser-sync, a naive scraper — handed over everything
 * needed to read every saved API key.
 *
 * It now lives in IndexedDB. Be clear about what that buys: IndexedDB is still
 * same-origin storage, so any script running in the page can reach both stores.
 * This is defence in depth against the accidental-exposure paths above, NOT
 * against XSS or local code execution. Honest framing in the UI and in review.
 *
 * `localStorage` is still READ on the way in so an existing user's key
 * migrates transparently on their next launch, and it is deleted as soon as
 * the key is written to IndexedDB.
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from './native/bridge';

const LEGACY_KEY_STORAGE_KEY = 'aetheio-vault-key';
const SAFE_KEY_PREFIX = 'safe:v1:';

const DB_NAME = 'aetheio-vault';
const DB_VERSION = 1;
const STORE_NAME = 'keys';
const KEY_RECORD = 'vault-key';
const DATA_KEY_RECORD = 'data-key';

interface DesktopVaultApi {
  encryptVaultKey?: (base64Plain: string) => Promise<string | null>;
  decryptVaultKey?: (base64Cipher: string) => Promise<string | null>;
}

function desktopVaultApi(): DesktopVaultApi | null {
  if (!isTauriRuntime()) return null;
  return {
    encryptVaultKey: (base64Plain: string) => invoke<string | null>('vault_encrypt', { base64Plain }),
    decryptVaultKey: (base64Cipher: string) => invoke<string | null>('vault_decrypt', { base64Cipher }),
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('indexedDB.open failed'));
  });
}

function runTransaction<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        let settled = false;
        let hasResult = false;
        let result!: T;
        const closeDb = () => {
          try {
            db.close();
          } catch {
            /* ignore */
          }
        };
        const finishError = (err: Error) => {
          closeDb();
          if (settled) return;
          settled = true;
          reject(err);
        };
        try {
          const tx = db.transaction(STORE_NAME, mode);
          const request = work(tx.objectStore(STORE_NAME));
          request.onsuccess = () => {
            result = request.result;
            hasResult = true;
          };
          request.onerror = () => finishError(request.error ?? new Error('IndexedDB request failed'));
          tx.onabort = () => finishError(tx.error ?? new Error('IndexedDB transaction aborted'));
          tx.onerror = () => finishError(tx.error ?? new Error('IndexedDB transaction failed'));
          tx.oncomplete = () => {
            closeDb();
            if (settled) return;
            settled = true;
            if (hasResult) resolve(result);
            else reject(new Error('IndexedDB transaction completed without a result'));
          };
        } catch (err) {
          finishError(err instanceof Error ? err : new Error('IndexedDB transaction setup failed'));
        }
      })
  );
}

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

const base64ToBytes = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/**
 * Reads the raw key bytes, unwrapping OS-encrypted desktop keys via Electron
 * safeStorage when present, transparently upgrading plain desktop records, and
 * falling back to the legacy `localStorage` slot on first launch.
 */
async function readKeyRecord(recordName: string, legacyKey: string | null): Promise<Uint8Array | null> {
  const desktop = desktopVaultApi();
  let stored: Uint8Array | string | undefined;
  let idbReadable = false;
  try {
    stored = await runTransaction<Uint8Array | string | undefined>('readonly', (store) =>
      store.get(recordName) as IDBRequest<Uint8Array | string | undefined>
    );
    idbReadable = true;
  } catch {
    // IndexedDB blocked (private mode, disabled storage) — try the fallback.
  }

  if (idbReadable) {
    if (typeof stored === 'string' && stored.startsWith(SAFE_KEY_PREFIX)) {
      if (!desktop?.decryptVaultKey) {
        throw new Error('OS vault decryption is unavailable for this key.');
      }
      const plainBase64 = await desktop.decryptVaultKey(stored.slice(SAFE_KEY_PREFIX.length));
      if (typeof plainBase64 !== 'string' || plainBase64.length === 0) {
        throw new Error('Vault key decryption returned an empty payload.');
      }
      const bytes = base64ToBytes(plainBase64);
      if (bytes.byteLength === 0) {
        throw new Error('Vault key decryption produced empty bytes.');
      }
      return bytes;
    }
    if (stored instanceof Uint8Array && stored.byteLength > 0) {
      if (desktop?.encryptVaultKey) {
        try {
          const wrapped = await desktop.encryptVaultKey(bytesToBase64(stored));
          if (typeof wrapped === 'string' && wrapped.length > 0) {
            await runTransaction('readwrite', (store) => store.put(SAFE_KEY_PREFIX + wrapped, KEY_RECORD));
          }
        } catch {
          // Keep returning the readable key even if background upgrade fails.
        }
      }
      return stored;
    }
  }

  try {
    if (!legacyKey || typeof localStorage === 'undefined') return null;
    const legacy = localStorage.getItem(legacyKey);
    if (legacy) return base64ToBytes(legacy);
  } catch {
    // Storage also unavailable: the caller will regenerate a key, which means
    // previously encrypted values become undecryptable. Unavoidable here.
  }
  return null;
}

export const readVaultKeyBytes = (): Promise<Uint8Array | null> =>
  readKeyRecord(KEY_RECORD, LEGACY_KEY_STORAGE_KEY);

/** Key for chat and file encryption at rest. Kept apart from the API key vault. */
export const readDataKeyBytes = (): Promise<Uint8Array | null> => readKeyRecord(DATA_KEY_RECORD, null);

/**
 * Persists the raw key bytes (OS-wrapped on desktop when safeStorage is
 * available) and clears the legacy slot on success.
 */
async function writeKeyRecord(recordName: string, legacyKey: string | null, bytes: Uint8Array): Promise<void> {
  let record: Uint8Array | string = bytes;
  const desktop = desktopVaultApi();
  if (desktop?.encryptVaultKey) {
    try {
      const wrapped = await desktop.encryptVaultKey(bytesToBase64(bytes));
      if (typeof wrapped === 'string' && wrapped.length > 0) {
        record = SAFE_KEY_PREFIX + wrapped;
      }
    } catch {
      // Fall back to IndexedDB raw bytes when OS keystore is unavailable.
    }
  }
  await runTransaction('readwrite', (store) => store.put(record, recordName));
  try {
    if (legacyKey && typeof localStorage !== 'undefined') localStorage.removeItem(legacyKey);
  } catch {
    // A leftover legacy copy is not a correctness problem — reads prefer
    // IndexedDB — but it is a leftover, so it is cleared when it can be.
  }
}

export const writeVaultKeyBytes = (bytes: Uint8Array): Promise<void> =>
  writeKeyRecord(KEY_RECORD, LEGACY_KEY_STORAGE_KEY, bytes);

export const writeDataKeyBytes = (bytes: Uint8Array): Promise<void> =>
  writeKeyRecord(DATA_KEY_RECORD, null, bytes);

/** Removes the key from every store. For "clear all API keys" / factory reset. */
export async function clearVaultKey(): Promise<void> {
  try {
    await runTransaction('readwrite', (store) => store.delete(KEY_RECORD));
  } catch {
    // Nothing we can do if the store is unreachable; the primary entry below
    // is the one that matters for ciphertext.
  }
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(LEGACY_KEY_STORAGE_KEY);
  } catch {}
}

