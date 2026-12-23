/**
 * IndexedDB fallback for browsers where OPFS is unavailable (some private
 * modes and older engines). The API is identical to the OPFS driver, so the
 * service and tools never branch on the backend.
 */
import localforage from 'localforage';
import type { WorkspaceDriver, WorkspaceDriverEntry } from '../types';
import { ENCRYPTED_DRIVER } from '../../encryptedLocalforageDriver';

interface StoredFile {
  bytes: Uint8Array;
  modifiedAt: number;
}

interface StoredFileMeta {
  size: number;
  modifiedAt: number;
}

export class IdbWorkspaceDriver implements WorkspaceDriver {
  private store = localforage.createInstance({
    name: 'aetheio-workspaces',
    storeName: 'files',
    description: 'Per-chat agent workspaces',
    driver: ENCRYPTED_DRIVER,
  });

  private metaStore = localforage.createInstance({
    name: 'aetheio-workspaces',
    storeName: 'file_meta',
    description: 'Per-chat workspace file metadata index',
    driver: ENCRYPTED_DRIVER,
  });

  async init(): Promise<void> {
    await Promise.all([this.store.ready(), this.metaStore.ready()]);
  }

  private prefix(sessionId: string): string {
    return `ws:${encodeURIComponent(sessionId)}:`;
  }

  async list(sessionId: string): Promise<WorkspaceDriverEntry[]> {
    const prefix = this.prefix(sessionId);
    const metaKeys = (await this.metaStore.keys()).filter((key) => key.startsWith(prefix));
    if (metaKeys.length > 0) {
      const items = await Promise.all(
        metaKeys.map(async (key) => {
          const meta = await this.metaStore.getItem<StoredFileMeta>(key);
          if (!meta || typeof meta.size !== 'number') return null;
          return {
            path: key.slice(prefix.length),
            size: meta.size,
            modifiedAt: meta.modifiedAt,
          };
        })
      );
      return items.filter((item): item is WorkspaceDriverEntry => item !== null);
    }

    // Backfill metadata index for workspaces written before the metaStore existed.
    const keys = (await this.store.keys()).filter((key) => key.startsWith(prefix));
    const items = await Promise.all(
      keys.map(async (key) => {
        const value = await this.store.getItem<StoredFile>(key);
        if (!value?.bytes) return null;
        const meta: StoredFileMeta = {
          size: value.bytes.byteLength,
          modifiedAt: value.modifiedAt,
        };
        await this.metaStore.setItem(key, meta);
        return {
          path: key.slice(prefix.length),
          size: meta.size,
          modifiedAt: meta.modifiedAt,
        };
      })
    );
    return items.filter((item): item is WorkspaceDriverEntry => item !== null);
  }

  async read(sessionId: string, path: string): Promise<(WorkspaceDriverEntry & { bytes: Uint8Array }) | null> {
    const value = await this.store.getItem<StoredFile>(`${this.prefix(sessionId)}${path}`);
    if (!value?.bytes) return null;
    return {
      path,
      size: value.bytes.byteLength,
      modifiedAt: value.modifiedAt,
      bytes: value.bytes,
    };
  }

  async write(sessionId: string, path: string, bytes: Uint8Array): Promise<void> {
    const key = `${this.prefix(sessionId)}${path}`;
    const modifiedAt = Date.now();
    const value: StoredFile = { bytes, modifiedAt };
    const meta: StoredFileMeta = { size: bytes.byteLength, modifiedAt };
    await Promise.all([
      this.store.setItem(key, value),
      this.metaStore.setItem(key, meta),
    ]);
  }

  async remove(sessionId: string, path: string): Promise<void> {
    const key = `${this.prefix(sessionId)}${path}`;
    await Promise.all([
      this.store.removeItem(key),
      this.metaStore.removeItem(key),
    ]);
  }

  async deleteWorkspace(sessionId: string): Promise<void> {
    const prefix = this.prefix(sessionId);
    const [keys, metaKeys] = await Promise.all([this.store.keys(), this.metaStore.keys()]);
    await Promise.all([
      ...keys.filter((key) => key.startsWith(prefix)).map((key) => this.store.removeItem(key)),
      ...metaKeys.filter((key) => key.startsWith(prefix)).map((key) => this.metaStore.removeItem(key)),
    ]);
  }
}
