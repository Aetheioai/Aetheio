import React, { useEffect, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { describePdfLoadError } from '../../services/workspace/previewErrors';
import { resolvePdfWorkerSrc } from '../../utils/pdfWorker';

const MAX_PREVIEW_PAGES = 200;
const MAX_CANVAS_PIXELS = 24_000_000;

export const PdfDocumentPreview: React.FC<{ bytes: Uint8Array }> = ({ bytes }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [shownPages, setShownPages] = useState(0);
  const [renderedPages, setRenderedPages] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [layoutNonce, setLayoutNonce] = useState(0);
  const [pdfDoc, setPdfDoc] = useState<any>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver !== 'function') return;
    let lastWidth = host.clientWidth;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      const nextWidth = host.clientWidth;
      if (Math.abs(nextWidth - lastWidth) < 24) return;
      lastWidth = nextWidth;
      clearTimeout(timer);
      timer = setTimeout(() => setLayoutNonce((n) => n + 1), 160);
    });
    observer.observe(host);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let doc: any = null;

    setPdfDoc(null);
    setError(null);
    setPageCount(0);
    setShownPages(0);
    setRenderedPages(0);

    (async () => {
      const pdfjs: any = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = await resolvePdfWorkerSrc();

      // pdf.js may transfer the buffer to its worker; hand it a private copy.
      doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
      if (cancelled) {
        try {
          doc?.destroy();
        } catch {
          // Ignore teardown races.
        }
        return;
      }

      const totalPages = Number(doc.numPages) || 0;
      if (totalPages === 0) throw new Error('This PDF has no pages.');
      const limit = Math.min(totalPages, MAX_PREVIEW_PAGES);
      setPageCount(totalPages);
      setShownPages(limit);
      setPdfDoc(doc);
    })().catch((caught) => {
      if (cancelled) return;
      console.error('[PdfDocumentPreview] failed to render:', caught);
      setError(describePdfLoadError(caught));
    });

    return () => {
      cancelled = true;
      setPdfDoc(null);
      try {
        doc?.destroy();
      } catch {
        // Ignore teardown races.
      }
    };
  }, [bytes]);

  useEffect(() => {
    let cancelled = false;
    let observer: IntersectionObserver | null = null;
    const host = hostRef.current;
    if (!host || !pdfDoc) return;

    host.innerHTML = '';
    setRenderedPages(0);

    const totalPages = Number(pdfDoc.numPages) || 0;
    const limit = Math.min(totalPages, MAX_PREVIEW_PAGES);
    if (limit === 0) return;

    const renderPage = async (pageNumber: number, slot: HTMLDivElement) => {
      if (cancelled || slot.dataset.state === 'done' || slot.dataset.state === 'rendering') return;
      slot.dataset.state = 'rendering';
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;

        const base = page.getViewport({ scale: 1 });
        const available = Math.max(320, Math.min((host.clientWidth || 960) - 40, 1020));
        const fitScale = Math.min(2.2, Math.max(0.4, available / base.width));
        const scale = fitScale * zoom;
        const cssWidth = Math.max(1, Math.floor(base.width * scale));
        const cssHeight = Math.max(1, Math.floor(base.height * scale));

        // Supersample at least 2x (up to 3x on high-DPI displays) so text stays razor-sharp.
        let ratio = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3);
        const pixels = cssWidth * ratio * cssHeight * ratio;
        if (pixels > MAX_CANVAS_PIXELS) {
          ratio = Math.max(1, Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)));
        }

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(cssWidth * ratio));
        canvas.height = Math.max(1, Math.round(cssHeight * ratio));
        canvas.style.width = `${cssWidth}px`;
        canvas.style.height = `${cssHeight}px`;
        canvas.className = 'block mx-auto bg-white shadow-md ring-1 ring-black/5';

        const context = canvas.getContext('2d');
        if (!context) throw new Error('Could not create a PDF canvas context.');

        await page.render({
          canvasContext: context,
          viewport: page.getViewport({ scale }),
          transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
        }).promise;
        if (cancelled) return;

        slot.dataset.state = 'done';
        slot.style.minHeight = '0px';
        slot.replaceChildren(canvas);
        page.cleanup();
        setRenderedPages((count) => count + 1);
      } catch {
        if (cancelled) return;
        slot.dataset.state = 'error';
      }
    };

    for (let pageNumber = 1; pageNumber <= limit; pageNumber += 1) {
      const slot = document.createElement('div');
      slot.dataset.page = String(pageNumber);
      slot.dataset.state = 'pending';
      slot.setAttribute('aria-label', `Page ${pageNumber} of ${totalPages}`);
      slot.className = 'pdf-page mx-auto mb-5 flex min-h-[420px] items-center justify-center';
      host.appendChild(slot);
    }

    const slots = Array.from(host.querySelectorAll<HTMLDivElement>('[data-page]'));
    if (slots.length === 0) return;

    if (typeof IntersectionObserver !== 'function') {
      (async () => {
        for (const slot of slots) {
          if (cancelled) break;
          await renderPage(Number(slot.dataset.page), slot);
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const slot = entry.target as HTMLDivElement;
          observer?.unobserve(slot);
          void renderPage(Number(slot.dataset.page), slot);
        }
      },
      { rootMargin: '800px 0px' }
    );
    for (const slot of slots) observer.observe(slot);
    observer.unobserve(slots[0]);
    void renderPage(1, slots[0]);

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [pdfDoc, zoom, layoutNonce]);

  return (
    <div className="relative min-h-full px-4 py-5 sm:px-8">
      {!error && shownPages === 0 && (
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
      <div ref={hostRef} className="overflow-x-auto pb-12" />
      {!error && pageCount > 0 && renderedPages > 0 && (
        <div className="sticky bottom-4 z-30 mx-auto flex w-fit items-center gap-1 rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)]/90 px-2 py-1 text-[11px] text-[var(--color-text-secondary)] shadow-lg backdrop-blur-md">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}
            aria-label="Zoom out"
            className="flex h-6 w-6 items-center justify-center rounded-full hover:bg-[var(--color-bg-hover)] cursor-pointer"
          >
            <Minus size={12} />
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            title="Reset zoom"
            className="min-w-[42px] text-center font-mono text-[11px] hover:text-[var(--color-text-primary)] cursor-pointer"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(2.2, +(z + 0.15).toFixed(2)))}
            aria-label="Zoom in"
            className="flex h-6 w-6 items-center justify-center rounded-full hover:bg-[var(--color-bg-hover)] cursor-pointer"
          >
            <Plus size={12} />
          </button>
          {pageCount > 1 && (
            <span className="ml-1 border-l border-[var(--color-border-subtle)] pl-2 pr-1 text-[11px] text-[var(--color-text-tertiary)]">
              {pageCount}p
            </span>
          )}
        </div>
      )}
    </div>
  );
};
