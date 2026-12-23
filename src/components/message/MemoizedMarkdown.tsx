/**
 * The assistant body: prepares incrementally and renders per-segment so a
 * streaming reply only re-parses its tail instead of the whole message.
 */
import { memo, useMemo, useRef } from 'react';
import { prepareMarkdownForChatIncremental } from '../MarkdownRenderers';
import { createPipelineState, type MarkdownPipelineState } from '../../markdown/incremental';
import { StreamedMarkdown } from '../../utils/streamMarkdown';
import { ErrorBoundary } from '../ErrorBoundary';

export const MemoizedMarkdown = memo(({
    content,
    isLoading,
    messageId,
    workspaceSessionId,
}: {
    content: string;
    isLoading?: boolean;
    messageId?: string;
    workspaceSessionId?: string | null;
}) => {
    // Fence and delimiter closing happens inside the pipeline, which knows
    // where each block ends. The state ref keeps completed segments prepared
    // so streaming only re-parses the tail.
    const pipelineRef = useRef<MarkdownPipelineState | null>(null);
    const prepared = useMemo(() => {
        const result = prepareMarkdownForChatIncremental(
            content,
            !!isLoading,
            pipelineRef.current ?? createPipelineState()
        );
        pipelineRef.current = result.state;
        return result;
    }, [content, isLoading]);
    return (
        // ReactMarkdown renders its blocks without a wrapper, so these are the
        // message's first and last blocks: the leading and trailing margins of
        // a block element (a code card, a heading) would otherwise leave dead
        // space above the reply and between it and the action row.
        <div className="min-w-0 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
            <ErrorBoundary
                name="ChatMessageMarkdown"
                fallback={(_error) => (
                    <div className="whitespace-pre-wrap font-mono text-sm text-[var(--color-text-primary)]">
                        {content}
                    </div>
                )}
            >
                {/* Per-segment memoized rendering: streaming only re-parses the tail. */}
                <StreamedMarkdown
                    content={prepared.output}
                    segments={prepared.segments}
                    tail={prepared.tail}
                    isStreaming={!!isLoading}
                    messageId={messageId}
                    workspaceSessionId={workspaceSessionId}
                />
            </ErrorBoundary>
        </div>
    );
}, (prev, next) =>
    prev.content === next.content &&
    prev.isLoading === next.isLoading &&
    prev.messageId === next.messageId &&
    prev.workspaceSessionId === next.workspaceSessionId
);
