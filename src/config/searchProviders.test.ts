/**
 * searchProviders.test.ts — offline tests for the search engine adapters.
 * No network access: request building and response parsing are pure.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { SEARCH_ENGINES } from './searchProviders';

describe('Exa adapter', () => {
  const exa = SEARCH_ENGINES.exa;

  it('trims a long snippet so one result cannot flood the context window', () => {
    const results = exa.parse({
      results: [{ title: 'Long', url: 'https://long.test', highlights: ['x'.repeat(1000)] }],
    });
    expect(results[0].snippet.length).toBeLessThanOrEqual(450);
    expect(results[0].snippet.endsWith('…')).toBe(true);
  });

  it('prefers a highlight as the snippet and falls back to text', () => {
    const results = exa.parse({
      results: [
        {
          title: 'Docs',
          url: 'https://nextjs.org/docs?x=1',
          highlights: ['Matchers are configured in middleware.'],
          text: 'long body',
          publishedDate: '2026-01-02',
          author: 'Lee',
        },
        { title: 'No highlight', url: 'https://example.com/a', text: 'body text' },
        { title: 'No url at all' },
      ],
    });
    expect(results).toHaveLength(2);
    expect(results[0].snippet).toBe('Matchers are configured in middleware.');
    expect(results[0].site).toBe('nextjs.org');
    expect(results[0].publishedDate).toBe('2026-01-02');
    expect(results[0].detail).toBe('Lee');
    expect(results[1].snippet).toBe('body text');
  });
});

describe('Firecrawl adapter', () => {
  const firecrawl = SEARCH_ENGINES.firecrawl;

  it('never sends includeDomains and excludeDomains together', () => {
    // Firecrawl rejects the pair, so an include list takes precedence.
    const body = JSON.parse(
      String(firecrawl.buildRequest({ query: 'q', includeDomains: ['arxiv.org'], excludeDomains: ['pinterest.com'] }, 'k').init.body)
    );
    expect(body.includeDomains).toEqual(['arxiv.org']);
    expect(body.excludeDomains).toBeUndefined();
  });

  it('parses grouped web and news results, using page text when present', () => {
    const results = firecrawl.parse({
      success: true,
      data: {
        web: [{ title: 'Docs', url: 'https://docs.test/a', description: 'short description' }],
        news: [{ title: 'Announcement', url: 'https://news.test/b', snippet: 'news snippet', date: '2026-03-01', markdown: 'x'.repeat(2000) }],
        images: [{ title: 'ignored', imageUrl: 'https://img.test/i.png', url: 'https://x.test' }],
      },
    });
    expect(results).toHaveLength(2);
    expect(results[0].snippet).toBe('short description');
    expect(results[1].site).toBe('news.test');
    expect(results[1].publishedDate).toBe('2026-03-01');
    // Scraped page text gets a longer leash than a snippet, still bounded.
    expect(results[1].snippet.length).toBeLessThanOrEqual(1200);
  });
});

/**
 * TinyFish is only free for as long as we stick to its Search API. Its Web
 * Agents and Browser sessions (and the finite trial step allowance) are the
 * paid side, so these tests pin the free boundary shut: every request must go
 * to the search host, and no paid endpoint may appear in the module at all.
 */
describe('TinyFish stays on the free Search API', () => {
  const tinyfish = SEARCH_ENGINES.tinyfish;
  const FREE_HOST = 'api.search.tinyfish.ai';

  it('keeps every search request on the free host, whatever the arguments', () => {
    const variants = [
      {},
      { numResults: 10 },
      { domainType: 'news', days: 1 },
      { domainType: 'research_paper', days: 365 },
      { includeDomains: ['arxiv.org'], excludeDomains: ['pinterest.com'] },
      { location: 'BD', language: 'bn', purpose: 'exam prep' },
      { domainType: 'bogus', days: -5, includeDomains: 'not-an-array' as any },
    ];
    for (const extra of variants) {
      const { url } = tinyfish.buildRequest({ query: 'q', ...(extra as any) }, 'k');
      expect(new URL(url).host).toBe(FREE_HOST);
    }
  });

  it('keeps the key check on the free host too', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await tinyfish.validateKey('tf-key');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0][0])).host).toBe(FREE_HOST);
  });

  it('names no TinyFish agent, browser or other paid endpoint anywhere', () => {
    // A static guard: the adapter is the only place these URLs could appear, so
    // if someone wires up an agent/browser call the suite fails here instead of
    // on the user's next invoice.
    const source = readFileSync(new URL('./searchProviders.ts', import.meta.url), 'utf8');
    const urls = source.match(/https:\/\/[a-z0-9.-]*tinyfish\.ai[^\s'"`]*/gi) ?? [];
    expect(new Set(urls)).toEqual(
      new Set([
        // the free Search API (the single allowed request target)
        'https://api.search.tinyfish.ai',
        // the key dashboard and docs — plain pages the user opens, not API calls
        'https://agent.tinyfish.ai/api-keys',
        'https://docs.tinyfish.ai/search-api',
      ])
    );
  });
});

describe('TinyFish adapter', () => {
  const tinyfish = SEARCH_ENGINES.tinyfish;

  it('drops the recency window for research papers and maps to pub_year_min/pub_year_max instead', () => {
    const { url } = tinyfish.buildRequest({ query: 'q', domainType: 'research_paper', days: 30 }, 'k');
    const qs = new URL(url).searchParams;
    expect(qs.get('recency_minutes')).toBeNull();
    expect(qs.get('domain_type')).toBe('research_paper');
    expect(Number(qs.get('pub_year_min'))).toBeGreaterThanOrEqual(2025);

    const explicit = new URL(
      tinyfish.buildRequest({ query: 'q', domainType: 'research_paper', pubYearMin: 2024, pubYearMax: 2026 }, 'k').url
    ).searchParams;
    expect(explicit.get('pub_year_min')).toBe('2024');
    expect(explicit.get('pub_year_max')).toBe('2026');
  });

  it('normalizes results, including academic metadata', () => {
    const results = tinyfish.parse({
      results: [
        {
          position: 1,
          site_name: 'arxiv.org',
          title: 'A Paper',
          snippet: 'Abstract…',
          url: 'https://arxiv.org/abs/1',
          authors: ['Ada', 'Grace', 'Alan', 'Ignored'],
          venue: 'NeurIPS',
          year: 2025,
          cited_by_count: 12,
        },
        { position: 2, site_name: 'example.com', title: '', snippet: 'no url', url: '' },
      ],
    });
    expect(results).toHaveLength(1);
    expect(results[0].site).toBe('arxiv.org');
    expect(results[0].snippet).toBe('Abstract…');
    expect(results[0].publishedDate).toBe('2025');
    expect(results[0].detail).toContain('Ada, Grace, Alan');
    expect(results[0].detail).toContain('NeurIPS');
    expect(results[0].detail).toContain('2025');
    expect(results[0].detail).toContain('12 citations');
  });
});
