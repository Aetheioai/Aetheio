/**
 * customProviders.test.ts — offline tests for user-defined BYOK provider store lifecycle.
 */
import { beforeEach, describe, it, expect } from 'vitest';
import { isCustomProviderId } from './byokProviders';
import { useByokStore, getActiveByok } from '../store/useByokStore';

beforeEach(() => {
  useByokStore.setState({ customProviders: [] });
});

describe('custom provider store lifecycle', () => {

  it('rejects invalid base URLs and enforces the provider cap', () => {
    const add = useByokStore.getState().addCustomProvider;
    expect(add({ name: 'X', baseUrl: 'not-a-url', schema: 'openai', authStyle: 'bearer' })).toBeNull();

    for (let i = 0; i < 10; i++) {
      expect(add({ name: `Provider ${i}`, baseUrl: 'https://p.example.com/v1', schema: 'openai', authStyle: 'bearer' })).not.toBeNull();
    }
    expect(add({ name: 'One Too Many', baseUrl: 'https://p.example.com/v1', schema: 'openai', authStyle: 'bearer' })).toBeNull();
  });

  it('removing a custom provider never leaves a dangling active provider', () => {
    const { addCustomProvider, setActiveProvider } = useByokStore.getState();
    const id = addCustomProvider({
      name: 'Doomed',
      baseUrl: 'http://localhost:9/v1',
      schema: 'openai',
      authStyle: 'none',
    })!;
    setActiveProvider(id);
    expect(useByokStore.getState().activeProvider).toBe(id);

    useByokStore.getState().removeCustomProvider(id);
    const state = useByokStore.getState();
    expect(state.customProviders.some((c) => c.id === id)).toBe(false);
    expect(isCustomProviderId(state.activeProvider)).toBe(false);
  });

  it('cleans up models, keys, and selections when custom provider is removed', () => {
    const { addCustomProvider, addModelForProvider, setSelectedModelForProvider, removeCustomProvider } = useByokStore.getState();
    const id = addCustomProvider({
      name: 'Temp Provider',
      baseUrl: 'http://localhost:1234/v1',
      schema: 'openai',
      authStyle: 'bearer',
    })!;
    addModelForProvider(id, 'test-model-1', 'Test Model');
    setSelectedModelForProvider(id, 'test-model-1');

    expect(useByokStore.getState().customModelsByProvider[id]?.length).toBe(1);
    expect(useByokStore.getState().selectedModelByProvider[id]).toBe('test-model-1');

    removeCustomProvider(id);
    const state = useByokStore.getState();
    expect(state.customProviders.some((c) => c.id === id)).toBe(false);
    expect(state.customModelsByProvider[id]).toBeUndefined();
    expect(state.selectedModelByProvider[id]).toBeUndefined();
    expect(state.providers[id]).toBeUndefined();
  });

  it('routes to a no-auth custom provider with an empty key (getActiveByok)', () => {
    const { addCustomProvider, setActiveProvider } = useByokStore.getState();
    const id = addCustomProvider({
      name: 'Ollama Local',
      baseUrl: 'http://localhost:11434/v1',
      schema: 'openai',
      authStyle: 'none',
    })!;
    setActiveProvider(id);
    useByokStore.getState().setSelectedModelForProvider(id, 'llama3.2');

    // Regression: the active no-auth custom must resolve (empty apiKey),
    // not fall through to the "nothing configured" null that used to kill
    // local-LLM chat entirely.
    expect(getActiveByok()).toEqual({ provider: id, apiKey: '', model: 'llama3.2' });
  });

  it('keeps an active no-auth custom even when a keyed builtin exists', () => {
    const { addCustomProvider, setActiveProvider, setProviderApiKey } = useByokStore.getState();
    const local = addCustomProvider({
      name: 'LM Studio',
      baseUrl: 'http://localhost:1234/v1',
      schema: 'openai',
      authStyle: 'none',
    })!;
    setProviderApiKey('gemini', 'AIza-test-key');
    setActiveProvider(local);

    // A keyed builtin must NOT hijack the route from the user's explicit
    // no-auth choice; the key just stays available as a later fallback.
    const active = getActiveByok();
    expect(active?.provider).toBe(local);
    expect(active?.apiKey).toBe('');
  });

  it('auto-switches custom provider authStyle from none to bearer when an API key is set', () => {
    const { addCustomProvider, setProviderApiKey } = useByokStore.getState();
    const id = addCustomProvider({
      name: 'Agnes AI',
      baseUrl: 'https://apihub.agnes-ai.com/v1',
      schema: 'openai',
      authStyle: 'none',
    })!;

    const providerBefore = useByokStore.getState().customProviders.find((c) => c.id === id);
    expect(providerBefore?.authStyle).toBe('none');

    setProviderApiKey(id, 'sk-agnes-secret-key');

    const providerAfter = useByokStore.getState().customProviders.find((c) => c.id === id);
    expect(providerAfter?.authStyle).toBe('bearer');
  });

  it('drops stale catalogs and validation when the endpoint changes', () => {
    const { addCustomProvider, setProviderValidation, updateCustomProvider } = useByokStore.getState();
    const id = addCustomProvider({
      name: 'Movable',
      baseUrl: 'https://old.example.com/v1',
      schema: 'openai',
      authStyle: 'bearer',
    })!;
    setProviderValidation(id, { ok: true });
    useByokStore.setState({
      catalogs: { [id]: [{ id: 'old-model', name: 'Old Model' }] },
      catalogStatus: { [id]: 'ok' },
      catalogErrors: { [id]: 'stale' },
    });

    expect(updateCustomProvider(id, { baseUrl: 'https://new.example.com/v1' })).toBe(true);

    const state = useByokStore.getState();
    expect(state.catalogs[id]).toBeUndefined();
    expect(state.catalogStatus[id]).toBeUndefined();
    expect(state.catalogErrors[id]).toBeUndefined();
    expect(state.providers[id].validationStatus).toBe('idle');
  });
});
