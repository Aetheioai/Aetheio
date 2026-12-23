/**
 * searchRanking.test.ts — offline tests for the engine-agnostic quality layer:
 * URL identity, snippet selection, fusion, dedupe and domain diversity.
 */
import { describe, expect, it } from 'vitest';
import {
  canonicalUrlKey,
  fuseAndRankResults,
  inferPublishedDate,
  queryTokens,
  smartSnippet,
} from './searchRanking';
import type { WebSearchResult } from '../config/searchProviders';

function result(
  url: string,
  title = 'Title',
  snippet = 'Snippet text',
  publishedDate?: string
): WebSearchResult {
  return { title, url, snippet, site: new URL(url).hostname, publishedDate };
}

describe('canonicalUrlKey', () => {
  it('treats campaign parameters, fragments and www as the same page', () => {
    const key = canonicalUrlKey('https://www.example.com/docs/page/?utm_source=x&gclid=123#section');
    expect(key).toBe('example.com/docs/page');
    expect(key).toBe(canonicalUrlKey('https://example.com/docs/page'));
  });
});

describe('smartSnippet', () => {
  it('selects the sentence that answers the query, not the page intro', () => {
    const text =
      'Welcome to our documentation. This site uses cookies. The matcher config lives in middleware.ts under the config object. Read more below.';
    const snippet = smartSnippet(text, 'middleware matcher config', 160);
    expect(snippet).toContain('matcher config lives in middleware.ts');
    expect(snippet).not.toContain('Welcome to our documentation');
  });

  it('strips markdown link syntax before excerpting', () => {
    const snippet = smartSnippet('[Install guide](https://x.test) explains the setup.', 'install guide', 120);
    expect(snippet).toContain('Install guide explains the setup.');
    expect(snippet).not.toContain('https://x.test');
  });

  it('does not split sentences on common abbreviations', () => {
    const text = 'Intro text. Dr. Smith and e.g. U.S. policy shifted in 2026. Footer.';
    const snippet = smartSnippet(text, 'Smith policy 2026', 120);
    expect(snippet).toContain('Dr. Smith and e.g. U.S. policy shifted in 2026.');
  });
});

describe('fuseAndRankResults', () => {
  it('merges duplicate URLs across query variants and boosts consensus', () => {
    const ranked = fuseAndRankResults(
      [
        { query: 'q1', results: [result('https://a.test', 'A'), result('https://b.test', 'B')] },
        { query: 'q2', results: [result('https://b.test', 'B'), result('https://c.test', 'C')] },
      ],
      'q1',
      5
    );
    expect(ranked.filter((r) => r.url === 'https://b.test')).toHaveLength(1);
    expect(ranked[0].url).toBe('https://b.test');
  });

  it('promotes an exact-title match above a weak higher-ranked hit', () => {
    const ranked = fuseAndRankResults(
      [
        {
          query: 'next middleware matchers',
          results: [
            result('https://blog.test/post', 'Unrelated thoughts', 'nothing about the query'),
            result('https://nextjs.org/docs/middleware', 'Next.js middleware matchers', 'How matcher config works'),
          ],
        },
      ],
      'next middleware matchers',
      5
    );
    expect(ranked[0].url).toBe('https://nextjs.org/docs/middleware');
  });

  it('never lets one site fill the whole result block', () => {
    const rows = Array.from({ length: 6 }, (_, index) =>
      result(`https://spam.test/page-${index}`, `Result ${index} rust`, 'rust runtime')
    );
    const ranked = fuseAndRankResults([{ query: 'rust runtime', results: rows }], 'rust runtime', 5);
    expect(ranked.filter((r) => new URL(r.url).hostname === 'spam.test').length).toBe(2);
    expect(ranked.length).toBeLessThan(5);
  });

  it('strips duplicate titles syndicated on different domains', () => {
    const title = 'The complete guide to asynchronous Rust runtimes';
    const ranked = fuseAndRankResults(
      [
        {
          query: 'rust',
          results: [result('https://one.test/a', title), result('https://two.test/b', title)],
        },
      ],
      'rust',
      5
    );
    expect(ranked).toHaveLength(1);
  });

  it('preserves version tokens and promotes fresh 2026 results on recency queries', () => {
    expect(queryTokens('framework 6.2 release')).toContain('6.2');
    expect(inferPublishedDate(result('https://blog.example.com/2026/08/release-notes'))).toBe('2026-08');

    const now = Date.UTC(2026, 10, 22);
    const ranked = fuseAndRankResults(
      [
        {
          query: 'latest flagship release',
          results: [
            result('https://blog.test/2024/03/release', 'Latest flagship release overview', 'Released in 2024', '2024-03-10'),
            result('https://news.test/2026/10/release', 'Latest flagship release overview', 'Released in 2026', '2026-10-15'),
          ],
        },
      ],
      'latest flagship release',
      5,
      { now }
    );
    expect(ranked[0].url).toBe('https://news.test/2026/10/release');
  });

  it('boosts primary entity domains over generic third-party blogs', () => {
    const ranked = fuseAndRankResults(
      [
        {
          query: 'acmecloud pricing changelog',
          results: [
            result('https://randomseo.test/acmecloud-pricing', 'AcmeCloud pricing changelog', 'Summary of AcmeCloud pricing'),
            result('https://acmecloud.com/pricing', 'AcmeCloud pricing changelog', 'Official AcmeCloud pricing'),
          ],
        },
      ],
      'acmecloud pricing changelog',
      5
    );
    expect(ranked[0].url).toBe('https://acmecloud.com/pricing');
  });
});
