import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useByokStore, isProviderReady, getActiveByok } from './useByokStore';
import type { AnyProviderId, CustomProviderRecord } from '../config/byokProviders';

const localOllama: CustomProviderRecord = {
  id: 'custom:ollama' as CustomProviderRecord['id'],
  name: 'Ollama',
  baseUrl: 'http://localhost:11434/v1',
  schema: 'openai',
  authStyle: 'none',
  getKeyUrl: '',
  createdAt: 1,
};

const keyedCustom: CustomProviderRecord = { ...localOllama, id: 'custom:proxy' as CustomProviderRecord['id'], name: 'Proxy', authStyle: 'bearer' };

const setKey = (provider: AnyProviderId, apiKey: string) => {
  useByokStore.setState((s) => ({
    providers: { ...s.providers, [provider]: { ...s.providers[provider], apiKey, validationStatus: 'valid' } },
  }));
};

beforeEach(() => {
  useByokStore.setState({
    activeProvider: 'openrouter',
    customProviders: [],
    providers: {
      openrouter: { apiKey: '', validationStatus: 'idle', validationError: null, keyErrorKind: null, keyInfo: null },
      gemini: { apiKey: '', validationStatus: 'idle', validationError: null, keyErrorKind: null, keyInfo: null },
      openai: { apiKey: '', validationStatus: 'idle', validationError: null, keyErrorKind: null, keyInfo: null },
      anthropic: { apiKey: '', validationStatus: 'idle', validationError: null, keyErrorKind: null, keyInfo: null },
      deepseek: { apiKey: '', validationStatus: 'idle', validationError: null, keyErrorKind: null, keyInfo: null },
    },
    selectedModelByProvider: { openrouter: '', gemini: '', openai: '', anthropic: '', deepseek: '' },
    customModelsByProvider: { openrouter: [], gemini: [], openai: [], anthropic: [], deepseek: [] },
    selectedEndpointByModel: {},
    openRouterEndpointsByModel: {},
    openRouterEndpointStatus: {},
    openRouterEndpointErrors: {},
  });
});

afterEach(() => useByokStore.setState({ customProviders: [] }));

describe('isProviderReady', () => {
  it('accepts an auth-less custom with no key at all', () => {
    useByokStore.setState({ customProviders: [localOllama] });
    expect(isProviderReady('custom:ollama')).toBe(true);
  });

  it('rejects an auth-bearing custom with no key', () => {
    useByokStore.setState({ customProviders: [keyedCustom] });
    expect(isProviderReady('custom:proxy')).toBe(false);
  });

  it('rejects a provider that no longer has a record', () => {
    setKey('custom:ghost' as AnyProviderId, 'sk-leaked');
    useByokStore.setState({ customProviders: [] });
    expect(isProviderReady('custom:ghost' as AnyProviderId)).toBe(false);
  });
});

describe('getActiveByok', () => {
  it('returns the active provider with its key and model', () => {
    setKey('gemini', 'AIza-x');
    useByokStore.setState({
      activeProvider: 'gemini',
      selectedModelByProvider: { ...useByokStore.getState().selectedModelByProvider, gemini: 'gemini-3.5-flash-lite' },
    });
    expect(getActiveByok()).toEqual({
      provider: 'gemini',
      apiKey: 'AIza-x',
      model: 'gemini-3.5-flash-lite',
    });
  });

  it('routes an auth-less custom with an empty key instead of returning null', () => {
    useByokStore.setState({ customProviders: [localOllama], activeProvider: 'custom:ollama' });
    expect(getActiveByok()).toEqual({ provider: 'custom:ollama', apiKey: '', model: '' });
  });

  it('falls back to a configured provider when the active one has nothing to send', () => {
    setKey('deepseek', 'sk-ds');
    useByokStore.setState({ activeProvider: 'gemini' });
    expect(getActiveByok()?.provider).toBe('deepseek');
  });

  it('never routes an orphaned custom provider, whose key would leak to a fallback endpoint', () => {
    setKey('custom:ghost' as AnyProviderId, 'sk-leaked');
    useByokStore.setState({ activeProvider: 'custom:ghost' as AnyProviderId, customProviders: [] });
    // The store keeps the orphan entry (only hydration prunes it), so the
    // resolver must still refuse to treat it as a routable provider.
    const route = getActiveByok();
    expect(route === null || route.provider !== ('custom:ghost' as AnyProviderId)).toBe(true);
  });
});

describe('OpenRouter provider pins', () => {
  const setOpenRouterModel = (model: string) => {
    setKey('openrouter', 'sk-or-v1');
    useByokStore.setState({
      activeProvider: 'openrouter',
      selectedModelByProvider: { ...useByokStore.getState().selectedModelByProvider, openrouter: model },
    });
  };

  it('exposes the selected endpoint tag on the active route', () => {
    setOpenRouterModel('deepseek/deepseek-v3.2');
    useByokStore.getState().setSelectedEndpointForModel('deepseek/deepseek-v3.2', 'wafer/mxfp4');

    expect(getActiveByok()).toEqual({
      provider: 'openrouter',
      apiKey: 'sk-or-v1',
      model: 'deepseek/deepseek-v3.2',
      openRouterTag: 'wafer/mxfp4',
    });
  });

  it('never attaches an OpenRouter tag to another provider', () => {
    setKey('gemini', 'AIza-x');
    useByokStore.setState({
      activeProvider: 'gemini',
      selectedModelByProvider: { ...useByokStore.getState().selectedModelByProvider, gemini: 'gemini-3.5-flash-lite' },
      selectedEndpointByModel: { 'gemini-3.5-flash-lite': 'wafer/mxfp4' },
    });

    expect(getActiveByok()?.openRouterTag).toBeUndefined();
  });
});

describe('active-provider repair', () => {
  it('re-points chat at a configured provider when the active key is cleared', () => {
    setKey('gemini', 'AIza-x');
    setKey('openai', 'sk-oai');
    useByokStore.setState({ activeProvider: 'gemini' });
    useByokStore.getState().clearProviderApiKey('gemini');
    expect(useByokStore.getState().activeProvider).toBe('openai');
  });

  it('re-points chat when the active provider is deleted', () => {
    useByokStore.setState({ customProviders: [localOllama], activeProvider: 'custom:ollama' });
    useByokStore.getState().removeCustomProvider('custom:ollama');
    expect(useByokStore.getState().activeProvider).not.toBe('custom:ollama');
  });

  it('purges every map belonging to a deleted provider', () => {
    useByokStore.setState({ customProviders: [keyedCustom] });
    setKey('custom:proxy', 'sk-proxy');
    useByokStore.getState().removeCustomProvider('custom:proxy');
    const s = useByokStore.getState();
    expect(s.providers['custom:proxy']).toBeUndefined();
    expect(s.customModelsByProvider['custom:proxy']).toBeUndefined();
    expect(s.selectedModelByProvider['custom:proxy']).toBeUndefined();
  });
});

describe('auth-style upgrade', () => {
  it('promotes an auth-less custom to bearer once a key is pasted', () => {
    useByokStore.setState({ customProviders: [localOllama] });
    useByokStore.getState().setProviderApiKey('custom:ollama', 'sk-token');
    const rec = useByokStore.getState().customProviders[0];
    expect(rec.authStyle).toBe('bearer');
    // ...and it must still be usable.
    expect(isProviderReady('custom:ollama')).toBe(true);
  });
});