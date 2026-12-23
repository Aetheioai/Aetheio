import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { ArrowUpCircle, Loader2, ShieldCheck, Sparkles } from 'lucide-react';
import { useTranslation } from '../lib/translations';
import { recordUpdateAttempt } from '../lib/appUpdate';

interface UpdateModalProps {
  isOpen: boolean;
  version: string;
  buildId?: string;
  message?: string;
  onClose: () => void;
}

// Service-worker and CacheStorage calls can hang in broken browser states.
// The reload must never wait on them indefinitely.
const CLEANUP_TIMEOUT_MS = 4000;

const withTimeout = (promise: Promise<unknown>, ms: number): Promise<void> =>
  Promise.race([
    promise.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ]);

export const UpdateModal: React.FC<UpdateModalProps> = React.memo(({ isOpen, version, buildId, message, onClose }) => {
  const { t } = useTranslation();
  const [isUpdating, setIsUpdating] = useState(false);
  const updatingRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      updatingRef.current = false;
      setIsUpdating(false);
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !updatingRef.current) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const handleUpdate = async () => {
    if (updatingRef.current) return;
    updatingRef.current = true;
    setIsUpdating(true);

    // Recorded before navigation: if the reload comes back on the same build,
    // the next check shows recovery guidance instead of a clean prompt loop.
    if (buildId) recordUpdateAttempt(buildId);

    const cleanup = async () => {
      if ('caches' in window) {
        try {
          const keys = await caches.keys();
          await Promise.all(keys.map((key) => caches.delete(key)));
        } catch {
          // Reload still proceeds.
        }
      }
    };

    await withTimeout(cleanup(), CLEANUP_TIMEOUT_MS);

    // Cache-busted URL; replace() so Back doesn't land on the stale page.
    // Only CacheStorage + service workers are touched here — IndexedDB
    // (chats, files) and localStorage (keys, settings) are preserved.
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('u', Date.now().toString());
      window.location.replace(url.toString());
    } catch {
      window.location.reload();
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="fixed inset-0 z-[999] flex items-center justify-center p-6"
          style={{ backgroundColor: 'rgba(0, 0, 0, 0.5)', backdropFilter: 'blur(8px)' }}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="update-modal-title"
            initial={{ opacity: 0, scale: 0.95, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 16 }}
            transition={{ duration: 0.25, ease: [0.4, 0, 0.2, 1] }}
            className="relative w-full max-w-[380px] overflow-hidden rounded-2xl"
            style={{
              backgroundColor: 'var(--color-bg-elevated)',
              border: '1px solid var(--color-border-subtle)',
              boxShadow: '0 20px 50px -12px rgba(0, 0, 0, 0.3)',
            }}
          >
            <div className="px-7 pt-8 pb-7 text-center">
              <div className="inline-flex h-12 w-12 items-center justify-center rounded-xl mb-5 bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)]">
                <ArrowUpCircle size={24} strokeWidth={2} />
              </div>

              <h2
                id="update-modal-title"
                className="text-lg font-semibold tracking-tight mb-1"
                style={{ color: 'var(--color-text-primary)' }}
              >
                {t('update.title')}
              </h2>

              <p
                className="text-[11px] font-medium mb-5"
                style={{ color: 'var(--color-text-tertiary)' }}
              >
                {t('update.version').replace('{version}', version)}
              </p>

              <div
                className="rounded-lg px-4 py-3.5 mb-6"
                style={{
                  backgroundColor: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border-subtle)',
                }}
              >
                <p className="text-[13px] leading-relaxed" style={{ color: 'var(--color-text-secondary)' }}>
                  {message || t('update.defaultMessage')}
                </p>
              </div>

              <div className="space-y-2">
                <button
                  type="button"
                  onClick={handleUpdate}
                  disabled={isUpdating}
                  className={`w-full flex items-center justify-center gap-2 px-6 py-3 min-h-[44px] rounded-xl font-medium text-[14px] text-[var(--color-bg-primary)] transition-colors ${
                    isUpdating ? 'opacity-70 cursor-wait' : 'cursor-pointer'
                  }`}
                  style={{
                    backgroundColor: 'var(--color-brand-primary)',
                  }}
                  onMouseEnter={(e) => {
                    if (!isUpdating) e.currentTarget.style.backgroundColor = 'var(--color-brand-hover)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = 'var(--color-brand-primary)';
                  }}
                >
                  {isUpdating ? (
                    <>
                      <Loader2 size={16} className="animate-spin" />
                      {t('update.updating')}
                    </>
                  ) : (
                    t('update.button')
                  )}
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  disabled={isUpdating}
                  className={`w-full px-6 py-3 min-h-[44px] rounded-xl font-medium text-[13px] transition-colors ${
                    isUpdating ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
                  }`}
                  style={{
                    color: 'var(--color-text-tertiary)',
                    backgroundColor: 'transparent',
                  }}
                  onMouseEnter={(e) => {
                    if (isUpdating) return;
                    e.currentTarget.style.backgroundColor = 'var(--color-bg-hover)';
                    e.currentTarget.style.color = 'var(--color-text-secondary)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = 'transparent';
                    e.currentTarget.style.color = 'var(--color-text-tertiary)';
                  }}
                >
                  {t('update.later')}
                </button>
              </div>

              <div className="mt-6 flex items-center justify-center gap-4">
                <div
                  className="flex items-center gap-1.5 text-[10px] font-medium"
                  style={{ color: 'var(--color-text-tertiary)', opacity: 0.5 }}
                >
                  <ShieldCheck size={12} strokeWidth={2} /> {t('update.secure')}
                </div>
                <div
                  className="w-px h-2.5"
                  style={{ backgroundColor: 'var(--color-border)' }}
                />
                <div
                  className="flex items-center gap-1.5 text-[10px] font-medium"
                  style={{ color: 'var(--color-text-tertiary)', opacity: 0.5 }}
                >
                  <Sparkles size={12} strokeWidth={2} /> {t('update.enhanced')}
                </div>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
});
