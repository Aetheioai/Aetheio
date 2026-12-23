/**
 * wikimediaImageSearch.ts — Freely licensed image search over Wikimedia
 * Commons, the only image source that needs no key, has no quota and is
 * callable straight from the browser (CORS via `origin=*`).
 *
 * The tool hands the model thumbnail URLs from the Wikimedia image hosts,
 * which the reply embeds as markdown images; the CSP already allows remote
 * https images, and the markdown sanitizer's urlTransform passes https:
 * sources through.
 */

import { fetchWithRetry } from './byokFetch';
import { formatImageResults, type ImageResult, type ImageSearchOutcome, type ImageSearchOptions } from './imageSearchTypes';

const MAX_RESULTS = 16;
/**
 * The embed is also what the lightbox opens full screen, so it is requested
 * wide enough for a retina display and a zoomed view rather than at the
 * 640px a thumbnail strip would need.
 */
const THUMB_WIDTH = 1024;

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';

/**
 * Only URLs served from the Wikimedia image hosts may reach the reply. Full
 * files come from upload.wikimedia.org, scaled thumbnails from
 * thumb.wikimedia.org; anything else in the API response (or injected into a
 * query) is dropped here, so a prompt cannot talk the model into embedding an
 * arbitrary domain.
 */
const COMMONS_IMAGE_HOST = /^https:\/\/(?:upload|thumb)\.wikimedia\.org\/wikipedia\//;
const COMMONS_PAGE_HOST = /^https:\/\/commons\.wikimedia\.org\/wiki\//;

/**
 * imageinfo URLs carry ?utm_source=... tracking parameters; the files are
 * served statically, so the whole query string is safe to drop.
 */
function cleanCommonsUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!COMMONS_IMAGE_HOST.test(trimmed)) return '';
  return trimmed.split('?')[0];
}

function cleanCommonsPageUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!COMMONS_PAGE_HOST.test(trimmed)) return '';
  return trimmed.split('?')[0];
}

/** Commons metadata fields carry HTML (links, markup); plain text is all the model needs. */
function stripHtml(html: unknown): string {
  if (typeof html !== 'string') return '';
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readMeta(extmetadata: any, key: string): string {
  return stripHtml(extmetadata?.[key]?.value);
}

function parsePage(page: any): ImageResult | null {
  const info = Array.isArray(page?.imageinfo) ? page.imageinfo[0] : null;
  const thumbUrl = cleanCommonsUrl(info?.thumburl);
  if (!thumbUrl) return null;
  const title = typeof page?.title === 'string' ? page.title.replace(/^File:/, '').trim() : '';
  if (!title) return null;

  const author = readMeta(info?.extmetadata, 'Artist');
  const license = readMeta(info?.extmetadata, 'LicenseShortName');
  const credit = [author, license].filter(Boolean).join(' · ');

  return {
    title,
    thumbUrl,
    thumbWidth: typeof info?.thumbwidth === 'number' ? info.thumbwidth : 0,
    thumbHeight: typeof info?.thumbheight === 'number' ? info.thumbheight : 0,
    fullUrl: cleanCommonsUrl(info?.url),
    pageUrl: cleanCommonsPageUrl(info?.descriptionurl),
    credit,
  };
}

interface ImageSearchOptionsWithLimit extends ImageSearchOptions {
  /** How many candidates to request (1–16, default 6). */
  limit?: number;
}

/** Runs one Commons image search. Never throws. */
export async function searchWikimediaImages(query: string, opts: ImageSearchOptionsWithLimit = {}): Promise<ImageSearchOutcome> {
  const trimmed = (query || '').replace(/\s+/g, ' ').trim();
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 6), 1), MAX_RESULTS);
  if (!trimmed) {
    return {
      ok: false,
      query: '',
      results: [],
      output:
        'image_search needs a non-empty query. Re-issue the call with a query string, or answer without images.',
    };
  }

  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    generator: 'search',
    // File namespace only, bitmaps and drawings only: excludes video, audio
    // and document files that a bare search would return.
    gsrsearch: `filetype:bitmap|drawing ${trimmed}`,
    gsrnamespace: '6',
    gsrlimit: String(limit),
    prop: 'imageinfo',
    iiprop: 'url|size|extmetadata',
    iiurlwidth: String(THUMB_WIDTH),
    // Anonymous CORS: without this the browser cannot read the response.
    origin: '*',
  });

  let res: Response;
  try {
    res = await fetchWithRetry(
      `${COMMONS_API}?${params.toString()}`,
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
        ? 'image_search timed out contacting Wikimedia Commons. Tell the user and answer without images.'
        : `image_search could not reach Wikimedia Commons (${err?.message || 'network error'}). Tell the user to check their connection and answer without images.`,
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      query: trimmed,
      results: [],
      output: `image_search failed: Wikimedia Commons returned status ${res.status}. Tell the user briefly and answer without images.`,
    };
  }

  const body = await res.json().catch(() => null);
  const pages: any[] = Array.isArray(body?.query?.pages) ? body.query.pages : [];
  const results = pages.map(parsePage).filter((r): r is ImageResult => r !== null).slice(0, limit);

  if (results.length === 0) {
    return {
      ok: true,
      query: trimmed,
      results: [],
      output: `image_search returned no images for "${trimmed}" on Wikimedia Commons. Tell the user, and do not invent image URLs — write the answer without images.`,
    };
  }

  return { ok: true, query: trimmed, results, output: formatImageResults('Wikimedia Commons', trimmed, results) };
}
