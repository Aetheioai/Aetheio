/**
 * streamMarkdown — lag-free streaming of long markdown messages.
 *
 * Problem: during streaming, the *entire* message is re-parsed by
 * remark/rehype on every reveal tick (~30 fps via useSmoothStreamText).
 * That is O(n) per frame: a 20 KB message costs 20 KB of re-parse 30× per
 * second, which is the dominant source of streaming lag in long chats.
 *
 * Solution: split the message into stable *segments* (paragraph/block-level
 * chunks) and memoize each one. Because markdown block boundaries in a
 * growing stream are append-only — a completed paragraph never changes as
 * more text arrives — every segment before the tail parses to exactly the
 * same markdown on every tick, so its memo hit-rate is ~100% and only the
 * small tail (typically < 1 KB) is ever re-parsed. Total parse cost per
 * frame becomes O(tail) instead of O(message).
 *
 * Segmentation splits ONLY on blank lines that terminate a closed block.
 * Fenced code blocks and $$…$$ display-math blocks are kept intact as their own
 * segments — an unclosed one is a single growing tail segment — which preserves
 * both semantics and the natural "typed in at the bottom" streaming
 * appearance. It deliberately does NOT split on list-item or table-row
 * boundaries: those are single newlines, and both constructs are one block.
 */

import React, { memo, useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import { RenderContext } from '../components/RenderContext';
import { ErrorBoundary } from '../components/ErrorBoundary';
import {
  REMARK_PLUGINS,
  REHYPE_PLUGINS,
  MARKDOWN_COMPONENTS,
  safeUrlTransform,
} from '../components/MarkdownRenderers';
import { splitStreamingMarkdown } from '../markdown/stream';

/**
 * Split streaming markdown into (completed segments + tail).
 *
 * Implementation lives in `src/markdown/stream.ts` and shares the lexer with
 * every repair pass. The result is append-stable: given text A that is a prefix
 * of text B, segment i of A is byte-identical to segment i of B (until the very
 * last segment, which may grow into more segments). That is what makes the
 * per-segment memo effective.
 */
export { splitStreamingMarkdown };

/** Past this many segments, group older completed segments into fixed chunks to cap element count without full-document re-parsing. */
const MAX_SEGMENTS = 512;
const SEGMENT_CHUNK_SIZE = 64;
const MAX_TOKEN_WRAP_CHARS = 4000;

const SKIP_TOKEN_TAGS = new Set(['code', 'pre', 'svg', 'math', 'script', 'style', 'textarea']);

function wrapTextNodesWithStreamTokens(node: any): void {
  if (!node || !Array.isArray(node.children)) return;
  if (node.type === 'element' && SKIP_TOKEN_TAGS.has(node.tagName)) return;
  const nextChildren: any[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string' && child.value.length > 0) {
      const parts = child.value.match(/\S+\s*|\s+/g);
      if (parts && parts.length > 0) {
        for (const part of parts) {
          if (/^\s+$/.test(part)) {
            nextChildren.push({ type: 'text', value: part });
          } else {
            nextChildren.push({
              type: 'element',
              tagName: 'span',
              properties: { className: ['stream-token-in'] },
              children: [{ type: 'text', value: part }],
            });
          }
        }
        continue;
      }
    } else if (child.type === 'element') {
      wrapTextNodesWithStreamTokens(child);
    }
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

const rehypeStreamTokens = () => (tree: any) => {
  wrapTextNodesWithStreamTokens(tree);
};

const STREAMING_REHYPE_PLUGINS = [...REHYPE_PLUGINS, rehypeStreamTokens] as any[];

const StreamingSegment = memo(
  ({
    content,
    isStreaming,
    messageId,
    workspaceSessionId,
  }: {
    content: string;
    isStreaming: boolean;
    messageId?: string;
    workspaceSessionId?: string | null;
  }) => {
    const contextValue = useMemo(
      () => ({ isStreaming, messageId, workspaceSessionId }),
      [isStreaming, messageId, workspaceSessionId]
    );
    return (
      <RenderContext.Provider value={contextValue}>
        <ErrorBoundary
          name="StreamingSegment"
          fallback={<div className="whitespace-pre-wrap">{content}</div>}
        >
          <ReactMarkdown
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={isStreaming && content.length <= MAX_TOKEN_WRAP_CHARS ? STREAMING_REHYPE_PLUGINS : REHYPE_PLUGINS}
            components={MARKDOWN_COMPONENTS}
            urlTransform={safeUrlTransform}
          >
            {content}
          </ReactMarkdown>
        </ErrorBoundary>
      </RenderContext.Provider>
    );
  },
  (prev, next) =>
    prev.content === next.content &&
    prev.isStreaming === next.isStreaming &&
    prev.messageId === next.messageId &&
    prev.workspaceSessionId === next.workspaceSessionId
);

interface StreamedMarkdownProps {
  content: string;
  isStreaming: boolean;
  segments?: string[];
  tail?: string;
  messageId?: string;
  workspaceSessionId?: string | null;
}

/**
 * Renders streaming markdown with per-segment memoization. When not
 * streaming, renders in a single ReactMarkdown pass (identical output to
 * the old path, one parse — the cache-free fast path for finished messages).
 */
export const StreamedMarkdown: React.FC<StreamedMarkdownProps> = memo(
  ({ content, isStreaming, segments: providedSegments, tail: providedTail, messageId, workspaceSessionId }) => {
    const { segments, tail } = useMemo(
      () =>
        providedSegments !== undefined
          ? { segments: providedSegments, tail: providedTail ?? '' }
          : splitStreamingMarkdown(content),
      [content, providedSegments, providedTail]
    );

    if (!isStreaming || segments.length === 0) {
      return (
        <StreamingSegment
          content={content}
          isStreaming={isStreaming}
          messageId={messageId}
          workspaceSessionId={workspaceSessionId}
        />
      );
    }

    const renderedSegments =
      segments.length > MAX_SEGMENTS
        ? (() => {
            const chunks: string[] = [];
            const fullChunks = Math.floor(segments.length / SEGMENT_CHUNK_SIZE);
            for (let i = 0; i < fullChunks; i += 1) {
              const start = i * SEGMENT_CHUNK_SIZE;
              chunks.push(segments.slice(start, start + SEGMENT_CHUNK_SIZE).join(''));
            }
            for (let i = fullChunks * SEGMENT_CHUNK_SIZE; i < segments.length; i += 1) {
              chunks.push(segments[i]);
            }
            return chunks;
          })()
        : segments;

    return (
      <>
        {renderedSegments.map((seg, i) => (
          <StreamingSegment
            key={i}
            content={seg}
            isStreaming={false}
            messageId={messageId}
            workspaceSessionId={workspaceSessionId}
          />
        ))}
        {tail ? (
          <StreamingSegment
            content={tail}
            isStreaming={isStreaming}
            messageId={messageId}
            workspaceSessionId={workspaceSessionId}
          />
        ) : null}
      </>
    );
  }
);
