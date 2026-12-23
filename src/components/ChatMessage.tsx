import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChatMessage } from '../types';
import { CheckIcon, CopyIcon, RetryIcon } from './icons';
import { AlertTriangle, RotateCcw, KeyRound, CircleSlash } from 'lucide-react';
import { getModelDisplayName } from '../store/useByokStore';
import { modelDisplayName } from './Chat/compactModels';
import { useToast } from './ui/Toast';
import { cn } from '../lib/utils';
import { useTranslation } from '../lib/translations';
import { copyText } from '../utils/clipboard';
import { ThinkingIndicator } from './ui/ThinkingIndicator';
import { SubAgentPanel } from './ui/SubAgentPanel';
import { ErrorBoundary } from './ErrorBoundary';
import { SelectionToolbar, useQuoteSelection } from './message/QuoteSelection';
import { ThoughtProcess } from './message/ThoughtProcess';
import { MemoizedMarkdown } from './message/MemoizedMarkdown';
import { UserMessageBubble } from './message/UserMessageBubble';
import { SourcesMenu } from './message/SourcesMenu';
import { useMessagePresentation } from './message/useMessagePresentation';

// The message pieces are importable from here as well, so callers that
// already depend on this module keep working.
export { ArtifactCard } from './message/ArtifactCard';
export { SelectionToolbar, useQuoteSelection } from './message/QuoteSelection';
export type { QuoteAnchor } from './message/QuoteSelection';
export { ThoughtProcess } from './message/ThoughtProcess';
export { MemoizedMarkdown } from './message/MemoizedMarkdown';

interface ChatMessageProps {
    message: ChatMessage;
    onRetry: (messageId?: string) => void;
    onEditMessage?: (messageId: string, newText: string) => void;
    onQuote?: (text: string) => void;
    onUseSuggestion?: (text: string) => void;
    isLastAiMessage?: boolean;
    suggestionsEnabled?: boolean;
    /** Chat owning the workspace that inline artifact directives resolve against. */
    workspaceSessionId?: string | null;
}

const ChatMessageComponent: React.FC<ChatMessageProps> = ({
    message,
    onRetry,
    onEditMessage,
    onQuote,
    isLastAiMessage,
    workspaceSessionId,
}) => {
    const { t } = useTranslation();
    const { showToast } = useToast();
    const [isSourcesOpen, setIsSourcesOpen] = useState(false);
    const [textCopied, setTextCopied] = useState(false);
    const wasLoadingRef = useRef(Boolean(message.isLoading));
    const [settlingStream, setSettlingStream] = useState(Boolean(message.isLoading));

    useEffect(() => {
        if (message.isLoading) {
            wasLoadingRef.current = true;
            setSettlingStream(true);
            return;
        }
        if (!wasLoadingRef.current) return;
        const timer = window.setTimeout(() => setSettlingStream(false), 450);
        return () => window.clearTimeout(timer);
    }, [message.isLoading]);

    const {
        isUser,
        isSystem,
        isAi,
        isBackgroundMarker,
        normalizedText,
        effectiveThought,
        displayText,
        streamedDisplayText,
        attachmentEntries,
        extractedToolCalls,
        sourcesList,
    } = useMessagePresentation(message);

    const markdownRef = useRef<HTMLDivElement>(null);
    const quoteSelection = useQuoteSelection(markdownRef, isAi && !message.isLoading);
    const modelLabel = useMemo(
      () =>
        message.model
          ? modelDisplayName(getModelDisplayName(message.model), message.model)
          : '',
      [message.model]
    );

    const handleCopy = async () => {
        // Copy what is on screen, not the raw stream (which can still carry
        // reasoning or tool-call plumbing the body renderer strips).
        const copied = await copyText(displayText || message.text);
        if (!copied) {
            showToast(t('chat.copyFailed'), 'error');
            return;
        }
        setTextCopied(true);
        showToast(t('chat.copiedToClipboard'), 'check_circle');
        window.setTimeout(() => setTextCopied(false), 2000);
    };

    if (isBackgroundMarker) {
        return null;
    }

    if (isSystem) {
        return (
            <div className="flex w-full justify-center my-8">
                <div className="px-4 py-1.5 rounded-full bg-[var(--color-bg-secondary)] text-[var(--color-text-tertiary)] text-[11.5px] font-medium">
                    {normalizedText}
                </div>
            </div>
        );
    }

    if (isUser) {
        return (
            <UserMessageBubble
                message={message}
                normalizedText={normalizedText}
                attachmentEntries={attachmentEntries}
                onEditMessage={onEditMessage}
            />
        );
    }

    return (
        <div className="flex w-full justify-start my-3.5 sm:my-8 px-3 sm:px-0 group">
            <div className="flex w-full flex-col items-start max-w-full">
                <div className="w-full min-w-0 max-w-full relative">
                    {/* Reasoning, narration and tool steps live together: the
                        trail is the turn's working record, and it reads as a
                        sequence while the turn is live. */}
                    {isAi && (Boolean(effectiveThought) || extractedToolCalls.length > 0 || Boolean(message.isLoading && message.liveNote)) && (
                        <ErrorBoundary name="ThoughtProcess" fallback={null}>
                            <ThoughtProcess
                                messageId={message.id}
                                thought={effectiveThought}
                                startTime={message.thinkingStartTime || (message.timestamp ? new Date(message.timestamp).getTime() : Date.now())}
                                endTime={message.thinkingEndTime}
                                isLoading={message.isLoading}
                                hasResponseText={Boolean(displayText && displayText.trim().length > 0)}
                                toolCalls={extractedToolCalls}
                                roundNotes={message.roundNotes}
                                liveNote={message.isLoading ? message.liveNote : undefined}
                                workspaceSessionId={workspaceSessionId ?? undefined}
                                interrupted={message.interrupted}
                            />
                        </ErrorBoundary>
                    )}

                    {/* Sub-agents render in their own dedicated flat panel
                        completely outside the thinking dropdown. */}
                    {isAi && message.subAgents && message.subAgents.length > 0 && (
                        <ErrorBoundary name="SubAgentPanel" fallback={null}>
                            <SubAgentPanel
                                subAgents={message.subAgents}
                                isLoading={message.isLoading}
                                workspaceSessionId={workspaceSessionId ?? undefined}
                            />
                        </ErrorBoundary>
                    )}

                    {isAi && !message.interrupted && (message.isError || (!message.isLoading && !displayText.trim() && (!effectiveThought || !effectiveThought.trim()) && (!message.toolCalls || message.toolCalls.length === 0) && (!message.subAgents || message.subAgents.length === 0))) ? (
                        <div
                            role="alert"
                            className="my-3 w-full rounded-2xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] p-4 sm:p-5 shadow-xs"
                        >
                            <div className="flex items-center gap-2.5 text-[var(--color-text-primary)]">
                                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)]">
                                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                                </span>
                                <span className="text-sm font-medium">Response interrupted</span>
                            </div>
                            <p className="mt-2.5 text-[13px] text-[var(--color-text-secondary)] leading-relaxed break-words">
                                {displayText.trim() || 'The response encountered an issue or timed out. Please try again.'}
                            </p>
                            <div className="mt-4 flex items-center gap-2 flex-wrap border-t border-[var(--color-border-subtle)] pt-3">
                                <button
                                    type="button"
                                    onClick={() => onRetry(message.id)}
                                    className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-3 text-xs font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)] transition-colors cursor-pointer"
                                >
                                    <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                                    <span>Retry Response</span>
                                </button>
                                {(displayText.includes('401') || displayText.toLowerCase().includes('token not provided') || displayText.toLowerCase().includes('api key') || displayText.toLowerCase().includes('unauthorized')) && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            window.dispatchEvent(
                                                new CustomEvent('aetheio-navigate', {
                                                    detail: { view: 'settings', settingsTab: 'providers', tab: 'providers' },
                                                })
                                            );
                                        }}
                                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-3 py-1.5 text-xs font-semibold text-[var(--color-brand-primary)] hover:bg-[var(--color-bg-hover)] active:scale-95 transition-[background-color,color,transform] cursor-pointer"
                                    >
                                        <KeyRound className="h-3.5 w-3.5 shrink-0" />
                                        <span>Configure API Key</span>
                                    </button>
                                )}
                            </div>
                        </div>
                    ) : (
                        <div
                            ref={markdownRef}
                            className={cn(
                                // The reading size is the user's font-size setting,
                                // set here rather than on `.markdown-body` so other
                                // markdown surfaces (the thought trail) can size
                                // themselves.
                                "markdown-body relative max-w-full overflow-x-hidden text-[length:var(--ui-font-size,16px)] leading-[1.65]",
                                message.isLoading && "is-generating"
                            )}
                        >
                            {isAi && message.isLoading && !displayText ? (
                                // When the activity trail is already on screen its
                                // header carries the brain icon and the live
                                // elapsed count, so a second "Thinking" row
                                // underneath would be a duplicate.
                                effectiveThought || extractedToolCalls.length > 0 || message.liveNote || (message.subAgents && message.subAgents.length > 0) ? (
                                    null
                                ) : (
                                    <div className="flex items-center select-none">
                                        <ThinkingIndicator
                                            startTime={message.thinkingStartTime || (message.timestamp ? new Date(message.timestamp).getTime() : Date.now())}
                                            sessionId={workspaceSessionId}
                                        />
                                    </div>
                                )
                            ) : (
                                <>
                                    {streamedDisplayText && (
                                        <MemoizedMarkdown
                                            content={streamedDisplayText}
                                            isLoading={Boolean(message.isLoading) || settlingStream}
                                            messageId={message.id}
                                            workspaceSessionId={workspaceSessionId}
                                        />
                                    )}
                                    {isAi && message.isLoading && streamedDisplayText && (
                                        <span
                                            className="streaming-caret ml-0.5 inline-block h-[1.1em] w-[2px] align-[-0.15em] bg-[var(--color-text-primary,currentColor)]"
                                            aria-hidden="true"
                                        />
                                    )}
                                </>
                            )}
                        </div>
                    )}

                    {/* A turn that died mid-reply keeps everything it had —
                        thoughts, tool rows, partial text — and says so at the
                        bottom. Silently ending at "…and then" reads as a
                        finished answer; a bright error card reads as a crash.
                        This is neither: a hairline, one muted sentence, and a
                        retry that sits where the answer stopped. */}
                    {isAi && message.interrupted && !message.isLoading && (
                        <div
                            className={cn(
                                'flex flex-wrap items-center gap-x-3 gap-y-2',
                                // The rule only earns its place when there is
                                // something above it to close off.
                                (displayText.trim() || effectiveThought || extractedToolCalls.length > 0)
                                    ? 'mt-3 border-t border-[var(--color-border-subtle)] pt-2.5'
                                    : 'mt-0.5'
                            )}
                        >
                            <span className="inline-flex items-center gap-1.5 text-[11.5px] leading-none text-[var(--color-text-tertiary)]">
                                <CircleSlash className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
                                Response interrupted. It stopped before finishing.
                            </span>
                            <button
                                type="button"
                                onClick={() => onRetry(message.id)}
                                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] px-2 py-1 text-[11.5px] font-medium leading-none text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-border-strong)] hover:text-[var(--color-text-primary)] active:scale-[0.98] cursor-pointer"
                            >
                                <RotateCcw className="h-3 w-3 shrink-0" />
                                Try again
                            </button>
                        </div>
                    )}

                    {!message.text?.includes('```timer') && (
                        <div
                            className={cn(
                                "flex items-center gap-1 mt-2 transition-opacity duration-150",
                                message.isLoading
                                    ? "opacity-0 pointer-events-none select-none invisible h-0 overflow-hidden mt-0"
                                    : isSourcesOpen
                                    ? "opacity-100 pointer-events-auto"
                                    : isLastAiMessage
                                    ? "opacity-60 hover:opacity-100 group-hover:opacity-100"
                                    // Touch devices have no hover: older replies
                                    // must still expose copy, retry and sources.
                                    : "opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-events-none group-hover:pointer-events-auto focus-within:pointer-events-auto max-lg:opacity-100 max-lg:pointer-events-auto"
                            )}
                        >
                            <button type="button" onClick={handleCopy} className="p-1.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] rounded-lg transition-[color,background-color,transform] active:scale-95 cursor-pointer" title={t('chat.copy')} aria-label={t('chat.copy')}>
                                {textCopied ? <CheckIcon className="w-4 h-4 text-green-500" /> : <CopyIcon className="w-4 h-4" />}
                            </button>
                            <button type="button" onClick={() => onRetry(message.id)} className="p-1.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] rounded-lg transition-[color,background-color,transform] active:scale-95 cursor-pointer" title={t('chat.retry')} aria-label={t('chat.retry')}>
                                <RetryIcon className="w-4 h-4" />
                            </button>

                            <SourcesMenu
                                sources={sourcesList}
                                modelLabel={isAi && !message.isError ? modelLabel : null}
                                onOpenChange={setIsSourcesOpen}
                            />
                        </div>
                    )}
                </div>
            </div>
            {quoteSelection.anchor && (
                <SelectionToolbar
                    anchor={quoteSelection.anchor}
                    onClose={quoteSelection.dismiss}
                    onQuote={() => {
                        const text = quoteSelection.anchor.text;
                        quoteSelection.dismiss();
                        onQuote?.(text);
                    }}
                    onCopy={async () => {
                        const copied = await copyText(quoteSelection.anchor.text);
                        showToast(t(copied ? 'chat.copiedToClipboard' : 'chat.copyFailed'), copied ? 'check_circle' : 'error');
                        quoteSelection.dismiss();
                    }}
                />
            )}
        </div>
    );
};
export default React.memo(ChatMessageComponent);