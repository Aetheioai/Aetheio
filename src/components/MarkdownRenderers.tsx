import React, { useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import { prepareMarkdownDocument, repairFencesOnly, repairTablesOnly } from '../markdown/pipeline';
import { prepareMarkdownIncremental, type MarkdownPipelineState } from '../markdown/incremental';
import { preprocessLaTeX } from '../markdown/latex';
import { rehypeSanitizePlugin, safeUrlTransform } from '../markdown/sanitize';
import { rehypeInlineSyntaxPlugin } from '../markdown/inlineSyntax';
import { MARKDOWN_COMPONENTS } from './markdown/Components';
import { withoutNode } from './markdown/props';

export { RenderContext } from './RenderContext';
export { parseFenceInfo } from '../markdown/fenceInfo';
export {
  preprocessLaTeX,
  normalizeIndentedMarkdown,
  latexCache,
  paragraphCache,
  mathBlockNormCache,
  LATEX_CACHE_MAX,
  PARAGRAPH_CACHE_MAX,
  MATH_BLOCK_NORM_CACHE_MAX,
} from '../markdown/latex';
export { rehypeSanitizePlugin, safeUrlTransform } from '../markdown/sanitize';
export { rehypeInlineSyntaxPlugin } from '../markdown/inlineSyntax';
export { isEmailCopyBlock, isProseLikeCodeBlock } from '../markdown/prose';
export { TextBlock, CodeBlock, highlightCode } from './markdown/CodeBlock';
export { CodeBlockRenderer } from './markdown/FenceRenderer';
export { MARKDOWN_COMPONENTS } from './markdown/Components';

/**
 * Preserve the full fence info string (`tsx title="App.tsx"`) in `className`
 * because mdast-util-to-hast otherwise drops `meta` before CodeBlock reads it.
 */
function remarkFenceInfoPlugin() {
  return (tree: any) => {
    const walk = (node: any) => {
      if (!node) return;
      if (node.type === 'code' && (node.meta || (typeof node.lang === 'string' && /\s/.test(node.lang)))) {
        const info = [node.lang, node.meta].filter((part: unknown) => typeof part === 'string' && part.trim()).join(' ');
        if (info) {
          node.data = node.data || {};
          // Keep any properties another plugin already attached; only the
          // class list is ours to extend.
          const existing = node.data.hProperties || {};
          const classes = Array.isArray(existing.className)
            ? existing.className
            : existing.className
              ? [existing.className]
              : [];
          node.data.hProperties = { ...existing, className: [...classes, `language-${info.trim()}`] };
        }
      }
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(tree);
  };
}

export const REMARK_PLUGINS = [remarkMath, remarkGfm, remarkFenceInfoPlugin] as any[];

export const REHYPE_PLUGINS = [rehypeRaw, rehypeSanitizePlugin, rehypeInlineSyntaxPlugin] as any[];

export function repairMarkdownTables(text: string): string {
  if (!text || !text.includes('|')) return text;
  return repairTablesOnly(text);
}

/** Never closes open fences during streaming (the pipeline's final pass handles that). */
export function repairWeakModelFences(text: string): string {
  if (!text) return text;
  if (!text.includes('```') && !text.includes('~~~')) return text;
  return repairFencesOnly(text, false);
}

export function prepareMarkdownForChat(text: string, isStreaming = false): string {
  if (!text) return text;
  return prepareMarkdownDocument(text, {
    streaming: isStreaming,
    mathPass: (chunk) => preprocessLaTeX(chunk, isStreaming),
  });
}

export function prepareMarkdownForChatIncremental(
  text: string,
  isStreaming: boolean,
  state: MarkdownPipelineState
): { output: string; segments: string[]; tail: string; state: MarkdownPipelineState } {
  return prepareMarkdownIncremental(text, isStreaming, state, (chunk, streaming) =>
    preprocessLaTeX(chunk, streaming)
  );
}

const INLINE_MARKDOWN_COMPONENTS = {
  ...MARKDOWN_COMPONENTS,
  p: ({ children, ...props }: any) => <span {...withoutNode(props)}>{children}</span>,
};

interface InlineMarkdownProps {
  content?: string | null;
  className?: string;
}

export const InlineMarkdown: React.FC<InlineMarkdownProps> = React.memo(({ content, className }) => {
  const processed = useMemo(() => (content ? prepareMarkdownForChat(content) : ''), [content]);
  if (!content) return null;
  return (
    <span className={className}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={INLINE_MARKDOWN_COMPONENTS}
        urlTransform={safeUrlTransform}
      >
        {processed}
      </ReactMarkdown>
    </span>
  );
});

InlineMarkdown.displayName = 'InlineMarkdown';
