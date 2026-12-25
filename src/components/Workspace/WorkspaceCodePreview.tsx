import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, WrapText } from 'lucide-react';
import { cn } from '../../lib/utils';
import { highlightCode } from '../MarkdownRenderers';
import { workspaceCodeLanguage } from '../../services/workspace/previewKinds';
import { copyText } from '../../utils/clipboard';
import { countTextLines } from './workspaceHelpers';

const MAX_GUTTER_LINES = 5000;
const MAX_HIGHLIGHT_CHARS = 150_000;

export const WorkspaceCodePreview: React.FC<{
  content: string;
  path: string;
  hideHeader?: boolean;
  wrapLines?: boolean;
}> = ({
  content,
  path,
  hideHeader = false,
  wrapLines,
}) => {
  const [copied, setCopied] = useState(false);
  const [internalWrap, setInternalWrap] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const language = workspaceCodeLanguage(path);
  const effectiveWrap = wrapLines ?? internalWrap;

  const lineCount = useMemo(() => countTextLines(content), [content]);
  const isTruncatedGutter = lineCount > MAX_GUTTER_LINES;
  const isHighlightSkipped = content.length > MAX_HIGHLIGHT_CHARS;
  const gutterText = useMemo(() => {
    const count = Math.min(lineCount, MAX_GUTTER_LINES);
    if (count <= 0) return '';
    return Array.from({ length: count }, (_, i) => String(i + 1)).join('\n');
  }, [lineCount]);
  const highlighted = useMemo(
    () => (isHighlightSkipped ? content : highlightCode(content, language)),
    [content, language, isHighlightSkipped]
  );

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopy = async () => {
    if (await copyText(content)) {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    }
  };

  if (content === '') {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        {!hideHeader && (
          <div className="shrink-0 flex items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] px-3 py-1">
            <span className="font-mono text-[10px] text-[var(--color-text-tertiary)]">
              {language}
            </span>
            <span className="text-[10px] text-[var(--color-text-tertiary)] tabular-nums">
              0 lines
            </span>
          </div>
        )}
        <div className="flex-1 flex items-center justify-center px-6 text-[11.5px] text-[var(--color-text-tertiary)]">
          Empty file
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[var(--color-bg-primary)]">
      {!hideHeader && (
        <div className="shrink-0 flex items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] px-3 py-1">
          <span className="font-mono text-[10px] text-[var(--color-text-tertiary)]">
            {language}
          </span>
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] text-[var(--color-text-tertiary)] tabular-nums mr-1">
              {lineCount.toLocaleString()} line{lineCount === 1 ? '' : 's'}
            </span>
            {wrapLines === undefined && (
              <button
                type="button"
                onClick={() => setInternalWrap((v) => !v)}
                title={effectiveWrap ? 'Disable word wrap' : 'Enable word wrap'}
                aria-label={effectiveWrap ? 'Disable word wrap' : 'Enable word wrap'}
                className={cn(
                  'w-5 h-5 flex items-center justify-center rounded transition-colors cursor-pointer',
                  effectiveWrap
                    ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]'
                )}
              >
                <WrapText size={11} strokeWidth={1.8} />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCopy()}
              title="Copy source"
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[var(--color-text-tertiary)] transition-colors duration-150 hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
            >
              {copied ? (
                <Check size={11} className="text-[var(--color-brand-primary)]" />
              ) : (
                <Copy size={11} />
              )}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-auto custom-scrollbar">
        <div
          className={cn(
            'flex py-3 text-[11.5px] leading-[1.6] font-mono',
            effectiveWrap ? 'w-full min-w-0' : 'min-w-max'
          )}
        >
          {!effectiveWrap && gutterText && (
            <div
              aria-hidden="true"
              className="shrink-0 select-none border-r border-[var(--color-border-subtle)]/70 pl-3 pr-2.5 text-right text-[10.5px] leading-[1.6] tabular-nums text-[var(--color-text-tertiary)]/55 whitespace-pre"
            >
              {gutterText}
            </div>
          )}
          <pre
            className={cn(
              'flex-1 min-w-0 px-3.5 text-[var(--color-text-primary)]/90 m-0',
              effectiveWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
            )}
          >
            <code>{highlighted}</code>
          </pre>
        </div>
        {isHighlightSkipped && (
          <div className="px-3.5 pb-1 text-[10.5px] text-[var(--color-text-tertiary)]">
            Syntax highlighting disabled for large files.
          </div>
        )}
        {!effectiveWrap && isTruncatedGutter && (
          <div className="px-3.5 pb-3 text-[10.5px] text-[var(--color-text-tertiary)]">
            Line numbers shown for the first {MAX_GUTTER_LINES.toLocaleString()} of {lineCount.toLocaleString()} lines.
          </div>
        )}
      </div>
    </div>
  );
};
