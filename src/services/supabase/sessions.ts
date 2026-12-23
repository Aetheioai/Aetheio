/**
 * Chat session persistence. Everything is local-first: IndexedDB holds the
 * authoritative list, localStorage keeps a boot snapshot for instant paint,
 * and memory holds the hot copy.
 *
 * `this` is the merged dbService. The context below lists the members this
 * fragment calls, including the two message methods it delegates to.
 */
import type { ChatMessage, ChatSession } from '../../types';
import { isQuotaError } from '../../utils/quotaErrors';
import {
  LEGACY_GUEST_UID,
  SESSION_CACHE_KEY_PREFIX,
  SESSION_CACHE_LEGACY_KEY,
  SESSION_CACHE_MAX_ENTRIES,
  SESSION_CACHE_TTL_MS,
  localSessionsStore,
  sessionMemoryCache,
} from './state';

/** Minimum gap between session order bumps caused by streaming checkpoints. */
const SESSION_TOUCH_MIN_INTERVAL_MS = 30_000;
const lastSessionTouchAt = new Map<string, number>();
let legacySessionsRecovered = false;

async function recoverLegacySessionsIntoGuest(userId: string): Promise<ChatSession[]> {
  if (legacySessionsRecovered || userId !== LEGACY_GUEST_UID) return [];
  legacySessionsRecovered = true;

  const collected: ChatSession[] = [];
  const seenIds = new Set<string>();
  const addSessions = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && typeof item === 'object' && typeof (item as ChatSession).id === 'string') {
        const s = item as ChatSession;
        if (!seenIds.has(s.id)) {
          seenIds.add(s.id);
          collected.push({ ...s, userId });
        }
      }
    }
  };

  try {
    const keys = await localSessionsStore.keys();
    for (const key of keys) {
      if (key === userId) continue;
      try {
        const stored = await localSessionsStore.getItem<ChatSession[]>(key);
        addSessions(stored);
      } catch {}
    }
  } catch {}

  if (typeof localStorage !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(SESSION_CACHE_KEY_PREFIX)) continue;
        const owner = key.slice(SESSION_CACHE_KEY_PREFIX.length);
        if (owner === userId) continue;
        try {
          const raw = localStorage.getItem(key);
          if (!raw) continue;
          const parsed = JSON.parse(raw);
          addSessions(Array.isArray(parsed) ? parsed : parsed?.sessions);
        } catch {}
      }
    } catch {}
  }

  return collected;
}

interface DbSessionsContext {
  sessionCacheKey(userId: string): string;
  getCachedSessions(userId: string): ChatSession[];
  saveSessionsCache(userId: string, sessions: ChatSession[]): ChatSession[];
  clearSessionsCache(userId?: string): void;
  getLocalSessions(userId: string): Promise<ChatSession[]>;
  saveLocalSessions(userId: string, sessions: ChatSession[]): Promise<void>;
  findSessionOwners(sessionId: string): string[];
  findSessionOwnersInStore(sessionId: string): Promise<string[]>;
  resurrectSession(session: ChatSession, messages?: ChatMessage[]): Promise<void>;
  fetchSessions(userId: string): Promise<ChatSession[]>;
  saveLocalMessages(sessionId: string, messages: ChatMessage[]): Promise<void>;
  deleteLocalMessages(sessionId: string): Promise<void>;
}
export const sessionMethods = {
  sessionCacheKey(userId: string) {
    return `${SESSION_CACHE_KEY_PREFIX}${userId}`;
  },

  getCachedSessions(userId: string): ChatSession[] {
    if (typeof localStorage !== 'undefined') {
      try {
        let raw = localStorage.getItem(this.sessionCacheKey(userId));
        if (!raw) {
          const legacy = localStorage.getItem(SESSION_CACHE_LEGACY_KEY);
          if (legacy) {
            localStorage.removeItem(SESSION_CACHE_LEGACY_KEY);
            try {
              const parsedLegacy = JSON.parse(legacy);
              const sessionsList = Array.isArray(parsedLegacy) ? parsedLegacy : parsedLegacy.sessions;
              if (Array.isArray(sessionsList)) {
                this.saveSessionsCache(userId, sessionsList);
                return sessionsList;
              }
            } catch {}
          }
          return sessionMemoryCache.get(userId) || [];
        }
        const parsed = JSON.parse(raw);
        const savedAt = parsed.savedAt || parsed.cachedAt;
        if (savedAt && Date.now() - savedAt > SESSION_CACHE_TTL_MS) {
          return sessionMemoryCache.get(userId) || [];
        }
        return Array.isArray(parsed.sessions)
          ? parsed.sessions
          : Array.isArray(parsed)
          ? parsed
          : [];
      } catch {
        return [];
      }
    }
    return sessionMemoryCache.get(userId) || [];
  },

  saveSessionsCache(userId: string, sessions: ChatSession[]): ChatSession[] {
    const sorted = [...sessions].sort(
      (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
    );
    sessionMemoryCache.set(userId, sorted);

    // Capped snapshot in localStorage for instant cold boot.
    if (typeof localStorage !== 'undefined') {
      try {
        const bootSnapshot = sorted.slice(0, SESSION_CACHE_MAX_ENTRIES);
        localStorage.setItem(
          this.sessionCacheKey(userId),
          JSON.stringify({
            sessions: bootSnapshot,
            savedAt: Date.now(),
            cachedAt: Date.now(),
          })
        );
      } catch {
        // Quota exceeded in localStorage; IndexedDB holds the authoritative full copy
      }
    }
    return sorted;
  },

  clearSessionsCache(userId?: string) {
    if (userId) {
      sessionMemoryCache.delete(userId);
    } else {
      sessionMemoryCache.clear();
    }
    if (typeof localStorage === 'undefined') return;
    if (userId) {
      localStorage.removeItem(`${SESSION_CACHE_KEY_PREFIX}${userId}`);
      void localSessionsStore.removeItem(userId).catch(() => {});
    } else {
      localStorage.removeItem(SESSION_CACHE_LEGACY_KEY);
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(SESSION_CACHE_KEY_PREFIX)) {
          localStorage.removeItem(k);
        }
      }
      void localSessionsStore.clear().catch(() => {});
    }
  },

  async getLocalSessions(userId: string): Promise<ChatSession[]> {
    // The memory copy is written on every save and is the freshest source;
    // reading IndexedDB first made each checkpoint pay a full deserialize.
    const memory = sessionMemoryCache.get(userId);
    if (memory && memory.length > 0 && (userId !== LEGACY_GUEST_UID || legacySessionsRecovered)) {
      return memory;
    }
    let current: ChatSession[] = [];
    try {
      const fromStore = await localSessionsStore.getItem<ChatSession[]>(userId);
      if (Array.isArray(fromStore) && fromStore.length > 0) {
        current = fromStore;
      }
    } catch (err) {
      console.warn('[Storage] localSessionsStore read fallback:', err);
    }
    if (current.length === 0) {
      current = this.getCachedSessions(userId);
    }

    if (userId === LEGACY_GUEST_UID && !legacySessionsRecovered) {
      const recovered = await recoverLegacySessionsIntoGuest(userId);
      if (recovered.length > 0) {
        const existingIds = new Set(current.map((s) => s.id));
        const missing = recovered.filter((s) => !existingIds.has(s.id));
        if (missing.length > 0) {
          const merged = [...current, ...missing].sort(
            (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
          );
          sessionMemoryCache.set(userId, merged);
          void this.saveLocalSessions(userId, merged).catch(() => {});
          return merged;
        }
      }
    }

    if (current.length > 0) {
      sessionMemoryCache.set(userId, current);
      return current;
    }
    return [];
  },

  async saveLocalSessions(userId: string, sessions: ChatSession[]): Promise<void> {
    const sorted = [...sessions].sort(
      (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
    );
    try {
      await localSessionsStore.setItem(userId, sorted);
    } catch (err) {
      // Quota hit mid-session: reclaim space tier-by-tier, then retry once.
      if (isQuotaError(err)) {
        const { storageManager } = await import('../storageManager');
        const saved = await storageManager.recoverFromQuotaPressure(
          () => localSessionsStore.setItem(userId, sorted),
          userId
        );
        if (saved) {
          this.saveSessionsCache(userId, sorted);
          return;
        }
      }
      console.warn('[Storage] saveLocalSessions failed:', err);
      throw err;
    }
    this.saveSessionsCache(userId, sorted);
  },

  async touchSession(sessionId: string, userId?: string): Promise<void> {
    // Streaming checkpoints fire every few seconds; each touch used to rewrite
    // the whole session list (twice) behind a Supabase session lookup. The
    // sort timestamp only decides list order, so a 30 s granularity is plenty.
    const now = Date.now();
    const last = lastSessionTouchAt.get(sessionId) ?? 0;
    if (now - last < SESSION_TOUCH_MIN_INTERVAL_MS) return;
    lastSessionTouchAt.set(sessionId, now);

    const nowIso = new Date(now).toISOString();
    const applyTouch = async (ownerId: string): Promise<boolean> => {
      const current = await this.getLocalSessions(ownerId);
      if (!current.some((s) => s.id === sessionId)) return false;
      const next = current.map((s) =>
        s.id === sessionId ? { ...s, updatedAt: nowIso, lastMessageAt: nowIso } : s
      );
      await this.saveLocalSessions(ownerId, next);
      return true;
    };

    try {
      for (const owner of this.findSessionOwners(sessionId)) {
        if (owner === userId) continue;
        try {
          await applyTouch(owner);
        } catch {}
      }
    } catch {}
  },

  findSessionOwners(sessionId: string): string[] {
    const owners: string[] = [];
    try {
      if (typeof localStorage !== 'undefined') {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (!k || !k.startsWith(SESSION_CACHE_KEY_PREFIX)) continue;
          try {
            const raw = localStorage.getItem(k);
            if (!raw) continue;
            const parsed = JSON.parse(raw);
            const list: unknown = Array.isArray(parsed) ? parsed : parsed.sessions;
            if (Array.isArray(list) && (list as any[]).some((s) => s?.id === sessionId)) {
              owners.push(k.slice(SESSION_CACHE_KEY_PREFIX.length));
            }
          } catch {}
        }
      }
    } catch {}
    for (const [uid, list] of sessionMemoryCache.entries()) {
      if (list.some((s) => s.id === sessionId) && !owners.includes(uid)) {
        owners.push(uid);
      }
    }
    return owners;
  },

  async findSessionOwnersInStore(sessionId: string): Promise<string[]> {
    const owners = new Set<string>(this.findSessionOwners(sessionId));
    try {
      const keys = await localSessionsStore.keys();
      for (const uid of keys) {
        if (owners.has(uid)) continue;
        try {
          const list = await localSessionsStore.getItem<ChatSession[]>(uid);
          if (Array.isArray(list) && list.some((s) => s?.id === sessionId)) {
            owners.add(uid);
          }
        } catch {}
      }
    } catch {}
    return [...owners];
  },

  async resurrectSession(session: ChatSession, messages?: ChatMessage[]): Promise<void> {
    try {
      const nowIso = new Date().toISOString();
      const updatedSession: ChatSession = {
        ...session,
        updatedAt: nowIso,
        lastMessageAt: nowIso,
      };
      if (session.userId) {
        const currentLocal = await this.getLocalSessions(session.userId);
        const nextLocal = [updatedSession, ...currentLocal.filter((s) => s.id !== session.id)];
        await this.saveLocalSessions(session.userId, nextLocal);
      }
      if (messages && messages.length > 0) {
        await this.saveLocalMessages(session.id, messages);
      }
    } catch (err) {
      console.warn('[Storage] resurrectSession notice:', err);
    }
  },


  async fetchSessions(userId: string): Promise<ChatSession[]> {
    try {
      const localSessions = await this.getLocalSessions(userId);
      return localSessions.sort(
        (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
      );
    } catch (error) {
      console.error('[Storage] fetchSessions error:', error);
      return [];
    }
  },

  async fetchMoreSessions(
    _userId: string,
    _lastDoc = 0,
    _pageSize = 10
  ): Promise<{ sessions: ChatSession[]; lastDoc: any }> {
    return { sessions: [], lastDoc: null };
  },

  subscribeToSessions(
    userId: string,
    onUpdate: (sessions: ChatSession[], lastDoc: any) => void,
    onError: (error: any) => void,
    _pageSize = 10
  ) {
    let isActive = true;
    this.fetchSessions(userId).then((sessions) => {
      if (!isActive) return;
      onUpdate(sessions, sessions.length);
    }).catch((err) => {
      if (isActive && onError) onError(err);
    });

    return () => {
      isActive = false;
    };
  },

  async createSession(session: ChatSession) {
    const nowIso = new Date().toISOString();
    const sessionWithTimestamps: ChatSession = {
      ...session,
      createdAt: session.createdAt || nowIso,
      updatedAt: nowIso,
      lastMessageAt: nowIso,
    };
    if (session.userId) {
      const current = await this.getLocalSessions(session.userId);
      const next = [sessionWithTimestamps, ...current.filter((s) => s.id !== session.id)];
      await this.saveLocalSessions(session.userId, next);
    }
  },

  async updateSession(sessionId: string, data: Partial<ChatSession>, userId?: string) {
    const nextUpdatedAt = data.updatedAt || new Date().toISOString();
    const applyTo = async (ownerId: string) => {
      const current = await this.getLocalSessions(ownerId);
      if (!current.some((s) => s.id === sessionId)) return false;
      const next = current.map((s) => (s.id === sessionId ? { ...s, ...data, updatedAt: nextUpdatedAt } : s));
      await this.saveLocalSessions(ownerId, next);
      return true;
    };
    const explicitOwner = userId || data.userId;
    if (explicitOwner) {
      await applyTo(explicitOwner);
      return;
    }
    // Callers (title bumps, mode flips, updatedAt touches) typically omit
    // userId — resolve the owner from local caches and IDB so older
    // sessions beyond the 50-item localStorage snapshot still persist.
    const owners = await this.findSessionOwnersInStore(sessionId);
    for (const owner of owners) {
      try {
        await applyTo(owner);
      } catch {}
    }
  },

  async deleteSession(sessionId: string, userId?: string) {
    let removed = false;
    if (userId) {
      const current = await this.getLocalSessions(userId);
      await this.saveLocalSessions(userId, current.filter((s) => s.id !== sessionId));
      removed = true;
    } else {
      // Caller omitted userId (common path) — remove from every cache/IDB store
      // that contains the session so deletes persist across refresh.
      const owners = await this.findSessionOwnersInStore(sessionId);
      for (const owner of owners) {
        const current = await this.getLocalSessions(owner);
        await this.saveLocalSessions(owner, current.filter((s) => s.id !== sessionId));
        removed = true;
      }
    }
    if (removed || !userId) {
      await this.deleteLocalMessages(sessionId);
    }
  },

  async deleteAllSessions(userId: string, beforeIso?: string) {
    const current = await this.getLocalSessions(userId);
    if (beforeIso) {
      const cutoff = new Date(beforeIso).getTime();
      const remaining: ChatSession[] = [];
      const removed: ChatSession[] = [];
      for (const s of current) {
        if (new Date(s.createdAt).getTime() > cutoff) remaining.push(s);
        else removed.push(s);
      }
      await this.saveLocalSessions(userId, remaining);
      for (const s of removed) {
        try {
          await this.deleteLocalMessages(s.id);
        } catch {}
      }
    } else {
      this.clearSessionsCache(userId);
      try {
        await localSessionsStore.removeItem(userId);
      } catch {}
      // Only drop messages for this user's sessions — never wipe the whole
      // store (that would delete other users'/guest chats on shared devices).
      for (const s of current) {
        try {
          await this.deleteLocalMessages(s.id);
        } catch {}
      }
    }
  },
} satisfies ThisType<DbSessionsContext>;
