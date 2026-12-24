import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Loader2, MoreHorizontal, Pencil, Pin, PinOff, Trash2, X } from 'lucide-react';
import type { ChatSession } from '../../types';
import { cn } from '../../lib/utils';
import { useTranslation } from '../../lib/translations';
import { motion, AnimatePresence } from 'motion/react';
import { useChatStore } from '../../store/useChatStore';

interface ChatSessionItemProps {
  session: ChatSession;
  isActive: boolean;
  showRelativeTime?: boolean;
  onSelect: () => void;
  onRename?: (id: string, title: string) => void;
  onDelete?: (id: string) => void;
  onTogglePin?: (id: string) => void;
  isMenuOpen?: boolean;
  onMenuOpenChange?: (open: boolean) => void;
}

function formatCompactAge(session: ChatSession): string {
  const raw = session.lastMessageAt || session.updatedAt || session.createdAt;
  if (!raw) return '';
  const ts = typeof raw === 'number' ? raw : new Date(raw).getTime();
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) return `${diffMonths}mo`;
  return `${Math.floor(diffDays / 365)}y`;
}

const MENU_WIDTH = 184;
const MENU_GAP = 6;
const VIEWPORT_MARGIN = 8;
/** Close enough for the first paint; refined from the real height before it shows. */
const MENU_ESTIMATED_HEIGHT = 140;

interface MenuPosition {
  top: number;
  left: number;
  placement: 'down' | 'up';
}

function computeMenuPosition(trigger: DOMRect, height: number): MenuPosition {
  const flipUp = trigger.bottom + MENU_GAP + height > window.innerHeight - VIEWPORT_MARGIN;
  const top = flipUp ? trigger.top - MENU_GAP - height : trigger.bottom + MENU_GAP;
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, trigger.right - MENU_WIDTH),
    window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN
  );
  return {
    top: Math.max(VIEWPORT_MARGIN, top),
    left,
    placement: flipUp ? 'up' : 'down',
  };
}

const MENU_ITEM_BASE_CLASS =
  'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] focus-visible:outline-none cursor-pointer select-none';

const MENU_ITEM_CLASS = cn(
  MENU_ITEM_BASE_CLASS,
  'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]',
  'focus-visible:bg-[var(--color-bg-hover)] focus-visible:text-[var(--color-text-primary)]'
);

const MENU_ITEM_DANGER_CLASS = cn(
  MENU_ITEM_BASE_CLASS,
  'text-red-500 hover:bg-red-500/10 focus-visible:bg-red-500/10'
);

const ChatSessionItemComponent: React.FC<ChatSessionItemProps> = ({
  session,
  isActive,
  showRelativeTime = false,
  onSelect,
  onRename,
  onDelete,
  onTogglePin,
  isMenuOpen,
  onMenuOpenChange,
}) => {
  const { t } = useTranslation();
  const isGenerating = useChatStore(
    (state) => Boolean(session?.id && state.generatingSessionIds?.[session.id])
  );

  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(session.title || '');
  const [localShowActions, setLocalShowActions] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);

  const showActions = isMenuOpen !== undefined ? isMenuOpen : localShowActions;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Guards the commit path: Enter, blur and the check button all race. */
  const renameSettledRef = useRef(false);

  const setShowActions = useCallback((open: boolean) => {
    setLocalShowActions(open);
    onMenuOpenChange?.(open);
  }, [onMenuOpenChange]);

  const closeMenu = useCallback((restoreFocus = false) => {
    const focusWasInside = Boolean(menuRef.current?.contains(document.activeElement));
    setShowActions(false);
    if (restoreFocus && focusWasInside) {
      window.requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  }, [setShowActions]);

  const toggleMenu = () => {
    if (showActions) {
      closeMenu(true);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) setMenuPosition(computeMenuPosition(rect, MENU_ESTIMATED_HEIGHT));
    setShowActions(true);
  };

  // Measure the real menu height once it exists and settle the flip before the
  // first paint, so it never jumps or hangs off the bottom of the sidebar.
  useLayoutEffect(() => {
    if (!showActions || !triggerRef.current) return;
    const trigger = triggerRef.current.getBoundingClientRect();
    const height = menuRef.current?.offsetHeight || MENU_ESTIMATED_HEIGHT;
    const next = computeMenuPosition(trigger, height);
    setMenuPosition((current) =>
      current && current.top === next.top && current.left === next.left && current.placement === next.placement
        ? current
        : next
    );
  }, [showActions, menuPosition]);

  useEffect(() => {
    if (!showActions) return;
    const frame = window.requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [showActions]);

  // The trigger is excluded so its own click can toggle instead of racing this.
  useEffect(() => {
    if (!showActions) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      closeMenu(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      closeMenu(true);
    };
    // Focus leaving the menu dismisses it, except when it lands on the trigger:
    // that focus change happens on mousedown, and closing there let the same
    // click reopen the menu — repeated taps appeared to do nothing.
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      closeMenu(false);
    };
    const onViewportChange = () => closeMenu(false);

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('focusin', onFocusIn);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [showActions, closeMenu]);

  useEffect(() => {
    if (!showDeleteConfirm) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowDeleteConfirm(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showDeleteConfirm]);

  useEffect(() => {
    if (!isEditing) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [isEditing]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'ArrowDown'
      ? (current + 1) % items.length
      : (current - 1 + items.length) % items.length;
    items[next]?.focus({ preventScroll: true });
  };

  const beginRename = () => {
    setEditValue(session.title || '');
    renameSettledRef.current = false;
    closeMenu(false);
    setIsEditing(true);
  };

  const settleRename = (commit: boolean) => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    const next = editValue.trim();
    if (commit && next && next !== session.title) {
      onRename?.(session.id, next);
    }
    if (!commit) setEditValue(session.title || '');
    setIsEditing(false);
  };

  const requestDelete = () => {
    closeMenu(false);
    setShowDeleteConfirm(true);
  };

  const displayTitle = session.title || t('session.untitled');

  return (
    <div
      className={cn(
        'group relative flex min-h-[40px] items-center select-none rounded-xl transition-[background-color,color,box-shadow] duration-150 ease-out lg:min-h-[36px]',
        showActions ? 'z-30' : 'z-auto',
        isActive
          ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] font-medium shadow-[0_1px_2px_rgba(0,0,0,0.03)] ring-1 ring-[var(--color-border-subtle)]'
          : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/70 hover:text-[var(--color-text-primary)]'
      )}
    >
      {isActive && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-0 top-1/2 h-4 w-[2.5px] -translate-y-1/2 rounded-full bg-[var(--color-brand-primary)]"
        />
      )}
      {isEditing ? (
        <div className="flex min-h-[40px] flex-1 items-center gap-1 px-2.5 lg:min-h-[36px]">
          <input
            ref={inputRef}
            type="text"
            value={editValue}
            onChange={(event) => setEditValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                settleRename(true);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                settleRename(false);
              }
            }}
            // Clicking elsewhere keeps the edit: commit rather than leave the
            // row stuck in edit mode. The two buttons cancel this blur first.
            onBlur={() => settleRename(true)}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--color-text-primary)] outline-none"
            aria-label="Chat title"
          />
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => settleRename(true)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
            aria-label="Save title"
            title="Save"
          >
            <Check size={14} strokeWidth={2.2} />
          </button>
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => settleRename(false)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
            aria-label="Cancel rename"
            title="Cancel"
          >
            <X size={14} strokeWidth={2.2} />
          </button>
        </div>
      ) : (
        <>
          <button
            onClick={(event) => {
              if (event.shiftKey) {
                event.preventDefault();
                onTogglePin?.(session.id);
                return;
              }
              onSelect();
            }}
            onDoubleClick={(event) => {
              if (!onRename) return;
              event.preventDefault();
              beginRename();
            }}
            title={displayTitle}
            className={cn(
              'flex min-h-[40px] min-w-0 flex-1 items-center overflow-hidden pl-3 text-left lg:min-h-[36px] cursor-pointer',
              showRelativeTime ? 'pr-10' : 'pr-9'
            )}
          >
            {isGenerating && (
              <Loader2 size={13} className="mr-1.5 shrink-0 animate-spin text-[var(--color-text-secondary)]" />
            )}
            {session.isPinned && !isGenerating && (
              <Pin size={11} className="mr-1.5 shrink-0 text-[var(--sb-muted)]" />
            )}
            <span className={cn(
              'min-w-0 flex-1 truncate text-[13px]',
              isActive ? 'text-[var(--color-text-primary)] font-medium' : 'font-normal text-[var(--color-text-secondary)] group-hover:text-[var(--color-text-primary)]'
            )}>
              {displayTitle}
            </span>
          </button>

          {showRelativeTime && !isGenerating && (
            <span
              className={cn(
                'pointer-events-none absolute right-2.5 text-[11px] tabular-nums text-[var(--color-text-tertiary)] transition-opacity duration-150',
                'opacity-0 lg:opacity-100 lg:group-hover:opacity-0 lg:group-focus-within:opacity-0',
                showActions && 'lg:opacity-0'
              )}
            >
              {formatCompactAge(session)}
            </span>
          )}

          <div className="absolute right-1 flex items-center">
            <button
              ref={triggerRef}
              onClick={(event) => {
                event.stopPropagation();
                toggleMenu();
              }}
              aria-label="More session options"
              aria-haspopup="menu"
              aria-expanded={showActions}
              className={cn(
                'flex size-7 items-center justify-center rounded-lg text-[var(--color-text-tertiary)]',
                'hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] active:scale-95',
                'transition-[opacity,background-color,color,transform] duration-150 ease-out cursor-pointer',
                'opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100',
                showActions && 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)] opacity-100'
              )}
            >
              <MoreHorizontal size={15} strokeWidth={2} />
            </button>
          </div>
        </>
      )}

      {createPortal(
        <AnimatePresence>
          {showActions && menuPosition && (
            <motion.div
              ref={menuRef}
              role="menu"
              aria-label="Chat options"
              tabIndex={-1}
              onKeyDown={handleMenuKeyDown}
              style={{ top: menuPosition.top, left: menuPosition.left, width: MENU_WIDTH }}
              initial={{ opacity: 0, scale: 0.97, y: menuPosition.placement === 'up' ? 4 : -4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: menuPosition.placement === 'up' ? 2 : -2 }}
              transition={{ duration: 0.13, ease: [0.16, 1, 0.3, 1] }}
              className="ui-popover fixed z-[300] overflow-hidden border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-1 outline-none"
            >
              <button
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  onTogglePin?.(session.id);
                  closeMenu(true);
                }}
                className={MENU_ITEM_CLASS}
              >
                {session.isPinned ? <PinOff size={14} /> : <Pin size={14} />}
                {session.isPinned ? 'Unpin chat' : 'Pin chat'}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  beginRename();
                }}
                className={MENU_ITEM_CLASS}
              >
                <Pencil size={14} />
                {t('session.rename')}
              </button>
              <div role="separator" className="mx-1 my-1 h-px bg-[var(--color-border-subtle)]" />
              <button
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  requestDelete();
                }}
                className={MENU_ITEM_DANGER_CLASS}
              >
                <Trash2 size={14} />
                {t('session.delete')}
              </button>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}

      {createPortal(
        <AnimatePresence>
          {showDeleteConfirm && (
            <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4" role="presentation">
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.15 }}
                onClick={(event) => {
                  event.stopPropagation();
                  setShowDeleteConfirm(false);
                }}
                className="absolute inset-0 bg-black/60 backdrop-blur-sm"
              />

              <motion.div
                role="alertdialog"
                aria-modal="true"
                aria-label="Delete chat"
                initial={{ opacity: 0, scale: 0.97, y: 8 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.98, y: 4 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                onClick={(event) => event.stopPropagation()}
                className="ui-popover relative z-10 w-full max-w-sm rounded-xl bg-[var(--color-bg-elevated)] p-5"
              >
                <h2 className="text-[15px] font-medium text-[var(--color-text-primary)]">Delete chat?</h2>
                <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--color-text-secondary)]">
                  This chat and its messages will be permanently deleted.
                </p>
                <div className="mt-5 flex justify-end gap-2">
                  <button
                    type="button"
                    autoFocus
                    onClick={() => setShowDeleteConfirm(false)}
                    className="h-8 rounded-lg border border-[var(--color-border)] px-3.5 text-[12.5px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer transition-colors"
                  >
                    {t('chat.cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowDeleteConfirm(false);
                      onDelete?.(session.id);
                    }}
                    className="h-8 rounded-lg bg-red-500 px-3.5 text-[12.5px] font-medium text-white hover:bg-red-600 cursor-pointer transition-colors"
                  >
                    {t('session.delete')}
                  </button>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </div>
  );
};

export const ChatSessionItem = React.memo(ChatSessionItemComponent);
