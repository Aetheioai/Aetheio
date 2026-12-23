/**
 * HTML sanitising for rendered chat markdown.
 *
 * Model output is untrusted HTML, so the rehype tree is allowlisted before it
 * reaches React: only safe prose, list, table, media, and GFM task-checkbox
 * elements survive, and every attribute and URL is validated against an
 * explicit allowlist.
 */

const ALLOWED_HTML_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'div', 'blockquote', 'pre', 'hr', 'br',
  'section', 'article', 'aside', 'header', 'footer', 'nav', 'main',
  'figure', 'figcaption', 'details', 'summary', 'address',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'span', 'a', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins',
  'code', 'kbd', 'samp', 'var', 'mark', 'small', 'sub', 'sup',
  'abbr', 'cite', 'q', 'time', 'dfn', 'wbr', 'ruby', 'rt', 'rp', 'bdi', 'bdo',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'img', 'input',
]);

const GLOBAL_ALLOWED_ATTRS = new Set([
  'classname',
  'class',
  'id',
  'title',
  'lang',
  'dir',
  'role',
]);

const TAG_ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'rel', 'target']),
  img: new Set(['src', 'alt', 'width', 'height', 'loading', 'decoding']),
  th: new Set(['align', 'valign', 'colspan', 'rowspan', 'scope', 'headers']),
  td: new Set(['align', 'valign', 'colspan', 'rowspan', 'scope', 'headers']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  ol: new Set(['start', 'reversed', 'type']),
  li: new Set(['value']),
  details: new Set(['open']),
  input: new Set(['type', 'checked', 'disabled']),
  time: new Set(['datetime']),
  q: new Set(['cite']),
  blockquote: new Set(['cite']),
};

const SAFE_ARIA_OR_DATA_ATTR = /^(?:aria|data)(?:[A-Z-][a-zA-Z0-9-]*)$/;
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);base64,/i;
const CONTROL_WS_RE = /[\u0000-\u0020\u00A0\u200B-\u200D\uFEFF]/g;
const WORKSPACE_SCHEME_RE = /^workspace:(?:\/\/)?/i;
const SAFE_SCHEME_RE = /^(https?|mailto|tel):/i;

function isAllowedAttr(tag: string, key: string): boolean {
  const lower = key.toLowerCase();
  if (lower.startsWith('on')) return false;
  if (GLOBAL_ALLOWED_ATTRS.has(lower)) return true;
  if (SAFE_ARIA_OR_DATA_ATTR.test(key)) return true;
  return Boolean(TAG_ALLOWED_ATTRS[tag]?.has(lower));
}

export function rehypeSanitizePlugin() {
  return (tree: any) => {
    function sanitize(node: any) {
      if (!node || !Array.isArray(node.children)) return;

      node.children = node.children.filter((child: any) => {
        if (child.type !== 'element') return true;
        const tag = String(child.tagName || '').toLowerCase();
        if (!ALLOWED_HTML_TAGS.has(tag)) return false;
        if (tag === 'input') {
          return String(child.properties?.type || '').toLowerCase() === 'checkbox';
        }
        return true;
      });

      for (const child of node.children) {
        if (child.type === 'element' && child.properties) {
          const tag = String(child.tagName || '').toLowerCase();
          const props = child.properties;
          for (const key of Object.keys(props)) {
            if (!isAllowedAttr(tag, key)) {
              delete props[key];
              continue;
            }
            const lower = key.toLowerCase();
            if (lower === 'href' || lower === 'src' || lower === 'cite') {
              const value = props[key];
              if (typeof value !== 'string' || !safeUrlTransform(value, lower)) {
                delete props[key];
              }
            }
          }
        }
        sanitize(child);
      }
    }

    sanitize(tree);
  };
}

export const safeUrlTransform = (url: string, key?: string): string => {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  const normalized = trimmed.replace(CONTROL_WS_RE, '');
  // The chat's own display scheme. It never causes a network fetch: the
  // renderer resolves it against the current chat workspace and sandboxes any
  // resulting HTML. Keep the original value so encoded filenames survive.
  if (WORKSPACE_SCHEME_RE.test(trimmed)) return trimmed;
  if (normalized.startsWith('#') || normalized.startsWith('/') || normalized.startsWith('./') || normalized.startsWith('../')) {
    return normalized;
  }
  if (SAFE_SCHEME_RE.test(normalized)) {
    return normalized;
  }
  // Raster data images belong in `src` only.
  if (key === 'src' && SAFE_DATA_IMAGE.test(normalized)) {
    return normalized;
  }
  return '';
};
