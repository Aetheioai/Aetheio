/**
 * Everything a bubble derives from one message before rendering: sender
 * flags, thinking extraction, the cleaned display text, attachments, tool
 * calls and the sources list.
 *
 * Kept out of ChatMessage.tsx so the component is layout, not data plumbing.
 */
import { useMemo } from 'react';
import { ChatMessage, Sender, ToolCallItem } from '../../types';
import { extractThinkingFromText, stripDuplicateReasoning } from '../../utils/thinkingParser';
import { stripToolCallsFromText, hasToolMarkup, stripWebSearchResultBlocks } from '../../utils/stripToolCalls';
import { useSmoothStreamText } from '../../hooks/useSmoothStreamText';
import { formatCleanSourceTitle } from '../../services/streamParser';

const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const PLAIN_URL_RE = /(https?:\/\/[^\s)\],"]+)/g;
const TRAILING_PUNCT_RE = /[.,;:)]+$/;
const EMPTY_TOOL_CALLS: ToolCallItem[] = [];

export function useMessagePresentation(message: ChatMessage) {
    const isUser = message.sender === Sender.USER;
    const isSystem = message.sender === Sender.SYSTEM;
    const isAi = message.sender === Sender.AI;
    // Background-only markers: the compaction summary travels through the
    // message timeline but is never a visible bubble — it exists solely to
    // carry the compacted context into the next model request.
    const isBackgroundMarker =
      !isUser && (message.id === 'compaction-summary' || (message.text || '').startsWith('[Earlier conversation summary'));

    const normalizedText = message.text;
    const thinkingData = useMemo(() => {
        if (isAi) {
            if (!message.isLoading && message.thought !== undefined) {
                return { cleanText: normalizedText, thought: message.thought || '' };
            }
            const hasThinkingTags =
                normalizedText.includes('<think') ||
                normalizedText.includes('<thought') ||
                normalizedText.includes('<reasoning') ||
                normalizedText.includes('<reflection') ||
                normalizedText.includes('[THOUGHT]') ||
                normalizedText.includes('[REASONING]');

            if (!hasThinkingTags) {
                return { cleanText: normalizedText, thought: message.thought || '' };
            }
            return extractThinkingFromText(normalizedText, message.thought);
        }
        return { cleanText: normalizedText, thought: message.thought || '' };
    }, [isAi, normalizedText, message.thought, message.isLoading]);

    const effectiveThought = thinkingData.thought;

    const displayText = useMemo(() => {
        let baseText = thinkingData.cleanText;
        if (message.sender === Sender.AI) {
            // A model that copies its reasoning into the reply must never show
            // that copy as the answer — including while it is still streaming,
            // when the copy is only a prefix of the trace so far.
            if (thinkingData.thought && (message.isLoading || message.interrupted)) {
                baseText = stripDuplicateReasoning(baseText, thinkingData.thought, {
                    streaming: Boolean(message.isLoading),
                });
            }
            if (baseText.includes('<!--')) {
                baseText = baseText.replace(HTML_COMMENT_RE, '').trim();
            }
            // Raw web-search and tool blocks must never reach the bubble,
            // regardless of streaming state.
            baseText = hasToolMarkup(baseText)
                ? stripToolCallsFromText(baseText)
                : baseText.trim();
            baseText = stripWebSearchResultBlocks(baseText);
        }
        return baseText;
    }, [thinkingData.cleanText, thinkingData.thought, message.sender, message.isLoading, message.interrupted]);

    const streamedDisplayText = useSmoothStreamText(displayText, isAi && message.isLoading);

    const attachmentEntries = useMemo(() => {
        const entries: any[] = [];
        if (message.file) entries.push(message.file);
        if (message.additionalFiles) entries.push(...message.additionalFiles);
        return entries;
    }, [message.additionalFiles, message.file]);

    /**
     * A cheap fingerprint of the tool list: it catches an in-place status flip
     * ("executing" → "completed") without JSON.stringify-ing arguments that can
     * hold whole files on every streamed text tick.
     */
    const toolCallsSignature = (message.toolCalls || [])
        .map(tc => [
            tc.id ?? '',
            tc.status ?? '',
            tc.name,
            (tc.output || '').length,
            tc.endedAt ?? 0,
            tc.args ? (typeof tc.args === 'string' ? tc.args.length : Object.keys(tc.args as object).length) : 0,
        ].join('|'))
        .join('~');

    const extractedToolCalls = useMemo<ToolCallItem[]>(() => {
        if (!isAi) return EMPTY_TOOL_CALLS;
        return message.toolCalls && message.toolCalls.length > 0 ? message.toolCalls : EMPTY_TOOL_CALLS;
    }, [isAi, message.toolCalls, toolCallsSignature]);

    const sourcesList = useMemo(() => {
        if (message.isLoading || !isAi) return [];

        const parsed: Array<{ title: string; url: string; author?: string; venue?: string }> = [];
        const seenUrls = new Set<string>();

        // Tool call outputs are UI summaries only and must never be parsed for URLs.
        if (message.sources && message.sources.length > 0) {
            for (const src of message.sources) {
                const url = src.url?.trim().replace(TRAILING_PUNCT_RE, '');
                if (url && !seenUrls.has(url)) {
                    seenUrls.add(url);
                    const title = formatCleanSourceTitle(url, src.title);
                    parsed.push({ title, url });
                }
            }
        }

        const text = message.text || '';
        MARKDOWN_LINK_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = MARKDOWN_LINK_RE.exec(text)) !== null) {
            const rawTitle = match[1].trim();
            const url = match[2].trim().replace(TRAILING_PUNCT_RE, '');
            if (url && !seenUrls.has(url)) {
                seenUrls.add(url);
                const title = formatCleanSourceTitle(url, rawTitle);
                parsed.push({ title, url });
            }
        }

        PLAIN_URL_RE.lastIndex = 0;
        while ((match = PLAIN_URL_RE.exec(text)) !== null) {
            const url = match[1].trim().replace(TRAILING_PUNCT_RE, '');
            if (url && !seenUrls.has(url)) {
                seenUrls.add(url);
                const title = formatCleanSourceTitle(url);
                parsed.push({ title, url });
            }
        }

        return parsed.slice(0, 15);
    }, [isAi, message.isLoading, message.sources, message.text]);

    return {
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
    };
}
