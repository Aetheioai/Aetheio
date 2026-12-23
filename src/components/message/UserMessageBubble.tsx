import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AnimatePresence } from 'motion/react';
import { ChevronDown, Zap, Quote, Undo2, Loader2 } from 'lucide-react';
import type { ChatMessage } from '../../types';
import { CheckIcon, CopyIcon, DocumentIcon, PencilIcon } from '../icons';
import { cn } from '../../lib/utils';
import { useTranslation } from '../../lib/translations';
import { copyText } from '../../utils/clipboard';
import { isTauriRuntime } from '../../services/native/bridge';
import { useToast } from '../ui/Toast';
import { ImageLightbox } from '../ui/ImageLightbox';
import { CustomAudioPlayer } from '../ui/CustomAudioPlayer';

interface CheckpointDiff {
    messageId: string;
    modified: string[];
    added: string[];
    deleted: string[];
}

interface UserMessageBubbleProps {
    message: ChatMessage;
    normalizedText: string;
    attachmentEntries: any[];
    onEditMessage?: (messageId: string, newText: string) => void;
    onUndoToHere?: (messageId: string, text: string) => void;
}

/**
 * Height a long prompt is folded to: about six lines at the body size. The
 * bubble is a record of what was asked, not a transcript to re-read on the
 * way to the answer.
 */
const COLLAPSED_TEXT_MAX_PX = 160;
const MOBILE_UA_RE = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i;
const COLLAPSED_STYLE: React.CSSProperties = { maxHeight: COLLAPSED_TEXT_MAX_PX };
// The fade only appears once the text is known to overflow, so short prompts never look dimmed.
const COLLAPSED_MASK_STYLE: React.CSSProperties = {
    maxHeight: COLLAPSED_TEXT_MAX_PX,
    maskImage: 'linear-gradient(to bottom, #000 78%, transparent 100%)',
    WebkitMaskImage: 'linear-gradient(to bottom, #000 78%, transparent 100%)',
};
const SINGLE_ATTACHMENT_STYLE: React.CSSProperties = {
    flex: '1 1 100%',
    maxWidth: '400px',
    width: '100%',
    minWidth: 'min(280px, 100%)',
};
const MULTI_ATTACHMENT_STYLE: React.CSSProperties = {
    flex: '1 1 calc(50% - 4px)',
    maxWidth: '200px',
    width: 'auto',
    minWidth: '140px',
};

export const UserMessageBubble: React.FC<UserMessageBubbleProps> = ({
    message,
    normalizedText,
    attachmentEntries,
    onEditMessage,
    onUndoToHere,
}) => {
    const { t } = useTranslation();
    const { showToast } = useToast();
    const [textCopied, setTextCopied] = useState(false);
    const [isEditing, setIsEditing] = useState(false);
    const [editText, setEditText] = useState('');
    const [lightboxOpen, setLightboxOpen] = useState(false);
    const [lightboxIndex, setLightboxIndex] = useState(0);
    const [expanded, setExpanded] = useState(false);
    const [canCollapse, setCanCollapse] = useState(false);
    const [undoOpen, setUndoOpen] = useState(false);
    const [undoChecking, setUndoChecking] = useState(false);
    const [undoRestoring, setUndoRestoring] = useState(false);
    const [checkpointDiff, setCheckpointDiff] = useState<CheckpointDiff | null>(null);
    const [hasCheckpoint, setHasCheckpoint] = useState(false);
    const textRef = useRef<HTMLParagraphElement>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const undoPopoverRef = useRef<HTMLDivElement>(null);

    const resolveSessionId = (): string | null => {
        const container = rootRef.current?.closest('[data-session-id]');
        const id = container?.getAttribute('data-session-id')?.trim();
        return id || null;
    };

    const handleOpenUndo = async () => {
        if (undoOpen) {
            setUndoOpen(false);
            return;
        }
        setUndoOpen(true);
        setUndoChecking(true);
        setCheckpointDiff(null);
        setHasCheckpoint(false);
        const sessionId = resolveSessionId();
        if (!isTauriRuntime() || !sessionId) {
            setUndoChecking(false);
            return;
        }
        try {
            const diff = await invoke<CheckpointDiff>('checkpoint_diff', {
                sessionId,
                messageId: message.id,
            });
            setCheckpointDiff(diff);
            setHasCheckpoint(true);
        } catch {
            setCheckpointDiff(null);
            setHasCheckpoint(false);
        } finally {
            setUndoChecking(false);
        }
    };

    const handleConfirmUndo = async () => {
        setUndoRestoring(true);
        const sessionId = resolveSessionId();
        if (hasCheckpoint && isTauriRuntime() && sessionId) {
            try {
                await invoke('checkpoint_restore', {
                    sessionId,
                    messageId: message.id,
                });
            } catch {
                showToast('Could not restore files. Try again or undo history only.', 'error');
                setUndoRestoring(false);
                return;
            }
        }
        const restoredText = message.text || normalizedText || '';
        setUndoRestoring(false);
        setUndoOpen(false);
        if (onUndoToHere) {
            onUndoToHere(message.id, restoredText);
        } else {
            window.dispatchEvent(
                new CustomEvent('aetheio-undo-to-message', {
                    detail: {
                        sessionId,
                        messageId: message.id,
                        text: restoredText,
                    },
                })
            );
        }
        showToast(
            hasCheckpoint ? 'Restored files and chat to this point' : 'Reverted to this message',
            'check_circle'
        );
    };

    useEffect(() => {
        if (!undoOpen) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setUndoOpen(false);
            }
        };
        const onClickOutside = (event: MouseEvent) => {
            const target = event.target as Node;
            if (!undoPopoverRef.current?.contains(target) && !rootRef.current?.contains(target)) {
                setUndoOpen(false);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        document.addEventListener('mousedown', onClickOutside);
        return () => {
            window.removeEventListener('keydown', onKeyDown);
            document.removeEventListener('mousedown', onClickOutside);
        };
    }, [undoOpen]);

    const diffCounts = checkpointDiff
        ? {
              modified: checkpointDiff.modified?.length ?? 0,
              added: checkpointDiff.added?.length ?? 0,
              deleted: checkpointDiff.deleted?.length ?? 0,
          }
        : null;
    const totalDiffChanges = diffCounts
        ? diffCounts.modified + diffCounts.added + diffCounts.deleted
        : 0;

    const handleCopy = async () => {
        const copied = await copyText(normalizedText || message.text);
        if (!copied) {
            showToast(t('chat.copyFailed'), 'error');
            return;
        }
        setTextCopied(true);
        showToast(t('chat.copiedToClipboard'), 'check_circle');
        window.setTimeout(() => setTextCopied(false), 2000);
    };

    // Older messages carry a single `quote`; newer ones list every passage.
    const quotes = message.quotes?.length
        ? message.quotes
        : message.quote?.text
            ? [message.quote]
            : [];

    // A re-sent/edited message starts folded again.
    useEffect(() => {
        setExpanded(false);
    }, [normalizedText]);

    // Only offer the fold when the text actually overflows the cap. Measured
    // while collapsed — an expanded paragraph has no overflow by definition.
    useEffect(() => {
        if (expanded) return;
        const el = textRef.current;
        if (!el) return;
        const measure = () => setCanCollapse(el.scrollHeight > el.clientHeight + 2);
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [normalizedText, expanded]);

    const handleEdit = () => {
        setEditText(message.text);
        setIsEditing(true);
    };

    const handleSaveEdit = () => {
        if (editText.trim() && editText !== message.text) {
            onEditMessage?.(message.id, editText.trim());
        }
        setIsEditing(false);
    };

    const handleCancelEdit = () => {
        setIsEditing(false);
        setEditText('');
    };

    return (
        <div
            ref={rootRef}
            className="flex w-full justify-end my-2.5 sm:my-4 px-3 sm:px-0 group/msg"
        >
            <div className="flex flex-col items-end max-w-[85%] sm:max-w-[70%] relative">
                {!isEditing && (
                    <button
                        type="button"
                        onClick={handleOpenUndo}
                        className={cn(
                            'absolute -top-3.5 right-3 z-10 inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border)]/80 bg-[var(--color-bg-elevated)]/85 px-2.5 py-0.5 text-[11px] font-medium text-[var(--color-text-secondary)] backdrop-blur-md transition-[opacity,color,background-color,border-color] duration-150 hover:border-[var(--color-border-strong)] hover:bg-[var(--color-bg-elevated)] hover:text-[var(--color-text-primary)] cursor-pointer select-none',
                            undoOpen
                                ? 'opacity-100'
                                : 'opacity-0 group-hover/msg:opacity-100 focus-visible:opacity-100 max-lg:opacity-100'
                        )}
                        aria-expanded={undoOpen}
                        aria-label="Undo to this point"
                    >
                        <Undo2 size={11} strokeWidth={2} className="shrink-0" />
                        <span>Undo to this point</span>
                    </button>
                )}

                <div className={cn(
                    "rounded-2xl sm:rounded-3xl bg-[var(--color-bg-secondary)] text-[var(--color-text-primary)] overflow-hidden w-fit max-w-full",
                    attachmentEntries.length > 0 && "min-w-[260px] sm:min-w-[360px]"
                )}>
                    {isEditing ? (
                            <div
                                key="edit-form"
                                className="px-4 py-3 flex flex-col gap-2 min-w-[200px] sm:min-w-[400px]"
                            >
                                <textarea
                                    value={editText}
                                    onChange={(e) => setEditText(e.target.value)}
                                    className="w-full bg-transparent border-none focus:ring-0 focus:outline-none resize-none text-[15.5px] sm:text-[16px] leading-relaxed custom-scrollbar"
                                    autoFocus
                                    rows={Math.min(10, editText.split('\n').length + 1)}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.shiftKey) {
                                            const isMobileView = MOBILE_UA_RE.test(navigator.userAgent) || (typeof window !== 'undefined' && window.innerWidth < 1024);
                                            if (isMobileView) {
                                                return;
                                            }
                                            e.preventDefault();
                                            handleSaveEdit();
                                        } else if (e.key === 'Escape') {
                                            handleCancelEdit();
                                        }
                                    }}
                                />
                                <div className="flex justify-end gap-2 pt-2 border-t border-[var(--color-border-subtle)]">
                                    <button 
                                        onClick={handleCancelEdit}
                                        className="px-3 py-1 text-xs font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
                                    >
                                        {t('chat.cancel')}
                                    </button>
                                    <button 
                                        onClick={handleSaveEdit}
                                        className="px-3 py-1 text-xs font-bold bg-[var(--color-brand-primary)] text-[var(--color-bg-primary)] rounded-full hover:bg-[var(--color-brand-hover)] transition-colors"
                                    >
                                        {t('chat.saveAndResend')}
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <div
                                key="message-content"
                            >
                                {quotes.length > 0 && (
                                    <div className="space-y-1.5 px-3.5 pt-2.5">
                                        {quotes.map((quote, index) => (
                                            <div
                                                key={quote.text}
                                                className="flex items-start gap-2.5 rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/60 px-2.5 py-1.5"
                                            >
                                                <Quote size={12} className="text-[var(--color-accent)] shrink-0 mt-0.5" />
                                                <div className="min-w-0 flex-1">
                                                    <div className="mb-1 text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                                                        {quotes.length > 1 ? `Selection ${index + 1}` : t('chat.quoted')}
                                                    </div>
                                                    <p className="whitespace-pre-wrap break-words leading-relaxed text-[13px] text-[var(--color-text-secondary)] border-l-2 border-[var(--color-accent)] pl-2.5">
                                                        {quote.text}
                                                    </p>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {normalizedText && (
                                    <div className={cn(
                                        "px-4 py-2 sm:px-4 sm:py-2.5",
                                        quotes.length > 0 && "pt-1"
                                    )}>
                                        <p
                                            ref={textRef}
                                            style={!expanded ? (canCollapse ? COLLAPSED_MASK_STYLE : COLLAPSED_STYLE) : undefined}
                                            className={cn(
                                                "whitespace-pre-wrap break-words leading-normal sm:leading-relaxed text-[15.5px] sm:text-[16px]",
                                                !expanded && "overflow-hidden"
                                            )}
                                        >
                                            {normalizedText}
                                        </p>
                                        {canCollapse && (
                                            <div className="mt-0.5 flex justify-end">
                                                <button
                                                    type="button"
                                                    onClick={() => setExpanded((value) => !value)}
                                                    aria-expanded={expanded}
                                                    aria-label={expanded ? 'Show less of the prompt' : 'Show the full prompt'}
                                                    title={expanded ? 'Show less' : 'Show full prompt'}
                                                    className="flex size-6 items-center justify-center rounded-full text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
                                                >
                                                    <ChevronDown
                                                        size={13}
                                                        strokeWidth={2}
                                                        className={cn(
                                                            'transition-transform duration-200 motion-reduce:transition-none',
                                                            expanded && 'rotate-180'
                                                        )}
                                                    />
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {attachmentEntries.length > 0 && (
                                    <div className={cn(
                                        "flex flex-wrap gap-1 p-1",
                                        normalizedText && "pt-0"
                                    )}>
                                        {attachmentEntries.map((file, idx) => {
                                            const isMissing = !file.url;
                                            return (
                                                <div 
                                                    key={idx} 
                                                    className={cn(
                                                        "relative rounded-xl overflow-hidden border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] group transition-all",
                                                        !isMissing && "cursor-pointer"
                                                    )}
                                                    style={attachmentEntries.length === 1 ? SINGLE_ATTACHMENT_STYLE : MULTI_ATTACHMENT_STYLE}
                                                    onClick={() => {
                                                        if (!isMissing && file.type.startsWith('image/')) {
                                                            setLightboxIndex(idx);
                                                            setLightboxOpen(true);
                                                        }
                                                    }}
                                                >
                                                    {isMissing ? (
                                                        <div className="p-4 flex items-center gap-3 bg-[var(--color-bg-secondary)]/50 opacity-60">
                                                            <div className="w-8 h-8 rounded-sm bg-[var(--color-bg-primary)] border border-[var(--color-border-subtle)] flex items-center justify-center text-[var(--color-text-tertiary)]">
                                                                <Zap size={16} className="opacity-50" />
                                                            </div>
                                                            <div className="flex flex-col min-w-0">
                                                                <span className="text-[11px] font-bold text-[var(--color-text-tertiary)]">{t('chat.fileMissing')}</span>
                                                                <span className="text-[10px] text-[var(--color-text-tertiary)] truncate">{t('chat.fileMissingSub')}</span>
                                                             </div>
                                                        </div>
                                                    ) : file.type.startsWith('image/') ? (
                                                        <img src={file.url} alt={file.name} loading="lazy" decoding="async" className="w-full h-auto max-h-80 object-cover hover:scale-[1.02] transition-transform duration-300" />
                                                    ) : file.type.startsWith('audio/') ? (
                                                        <CustomAudioPlayer src={file.url} name={file.name} />
                                                    ) : (
                                                        <div className="p-4 flex items-center gap-3 hover:bg-[var(--color-bg-secondary)] transition-colors">
                                                            <div className="w-10 h-10 rounded-full bg-[var(--color-bg-sidebar)] flex items-center justify-center text-[var(--color-accent)]">
                                                                <DocumentIcon className="w-5 h-5" />
                                                            </div>
                                                            <span className="text-sm font-medium truncate max-w-[150px]">{file.name}</span>
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        )}
                </div>
                
                {!isEditing && (
                    <div className="flex items-center gap-1 mt-2 mr-1 opacity-0 group-hover/msg:opacity-100 lg:opacity-0 focus-within:opacity-100 transition-opacity max-lg:opacity-100">
                        <button
                            type="button"
                            onClick={handleOpenUndo}
                            className="p-1.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-secondary)] rounded-md transition-all active:scale-90 cursor-pointer"
                            title="Undo to this point"
                            aria-label="Undo to this point"
                        >
                            <Undo2 className="w-4 h-4" />
                        </button>
                        <button
                            type="button"
                            onClick={handleCopy}
                            className="p-1.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-secondary)] rounded-md transition-all active:scale-90 cursor-pointer"
                            title={t('chat.copy')}
                            aria-label={t('chat.copy')}
                        >
                            {textCopied ? <CheckIcon className="w-4 h-4 text-green-500" /> : <CopyIcon className="w-4 h-4" />}
                        </button>
                        <button
                            type="button"
                            onClick={handleEdit}
                            className="p-1.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-secondary)] rounded-md transition-all active:scale-90 cursor-pointer"
                            title={t('chat.edit')}
                            aria-label={t('chat.edit')}
                        >
                            <PencilIcon className="w-4 h-4" />
                        </button>
                    </div>
                )}

                {undoOpen && !isEditing && (
                    <div
                        ref={undoPopoverRef}
                        role="dialog"
                        aria-label="Undo to this point"
                        className="mt-1.5 w-fit max-w-sm rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-3 py-2.5 text-[12px] text-[var(--color-text-secondary)] backdrop-blur-md"
                    >
                        {undoChecking ? (
                            <div className="flex items-center gap-2 text-[var(--color-text-tertiary)]">
                                <Loader2 size={12} className="animate-spin shrink-0" />
                                <span>Checking workspace changes…</span>
                            </div>
                        ) : (
                            <div className="flex flex-col gap-2">
                                <p className="leading-snug text-[var(--color-text-primary)]">
                                    {hasCheckpoint && diffCounts
                                        ? totalDiffChanges > 0
                                            ? [
                                                  diffCounts.modified > 0 ? `${diffCounts.modified} modified` : null,
                                                  diffCounts.added > 0 ? `${diffCounts.added} added` : null,
                                                  diffCounts.deleted > 0 ? `${diffCounts.deleted} deleted` : null,
                                              ]
                                                  .filter(Boolean)
                                                  .join(' · ') + ' will be restored.'
                                            : 'No workspace file changes since this message.'
                                        : 'No file snapshot available — undo chat history only.'}
                                </p>
                                <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-[var(--color-border-subtle)]">
                                    <button
                                        type="button"
                                        disabled={undoRestoring}
                                        onClick={() => setUndoOpen(false)}
                                        className="rounded-md px-2.5 py-1 text-[11.5px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer disabled:opacity-50"
                                    >
                                        Cancel
                                    </button>
                                    <button
                                        type="button"
                                        disabled={undoRestoring}
                                        onClick={handleConfirmUndo}
                                        className="inline-flex items-center gap-1.5 rounded-md bg-[var(--color-brand-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--color-on-accent)] hover:bg-[var(--color-brand-hover)] transition-colors cursor-pointer disabled:opacity-60"
                                    >
                                        {undoRestoring && <Loader2 size={11} className="animate-spin shrink-0" />}
                                        <span>Undo to here</span>
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </div>
            <AnimatePresence>
                {lightboxOpen && (
                    <ImageLightbox 
                        images={attachmentEntries.filter(e => e.type.startsWith('image/')).map(e => e.url)} 
                        initialIndex={attachmentEntries.slice(0, lightboxIndex).filter(e => e.type.startsWith('image/')).length} 
                        onClose={() => setLightboxOpen(false)} 
                    />
                )}
            </AnimatePresence>
        </div>
    );
};
