import {
  BYOK_PROVIDERS,
  buildCustomProviderDef,
  isByokProviderId,
  type AnyProviderId,
  type ByokProviderDef,
  type ByokSchema,
} from '../../config/byokProviders';
import { resolveReasoningCaps } from '../../config/reasoningLevels';
import { supportsImageInput } from '../../config/modelCapabilities';
import { getDeclaredInputModalities } from '../modelInputCapabilities';
import { getConfiguredContextWindow } from '../../store/useContextStore';
import { getActiveByok, type ActiveByok } from '../../store/byokSelectors';
import { useByokStore } from '../../store/useByokStore';

export interface ByokRoute {
  provider: AnyProviderId;
  apiKey: string;
  model: string;
  /** OpenRouter only: manually chosen endpoint tag; absent on Auto. */
  openRouterTag?: string;
}

export interface ByokRouteMetadata {
  def: ByokProviderDef | null;
  schema: ByokSchema;
  supportsReasoning: boolean;
  supportsImages: boolean;
  contextWindow: number;
}

export function activeByokRoute(): ByokRoute | null {
  const active: ActiveByok | null = getActiveByok();
  return active
    ? {
        provider: active.provider,
        apiKey: active.apiKey,
        model: active.model,
        ...(active.openRouterTag ? { openRouterTag: active.openRouterTag } : {}),
      }
    : null;
}

export function resolveByokRouteMetadata(route: ByokRoute): ByokRouteMetadata {
  const def = isByokProviderId(route.provider)
    ? BYOK_PROVIDERS[route.provider]
    : (() => {
        const custom = useByokStore.getState().customProviders.find((r) => r.id === route.provider);
        return custom ? buildCustomProviderDef(custom) : null;
      })();
  const caps = resolveReasoningCaps(route.provider, route.model);
  return {
    def,
    schema: def?.schema ?? 'openai',
    supportsReasoning: caps.supportsReasoning,
    supportsImages: supportsImageInput(getDeclaredInputModalities(route.provider, route.model)),
    contextWindow: getConfiguredContextWindow(),
  };
}
