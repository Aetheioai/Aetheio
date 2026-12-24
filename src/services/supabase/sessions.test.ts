import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isValidSessionEntry,
  normalizeSessionEntry,
  sessionMethods,
} from './sessions';
import {
  LEGACY_SESSION_RECOVERY_FLAG_KEY,
  SESSION_CACHE_KEY_PREFIX,
  SESSION_CACHE_LEGACY_KEY,
  localSessionsStore,
  sessionMemoryCache,
} from './state';

function createLocalStorage(): Storage {
  const map = new Map<string, string>();
  const storage = {
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
  };
  return storage as unknown as Storage;
}

const ctx = {
  sessionCacheKey: (userId: string) => `${SESSION_CACHE_KEY_PREFIX}${userId}`,
  saveSessionsCache: vi.fn((_userId: string, sessions: unknown[]) => sessions as never),
};

describe('legacy session cache handling', () => {
  const original = (globalThis as { localStorage?: Storage }).localStorage;

  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = createLocalStorage();
    ctx.saveSessionsCache.mockClear();
  });

  afterEach(() => {
    if (original === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = original;
    }
  });

  it('keeps the legacy key when its contents are unparseable', () => {
    localStorage.setItem(SESSION_CACHE_LEGACY_KEY, '{not json');
    const result = sessionMethods.getCachedSessions.call(ctx as never, 'guest-local');
    expect(result).toEqual([]);
    expect(localStorage.getItem(SESSION_CACHE_LEGACY_KEY)).toBe('{not json');
  });

  it('drops the legacy key only after a valid migration', () => {
    localStorage.setItem(
      SESSION_CACHE_LEGACY_KEY,
      JSON.stringify({
        sessions: [
          {
            id: 'legacy-1',
            title: 'Old chat',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-02T00:00:00.000Z',
          },
        ],
      })
    );

    const result = sessionMethods.getCachedSessions.call(ctx as never, 'guest-local');
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('legacy-1');
    expect(ctx.saveSessionsCache).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SESSION_CACHE_LEGACY_KEY)).toBeNull();
  });

  it('rejects entries without a usable id', () => {
    expect(isValidSessionEntry({ id: 'ok' })).toBe(true);
    expect(isValidSessionEntry({ id: '' })).toBe(false);
    expect(isValidSessionEntry({ id: 42 })).toBe(false);
    expect(isValidSessionEntry(null)).toBe(false);
    expect(isValidSessionEntry('string')).toBe(false);
  });

  it('fills missing timestamps so sorting never yields NaN', () => {
    const normalized = normalizeSessionEntry(
      { id: 's1', title: 'Chat' } as never,
      'guest-local'
    );
    expect(normalized.createdAt).toBeTruthy();
    expect(normalized.updatedAt).toBeTruthy();
    expect(Number.isNaN(new Date(normalized.updatedAt).getTime())).toBe(false);
    expect(normalized.userId).toBe('guest-local');
  });
});

describe('legacy session recovery into guest-local', () => {
  const original = (globalThis as { localStorage?: Storage }).localStorage;

  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = createLocalStorage();
    localStorage.removeItem(LEGACY_SESSION_RECOVERY_FLAG_KEY);
    sessionMemoryCache.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (original === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = original;
    }
  });

  it('recovers once, persists the flag, and does not resurrect deleted chats', async () => {
    localStorage.setItem(
      `${SESSION_CACHE_KEY_PREFIX}old-user`,
      JSON.stringify({
        sessions: [
          {
            id: 'old-1',
            title: 'Old',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      })
    );
    const getItem = vi.spyOn(localSessionsStore, 'getItem').mockResolvedValue(null as never);
    const setItem = vi.spyOn(localSessionsStore, 'setItem').mockResolvedValue(undefined as never);
    const keys = vi.spyOn(localSessionsStore, 'keys').mockResolvedValue([]);
    const removeItem = vi
      .spyOn(localSessionsStore, 'removeItem')
      .mockResolvedValue(undefined as never);

    const first = await sessionMethods.getLocalSessions.call(
      sessionMethods as never,
      'guest-local'
    );
    expect(first.map((s) => s.id)).toEqual(['old-1']);
    expect(setItem).toHaveBeenCalled();
    expect(localStorage.getItem(LEGACY_SESSION_RECOVERY_FLAG_KEY)).toBe('1');
    // The legacy cache key is dropped once the copy is durable.
    expect(localStorage.getItem(`${SESSION_CACHE_KEY_PREFIX}old-user`)).toBeNull();
    expect(getItem).toHaveBeenCalled();
    expect(keys).toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();

    // After deletion, a second read must not bring the chat back.
    sessionMemoryCache.clear();
    getItem.mockResolvedValue([] as never);
    const second = await sessionMethods.getLocalSessions.call(
      sessionMethods as never,
      'guest-local'
    );
    expect(second.map((s) => s.id)).not.toContain('old-1');
  });

  it('leaves legacy data in place when the persisted write fails', async () => {
    localStorage.setItem(
      `${SESSION_CACHE_KEY_PREFIX}old-user`,
      JSON.stringify([{ id: 'keep-1', title: 'Keep', updatedAt: '2026-01-01T00:00:00.000Z' }])
    );
    vi.spyOn(localSessionsStore, 'getItem').mockResolvedValue(null as never);
    vi.spyOn(localSessionsStore, 'setItem').mockRejectedValue(new Error('quota'));
    vi.spyOn(localSessionsStore, 'keys').mockResolvedValue([]);
    vi.spyOn(localSessionsStore, 'removeItem').mockResolvedValue(undefined as never);

    await sessionMethods.getLocalSessions.call(sessionMethods as never, 'guest-local');

    // Flag not set and the source still present, so the next launch can retry.
    expect(localStorage.getItem(LEGACY_SESSION_RECOVERY_FLAG_KEY)).toBeNull();
    expect(localStorage.getItem(`${SESSION_CACHE_KEY_PREFIX}old-user`)).not.toBeNull();
  });
});
