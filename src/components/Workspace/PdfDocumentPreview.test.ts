import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The PDF worker is a separate `.mjs` asset. Static hosts normally serve it as
 * JavaScript, but the Electron production server maps unknown extensions to
 * text/html; a module worker with a non-JS MIME is rejected by Chromium. The
 * resolver must fall back to a blob worker in that case.
 */
beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('resolvePdfWorkerSrc', () => {
  it('uses the emitted asset URL when it is served as JavaScript', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('export {}', { headers: { 'content-type': 'text/javascript' } }))
    );
    const { resolvePdfWorkerSrc } = await import('../../utils/pdfWorker');
    const src = await resolvePdfWorkerSrc();
    expect(src.endsWith('.mjs') || src.includes('pdf.worker')).toBe(true);
    expect(src.startsWith('blob:')).toBe(false);
  });

  it('falls back to a blob worker when the asset arrives as text/html', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('self.onmessage = () => {};', { headers: { 'content-type': 'text/html' } }))
    );
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pdf-worker');
    const { resolvePdfWorkerSrc } = await import('../../utils/pdfWorker');
    const src = await resolvePdfWorkerSrc();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(src).toBe('blob:pdf-worker');
  });

  it('never wraps an HTML shell in a worker blob', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<!doctype html><html><body>app</body></html>', { headers: { 'content-type': 'text/html' } }))
    );
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:should-not-exist');
    const { resolvePdfWorkerSrc } = await import('../../utils/pdfWorker');
    const src = await resolvePdfWorkerSrc();
    expect(src.startsWith('blob:')).toBe(false);
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});
