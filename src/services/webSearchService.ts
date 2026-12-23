/**
 * webSearchService.ts — Runs one web search against the active engine and
 * turns the response into something a chat model can actually use.
 *
 * Deliberately thin: the engine differences live in config/searchProviders.ts
 * (request shape, parser, instructions), so this file only owns the parts that
 * must behave identically no matter which engine is switched on:
 *
 *   • one request per query variant (1–3) with a hard timeout and retries,
 *   • local fusion, dedupe and ranking across every variant,
 *   • a compact, token-bounded result block,
 *   • failure text that tells the model what to say to the user (a bad key and
 *     a provider outage need different actions).
 */

import { fetchWithRetry } from './byokFetch';
import {
  getSearchEngine,
  type SearchEngineDef,
  type SearchEngineId,
  type SearchParams,
  type WebSearchResult,
} from '../config/searchProviders';
import { getActiveSearchEngine, isWebSearchReady, useSearchStore } from '../store/useSearchStore';
import { fuseAndRankResults, inferPublishedDate } from './searchRanking';

/**
 * Hard cap on the formatted result block handed back to the model. Every
 * search result stays in the conversation for the rest of the turn, so this is
 * context (and money) spent per search.
 */
const MAX_OUTPUT_CHARS = 6200;

/** TinyFish free-tier Search API ceilings (30/min, 500/hr). */
const TINYFISH_MAX_PER_MINUTE = 30;
const TINYFISH_BURST_SOFT_LIMIT = 26;
const TINYFISH_MAX_PER_HOUR = 500;
const tinyfishSearchTimestamps: number[] = [];

function pruneTinyFishTimestamps(now: number): { lastMinute: number; lastHour: number } {
  const hourCutoff = now - 3_600_000;
  while (tinyfishSearchTimestamps.length > 0 && tinyfishSearchTimestamps[0] < hourCutoff) {
    tinyfishSearchTimestamps.shift();
  }
  const minuteCutoff = now - 60_000;
  let lastMinute = 0;
  for (let i = tinyfishSearchTimestamps.length - 1; i >= 0; i -= 1) {
    if (tinyfishSearchTimestamps[i] >= minuteCutoff) lastMinute += 1;
    else break;
  }
  return { lastMinute, lastHour: tinyfishSearchTimestamps.length };
}

/** Resets client-side TinyFish rate-limit bookkeeping between unit tests. */
export function resetTinyFishRateLimiterForTests(): void {
  tinyfishSearchTimestamps.length = 0;
}

function localIsoDate(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

interface WebSearchOutcome {
  ok: boolean;
  engine: SearchEngineId | null;
  results: WebSearchResult[];
  /** Model-facing text: either the results or a clear explanation. */
  output: string;
}

interface ServiceOptions {
  signal?: AbortSignal;
}

function httpFailure(label: string, status: number, bodyMessage: string): string {
  const detail = bodyMessage ? ` (${bodyMessage})` : '';
  if (status === 401 || status === 403) {
    return `web_search could not run: ${label} rejected the API key${detail}. Tell the user to re-check the ${label} key in Settings → Web search.`;
  }
  if (status === 402) {
    return `web_search could not run: ${label} says this account cannot use search${detail}. Tell the user to check their ${label} plan or balance.`;
  }
  if (status === 429) {
    // fetchWithRetry already waited out the Retry-After hint before landing
    // here, so this 429 survived a real backoff — the limiter window is
    // genuinely saturated. Say so instead of inviting another dead-end call.
    return `web_search is rate-limited by ${label}${detail}. The retry already respected the engine's rate-limit window. Tell the user search is temporarily exhausted and answer from what you already know — do not retry this turn.`;
  }
  if (status >= 500) {
    return `web_search is temporarily unavailable: ${label} returned a server error${detail}. Tell the user and answer from what you already know.`;
  }
  return `web_search failed: ${label} returned status ${status}${detail}. Tell the user briefly and answer as best you can without the search.`;
}

async function readErrorBody(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '');
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw);
    const msg = parsed?.error?.message ?? parsed?.error ?? parsed?.message ?? parsed?.detail;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 200);
  } catch {}
  return raw.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Runs a search with the active engine. Never throws. */
export async function searchWeb(params: SearchParams, opts: ServiceOptions = {}): Promise<WebSearchOutcome> {
  const requested = getActiveSearchEngine();
  if (!requested) {
    return {
      ok: false,
      engine: null,
      results: [],
      output:
        'web_search is not available: no search engine is selected. Tell the user to pick Exa or TinyFish and add a key in Settings → Web search.',
    };
  }
  const def = getSearchEngine(requested)!;
  if (!isWebSearchReady()) {
    return {
      ok: false,
      engine: requested,
      results: [],
      output: `web_search is not available: ${def.label} is not connected (missing API key). Tell the user to finish setup in Settings → Web search.`,
    };
  }

  const apiKey = (useSearchStore.getState().engines[requested]?.apiKey || '').trim();
  const requestedResults = params.numResults ?? useSearchStore.getState().maxResults;
  let queryVariants = collectQueryVariants(params);
  if (queryVariants.length === 0) {
    return {
      ok: false,
      engine: requested,
      results: [],
      output: 'web_search needs a non-empty query. Re-issue the call with a query string, or answer without searching.',
    };
  }

  if (opts.signal?.aborted) {
    return {
      ok: false,
      engine: requested,
      results: [],
      output: 'web_search was cancelled before sending the request.',
    };
  }

  // Respect TinyFish's free-tier limits (30/min, 500/hr) proactively so
  // multi-variant calls do not burst into avoidable 429s.
  let recordedTinyFishAt: number | null = null;
  if (requested === 'tinyfish') {
    const now = Date.now();
    const { lastMinute, lastHour } = pruneTinyFishTimestamps(now);
    if (lastHour >= TINYFISH_MAX_PER_HOUR) {
      return {
        ok: false,
        engine: requested,
        results: [],
        output:
          'web_search is rate-limited by TinyFish (free tier hourly limit of 500 searches/hour reached). Tell the user search is temporarily exhausted and answer from what you already know — do not retry this turn.',
      };
    }
    if (lastMinute >= TINYFISH_MAX_PER_MINUTE) {
      return {
        ok: false,
        engine: requested,
        results: [],
        output:
          'web_search is rate-limited by TinyFish (free tier burst limit of 30 searches/minute reached). Tell the user to wait briefly and answer from what you already know — do not retry this turn.',
      };
    }
    if (lastMinute + queryVariants.length > TINYFISH_BURST_SOFT_LIMIT) {
      queryVariants = queryVariants.slice(0, 1);
    }
    recordedTinyFishAt = now;
    for (let i = 0; i < queryVariants.length; i += 1) {
      tinyfishSearchTimestamps.push(now);
    }
  }

  // Every variant is fused and deduped down to requestedResults, so asking each
  // one for the full count bills 2-3x the results the caller ends up with.
  const perVariantResults = Math.min(
    Math.max(1, Math.ceil(requestedResults / queryVariants.length)),
    def.maxResults
  );

  // Variants are independent: one wording failing must not throw away the
  // results another wording already found.
  const outcomes = await Promise.all(
    queryVariants.map((query) => runQuery(def, query, params, apiKey, perVariantResults, opts))
  );
  if (recordedTinyFishAt !== null) {
    let refunds = outcomes.filter((outcome) => outcome.transportFailed).length;
    for (let i = tinyfishSearchTimestamps.length - 1; i >= 0 && refunds > 0; i -= 1) {
      if (tinyfishSearchTimestamps[i] === recordedTinyFishAt) {
        tinyfishSearchTimestamps.splice(i, 1);
        refunds -= 1;
      }
    }
  }
  const successes = outcomes.filter((outcome) => outcome.ok);
  if (successes.length === 0) {
    return { ok: false, engine: requested, results: [], output: outcomes[0].output! };
  }

  const recencyRequested = Boolean(
    (typeof params.days === 'number' && params.days > 0) ||
      params.afterDate ||
      params.pubYearMin
  );
  const results = fuseAndRankResults(
    successes.map((outcome) => ({ query: outcome.query, results: outcome.results })),
    params.query,
    requestedResults,
    { recencyRequested }
  );

  if (results.length === 0) {
    const queried =
      queryVariants.length > 1
        ? queryVariants.map((query) => `"${query}"`).join(', ')
        : `"${params.query}"`;
    return {
      ok: true,
      engine: requested,
      results: [],
      output: `web_search returned no results for ${queried} (${def.label}). Tell the user the search came back empty — do not invent sources.`,
    };
  }

  const queryLabel =
    queryVariants.length > 1
      ? `${queryVariants[0]} (+${queryVariants.length - 1} variant${queryVariants.length > 2 ? 's' : ''})`
      : queryVariants[0];
  return { ok: true, engine: requested, results, output: formatSearchResults(def.label, queryLabel, results) };
}

const MAX_QUERY_VARIANTS = 3;

/**
 * The primary query plus up to two alternative phrasings. Variants are how the
 * model recovers an official page that a single wording missed; more than
 * three turns one search into a sweep and spends the user's credits.
 */
function collectQueryVariants(params: SearchParams): string[] {
  const seen = new Set<string>();
  const variants: string[] = [];
  for (const candidate of [params.query, ...(params.queries || [])]) {
    if (typeof candidate !== 'string') continue;
    const query = candidate.replace(/\s+/g, ' ').trim();
    if (!query) continue;
    const key = query.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    variants.push(query);
    if (variants.length >= MAX_QUERY_VARIANTS) break;
  }
  return variants;
}

interface QueryOutcome {
  query: string;
  ok: boolean;
  results: WebSearchResult[];
  output?: string;
  transportFailed?: boolean;
}

/** One engine request. Failures become model-facing text, never exceptions. */
async function runQuery(
  def: SearchEngineDef,
  query: string,
  params: SearchParams,
  apiKey: string,
  numResults: number,
  opts: ServiceOptions
): Promise<QueryOutcome> {
  const { url, init } = def.buildRequest({ ...params, query, numResults }, apiKey);

  let res: Response;
  try {
    // Three attempts with exponential backoff (handled inside fetchWithRetry,
    // including Retry-After hints): a search is mid-answer, not a user-facing
    // validation ping — the model cannot simply "ask the user to retry" without
    // burning the whole turn, so transient blips are worth riding out here.
    // Definitive failures (401/403/404) still fail on the first attempt.
    // Firecrawl with fullContent scrapes every result's page in the same
    // request, which routinely takes 30-60s, so that mode gets a much longer
    // timeout than the plain-search default.
    const isSlowScrape = def.id === 'firecrawl' && params.fullContent === true;
    res = await fetchWithRetry(
      url,
      { ...init, signal: opts.signal },
      {
        timeoutMs: isSlowScrape ? 90_000 : 20_000,
        retries: 2,
        backoffMs: 600,
        // A scrape is slow enough that three attempts outlive the turn, so it
        // gets one attempt plus transport headroom instead.
        deadlineMs: isSlowScrape ? 100_000 : Infinity,
        // Search is a POST: a slow reply may already have run and billed at the
        // provider, so a timeout is not replayed. 429/5xx still retry — those
        // are refused before any work is done.
        retryOnTimeout: (init.method || 'GET').toUpperCase() === 'GET',
      }
    );
  } catch (err: any) {
    const timedOut = /timed out/i.test(String(err?.message || ''));
    return {
      query,
      ok: false,
      results: [],
      transportFailed: true,
      output: timedOut
        ? `web_search timed out contacting ${def.label}. Tell the user the search engine did not respond and answer from what you already know.`
        : `web_search could not reach ${def.label} (${err?.message || 'network error'}). Tell the user to check their connection and answer from what you already know.`,
    };
  }

  if (!res.ok) {
    const bodyMessage = await readErrorBody(res);
    return {
      query,
      ok: false,
      results: [],
      output: httpFailure(def.label, res.status, bodyMessage),
    };
  }

  const body = await res.json().catch(() => null);
  if (body === null) {
    return {
      query,
      ok: false,
      results: [],
      output: `web_search failed: ${def.label} returned a response that could not be read. Tell the user briefly and answer from what you already know.`,
    };
  }
  // Exa reports some failures (bad key, over capacity) with a 200 and an error
  // field, so a successful status is not proof of results.
  if (typeof body?.error === 'string' && body.error.trim()) {
    return {
      query,
      ok: false,
      results: [],
      output: httpFailure(def.label, res.status, `${body.error}${body?.tag ? ` — ${body.tag}` : ''}`),
    };
  }

  return {
    query,
    ok: true,
    results: def.parse(body, query).slice(0, def.maxResults),
  };
}

/**
 * Compact result block for the model. One numbered entry per source with the
 * URL always present (collected into the Sources button automatically) and
 * the date when known or inferable from the URL/metadata.
 */
export function formatSearchResults(label: string, query: string, results: WebSearchResult[]): string {
  const todayIso = localIsoDate();
  const header = `Web search results — ${label} — Today: ${todayIso} — query: "${query}" (${results.length} result${results.length === 1 ? '' : 's'})`;
  const lines: string[] = [header];
  let used = header.length;

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const dateLabel = r.publishedDate || inferPublishedDate(r);
    const meta = [r.site, dateLabel, r.detail].filter(Boolean).join(' · ');
    const block = [
      '',
      `${i + 1}. ${r.title}`,
      `   ${r.url}`,
      meta ? `   ${meta}` : '',
      r.snippet ? `   ${r.snippet}` : '',
    ]
      .filter((line) => line !== '')
      .join('\n');
    if (used + block.length > MAX_OUTPUT_CHARS) break;
    lines.push(block);
    used += block.length;
  }

  lines.push(
    '',
    `Use these as evidence (check result dates against today ${todayIso}; if hits look outdated for a current/latest question, refine with a fresher window or official domain). Stop searching once they answer the request. Write clean prose with no inline citations or [title](URL) links — the Sources button below your reply handles attribution. Never invent URLs, dates, or quotations.`
  );
  return lines.join('\n');
}

