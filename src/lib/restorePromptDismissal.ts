// Persisted per-account so "Start fresh" survives reloads; cleared on sign-out.
const RESTORE_DISMISSED_KEY_PREFIX = 'aetheio_restore_dismissed:';

export function isRestorePromptDismissed(uid: string | null | undefined): boolean {
  if (!uid) return false;
  try {
    return localStorage.getItem(`${RESTORE_DISMISSED_KEY_PREFIX}${uid}`) === '1';
  } catch {
    return false;
  }
}

export function persistRestorePromptDismissal(uid: string | null | undefined): void {
  if (!uid) return;
  try {
    localStorage.setItem(`${RESTORE_DISMISSED_KEY_PREFIX}${uid}`, '1');
  } catch {
  }
}

export function clearRestorePromptDismissal(uid?: string): void {
  try {
    if (uid) {
      localStorage.removeItem(`${RESTORE_DISMISSED_KEY_PREFIX}${uid}`);
      return;
    }
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.startsWith(RESTORE_DISMISSED_KEY_PREFIX)) {
        localStorage.removeItem(key);
      }
    }
  } catch {
  }
}
