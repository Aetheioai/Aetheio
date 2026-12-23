/**
 * webSearchService.test.ts — offline tests for search dispatch and the
 * model-facing result block. Global fetch is mocked; no network access.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  searchWeb,
  resetTinyFishRateLimiterForTests,
} from './webSearchService';
import { normalizeSearchArgs } from './agent/tools/webTools';
import { resetSearchStoreForTests, useSearchStore } from '../store/useSearchStore';
import { useChatStore } from '../store/useChatStore';

const exaBody = {
  results: [
    { title: 'Next.js docs', url: 'https://nextjs.org/docs/middleware', highlights: ['Matchers live in middleware.'], publishedDate: '2026-01-02' },
    { title: 'Blog post', url: 'https://blog.example.com/mw', text: 'How middleware matchers work.' },
  ],
};

const tinyBody = {
  results: [
    { position: 1, site_name: 'github.com', title: 'middleware.ts', snippet: 'Matcher config', url: 'https://github.com/x/y' },
  ],
};

function configure(engine: 'exa' | 'tinyfish', apiKey = 'test-key') {
  resetSearchStoreForTests();
  useSearchStore.getState().setEngine(engine);
  useSearchStore.getState().setApiKey(engine, apiKey);
  // Dispatch is gated on the per-chat switch too — flip it like the plus-menu
  // toggle does so the tests exercise the connected-and-on path.
  useChatStore.getState().setWebSearchOn(true);
}

beforeEach(() => {
  resetSearchStoreForTests();
  resetTinyFishRateLimiterForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('searchWeb', () => {
  it('searches every query variant and fuses duplicate sources', async () => {
    configure('exa');
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const results =
        body.query === 'tokio runtime'
          ? [{ title: 'Tokio', url: 'https://tokio.rs', highlights: ['Tokio is an async runtime.'] }]
          : [
              { title: 'Async book', url: 'https://rust-lang.github.io/async-book', highlights: ['Async Rust.'] },
              { title: 'Tokio', url: 'https://tokio.rs', highlights: ['Tokio is an async runtime.'] },
            ];
      return Promise.resolve(new Response(JSON.stringify({ results }), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await searchWeb({ query: 'rust async runtime', queries: ['tokio runtime'] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.output).toContain('+1 variant');
    expect(out.results.filter((r) => r.url === 'https://tokio.rs')).toHaveLength(1);
  });

  it('caps variants at three requests so one search cannot become a sweep', async () => {
    configure('exa');
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"results":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await searchWeb({ query: 'q1', queries: ['q1', 'q2', 'q3', 'q4', 'q5'] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('asks each variant for only its share of the requested results', async () => {
    configure('exa');
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"results":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // Fused output is capped at numResults, so three full-sized bills per
    // variant would buy results nobody sees.
    await searchWeb({ query: 'a', queries: ['b', 'c'], numResults: 7 });
    const asked = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).numResults);
    expect(asked).toEqual([3, 3, 3]);

    fetchMock.mockClear();
    await searchWeb({ query: 'a', numResults: 7 });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).numResults).toBe(7);
  });

  it('keeps the successful query when one variant fails definitively', async () => {
    configure('exa');
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.query === 'bad variant') {
        return Promise.resolve(new Response('{"error":"Invalid API key"}', { status: 401 }));
      }
      return Promise.resolve(new Response(JSON.stringify(exaBody), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await searchWeb({ query: 'next middleware matchers', queries: ['bad variant'] });
    expect(out.ok).toBe(true);
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.output).toContain('https://nextjs.org/docs/middleware');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('treats an Exa error payload sent with status 200 as a failure', async () => {
    configure('exa');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Exa is over capacity', tag: 'SERVICE_OVERLOADED' }), { status: 200 }))
    );
    const out = await searchWeb({ query: 'q' });
    expect(out.ok).toBe(false);
    expect(out.output).toContain('SERVICE_OVERLOADED');
  });

  it('protects TinyFish free-tier burst limit by trimming variants near 30/min and stopping at 30/min', async () => {
    configure('tinyfish', 'tf-key');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(tinyBody), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // 25 single-variant calls fit cleanly; the 26th with 3 variants collapses to 1 to stay under 30/min.
    for (let i = 0; i < 25; i += 1) {
      const ok = await searchWeb({ query: `q-${i}` });
      expect(ok.ok).toBe(true);
    }
    fetchMock.mockClear();
    const throttled = await searchWeb({ query: 'burst-a', queries: ['burst-b', 'burst-c'] });
    expect(throttled.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 4; i += 1) {
      expect((await searchWeb({ query: `fill-${i}` })).ok).toBe(true);
    }
    const capped = await searchWeb({ query: 'over-limit' });
    expect(capped.ok).toBe(false);
    expect(capped.output).toMatch(/30 searches\/minute/i);
  });

  it('short-circuits on an aborted signal and refunds TinyFish quota on transport failure', async () => {
    configure('tinyfish', 'tf-key');
    const ac = new AbortController();
    ac.abort();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);

    const aborted = await searchWeb({ query: 'skip' }, { signal: ac.signal });
    expect(aborted.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const failed = await searchWeb({ query: 'net-fail' });
    expect(failed.ok).toBe(false);
    fetchMock.mockResolvedValue(new Response(JSON.stringify(tinyBody), { status: 200 }));
    for (let i = 0; i < 30; i += 1) {
      expect((await searchWeb({ query: `ok-${i}` })).ok).toBe(true);
    }
  });
});

describe('normalizeSearchArgs', () => {
  it('accepts snake_case filter aliases and comma-separated domain strings', () => {
    const normalized = normalizeSearchArgs({
      query: 'release notes',
      after_date: '2026-01-01',
      before_date: '2026-12-31',
      domain_type: 'news',
      include_domains: 'example.com, docs.example.com',
      pub_year_min: '2025',
      num_results: '8',
    });
    expect(normalized).toMatchObject({
      query: 'release notes',
      afterDate: '2026-01-01',
      beforeDate: '2026-12-31',
      domainType: 'news',
      includeDomains: ['example.com', 'docs.example.com'],
      pubYearMin: 2025,
      numResults: 8,
    });
  });
});
