/** Per-model provider discovery for OpenRouter (`GET /models/{author}/{slug}/endpoints`). */

import { fetchWithRetry } from './byokFetch';

const ENDPOINTS_BASE = 'https://openrouter.ai/api/v1/models';

interface OpenRouterEndpointPricing {
  prompt?: number;
  completion?: number;
  cacheRead?: number;
}

export interface OpenRouterEndpoint {
  /** Routing id for `provider.only`, e.g. "wafer/mxfp4". */
  tag: string;
  providerName: string;
  quantization?: string;
  contextLength?: number;
  maxCompletionTokens?: number;
  /** 0 = healthy; non-zero means OpenRouter considers it unavailable. */
  status: number;
  uptimeLast30m?: number | null;
  pricing: OpenRouterEndpointPricing;
  supportsTools?: boolean;
}

interface OpenRouterEndpointsResult {
  ok: boolean;
  endpoints: OpenRouterEndpoint[];
  error?: string;
}

export function isOpenRouterEndpointAvailable(endpoint: OpenRouterEndpoint): boolean {
  return endpoint.status === 0;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function toTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** OpenRouter legitimately returns `endpoints: []` for fixed-route variants like `:free`. */
export function parseEndpointsResponse(data: any): OpenRouterEndpoint[] {
  const list =
    (Array.isArray(data?.data?.endpoints) && data.data.endpoints) ||
    (Array.isArray(data?.endpoints) && data.endpoints) ||
    [];
  if (!Array.isArray(list)) return [];

  const seen = new Set<string>();
  const out: OpenRouterEndpoint[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const tag = toTrimmedString(raw.tag);
    // Without a tag there is no way to address this endpoint through
    // provider.only, so it cannot be offered as a routing choice.
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);

    const quantization = toTrimmedString(raw.quantization);
    const endpoint: OpenRouterEndpoint = {
      tag,
      providerName: toTrimmedString(raw.provider_name) || tag,
      status: toNumber(raw.status) ?? 0,
      pricing: {
        prompt: toNumber(raw.pricing?.prompt),
        completion: toNumber(raw.pricing?.completion),
        cacheRead: toNumber(raw.pricing?.input_cache_read),
      },
    };
    if (quantization && quantization.toLowerCase() !== 'unknown') endpoint.quantization = quantization;
    const contextLength = toNumber(raw.context_length);
    if (contextLength !== undefined) endpoint.contextLength = contextLength;
    const maxCompletionTokens = toNumber(raw.max_completion_tokens);
    if (maxCompletionTokens !== undefined) endpoint.maxCompletionTokens = maxCompletionTokens;
    const uptime = toNumber(raw.uptime_last_30m);
    if (uptime !== undefined) endpoint.uptimeLast30m = uptime;
    if (Array.isArray(raw.supported_parameters)) {
      endpoint.supportsTools = raw.supported_parameters.includes('tools');
    }
    out.push(endpoint);
  }
  return out;
}

const ENDPOINTS_CACHE_TTL_MS = 5 * 60 * 1000;
const endpointsCache = new Map<string, { expiresAt: number; result: OpenRouterEndpointsResult }>();
const endpointsInFlight = new Map<string, Promise<OpenRouterEndpointsResult>>();

export async function fetchOpenRouterEndpoints(
  modelId: string,
  apiKey: string
): Promise<OpenRouterEndpointsResult> {
  const id = (modelId || '').trim();
  if (!id) return { ok: false, endpoints: [], error: 'No model selected' };

  const key = (apiKey || '').trim();
  const cacheKey = `${id}:${key.slice(-8)}`;
  const cached = endpointsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }
  const existing = endpointsInFlight.get(cacheKey);
  if (existing) return existing;

  const encodedPath = id.split('/').map(encodeURIComponent).join('/');
  const promise = (async (): Promise<OpenRouterEndpointsResult> => {
    try {
      const res = await fetchWithRetry(`${ENDPOINTS_BASE}/${encodedPath}/endpoints`, {
        method: 'GET',
        headers: key ? { Authorization: `Bearer ${key}` } : {},
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, endpoints: [], error: 'Authentication failed — check the OpenRouter key' };
      }
      if (res.status === 404) {
        return { ok: false, endpoints: [], error: 'OpenRouter does not list this model' };
      }
      if (!res.ok) {
        return { ok: false, endpoints: [], error: `Request failed (Status ${res.status})` };
      }
      const data = await res.json();
      const result: OpenRouterEndpointsResult = { ok: true, endpoints: parseEndpointsResponse(data) };
      endpointsCache.set(cacheKey, { expiresAt: Date.now() + ENDPOINTS_CACHE_TTL_MS, result });
      return result;
    } catch (err: any) {
      return { ok: false, endpoints: [], error: err?.message || 'Network error while fetching providers' };
    } finally {
      endpointsInFlight.delete(cacheKey);
    }
  })();

  endpointsInFlight.set(cacheKey, promise);
  return promise;
}
