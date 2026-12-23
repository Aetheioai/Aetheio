import { ALL_MODELS } from '../config/models';

const NON_NUMERIC_RE = /[^0-9.]/g;


function parsePricing(pricingStr: string): { input: number; output: number; cache: number } {
  if (!pricingStr || pricingStr.toLowerCase() === 'free') {
    return { input: 0, output: 0, cache: 0 };
  }

  try {
    const parts = pricingStr.split('/');
    if (parts.length >= 2) {
      const input = parseFloat(parts[0].replace(NON_NUMERIC_RE, ''));
      const output = parseFloat(parts[1].replace(NON_NUMERIC_RE, ''));
      // Optional third component = cache-read rate (per 1M tokens). Falls back
      // to the full input rate when the model doesn't declare a cache price.
      const cacheRaw = parseFloat((parts[2] || '').replace(NON_NUMERIC_RE, ''));
      const cache = isNaN(cacheRaw) ? input : cacheRaw;
      return {
        input: isNaN(input) ? 0 : input,
        output: isNaN(output) ? 0 : output,
        cache: isNaN(cache) ? 0 : cache,
      };
    }
  } catch (e) {
    console.error('Failed to parse pricing string:', pricingStr, e);
  }

  return { input: 0, output: 0, cache: 0 };
}

/**
 * Cache-aware cost estimate for a recorded request using the bundled pricing
 * table (`ALL_MODELS`). Returns undefined when the model has no bundled
 * pricing — the Usage tab shows "tokens only" for those models instead of a
 * made-up number. Use it ONLY at display time: recorded requests carry the
 * provider's own usage, never an invented cost.
 */
export function estimateCostForModel(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0
): number | undefined {
  const model = ALL_MODELS.find((m) => m.id === modelId);
  if (!model || !model.pricing) return undefined;
  const { input, output, cache } = parsePricing(model.pricing);
  const freshInput = Math.max(0, inputTokens - cachedTokens);
  const inputCost = ((freshInput * input) + (cachedTokens * cache)) / 1000000;
  const outputCost = (outputTokens * output) / 1000000;
  return Number((inputCost + outputCost).toFixed(6));
}

