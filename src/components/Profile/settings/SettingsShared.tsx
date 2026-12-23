import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Check, ChevronDown, Info, Trash2 } from 'lucide-react';
import { cn } from '../../../lib/utils';

export const SettingsViewTitle: React.FC<{
  title: string;
  detail?: React.ReactNode;
  actions?: React.ReactNode;
}> = ({ title, detail, actions }) => (
  <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
    <div className="min-w-0">
      <h1 className="font-display text-[27px] leading-[1.1] text-[var(--st-ink)]">{title}</h1>
      {detail && (
        <p className="mt-1.5 max-w-[46ch] text-[13px] leading-[1.55] text-[var(--st-muted)]">{detail}</p>
      )}
    </div>
    {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
  </header>
);

export const SettingsSection: React.FC<{
  title: string;
  description?: React.ReactNode;
  meta?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, description, meta, children }) => (
  <section className="border-t border-[var(--st-rule)] py-7 first:border-t-0 first:pt-0">
    <div className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-1.5">
      <div className="min-w-0">
        <h2 className="text-[15px] font-medium leading-[1.35] text-[var(--st-ink)]">{title}</h2>
        {description && (
          <p className="mt-1 text-[13px] leading-[1.55] text-[var(--st-muted)]">{description}</p>
        )}
      </div>
      {meta && <div className="shrink-0">{meta}</div>}
    </div>
    <div className="min-w-0">{children}</div>
  </section>
);

export const SettingsPanel: React.FC<{
  children: React.ReactNode;
  className?: string;
  flush?: boolean;
}> = ({ children, className, flush = false }) => (
  <div
    className={cn(
      'rounded-2xl border border-[var(--st-border)] bg-[var(--st-surface)]',
      !flush && 'px-5 py-4',
      className
    )}
  >
    {children}
  </div>
);

export const SettingsRow: React.FC<{
  title: string;
  description?: React.ReactNode;
  control?: React.ReactNode;
  stacked?: boolean;
  htmlFor?: string;
}> = ({ title, description, control, stacked = false, htmlFor }) => (
  <div
    className={cn(
      'border-t border-[var(--st-rule)] px-5 py-3.5 first:border-t-0',
      stacked ? 'space-y-3' : 'flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between'
    )}
  >
    <div className="min-w-0">
      <p className="text-[14px] font-medium leading-[1.4] text-[var(--st-ink)]">
        {htmlFor ? <label htmlFor={htmlFor}>{title}</label> : title}
      </p>
      {description && (
        <p className="mt-0.5 text-[12.5px] leading-[1.5] text-[var(--st-muted)]">{description}</p>
      )}
    </div>
    {control && <div className={cn('shrink-0', stacked && 'w-full')}>{control}</div>}
  </div>
);

export const SettingsField: React.FC<{
  label: string;
  htmlFor?: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}> = ({ label, htmlFor, hint, children }) => (
  <div>
    <label
      htmlFor={htmlFor}
      className="mb-2 block text-[13px] font-medium leading-none text-[var(--st-ink)]"
    >
      {label}
    </label>
    {children}
    {hint && <p className="mt-2 text-[12px] leading-[1.5] text-[var(--st-muted)]">{hint}</p>}
  </div>
);

export const SettingsNote: React.FC<{ children: React.ReactNode; icon?: React.ReactNode }> = ({
  children,
  icon,
}) => (
  <p className="mt-3 flex items-start gap-1.5 text-[12px] leading-[1.55] text-[var(--st-muted)]">
    {icon && <span className="mt-px shrink-0 text-[var(--st-muted)]">{icon}</span>}
    <span>{children}</span>
  </p>
);


export const StatusPill: React.FC<{
  tone?: 'neutral' | 'positive' | 'negative' | 'warning';
  children: React.ReactNode;
  className?: string;
}> = ({ tone = 'neutral', children, className }) => (
  <span
    className={cn(
      'inline-flex h-[20px] flex-none items-center whitespace-nowrap rounded-full px-2 text-[11.5px] font-medium leading-none',
      tone === 'positive' && 'bg-[var(--st-pos-bg)] text-[var(--st-pos-ink)]',
      tone === 'negative' && 'bg-[var(--st-neg-bg)] text-[var(--st-neg-ink)]',
      tone === 'warning' && 'bg-[var(--st-warn-bg)] text-[var(--st-warn-ink)]',
      tone === 'neutral' && 'bg-[var(--st-sunken)] text-[var(--st-muted)]',
      className
    )}
  >
    {children}
  </span>
);

export function useSavedStamp(timeoutMs = 2200) {
  const [saved, setSaved] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  const markSaved = useCallback(() => {
    setSaved(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setSaved(false);
    }, timeoutMs);
  }, [timeoutMs]);

  return { saved, markSaved };
}

export const SavedStamp: React.FC<{ visible: boolean }> = ({ visible }) => (
  <span className="flex h-4 items-center text-[12px] text-[var(--st-pos)]" aria-live="polite">
    {visible && (
      <>
        <Check size={12} strokeWidth={2.4} className="mr-1 shrink-0" />
        Saved
      </>
    )}
  </span>
);

export const Switch: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}> = ({ checked, onChange, label, disabled }) => (
  <label className={cn('relative inline-flex items-center', disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer')}>
    <input
      type="checkbox"
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
      aria-label={label}
      disabled={disabled}
      className="sr-only peer"
    />
    <div className="ms-switch" />
  </label>
);

interface ConfirmationRequest {
  isOpen: boolean;
  title: string;
  message: string;
  onConfirm: () => Promise<void> | void;
  type: 'warning' | 'danger';
  confirmText?: string;
}

const CLOSED_CONFIRMATION: ConfirmationRequest = {
  isOpen: false,
  title: '',
  message: '',
  onConfirm: () => {},
  type: 'warning',
};

export function useConfirmation() {
  const [confirmation, setConfirmation] = useState<ConfirmationRequest>(CLOSED_CONFIRMATION);

  const ask = useCallback((request: Omit<ConfirmationRequest, 'isOpen'>) => {
    setConfirmation({ ...request, isOpen: true });
  }, []);
  const close = useCallback(() => setConfirmation(CLOSED_CONFIRMATION), []);

  return { confirmation, ask, close };
}

export const ConfirmDialog: React.FC<{
  confirmation: ConfirmationRequest;
  onClose: () => void;
}> = ({ confirmation, onClose }) => {
  useEffect(() => {
    if (!confirmation.isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmation.isOpen, onClose]);

  if (!confirmation.isOpen) return null;
  const danger = confirmation.type === 'danger';

  return (
    <div className="fixed inset-0 z-[500] flex items-center justify-center p-4">
      <div onClick={onClose} className="absolute inset-0 bg-black/60" />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={confirmation.title}
        className="relative z-50 w-full max-w-sm rounded-2xl border border-[var(--st-border)] bg-[var(--st-surface)] p-6 text-left shadow-2xl"
      >
        <div className="flex items-start gap-2.5">
          <span className={cn('mt-0.5 shrink-0', danger ? 'text-[var(--st-neg)]' : 'text-[var(--st-warn-ink)]')}>
            {danger ? <Trash2 size={16} /> : <Info size={16} />}
          </span>
          <h2 className="text-[15px] font-medium leading-[1.35] text-[var(--st-ink)]">{confirmation.title}</h2>
        </div>
        <p className="mt-2 pl-[26px] text-[13px] leading-[1.6] text-[var(--st-muted)]">
          {confirmation.message}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} className={stBtn}>
            Cancel
          </button>
          <button
            type="button"
            onClick={async () => {
              try {
                await confirmation.onConfirm();
              } finally {
                onClose();
              }
            }}
            className={cn(danger ? stBtnDanger : stBtnPrimary)}
          >
            {confirmation.confirmText || (danger ? 'Confirm delete' : 'Confirm')}
          </button>
        </div>
      </div>
    </div>
  );
};

export const stField =
  'w-full rounded-lg border border-[var(--st-line)] bg-[var(--st-surface)] px-3 text-[13.5px] text-[var(--st-ink)] placeholder:text-[var(--st-muted)] outline-none focus:border-[var(--st-ink)] disabled:opacity-50';

export const stBtn =
  'inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full border border-[var(--st-line)] bg-[var(--st-surface)] px-4 text-[13px] font-medium text-[var(--st-ink)] hover:bg-[var(--st-sunken)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';

export const stBtnPrimary =
  'inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full border border-[var(--st-ink)] bg-[var(--st-ink)] px-4 text-[13px] font-medium text-[var(--st-surface)] hover:opacity-90 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';

export const stBtnDanger =
  'inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full border border-[var(--st-neg)] bg-[var(--st-neg)] px-4 text-[13px] font-medium text-white hover:opacity-90 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';

export const stAction =
  'inline-flex items-center gap-1.5 px-1.5 py-1 text-[12.5px] font-medium text-[var(--st-muted)] hover:text-[var(--st-ink)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';

export const stActionDanger =
  'inline-flex items-center gap-1.5 px-1.5 py-1 text-[12.5px] font-medium text-[var(--st-neg)] hover:opacity-80 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';

export const byokField = stField;
export const byokBtn = stBtn;
export const byokBtnPrimary = stBtnPrimary;
export const byokAction = stAction;
export const byokActionDanger = stActionDanger;

/* ── Select ───────────────────────────────────────────────────────────────
 * A native <select> cannot carry this screen's type, spacing or motion, and
 * its menu is drawn by the OS, so it changes shape on every platform. This is
 * the same control height as a field, with an anchored listbox that flips
 * above the trigger when the viewport runs out — the panel scrolls, so the
 * menu is portalled and pinned to the trigger's rect, and it closes on scroll
 * instead of drifting away from it. */

interface SettingsSelectOption<T extends string> {
  value: T;
  label: string;
  icon?: React.ReactNode;
}

const SELECT_GAP = 6;
const SELECT_VIEWPORT_MARGIN = 8;
const SELECT_MAX_HEIGHT = 280;

interface SelectPosition {
  top: number;
  left: number;
  width: number;
  placement: 'down' | 'up';
}

function computeSelectPosition(
  trigger: DOMRect,
  height: number,
  minWidth: number
): SelectPosition {
  const width = Math.min(
    Math.max(trigger.width, minWidth),
    window.innerWidth - SELECT_VIEWPORT_MARGIN * 2
  );
  const fitsBelow =
    trigger.bottom + SELECT_GAP + height <= window.innerHeight - SELECT_VIEWPORT_MARGIN;
  const top = fitsBelow
    ? trigger.bottom + SELECT_GAP
    : Math.max(SELECT_VIEWPORT_MARGIN, trigger.top - SELECT_GAP - height);
  const left = Math.min(
    Math.max(SELECT_VIEWPORT_MARGIN, trigger.left),
    window.innerWidth - width - SELECT_VIEWPORT_MARGIN
  );
  return { top, left, width, placement: fitsBelow ? 'down' : 'up' };
}

export function SettingsSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  id,
  disabled = false,
  className,
  menuMinWidth = 180,
  searchable = false,
}: {
  value: T;
  options: ReadonlyArray<SettingsSelectOption<T>>;
  onChange: (value: T) => void;
  ariaLabel: string;
  id?: string;
  disabled?: boolean;
  className?: string;
  menuMinWidth?: number;
  searchable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<SelectPosition | null>(null);
  const [query, setQuery] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const reduceMotion = useReducedMotion();
  const selected = options.find((option) => option.value === value);
  const visibleOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(q) || option.value.toLowerCase().includes(q)
    );
  }, [options, query]);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    setQuery('');
    if (restoreFocus) {
      window.requestAnimationFrame(() =>
        triggerRef.current?.focus({ preventScroll: true })
      );
    }
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setQuery('');
    const estimatedHeight = options.length * 34 + (searchable ? 45 : 8);
    setPosition(computeSelectPosition(rect, Math.min(SELECT_MAX_HEIGHT, estimatedHeight), menuMinWidth));
    setOpen(true);
  }, [disabled, menuMinWidth, options.length, searchable]);

  // Settle the flip against the real menu height before it is painted, so it
  // never lands half off-screen and then jumps.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !menuRef.current) return;
    const next = computeSelectPosition(
      triggerRef.current.getBoundingClientRect(),
      menuRef.current.offsetHeight,
      menuMinWidth
    );
    setPosition((current) =>
      current &&
      current.top === next.top &&
      current.left === next.left &&
      current.width === next.width &&
      current.placement === next.placement
        ? current
        : next
    );
  }, [open, menuMinWidth]);

  // Opening puts focus on the current choice, so Arrow keys and Enter work
  // without reaching for the pointer. A searchable list starts in its field.
  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      if (searchable) {
        searchRef.current?.focus({ preventScroll: true });
        return;
      }
      const menu = menuRef.current;
      const choice =
        menu?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
        menu?.querySelector<HTMLElement>('[role="option"]');
      choice?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, searchable]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      close(true);
    };
    const onViewportChange = (event: Event) => {
      // The list itself scrolls; only the page moving under the trigger closes it.
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      close();
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, close]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      // Keep focus behaviour predictable: leave the trigger focused rather than
      // letting focus land on an option that is about to unmount.
      event.preventDefault();
      close(true);
      return;
    }
    const inSearch = event.target === searchRef.current;
    if (inSearch && event.key === 'Enter') {
      if (visibleOptions.length === 0) return;
      event.preventDefault();
      choose(visibleOptions[0].value);
      return;
    }
    // Home/End belong to the text caret while the search field has focus.
    if (inSearch && (event.key === 'Home' || event.key === 'End')) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []
    );
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      items[event.key === 'Home' ? 0 : items.length - 1]?.focus();
    }
  };

  const choose = (next: T) => {
    onChange(next);
    close(true);
  };

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          openMenu();
        }}
        className={cn(
          stField,
          'flex h-9 cursor-pointer items-center justify-between gap-2 text-left transition-[border-color,background-color] duration-150 motion-reduce:transition-none',          open ? 'border-[var(--st-ink)]' : 'hover:bg-[var(--st-sunken)]/60',
          'disabled:cursor-not-allowed',
          className
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {selected?.icon}
          <span className={cn('truncate', !selected && 'text-[var(--st-muted)]')}>
            {selected?.label ?? 'Select'}
          </span>
        </span>
        <ChevronDown
          size={14}
          strokeWidth={1.9}
          className={cn(
            'shrink-0 text-[var(--st-muted)] transition-transform duration-200 motion-reduce:transition-none',
            open && 'rotate-180'
          )}
        />
      </button>

      {createPortal(
        <AnimatePresence>
          {open && position && (
            <motion.div
              ref={menuRef}
              tabIndex={-1}
              onKeyDown={handleMenuKeyDown}
              style={{
                top: position.top,
                left: position.left,
                width: position.width,
                maxHeight: SELECT_MAX_HEIGHT,
              }}
              initial={
                reduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.98, y: position.placement === 'up' ? 4 : -4 }
              }
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={
                reduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.98, y: position.placement === 'up' ? 2 : -2 }
              }
              transition={{ duration: reduceMotion ? 0 : 0.14, ease: [0.16, 1, 0.3, 1] }}
              className={cn(
                'settings-screen ui-popover fixed z-[560] flex flex-col overflow-hidden border border-[var(--st-border)] bg-[var(--st-surface)] outline-none',
                position.placement === 'up' ? 'origin-bottom' : 'origin-top'
              )}
            >
              {searchable && (
                <div className="shrink-0 border-b border-[var(--st-rule)] p-1.5">
                  <input
                    ref={searchRef}
                    type="text"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search models…"
                    aria-label={`Search ${ariaLabel}`}
                    autoComplete="off"
                    spellCheck={false}
                    className="h-8 w-full rounded-lg border border-transparent bg-[var(--st-sunken)] px-2.5 text-[12.5px] text-[var(--st-ink)] outline-none placeholder:text-[var(--st-muted)] focus:border-[var(--st-line)]"
                  />
                </div>
              )}
              <div
                role="listbox"
                aria-label={ariaLabel}
                className="custom-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain p-1"
              >
                {visibleOptions.map((option) => {
                  const isSelected = option.value === value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onClick={() => choose(option.value)}
                      className={cn(
                        'flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] outline-none transition-colors duration-100 motion-reduce:transition-none',
                        isSelected
                          ? 'bg-[var(--st-active)] font-medium text-[var(--st-ink)]'
                          : 'text-[var(--st-muted)] hover:bg-[var(--st-sunken)] hover:text-[var(--st-ink)] focus-visible:bg-[var(--st-sunken)] focus-visible:text-[var(--st-ink)]'
                      )}
                    >
                      {option.icon}
                      <span className="min-w-0 flex-1 truncate">{option.label}</span>
                      {isSelected && <Check size={13} strokeWidth={2.4} className="shrink-0" />}
                    </button>
                  );
                })}
                {visibleOptions.length === 0 && (
                  <p className="px-2.5 py-3 text-[12.5px] text-[var(--st-muted)]">No matches.</p>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </>
  );
}
