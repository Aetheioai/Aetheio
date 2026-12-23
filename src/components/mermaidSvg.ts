/**
 * Mermaid SVG post-processing: KaTeX rendering inside diagram labels plus the
 * app-theme override pass.
 *
 * Lives outside MarkdownRenderers so MermaidRenderer can use it without
 * importing the markdown pipeline (which imports MermaidRenderer back).
 */
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { KATEX_MACROS, sanitizeTex } from '../services/document/latexShared';

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderLatexToString(tex: string, displayMode = false): string {
  const cleaned = sanitizeTex(tex.trim());
  if (!cleaned) return '';
  try {
    return katex.renderToString(cleaned, {
      output: 'html',
      strict: false,
      trust: false,
      throwOnError: false,
      displayMode,
      macros: KATEX_MACROS,
    });
  } catch {
    return escapeHtmlText(tex);
  }
}

function hasMathContent(text: string): boolean {
  if (!text) return false;
  return (
    text.includes('$') ||
    text.includes('\\(') ||
    text.includes('\\[') ||
    text.includes('\\') ||
    text.includes('_{') ||
    /(?:[a-zA-ZÎ”Î´Î»Î±Î²Î³Ï€ÏƒÎ¸]_[a-zA-Z0-9\{])/.test(text) ||
    /(?:\\(alpha|beta|gamma|delta|Delta|lambda|Lambda|theta|Theta|pi|Pi|sigma|Sigma|mu|omega|Omega|phi|Phi|psi|Psi|tau|epsilon|eta|zeta|xi|Xi))/.test(text)
  );
}

/**
 * Turns every math notation a diagram label realistically contains into KaTeX
 * HTML: \( \), $$ $$, \[ \], bare Greek commands (\alpha), and bare scientific
 * subscripts (a_t, s_{t+1}) that models emit without delimiters.
 */
export function renderMathInMermaidText(text: string): string {
  if (!text || !hasMathContent(text)) return text;

  // \nabla is routinely corrupted into "\n abla" when the label passes through
  // string unescaping, so restore it before the delimiter passes run.
  let result = text.replace(/(\$[^$]*?)\n\s*abla([_\^\{]?)/g, '$1\\nabla$2');

  const math = (_m: string, expr: string) => renderLatexToString(expr, false);

  result = result.replace(/\$\$([\s\S]+?)\$\$/g, math);
  result = result.replace(/\\\[([\s\S]+?)\\\]/g, math);
  result = result.replace(/\\+\(([\s\S]+?)\\+\)/g, math);
  result = result.replace(/(^|[^\w\\])\$([^\$\s](?:[^\$]*?[^\$\s])?)\$(?!\w)/g, (_m, prefix, expr) => `${prefix}${renderLatexToString(expr, false)}`);

  result = result.replace(
    /(^|[^a-zA-Z0-9_\\])(\\(?:alpha|beta|gamma|delta|Delta|lambda|Lambda|theta|Theta|pi|Pi|sigma|Sigma|mu|omega|Omega|phi|Phi|psi|Psi|tau|epsilon|eta|zeta|xi|Xi|nabla)(?:_(?:\{?[a-zA-Z0-9\+\-]+\}?|[a-zA-Z0-9]))?)(?![a-zA-Z])/g,
    (_m, prefix, cmd) => `${prefix}${renderLatexToString(cmd, false)}`,
  );

  result = result.replace(
    /(^|[^a-zA-Z0-9_\$\\])([a-zA-Z]_(?:\{(?:[a-zA-Z0-9\+\-\*\s]+)\}|[a-zA-Z0-9]))(?![a-zA-Z0-9_])/g,
    (_m, prefix, sym) => `${prefix}${renderLatexToString(sym, false)}`,
  );

  return result;
}

/**
 * Accent palette applied to node OUTLINES only (cycled per node). Color never
 * sits behind text, so labels stay readable in both themes.
 */
const OUTLINE_ACCENTS = ['#3b82f6', '#10b981', '#f59e0b', '#a78bfa', '#f43f5e', '#06b6d4'];

interface MermaidTokens {
  surface: string;
  clusterSurface: string;
  clusterBorder: string;
  edgeLabelSurface: string;
  edgeLabelBorder: string;
  text: string;
  clusterText: string;
  edgeText: string;
  line: string;
  /** Opaque page color â€” exported diagrams must not render on transparency. */
  page: string;
}

const TOKENS: Record<'dark' | 'light', MermaidTokens> = {
  dark: {
    surface: '#1e222b',
    clusterSurface: '#12141c',
    clusterBorder: '#2e3547',
    edgeLabelSurface: '#161820',
    edgeLabelBorder: '#2e3547',
    text: '#f1f5f9',
    clusterText: '#e2e8f0',
    edgeText: '#e2e8f0',
    line: '#94a3b8',
    page: '#141416',
  },
  light: {
    surface: '#ffffff',
    clusterSurface: '#f8fafc',
    clusterBorder: '#cbd5e1',
    edgeLabelSurface: '#ffffff',
    edgeLabelBorder: '#e2e8f0',
    text: '#0f172a',
    clusterText: '#334155',
    edgeText: '#1e293b',
    line: '#64748b',
    page: '#ffffff',
  },
};

/** Page color for a standalone SVG export, matched to the on-screen theme. */
export const diagramExportBackground = (isDark: boolean): string =>
  TOKENS[isDark ? 'dark' : 'light'].page;

function updateInlineStyle(styleStr: string | null | undefined, updates: Record<string, string>): string {
  const entries: Record<string, string> = {};
  for (const pair of (styleStr || '').split(';')) {
    const idx = pair.indexOf(':');
    if (idx > 0) {
      const key = pair.slice(0, idx).trim().toLowerCase();
      const val = pair.slice(idx + 1).trim();
      if (key && val) entries[key] = val;
    }
  }
  for (const [k, v] of Object.entries(updates)) {
    if (v) entries[k.toLowerCase()] = v;
    else delete entries[k.toLowerCase()];
  }
  const result = Object.entries(entries).map(([k, v]) => `${k}:${v}`).join(';');
  return result ? result + ';' : '';
}

const NON_TEXT_TAGS = ['rect', 'circle', 'polygon', 'path', 'ellipse', 'g', 'svg', 'foreignobject'];

/** Node shapes differ per diagram family; the tag fallback covers XML documents. */
const NODE_SHAPE_SELECTOR = 'rect.basic, rect.label-container, rect, circle.label-container, circle, polygon.label-container, polygon, ellipse, path.basic, path.label-container';
const NODE_SHAPE_TAGS = ['rect', 'circle', 'polygon', 'ellipse'];

function findShape(node: any): any {
  if (typeof node?.querySelector === 'function') {
    return node.querySelector(NODE_SHAPE_SELECTOR)
      || node.querySelector('rect, circle, polygon, ellipse, path:not(.flowchart-link):not(.path)');
  }
  for (const tag of NODE_SHAPE_TAGS) {
    const found = node?.getElementsByTagName?.(tag)?.[0];
    if (found) return found;
  }
  return null;
}

/** querySelectorAll that degrades to manual tag/class matching on XML documents. */
function safeQueryAll(root: any, selector: string): any[] {
  if (!root) return [];
  if (typeof root.querySelectorAll === 'function') {
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch {}
  }
  const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
  return Array.from(root.getElementsByTagName?.('*') || []).filter((el: any) => {
    const classList = (el.getAttribute?.('class') || '').trim().split(/\s+/);
    const tag = (el.tagName || '').toLowerCase();
    return parts.some((p) => {
      const clean = p.replace(/^[a-zA-Z0-9_-]+\./, '.');
      if (clean.startsWith('.')) return classList.includes(clean.slice(1));
      return tag === clean.toLowerCase();
    });
  });
}

/** Replaces the inner HTML of a label, working for both HTML and XML documents. */
function setElementContent(Parser: any, el: any, html: string) {
  if (typeof el.innerHTML !== 'undefined') {
    el.innerHTML = html;
    return;
  }
  try {
    const frag = new Parser().parseFromString(
      `<div xmlns="http://www.w3.org/1999/xhtml">${html}</div>`,
      'image/svg+xml',
    );
    const root = frag.documentElement;
    if (root?.firstChild) {
      while (el.firstChild) el.removeChild(el.firstChild);
      while (root.firstChild) el.appendChild(root.firstChild);
      return;
    }
  } catch {}
  try {
    el.innerHTML = html;
  } catch {
    el.textContent = html;
  }
}

const SAFE_FILL_RE = /^[a-zA-Z0-9#(),.\s%-]+$/;
const SAFE_FONT_SIZE_RE = /^\d+(?:\.\d+)?$/;
const INLINE_COLOR_RE = /(?:^|;)\s*color\s*:\s*([^;!]+)/i;

/**
 * Renders KaTeX inside node/cluster/edge labels and repaints the diagram with
 * the app theme: neutral surfaces, theme text, and color on node OUTLINES only.
 * Model-supplied fills are neutralized so label text can never gray out.
 */
export function enhanceMermaidSvg(svgStr: string, isDark: boolean): string {
  if (!svgStr) return svgStr;

  // htmlLabels output routinely contains bare `&` and unclosed <br>/<hr>, which
  // are XML parse errors once the SVG is re-parsed below.
  const safeSvg = svgStr
    .replace(/&(?!(?:[a-zA-Z0-9]+|#[0-9]+|#x[0-9a-fA-F]+);)/g, '&amp;')
    .replace(/<br\s*(?!\/)>/gi, '<br/>')
    .replace(/<hr\s*(?!\/)>/gi, '<hr/>');

  const Parser = typeof DOMParser !== 'undefined'
    ? DOMParser
    : (globalThis as any).DOMParser;
  if (!Parser) return renderLabelsWithoutDom(safeSvg);

  const parseMathLabels = (doc: any) => {
    safeQueryAll(doc, '.nodeLabel, .edgeLabel, .labelText, span, div, p').forEach((el: any) => {
      const tag = (el.tagName || '').toLowerCase();
      if (NON_TEXT_TAGS.includes(tag)) return;
      if (el.querySelector?.('.katex')) return;
      const raw = el.innerHTML || el.textContent || '';
      if (!hasMathContent(raw)) return;
      const rendered = renderMathInMermaidText(raw);
      if (rendered !== raw) setElementContent(Parser, el, rendered);
    });

    // Plain <text> can't host KaTeX, so swap it for a positioned foreignObject.
    safeQueryAll(doc, 'text').forEach((textEl: any) => {
      const raw = textEl.textContent || '';
      if (!hasMathContent(raw)) return;
      const html = renderMathInMermaidText(raw);
      if (html === raw || typeof doc.createElementNS !== 'function' || !textEl.parentNode) return;

      const x = parseFloat(textEl.getAttribute?.('x')) || 0;
      const y = parseFloat(textEl.getAttribute?.('y')) || 0;
      const fill = textEl.getAttribute?.('fill') || 'currentColor';
      const fontSize = textEl.getAttribute?.('font-size') || '13';
      const anchor = textEl.getAttribute?.('text-anchor') || 'middle';
      const w = 240;
      const h = 40;
      const dx = anchor === 'middle' ? -w / 2 : anchor === 'end' ? -w : 0;
      const justify = anchor === 'middle' ? 'center' : anchor === 'end' ? 'flex-end' : 'flex-start';

      const safeFill = SAFE_FILL_RE.test(fill) ? fill : 'currentColor';
      const safeFontSize = SAFE_FONT_SIZE_RE.test(String(fontSize)) ? String(fontSize) : '13';
      const fo = doc.createElementNS('http://www.w3.org/2000/svg', 'foreignObject');
      for (const [k, v] of Object.entries({ x: x + dx, y: y - h / 2, width: w, height: h, overflow: 'visible' })) {
        fo.setAttribute(k, String(v));
      }
      fo.innerHTML = `<div xmlns="http://www.w3.org/1999/xhtml" style="display:flex;align-items:center;justify-content:${justify};width:100%;height:100%;color:${safeFill};font-size:${safeFontSize}px;line-height:1.2;overflow:visible;">${html}</div>`;
      textEl.parentNode.replaceChild(fo, textEl);
    });
  };

  try {
    // The HTML parser is tried first: it handles <foreignObject> markup, bare
    // `&`, and <br> without raising a parsererror that XML parsing would.
    let doc: any = null;
    let isHtmlDoc = false;
    try {
      const htmlDoc = new Parser().parseFromString(safeSvg, 'text/html');
      if (htmlDoc?.querySelector?.('svg')) {
        doc = htmlDoc;
        isHtmlDoc = true;
      }
    } catch {}

    if (!doc) {
      try {
        const xmlDoc = new Parser().parseFromString(safeSvg, 'image/svg+xml');
        if (!xmlDoc.getElementsByTagName('parsererror').length) doc = xmlDoc;
      } catch {}
    }

    if (!doc) return renderLabelsWithoutDom(safeSvg);

    parseMathLabels(doc);

    const tokens = TOKENS[isDark ? 'dark' : 'light'];
    let accentIdx = 0;

    const applyTextColor = (root: any, color: string, selectors: string) => {
      safeQueryAll(root, selectors).forEach((el: any) => {
        const tag = (el.tagName || '').toLowerCase();
        if (NON_TEXT_TAGS.includes(tag)) return;
        el.setAttribute('style', updateInlineStyle(el.getAttribute?.('style'), { color: color + ' !important' }));
        if (tag === 'text') el.setAttribute('fill', color);
      });
    };

    const inheritKatexColor = (root: any) => {
      safeQueryAll(root, '.katex, .katex-html, .mord, .mbin, .mrel, .mopen, .mclose, .mpunct, .minner')
        .forEach((el: any) => {
          el.setAttribute('style', updateInlineStyle(el.getAttribute?.('style'), { color: 'inherit !important' }));
        });
    };

    /** Theme fill, accent outline only, text color untouched. */
    const restyleShape = (shape: any, fill: string, accent: string, strokeWidth: string) => {
      if (!shape) return;
      shape.setAttribute('style', updateInlineStyle(shape.getAttribute?.('style'), {
        fill, stroke: accent, 'stroke-width': strokeWidth,
      }));
      shape.setAttribute('fill', fill);
      shape.setAttribute('stroke', accent);
    };

    safeQueryAll(doc, '.cluster').forEach((cluster: any) => {
      restyleShape(findShape(cluster), tokens.clusterSurface, tokens.clusterBorder, '1.5px');
      applyTextColor(cluster, tokens.clusterText, '.nodeLabel, .label, text, span, div');
      inheritKatexColor(cluster);
    });

    safeQueryAll(doc, '.node, .actor, .statediagram-state, .classGroup').forEach((node: any) => {
      restyleShape(findShape(node), tokens.surface, OUTLINE_ACCENTS[accentIdx++ % OUTLINE_ACCENTS.length], '1.5px');
      applyTextColor(node, tokens.text, '.nodeLabel, .label, div, span, p, text');
      inheritKatexColor(node);
    });

    safeQueryAll(doc, '.edgeLabel').forEach((edgeLabel: any) => {
      const rect = findShape(edgeLabel);
      if (rect) {
        restyleShape(rect, tokens.edgeLabelSurface, tokens.edgeLabelBorder, '1px');
        rect.setAttribute('rx', '4');
        rect.setAttribute('ry', '4');
      }
      applyTextColor(edgeLabel, tokens.edgeText, 'span, div, text, .edgeLabel');
      inheritKatexColor(edgeLabel);
    });

    const strokeLine = (path: any) => {
      path.setAttribute('style', updateInlineStyle(path.getAttribute?.('style'), {
        stroke: tokens.line, 'stroke-width': '1.5px',
      }));
      path.setAttribute('stroke', tokens.line);
    };
    safeQueryAll(doc, '.edgePath path, .flowchart-link').forEach(strokeLine);
    safeQueryAll(doc, 'marker path, marker polygon').forEach((m: any) => {
      m.setAttribute('fill', tokens.line);
      m.setAttribute('stroke', tokens.line);
      m.setAttribute('style', updateInlineStyle(m.getAttribute?.('style'), {
        fill: tokens.line, stroke: tokens.line,
      }));
    });

    if (isHtmlDoc) {
      const svgEl = doc.querySelector?.('svg');
      if (svgEl?.outerHTML) return svgEl.outerHTML;
    }
    const Serializer = typeof XMLSerializer !== 'undefined' ? XMLSerializer : (globalThis as any).XMLSerializer;
    if (Serializer && doc.documentElement) return new Serializer().serializeToString(doc.documentElement);
    return safeSvg;
  } catch (err) {
    console.warn('[mermaidSvg] enhanceMermaidSvg fallback:', err);
    return safeSvg;
  }
}

/** Label-only math pass for environments with no DOM (SSR, test runners). */
function renderLabelsWithoutDom(svg: string): string {
  return svg.replace(
    /(<span\b[^>]*class="[^"]*(?:nodeLabel|edgeLabel)[^"]*"[^>]*>)([\s\S]*?)(<\/span>)/gi,
    (_m, open, content, close) => `${open}${renderMathInMermaidText(content)}${close}`,
  );
}

/**
 * PNG export only: replaces each <foreignObject> HTML label with a native SVG
 * <text> centred in the same box. foreignObject content can taint the canvas
 * (toBlob throws) and renders inconsistently across browsers; plain text never
 * does. KaTeX labels degrade to their plain text, which is acceptable for a
 * raster snapshot.
 */
function flattenForeignObjects(doc: Document, fallbackColor: string) {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  doc.querySelectorAll('foreignObject').forEach((fo) => {
    const parent = fo.parentNode;
    if (!parent) return;

    const clone = fo.cloneNode(true) as Element;
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    clone.querySelectorAll('p, div').forEach((el) => el.append('\n'));
    const lines = (clone.textContent || '').split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) {
      parent.removeChild(fo);
      return;
    }

    let colorSource = INLINE_COLOR_RE.exec(fo.getAttribute('style') || '')?.[1]?.trim();
    if (!colorSource) {
      for (const el of fo.querySelectorAll('*')) {
        const match = INLINE_COLOR_RE.exec(el.getAttribute('style') || '');
        if (match?.[1]) {
          colorSource = match[1].trim();
          break;
        }
      }
    }

    const x = parseFloat(fo.getAttribute('x') || '0') || 0;
    const y = parseFloat(fo.getAttribute('y') || '0') || 0;
    const w = parseFloat(fo.getAttribute('width') || '0') || 0;
    const h = parseFloat(fo.getAttribute('height') || '0') || 0;
    const fontSize = 14;
    const lineHeight = fontSize * 1.25;
    const cx = x + w / 2;
    const cy = y + h / 2;

    const g = doc.createElementNS(SVG_NS, 'g');
    const transform = fo.getAttribute('transform');
    if (transform) g.setAttribute('transform', transform);

    lines.forEach((line, i) => {
      const t = doc.createElementNS(SVG_NS, 'text');
      t.setAttribute('x', String(cx));
      t.setAttribute('y', String(cy + (i - (lines.length - 1) / 2) * lineHeight));
      t.setAttribute('text-anchor', 'middle');
      t.setAttribute('dominant-baseline', 'central');
      t.setAttribute('font-size', String(fontSize));
      t.setAttribute('font-family', 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif');
      t.setAttribute('fill', colorSource || fallbackColor);
      t.textContent = line;
      g.appendChild(t);
    });

    parent.replaceChild(g, fo);
  });
}

/**
 * Rasterizes standalone Mermaid SVG markup to a PNG blob (2× by default).
 *
 * Mermaid output is HTML-flavoured (htmlLabels put `<br>`, bare `&` and
 * xhtml-less `<div>`s inside <foreignObject>), which is not well-formed XML, so
 * loading it straight into an <img> fails. Round-tripping through the HTML
 * parser + XMLSerializer yields valid XML with correct namespaces. A data: URL
 * is used instead of a blob: URL because blob-hosted SVGs with foreignObject
 * can taint the canvas, making toBlob() throw.
 */
export async function svgMarkupToPng(markup: string, width: number, height: number, scale = 2, textColor = '#e5e5e5'): Promise<Blob> {
  const doc = new DOMParser().parseFromString(markup, 'text/html');
  const svgEl = doc.querySelector('svg');
  if (!svgEl) throw new Error('No <svg> found in diagram markup.');
  flattenForeignObjects(doc, textColor);
  const xml = new XMLSerializer().serializeToString(svgEl);

  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('The diagram could not be loaded as an image.'));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
  });

  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('PNG encoding failed.');
  return blob;
}
/**
 * Defence in depth for the SVG that reaches `dangerouslySetInnerHTML`.
 *
 * Mermaid renders with `securityLevel: 'antiscript'`, which is the real guard,
 * but `enhanceMermaidSvg` then injects KaTeX markup and repaints colours by
 * rewriting the string — so the final document is no longer purely Mermaid's
 * output. This sweep removes the handful of constructs that turn an SVG into a
 * script host, without touching `style` (KaTeX positions itself with inline
 * styles) or `<style>` (Mermaid's own theme block).
 */
const DISALLOWED_SVG_TAGS = new Set([
  'script', 'iframe', 'object', 'embed', 'link', 'meta', 'base',
  'frame', 'frameset', 'applet', 'form', 'input', 'button', 'textarea',
  'select', 'audio', 'video', 'source', 'track', 'portal', 'template',
  'noscript', 'animate', 'set', 'animatemotion', 'animatetransform',
  'handler', 'listener',
]);

const DISALLOWED_SVG_ATTRS = new Set(['formaction', 'srcdoc', 'is', 'ping', 'dynsrc', 'lowsrc']);
const SVG_CONTROL_WS_RE = /[\u0000-\u0020\u00A0\u200B-\u200D\uFEFF]/g;
const SAFE_SVG_LINK_RE = /^(?:https?|mailto|tel):/i;
const SAFE_RASTER_DATA_URI_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);base64,/i;
const UNSAFE_CSS_RE = /@import\b|expression\s*\(|(?:java|vb)script\s*:|behavior\s*:|-moz-binding\s*:|url\s*\(\s*['"]?\s*(?:(?:java|vb)script:|data\s*:\s*(?:text\/html|image\/svg\+xml)|https?:|\/\/)/i;

function decodeSvgEntities(value: string): string {
  const codePoint = (code: number) =>
    code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';

  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => codePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec: string) => codePoint(parseInt(dec, 10)))
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&amp;/gi, '&');
}

function isSafeSvgUrl(raw: string, attrName: string, tagName: string): boolean {
  const normalized = decodeSvgEntities(raw).trim().replace(SVG_CONTROL_WS_RE, '');
  if (!normalized) return false;
  if (tagName === 'use') return normalized.startsWith('#');
  if (normalized.startsWith('#') || normalized.startsWith('/')) return true;
  if (SAFE_SVG_LINK_RE.test(normalized)) return true;
  if (attrName === 'src' && SAFE_RASTER_DATA_URI_RE.test(normalized)) return true;
  return false;
}

function cleanSvgStyleText(css: string): string {
  if (!css || !UNSAFE_CSS_RE.test(css)) return css;
  return css
    .replace(/@import\b[^;]*(?:;|$)/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/behavior\s*:[^;]*(?:;|$)/gi, '')
    .replace(/-moz-binding\s*:[^;]*(?:;|$)/gi, '')
    .replace(/url\s*\(\s*['"]?\s*(?:(?:java|vb)script:|data\s*:\s*(?:text\/html|image\/svg\+xml)|https?:|\/\/)[^)]*\)/gi, '');
}

function sanitizeMermaidSvgWithDom(svg: string, Parser: typeof DOMParser): string | null {
  try {
    const doc = new Parser().parseFromString(svg, 'text/html');
    const svgEl = doc?.querySelector?.('svg');
    if (!svgEl) return '';

    const nodes: Element[] = [svgEl, ...Array.from(svgEl.querySelectorAll('*'))];
    for (const el of nodes) {
      if (!el.isConnected && el !== svgEl) continue;
      const tag = el.tagName.toLowerCase();
      if (DISALLOWED_SVG_TAGS.has(tag)) {
        el.remove();
        continue;
      }
      if (tag === 'style' && el.textContent) {
        el.textContent = cleanSvgStyleText(el.textContent);
      }
      for (const attr of Array.from(el.attributes)) {
        const lower = attr.name.toLowerCase();
        if (lower.startsWith('on') || DISALLOWED_SVG_ATTRS.has(lower)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (lower === 'href' || lower === 'xlink:href' || lower === 'src' || lower === 'action') {
          if (!isSafeSvgUrl(attr.value, lower, tag)) {
            el.removeAttribute(attr.name);
          }
          continue;
        }
        if (lower === 'style' && UNSAFE_CSS_RE.test(attr.value)) {
          const cleaned = cleanSvgStyleText(attr.value).trim();
          if (cleaned) el.setAttribute(attr.name, cleaned);
          else el.removeAttribute(attr.name);
        }
      }
    }
    return svgEl.outerHTML;
  } catch {
    return null;
  }
}

export function sanitizeMermaidSvg(svg: string): string {
  if (!svg) return svg;

  const Parser = typeof DOMParser !== 'undefined' ? DOMParser : (globalThis as any).DOMParser;
  if (Parser) {
    const parsed = sanitizeMermaidSvgWithDom(svg, Parser);
    if (parsed !== null) return parsed;
  }

  return svg
    .replace(/<(?:script|iframe|object|embed|applet|form|template|noscript|animate|set|animatemotion|animatetransform|handler|listener)\b[\s\S]*?<\/(?:script|iframe|object|embed|applet|form|template|noscript|animate|set|animatemotion|animatetransform|handler|listener)\s*>/gi, '')
    .replace(/<(?:script|iframe|object|embed|link|meta|base|frame|frameset|applet|form|input|button|textarea|select|template|noscript|animate|set|animatemotion|animatetransform|handler|listener)\b[^>]*\/?>/gi, '')
    .replace(/(?:[\s/])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ' ')
    .replace(/(?:[\s/])(?:formaction|srcdoc|dynsrc|lowsrc|ping)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ' ')
    .replace(
      /(?:[\s/])(?:xlink:href|href|src|action)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
      (match, raw: string) => {
        const attrName = match.toLowerCase().includes('src=') ? 'src' : 'href';
        const unquoted = raw.replace(/^["']|["']$/g, '');
        return isSafeSvgUrl(unquoted, attrName, '') ? match : ' ';
      }
    )
    .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_m, open, css, close) => `${open}${cleanSvgStyleText(css)}${close}`);
}
