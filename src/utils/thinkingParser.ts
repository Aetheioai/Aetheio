/**
 * thinkingParser.ts — Universal utility to extract, strip, and parse thinking/reasoning
 * traces (<thought>, <think>, <reasoning>, [THOUGHT], etc.) from model responses.
 */

interface ExtractedThinking {
  cleanText: string;
  thought: string;
}

const THINKING_TAG_PAIRS = [
  { closedRegex: /<thought>([\s\S]*?)<\/thought>/gi, unclosedRegex: /<thought>([\s\S]*)$/i, closeRegex: /<\/thought>/gi },
  { closedRegex: /<think>([\s\S]*?)<\/think>/gi, unclosedRegex: /<think>([\s\S]*)$/i, closeRegex: /<\/think>/gi },
  { closedRegex: /<reasoning>([\s\S]*?)<\/reasoning>/gi, unclosedRegex: /<reasoning>([\s\S]*)$/i, closeRegex: /<\/reasoning>/gi },
  { closedRegex: /<reflection>([\s\S]*?)<\/reflection>/gi, unclosedRegex: /<reflection>([\s\S]*)$/i, closeRegex: /<\/reflection>/gi },
  { closedRegex: /\[THOUGHT\]([\s\S]*?)\[\/THOUGHT\]/gi, unclosedRegex: /\[THOUGHT\]([\s\S]*)$/i, closeRegex: /\[\/THOUGHT\]/gi },
  { closedRegex: /\[REASONING\]([\s\S]*?)\[\/REASONING\]/gi, unclosedRegex: /\[REASONING\]([\s\S]*)$/i, closeRegex: /\[\/REASONING\]/gi },
];

const WHITESPACE_CHAR_RE = /\s/;

const REASONING_HEADER_REGEX = /^\s*(?:#+\s*)?(?:\*\*|__)?\s*Thinking Process\s*:?\s*(?:\*\*|__)?\s*:?\s*\n+/i;
/** Collapse whitespace so re-wrapped copies of a trace compare equal. */
const normalizeWhitespace = (s: string): string =>
  s.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim();

/**
 * Returns the portion of `raw` left after consuming a prefix whose
 * whitespace-normalized form equals `normPrefix`, or null when `raw` does not
 * start with (a re-wrapped copy of) `normPrefix`. Walks the raw string with a
 * parallel normalized cursor so the cut point maps back to real indices.
 */
function stripNormalizedPrefix(raw: string, normPrefix: string): string | null {
  let normCursor = 0;
  let rawCursor = 0;
  let pendingSpace = false;
  while (rawCursor < raw.length && normCursor < normPrefix.length) {
    const ch = raw[rawCursor];
    if (WHITESPACE_CHAR_RE.test(ch)) {
      pendingSpace = true;
      rawCursor++;
      continue;
    }
    if (pendingSpace) {
      if (normPrefix[normCursor] !== ' ') return null;
      normCursor++;
      pendingSpace = false;
      continue;
    }
    if (ch !== normPrefix[normCursor]) return null;
    normCursor++;
    rawCursor++;
  }
  if (normCursor < normPrefix.length) {
    // raw ended inside the prefix — the whole raw string is (part of) the trace.
    return rawCursor >= raw.length ? '' : null;
  }
  return raw.slice(rawCursor);
}

/**
 * Strips a leading "Thinking Process:"-style header that reasoning models
 * (notably Gemini) emit at the start of their visible reply, plus any
 * verbatim repetition of the reasoning trace that immediately follows it.
 *
 * Some models copy their internal reasoning into `content` verbatim — the
 * same text already captured as the thought trace — prefixed with a markdown
 * header. Deduping against the streamed `thought` keeps that copy from
 * appearing twice in the chat (once in the thought accordion, once as the
 * reply body).
 */
function maskCodeRegions(text: string): string {
  // Preserve character lengths so match indices map directly back to `text`.
  const mask = (m: string) => m.replace(/[^\n]/g, ' ');
  return text
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, mask)
    .replace(/`[^`\n]+`/g, mask);
}

export function stripDuplicateReasoning(
  text: string,
  thought: string,
  options: { streaming?: boolean } = {}
): string {
  if (!text || !text.trim()) return text;

  const trimmedThought = (thought || '').trim();
  if (!trimmedThought) return text;

  // Drop a leading "Thinking Process:" / "Thought Process:" header line only
  // when this turn actually has a reasoning trace.
  let result = text.replace(REASONING_HEADER_REGEX, '');
  if (!result.trim()) return result;

  const normThought = normalizeWhitespace(trimmedThought);
  if (normThought.length < 24) return result;

  const normResult = normalizeWhitespace(result);
  if (normResult === normThought) return '';

  // While the turn is still streaming, the reply may be a copy of the trace
  // that has not caught up yet. A prefix of the trace is not an answer.
  if (options.streaming && normThought.startsWith(normResult)) return '';

  if (normResult.startsWith(normThought)) {
    // The reply opens with the trace verbatim (re-wrapped allowed). Remove the
    // duplicated prefix, keeping only any real answer that follows it.
    const remainder = stripNormalizedPrefix(result, normThought);
    if (remainder !== null) {
      result = remainder.trim();
    }
  }

  return result;
}

/**
 * Extracts all thinking blocks from `text`, combines them with any `initialThought`,
 * and returns `cleanText` with all thinking blocks and tags completely stripped.
 */
export function extractThinkingFromText(text: string, initialThought?: string): ExtractedThinking {
  if (!text) {
    return {
      cleanText: '',
      thought: (initialThought || '').trim(),
    };
  }

  let currentText = text;
  const thoughts: string[] = [];
  if (initialThought && initialThought.trim()) {
    thoughts.push(initialThought.trim());
  }

  for (const pair of THINKING_TAG_PAIRS) {
    const maskedClosed = maskCodeRegions(currentText);
    const closedRanges: Array<{ start: number; end: number; innerStart: number; innerEnd: number }> = [];
    pair.closedRegex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pair.closedRegex.exec(maskedClosed)) !== null) {
      const openLen = m[0].indexOf(m[1]);
      closedRanges.push({
        start: m.index,
        end: m.index + m[0].length,
        innerStart: m.index + openLen,
        innerEnd: m.index + openLen + m[1].length,
      });
    }
    for (let i = closedRanges.length - 1; i >= 0; i--) {
      const r = closedRanges[i];
      const trimmed = currentText.slice(r.innerStart, r.innerEnd).trim();
      if (trimmed) thoughts.push(trimmed);
      currentText = currentText.slice(0, r.start) + currentText.slice(r.end);
    }

    const maskedUnclosed = maskCodeRegions(currentText);
    const unclosedMatch = pair.unclosedRegex.exec(maskedUnclosed);
    if (unclosedMatch && unclosedMatch.index !== undefined) {
      const innerStart = unclosedMatch.index + unclosedMatch[0].length - unclosedMatch[1].length;
      const thoughtContent = currentText.slice(innerStart).trim();
      if (thoughtContent) {
        thoughts.push(thoughtContent);
      }
      currentText = currentText.slice(0, unclosedMatch.index);
    }

    const maskedClose = maskCodeRegions(currentText);
    const closeRanges: Array<{ start: number; end: number }> = [];
    pair.closeRegex.lastIndex = 0;
    while ((m = pair.closeRegex.exec(maskedClose)) !== null) {
      closeRanges.push({ start: m.index, end: m.index + m[0].length });
    }
    for (let i = closeRanges.length - 1; i >= 0; i--) {
      const r = closeRanges[i];
      currentText = currentText.slice(0, r.start) + currentText.slice(r.end);
    }
  }

  return {
    cleanText: currentText.trim(),
    thought: thoughts.join('\n\n').trim(),
  };
}
