import type { AnyProviderId, ByokProviderId, ByokSchema } from './byokProviders';
import { useByokStore } from '../store/useByokStore';

const REASONING_LEVELS = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

type ReasoningMode = 'effort' | 'toggle' | 'budget';

const EXPLICIT_REASONING_LEVELS: ReasoningLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const LEVEL_RANK: Record<ReasoningLevel, number> = {
  auto: -1,
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

const REASONING_LEVEL_META: Record<ReasoningLevel, { label: string; description: string }> = {
  auto: { label: 'Auto', description: 'Provider default, no reasoning params sent' },
  off: { label: 'Off', description: 'Disable thinking where the model allows it' },
  minimal: { label: 'Minimal', description: 'A few thinking tokens, near-instant replies' },
  low: { label: 'Low', description: 'Light thinking, fast and cheap' },
  medium: { label: 'Medium', description: 'Balanced depth and speed' },
  high: { label: 'High', description: 'Deep thinking for hard problems' },
  xhigh: { label: 'X-High', description: 'Very deep thinking (top-tier models only)' },
  max: { label: 'Max', description: 'Deepest possible reasoning' },
};

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return typeof value === 'string' && (REASONING_LEVELS as readonly string[]).includes(value);
}

export function reasoningLevelLabel(level: ReasoningLevel, mode: ReasoningMode = 'effort'): string {
  if (mode === 'toggle') return level === 'off' ? 'Off' : 'On';
  return REASONING_LEVEL_META[level]?.label ?? level;
}

/* Ties resolve upward so coarse ladders (e.g. DeepSeek) keep thinking enabled on minimal/medium. */
export function snapReasoningLevel(level: string, supported: readonly ReasoningLevel[]): ReasoningLevel {
  if (supported.length === 0) return 'off';
  if (supported.includes(level as ReasoningLevel)) return level as ReasoningLevel;
  if (level === 'auto') return 'auto';
  const rank = LEVEL_RANK[(level as ReasoningLevel)] ?? LEVEL_RANK.medium;
  const candidates = supported.filter((l) => l !== 'auto');
  if (candidates.length === 0) return 'off';
  return [...candidates].sort(
    (a, b) =>
      Math.abs(LEVEL_RANK[a] - rank) - Math.abs(LEVEL_RANK[b] - rank) || LEVEL_RANK[b] - LEVEL_RANK[a]
  )[0];
}

interface ModelReasoningCaps {
  supportsReasoning: boolean;
  levels: ReasoningLevel[];
  mandatory?: boolean;
  mode: ReasoningMode;
  defaultEffort?: ReasoningLevel;
}

const FULL_EFFORT_LADDER: ReasoningLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const BASIC_LADDER: ReasoningLevel[] = ['off', 'low', 'medium', 'high'];
const ANTHROPIC_LADDER: ReasoningLevel[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];

const DEFAULT_CAPS: ModelReasoningCaps = {
  supportsReasoning: true,
  levels: BASIC_LADDER,
  mode: 'effort',
};

const NO_REASONING_CAPS: ModelReasoningCaps = {
  supportsReasoning: false,
  levels: [],
  mode: 'effort',
};

interface OpenRouterReasoningMeta {
  supported_efforts?: string[] | null;
  default_effort?: string | null;
  default_enabled?: boolean;
  supports_max_tokens?: boolean;
  mandatory?: boolean;
}

interface ModelReasoningMeta {
  efforts?: string[];
  toggle?: boolean;
  budget?: { min?: number; max?: number };
  mandatory?: boolean;
  defaultEffort?: string | null;
}

function normalizeEffortValue(value: unknown): ReasoningLevel | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'none' || normalized === 'off') return 'off';
  if (normalized === 'auto' || normalized === 'default') return null;
  return (EXPLICIT_REASONING_LEVELS as string[]).includes(normalized)
    ? (normalized as ReasoningLevel)
    : null;
}

function normalizeEfforts(values?: string[] | null): ReasoningLevel[] {
  if (!Array.isArray(values) || values.length === 0) return [];
  const allowed = new Set<ReasoningLevel>();
  for (const value of values) {
    const level = normalizeEffortValue(value);
    if (level) allowed.add(level);
  }
  return EXPLICIT_REASONING_LEVELS.filter((level) => allowed.has(level));
}

function isAnthropicSchemaProvider(provider: AnyProviderId): boolean {
  if (provider === 'anthropic') return true;
  return provider.startsWith('custom:') && getCustomProviderSchema(provider) === 'anthropic';
}

function mergeReasoningMeta(
  modelsDev: ModelReasoningMeta | undefined,
  openrouter: OpenRouterReasoningMeta | undefined
): ModelReasoningMeta | undefined {
  if (!modelsDev && !openrouter) return undefined;
  const efforts = openrouter?.supported_efforts?.length
    ? openrouter.supported_efforts
    : modelsDev?.efforts;
  const budget = modelsDev?.budget ?? (openrouter?.supports_max_tokens ? {} : undefined);
  return {
    efforts,
    toggle: modelsDev?.toggle || (!efforts?.length && !budget),
    budget,
    mandatory: openrouter?.mandatory ?? modelsDev?.mandatory,
    defaultEffort: openrouter?.default_effort ?? modelsDev?.defaultEffort,
  };
}

function capsFromMeta(
  provider: AnyProviderId,
  meta: ModelReasoningMeta
): ModelReasoningCaps {
  const efforts = normalizeEfforts(meta.efforts);
  const anthropicSchema = isAnthropicSchemaProvider(provider);
  const defaultEffort = normalizeEffortValue(meta.defaultEffort) ?? undefined;

  if (efforts.length > 0) {
    const hasOff = efforts.includes('off');
    const mandatory = meta.mandatory ?? (!hasOff && !meta.toggle && !anthropicSchema);
    const levels: ReasoningLevel[] = efforts.filter((level) => level !== 'off');
    if (!mandatory && (hasOff || meta.toggle || anthropicSchema)) levels.unshift('off');
    return {
      supportsReasoning: true,
      levels,
      mandatory,
      mode: 'effort',
      defaultEffort: defaultEffort && levels.includes(defaultEffort) ? defaultEffort : undefined,
    };
  }

  if (meta.budget) {
    const maxBudget = typeof meta.budget.max === 'number' && meta.budget.max > 0
      ? meta.budget.max
      : Infinity;
    let levels = (['low', 'medium', 'high', 'xhigh', 'max'] as ReasoningLevel[]).filter((level) => {
      const budget = ANTHROPIC_BUDGET_BY_LEVEL[level];
      return typeof budget === 'number' && budget <= maxBudget;
    });
    if (levels.length === 0) levels = ['low'];
    const mandatory = meta.mandatory ?? (!meta.toggle && !anthropicSchema);
    if (!mandatory) levels = ['off', ...levels];
    return {
      supportsReasoning: true,
      levels,
      mandatory,
      mode: 'budget',
      defaultEffort: defaultEffort && levels.includes(defaultEffort) ? defaultEffort : undefined,
    };
  }

  const mandatory = meta.mandatory === true;
  return {
    supportsReasoning: true,
    levels: mandatory ? ['medium'] : ['off', 'medium'],
    mandatory,
    mode: 'toggle',
  };
}

function heuristicCaps(provider: AnyProviderId, modelId: string): ModelReasoningCaps {
  const id = modelId.toLowerCase();

  switch (provider) {
    case 'openrouter':
      return { supportsReasoning: true, levels: FULL_EFFORT_LADDER, mode: 'effort' };
    case 'openai': {
      if (/\bo[134](-|$|preview|mini)/.test(id) || /\bo3\b/.test(id)) {
        return { supportsReasoning: true, levels: ['low', 'medium', 'high'], mandatory: true, mode: 'effort' };
      }
      if (/gpt-5/.test(id)) {
        return { supportsReasoning: true, levels: FULL_EFFORT_LADDER, mode: 'effort' };
      }
      return DEFAULT_CAPS;
    }
    case 'gemini': {
      if (/gemini-2\.5-pro/.test(id)) {
        return { supportsReasoning: true, levels: ['low', 'medium', 'high'], mandatory: true, mode: 'effort' };
      }
      if (/gemini-(2\.5|3)/.test(id)) {
        return { supportsReasoning: true, levels: BASIC_LADDER, mode: 'effort' };
      }
      return NO_REASONING_CAPS;
    }
    case 'anthropic': {
      if (!anthropicSupportsThinking(modelId)) return NO_REASONING_CAPS;
      return { supportsReasoning: true, levels: ANTHROPIC_LADDER, mode: 'budget' };
    }
    case 'deepseek':
      return { supportsReasoning: true, levels: FULL_EFFORT_LADDER, mode: 'effort' };
    default: {
      if (provider.startsWith('custom:')) {
        if (getCustomProviderSchema(provider) === 'anthropic') {
          if (!anthropicSupportsThinking(modelId)) return NO_REASONING_CAPS;
          return { supportsReasoning: true, levels: ANTHROPIC_LADDER, mode: 'budget' };
        }
        return DEFAULT_CAPS;
      }
      return DEFAULT_CAPS;
    }
  }
}

export function resolveReasoningCaps(
  provider: AnyProviderId,
  modelId: string | undefined,
  openrouterMeta?: OpenRouterReasoningMeta | null,
  modelsDevMeta?: ModelReasoningMeta | null
): ModelReasoningCaps {
  if (!modelId) return DEFAULT_CAPS;
  if (openrouterMeta !== undefined || modelsDevMeta !== undefined) {
    const merged = mergeReasoningMeta(modelsDevMeta ?? undefined, openrouterMeta ?? undefined);
    return merged ? capsFromMeta(provider, merged) : NO_REASONING_CAPS;
  }
  return heuristicCaps(provider, modelId);
}

function getCustomProviderSchema(provider: string): ByokSchema | null {
  try {
    const rec = useByokStore
      .getState()
      .customProviders.find((c) => c.id === provider);
    return rec?.schema ?? null;
  } catch {
    return null;
  }
}

export function anthropicSupportsThinking(model: string): boolean {
  return !/claude-(2|3-5|3-opus|3-sonnet|3-haiku|3-5-|instant)/i.test(model || '');
}

export function modelHasReasoningSupport(caps: ModelReasoningCaps): boolean {
  return caps.supportsReasoning && caps.levels.length > 0;
}

const CATALOG_TTL_MS = 10 * 60 * 1000;

interface ReasoningCatalogLookup<T> {
  known: boolean;
  meta: T | null;
}

const MODELS_DEV_URL = 'https://models.dev/api.json';
const MODELS_DEV_PROVIDER_BY_BYOK: Partial<Record<ByokProviderId, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'google',
  deepseek: 'deepseek',
  openrouter: 'openrouter',
};

interface ModelsDevOption {
  type?: unknown;
  values?: unknown;
  min?: unknown;
  max?: unknown;
}

interface ModelsDevModelEntry {
  id?: unknown;
  reasoning?: unknown;
  reasoning_options?: unknown;
}

const modelsDevMetaCache = new Map<string, ModelReasoningMeta>();
const modelsDevKnownModels = new Set<string>();
let modelsDevFetchedAt = 0;
let modelsDevInflight: Promise<void> | null = null;

function modelsDevKey(provider: string, modelId: string): string {
  return `${provider}\u0000${modelId}`;
}

function catalogModelKeys(provider: AnyProviderId, modelId: string): string[] {
  const base = provider === 'gemini' ? modelId.replace(/^models\//i, '') : modelId;
  const lower = base.trim().toLowerCase();
  if (!lower) return [];
  const keys = [lower];
  const undated = lower.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, '');
  if (undated !== lower) keys.push(undated);
  if (provider === 'openrouter') {
    const unfree = lower.replace(/:free$/, '');
    if (unfree !== lower) keys.push(unfree);
  }
  return keys;
}

function metaFromModelsDevEntry(entry: ModelsDevModelEntry): ModelReasoningMeta | null {
  if (!entry || entry.reasoning !== true) return null;
  const options = Array.isArray(entry.reasoning_options)
    ? (entry.reasoning_options as ModelsDevOption[])
    : [];
  const effort = options.find((o) => o?.type === 'effort' && Array.isArray(o.values));
  const toggle = options.some((o) => o?.type === 'toggle');
  const budget = options.find((o) => o?.type === 'budget_tokens');
  if (!effort && !toggle && !budget) return { toggle: true };
  return {
    efforts: effort ? (effort.values as string[]) : undefined,
    toggle,
    budget: budget
      ? {
          min: typeof budget.min === 'number' ? budget.min : undefined,
          max: typeof budget.max === 'number' ? budget.max : undefined,
        }
      : undefined,
  };
}

export async function fetchModelsDevReasoningCatalog(): Promise<void> {
  if (modelsDevInflight) return modelsDevInflight;
  if (modelsDevFetchedAt && Date.now() - modelsDevFetchedAt < CATALOG_TTL_MS) return;
  modelsDevInflight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      let res: Response;
      try {
        res = await fetch(MODELS_DEV_URL, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) return;
      const data = await res.json();
      if (!data || typeof data !== 'object') return;

      const nextMeta = new Map<string, ModelReasoningMeta>();
      const nextKnown = new Set<string>();

      for (const [, devProvider] of Object.entries(MODELS_DEV_PROVIDER_BY_BYOK)) {
        if (!devProvider) continue;
        const models = (data as any)?.[devProvider]?.models;
        if (!models || typeof models !== 'object') continue;
        for (const [key, entry] of Object.entries(models as Record<string, ModelsDevModelEntry>)) {
          const rawId = typeof entry?.id === 'string' && entry.id.trim() ? entry.id : key;
          const meta = metaFromModelsDevEntry(entry);
          for (const id of new Set([rawId.trim().toLowerCase(), key.trim().toLowerCase()])) {
            if (!id) continue;
            const cacheKey = modelsDevKey(devProvider, id);
            nextKnown.add(cacheKey);
            if (meta) nextMeta.set(cacheKey, meta);
          }
        }
      }

      modelsDevMetaCache.clear();
      modelsDevKnownModels.clear();
      for (const [key, meta] of nextMeta) modelsDevMetaCache.set(key, meta);
      for (const key of nextKnown) modelsDevKnownModels.add(key);
      modelsDevFetchedAt = Date.now();
    } catch {
      // Best-effort: the heuristic ladder still applies.
    } finally {
      modelsDevInflight = null;
    }
  })();
  return modelsDevInflight;
}

function lookupModelsDevReasoning(
  provider: AnyProviderId,
  modelId: string | undefined
): ReasoningCatalogLookup<ModelReasoningMeta> | undefined {
  const devProvider = MODELS_DEV_PROVIDER_BY_BYOK[provider as ByokProviderId];
  if (!devProvider || !modelId || !modelsDevFetchedAt) return undefined;
  for (const key of catalogModelKeys(provider, modelId)) {
    const cacheKey = modelsDevKey(devProvider, key);
    if (modelsDevKnownModels.has(cacheKey)) {
      return { known: true, meta: modelsDevMetaCache.get(cacheKey) ?? null };
    }
  }
  return { known: false, meta: null };
}

const openrouterMetaCache = new Map<string, { meta: OpenRouterReasoningMeta | null; fetchedAt: number }>();
let openrouterFetchedAt = 0;
let openrouterMetaInflight: Promise<void> | null = null;

function lookupOpenRouterReasoning(
  modelId: string | undefined
): ReasoningCatalogLookup<OpenRouterReasoningMeta> | undefined {
  if (!modelId || !openrouterFetchedAt) return undefined;
  const entry = openrouterMetaCache.get(modelId) ?? openrouterMetaCache.get(modelId.toLowerCase());
  if (!entry) return { known: false, meta: null };
  return { known: true, meta: entry.meta };
}

export async function fetchOpenRouterReasoningMeta(): Promise<void> {
  if (openrouterMetaInflight) return openrouterMetaInflight;
  if (openrouterFetchedAt && Date.now() - openrouterFetchedAt < CATALOG_TTL_MS) return;
  openrouterMetaInflight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      let res: Response;
      try {
        res = await fetch('https://openrouter.ai/api/v1/models', { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) return;
      const data = await res.json();
      const models: any[] = Array.isArray(data?.data) ? data.data : [];
      const now = Date.now();
      for (const m of models) {
        const id = typeof m?.id === 'string' ? m.id : '';
        if (!id) continue;
        const r = m?.reasoning;
        const meta: OpenRouterReasoningMeta | null = r && typeof r === 'object'
          ? {
              supported_efforts: Array.isArray(r.supported_efforts) ? r.supported_efforts : null,
              default_effort: typeof r.default_effort === 'string' ? r.default_effort : null,
              default_enabled: r.default_enabled === true,
              supports_max_tokens: r.supports_max_tokens === true,
              mandatory: r.mandatory === true,
            }
          : null;
        openrouterMetaCache.set(id, { meta, fetchedAt: now });
      }
      openrouterFetchedAt = now;
    } catch {
      // Catalog fetch is best-effort — the heuristic ladder still applies.
    } finally {
      openrouterMetaInflight = null;
    }
  })();
  return openrouterMetaInflight;
}

export function resolveModelReasoningCaps(
  provider: AnyProviderId,
  modelId: string | undefined
): ModelReasoningCaps {
  if (!modelId) return DEFAULT_CAPS;
  const modelsDev = lookupModelsDevReasoning(provider, modelId);
  const gateway = provider === 'openrouter' ? lookupOpenRouterReasoning(modelId) : undefined;

  if (gateway?.known === false) return NO_REASONING_CAPS;
  if (gateway?.known && gateway.meta === null) return NO_REASONING_CAPS;
  if (modelsDev?.known && modelsDev.meta === null && !gateway?.meta) return NO_REASONING_CAPS;

  if (modelsDev?.known || gateway?.known) {
    return resolveReasoningCaps(provider, modelId, gateway?.meta ?? null, modelsDev?.meta ?? null);
  }
  return heuristicCaps(provider, modelId);
}

const ANTHROPIC_BUDGET_BY_LEVEL: Partial<Record<ReasoningLevel, number>> = {
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 32000,
};

export interface ReasoningWireParams {
  reasoning?: { effort?: string; enabled?: boolean; max_tokens?: number };
  reasoningEffort?: string;
  thinking?: { type: 'enabled' | 'disabled' };
  anthropicThinking?: { type: 'enabled'; budget_tokens: number };
}
