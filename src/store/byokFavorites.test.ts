import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useByokStore, type FavoriteModel } from './useByokStore';
import type { AnyProviderId } from '../config/byokProviders';

const seedProvider = (
  provider: AnyProviderId,
  favorites: FavoriteModel[],
  custom: Array<{ id: string; name: string }> = []
) => {
  useByokStore.setState((state) => ({
    providers: {
      ...state.providers,
      [provider]: { ...state.providers[provider], apiKey: 'sk-test', validationStatus: 'valid' },
    },
    customModelsByProvider: { ...state.customModelsByProvider, [provider]: custom },
    favorites,
  }));
};

const stubFetch = (body: unknown) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
};

beforeEach(() => {
  useByokStore.setState({ favorites: [], catalogs: {}, catalogStatus: {}, catalogErrors: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  useByokStore.setState({ favorites: [] });
});

describe('favorite pruning after a catalog refresh', () => {
  it('drops only pins the provider no longer lists, keeping hand-added models', async () => {
    seedProvider(
      'openai',
      [
        { provider: 'openai', modelId: 'gpt-5', name: 'GPT-5' },
        { provider: 'openai', modelId: 'gpt-3-legacy', name: 'GPT-3 Legacy' },
        { provider: 'openai', modelId: 'hand-added', name: 'Hand Added' },
        { provider: 'gemini', modelId: 'gemini-3-pro', name: 'Gemini 3 Pro' },
      ],
      [{ id: 'hand-added', name: 'Hand Added' }]
    );
    stubFetch({ data: [{ id: 'gpt-5', name: 'GPT-5' }] });

    await expect(useByokStore.getState().refreshProviderCatalog('openai')).resolves.toBe(true);

    expect(useByokStore.getState().favorites.map((f) => `${f.provider}::${f.modelId}`)).toEqual([
      'openai::gpt-5',
      'openai::hand-added',
      'gemini::gemini-3-pro',
    ]);
  });

  it('keeps pins when the refresh fails', async () => {
    seedProvider('anthropic', [
      { provider: 'anthropic', modelId: 'claude-retired', name: 'Claude Retired' },
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));

    await expect(useByokStore.getState().refreshProviderCatalog('anthropic')).resolves.toBe(false);
    expect(useByokStore.getState().favorites).toHaveLength(1);
  });

  it('keeps pins when the listing is incomplete', async () => {
    seedProvider('gemini', [
      { provider: 'gemini', modelId: 'gemini-2-legacy', name: 'Gemini 2 Legacy' },
    ]);
    stubFetch({ models: [{ name: 'models/gemini-3-pro' }], nextPageToken: 'page-2' });

    await expect(useByokStore.getState().refreshProviderCatalog('gemini')).resolves.toBe(true);
    expect(useByokStore.getState().favorites).toHaveLength(1);
  });

  it('keeps pins when fetched with an uncommitted candidate key', async () => {
    seedProvider('deepseek', [
      { provider: 'deepseek', modelId: 'deepseek-retired', name: 'DeepSeek Retired' },
    ]);
    stubFetch({ data: [{ id: 'deepseek-chat' }] });

    await expect(
      useByokStore.getState().refreshProviderCatalog('deepseek', 'sk-candidate')
    ).resolves.toBe(true);
    expect(useByokStore.getState().favorites).toHaveLength(1);
  });
});
