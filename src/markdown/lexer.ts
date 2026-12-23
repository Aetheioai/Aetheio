/**
 * Single-pass markdown lexer. Fences and display-math blocks are opaque to
 * downstream passes, and non-opaque blocks end at blank lines for streaming
 * prefix stability.
 */

import { fenceLanguage } from './fenceInfo';
import type {
  Block,
  BlockquoteBlock,
  DisplayMathBlock,
  FenceBlock,
  FenceDecision,
  HeadingBlock,
  HtmlBlock,
  LexOptions,
  Line,
  ListBlock,
  ListItem,
  MarkdownDocument,
  ParagraphBlock,
  TableBlock,
  TableRow,
} from './types';

const BLANK_RE = /^[ \t]*$/;
const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
const HEADING_RE = /^( {0,3})(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^ {0,3}>/;
const LIST_RE = /^([ \t]*)([-*+\u2022\u2013\u2014]|\d{1,9}[.)])([ \t]+|$)/;
/** `-item` with no space. Restricted to `-` followed by at least two letters, never digits (negative numbers) or single-letter CLI flags. */
const LIST_TIGHT_RE = /^([ \t]*)(-)(?=[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0980-\u09FF\u4E00-\u9FFF]{2,})/;
const DISPLAY_MATH_RE = /^ {0,3}\$\$/;
const HTML_BLOCK_RE = /^ {0,3}<(details|summary|div|table|pre|svg|figure|section|iframe|video|audio)\b/i;

export function splitLines(text: string): Line[] {
  if (!text) return [];
  const lines: Line[] = [];
  const n = text.length;
  let start = 0;

  while (start < n) {
    let newline = text.indexOf('\n', start);
    const hasNewline = newline !== -1;
    if (!hasNewline) newline = n;

    let contentEnd = newline;
    if (contentEnd > start && text[contentEnd - 1] === '\r') contentEnd -= 1;

    lines.push({
      start,
      contentEnd,
      end: hasNewline ? newline + 1 : n,
      text: text.slice(start, contentEnd),
    });

    if (!hasNewline) break;
    start = newline + 1;
  }

  return lines;
}

function indentWidth(whitespace: string): number {
  let width = 0;
  for (const char of whitespace) width += char === '\t' ? 4 : 1;
  return width;
}

function isBlank(line: string): boolean {
  return BLANK_RE.test(line);
}

function leadingWidth(line: string): number {
  return indentWidth(/^[ \t]*/.exec(line)?.[0] ?? '');
}

interface FenceOpen {
  indent: number;
  markerChar: '`' | '~';
  markerLen: number;
  info: string;
  infoStart: number;
  infoEnd: number;
  lang: string;
}

function matchFenceOpen(line: Line): FenceOpen | null {
  const match = FENCE_OPEN_RE.exec(line.text);
  if (!match) return null;

  const [, indent, marker, rest] = match;
  // A backtick fence's info string may not contain a backtick (CommonMark),
  // which is what keeps ```` ``inline`` ```` inside a paragraph from opening a
  // block.
  if (marker[0] === '`' && rest.includes('`')) return null;

  const info = rest.trim();
  const restStart = line.start + indent.length + marker.length;
  const leading = /^\s*/.exec(rest)?.[0].length ?? 0;
  const token = /^[^\s]*/.exec(rest.slice(leading))?.[0] ?? '';

  return {
    indent: indentWidth(indent),
    markerChar: marker[0] as '`' | '~',
    markerLen: marker.length,
    info,
    infoStart: restStart + leading,
    infoEnd: restStart + leading + token.length,
    lang: fenceLanguage(info),
  };
}

/**
 * A closing fence is the same marker character, at least as long as the
 * opener, with nothing else on the line, and indented no deeper than the
 * opener plus four. That last clause is what fixes the message where the model
 * opened at column 0 and closed at column 4 — the old streaming scanner
 * required column 0 and treated everything after it as unclosed.
 */
function isFenceClose(line: string, open: FenceOpen): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  if (!match) return false;
  const [, indent, marker] = match;
  if (marker[0] !== open.markerChar) return false;
  if (marker.length < open.markerLen) return false;
  return indentWidth(indent) <= open.indent + 4;
}

function findFenceClose(lines: Line[], from: number, open: FenceOpen): number {
  for (let i = from; i < lines.length; i += 1) {
    if (isFenceClose(lines[i].text, open)) return i;
  }
  return -1;
}

/**
 * `$$` opens a display block only when it looks like math. `$$5` in prose is a
 * price, not an equation, and opening a block there would swallow the rest of
 * the reply.
 */
function matchDisplayMathOpen(line: string): string | null {
  const match = DISPLAY_MATH_RE.exec(line);
  if (!match) return null;
  const rest = line.slice(match[0].length);
  if (!rest.trim()) return rest;
  if (rest.includes('$$')) return rest;
  if (/[\\=^_{}]/.test(rest)) return rest;
  return null;
}

function pipeCount(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\') {
      i += 1;
      continue;
    }
    if (line[i] === '|') count += 1;
  }
  return count;
}

/**
 * A table starts when two consecutive lines carry pipes. A pipe-led line or a
 * line with two or more pipes is unambiguous. A single-pipe pair is only a
 * two-column table when both leading cells are bare words — that is what keeps
 * `Use the pipe | operator here` from being promoted while
 * `Name | Score / Ana | 92` is repaired.
 */
function isTableStart(line: string, next: string | undefined): boolean {
  if (next === undefined) return false;

  const pipes = pipeCount(line);
  if (pipes === 0) return false;
  if (pipeCount(next) === 0) return false;

  if (pipes >= 2) return true;
  if (/^ {0,3}\|/.test(line)) return true;

  if (pipeCount(next) !== 1) return false;
  const head = line.split('|')[0].trim();
  const nextHead = next.split('|')[0].trim();
  return (
    head.length > 0 &&
    head.length <= 24 &&
    !/\s/.test(head) &&
    nextHead.length > 0 &&
    nextHead.length <= 24 &&
    !/\s/.test(nextHead)
  );
}

interface ListMarker {
  indent: number;
  marker: string;
  ordered: boolean;
  /** Index within the line where the marker starts. */
  markerOffset: number;
  /** Index within the line of the first content character. */
  contentOffset: number;
}

function matchListMarker(line: string): ListMarker | null {
  const normal = LIST_RE.exec(line);
  if (normal) {
    const [, whitespace, marker, spaces] = normal;
    return {
      indent: indentWidth(whitespace),
      marker,
      ordered: /\d/.test(marker[0]),
      markerOffset: whitespace.length,
      contentOffset: whitespace.length + marker.length + (spaces?.length ?? 0),
    };
  }

  const tight = LIST_TIGHT_RE.exec(line);
  if (tight) {
    const [, whitespace, marker] = tight;
    return {
      indent: indentWidth(whitespace),
      marker,
      ordered: false,
      markerOffset: whitespace.length,
      contentOffset: whitespace.length + marker.length,
    };
  }

  return null;
}

function isBlockStart(line: string, next: string | undefined): boolean {
  return (
    matchFenceOpen({ start: 0, contentEnd: line.length, end: line.length, text: line }) !== null ||
    // Display math must be able to end a running paragraph. Without this, the
    // canonical weak-model shape — "Here is the formula:" followed by a bare
    // `$$` line — is swallowed into the paragraph, so the block is never
    // lexed as math and the closing repair never gets a chance to run.
    matchDisplayMathOpen(line) !== null ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    matchListMarker(line) !== null ||
    isTableStart(line, next) ||
    HTML_BLOCK_RE.test(line)
  );
}

function htmlTagOf(line: string): string | null {
  const match = HTML_BLOCK_RE.exec(line);
  return match ? match[1].toLowerCase() : null;
}

export function lexMarkdown(text: string, options: LexOptions = {}): MarkdownDocument {
  const lines = splitLines(text);
  const blocks: Block[] = [];
  const fenceDecisions = new Map<number, FenceDecision>(options.fenceDecisions ?? []);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (isBlank(line.text)) {
      let j = i;
      while (j + 1 < lines.length && isBlank(lines[j + 1].text)) j += 1;
      blocks.push({
        kind: 'blank',
        count: j - i + 1,
        start: line.start,
        end: lines[j].end,
        startLine: i,
        endLine: j,
      });
      i = j + 1;
      continue;
    }

    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      const closeIndex = findFenceClose(lines, i + 1, fenceOpen);
      const closed = closeIndex !== -1;
      const last = closed ? closeIndex : lines.length - 1;
      const block: FenceBlock = {
        kind: 'fence',
        closed,
        markerChar: fenceOpen.markerChar,
        markerLen: fenceOpen.markerLen,
        openIndent: fenceOpen.indent,
        info: fenceOpen.info,
        infoStart: fenceOpen.infoStart,
        infoEnd: fenceOpen.infoEnd,
        bodyStart: line.end,
        bodyEnd: closed ? lines[closeIndex].start : text.length,
        closeLine: closed ? closeIndex : null,
        lang: fenceOpen.lang,
        start: line.start,
        end: lines[last].contentEnd,
        startLine: i,
        endLine: last,
      };
      blocks.push(block);
      i = last + 1;
      continue;
    }

    const mathRest = matchDisplayMathOpen(line.text);
    if (mathRest !== null) {
      let closeIndex = -1;
      if (mathRest.includes('$$')) {
        closeIndex = i;
      } else {
        for (let j = i + 1; j < lines.length; j += 1) {
          if (/\$\$\s*$/.test(lines[j].text)) {
            closeIndex = j;
            break;
          }
        }
      }
      const closed = closeIndex !== -1;
      const last = closed ? closeIndex : lines.length - 1;
      const block: DisplayMathBlock = {
        kind: 'displayMath',
        closed,
        bodyStart: line.contentEnd,
        bodyEnd: closed ? lines[closeIndex].start : text.length,
        openLineInline: mathRest.trim().length > 0,
        closeLineInline: closed && closeIndex === i,
        start: line.start,
        end: lines[last].contentEnd,
        startLine: i,
        endLine: last,
      };
      blocks.push(block);
      i = last + 1;
      continue;
    }

    if (HR_RE.test(line.text)) {
      blocks.push({ kind: 'hr', line, start: line.start, end: line.contentEnd, startLine: i, endLine: i });
      i += 1;
      continue;
    }

    const heading = HEADING_RE.exec(line.text);
    if (heading) {
      const block: HeadingBlock = {
        kind: 'heading',
        level: heading[2].length as HeadingBlock['level'],
        text: (heading[3] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim(),
        line,
        start: line.start,
        end: line.contentEnd,
        startLine: i,
        endLine: i,
      };
      blocks.push(block);
      i += 1;
      continue;
    }

    const htmlTag = htmlTagOf(line.text);
    if (htmlTag) {
      let j = i;
      if (htmlTag === 'details') {
        for (let k = i; k < lines.length; k += 1) {
          j = k;
          if (/<\/details\s*>/i.test(lines[k].text)) break;
        }
      } else {
        while (j + 1 < lines.length && !isBlank(lines[j + 1].text)) j += 1;
      }
      const block: HtmlBlock = {
        kind: 'html',
        tag: htmlTag,
        lines: lines.slice(i, j + 1),
        start: line.start,
        end: lines[j].contentEnd,
        startLine: i,
        endLine: j,
      };
      blocks.push(block);
      i = j + 1;
      continue;
    }

    if (QUOTE_RE.test(line.text)) {
      let j = i;
      let depth = 0;
      while (j < lines.length && QUOTE_RE.test(lines[j].text)) {
        const markers = /^ {0,3}(>+)/.exec(lines[j].text)?.[1].length ?? 1;
        depth = Math.max(depth, markers);
        j += 1;
      }
      const body = lines.slice(i, j);
      const alertKey = /\[!([A-Za-z]+)\]/.exec(body[0]?.text ?? '')?.[1]?.toLowerCase() ?? null;
      const block: BlockquoteBlock = {
        kind: 'blockquote',
        depth,
        alertKey,
        lines: body,
        start: line.start,
        end: lines[j - 1].contentEnd,
        startLine: i,
        endLine: j - 1,
      };
      blocks.push(block);
      i = j;
      continue;
    }

    const firstMarker = matchListMarker(line.text);
    if (firstMarker) {
      const items: ListItem[] = [];
      let j = i;
      let lastContent = i;

      while (j < lines.length) {
        const current = lines[j];
        if (isBlank(current.text)) break;

        const marker = matchListMarker(current.text);
        if (marker) {
          items.push({
            start: current.start,
            end: current.contentEnd,
            marker: marker.marker,
            ordered: marker.ordered,
            markerStart: current.start + marker.markerOffset,
            contentStart: current.start + marker.contentOffset,
            indent: marker.indent,
          });
          lastContent = j;
          j += 1;
          continue;
        }

        if (leadingWidth(current.text) >= 2) {
          lastContent = j;
          j += 1;
          continue;
        }

        if (
          matchFenceOpen(current) ||
          HEADING_RE.test(current.text) ||
          HR_RE.test(current.text) ||
          QUOTE_RE.test(current.text)
        ) {
          break;
        }

        lastContent = j;
        j += 1;
      }

      const block: ListBlock = {
        kind: 'list',
        ordered: firstMarker.ordered,
        items,
        start: line.start,
        end: lines[lastContent].contentEnd,
        startLine: i,
        endLine: lastContent,
      };
      blocks.push(block);
      i = lastContent + 1;
      continue;
    }

    if (isTableStart(line.text, lines[i + 1]?.text)) {
      const rows: TableRow[] = [];
      let j = i;
      while (j < lines.length) {
        const current = lines[j];
        if (isBlank(current.text) || pipeCount(current.text) === 0) break;
        if (j > i && (matchFenceOpen(current) || HEADING_RE.test(current.text))) break;
        const cells = splitTableRow(current.text);
        rows.push({
          line: current,
          cells: cells.cells,
          leadingPipe: cells.leadingPipe,
          trailingPipe: cells.trailingPipe,
        });
        j += 1;
      }

      const columnCount = rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
      const delimiterIndex = rows.findIndex(
        (row) => row.cells.length > 0 && row.cells.every((cell) => /^:?-{1,}:?$/.test(cell))
      );

      const block: TableBlock = {
        kind: 'table',
        rows,
        delimiterIndex: delimiterIndex === -1 ? null : delimiterIndex,
        columnCount,
        start: line.start,
        end: lines[j - 1].contentEnd,
        startLine: i,
        endLine: j - 1,
      };
      blocks.push(block);
      i = j;
      continue;
    }

    const paragraphLines: Line[] = [line];
    let j = i + 1;
    while (j < lines.length) {
      const current = lines[j];
      if (isBlank(current.text)) break;
      if (isBlockStart(current.text, lines[j + 1]?.text)) break;
      paragraphLines.push(current);
      j += 1;
    }

    const block: ParagraphBlock = {
      kind: 'paragraph',
      lines: paragraphLines,
      start: line.start,
      end: paragraphLines[paragraphLines.length - 1].contentEnd,
      startLine: i,
      endLine: j - 1,
    };
    blocks.push(block);
    i = j;
  }

  /**
   * One boundary per blank line, not one per run. If a run of blank lines were
   * folded into a single boundary, growing it from one line to three would
   * re-slice the segment *before* it — and prefix stability is what lets a
   * completed segment stay frozen while the message grows.
   *
   * A blank line only counts once its terminator has arrived: the last line of
   * a stream is still being written, and `"  "` may yet become a list item.
   */
  const boundaries: number[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block.kind !== 'blank') continue;
    if (index === 0) continue;
    for (let line = block.startLine; line <= block.endLine; line += 1) {
      const current = lines[line];
      if (current.end <= current.contentEnd) continue; // unterminated last line
      boundaries.push(current.end);
    }
  }

  return { text, lines, blocks, boundaries, fenceDecisions };
}

function findMatchingDollar(body: string, from: number): number {
  for (let j = from + 1; j < body.length; j += 1) {
    if (body[j] === '\\') {
      j += 1;
      continue;
    }
    if (body[j] === '$' && body[j - 1] !== ' ' && body[j - 1] !== '\t') {
      if (j + 1 < body.length && /\d/.test(body[j + 1])) {
        continue;
      }
      return j;
    }
  }
  return -1;
}

/**
 * Splits a table row into cells, treating `|` inside a backtick span or a
 * `$…$` span as literal. The old splitter did not, so a cell containing
 * `$E_k$` — or a formula with a pipe in it — shifted every column after it.
 */
export function splitTableRow(line: string): { cells: string[]; leadingPipe: boolean; trailingPipe: boolean } {
  const trimmed = line.trim();
  const leadingPipe = trimmed.startsWith('|');
  const trailingPipe = trimmed.endsWith('|') && !trimmed.endsWith('\\|');

  let body = leadingPipe ? trimmed.slice(1) : trimmed;
  if (trailingPipe) body = body.slice(0, -1);

  const cells: string[] = [];
  let current = '';
  let inCode = false;
  let inMath = false;

  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];

    if (char === '\\' && i + 1 < body.length) {
      current += char + body[i + 1];
      i += 1;
      continue;
    }
    if (char === '`') {
      inCode = !inCode;
      current += char;
      continue;
    }
    if (char === '$' && !inCode) {
      if (inMath) {
        if (body[i - 1] !== ' ' && body[i - 1] !== '\t') {
          inMath = false;
        }
      } else if (
        i + 1 < body.length &&
        body[i + 1] !== ' ' &&
        body[i + 1] !== '\t' &&
        findMatchingDollar(body, i) !== -1
      ) {
        inMath = true;
      }
      current += char;
      continue;
    }
    if (char === '|' && !inCode && !inMath) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }

  cells.push(current.trim());
  return { cells, leadingPipe, trailingPipe };
}
