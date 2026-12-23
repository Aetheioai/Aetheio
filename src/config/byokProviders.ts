import { fetchWithRetry } from '../services/byokFetch';
import { getCustomProviderLogo } from './providerLogos';

export type ByokProviderId = 'openrouter' | 'gemini' | 'openai' | 'anthropic' | 'deepseek';

export type CustomProviderId = `custom:${string}`;

export type AnyProviderId = ByokProviderId | CustomProviderId;

export function isCustomProviderId(value: unknown): value is CustomProviderId {
  return typeof value === 'string' && /^custom:[a-z0-9][a-z0-9-]*$/.test(value);
}

export type ByokSchema = 'openai' | 'anthropic';

export type CustomAuthStyle = 'bearer' | 'anthropic' | 'none';

export interface ByokKeyInfo {
  label?: string;
  limit?: number | null;
  usage?: number;
  limit_remaining?: number | null;
  is_free_tier?: boolean;
  [k: string]: any;
}

export interface ByokValidationResult {
  ok: boolean;
  error?: string;
  info?: ByokKeyInfo | null;
  status?: number;
  /* Reused by callers to seed the catalog cache without issuing a second GET /models. */
  catalogPayload?: unknown;
}

export interface ByokProviderDef {
  id: ByokProviderId;
  label: string;
  shortLabel: string;
  logo: string;
  logoDark?: string;
  schema: ByokSchema;
  chatEndpoint: string;
  chatHeaders: (apiKey: string) => Record<string, string>;
  keyPlaceholder: string;
  getKeyUrl: string;
  validate: (apiKey: string) => Promise<ByokValidationResult>;
  custom?: boolean;
  authStyle?: CustomAuthStyle;
}

interface KeyErrorKind {
  kind: 'auth' | 'network' | 'other';
  message: string;
}

export function classifyKeyError(message: string | null | undefined, status?: number): KeyErrorKind {
  if (typeof status === 'number' && (status === 401 || status === 403)) {
    return { kind: 'auth', message: message || 'Authentication failed' };
  }
  const text = (message || '').toLowerCase();
  if (
    text.includes('authentication failed') ||
    text.includes('invalid api key') ||
    text.includes('api key') && (text.includes('invalid') || text.includes('incorrect') || text.includes('unauthorized')) ||
    text.includes('401') ||
    text.includes('403')
  ) {
    return { kind: 'auth', message: message || 'Authentication failed' };
  }
  if (
    text.includes('timed out') ||
    text.includes('timeout') ||
    text.includes('network') ||
    text.includes('fetch') ||
    text.includes('dns') ||
    text.includes('unreachable') ||
    text.includes('connection') ||
    text.includes('offline') ||
    text.includes('status 5')
  ) {
    return { kind: 'network', message: message || 'Network error' };
  }
  return { kind: 'other', message: message || 'Validation failed' };
}

const KEY_PREFIXES: Partial<Record<ByokProviderId, string[]>> = {
  openrouter: ['sk-or-'],
  // Generic 'sk-' is excluded because it is ambiguous across OpenAI, DeepSeek, and proxies.
  openai: ['sk-proj-', 'sk-svcacct-'],
  anthropic: ['sk-ant-'],
  gemini: ['AIza'],
};

const DISTINCTIVE_PREFIXES: Array<[ByokProviderId, string, string]> = [
  ['openrouter', 'sk-or-', 'OpenRouter'],
  ['anthropic', 'sk-ant-', 'Anthropic'],
  ['openai', 'sk-proj-', 'OpenAI'],
  ['openai', 'sk-svcacct-', 'OpenAI'],
  ['gemini', 'AIza', 'Google Gemini'],
];

interface KeyPrefixCheck {
  level: 'ok' | 'mismatch' | 'unknown';
  message?: string;
}

export function checkKeyPrefix(provider: ByokProviderId, key: string): KeyPrefixCheck {
  const trimmed = (key || '').trim();
  if (!trimmed) return { level: 'unknown' };

  for (const [pid, prefix, label] of DISTINCTIVE_PREFIXES) {
    if (pid !== provider && trimmed.startsWith(prefix)) {
      return { level: 'mismatch', message: `This looks like a ${label} key, not a ${BYOK_PROVIDERS[provider].label} key.` };
    }
  }

  const own = KEY_PREFIXES[provider] || [];
  if (own.some((p) => trimmed.startsWith(p))) return { level: 'ok' };

  return { level: 'unknown' };
}

const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

export const ANTHROPIC_API_HEADERS = {
  'anthropic-version': '2023-06-01',
  // Required for direct browser -> Anthropic calls (CORS allowlist opt-in).
  'anthropic-dangerous-direct-browser-access': 'true',
} as const;

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json();
    return (
      body?.error?.message ||
      (typeof body?.error === 'string' ? body.error : undefined) ||
      body?.message ||
      `${fallback} (Status ${res.status})`
    );
  } catch {
    return `${fallback} (Status ${res.status})`;
  }
}

function probeKey(
  url: string,
  headers: (apiKey: string) => Record<string, string>,
  listKey: string,
  label: string,
): (apiKey: string) => Promise<ByokValidationResult> {
  return async (apiKey) => {
    try {
      const res = await fetchWithRetry(url, { method: 'GET', headers: headers(apiKey) });
      if (!res.ok) {
        return { ok: false, error: await readErrorMessage(res, 'Authentication failed'), status: res.status };
      }
      const data = await res.json();
      const list = data?.[listKey];
      return {
        ok: true,
        info: { label, modelCount: Array.isArray(list) ? list.length : undefined },
        ...(data && typeof data === 'object' ? { catalogPayload: data } : {}),
      };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Network error while validating key' };
    }
  };
}

const bearerKey = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}` });

export const BYOK_PROVIDERS: Record<ByokProviderId, ByokProviderDef> = {
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    shortLabel: 'OpenRouter',
    logo: '/models/openrouter-light.svg',
    logoDark: '/models/openrouter-dark.svg',
    schema: 'openai',
    chatEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
    chatHeaders: (apiKey) => ({
      ...JSON_HEADERS,
      Authorization: `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://aetheio.com',
      'X-Title': 'Aetheio AI',
    }),
    keyPlaceholder: 'sk-or-v1-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://openrouter.ai/keys',
    // Uses /auth/key because a valid key with zero credit fails /models identically to an invalid key.
    validate: async (apiKey) => {
      try {
        const res = await fetchWithRetry('https://openrouter.ai/api/v1/auth/key', {
          method: 'GET',
          headers: bearerKey(apiKey),
        });
        if (!res.ok) {
          return { ok: false, error: await readErrorMessage(res, 'Authentication failed'), status: res.status };
        }
        const data = await res.json();
        const info = data?.data || {};
        return {
          ok: true,
          info: {
            label: info.label,
            limit: info.limit,
            usage: info.usage,
            limit_remaining: info.limit_remaining,
            is_free_tier: info.is_free_tier,
          },
        };
      } catch (err: any) {
        return { ok: false, error: err?.message || 'Network error while validating key' };
      }
    },
  },

  openai: {
    id: 'openai',
    label: 'OpenAI',
    shortLabel: 'OpenAI',
    logo: '/models/openai.webp',
    logoDark: '/models/openai-dark.webp',
    schema: 'openai',
    chatEndpoint: 'https://api.openai.com/v1/chat/completions',
    chatHeaders: (apiKey) => ({
      ...JSON_HEADERS,
      Authorization: `Bearer ${apiKey}`,
    }),
    keyPlaceholder: 'sk-proj-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://platform.openai.com/api-keys',
    validate: probeKey('https://api.openai.com/v1/models', bearerKey, 'data', 'OpenAI API'),
  },

  anthropic: {
    id: 'anthropic',
    label: 'Anthropic Claude',
    shortLabel: 'Claude',
    logo: '/models/claude-ai-icon.webp',
    schema: 'anthropic',
    chatEndpoint: 'https://api.anthropic.com/v1/messages',
    chatHeaders: (apiKey) => ({
      ...JSON_HEADERS,
      'x-api-key': apiKey,
      ...ANTHROPIC_API_HEADERS,
    }),
    keyPlaceholder: 'sk-ant-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://console.anthropic.com/settings/keys',
    validate: probeKey(
      'https://api.anthropic.com/v1/models',
      (apiKey) => ({ 'x-api-key': apiKey, ...ANTHROPIC_API_HEADERS }),
      'data',
      'Anthropic Console',
    ),
  },

  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    shortLabel: 'DeepSeek',
    logo: '/models/deepseek-color.webp',
    schema: 'openai',
    chatEndpoint: 'https://api.deepseek.com/v1/chat/completions',
    chatHeaders: (apiKey) => ({
      ...JSON_HEADERS,
      Authorization: `Bearer ${apiKey}`,
    }),
    keyPlaceholder: 'sk-xxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://platform.deepseek.com/api_keys',
    validate: probeKey('https://api.deepseek.com/v1/models', bearerKey, 'data', 'DeepSeek Platform'),
  },

  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    shortLabel: 'Gemini',
    logo: '/models/gemini-color.webp',
    schema: 'openai',
    chatEndpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    chatHeaders: (apiKey) => ({
      ...JSON_HEADERS,
      Authorization: `Bearer ${apiKey}`,
    }),
    keyPlaceholder: 'AIzaxxxxxxxxxxxxxxxx',
    getKeyUrl: 'https://aistudio.google.com/app/apikey',
    validate: probeKey(
      'https://generativelanguage.googleapis.com/v1beta/models',
      (apiKey) => ({ 'x-goog-api-key': apiKey }),
      'models',
      'Google AI Studio',
    ),
  },
};

export const BYOK_PROVIDER_IDS: ByokProviderId[] = ['openrouter', 'gemini', 'openai', 'anthropic', 'deepseek'];

export const BYOK_DEFAULT_MODELS: Record<ByokProviderId, string> = {
  openrouter: 'inclusionai/ling-3.0-flash-sante:free',
  gemini: 'gemini-3.5-flash-lite',
  openai: '',
  anthropic: '',
  deepseek: '',
};

export function isByokProviderId(value: any): value is ByokProviderId {
  return typeof value === 'string' && BYOK_PROVIDER_IDS.includes(value as ByokProviderId);
}

export function normalizeCustomBaseUrl(raw: string): string {
  let url = (raw || '').trim().replace(/\/+$/, '');
  url = url.replace(/\/chat\/completions$/i, '');
  url = url.replace(/\/v1\/messages$/i, '');
  return url;
}

export function isValidCustomBaseUrl(raw: string): boolean {
  try {
    const u = new URL(normalizeCustomBaseUrl(raw));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function hasVersionSegment(baseUrl: string): boolean {
  return /\/v\d+$/i.test(baseUrl);
}

/* Avoid double /v1/v1 when the user's base URL already ends with a version segment. */
function customChatEndpoint(baseUrl: string, schema: ByokSchema): string {
  const base = normalizeCustomBaseUrl(baseUrl);
  if (schema === 'anthropic') {
    return hasVersionSegment(base) ? `${base}/messages` : `${base}/v1/messages`;
  }
  return `${base}/chat/completions`;
}

export function customModelsEndpoint(baseUrl: string, schema: ByokSchema): string {
  const base = normalizeCustomBaseUrl(baseUrl);
  if (schema === 'anthropic') {
    return hasVersionSegment(base) ? `${base}/models` : `${base}/v1/models`;
  }
  return `${base}/models`;
}

function customChatHeaders(
  apiKey: string,
  authStyle: CustomAuthStyle = 'bearer'
): Record<string, string> {
  const headers: Record<string, string> = { ...JSON_HEADERS };
  const key = (apiKey || '').trim();
  if (authStyle === 'anthropic') {
    if (key) headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
  } else if (authStyle === 'bearer' && key) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

export function slugifyCustomProviderName(name: string): string {
  const slug = (name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'provider';
}

export interface CustomProviderRecord {
  id: CustomProviderId;
  name: string;
  baseUrl: string;
  schema: ByokSchema;
  authStyle: CustomAuthStyle;
  getKeyUrl?: string;
  createdAt: number;
}

export function buildCustomProviderDef(rec: CustomProviderRecord): ByokProviderDef {
  const matchedLogo = getCustomProviderLogo(rec);
  return {
    id: rec.id as unknown as ByokProviderId,
    label: rec.name || 'Custom provider',
    shortLabel: rec.name || 'Custom',
    logo: matchedLogo?.logo ?? customProviderLogoDataUri(rec.name || '?'),
    ...(matchedLogo?.logoDark ? { logoDark: matchedLogo.logoDark } : {}),
    schema: rec.schema,
    chatEndpoint: customChatEndpoint(rec.baseUrl, rec.schema),
    chatHeaders: (apiKey) => customChatHeaders(apiKey, rec.authStyle),
    keyPlaceholder: rec.authStyle === 'none' ? 'No API key needed' : 'sk-... (endpoint-specific)',
    getKeyUrl: rec.getKeyUrl || '',
    custom: true,
    authStyle: rec.authStyle,
    validate: async (apiKey) => {
      const label = rec.name || 'Custom provider';
      const endpoint = customChatEndpoint(rec.baseUrl, rec.schema);
      if (rec.authStyle === 'none') {
        // Probe /models to verify the local server is actually running; 404 still means the host answered.
        try {
          const res = await fetchWithRetry(customModelsEndpoint(rec.baseUrl, rec.schema), {
            method: 'GET',
            headers: customChatHeaders('', 'none'),
          });
          if (res.status === 401 || res.status === 403) {
            return {
              ok: false,
              error: `${label} requires an API key — this endpoint answered ${res.status}.`,
              status: res.status,
            };
          }
          if (res.status >= 500) {
            return {
              ok: false,
              error: await readErrorMessage(res, `${label} is not responding`),
              status: res.status,
            };
          }
          const catalogPayload = res.ok ? await res.json().catch(() => null) : null;
          return {
            ok: true,
            info: { label, endpoint, noKeyRequired: true },
            ...(catalogPayload && typeof catalogPayload === 'object' ? { catalogPayload } : {}),
          };
        } catch (err: any) {
          return { ok: false, error: err?.message || `Could not reach ${label}` };
        }
      }
      if (!apiKey || !apiKey.trim()) {
        return { ok: false, error: `Please provide a ${label} API key` };
      }
      try {
        const authHeaders = customChatHeaders(apiKey, rec.authStyle);
        const modelsRes = await fetchWithRetry(customModelsEndpoint(rec.baseUrl, rec.schema), {
          method: 'GET',
          headers: authHeaders,
        });
        if (modelsRes.status === 401 || modelsRes.status === 403) {
          return { ok: false, error: await readErrorMessage(modelsRes, 'Authentication failed'), status: modelsRes.status };
        }
        if (modelsRes.ok) {
          const catalogPayload = await modelsRes.json().catch(() => null);
          return {
            ok: true,
            info: { label, endpoint },
            ...(catalogPayload && typeof catalogPayload === 'object' ? { catalogPayload } : {}),
          };
        }
        if (modelsRes.status >= 500) {
          return {
            ok: false,
            error: await readErrorMessage(modelsRes, `${label} is temporarily unavailable`),
            status: modelsRes.status,
          };
        }

        // Endpoint lacks /models (404/405) or returned a client error: probe chat endpoint directly.
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          ...authHeaders,
        };
        let res = await fetchWithRetry(endpoint, {
          method: 'POST',
          headers,
          body: '{}',
        });
        if (res.status === 405) {
          res = await fetchWithRetry(endpoint, {
            method: 'GET',
            headers: authHeaders,
          });
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, error: await readErrorMessage(res, 'Authentication failed'), status: res.status };
        }
        if (res.status === 404) {
          return {
            ok: false,
            error: `Endpoint not found — check the base URL (${endpoint})`,
            status: 404,
          };
        }
        if (res.status >= 500) {
          return {
            ok: false,
            error: await readErrorMessage(res, `${label} is temporarily unavailable`),
            status: res.status,
          };
        }
        return { ok: true, info: { label, endpoint } };
      } catch (err: any) {
        return { ok: false, error: err?.message || 'Network error while validating key' };
      }
    },
  };
}

function customProviderLogoDataUri(name: string): string {
  const initial = (name || '?').trim().charAt(0).toUpperCase() || '?';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">` +
    `<rect x="0" y="0" width="40" height="40" rx="9" fill="#52525b"/>` +
    `<text x="20" y="20" text-anchor="middle" dominant-baseline="central" ` +
    `font-family="system-ui,sans-serif" font-size="19" font-weight="700" fill="#fafafa">${initial}</text>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
