import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight } from 'lucide-react';
import './legal.css';

export interface LegalSection {
  id: string;
  title: string;
  body: ReactNode;
}

interface LegalDocumentProps {
  kind: 'terms' | 'privacy';
  title: string;
  lede: string;
  updated: string;
  updatedISO: string;
  sections: LegalSection[];
  onBack: () => void;
  onNavigate?: (path: '/terms' | '/privacy') => void;
}

const SIBLING: Record<
  LegalDocumentProps['kind'],
  { path: '/terms' | '/privacy'; label: string; footerLabel: string }
> = {
  terms: { path: '/privacy', label: 'Privacy', footerLabel: 'Privacy policy' },
  privacy: { path: '/terms', label: 'Terms', footerLabel: 'Terms of Service' },
};

const topOf = (el: HTMLDivElement, node: HTMLElement) =>
  node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;

const scrollBehavior = (): ScrollBehavior =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'auto'
    : 'smooth';

export default function LegalDocument({
  kind,
  title,
  lede,
  updated,
  updatedISO,
  sections,
  onBack,
  onNavigate,
}: LegalDocumentProps) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const clauseRefs = useRef<Record<string, HTMLElement | null>>({});
  const frameRef = useRef<number | null>(null);
  const [progress, setProgress] = useState(0);
  const [activeId, setActiveId] = useState(sections[0]?.id ?? '');

  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;

    const scrollable = el.scrollHeight - el.clientHeight;
    setProgress(scrollable > 0 ? Math.min(1, Math.max(0, el.scrollTop / scrollable)) : 0);

    const line = el.scrollTop + 140;
    let current = sections[0]?.id ?? '';
    for (const section of sections) {
      const node = clauseRefs.current[section.id];
      if (node && topOf(el, node) <= line) current = section.id;
    }
    setActiveId(current);
  }, [sections]);

  const handleScroll = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      measure();
    });
  }, [measure]);

  useEffect(() => {
    measure();
    return () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    };
  }, [measure]);

  const jumpTo = (id: string) => {
    const node = clauseRefs.current[id];
    const el = scrollerRef.current;
    if (!node || !el) return;
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${window.location.search}#${id}`
    );
    el.scrollTo({ top: topOf(el, node) - 88, behavior: scrollBehavior() });
  };

  const jumpToTop = () => {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    scrollerRef.current?.scrollTo({ top: 0, behavior: scrollBehavior() });
  };

  // A shared link should land on its clause, not on the top of the page.
  useEffect(() => {
    const id = window.location.hash.replace(/^#/, '');
    if (!id) return;
    const node = clauseRefs.current[id];
    const el = scrollerRef.current;
    if (!node || !el) return;
    const frame = window.requestAnimationFrame(() => {
      el.scrollTo({ top: topOf(el, node) - 88, behavior: 'auto' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);

  const sibling = SIBLING[kind];

  return (
    <div ref={scrollerRef} className="legal-root" onScroll={handleScroll}>
      <div className="legal-progress" aria-hidden="true">
        <i style={{ transform: `scaleX(${progress})` }} />
      </div>

      <header className="legal-header">
        <div className="legal-header-inner">
          <button type="button" className="legal-back" onClick={onBack}>
            <ArrowLeft size={13} strokeWidth={1.75} />
            Back
          </button>
          <button type="button" className="legal-wordmark" onClick={onBack} aria-label="Aetheio home">
            Aetheio
          </button>
          {onNavigate ? (
            <button
              type="button"
              className="legal-switch"
              onClick={() => onNavigate(sibling.path)}
            >
              <span>{sibling.label}</span>
              <ArrowUpRight size={13} strokeWidth={1.75} />
            </button>
          ) : (
            <span />
          )}
        </div>
      </header>

      <main className="legal-page">
        <div className="legal-hero">
          <h1 className="legal-title">{title}</h1>
          <p className="legal-lede">{lede}</p>
          <div className="legal-meta">
            <span>
              Updated{' '}
              <b>
                <time dateTime={updatedISO}>{updated}</time>
              </b>
            </span>
            <span>Applies to aetheio.com and the app</span>
          </div>
        </div>

        <div className="legal-grid">
          <nav className="legal-index" aria-label="Contents">
            <ol>
              {sections.map((section, i) => (
                <li key={section.id}>
                  <a
                    href={`#${section.id}`}
                    className={section.id === activeId ? 'is-active' : undefined}
                    aria-current={section.id === activeId ? 'true' : undefined}
                    onClick={(event) => {
                      event.preventDefault();
                      jumpTo(section.id);
                    }}
                  >
                    <b>{String(i + 1).padStart(2, '0')}</b>
                    <span>{section.title}</span>
                  </a>
                </li>
              ))}
            </ol>
          </nav>

          <div className="legal-body">
            {sections.map((section, i) => (
              <section
                key={section.id}
                id={section.id}
                ref={(node) => {
                  clauseRefs.current[section.id] = node;
                }}
                className="legal-clause"
              >
                <span className="legal-clause-num" aria-hidden="true">
                  {i + 1}
                </span>
                <div>
                  <h2 className="legal-clause-title">{section.title}</h2>
                  <div className="legal-clause-body">{section.body}</div>
                </div>
              </section>
            ))}

            <footer className="legal-footer">
              <div className="legal-footer-brand">
                <span className="legal-footer-mark">Aetheio</span>
                <span className="legal-footer-note">&copy; 2026 Aetheio</span>
              </div>
              <div className="legal-footer-links">
                <button type="button" onClick={() => onNavigate?.(sibling.path)} disabled={!onNavigate}>
                  {sibling.footerLabel}
                </button>
                <button type="button" onClick={jumpToTop}>
                  Back to top
                </button>
              </div>
            </footer>
          </div>
        </div>
      </main>
    </div>
  );
}
