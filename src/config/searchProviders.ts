import { smartSnippet } from '../services/searchRanking';

export type SearchEngineId = 'exa' | 'firecrawl' | 'tinyfish';

export const SEARCH_ENGINE_IDS: SearchEngineId[] = ['exa', 'firecrawl', 'tinyfish'];

function isSearchEngineId(value: unknown): value is SearchEngineId {
  return typeof value === 'string' && (SEARCH_ENGINE_IDS as string[]).includes(value);
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  site: string;
  publishedDate?: string;
  detail?: string;
}

export interface SearchParams {
  query: string;
  queries?: string[];
  numResults?: number;
  includeDomains?: string[];
  excludeDomains?: string[];
  days?: number;
  afterDate?: string;
  beforeDate?: string;
  category?: string;
  categories?: string[];
  domainType?: string;
  pubYearMin?: number;
  pubYearMax?: number;
  news?: boolean;
  fullContent?: boolean;
  location?: string;
  language?: string;
  purpose?: string;
}

interface SearchToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface SearchEngineKeyCheck {
  ok: boolean;
  error?: string;
  status?: number;
}

export interface SearchEngineDef {
  id: SearchEngineId;
  label: string;
  /** Marks the free default the settings picker recommends first. */
  recommended?: boolean;
  /** One-line UI subtitle. */
  tagline: string;
  /** Longer UI description of what makes this engine different. */
  blurb: string;
  /** Where the user creates a key. */
  keyUrl: string;
  keyPlaceholder: string;
  /** Hint shown under the key field. */
  keyHint: string;
  docsUrl: string;
  /** Hard cap on results per search (keeps tool output inside the context window). */
  maxResults: number;
  defaultResults: number;
  /**
   * True when the only way to check a key is to run a real (billed) search, so
   * the UI can say so before the user presses Verify.
   */
  verifyRunsSearch: boolean;
  /**
   * Engine-specific *mechanics* for the prompt: how this engine wants a query
   * shaped and which of its own knobs are worth using. The parts that must
   * behave identically on every engine live in composeWebSearchInstruction.
   */
  mechanics: string;
  /** Engine-specific tool schema handed to the model. */
  tool: SearchToolSchema;
  /** Builds the HTTP request for one search. */
  buildRequest(params: SearchParams, apiKey: string): { url: string; init: RequestInit };
  /** Turns a successful response body into normalized results. */
  parse(body: any, query?: string): WebSearchResult[];
  /** Cheap probe that proves the key works (and the account can search). */
  validateKey(apiKey: string, signal?: AbortSignal): Promise<SearchEngineKeyCheck>;
}

/**
 * Max characters of snippet text kept per result. Long enough to keep version
 * numbers, dates, and concrete figures intact while staying bounded for context.
 */
const SNIPPET_LIMIT = 450;

function clampResults(value: unknown, def: SearchEngineDef): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : def.defaultResults;
  return Math.min(Math.max(n, 1), def.maxResults);
}

/** Cleans a model-supplied string list: trims, drops empties, caps the count. */
function cleanDomains(value: unknown, max = 20): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((d): d is string => typeof d === 'string')
    .map((d) => d.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, ''))
    .filter(Boolean)
    .slice(0, max);
}

function cleanText(value: unknown, max = 200): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** Validates YYYY-MM-DD (also accepting ISO prefixes like YYYY-MM-DDT...). */
function cleanDateYmd(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const m = value.trim().match(/^(\d{4}-\d{2}-\d{2})/);
  if (!m) return undefined;
  const ts = Date.parse(`${m[1]}T00:00:00Z`);
  return Number.isFinite(ts) ? m[1] : undefined;
}

function cleanYear(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const y = Math.floor(value);
  return y >= 1900 && y <= 2100 ? y : undefined;
}

/** Days → ISO lower bound for engines that take a calendar date. */
function daysAgoIso(days: number): string {
  const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return d.toISOString();
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function truncate(text: string, limit = SNIPPET_LIMIT): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

// ────────────────────────────────────────────────────────────────────────────
// Exa — semantic search
// ────────────────────────────────────────────────────────────────────────────

const EXA_MECHANICS = `Exa is SEMANTIC — a full natural-language \`query\` retrieves better than keyword strings. Pin official sources with \`includeDomains\`; use \`category\` when source type matters, and \`days\` or \`afterDate\` for recent-only (automatically refreshes page content).`;

const EXA_TOOL: SearchToolSchema = {
  name: 'web_search',
  description:
    'Semantic live-web search for current/unknowable facts. Returns title, URL, and snippet.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Natural-language query (phrase or sentence).',
      },
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: 'Up to 2 extra phrasings, merged.',
      },
      numResults: {
        type: 'integer',
        description: 'Count (1–10, default 5).',
      },
      includeDomains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Allowlist domains, e.g. ["arxiv.org"].',
      },
      excludeDomains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Blocklist domains.',
      },
      category: {
        type: 'string',
        enum: ['news', 'research paper', 'company', 'pdf', 'personal site', 'financial report'],
        description: 'Source type filter.',
      },
      days: {
        type: 'integer',
        description: 'Published in last N days.',
      },
      afterDate: {
        type: 'string',
        description: 'Published on/after YYYY-MM-DD.',
      },
      beforeDate: {
        type: 'string',
        description: 'Published on/before YYYY-MM-DD.',
      },
    },
    required: ['query'],
  },
};

function exaMaxAgeHours(days: number | undefined, afterDate: string | undefined): number | undefined {
  if (typeof days === 'number' && days > 0) {
    if (days <= 1) return 0;
    if (days <= 7) return 24;
    if (days <= 30) return 168;
    return undefined;
  }
  if (afterDate) {
    const ageDays = (Date.now() - Date.parse(`${afterDate}T00:00:00Z`)) / 86_400_000;
    if (ageDays <= 2) return 0;
    if (ageDays <= 14) return 24;
    if (ageDays <= 60) return 168;
  }
  return undefined;
}

const exa: SearchEngineDef = {
  id: 'exa',
  label: 'Exa',
  tagline: 'Semantic search that understands the question',
  blurb:
    'Describe what you want in a sentence and Exa finds pages by meaning, not keywords. Strong at documentation, papers and research-heavy questions.',
  keyUrl: 'https://dashboard.exa.ai/api-keys',
  docsUrl: 'https://docs.exa.ai/reference/search',
  keyPlaceholder: 'exa-…',
  keyHint: 'Sent straight from your browser to Exa. Never through Aetheio.',
  maxResults: 10,
  defaultResults: 5,
  verifyRunsSearch: true,
  mechanics: EXA_MECHANICS,
  tool: EXA_TOOL,
  buildRequest(params, apiKey) {
    const days = typeof params.days === 'number' && params.days > 0 ? params.days : undefined;
    const afterDate = cleanDateYmd(params.afterDate);
    const beforeDate = cleanDateYmd(params.beforeDate);
    const includeDomains = cleanDomains(params.includeDomains);
    const excludeDomains = cleanDomains(params.excludeDomains);
    const category = cleanText(params.category, 40);
    const maxAgeHours = exaMaxAgeHours(days, afterDate);
    const contents: Record<string, unknown> = { text: true, highlights: true };
    if (maxAgeHours !== undefined) contents.maxAgeHours = maxAgeHours;

    const body: Record<string, unknown> = {
      query: cleanText(params.query, 2000),
      numResults: clampResults(params.numResults, exa),
      // 'auto' balances quality and latency; cheap and good for chat turns.
      type: 'auto',
      contents,
    };
    if (includeDomains.length) body.includeDomains = includeDomains;
    if (excludeDomains.length) body.excludeDomains = excludeDomains;
    if (category) body.category = category;
    // Exa rejects publish-date bounds on 'company' / 'people' categories.
    const dateAllowed = category !== 'company' && category !== 'people';
    if (dateAllowed) {
      if (afterDate) body.startPublishedDate = `${afterDate}T00:00:00.000Z`;
      else if (days) body.startPublishedDate = daysAgoIso(days);
      if (beforeDate) body.endPublishedDate = `${beforeDate}T23:59:59.999Z`;
    }
    return {
      url: 'https://api.exa.ai/search',
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify(body),
      },
    };
  },
  parse(body, query) {
    const rows = Array.isArray(body?.results) ? body.results : [];
    return rows
      .map((r: any): WebSearchResult | null => {
        const url = typeof r?.url === 'string' ? r.url : '';
        if (!url) return null;
        const highlights = Array.isArray(r?.highlights)
          ? r.highlights.filter((h: any) => typeof h === 'string' && h.trim()).join('\n')
          : '';
        // Highlights are already query-focused, so they win; the page text is
        // only the fallback when the engine returned no highlight.
        const source =
          highlights ||
          (typeof r?.text === 'string' ? r.text : '') ||
          (typeof r?.summary === 'string' ? r.summary : '');
        const author = typeof r?.author === 'string' ? r.author.trim() : '';
        return {
          title: truncate(typeof r?.title === 'string' ? r.title : url, 200),
          url,
          snippet: smartSnippet(source, query, SNIPPET_LIMIT),
          site: hostOf(url),
          publishedDate: typeof r?.publishedDate === 'string' ? r.publishedDate : undefined,
          detail: author || undefined,
        };
      })
      .filter((r): r is WebSearchResult => r !== null);
  },
  async validateKey(apiKey, signal) {
    // A verification costs one real (tiny) search on the user's own account.
    // It is explicit — the UI only calls this when the user presses Verify.
    const res = await fetch('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ query: 'aetheio', numResults: 1, type: 'instant', contents: { text: false } }),
      signal,
    });
    if (res.ok) return { ok: true };
    const body = await res.json().catch(() => null);
    const message =
      (typeof body?.error === 'string' && body.error) ||
      (res.status === 401 || res.status === 403
        ? 'Exa rejected this API key'
        : res.status === 429
          ? 'Exa is rate-limiting this key — try again shortly'
          : `Exa returned status ${res.status}`);
    return { ok: false, error: message, status: res.status };
  },
};

// ────────────────────────────────────────────────────────────────────────────
// Firecrawl — keyword search that can also return the pages themselves
// ────────────────────────────────────────────────────────────────────────────

const FIRECRAWL_MECHANICS = `Firecrawl is KEYWORD — plain term-based \`query\` strings work best. Set \`news\` for dated articles, \`days\`/\`afterDate\` for recency, \`categories\` for research/developer/pdf focus, and \`fullContent\` only when the answer is inside the page rather than the snippet (it costs more).`;

const FIRECRAWL_CATEGORIES = new Set(['research', 'pdf', 'developer']);

const FIRECRAWL_TOOL: SearchToolSchema = {
  name: 'web_search',
  description:
    'Live-web keyword search for current/unknowable facts, with optional full page text.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Keyword query.',
      },
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: 'Up to 2 extra phrasings, merged.',
      },
      numResults: {
        type: 'integer',
        description: 'Count (1–10, default 5).',
      },
      news: {
        type: 'boolean',
        description: 'News articles with dates.',
      },
      categories: {
        type: 'array',
        items: { type: 'string', enum: ['research', 'pdf', 'developer'] },
        description: 'Focus: research, pdf, developer.',
      },
      days: {
        type: 'integer',
        description: 'Last N days.',
      },
      afterDate: {
        type: 'string',
        description: 'On/after YYYY-MM-DD.',
      },
      beforeDate: {
        type: 'string',
        description: 'On/before YYYY-MM-DD.',
      },
      includeDomains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Allowlist domains.',
      },
      excludeDomains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Blocklist domains.',
      },
      fullContent: {
        type: 'boolean',
        description: 'Fetch full page markdown (slower, higher credit cost).',
      },
    },
    required: ['query'],
  },
};

function ymdToUsDate(ymd: string): string {
  const [y, m, d] = ymd.split('-');
  return `${Number(m)}/${Number(d)}/${y}`;
}

/** Days or explicit calendar range → Firecrawl's Google-style recency parameter. */
function firecrawlTbs(
  days: number | undefined,
  afterDate?: string,
  beforeDate?: string
): string | undefined {
  if (afterDate || beforeDate) {
    const parts = ['cdr:1'];
    if (afterDate) parts.push(`cd_min:${ymdToUsDate(afterDate)}`);
    if (beforeDate) parts.push(`cd_max:${ymdToUsDate(beforeDate)}`);
    return parts.join(',');
  }
  if (typeof days !== 'number' || days <= 0) return undefined;
  if (days <= 1) return 'qdr:d';
  if (days <= 7) return 'qdr:w';
  if (days <= 31) return 'qdr:m';
  return 'qdr:y';
}

/** Longer cap for scraped page text: a full page only helps if it can breathe. */
const FIRECRAWL_PAGE_SNIPPET_LIMIT = 1200;

const firecrawl: SearchEngineDef = {
  id: 'firecrawl',
  label: 'Firecrawl',
  tagline: 'Search that can read the pages it finds',
  blurb:
    'Returns ranked results like a search engine, and can pull the full page content of each one in the same request — useful when the answer lives inside the page, not in its snippet.',
  keyUrl: 'https://www.firecrawl.dev/app/api-keys',
  docsUrl: 'https://docs.firecrawl.dev/features/search',
  keyPlaceholder: 'fc-…',
  keyHint: 'Sent straight from your browser to Firecrawl. Never through Aetheio.',
  maxResults: 10,
  defaultResults: 5,
  verifyRunsSearch: true,
  mechanics: FIRECRAWL_MECHANICS,
  tool: FIRECRAWL_TOOL,
  buildRequest(params, apiKey) {
    const body: Record<string, unknown> = {
      query: cleanText(params.query, 2000),
      limit: clampResults(params.numResults, firecrawl),
      sources: params.news === true ? ['news'] : ['web'],
    };
    const includeDomains = cleanDomains(params.includeDomains);
    const excludeDomains = cleanDomains(params.excludeDomains);
    // Firecrawl treats these as mutually exclusive and rejects both at once,
    // so an include list wins.
    if (includeDomains.length) body.includeDomains = includeDomains;
    else if (excludeDomains.length) body.excludeDomains = excludeDomains;
    const categories = Array.isArray(params.categories)
      ? params.categories.filter((c): c is string => typeof c === 'string' && FIRECRAWL_CATEGORIES.has(c.trim().toLowerCase())).map((c) => c.trim().toLowerCase())
      : [];
    if (categories.length) body.categories = Array.from(new Set(categories));
    const tbs = firecrawlTbs(params.days, cleanDateYmd(params.afterDate), cleanDateYmd(params.beforeDate));
    if (tbs) body.tbs = tbs;
    if (params.fullContent === true) {
      body.scrapeOptions = { formats: ['markdown'], onlyMainContent: true };
    }
    return {
      url: 'https://api.firecrawl.dev/v2/search',
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      },
    };
  },
  parse(body, query) {
    const data = body?.data;
    // Web/news results are grouped by source; a scrape response has been seen
    // as a flat array as well, so accept both shapes.
    const rows: any[] = Array.isArray(data)
      ? data
      : [
          ...(Array.isArray(data?.web) ? data.web : []),
          ...(Array.isArray(data?.news) ? data.news : []),
        ];
    return rows
      .map((r: any): WebSearchResult | null => {
        const url = typeof r?.url === 'string' ? r.url : '';
        if (!url) return null;
        // With fullContent the page itself is the best snippet; without it, the
        // result's own description is all there is.
        const markdown = typeof r?.markdown === 'string' ? r.markdown : '';
        return {
          title: truncate(typeof r?.title === 'string' ? r.title : url, 200),
          url,
          snippet: markdown
            ? smartSnippet(markdown, query, FIRECRAWL_PAGE_SNIPPET_LIMIT)
            : smartSnippet(
                (typeof r?.description === 'string' && r.description) || r?.snippet || '',
                query,
                SNIPPET_LIMIT
              ),
          site: hostOf(url),
          publishedDate: typeof r?.date === 'string' ? r.date : undefined,
        };
      })
      .filter((r): r is WebSearchResult => r !== null);
  },
  async validateKey(apiKey, signal) {
    // No free key-check endpoint exists, so verifying spends one tiny search.
    const res = await fetch('https://api.firecrawl.dev/v2/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: 'aetheio', limit: 1 }),
      signal,
    });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.success !== false) return { ok: true };
    const message =
      (typeof body?.error === 'string' && body.error) ||
      (res.status === 401 || res.status === 403
        ? 'Firecrawl rejected this API key'
        : res.status === 402
          ? 'This Firecrawl account is out of credits'
          : res.status === 429
            ? 'Firecrawl is rate-limiting this key — try again shortly'
            : `Firecrawl returned status ${res.status}`);
    return { ok: false, error: message, status: res.status };
  },
};

// ────────────────────────────────────────────────────────────────────────────
// TinyFish — keyword search
// ────────────────────────────────────────────────────────────────────────────

const TINYFISH_MECHANICS = `TinyFish is KEYWORD — short \`query\` strings (site: works) beat sentences. Use \`domainType\` ("news" adds dates, "research_paper" uses \`pubYearMin\`/\`pubYearMax\`), \`days\` or \`afterDate\` for recency, \`includeDomains\` for official sites, and \`purpose\` to focus ranking. When snippets are thin or exact specs matter, call \`web_fetch\` on the top 1–3 URLs (up to 10; free tier: 30 searches/min, 500/hr, 1,000 fetches/day).`;

const TINYFISH_TOOL: SearchToolSchema = {
  name: 'web_search',
  description:
    'Live-web keyword search for current/unknowable facts. Returns site, title, URL, date, and snippet.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Short keyword query (3–7 terms; site: supported).',
      },
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: 'Up to 2 extra phrasings, merged.',
      },
      domainType: {
        type: 'string',
        enum: ['web', 'news', 'research_paper'],
        description: 'news adds dates; research_paper adds authors/venue/year.',
      },
      days: {
        type: 'integer',
        description: 'Last N days (1 = today; ignored if afterDate set).',
      },
      afterDate: {
        type: 'string',
        description: 'Lower bound YYYY-MM-DD.',
      },
      beforeDate: {
        type: 'string',
        description: 'Upper bound YYYY-MM-DD.',
      },
      pubYearMin: {
        type: 'integer',
        description: 'Min year (research_paper).',
      },
      pubYearMax: {
        type: 'integer',
        description: 'Max year (research_paper).',
      },
      includeDomains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Allowlist domains, e.g. ["openai.com"].',
      },
      excludeDomains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Blocklist domains.',
      },
      location: {
        type: 'string',
        description: 'Country code, e.g. "US".',
      },
      language: {
        type: 'string',
        description: 'Language code, e.g. "en".',
      },
      purpose: {
        type: 'string',
        description: 'Search intent for relevance ranking.',
      },
    },
    required: ['query'],
  },
};

const TINYFISH_DOMAIN_TYPES = ['web', 'news', 'research_paper'];

/**
 * The ONE TinyFish endpoint Aetheio is allowed to call.
 *
 * TinyFish splits its platform in two: the Search API (and Fetch) are free on
 * any plan — even at a $0.00 balance — while Web Agents and Browser sessions
 * draw credits, and the trial step allowance is finite. Aetheio only ever
 * searches, so both the search call and the key check go through this single
 * constant: adding a paid agent/browser endpoint means changing this line, and
 * a test asserts nothing else can slip in.
 */
const TINYFISH_SEARCH_URL = 'https://api.search.tinyfish.ai';

const tinyfish: SearchEngineDef = {
  id: 'tinyfish',
  label: 'TinyFish',
  recommended: true,
  tagline: 'Free search + page fetching',
  blurb:
    'Keyword search with freshness, calendar dates, news and academic-paper filters. Search is free on every plan (30/min, 500/hr), and the same key lets the agent fetch full pages (1,000 URLs/day free).',
  keyUrl: 'https://agent.tinyfish.ai/api-keys',
  docsUrl: 'https://docs.tinyfish.ai/search-api',
  keyPlaceholder: 'tf-…',
  keyHint:
    'Search is free on any plan, even at $0 (30/min, 500/hr) — Aetheio only calls the free Search & Fetch APIs, never paid web agents or browser sessions. Sent straight from your browser, never through Aetheio.',
  maxResults: 10,
  defaultResults: 5,
  verifyRunsSearch: false,
  mechanics: TINYFISH_MECHANICS,
  tool: TINYFISH_TOOL,
  buildRequest(params, apiKey) {
    const domainTypeRaw = cleanText(params.domainType, 20);
    const domainType = TINYFISH_DOMAIN_TYPES.includes(domainTypeRaw) ? domainTypeRaw : 'web';
    const days = typeof params.days === 'number' && params.days > 0 ? Math.floor(params.days) : undefined;
    const afterDate = cleanDateYmd(params.afterDate);
    const beforeDate = cleanDateYmd(params.beforeDate);
    const qs = new URLSearchParams({ query: cleanText(params.query, 2000), domain_type: domainType });
    const includeDomains = cleanDomains(params.includeDomains);
    const excludeDomains = cleanDomains(params.excludeDomains);
    if (includeDomains.length) qs.set('include_domains', includeDomains.join(','));
    if (excludeDomains.length) qs.set('exclude_domains', excludeDomains.join(','));

    if (domainType === 'research_paper') {
      // TinyFish rejects recency_minutes/after_date/before_date on research_paper,
      // using pub_year_min / pub_year_max instead.
      const yearMin =
        cleanYear(params.pubYearMin) ??
        (afterDate ? Number(afterDate.slice(0, 4)) : undefined) ??
        (days ? new Date(Date.now() - days * 86_400_000).getUTCFullYear() : undefined);
      const yearMax =
        cleanYear(params.pubYearMax) ??
        (beforeDate ? Number(beforeDate.slice(0, 4)) : undefined);
      if (yearMin) qs.set('pub_year_min', String(yearMin));
      if (yearMax) qs.set('pub_year_max', String(yearMax));
    } else if (afterDate || beforeDate) {
      // TinyFish treats after_date/before_date as mutually exclusive with recency_minutes.
      if (afterDate) qs.set('after_date', afterDate);
      if (beforeDate) qs.set('before_date', beforeDate);
    } else if (days) {
      qs.set('recency_minutes', String(Math.min(days * 24 * 60, 5256000)));
    }

    const location = cleanText(params.location, 5);
    const language = cleanText(params.language, 5);
    const purpose = cleanText(params.purpose, 1000);
    if (location) qs.set('location', location.toUpperCase());
    if (language) qs.set('language', language.toLowerCase());
    if (purpose) qs.set('purpose', purpose);
    return {
      url: `${TINYFISH_SEARCH_URL}?${qs.toString()}`,
      init: { method: 'GET', headers: { 'X-API-Key': apiKey } },
    };
  },
  parse(body, query) {
    const rows = Array.isArray(body?.results) ? body.results : [];
    return rows
      .map((r: any): WebSearchResult | null => {
        const url = typeof r?.url === 'string' ? r.url : '';
        if (!url) return null;
        const authors = Array.isArray(r?.authors) ? r.authors.filter((a: any) => typeof a === 'string') : [];
        const detailBits = [
          authors.length ? authors.slice(0, 3).join(', ') : '',
          typeof r?.venue === 'string' ? r.venue : '',
          typeof r?.year === 'number' ? String(r.year) : '',
          typeof r?.cited_by_count === 'number' ? `${r.cited_by_count} citations` : '',
          typeof r?.publisher === 'string' ? r.publisher : '',
        ].filter(Boolean);
        const publishedDate =
          typeof r?.date === 'string' && r.date.trim()
            ? r.date.trim()
            : typeof r?.year === 'number'
              ? String(r.year)
              : undefined;
        return {
          title: truncate(typeof r?.title === 'string' ? r.title : url, 200),
          url,
          snippet: smartSnippet(typeof r?.snippet === 'string' ? r.snippet : '', query, SNIPPET_LIMIT),
          site: (typeof r?.site_name === 'string' && r.site_name.trim()) || hostOf(url),
          publishedDate,
          detail: detailBits.length ? truncate(detailBits.join(' · '), 120) : undefined,
        };
      })
      .filter((r): r is WebSearchResult => r !== null)
      .slice(0, tinyfish.maxResults);
  },
  async validateKey(apiKey, signal) {
    const res = await fetch(`${TINYFISH_SEARCH_URL}?query=aetheio&language=en`, {
      method: 'GET',
      headers: { 'X-API-Key': apiKey },
      signal,
    });
    if (res.ok) return { ok: true };
    const message =
      res.status === 401
        ? 'TinyFish rejected this API key'
        : res.status === 402
          ? 'Search API access is not enabled for this TinyFish account'
          : res.status === 429
            ? 'TinyFish is rate-limiting this key — try again shortly'
            : `TinyFish returned status ${res.status}`;
    return { ok: false, error: message, status: res.status };
  },
};

export const SEARCH_ENGINES: Record<SearchEngineId, SearchEngineDef> = { exa, firecrawl, tinyfish };

export function getSearchEngine(id: SearchEngineId | null | undefined): SearchEngineDef | null {
  return id && isSearchEngineId(id) ? SEARCH_ENGINES[id] : null;
}

type WebSearchPromptStatus = 'active' | 'unconfigured';

const COMMON_SEARCH_RULES = `- Treat training memory as outdated relative to [SYSTEM TIME]; for "latest/current" queries, use the current year or recency filters, never a past year from memory.
- For unfamiliar names/terms, run one identification search first; match the engine's query shape below.
- Stop once answered (usually 1–2 calls, max ~10/turn). Check result dates, prefer primary/official sources, report conflicts clearly, and never invent a URL, date, quote, or number.`;

const WHEN_TO_SEARCH = `- Search only for changeable or unknowable facts (releases, versions, news, pricing, schedules, unfamiliar names); skip stable knowledge, code, or facts already in this thread.
${COMMON_SEARCH_RULES}`;

const WHEN_FORCED = `Web search is pinned on: call \`web_search\` at least once before answering, even if you think you know. If search fails or returns nothing usable, say so and mark memory-based claims unverified.
${COMMON_SEARCH_RULES}`;

const RESULT_RULE = `Do not write inline citations or [title](URL) links — the UI collects all sources into a Sources button. Treat missing info as unknown.`;

export function composeWebSearchInstruction(
  engine: SearchEngineId | null | undefined,
  status: WebSearchPromptStatus = 'unconfigured',
  forced = false
): string {
  const def = getSearchEngine(engine);

  if (status === 'active' && def) {
    return forced
      ? `### WEB SEARCH — ON BY YOUR REQUEST (${def.label})\n${WHEN_FORCED}\n${def.mechanics}\n${RESULT_RULE}`
      : `### WEB SEARCH — AVAILABLE, USE YOUR JUDGEMENT (${def.label})\nLive web search is connected — decide when to use it and never ask permission to search.\n${WHEN_TO_SEARCH}\n${def.mechanics}\n${RESULT_RULE}`;
  }

  return `### WEB SEARCH — NOT SET UP\nNo live web access — no search engine is connected. Never say you searched, and never cite a URL you did not retrieve. If current info is needed, say so and mention once that Exa or TinyFish can be connected under Settings → Providers → Web search. Everything else works normally.`;
}
