/**
 * Table repair.
 *
 * Operates on lexer-produced `TableBlock`s whose rows are already split with
 * pipes inside `$...$` and backtick spans treated as literal.
 */

import { addSplice, type Splice } from '../splice';
import type { MarkdownDocument } from '../types';

/**
 * A row that looks like a LaTeX matrix or array environment.
 * `&` by itself is a normal conjunction (e.g. AT&T, R&D) and must not prevent table repair.
 */
const LATEX_ROW_HINT = /(?:\\begin\{(?:matrix|pmatrix|bmatrix|vmatrix|Vmatrix|array)\}|\\end\{(?:matrix|pmatrix|bmatrix|vmatrix|Vmatrix|array)\}|\\\\\s*$)/;
const ASCII_LETTER_RE = /[a-zA-Z]/;

function buildTableRow(cells: string[]): string {
  return `| ${cells.join(' | ')} |`;
}


/**
 * Replaces `|` and `\|` inside `$...$` math spans of a table cell with GFM-safe
 * LaTeX equivalents (`\vert` / `\Vert`) so remark-gfm never splits `$|x|$`,
 * `$\|v\|$`, or `$P(A|B)$` into broken columns. Code spans stay untouched.
 */
function escapeMathPipesInCell(cell: string): string {
  if (!cell.includes('|') || !cell.includes('$')) return cell;
  let out = '';
  let i = 0;
  let inMath = false;
  let inCode = false;
  const len = cell.length;

  while (i < len) {
    const ch = cell[i];
    if (ch === '\\' && i + 1 < len) {
      if (inMath && cell[i + 1] === '|') {
        const nextChar = cell[i + 2] ?? '';
        out += ASCII_LETTER_RE.test(nextChar) ? '\\Vert ' : '\\Vert';
        i += 2;
        continue;
      }
      out += ch + cell[i + 1];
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
    if (ch === '|' && inMath && !inCode) {
      const nextChar = cell[i + 1] ?? '';
      out += ASCII_LETTER_RE.test(nextChar) ? '\\vert ' : '\\vert';
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  return out;
}

export function repairTables(doc: MarkdownDocument): Splice[] {
  const splices: Splice[] = [];

  for (const block of doc.blocks) {
    if (block.kind !== 'table') continue;
    if (block.rows.length < 2) continue;
    if (block.rows.some((row) => LATEX_ROW_HINT.test(row.line.text))) continue;
    if (!block.rows.some((row) => row.cells.length >= 2)) continue;

    const columnCount = block.columnCount;
    if (columnCount < 2) continue;

    for (const row of block.rows) {
      const isDelimiter =
        block.delimiterIndex !== null && block.rows[block.delimiterIndex] === row;
      const needsPad = row.cells.length !== columnCount;
      const needsPipes = !row.leadingPipe || !row.trailingPipe;

      const rawCells = row.cells.slice(0, columnCount);
      const cells = isDelimiter
        ? rawCells
        : rawCells.map(escapeMathPipesInCell);
      const mathPipesChanged = !isDelimiter && cells.some((c, idx) => c !== rawCells[idx]);

      if (!needsPad && !needsPipes && !mathPipesChanged) continue;

      while (cells.length < columnCount) cells.push(isDelimiter ? '---' : '');

      addSplice(splices, {
        start: row.line.start,
        end: row.line.contentEnd,
        text: buildTableRow(cells),
        id: 'table.pad',
      });
    }

    // Insert missing delimiter row; without it GFM renders the block as a paragraph of pipes.
    if (block.delimiterIndex === null) {
      const first = block.rows[0].line;
      addSplice(splices, {
        start: first.contentEnd,
        end: first.contentEnd,
        text: `\n${buildTableRow(new Array(columnCount).fill('---'))}`,
        id: 'table.delimiter',
      });
    }
  }

  return splices;
}

