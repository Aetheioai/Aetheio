/**
 * Packaged Electron builds only map `.js`, serving `.mjs` as `text/html` which
 * Chromium rejects for module workers; fall back to a cached `blob:` URL then.
 */
let workerSrcPromise: Promise<string> | null = null;

export function resolvePdfWorkerSrc(): Promise<string> {
  if (!workerSrcPromise) {
    workerSrcPromise = (async () => {
      const worker: { default: string } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
      const url = worker.default;
      try {
        const response = await fetch(url);
        if (!response.ok) return url;
        const contentType = response.headers.get('content-type') || '';
        if (/javascript|ecmascript/i.test(contentType)) return url;
        const source = await response.text();
        // A missing asset can fall back to the app's HTML shell; never wrap
        // that in a worker blob (it would fail with a misleading syntax error).
        if (!source.trim() || /^\s*</.test(source)) return url;
        return URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      } catch {
        // Offline/file:// hosts cannot fetch the asset; let pdf.js try the URL.
        return url;
      }
    })().catch((error) => {
      workerSrcPromise = null;
      throw error;
    });
  }
  return workerSrcPromise;
}
