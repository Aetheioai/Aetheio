import { useEffect, useRef } from 'react';

/**
 * Global PC keyboard shortcuts. Deliberately avoids browser-reserved combos;
 * Ctrl+D/F/P shadow bookmark/find/print via preventDefault while open.
 * Single-key shortcuts fire only outside text fields; modifier chords fire
 * anywhere except inside an open dialog.
 */

interface KeyboardShortcutsHandlers {
  onNewChat: () => void;
  onToggleSidebar: () => void;
  onOpenSettings: () => void;
  onFocusComposer: () => void;
  onOpenModelSelector: () => void;
}

const isEditableTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
};

const isInDialog = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  target.closest('[role="dialog"], [aria-modal="true"]') !== null;

export function useKeyboardShortcuts(handlers: KeyboardShortcutsHandlers): void {
  // Keep latest handlers without rebinding the window listener.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (isInDialog(e.target)) return;

      const mod = e.ctrlKey || e.metaKey;
      const plainModifier = mod && !e.shiftKey && !e.altKey;
      const key = e.key.toLowerCase();
      const editable = isEditableTarget(e.target);

      if (plainModifier) {
        switch (e.key === ',' ? ',' : key) {
          case 'd':
            e.preventDefault();
            handlersRef.current.onToggleSidebar();
            return;
          case 'p':
            e.preventDefault();
            handlersRef.current.onOpenModelSelector();
            return;
          case ',':
            e.preventDefault();
            handlersRef.current.onOpenSettings();
            return;
          case 'f':
            if (!editable) {
              e.preventDefault();
              handlersRef.current.onFocusComposer();
            }
            return;
        }
        return;
      }
      if (mod || e.altKey) return;

      if (editable) return;
      if (key === '/') {
        // preventDefault: Firefox would open Quick Find instead.
        e.preventDefault();
        handlersRef.current.onFocusComposer();
        return;
      }
      if (key === 'n') {
        e.preventDefault();
        handlersRef.current.onNewChat();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
