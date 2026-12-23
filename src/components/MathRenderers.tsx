import React, { memo, useContext, useMemo, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import katex from 'katex';
// Registers \ce, \pu, \tripledash globally on the katex module → chemistry support.
import 'katex/contrib/mhchem';
import 'katex/dist/katex.min.css';
import { Copy, Check, X } from 'lucide-react';
import { KATEX_MACROS, sanitizeTex } from '../services/document/latexShared';
import { copyText } from '../utils/clipboard';
import { RenderContext } from './RenderContext';

interface RenderResult {
  html: string;
  hasError: boolean;
}

const katexBaseOptions = {
  output: 'html' as const,
  strict: false,
  // Intentionally NOT `trust: true`: renders LLM-generated content and `\href` could inject `javascript:` URLs.
  trust: false,
  throwOnError: false,
  errorColor: '#e11d48',
  macros: KATEX_MACROS,
};
const katexInlineOptions = { ...katexBaseOptions, displayMode: false };
const katexDisplayOptions = { ...katexBaseOptions, displayMode: true };

function renderMath(tex: string, displayMode: boolean): RenderResult {
  const cleaned = sanitizeTex(tex);
  if (!cleaned) return { html: '', hasError: false };
  try {
    const html = katex.renderToString(cleaned, displayMode ? katexDisplayOptions : katexInlineOptions);
    return { html, hasError: html.includes('katex-error') };
  } catch (_) {
    return { html: '', hasError: true };
  }
}

const EquationFullScreenModal = memo(function EquationFullScreenModal({
  tex,
  onClose,
}: {
  tex: string;
  onClose: () => void;
}) {
  const { html, hasError } = useMemo(() => renderMath(tex, true), [tex]);
  const [copied, setCopied] = useState(false);

  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handleCopy = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    copyText(tex).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  }, [tex]);

  return (
    <motion.div
      key="math-zoom"
      className="math-zoom-overlay"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      onClick={onClose}
    >
      <div className="math-zoom-wrapper" onClick={(e) => e.stopPropagation()}>
        <div className="math-zoom-actions">
          <button
            type="button"
            className={`math-action-btn ${copied ? 'copied' : ''}`}
            onClick={handleCopy}
            title="Copy LaTeX source"
            aria-label="Copy LaTeX source"
          >
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
          <button
            type="button"
            className="math-zoom-close-btn"
            onClick={onClose}
            aria-label="Close full screen equation"
            title="Close (Esc)"
          >
            <X size={17} />
          </button>
        </div>

        <motion.div
          className="math-zoom-card"
          initial={{ scale: 0.92, y: 12 }}
          animate={{ scale: 1, y: 0 }}
          exit={{ scale: 0.96, opacity: 0 }}
          transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
        >
          {hasError ? (
            <div className="math-error-chip">{tex}</div>
          ) : (
            <div className="math-zoom-math" dangerouslySetInnerHTML={{ __html: html }} />
          )}
        </motion.div>
      </div>
    </motion.div>
  );
});

export const InlineMath = memo(function InlineMath({ tex }: { tex: string }) {
  const { isStreaming } = useContext(RenderContext);
  const { html, hasError } = useMemo(() => renderMath(tex, false), [tex]);
  const [zoomed, setZoomed] = useState(false);

  const closeZoom = useCallback(() => setZoomed(false), []);
  const openZoom = useCallback(() => setZoomed(true), []);

  if (!tex) return null;

  return (
    <>
      <span
        className="math-inline"
        title="Click to view in full screen"
        onClick={openZoom}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openZoom();
          }
        }}
        role="button"
        tabIndex={0}
        aria-label="Click to view in full screen"
      >
        {hasError ? (
          isStreaming ? (
            <span className="font-mono text-[0.88em] text-[var(--color-text-tertiary)]">{tex}</span>
          ) : (
            <code className="math-inline-error">{tex}</code>
          )
        ) : (
          <span dangerouslySetInnerHTML={{ __html: html }} />
        )}
      </span>

      {zoomed &&
        createPortal(
          <AnimatePresence>
            <EquationFullScreenModal tex={tex} onClose={closeZoom} />
          </AnimatePresence>,
          document.body
        )}
    </>
  );
});

export const BlockMath = memo(function BlockMath({ tex }: { tex: string }) {
  const { isStreaming } = useContext(RenderContext);
  const { html, hasError } = useMemo(() => renderMath(tex, true), [tex]);
  const [zoomed, setZoomed] = useState(false);
  const [copied, setCopied] = useState(false);

  const closeZoom = useCallback(() => setZoomed(false), []);
  const openZoom = useCallback(() => setZoomed(true), []);
  const handleCopy = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      copyText(tex).then((ok) => {
        if (!ok) return;
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      });
    },
    [tex]
  );

  if (!tex) return null;

  return (
    <>
      <div
        className="math-block group/math"
        title="Click to view equation in full screen"
        onClick={openZoom}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openZoom();
          }
        }}
        role="button"
        tabIndex={0}
        aria-label="Click to view equation in full screen"
      >
        {hasError ? (
          isStreaming ? (
            <div className="font-mono text-[13px] text-[var(--color-text-tertiary)]">{tex}</div>
          ) : (
            <div className="math-error-chip">{tex}</div>
          )
        ) : (
          <div className="math-block-inner" dangerouslySetInnerHTML={{ __html: html }} />
        )}

        <button
          type="button"
          onClick={handleCopy}
          title={copied ? 'Copied LaTeX' : 'Copy LaTeX'}
          aria-label="Copy LaTeX"
          className="absolute right-1.5 top-1.5 flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-[var(--color-text-tertiary)] opacity-0 transition-opacity duration-150 hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] group-hover/math:opacity-100 focus-visible:opacity-100 cursor-pointer"
        >
          {copied ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
        </button>
      </div>

      {zoomed &&
        createPortal(
          <AnimatePresence>
            <EquationFullScreenModal tex={tex} onClose={closeZoom} />
          </AnimatePresence>,
          document.body
        )}
    </>
  );
});

/** Intercepts remark-math `math-inline` code nodes; display math goes through CodeBlockRenderer. */
export const MathCode: React.FC<any> = ({ node: _node, className, children, ...props }) => {
  const cls = className || '';
  if (cls.includes('math-inline')) {
    return <InlineMath tex={String(children || '').trim()} />;
  }
  const match = /language-(\w+)/.exec(cls);
  const isInline = !match;
  return isInline ? (
    <code className="bg-[var(--color-bg-secondary)] px-1.5 py-0.5 rounded-md text-[0.88em] font-mono font-medium text-[var(--color-text-primary)] [overflow-wrap:anywhere]" {...props}>
      {children}
    </code>
  ) : (
    <code className="bg-transparent border-none p-0 text-[var(--color-text-main)] text-sm font-mono" {...props}>
      {children}
    </code>
  );
};


