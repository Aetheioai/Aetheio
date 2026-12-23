import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'aetheio_pinned_sessions';
const SYNC_EVENT = 'aetheio-pinned-sessions-changed';

const getPinnedSessionIds = (): string[] => {
    try {
        const saved = localStorage.getItem(STORAGE_KEY);
        const parsed = saved ? JSON.parse(saved) : [];
        return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
        return [];
    }
};

const setSessionPinned = (id: string, pinned: boolean): string[] => {
    const prev = getPinnedSessionIds();
    const exists = prev.includes(id);
    const next = pinned
        ? (exists ? prev : [...prev, id])
        : prev.filter((i) => i !== id);
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(SYNC_EVENT));
        }
        return next;
    } catch (e) {
        console.warn('Failed to persist pinned sessions; rolling back:', e);
        return prev;
    }
};

export function prunePinnedSessions(validSessionIds: Set<string>): string[] {
    const prev = getPinnedSessionIds();
    const next = prev.filter((id) => validSessionIds.has(id));
    if (next.length === prev.length) return prev;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(SYNC_EVENT));
        }
        return next;
    } catch (e) {
        console.warn('Failed to prune pinned sessions:', e);
        return prev;
    }
}

export function usePinnedSessions(validSessionIds?: Set<string>) {
    const [pinnedIds, setPinnedIds] = useState<string[]>(getPinnedSessionIds);

    // Sync across tabs and same-window callers (e.g. Live Mode).
    useEffect(() => {
        const onStorage = (e: StorageEvent) => {
            if (e.key === STORAGE_KEY) setPinnedIds(getPinnedSessionIds());
        };
        const onSync = () => setPinnedIds(getPinnedSessionIds());
        window.addEventListener('storage', onStorage);
        window.addEventListener(SYNC_EVENT, onSync);
        return () => {
            window.removeEventListener('storage', onStorage);
            window.removeEventListener(SYNC_EVENT, onSync);
        };
    }, []);

    useEffect(() => {
        if (!validSessionIds) return;
        const pruned = prunePinnedSessions(validSessionIds);
        setPinnedIds(pruned);
    }, [validSessionIds]);

    const togglePin = useCallback((id: string) => {
        const next = setSessionPinned(id, !getPinnedSessionIds().includes(id));
        setPinnedIds(next);
    }, []);

    return { pinnedIds, togglePin };
}
