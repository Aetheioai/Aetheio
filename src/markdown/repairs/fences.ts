/**
 * Fence repair. Weaker models break fences in two ways that used to cost the
 * reader the whole answer:
 *
 *   1. They wrap an equation in ```latex or ```math, so the LaTeX reaches the
 *      code renderer and the user sees raw `$$…$$` source instead of an
 *      equation.
 *   2. They open a fence before the equation and never close it, so every
 *      heading, paragraph and table after it is swallowed into one long code
 *      block — the reply reads as source code.
 *
 * Both are repairs, never inventions: the fence is dropped and the text is
 * handed back to the markdown pipeline exactly as written. A fence that holds
 * real code is left untouched, because for those the code block *is* the
 * correct render.
 *
 * Because the lexer already decided where the fence ends, a fence carrying
 * `title="App.tsx"` can no longer desynchronise the count, and a `$$` inside a
 * bash fence can no longer be mistaken for an unclosed equation.
 */

import { fenceLanguage } from '../fenceInfo';
import { addSplice, type Splice } from '../splice';
import type { FenceBlock, FenceDecision, MarkdownDocument } from '../types';

const MATH_FENCE_LANGS = new Set([
  'latex', 'tex', 'math', 'maths', 'katex', 'align', 'equation', 'amsmath', 'mhchem',
]);

const MARKDOWN_FENCE_LANGS = new Set(['markdown', 'md']);

/**
 * Dedicated text-document fence languages. These never render as code — they
 * render in the clean TextBlock (email copy, letters, messages).
 */
export const TEXT_BLOCK_LANGUAGES = new Set([
  'email', 'copy', 'copywriting', 'message', 'letter',
  'text', 'txt', 'plain', 'plaintext', 'prose',
  'mail', 'subject', 'content', 'quote',
]);

/**
 * Anything that reads as source rather than prose. Used to veto a prose
 * verdict, so a wordy function body is never unwrapped.
 */
export const CODE_SIGNATURE =
  /(;\s*$|{\s*$|^\s*(function|const|let|var|def|class|import|from|export|if|for|while|return|public|private|#include)\b|=>|:=|```|#\{|\$\{|<\?php|#!\/)/m;

/**
 * A bare bullet or numbered list. The old heuristic missed this, so a
 * ```markdown fence holding nothing but a list stayed a code block.
 */
const LIST_SIGNATURE = /(^|\n)[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;

const FREEZE_MIN_CHARS = 120;
const PROSE_MATH_RE = /\$\$|\\begin\{|\\frac|\\sqrt|\\sum|\\int/;
const PROSE_HEADING_RE = /(^|\n)\s{0,3}#{2,6}\s+\S/;
const PROSE_QUOTE_RE = /(^|\n)\s{0,3}>\s/;
const PROSE_TABLE_RE = /(^|\n)\s*\|[^\n]*\|/;
const UNICODE_LETTER_RE = /\p{L}/u;
const PARAGRAPH_BREAK_RE = /\n\s*\n/;
const WHITESPACE_SPLIT_RE = /\s+/;

function looksLikeProseMarkdown(body: string): boolean {
  const hasMath = PROSE_MATH_RE.test(body);
  const hasHeading = PROSE_HEADING_RE.test(body);
  const hasQuoteOrTable = PROSE_QUOTE_RE.test(body) || PROSE_TABLE_RE.test(body);
  const hasList = LIST_SIGNATURE.test(body);

  let letters = 0;
  for (const char of body) {
    if (UNICODE_LETTER_RE.test(char)) letters += 1;
  }
  const ratio = letters / Math.max(body.length, 1);

  if (ratio >= 0.35 && (hasMath || hasHeading || hasQuoteOrTable || hasList)) return true;
  // 60 chars (not 120): a two-paragraph greeting is short and still prose.
  return body.split(PARAGRAPH_BREAK_RE).length >= 2 && body.length >= 60 && ratio >= 0.6;
}

const INNER_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const INNER_FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

/**
 * Removes fenced blocks from a fence body, leaving the text around them. Used
 * to tell an outer wrapper (prose + a real code block inside) from a code
 * listing; the lexer treats inner markers as content until a matching close.
 */
function withoutInnerFences(body: string): string {
  const kept: string[] = [];
  let marker: { char: string; len: number } | null = null;

  for (const line of body.split('\n')) {
    if (!marker) {
      const open = INNER_FENCE_OPEN_RE.exec(line);
      if (open) {
        marker = { char: open[1][0], len: open[1].length };
        continue;
      }
      kept.push(line);
      continue;
    }

    const close = INNER_FENCE_CLOSE_RE.exec(line);
    if (close && close[1][0] === marker.char && close[1].length >= marker.len) {
      marker = null;
    }
  }

  return kept.join('\n');
}

function hasProseWords(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || CODE_SIGNATURE.test(trimmed)) return false;
  return trimmed.split(WHITESPACE_SPLIT_RE).length >= 4;
}

function hasInnerFence(body: string): boolean {
  return withoutInnerFences(body).trim() !== body.trim();
}

/**
 * When a wrapper fence holds an inner code block, the lexer closes the outer
 * fence at the inner block's closing marker. The model's real outer close is
 * the empty, unterminated fence left at EOF. Returns that block when present.
 */
function trailingEmptyFenceAfter(
  doc: MarkdownDocument,
  block: FenceBlock
): FenceBlock | null {
  const last = doc.blocks[doc.blocks.length - 1];
  if (!last || last.kind !== 'fence' || last === block) return null;
  if (last.start <= block.start || last.closed || last.info.trim()) return null;
  if (last.endLine !== doc.lines.length - 1) return null;
  if (doc.text.slice(last.bodyStart, last.bodyEnd).trim()) return null;
  return last;
}

/**
 * Code or prose? A tag settles it. An untagged fence is code unless it carries
 * a code signature (which vetoes prose) or reads like markdown. A fence whose
 * body wraps a real fenced block is a wrapper when prose sits outside that
 * inner block.
 */
function classifyFence(info: string, body: string): FenceDecision {
  const lang = fenceLanguage(info);

  if (MATH_FENCE_LANGS.has(lang)) return 'prose';
  if (TEXT_BLOCK_LANGUAGES.has(lang)) return 'code';

  if (MARKDOWN_FENCE_LANGS.has(lang)) {
    const trimmed = body.trim();
    if (!trimmed) return 'code';
    // A markdown fence is prose by definition. Keep it only when the body is a
    // code listing: a code signature outside any inner fenced block.
    if (!CODE_SIGNATURE.test(trimmed)) return 'prose';
    const outside = withoutInnerFences(trimmed).trim();
    if (!outside) return 'code';
    return CODE_SIGNATURE.test(outside) ? 'code' : 'prose';
  }

  if (lang) return 'code';

  const trimmed = body.trim();
  if (!trimmed) return 'code';

  const outside = withoutInnerFences(trimmed).trim();
  if (outside !== trimmed && hasProseWords(outside)) return 'prose';

  if (CODE_SIGNATURE.test(trimmed)) return 'code';
  return looksLikeProseMarkdown(trimmed) ? 'prose' : 'code';
}

interface FenceRepairOptions {
  /**
   * True on the last pass of a finished message: an open code fence gets a
   * closing marker appended so the block mounts. Never true while streaming —
   * appending a marker to a growing message is what produced stray fences.
   */
  final: boolean;
  /**
   * While streaming, an open fence shorter than FREEZE_MIN_CHARS stays code
   * until there is enough body to judge, so it cannot flip code ↔ prose on
   * every tick. A finished message is classified immediately.
   */
  streaming?: boolean;
}

function decisionFor(
  doc: MarkdownDocument,
  block: FenceBlock,
  body: string,
  streaming: boolean
): FenceDecision {
  const frozen = doc.fenceDecisions.get(block.start);
  if (frozen) return frozen;

  const provisional = streaming && !block.closed && body.trim().length < FREEZE_MIN_CHARS;
  if (provisional) return 'code';

  const decision = classifyFence(block.info, body);
  doc.fenceDecisions.set(block.start, decision);
  return decision;
}

export function repairFences(doc: MarkdownDocument, options: FenceRepairOptions): Splice[] {
  const splices: Splice[] = [];
  const text = doc.text;
  const consumed = new Set<number>();

  for (const block of doc.blocks) {
    if (block.kind !== 'fence' || consumed.has(block.start)) continue;

    const body = text.slice(block.bodyStart, block.bodyEnd);
    const decision = decisionFor(doc, block, body, options.streaming === true);

    if (decision === 'prose') {
      // Drop the opening line, including its terminator.
      addSplice(splices, { start: block.start, end: block.bodyStart, text: '', id: 'fence.unwrap' });

      if (block.closed && block.closeLine !== null) {
        let closeLine = block.closeLine;

        // A wrapper around a real fenced block closes early at the inner
        // marker. Remove the trailing empty fence instead, leaving the inner
        // opener and its real close intact.
        if (hasInnerFence(body)) {
          const trailing = trailingEmptyFenceAfter(doc, block);
          if (trailing) {
            closeLine = trailing.startLine;
            consumed.add(trailing.start);
          }
        }

        const close = doc.lines[closeLine];
        // Drop the closing line, including its terminator, so the body is left
        // as ordinary markdown rather than a block with a dangling marker.
        addSplice(splices, {
          start: close.start,
          end: close.end,
          text: '',
          id: 'fence.unwrap-close',
        });
      }
      continue;
    }

    // A code fence that never closed: close it once, on the final pass, and
    // only when it really is the end of the document.
    if (options.final && !block.closed && block.endLine === doc.lines.length - 1) {
      const alreadyTerminated = text.endsWith('\n');
      addSplice(splices, {
        start: text.length,
        end: text.length,
        text: `${alreadyTerminated ? '' : '\n'}${block.markerChar.repeat(block.markerLen)}`,
        id: 'fence.close',
      });
    }
  }

  return splices;
}
