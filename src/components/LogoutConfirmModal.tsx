import React, { useCallback, useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { AlertCircle, Download, Loader2, LogOut, X } from 'lucide-react';
import { useTranslation } from '../lib/translations';
import { downloadBackupArchive } from '../services/backupArchive';

interface PreparedLogoutBackup {
  blob: Blob;
  filename: string;
}

interface LogoutConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Built while the dialog is open, so the click itself starts the download. */
  prepareBackup: () => Promise<PreparedLogoutBackup>;
  /** Signs out. Resolves false when sign-out failed. */
  onLogout: () => Promise<boolean>;
}

export const LogoutConfirmModal: React.FC<LogoutConfirmModalProps> = React.memo(
  ({ isOpen, onClose, prepareBackup, onLogout }) => {
    const { t } = useTranslation();
    const [archive, setArchive] = useState<PreparedLogoutBackup | null>(null);
    const [prepError, setPrepError] = useState<string | null>(null);
    const [isPreparing, setIsPreparing] = useState(false);
    const [isLoggingOut, setIsLoggingOut] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
      if (!isOpen) {
        setArchive(null);
        setPrepError(null);
        setIsPreparing(false);
        setIsLoggingOut(false);
        setAttempt(0);
        return;
      }

      let cancelled = false;
      setArchive(null);
      setPrepError(null);
      setIsPreparing(true);
      prepareBackup()
        .then((prepared) => {
          if (!cancelled) setArchive(prepared);
        })
        .catch((err) => {
          if (!cancelled) {
            setPrepError((err as Error)?.message || 'Could not create your backup. Please try again.');
          }
        })
        .finally(() => {
          if (!cancelled) setIsPreparing(false);
        });

      return () => {
        cancelled = true;
      };
      // `t` is intentionally absent: it is a fresh function every render and
      // would restart this preparation on each state update.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, prepareBackup, attempt]);

    useEffect(() => {
      if (!isOpen) return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && !isLoggingOut) {
          event.preventDefault();
          onClose();
        }
      };
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }, [isOpen, isLoggingOut, onClose]);

    const handleDownloadAndLogout = useCallback(async () => {
      if (!archive || isLoggingOut) return;
      setIsLoggingOut(true);
      setPrepError(null);
      try {
        // This runs synchronously inside the click gesture, so the browser
        // treats it as a user-initiated download.
        downloadBackupArchive(archive.blob, archive.filename);
        const ok = await onLogout();
        if (!ok) {
          setPrepError(t('logout.logoutError'));
          setIsLoggingOut(false);
        }
      } catch (err) {
        setPrepError((err as Error)?.message || t('logout.logoutError'));
        setIsLoggingOut(false);
      }
    }, [archive, isLoggingOut, onLogout, t]);

    const handleSkipBackup = useCallback(async () => {
      if (isLoggingOut) return;
      setIsLoggingOut(true);
      setPrepError(null);
      try {
        const ok = await onLogout();
        if (!ok) {
          setPrepError(t('logout.logoutError'));
          setIsLoggingOut(false);
        }
      } catch (err) {
        setPrepError((err as Error)?.message || t('logout.logoutError'));
        setIsLoggingOut(false);
      }
    }, [isLoggingOut, onLogout, t]);

    const primaryLabel = isPreparing
      ? t('logout.preparing')
      : isLoggingOut
        ? t('logout.loggingOut')
        : prepError
          ? t('logout.retryBackup')
          : t('logout.downloadAndLogout');

    return (
      <AnimatePresence>
        {isOpen && (
          <motion.div
            key="logout-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => {
              if (!isLoggingOut) onClose();
            }}
            className="fixed inset-0 z-[999] flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm"
          >
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              transition={{ duration: 0.15 }}
              style={{ willChange: 'transform, opacity' }}
              role="dialog"
              aria-modal="true"
              aria-labelledby="logout-backup-title"
              onClick={(e) => e.stopPropagation()}
              className="relative w-full max-w-sm bg-[var(--color-bg-elevated)] rounded-2xl overflow-hidden shadow-2xl border border-[var(--color-border-subtle)]"
            >
              <div className="relative px-7 pt-8 pb-6">
                <button
                  onClick={onClose}
                  disabled={isLoggingOut}
                  className="absolute top-3.5 right-3.5 p-2 rounded-lg text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] transition-colors disabled:opacity-40 cursor-pointer disabled:cursor-default"
                  aria-label="Close"
                >
                  <X size={16} />
                </button>

                <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)]">
                  <Download size={20} strokeWidth={1.9} />
                </div>

                <h2
                  id="logout-backup-title"
                  className="mt-5 text-xl font-semibold tracking-tight text-[var(--color-text-primary)]"
                >
                  {t('logout.title')}
                </h2>
                <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--color-text-secondary)]">
                  {t('logout.description')}
                </p>

                {prepError && (
                  <p className="mt-4 flex items-start gap-1.5 rounded-lg border border-red-500/20 bg-red-500/[0.06] px-3 py-2 text-[12px] leading-snug text-red-600 dark:text-red-400">
                    <AlertCircle size={13} className="mt-0.5 shrink-0" />
                    {prepError}
                  </p>
                )}

                <div className="mt-6 flex flex-col gap-2">
                  <button
                    onClick={() => {
                      if (isPreparing || isLoggingOut) return;
                      if (!archive) {
                        setAttempt((n) => n + 1);
                        return;
                      }
                      void handleDownloadAndLogout();
                    }}
                    disabled={isPreparing || isLoggingOut}
                    aria-busy={isPreparing || isLoggingOut}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--color-text-primary)] px-4 py-3 text-[13px] font-semibold text-[var(--color-bg-primary)] transition-opacity hover:opacity-90 disabled:opacity-60 cursor-pointer disabled:cursor-wait"
                  >
                    {isPreparing || isLoggingOut ? (
                      <Loader2 size={15} className="animate-spin" />
                    ) : (
                      <Download size={15} />
                    )}
                    {primaryLabel}
                  </button>

                  <button
                    onClick={() => void handleSkipBackup()}
                    disabled={isLoggingOut}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-[12px] font-medium text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)] disabled:opacity-40 cursor-pointer disabled:cursor-default"
                  >
                    {isLoggingOut ? <Loader2 size={13} className="animate-spin" /> : <LogOut size={13} />}
                    {t('logout.withoutBackup')}
                  </button>
                </div>

                <p className="mt-4 text-center text-[10.5px] text-[var(--color-text-tertiary)]">
                  {t('logout.keysNote')}
                </p>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    );
  }
);

LogoutConfirmModal.displayName = 'LogoutConfirmModal';
