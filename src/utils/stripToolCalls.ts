/**
 * Strip tool call syntax, function calls, XML tags, to=functions tokens,
 * DeepSeek DSML markup, and internal tool execution text from user-facing output.
 */
const TOOL_NAME_PATTERN = /\{\s*"name"\s*:\s*"(?:read_skill|demo_tool)"/gi;

/**
 * Strips JSON function call objects like {"name": "read_skill", "arguments": {...}}
 * using balanced brace counting to avoid leaving dangling outer closing braces.
 */
function stripBalancedJsonToolCalls(text: string): string {
  TOOL_NAME_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOOL_NAME_PATTERN.exec(text)) !== null) {
    const startIndex = match.index;
    let depth = 0;
    let inString = false;
    let escape = false;
    let endIndex = -1;

    for (let i = startIndex; i < text.length; i++) {
      const ch = text[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            endIndex = i + 1;
            break;
          }
        }
      }
    }

    if (endIndex !== -1) {
      text = text.slice(0, startIndex) + text.slice(endIndex);
      TOOL_NAME_PATTERN.lastIndex = startIndex;
    } else {
      text = text.slice(0, startIndex);
      break;
    }
  }
  return text;
}

const toolCallStripCache = new Map<string, string>();
const TOOL_CALL_STRIP_CACHE_MAX = 500;

/**
 * The markers that mean "this text may contain tool plumbing".
 *
 * One list, because it was previously copied into three places (this
 * module's fast path, the reasoning trail and the message body) and the copies
 * drifted — which is precisely how raw `to=functions.` / DSML markup ended up
 * rendering in the chat: the scrubber knew a marker the caller's guard did not.
 *
 * `｜` (U+FF5C FULLWIDTH VERTICAL LINE) is the bar DeepSeek's own DSML tokens use,
 * and `＜` is its full-width angle bracket. Models re-encode both as ASCII, and a
 * stream can leak a fragment with no leading bracket at all, so a bare `DSML` or
 * a bare `｜` is enough to mark the text as suspect.
 */
const TOOL_MARKERS = [
  'to=functions.',
  'DSML',
  // `<|` opens every DSML token in both encodings (`<|tool_calls|>`, `<|DSML|`)
  // and never appears in prose — markdown table pipes have no angle bracket.
  '<|',
  '｜',
  '＜',
  '<tool_call',
  '<function_call',
  '<tool_response',
  '<function_response',
  '<|action_',
  '[tool_call',
  '[function_call',
  '[Tool Execution Request',
  '[tool_execution_request',
  '{"name"',
];

/** True when `text` may contain tool-call plumbing. Cheap: `includes` only. */
export function hasToolMarkup(text: string): boolean {
  if (!text) return false;
  for (const marker of TOOL_MARKERS) {
    if (text.includes(marker)) return true;
  }
  return false;
}

/**
 * Collapses the full-width bars DeepSeek's DSML tokens actually use onto ASCII.
 *
 * The real encoding is `<｜｜｜DSML｜｜｜tool_calls>` with U+FF5C, but every rule below
 * (and the marker list) was written against `<|DSML|tool_calls>` with ASCII
 * pipes — so the genuine encoding passed through the scrubber untouched and
 * rendered in the chat. Widening each rule is how these drifted apart in the
 * first place, so the input is normalised once instead.
 *
 * A full-width bar is never prose, which is why this is safe to apply broadly;
 * a *bare* `DSML` is not normalised here, because a question about DSML must
 * survive, and the fragment rule below handles a marker with no bracket.
 */
const FULLWIDTH_PIPE_RE = /｜/g;
const DSML_INVOKE_RE = /<[\s|]*DSML[\s|]*invoke[\s\S]*?(?:<[\s|/]*DSML[\s|]*invoke>|$)/gi;
const DSML_PARAM_RE = /<[\s|]*DSML[\s|]*parameter[\s\S]*?(?:<[\s|/]*DSML[\s|]*parameter>|$)/gi;
const DSML_TOOL_CALLS_RE = /<[\s|]*DSML[\s|]*tool_calls>[\s\S]*?(?:<[\s|/]*DSML[\s|]*tool_calls>|$)/gi;
const DSML_TAG_RE = /<[\s|/]*DSML[\s\S]*?(?:>|$)/gi;
const DSML_PIPE_TAG_RE = /<\s*\|\s*DSML[\s\S]*?(?:>|$)/gi;
const TO_FUNCTIONS_CODE_RE = /to=functions\.[a-zA-Z0-9_-]+[^\n{]*?code:\s*\{[\s\S]*?\}/gi;
const TO_FUNCTIONS_LINE_RE = /to=functions\.[a-zA-Z0-9_-]+[^\n]*/gi;
const SELF_CLOSING_TOOL_XML_RE = /\s*<(?:tool_call|function_call|tool_response|function_response)\b[^>]*\/>\s*/gi;
const PAIRED_TOOL_XML_RE = /<(?:tool_call|function_call|tool_response|function_response)\b(?:[^>]*[^/>])?>[\s\S]*?(?:<\/(?:tool_call|function_call|tool_response|function_response)>|$)/gi;
const ACTION_TOKEN_RE = /<\|action_start\|>[\s\S]*?(?:<\|action_end\|>|$)/gi;
const BRACKET_TOOL_CALL_RE = /\[(?:tool_call|function_call|Tool Execution Request|tool_execution_request)(?:\s*:[^\]]*|\s+[^\]\n]*)?\]/gi;
const TOOL_EXEC_REQUEST_RE = /\[Tool Execution Request\]/gi;
const BARE_DSML_TOKEN_RE = /<\|\/?(?:tool_calls|invoke|parameter|tool_result)\|?[^\n>]*>/gi;
const LEAKED_DSML_FRAGMENT_RE = /\bDSML[\s|]*\/?(?:tool_calls|invoke|parameter|tool_result)\b[^\n>]*>?/gi;

const WEB_SEARCH_BLOCK_RE = /Web search results —[\s\S]*?(Never invent URLs, dates, or quotations\.|never invent a URL, date, quote or number\.)/g;
const WEB_FETCH_BLOCK_RE = /Web pages fetched —[\s\S]*?Do not fetch additional pages unless the request genuinely needs them\./g;
const WEB_BLOCK_HEADER_RE = /Web search results —|Web pages fetched —/;

function maskCodeRegions(text: string): string {
  // Preserve character lengths so match indices map back to `text`.
  const mask = (m: string) => m.replace(/[^\n]/g, ' ');
  return text
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, mask)
    .replace(/`[^`\n]+`/g, mask);
}

function stripRegexOutsideCode(text: string, regex: RegExp, replacement = ''): string {
  const masked = maskCodeRegions(text);
  const re = new RegExp(regex.source, regex.flags);
  const ranges: Array<{ start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    ranges.push({ start: m.index, end: m.index + m[0].length });
  }
  if (ranges.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    out += text.slice(cursor, r.start) + replacement;
    cursor = r.end;
  }
  return out + text.slice(cursor);
}

function normalizeToolMarkup(text: string): string {
  if (!text.includes('｜')) return text;
  return text.replace(FULLWIDTH_PIPE_RE, '|');
}

export function stripToolCallsFromText(text: string): string {
  if (!text) return '';

  if (!hasToolMarkup(text)) {
    return text.trim();
  }

  const cached = toolCallStripCache.get(text);
  if (cached !== undefined) {
    return cached;
  }

  let cleaned = normalizeToolMarkup(text);
  for (const re of [
    DSML_INVOKE_RE,
    DSML_PARAM_RE,
    DSML_TOOL_CALLS_RE,
    DSML_TAG_RE,
    DSML_PIPE_TAG_RE,
    TO_FUNCTIONS_CODE_RE,
    TO_FUNCTIONS_LINE_RE,
  ]) {
    cleaned = stripRegexOutsideCode(cleaned, re);
  }
  // Strip self-closing XML/HTML tool call tags first so they do not get treated as unclosed open tags
  cleaned = stripRegexOutsideCode(cleaned, SELF_CLOSING_TOOL_XML_RE, ' ');
  for (const re of [
    PAIRED_TOOL_XML_RE,
    ACTION_TOKEN_RE,
    BRACKET_TOOL_CALL_RE,
    TOOL_EXEC_REQUEST_RE,
    BARE_DSML_TOKEN_RE,
    LEAKED_DSML_FRAGMENT_RE,
  ]) {
    cleaned = stripRegexOutsideCode(cleaned, re);
  }

  const result = stripBalancedJsonToolCalls(cleaned).trim();

  if (toolCallStripCache.size >= TOOL_CALL_STRIP_CACHE_MAX) {
    const firstKey = toolCallStripCache.keys().next().value;
    if (firstKey !== undefined) toolCallStripCache.delete(firstKey);
  }
  toolCallStripCache.set(text, result);

  return result;
}

/**
 * Removes raw web result blocks from user-facing text.
 *
 * The model receives search results and fetched pages as tool context and the
 * user receives them through the Sources button — an echoed `Web search
 * results — …` or `Web pages fetched — …` block in the reply body is
 * plumbing, not prose, and must never render in the bubble, not even for a
 * single frame during streaming. Complete blocks (with their trailing
 * instruction footer) are removed wherever they appear; a partial block still
 * streaming (header present, footer not yet) is cut from the header to the
 * end so it can never flash before the footer arrives.
 */
export function stripWebSearchResultBlocks(text: string): string {
  if (!text) return text;
  const hasSearch = text.includes('Web search results —');
  const hasFetch = text.includes('Web pages fetched —');
  if (!hasSearch && !hasFetch) return text;
  let withoutComplete = stripRegexOutsideCode(text, WEB_SEARCH_BLOCK_RE);
  withoutComplete = stripRegexOutsideCode(withoutComplete, WEB_FETCH_BLOCK_RE).trim();
  const headerIdx = maskCodeRegions(withoutComplete).search(WEB_BLOCK_HEADER_RE);
  return headerIdx !== -1 ? withoutComplete.slice(0, headerIdx).trim() : withoutComplete;
}



