/**
 * Repairs never rewrite the document. Each phase returns a list of
 * `Splice`s computed against one snapshot of the text, and the snapshot is
 * only mutated once, at the end of the phase. That makes the phases
 * order-independent (every offset was measured against the same string),
 * idempotent (a repair that has nothing to do returns no splice) and cheap
 * (untouched bytes are copied verbatim, never re-serialised).
 */

export interface Splice {
  start: number;
  end: number;
  text: string;
  /** `fence.*` | `table.*` | `text.*` | `math.*` — decides overlap priority. */
  id: string;
}

/** Lower number wins when two splices overlap. */
const PRIORITY: Record<string, number> = {
  fence: 0,
  table: 1,
  text: 2,
  math: 3,
};

function priorityOf(id: string): number {
  const dot = id.indexOf('.');
  const head = dot === -1 ? id : id.slice(0, dot);
  return PRIORITY[head] ?? 99;
}

/**
 * Adds a splice, dropping it when it collides with something higher priority.
 * A repair that would rewrite bytes another repair already claimed is a bug in
 * the repair, not in this function — the priority order encodes who owns what.
 */
export function addSplice(target: Splice[], splice: Splice): void {
  if (splice.start === splice.end && splice.text === '') return;
  const mine = priorityOf(splice.id);

  for (let i = target.length - 1; i >= 0; i -= 1) {
    const other = target[i];
    const overlaps = splice.start < other.end && other.start < splice.end;
    if (!overlaps) continue;

    if (priorityOf(other.id) <= mine) return;
    target.splice(i, 1);
  }

  target.push(splice);
}

/**
 * Applies splices in one pass. Overlaps are resolved by first-wins on the
 * sorted order, so a caller that skipped `addSplice` still cannot produce
 * interleaved garbage.
 */
export function applySplices(source: string, splices: readonly Splice[]): string {
  if (splices.length === 0) return source;

  const ordered = [...splices].sort((a, b) =>
    a.start === b.start ? b.end - a.end : a.start - b.start
  );

  let out = '';
  let cursor = 0;

  for (const splice of ordered) {
    const start = Math.max(0, Math.min(splice.start, source.length));
    const end = Math.max(start, Math.min(splice.end, source.length));
    if (start < cursor) continue; // overlaps a splice already applied
    out += source.slice(cursor, start);
    out += splice.text;
    cursor = end;
  }

  out += source.slice(cursor);
  return out;
}
