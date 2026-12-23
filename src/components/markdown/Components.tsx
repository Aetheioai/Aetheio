/**
 * The element renderers react-markdown uses for chat output: paragraphs and
 * lists with inline citations, table cells, details/summary, safe links and
 * images, task-list checkboxes, and the callout blockquote.
 */
import React from 'react';
import { ChevronDown, ExternalLink, Image as ImageIcon, Check, BookOpen } from 'lucide-react';
import { MathCode } from '../LazyMath';
import { DataTable } from '../DataTable';
import { ErrorBoundary } from '../ErrorBoundary';
import { CodeBlockRenderer } from './FenceRenderer';
import { withoutNode } from './props';
import { CalloutAlertRenderer } from './alerts';
import { RenderContext } from '../RenderContext';
import { ArtifactCard } from '../message/ArtifactCard';
import { ChatImage, ImageCluster, clusterFromChildren } from './ChatImage';
import { workspaceDirectivePath } from '../../services/workspace/workspaceDirectives';

const NON_CITATION_PREFIXES = /^(?:Windows|Server|Ubuntu|Office|Version|Model|Release|Build|Python|Studio|Debian|Fedora|iOS|Android|SQL|GPT|Claude|Llama|Gemini)\b/i;

/** Matches `[Author YYYY]` and `[+N MORE]` inline citations. */
const CITATION_RE = /\[([A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F\s\.\-&']*\s+(?:19|20)\d{2}[a-z]?|\+\d+\s+MORE)\]/g;
const FIGURE_CAPTION_RE = /^figure\s+\d+/i;
const WORKSPACE_SCHEME_RE = /^workspace:(?:\/\/)?/i;
const WORKSPACE_COLON_RE = /^workspace:/i;
const HTTP_URL_RE = /^https?:\/\//i;

function renderChildrenWithCitations(children: React.ReactNode): React.ReactNode {
  try {
    return React.Children.map(children, (child) => {
      if (typeof child === 'string') {
        if (!child.includes('[')) return child;

        // A shared /g regex carries its own cursor between scans.
        CITATION_RE.lastIndex = 0;

        const parts: React.ReactNode[] = [];
        let lastIndex = 0;
        let match: RegExpExecArray | null;

        while ((match = CITATION_RE.exec(child)) !== null) {
          if (match.index > lastIndex) {
            parts.push(child.slice(lastIndex, match.index));
          }

          const rawMatch = match[0];
          const innerText = match[1];

          if (NON_CITATION_PREFIXES.test(innerText)) {
            parts.push(rawMatch);
            lastIndex = match.index + rawMatch.length;
            continue;
          }

          parts.push(
            <span
              key={`cite-${match.index}`}
              className="inline-flex items-center gap-1 mx-0.5 px-1.5 py-0.5 rounded text-[0.82em] font-medium bg-[var(--color-brand-primary)]/8 text-[var(--color-brand-primary)] hover:bg-[var(--color-brand-primary)]/14 transition-colors cursor-default select-none shrink-0 align-baseline"
              title={`Academic Citation: ${innerText}`}
            >
              <BookOpen size={10} className="opacity-70 shrink-0" />
              <span className="tracking-tight">{innerText}</span>
            </span>
          );

          lastIndex = match.index + rawMatch.length;
        }

        if (lastIndex < child.length) {
          parts.push(child.slice(lastIndex));
        }

        return parts;
      }

      if (React.isValidElement(child)) {
        const childProps = child.props as any;
        if (childProps?.children) {
          return React.cloneElement(child as React.ReactElement<any>, {
            children: renderChildrenWithCitations(childProps.children),
          });
        }
      }

      return child;
    });
  } catch (err) {
    console.warn('[MarkdownComponents] Citation rendering error:', err);
    return children;
  }
}

const ParagraphRenderer = ({ children, ...props }: any) => {
  // Images written together on one line are a gallery, not a stack of figures.
  const cluster = clusterFromChildren(children);
  if (cluster) return <ImageCluster images={cluster} />;

  // react-markdown always hands `<p>` an array of children, so a caption is a
  // single string child, not the array itself.
  const onlyChild = React.Children.count(children) === 1 ? React.Children.toArray(children)[0] : null;
  const isFigureCaption =
    typeof onlyChild === 'string' && FIGURE_CAPTION_RE.test(onlyChild.trim());
  if (isFigureCaption) {
    return (
      <p className="text-[11px] font-semibold text-[var(--color-text-tertiary)] my-1.5 italic" {...withoutNode(props)}>
        {children}
      </p>
    );
  }
  return <p className="mb-2.5 last:mb-0 leading-[1.68] text-[var(--color-text-primary)]" {...withoutNode(props)}>{renderChildrenWithCitations(children)}</p>;
};

const ListItemRenderer = ({ children, className, ...props }: any) => {
  const isTaskList = className?.includes('task-list-item');

  return (
    <li className={`leading-[1.65] text-[var(--color-text-primary)] [&>p]:mb-1 [&>p:last-child]:mb-0 [&>ul]:mt-1 [&>ul]:mb-0 [&>ol]:mt-1 [&>ol]:mb-0 ${isTaskList ? 'list-none flex items-start gap-2' : ''}`} {...withoutNode(props)}>
      {renderChildrenWithCitations(children)}
    </li>
  );
};

const TableCellRenderer = ({ children, style, align, ...props }: any) => {
  const alignClass = align === 'center' ? 'text-center' : align === 'right' ? 'text-right' : 'text-left';

  return (
    <td
      className={`px-3.5 py-2.5 text-[14px] align-top text-[var(--color-text-primary)] ${alignClass}`}
      style={style}
      align={align || undefined}
      {...withoutNode(props)}
    >
      {renderChildrenWithCitations(children)}
    </td>
  );
};

const TableHeaderRenderer = ({ children, style, align, ...props }: any) => {
  const alignClass = align === 'center' ? 'text-center' : align === 'right' ? 'text-right' : 'text-left';

  return (
    <th
      className={`px-3.5 py-2 font-semibold text-[12px] text-[var(--color-text-secondary)] ${alignClass}`}
      style={style}
      align={align || undefined}
      {...withoutNode(props)}
    >
      {children}
    </th>
  );
};

const DetailsRenderer = ({ children, ...props }: any) => {
  return (
    <details
      className="group/details my-2.5 rounded-xl bg-[var(--color-bg-secondary)]/40 overflow-hidden transition-all [&[open]]:bg-[var(--color-bg-secondary)]/65"
      {...withoutNode(props)}
    >
      {children}
    </details>
  );
};

const SummaryRenderer = ({ children, ...props }: any) => {
  return (
    <summary
      className="flex items-center justify-between gap-2 px-3.5 py-2 font-medium text-xs sm:text-sm text-[var(--color-text-primary)] cursor-pointer select-none hover:bg-[var(--color-bg-hover)] transition-colors list-none [&::-webkit-details-marker]:hidden"
      {...withoutNode(props)}
    >
      <div className="flex items-center gap-2">
        <ChevronDown size={14} className="text-[var(--color-text-tertiary)] transition-transform duration-200 group-open/details:rotate-180 shrink-0" />
        <span>{children}</span>
      </div>
    </summary>
  );
};

const ALLOWED_LINK_PROTOCOLS = /^(https?|mailto|tel):/i;

const isSafeLinkHref = (href?: string): boolean => {
  if (!href || typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (WORKSPACE_SCHEME_RE.test(trimmed)) return true;
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
  return ALLOWED_LINK_PROTOCOLS.test(trimmed);
};

const SafeLinkRenderer = ({ href, children, ...props }: any) => {
  const { workspaceSessionId } = React.useContext(RenderContext);
  const workspacePath = workspaceDirectivePath(href);
  if (workspacePath) {
    const label = typeof children === 'string' ? children.trim() : undefined;
    if (workspaceSessionId) {
      return (
        <ArtifactCard
          sessionId={workspaceSessionId}
          path={workspacePath}
          label={label}
        />
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] px-2.5 py-1.5 text-[11px] text-[var(--color-text-tertiary)]">
        <ImageIcon size={12} />
        <span>{label || workspacePath}</span>
        <span className="text-[10px] opacity-70">Open the Files panel to view it.</span>
      </span>
    );
  }

  // A `workspace:` target that did not yield a valid path must not become a
  // live dead link. Show its text instead of an anchor.
  if (WORKSPACE_COLON_RE.test(String(href ?? '').trim())) {
    return <span {...withoutNode(props)}>{children}</span>;
  }

  // A rejected scheme renders as its text: an `href="#"` would look live and
  // jump the reader to the top of the chat.
  if (!isSafeLinkHref(href)) {
    return <span {...withoutNode(props)}>{children}</span>;
  }

  const safeHref = href.trim();
  const isExternal = HTTP_URL_RE.test(safeHref);

  return (
    <a
      className="inline text-[var(--color-brand-primary)] font-medium underline decoration-[var(--color-brand-primary)]/30 underline-offset-[3px] hover:decoration-[var(--color-brand-primary)] transition-colors cursor-pointer break-words"
      href={safeHref}
      {...(isExternal && { target: '_blank', rel: 'noopener noreferrer' })}
      {...withoutNode(props)}
    >
      <span>{children}</span>
      {isExternal && <ExternalLink size={11} className="inline-block align-baseline opacity-60 ml-0.5 shrink-0" />}
    </a>
  );
};

const CheckboxRenderer = ({ checked, disabled: _disabled }: any) => {
  return (
    <span
      role="checkbox"
      aria-checked={Boolean(checked)}
      aria-disabled="true"
      aria-label={checked ? 'Done' : 'Not done'}
      className={`inline-flex items-center justify-center w-4 h-4 rounded mt-1 shrink-0 ${
        checked
          ? 'bg-[var(--color-brand-primary)]/14 text-[var(--color-brand-primary)]'
          : 'bg-[var(--color-bg-secondary)]'
      }`}
    >
      {checked ? <Check size={11} className="stroke-[2.75]" /> : null}
    </span>
  );
};

export const MARKDOWN_COMPONENTS = {
  p: ParagraphRenderer,
  h1: (props: any) => (
    <h1
      data-md-heading="true"
      className="text-[1.5rem] sm:text-[1.6rem] mb-2.5 mt-6 leading-[1.15] tracking-[-0.02em] text-[var(--color-text-primary)] font-display first:mt-0 scroll-mt-28"
      {...withoutNode(props)}
    />
  ),
  h2: (props: any) => (
    <h2
      data-md-heading="true"
      className="text-[1.25rem] sm:text-[1.3rem] mb-1.5 mt-4 leading-[1.2] tracking-[-0.015em] text-[var(--color-text-primary)] font-display first:mt-0 scroll-mt-28"
      {...withoutNode(props)}
    />
  ),
  h3: (props: any) => (
    <h3
      data-md-heading="true"
      className="text-[1.1rem] sm:text-[1.15rem] mb-1 mt-3.5 leading-snug tracking-[-0.01em] text-[var(--color-text-primary)] font-display first:mt-0 scroll-mt-28"
      {...withoutNode(props)}
    />
  ),
  h4: (props: any) => (
    <h4
      data-md-heading="true"
      className="text-[1rem] font-medium mb-1 mt-3 leading-snug text-[var(--color-text-primary)] first:mt-0 scroll-mt-28"
      {...withoutNode(props)}
    />
  ),
  h5: (props: any) => (
    <h5
      data-md-heading="true"
      className="text-[0.9rem] font-medium mb-1 mt-3 leading-snug text-[var(--color-text-secondary)] first:mt-0 scroll-mt-28"
      {...withoutNode(props)}
    />
  ),
  h6: (props: any) => (
    <h6
      data-md-heading="true"
      className="text-[0.85rem] font-medium mb-0.5 mt-2 leading-snug text-[var(--color-text-tertiary)] first:mt-0 scroll-mt-28"
      {...withoutNode(props)}
    />
  ),
  ul: ({ className, ...props }: any) => {
    const isTaskList = className?.includes('contains-task-list');
    return (
      <ul
        className={`${isTaskList ? 'list-none pl-1' : 'list-disc pl-5 sm:pl-6'} mt-2 mb-3 space-y-1`}
        {...withoutNode(props)}
      />
    );
  },
  ol: (props: any) => <ol className="list-decimal pl-5 sm:pl-6 mt-2 mb-3 space-y-1" {...withoutNode(props)} />,
  li: ListItemRenderer,
  a: SafeLinkRenderer,
  code: MathCode,
  pre: CodeBlockRenderer,
  blockquote: CalloutAlertRenderer,
  table: ({ children }: any) => (
    <ErrorBoundary
      name="DataTable"
      fallback={
        <div className="my-3 overflow-x-auto">
          <table className="w-full text-sm">{children}</table>
        </div>
      }
    >
      <DataTable>{children}</DataTable>
    </ErrorBoundary>
  ),
  th: TableHeaderRenderer,
  td: TableCellRenderer,
  hr: (props: any) => <hr className="my-3.5 border-0 border-t border-[var(--color-border-subtle)]" {...withoutNode(props)} />,
  details: DetailsRenderer,
  summary: SummaryRenderer,
  section: ({ className, ...props }: any) => {
    const isFootnotes = typeof className === 'string' && className.includes('footnotes');
    if (!isFootnotes) {
      return <section className={className} {...withoutNode(props)} />;
    }
    return (
      <section
        className="mt-6 border-t border-[var(--color-border-subtle)] pt-3 text-[13px] leading-relaxed text-[var(--color-text-secondary)] [&_ol]:mt-2 [&_ol]:pl-5 [&_li]:mb-1"
        {...withoutNode(props)}
      />
    );
  },
  kbd: (props: any) => <kbd className="px-1.5 py-0.5 text-[11.5px] font-mono font-medium text-[var(--color-text-primary)] bg-[var(--color-bg-secondary)] rounded" {...withoutNode(props)} />,
  mark: (props: any) => <mark className="bg-[var(--color-brand-primary)]/10 text-[var(--color-text-primary)] px-0.5 rounded-[3px] [box-decoration-break:clone]" {...withoutNode(props)} />,
  del: (props: any) => <del className="line-through opacity-70" {...withoutNode(props)} />,
  s: (props: any) => <s className="line-through opacity-70" {...withoutNode(props)} />,
  sub: (props: any) => <sub className="text-[0.75em] leading-none align-sub font-normal" {...withoutNode(props)} />,
  sup: (props: any) => <sup className="text-[0.75em] leading-none align-super font-normal" {...withoutNode(props)} />,
  img: ChatImage,
  input: ({ type, ...props }: any) => {
    if (type === 'checkbox') {
      return <CheckboxRenderer {...withoutNode(props)} />;
    }
    return <input type={type} {...withoutNode(props)} />;
  },
} as any;
