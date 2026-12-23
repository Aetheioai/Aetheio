import { searchWeb } from '../../webSearchService';
import { searchWikimediaImages } from '../../wikimediaImageSearch';
import { searchPixabayImages } from '../../pixabayImageSearch';
import { isPixabayReady } from '../../../store/useImageSearchStore';
import { fetchWebPages, prepareWebFetch } from '../../webFetchService';
import { getSearchEngine, type SearchParams } from '../../../config/searchProviders';
import { getActiveSearchEngine, isTinyFishReady, isWebSearchReady } from '../../../store/useSearchStore';
import type { AgentTool, AgentToolDefinition } from '../toolRegistry';

const WWW_PREFIX_RE = /^www\./;

function getWebSearchToolDefinition(): AgentToolDefinition | null {
  const engine = getActiveSearchEngine();
  if (!engine || !isWebSearchReady()) return null;
  const def = getSearchEngine(engine);
  if (!def) return null;
  return {
    type: 'function',
    function: {
      name: def.tool.name,
      description: def.tool.description,
      parameters: def.tool.parameters,
    },
  };
}

function getWebFetchToolDefinition(): AgentToolDefinition | null {
  if (!isTinyFishReady()) return null;
  return {
    type: 'function',
    function: {
      name: 'web_fetch',
      description:
        'Read up to 10 public URLs as clean markdown, HTML, or JSON via TinyFish Fetch.',
      parameters: {
        type: 'object',
        properties: {
          urls: {
            type: 'array',
            items: { type: 'string' },
            description: 'Public http(s) URLs to read (max 10).',
          },
          format: {
            type: 'string',
            enum: ['markdown', 'html', 'json'],
            description: 'Content format. Default markdown.',
          },
          purpose: {
            type: 'string',
            description: 'Optional: why you are fetching these pages.',
          },
        },
        required: ['urls'],
      },
    },
  };
}

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function coerceStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const items = value
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const items = value.split(',').map((v) => v.trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function firstString(raw: Record<string, any>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    if (typeof raw[key] === 'string') return raw[key];
  }
  return undefined;
}

export function normalizeSearchArgs(args: any): SearchParams {
  const raw = args && typeof args === 'object' ? args : {};
  const query =
    typeof raw.query === 'string' && raw.query.trim()
      ? raw.query
      : typeof raw.input === 'string' && raw.input.trim()
        ? raw.input
        : typeof args === 'string'
          ? args
          : '';
  return {
    query: query.trim(),
    queries: Array.isArray(raw.queries)
      ? raw.queries.filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0)
      : undefined,
    numResults: coerceNumber(raw.numResults ?? raw.num_results ?? raw.limit),
    includeDomains: coerceStringList(raw.includeDomains ?? raw.include_domains),
    excludeDomains: coerceStringList(raw.excludeDomains ?? raw.exclude_domains),
    days: coerceNumber(raw.days),
    afterDate: firstString(raw, 'afterDate', 'after_date', 'startPublishedDate', 'start_published_date'),
    beforeDate: firstString(raw, 'beforeDate', 'before_date', 'endPublishedDate', 'end_published_date'),
    category: typeof raw.category === 'string' ? raw.category : undefined,
    categories: coerceStringList(raw.categories),
    domainType: firstString(raw, 'domainType', 'domain_type'),
    pubYearMin: coerceNumber(raw.pubYearMin ?? raw.pub_year_min),
    pubYearMax: coerceNumber(raw.pubYearMax ?? raw.pub_year_max),
    news: raw.news === true ? true : undefined,
    fullContent: raw.fullContent === true || raw.full_content === true ? true : undefined,
    location: typeof raw.location === 'string' ? raw.location : undefined,
    language: typeof raw.language === 'string' ? raw.language : undefined,
    purpose: typeof raw.purpose === 'string' ? raw.purpose : undefined,
  };
}

export const webSearchTool: AgentTool = {
  name: 'web_search',
  maxOutputChars: 8_000,
  getDefinition: () => getWebSearchToolDefinition(),
  async execute(args, ctx) {
    const params = normalizeSearchArgs(args);
    if (!params.query) {
      return {
        output:
          'web_search needs a non-empty query. Re-issue the call with a query string, or answer without searching.',
        failed: true,
        madeProgress: false,
      };
    }
    const { ok, output, results, engine } = await searchWeb(params, { signal: ctx.signal });
    return { output, results, engine, failed: !ok, madeProgress: ok };
  },
};

export const webFetchTool: AgentTool = {
  name: 'web_fetch',
  maxOutputChars: 36_000,
  getDefinition: () => getWebFetchToolDefinition(),
  async execute(args, ctx) {
    const { params, rejected } = prepareWebFetch(args);
    if (params.urls.length === 0) {
      const reason = rejected.length
        ? ` These were rejected as non-public or non-http(s): ${rejected.slice(0, 5).join(', ')}.`
        : '';
      return {
        output: `web_fetch needs at least one public http(s) URL.${reason} Re-issue the call with URLs from the search results, or answer without fetching.`,
        failed: true,
      };
    }
    const outcome = await fetchWebPages(params, { signal: ctx.signal });
    const notice = rejected.length
      ? `\n\nSkipped ${rejected.length} non-public or invalid URL${rejected.length === 1 ? '' : 's'}: ${rejected.slice(0, 5).join(', ')}`
      : '';
    return {
      output: `${outcome.output}${notice}`,
      uiSummary: outcome.summary,
      failed: !outcome.ok,
      engine: 'tinyfish',
      results: outcome.pages.map((page) => ({
        title: page.title || page.url,
        url: page.finalUrl || page.url,
        snippet: page.text.slice(0, 200),
        site: (() => {
          try {
            return new URL(page.finalUrl || page.url).hostname.replace(WWW_PREFIX_RE, '');
          } catch {
            return '';
          }
        })(),
      })),
    };
  },
};

export const imageSearchTool: AgentTool = {
  name: 'image_search',
  maxOutputChars: 8_000,
  getDefinition: () => {
    const pixabayReady = isPixabayReady();
    const parameters: Record<string, unknown> = {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What the image should show, e.g. "Eiffel Tower at sunset".',
        },
        numResults: {
          type: 'number',
          description: 'Candidates to return (default 6, max 16); ask for more for a gallery or several subjects.',
        },
        ...(pixabayReady
          ? {
              source: {
                type: 'string',
                enum: ['commons', 'pixabay'],
                description:
                  'commons: Wikimedia Commons (encyclopedic, strong on landmarks, science, history). pixabay: stock-style photos. Default commons.',
              },
            }
          : {}),
      },
      required: ['query'],
    };
    return {
      type: 'function',
      function: {
        name: 'image_search',
        description: pixabayReady
          ? 'Search freely licensed images on Wikimedia Commons or Pixabay (`source="pixabay"`). Returns embeddable URLs with author and license credits.'
          : 'Search freely licensed images on Wikimedia Commons. Returns embeddable URLs with author and license credits.',
        parameters,
      },
    };
  },
  async execute(args, ctx) {
    const raw = args && typeof args === 'object' ? args : {};
    const query = typeof raw.query === 'string' && raw.query.trim() ? raw.query : typeof args === 'string' ? args : '';
    const limit = typeof raw.numResults === 'number' && raw.numResults > 0 ? raw.numResults : undefined;
    const source = raw.source === 'pixabay' && isPixabayReady() ? 'pixabay' : 'commons';
    const outcome =
      source === 'pixabay'
        ? await searchPixabayImages(query, { signal: ctx.signal, limit })
        : await searchWikimediaImages(query, { signal: ctx.signal, limit });
    return {
      output: outcome.output,
      uiSummary: outcome.results.length > 0
        ? `Found ${outcome.results.length} image${outcome.results.length === 1 ? '' : 's'} for "${outcome.query.slice(0, 80)}"`
        : undefined,
      results: outcome.results.map((r) => ({
        title: r.title,
        url: r.pageUrl || r.thumbUrl,
        snippet: r.credit,
        site: source === 'pixabay' ? 'pixabay.com' : 'commons.wikimedia.org',
      })),
      failed: !outcome.ok,
      madeProgress: outcome.ok,
    };
  },
};
