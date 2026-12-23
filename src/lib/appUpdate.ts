const DISMISSED_BUILD_KEY = 'aetheio_update_dismissed_build';
const ATTEMPT_BUILD_KEY = 'aetheio_update_attempt_build';
const ATTEMPT_TIME_KEY = 'aetheio_update_attempt_time';

// Legacy updater keys, cleared on next check.
const LEGACY_KEYS = [
  'last_update_attempt_build',
  'last_update_attempt_time',
  'last_update_attempt_manual',
];

const UPDATE_RETRY_WINDOW_MS = 10 * 60 * 1000;

function getStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function parseBuildVersion(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) raw = String(raw);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

// Numeric build IDs are timestamps; only treat strictly newer remote builds as updates.
export function isBuildNewer(remoteBuild: string, currentBuild: string): boolean {
  if (remoteBuild === currentBuild) return false;
  if (/^\d+$/.test(remoteBuild) && /^\d+$/.test(currentBuild)) {
    return Number(remoteBuild) > Number(currentBuild);
  }
  return true;
}

export function readDismissedBuild(): string | null {
  try {
    return getStorage()?.getItem(DISMISSED_BUILD_KEY) || null;
  } catch {
    return null;
  }
}

export function dismissBuild(buildId: string): void {
  try {
    getStorage()?.setItem(DISMISSED_BUILD_KEY, buildId);
  } catch {
    // Non-fatal.
  }
}

export function recordUpdateAttempt(buildId: string): void {
  try {
    const storage = getStorage();
    if (!storage) return;
    storage.setItem(ATTEMPT_BUILD_KEY, buildId);
    storage.setItem(ATTEMPT_TIME_KEY, String(Date.now()));
  } catch {
    // Non-fatal.
  }
}

export function wasUpdateAttemptedRecently(buildId: string, now = Date.now()): boolean {
  try {
    const storage = getStorage();
    if (!storage) return false;
    if (storage.getItem(ATTEMPT_BUILD_KEY) !== buildId) return false;
    const attemptedAt = Number(storage.getItem(ATTEMPT_TIME_KEY));
    if (!Number.isFinite(attemptedAt)) return false;
    const elapsed = now - attemptedAt;
    return elapsed >= 0 && elapsed < UPDATE_RETRY_WINDOW_MS;
  } catch {
    return false;
  }
}

export function clearUpdateState(): void {
  try {
    const storage = getStorage();
    if (!storage) return;
    storage.removeItem(DISMISSED_BUILD_KEY);
    storage.removeItem(ATTEMPT_BUILD_KEY);
    storage.removeItem(ATTEMPT_TIME_KEY);
    for (const key of LEGACY_KEYS) storage.removeItem(key);
  } catch {
    // Non-fatal.
  }
}
