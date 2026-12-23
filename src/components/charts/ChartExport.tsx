import React, { useCallback, useState } from 'react';
import { Download, Image as ImageIcon } from 'lucide-react';
import { downloadBlob } from '../../lib/download';

const PAINT_PROP_CHECKS = [
  ['fill', /(?:^|;)\s*fill\s*:/],
  ['stroke', /(?:^|;)\s*stroke\s*:/],
] as const;
const FONT_STACK = 'Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

// Charts paint with app CSS variables that do not resolve once detached from the document.
function inlineThemeColors(source: Element, clone: Element) {
  const pairs: Array<[Element, Element]> = [[source, clone]];
  const srcAll = source.querySelectorAll('*');
  const cloneAll = clone.querySelectorAll('*');
  for (let i = 0; i < srcAll.length; i++) pairs.push([srcAll[i], cloneAll[i]]);

  for (const [src, dst] of pairs) {
    if (!dst.setAttribute) continue;
    const style = src.getAttribute?.('style') || '';
    const hasVarInStyle = style.includes('var(');
    for (const [prop, styleRe] of PAINT_PROP_CHECKS) {
      const attr = src.getAttribute?.(prop) || '';
      if (!attr.includes('var(') && !(hasVarInStyle && styleRe.test(style))) continue;
      const resolved = getComputedStyle(src).getPropertyValue(prop);
      if (resolved) dst.setAttribute(prop, resolved.trim());
    }
    const fontFamily = getComputedStyle(src).fontFamily;
    if (fontFamily) dst.setAttribute('font-family', fontFamily);
  }
}

interface SerializedChart {
  markup: string;
  width: number;
  height: number;
}

function serializeChart(root: HTMLElement | null, background: string): SerializedChart | null {
  const source = root?.querySelector('svg');
  if (!source) return null;

  const clone = source.cloneNode(true) as SVGSVGElement;
  const box = (source as SVGSVGElement).viewBox?.baseVal;
  const num = (v: string | null | undefined, fallback: number) => {
    const n = parseFloat(v ?? '');
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const width = Math.round(box?.width || source.clientWidth || num(source.getAttribute('width'), 800));
  const height = Math.round(box?.height || source.clientHeight || num(source.getAttribute('height'), 400));

  inlineThemeColors(source, clone);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  if (!clone.getAttribute('viewBox')) clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
  if (!clone.querySelector('style')) {
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = `text, tspan { font-family: ${FONT_STACK}; }`;
    clone.insertBefore(style, clone.firstChild);
  }

  const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  bg.setAttribute('data-export-bg', 'true');
  bg.setAttribute('x', '0');
  bg.setAttribute('y', '0');
  bg.setAttribute('width', String(width));
  bg.setAttribute('height', String(height));
  bg.setAttribute('fill', background);
  clone.insertBefore(bg, clone.firstChild);

  return { markup: new XMLSerializer().serializeToString(clone), width, height };
}

/** Rasterizes SVG markup at 2× for crisp exports. Rejects for tainted SVGs. */
async function rasterize(markup: string, width: number, height: number, scale = 2): Promise<Blob | null> {
  const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('The chart could not be rasterized.'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  } finally {
    URL.revokeObjectURL(url);
  }
}

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chart';

/**
 * Download buttons for a chart. Mount it inside the chart card and pass
 * a ref to that card; the resolved background keeps the export on-theme.
 */
export function ChartExportButtons({
  targetRef,
  title,
  resolveBackground,
  hideSvg,
}: {
  targetRef: React.RefObject<HTMLElement | null>;
  title?: string;
  resolveBackground: () => string;
  /** Geometry figures are only useful as a raster image (PNG). */
  hideSvg?: boolean;
}) {
  const [busy, setBusy] = useState(false);

  const run = useCallback(async (format: 'svg' | 'png') => {
    const chart = serializeChart(targetRef.current, resolveBackground());
    if (!chart) return;
    const name = `${slug(title || 'chart')}-${Date.now()}`;
    setBusy(true);
    try {
      if (format === 'svg') {
        downloadBlob(new Blob([chart.markup], { type: 'image/svg+xml;charset=utf-8' }), `${name}.svg`);
      } else {
        const png = await rasterize(chart.markup, chart.width, chart.height);
        if (png) downloadBlob(png, `${name}.png`);
      }
    } catch (err) {
      console.error('[ChartExport]', err);
    } finally {
      setBusy(false);
    }
  }, [targetRef, title, resolveBackground]);

  const btn = 'flex size-7 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default';

  return (
    <>
      {!hideSvg && (
        <button type="button" className={btn} disabled={busy} onClick={() => run('svg')} title="Download chart as SVG" aria-label="Download chart as SVG">
          <Download size={13} />
        </button>
      )}
      <button type="button" className={btn} disabled={busy} onClick={() => run('png')} title="Download chart as PNG" aria-label="Download chart as PNG">
        <ImageIcon size={13} />
      </button>
    </>
  );
}