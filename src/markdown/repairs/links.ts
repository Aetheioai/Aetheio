/**
 * Truncated display-directive repair.
 *
 * A long answer can stop at the model's output limit mid-link. The unfinished
 * `![alt](workspace://path` then renders as raw markdown, and because the
 * inline-directive extractor already counts that path as displayed, the
 * end-of-message card is hidden too, so the file disappears entirely.
 *
 * A workspace link whose path is complete only needs its closing parenthesis.
 * This runs on the finished message, never while streaming, where the closing
 * markdown may still arrive.
 */
import { lexMarkdown } from '../lexer';
import type { Block, MarkdownDocument } from '../types';

const DISPLAY_BLOCK_KINDS = new Set<Block['kind']>(['paragraph', 'heading', 'list', 'blockquote']);

const TRAILING_LINK: RegExp =
  /!?\[[^\]\n]*\]\(\s*(<workspace:[^>\s)]+>?|workspace:[^\s)<>]+)\s*$/i;
const WORKSPACE_HINT_RE = /workspace:/i;

function countBackticksBefore(text: string, end: number): number {
  let count = 0;
  for (let i = 0; i < end; i += 1) {
    if (text.charCodeAt(i) === 96) count += 1;
  }
  return count;
}

/**
 * Appends the missing `)` when the message ends in a workspace image/link
 * directive. The path itself must already be present; a directive cut in the
 * middle of its destination is left alone rather than invented.
 */
export function repairTrailingWorkspaceDirective(text: string): string {
  if (!text || !WORKSPACE_HINT_RE.test(text)) return text;

  const doc: MarkdownDocument = lexMarkdown(text);
  let block: Block | undefined;
  for (let i = doc.blocks.length - 1; i >= 0; i -= 1) {
    if (doc.blocks[i].kind !== 'blank') {
      block = doc.blocks[i];
      break;
    }
  }
  if (!block || !DISPLAY_BLOCK_KINDS.has(block.kind)) return text;

  const blockText = text.slice(block.start, block.end);
  const match = TRAILING_LINK.exec(blockText);
  if (!match) return text;

  // An odd number of backticks before the match means the link is the body of
  // an inline code span, which must stay literal.
  if (countBackticksBefore(blockText, match.index) % 2 === 1) return text;

  const destination = match[1];
  const trimmed = match[0].trimEnd();
  const insertAt = block.start + match.index + trimmed.length;
  const closing = destination.startsWith('<') && !destination.endsWith('>') ? '>)' : ')';

  return text.slice(0, insertAt) + closing + text.slice(insertAt);
}
