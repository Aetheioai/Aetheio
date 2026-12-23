/**
 * storageManager.ts — Comprehensive local storage management for Aetheio.
 *
 * In Aetheio's 100% on-device BYOK architecture:
 * - All chat sessions and messages live strictly in browser IndexedDB (via localforage).
 * - Uploaded media, attachments, and generated artifacts live in IndexedDB file stores.
 * - API keys are stored in a Web Crypto AES-GCM encrypted vault in localStorage.
 *
 * This service provides:
 * 1. Storage quota estimation and persistent storage requests (navigator.storage).
 * 2. Detailed storage breakdown (sessions, messages, attachments, cache).
 * 3. Full data backup export (standard JSON format).
 * 4. Full data backup import & validation with deduplication.
 * 5. Robust multi-store cleanup helpers.
 */

import localforage from 'localforage';
import { dbService, localMessagesStore } from './supabaseService';
import { localFileService } from './localFileService';
import { resetVaultKeyCache, useByokStore } from '../store/useByokStore';
import { clearVaultKey } from './vaultKeyStore';
import { clearUndecryptableKeys, runWithByokWriteLock } from '../store/byokVault';
import { flushSearchStorageWrites, useSearchStore } from '../store/useSearchStore';
import { flushImageSearchStorageWrites, useImageSearchStore } from '../store/useImageSearchStore';
import { BYOK_PROVIDER_IDS } from '../config/byokProviders';
import type { ChatSession, ChatMessage } from '../types';
import { dispatchStorageReclaimed } from '../utils/quotaErrors';
import { mapOrdered, mapWithConcurrency } from './backup/concurrency';

/** Fallback uid for storage helpers called without an explicit account (legacy callers). */
const DEFAULT_STORAGE_UID = 'local-default';

/** Cooldown between reactive quota-pressure recovery attempts. */
const RECOVERY_RETRY_COOLDOWN_MS = 5_000;
let lastRecoveryAttemptMs = 0;
let inFlightRecoveryPromise: Promise<void> | null = null;

/** Per-pass cap so lagging navigator.storage.estimate() cannot over-prune. */
const MAX_SESSIONS_STRIPPED_PER_PASS = 15;

/** Fraction of the browser quota that triggers pruning. */
const QUOTA_PRUNE_FRACTION = 0.9;

/** Fired when a write still fails after reclamation — the UI must not imply it was saved. */
export const STORAGE_SAVE_FAILED_EVENT = 'aetheio:storage-save-failed';

function dispatchStorageSaveFailed(): void {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(STORAGE_SAVE_FAILED_EVENT));
    }
  } catch {}
}

export interface StorageEstimateInfo {
  usageBytes: number;
  quotaBytes: number;
  percentUsed: number;
  isPersisted: boolean;
  isSupported: boolean;
}

export interface DetailedStorageBreakdown {
  sessionsCount: number;
  sessionsSizeBytes: number;
  messagesCount: number;
  messagesSizeBytes: number;
  filesCount: number;
  filesSizeBytes: number;
  totalSizeBytes: number;
}

export interface BackupExportData {
  version: 2;
  app: 'Aetheio';
  exportedAt: string;
  userId?: string;
  sessions: ChatSession[];
  messages: Record<string, ChatMessage[]>;
  metadata: {
    totalSessions: number;
    totalMessages: number;
  };
}

export interface BackupImportResult {
  restoredSessions: number;
  restoredMessages: number;
  skippedSessions: number;
  skippedMessages: number;
  mergedSessions: number;
}


/** Hard limits that keep a corrupt/oversized backup from OOM-ing the tab. */
export const BACKUP_LIMITS = {
  /** Refuse files larger than 25 MB before parsing. */
  maxFileBytes: 25 * 1024 * 1024,
  /** Cap counted sessions per import (extra entries are skipped, never truncated silently). */
  maxSessions: 5000,
  /** Cap messages restored per session. */
  maxMessagesPerSession: 10000,
} as const;

const VALID_SENDERS = new Set(['user', 'assistant', 'system']);

function isValidBackupSession(s: any): s is ChatSession {
  return (
    s !== null &&
    typeof s === 'object' &&
    typeof s.id === 'string' &&
    s.id.length > 0 &&
    s.id.length <= 256 &&
    typeof s.title === 'string' &&
    (typeof s.userId === 'string' || typeof s.userId === 'undefined') &&
    (typeof s.createdAt === 'undefined' || typeof s.createdAt === 'string') &&
    (typeof s.updatedAt === 'undefined' || typeof s.updatedAt === 'string')
  );
}

function isValidBackupMessage(m: any): m is ChatMessage {
  return (
    m !== null &&
    typeof m === 'object' &&
    typeof m.id === 'string' &&
    m.id.length > 0 &&
    m.id.length <= 256 &&
    typeof m.sender === 'string' &&
    VALID_SENDERS.has(m.sender) &&
    (typeof m.text === 'undefined' || typeof m.text === 'string') &&
    (typeof m.timestamp === 'undefined' || typeof m.timestamp === 'number')
  );
}

export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const idx = Math.min(i, sizes.length - 1);
  return `${parseFloat((bytes / Math.pow(k, idx)).toFixed(dm))} ${sizes[idx]}`;
}

export const storageManager = {
  async getStorageEstimate(): Promise<StorageEstimateInfo> {
    const isSupported = typeof navigator !== 'undefined' && Boolean(navigator.storage?.estimate);
    if (!isSupported) {
      return {
        usageBytes: 0,
        quotaBytes: 0,
        percentUsed: 0,
        isPersisted: false,
        isSupported: false,
      };
    }

    try {
      const [estimate, isPersisted] = await Promise.all([
        navigator.storage.estimate(),
        navigator.storage.persisted ? navigator.storage.persisted() : Promise.resolve(false),
      ]);

      const usageBytes = estimate.usage || 0;
      const quotaBytes = estimate.quota || 0;
      const percentUsed = quotaBytes > 0 ? (usageBytes / quotaBytes) * 100 : 0;

      return {
        usageBytes,
        quotaBytes,
        percentUsed: Math.min(100, Math.max(0, percentUsed)),
        isPersisted: Boolean(isPersisted),
        isSupported: true,
      };
    } catch (err) {
      console.warn('[StorageManager] Failed to get storage estimate:', err);
      return {
        usageBytes: 0,
        quotaBytes: 0,
        percentUsed: 0,
        isPersisted: false,
        isSupported: true,
      };
    }
  },

  async requestPersistentStorage(): Promise<boolean> {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
      return false;
    }
    try {
      const granted = await navigator.storage.persist();
      return Boolean(granted);
    } catch (err) {
      console.warn('[StorageManager] Persistent storage request failed:', err);
      return false;
    }
  },

  async getDetailedBreakdown(userId?: string): Promise<DetailedStorageBreakdown> {
    let sessionsCount = 0;
    let sessionsSizeBytes = 0;
    let messagesCount = 0;
    let messagesSizeBytes = 0;

    try {
      const targetUid = userId || DEFAULT_STORAGE_UID;
      const sessions = await dbService.getLocalSessions(targetUid);
      sessionsCount = sessions.length;
      sessionsSizeBytes = new Blob([JSON.stringify(sessions)]).size;

      for await (const entry of mapOrdered(sessions, 6, async (session) => {
        try {
          const msgs = await dbService.getLocalMessages(session.id);
          return Array.isArray(msgs) && msgs.length > 0 ? msgs : null;
        } catch {
          return null;
        }
      })) {
        if (!entry) continue;
        messagesCount += entry.length;
        messagesSizeBytes += new Blob([JSON.stringify(entry)]).size;
      }
    } catch (err) {
      console.warn('[StorageManager] Error reading sessions/messages breakdown:', err);
    }

    // 3. Files & media breakdown
    let filesCount = 0;
    let filesSizeBytes = 0;
    try {
      const fileMetrics = await localFileService.getFileStorageMetrics();
      filesCount = fileMetrics.count;
      filesSizeBytes = fileMetrics.sizeBytes;
    } catch (err) {
      console.warn('[StorageManager] Error reading file metrics:', err);
    }

    const totalSizeBytes = sessionsSizeBytes + messagesSizeBytes + filesSizeBytes;

    return {
      sessionsCount,
      sessionsSizeBytes,
      messagesCount,
      messagesSizeBytes,
      filesCount,
      filesSizeBytes,
      totalSizeBytes,
    };
  },

  /**
   * Validate and import a backup JSON file, restoring sessions and messages
   * with deduplication. Corrupt entries are counted in `skippedSessions` /
   * `skippedMessages` and reported — never silently dropped, never fatal.
   */
  async importBackupData(
    jsonText: string,
    targetUserId?: string
  ): Promise<BackupImportResult> {
    if (!jsonText || !jsonText.trim()) {
      throw new Error('This file is empty. Choose a previously exported Aetheio backup (.json).');
    }
    if (jsonText.length > BACKUP_LIMITS.maxFileBytes) {
      throw new Error('This file is too large (over 25 MB). Choose a smaller backup file.');
    }
    let parsed: any;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw new Error('Could not read this file: it is not valid JSON. It may be corrupted or only partly downloaded.');
    }
    return this.importBackupObject(parsed, targetUserId);
  },

  /**
   * Same restore path as importBackupData, but takes an already-parsed object.
   * `importBackupData`'s 25 MB text cap exists for the legacy JSON file picker;
   * a ZIP archive has its own limits and can legitimately be larger, so it
   * hands its parsed chat payload straight to this method.
   */
  async importBackupObject(parsed: any, targetUserId?: string): Promise<BackupImportResult> {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid backup format: expected an Aetheio backup object.');
    }
    if (parsed.app !== undefined && parsed.app !== 'Aetheio') {
      throw new Error(`This backup is for "${parsed.app}", not Aetheio.`);
    }
    if (parsed.version !== undefined && parsed.version !== 1 && parsed.version !== 2) {
      throw new Error(`Unsupported backup version (${parsed.version}). Export a fresh backup from this app version.`);
    }
    if (!Array.isArray(parsed.sessions)) {
      throw new Error('Invalid backup format: missing sessions list. The file may be corrupted.');
    }
    if (parsed.sessions.length > BACKUP_LIMITS.maxSessions) {
      throw new Error(`This backup has ${parsed.sessions.length} chats (limit: ${BACKUP_LIMITS.maxSessions}). Split it into smaller files.`);
    }

    const targetUid = targetUserId || (typeof parsed.userId === 'string' && parsed.userId ? parsed.userId : DEFAULT_STORAGE_UID);
    let skippedSessions = 0;
    const incomingSessions: ChatSession[] = [];
    for (const s of parsed.sessions) {
      if (isValidBackupSession(s)) {
        incomingSessions.push(s);
      } else {
        skippedSessions++;
      }
    }
    if (incomingSessions.length === 0) {
      throw new Error(
        skippedSessions > 0
          ? `No usable chats found — ${skippedSessions} entr${skippedSessions === 1 ? 'y was' : 'ies were'} malformed. The file may be corrupted.`
          : 'No chats found in this backup file.'
      );
    }

    // Fetch current sessions to merge & deduplicate
    let currentSessions: ChatSession[];
    try {
      currentSessions = await dbService.getLocalSessions(targetUid);
    } catch {
      throw new Error('Could not read current chats. Please reload and try the import again.');
    }
    const sessionMap = new Map<string, ChatSession>();

    // Current sessions first
    for (const s of currentSessions) {
      sessionMap.set(s.id, s);
    }

    // Merge incoming sessions, preserving most recent updatedAt
    let restoredSessionsCount = 0;
    for (const incoming of incomingSessions) {
      const existing = sessionMap.get(incoming.id);
      if (!existing) {
        sessionMap.set(incoming.id, { ...incoming, userId: targetUid });
        restoredSessionsCount++;
      } else {
        const existingTime = new Date(existing.updatedAt || 0).getTime();
        const incomingTime = new Date(incoming.updatedAt || 0).getTime();
        if (incomingTime > existingTime) {
          sessionMap.set(incoming.id, { ...incoming, userId: targetUid });
        }
      }
    }

    const mergedSessions = Array.from(sessionMap.values()).sort(
      (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
    );

    try {
      await dbService.saveLocalSessions(targetUid, mergedSessions);
    } catch {
      throw new Error('Import parsed successfully but saving failed — storage may be full. Free space and try again.');
    }

    // Restore messages (only for sessions present in this backup's session list,
    // so stray/orphaned message blobs can never resurrect deleted chats).
    const knownSessionIds = new Set(mergedSessions.map((s) => s.id));
    const messageEntries = parsed.messages && typeof parsed.messages === 'object' && !Array.isArray(parsed.messages)
      ? (Object.entries(parsed.messages) as Array<[string, unknown]>).filter(([, raw]) => Array.isArray(raw))
      : [];
    const outcomes = await mapWithConcurrency(messageEntries, 8, async ([sessionId, rawMsgs]) => {
      const incoming = rawMsgs as unknown[];
      if (!sessionId || !knownSessionIds.has(sessionId)) return { restored: 0, skipped: incoming.length, failed: false };
      if (incoming.length === 0) return { restored: 0, skipped: 0, failed: false };

      let valid = incoming.filter(isValidBackupMessage);
      let skipped = incoming.length - valid.length;
      if (valid.length > BACKUP_LIMITS.maxMessagesPerSession) {
        skipped += valid.length - BACKUP_LIMITS.maxMessagesPerSession;
        valid = valid.slice(0, BACKUP_LIMITS.maxMessagesPerSession);
      }
      if (valid.length === 0) return { restored: 0, skipped, failed: false };

      let currentMsgs: ChatMessage[];
      try {
        currentMsgs = (await dbService.getLocalMessages(sessionId)) || [];
      } catch {
        currentMsgs = [];
      }
      const msgMap = new Map<string, ChatMessage>();
      for (const message of currentMsgs) {
        if (message && typeof message.id === 'string') msgMap.set(message.id, message);
      }
      let restored = 0;
      for (const message of valid) {
        const existing = msgMap.get(message.id);
        if (!existing) {
          msgMap.set(message.id, message);
          restored++;
        } else {
          const existingTime = (existing as any).updatedAt
            ? new Date((existing as any).updatedAt).getTime()
            : existing.streamCheckpointAt ?? existing.timestamp ?? 0;
          const incomingTime = (message as any).updatedAt
            ? new Date((message as any).updatedAt).getTime()
            : message.streamCheckpointAt ?? message.timestamp ?? 0;
          const isNewer = incomingTime > existingTime;
          const isRicherContent =
            incomingTime === existingTime &&
            typeof message.text === 'string' &&
            message.text !== existing.text &&
            message.text.length > (existing.text?.length ?? 0);
          if (isNewer || isRicherContent) {
            msgMap.set(message.id, message);
            restored++;
          }
        }
      }
      const mergedMsgs = Array.from(msgMap.values()).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      try {
        await dbService.saveLocalMessages(sessionId, mergedMsgs);
      } catch {
        return { restored: 0, skipped, failed: true };
      }
      return { restored, skipped, failed: false };
    });

    let restoredMessagesCount = 0;
    let skippedMessages = 0;
    for (const outcome of outcomes) {
      restoredMessagesCount += outcome.restored;
      skippedMessages += outcome.skipped;
      if (outcome.failed) {
        throw new Error('Import parsed successfully but saving messages failed — storage may be full. Free space and try again.');
      }
    }

    return {
      restoredSessions: restoredSessionsCount,
      restoredMessages: restoredMessagesCount,
      skippedSessions,
      skippedMessages,
      mergedSessions: mergedSessions.length,
    };
  },

  /**
   * Remove attachment files whose owning messages no longer exist, keeping
   * files still referenced by persisted messages.
   */
  async pruneOrphanedFiles(): Promise<void> {
    try {
      const keepMessageIds = new Set<string>();
      const sessionIds = await localMessagesStore.keys();
      for (const sessionId of sessionIds) {
        try {
          const msgs = await localMessagesStore.getItem<any[]>(sessionId);
          if (!Array.isArray(msgs)) continue;
          for (const m of msgs) {
            if (m && typeof m.id === 'string' && (m.file || m.additionalFiles)) {
              keepMessageIds.add(m.id);
            }
          }
        } catch {}
      }
      await localFileService.clearAllFiles(keepMessageIds);
    } catch (error) {
      console.warn('[Storage] Failed to prune orphaned files:', error);
      return;
    }
  },

  /**
   * Free space when usage nears the browser quota:
   *   Tier 1 — orphaned attachment files (already unreachable, zero UX cost)
   *   Tier 2 — attachments on the OLDEST chats (chat text survives)
   * Whole chats are never deleted automatically.
   */
  async enforceStorageBudget(userId?: string): Promise<void> {
    try {
      if (!(await this.isOverBudget())) return;

      await this.pruneOrphanedFiles();
      if (!(await this.isOverBudget())) return;

      await this.stripOldestAttachments(userId || DEFAULT_STORAGE_UID);
    } catch (err) {
      console.warn('[StorageManager] enforceStorageBudget failed:', err);
    }
  },

  /**
   * Tier 2 helper: remove attachment *bytes* from the oldest chats while
   * keeping every message's text intact. The UI already renders a graceful
   * "file missing" card when an attachment's data is gone, so users lose
   * images, not conversations.
   */
  async stripOldestAttachments(userId?: string): Promise<number> {
    const targetUid = userId || DEFAULT_STORAGE_UID;
    let stripped = 0;
    try {
      const sessions = await dbService.getLocalSessions(targetUid);
      const sorted = [...sessions].sort(
        (a, b) => new Date(a.updatedAt || a.createdAt || 0).getTime() - new Date(b.updatedAt || b.createdAt || 0).getTime()
      );
      let sessionsVisited = 0;
      for (const session of sorted) {
        if (sessionsVisited >= MAX_SESSIONS_STRIPPED_PER_PASS) break;
        if (!(await this.isOverBudget())) break;
        sessionsVisited++;
        let msgs: ChatMessage[];
        try {
          msgs = (await dbService.getLocalMessages(session.id)) || [];
        } catch {
          continue;
        }
        if (msgs.length === 0) continue;

        let changed = false;
        const next = msgs.map((m: any) => {
          const hasFile = !!(m?.file || m?.additionalFiles?.length);
          if (!hasFile) return m;
          changed = true;
          stripped++;
          const { file, additionalFiles, ...rest } = m;
          // Keep a lightweight marker + original filenames so the UI can show
          // "attachment removed to free space" instead of looking like a bug.
          const names = [file?.name, ...(additionalFiles || []).map((f: any) => f?.name)].filter(Boolean);
          return { ...rest, fileStripped: true, ...(names.length > 0 ? { strippedFileNames: names } : {}) };
        });
        if (changed) {
          try {
            await dbService.saveLocalMessages(session.id, next);
          } catch {
            continue;
          }
        }
      }
      if (stripped > 0) {
        await this.pruneOrphanedFiles();
        dispatchStorageReclaimed({ tier: 'attachments', attachmentsStripped: stripped });
      }
    } catch (err) {
      console.warn('[StorageManager] stripOldestAttachments failed:', err);
    }
    return stripped;
  },

  /**
   * Reactive recovery path: called the moment a storage write fails with a
   * quota error (instead of waiting for the next launch). Runs the same
   * tiered reclamation as the startup sweep, throttled so concurrent
   * failures share one sweep, then retries `retry` once with space freed.
   *
   * Returns whether the write actually succeeded. Callers must not report a
   * save that returned false as saved.
   */
  async recoverFromQuotaPressure(retry: () => Promise<unknown>, userId?: string): Promise<boolean> {
    if (inFlightRecoveryPromise) {
      try {
        await inFlightRecoveryPromise;
        await retry();
        return true;
      } catch (err) {
        console.warn('[StorageManager] Coalesced recovery retry failed:', err);
        dispatchStorageSaveFailed();
        return false;
      }
    }
    const now = Date.now();
    if (now - lastRecoveryAttemptMs < RECOVERY_RETRY_COOLDOWN_MS) return false;
    lastRecoveryAttemptMs = now;
    inFlightRecoveryPromise = this.enforceStorageBudget(userId)
      .then(() => undefined)
      .finally(() => {
        inFlightRecoveryPromise = null;
      });
    try {
      // Reclaim the ACTIVE account's chats — the tiers otherwise sweep the
      // `local-default` bucket, freeing nothing the signed-in user owns.
      await inFlightRecoveryPromise;
      await retry();
      return true;
    } catch (err) {
      console.warn('[StorageManager] Recovery retry after reclamation failed:', err);
      dispatchStorageSaveFailed();
      return false;
    }
  },

  async isOverBudget(): Promise<boolean> {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return false;
    try {
      const { usageBytes, quotaBytes } = await this.getStorageEstimate();
      return quotaBytes > 0 && usageBytes > quotaBytes * QUOTA_PRUNE_FRACTION;
    } catch {
      return false;
    }
  },

  async clearLocalCache(): Promise<void> {
    // Prune only orphaned files: anything still referenced by a persisted
    // message keeps its bytes, so attachments in past chats survive a
    // "Clear cache" (legacy messages offload base64 to the file store).
    await this.pruneOrphanedFiles();

    // Clear Cache Storage (static assets, SW precaches) if available
    if (typeof window !== 'undefined' && 'caches' in window) {
      try {
        const cacheKeys = await caches.keys();
        await Promise.all(cacheKeys.map((k) => caches.delete(k)));
      } catch (err) {
        console.warn('[StorageManager] Error clearing CacheStorage:', err);
      }
    }
  },


  /**
   * Delete data left behind by the removed Memory Vault feature: its two
   * localforage stores plus the persisted settings and unload-mirror keys.
   * Safe to run repeatedly.
   */
  async clearLegacyMemoryData(): Promise<void> {
    for (const storeName of ['memory_vault_facts', 'memory_vault_pending']) {
      try {
        await localforage.createInstance({ name: 'aetheio-storage', storeName }).clear();
      } catch {}
    }
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.removeItem('aetheio-memory-vault-store');
      const doomed: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('aetheio_vault_pending_')) doomed.push(key);
      }
      for (const key of doomed) localStorage.removeItem(key);
    } catch {}
  },

  /**
   * Securely wipe all stored API keys from the crypto vault and localStorage.
   * Covers chat BYOK keys, web-search engine keys, and the vault key itself —
   * the `:backup` snapshot is a real second copy of the ciphertext, so it has
   * to go or the keys stay recoverable after the user asked for them to be
   * cleared.
   */
  async clearAllApiKeys(): Promise<void> {
    // Ciphertext preserved for keys we could not decrypt would otherwise be
    // written back to storage by the empty-state commits below.
    clearUndecryptableKeys();
    const byokState = useByokStore.getState();
    // Custom provider keys live in the same encrypted vault — wipe them too.
    for (const provider of [...BYOK_PROVIDER_IDS, ...byokState.customProviders.map((c) => c.id)]) {
      byokState.clearProviderApiKey(provider);
    }
    useSearchStore.getState().clearAllApiKeys();
    useImageSearchStore.getState().clearAllApiKeys();

    // Wait for search/image stores and serialize final vault key + :backup
    // removal onto byokVault's write chain so no pending setItem can resurrect them.
    await Promise.all([
      flushSearchStorageWrites().catch(() => {}),
      flushImageSearchStorageWrites().catch(() => {}),
      runWithByokWriteLock(async () => {
        resetVaultKeyCache();
        await clearVaultKey().catch(() => {});
        try {
          if (typeof localStorage === 'undefined') return;
          localStorage.removeItem('aetheio-byok-store:backup');
          localStorage.removeItem('aetheio-search-store:backup');
          localStorage.removeItem('aetheio-image-search-store:backup');
        } catch {}
      }),
    ]);
  },

};
