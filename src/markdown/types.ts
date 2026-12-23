/**
 * Structural types for the markdown pipeline.
 *
 * The point of this module is that every consumer — fence repair, table
 * repair, text normalisation, math normalisation and streaming segmentation —
 * asks the *same* lexer what a fence is.
 */

type BlockKind =
  | 'blank'
  | 'paragraph'
  | 'heading'
  | 'hr'
  | 'html'
  | 'fence'
  | 'displayMath'
  | 'table'
  | 'list'
  | 'blockquote';

export type FenceDecision = 'code' | 'prose';

/** One physical line. `text` never contains a line terminator. */
export interface Line {
  /** Offset of the first character. */
  start: number;
  /** Just past the last content character (excludes `\r` and `\n`). */
  contentEnd: number;
  /** Just past the terminator — equal to the next line's `start`. */
  end: number;
  text: string;
}

interface BlockBase {
  kind: BlockKind;
  /** First character of the block. */
  start: number;
  /** Just past the last *content* character — never includes a trailing newline. */
  end: number;
  startLine: number;
  endLine: number;
}

interface BlankBlock extends BlockBase {
  kind: 'blank';
  /** Number of consecutive empty lines folded into this block. */
  count: number;
}

export interface ParagraphBlock extends BlockBase {
  kind: 'paragraph';
  lines: Line[];
}

export interface HeadingBlock extends BlockBase {
  kind: 'heading';
  level: 1 | 2 | 3 | 4 | 5 | 6;
  /** Heading text with surrounding hashes removed. */
  text: string;
  line: Line;
}

interface HrBlock extends BlockBase {
  kind: 'hr';
  line: Line;
}

export interface HtmlBlock extends BlockBase {
  kind: 'html';
  tag: string;
  lines: Line[];
}

export interface FenceBlock extends BlockBase {
  kind: 'fence';
  /** False when the document ends inside the fence. Never guessed. */
  closed: boolean;
  markerChar: '`' | '~';
  markerLen: number;
  /** Leading spaces on the opening line (0–3 outside a list item). */
  openIndent: number;
  /** Full info string, trimmed. `tsx title="App.tsx"` keeps its meta. */
  info: string;
  /** Range of the language token only, so a repair can rewrite it in place. */
  infoStart: number;
  infoEnd: number;
  bodyStart: number;
  bodyEnd: number;
  closeLine: number | null;
  /** Language token, lowercased, as written. Empty for a bare fence. */
  lang: string;
}

export interface DisplayMathBlock extends BlockBase {
  kind: 'displayMath';
  closed: boolean;
  bodyStart: number;
  bodyEnd: number;
  /** `$$ x = 1` — content shares the opening delimiter's line. */
  openLineInline: boolean;
  /** `... x = 1 $$` — content shares the closing delimiter's line. */
  closeLineInline: boolean;
}

export interface TableRow {
  line: Line;
  /** Trimmed cell text. Escaped pipes stay escaped. */
  cells: string[];
  leadingPipe: boolean;
  trailingPipe: boolean;
}

export interface TableBlock extends BlockBase {
  kind: 'table';
  rows: TableRow[];
  /** Index of the delimiter row, or null when the model omitted it. */
  delimiterIndex: number | null;
  columnCount: number;
}

export interface ListItem {
  start: number;
  end: number;
  marker: string;
  ordered: boolean;
  markerStart: number;
  /** First character after the marker and its following spaces. */
  contentStart: number;
  indent: number;
}

export interface ListBlock extends BlockBase {
  kind: 'list';
  ordered: boolean;
  items: ListItem[];
}

export interface BlockquoteBlock extends BlockBase {
  kind: 'blockquote';
  depth: number;
  /** Lowercased `[!KEY]` from the first line, when present. */
  alertKey: string | null;
  lines: Line[];
}

export type Block =
  | BlankBlock
  | ParagraphBlock
  | HeadingBlock
  | HrBlock
  | HtmlBlock
  | FenceBlock
  | DisplayMathBlock
  | TableBlock
  | ListBlock
  | BlockquoteBlock;

export interface LexOptions {
  mode?: 'final' | 'streaming';
  /**
   * Fence classifications frozen by an earlier pass. Keyed by the opening
   * fence's `start` offset. A frozen decision always wins, which is what stops
   * a streaming block from flipping between code and prose as it grows.
   */
  fenceDecisions?: ReadonlyMap<number, FenceDecision>;
}

export interface MarkdownDocument {
  text: string;
  lines: Line[];
  blocks: Block[];
  /** `blank.end` offsets that terminate a closed block. Streaming segments. */
  boundaries: number[];
  fenceDecisions: Map<number, FenceDecision>;
}
