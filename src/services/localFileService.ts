import localforage from 'localforage';
import { isQuotaError } from '../utils/quotaErrors';
import { ENCRYPTED_DRIVER } from './encryptedLocalforageDriver';

const fileStore = localforage.createInstance({
  name: 'aetheio-storage',
  storeName: 'files',
  driver: ENCRYPTED_DRIVER,
});

// In-memory LRU cache (max 15 entries); evicted items remain in IndexedDB.
const MAX_IN_MEMORY_FILES = 15;
let inMemoryFileCacheOrder: string[] = [];
let inMemoryFileCache: { [key: string]: string | { base64: string; source?: string } } = {};

function touchFileCache(key: string) {
  const idx = inMemoryFileCacheOrder.indexOf(key);
  if (idx !== -1) inMemoryFileCacheOrder.splice(idx, 1);
  inMemoryFileCacheOrder.push(key);
  if (inMemoryFileCacheOrder.length > MAX_IN_MEMORY_FILES) {
    const evictKey = inMemoryFileCacheOrder.shift()!;
    delete inMemoryFileCache[evictKey];
  }
}

interface TimestampedFileData {
  base64: string;
  savedAt: number;
}

export const localFileService = {
  async saveFileLocally(messageId: string, fileIndex: number | string, base64: string): Promise<string> {
    const key = `file_user_${messageId}_${fileIndex}`;
    const payload: TimestampedFileData = { base64, savedAt: Date.now() };

    try {
      await fileStore.setItem<TimestampedFileData>(key, payload);
    } catch (error) {
      if (isQuotaError(error)) {
        const { storageManager } = await import('./storageManager');
        const recovered = await storageManager.recoverFromQuotaPressure(() =>
          fileStore.setItem<TimestampedFileData>(key, payload)
        );
        if (!recovered) throw error;
      } else {
        throw error;
      }
    }

    inMemoryFileCache[key] = base64;
    touchFileCache(key);
    return key;
  },

  async getFileLocally(messageId: string, fileIndex: number | string): Promise<string | null> {
    const key = `file_user_${messageId}_${fileIndex}`;
    const cached = inMemoryFileCache[key];
    if (typeof cached === 'string') {
      return cached;
    }

    try {
      const data = await fileStore.getItem<TimestampedFileData | string | null>(key);
      if (data) {
        let base64: string;
        if (typeof data === 'object' && data !== null && 'base64' in data) {
          base64 = (data as TimestampedFileData).base64;
        } else if (typeof data === 'string') {
          base64 = data;
        } else {
          return null;
        }
        inMemoryFileCache[key] = base64;
        touchFileCache(key);
        return base64;
      }
    } catch {
    }

    return null;
  },

  async clearAllFiles(keepMessageIds: Set<string>): Promise<void> {
    inMemoryFileCache = {};
    inMemoryFileCacheOrder = [];

    // Always perform selective file_/artifact_ deletion (even when keepMessageIds
    // is empty) so project_* files are never wiped accidentally.
    try {
      const keys = await fileStore.keys();
      await Promise.all(
        keys
          .filter((key) => {
            if (!key.startsWith('file_') && !key.startsWith('artifact_')) return false;
            // Key format: file_<userId>_<messageId>_<index>
            const parts = key.split('_');
            const messageId = parts.slice(2, parts.length - 1).join('_');
            return messageId ? !keepMessageIds.has(messageId) : true;
          })
          .map((key) => fileStore.removeItem(key).catch(() => {}))
      );
    } catch {}
  },

  /** Scoped purge for a single user's message attachments and artifacts. */
  async clearUserFiles(userId: string): Promise<void> {
    if (!userId) return;
    const messageIds = new Set<string>();
    try {
      const { localSessionsStore, localMessagesStore } = await import('./supabase/state');
      const sessions = await localSessionsStore.getItem<Array<{ id?: string }>>(userId);
      if (Array.isArray(sessions)) {
        for (const s of sessions) {
          if (!s?.id) continue;
          try {
            const msgs = await localMessagesStore.getItem<Array<{ id?: string }>>(s.id);
            if (!Array.isArray(msgs)) continue;
            for (const m of msgs) {
              if (m && typeof m.id === 'string') messageIds.add(m.id);
            }
          } catch {}
        }
      }
    } catch {}

    try {
      const keys = await fileStore.keys();
      const userPrefix = `file_${userId}_`;
      const userArtifactPrefix = `artifact_${userId}_`;
      const doomed = keys.filter((key) => {
        if (key.startsWith(userPrefix) || key.startsWith(userArtifactPrefix)) return true;
        if (!key.startsWith('file_') && !key.startsWith('artifact_')) return false;
        const parts = key.split('_');
        const messageId = parts.slice(2, parts.length - 1).join('_');
        return Boolean(messageId && messageIds.has(messageId));
      });
      for (const k of doomed) delete inMemoryFileCache[k];
      await Promise.all(doomed.map((k) => fileStore.removeItem(k).catch(() => {})));
    } catch {}
  },

  /** Explicit full reset: wipes every key in the file store including projects. */
  async wipeAllFiles(): Promise<void> {
    inMemoryFileCache = {};
    inMemoryFileCacheOrder = [];
    await fileStore.clear();
  },

  async deleteMessageFiles(messageId: string): Promise<void> {
    const prefix = `file_user_${messageId}_`;
    const artifactPrefix = `artifact_user_${messageId}_`;

    Object.keys(inMemoryFileCache).forEach(key => {
      if (key.startsWith(prefix) || key.startsWith(artifactPrefix)) {
        delete inMemoryFileCache[key];
      }
    });

    try {
      const keys = await fileStore.keys();
      const messageKeys = keys.filter(key => key.startsWith(prefix) || key.startsWith(artifactPrefix));
      await Promise.all(messageKeys.map(async (key) => {
        try {
          await fileStore.removeItem(key);
        } catch {
        }
      }));
    } catch {
    }
  },

  async getFileStorageMetrics(): Promise<{ count: number; sizeBytes: number }> {
    try {
      const keys = await fileStore.keys();
      const fileKeys = keys.filter(
        (k) => k.startsWith('file_') || k.startsWith('artifact_') || k.startsWith('project_')
      );
      let totalBytes = 0;

      for (const key of fileKeys) {
        try {
          const item = await fileStore.getItem<any>(key);
          if (!item) continue;
          const raw = typeof item === 'string' ? item : item.base64 || JSON.stringify(item);
          totalBytes += new Blob([raw]).size;
        } catch {}
      }

      return { count: fileKeys.length, sizeBytes: totalBytes };
    } catch (err) {
      console.warn('[localFileService] Failed to compute file storage metrics:', err);
      return { count: 0, sizeBytes: 0 };
    }
  },

  /**
   * Save a project file's bytes (and extracted text, when available) locally.
   * These keys deliberately sit outside the message attachment namespace:
   * clearing chat history must not delete project reference material.
   */
  async saveProjectFile(
    projectId: string,
    fileId: string,
    base64: string,
    textContent?: string
  ): Promise<string> {
    const key = `project_${projectId}_${fileId}`;
    const data = { base64, textContent, savedAt: Date.now() };
    try {
      await fileStore.setItem(key, data);
    } catch (error) {
      if (isQuotaError(error)) {
        const { storageManager } = await import('./storageManager');
        await storageManager.recoverFromQuotaPressure(() => fileStore.setItem(key, data));
      } else {
        throw error;
      }
    }
    return key;
  },

  async getProjectFile(
    projectId: string,
    fileId: string
  ): Promise<{ base64: string; textContent?: string } | null> {
    try {
      const data = await fileStore.getItem<{ base64: string; textContent?: string } | null>(
        `project_${projectId}_${fileId}`
      );
      return data && typeof data === 'object' && typeof data.base64 === 'string' ? data : null;
    } catch {
      return null;
    }
  },

  async deleteProjectFile(projectId: string, fileId: string): Promise<void> {
    try {
      await fileStore.removeItem(`project_${projectId}_${fileId}`);
    } catch {}
  },

  async deleteProjectFiles(projectId: string): Promise<void> {
    const prefix = `project_${projectId}_`;
    try {
      const keys = await fileStore.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(prefix))
          .map((key) => fileStore.removeItem(key).catch(() => {}))
      );
    } catch {}
  },

  async saveArtifactLocally(messageId: string, artifactIndex: number | string, base64: string, source?: string): Promise<string> {
    const key = `artifact_user_${messageId}_${artifactIndex}`;
    const payload = { base64, source, savedAt: Date.now() };

    try {
      await fileStore.setItem(key, payload);
    } catch (error) {
      if (isQuotaError(error)) {
        const { storageManager } = await import('./storageManager');
        const recovered = await storageManager.recoverFromQuotaPressure(() =>
          fileStore.setItem(key, payload)
        );
        if (!recovered) throw error;
      } else {
        throw error;
      }
    }

    inMemoryFileCache[key] = { base64, source };
    touchFileCache(key);
    return key;
  },

  async getArtifactLocally(messageId: string, artifactIndex: number | string): Promise<{ base64: string; source?: string } | null> {
    const key = `artifact_user_${messageId}_${artifactIndex}`;
    
    const cached = inMemoryFileCache[key];
    if (cached) {
      if (typeof cached === 'object' && 'base64' in cached) {
        return cached;
      }
      if (typeof cached === 'string') {
        try {
          return JSON.parse(cached);
        } catch {
        }
      }
    }

    try {
      const data = await fileStore.getItem<any>(key);
      if (data && typeof data === 'object' && 'base64' in data) {
        const result = { base64: data.base64, source: data.source };
        inMemoryFileCache[key] = result;
        touchFileCache(key);
        return result;
      }
    } catch {
    }

    return null;
  }
};
