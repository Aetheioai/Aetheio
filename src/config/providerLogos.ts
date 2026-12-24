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
  openrouter: {
    logo: '/models/openrouter-light.svg',
    logoDark: '/models/openrouter-dark.svg',
  },
  openai: {
    logo: '/models/openai.webp',
    logoDark: '/models/openai-dark.webp',
  },
  deepseek: { logo: '/models/deepseek-color.webp' },
  'anthropic-proxy': { logo: '/models/claude-ai-icon.webp' },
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
  // Built-in provider endpoints, detected via the custom-provider URL scanner.
  [/openrouter\.ai/i, 'openrouter'],
  [/api\.openai\.com/i, 'openai'],
  [/api\.deepseek\.com|deepseek\.com/i, 'deepseek'],
  [/anthropic\.com|anthropic/i, 'anthropic-proxy'],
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
  // Ports are matched with a host boundary so a name like "Studio 1234" or a
  // path containing :8000 does not claim a local-server logo.
  [/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):11434\b|ollama/i, 'ollama'],
  [/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):1234\b|lm ?studio/i, 'lmstudio'],
  [/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):8000\b|vllm/i, 'vllm'],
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
  // A URL match is authoritative; a name-only match is a weaker fallback, so
  // "Groq Proxy" pointing at another host still gets the Groq logo only when
  // nothing in the URL matched.
  const url = record.baseUrl ?? '';
  for (const [re, id] of MATCH_RULES) {
    if (re.test(url)) return TEMPLATE_LOGOS[id] ?? null;
  }
  const name = record.name ?? '';
  for (const [re, id] of MATCH_RULES) {
    if (re.test(name)) return TEMPLATE_LOGOS[id] ?? null;
  }
  return null;
}
