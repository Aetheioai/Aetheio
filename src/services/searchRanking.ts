/**
 * Search result quality layer. Engines disagree about ranking, duplicate the
 * same page across query variants, and return page intros instead of the
 * sentence that answers the question. These pure helpers fix that once for
 * every engine: canonical-URL dedupe, reciprocal-rank fusion, version-aware
 * lexical & entity-domain re-ranking, recency-intent freshness scoring,
 * per-domain diversity, and query-focused snippets.
 */
import type { WebSearchResult } from '../config/searchProviders';

const TRACKING_PARAMS = new Set([
  'gclid',
  'fbclid',
  'msclkid',
  'dclid',
  'yclid',
  'igshid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'source',
  'spm',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
]);

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'i', 'if', 'in',
  'into', 'is', 'it', 'its', 'me', 'my', 'of', 'on', 'or', 'our', 'should', 'so',
  'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'those', 'to', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
  'why', 'will', 'with', 'would', 'you', 'your',
]);

const GENERIC_DOMAIN_WORDS = new Set([
  'about', 'api', 'app', 'apps', 'article', 'best', 'blog', 'changelog', 'cloud',
  'code', 'compare', 'current', 'data', 'dev', 'doc', 'docs', 'download', 'free',
  'guide', 'help', 'home', 'info', 'latest', 'list', 'live', 'model', 'models',
  'new', 'newest', 'news', 'now', 'official', 'online', 'open', 'org', 'page',
  'paper', 'price', 'pricing', 'product', 'recent', 'release', 'releases', 'review',
  'search', 'site', 'status', 'tech', 'today', 'tool', 'tools', 'top', 'update',
  'updates', 'version', 'versions', 'web', 'wiki', 'world',
]);

const RECENCY_INTENT_RE =
  /\b(latest|newest|current|currently|recent|recently|today|now|tonight|yesterday|breaking|upcoming|new|release|released|releases|announcement|announced|launched|launch|roadmap|price|pricing|ceo|president|leader|version|versions|update|updated|updates|changelog|status|score|scores|weather|forecast|schedule)\b/i;

const BOILERPLATE_SENTENCE_RE =
  /\b(accept(?: all)? cookies|uses? cookies|cookie policy|privacy policy|terms of service|all rights reserved|sign up for our newsletter|subscribe to our|skip to (?:main )?content|javascript is disabled|enable javascript)\b/i;

const OFFICIAL_PATH_RE =
  /^\/(blog|news|newsroom|press|releases?|changelog|docs|documentation|models?|pricing|announcements?|updates?)(\/|$)/i;

/**
 * Query terms that carry meaning, deduped, in original order.
 * Preserves version/product tokens like "6.2", "next.js", "v3", "node-22"
 * so versioned release searches never lose version numbers during tokenization.
 */
export function queryTokens(query: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  const push = (token: string) => {
    if (!token || token.length < 2 || STOPWORDS.has(token) || seen.has(token)) return;
    seen.add(token);
    tokens.push(token);
  };

  const normalized = (query || '').toLowerCase().normalize('NFKC');
  const compounds = normalized.match(/[\p{L}\p{N}]+(?:[.-][\p{L}\p{N}]+)*/gu) || [];
  for (const raw of compounds) {
    push(raw);
    if (raw.includes('-')) {
      for (const part of raw.split('-')) push(part);
    }
    if (raw.includes('.') && !/^\d+(?:\.\d+)+$/.test(raw)) {
      for (const part of raw.split('.')) push(part);
    }
  }
  return tokens;
}

const NUMERIC_TOKEN_RE = /^\d+(?:\.\d+)*$/;
const FACT_BONUS_RE = /\b(20\d{2}|\d+\.\d+|v\d+|\$\d)/i;
const TOKEN_BOUNDARY_RE_CACHE = new Map<string, RegExp>();
const TOKEN_BOUNDARY_RE_CACHE_MAX = 500;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Word-boundary-aware match for short/numeric tokens (avoids "ai" matching "daily")
 * while allowing natural inflection prefixes on longer terms ("matcher" → "matchers").
 */
function textContainsToken(lowerText: string, token: string): boolean {
  if (!lowerText || !token) return false;
  if (token.length <= 3 || NUMERIC_TOKEN_RE.test(token)) {
    let re = TOKEN_BOUNDARY_RE_CACHE.get(token);
    if (!re) {
      re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegex(token)}(?=$|[^\\p{L}\\p{N}])`, 'u');
      if (TOKEN_BOUNDARY_RE_CACHE.size >= TOKEN_BOUNDARY_RE_CACHE_MAX) {
        const oldest = TOKEN_BOUNDARY_RE_CACHE.keys().next().value;
        if (oldest !== undefined) TOKEN_BOUNDARY_RE_CACHE.delete(oldest);
      }
      TOKEN_BOUNDARY_RE_CACHE.set(token, re);
    }
    return re.test(lowerText);
  }
  return lowerText.includes(token);
}

/**
 * Stable identity for a page across engines and query variants. Campaign
 * parameters and fragments never change what the page says, so they must not
 * make the same source appear twice.
 */
export function canonicalUrlKey(rawUrl: string): string {
  const raw = (rawUrl || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const params = new URLSearchParams();
    for (const [key, value] of url.searchParams) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) continue;
      params.append(key, value);
    }
    const search = params.toString();
    const path = url.pathname.replace(/\/+$/, '');
    return `${host}${path}${search ? `?${search}` : ''}`.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

/** Registrable primary label of a host, e.g. "openai" from "platform.openai.com". */
function primaryDomainLabel(host: string): string {
  if (!host) return '';
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return parts[0] || '';
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  const multiPartTld =
    last.length === 2 &&
    ['co', 'com', 'org', 'net', 'gov', 'edu', 'ac'].includes(secondLast) &&
    parts.length >= 3;
  return multiPartTld ? parts[parts.length - 3] : secondLast;
}

function parseDateCandidate(raw: string | undefined, nowMs: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Relative phrases returned by some news engines ("3 hours ago", "2 days ago").
  const lower = trimmed.toLowerCase();
  if (lower === 'today' || lower === 'just now') return nowMs;
  if (lower === 'yesterday') return nowMs - 86_400_000;
  const rel = lower.match(/^(\d+)\s+(minute|min|hour|hr|day|week|month|year)s?\s+ago$/);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2];
    const unitMs =
      unit.startsWith('min')
        ? 60_000
        : unit.startsWith('h')
          ? 3_600_000
          : unit === 'day'
            ? 86_400_000
            : unit === 'week'
              ? 7 * 86_400_000
              : unit === 'month'
                ? 30 * 86_400_000
                : 365 * 86_400_000;
    return nowMs - amount * unitMs;
  }

  // Bare 4-digit year ("2026") → mid-year anchor (or clamped to now for current year).
  if (/^(19|20)\d{2}$/.test(trimmed)) {
    const year = Number(trimmed);
    const currentYear = new Date(nowMs).getUTCFullYear();
    if (year === currentYear) return Math.min(nowMs, Date.UTC(year, 6, 1));
    return Date.UTC(year, 6, 1);
  }

  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) return parsed;
  return null;
}

/** Extracts an ISO-like date string from a URL path when engines omit publishedDate. */
function extractDateFromUrl(rawUrl: string): string | undefined {
  const path = pathOf(rawUrl);
  const full = path.match(/(?:^|[/_-])((?:19|20)\d{2})[-/](0[1-9]|1[0-2])[-/](0[1-9]|[12]\d|3[01])(?:$|[/_.-])/);
  if (full) return `${full[1]}-${full[2]}-${full[3]}`;
  const ym = path.match(/(?:^|[/_-])((?:19|20)\d{2})[-/](0[1-9]|1[0-2])(?:$|[/_.-])/);
  if (ym) return `${ym[1]}-${ym[2]}`;
  return undefined;
}

function extractExplicitYear(text: string): number | null {
  const matches = text.match(/\b(20\d{2})\b/g);
  if (!matches || matches.length === 0) return null;
  // Take the most recent plausible year mentioned in the title/detail.
  let best = 0;
  for (const m of matches) {
    const y = Number(m);
    if (y >= 2000 && y <= 2099 && y > best) best = y;
  }
  return best || null;
}

/** Best-effort publication date label for display when the engine omitted one. */
export function inferPublishedDate(result: WebSearchResult): string | undefined {
  if (result.publishedDate && result.publishedDate.trim()) return result.publishedDate.trim();
  const fromUrl = extractDateFromUrl(result.url);
  if (fromUrl) return fromUrl;
  const fromDetail = result.detail ? extractExplicitYear(result.detail) : null;
  if (fromDetail) return String(fromDetail);
  return undefined;
}

function extractResultTimestamp(result: WebSearchResult, nowMs: number): number | null {
  const direct = parseDateCandidate(result.publishedDate, nowMs);
  if (direct !== null) return direct;
  const fromUrl = extractDateFromUrl(result.url);
  if (fromUrl) {
    const parsed = parseDateCandidate(fromUrl, nowMs);
    if (parsed !== null) return parsed;
  }
  const year = extractExplicitYear(`${result.title} ${result.detail || ''}`);
  if (year) {
    const currentYear = new Date(nowMs).getUTCFullYear();
    return year === currentYear ? Math.min(nowMs, Date.UTC(year, 6, 1)) : Date.UTC(year, 6, 1);
  }
  return null;
}

function hasRecencyIntent(query: string, nowMs = Date.now()): boolean {
  const currentYear = new Date(nowMs).getUTCFullYear();
  if (query.includes(String(currentYear))) return true;
  return RECENCY_INTENT_RE.test(query);
}

function queryHistoricalYear(query: string, nowMs: number): number | null {
  const currentYear = new Date(nowMs).getUTCFullYear();
  const matches = query.match(/\b((?:19|20)\d{2})\b/g);
  if (!matches) return null;
  const years = matches.map(Number);
  if (years.some((y) => y >= currentYear)) return null;
  return Math.max(...years);
}

function freshnessAdjustment(
  result: WebSearchResult,
  query: string,
  nowMs: number,
  recencyRequested: boolean
): number {
  const historicalYear = queryHistoricalYear(query, nowMs);
  const ts = extractResultTimestamp(result, nowMs);
  if (ts === null) return 0;

  const resultYear = new Date(ts).getUTCFullYear();
  if (historicalYear !== null && !recencyRequested) {
    return resultYear === historicalYear ? 0.25 : 0;
  }

  if (!recencyRequested && !hasRecencyIntent(query, nowMs)) return 0;

  const ageDays = (nowMs - ts) / 86_400_000;
  const currentYear = new Date(nowMs).getUTCFullYear();
  // Guard against future-dated garbage beyond 7 days ahead.
  if (ageDays < -7) return 0;
  if (ageDays <= 30) return 0.45;
  if (ageDays <= 180) return 0.30;
  if (resultYear >= currentYear) return 0.22;
  if (resultYear === currentYear - 1) return -0.10;
  if (resultYear === currentYear - 2) return -0.32;
  return -0.45;
}

function cleanExcerptText(text: string): string {
  return (text || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateAtWord(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, Math.max(1, limit - 1));
  const boundary = cut.lastIndexOf(' ');
  const base = boundary > limit * 0.6 ? cut.slice(0, boundary) : cut;
  return `${base.trimEnd()}…`;
}

const SENTENCE_SPLIT_RE = /(?<!\b(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|vs|etc|Fig|No|Vol|e\.g|i\.e|U\.S|U\.K))([.!?])\s+/gi;

/**
 * Picks the sentence that actually answers the query instead of returning a
 * page's navigation intro. Falls back to the first `limit` characters when
 * the query has no usable terms or none of them occur in the text.
 */
export function smartSnippet(text: string, query: string | undefined, limit: number): string {
  const clean = cleanExcerptText(text);
  if (!clean) return '';
  const tokens = queryTokens(query || '');
  if (tokens.length === 0) return truncateAtWord(clean, limit);

  const sentences = clean.replace(SENTENCE_SPLIT_RE, '$1\u0000').split('\u0000').filter(Boolean);
  if (sentences.length <= 1) return truncateAtWord(clean, limit);

  const lowerQuery = (query || '').toLowerCase().replace(/\s+/g, ' ').trim();
  let bestIndex = 0;
  let bestScore = -1;

  for (let index = 0; index < sentences.length; index++) {
    const rawSentence = sentences[index];
    const sentence = rawSentence.toLowerCase();
    let hits = 0;
    for (const token of tokens) {
      if (textContainsToken(sentence, token)) hits += 1;
    }
    const coverage = hits / tokens.length;
    const phraseBonus = lowerQuery.length >= 4 && sentence.includes(lowerQuery) ? 1 : 0;
    const boilerplatePenalty = BOILERPLATE_SENTENCE_RE.test(sentence) ? -0.6 : 0;
    // Concrete facts (dates, versions, figures) break ties among matching sentences.
    const factBonus = hits > 0 && FACT_BONUS_RE.test(rawSentence) ? 0.12 : 0;
    // Earlier sentences win ties: they are usually the page's own summary.
    const score = coverage + phraseBonus + factBonus + boilerplatePenalty - index * 0.0001;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  }

  if (bestScore <= 0) return truncateAtWord(clean, limit);

  let snippet = sentences[bestIndex];
  for (let next = bestIndex + 1; next < sentences.length && snippet.length < limit; next++) {
    if (BOILERPLATE_SENTENCE_RE.test(sentences[next])) continue;
    if (snippet.length + sentences[next].length + 1 > limit) break;
    snippet += ` ${sentences[next]}`;
  }
  const prefix = bestIndex > 0 ? '…' : '';
  return `${prefix}${truncateAtWord(snippet, limit)}`;
}

function lexicalScore(result: WebSearchResult, tokens: string[], query: string): number {
  if (tokens.length === 0) return 0;
  const title = result.title.toLowerCase();
  const snippet = result.snippet.toLowerCase();
  const url = result.url.toLowerCase();
  let hits = 0;
  for (const token of tokens) {
    if (textContainsToken(title, token)) hits += 3;
    else if (textContainsToken(snippet, token)) hits += 1.5;
    else if (textContainsToken(url, token)) hits += 1;
  }
  const coverage = Math.min(1, hits / (tokens.length * 3));
  const lowerQuery = query.toLowerCase().replace(/\s+/g, ' ').trim();
  const phraseBonus =
    lowerQuery.length >= 4
      ? (title.includes(lowerQuery) ? 0.5 : snippet.includes(lowerQuery) ? 0.25 : 0)
      : 0;
  return coverage + phraseBonus;
}

/** A small, defensible nudge toward sources that publish the fact first-hand. */
function authorityBoost(host: string): number {
  if (!host) return 0;
  if (/(^|\.)(gov|mil)(\.[a-z]{2})?$/.test(host) || host.includes('.gov.')) return 0.3;
  if (/(^|\.)edu(\.[a-z]{2})?$/.test(host) || host.includes('.edu.')) return 0.2;
  if (host === 'arxiv.org' || host.endsWith('.arxiv.org')) return 0.25;
  if (host === 'wikipedia.org' || host.endsWith('.wikipedia.org')) return 0.15;
  if (host === 'github.com' || host === 'raw.githubusercontent.com') return 0.15;
  if (/^(docs|developer|developers|learn|platform)\./.test(host)) return 0.15;
  if (host === 'developer.mozilla.org' || host === 'rfc-editor.org' || host === 'w3.org' || host.endsWith('.w3.org')) {
    return 0.15;
  }
  return 0;
}

/**
 * Boosts a site whose registrable domain directly matches an entity in the query
 * (e.g. querying "OpenAI latest model" boosts openai.com / platform.openai.com
 * over third-party SEO summaries, without hardcoding any brand list).
 */
function entityDomainBoost(host: string, url: string, tokens: string[]): number {
  const domainLabel = primaryDomainLabel(host);
  if (!domainLabel || domainLabel.length < 3) return 0;
  const matched = tokens.some((token) => {
    const compact = token.replace(/[.-]+/g, '');
    if (compact.length < 3 || GENERIC_DOMAIN_WORDS.has(compact)) return false;
    return domainLabel === compact;
  });
  if (!matched) return 0;
  const pathBoost = OFFICIAL_PATH_RE.test(pathOf(url)) ? 0.12 : 0;
  return 0.42 + pathBoost;
}

interface SearchResultGroup {
  query: string;
  results: WebSearchResult[];
}

interface RankOptions {
  /** Override clock for deterministic testing. Defaults to Date.now(). */
  now?: number;
  /** True when the caller explicitly requested a recency filter (days / afterDate). */
  recencyRequested?: boolean;
}

interface MergedResult {
  result: WebSearchResult;
  /** Sum of 1/rank across every query that surfaced this URL. */
  rankScore: number;
  lexical: number;
  host: string;
}

function mergeResult(target: WebSearchResult, incoming: WebSearchResult): WebSearchResult {
  return {
    ...target,
    // A later engine hit may have a longer, cleaner snippet for the same page.
    snippet: incoming.snippet.length > target.snippet.length + 20 ? incoming.snippet : target.snippet,
    publishedDate: target.publishedDate || incoming.publishedDate,
    detail:
      incoming.detail && (!target.detail || incoming.detail.length > target.detail.length)
        ? incoming.detail
        : target.detail,
    title: target.title && target.title !== target.url ? target.title : incoming.title,
  };
}

/**
 * Fuses the result lists of several query variants (and duplicate hits within
 * one list) into one ranked list. Provider rank is the dominant signal;
 * lexical overlap, primary-source domain match, and freshness on recency
 * queries promote exact current answers while preserving site diversity.
 */
export function fuseAndRankResults(
  groups: SearchResultGroup[],
  primaryQuery: string,
  limit: number,
  options: RankOptions = {}
): WebSearchResult[] {
  const nowMs = options.now ?? Date.now();
  const recencyRequested = options.recencyRequested === true;
  const primaryTokens = queryTokens(primaryQuery);
  const merged = new Map<string, MergedResult>();

  for (const group of groups) {
    group.results.forEach((result, index) => {
      if (!result.url) return;
      const key = canonicalUrlKey(result.url);
      if (!key) return;
      const rankContribution = 1 / (index + 1);
      const lexical = lexicalScore(result, primaryTokens, primaryQuery);
      const existing = merged.get(key);
      if (existing) {
        existing.rankScore += rankContribution;
        existing.lexical = Math.max(existing.lexical, lexical);
        existing.result = mergeResult(existing.result, result);
      } else {
        merged.set(key, { result, rankScore: rankContribution, lexical, host: hostOf(result.url) });
      }
    });
  }

  const ranked = [...merged.values()]
    .map((entry) => ({
      entry,
      score:
        Math.min(entry.rankScore, 2) * 0.9 +
        entry.lexical * 0.9 +
        authorityBoost(entry.host) +
        entityDomainBoost(entry.host, entry.result.url, primaryTokens) +
        freshnessAdjustment(entry.result, primaryQuery, nowMs, recencyRequested),
    }))
    .sort((a, b) => b.score - a.score);

  const picked: WebSearchResult[] = [];
  const perHost = new Map<string, number>();
  const seenTitles = new Set<string>();

  for (const { entry } of ranked) {
    if (picked.length >= limit) break;
    const used = perHost.get(entry.host) || 0;
    // Two pages from one site can be useful; a third is almost always the same
    // story again. Returning fewer, more diverse sources beats a padded list.
    if (used >= 2) continue;
    // Same story syndicated on two domains: keep the highest-scoring (freshest/primary) copy.
    const titleKey = entry.result.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (titleKey.length >= 25) {
      if (seenTitles.has(titleKey)) continue;
      seenTitles.add(titleKey);
    }
    perHost.set(entry.host, used + 1);
    picked.push(entry.result);
  }

  return picked;
}
