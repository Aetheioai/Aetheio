import type { AnyProviderId } from '../../config/byokProviders';
import { deriveModelLabel, modelVariantSuffix } from '../../config/models';
import { cleanModelName } from './modelSearch';

export interface SavedModel {
  provider: AnyProviderId;
  modelId: string;
  name: string;
  isCustom?: boolean;
}

/**
 * Vendor names that are safe to drop from the front of a model name because
 * the family stands on its own ("OpenAI GPT-6" → "GPT-6", "Google Gemini" →
 * "Gemini"). Companies whose name IS the family — Mistral, DeepSeek, Qwen —
 * are deliberately absent: "Mistral Large" must not become "Large".
 */
const VENDOR_PREFIXES = [
  'OpenAI', 'Anthropic', 'Google', 'Meta', 'xAI', 'x-AI', 'Cohere', 'Microsoft',
  'Amazon', 'NVIDIA', 'Alibaba', 'Moonshot AI', 'Moonshot', 'Zhipu', 'Z.AI',
  'MiniMax', 'ByteDance', 'Baidu', 'Tencent', 'Perplexity', 'AI21', 'Databricks',
  'IBM', 'Salesforce', 'Upstage', 'Nous Research', 'Nex AGI',
];

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const VENDOR_PREFIX_PATTERNS = VENDOR_PREFIXES.map(
  (prefix) => new RegExp(`^${escapeRegExp(prefix)}\\s*[:\\-–—/]?\\s+`, 'i')
);

export function modelDisplayName(name: string, modelId?: string): string {
  let display = cleanModelName(name || '').trim();
  // `deriveModelLabel` already renders the variant suffix, so the canonical
  // append below only applies to a name that came from the catalog.
  let derivedFromId = false;
  if (!display && modelId) {
    display = deriveModelLabel(modelId);
    derivedFromId = true;
  }
  if (!display) return 'Model';

  if (modelId && display === modelId && modelId.includes('/')) {
    display = deriveModelLabel(modelId);
    derivedFromId = true;
  }

  const rawSuffix = modelVariantSuffix(modelId);

  if (!derivedFromId && rawSuffix) {
    // Drop a variant already baked into the catalog name ("... (free)") so it
    // is re-rendered once in canonical form below.
    const suffixWords = rawSuffix.replace(/[()]/g, ' ').trim().split(/\s+/);
    const trailing = new RegExp(
      `\\s*(?:\\(${suffixWords.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\)\\s*\\(?')}\\))\\s*$`,
      'i'
    );
    display = display.replace(trailing, '').trim();
  }

  for (const re of VENDOR_PREFIX_PATTERNS) {
    if (re.test(display)) {
      const stripped = display.replace(re, '').trim();
      // Only strip when a multi-word model name remains ("GPT-6 Luna", not "Large").
      if (stripped.split(/\s+/).length >= 2) {
        display = stripped;
        break;
      }
      // Rejected strip: keep looking at the remaining prefixes.
    }
  }

  const base = display.trim() || name || modelId || 'Model';
  return !derivedFromId && rawSuffix ? `${base} ${rawSuffix}` : base;
}
