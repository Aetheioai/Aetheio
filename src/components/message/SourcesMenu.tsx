import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRight, MoreVertical, X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useCssPresence } from '../../hooks/useCssPresence';

export interface SourceItem {
    title: string;
    url: string;
}

function extractDomain(url: string): string {
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    } catch {
        return url;
    }
}

export const SourcesMenu: React.FC<{
    sources: readonly SourceItem[];
    modelLabel?: string | null;
    onOpenChange?: (open: boolean) => void;
}> = ({ sources, modelLabel, onOpenChange }) => {
    const [isOpen, setIsOpen] = useState(false);
    const { mounted, exiting } = useCssPresence(isOpen, 150);
    const containerRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const popoverId = useId();

    const setOpen = (next: boolean | ((prev: boolean) => boolean)) => {
        setIsOpen((prev) => {
            const resolved = typeof next === 'function' ? next(prev) : next;
            if (resolved !== prev) onOpenChange?.(resolved);
            return resolved;
        });
    };

    useEffect(() => {
        if (!isOpen) return;

        const handlePointerDown = (event: PointerEvent) => {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                setOpen(false);
            }
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setOpen(false);
                triggerRef.current?.focus();
            }
        };

        document.addEventListener('pointerdown', handlePointerDown);
        window.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown);
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [isOpen]);

    if (sources.length === 0 && !modelLabel) return null;

    return (
        <div ref={containerRef} className="relative inline-flex items-center">
            <button
                ref={triggerRef}
                type="button"
                onClick={() => setOpen((prev) => !prev)}
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                aria-controls={mounted ? popoverId : undefined}
                aria-label="More options"
                title="More"
                className={cn(
                    'cursor-pointer rounded-lg p-1.5 transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)]',
                    isOpen
                        ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
                        : 'text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]'
                )}
            >
                <MoreVertical className="h-4 w-4" aria-hidden="true" />
            </button>

            {mounted && (
                <div
                    id={popoverId}
                    role="dialog"
                    aria-label={sources.length > 0 ? `Sources (${sources.length})` : 'Message details'}
                    className={cn(
                        'ui-popover origin-bottom-left absolute bottom-full left-0 z-50 mb-2 flex max-h-[min(22rem,55dvh)] flex-col overflow-hidden rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] shadow-lg',
                        sources.length > 0 ? 'w-[min(24rem,calc(100vw-2rem))]' : 'w-max min-w-[11rem] max-w-[18rem]',
                        exiting ? 'anim-scale-out-fast' : 'anim-scale-in-fast'
                    )}
                >
                    {modelLabel && (
                        <div
                            className={cn(
                                'flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs',
                                sources.length > 0 && 'border-b border-[var(--color-border-subtle)]/80'
                            )}
                        >
                            <span className="truncate font-medium text-[var(--color-text-secondary)]">
                                {modelLabel}
                            </span>
                            {sources.length === 0 && (
                                <button
                                    type="button"
                                    onClick={() => setOpen(false)}
                                    aria-label="Close"
                                    className="cursor-pointer rounded-md p-1 text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]"
                                >
                                    <X className="h-3.5 w-3.5" />
                                </button>
                            )}
                        </div>
                    )}

                    {sources.length > 0 && (
                        <>
                            <div className="flex items-center justify-between border-b border-[var(--color-border-subtle)]/80 px-3.5 py-2">
                                <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-primary)]">
                                    <span>Sources</span>
                                    <span className="text-[11px] font-medium tabular-nums text-[var(--color-text-tertiary)]">
                                        {sources.length}
                                    </span>
                                </span>
                                <button
                                    type="button"
                                    onClick={() => setOpen(false)}
                                    aria-label="Close sources"
                                    className="cursor-pointer rounded-md p-1 text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]"
                                >
                                    <X className="h-3.5 w-3.5" />
                                </button>
                            </div>

                            <div className="custom-scrollbar flex-1 overflow-y-auto overscroll-contain p-1.5">
                                {sources.map((src, idx) => {
                                    const domain = extractDomain(src.url);
                                    return (
                                        <a
                                            key={`${src.url}-${idx}`}
                                            href={src.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            onClick={() => setOpen(false)}
                                            className="group/src flex items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150 hover:bg-[var(--color-bg-hover)]/65 focus-visible:bg-[var(--color-bg-hover)]/75 focus-visible:outline-none"
                                        >
                                            <span className="mt-0.5 w-4 shrink-0 text-[11px] font-medium tabular-nums text-[var(--color-text-tertiary)]">
                                                {idx + 1}
                                            </span>
                                            <div className="min-w-0 flex-1">
                                                <div className="line-clamp-2 text-[12.5px] font-medium leading-snug text-[var(--color-text-primary)] transition-colors group-hover/src:text-[var(--color-brand-primary)]">
                                                    {src.title || domain}
                                                </div>
                                                <div className="mt-0.5 truncate text-[11px] text-[var(--color-text-tertiary)]">
                                                    {domain}
                                                </div>
                                            </div>
                                            <ArrowUpRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-text-tertiary)] opacity-0 transition-opacity duration-150 group-hover/src:opacity-100" />
                                        </a>
                                    );
                                })}
                            </div>
                        </>
                    )}
                </div>
            )}
        </div>
    );
};
