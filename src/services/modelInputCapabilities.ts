/**
 * Declared input modalities for BYOK models. Uses the active provider's live
 * catalog first, falling back to OpenRouter's public catalog so unknown models
 * stay text-only rather than failing image turns.
 */
import { fetchWithRetry } from './byokFetch';
import { readDeclaredInputModalities } from '../config/modelCapabilities';
import { useByokStore } from '../store/useByokStore';

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const CACHE_KEY = 'aetheio-model-input-capabilities';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;

interface InputMetadataCache {
  fetchedAt: number;
  models: Record<string, string[]>;
}

let cache: InputMetadataCache | null | undefined;
let refreshing: Promise<void> | null = null;
let lastAttemptAt = 0;

/**
 * Ids differ across providers (`openai/gpt-4o`, `gpt-4o:free`,
 * `claude-sonnet-4-5` vs `claude-sonnet-4.5`), so the map key keeps only the
 * model segment and its alphanumerics.
 */
function canonicalModelKey(id: string): string {
  const tail = (id || '').trim().toLowerCase().split('/').pop() ?? '';
  return tail.replace(/:[a-z0-9._+-]+$/, '').replace(/[^a-z0-9]/g, '');
}

function exactModelKey(id: string): string {
  return (id || '').trim().toLowerCase();
}

function readCache(): InputMetadataCache | null {
  if (cache !== undefined) return cache;
  cache = null;
  try {
    if (typeof localStorage === 'undefined') return cache;
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (
      parsed &&
      typeof parsed.fetchedAt === 'number' &&
      parsed.models &&
      typeof parsed.models === 'object' &&
      !Array.isArray(parsed.models)
    ) {
      cache = { fetchedAt: parsed.fetchedAt, models: parsed.models };
    }
  } catch {}
  return cache;
}

function writeCache(next: InputMetadataCache): void {
  cache = next;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(next));
  } catch {}
}

export function parseOpenRouterInputModalities(data: any): Record<string, string[]> {
  const list = Array.isArray(data?.data) ? data.data : [];
  const models: Record<string, string[]> = {};
  const merge = (key: string, modalities: string[]) => {
    const prev = models[key];
    models[key] = prev ? Array.from(new Set([...prev, ...modalities])) : [...modalities];
  };
  for (const entry of list) {
    const id = typeof entry?.id === 'string' ? entry.id : '';
    const exact = exactModelKey(id);
    if (!exact) continue;
    const modalities = readDeclaredInputModalities(entry);
    if (!modalities) continue;
    models[exact] = [...modalities];
    const key = canonicalModelKey(id);
    if (key) merge(key, modalities);
  }
  return models;
}

function shouldFetchOpenRouterMetadata(provider: string | null | undefined): boolean {
  const state = useByokStore.getState();
  const hasOpenRouterKey = Boolean(state.providers.openrouter?.apiKey?.trim());
  if (hasOpenRouterKey || provider === 'openrouter') return true;
  if (!provider) return false;
  const activeModel = state.selectedModelByProvider[provider];
  if (!activeModel) return false;
  const catalog = state.catalogs[provider];
  const entry = catalog?.find((model) => model.id === activeModel);
  return !entry?.inputModalities || entry.inputModalities.length === 0;
}

export function getDeclaredInputModalities(
  provider: string | null | undefined,
  modelId: string
): string[] | null {
  const id = (modelId || '').trim();
  if (!id) return null;
  const catalog = provider ? useByokStore.getState().catalogs[provider] : undefined;
  const local = catalog?.find((model) => model.id === id)?.inputModalities;
  if (local && local.length > 0) return local;
  if (typeof localStorage !== 'undefined' && shouldFetchOpenRouterMetadata(provider)) {
    void ensureModelInputMetadata();
  }
  const models = readCache()?.models;
  if (!models) return null;
  const exact = exactModelKey(id);
  if (models[exact]) return models[exact];
  if (provider) {
    const qualified = `${provider.toLowerCase()}/${exact}`;
    if (models[qualified]) return models[qualified];
  }
  return models[canonicalModelKey(id)] ?? null;
}

export function ensureModelInputMetadata(): Promise<void> {
  const now = Date.now();
  const stored = readCache();
  if (stored && now - stored.fetchedAt < CACHE_TTL_MS) return Promise.resolve();
  if (refreshing) return refreshing;
  // A failed or offline fetch must not turn every model build into a request.
  if (now - lastAttemptAt < RETRY_AFTER_FAILURE_MS) return Promise.resolve();
  lastAttemptAt = now;
  refreshing = (async () => {
    try {
      const res = await fetchWithRetry(
        OPENROUTER_MODELS_URL,
        { headers: { Accept: 'application/json' } },
        { timeoutMs: FETCH_TIMEOUT_MS, retries: 1, backoffMs: 750 }
      );
      if (!res.ok) return;
      const models = parseOpenRouterInputModalities(await res.json().catch(() => null));
      if (Object.keys(models).length > 0) writeCache({ fetchedAt: Date.now(), models });
    } catch {
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

