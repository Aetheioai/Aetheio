/**
 * Character- and line-level hygiene.
 *
 * None of this is markdown syntax; it is the debris that small models emit
 * around it — byte-order marks, zero-width joiners, bidi overrides, non-breaking
 * spaces, four-space-indented bullets and `#Heading` with no space. Each of
 * these silently changes how CommonMark parses the following lines, which is
 * why they are repaired before anything structural runs.
 */

import { addSplice, type Splice } from '../splice';
import type { ListBlock, MarkdownDocument } from '../types';

const BOM = /^\uFEFF/;
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const CRLF_RE = /\r\n?/g;
const NBSP_RE = /\u00A0/g;

/**
 * P0. Runs on the raw string, before any offset is computed, so every later
 * phase sees a document whose line endings and character set are predictable.
 */
export function normalizeUnicode(text: string): string {
  if (!text) return text;
  return text
    .replace(CRLF_RE, '\n')
    .replace(BOM, '')
    .replace(ZERO_WIDTH, '')
    .replace(BIDI, '')
    .replace(CONTROL, '')
    .replace(NBSP_RE, ' ');
}

/** `#Heading` — a heading the model forgot to space. */
const HEADING_NO_SPACE_RE = /^ {0,3}(#{1,6})(?=[^\s#])/;
/** C preprocessor directives, which must never become headings. */
const DIRECTIVE_RE = /^ {0,3}#(?:include|define|if|ifdef|ifndef|endif|else|elif|pragma|undef|import|error|line)\b/;
const HEADING_START_RE = /^[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0980-\u09FF\u4E00-\u9FFF]/;
const LEADING_WS_RE = /^[ \t]*/;
const LONG_LINE_SKIP_RE = /[`|<]/;
const LONG_TOKEN_RE = /\S{200,}/;
const SENTENCE_END_RE = /[.!?\u3002\uFF01\uFF1F]/;
const WHITESPACE_RE = /\s/;
const BOLD_FORBIDDEN_INNER_RE = /[*`$<>]/;
const BR_SPAM_RE = /(?:<br\s*\/?>\s*){3,}/i;
const BR_SPAM_GLOBAL_RE = /(?:<br\s*\/?>\s*){3,}/gi;

const UNICODE_BULLETS = new Set(['\u2022', '\u2013', '\u2014']);

function leadingWhitespace(line: string): string {
  return LEADING_WS_RE.exec(line)?.[0] ?? '';
}

/**
 * A wall of text with no paragraph breaks. Only split when the line is
 * obviously prose: a long unbroken token, a pipe or a backtick means it could
 * be a URL, a table row or code, and splitting those would make it worse.
 */
function splitLongParagraph(line: string): string | null {
  if (line.length < 4000) return null;
  if (LONG_LINE_SKIP_RE.test(line)) return null;
  if (LONG_TOKEN_RE.test(line)) return null;

  let out = '';
  let sinceBreak = 0;
  let breaks = 0;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    out += char;
    sinceBreak += 1;

    if (breaks >= 8) continue;
    if (sinceBreak < 900) continue;
    if (!SENTENCE_END_RE.test(char)) continue;
    if (!WHITESPACE_RE.test(line[i + 1] ?? '')) continue;

    out += '\n\n';
    sinceBreak = 0;
    breaks += 1;
  }

  return breaks > 0 ? out : null;
}

const CLOSING_PUNCT_RE = /[)"'”’\]}%!?.,;:。，！？）】」』》]$/;
const LETTER_OR_DIGIT_RE = /^[\p{L}\p{N}]/u;

/**
 * CommonMark refuses to close `**bold**` when closing punctuation immediately
 * precedes `**` and a letter/CJK/Indic glyph immediately follows it
 * (e.g. `**"hello"**world`, `**৫০%**এর`, `**foo (bar)**baz`). Convert only
 * those broken plain-text spans outside code/math into `<strong>…</strong>`.
 */
function repairBoldPunctuationBoundaries(line: string): string | null {
  if (!line.includes('**')) return null;

  let out = '';
  let changed = false;
  let i = 0;
  let inCode = false;
  let inMath = false;
  const len = line.length;

  while (i < len) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < len) {
      out += ch + line[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`' && !inMath) {
      inCode = !inCode;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '$' && !inCode) {
      inMath = !inMath;
      out += ch;
      i += 1;
      continue;
    }
    if (!inCode && !inMath && ch === '*' && line[i + 1] === '*' && line[i + 2] !== '*') {
      const close = line.indexOf('**', i + 2);
      if (close > i + 2) {
        const inner = line.slice(i + 2, close);
        const after = line.slice(close + 2);
        if (
          inner.trim() === inner &&
          !BOLD_FORBIDDEN_INNER_RE.test(inner) &&
          CLOSING_PUNCT_RE.test(inner) &&
          LETTER_OR_DIGIT_RE.test(after)
        ) {
          out += `<strong>${inner}</strong>`;
          changed = true;
          i = close + 2;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }

  return changed ? out : null;
}

export function repairText(doc: MarkdownDocument): Splice[] {
  const splices: Splice[] = [];

  for (const block of doc.blocks) {
    // H1 is never correct in a conversational reply: the page already has a
    // title, and the prompt bans it. Demote rather than promote.
    if (block.kind === 'heading') {
      if (block.level !== 1) continue;
      const indent = leadingWhitespace(block.line.text).length;
      const hashStart = block.start + indent;
      addSplice(splices, {
        start: hashStart,
        end: hashStart + block.level,
        text: '##',
        id: 'text.h1-demote',
      });
      continue;
    }

    if (block.kind === 'list') {
      repairListBlock(doc, block, splices);
      continue;
    }

    if (block.kind !== 'paragraph') continue;

    for (const line of block.lines) {
      // `#Heading` → `# Heading`. A single hash is demoted at the same time, so
      // the result agrees with what the heading pass does to `# Heading`.
      const headingMatch = HEADING_NO_SPACE_RE.exec(line.text);
      if (headingMatch && !DIRECTIVE_RE.test(line.text)) {
        const rest = line.text.slice(headingMatch[0].length);
        const looksLikeHeading = HEADING_START_RE.test(rest);
        if (looksLikeHeading) {
          const hashes = headingMatch[1];
          const hashStart = line.start + headingMatch[0].length - hashes.length;
          addSplice(splices, {
            start: hashStart,
            end: line.start + headingMatch[0].length,
            text: `${hashes.length === 1 ? '##' : hashes} `,
            id: 'text.heading-space',
          });
          continue;
        }
      }

      // `<br><br><br>` spam. A single `<br>` is a legitimate line break and is
      // left to the HTML renderer.
      if (line.text.includes('<') && BR_SPAM_RE.test(line.text)) {
        addSplice(splices, {
          start: line.start,
          end: line.contentEnd,
          text: line.text.replace(BR_SPAM_GLOBAL_RE, '\n\n'),
          id: 'text.br-spam',
        });
        continue;
      }

      const split = splitLongParagraph(line.text);
      if (split) {
        addSplice(splices, {
          start: line.start,
          end: line.contentEnd,
          text: split,
          id: 'text.long-line',
        });
        continue;
      }

      const boldFixed = repairBoldPunctuationBoundaries(line.text);
      if (boldFixed) {
        addSplice(splices, {
          start: line.start,
          end: line.contentEnd,
          text: boldFixed,
          id: 'text.bold-boundary',
        });
      }
    }
  }

  return splices;
}

function repairListBlock(doc: MarkdownDocument, block: ListBlock, splices: Splice[]): void {
  for (const item of block.items) {
    const indent = doc.text.slice(item.start, item.markerStart);

    // Four-space-indented bullets become indented code blocks in CommonMark,
    // which is the single most common way a small model loses a whole list.
    if (indent.length >= 4 || indent.includes('\t')) {
      addSplice(splices, { start: item.start, end: item.markerStart, text: '  ', id: 'text.list-indent' });
    }

    const marker = item.marker;

    if (UNICODE_BULLETS.has(marker)) {
      addSplice(splices, {
        start: item.markerStart,
        end: item.markerStart + marker.length,
        text: '-',
        id: 'text.list-bullet',
      });
    } else if (item.ordered && marker.endsWith(')')) {
      addSplice(splices, {
        start: item.markerStart,
        end: item.markerStart + marker.length,
        text: `${marker.slice(0, -1)}.`,
        id: 'text.list-paren',
      });
    }

    // `-item` with no space is not a list item at all.
    const after = doc.text[item.markerStart + marker.length];
    if (after !== undefined && after !== ' ' && after !== '\t' && after !== '\n') {
      addSplice(splices, {
        start: item.markerStart + marker.length,
        end: item.markerStart + marker.length,
        text: ' ',
        id: 'text.list-space',
      });
    }
  }
}
