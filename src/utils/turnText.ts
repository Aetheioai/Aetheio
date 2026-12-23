/**
 * Splits one streamed turn into its visible answer and its process narration.
 *
 * Models narrate between tool rounds ("I'll build the page next…"). That prose
 * arrives on the same text channel as the reply, so streaming short lead-ins
 * straight into the chat bubble causes them to flash outside the thinking
 * dropdown and then vanish the moment the next tool starts.
 *
 * While a turn has active thinking or tool activity, short unconfirmed prose is
 * staged inside the trail (`liveNote`) until either a tool call commits it in
 * place as a `RoundNote`, or the pass proves it is the real final answer
 * (`pass_end` with no tool calls, or substantial answer structure/length).
 */
import type { RoundNote } from '../types';

interface TurnTextState {
  /** Text written since the last tool round began. */
  segment: string;
  notes: RoundNote[];
  lastToolStep: number | null;
  /** How much of the streamed reasoning is already filed under a round. */
  thoughtAssigned: number;
  /** True once the current open segment is confirmed as the visible final reply. */
  answerPromoted: boolean;
}

interface LiveTurnTextContext {
  hasThought: boolean;
  hasTools: boolean;
  anyToolRunning: boolean;
}

const FINAL_ANSWER_STRUCTURE_RE =
  /(?:^|\n)\s*(?:#{1,6}\s|```|~~~|\$\$|\|[^\n]*\|\n\s*\|?\s*:?-{3,})/;
const DOUBLE_NEWLINE_RE = /\n\s*\n/;

/**
 * Returns true when an open text segment is unmistakably a real final answer
 * rather than a brief 1–2 sentence transitional note between tool calls.
 */
function looksLikeFinalAnswerBody(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  if (trimmed.length >= 260) return true;
  if (trimmed.length >= 140 && DOUBLE_NEWLINE_RE.test(trimmed)) return true;
  if (FINAL_ANSWER_STRUCTURE_RE.test(trimmed)) return true;
  return false;
}

export function createTurnTextState(): TurnTextState {
  return {
    segment: '',
    notes: [],
    lastToolStep: null,
    thoughtAssigned: 0,
    answerPromoted: false,
  };
}

export function appendTurnText(state: TurnTextState, content: string): void {
  state.segment += content;
}

/**
 * Marks the current assistant pass as finished without tool calls, immediately
 * promoting any short final reply (e.g. "Done.") into the visible answer body.
 */
export function confirmTurnPassAnswer(state: TurnTextState): void {
  if (state.segment.trim().length > 0) {
    state.answerPromoted = true;
  }
}

/**
 * Computes what the UI should show in the main answer body (`text`) versus
 * inside the thinking dropdown (`liveNote`) while a turn is streaming.
 */
export function resolveLiveTurnFields(
  state: TurnTextState,
  ctx: LiveTurnTextContext
): { text: string; liveNote?: string } {
  const raw = state.segment;
  const trimmed = raw.trim();
  if (!trimmed) {
    return { text: '', liveNote: undefined };
  }

  // Plain fast chat with no reasoning and no tool activity: stream straight
  // into the chat bubble with zero staging delay.
  const hasTrailContext = ctx.hasThought || ctx.hasTools || state.notes.length > 0;
  if (!hasTrailContext) {
    state.answerPromoted = true;
    return { text: raw, liveNote: undefined };
  }

  // Never leak narration into the main bubble while a tool is actively running.
  if (ctx.anyToolRunning) {
    return { text: '', liveNote: trimmed };
  }

  if (state.answerPromoted) {
    return { text: raw, liveNote: undefined };
  }

  if (looksLikeFinalAnswerBody(raw)) {
    state.answerPromoted = true;
    return { text: raw, liveNote: undefined };
  }

  // Short unconfirmed note in a thinking/tool turn: keep it inside the trail.
  return { text: '', liveNote: trimmed };
}

/**
 * Marks the start of a tool round. Returns true when narration was moved into
 * the round's notes, so the caller can refresh the message showing the cleared
 * answer segment.
 */
export function beginTurnToolStep(
  state: TurnTextState,
  step: number,
  thoughtSoFar = ''
): boolean {
  if (state.lastToolStep === step) return false;
  state.lastToolStep = step;
  state.answerPromoted = false;
  const thought = thoughtSoFar.slice(state.thoughtAssigned).trim();
  state.thoughtAssigned = thoughtSoFar.length;
  const text = state.segment.trim();
  if (!text && !thought) return false;
  state.notes.push({ step, at: Date.now(), text, ...(thought ? { thought } : {}) });
  state.segment = '';
  return text.length > 0;
}

/** The text still open at the end of the stream is the actual reply. */
export function finalizeTurnText(state: TurnTextState): { answer: string; notes: RoundNote[] } {
  return { answer: state.segment.trim(), notes: state.notes };
}
