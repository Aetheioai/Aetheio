import React from 'react';
import { MemoizedMarkdown } from '../message/MemoizedMarkdown';

export const WorkspaceMarkdownPreview: React.FC<{
  content: string;
  path: string;
  sessionId?: string;
}> = ({
  content,
  path,
  sessionId,
}) => {
  if (!content.trim()) {
    return (
      <div className="flex-1 flex items-center justify-center px-6 text-[11.5px] text-[var(--color-text-tertiary)]">
        Empty markdown file
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-auto custom-scrollbar bg-[var(--color-bg-primary)]">
      <div className="mx-auto max-w-[72ch] px-6 py-5 text-[13.5px] leading-[1.68] text-[var(--color-text-primary)] [&_h1]:text-[20px] [&_h1]:font-semibold [&_h1]:tracking-[-0.015em] [&_h1]:leading-tight [&_h1]:mt-1 [&_h1]:mb-3 [&_h1]:pb-2 [&_h1]:border-b [&_h1]:border-[var(--color-border-subtle)] [&_h2]:text-[16px] [&_h2]:font-semibold [&_h2]:tracking-[-0.01em] [&_h2]:mt-6 [&_h2]:mb-2 [&_h3]:text-[14px] [&_h3]:font-semibold [&_h3]:mt-4 [&_h3]:mb-1.5 [&_p]:my-2.5 [&_ul]:my-2.5 [&_ul]:pl-5 [&_ul]:list-disc [&_ol]:my-2.5 [&_ol]:pl-5 [&_ol]:list-decimal [&_li]:my-1 [&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--color-border-subtle)] [&_blockquote]:pl-3.5 [&_blockquote]:text-[var(--color-text-secondary)] [&_a]:text-[var(--color-brand-primary)] [&_a]:underline [&_a]:underline-offset-2 [&_code]:font-mono [&_hr]:my-5 [&_hr]:border-[var(--color-border-subtle)] [&_table]:my-3 [&_table]:w-full [&_table]:text-[12px] [&_th]:text-left [&_th]:font-medium [&_th]:border-b [&_th]:border-[var(--color-border-subtle)] [&_th]:py-1.5 [&_th]:pr-3 [&_td]:border-b [&_td]:border-[var(--color-border-subtle)]/60 [&_td]:py-1.5 [&_td]:pr-3 [&_img]:max-w-full [&_img]:rounded-md [&_img]:border [&_img]:border-[var(--color-border-subtle)]">
        <MemoizedMarkdown
          key={`${sessionId ?? ''}:${path}`}
          content={content}
          messageId={`workspace-preview:${path}`}
          workspaceSessionId={sessionId}
        />
      </div>
    </div>
  );
};
