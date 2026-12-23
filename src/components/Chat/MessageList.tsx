import React, { useEffect, useLayoutEffect, memo, useRef, useCallback, useState, useMemo } from 'react';
import ChatMessageComponent from '../ChatMessage';
import type { ChatMessage } from '../../types';
import { ChevronDown, X } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn } from '../../lib/utils';
import { isLowEndDevice } from '../../utils/devicePerformance';

interface MessageListProps {
    messages: ChatMessage[];
    isLoading: boolean;
    isFetchingHistory: boolean;
    onRetry: (messageId?: string) => void;
    onEditMessage: (id: string, text: string) => void;
    activeChatId: string | null;
    messagesEndRef: React.RefObject<HTMLDivElement | null>;
    onQuote?: (text: string) => void;
    onUseSuggestion?: (text: string) => void;
    suggestionsEnabled?: boolean;
}

interface MessageRowProps {
    message: ChatMessage;
    onRetry: (messageId?: string) => void;
    onEditMessage: (id: string, text: string) => void;
    onQuote?: (text: string) => void;
    onUseSuggestion?: (text: string) => void;
    isLastAiMessage?: boolean;
    suggestionsEnabled?: boolean;
    workspaceSessionId?: string | null;
}

// Memoized row so only the streaming (or newly added) message re-renders on each
// stream tick instead of re-reconciling every row in the list.
//
// Mobile perf: `content-visibility: auto` lets the browser skip layout AND
// paint for off-screen messages entirely. Long chats (100+ messages with
// markdown, code blocks, tables) currently cost hundreds of ms of layout on
// low-end phones; with containment, only the ~2-3 on-screen messages are ever
// laid out during scroll. `contain-intrinsic-size` supplies a height estimate
// so the scrollbar stays stable and there is no jump when a row enters view.
const MessageRow = memo(function MessageRow({
    message,
    onRetry,
    onEditMessage,
    onQuote,
    onUseSuggestion,
    isLastAiMessage,
    suggestionsEnabled,
    workspaceSessionId,
}: MessageRowProps) {
    return (
        <div
            data-message-id={message.id}
            className="w-full max-w-3xl mx-auto pb-2 group"
            style={{
                contentVisibility: 'auto',
                containIntrinsicSize: 'auto 320px',
            }}
        >
            <ChatMessageComponent
                message={message}
                onRetry={onRetry}
                onEditMessage={onEditMessage}
                onQuote={onQuote}
                onUseSuggestion={onUseSuggestion}
                isLastAiMessage={isLastAiMessage}
                suggestionsEnabled={suggestionsEnabled}
                workspaceSessionId={workspaceSessionId}
            />
        </div>
    );
});

const MessageListComponent: React.FC<MessageListProps> = (props) => {
    const { messages, messagesEndRef, isLoading, isFetchingHistory, activeChatId, onQuote, onUseSuggestion, suggestionsEnabled } = props;

    // The latest AI message that has finished generating — chips go here only,
    // so they never clutter old replies and disappear once the user continues.
    const lastAiMessageId = useMemo(() => {
        let id: string | null = null;
        for (let i = messages.length - 1; i >= 0; i--) {
            const m = messages[i];
            if (m.sender === 'assistant' && !m.isLoading) {
                id = m.id;
                break;
            }
        }
        return id;
    }, [messages]);

    const parentRef = useRef<HTMLDivElement>(null);
    const spacerRef = useRef<HTMLDivElement>(null);
    const lastProgrammaticTopRef = useRef<number | null>(null);
    const isLoadingRef = useRef(isLoading);
    const prevChatIdRef = useRef<string | null>(null);
    const scrollPositionsRef = useRef<Record<string, number>>({});
    const userMessageCountRef = useRef(0);
    const promptPinnedForIdRef = useRef<string | null>(null);
    const userScrolledAwayRef = useRef(false);
    // Latest messages without changing identity every stream tick — keeps the
    // layout effect from re-running on every token.
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const [showScrollBottom, setShowScrollBottom] = useState(false);
    const [turnNotices, setTurnNotices] = useState<Array<{ id: string; content: string }>>([]);

    useEffect(() => {
        setTurnNotices([]);
    }, [activeChatId]);

    useEffect(() => {
        const onNotice = (event: Event) => {
            const detail = (event as CustomEvent<{ sessionId?: string; content?: string; timestamp?: number }>).detail;
            if (!detail?.content) return;
            if (activeChatId && detail.sessionId && detail.sessionId !== activeChatId) return;
            const id = `notice-${detail.timestamp ?? Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            setTurnNotices((prev) => {
                if (prev.length > 0 && prev[prev.length - 1].content === detail.content) return prev;
                return [...prev.slice(-4), { id, content: detail.content! }];
            });
        };
        window.addEventListener('aetheio-turn-notice', onNotice);
        return () => window.removeEventListener('aetheio-turn-notice', onNotice);
    }, [activeChatId]);

    // Scroll animation engine: glides gently toward the newest user prompt ('prompt').
    // It is CANCELLED INSTANTLY by any user gesture, so the user's wheel / touch
    // always wins and the UI never fights or snaps back mid-stream.
    const animRafRef = useRef(0);
    const promptInitRafRef = useRef(0);
    const lastAnimTimeRef = useRef(0);
    const animStartTimeRef = useRef(0);
    const animKindRef = useRef<'none' | 'prompt'>('none');
    const promptTargetRef = useRef(0);
    const prefersReducedMotionRef = useRef(false);

    const stopAnimScroll = useCallback(() => {
        if (promptInitRafRef.current) {
            cancelAnimationFrame(promptInitRafRef.current);
            promptInitRafRef.current = 0;
        }
        if (animRafRef.current) {
            cancelAnimationFrame(animRafRef.current);
            animRafRef.current = 0;
        }
        animKindRef.current = 'none';
        isScrollingToPromptRef.current = false;
    }, []);

    const animStep = useCallback((now: number) => {
        const container = parentRef.current;
        const kind = animKindRef.current;
        if (!container || kind !== 'prompt') {
            animRafRef.current = 0;
            return;
        }

        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const target = Math.min(maxScroll, promptTargetRef.current);
        const gap = target - container.scrollTop;

        if (Math.abs(gap) < 1) {
            container.scrollTop = target;
            lastProgrammaticTopRef.current = target;
            lastAnimTimeRef.current = now;
            animKindRef.current = 'none';
            animRafRef.current = 0;
            isScrollingToPromptRef.current = false;
            return;
        }

        // Safety timeout (500ms) to ensure animations never get stuck running indefinitely
        if (animStartTimeRef.current && (now - animStartTimeRef.current > 500)) {
            container.scrollTop = target;
            lastProgrammaticTopRef.current = target;
            animKindRef.current = 'none';
            animRafRef.current = 0;
            isScrollingToPromptRef.current = false;
            return;
        }

        const dt = Math.min(0.05, (now - lastAnimTimeRef.current) / 1000 || 0.016);
        lastAnimTimeRef.current = now;
        
        const prevScroll = container.scrollTop;
        // Snappy exponential convergence
        const nextScroll = prevScroll + gap * (1 - Math.exp(-dt * 18));
        container.scrollTop = nextScroll;
        lastProgrammaticTopRef.current = container.scrollTop;

        // If setting scrollTop could not make progress due to browser limits, stop immediately
        if (Math.abs(container.scrollTop - prevScroll) < 0.5 && Math.abs(nextScroll - prevScroll) > 1) {
            container.scrollTop = target;
            lastProgrammaticTopRef.current = target;
            animKindRef.current = 'none';
            animRafRef.current = 0;
            isScrollingToPromptRef.current = false;
            return;
        }

        animRafRef.current = requestAnimationFrame(animStep);
    }, []);

    const handleJumpToBottom = useCallback(() => {
        const container = parentRef.current;
        if (!container) return;
        stopAnimScroll();
        userScrolledAwayRef.current = true;
        setShowScrollBottom(false);
        const target = Math.max(0, container.scrollHeight - container.clientHeight);
        container.scrollTo({ top: target, behavior: isLowEndDevice() ? 'auto' : 'smooth' });
    }, [stopAnimScroll]);

    // Respect prefers-reduced-motion: fall back to instant follow.
    useEffect(() => {
        const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
        prefersReducedMotionRef.current = mq.matches;
        const onChange = (e: MediaQueryListEvent) => {
            prefersReducedMotionRef.current = e.matches;
        };
        if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
        return () => {
            if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onChange);
        };
    }, []);

    // The spacer height lives ONLY in bottomSpacerHeightRef and the DOM node
    // (updated synchronously inside updateBottomSpacer / the fresh-prompt
    // effect). React state was previously mirrored here purely for the style
    // prop, forcing a full-list re-render on every stream tick that shifted
    // the height ≥ 8px. Keeping it out of React removes that render from the
    // hot path entirely.
    const bottomSpacerHeightRef = useRef<number>(32);
    const isScrollingToPromptRef = useRef(false);

    const updateBottomSpacer = useCallback(() => {
        const container = parentRef.current;
        if (!container) return;

        // Read the latest messages from a ref so this callback stays referentially
        // stable across stream ticks — otherwise the layout effect would re-run
        // (and potentially re-trigger scrolls) on every single token.
        const userMessages = messagesRef.current;
        let newestUserId: string | null = null;
        for (let i = userMessages.length - 1; i >= 0; i--) {
            if (userMessages[i].sender === 'user') { newestUserId = userMessages[i].id; break; }
        }
        const newestUser = newestUserId ? messagesRef.current.find((m) => m.id === newestUserId) : null;
        if (!newestUser) {
            if (bottomSpacerHeightRef.current !== 32) {
                bottomSpacerHeightRef.current = 32;
                if (spacerRef.current) spacerRef.current.style.height = '32px';
            }
            return;
        }

        const userEl = container.querySelector(`[data-message-id="${newestUser.id}"]`) as HTMLElement | null;
        if (!userEl) {
            if (bottomSpacerHeightRef.current !== 32) {
                bottomSpacerHeightRef.current = 32;
                if (spacerRef.current) spacerRef.current.style.height = '32px';
            }
            return;
        }

        const containerHeight = container.clientHeight;
        const msgs = messagesRef.current;
        const lastMsg = msgs[msgs.length - 1];
        const lastEl = lastMsg ? (container.querySelector(`[data-message-id="${lastMsg.id}"]`) as HTMLElement | null) : null;

        let contentHeightBelowUserTop = 0;
        if (lastEl && userEl) {
            contentHeightBelowUserTop = (lastEl.offsetTop + lastEl.offsetHeight) - userEl.offsetTop;
        } else {
            contentHeightBelowUserTop = userEl.offsetHeight;
        }

        // Space needed so that userEl can sit at top (68px below header) without extra empty blank void.
        // As content below the prompt expands (text streaming, tool cards, thought accordion),
        // the spacer is progressively compacted to absorb the expansion so scroll height remains constant.
        const needed = Math.max(32, containerHeight - 68 - contentHeightBelowUserTop);

        // Use a threshold (>= 8px, or exact reset to 32px) so subpixel rounding
        // never triggers a ResizeObserver feedback loop or fights React's style prop.
        const shouldUpdateSpacer =
            Math.abs(bottomSpacerHeightRef.current - needed) >= 8 ||
            (needed === 32 && bottomSpacerHeightRef.current !== 32);
        if (shouldUpdateSpacer) {
            bottomSpacerHeightRef.current = needed;
            if (spacerRef.current && spacerRef.current.style.height !== `${needed}px`) {
                spacerRef.current.style.height = `${needed}px`;
            }
        }

        // Anchor prompt: If the user has not manually scrolled away, preserve the prompt's position at the top
        // even when content below (like the thinking dropdown) expands or collapses!
        //
        // Only while the reader is still *at* the pinned position: a layout
        // change elsewhere (opening a trail, another message growing) used to
        // re-pin the prompt from wherever the reader had scrolled to, which
        // snapped the whole chat back to the prompt.
        if (!userScrolledAwayRef.current && promptPinnedForIdRef.current === newestUser.id && !isScrollingToPromptRef.current) {
            const desiredTop = Math.max(0, userEl.offsetTop - 68);
            if (Math.abs(container.scrollTop - desiredTop) <= 2 && Math.abs(container.scrollTop - desiredTop) > 0.5) {
                container.scrollTop = desiredTop;
                lastProgrammaticTopRef.current = desiredTop;
            }
        }
    }, []);

    // Watch for container / content resize to keep bottom clearance accurate and smoothly compacted
    useEffect(() => {
        const container = parentRef.current;
        if (!container) return;

        let resizeRaf = 0;
        const observer = new ResizeObserver(() => {
            if (!resizeRaf) {
                resizeRaf = requestAnimationFrame(() => {
                    resizeRaf = 0;
                    updateBottomSpacer();
                });
            }
        });

        const inner = container.firstElementChild;
        if (inner) observer.observe(inner);

        return () => {
            if (resizeRaf) cancelAnimationFrame(resizeRaf);
            observer.disconnect();
            stopAnimScroll();
        };
    }, [updateBottomSpacer, stopAnimScroll]);

    // Break ALL programmatic scrolling on intentional user gestures
    // (wheel, touch, keyboard). The user's input takes immediate, permanent
    // ownership of the viewport — nothing may snap it back afterwards.
    useEffect(() => {
        const container = parentRef.current;
        if (!container) return;

        const onUserIntent = () => {
            userScrolledAwayRef.current = true;
            stopAnimScroll();
            lastProgrammaticTopRef.current = null;
            isScrollingToPromptRef.current = false;
        };

        const onKeyDown = (e: KeyboardEvent) => {
            if (['ArrowUp', 'PageUp', 'Home', 'Space'].includes(e.code) || (e.code === 'ArrowDown' && e.altKey)) {
                onUserIntent();
            }
        };

        container.addEventListener('wheel', onUserIntent, { passive: true });
        container.addEventListener('touchstart', onUserIntent, { passive: true });
        container.addEventListener('keydown', onKeyDown, { passive: true });

        return () => {
            container.removeEventListener('wheel', onUserIntent);
            container.removeEventListener('touchstart', onUserIntent);
            container.removeEventListener('keydown', onKeyDown);
        };
    }, [stopAnimScroll]);

    useLayoutEffect(() => {
        const wasLoading = isLoadingRef.current;
        isLoadingRef.current = isLoading;

        // When streaming ends (isLoading transitions from true to false), do a final spacer update
        if (!isLoading || wasLoading !== isLoading) {
            updateBottomSpacer();
        }

        let newestUser: ChatMessage | null = null;
        for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].sender === 'user') { newestUser = messages[i]; break; }
        }
        const isFreshUserMessage = !!newestUser &&
            messages.length > userMessageCountRef.current &&
            Date.now() - newestUser.timestamp < 4000;

        const chatSwitched = activeChatId !== prevChatIdRef.current;

        // Chat switch: save/restore scroll position
        if (chatSwitched) {
            const prevId = prevChatIdRef.current;
            if (prevId && parentRef.current) {
                scrollPositionsRef.current[prevId] = parentRef.current.scrollTop;
            }
            prevChatIdRef.current = activeChatId;

            // Only reset if this was an intentional switch to an existing chat,
            // NOT when activeChatId is assigned upon sending the first message of a fresh chat!
            if (!isFreshUserMessage) {
                stopAnimScroll();
                promptPinnedForIdRef.current = null;
                userScrolledAwayRef.current = false;
                const saved = activeChatId ? scrollPositionsRef.current[activeChatId] : undefined;
                if (saved !== undefined && parentRef.current) {
                    lastProgrammaticTopRef.current = saved;
                    parentRef.current.scrollTop = saved;
                }
            }
        }

        // Freshly-added user message → position cleanly at the prompt and keep view completely steady during generation.
        if (isFreshUserMessage && newestUser && promptPinnedForIdRef.current !== newestUser.id) {
            promptPinnedForIdRef.current = newestUser.id;
            userScrolledAwayRef.current = false;
            stopAnimScroll();
            isScrollingToPromptRef.current = true;

            const container = parentRef.current;
            if (container) {
                promptInitRafRef.current = requestAnimationFrame(() => {
                    promptInitRafRef.current = 0;
                    const el = container.querySelector(`[data-message-id="${newestUser.id}"]`) as HTMLElement | null;
                    if (!el) {
                        isScrollingToPromptRef.current = false;
                        return;
                    }
                    const rawTarget = Math.max(0, el.offsetTop - 68);
                    promptTargetRef.current = rawTarget;

                    const containerHeight = container.clientHeight;
                    const contentHeightBelowUserTop = el.offsetHeight;
                    const needed = Math.max(32, containerHeight - 68 - contentHeightBelowUserTop);

                    // Ensure spacer is synchronously applied to DOM so scrollHeight is immediately accurate
                    if (spacerRef.current) {
                        spacerRef.current.style.height = `${needed}px`;
                    }
                    bottomSpacerHeightRef.current = needed;

                    if (prefersReducedMotionRef.current || isLowEndDevice()) {
                        // Low-end devices: skip the rAF glide engine entirely —
                        // per-frame scroll writes compete with the layout of the
                        // freshly-mounted message, and an instant jump reads as
                        // *snappier* than a stuttering animation.
                        container.scrollTop = rawTarget;
                        lastProgrammaticTopRef.current = rawTarget;
                        isScrollingToPromptRef.current = false;
                        return;
                    }

                    animKindRef.current = 'prompt';
                    if (animRafRef.current) cancelAnimationFrame(animRafRef.current);
                    const now = performance.now();
                    lastAnimTimeRef.current = now;
                    animStartTimeRef.current = now;
                    animRafRef.current = requestAnimationFrame(animStep);
                });
            }
        }

        userMessageCountRef.current = messages.length;
    }, [messages.length, isLoading, activeChatId, animStep, stopAnimScroll, updateBottomSpacer]);

    // rAF-coalesced scroll handling: scroll events can fire several times per
    // frame; coalescing to one callback guarantees at most one layout read and
    // one state update per frame.
    const scrollRafRef = useRef(0);

    const processScroll = useCallback(() => {
        scrollRafRef.current = 0;
        const container = parentRef.current;
        if (!container) return;

        const scrollTop = container.scrollTop;

        if (isScrollingToPromptRef.current) {
            return;
        }

        // If user scrolled significantly away from the pinned prompt, mark as scrolled away
        if (promptPinnedForIdRef.current && lastProgrammaticTopRef.current !== null) {
            if (Math.abs(scrollTop - lastProgrammaticTopRef.current) > 40) {
                userScrolledAwayRef.current = true;
            }
        }

        // The only layout read, done once per frame at most.
        const distanceFromBottom = container.scrollHeight - scrollTop - container.clientHeight;

        const showButton = distanceFromBottom > 100;
        setShowScrollBottom((prev) => (prev === showButton ? prev : showButton));

        if (activeChatId) {
            scrollPositionsRef.current[activeChatId] = scrollTop;
        }
    }, [activeChatId]);

    const handleScroll = useCallback(() => {
        if (scrollRafRef.current) return;
        scrollRafRef.current = requestAnimationFrame(processScroll);
    }, [processScroll]);

    useEffect(() => () => {
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
    }, []);

    return (
        <div className="relative flex-1 min-h-0 w-full h-full">
            <div
                ref={parentRef}
                onScroll={handleScroll}
                data-chat-scroll-container
                data-session-id={activeChatId ?? undefined}
                className="overflow-y-auto custom-scrollbar w-full h-full"
                style={{ 
                    // Native scroll anchoring fights our manual follow/free
                    // scroll engine and adds an extra layout pass per frame
                    // during streaming — we manage anchoring ourselves.
                    overflowAnchor: 'none', 
                    overscrollBehaviorY: 'contain',
                    WebkitOverflowScrolling: 'touch',
                    touchAction: 'pan-y',
                }}
            >
                <div
                    className={cn(
                        "w-full relative mx-auto flex flex-col pt-[calc(3.25rem+env(safe-area-inset-top,0px))] sm:pt-16 pb-12 sm:pb-16 px-3 sm:px-6 lg:px-10",
                        "max-w-3xl"
                    )}
                >
                    {isFetchingHistory && messages.length === 0 ? (
                        <div className="flex flex-col gap-6 px-4 pt-6 animate-pulse">
                            <div className="flex items-end gap-3">
                                <div className="flex-1 space-y-3">
                                    <div className="h-4 bg-[var(--color-bg-tertiary)] rounded-full w-3/4 opacity-40" />
                                    <div className="h-4 bg-[var(--color-bg-tertiary)] rounded-full w-1/2 opacity-30" />
                                </div>
                                <div className="w-8 h-8 rounded-full bg-[var(--color-bg-tertiary)] opacity-40 shrink-0" />
                            </div>
                            <div className="flex items-start gap-3">
                                <div className="w-8 h-8 rounded-full bg-[var(--color-bg-tertiary)] opacity-40 shrink-0" />
                                <div className="flex-1 space-y-3">
                                    <div className="h-4 bg-[var(--color-bg-tertiary)] rounded-full w-full opacity-30" />
                                    <div className="h-4 bg-[var(--color-bg-tertiary)] rounded-full w-5/6 opacity-25" />
                                </div>
                            </div>
                        </div>
                    ) : (
                        <>
                            {messages.map((message) => {
                                return (
                                    <MessageRow
                                        key={message.id}
                                        message={message}
                                        onRetry={props.onRetry}
                                        onEditMessage={props.onEditMessage}
                                        onQuote={onQuote}
                                        onUseSuggestion={onUseSuggestion}
                                        isLastAiMessage={message.id === lastAiMessageId}
                                        suggestionsEnabled={suggestionsEnabled}
                                        workspaceSessionId={activeChatId}
                                    />
                                );
                            })}
                            {turnNotices.length > 0 && (
                                <div className="my-2 flex flex-col gap-1 px-3 sm:px-0" role="status" aria-live="polite">
                                    {turnNotices.map((notice) => (
                                        <div
                                            key={notice.id}
                                            className="flex items-center justify-between gap-3 border-y border-[var(--color-border-subtle)] py-1.5 text-[11.5px] leading-snug text-[var(--color-text-tertiary)]"
                                        >
                                            <span className="min-w-0 break-words">{notice.content}</span>
                                            <button
                                                type="button"
                                                aria-label="Dismiss notice"
                                                onClick={() =>
                                                    setTurnNotices((prev) => prev.filter((item) => item.id !== notice.id))
                                                }
                                                className="shrink-0 rounded p-0.5 text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                                            >
                                                <X size={11} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </>
                    )}
                    <div
                        ref={spacerRef}
                        style={{
                            height: `${bottomSpacerHeightRef.current}px`,
                            overflowAnchor: 'none',
                        }}
                        className="shrink-0 pointer-events-none"
                        aria-hidden
                    />
                    <div ref={messagesEndRef} style={{ overflowAnchor: 'none' }} className="h-px" />
                </div>
            </div>

            <AnimatePresence>
                {showScrollBottom && (
                    <motion.div
                        initial={{ opacity: 0, y: 8, scale: 0.92 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: 8, scale: 0.92 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="absolute bottom-3.5 left-1/2 -translate-x-1/2 pointer-events-none z-30 flex justify-center"
                    >
                        <button
                            type="button"
                            onClick={handleJumpToBottom}
                            className="pointer-events-auto w-8 h-8 sm:w-8.5 sm:h-8.5 rounded-full bg-[var(--color-bg-elevated)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] border border-[var(--color-border)] hover:border-[var(--color-border-strong)] active:translate-y-px transition-[color,background-color,border-color,transform] flex items-center justify-center cursor-pointer relative"
                            aria-label="Scroll to bottom"
                            title="Scroll to bottom"
                        >
                            <ChevronDown size={16} strokeWidth={2.2} />
                            {isLoading && (
                                <span className="absolute -top-0.5 -right-0.5 flex h-2 w-2">
                                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--color-brand-primary)] opacity-75"></span>
                                    <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--color-brand-primary)]"></span>
                                </span>
                            )}
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>
        </div>
    );
};

export const MessageList = memo(MessageListComponent);
