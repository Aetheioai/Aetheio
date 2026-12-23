import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from './native/bridge';

interface ByokFetchOptions {
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  maxRetryAfterMs?: number;
  /** Streaming callers own body recovery; other responses are fully read within the attempt. */
  stream?: boolean;
  /** Wall-clock budget across all attempts in ms. */
  deadlineMs?: number;
  /** Disable for non-idempotent requests (e.g. billed POST searches). */
  retryOnTimeout?: boolean;
}

const DEFAULTS: Required<ByokFetchOptions> = {
  timeoutMs: 15_000,
  retries: 2,
  backoffMs: 300,
  maxRetryAfterMs: 8_000,
  stream: false,
  deadlineMs: 35_000,
  retryOnTimeout: true,
};

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason ?? new DOMException('Request aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

// Jitter prevents synchronized retries (thundering herd).
function withJitter(ms: number): number {
  return ms + Math.floor(Math.random() * Math.min(250, ms));
}

function retryAfterMs(res: Response, maxMs: number): number | null {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, maxMs);
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.max(0, Math.min(at - Date.now(), maxMs));
  return null;
}

interface NativeHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

function normalizeHeaders(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  new Headers(initHeaders).forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

async function nativeHttpFetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let body: string | undefined;
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') {
      body = init.body;
    } else if (init.body instanceof URLSearchParams) {
      body = init.body.toString();
    } else {
      throw new Error('Native HTTP fallback does not support non-string request bodies');
    }
  }
  const res = await invoke<NativeHttpResponse>('native_http_fetch', {
    url,
    method: (init.method || 'GET').toUpperCase(),
    headers: normalizeHeaders(init.headers),
    body,
    timeoutMs,
  });
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

// Clone so a failed read leaves res intact; HTTP error bodies are best-effort.
async function bufferedBody(res: Response, interrupted: Promise<never>): Promise<ArrayBuffer | null> {
  try {
    return await Promise.race([res.clone().arrayBuffer(), interrupted]);
  } catch (err) {
    if (res.status >= 400) return null;
    throw err;
  }
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: ByokFetchOptions = {}
): Promise<Response> {
  const { timeoutMs, retries, backoffMs, maxRetryAfterMs, stream, deadlineMs, retryOnTimeout } = {
    ...DEFAULTS,
    ...opts,
  };
  let lastError: unknown = new Error('Network request failed');
  let nextWaitMs = 0;
  const externalSignal = init.signal;
  const deadlineAt = Number.isFinite(deadlineMs) ? Date.now() + deadlineMs : Infinity;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) break;
    if (attempt > 0) await sleep(Math.min(withJitter(nextWaitMs), remainingMs), externalSignal);
    if (deadlineAt - Date.now() <= 0) break;
    externalSignal?.throwIfAborted();
    const controller = new AbortController();
    const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
    const attemptMs = Math.max(1, Math.min(timeoutMs, deadlineAt - Date.now()));
    const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), attemptMs);
    let rejectAbort!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(signal.reason);
      signal.addEventListener('abort', rejectAbort, { once: true });
    });
    let returnedStream = false;
    let status: number | undefined;
    let readingBody = false;
    try {
      let res: Response;
      try {
        res = await Promise.race([fetch(url, { ...init, signal }), interrupted]);
      } catch (fetchErr) {
        // Bypass WebView CORS blocks in Tauri desktop for any provider, present or future.
        if (!stream && isTauriRuntime() && fetchErr instanceof TypeError && !signal.aborted) {
          res = await Promise.race([nativeHttpFetch(url, init, attemptMs), interrupted]);
        } else {
          throw fetchErr;
        }
      }
      externalSignal?.throwIfAborted();
      status = res.status;
      if (isTransientStatus(res.status) && attempt < retries) {
        nextWaitMs = retryAfterMs(res, maxRetryAfterMs) ?? backoffMs * 2 ** attempt;
        void res.body?.cancel().catch(() => {});
        continue;
      }
      if (stream || !res.body) {
        returnedStream = stream;
        return res;
      }
      readingBody = true;
      const body = await bufferedBody(res, interrupted);
      externalSignal?.throwIfAborted();
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (err) {
      externalSignal?.throwIfAborted();
      const timedOut =
        err instanceof DOMException
          ? err.name === 'TimeoutError'
          : !readingBody && controller.signal.aborted;
      const errObj = timedOut
        ? new Error('Request timed out')
        : err instanceof Error
          ? err
          : new Error(String(err));
      if (status !== undefined) {
        Object.assign(errObj, { status });
      }
      lastError = errObj;
      if (status !== undefined && status >= 400 && !isTransientStatus(status)) {
        throw errObj;
      }
      if (timedOut && !retryOnTimeout) throw errObj;
      nextWaitMs = backoffMs * 2 ** attempt;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', rejectAbort);
      // A returned stream still follows the caller's signal through AbortSignal.any.
      if (!returnedStream) controller.abort();
    }
  }

  if (deadlineAt !== Infinity && Date.now() >= deadlineAt) throw new Error('Request timed out');
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
