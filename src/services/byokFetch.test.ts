/**
 * byokFetch.test.ts — offline tests for the hardened fetch helper.
 * Uses a mocked global fetch; no network access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithRetry } from './byokFetch';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const okResponse = () => new Response('{}', { status: 200 });

describe('fetchWithRetry', () => {
  it('retries on 429 and network errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('slow down', { status: 429 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchWithRetry('https://x.test/api', {}, { backoffMs: 1 });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry definitive 401/403/404 responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('nope', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchWithRetry('https://x.test/api', {}, { backoffMs: 1 });
    expect(res.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a failed response body before returning it', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('terminated')); },
      })))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchWithRetry('https://x.test/api', {}, { retries: 1, backoffMs: 1 });
    expect(await res.json()).toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps returned streams connected to caller cancellation without replaying their bodies', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn((_url: string, init: RequestInit) => Promise.resolve(new Response(new ReadableStream({
      start(body) {
        init.signal!.addEventListener('abort', () => body.error(init.signal!.reason), { once: true });
      },
    }))));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchWithRetry('https://x.test/api', { signal: controller.signal }, { stream: true });
    const body = res.text();
    const rejected = expect(body).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns the last response when the retry budget is spent on HTTP errors', async () => {
    // The caller still needs the provider's body (quota message, rate-limit
    // reason), so an exhausted budget must not become a synthetic throw.
    // A fresh Response per call — the helper cancels the body of the
    // intermediate attempts, which would poison a reused instance.
    const fetchMock = vi.fn().mockImplementation(async () => new Response('out of credits', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchWithRetry('https://x.test/api', {}, { retries: 2, backoffMs: 1 });
    expect(res.status).toBe(429);
    expect(await res.text()).toBe('out of credits');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps the HTTP status when an error body cannot be read', async () => {
    // Losing a 429's body must not turn into a transport error: the caller
    // still has to see the status to print the rate-limit copy.
    const fetchMock = vi.fn().mockImplementation(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('terminated')); },
    }), { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchWithRetry('https://x.test/api', {}, { retries: 1, backoffMs: 1 });
    expect(res.status).toBe(429);
    expect(await res.text()).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not mislabel a post-response body error as a timeout', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('connection reset')); },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      fetchWithRetry('https://x.test/api', {}, { retries: 0, backoffMs: 1, retryOnTimeout: false })
    ).rejects.toThrow('connection reset');
  });
});
