/**
 * Transparent AES-GCM encryption for localforage stores. Legacy plaintext
 * values are read as-is and become encrypted on their next write. If the data
 * key cannot be loaded, storage falls back to plaintext instead of failing.
 */
import localforage from 'localforage';
import { readDataKeyBytes, writeDataKeyBytes } from './vaultKeyStore';
import { VAULT_PERSISTENCE_ERROR_EVENT } from '../store/byokVault';

export const ENCRYPTED_DRIVER = 'aetheioEncrypted';

const PREFIX = 'enc:v1:';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let cachedKey: CryptoKey | null = null;
let keyPromise: Promise<CryptoKey | null> | null = null;
let warned = false;

function notifyDataKeyProblem(message: string): void {
  if (warned) return;
  warned = true;
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(VAULT_PERSISTENCE_ERROR_EVENT, { detail: { message, locked: false } })
      );
    }
  } catch {}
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

function getDataKey(): Promise<CryptoKey | null> {
  if (cachedKey) return Promise.resolve(cachedKey);
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    notifyDataKeyProblem('Data encryption is unavailable; stored chats are not encrypted.');
    return Promise.resolve(null);
  }
  if (!keyPromise) {
    keyPromise = (async () => {
      let bytes = await readDataKeyBytes().catch(() => null);
      if (!bytes) {
        bytes = crypto.getRandomValues(new Uint8Array(32));
        await writeDataKeyBytes(bytes);
      }
      const key = await crypto.subtle.importKey(
        'raw',
        bytes,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      cachedKey = key;
      return key;
    })().catch((err) => {
      keyPromise = null;
      notifyDataKeyProblem('Could not load the data key; stored chats are not encrypted.');
      console.warn('[EncryptedStorage] Data key unavailable:', err);
      return null;
    });
  }
  return keyPromise;
}

async function encryptValue(value: unknown): Promise<unknown> {
  const key = await getDataKey();
  if (!key) return value;
  const json = JSON.stringify(value);
  if (json === undefined) return value;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, textEncoder.encode(json));
  return `${PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(cipher))}`;
}

async function decryptValue(value: unknown): Promise<unknown> {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value;
  const key = await getDataKey();
  if (!key) throw new Error('Data key unavailable for encrypted value.');
  const payload = value.slice(PREFIX.length);
  const colon = payload.indexOf(':');
  if (colon === -1) return value;
  const iv = base64ToBytes(payload.slice(0, colon));
  const cipherBytes = base64ToBytes(payload.slice(colon + 1));
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBytes);
    return JSON.parse(textDecoder.decode(plain));
  } catch (err) {
    notifyDataKeyProblem('Some stored data could not be decrypted.');
    throw err;
  }
}

interface InnerInstance {
  ready(): Promise<void>;
  getItem(key: string): Promise<unknown>;
  setItem(key: string, value: unknown): Promise<unknown>;
  removeItem(key: string): Promise<void>;
  clear(): Promise<void>;
  length(): Promise<number>;
  key(n: number): Promise<string | null>;
  keys(): Promise<string[]>;
}

interface DriverInstance {
  _inner?: InnerInstance;
}

const encryptedDriver = {
  _driver: ENCRYPTED_DRIVER,
  _support: true,
  _initStorage(this: DriverInstance, options: { name: string; storeName: string }): Promise<void> {
    this._inner = localforage.createInstance({
      name: options.name,
      storeName: options.storeName,
    }) as unknown as InnerInstance;
    return this._inner.ready();
  },
  clear(this: DriverInstance): Promise<void> {
    return this._inner!.clear();
  },
  async getItem(this: DriverInstance, key: string): Promise<unknown> {
    return decryptValue(await this._inner!.getItem(key));
  },
  async setItem(this: DriverInstance, key: string, value: unknown): Promise<unknown> {
    const encrypted = await encryptValue(value);
    return this._inner!.setItem(key, encrypted);
  },
  removeItem(this: DriverInstance, key: string): Promise<void> {
    return this._inner!.removeItem(key);
  },
  length(this: DriverInstance): Promise<number> {
    return this._inner!.length();
  },
  key(this: DriverInstance, n: number): Promise<string | null> {
    return this._inner!.key(n);
  },
  keys(this: DriverInstance): Promise<string[]> {
    return this._inner!.keys();
  },
  async iterate(
    this: DriverInstance,
    iterator: (value: unknown, key: string, iterationNumber: number) => unknown
  ): Promise<unknown> {
    const keys = await this._inner!.keys();
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const value = await decryptValue(await this._inner!.getItem(key));
      const result = iterator(value, key, i + 1);
      if (result !== undefined) return result;
    }
    return undefined;
  },
};

localforage.defineDriver(encryptedDriver as never);
