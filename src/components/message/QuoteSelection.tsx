/**
 * Text selection inside an AI reply: one shared document-level listener
 * registry (a 50-message chat previously attached 150 handlers), the anchor
 * calculation, and the floating Quote/Copy toolbar.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
import { Quote } from 'lucide-react';
import { CopyIcon } from '../icons';

export interface QuoteAnchor {
    text: string;
    x: number;
    y: number;
    bottom: number;
}

// Shared selection-listener registry: one subscription fans out to all
// mounted messages instead of attaching 3 document listeners per message.
type SelectionEventKind = 'selectionchange' | 'interactionend';
const selectionCallbacks = new Set<(kind: SelectionEventKind) => void>();
let sharedSelectionAttached = false;
let sharedOnSelectionChange: (() => void) | null = null;
let sharedOnInteractionEnd: (() => void) | null = null;

function ensureSharedSelectionListeners() {
    if (sharedSelectionAttached) return;
    sharedSelectionAttached = true;
    sharedOnSelectionChange = () => selectionCallbacks.forEach((cb) => cb('selectionchange'));
    sharedOnInteractionEnd = () => selectionCallbacks.forEach((cb) => cb('interactionend'));
    document.addEventListener('selectionchange', sharedOnSelectionChange);
    document.addEventListener('touchend', sharedOnInteractionEnd, { passive: true });
    document.addEventListener('mouseup', sharedOnInteractionEnd, { passive: true });
}

function maybeDetachSharedSelectionListeners() {
    if (!sharedSelectionAttached || selectionCallbacks.size > 0) return;
    sharedSelectionAttached = false;
    if (sharedOnSelectionChange) document.removeEventListener('selectionchange', sharedOnSelectionChange);
    if (sharedOnInteractionEnd) {
        document.removeEventListener('touchend', sharedOnInteractionEnd);
        document.removeEventListener('mouseup', sharedOnInteractionEnd);
    }
    sharedOnSelectionChange = null;
    sharedOnInteractionEnd = null;
}

export function useQuoteSelection(ref: React.RefObject<HTMLDivElement | null>, enabled: boolean) {
    const [anchor, setAnchor] = useState<QuoteAnchor | null>(null);
    const settleTimerRef = useRef<number>(0);
    const pendingRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        if (!enabled) {
            setAnchor(null);
            window.clearTimeout(settleTimerRef.current);
            settleTimerRef.current = 0;
            return;
        }
        const update = () => {
            const sel = window.getSelection();
            const container = ref.current;
            if (!sel || !container) {
                setAnchor(null);
                return;
            }
            if (sel.isCollapsed || sel.rangeCount === 0) {
                setAnchor(null);
                return;
            }
            const a = sel.anchorNode;
            const f = sel.focusNode;
            if (!a || !f || !container.contains(a) || !container.contains(f)) {
                setAnchor(null);
                return;
            }
            const text = sel.toString().replace(/\s+/g, ' ').trim();
            if (!text) {
                setAnchor(null);
                return;
            }
            const range = sel.getRangeAt(0);
            const rect = range.getBoundingClientRect();
            if (rect.width < 4 || rect.height < 4) {
                setAnchor(null);
                return;
            }
            setAnchor({
                text: text.slice(0, 2000),
                x: rect.left + rect.width / 2,
                y: rect.top,
                bottom: rect.bottom,
            });
        };
        pendingRef.current = update;

        // On mobile and desktop, debounce selection loss so toolbar taps don't immediately unmount the toolbar
        const onSelectionChange = () => {
            window.clearTimeout(settleTimerRef.current);
            const sel = window.getSelection();
            const container = ref.current;
            if (!container) return;

            if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
                settleTimerRef.current = window.setTimeout(() => {
                    settleTimerRef.current = 0;
                    const curSel = window.getSelection();
                    if (!curSel || curSel.isCollapsed || curSel.rangeCount === 0) {
                        setAnchor(null);
                    }
                }, 250);
                return;
            }

            const a = sel.anchorNode;
            const f = sel.focusNode;
            if (!a || !f || !container.contains(a) || !container.contains(f)) {
                setAnchor(null);
                return;
            }

            settleTimerRef.current = window.setTimeout(() => {
                settleTimerRef.current = 0;
                pendingRef.current?.();
            }, 200);
        };

        // When user finishes dragging selection handles on mobile/desktop, settle quickly
        const onInteractionEnd = () => {
            const container = ref.current;
            if (!container) return;
            const sel = window.getSelection();
            if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
            const a = sel.anchorNode;
            const f = sel.focusNode;
            if (!a || !f || !container.contains(a) || !container.contains(f)) {
                return;
            }

            window.clearTimeout(settleTimerRef.current);
            settleTimerRef.current = window.setTimeout(() => {
                settleTimerRef.current = 0;
                pendingRef.current?.();
            }, 100);
        };

        const onSharedEvent = (kind: SelectionEventKind) => {
            if (kind === 'selectionchange') onSelectionChange();
            else onInteractionEnd();
        };
        selectionCallbacks.add(onSharedEvent);
        ensureSharedSelectionListeners();

        return () => {
            selectionCallbacks.delete(onSharedEvent);
            maybeDetachSharedSelectionListeners();
            window.clearTimeout(settleTimerRef.current);
            settleTimerRef.current = 0;
        };
    }, [ref, enabled]);

    const dismiss = useCallback(() => {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = 0;
        setAnchor(null);
        const sel = window.getSelection();
        if (sel) {
            try {
                sel.removeAllRanges();
            } catch {}
        }
    }, []);

    return { anchor, dismiss };
}

export const SelectionToolbar: React.FC<{
    anchor: QuoteAnchor;
    onQuote: () => void;
    onCopy: () => void;
    onClose: () => void;
}> = ({ anchor, onQuote, onCopy, onClose }) => {
    const toolbarRef = useRef<HTMLDivElement>(null);
    const actionHandledRef = useRef(false);

    useEffect(() => {
        const onDown = (e: Event) => {
            const target = e.target as Node | null;
            if (toolbarRef.current && target && toolbarRef.current.contains(target)) return;
            onClose();
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose();
        };
        document.addEventListener('pointerdown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('pointerdown', onDown);
            document.removeEventListener('keydown', onKey);
        };
    }, [onClose]);

    const runToolbarAction = (e: React.SyntheticEvent, action: () => void) => {
        e.preventDefault();
        e.stopPropagation();
        if (actionHandledRef.current) return;
        actionHandledRef.current = true;
        setTimeout(() => { actionHandledRef.current = false; }, 300);
        action();
    };

    const stopPropagation = (e: React.SyntheticEvent) => e.stopPropagation();
    const preventAndStop = (e: React.SyntheticEvent) => {
        e.preventDefault();
        e.stopPropagation();
    };

    const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 0;
    const left = Math.max(105, Math.min(anchor.x, Math.max(105, vw - 105)));
    const placeAbove = anchor.y > 64 || anchor.bottom > vh - 60;
    const isMobile = typeof window !== 'undefined' && window.innerWidth < 1024;
    const MotionDiv = (isMobile ? 'div' : motion.div) as any;
    const translateStyle: React.CSSProperties = placeAbove
        ? { transform: 'translate(-50%, calc(-100% - 10px))' }
        : { transform: 'translate(-50%, 10px)' };

    return createPortal(
        <MotionDiv
            initial={isMobile ? false : { opacity: 0, y: placeAbove ? -6 : 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.15, ease: 'easeOut' }}
            className="fixed z-[60] pointer-events-none"
            style={{ left, top: placeAbove ? anchor.y : anchor.bottom }}
        >
        <div
            ref={toolbarRef}
            role="toolbar"
            aria-label="Quote selection"
            onPointerDown={stopPropagation}
            onTouchStart={stopPropagation}
            onMouseDown={stopPropagation}
            className="pointer-events-auto flex items-center gap-0.5 rounded-xl bg-[var(--color-bg-primary)] border border-[var(--color-border-subtle)] shadow-xl p-1 select-none touch-manipulation"
            style={translateStyle}
        >
            <button
                type="button"
                onPointerDown={preventAndStop}
                onTouchStart={preventAndStop}
                onMouseDown={preventAndStop}
                onTouchEnd={(e) => runToolbarAction(e, onQuote)}
                onClick={(e) => runToolbarAction(e, onQuote)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] active:scale-95 transition-all cursor-pointer whitespace-nowrap touch-manipulation"
            >
                <Quote size={13} className="text-[var(--color-accent)]" />
                Quote & Reply
            </button>
            <div className="w-px h-4 bg-[var(--color-border-subtle)] mx-0.5" />
            <button
                type="button"
                onPointerDown={preventAndStop}
                onTouchStart={preventAndStop}
                onMouseDown={preventAndStop}
                onTouchEnd={(e) => runToolbarAction(e, onCopy)}
                onClick={(e) => runToolbarAction(e, onCopy)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] active:scale-95 transition-all cursor-pointer whitespace-nowrap touch-manipulation"
            >
                <CopyIcon className="w-3.5 h-3.5" />
                Copy
            </button>
        </div>
        </MotionDiv>,
        document.body
    );
};
