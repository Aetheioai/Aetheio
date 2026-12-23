import React, { useState, useEffect, useRef, useCallback, useMemo, useContext, memo } from 'react';
import { createPortal } from 'react-dom';
import {
  Maximize2,
  Copy,
  Check,
  ZoomIn,
  ZoomOut,
  X,
  AlertCircle,
  Download,
  Scan
} from 'lucide-react';
import { RenderContext } from './RenderContext';
import { GeneratingCard } from './ui/GeneratingCard';
import { useToast } from './ui/Toast';
import { diagramExportBackground, enhanceMermaidSvg, sanitizeMermaidSvg, svgMarkupToPng } from './mermaidSvg';
import { isDarkTheme } from '../lib/utils';
import { downloadBlob } from '../lib/download';
import { copyText } from '../utils/clipboard';

import {
  EXPORT_FONT_STACK,
  EXPORT_KATEX_CSS,
  clampScale,
  FIT_PADDING,
  MAX_FIT_SCALE,
  getCachedSvg,
  setCachedSvg,
  getMermaid,
  extractSvgMetadata,
  computeFitScaleSync,
  sanitizeMermaidCode,
} from './mermaid/diagram';

// The cache and sanitiser were exported here before the split; keep the path.
export { getCachedSvg, setCachedSvg, extractSvgMetadata, sanitizeMermaidCode } from './mermaid/diagram';

interface MermaidRendererProps {
  code: string;
}

export const MermaidRenderer: React.FC<MermaidRendererProps> = memo(({ code }) => {
  const { isStreaming } = useContext(RenderContext);
  const { showToast } = useToast();
  const [isDark, setIsDark] = useState<boolean>(isDarkTheme);

  const cleanCode = useMemo(() => {
    if (!code) return '';
    const stripped = code
      .trim()
      .replace(/^```(?:mermaid)?\s*\n?/i, '')
      .replace(/\n?\s*```$/i, '')
      .trim();
    return sanitizeMermaidCode(stripped);
  }, [code]);

  // Theme-scoped: a dark-rendered SVG must never be reused in light mode.
  const cacheKey = `${isDark ? 'dark' : 'light'}:${cleanCode}`;

  const [rendered, setRendered] = useState<{ key: string; svg: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [isFullScreen, setIsFullScreen] = useState(false);

  // Keying the SVG by cacheKey means a theme flip or a new fence can never
  // leave the previous theme's diagram on screen while the new one renders.
  const svg = rendered?.key === cacheKey ? rendered.svg : null;

  useEffect(() => {
    const syncTheme = () => setIsDark(isDarkTheme());
    window.addEventListener('theme-change', syncTheme);

    // The theme is also flipped by writing the class straight onto <html>,
    // which emits no event of its own.
    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(syncTheme)
      : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    return () => {
      window.removeEventListener('theme-change', syncTheme);
      observer?.disconnect();
    };
  }, []);

  const { dimensions, cleanedSvg } = useMemo(
    () => (svg ? extractSvgMetadata(svg) : { dimensions: { width: 800, height: 600 }, cleanedSvg: '' }),
    [svg],
  );

  const initialFit = useMemo(
    () => computeFitScaleSync(dimensions.width, dimensions.height),
    [dimensions.width, dimensions.height],
  );

  const scaleRef = useRef(initialFit);
  const touchDistanceRef = useRef<number | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** While true, a viewport resize keeps the diagram framed to the screen. */
  const autoFitRef = useRef(true);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const canvasViewportRef = useRef<HTMLDivElement>(null);
  const svgWrapperRef = useRef<HTMLDivElement>(null);
  const zoomBadgeRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (cleanCode.length < 5) return;

    const cached = getCachedSvg(cacheKey);
    if (cached) {
      setRendered({ key: cacheKey, svg: cached });
      setError(null);
      return;
    }

    // Re-render at ~1x/sec while streaming to avoid lag/flicker on incomplete syntax.
    const STREAM_DEBOUNCE_MS = 900;
    let cancelled = false;

    const timer = setTimeout(async () => {
      const id = `mermaid-${Math.random().toString(36).substring(2, 9)}`;
      const dropTempNodes = () => {
        document.getElementById('d' + id)?.remove();
        document.getElementById(id)?.remove();
      };
      try {
        const mermaid = await getMermaid();
        const { svg: rawSvg } = await mermaid.render(id, cleanCode);
        const finalSvg = sanitizeMermaidSvg(enhanceMermaidSvg(rawSvg, isDark));
        dropTempNodes();
        if (cancelled) return;
        setCachedSvg(cacheKey, finalSvg);
        setRendered({ key: cacheKey, svg: finalSvg });
        setError(null);
      } catch (err) {
        dropTempNodes();
        if (cancelled) return;
        // Mid-stream failures are incomplete syntax, not real errors: keep the
        // loader up and let the next tick try again.
        if (isStreaming) return;
        console.warn('[MermaidRenderer] Render failed:', err);
        setError(err instanceof Error ? err.message : 'Failed to render Mermaid diagram syntax.');
      }
    }, isStreaming ? STREAM_DEBOUNCE_MS : 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [cacheKey, cleanCode, isDark, isStreaming]);

  const isLoading = !svg && !error;

  const handleCopy = useCallback(async () => {
    if (!(await copyText(cleanCode))) return;
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
  }, [cleanCode]);

  // Normalizes the raw Mermaid SVG into a standalone file: explicit intrinsic
  // size, font fallbacks, inlined KaTeX styles, and an opaque background so the
  // export matches the on-screen theme instead of rendering black-on-black.
  const buildExportSvg = useCallback((rawSvg: string, w: number, h: number): string => {
    const width = Math.round(w) || 800;
    const height = Math.round(h) || 600;
    const openTag = /<svg\b[^>]*>/i;
    const inject = (markup: string, fragment: string) => markup.replace(openTag, `$1${fragment}`);
    let out = rawSvg.includes('xmlns="http://www.w3.org/2000/svg"')
      ? rawSvg
      : rawSvg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');

    out = out.replace(openTag, (tag) => {
      let next = tag;
      for (const [prop, value] of [['width', width], ['height', height]] as const) {
        next = /\b(?:width|height)\s*=/.test(next)
          ? next.replace(new RegExp(`\\b${prop}\\s*=\\s*["'][^"']*["']`, 'i'), `${prop}="${value}"`)
          : next.replace('<svg', `<svg ${prop}="${value}"`);
      }
      return /\bviewBox\s*=/i.test(next) ? next : next.replace('<svg', `<svg viewBox="0 0 ${width} ${height}"`);
    });

    if (!out.includes('font-family')) {
      out = inject(out, `<style>text, .label, tspan, div, span, p { font-family: ${EXPORT_FONT_STACK} !important; }</style>`);
    }
    if (out.includes('katex')) out = inject(out, `<style>${EXPORT_KATEX_CSS}</style>`);
    if (!/data-export-bg="true"/i.test(out)) {
      out = inject(out, `<rect data-export-bg="true" x="0" y="0" width="${width}" height="${height}" fill="${diagramExportBackground(isDark)}"/>`);
    }
    return out;
  }, [isDark]);

  const handleDownloadPng = useCallback(async () => {
    if (!svg) return;
    try {
      const markup = buildExportSvg(svg, dimensions.width, dimensions.height);
      const png = await svgMarkupToPng(markup, dimensions.width || 800, dimensions.height || 600, 2, isDark ? '#e5e5e5' : '#1f1f1f');
      downloadBlob(png, `mermaid-diagram-${Date.now()}.png`);
    } catch (err) {
      // PNG is the only offered format: say so instead of silently doing nothing.
      console.error('[MermaidRenderer] PNG export failed:', err);
      showToast('Could not export this diagram as PNG', 'error');
    }
  }, [svg, dimensions.width, dimensions.height, buildExportSvg, isDark, showToast]);

  // Update zoom badge text directly without triggering React re-renders during interaction
  const updateZoomBadgeDirect = useCallback((scale: number) => {
    if (zoomBadgeRef.current) {
      zoomBadgeRef.current.textContent = `${Math.round(scale * 100)}%`;
    }
  }, []);

  // Writes scale directly to DOM in rAF so zooming doesn't re-render React.
  const applyTransformDirect = useCallback(() => {
    if (rafIdRef.current) cancelAnimationFrame(rafIdRef.current);
    rafIdRef.current = requestAnimationFrame(() => {
      const wrapper = svgWrapperRef.current;
      if (!wrapper) return;
      wrapper.style.transform = `scale(${scaleRef.current})`;
    });
  }, []);

  const computeFitScale = useCallback((): number => {
    const rect = canvasViewportRef.current?.getBoundingClientRect();
    if (!rect || !dimensions.width || !dimensions.height) {
      return computeFitScaleSync(dimensions.width, dimensions.height);
    }
    const scaleW = Math.max(rect.width - FIT_PADDING, 100) / dimensions.width;
    const scaleH = Math.max(rect.height - FIT_PADDING, 100) / dimensions.height;
    return clampScale(Math.min(scaleW, scaleH, MAX_FIT_SCALE));
  }, [dimensions.width, dimensions.height]);

  const commitScale = useCallback((next: number) => {
    scaleRef.current = clampScale(next);
    applyTransformDirect();
    updateZoomBadgeDirect(scaleRef.current);
  }, [applyTransformDirect, updateZoomBadgeDirect]);

  const zoomBy = useCallback((factor: number) => {
    autoFitRef.current = false;
    commitScale(scaleRef.current * factor);
  }, [commitScale]);

  const handleFitToScreen = useCallback(() => {
    autoFitRef.current = true;
    commitScale(computeFitScale());
  }, [commitScale, computeFitScale]);

  const handleOpenFullScreen = useCallback(() => {
    autoFitRef.current = true;
    scaleRef.current = computeFitScaleSync(dimensions.width, dimensions.height);
    setIsFullScreen(true);
    requestAnimationFrame(() => {
      applyTransformDirect();
      updateZoomBadgeDirect(scaleRef.current);
    });
  }, [dimensions.width, dimensions.height, applyTransformDirect, updateZoomBadgeDirect]);

  useEffect(() => {
    if (!isFullScreen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement;
      const isInputFocused = activeEl && (
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName) ||
        (activeEl as HTMLElement).isContentEditable
      );
      if (isInputFocused && e.key !== 'Escape') return;

      if (e.key === 'Escape') setIsFullScreen(false);
      if (e.key === '+' || e.key === '=') zoomBy(1.3);
      if (e.key === '-' || e.key === '_') zoomBy(0.75);
      if (e.key === '0' || e.key.toLowerCase() === 'f') handleFitToScreen();
      if (e.key === '1') zoomBy(1 / scaleRef.current);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFullScreen, zoomBy, handleFitToScreen]);

  // Wheel/pointer listeners are attached natively (non-passive) so zoom can
  // preventDefault page scrolling and update at 60 FPS without re-rendering.
  useEffect(() => {
    if (!isFullScreen) return;
    const viewport = canvasViewportRef.current;
    if (!viewport) return;

    applyTransformDirect();
    updateZoomBadgeDirect(scaleRef.current);

    // Double-click toggles between fit-to-screen and 1:1.
    const onDoubleClick = () => {
      const fit = computeFitScale();
      if (Math.abs(scaleRef.current - fit) >= 0.15 && scaleRef.current >= 0.9) {
        autoFitRef.current = true;
        commitScale(fit);
        return;
      }
      commitScale(1);
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      zoomBy(e.deltaY < 0 ? 1.18 : 0.85);
    };

    const pinchDistance = (touches: TouchList) =>
      Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) touchDistanceRef.current = pinchDistance(e.touches);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || touchDistanceRef.current === null) return;
      e.preventDefault();
      const dist = pinchDistance(e.touches);
      const ratio = dist / touchDistanceRef.current;
      // Sub-2% jitter is finger noise, not an intentional pinch.
      if (Math.abs(ratio - 1) <= 0.02) return;
      zoomBy(ratio);
      touchDistanceRef.current = dist;
    };

    const onTouchEnd = () => {
      touchDistanceRef.current = null;
    };

    // A window/orientation change invalidates the fit framing, so recompute it —
    // but only while the user has not taken manual control of the viewport.
    const observer = new ResizeObserver(() => {
      if (autoFitRef.current) {
        scaleRef.current = computeFitScale();
        applyTransformDirect();
        updateZoomBadgeDirect(scaleRef.current);
      }
    });
    observer.observe(viewport);

    const listeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions?]> = [
      [viewport, 'wheel', onWheel as EventListener, { passive: false }],
      [viewport, 'dblclick', onDoubleClick as EventListener],
      [viewport, 'touchstart', onTouchStart as EventListener, { passive: false }],
      [viewport, 'touchmove', onTouchMove as EventListener, { passive: false }],
      [viewport, 'touchend', onTouchEnd as EventListener],
    ];
    for (const [target, type, fn, opts] of listeners) target.addEventListener(type, fn, opts);

    return () => {
      for (const [target, type, fn, opts] of listeners) target.removeEventListener(type, fn, opts);
      observer.disconnect();
      if (rafIdRef.current) cancelAnimationFrame(rafIdRef.current);
    };
  }, [isFullScreen, applyTransformDirect, commitScale, computeFitScale, zoomBy, updateZoomBadgeDirect]);

  if (!svg && (isStreaming || isLoading)) {
    return <GeneratingCard kind="diagram" className="my-4 max-w-none" />;
  }

  if (error && !svg) {
    return (
      <div className="my-4 rounded-xl border border-amber-500/20 bg-amber-500/5 p-4 text-xs font-mono">
        <div className="flex items-center gap-2 text-amber-500 mb-2 font-sans font-semibold text-xs">
          <AlertCircle size={14} />
          <span>Mermaid syntax notice</span>
        </div>
        <pre className="p-3 bg-[var(--color-bg-secondary)] rounded-lg text-[var(--color-text-primary)] overflow-x-auto text-xs">
          <code>{cleanCode}</code>
        </pre>
      </div>
    );
  }

  const isLargeDiagram = dimensions.width > 650;

  const fs = {
    overlay: isDark ? 'bg-[#0d0e12]' : 'bg-[#FAFAF7]',
    bar: isDark
      ? 'bg-zinc-900/90 border-white/10 shadow-2xl'
      : 'bg-white/90 border-black/10 shadow-xl',
    btn: isDark
      ? 'bg-white/5 hover:bg-white/10 active:bg-white/20 text-zinc-300 hover:text-white'
      : 'bg-black/5 hover:bg-black/10 active:bg-black/15 text-zinc-600 hover:text-zinc-900',
    badge: isDark
      ? 'text-zinc-300 hover:text-white bg-white/5'
      : 'text-zinc-600 hover:text-zinc-900 bg-black/5',
    divider: isDark ? 'bg-white/10' : 'bg-black/10',
    close: isDark
      ? 'bg-white/10 hover:bg-red-500/20 active:bg-red-500/30 text-zinc-300 hover:text-red-400'
      : 'bg-black/5 hover:bg-red-500/15 active:bg-red-500/25 text-zinc-600 hover:text-red-500',
    backdrop: isDark ? 'bg-[#08090c]' : 'bg-[#ECECE6]',
    sheet: isDark ? 'bg-[#14151a] border-white/10' : 'bg-white border-black/10',
  };

  return (
    <>
      <div className="group relative my-4 overflow-hidden rounded-2xl bg-[var(--color-bg-secondary)]/25 hover:bg-[var(--color-bg-secondary)]/40 transition-colors">
        <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1 opacity-90 group-hover:opacity-100 transition-opacity bg-[var(--color-bg-elevated)]/85 backdrop-blur-md p-1 rounded-xl shadow-xs">
          <button
            type="button"
            onClick={handleCopy}
            title={copied ? 'Copied code' : 'Copy Mermaid code'}
            aria-label="Copy Mermaid code"
            className="hidden sm:flex size-7 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
          >
            {copied ? <Check size={13} className="text-emerald-500" /> : <Copy size={13} />}
          </button>
          <button
            type="button"
            onClick={handleDownloadPng}
            title="Download PNG image"
            aria-label="Download PNG image"
            className="hidden sm:flex size-7 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
          >
            <Download size={13} />
          </button>
          <button
            type="button"
            onClick={handleOpenFullScreen}
            title="Expand full screen"
            aria-label="Expand full screen"
            className="flex size-10 sm:size-7 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer touch-manipulation"
          >
            <Maximize2 size={15} className="sm:hidden" />
            <Maximize2 size={13} className="hidden sm:block" />
          </button>
        </div>

        <div
          className="flex w-full items-center justify-center overflow-x-auto p-4 sm:p-6 custom-scrollbar touch-scroll-x"
        >
          {cleanedSvg && (
            <div
              className="mermaid-svg-container max-w-full flex items-center justify-center [&>svg]:h-auto [&>svg]:max-w-full [&>svg]:overflow-visible [&_foreignObject]:overflow-visible"
              style={{
                minWidth: isLargeDiagram ? Math.min(dimensions.width, 780) : undefined,
              }}
              dangerouslySetInnerHTML={{ __html: cleanedSvg }}
            />
          )}
        </div>

        {isLargeDiagram && (
          <div className="flex items-center justify-between px-4 pb-2 bg-[var(--color-bg-tertiary)]/20 text-[11px] text-[var(--color-text-tertiary)] select-none">
            <div className="flex items-center gap-1.5 font-mono text-[10px]">
              <span className="inline-block size-1.5 rounded-full bg-[var(--color-brand-primary)]" />
              <span>Diagram {dimensions.width} &times; {dimensions.height}px</span>
            </div>
            <button
              type="button"
              onClick={handleOpenFullScreen}
              className="font-medium text-[var(--color-brand-primary)] hover:underline flex items-center gap-1 cursor-pointer transition-colors py-1 px-1.5 rounded"
            >
              <Maximize2 size={11} />
              <span>Expand</span>
            </button>
          </div>
        )}
      </div>

      {isFullScreen &&
        createPortal(
          <div className={`fixed inset-0 z-[9999] flex flex-col ${fs.overlay} animate-in fade-in duration-100 select-none`}>
            <div className={`absolute top-3 right-3 sm:top-4 sm:right-4 z-30 flex items-center gap-1.5 sm:gap-1.5 border p-1 sm:p-1.5 rounded-2xl backdrop-blur-md ${fs.bar}`}>
              <button
                type="button"
                onClick={() => zoomBy(1.3)}
                title="Zoom in (+)"
                aria-label="Zoom in"
                className={`flex size-11 sm:size-8 items-center justify-center rounded-xl transition-colors cursor-pointer touch-manipulation ${fs.btn}`}
              >
                <ZoomIn size={18} className="sm:hidden" />
                <ZoomIn size={14} className="hidden sm:block" />
              </button>

              <button
                type="button"
                onClick={() => zoomBy(0.75)}
                title="Zoom out (-)"
                aria-label="Zoom out"
                className={`flex size-11 sm:size-8 items-center justify-center rounded-xl transition-colors cursor-pointer touch-manipulation ${fs.btn}`}
              >
                <ZoomOut size={18} className="sm:hidden" />
                <ZoomOut size={14} className="hidden sm:block" />
              </button>

              <span
                ref={zoomBadgeRef}
                aria-live="off"
                className={`hidden sm:inline-flex min-w-[48px] items-center justify-center text-center font-mono text-xs font-semibold px-1 py-0.5 rounded select-none ${fs.badge}`}
              >
                {Math.round(initialFit * 100)}%
              </span>

              <div className={`hidden sm:block mx-0.5 h-4 w-px ${fs.divider}`} />

              <button
                type="button"
                onClick={handleFitToScreen}
                title="Fit diagram to screen (F)"
                aria-label="Fit diagram to screen"
                className={`hidden sm:flex size-8 items-center justify-center rounded-xl transition-colors cursor-pointer ${fs.btn}`}
              >
                <Scan size={14} />
              </button>

              <div className={`hidden sm:block mx-0.5 h-4 w-px ${fs.divider}`} />

              <button
                type="button"
                onClick={handleDownloadPng}
                title="Download PNG image"
                aria-label="Download PNG image"
                className={`hidden sm:flex size-8 items-center justify-center rounded-xl transition-colors cursor-pointer ${fs.btn}`}
              >
                <Download size={13} />
              </button>

              <button
                type="button"
                onClick={() => setIsFullScreen(false)}
                title="Close (Esc)"
                aria-label="Close full screen"
                className={`flex size-11 sm:size-8 items-center justify-center rounded-xl transition-colors cursor-pointer touch-manipulation ${fs.close}`}
              >
                <X size={18} className="sm:hidden" />
                <X size={15} className="hidden sm:block" />
              </button>
            </div>

            <div
              ref={canvasViewportRef}
              className={`relative flex-1 w-full h-full overflow-hidden touch-none ${fs.backdrop}`}
            >
              <div
                ref={svgWrapperRef}
                className="absolute inset-0 flex items-center justify-center pointer-events-none"
                style={{
                  transform: `scale(${initialFit})`,
                  transformOrigin: 'center center',
                }}
              >
                {cleanedSvg && (
                  <div
                    className={`mermaid-fullscreen-svg flex items-center justify-center p-8 rounded-xl border shadow-2xl ${fs.sheet} [&>svg]:w-full [&>svg]:h-full [&>svg]:block [&>svg]:overflow-visible [&_foreignObject]:overflow-visible [shape-rendering:geometricPrecision] [text-rendering:geometricPrecision]`}
                    style={{
                      width: `${dimensions.width}px`,
                      height: `${dimensions.height}px`,
                    }}
                    dangerouslySetInnerHTML={{ __html: cleanedSvg }}
                  />
                )}
              </div>
            </div>

          </div>,
          document.body
        )}
    </>
  );
});

MermaidRenderer.displayName = 'MermaidRenderer';

