import type { ByokSchema, CustomAuthStyle } from './byokProviders';

export interface CustomProviderTemplate {
  id: string;
  label: string;
  name: string;
  baseUrl: string;
  schema: ByokSchema;
  authStyle: CustomAuthStyle;
  keyPlaceholder: string;
  getKeyUrl?: string;
  hint?: string;
  description: string;
}

export const CUSTOM_PROVIDER_TEMPLATES: CustomProviderTemplate[] = [
  {
    id: 'sandbase',
    label: 'SandBase',
    name: 'SandBase',
    baseUrl: 'https://api.sandbase.ai/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://www.sandbase.ai/console',
    description: 'Unified OpenAI-compatible gateway for frontier models',
  },
  {
    id: 'xai',
    label: 'xAI (Grok)',
    name: 'xAI (Grok)',
    baseUrl: 'https://api.x.ai/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'xai-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://console.x.ai',
    description: 'Grok models via the OpenAI-compatible API',
  },
  {
    id: 'mistral',
    label: 'Mistral AI',
    name: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://console.mistral.ai/api-keys',
    description: 'Mistral Large, Small & Codestral endpoints',
  },
  {
    id: 'groq',
    label: 'Groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'gsk_xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://console.groq.com/keys',
    description: 'Ultra-fast LPU inference',
  },
  {
    id: 'fireworks',
    label: 'Fireworks AI',
    name: 'Fireworks AI',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'fw_xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://fireworks.ai/account/api-keys',
    description: 'Fast, reliable tool-calling and open-weight models',
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    name: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'csk-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://cloud.cerebras.ai',
    description: 'Wafer-scale ultra-fast inference',
  },
  {
    id: 'together',
    label: 'Together AI',
    name: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://api.together.ai/settings/api-keys',
    description: 'Open-weight models hosted on Together',
  },
  {
    id: 'moonshot',
    label: 'Moonshot AI (Kimi)',
    name: 'Moonshot AI (Kimi)',
    baseUrl: 'https://api.moonshot.ai/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://platform.moonshot.ai/console/api-keys',
    description: 'Kimi long-context and coding models',
  },
  {
    id: 'zai',
    label: 'Zhipu AI (GLM)',
    name: 'Zhipu AI (GLM)',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://z.ai/manage-apikey/apikey-list',
    description: 'GLM models via z.ai',
  },
  {
    id: 'qwen',
    label: 'Alibaba Qwen',
    name: 'Alibaba Qwen (DashScope)',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://bailian.console.alibabacloud.com',
    description: 'Official Qwen & Qwen-Coder API',
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    name: 'MiniMax',
    baseUrl: 'https://api.minimax.io/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'eyJxxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://platform.minimax.io',
    description: 'Long-context MiniMax models',
  },
  {
    id: 'cohere',
    label: 'Cohere',
    name: 'Cohere',
    baseUrl: 'https://api.cohere.ai/compatibility/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://dashboard.cohere.com/api-keys',
    description: 'Command models via Cohere compatibility API',
  },
  {
    id: 'perplexity',
    label: 'Perplexity',
    name: 'Perplexity',
    baseUrl: 'https://api.perplexity.ai',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'pplx-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://www.perplexity.ai/settings/api',
    description: 'Sonar models with built-in web grounding',
  },
  {
    id: 'nous',
    label: 'Nous Research',
    name: 'Nous Research',
    baseUrl: 'https://inference-api.nousresearch.com/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://portal.nousresearch.com',
    description: 'Hermes models via Nous Portal',
  },
  {
    id: 'nvidia',
    label: 'NVIDIA NIM',
    name: 'NVIDIA NIM',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'nvapi-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://build.nvidia.com',
    description: 'Hosted frontier & open-weight models on NVIDIA NIM',
  },
  {
    id: 'sambanova',
    label: 'SambaNova',
    name: 'SambaNova',
    baseUrl: 'https://api.sambanova.ai/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://cloud.sambanova.ai/apis',
    description: 'Fast hosted Llama, Qwen & DeepSeek inference',
  },
  {
    id: 'deepinfra',
    label: 'DeepInfra',
    name: 'DeepInfra',
    baseUrl: 'https://api.deepinfra.com/v1/openai',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://deepinfra.com/dash/api_keys',
    description: 'Low-cost open-weight model inference',
  },
  {
    id: 'baseten',
    label: 'Baseten',
    name: 'Baseten',
    baseUrl: 'https://inference.baseten.co/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://app.baseten.co/settings/api_keys',
    description: 'High-throughput model inference endpoints',
  },
  {
    id: 'github-models',
    label: 'GitHub Models',
    name: 'GitHub Models',
    baseUrl: 'https://models.github.ai/inference',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'github_pat_xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://github.com/settings/tokens',
    description: 'Models hosted on GitHub with a GitHub PAT',
  },
  {
    id: 'vercel-gateway',
    label: 'Vercel AI Gateway',
    name: 'Vercel AI Gateway',
    baseUrl: 'https://ai-gateway.vercel.sh/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'vck_xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://vercel.com/dashboard',
    description: 'Unified multi-provider gateway via Vercel',
  },
  {
    id: 'novita',
    label: 'Novita AI',
    name: 'Novita AI',
    baseUrl: 'https://api.novita.ai/v3/openai',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'sk_xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://novita.ai/settings/key-management',
    description: '200+ open-weight models via Novita AI',
  },
  {
    id: 'huggingface',
    label: 'Hugging Face',
    name: 'Hugging Face Inference',
    baseUrl: 'https://router.huggingface.co/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'hf_xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://huggingface.co/settings/tokens',
    description: 'Unified router across Hugging Face inference providers',
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    name: 'SiliconFlow',
    baseUrl: 'https://api.siliconflow.com/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://cloud.siliconflow.com/account/ak',
    description: 'Hosted DeepSeek, Qwen & GLM models',
  },
  {
    id: 'fortytwo',
    label: 'Fortytwo',
    name: 'Fortytwo',
    baseUrl: 'https://api.fortytwo.network/v1',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'sk-ft-v1-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://platform.fortytwo.network',
    description: 'Open-weight inference with zero data retention by default',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    name: 'Ollama (Local)',
    baseUrl: 'http://localhost:11434/v1',
    schema: 'openai',
    authStyle: 'none',
    keyPlaceholder: '',
    hint: 'Runs on this machine — no API key needed. Start Ollama with OLLAMA_ORIGINS=* so the browser may call it.',
    description: 'Local models via the OpenAI-compatible endpoint',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    name: 'LM Studio (Local)',
    baseUrl: 'http://localhost:1234/v1',
    schema: 'openai',
    authStyle: 'none',
    keyPlaceholder: '',
    hint: 'Runs on this machine — no API key needed. Enable "Serve on Local Network" in LM Studio and allow browser origins.',
    description: 'Local OpenAI-compatible server',
  },
  {
    id: 'vllm',
    label: 'vLLM',
    name: 'vLLM (Local)',
    baseUrl: 'http://localhost:8000/v1',
    schema: 'openai',
    authStyle: 'none',
    keyPlaceholder: '',
    hint: 'Runs on this machine — no API key needed by default.',
    description: 'Local vLLM OpenAI-compatible server',
  },
  {
    id: 'custom',
    label: 'Custom',
    name: '',
    baseUrl: '',
    schema: 'openai',
    authStyle: 'bearer',
    keyPlaceholder: 'sk-...',
    description: 'Any OpenAI-compatible or Anthropic-schema endpoint',
  },
];

export interface DetectedProvider {
  name: string;
  schema: ByokSchema;
  authStyle: CustomAuthStyle;
  getKeyUrl: string;
  keyPlaceholder: string;
  hint: string;
  templateId: string;
}

function inspectUrl(raw: string): { host: string; full: string } | null {
  const full = (raw || '').trim();
  if (!full) return null;
  try {
    const u = new URL(full.startsWith('http') ? full : `https://${full}`);
    return { host: u.hostname.toLowerCase(), full: u.href };
  } catch {
    return null;
  }
}

const URL_SIGNATURES: Array<{
  templateId: string;
  match: RegExp;
  detect: Omit<DetectedProvider, 'templateId'> & { templateId?: string };
}> = [
  {
    templateId: 'ollama',
    match: /localhost:11434|127\.0\.0\.1:11434|0\.0\.0\.0:11434/,
    detect: {
      name: 'Ollama (Local)',
      schema: 'openai',
      authStyle: 'none',
      getKeyUrl: '',
      keyPlaceholder: '',
      hint: 'Ollama detected. Start it with OLLAMA_ORIGINS=* so the browser may call it.',
    },
  },
  {
    templateId: 'lmstudio',
    match: /localhost:1234|127\.0\.0\.1:1234|0\.0\.0\.0:1234/,
    detect: {
      name: 'LM Studio (Local)',
      schema: 'openai',
      authStyle: 'none',
      getKeyUrl: '',
      keyPlaceholder: '',
      hint: 'LM Studio detected. Enable "Serve on Local Network" and allow browser origins.',
    },
  },
  {
    templateId: 'groq',
    match: /groq\.com/i,
    detect: {
      name: 'Groq',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://console.groq.com/keys',
      keyPlaceholder: 'gsk_xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'mistral',
    match: /mistral\.ai/i,
    detect: {
      name: 'Mistral AI',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://console.mistral.ai/api-keys',
      keyPlaceholder: 'xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'xai',
    match: /x\.ai|xai\.com/i,
    detect: {
      name: 'xAI (Grok)',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://console.x.ai',
      keyPlaceholder: 'xai-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'together',
    match: /together\.xyz|together\.ai/i,
    detect: {
      name: 'Together AI',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://api.together.ai/settings/api-keys',
      keyPlaceholder: 'xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'fireworks',
    match: /fireworks\.ai/i,
    detect: {
      name: 'Fireworks AI',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://fireworks.ai/account/api-keys',
      keyPlaceholder: 'fw_xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'cerebras',
    match: /cerebras\.ai/i,
    detect: {
      name: 'Cerebras',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://cloud.cerebras.ai',
      keyPlaceholder: 'csk-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'moonshot',
    match: /moonshot\.ai|moonshot\.cn/i,
    detect: {
      name: 'Moonshot AI (Kimi)',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://platform.moonshot.ai/console/api-keys',
      keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'zai',
    match: /api\.z\.ai|bigmodel\.cn/i,
    detect: {
      name: 'Zhipu AI (GLM)',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://z.ai/manage-apikey/apikey-list',
      keyPlaceholder: 'xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'qwen',
    match: /dashscope/i,
    detect: {
      name: 'Alibaba Qwen (DashScope)',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://bailian.console.alibabacloud.com',
      keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'minimax',
    match: /minimax\.io|minimaxi\.com/i,
    detect: {
      name: 'MiniMax',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://platform.minimax.io',
      keyPlaceholder: 'eyJxxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'cohere',
    match: /cohere\.ai|cohere\.com/i,
    detect: {
      name: 'Cohere',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://dashboard.cohere.com/api-keys',
      keyPlaceholder: 'xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'perplexity',
    match: /perplexity\.ai/i,
    detect: {
      name: 'Perplexity',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://www.perplexity.ai/settings/api',
      keyPlaceholder: 'pplx-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'sandbase',
    match: /sandbase\.ai/i,
    detect: {
      name: 'SandBase',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://www.sandbase.ai/console',
      keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'nous',
    match: /nousresearch\.com/i,
    detect: {
      name: 'Nous Research',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://portal.nousresearch.com',
      keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'nvidia',
    match: /integrate\.api\.nvidia\.com/i,
    detect: {
      name: 'NVIDIA NIM',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://build.nvidia.com',
      keyPlaceholder: 'nvapi-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'sambanova',
    match: /sambanova\.ai/i,
    detect: {
      name: 'SambaNova',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://cloud.sambanova.ai/apis',
      keyPlaceholder: 'xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'deepinfra',
    match: /deepinfra\.com/i,
    detect: {
      name: 'DeepInfra',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://deepinfra.com/dash/api_keys',
      keyPlaceholder: 'xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'baseten',
    match: /baseten\.co/i,
    detect: {
      name: 'Baseten',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://app.baseten.co/settings/api_keys',
      keyPlaceholder: 'xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'github-models',
    match: /models\.github\.ai/i,
    detect: {
      name: 'GitHub Models',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://github.com/settings/tokens',
      keyPlaceholder: 'github_pat_xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'vercel-gateway',
    match: /ai-gateway\.vercel\.sh/i,
    detect: {
      name: 'Vercel AI Gateway',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://vercel.com/dashboard',
      keyPlaceholder: 'vck_xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'novita',
    match: /novita\.ai/i,
    detect: {
      name: 'Novita AI',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://novita.ai/settings/key-management',
      keyPlaceholder: 'sk_xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'huggingface',
    match: /router\.huggingface\.co/i,
    detect: {
      name: 'Hugging Face Inference',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://huggingface.co/settings/tokens',
      keyPlaceholder: 'hf_xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'siliconflow',
    match: /siliconflow\.com|siliconflow\.cn/i,
    detect: {
      name: 'SiliconFlow',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://cloud.siliconflow.com/account/ak',
      keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'fortytwo',
    match: /fortytwo\.network/i,
    detect: {
      name: 'Fortytwo',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://platform.fortytwo.network',
      keyPlaceholder: 'sk-ft-v1-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'vllm',
    match: /localhost:8000|127\.0\.0\.1:8000|0\.0\.0\.0:8000/,
    detect: {
      name: 'vLLM (Local)',
      schema: 'openai',
      authStyle: 'none',
      getKeyUrl: '',
      keyPlaceholder: '',
      hint: 'Local vLLM endpoint detected — no API key needed by default.',
    },
  },
  {
    templateId: 'openrouter',
    match: /openrouter\.ai/i,
    detect: {
      name: 'OpenRouter',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://openrouter.ai/keys',
      keyPlaceholder: 'sk-or-v1-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'deepseek',
    match: /deepseek\.com/i,
    detect: {
      name: 'DeepSeek',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://platform.deepseek.com/api_keys',
      keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'anthropic-proxy',
    match: /anthropic/i,
    detect: {
      name: 'Anthropic-compatible endpoint',
      schema: 'anthropic',
      authStyle: 'anthropic',
      getKeyUrl: 'https://console.anthropic.com/settings/keys',
      keyPlaceholder: 'sk-ant-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
  {
    templateId: 'openai',
    match: /api\.openai\.com/i,
    detect: {
      name: 'OpenAI',
      schema: 'openai',
      authStyle: 'bearer',
      getKeyUrl: 'https://platform.openai.com/api-keys',
      keyPlaceholder: 'sk-proj-xxxxxxxxxxxxxxxx',
      hint: '',
    },
  },
];

const GENERIC_FALLBACK: DetectedProvider = {
  name: '',
  schema: 'openai',
  authStyle: 'bearer',
  getKeyUrl: '',
  keyPlaceholder: 'sk-...',
  hint: 'OpenAI-compatible endpoint — works with most providers and proxies.',
  templateId: '',
};

const ANTHROPIC_PATH_RE = /\/v1\/messages/i;
const LOCALHOST_HOST_RE = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/;

export function detectProviderFromUrl(raw: string): DetectedProvider {
  const parsed = inspectUrl(raw);
  if (!parsed) return GENERIC_FALLBACK;

  const isAnthropicPath = ANTHROPIC_PATH_RE.test(parsed.full);

  for (const sig of URL_SIGNATURES) {
    if (!sig.match.test(parsed.full)) continue;
    // Explicit /v1/messages path on an unknown host wins over a keyword hit.
    if (sig.templateId === 'anthropic-proxy' && !isAnthropicPath && !/anthropic/i.test(parsed.host)) {
      continue;
    }
    return { ...sig.detect, templateId: sig.templateId };
  }

  if (isAnthropicPath) {
    return {
      name: '',
      schema: 'anthropic',
      authStyle: 'anthropic',
      getKeyUrl: '',
      keyPlaceholder: 'sk-ant-...',
      hint: 'Anthropic Messages API endpoint detected (/v1/messages).',
      templateId: '',
    };
  }

  if (LOCALHOST_HOST_RE.test(parsed.host)) {
    return {
      name: '',
      schema: 'openai',
      authStyle: 'none',
      getKeyUrl: '',
      keyPlaceholder: '',
      hint: 'Local endpoint detected — no API key needed.',
      templateId: '',
    };
  }

  return GENERIC_FALLBACK;
}
