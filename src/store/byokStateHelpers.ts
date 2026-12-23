/**
 * Pure state helpers for the BYOK store: provider-keyed maps, routing
 * resolution, and the sanitizers that guard persisted state on hydration.
 */
import {
  BYOK_DEFAULT_MODELS,
  BYOK_PROVIDER_IDS,
  isByokProviderId,
  isCustomProviderId,
  type AnyProviderId,
  type ByokKeyInfo,
  type CustomAuthStyle,
  type CustomProviderRecord,
} from '../config/byokProviders';
import type { CatalogModel } from '../services/byokModelCatalog';
import type { ByokCustomModel, ByokStore, FavoriteModel, ValidationStatus } from './useByokStore';

interface ProviderKeyState {
  apiKey: string;
  validationStatus: ValidationStatus;
  validationError: string | null;
  /** Why the last validation failed — lets the UI tell a typo from an outage. */
  keyErrorKind: 'auth' | 'network' | 'other' | null;
  keyInfo: ByokKeyInfo | null;
}

/**
 * Provider-keyed maps hold entries for builtin AND custom providers. Custom
 * entries live under their `custom:*` id and are pruned when the provider
 * record is deleted.
 */
export type ProviderKeyMap = Record<AnyProviderId, ProviderKeyState>;
export type ProviderModelMap = Record<AnyProviderId, ByokCustomModel[]>;
export type ProviderSelectionMap = Record<AnyProviderId, string>;

export function emptyProviderKeys(): ProviderKeyMap {
  return BYOK_PROVIDER_IDS.reduce((acc, id) => {
    acc[id] = emptyKeyState();
    return acc;
  }, {} as ProviderKeyMap);
}

export function emptyProviderModels(): ProviderModelMap {
  return BYOK_PROVIDER_IDS.reduce((acc, id) => {
    acc[id] = [];
    return acc;
  }, {} as ProviderModelMap);
}

export function emptyProviderSelections(): ProviderSelectionMap {
  return BYOK_PROVIDER_IDS.reduce((acc, id) => {
    acc[id] = BYOK_DEFAULT_MODELS[id];
    return acc;
  }, {} as ProviderSelectionMap);
}

/** True when the id can hold provider-keyed state (builtin or known custom). */
export function isManagedProviderId(id: string): boolean {
  return isByokProviderId(id) || isCustomProviderId(id);
}

/**
 * The slice of store state every provider-resolution helper reads. Narrowing to
 * this lets migration build one from sanitized maps without a cast, and keeps
 * the helpers honest about what they depend on.
 */
type ProviderRoutingState = Pick<ByokStore, 'providers' | 'customProviders'>;

export function emptyKeyState(): ProviderKeyState {
  return { apiKey: '', validationStatus: 'idle', validationError: null, keyErrorKind: null, keyInfo: null };
}

/**
 * True when the provider can serve traffic: a builtin holding a key, or a
 * *registered* custom provider that either holds a key or is auth-less (Ollama /
 * LM Studio). This rule is duplicated all over the app — every call site must
 * use it, or a local-LLM provider reads as unconfigured and chat reroutes.
 *
 * A `custom:*` id whose record is gone is an orphan and never counts: its key
 * has no endpoint left to go to, so the only safe answer is "not configured".
 */
export function isProviderConfigured(state: ProviderRoutingState, id: AnyProviderId): boolean {
  if (isByokProviderId(id)) return Boolean(state.providers[id]?.apiKey?.trim());
  const record = state.customProviders.find((c) => c.id === id);
  if (!record) return false;
  return record.authStyle === 'none' || Boolean(state.providers[id]?.apiKey?.trim());
}

/**
 * Picks the provider chat should route to when `preferred` cannot serve
 * traffic. Callers use it after clearing or deleting a key so the session never
 * points at a provider with nothing to send.
 */
export function nextActiveProvider(state: ProviderRoutingState, preferred: AnyProviderId): AnyProviderId {
  if (isProviderConfigured(state, preferred)) return preferred;
  return [...BYOK_PROVIDER_IDS, ...state.customProviders.map((c) => c.id)].filter((id) =>
    isProviderConfigured(state, id)
  )[0] ?? 'openrouter';
}

/**
 * A provider created as auth-less becomes bearer-authed the moment the user
 * pastes a key, otherwise the key would be stored and then ignored.
 */
export function withAuthStyleUpgraded(state: ByokStore, provider: AnyProviderId, key: string): CustomProviderRecord[] {
  const current = state.customProviders.find((c) => c.id === provider);
  if (!key || !current || current.authStyle !== 'none') return state.customProviders;
  return state.customProviders.map((c) => (c.id === provider ? { ...c, authStyle: 'bearer' as CustomAuthStyle } : c));
}

/**
 * Keeps only well-formed favorites that still resolve to a known provider,
 * deduped by provider+model, preserving the stored order.
 */
export function sanitizeFavorites(raw: unknown, customIds: string[]): FavoriteModel[] {
  if (!Array.isArray(raw)) return [];
  const known = new Set<string>([...BYOK_PROVIDER_IDS, ...customIds]);
  const seen = new Set<string>();
  const out: FavoriteModel[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { provider, modelId, name } = entry as Partial<FavoriteModel>;
    if (typeof provider !== 'string' || typeof modelId !== 'string') continue;
    const id = modelId.trim();
    if (!known.has(provider) || !id) continue;
    const key = `${provider}::${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      provider: provider as AnyProviderId,
      modelId: id,
      name: typeof name === 'string' && name.trim() ? name : id,
    });
  }
  return out;
}

/**
 * Drops pins for one provider that a fresh, complete catalog no longer lists.
 * Hand-added models count as valid — they are deliberately outside the
 * provider's own listing. Returns the original array when nothing changed.
 */
export function pruneFavoritesToFetchedCatalog(
  favorites: FavoriteModel[],
  provider: AnyProviderId,
  catalog: CatalogModel[],
  customModels: ByokCustomModel[] | undefined
): FavoriteModel[] {
  const valid = new Set(catalog.map((m) => m.id));
  for (const model of customModels ?? []) valid.add(model.id);
  const kept = favorites.filter((f) => f.provider !== provider || valid.has(f.modelId));
  return kept.length === favorites.length ? favorites : kept;
}

/**
 * Drops selections that merely echo a bundled default, so only genuine user
 * choices reach localStorage. The default itself is re-applied from config at
 * hydration.
 */
export function stripHardcodedForPersistence<T extends Record<string, any>>(state: T): T {
  if (!state || typeof state !== 'object') return state;
  const next: Record<string, any> = { ...state };

  // A selection equal to the bundled default is not a user choice — it is
  // re-applied from config on hydration, so don't store it.
  if (next.selectedModelByProvider && typeof next.selectedModelByProvider === 'object') {
    const cleanedSel: ProviderSelectionMap = { ...next.selectedModelByProvider };
    for (const pid of BYOK_PROVIDER_IDS) {
      if (cleanedSel[pid] === BYOK_DEFAULT_MODELS[pid]) cleanedSel[pid] = '';
    }
    next.selectedModelByProvider = cleanedSel;
  }

  return next as T;
}

function isValidCustomProvider(value: unknown): value is CustomProviderRecord {
  const c = value as CustomProviderRecord | null;
  return Boolean(
    c &&
      typeof c.id === 'string' &&
      isCustomProviderId(c.id) &&
      typeof c.name === 'string' &&
      typeof c.baseUrl === 'string' &&
      (c.schema === 'openai' || c.schema === 'anthropic') &&
      (c.authStyle === 'bearer' || c.authStyle === 'anthropic' || c.authStyle === 'none'),
  );
}

export function sanitizeCustomProviders(raw: unknown): CustomProviderRecord[] {
  return Array.isArray(raw) ? raw.filter(isValidCustomProvider) : [];
}

/**
 * A `custom:*` record can vanish while its entry in `providers` survives — the
 * record is dropped by a failed validation, or deleted in another tab. Left
 * behind, that orphan holds a live key that the router would send to a fallback
 * endpoint, so every provider-keyed map is trimmed to the ids that still exist.
 */
export function pruneUnknownProviderEntries(state: ByokStore, knownIds: Set<string>) {
  for (const map of [
    state.providers,
    state.customModelsByProvider,
    state.selectedModelByProvider,
    state.catalogs,
    state.catalogStatus,
    state.catalogErrors,
    state.catalogFetchedAtMs,
  ]) {
    if (!map) continue;
    for (const id of Object.keys(map)) {
      if (!knownIds.has(id)) delete (map as Record<string, unknown>)[id];
    }
  }
}
