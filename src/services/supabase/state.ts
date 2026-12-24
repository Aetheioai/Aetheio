/** Shared stores and caches for dbService fragments (kept separate to avoid circular imports with supabaseService.ts). */
import localforage from 'localforage';
import type { ChatMessage, ChatSession, UserProfile } from '../../types';
import { ENCRYPTED_DRIVER } from '../encryptedLocalforageDriver';

export const localMessagesStore = localforage.createInstance({
  name: 'aetheio-storage',
  storeName: 'cached_messages',
  driver: ENCRYPTED_DRIVER,
});

export const localSessionsStore = localforage.createInstance({
  name: 'aetheio-storage',
  storeName: 'cached_sessions',
  driver: ENCRYPTED_DRIVER,
});

export const CHAT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Synthetic uid the removed guest mode stored local chats under. */
export const LEGACY_GUEST_UID = 'guest-local';

export const SESSION_CACHE_KEY_PREFIX = 'aetheio_sessions_user_';
export const SESSION_CACHE_LEGACY_KEY = 'aetheio_sessions';
export const SESSION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const SESSION_CACHE_MAX_ENTRIES = 50;
/** Persisted marker so legacy recovery runs once, not on every launch. */
export const LEGACY_SESSION_RECOVERY_FLAG_KEY = 'aetheio_legacy_sessions_recovered_v1';

export const profileCache = new Map<string, { profile: UserProfile; timestamp: number }>();
export const PROFILE_CACHE_TTL_MS = 30 * 1000;

export const sessionMemoryCache = new Map<string, ChatSession[]>();
export const messageMemoryCache = new Map<string, { messages: ChatMessage[]; timestamp: number }>();
export const MESSAGE_CACHE_TTL_MS = 30 * 60 * 1000;
/** Hot sessions kept in memory; full transcripts include base64 attachments. */
export const MESSAGE_MEMORY_CACHE_MAX_SESSIONS = 40;
