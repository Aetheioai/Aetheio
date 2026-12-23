import { useCallback, useEffect, useRef, useState } from 'react';
import { APP_BUILD_ID } from '../version';
import { APP_VERSION } from '../data/changelog';
import { useTranslation } from '../lib/translations';
import {
  clearUpdateState,
  dismissBuild,
  isBuildNewer,
  parseBuildVersion,
  readDismissedBuild,
  wasUpdateAttemptedRecently,
} from '../lib/appUpdate';

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const FOCUS_CHECK_THROTTLE_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

interface UpdateConfig {
  isOpen: boolean;
  /** Display label shown in the dialog. */
  version: string;
  /** Deployed build the prompt refers to; used for persistence. */
  buildId?: string;
  message?: string;
}

export function useAppUpdates() {
  const { t } = useTranslation();
  const [updateConfig, setUpdateConfig] = useState<UpdateConfig>({
    isOpen: false,
    version: APP_VERSION,
  });
  const updateConfigRef = useRef(updateConfig);
  updateConfigRef.current = updateConfig;

  const checkForUpdate = useCallback(
    async (isCancelled: () => boolean) => {
      try {
        // version.json is the build the server actually has. It is the only
        // authority for "an update exists" — remote config rows can be stale
        // and must never produce a prompt the deploy cannot satisfy.
        const response = await fetch(`/version.json?t=${Date.now()}`, {
          cache: 'no-store',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) return;

        const data = await response.json();
        const remoteBuild = parseBuildVersion(data?.version);
        if (!remoteBuild || isCancelled()) return;

        if (!isBuildNewer(remoteBuild, APP_BUILD_ID)) {
          // Running the latest build (or a stale deploy is behind it): no
          // update, and any old dismissal or failed-attempt record is obsolete.
          clearUpdateState();
          return;
        }

        if (readDismissedBuild() === remoteBuild) {
          // Dismissed here or in another tab — make sure no open dialog
          // survives a later check for the same build.
          setUpdateConfig((prev) =>
            prev.isOpen && prev.buildId === remoteBuild ? { ...prev, isOpen: false } : prev
          );
          return;
        }
        if (isCancelled()) return;

        const retryFailed = wasUpdateAttemptedRecently(remoteBuild);
        setUpdateConfig((prev) => {
          if (prev.isOpen && prev.buildId === remoteBuild) return prev;
          return {
            isOpen: true,
            version: `Build ${remoteBuild.slice(-5)}`,
            buildId: remoteBuild,
            message: retryFailed ? t('update.retryFailed') : t('update.newBuild'),
          };
        });
      } catch {
        // Offline or blocked — the next poll retries.
      }
    },
    [t]
  );

  useEffect(() => {
    if (import.meta.env.DEV) return;

    let cancelled = false;
    let inFlight = false;
    let lastCheckAt = 0;

    const runCheck = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      lastCheckAt = Date.now();
      try {
        await checkForUpdate(() => cancelled);
      } finally {
        inFlight = false;
      }
    };

    const runIfStale = () => {
      if (Date.now() - lastCheckAt >= FOCUS_CHECK_THROTTLE_MS) void runCheck();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') runIfStale();
    };

    void runCheck();
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void runCheck();
    }, CHECK_INTERVAL_MS);

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', runIfStale);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', runIfStale);
    };
  }, [checkForUpdate]);

  const dismissUpdate = useCallback(() => {
    const current = updateConfigRef.current;
    // "Later" is a durable choice for this build: polling, focus events and
    // re-renders must not resurrect the dialog until a newer build ships.
    if (current.buildId) dismissBuild(current.buildId);
    setUpdateConfig((prev) => ({ ...prev, isOpen: false }));
  }, []);

  return { updateConfig, dismissUpdate };
}
