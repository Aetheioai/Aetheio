/**
 * Rehype plugin for `==highlight==` (<mark>) and `x^2^` (<sup>). Runs at the
 * rehype stage so code spans, fences, and KaTeX output stay literal.
 * Single-tilde subscript (`H~2~O`) is excluded because remark-gfm owns `~text~`.
 */

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
  properties?: Record<string, unknown>;
};

const RE_HIGHLIGHT = /==(?![=\s])([^\n=]{0,119}[^\n=\s])==/g;
const RE_SUPERSCRIPT = /\^(?![\s^])([A-Za-z0-9+\-()]{1,12})\^(?![\w^])/g;

const HAS_LETTER_OR_CJK = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0980-\u09FF\u4E00-\u9FFF]/;

interface InlineToken {
  start: number;
  end: number;
  tag: 'mark' | 'sup';
  inner: string;
}

function tokenizeInlineSyntax(value: string): HastNode[] | null {
  const tokens: InlineToken[] = [];

  const collect = (regex: RegExp, tag: InlineToken['tag'], requireLetter: boolean) => {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(value)) !== null) {
      const inner = match[1];
      if (inner && (!requireLetter || HAS_LETTER_OR_CJK.test(inner))) {
        tokens.push({ start: match.index, end: match.index + match[0].length, tag, inner });
      }
      // Zero-width safety: never spin on an empty match.
      if (regex.lastIndex === match.index) regex.lastIndex++;
    }
  };

  collect(RE_HIGHLIGHT, 'mark', true);
  collect(RE_SUPERSCRIPT, 'sup', false);

  if (tokens.length === 0) return null;

  tokens.sort((a, b) => a.start - b.start);

  const nodes: HastNode[] = [];
  let cursor = 0;
  for (const token of tokens) {
    // Overlapping matches: the earliest token wins, the rest is left as text.
    if (token.start < cursor) continue;
    if (token.start > cursor) {
      nodes.push({ type: 'text', value: value.slice(cursor, token.start) });
    }
    nodes.push({
      type: 'element',
      tagName: token.tag,
      properties: {},
      children: [{ type: 'text', value: token.inner }],
    });
    cursor = token.end;
  }
  if (cursor < value.length) {
    nodes.push({ type: 'text', value: value.slice(cursor) });
  }
  return nodes;
}

export function rehypeInlineSyntaxPlugin() {
  return (tree: HastNode) => {
    const walk = (node: HastNode, insideCode: boolean) => {
      if (!node || !Array.isArray(node.children)) return;

      const next: HastNode[] = [];
      let changed = false;

      for (const child of node.children) {
        const isCodeHost =
          child.type === 'element' &&
          (child.tagName === 'pre' || child.tagName === 'code' || child.tagName === 'kbd');

        if (
          !insideCode &&
          !isCodeHost &&
          child.type === 'text' &&
          typeof child.value === 'string' &&
          child.value.length > 2
        ) {
          const replacement = tokenizeInlineSyntax(child.value);
          if (replacement) {
            next.push(...replacement);
            changed = true;
            continue;
          }
        }

        walk(child, insideCode || isCodeHost);
        next.push(child);
      }

      if (changed) node.children = next;
    };

    walk(tree, false);
  };
}
