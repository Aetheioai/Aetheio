import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { describeDocxRenderError } from '../../services/workspace/previewErrors';

export const DocxDocumentPreview: React.FC<{ bytes: Uint8Array }> = ({ bytes }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [isReady, setIsReady] = useState(false);
  const [pageCount, setPageCount] = useState(0);
  const [naturalPageWidth, setNaturalPageWidth] = useState(0);
  const [fitScale, setFitScale] = useState(1);
  const [manualZoom, setManualZoom] = useState<number | null>(null);

  const updateFitScale = useCallback(() => {
    const container = containerRef.current;
    if (!container || naturalPageWidth <= 0) return;
    const available = Math.max(240, container.clientWidth - 32);
    const next = Math.min(1.2, Math.max(0.35, available / naturalPageWidth));
    setFitScale(Number(next.toFixed(3)));
  }, [naturalPageWidth]);

  useEffect(() => {
    updateFitScale();
  }, [updateFitScale]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(() => updateFitScale());
    ro.observe(container);
    return () => ro.disconnect();
  }, [updateFitScale]);

  useEffect(() => {
    let cancelled = false;
    const host = hostRef.current;
    if (!host) return;

    host.innerHTML = '';
    setError(null);
    setIsReady(false);
    setPageCount(0);
    setNaturalPageWidth(0);
    setManualZoom(null);

    (async () => {
      const { renderAsync } = await import('docx-preview');
      if (cancelled) return;
      const blob = new Blob([bytes], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
      // Render into a detached node first so rapid file switches cannot leak
      // pages from an earlier document into the live host.
      const renderHost = document.createElement('div');
      await renderAsync(blob, renderHost, undefined, {
        className: 'docx',
        inWrapper: true,
        hideWrapperOnPrint: false,
        ignoreWidth: false,
        ignoreHeight: false,
        ignoreFonts: false,
        breakPages: true,
        debug: false,
        experimental: true,
        trimXmlDeclaration: true,
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        renderEndnotes: true,
        ignoreLastRenderedPageBreak: true,
        useBase64URL: true,
        renderChanges: false,
        renderComments: false,
        renderAltChunks: false,
      });
      if (cancelled) return;
      host.innerHTML = '';
      host.appendChild(renderHost);

      const sections = Array.from(host.querySelectorAll<HTMLElement>('section.docx'));
      setPageCount(sections.length);
      const firstWidth = sections[0]?.offsetWidth || 816;
      setNaturalPageWidth(firstWidth);
      setIsReady(true);
    })().catch((err: unknown) => {
      if (cancelled) return;
      console.error('[DocxDocumentPreview] failed to render:', err);
      setError(describeDocxRenderError(err));
    });

    return () => {
      cancelled = true;
      host.innerHTML = '';
    };
  }, [bytes]);

  const effectiveZoom = manualZoom ?? fitScale;

  return (
    <div ref={containerRef} className="relative min-h-full px-3 py-5 sm:px-6">
      {!isReady && !error && (
        <div className="flex items-center justify-center py-16">
          <div className="h-5 w-5 animate-spin rounded-full border-2 border-[var(--color-text-tertiary)] border-t-transparent" />
        </div>
      )}
      {error && (
        <div className="mx-auto mt-8 max-w-md rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-3 text-center">
          <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">Preview unavailable</p>
          <p className="mt-1 text-[11.5px] leading-snug text-[var(--color-text-secondary)]">{error}</p>
        </div>
      )}
      <div
        ref={hostRef}
        style={effectiveZoom !== 1 ? ({ zoom: effectiveZoom } as React.CSSProperties) : undefined}
        className={
          'docx-preview-host mx-auto overflow-x-auto pb-12 ' +
          '[&_.docx-wrapper]:!bg-transparent [&_.docx-wrapper]:!p-0 [&_.docx-wrapper]:!items-center ' +
          '[&_.docx-wrapper>section.docx]:!mb-5 [&_.docx-wrapper>section.docx]:!shadow-md ' +
          '[&_.docx-wrapper>section.docx]:!ring-1 [&_.docx-wrapper>section.docx]:!ring-black/5 ' +
          '[&_math]:text-[1.04em]'
        }
      />
      {isReady && !error && (
        <div className="sticky bottom-4 z-30 mx-auto flex w-fit items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)]/90 px-2 py-1 text-[11px] text-[var(--color-text-secondary)] shadow-lg backdrop-blur-md">
          <button
            type="button"
            onClick={() => setManualZoom(Math.max(0.4, +(effectiveZoom - 0.1).toFixed(2)))}
            aria-label="Zoom out"
            className="flex h-6 w-6 items-center justify-center rounded-full hover:bg-[var(--color-bg-hover)] cursor-pointer"
          >
            <Minus size={12} />
          </button>
          <button
            type="button"
            onClick={() => setManualZoom(null)}
            title={manualZoom === null ? 'Fitted to width (click for 100%)' : 'Reset to fit width'}
            className="min-w-[46px] text-center font-mono text-[11px] hover:text-[var(--color-text-primary)] cursor-pointer"
          >
            {manualZoom === null ? `Fit` : `${Math.round(effectiveZoom * 100)}%`}
          </button>
          <button
            type="button"
            onClick={() => setManualZoom(Math.min(2.0, +(effectiveZoom + 0.1).toFixed(2)))}
            aria-label="Zoom in"
            className="flex h-6 w-6 items-center justify-center rounded-full hover:bg-[var(--color-bg-hover)] cursor-pointer"
          >
            <Plus size={12} />
          </button>
          {pageCount > 0 && (
            <span className="ml-1 border-l border-[var(--color-border-subtle)] pl-2 pr-1 text-[11px] text-[var(--color-text-tertiary)]">
              {pageCount}p
            </span>
          )}
        </div>
      )}
    </div>
  );
};
