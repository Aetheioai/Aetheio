import {
  ANTHROPIC_API_HEADERS,
  BYOK_PROVIDERS,
  customModelsEndpoint,
  isByokProviderId,
  type ByokProviderDef,
  type ByokSchema,
  type CustomAuthStyle,
} from '../config/byokProviders';
import { fetchWithRetry } from './byokFetch';
import {
  classifyModel,
  readDeclaredInputModalities,
  readDeclaredOutputModalities,
  type NonTextKind,
} from '../config/modelCapabilities';

export interface CatalogModel {
  id: string;
  name: string;
  /**
   * Release time in epoch milliseconds, when the provider publishes one
   * (OpenAI/OpenRouter `created`, Anthropic `created_at`). Used to rank newer
   * models first; absent means the provider gave us no date.
   */
  createdAt?: number;
  /**
   * Declared input modalities (`text`, `image`, ...), only when the provider
   * publishes them. Absent means unknown, which callers treat as text-only.
   */
  inputModalities?: string[];
  /**
   * Set only when the model is NOT a text chat model — an embedding, reranker,
   * image generator, speech or video model (see modelCapabilities.ts).
   *
   * Marked rather than dropped at fetch time so a picker can hide these by
   * default and still reveal them without a refetch. Absent means text, which
   * keeps the common case (and the persisted catalogs) small.
   */
  nonText?: NonTextKind;
}

interface CatalogFetchResult {
  ok: boolean;
  models: CatalogModel[];
  error?: string;
  /** False when the listing is known to be partial (paginated or capped at MAX_CATALOG_MODELS). */
  complete?: boolean;
}

const DIGITS_ONLY_RE = /^\d+$/;
const MODELS_PREFIX_RE = /^models\//;

function parseCreatedAt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Unix seconds (~1.7e9) vs epoch ms (~1.7e12).
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const raw = value.trim();
    if (!raw) return undefined;
    if (DIGITS_ONLY_RE.test(raw)) return parseCreatedAt(Number(raw));
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function toCatalogModel(id: unknown, name: unknown, createdAt?: unknown): CatalogModel | null {
  const modelId = typeof id === 'string' ? id.trim() : '';
  if (!modelId) return null;
  const label = typeof name === 'string' && name.trim() ? name.trim() : modelId;
  const model: CatalogModel = { id: modelId, name: label };
  const created = parseCreatedAt(createdAt);
  if (created) model.createdAt = created;
  return model;
}

function withCapabilities(model: CatalogModel, entry: any): CatalogModel {
  const inputModalities = readDeclaredInputModalities(entry);
  if (inputModalities) model.inputModalities = inputModalities;
  const kind = classifyModel({
    id: model.id,
    outputModalities: readDeclaredOutputModalities(entry),
    supportedGenerationMethods: entry?.supportedGenerationMethods,
  });
  return kind ? { ...model, nonText: kind } : model;
}

export function parseCatalogResponse(
  schema: ByokSchema,
  providerId: string,
  data: any
): CatalogModel[] {
  if (!data || typeof data !== 'object') return [];

  if (providerId === 'gemini' && Array.isArray(data.models)) {
    return data.models
      .map((m: any) => {
        const id = String(m?.name ?? '').replace(MODELS_PREFIX_RE, '');
        const model = toCatalogModel(id, m?.displayName, m?.createTime ?? m?.created);
        return model ? withCapabilities(model, m) : null;
      })
      .filter((m: CatalogModel | null): m is CatalogModel => m !== null);
  }

  if (!Array.isArray(data.data)) return [];

  return data.data
    .map((m: any) => {
      if (!m) return null;
      const model =
        schema === 'anthropic'
          ? toCatalogModel(m.id, m.display_name, m.created_at ?? m.created)
          : toCatalogModel(m.id, m.name, m.created ?? m.created_at);
      return model ? withCapabilities(model, m) : null;
    })
    .filter((m: CatalogModel | null): m is CatalogModel => m !== null);
}

// Undated entries follow dated ones so partially dated catalogs keep real releases on top.
function compareCatalogModels(a: CatalogModel, b: CatalogModel): number {
  const dateA = a.createdAt ?? 0;
  const dateB = b.createdAt ?? 0;
  if (dateA !== dateB) return dateB - dateA;
  return a.name.localeCompare(b.name);
}

export function dedupeAndSort(models: CatalogModel[]): CatalogModel[] {
  const seen = new Set<string>();
  const out: CatalogModel[] = [];
  for (const m of models) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out.sort(compareCatalogModels);
}

const MAX_CATALOG_MODELS = 1000;

/**
 * Models endpoint for a builtin provider. Gemini uses its native listing
 * (richer display names, embeds filtered by the parser); everything else
 * exposes an OpenAI-compatible `/models` next to the chat path.
 */
function builtinModelsUrl(id: ByokProviderDef['id']): string {
  switch (id) {
    case 'gemini':
      // pageSize maxes at 1000, so a full listing arrives in one request.
      return 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000';
    case 'openai':
      return 'https://api.openai.com/v1/models';
    case 'anthropic':
      // Without an explicit limit Anthropic pages at 20 models.
      return 'https://api.anthropic.com/v1/models?limit=1000';
    case 'deepseek':
      return 'https://api.deepseek.com/v1/models';
    case 'openrouter':
    default:
      return 'https://openrouter.ai/api/v1/models';
  }
}

function hasMoreCatalogPages(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  if (data.has_more === true) return true;
  const token = data.nextPageToken ?? data.next_page_token;
  return typeof token === 'string' && token.length > 0;
}

/**
 * Turns an already-downloaded models payload into a catalog result. Shared by
 * the fetchers and by the key-validation probe, whose listing response is the
 * same document — parsing it there saves the follow-up GET.
 */
export function parseCatalogPayload(
  schema: ByokSchema,
  providerId: string,
  data: any
): CatalogFetchResult {
  const parsed = dedupeAndSort(parseCatalogResponse(schema, providerId, data));
  if (parsed.length === 0) {
    return { ok: false, models: [], error: 'The endpoint returned no models' };
  }
  return {
    ok: true,
    models: parsed.slice(0, MAX_CATALOG_MODELS),
    // A capped or paginated listing is not proof that anything was retired.
    complete: parsed.length <= MAX_CATALOG_MODELS && !hasMoreCatalogPages(data),
  };
}

/**
 * Auth headers for a models request. Same credential rules as chat, minus
 * Content-Type (this is a GET).
 */
function modelsHeaders(providerId: string, schema: ByokSchema, apiKey: string, authStyle?: CustomAuthStyle): Record<string, string> {
  const key = (apiKey || '').trim();
  if (providerId === 'gemini') {
    // Native listing wants the Google header, not Bearer.
    return key ? { 'x-goog-api-key': key } : {};
  }
  if (schema === 'anthropic' || authStyle === 'anthropic') {
    return { ...(key ? { 'x-api-key': key } : {}), ...ANTHROPIC_API_HEADERS };
  }
  if (authStyle === 'none' || !key) return {};
  return { Authorization: `Bearer ${key}` };
}

/**
 * Fetches the live model catalog for a builtin provider.
 * Never throws — network/auth failures come back as { ok: false, error }.
 */
export async function fetchBuiltinCatalog(
  providerId: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<CatalogFetchResult> {
  if (!isByokProviderId(providerId)) {
    return { ok: false, models: [], error: 'Unknown provider' };
  }
  const def = BYOK_PROVIDERS[providerId];
  return fetchCatalogFrom(
    builtinModelsUrl(providerId),
    modelsHeaders(providerId, def.schema, apiKey),
    def.schema,
    providerId,
    signal
  );
}

/** Fetches the live model catalog for a user-added custom provider. */
export async function fetchCustomCatalog(
  baseUrl: string,
  schema: ByokSchema,
  authStyle: CustomAuthStyle,
  apiKey: string,
  signal?: AbortSignal
): Promise<CatalogFetchResult> {
  return fetchCatalogFrom(
    customModelsEndpoint(baseUrl, schema),
    modelsHeaders('', schema, apiKey, authStyle),
    schema,
    'custom',
    signal
  );
}

const MAX_CATALOG_PAGES = 5;
const catalogInFlight = new Map<string, Promise<CatalogFetchResult>>();

function nextCatalogPageUrl(baseUrl: string, schema: ByokSchema, providerId: string, data: any): string | null {
  if (!data || typeof data !== 'object') return null;
  try {
    if (providerId === 'gemini') {
      const token = typeof data.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
      if (!token) return null;
      const next = new URL(baseUrl);
      next.searchParams.set('pageToken', token);
      return next.toString();
    }
    if (schema === 'anthropic' && data.has_more === true) {
      const cursor = typeof data.last_id === 'string' ? data.last_id.trim() : '';
      if (!cursor) return null;
      const next = new URL(baseUrl);
      next.searchParams.set('after_id', cursor);
      return next.toString();
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchCatalogFrom(
  url: string,
  headers: Record<string, string>,
  schema: ByokSchema,
  providerId: string,
  signal?: AbortSignal
): Promise<CatalogFetchResult> {
  const authSig =
    headers.Authorization ||
    headers.authorization ||
    headers['x-api-key'] ||
    headers['x-goog-api-key'] ||
    '';
  const cacheKey = `${providerId}:${schema}:${url}:${authSig.slice(-8)}`;
  const existing = catalogInFlight.get(cacheKey);
  if (existing && !signal) {
    return existing;
  }

  const promise = (async (): Promise<CatalogFetchResult> => {
    try {
      const collected: CatalogModel[] = [];
      let currentUrl: string | null = url;
      let lastPageHadMore = false;

      for (let page = 0; page < MAX_CATALOG_PAGES && currentUrl; page++) {
        const res = await fetchWithRetry(currentUrl, { method: 'GET', headers, signal });
        if (res.status === 401 || res.status === 403) {
          return { ok: false, models: [], error: 'Authentication failed — check the API key' };
        }
        if (res.status === 404) {
          return { ok: false, models: [], error: `Model list not found at ${url.split('?')[0]}` };
        }
        if (!res.ok) {
          if (collected.length > 0) {
            lastPageHadMore = true;
            break;
          }
          return { ok: false, models: [], error: `Request failed (Status ${res.status})` };
        }

        const payload = await res.json();
        collected.push(...parseCatalogResponse(schema, providerId, payload));
        lastPageHadMore = hasMoreCatalogPages(payload);
        if (!lastPageHadMore || collected.length >= MAX_CATALOG_MODELS) break;

        const nextUrl = nextCatalogPageUrl(url, schema, providerId, payload);
        if (!nextUrl || nextUrl === currentUrl) break;
        currentUrl = nextUrl;
      }

      const deduped = dedupeAndSort(collected);
      if (deduped.length === 0) {
        return { ok: false, models: [], error: 'The endpoint returned no models' };
      }
      return {
        ok: true,
        models: deduped.slice(0, MAX_CATALOG_MODELS),
        complete: deduped.length <= MAX_CATALOG_MODELS && !lastPageHadMore,
      };
    } catch (err: any) {
      return { ok: false, models: [], error: err?.message || 'Network error while fetching models' };
    } finally {
      catalogInFlight.delete(cacheKey);
    }
  })();

  if (!signal) {
    catalogInFlight.set(cacheKey, promise);
  }
  return promise;
}
