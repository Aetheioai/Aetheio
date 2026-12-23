/**
 * Display-math repair.
 *
 * remark-math ends a `$$…$$` block only on a line that *starts* with `$$`, so
 * the shape weaker models write —
 *
 *     $$ \begin{aligned}
 *     E &= \gamma mc^2 \\
 *     \end{aligned}$$
 *
 * — never closes. The block then swallows every heading, paragraph and table
 * after it into one giant "equation", KaTeX fails on the merged source, and
 * the reader gets raw LaTeX plus the rest of the answer in an error chip.
 *
 * Because the lexer tracks the delimiter exactly, this module can also do the
 * thing the old parity counter could not: close an unterminated block before
 * the heading, list, table or prose run that plainly ends it, and never touch
 * a `$$` that lives inside a code fence.
 */

import { addSplice, type Splice } from '../splice';
import type { MarkdownDocument } from '../types';

const HEADING_OR_BLOCK_RE = /^ {0,3}(?:#{1,6}[ \t]|`{3,}|~{3,})/;
const BLANK_RE = /^[ \t]*$/;
const LIST_LINE_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(.+)$/;
const TABLE_LINE_RE = /^ {0,3}\|.*\|[ \t]*$/;

const MATH_LINE_RE = /[\\^_={}]|[+*/<>]/;
const WORD_RE = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0980-\u09FF\u4E00-\u9FFF]{2,}/;
const REHOME_MATH_RE = /^(\s*)\$\$([\s\S]*?)\$\$(\s*)$/;
const OPEN_DOLLAR_RE = /^ {0,3}\$\$/;
const WHITESPACE_RE = /\s/;

export function rehomeDisplayMath(block: string): string {
  const match = REHOME_MATH_RE.exec(block);
  if (!match) return block;
  const inner = match[2];
  if (!inner.includes('\n')) return block;
  return `${match[1]}$$\n${inner.trim()}\n$$${match[3]}`;
}

/** Unescaped `{` minus `}` on one line, so a multi-line \text{...} is measurable. */
function braceDelta(line: string): number {
  let depth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char !== '{' && char !== '}') continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && line[j] === '\\'; j -= 1) slashes += 1;
    if (slashes % 2 === 1) continue;
    depth += char === '{' ? 1 : -1;
  }
  return depth;
}

/**
 * A line that plainly belongs to the reply rather than the equation: a list
 * item, a table row, or a run of words with no LaTeX syntax. Only consulted at
 * brace depth 0, so a multi-line `\text{...}` argument is never mistaken for
 * prose.
 */
function looksLikeReplyLine(line: string): boolean {
  if (TABLE_LINE_RE.test(line)) return true;

  const list = LIST_LINE_RE.exec(line);
  if (list) return !MATH_LINE_RE.test(list[1]);

  const trimmed = line.trim();
  if (!trimmed || MATH_LINE_RE.test(trimmed)) return false;
  return WHITESPACE_RE.test(trimmed) && WORD_RE.test(trimmed);
}

export function repairDisplayMath(doc: MarkdownDocument): Splice[] {
  const splices: Splice[] = [];
  const text = doc.text;

  for (const block of doc.blocks) {
    if (block.kind !== 'displayMath') continue;

    if (block.closed) {
      const raw = text.slice(block.start, block.end);
      const fixed = rehomeDisplayMath(raw);
      if (fixed !== raw) {
        addSplice(splices, { start: block.start, end: block.end, text: fixed, id: 'math.rehome' });
      }
      continue;
    }

    // Unterminated. Put the opening delimiter on its own line first, so a
    // second pass sees exactly what this one produced.
    if (block.openLineInline) {
      const openLine = doc.lines[block.startLine];
      const match = OPEN_DOLLAR_RE.exec(openLine.text);
      if (match) {
        const rest = openLine.text.slice(match[0].length);
        if (rest.trim()) {
          addSplice(splices, {
            start: openLine.start + match[0].length,
            end: openLine.contentEnd,
            text: `\n${rest.trim()}`,
            id: 'math.rehome-open',
          });
        }
      }
    }

    // A heading, fence, list, table or plain prose run inside the block means
    // the math ended before it — put the delimiter back there. Only the
    // top-level lines count: `\text{...}` may span lines and contain prose.
    const opener = doc.lines[block.startLine];
    const openerDollar = opener.text.indexOf('$$');
    let braceDepth =
      openerDollar >= 0 ? Math.max(0, braceDelta(opener.text.slice(openerDollar + 2))) : 0;

    let closeBefore = -1;
    for (let index = block.startLine + 1; index <= block.endLine; index += 1) {
      const line = doc.lines[index];
      if (
        braceDepth <= 0 &&
        (HEADING_OR_BLOCK_RE.test(line.text) || looksLikeReplyLine(line.text))
      ) {
        closeBefore = index;
        break;
      }
      braceDepth = Math.max(0, braceDepth + braceDelta(line.text));
    }

    if (closeBefore !== -1) {
      let anchor = closeBefore - 1;
      while (anchor > block.startLine && BLANK_RE.test(doc.lines[anchor].text)) anchor -= 1;
      const at = doc.lines[anchor].contentEnd;
      addSplice(splices, { start: at, end: at, text: '\n$$', id: 'math.close-before-content' });
      continue;
    }

    // Otherwise the block runs to the end of the message. Close it there so the
    // partial equation renders instead of showing raw delimiters.
    const needsNewline = !text.endsWith('\n');
    addSplice(splices, {
      start: text.length,
      end: text.length,
      text: `${needsNewline ? '\n' : ''}$$`,
      id: 'math.close-at-eof',
    });
  }

  return splices;
}
