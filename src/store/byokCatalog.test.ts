/**
 * byokCatalog.test.ts — offline tests for catalog caching in the BYOK store:
 * reusing the key-probe's own /models listing, and backing off a catalog that
 * just failed. Global fetch is mocked; no network access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useByokStore } from './useByokStore';

const listing = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('catalog reuse from the key probe', () => {
  it('validates a key with one GET and seeds the catalog from its listing', async () => {
    const fetchMock = vi.fn().mockResolvedValue(listing({ data: [{ id: 'gpt-4o' }] }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await useByokStore.getState().validateProviderKey('openai', 'sk-test')).toBe(true);

    // One request: the probe's body is the catalog, so the refresh is a no-op.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useByokStore.getState().catalogs.openai?.map((m) => m.id)).toEqual(['gpt-4o']);
    expect(useByokStore.getState().catalogStatus.openai).toBe('ok');
  });
});

describe('catalog invalidation on key change', () => {
  it('drops the cached catalog when the trimmed key actually changes', async () => {
    const ok = vi.fn().mockResolvedValue(listing({ data: [{ id: 'gpt-4o' }] }));
    vi.stubGlobal('fetch', ok);

    useByokStore.getState().setProviderApiKey('openai', 'sk-old');
    expect(await useByokStore.getState().refreshProviderCatalog('openai')).toBe(true);
    expect(useByokStore.getState().catalogs.openai?.map((m) => m.id)).toEqual(['gpt-4o']);

    // Re-typing the same key keeps the catalog.
    useByokStore.getState().setProviderApiKey('openai', ' sk-old ');
    expect(useByokStore.getState().catalogs.openai?.length).toBe(1);

    useByokStore.getState().setProviderApiKey('openai', 'sk-new');
    expect(useByokStore.getState().catalogs.openai).toBeUndefined();
    expect(useByokStore.getState().catalogStatus.openai).toBeUndefined();
    expect(useByokStore.getState().catalogErrors.openai).toBeUndefined();

    // The stale TTL went with it, so the next open fetches the new key's list.
    expect(await useByokStore.getState().refreshProviderCatalog('openai')).toBe(true);
    expect(ok).toHaveBeenCalledTimes(2);
  });
});

describe('addModelForProvider', () => {
  it('adds a custom model without changing activeProvider or selection when activate is false', () => {
    useByokStore.setState({
      activeProvider: 'openai',
      selectedModelByProvider: { ...useByokStore.getState().selectedModelByProvider, anthropic: 'existing-model' },
    });

    useByokStore.getState().addModelForProvider('anthropic', 'custom-model-1', 'Custom One', { activate: false });

    const state = useByokStore.getState();
    expect(state.customModelsByProvider.anthropic?.some((m) => m.id === 'custom-model-1' && m.name === 'Custom One')).toBe(true);
    expect(state.activeProvider).toBe('openai');
    expect(state.selectedModelByProvider.anthropic).toBe('existing-model');
  });

  it('activates the provider and selects the model by default', () => {
    useByokStore.setState({ activeProvider: 'openai' });

    useByokStore.getState().addModelForProvider('anthropic', 'custom-model-2', 'Custom Two');

    const state = useByokStore.getState();
    expect(state.activeProvider).toBe('anthropic');
    expect(state.selectedModelByProvider.anthropic).toBe('custom-model-2');
  });
});
