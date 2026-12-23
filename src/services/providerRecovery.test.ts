import { describe, expect, it } from 'vitest';
import { fallbackRoutes } from './providerRecovery';
import { useByokStore } from '../store/useByokStore';
import type { ActiveByok } from '../store/byokSelectors';

const routes: ActiveByok[] = [
  { provider: 'openai', apiKey: 'first-key', model: 'first-model' },
  { provider: 'anthropic', apiKey: 'second-key', model: 'second-model' },
];

describe('fallbackRoutes', () => {
  it('uses only configured selected models and retains the picker selection', () => {
    const initial = useByokStore.getState();
    try {
      useByokStore.setState({
        providers: { openai: { apiKey: 'first-key' }, anthropic: { apiKey: 'second-key' } } as never,
        selectedModelByProvider: { openai: 'first-model', anthropic: 'second-model', gemini: 'no-key-model', openrouter: '', deepseek: '' },
        customProviders: [], activeProvider: 'openai',
      });
      expect(fallbackRoutes(routes[0])).toEqual([routes[1]]);
      expect(useByokStore.getState().activeProvider).toBe('openai');
      expect(fallbackRoutes({ provider: 'openrouter', apiKey: 'key', model: 'model', openRouterTag: 'pin' })[0].openRouterTag).toBeUndefined();
    } finally {
      useByokStore.setState(initial);
    }
  });
});
