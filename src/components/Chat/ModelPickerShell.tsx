/**
 * Positioning shell for the model picker: a bottom sheet on mobile and an
 * anchored popover on desktop, each with its own enter/exit animation.
 */
import type { ReactNode, RefObject } from 'react';
import { X } from 'lucide-react';
import { cn } from '../../lib/utils';

interface ModelPickerShellProps {
  isMobile: boolean;
  exiting: boolean;
  popoverRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  className?: string;
  /** Desktop popover width; compact pickers pass a narrower class. */
  desktopWidthClass?: string;
  children: ReactNode;
  dialog: ReactNode;
}

export function ModelPickerShell({
  isMobile,
  exiting,
  popoverRef,
  onClose,
  className,
  desktopWidthClass = 'w-[26rem]',
  children,
  dialog,
}: ModelPickerShellProps) {
  if (isMobile) {
    return (
    <div className="fixed inset-0 z-[100]" role="dialog" aria-modal="true" aria-label="Select model">
            <button
              type="button"
              aria-label="Close model selector"
              onClick={onClose}
              className={cn(
                'absolute inset-0 w-full h-full bg-black/40 cursor-default',
                exiting ? 'anim-fade-out-fast' : 'anim-fade-in-fast'
              )}
            />

            <div
              ref={popoverRef}
              className={cn(
                'absolute inset-x-0 bottom-0 flex flex-col overflow-hidden select-none rounded-t-3xl',
                'ui-popover bg-[var(--color-bg-elevated)]',
                'pb-[max(env(safe-area-inset-bottom),0.75rem)]',
                exiting ? 'anim-sheet-out-fast' : 'anim-sheet-in-fast'
              )}
            >
                  <div className="flex justify-center pt-2.5 pb-1 shrink-0 touch-none">
                    <div className="h-1 w-10 rounded-full bg-[var(--ui-line)]" />
                  </div>

                  <div className="flex shrink-0 items-center justify-between px-4 pt-0.5 pb-2">
                    <h2 className="text-[13px] font-medium text-[var(--color-text-primary)]">
                      Select model
                    </h2>
                    <button
                      type="button"
                      onClick={onClose}
                      className="-mr-1 flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ui-muted)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
                      aria-label="Close"
                    >
                      <X size={16} strokeWidth={2.2} />
                    </button>
                  </div>

                  <div className="flex flex-col overflow-y-auto overscroll-contain custom-scrollbar max-h-[calc(85dvh-3.5rem)]">
                    {children}
                  </div>
            </div>
            {dialog}
          </div>
    );
  }

  return (
  <div
        ref={popoverRef}
        className={cn(
          'ui-popover z-50 flex select-none flex-col overflow-hidden bg-[var(--color-bg-elevated)]',
          desktopWidthClass,
          'origin-bottom',
          exiting ? 'anim-scale-out-fast' : 'anim-scale-in-fast',
          className
        )}
      >
        {children}
        {dialog}
      </div>
  );
}
