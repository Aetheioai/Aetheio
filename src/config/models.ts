interface ModelOption {
  id: string;
  label: string;
  provider: string;
  pricing: string;
}

export const ALL_MODELS: ModelOption[] = [
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', provider: 'Google', pricing: '$0.075 / $0.30 / $0.01' },
  { id: 'gemma-4-26b-a4b-it', label: 'Gemma 4 26B A4B IT', provider: 'Google', pricing: '$0.10 / $0.20 / $0.002' },
  { id: 'gemma-4-31b-it', label: 'Gemma 4 31B IT', provider: 'Google', pricing: '$0.10 / $0.20 / $0.002' },
  { id: 'inclusionai/ling-3.0-flash-sante:free', label: 'Ling 3.0 Flash Sante', provider: 'InclusionAI', pricing: '$0.00 / $0.00 (Free)' },
  { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning', provider: 'NVIDIA', pricing: '$0.00 / $0.00 (Free)' },
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra 550B', provider: 'NVIDIA', pricing: '$0.00 / $0.00 (Free)' },
  { id: 'dots-studio/dots-3-note-preview:free', label: 'Dots 3 Note Preview', provider: 'Dots Studio', pricing: '$0.00 / $0.00 (Free)' },
];

export const DEFAULT_MODEL = 'inclusionai/ling-3.0-flash-sante:free';

const VARIANT_LABELS: Record<string, string> = {
  free: 'Free',
  nitro: 'Nitro',
  floor: 'Floor',
  online: 'Online',
  extended: 'Extended',
  exacto: 'Exacto',
};

/** Splits `vendor/model:variant:variant` into the bare name and its variants. */
export function splitModelVariant(modelId: string): { base: string; variants: string[] } {
  if (!modelId) return { base: '', variants: [] };
  const parts = modelId.split('/');
  const raw = parts.length > 1 ? parts[parts.length - 1] : parts[0];
  const segments = raw.split(':');
  const base = segments[0];
  const variants = segments
    .slice(1)
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  return { base, variants };
}

/** `:free` -> `(Free)`; unknown variants keep their original casing. */
export function formatModelVariant(variant: string): string {
  const lower = variant.trim().toLowerCase();
  if (!lower) return '';
  const known = VARIANT_LABELS[lower];
  if (known) return `(${known})`;
  return `(${variant.trim().replace(/^\w/, (c) => c.toUpperCase())})`;
}

export function modelVariantSuffix(modelId: string | undefined): string {
  if (!modelId) return '';
  const { variants } = splitModelVariant(modelId);
  if (variants.length === 0) return '';
  return variants.map(formatModelVariant).filter(Boolean).join(' ');
}

export function deriveModelLabel(modelId: string): string {
  if (!modelId) return 'Aetheio';
  if (modelId === DEFAULT_MODEL) {
    const suffix = modelVariantSuffix(modelId);
    return suffix ? `Aetheio ${suffix}` : 'Aetheio';
  }
  const { base, variants } = splitModelVariant(modelId);
  const label = base
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
  const suffix = variants.map(formatModelVariant).filter(Boolean).join(' ');
  return suffix ? `${label} ${suffix}` : label;
}