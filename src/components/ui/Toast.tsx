import React, { createContext, useContext, useState, useCallback, useRef, useMemo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Check, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { cn } from '../../lib/utils';

interface ToastAction {
  label: string;
  onClick: () => void;
}

interface ToastItem {
  message: string;
  type: string;
  action?: ToastAction;
}

interface ToastContextType {
  showToast: (message: string, type?: string, action?: ToastAction) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

const TOAST_TYPE_META: Record<string, { icon: typeof Info; tileClassName: string }> = {
  success: {
    icon: CheckCircle2,
    tileClassName: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20',
  },
  check_circle: {
    icon: Check,
    tileClassName: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20',
  },
  error: {
    icon: XCircle,
    tileClassName: 'bg-red-500/12 text-red-500 dark:text-red-400 border border-red-500/20',
  },
  info: {
    icon: Info,
    tileClassName: 'bg-[var(--color-accent)]/12 text-[var(--color-accent)] border border-[var(--color-accent)]/20',
  },
};

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toast, setToast] = useState<ToastItem | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearToast = useCallback(() => {
    setToast(null);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const showToast = useCallback((message: string, type: string = 'info', action?: ToastAction) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }
    setToast({ message, type, action });
    timerRef.current = setTimeout(() => {
      setToast(null);
      timerRef.current = null;
    }, action ? 5000 : 3000);
  }, []);

  const meta = toast ? (TOAST_TYPE_META[toast.type] ?? TOAST_TYPE_META.info) : TOAST_TYPE_META.info;
  const Icon = meta.icon;
  const value = useMemo(() => ({ showToast }), [showToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="fixed top-[calc(0.75rem+env(safe-area-inset-top))] sm:top-[calc(1rem+env(safe-area-inset-top))] inset-x-0 z-[var(--z-toast)] flex justify-center px-3 sm:px-4 pointer-events-none">
        <AnimatePresence>
          {toast && (
            <motion.div
              key="toast"
              role="status"
              aria-live="polite"
              initial={{ opacity: 0, y: -14, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -10, scale: 0.96 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              className="pointer-events-auto flex items-center gap-2.5 sm:gap-3 w-full sm:w-auto sm:max-w-md pl-2.5 pr-2 sm:pr-3 py-2 sm:py-2.5 rounded-2xl bg-[var(--color-bg-elevated)] border border-[var(--color-border-subtle)] shadow-xl"
            >
              <span className={cn('w-8 h-8 rounded-xl flex items-center justify-center shrink-0', meta.tileClassName)}>
                <Icon size={15} strokeWidth={2.2} />
              </span>

              <span className="flex-1 min-w-0 text-[13px] font-medium text-[var(--color-text-primary)] leading-snug line-clamp-2">
                {toast.message}
              </span>

              {toast.action && (
                <button
                  type="button"
                  onClick={() => {
                    toast.action?.onClick();
                    clearToast();
                  }}
                  className="shrink-0 px-2.5 py-1 rounded-lg bg-[var(--color-text-primary)] text-[var(--color-bg-primary)] text-xs font-semibold hover:opacity-85 active:scale-95 transition-all cursor-pointer select-none"
                >
                  {toast.action.label}
                </button>
              )}

              <button
                type="button"
                onClick={clearToast}
                aria-label="Dismiss notification"
                title="Dismiss"
                className="shrink-0 p-1.5 rounded-lg text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] active:scale-95 transition-colors cursor-pointer"
              >
                <X size={14} strokeWidth={2.2} />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
};

export const useToast = () => {
  const context = useContext(ToastContext);
  if (!context) throw new Error('useToast must be used within ToastProvider');
  return context;
};
