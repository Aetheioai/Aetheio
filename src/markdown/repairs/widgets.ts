/**
 * Widget-tag recovery.
 *
 * Fence dispatch used to be an exact string comparison, so ` ```merimaid `, or
 * a `json` fence holding a perfectly good chart config, fell through to a raw
 * code block and the user saw the model's source. A typo is the single most
 * likely thing a small model gets wrong about a widget, and the cheapest to
 * forgive.
 */

/** Canonical tag → the spellings seen in the wild. */
const ALIASES: Record<string, string[]> = {
  mermaid: ['mermaid', 'mermiad', 'merimaid', 'mermad', 'mermaidjs', 'mermade'],
  chart: ['chart', 'charts', 'chrat', 'chartjs', 'rechart', 'recharts'],
  options: ['option', 'options', 'choice', 'choices', 'answeroptions'],
  steps: ['step', 'steps', 'procedure', 'procedures', 'howto'],
  artifact: ['artifact', 'artefact', 'artifacts', 'artefacts', 'preview'],
  visual: [
    'visual', 'visuals', 'interactive', 'interactivevisual', 'interactivevisuals',
    'simulation', 'simulator', 'simulationvisual', 'interactivewidget',
    'visualization', 'visualisation', 'visualisationinteractive',
  ],
  'visual-edit': [
    // LOOKUP keys are letter-only (normalizeTag strips punctuation), so the
    // spellings here must be too.
    'visualedit', 'editvisual', 'visualupdate', 'visualpatch', 'updatevisual',
  ],
  compare: ['compare', 'comparison', 'comparisons', 'versus', 'vs'],
  stats: ['stats', 'stat', 'metrics', 'metric', 'kpi', 'kpis'],
  timeline: ['timeline', 'chronology', 'milestones'],
};

const CANONICAL = Object.keys(ALIASES);

const LOOKUP: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [canonical, spellings] of Object.entries(ALIASES)) {
    for (const spelling of spellings) map[spelling] = canonical;
  }
  return map;
})();

const NON_ALPHA_RE = /[^a-z]/g;
const MERMAID_BODY_RE =
  /^(?:flowchart|graph\s+(?:TB|TD|LR|RL|BT)|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|mindmap|pie|journey|timeline|quadrantChart|C4Context|sankey-beta|xychart)/m;
const OPTIONS_BODY_RE = /"(?:options|choices)"\s*:/;
const STEPS_BODY_RE = /^(?:title\s*:|\s*[-*]\s)/;
const HTML_DOC_RE = /^(?:<!doctype\s+html|<html[\s>])/i;
const VISUAL_HTML_TAG_RE =
  /<(?:div|main|section|svg|canvas|style|script|input|button|select|label|form|output|p|h[1-3]|table|ul|ol|span|details)\b/i;
const COMPARE_HEADER_RE = /^\s*header\s*:[^\n]*\|[^\n]*$/im;
const PIPE_GLOBAL_RE = /\|/g;
const STATS_ROW_RE = /\|\s*[$€£¥]?-?\d/;
const TIMELINE_BODY_RE =
  /^\s*(?:(?:19|20)\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|q[1-4])\s*\|/im;

function normalizeTag(raw: string): string {
  return (raw || '').toLowerCase().replace(NON_ALPHA_RE, '');
}

function distance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

/** Cheap structural check that the body could be this widget's payload. */
function bodyMatches(canonical: string, body: string): boolean {
  const trimmed = (body || '').trim();
  if (!trimmed) return false;

  switch (canonical) {
    case 'mermaid':
      return MERMAID_BODY_RE.test(trimmed);
    case 'chart':
      return isChartLike(trimmed);
    case 'options':
      return OPTIONS_BODY_RE.test(trimmed);
    case 'steps':
      return STEPS_BODY_RE.test(trimmed);
    case 'artifact':
      return HTML_DOC_RE.test(trimmed);
    case 'visual':
      return HTML_DOC_RE.test(trimmed) || VISUAL_HTML_TAG_RE.test(trimmed);
    case 'compare':
      return COMPARE_HEADER_RE.test(trimmed) && (trimmed.match(PIPE_GLOBAL_RE)?.length ?? 0) >= 5;
    case 'stats': {
      const rows = trimmed.split('\n').filter((line) => line.includes('|'));
      return rows.length >= 2 && rows.some((line) => STATS_ROW_RE.test(line));
    }
    case 'timeline':
      return TIMELINE_BODY_RE.test(trimmed);
    default:
      return false;
  }
}

/**
 * True when the body is a complete chart config. Deliberately structural and
 * cheap — it runs during streaming, so it must not depend on the chart module.
 */
function isChartLike(code: string): boolean {
  const trimmed = (code || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const char of trimmed) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === '{' || char === '[') depth += 1;
    if (char === '}' || char === ']') depth -= 1;
  }
  if (depth !== 0) return false;

  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  if (typeof parsed.type !== 'string' || !parsed.type) return false;

  if (parsed.type === 'function') {
    return Array.isArray(parsed.expressions) && parsed.expressions.length > 0;
  }
  if (parsed.type === 'geometry') {
    return Array.isArray(parsed.objects) && parsed.objects.length > 0;
  }
  if (parsed.type === 'histogram' || parsed.type === 'boxplot') {
    return (Array.isArray(parsed.values) && parsed.values.length > 0) || Array.isArray(parsed.data);
  }
  return Array.isArray(parsed.data) && parsed.data.length > 0;
}

/**
 * Resolves a written tag to a canonical widget name. An exact alias is trusted
 * as-is; a fuzzy match must be corroborated by the body, so `stpes` holding a
 * paragraph does not become a steps timeline.
 */
export function canonicalWidgetTag(raw: string, body: string): string | null {
  const key = normalizeTag(raw);
  if (!key) return null;

  const exact = LOOKUP[key];
  if (exact) return exact;

  if (key.length < 4) return null;

  let best: { canonical: string; score: number } | null = null;
  for (const canonical of CANONICAL) {
    const score = distance(key, canonical);
    if (score > 2) continue;
    if (!bodyMatches(canonical, body)) continue;
    if (!best || score < best.score) best = { canonical, score };
  }

  return best?.canonical ?? null;
}

/** A `json` fence holding a chart config is a chart the model mislabelled. */
export function detectJsonWidget(rawTag: string, body: string): string | null {
  const key = normalizeTag(rawTag);
  if (key !== 'json' && key !== 'chartjson') return null;
  return isChartLike(body) ? 'chart' : null;
}
