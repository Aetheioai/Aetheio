/**
 * Pixabay image provider for `image_search`. Signed image URLs expire after
 * ~1 day, while the attribution `pageUrl` remains valid.
 */

import { fetchWithRetry } from './byokFetch';
import { formatImageResults, type ImageResult, type ImageSearchOutcome, type ImageSearchOptions } from './imageSearchTypes';
import { isPixabayReady, useImageSearchStore } from '../store/useImageSearchStore';

const MAX_RESULTS = 16;
const PIXABAY_API = 'https://pixabay.com/api/';

/** Restrict embeddable assets and pages to Pixabay hosts so crafted results cannot inject arbitrary domains. */
const PIXABAY_IMAGE_HOST = /^https:\/\/(?:pixabay\.com\/get\/|cdn\.pixabay\.com\/)/;
const PIXABAY_PAGE_HOST = /^https:\/\/pixabay\.com\/(photos|illustrations|vectors)\//;

function cleanPixabayUrl(url: unknown, pattern: RegExp): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  return pattern.test(trimmed) ? trimmed.split('?')[0] : '';
}

function parseHit(hit: any): ImageResult | null {
  const thumbUrl =
    cleanPixabayUrl(hit?.webformatURL, PIXABAY_IMAGE_HOST) ||
    cleanPixabayUrl(hit?.previewURL, PIXABAY_IMAGE_HOST);
  if (!thumbUrl) return null;
  const tags = typeof hit?.tags === 'string' ? hit.tags.trim() : '';
  if (!tags) return null;
  const user = typeof hit?.user === 'string' ? hit.user.trim() : '';
  return {
    title: tags.split(', ').slice(0, 3).join(', '),
    thumbUrl,
    thumbWidth: typeof hit?.webformatWidth === 'number' ? hit.webformatWidth : 0,
    thumbHeight: typeof hit?.webformatHeight === 'number' ? hit.webformatHeight : 0,
    fullUrl: cleanPixabayUrl(hit?.largeImageURL, PIXABAY_IMAGE_HOST),
    pageUrl: cleanPixabayUrl(hit?.pageURL, PIXABAY_PAGE_HOST),
    credit: [user, 'Pixabay License'].filter(Boolean).join(' · '),
  };
}

export async function searchPixabayImages(query: string, opts: ImageSearchOptions & { limit?: number } = {}): Promise<ImageSearchOutcome> {
  const trimmed = (query || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!trimmed) {
    return {
      ok: false,
      query: '',
      results: [],
      output: 'image_search needs a non-empty query. Re-issue the call with a query string, or answer without images.',
    };
  }

  const apiKey = (useImageSearchStore.getState().providers.pixabay?.apiKey || '').trim();
  if (!apiKey || !isPixabayReady()) {
    return {
      ok: false,
      query: trimmed,
      results: [],
      output:
        "The pixabay source is not connected: no Pixabay key is saved. Tell the user to add one in Settings → Web search → Image search, or re-issue the call with source 'commons' instead.",
    };
  }

  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 6), 3), MAX_RESULTS);
  const params = new URLSearchParams({
    key: apiKey,
    q: trimmed,
    image_type: 'all',
    safesearch: 'true',
    per_page: String(limit),
  });

  let res: Response;
  try {
    res = await fetchWithRetry(
      `${PIXABAY_API}?${params.toString()}`,
      { signal: opts.signal, headers: { Accept: 'application/json' } },
      { timeoutMs: 15_000, retries: 1, backoffMs: 500 }
    );
  } catch (err: any) {
    const timedOut = /timed out/i.test(String(err?.message || ''));
    return {
      ok: false,
      query: trimmed,
      results: [],
      output: timedOut
        ? 'image_search timed out contacting Pixabay. Tell the user and answer without images, or try source \'commons\'.'
        : `image_search could not reach Pixabay (${err?.message || 'network error'}). Tell the user to check their connection and answer without images.`,
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      query: trimmed,
      results: [],
      output:
        res.status === 400 || res.status === 401
          ? "image_search failed: Pixabay rejected the saved key. Tell the user to re-check their Pixabay key in Settings → Web search → Image search, or use source 'commons'."
          : res.status === 429
            ? "image_search hit Pixabay's rate limit (100 requests per minute). Wait a moment before calling it again, or use source 'commons'."
            : `image_search failed: Pixabay returned status ${res.status}. Tell the user briefly and answer without images.`,
    };
  }

  const body = await res.json().catch(() => null);
  const hits: any[] = Array.isArray(body?.hits) ? body.hits : [];
  const results = hits.map(parseHit).filter((r): r is ImageResult => r !== null).slice(0, limit);

  if (results.length === 0) {
    return {
      ok: true,
      query: trimmed,
      results: [],
      output: `image_search returned no images for "${trimmed}" on Pixabay. Tell the user, do not invent image URLs, and consider trying source 'commons'.`,
    };
  }

  return { ok: true, query: trimmed, results, output: formatImageResults('Pixabay', trimmed, results) };
}
