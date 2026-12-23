/**
 * Streaming segmentation.
 *
 * A segment boundary is a blank line that terminates a *closed* block. That is
 * the whole rule, and it is what makes the output prefix-stable: given text A
 * that is a prefix of B, `segments(B)` starts with `segments(A)` exactly.
 *
 * Lists and tables are single blocks and therefore never split mid-block: a
 * list item boundary is a single newline, not a blank line, and a table row
 * boundary is likewise a single newline.
 */

import { lexMarkdown } from './lexer';

export function splitStreamingMarkdown(text: string): { segments: string[]; tail: string } {
  if (!text) return { segments: [], tail: '' };

  const { boundaries } = lexMarkdown(text);
  if (boundaries.length === 0) return { segments: [], tail: text };

  const segments: string[] = [];
  let previous = 0;

  for (const boundary of boundaries) {
    if (boundary <= previous) continue;
    segments.push(text.slice(previous, boundary));
    previous = boundary;
  }

  return { segments, tail: text.slice(previous) };
}
