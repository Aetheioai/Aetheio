/**
 * The pipeline. One lexer, six phases, each of which produces range splices
 * against the text it was handed.
 *
 * Order matters, and only in one direction: fences first (they decide what is
 * code, and an unwrapped fence must be gone before anything reads the text),
 * then tables, then text hygiene, then display math, then the LaTeX pass, then
 * widget tags. Every phase re-lexes, so offsets are never carried across a
 * mutation.
 */

import { lexMarkdown } from './lexer';
import { addSplice, applySplices, type Splice } from './splice';
import { repairFences } from './repairs/fences';
import { repairTables } from './repairs/tables';
import { normalizeUnicode, repairText } from './repairs/text';
import { repairDisplayMath } from './repairs/math';
import { canonicalWidgetTag, detectJsonWidget } from './repairs/widgets';
import { repairTrailingWorkspaceDirective } from './repairs/links';
import type { FenceDecision, MarkdownDocument } from './types';

interface PrepareOptions {
  /** While true, an open fence is never force-closed. */
  streaming?: boolean;
  /**
   * Whether this text is the end of the message. Defaults to `!streaming`.
   * Completed segments of a finished message pass `false`: they are already
   * whole blocks, so an "open" fence cannot be sitting at their end.
   */
  final?: boolean;
  /**
   * Injected so this module stays a leaf: the LaTeX heuristic chain lives with
   * the renderer, and calling it here would be a cycle.
   */
  mathPass?: (text: string) => string;
  /** Carried between calls so an open fence cannot flip code ↔ prose. */
  fenceDecisions?: Map<number, FenceDecision>;
}

type Phase = (doc: MarkdownDocument, text: string) => Splice[];

function runPhase(
  text: string,
  decisions: Map<number, FenceDecision>,
  phase: Phase
): string {
  const doc = lexMarkdown(text, { fenceDecisions: decisions });
  const splices = phase(doc, text);
  for (const [offset, decision] of doc.fenceDecisions) decisions.set(offset, decision);
  return applySplices(text, splices);
}

function mathPhase(mathPass: (text: string) => string): Phase {
  return (doc, text) => {
    const splices: Splice[] = [];

    for (const block of doc.blocks) {
      if (
        block.kind === 'fence' ||
        block.kind === 'displayMath' ||
        block.kind === 'html' ||
        block.kind === 'blank'
      ) {
        continue;
      }

      const raw = text.slice(block.start, block.end);
      if (!raw) continue;

      const processed = mathPass(raw);
      if (processed !== raw) {
        addSplice(splices, { start: block.start, end: block.end, text: processed, id: 'math.text' });
      }
    }

    return splices;
  };
}

/** Rewrites only the language token, so `title="App.tsx"` survives. */
function widgetPhase(doc: MarkdownDocument, text: string): Splice[] {
  const splices: Splice[] = [];

  for (const block of doc.blocks) {
    if (block.kind !== 'fence') continue;
    if (!block.info || block.infoEnd <= block.infoStart) continue;

    const body = text.slice(block.bodyStart, block.bodyEnd);
    const resolved = canonicalWidgetTag(block.lang, body) ?? detectJsonWidget(block.lang, body);
    if (!resolved || resolved === block.lang) continue;

    addSplice(splices, {
      start: block.infoStart,
      end: block.infoEnd,
      text: resolved,
      id: 'fence.widget',
    });
  }

  return splices;
}

export function prepareMarkdownDocument(text: string, options: PrepareOptions = {}): string {
  if (!text) return text;

  const decisions = options.fenceDecisions ?? new Map<number, FenceDecision>();
  const final = options.final ?? !options.streaming;
  let current = normalizeUnicode(text);
  if (!current) return current;

  let doc: MarkdownDocument | null = null;
  const runCachedPhase = (phase: Phase) => {
    if (!doc) {
      doc = lexMarkdown(current, { fenceDecisions: decisions });
    }
    const splices = phase(doc, current);
    for (const [offset, decision] of doc.fenceDecisions) decisions.set(offset, decision);
    if (splices.length > 0) {
      current = applySplices(current, splices);
      doc = null;
    }
  };

  runCachedPhase((d) => repairFences(d, { final, streaming: !!options.streaming }));
  runCachedPhase((d) => repairTables(d));
  runCachedPhase((d) => repairText(d));
  runCachedPhase((d) => repairDisplayMath(d));

  if (options.mathPass) {
    runCachedPhase(mathPhase(options.mathPass));
  }

  runCachedPhase(widgetPhase);
  // A finished reply can stop at the output limit mid-directive; the closing
  // parenthesis is the one piece that can be restored without guessing.
  if (final) current = repairTrailingWorkspaceDirective(current);
  return current;
}

export function repairFencesOnly(text: string, final = false): string {
  if (!text) return text;
  return runPhase(normalizeUnicode(text), new Map(), (doc) => repairFences(doc, { final }));
}

export function repairTablesOnly(text: string): string {
  if (!text || !text.includes('|')) return text;
  return runPhase(normalizeUnicode(text), new Map(), (doc) => repairTables(doc));
}
