import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchOpenRouterEndpoints, parseEndpointsResponse } from './openRouterEndpoints';

const payload = {
  data: {
    id: 'deepseek/deepseek-v3.2',
    endpoints: [
      {
        name: 'GMICloud | deepseek/deepseek-v3.2',
        provider_name: 'GMICloud',
        tag: 'gmicloud/fp8',
        quantization: 'fp8',
        context_length: 163840,
        max_completion_tokens: 147456,
        pricing: {
          prompt: '0.0000002088',
          completion: '0.0000003096',
          input_cache_read: '0.0000000216',
        },
        status: 0,
        uptime_last_30m: 100,
        supported_parameters: ['tools', 'reasoning'],
      },
      {
        provider_name: 'DeepInfra',
        tag: 'deepinfra/fp4',
        quantization: 'fp4',
        context_length: 163840,
        pricing: { prompt: 0.00000026, completion: 0.00000038 },
        status: 0,
        uptime_last_30m: null,
        supported_parameters: ['reasoning'],
      },
      // Offline upstream: still listed, but cannot be chosen.
      {
        provider_name: 'Google',
        tag: 'google-vertex',
        quantization: 'unknown',
        context_length: 163840,
        pricing: { prompt: '0.00000056', completion: '0.00000168' },
        status: -5,
        uptime_last_30m: 0,
      },
      // Duplicate tag: keep the first listing only.
      { provider_name: 'GMICloud dup', tag: 'gmicloud/fp8', pricing: {}, status: 0 },
      // No tag → cannot be addressed through provider.only.
      { provider_name: 'Untagged', pricing: {}, status: 0 },
    ],
  },
};

describe('parseEndpointsResponse', () => {
  it('normalizes provider tags, pricing, context and health', () => {
    const endpoints = parseEndpointsResponse(payload);
    expect(endpoints.map((e) => e.tag)).toEqual(['gmicloud/fp8', 'deepinfra/fp4', 'google-vertex']);

    expect(endpoints[0]).toMatchObject({
      providerName: 'GMICloud',
      quantization: 'fp8',
      contextLength: 163840,
      maxCompletionTokens: 147456,
      status: 0,
      uptimeLast30m: 100,
      supportsTools: true,
    });
    expect(endpoints[0].pricing.prompt).toBeCloseTo(0.0000002088);
    expect(endpoints[0].pricing.completion).toBeCloseTo(0.0000003096);
    expect(endpoints[0].pricing.cacheRead).toBeCloseTo(0.0000000216);

    expect(endpoints[1].supportsTools).toBe(false);
    expect(endpoints[1].uptimeLast30m).toBeUndefined();
    expect(endpoints[2].status).toBe(-5);
    // OpenRouter reports "unknown" for providers that do not disclose it.
    expect(endpoints[2].quantization).toBeUndefined();
  });

  it('treats a model without endpoints as an empty list, not an error', () => {
    expect(parseEndpointsResponse({ data: { id: 'inclusionai/ling:free', endpoints: [] } })).toEqual([]);
    expect(parseEndpointsResponse(null)).toEqual([]);
    expect(parseEndpointsResponse({ data: {} })).toEqual([]);
  });

  it('accepts a bare { endpoints } payload shape', () => {
    const endpoints = parseEndpointsResponse({
      endpoints: [{ provider_name: 'Wafer', tag: 'wafer/mxfp4', status: 0 }],
    });
    expect(endpoints).toEqual([
      { tag: 'wafer/mxfp4', providerName: 'Wafer', status: 0, pricing: {} },
    ]);
  });
});

describe('fetchOpenRouterEndpoints', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('encodes model path segments and keys cache entries by apiKey suffix', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: { endpoints: [{ tag: 't1', provider_name: 'P1', status: 0 }] } }), {
        status: 200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchOpenRouterEndpoints('org/model?evil=1#frag', 'sk-or-11111111');
    await fetchOpenRouterEndpoints('org/model?evil=1#frag', 'sk-or-22222222');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0] as any[])[0]).toBe(
      'https://openrouter.ai/api/v1/models/org/model%3Fevil%3D1%23frag/endpoints'
    );
  });
});
