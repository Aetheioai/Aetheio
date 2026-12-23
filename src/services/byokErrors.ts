interface ByokChatErrorInfo {
  kind:
    | 'auth'
    | 'quota'
    | 'rate_limit'
    | 'model'
    | 'context'
    | 'network'
    | 'server'
    | 'censored'
    | 'unknown';
  message: string;
  raw: string;
  status?: number;
}

const STRUCTURED_RE = /^(.+?) error! (?:status: (\d+), )?message: ([\s\S]*)$/;
const RUST_HTTP_STATUS_RE = /\(([45]\d{2})\)/;
const DAILY_LIMIT_RE = /daily|per.day|today/;

function parseByokStructuredError(err: unknown): { label: string; status?: number; message: string } | null {
  if (!(err instanceof Error)) return null;
  const m = STRUCTURED_RE.exec(err.message);
  if (!m) return null;
  const status = m[2] ? parseInt(m[2], 10) : undefined;
  return { label: m[1], status, message: (m[3] || '').trim() };
}

const NETWORK_TERMS = [
  'timed out',
  'timeout',
  'failed to fetch',
  'networkerror',
  'network error',
  'went quiet',
  'load failed',
  'connection closed',
  'err_connection',
  'connection reset',
  'connection refused',
  'connection error',
  'terminated',
  'socket',
  'other side closed',
];

const CONTEXT_TERMS = [
  'context length',
  'context_length_exceeded',
  'maximum context',
  'context window',
  'too many tokens',
  'token limit',
  'input length and `max_tokens`',
  'reduce the length',
  'prompt is too long',
  'request too large',
];

const CENSOR_TERMS = [
  'content policy',
  'content_filter',
  'content filtering',
  'safety system',
  'violates our',
  'harmful or abusive',
  'flagged as',
];

const MODEL_TERMS = [
  'model not found',
  'does not exist',
  'no endpoints found',
  'not a valid model',
  'unknown model',
  'invalid model',
  'no allowed providers are available',
  'no allowed providers',
];


function classifyByokChatError(err: unknown): ByokChatErrorInfo {
  const parsed = parseByokStructuredError(err) ?? {
    label: '',
    status: (err as { status?: number } | null)?.status,
    message:
      err instanceof Error
        ? err.message
        : typeof err === 'string'
          ? err
          : String(err ?? ''),
  };
  const { label } = parsed;
  const msg = parsed.message || '';
  const rawStatus = parsed.status === 0 ? undefined : parsed.status;
  const rustStatusMatch = rawStatus === undefined ? RUST_HTTP_STATUS_RE.exec(msg) : null;
  const status = rawStatus ?? (rustStatusMatch ? parseInt(rustStatusMatch[1], 10) : undefined);
  const lower = msg.toLowerCase();
  const who = label || 'the provider';

  if (status === 408 || (status === undefined && NETWORK_TERMS.some((t) => lower.includes(t)))) {
    if (lower.includes('went quiet')) {
      return {
        kind: 'network',
        status,
        raw: msg,
        message: `${who} stopped responding mid-answer. Check your connection and try again.`,
      };
    }
    return {
      kind: 'network',
      status,
      raw: msg,
      message: status === 408
        ? `${who} timed out before responding. Try again in a moment.`
        : `Could not reach ${who}. Check your internet connection and try again.`,
    };
  }

  if (status === 401 || status === 403) {
    if (lower.includes('no api key') || lower.includes('api key not set') || lower.includes('token not provided')) {
      return {
        kind: 'auth',
        status,
        raw: msg,
        message: `${who} needs an API key. Open Settings → Providers, add your key for it, and try again.`,
      };
    }
    return {
      kind: 'auth',
      status,
      raw: msg,
      message: `${who} rejected the API key. Open Settings → Providers and re-check the key for this provider (make sure the whole key was copied).`,
    };
  }

  if (status === 402) {
    return {
      kind: 'quota',
      status,
      raw: msg,
      message: `${who} says this key is out of credits. Add credits on the provider's dashboard, or switch to a different provider/model.`,
    };
  }
  if (status === 429 || lower.includes('rate limit')) {
    const isDaily = DAILY_LIMIT_RE.test(lower);
    return {
      kind: isDaily ? 'quota' : 'rate_limit',
      status: status ?? 429,
      raw: msg,
      message: isDaily
        ? `${who} daily limit is used up. Try again later, or switch to another provider/model.`
        : `${who} is rate-limiting requests. Wait a few seconds and retry, or switch provider/model.`,
    };
  }

  if (status === 413 || CONTEXT_TERMS.some((t) => lower.includes(t))) {
    return {
      kind: 'context',
      status,
      raw: msg,
      message: `This conversation has grown past ${who}'s context window. Start a new chat, shorten the message, or pick a model with a larger context.`,
    };
  }

  if (status === 404 || MODEL_TERMS.some((t) => lower.includes(t))) {
    return {
      kind: 'model',
      status,
      raw: msg,
      message: `${who} does not recognize this model. Open the model picker and choose one from the list (or check the exact model ID).`,
    };
  }

  if (CENSOR_TERMS.some((t) => lower.includes(t))) {
    return {
      kind: 'censored',
      status,
      raw: msg,
      message: `${who} refused this request on content-policy grounds. Rephrase the message or try a different model.`,
    };
  }

  if ((status !== undefined && status >= 500) || lower.includes('bad gateway') || lower.includes('service unavailable')) {
    return {
      kind: 'server',
      status,
      raw: msg,
      message: `${who} is having a temporary problem (server error). Try again in a moment.`,
    };
  }

  if (lower.includes('insufficient') || lower.includes('credit')) {
    return {
      kind: 'quota',
      status: status ?? 402,
      raw: msg,
      message: `${who} says this key is out of credits. Add credits on the provider's dashboard, or switch to a different provider/model.`,
    };
  }

  return {
    kind: 'unknown',
    status,
    raw: msg,
    message: msg || `${who} returned an unexpected error. Try again, or switch provider/model.`,
  };
}

const STACK_TRACE_RE = /\r?\n\s+at\s+[\s\S]*/;
const INTERNAL_PATH_RE = /(?:[A-Za-z]:\\[^\s]+|\/(?:Users|home|var|tmp|src|node_modules)\/[^\s]+)/;
const INTERNAL_SDK_RE = /@earendil-works|\bpi-(?:ai|durable|agent)\b|\bindexeddb\b|\btauri\b/i;

export function sanitizeUserErrorMessage(raw: string, fallback: string): string {
  const cleaned = raw.replace(STACK_TRACE_RE, '').trim();
  if (!cleaned || cleaned.length > 500) return fallback;
  if (INTERNAL_PATH_RE.test(cleaned) || INTERNAL_SDK_RE.test(cleaned)) return fallback;
  return cleaned;
}

export function formatByokChatError(err: unknown): ByokChatErrorInfo {
  try {
    const info = classifyByokChatError(err);
    if (info.kind === 'unknown') {
      const safeFallback = 'An unexpected error occurred. Try again, or switch provider/model.';
      return {
        ...info,
        message: sanitizeUserErrorMessage(info.message, safeFallback),
      };
    }
    return info;
  } catch {
    const raw = err instanceof Error ? err.message : '';
    const safe = sanitizeUserErrorMessage(raw, 'An error occurred while getting response.');
    return { kind: 'unknown', raw: safe, message: safe };
  }
}
