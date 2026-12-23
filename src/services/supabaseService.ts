import {
  ChatSession,
  ChatMessage,
  UserProfile,
} from '../types';
import { localFileService } from './localFileService';
import { isQuotaError } from '../utils/quotaErrors';
import { bugReportMethods } from './supabase/bugReports';
import { feedbackMethods } from './supabase/feedback';
import {
  LEGACY_GUEST_UID,
  MESSAGE_CACHE_TTL_MS,
  MESSAGE_MEMORY_CACHE_MAX_SESSIONS,
  SESSION_CACHE_KEY_PREFIX,
  localMessagesStore,
  localSessionsStore,
  messageMemoryCache,
  profileCache,
  sessionMemoryCache,
} from './supabase/state';

export { CHAT_EXPIRY_MS, localMessagesStore, localSessionsStore } from './supabase/state';

import { sessionMethods } from './supabase/sessions';

const LOCAL_ONLY_ERR = () => new Error('Cloud authentication is disabled in local-only mode.');
const LOCAL_PROFILE_KEY = 'aetheio_local_profile';

function readLocalProfile(userId: string): UserProfile | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(LOCAL_PROFILE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      id: userId,
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'Local User',
      language: typeof parsed.language === 'string' ? parsed.language : 'english',
      followUpSuggestionsEnabled: parsed.followUpSuggestionsEnabled === true,
    } as UserProfile;
  } catch {
    return null;
  }
}

function writeLocalProfile(userId: string, patch: Partial<UserProfile>): UserProfile {
  const existing = readLocalProfile(userId) || ({ id: userId, name: 'Local User', language: 'english', followUpSuggestionsEnabled: false } as UserProfile);
  const next: UserProfile = { ...existing, ...patch, id: userId };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        LOCAL_PROFILE_KEY,
        JSON.stringify({
          name: next.name,
          language: next.language,
          followUpSuggestionsEnabled: next.followUpSuggestionsEnabled === true,
        })
      );
    }
  } catch {}
  return next;
}

export const authService = {
  signInWithGoogle: async (): Promise<any> => { throw LOCAL_ONLY_ERR(); },
  createGoogleOAuthUrl: async (_redirectTo: string): Promise<string> => { throw LOCAL_ONLY_ERR(); },
  signInWithPassword: async (_email: string, _password: string): Promise<any> => { throw LOCAL_ONLY_ERR(); },
  signUpWithPassword: async (_email: string, _password: string, _name?: string): Promise<any> => { throw LOCAL_ONLY_ERR(); },
  resetPasswordForEmail: async (_email: string): Promise<any> => { throw LOCAL_ONLY_ERR(); },
  updatePassword: async (_newPassword: string): Promise<any> => { throw LOCAL_ONLY_ERR(); },
  signOut: async (): Promise<void> => {},
};

export async function getSupabaseToken(_forceRefresh = false): Promise<string | null> {
  return null;
}

/**
 * True when `incoming` is an OLDER write than the row already stored.
 *
 * Streaming checkpoints are fire-and-forget, so one can still be in flight when
 * the turn finishes (or when a repair settles a dead turn). Every write that
 * matters carries a monotonic `streamCheckpointAt`; a write stamped earlier
 * than the stored row must lose, or a finished answer gets rolled back to an
 * in-flight snapshot.
 */
function isStaleWrite(stored: ChatMessage, incoming: ChatMessage): boolean {
  const storedAt = stored.streamCheckpointAt ?? 0;
  const incomingAt = incoming.streamCheckpointAt ?? 0;
  return incomingAt > 0 && storedAt > incomingAt;
}

/**
 * One writer per session.
 *
 * `saveMessage` rewrites the WHOLE message list, so two saves that start from
 * the same snapshot silently drop each other: the second write is built from a
 * list that never contained the first message. That is not theoretical — the
 * send path persists the user message and the first stream checkpoint at the
 * same moment on a brand-new chat, and the losing write took the prompt with
 * it (leaving an interrupted reply with nothing above it, and a retry that had
 * no user turn to re-run).
 *
 * Chaining per session is enough: writes to different chats never touch the
 * same list, and every caller keeps its own ordering.
 */
const messageWriteQueues = new Map<string, Promise<unknown>>();

function queueMessageWrite<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = messageWriteQueues.get(sessionId) ?? Promise.resolve();
  const next = previous.then(task, task);
  // Keep the chain alive even when a write rejects; the caller still sees it.
  const tail = next.catch(() => undefined).then(() => {
    // Drop the queue once it drains, so the map tracks in-flight work rather
    // than every session this device has ever written.
    if (messageWriteQueues.get(sessionId) === tail) messageWriteQueues.delete(sessionId);
  });
  messageWriteQueues.set(sessionId, tail);
  return next;
}

export const dbService = {
  async getUserProfile(userId: string, _forceRefresh = false): Promise<UserProfile | null> {
    const profile = readLocalProfile(userId);
    if (profile) {
      profileCache.set(userId, { profile, timestamp: Date.now() });
    }
    return profile;
  },

  subscribeToUserProfile(
    userId: string,
    onUpdate: (profile: UserProfile) => void,
    _onError?: (error: any) => void
  ) {
    const profile = readLocalProfile(userId);
    if (profile) onUpdate(profile);
    return () => {};
  },

  async createUserProfile(userId: string, data: Partial<UserProfile>) {
    const profile = writeLocalProfile(userId, data);
    profileCache.set(userId, { profile, timestamp: Date.now() });
  },

  async updateUserProfile(userId: string, data: Partial<UserProfile>) {
    const profile = writeLocalProfile(userId, data);
    profileCache.set(userId, { profile, timestamp: Date.now() });
  },

  async logAuditTrail(action: string, targetId: string, details: Record<string, any>): Promise<void> {
    try {
      if (import.meta.env?.DEV) {
        console.debug('[Audit]', action, targetId, details || {});
      }
    } catch {}
  },

  async verifyAdminAccess(): Promise<void> {
    throw LOCAL_ONLY_ERR();
  },

  async updateUserBanStatus(
    _userId: string,
    _banned: boolean,
    _bannedReason = 'Account banned by admin.'
  ): Promise<void> {
    throw LOCAL_ONLY_ERR();
  },

  async banEmailAddress(_email: string, _reason = 'Banned by admin'): Promise<void> {
    throw LOCAL_ONLY_ERR();
  },

  async unbanEmailAddress(_email: string): Promise<void> {
    throw LOCAL_ONLY_ERR();
  },

  async getBannedEmails(): Promise<{ email: string; bannedAt: number; reason?: string }[]> {
    return [];
  },

  async isEmailBanned(_email?: string | null): Promise<boolean> {
    return false;
  },

  async getAllUsers(_pageSize = 50, _lastDoc = 0): Promise<{ users: UserProfile[]; lastDoc: any }> {
    return { users: [], lastDoc: null };
  },

  async getAllUsersPaginated(pageSize = 50, lastDoc?: any) {
    return this.getAllUsers(pageSize, lastDoc);
  },

  async searchUsersByEmail(_emailPrefix: string): Promise<UserProfile[]> {
    return [];
  },

  ...sessionMethods,

  /**
   * Rebuild displayable attachment URLs after a page load because `blob:` URLs
   * die on refresh/OTA. Rebuilds `data:` URLs from inline base64 or IndexedDB.
   */
  async _hydrateMessagesLocally(messages: ChatMessage[]): Promise<ChatMessage[]> {
    const hydrateOne = async (
      file: NonNullable<ChatMessage['file']>,
      messageId: string,
      index: number | string
    ): Promise<NonNullable<ChatMessage['file']>> => {
      const hasSelfContainedUrl = !!file.url && !file.url.startsWith('blob:');
      if (hasSelfContainedUrl) return file;

      let base64 = file.base64;
      if (!base64) {
        // Legacy path: base64 offloaded to the IndexedDB file store.
        try {
          base64 = (await localFileService.getFileLocally(messageId, index)) || undefined;
        } catch {}
      }
      if (base64) {
        return {
          ...file,
          url: `data:${file.type || 'application/octet-stream'};base64,${base64}`,
        };
      }
      // Nothing recoverable — drop the dead blob: URL so the UI renders its
      // graceful "file missing" card instead of a broken image.
      if (file.url) return { ...file, url: undefined };
      return file;
    };

    return Promise.all(
      messages.map(async (msg) => {
        if (!msg.file && !msg.additionalFiles) return msg;
        const [file, additionalFiles] = await Promise.all([
          msg.file ? hydrateOne(msg.file, msg.id, 0) : Promise.resolve(msg.file),
          msg.additionalFiles
            ? Promise.all(msg.additionalFiles.map((f, i) => hydrateOne(f, msg.id, i)))
            : Promise.resolve(msg.additionalFiles),
        ]);
        if (file === msg.file && additionalFiles === msg.additionalFiles) return msg;
        return {
          ...msg,
          ...(msg.file ? { file } : {}),
          ...(msg.additionalFiles ? { additionalFiles } : {}),
        };
      })
    );
  },

  async getLocalMessages(sessionId: string): Promise<ChatMessage[] | null> {
    try {
      const fromMem = messageMemoryCache.get(sessionId);
      if (fromMem && fromMem.messages.length > 0) return fromMem.messages;
      const stored = await localMessagesStore.getItem<ChatMessage[]>(sessionId);
      if (Array.isArray(stored) && stored.length > 0) {
        messageMemoryCache.set(sessionId, { messages: stored, timestamp: Date.now() });
        return stored;
      }
    } catch {}
    return null;
  },

  async saveLocalMessages(sessionId: string, messages: ChatMessage[]): Promise<void> {
    try {
      await localMessagesStore.setItem(sessionId, messages);
    } catch (err) {
      // Quota hit mid-session: reclaim space tier-by-tier, then retry once.
      if (isQuotaError(err)) {
        const { storageManager } = await import('./storageManager');
        const saved = await storageManager.recoverFromQuotaPressure(
          () => localMessagesStore.setItem(sessionId, messages),
          'guest-local'
        );
        if (saved) {
          this._updateMessageMemoryCache(sessionId, messages);
          return;
        }
      }
      console.warn('[LocalForage] saveLocalMessages failed:', err);
      throw err;
    }
    this._updateMessageMemoryCache(sessionId, messages);
  },

  _updateMessageMemoryCache(sessionId: string, messages: ChatMessage[]): void {
    messageMemoryCache.set(sessionId, { messages, timestamp: Date.now() });
    if (messageMemoryCache.size > MESSAGE_MEMORY_CACHE_MAX_SESSIONS) {
      // Drop the coldest sessions; IndexedDB still holds every transcript.
      const coldest = [...messageMemoryCache.entries()].sort(
        (a, b) => a[1].timestamp - b[1].timestamp
      );
      for (let i = 0; i < coldest.length - MESSAGE_MEMORY_CACHE_MAX_SESSIONS; i++) {
        messageMemoryCache.delete(coldest[i][0]);
      }
    }
  },

  async deleteLocalMessages(sessionId: string): Promise<void> {
    return queueMessageWrite(sessionId, async () => {
      messageMemoryCache.delete(sessionId);
      try {
        await localMessagesStore.removeItem(sessionId);
      } catch {}
    });
  },

  getCachedMessages(sessionId: string): ChatMessage[] | null {
    const cached = messageMemoryCache.get(sessionId);
    if (cached && Date.now() - cached.timestamp < MESSAGE_CACHE_TTL_MS) {
      return cached.messages;
    }
    return null;
  },

  async getMessages(sessionId: string, options?: { skipHydration?: boolean }): Promise<ChatMessage[]> {
    try {
      const localMsgs = (await this.getLocalMessages(sessionId)) || [];
      const hydrated = options?.skipHydration ? localMsgs : await this._hydrateMessagesLocally(localMsgs);
      return hydrated;
    } catch (error) {
      console.error('[Storage] getMessages error:', error);
      return [];
    }
  },

  async getMessagesAfterTimestamp(
    sessionId: string,
    timestamp: number,
    options?: { skipHydration?: boolean }
  ): Promise<ChatMessage[]> {
    try {
      const localMsgs = (await this.getLocalMessages(sessionId)) || [];
      const filtered = localMsgs.filter((m) => (m.timestamp || 0) > timestamp);
      if (options?.skipHydration) return filtered;
      return await this._hydrateMessagesLocally(filtered);
    } catch {
      return [];
    }
  },

  subscribeToMessages(
    sessionId: string,
    onUpdate: (messages: ChatMessage[]) => void,
    onError?: (error: any) => void
  ) {
    let isActive = true;
    const cached = this.getCachedMessages(sessionId);
    if (cached && cached.length > 0) {
      onUpdate(cached);
    }
    this.getMessages(sessionId).then((msgs) => {
      if (!isActive) return;
      onUpdate(msgs);
    }).catch((err) => {
      if (!isActive) return;
      if (onError) onError(err);
    });

    return () => {
      isActive = false;
    };
  },

  async saveMessage(sessionId: string, message: ChatMessage) {
    return queueMessageWrite(sessionId, async () => {
      const list = messageMemoryCache.get(sessionId)?.messages ?? (await this.getLocalMessages(sessionId)) ?? [];
      const idx = list.findIndex((m) => m.id === message.id);
      let nextList: ChatMessage[];
      if (idx >= 0) {
        // Streaming checkpoints are fire-and-forget, so a monotonic timestamp
        // prevents an in-flight snapshot from overwriting a finished answer.
        if (isStaleWrite(list[idx], message)) return;
        nextList = list.slice();
        nextList[idx] = message;
      } else {
        nextList = [...list, message].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      }
      await this.saveLocalMessages(sessionId, nextList);
      void this.touchSession(sessionId);
    });
  },

  async deleteMessage(sessionId: string, messageId: string) {
    // Same queue as saveMessage so a concurrent save cannot undo a delete.
    return queueMessageWrite(sessionId, async () => {
      const list = messageMemoryCache.get(sessionId)?.messages ?? (await this.getLocalMessages(sessionId)) ?? [];
      const remaining = list.filter((m) => m.id !== messageId);
      await this.saveLocalMessages(sessionId, remaining);
    });
  },

  // Re-key legacy 'guest-local' sessions on first real sign-in. Messages are
  // keyed by sessionId so only the session list moves.
  async migrateGuestChatsToUser(realUid: string): Promise<number> {
    if (!realUid || realUid === LEGACY_GUEST_UID) return -1;
    const flagKey = `aetheio_guest_migrated_${realUid}`;
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(flagKey) === '1') return -1;

      // Read the guest session list straight from the store (bypassing the
      // memory cache so a stale empty list can't hide real data).
      let guestSessions: ChatSession[] | null = null;
      try {
        const stored = await localSessionsStore.getItem<ChatSession[]>(LEGACY_GUEST_UID);
        if (Array.isArray(stored) && stored.length > 0) guestSessions = stored;
      } catch {}
      if (!guestSessions && typeof localStorage !== 'undefined') {
        try {
          const raw = localStorage.getItem(`${SESSION_CACHE_KEY_PREFIX}${LEGACY_GUEST_UID}`);
          if (raw) {
            const parsed = JSON.parse(raw);
            const list: unknown = Array.isArray(parsed) ? parsed : parsed?.sessions;
            if (Array.isArray(list) && list.length > 0) guestSessions = list as ChatSession[];
          }
        } catch {}
      }

      let migrated = 0;
      if (guestSessions && guestSessions.length > 0) {
        const current = await this.getLocalSessions(realUid);
        const existingIds = new Set(current.map((s) => s.id));
        const adoptable = guestSessions
          .filter((s) => s && typeof s.id === 'string' && !existingIds.has(s.id))
          .map((s) => ({ ...s, userId: realUid }));
        migrated = adoptable.length;
        if (migrated > 0) {
          const merged = [...adoptable, ...current].sort(
            (a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime()
          );
          await localSessionsStore.setItem(realUid, merged);
          sessionMemoryCache.set(realUid, merged);
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(`${SESSION_CACHE_KEY_PREFIX}${realUid}`, JSON.stringify(merged));
            }
          } catch {}
        }
      }

      // Drop the guest session list from every cache tier.
      try { await localSessionsStore.removeItem(LEGACY_GUEST_UID); } catch {}
      sessionMemoryCache.delete(LEGACY_GUEST_UID);
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(`${SESSION_CACHE_KEY_PREFIX}${LEGACY_GUEST_UID}`);
        }
      } catch {}

      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem('aetheio_guest_mode');
          localStorage.removeItem('aetheio_guest_profile');
        }
      } catch {}

      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(flagKey, '1');
      } catch {}
      return migrated;
    } catch (err) {
      console.warn('[Storage] Guest chat migration notice:', err);
      return -1;
    }
  },


  ...bugReportMethods,

  ...feedbackMethods,
};
