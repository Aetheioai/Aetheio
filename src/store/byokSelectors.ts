import { BYOK_DEFAULT_MODELS, BYOK_PROVIDER_IDS, type AnyProviderId } from '../config/byokProviders';
import { deriveModelLabel, modelVariantSuffix } from '../config/models';
import { isProviderConfigured, nextActiveProvider } from './byokStateHelpers';
import { useByokStore } from './useByokStore';

export interface ActiveByok {
  provider: AnyProviderId;
  apiKey: string;
  /** Bare model id for the active provider — may be empty (caller decides fallback). */
  model: string;
  /** OpenRouter only: endpoint tag ("wafer/mxfp4") that pins this model's provider. */
  openRouterTag?: string;
}

/** Only OpenRouter has per-model upstream providers; '' means Auto routing. */
function selectedOpenRouterTag(provider: AnyProviderId, model: string): string {
  if (provider !== 'openrouter' || !model) return '';
  return (useByokStore.getState().selectedEndpointByModel[model] || '').trim();
}

export function getActiveByok(): ActiveByok | null {
  const s = useByokStore.getState();
  const provider = nextActiveProvider(s, s.activeProvider);
  // An auth-less custom (Ollama, LM Studio) legitimately routes with no key.
  if (!isProviderConfigured(s, provider)) return null;
  const model = (s.selectedModelByProvider[provider] || '').trim();
  const tag = selectedOpenRouterTag(provider, model || BYOK_DEFAULT_MODELS[provider] || '');
  return {
    provider,
    apiKey: s.providers[provider]?.apiKey?.trim() || '',
    model,
    ...(tag ? { openRouterTag: tag } : {}),
  };
}

/** Route inputs for an explicit provider + model. */
export function getByokForProvider(provider: AnyProviderId, model: string): ActiveByok | null {
  const s = useByokStore.getState();
  if (!isProviderConfigured(s, provider)) return null;
  const trimmedModel = model.trim();
  const tag = selectedOpenRouterTag(provider, trimmedModel);
  return {
    provider,
    apiKey: s.providers[provider]?.apiKey?.trim() || '',
    model: trimmedModel,
    ...(tag ? { openRouterTag: tag } : {}),
  };
}

export function isByokModeActive(): boolean {
  return getActiveByok() !== null;
}

export function getModelDisplayName(modelId: string): string {
  if (!modelId) return 'Aetheio';
  const s = useByokStore.getState();
  const suffix = modelVariantSuffix(modelId);
  const withSuffix = (name: string) => {
    if (!suffix) return name;
    // Drop any lowercase/duplicate variant already baked into the catalog name.
    const words = suffix.replace(/[()]/g, ' ').trim().split(/\s+/);
    const trailing = new RegExp(
      `\\s*(?:\\(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\)\\s*\\(?')}\\))\\s*$`,
      'i'
    );
    const cleaned = name.replace(trailing, '').trim() || name;
    return `${cleaned} ${suffix}`;
  };
  for (const id of [...BYOK_PROVIDER_IDS, ...s.customProviders.map((c) => c.id)]) {
    const added = s.customModelsByProvider[id]?.find((m) => m.id === modelId);
    if (added) return withSuffix(added.name);
    const catalogued = s.catalogs[id]?.find((m) => m.id === modelId);
    if (catalogued) return withSuffix(catalogued.name);
  }
  return deriveModelLabel(modelId);
}

/** True when the provider has a key or is an auth-less custom provider. */
export function isProviderReady(id: AnyProviderId | null | undefined): boolean {
  if (!id) return false;
  return isProviderConfigured(useByokStore.getState(), id);
}

export function useProviderReady(id: AnyProviderId | null | undefined): boolean {
  const entry = useByokStore((s) => (id ? s.providers[id] : undefined));
  const noneAuth = useByokStore((s) => Boolean(id) && s.customProviders.some((c) => c.id === id && c.authStyle === 'none'));
  if (!id) return false;
  return Boolean(entry?.apiKey?.trim()) || noneAuth;
}
