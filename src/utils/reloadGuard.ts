/**
 * reloadGuard.ts — Page-reload loop protection for recovery paths that
 * reload the app to fix themselves (stale deployment chunks, corrupt SW
 * state). A reload fixes a stale-chunk failure once; if the SAME failure
 * survives repeated reloads, reloading again is an infinite loop that bricks
 * the app on a blank screen and never surfaces the real error.
 *
 * Callers ask permission before reloading: the first MAX_RELOADS attempts
 * within the window are allowed, then the guard refuses and the caller must
 * surface the error through normal error handling (ErrorBoundary, toast…).
 * State lives in sessionStorage so it survives the reload itself but resets
 * when the tab is closed or the user starts fresh.
 */

const GUARD_KEY = 'aetheio:reload-guard';

export const MAX_AUTO_RELOADS = 2;
const RELOAD_WINDOW_MS = 30_000;

interface GuardState {
  count: number;
  startedAt: number;
}

function readState(raw: string | null): GuardState {
  try {
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GuardState>;
      if (typeof parsed.count === 'number' && typeof parsed.startedAt === 'number') {
        return { count: parsed.count, startedAt: parsed.startedAt };
      }
    }
  } catch {}
  return { count: 0, startedAt: Date.now() };
}

/**
 * Ask permission to perform an automatic recovery reload. Returns true
 * (and records the attempt) when under the budget, false when the app has
 * already reloaded too many times — the caller must then handle the error
 * visibly instead of looping.
 */
export function requestAutoReload(): boolean {
  try {
    if (typeof sessionStorage === 'undefined') return false;
    const state = readState(sessionStorage.getItem(GUARD_KEY));
    const windowExpired = Date.now() - state.startedAt > RELOAD_WINDOW_MS;
    const next: GuardState = windowExpired
      ? { count: 1, startedAt: Date.now() }
      : { count: state.count + 1, startedAt: state.startedAt };
    if (next.count > MAX_AUTO_RELOADS) return false;
    sessionStorage.setItem(GUARD_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

/** Test/teardown helper: forget all recorded reload attempts. */
export function resetReloadGuard(): void {
  try {
    sessionStorage.removeItem(GUARD_KEY);
  } catch {}
}
