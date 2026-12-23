import { BYOK_PROVIDER_IDS } from '../config/byokProviders';
import { getByokForProvider, type ActiveByok } from '../store/byokSelectors';
import { useByokStore } from '../store/useByokStore';

export function fallbackRoutes(primary: ActiveByok): ActiveByok[] {
  const state = useByokStore.getState();
  const routes: ActiveByok[] = [];
  if (primary.provider === 'openrouter' && primary.openRouterTag) {
    routes.push({ ...primary, openRouterTag: undefined });
  }
  for (const provider of [...BYOK_PROVIDER_IDS, ...state.customProviders.map((p) => p.id)]) {
    if (provider === primary.provider) continue;
    const model = state.selectedModelByProvider[provider]?.trim();
    if (!model) continue;
    const route = getByokForProvider(provider, model);
    if (route) {
      routes.push(route);
      if (route.provider === 'openrouter' && route.openRouterTag) routes.push({ ...route, openRouterTag: undefined });
    }
  }
  return routes;
}
