import type { AnyProviderId } from '../../config/byokProviders';
import { deriveModelLabel } from '../../config/models';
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
  if (!display && modelId) display = deriveModelLabel(modelId);
  if (!display) return 'Model';

  if (modelId && display === modelId && modelId.includes('/')) {
    display = deriveModelLabel(modelId);
  }

  for (const re of VENDOR_PREFIX_PATTERNS) {
    if (re.test(display)) {
      const stripped = display.replace(re, '');
      // Only strip when a multi-word model name remains ("GPT-6 Luna", not "Large").
      if (stripped.trim().split(/\s+/).length >= 2) display = stripped;
      break;
    }
  }

  return display.trim() || name || modelId || 'Model';
}
