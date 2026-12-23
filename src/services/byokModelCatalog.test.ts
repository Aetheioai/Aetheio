/**
 * byokModelCatalog.test.ts — offline tests for live model catalogs.
 *
 * Covers response parsing for every wire shape (OpenAI, Anthropic, Gemini
 * native), dedupe/sort, the catalog fetchers (endpoint derivation + auth headers),
 * and smart URL detection for the simplified connect-provider flow. No network.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  parseCatalogResponse,
  dedupeAndSort,
  fetchBuiltinCatalog,
  fetchCustomCatalog,
} from './byokModelCatalog';

describe('catalog parsing', () => {
  it('parses OpenAI-style { data: [{ id, name }] } listings', () => {
    const models = parseCatalogResponse('openai', 'openai', {
      data: [
        { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini' },
        { id: 'gpt-4o' },
      ],
    });
    expect(models).toEqual([
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini' },
      { id: 'gpt-4o', name: 'gpt-4o' },
    ]);
  });

  it('captures release timestamps so search can rank newest first', () => {
    const models = parseCatalogResponse('openai', 'openrouter', {
      data: [
        { id: 'new', name: 'New', created: 1_760_000_000 },
        { id: 'iso', name: 'Iso', created_at: '2026-01-02T03:04:05Z' },
        { id: 'undated', name: 'Undated' },
      ],
    });
    expect(models[0].createdAt).toBe(1_760_000_000_000);
    expect(models[1].createdAt).toBe(Date.parse('2026-01-02T03:04:05Z'));
    expect(models[2]).toEqual({ id: 'undated', name: 'Undated' });
  });

  it('parses Gemini native listings, stripping the models/ prefix', () => {
    const models = parseCatalogResponse('openai', 'gemini', {
      models: [
        { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
        { name: 'models/text-embedding-004', displayName: 'Text Embedding 004' },
      ],
    });
    // The embedding is kept but marked non-text: pickers hide it, and can still
    // reveal it without refetching.
    expect(models).toEqual([
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      { id: 'text-embedding-004', name: 'Text Embedding 004', nonText: 'embedding' },
    ]);
  });

  it('uses Gemini capability methods to catch opaque non-chat ids', () => {
    const models = parseCatalogResponse('openai', 'gemini', {
      models: [
        { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/aqa', supportedGenerationMethods: ['generateAnswer'] },
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
      ],
    });
    expect(models.map((m) => [m.id, m.nonText ?? 'text'])).toEqual([
      ['embedding-001', 'embedding'],
      ['aqa', 'other'],
      ['gemini-2.5-flash', 'text'],
      ['gemini-2.5-flash-preview-tts', 'audio'],
    ]);
  });

  it('marks non-text models in a flat OpenAI-style listing', () => {
    const models = parseCatalogResponse('openai', 'openai', {
      data: [
        { id: 'gpt-4o' },
        { id: 'text-embedding-3-small' },
        { id: 'whisper-1' },
        { id: 'dall-e-3' },
      ],
    });
    expect(models.map((m) => [m.id, m.nonText ?? 'text'])).toEqual([
      ['gpt-4o', 'text'],
      ['text-embedding-3-small', 'embedding'],
      ['whisper-1', 'audio'],
      ['dall-e-3', 'image'],
    ]);
  });

  it('trusts OpenRouter architecture over the name', () => {
    const models = parseCatalogResponse('openai', 'openrouter', {
      data: [
        // Declares text output despite living behind a vision-capable model.
        { id: 'google/gemini-2.5-flash', architecture: { output_modalities: ['text'] } },
        // Legacy arrow string: image in, image out.
        { id: 'some/image-editor', architecture: { modality: 'text+image->image' } },
        // No metadata at all — the name decides.
        { id: 'black-forest-labs/flux-schnell' },
      ],
    });
    expect(models.map((m) => [m.id, m.nonText ?? 'text'])).toEqual([
      ['google/gemini-2.5-flash', 'text'],
      ['some/image-editor', 'image'],
      ['black-forest-labs/flux-schnell', 'image'],
    ]);
  });

  it('returns [] for malformed payloads instead of throwing', () => {
    expect(parseCatalogResponse('openai', 'openai', null)).toEqual([]);
    expect(parseCatalogResponse('openai', 'openai', {})).toEqual([]);
    expect(parseCatalogResponse('openai', 'openai', { data: 'nope' })).toEqual([]);
    expect(parseCatalogResponse('openai', 'openai', { data: [null, {}, { id: 'ok' }] })).toEqual([
      { id: 'ok', name: 'ok' },
    ]);
  });

  it('dedupes by id and orders by most recent release', () => {
    const sorted = dedupeAndSort([
      { id: 'older', name: 'Older', createdAt: 1_000 },
      { id: 'undated-b', name: 'Bravo' },
      { id: 'newest', name: 'Newest', createdAt: 3_000 },
      { id: 'undated-a', name: 'Alpha' },
      { id: 'middle', name: 'Middle', createdAt: 2_000 },
      { id: 'newest', name: 'Newest duplicate', createdAt: 500 },
    ]);
    expect(sorted.map((m) => m.id)).toEqual([
      'newest',
      'middle',
      'older',
      'undated-a',
      'undated-b',
    ]);
  });
});

describe('catalog fetching', () => {
  const okListing = (body: unknown = { data: [{ id: 'gpt-4o', name: 'GPT-4o' }] }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
    );
  };

  afterEach(() => vi.unstubAllGlobals());

  it('derives /models from a base URL and lists a custom endpoint keylessly', async () => {
    okListing();
    const result = await fetchCustomCatalog('https://api.example.com/v1/chat/completions', 'openai', 'none', '');
    expect(result.ok).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual(['gpt-4o']);
    const [url, init] = (fetch as any).mock.calls[0];
    expect(url).toBe('https://api.example.com/v1/models');
    // auth-less endpoints must not send an empty Authorization header
    expect(init.headers).toEqual({});
  });

  it('never throws and reports an auth failure without a key retry storm', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    const result = await fetchBuiltinCatalog('openai', 'bad');
    expect(result).toEqual({ ok: false, models: [], error: 'Authentication failed — check the API key' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('strips query parameters from 404 error messages', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    const result = await fetchCustomCatalog(
      'https://api.example.com/v1/models?key=super-secret-value',
      'openai',
      'none',
      ''
    );
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain('super-secret-value');
    expect(result.error).toContain('https://api.example.com/v1/models');
  });

  it('does not collide in-flight Gemini catalog fetches for different API keys', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ models: [{ name: 'models/g-1' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await Promise.all([
      fetchBuiltinCatalog('gemini', 'key-aaaa-1111'),
      fetchBuiltinCatalog('gemini', 'key-bbbb-2222'),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

