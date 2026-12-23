export interface ProviderLogoPair {
  logo: string;
  logoDark?: string;
}

const mono = (slug: string): ProviderLogoPair => ({
  logo: `/models/providers/${slug}.svg`,
  logoDark: `/models/providers/${slug}-dark.svg`,
});

const color = (slug: string, ext = 'svg'): ProviderLogoPair => ({
  logo: `/models/providers/${slug}.${ext}`,
});

const TEMPLATE_LOGOS: Record<string, ProviderLogoPair> = {
  sandbase: color('sandbase'),
  xai: mono('xai'),
  mistral: color('mistral'),
  groq: mono('groq'),
  fireworks: color('fireworks'),
  cerebras: mono('cerebras'),
  together: color('together'),
  moonshot: mono('moonshot'),
  zai: color('zai'),
  qwen: color('qwen'),
  minimax: color('minimax'),
  cohere: color('cohere'),
  perplexity: color('perplexity'),
  nous: mono('nous'),
  nvidia: color('nvidia'),
  sambanova: color('sambanova'),
  deepinfra: color('deepinfra'),
  baseten: mono('baseten'),
  'github-models': mono('github-models'),
  'vercel-gateway': mono('vercel-gateway'),
  novita: color('novita'),
  huggingface: color('huggingface'),
  siliconflow: color('siliconflow'),
  fortytwo: color('fortytwo'),
  ollama: mono('ollama'),
  lmstudio: mono('lmstudio'),
  vllm: color('vllm'),
  infron: color('infron', 'png'),
  runcomputer: color('runcomputer'),
};

const MATCH_RULES: Array<[RegExp, string]> = [
  [/sandbase/i, 'sandbase'],
  [/x\.ai|xai|grok/i, 'xai'],
  [/mistral/i, 'mistral'],
  [/groq/i, 'groq'],
  [/fireworks/i, 'fireworks'],
  [/cerebras/i, 'cerebras'],
  [/together/i, 'together'],
  [/moonshot|kimi/i, 'moonshot'],
  [/api\.z\.ai|bigmodel|zhipu|\bglm\b/i, 'zai'],
  [/dashscope|qwen|alibaba/i, 'qwen'],
  [/minimax/i, 'minimax'],
  [/cohere/i, 'cohere'],
  [/perplexity/i, 'perplexity'],
  [/nousresearch|\bnous\b/i, 'nous'],
  [/nvidia/i, 'nvidia'],
  [/sambanova/i, 'sambanova'],
  [/deepinfra/i, 'deepinfra'],
  [/baseten/i, 'baseten'],
  [/models\.github\.ai|github models/i, 'github-models'],
  [/ai-gateway\.vercel\.sh|vercel/i, 'vercel-gateway'],
  [/novita/i, 'novita'],
  [/huggingface|hugging face/i, 'huggingface'],
  [/siliconflow/i, 'siliconflow'],
  [/fortytwo/i, 'fortytwo'],
  [/11434|ollama/i, 'ollama'],
  [/1234|lm ?studio/i, 'lmstudio'],
  [/8000|vllm/i, 'vllm'],
  [/infron/i, 'infron'],
  [/runcomputer|run ?computer/i, 'runcomputer'],
];

export function getTemplateLogo(templateId: string): ProviderLogoPair | null {
  return TEMPLATE_LOGOS[templateId] ?? null;
}

export function getCustomProviderLogo(record: {
  name?: string;
  baseUrl?: string;
}): ProviderLogoPair | null {
  const hay = `${record.baseUrl ?? ''} ${record.name ?? ''}`;
  for (const [re, id] of MATCH_RULES) {
    if (re.test(hay)) return TEMPLATE_LOGOS[id] ?? null;
  }
  return null;
}
