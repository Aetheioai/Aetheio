import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  fetchBuiltinCatalog,
  fetchCustomCatalog,
  parseCatalogPayload,
  type CatalogModel,
} from '../services/byokModelCatalog';
import {
  fetchOpenRouterEndpoints,
  type OpenRouterEndpoint,
} from '../services/openRouterEndpoints';
import { classifyModel, partitionTextModels } from '../config/modelCapabilities';
import { deriveModelLabel } from '../config/models';
import { byokEncryptedStorage } from './byokVault';
import { isProviderReady } from './byokSelectors';
import {
  BYOK_PROVIDERS,
  BYOK_PROVIDER_IDS,
  BYOK_DEFAULT_MODELS,
  buildCustomProviderDef,
  classifyKeyError,
  isCustomProviderId,
  isValidCustomBaseUrl,
  slugifyCustomProviderName,
  type AnyProviderId,
  type ByokKeyInfo,
  type ByokProviderId,
  type ByokSchema,
  type CustomAuthStyle,
  type CustomProviderId,
  type CustomProviderRecord,
} from '../config/byokProviders';

export type ValidationStatus = 'idle' | 'validating' | 'valid' | 'invalid';

export interface ByokCustomModel {
  id: string;
  name: string;
}

import {
  emptyKeyState,
  emptyProviderKeys,
  emptyProviderModels,
  emptyProviderSelections,
  isManagedProviderId,
  isProviderConfigured,
  nextActiveProvider,
  pruneFavoritesToFetchedCatalog,
  pruneUnknownProviderEntries,
  sanitizeCustomProviders,
  sanitizeFavorites,
  stripHardcodedForPersistence,
  withAuthStyleUpgraded,
} from './byokStateHelpers';
import type {
  ProviderKeyMap,
  ProviderModelMap,
  ProviderSelectionMap,
} from './byokStateHelpers';

/** Every provider id that can currently serve traffic, builtins before customs.
 *  The one filter the whole app (catalog refresh, status summaries, fallback
 *  chains) must run — re-implementing it locally is how they drift. */
export function configuredProviderIds(): AnyProviderId[] {
  const state = useByokStore.getState();
  return [...BYOK_PROVIDER_IDS, ...state.customProviders.map((c) => c.id)].filter((id) =>
    isProviderConfigured(state, id)
  );
}

export { stripHardcodedForPersistence } from './byokStateHelpers';

/** Maximum number of user-added custom providers. */
export const MAX_CUSTOM_PROVIDERS = 10;
/** Maximum number of hand-added models per provider. */
export const MAX_CUSTOM_MODELS = 20;

export interface AddCustomProviderInput {
  name: string;
  baseUrl: string;
  schema: ByokSchema;
  authStyle: CustomAuthStyle;
  getKeyUrl?: string;
}


// ── Key validation run counters ──
// A newer validation for a provider invalidates the in-flight older one; the
// counter is per provider so unrelated providers never race each other.
const validationRuns = new Map<AnyProviderId, number>();

export {
  byokEncryptedStorage,
  decryptApiKey,
  encryptApiKey,
  getVaultKey,
  isEncryptedApiKey,
  isVaultEncryptionAvailable,
  resetVaultKeyCache,
} from './byokVault';


/** A model pinned with the star in the model selector; survives restarts. */
export interface FavoriteModel {
  provider: AnyProviderId;
  modelId: string;
  /** Display name captured when pinned, so the pane renders without a catalog. */
  name: string;
}

export interface ByokStore {
  /** Which provider's key + model list chat and tools currently route to. */
  activeProvider: AnyProviderId;
  providers: ProviderKeyMap;
  customModelsByProvider: ProviderModelMap;
  selectedModelByProvider: ProviderSelectionMap;

  /** User-added custom providers (Ollama, Groq, proxies…), creation order. */
  customProviders: CustomProviderRecord[];

  /** Models pinned with the star in the model selector, most recent first. */
  favorites: FavoriteModel[];

  /** Live model catalogs fetched from each provider's /models endpoint. */
  catalogs: Record<string, CatalogModel[]>;
  /** Per-provider catalog fetch status. */
  catalogStatus: Record<string, 'idle' | 'loading' | 'ok' | 'error'>;
  /** Last catalog fetch error per provider (cleared on success). */
  catalogErrors: Record<string, string | null>;
  /**
   * Wall-clock time each provider's catalog was last fetched. Persisted so a
   * cold start honors the TTL instead of re-downloading every /models list.
   */
  catalogFetchedAtMs: Record<string, number>;

  /**
   * OpenRouter's per-model provider lists, keyed by model id. Kept in memory
   * only — prices and endpoint health change constantly, and the list is
   * refetched on demand.
   */
  openRouterEndpointsByModel: Record<string, OpenRouterEndpoint[]>;
  openRouterEndpointStatus: Record<string, 'idle' | 'loading' | 'ok' | 'error'>;
  openRouterEndpointErrors: Record<string, string | null>;
  /**
   * The user's manual OpenRouter provider choice per model id (an endpoint tag
   * such as "wafer/mxfp4"). A missing entry means Auto — OpenRouter routes.
   */
  selectedEndpointByModel: Record<string, string>;

  setActiveProvider: (provider: AnyProviderId) => void;

  /**
   * Fetches the provider list for one OpenRouter model. Pass force=true to
   * bypass the TTL cache (e.g. an explicit user Refresh click).
   */
  refreshOpenRouterEndpoints: (modelId: string, force?: boolean) => Promise<boolean>;
  /** Pins a model to one OpenRouter endpoint tag; '' restores Auto routing. */
  setSelectedEndpointForModel: (modelId: string, tag: string) => void;

  /**
   * Fetches the provider's live model catalog (GET /models) and stores it.
   * Uses the stored key unless keyOverride is given. Pass force=true to bypass
   * both TTL and failure backoff for explicit user retries/syncs.
   */
  refreshProviderCatalog: (provider: AnyProviderId, keyOverride?: string, force?: boolean) => Promise<boolean>;
  /**
   * Refreshes every configured provider's catalog in parallel, skipping ones
   * fetched recently unless force=true.
   */
  refreshAllCatalogs: (force?: boolean) => Promise<void>;

  // ── Custom provider CRUD ──
  /** Persists a validated custom provider; returns its id, or null when full/invalid. */
  addCustomProvider: (input: AddCustomProviderInput) => CustomProviderId | null;
  /** Updates an existing custom provider; endpoint/headers re-derive automatically. */
  updateCustomProvider: (id: CustomProviderId, patch: Partial<Omit<CustomProviderRecord, 'id' | 'createdAt'>>) => boolean;
  /** Deletes a custom provider plus its key, models and selection. */
  removeCustomProvider: (id: CustomProviderId) => void;

  /** Pins or unpins a model. Pinning moves it to the front of the list. */
  toggleFavoriteModel: (provider: AnyProviderId, modelId: string, name: string) => void;

  // Provider-generic API
  setProviderApiKey: (provider: AnyProviderId, key: string) => void;
  /** Write a key that was already validated upstream, keeping its verified status. */
  commitProviderKey: (provider: AnyProviderId, key: string, info?: ByokKeyInfo | null) => void;
  clearProviderApiKey: (provider: AnyProviderId) => void;
  validateProviderKey: (provider: AnyProviderId, keyOverride?: string) => Promise<boolean>;
  /** Record a validation performed outside the store without touching the key or active provider. */
  setProviderValidation: (
    provider: AnyProviderId,
    result: { ok: boolean; error?: string; status?: number; info?: ByokKeyInfo | null; catalogPayload?: unknown }
  ) => void;
  setSelectedModelForProvider: (provider: AnyProviderId, model: string) => void;
  addModelForProvider: (
    provider: AnyProviderId,
    modelId: string,
    customName?: string,
    options?: { activate?: boolean }
  ) => void;
  removeModelForProvider: (provider: AnyProviderId, modelId: string) => void;
}

/**
 * Derives a readable label from a bare model id, falling back to a generic
 * name for an empty id. Hand-added models get this until the user renames one.
 */
export function formatModelId(modelId: string): string {
  return modelId ? deriveModelLabel(modelId) : 'Custom Model';
}

function normalizeModelList(models: any): ByokCustomModel[] {
  if (!Array.isArray(models)) return [];
  return models
    .map((item) => (typeof item === 'string' ? { id: item, name: formatModelId(item) } : item))
    .filter((m) => m && typeof m.id === 'string' && m.id.trim())
    .slice(0, MAX_CUSTOM_MODELS);
}

/** Keeps only model-id → non-empty-tag string pairs from persisted state. */
function sanitizeEndpointSelections(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [modelId, tag] of Object.entries(raw as Record<string, unknown>)) {
    const id = typeof modelId === 'string' ? modelId.trim() : '';
    const value = typeof tag === 'string' ? tag.trim() : '';
    if (id && value) out[id] = value;
  }
  return out;
}

/** Catalog fetches in flight per provider (dedup guard). */
const catalogInflight = new Map<AnyProviderId, Promise<boolean>>();

/** OpenRouter endpoint fetches in flight per model (dedup guard). */
const endpointInflight = new Map<string, Promise<boolean>>();

/**
 * How long a fetched catalog stays fresh. Inside the TTL a refresh request is
 * a no-op, so opening the model picker on every chat screen does not re-hit
 * every provider's /models endpoint each time. An error status is never
 * treated as fresh — a failed fetch must retry on the next request.
 */
const CATALOG_TTL_MS = 10 * 60 * 1000;

/** Same freshness rule for OpenRouter provider lists. */
const ENDPOINT_TTL_MS = 10 * 60 * 1000;

/** Wall-clock time each provider's catalog was last fetched successfully. */
const catalogFetchedAt = new Map<string, number>();

/**
 * How long a failed catalog fetch stays failed. The picker refreshes on open,
 * and without this window a provider that is down (or has a bad key) re-fires
 * its whole retry ladder every time it is opened.
 */
const CATALOG_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

/** Wall-clock time each provider's catalog last failed. */
const catalogFailedAt = new Map<string, number>();

/** Picks the first live text chat model when the provider has no model selected yet. */
function defaultSelectionFromCatalog(
  currentSelection: string | undefined,
  models: CatalogModel[]
): string | null {
  if (currentSelection?.trim()) return null;
  const firstText = partitionTextModels(models).shown[0];
  return firstText?.id ?? null;
}

/**
 * Seeds the catalog cache from the models listing a key probe already
 * downloaded, so the refresh that follows validation is a no-op.
 * Only a complete listing is trusted; paginated ones would hide the rest.
 */
function seedCatalogFromProbe(provider: AnyProviderId, payload: unknown): boolean {
  if (!isManagedProviderId(provider) || !payload || typeof payload !== 'object') return false;
  const rec = useByokStore.getState().customProviders.find((c) => c.id === provider);
  const schema = rec ? rec.schema : BYOK_PROVIDERS[provider as ByokProviderId]?.schema;
  if (!schema) return false;
  const result = parseCatalogPayload(schema, rec ? 'custom' : provider, payload);
  if (!result.ok || result.complete === false) return false;
  useByokStore.setState((state) => {
    const autoModel = defaultSelectionFromCatalog(state.selectedModelByProvider[provider], result.models);
    return {
      catalogs: { ...state.catalogs, [provider]: result.models },
      catalogStatus: { ...state.catalogStatus, [provider]: 'ok' },
      catalogErrors: { ...state.catalogErrors, [provider]: null },
      catalogFetchedAtMs: { ...state.catalogFetchedAtMs, [provider]: Date.now() },
      ...(autoModel
        ? { selectedModelByProvider: { ...state.selectedModelByProvider, [provider]: autoModel } }
        : {}),
    };
  });
  catalogFetchedAt.set(provider, Date.now());
  return true;
}

/** Wall-clock time each OpenRouter model's provider list was last fetched. */
const endpointFetchedAt = new Map<string, number>();

function omitProviderFromCatalogs(
  state: Pick<ByokStore, 'catalogs' | 'catalogStatus' | 'catalogErrors' | 'catalogFetchedAtMs'>,
  provider: AnyProviderId
) {
  const catalogs = { ...state.catalogs };
  const catalogStatus = { ...state.catalogStatus };
  const catalogErrors = { ...state.catalogErrors };
  const catalogFetchedAtMs = { ...state.catalogFetchedAtMs };
  delete catalogs[provider];
  delete catalogStatus[provider];
  delete catalogErrors[provider];
  delete catalogFetchedAtMs[provider];
  return { catalogs, catalogStatus, catalogErrors, catalogFetchedAtMs };
}

/** Short backoff after a failed OpenRouter endpoint fetch so picker interactions don't hammer a down endpoint. */
const ENDPOINT_FAILURE_BACKOFF_MS = 30 * 1000;
const endpointFailedAt = new Map<string, number>();

export const useByokStore = create<ByokStore>()(
  persist(
    (set, get) => ({
      activeProvider: 'openrouter' as AnyProviderId,
      providers: emptyProviderKeys(),
      customModelsByProvider: emptyProviderModels(),
      selectedModelByProvider: emptyProviderSelections(),
      customProviders: [],
      favorites: [],
      catalogs: {},
      catalogStatus: {},
      catalogErrors: {},
      catalogFetchedAtMs: {},
      openRouterEndpointsByModel: {},
      openRouterEndpointStatus: {},
      openRouterEndpointErrors: {},
      selectedEndpointByModel: {},

      setActiveProvider: (provider: AnyProviderId) => {
        // Only ids the store can actually route: a builtin, or a custom
        // provider that still has a record. Shape validation alone would let an
        // unregistered `custom:*` id become active.
        if (!isProviderReady(provider)) return;
        set({ activeProvider: provider });
      },

      refreshProviderCatalog: async (provider: AnyProviderId, keyOverride?: string, force = false): Promise<boolean> => {
        if (!isManagedProviderId(provider)) return false;
        // Dedupe concurrent calls for the same provider.
        const inflight = catalogInflight.get(provider);
        if (inflight) return inflight;

        if (!force) {
          // Fresh enough — don't re-hit the provider's /models endpoint. The
          // persisted stamp covers cold starts, where status is still unknown.
          // An errored fetch is never "fresh": it must retry on the next request.
          const fetchedAt = catalogFetchedAt.get(provider) ?? get().catalogFetchedAtMs?.[provider];
          const lastStatus = get().catalogStatus[provider];
          if (
            (lastStatus === 'ok' || lastStatus === undefined) &&
            fetchedAt &&
            Date.now() - fetchedAt < CATALOG_TTL_MS
          ) {
            return true;
          }
          // A recently failed endpoint waits out its backoff window instead of
          // re-running the retry ladder on every picker open.
          const failedAt = catalogFailedAt.get(provider);
          if (lastStatus === 'error' && failedAt && Date.now() - failedAt < CATALOG_FAILURE_BACKOFF_MS) {
            return false;
          }
        }

        const rec = get().customProviders.find((c) => c.id === provider);
        const key = (keyOverride ?? get().providers[provider]?.apiKey ?? '').trim();
        // Every /models endpoint requires auth except a custom provider the user
        // marked auth-less (Ollama / LM Studio).
        if (!key && rec?.authStyle !== 'none') return false;

        const task = (async () => {
          set((state) => ({
            catalogStatus: { ...state.catalogStatus, [provider]: 'loading' },
            catalogErrors: { ...state.catalogErrors, [provider]: null },
          }));
          const result = rec
            ? await fetchCustomCatalog(rec.baseUrl, rec.schema, rec.authStyle, key)
            : await fetchBuiltinCatalog(provider, key);
          if (result.ok) {
            set((state) => {
              // Only a complete listing fetched with the key we actually hold
              // is proof that a pinned model was retired. A paginated or
              // truncated response, or a catalog fetched with an uncommitted
              // candidate key, must never delete favorites.
              const storedKey = (state.providers[provider]?.apiKey ?? '').trim();
              const authoritative = result.complete !== false && key === storedKey;
              const favorites = authoritative
                ? pruneFavoritesToFetchedCatalog(
                    state.favorites,
                    provider,
                    result.models,
                    state.customModelsByProvider[provider],
                  )
                : state.favorites;
              const autoModel = defaultSelectionFromCatalog(state.selectedModelByProvider[provider], result.models);
              return {
                catalogs: { ...state.catalogs, [provider]: result.models },
                catalogStatus: { ...state.catalogStatus, [provider]: 'ok' },
                catalogErrors: { ...state.catalogErrors, [provider]: null },
                catalogFetchedAtMs: { ...state.catalogFetchedAtMs, [provider]: Date.now() },
                ...(favorites !== state.favorites ? { favorites } : {}),
                ...(autoModel
                  ? { selectedModelByProvider: { ...state.selectedModelByProvider, [provider]: autoModel } }
                  : {}),
              };
            });
            catalogFetchedAt.set(provider, Date.now());
            catalogFailedAt.delete(provider);
            return true;
          }
          set((state) => ({
            catalogStatus: { ...state.catalogStatus, [provider]: 'error' },
            catalogErrors: { ...state.catalogErrors, [provider]: result.error || 'Could not fetch models' },
          }));
          catalogFailedAt.set(provider, Date.now());
          return false;
        })();

        catalogInflight.set(provider, task);
        try {
          return await task;
        } finally {
          catalogInflight.delete(provider);
        }
      },

      refreshAllCatalogs: async (force = false): Promise<void> => {
        // Only providers a chat could actually route to. An unconfigured one
        // would just error, and the picker would show that error as noise.
        // Same filter getActiveByok runs, so the two never disagree.
        await Promise.allSettled(configuredProviderIds().map((pid) => get().refreshProviderCatalog(pid, undefined, force)));
      },

      refreshOpenRouterEndpoints: async (modelId: string, force = false): Promise<boolean> => {
        const id = (modelId || '').trim();
        if (!id) return false;
        const inflight = endpointInflight.get(id);
        if (inflight) return inflight;

        const status = get().openRouterEndpointStatus[id];
        const fetchedAt = endpointFetchedAt.get(id);
        if (!force && status === 'ok' && fetchedAt && Date.now() - fetchedAt < ENDPOINT_TTL_MS) {
          return true;
        }
        const failedAt = endpointFailedAt.get(id);
        if (!force && failedAt && Date.now() - failedAt < ENDPOINT_FAILURE_BACKOFF_MS) {
          return false;
        }

        const key = (get().providers.openrouter?.apiKey ?? '').trim();
        const task = (async () => {
          set((state) => ({
            openRouterEndpointStatus: { ...state.openRouterEndpointStatus, [id]: 'loading' },
            openRouterEndpointErrors: { ...state.openRouterEndpointErrors, [id]: null },
          }));
          const result = await fetchOpenRouterEndpoints(id, key);
          if (result.ok) {
            set((state) => {
              // A manual pin to a provider that no longer serves this model is
              // a guaranteed 404 — drop it so the model keeps working on Auto.
              const picked = state.selectedEndpointByModel[id];
              let selectedEndpointByModel = state.selectedEndpointByModel;
              if (picked && !result.endpoints.some((e) => e.tag === picked)) {
                selectedEndpointByModel = { ...state.selectedEndpointByModel };
                delete selectedEndpointByModel[id];
              }
              return {
                openRouterEndpointsByModel: { ...state.openRouterEndpointsByModel, [id]: result.endpoints },
                openRouterEndpointStatus: { ...state.openRouterEndpointStatus, [id]: 'ok' },
                openRouterEndpointErrors: { ...state.openRouterEndpointErrors, [id]: null },
                ...(selectedEndpointByModel !== state.selectedEndpointByModel ? { selectedEndpointByModel } : {}),
              };
            });
            endpointFetchedAt.set(id, Date.now());
            endpointFailedAt.delete(id);
            return true;
          }
          endpointFailedAt.set(id, Date.now());
          set((state) => ({
            openRouterEndpointStatus: { ...state.openRouterEndpointStatus, [id]: 'error' },
            openRouterEndpointErrors: {
              ...state.openRouterEndpointErrors,
              [id]: result.error || 'Could not fetch providers',
            },
          }));
          return false;
        })();

        endpointInflight.set(id, task);
        try {
          return await task;
        } finally {
          endpointInflight.delete(id);
        }
      },

      setSelectedEndpointForModel: (modelId: string, tag: string) => {
        const id = (modelId || '').trim();
        if (!id) return;
        const trimmed = (tag || '').trim();
        set((state) => {
          const current = state.selectedEndpointByModel[id] ?? '';
          if (current === trimmed) return state;
          const selectedEndpointByModel = { ...state.selectedEndpointByModel };
          if (trimmed) selectedEndpointByModel[id] = trimmed;
          else delete selectedEndpointByModel[id];
          return { selectedEndpointByModel };
        });
      },

      // ── Custom provider CRUD ──
      addCustomProvider: (input) => {
        const name = (input.name || '').trim();
        const baseUrl = (input.baseUrl || '').trim();
        if (!name || !isValidCustomBaseUrl(baseUrl)) return null;
        if (get().customProviders.length >= MAX_CUSTOM_PROVIDERS) return null;

        const slug = slugifyCustomProviderName(name);
        const existing = new Set(get().customProviders.map((c) => c.id));
        let id: CustomProviderId = `custom:${slug}`;
        let n = 2;
        while (existing.has(id)) {
          id = `custom:${slug}-${n}`;
          n++;
        }

        const record: CustomProviderRecord = {
          id,
          name,
          baseUrl: baseUrl.replace(/\/+$/, ''),
          schema: input.schema,
          authStyle: input.authStyle,
          getKeyUrl: input.getKeyUrl || '',
          createdAt: Date.now(),
        };

        set((state) => ({
          customProviders: [...state.customProviders, record],
          providers: {
            ...state.providers,
            [id]: { apiKey: '', validationStatus: 'idle' as ValidationStatus, validationError: null, keyErrorKind: null, keyInfo: null },
          },
          customModelsByProvider: {
            ...state.customModelsByProvider,
            [id]: [],
          },
          selectedModelByProvider: {
            ...state.selectedModelByProvider,
            [id]: '',
          },
        }));
        return id;
      },

      updateCustomProvider: (id, patch) => {
        if (!isCustomProviderId(id)) return false;
        const current = get().customProviders.find((c) => c.id === id);
        if (!current) return false;
        const next: CustomProviderRecord = { ...current, ...patch };
        next.name = (next.name || '').trim() || current.name;
        next.baseUrl = (next.baseUrl || '').trim();
        if (!isValidCustomBaseUrl(next.baseUrl)) return false;
        const connectionChanged =
          next.baseUrl !== current.baseUrl ||
          next.schema !== current.schema ||
          next.authStyle !== current.authStyle;
        if (connectionChanged) {
          catalogFetchedAt.delete(id);
          catalogFailedAt.delete(id);
        }
        set((state) => {
          const customProviders = state.customProviders.map((c) => (c.id === id ? next : c));
          const nextState: Partial<ByokStore> = { customProviders };
          if (connectionChanged) {
            // A catalog fetched from the old endpoint is not evidence about
            // the new one, and a validation badge earned there is stale too.
            Object.assign(nextState, omitProviderFromCatalogs(state, id));
            nextState.providers = {
              ...state.providers,
              [id]: {
                ...state.providers[id],
                validationStatus: 'idle',
                validationError: null,
                keyErrorKind: null,
                keyInfo: null,
              },
            };
            const routingState = {
              providers: nextState.providers,
              customProviders,
            };
            if (state.activeProvider === id && !isProviderConfigured(routingState, id)) {
              nextState.activeProvider = nextActiveProvider(routingState, id);
            }
          }
          return nextState;
        });
        return true;
      },

      removeCustomProvider: (id) => {
        if (!isCustomProviderId(id)) return;
        validationRuns.delete(id);
        catalogInflight.delete(id);
        // The freshness stamp outlives the provider otherwise; a re-added
        // provider with the same id would be treated as "just fetched".
        catalogFetchedAt.delete(id);
        catalogFailedAt.delete(id);
        set((state) => {
          const providers = { ...state.providers };
          const models = { ...state.customModelsByProvider };
          const selections = { ...state.selectedModelByProvider };
          const catalogs = { ...state.catalogs };
          const catalogStatus = { ...state.catalogStatus };
          const catalogErrors = { ...state.catalogErrors };
          const catalogFetchedAtMs = { ...state.catalogFetchedAtMs };
          for (const map of [providers, models, selections, catalogs, catalogStatus, catalogErrors, catalogFetchedAtMs]) {
            delete (map as Record<string, unknown>)[id];
          }
          const next: Partial<ByokStore> = {
            customProviders: state.customProviders.filter((c) => c.id !== id),
            // A removed provider's pins can never resolve again.
            favorites: state.favorites.filter((f) => f.provider !== id),
            providers,
            customModelsByProvider: models,
            selectedModelByProvider: selections,
            catalogs,
            catalogStatus,
            catalogErrors,
            catalogFetchedAtMs,
          };
          if (state.activeProvider === id) {
            const survivors: ByokStore = { ...state, ...next } as ByokStore;
            next.activeProvider = nextActiveProvider(survivors, 'openrouter');
          }
          return next;
        });
      },

      toggleFavoriteModel: (provider: AnyProviderId, modelId: string, name: string) => {
        const id = modelId.trim();
        if (!id || !isManagedProviderId(provider)) return;
        set((state) => {
          const isPinned = state.favorites.some((f) => f.provider === provider && f.modelId === id);
          if (isPinned) {
            return {
              favorites: state.favorites.filter(
                (f) => !(f.provider === provider && f.modelId === id)
              ),
            };
          }
          // Pinning again re-captures the name, so a renamed model shows the
          // label the user last saw. Newest-first feeds the favorites pane.
          return {
            favorites: [{ provider, modelId: id, name: name.trim() || id }, ...state.favorites],
          };
        });
      },

      setProviderApiKey: (provider: AnyProviderId, key: string) => {
        if (!isManagedProviderId(provider)) return;
        const trimmed = key.trim();
        // A catalog fetched under the old key describes that account's model
        // access, so a changed key invalidates it along with its TTL.
        const keyChanged = trimmed !== (get().providers[provider]?.apiKey ?? '').trim();
        validationRuns.set(provider, (validationRuns.get(provider) ?? 0) + 1);
        catalogFailedAt.delete(provider);
        if (keyChanged) {
          catalogFetchedAt.delete(provider);
          if (provider === 'openrouter') {
            endpointFetchedAt.clear();
            endpointFailedAt.clear();
          }
        }
        set((state) => {
          const next: Partial<ByokStore> = {
            providers: {
              ...state.providers,
              [provider]: { ...emptyKeyState(), apiKey: trimmed },
            },
            customProviders: withAuthStyleUpgraded(state, provider, trimmed),
            // Typing the first key for any provider adopts it, so a user who
            // pastes a new provider's key does not have to select it by hand.
            activeProvider:
              trimmed && !state.providers[state.activeProvider]?.apiKey?.trim()
                ? provider
                : state.activeProvider,
          };
          if (keyChanged) {
            Object.assign(next, omitProviderFromCatalogs(state, provider));
          }
          return next;
        });
      },

      commitProviderKey: (provider: AnyProviderId, key: string, info?: ByokKeyInfo | null) => {
        const trimmed = key.trim();
        if (!isManagedProviderId(provider)) return;
        const isKeyless = get().customProviders.find((c) => c.id === provider)?.authStyle === 'none';
        if (!trimmed && !isKeyless) return;
        const keyChanged = trimmed !== (get().providers[provider]?.apiKey ?? '').trim();
        validationRuns.set(provider, (validationRuns.get(provider) ?? 0) + 1);
        catalogFailedAt.delete(provider);
        if (keyChanged) {
          catalogFetchedAt.delete(provider);
          if (provider === 'openrouter') {
            endpointFetchedAt.clear();
            endpointFailedAt.clear();
          }
        }
        set((state) => {
          const next: Partial<ByokStore> = {
            providers: {
              ...state.providers,
              [provider]: {
                apiKey: trimmed,
                validationStatus: 'valid',
                validationError: null,
                keyErrorKind: null,
                keyInfo: info ?? state.providers[provider]?.keyInfo ?? null,
              },
            },
            customProviders: withAuthStyleUpgraded(state, provider, trimmed),
            activeProvider: provider,
          };
          if (keyChanged) {
            Object.assign(next, omitProviderFromCatalogs(state, provider));
          }
          return next;
        });
        // Auto-fetch the provider's live model catalog now that a working
        // key exists. Fire-and-forget: never blocks or fails the commit.
        void get().refreshProviderCatalog(provider, trimmed || undefined).catch(() => {});
      },

      clearProviderApiKey: (provider: AnyProviderId) => {
        if (!isManagedProviderId(provider)) return;
        validationRuns.set(provider, (validationRuns.get(provider) ?? 0) + 1);
        catalogFetchedAt.delete(provider);
        catalogFailedAt.delete(provider);
        if (provider === 'openrouter') {
          endpointFetchedAt.clear();
          endpointFailedAt.clear();
        }
        set((state) => {
          const nextProviders = { ...state.providers, [provider]: emptyKeyState() };
          // Drop the cached catalog with the key — another account on the same
          // provider may not have access to the same models.
          return {
            providers: nextProviders,
            ...omitProviderFromCatalogs(state, provider),
            activeProvider: nextActiveProvider({ ...state, providers: nextProviders } as ByokStore, state.activeProvider),
          };
        });
      },

      validateProviderKey: async (provider: AnyProviderId, keyOverride?: string): Promise<boolean> => {
        if (!isManagedProviderId(provider)) return false;
        const customRecord = get().customProviders.find((c) => c.id === provider);
        const def = customRecord ? buildCustomProviderDef(customRecord) : BYOK_PROVIDERS[provider as ByokProviderId];
        const keyToTest = (keyOverride ?? get().providers[provider]?.apiKey ?? '').trim();
        if (!keyToTest && def.authStyle !== 'none') {
          set((state) => ({
            providers: {
              ...state.providers,
              [provider]: { ...state.providers[provider], validationStatus: 'invalid', validationError: `Please provide a ${def.label} API key`, keyErrorKind: 'auth', keyInfo: null },
            },
          }));
          return false;
        }

        const run = (validationRuns.get(provider) ?? 0) + 1;
        validationRuns.set(provider, run);
        set((state) => ({
          providers: {
            ...state.providers,
            [provider]: { ...state.providers[provider], validationStatus: 'validating', validationError: null, keyErrorKind: null },
          },
        }));

        const result = await def.validate(keyToTest);
        // A slower validation must not overwrite a newer key or clear action.
        if (
          validationRuns.get(provider) !== run ||
          (!keyOverride &&
            keyToTest !== '' &&
            get().providers[provider]?.apiKey?.trim() !== keyToTest)
        ) {
          return false;
        }

        get().setProviderValidation(provider, result);
        // Key validated — pull the live model list in the background so the
        // picker is populated by the time the user opens it.
        if (result.ok) {
          void get().refreshProviderCatalog(provider, keyToTest || undefined).catch(() => {});
        }
        return result.ok;
      },

      setProviderValidation: (provider, result) => {
        if (!isManagedProviderId(provider)) return;
        // A late-arriving result from an older validation must not overwrite
        // a newer key or a newly cleared state.
        validationRuns.set(provider, (validationRuns.get(provider) ?? 0) + 1);
        set((state) => {
          const current = state.providers[provider] ?? emptyKeyState();
          const classified = result.ok
            ? null
            : classifyKeyError(result.error || 'Invalid API key', result.status);
          return {
            providers: {
              ...state.providers,
              [provider]: {
                ...current,
                validationStatus: result.ok ? 'valid' : 'invalid',
                validationError: result.ok ? null : result.error || 'Invalid API key',
                keyErrorKind: result.ok ? null : classified.kind,
                keyInfo: result.ok ? result.info || null : null,
              },
            },
          };
        });
        // A key that just validated deserves a fresh catalog attempt, and the
        // probe's own models listing (when it fetched one) seeds the cache.
        if (result.ok) {
          catalogFailedAt.delete(provider);
          seedCatalogFromProbe(provider, result.catalogPayload);
        }
      },

      setSelectedModelForProvider: (provider: AnyProviderId, model: string) => {
        if (!isManagedProviderId(provider)) return;
        const trimmed = model.trim();
        if (!trimmed) return;
        set((state) => ({
          selectedModelByProvider: { ...state.selectedModelByProvider, [provider]: trimmed },
        }));
      },

      addModelForProvider: (
        provider: AnyProviderId,
        modelId: string,
        customName?: string,
        options?: { activate?: boolean }
      ) => {
        if (!isManagedProviderId(provider)) return;
        const trimmedId = modelId.trim();
        if (!trimmedId) return;
        const name = customName?.trim() || formatModelId(trimmedId);
        const activate = options?.activate !== false;
        set((state) => {
          const current = normalizeModelList(state.customModelsByProvider[provider]);
          const filtered = current.filter((m) => m.id !== trimmedId);
          const nextModels = [{ id: trimmedId, name }, ...filtered].slice(0, MAX_CUSTOM_MODELS);
          return {
            customModelsByProvider: { ...state.customModelsByProvider, [provider]: nextModels },
            ...(activate
              ? {
                  selectedModelByProvider: { ...state.selectedModelByProvider, [provider]: trimmedId },
                  // Auto-route to the provider a model was just added for.
                  activeProvider: provider,
                }
              : {}),
          };
        });
      },

      removeModelForProvider: (provider: AnyProviderId, modelId: string) => {
        if (!isManagedProviderId(provider)) return;
        set((state) => {
          const current = normalizeModelList(state.customModelsByProvider[provider]);
          const updated = current.filter((m) => m.id !== modelId);
          const prevSelection = state.selectedModelByProvider[provider];
          const fallbackModel =
            updated[0]?.id ||
            state.catalogs[provider]?.[0]?.id ||
            (!isCustomProviderId(provider) ? BYOK_DEFAULT_MODELS[provider] : '') ||
            '';
          const nextSelection = prevSelection === modelId ? fallbackModel : prevSelection;
          return {
            customModelsByProvider: { ...state.customModelsByProvider, [provider]: updated },
            selectedModelByProvider: { ...state.selectedModelByProvider, [provider]: nextSelection },
            // A deliberately deleted model must not linger as a pinned ghost.
            favorites: state.favorites.filter(
              (f) => !(f.provider === provider && f.modelId === modelId)
            ),
          };
        });
      },

    }),
    {
      name: 'aetheio-byok-store',
      // v8: adds the Auto router's decision engine.
      version: 8,
      storage: byokEncryptedStorage,
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        let pruned = false;

        // Ensure ephemeral validation fields exist on every provider entry even
        // when partialize omitted them from persisted storage.
        for (const id of Object.keys(state.providers || {})) {
          const p = state.providers[id];
          if (p) {
            state.providers[id] = {
              ...emptyKeyState(),
              apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
              keyInfo: p.keyInfo ?? null,
            };
          }
        }

        state.customProviders = sanitizeCustomProviders(state.customProviders);
        const customIds = state.customProviders.map((c) => c.id);
        const knownIds = new Set<string>([...BYOK_PROVIDER_IDS, ...customIds]);
        const before = Object.keys(state.providers).length + Object.keys(state.catalogs).length;
        pruneUnknownProviderEntries(state, knownIds);
        const after = Object.keys(state.providers).length + Object.keys(state.catalogs).length;
        if (after !== before) pruned = true;

        const cleanCatalogs: Record<string, CatalogModel[]> = {};
        for (const [cid, list] of Object.entries((state.catalogs || {}) as Record<string, unknown>)) {
          if (!knownIds.has(cid) || !Array.isArray(list)) { pruned = true; continue; }
          const kept = (list as CatalogModel[])
            .filter((m) => m && typeof m.id === 'string' && m.id.trim())
            // Non-text models are dropped outright rather than carried with a
            // marker: they can never be chatted with, so keeping them only
            // bloats persisted state. Re-classifying with the CURRENT patterns
            // also un-flags models an older version mislabelled.
            .filter((m) => !m.nonText || classifyModel({ id: m.id }) === null);
          if (kept.length !== (list as CatalogModel[]).length) pruned = true;
          cleanCatalogs[cid] = kept;
        }
        state.catalogs = cleanCatalogs;
        state.favorites = sanitizeFavorites(state.favorites, customIds);
        state.selectedEndpointByModel = sanitizeEndpointSelections(state.selectedEndpointByModel);

        // Model lists fill from live catalog fetches — no bundled presets are
        // seeded, so an absent container just becomes empty.
        state.customModelsByProvider = state.customModelsByProvider || emptyProviderModels();
        state.selectedModelByProvider = state.selectedModelByProvider || emptyProviderSelections();
        for (const pid of BYOK_PROVIDER_IDS) {
          if (!Array.isArray(state.customModelsByProvider[pid])) {
            state.customModelsByProvider[pid] = [];
          }
          if (!state.selectedModelByProvider[pid]) {
            state.selectedModelByProvider[pid] = BYOK_DEFAULT_MODELS[pid];
          }
        }
        for (const cid of customIds) {
          if (!Array.isArray(state.customModelsByProvider[cid])) {
            state.customModelsByProvider[cid] = [];
          }
          if (typeof state.selectedModelByProvider[cid] !== 'string') {
            state.selectedModelByProvider[cid] = '';
          }
        }
        state.activeProvider = nextActiveProvider(state, state.activeProvider);

        // Rewipe storage only when something was actually dropped above. Forcing
        // it on every boot re-serialized AND re-encrypted the whole vault (one
        // AES-GCM pass per key) for nothing.
        if (pruned && typeof window !== 'undefined') {
          setTimeout(() => useByokStore.setState({}), 0);
        }
      },
      partialize: (state) => {
        const persistedProviders = {} as ProviderKeyMap;
        for (const [id, entry] of Object.entries(state.providers || {})) {
          if (!entry) continue;
          persistedProviders[id] = {
            apiKey: entry.apiKey,
            validationStatus: 'idle',
            validationError: null,
            keyErrorKind: null,
            keyInfo: entry.keyInfo ?? null,
          };
        }
        return stripHardcodedForPersistence({
          activeProvider: state.activeProvider,
          providers: persistedProviders,
          customProviders: state.customProviders,
          favorites: state.favorites,
          customModelsByProvider: state.customModelsByProvider,
          selectedModelByProvider: state.selectedModelByProvider,
          selectedEndpointByModel: state.selectedEndpointByModel,
          catalogs: state.catalogs,
          catalogFetchedAtMs: state.catalogFetchedAtMs,
          // catalogStatus / catalogErrors / validationStatus / openRouterEndpoint*
          // are ephemeral UI state and omitted so UI updates don't re-encrypt the vault.
        });
      },
      migrate: (persisted: any, _version: number) => {
        const defaults = {
          activeProvider: 'openrouter' as AnyProviderId,
          providers: emptyProviderKeys(),
          customModelsByProvider: emptyProviderModels(),
          selectedModelByProvider: emptyProviderSelections(),
          selectedEndpointByModel: {} as Record<string, string>,
          customProviders: [] as CustomProviderRecord[],
          favorites: [] as FavoriteModel[],
        };
        if (!persisted || typeof persisted !== 'object') return defaults;

        const customs = sanitizeCustomProviders(persisted.customProviders).map((c, i) => ({
          ...c,
          getKeyUrl: typeof c.getKeyUrl === 'string' ? c.getKeyUrl : '',
          createdAt: typeof c.createdAt === 'number' ? c.createdAt : i,
        }));
        const customIds = customs.map((c) => c.id);

        // v0/v1 shape: flat OpenRouter-only fields → fold into providers map.
        // These fields have not been read anywhere since v2; the migration
        // still has to consume them so an old vault is not silently dropped.
        if (!persisted.providers) {
          const orKey = (persisted.openRouterApiKey || '').trim();
          const providers = emptyProviderKeys();
          providers.openrouter = { ...emptyKeyState(), apiKey: orKey, keyInfo: persisted.keyInfo ?? null };
          return stripHardcodedForPersistence({
            ...defaults,
            activeProvider: 'openrouter' as AnyProviderId,
            providers,
            customModelsByProvider: {
              ...emptyProviderModels(),
              openrouter: normalizeModelList(persisted.customModels),
            },
            selectedModelByProvider: {
              ...emptyProviderSelections(),
              openrouter: (persisted.selectedModel || '').trim(),
            },
            customProviders: customs,
          });
        }

        // v2+ shape: sanitize whatever persisted.
        const providers = emptyProviderKeys();
        for (const id of [...BYOK_PROVIDER_IDS, ...customIds]) {
          const p = persisted.providers?.[id];
          if (p && typeof p === 'object') {
            providers[id] = {
              apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
              validationStatus: 'idle',
              validationError: null,
              keyErrorKind: null,
              keyInfo: p.keyInfo ?? null,
            };
          }
        }
        const customModelsByProvider = emptyProviderModels();
        for (const id of [...BYOK_PROVIDER_IDS, ...customIds]) {
          customModelsByProvider[id] = normalizeModelList(persisted.customModelsByProvider?.[id]);
        }
        const selectedModelByProvider = emptyProviderSelections();
        for (const id of [...BYOK_PROVIDER_IDS, ...customIds]) {
          selectedModelByProvider[id] = typeof persisted.selectedModelByProvider?.[id] === 'string' ? persisted.selectedModelByProvider[id] : '';
        }
        const customProviders = customs;
        return stripHardcodedForPersistence({
          ...defaults,
          activeProvider: nextActiveProvider(
            { providers, customProviders },
            isManagedProviderId(persisted.activeProvider) ? persisted.activeProvider : 'openrouter',
          ),
          providers,
          customModelsByProvider,
          selectedModelByProvider,
          selectedEndpointByModel: sanitizeEndpointSelections(persisted.selectedEndpointByModel),
          customProviders,
          favorites: sanitizeFavorites(persisted.favorites, customIds),
        });
      },
    }
  )
);

export {
  getActiveByok,
  getByokForProvider,
  getModelDisplayName,
  isByokModeActive,
  isProviderReady,
  useProviderReady,
  type ActiveByok,
} from './byokSelectors';
