import React, { useMemo } from 'react';
import { ListOrdered } from 'lucide-react';
import { InlineMarkdown } from './MarkdownRenderers';

interface StepItem {
  title: string | null;
  body: string;
}

const CRLF_RE = /\r\n/g;
const TITLE_LINE_RE = /^\s*title\s*:\s*(.+)$/i;
const TRAILING_WS_RE = /\s+$/;
const BULLET_RE = /^\s{0,3}(?:[-*+]|\d{1,2}[.)])\s+/;
const TITLE_RE = /^\s*(?:[-*+]|\d{1,2}[.)])\s+\*\*(.+?)\*\*\s*[:—–-]?\s*(.*)$/;
const COLON_TITLE_RE = /^\s*(?:[-*+]|\d{1,2}[.)])\s+([^:]{1,80}):\s+(.*)$/;
const TRAILING_SEPARATOR_RE = /\s*[:—–-]\s*$/;

const cleanTitle = (title: string): string => title.replace(TRAILING_SEPARATOR_RE, '').trim();

function parseSteps(code: string): { title: string | null; steps: StepItem[] } | null {
  if (!code || !code.trim()) return null;

  const lines = code.replace(CRLF_RE, '\n').split('\n');
  let title: string | null = null;

  const titleMatch = TITLE_LINE_RE.exec(lines[0]);
  if (titleMatch) {
    title = titleMatch[1].trim();
    lines.shift();
  }

  const steps: StepItem[] = [];
  let current: StepItem | null = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(TRAILING_WS_RE, '');
    if (!line.trim()) continue;

    const isBullet = BULLET_RE.test(line);
    if (isBullet) {
      const content = line.replace(BULLET_RE, '');
      const boldMatch = TITLE_RE.exec(line);
      if (boldMatch) {
        const stepTitle = cleanTitle(boldMatch[1]);
        if (stepTitle) {
          current = { title: stepTitle, body: boldMatch[2].trim() };
          steps.push(current);
          continue;
        }
      }
      const colonMatch = COLON_TITLE_RE.exec(line);
      if (colonMatch) {
        const stepTitle = cleanTitle(colonMatch[1]);
        if (stepTitle) {
          current = { title: stepTitle, body: colonMatch[2].trim() };
          steps.push(current);
          continue;
        }
      }
      current = { title: null, body: content.trim() };
      steps.push(current);
      continue;
    }

    if (current) {
      current.body = current.body ? `${current.body}\n${line.trim()}` : line.trim();
    } else if (!title) {
      title = line.trim();
    }
  }

  const cleaned = steps.filter((s) => s.title || s.body);
  if (cleaned.length === 0) return null;
  return { title, steps: cleaned };
}

export const StepsRenderer: React.FC<{ code: string; title?: string | null }> = ({ code, title: titleAttr }) => {
  const parsed = useMemo(() => {
    const next = parseSteps(code);
    // `title="..."` on the fence seeds the card when the body has no title: line.
    if (next && !next.title && titleAttr) return { ...next, title: titleAttr };
    return next;
  }, [code, titleAttr]);

  // Malformed or still-streaming fence: fall back to a plain code block.
  if (!parsed) {
    return (
      <pre className="my-3 overflow-x-auto rounded-xl bg-[var(--color-bg-secondary)]/60 p-3.5 text-[14px] leading-relaxed text-[var(--color-text-primary)]">
        <code>{code}</code>
      </pre>
    );
  }

  return (
    <div className="my-4 rounded-2xl bg-[var(--color-bg-secondary)]/35 overflow-hidden">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-1 bg-[var(--color-bg-secondary)]/45">
        <ListOrdered size={14} className="text-[var(--color-brand-primary)]" />
        <span className="text-[11px] font-semibold text-[var(--color-text-secondary)]">
          {parsed.title || 'Steps'}
        </span>
        <span className="text-[10px] font-medium text-[var(--color-text-tertiary)]">
          · {parsed.steps.length} step{parsed.steps.length === 1 ? '' : 's'}
        </span>
      </div>

      <ol className="relative m-0 p-0 list-none">
        {parsed.steps.map((step, index) => (
          <li key={index} className="relative flex gap-3 px-4 py-3 last:pb-4">
            <div className="relative flex flex-col items-center shrink-0">
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--color-brand-primary)]/10 text-[11px] font-bold text-[var(--color-brand-primary)] ring-1 ring-[var(--color-brand-primary)]/25">
                {index + 1}
              </span>
              {index < parsed.steps.length - 1 && (
                <span className="absolute top-7 bottom-[-12px] w-px bg-[var(--color-border-subtle)]" />
              )}
            </div>

            <div className="min-w-0 flex-1 pt-0.5">
              {step.title && (
                <div className="text-[14.5px] font-semibold leading-snug text-[var(--color-text-primary)]">
                  {step.title}
                </div>
              )}
              {step.body && (
                <div className="text-[14px] leading-relaxed text-[var(--color-text-secondary)] [&>p]:mb-1.5 [&>p:last-child]:mb-0 [&>ul]:my-1.5 [&>ol]:my-1.5 [&>pre]:my-2">
                  <InlineMarkdown content={step.body} />
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
};
