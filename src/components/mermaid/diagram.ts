/**
 * Mermaid plumbing that is not React: the bounded SVG cache, the one-time
 * module/theme initialisation, SVG dimensions and framing, and the label
 * quoting pass that keeps model-written diagrams parseable.
 */
import { isDarkTheme } from '../../lib/utils';

interface DiagramDimensions {
  width: number;
  height: number;
}

export const EXPORT_FONT_STACK = 'Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
export const EXPORT_KATEX_CSS = '.katex { font: normal 1em KaTeX_Main, Times New Roman, serif; line-height: 1.2; text-indent: 0; text-rendering: auto; } .katex-html { display: inline-block; } .katex .mathnormal { font-family: KaTeX_Math; font-style: italic; } .katex .mord { font-family: KaTeX_Main; } .katex .mbin, .katex .mrel { font-family: KaTeX_Main; } .katex sub { font-size: 0.7em; } .katex sup { font-size: 0.7em; }';

/** Framing limits shared by the sync pre-fit and the fullscreen fit. */
export const FIT_PADDING = 80;
export const MAX_FIT_SCALE = 1.25;
const MIN_SCALE = 0.05;
const MAX_SCALE = 25;

export const clampScale = (scale: number) =>
  Math.min(Math.max(Number(scale.toFixed(3)), MIN_SCALE), MAX_SCALE);

const MAX_CACHE_SIZE = 100;
const svgCache = new Map<string, string>();

export function getCachedSvg(key: string): string | undefined {
  const val = svgCache.get(key);
  if (val) {
    svgCache.delete(key);
    svgCache.set(key, val);
  }
  return val;
}

export function setCachedSvg(key: string, svg: string): void {
  if (svgCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = svgCache.keys().next().value;
    if (oldestKey) svgCache.delete(oldestKey);
  }
  svgCache.set(key, svg);
}

let mermaidPromise: Promise<any> | null = null;
let lastInitializedTheme: 'dark' | 'light' | null = null;

/** Diagram families that must keep `useMaxWidth: false` so we control scaling. */
const SIZED_FAMILIES = [
  'flowchart', 'sequence', 'gantt', 'journey', 'class', 'state', 'er', 'pie',
  'quadrantChart', 'requirement', 'c4', 'mindmap', 'timeline', 'sankey', 'block',
] as const;

function getMermaidConfig(isDark: boolean) {
  const sized = Object.fromEntries(SIZED_FAMILIES.map((f) => [f, { useMaxWidth: false }]));
  return {
    startOnLoad: false,
    theme: isDark ? 'dark' : 'default',
    securityLevel: 'antiscript',
    fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
    fontSize: 14,
    ...sized,
    flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis', nodeSpacing: 45, rankSpacing: 45, padding: 15 },
    sequence: { useMaxWidth: false, actorFontSize: 14, messageFontSize: 13, noteFontSize: 13 },
    gantt: { useMaxWidth: false, fontSize: 13 },
    themeVariables: isDark ? {
      darkMode: true,
      background: 'transparent',
      mainBkg: '#181a20',
      nodeBorder: '#3f4756',
      primaryColor: '#1e222b',
      primaryTextColor: '#f8fafc',
      primaryBorderColor: '#3f4756',
      nodeTextColor: '#f8fafc',
      lineColor: '#94a3b8',
      secondaryColor: '#161920',
      secondaryBorderColor: '#334155',
      secondaryTextColor: '#f1f5f9',
      tertiaryColor: '#12141a',
      tertiaryBorderColor: '#272d3b',
      tertiaryTextColor: '#e2e8f0',
      edgeLabelBackground: '#161820',
      clusterBkg: '#12141c',
      clusterBorder: '#2e3547',
      titleColor: '#f8fafc',
      actorBkg: '#1e222b',
      actorBorder: '#475569',
      actorTextColor: '#f8fafc',
      actorLineColor: '#64748b',
      signalColor: '#94a3b8',
      signalTextColor: '#f8fafc',
      labelBoxBkgColor: '#1e222b',
      labelBoxBorderColor: '#475569',
      labelTextColor: '#f8fafc',
      loopTextColor: '#cbd5e1',
      noteBorderColor: '#f59e0b',
      noteBkgColor: '#292014',
      noteTextColor: '#fef3c7',
    } : {
      darkMode: false,
      background: 'transparent',
      mainBkg: '#ffffff',
      nodeBorder: '#94a3b8',
      primaryColor: '#ffffff',
      primaryTextColor: '#0f172a',
      primaryBorderColor: '#94a3b8',
      nodeTextColor: '#0f172a',
      lineColor: '#475569',
      secondaryColor: '#f8fafc',
      secondaryBorderColor: '#cbd5e1',
      secondaryTextColor: '#0f172a',
      tertiaryColor: '#f1f5f9',
      tertiaryBorderColor: '#cbd5e1',
      tertiaryTextColor: '#334155',
      edgeLabelBackground: '#ffffff',
      clusterBkg: '#f8fafc',
      clusterBorder: '#cbd5e1',
      titleColor: '#0f172a',
      actorBkg: '#ffffff',
      actorBorder: '#94a3b8',
      actorTextColor: '#0f172a',
      actorLineColor: '#64748b',
      signalColor: '#475569',
      signalTextColor: '#0f172a',
      labelBoxBkgColor: '#ffffff',
      labelBoxBorderColor: '#94a3b8',
      labelTextColor: '#0f172a',
      loopTextColor: '#475569',
      noteBorderColor: '#d97706',
      noteBkgColor: '#fef3c7',
      noteTextColor: '#78350f',
    },
  };
}

export async function getMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => m.default);
  }
  const mermaid = await mermaidPromise;
  const themeKey = isDarkTheme() ? 'dark' : 'light';
  if (lastInitializedTheme !== themeKey) {
    mermaid.initialize(getMermaidConfig(themeKey === 'dark'));
    lastInitializedTheme = themeKey;
  }
  return mermaid;
}

/**
 * Extracts natural width and height from SVG string and strips inline max-width
 * so it can scale adaptively in cards and zoom arbitrarily in modal.
 * Robust against comma-separated or space-separated viewBox coordinates and percentage sizing.
 */
export function extractSvgMetadata(svgStr: string): { dimensions: DiagramDimensions; cleanedSvg: string } {
  let width = 800;
  let height = 600;

  const viewBoxMatch = svgStr.match(/viewBox=["']\s*([0-9.-]+)[,\s]+([0-9.-]+)[,\s]+([0-9.-]+)[,\s]+([0-9.-]+)\s*["']/i);
  if (viewBoxMatch) {
    const w = parseFloat(viewBoxMatch[3]);
    const h = parseFloat(viewBoxMatch[4]);
    if (!isNaN(w) && w > 0 && !isNaN(h) && h > 0) {
      width = Math.round(w);
      height = Math.round(h);
    }
  } else {
    const isWidthPercent = /\bwidth=["'][0-9.]+\s*%/i.test(svgStr);
    const isHeightPercent = /\bheight=["'][0-9.]+\s*%/i.test(svgStr);
    const widthMatch = svgStr.match(/\bwidth=["']([0-9.]+)(?:px)?["']/i);
    const heightMatch = svgStr.match(/\bheight=["']([0-9.]+)(?:px)?["']/i);

    if (widthMatch && heightMatch && !isWidthPercent && !isHeightPercent) {
      const w = parseFloat(widthMatch[1]);
      const h = parseFloat(heightMatch[1]);
      if (!isNaN(w) && w > 0 && !isNaN(h) && h > 0) {
        width = Math.round(w);
        height = Math.round(h);
      }
    }
  }

  let cleanedSvg = svgStr.replace(/(<svg\b[^>]*)\bstyle="([^"]*)"/i, (_match, prefix, style) => {
    const cleanedStyle = style
      .replace(/max-width\s*:[^;]+;?/gi, '')
      .trim();
    return cleanedStyle ? `${prefix} style="${cleanedStyle}"` : prefix;
  });

  /**
   * Mermaid occasionally draws edge labels and node shapes a few pixels
   * outside its own computed viewBox (curve overshoot on long relationship
   * labels, mindmap leaf text), which clips them against the card edge.
   * Expand the viewBox symmetrically by PAD px on every side — the drawing
   * scales down imperceptibly and nothing touches the border anymore.
   */
  const PAD_PX = 12;
  cleanedSvg = cleanedSvg.replace(
    /viewBox=["']\s*(-?[0-9.-]+)[,\s]+(-?[0-9.-]+)[,\s]+([0-9.-]+)[,\s]+([0-9.-]+)\s*["']/i,
    (match, mnx, mny, w, h) => {
      const minX = parseFloat(mnx) - PAD_PX;
      const minY = parseFloat(mny) - PAD_PX;
      const vw = parseFloat(w) + PAD_PX * 2;
      const vh = parseFloat(h) + PAD_PX * 2;
      if (![minX, minY, vw, vh].every(Number.isFinite) || vw <= 0 || vh <= 0) return match;
      width = Math.round(vw);
      height = Math.round(vh);
      return `viewBox="${minX} ${minY} ${vw} ${vh}"`;
    },
  );

  return { dimensions: { width, height }, cleanedSvg };
}

/**
 * Fit scale computed synchronously (no layout read) so the first fullscreen
 * frame is already framed correctly instead of visibly jumping into place.
 */
export function computeFitScaleSync(width: number, height: number): number {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const scaleW = Math.max(vw - FIT_PADDING, 100) / Math.max(width, 1);
  const scaleH = Math.max(vh - FIT_PADDING, 100) / Math.max(height, 1);
  return clampScale(Math.min(scaleW, scaleH, MAX_FIT_SCALE));
}

/**
 * Auto-quotes unquoted node and edge labels containing parentheses, braces, backslashes, or math symbols
 * so Mermaid parses them cleanly without throwing syntax errors.
 */
export function sanitizeMermaidCode(rawCode: string): string {
  if (!rawCode) return '';
  let code = rawCode;

  // Auto-quote unquoted edge labels containing parentheses, braces, backslashes, or math:
  // e.g. -->|State (s_{t+1})| becomes -->|"State (s_{t+1})"|
  code = code.replace(/(\|)([^\n"\|]*?[\\\(\)\{\}\$][^\n"\|]*?)(\|)/g, '$1"$2"$3');

  // Auto-quote unquoted square-bracket node labels containing parentheses, braces, backslashes, or math:
  // e.g. A[State (s_{t+1})] becomes A["State (s_{t+1})"]
  code = code.replace(/(\b[a-zA-Z0-9_-]+)\[([^\n"\[\]]*?[\\\(\)\{\}\$][^\n"\[\]]*?)\]/g, '$1["$2"]');

  return code;
}
