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
  { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning', provider: 'NVIDIA', pricing: '$0.10 / $0.20 / $0.002' },
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra 550B', provider: 'NVIDIA', pricing: '$0.20 / $0.60 / $0.005' },
  { id: 'dots-studio/dots-3-note-preview:free', label: 'Dots 3 Note Preview', provider: 'Dots Studio', pricing: '$0.10 / $0.20 / $0.002' },
];

export const DEFAULT_MODEL = 'inclusionai/ling-3.0-flash-sante:free';

export function deriveModelLabel(modelId: string): string {
  if (!modelId) return 'Aetheio';
  if (modelId === DEFAULT_MODEL) return 'Aetheio';
  const parts = modelId.split('/');
  const base = parts.length > 1 ? parts[1] : parts[0];
  return base
    .replace(/[-_]/g, ' ')
    .replace(/:([a-z0-9-]+)$/i, ' ($1)')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}