import { ChatMessage } from '../types';

// Token estimators used to seed the context meter for reopened chats before
// the next agent turn reports exact provider usage.

const calculateImageTokens = (width?: number, height?: number): number => {
  if (
    !width ||
    !height ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return 1000;
  }

  let w = width;
  let h = height;

  if (w > 2048 || h > 2048) {
    const ratio = 2048 / Math.max(w, h);
    w = Math.round(w * ratio);
    h = Math.round(h * ratio);
  }

  const minSide = Math.min(w, h);
  if (minSide > 768) {
    const ratio = 768 / minSide;
    w = Math.round(w * ratio);
    h = Math.round(h * ratio);
  }

  const tilesX = Math.max(1, Math.ceil(w / 512));
  const tilesY = Math.max(1, Math.ceil(h / 512));
  return 85 + 170 * (tilesX * tilesY);
};

const calculateAudioTokens = (duration?: number): number => {
  if (duration === undefined || duration === null || !Number.isFinite(duration) || duration <= 0) {
    return 1000;
  }
  // Gemini's standard audio billing rate: 258 tokens per second
  return Math.ceil(duration * 258);
};

const INDIC_CHAR_RE = /[\u0900-\u0D7F]/g;
const CJK_CHAR_RE = /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/g;
const RTL_THAI_CHAR_RE = /[\u0600-\u06FF\u0590-\u05FF\u0E00-\u0E7F]/g;
const SURROGATE_PAIR_RE = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;
const PDF_MIME_RE = /pdf/i;
const SCAN_PLACEHOLDER_RE = /no (readable )?text layer|likely a scan/i;
const MAX_PDF_BASE64_TOKENS = 50_000;

/**
 * Approximate tokens-per-character ratios by script so non-Latin transcripts
 * are not undercounted by a flat ÷4 Latin heuristic.
 */
export function scriptAwareTokensForChars(text: string): number {
  if (!text) return 0;
  const indic = (text.match(INDIC_CHAR_RE) || []).length;
  const cjk = (text.match(CJK_CHAR_RE) || []).length;
  const rtlThai = (text.match(RTL_THAI_CHAR_RE) || []).length;
  const surrogatePairs = (text.match(SURROGATE_PAIR_RE) || []).length;
  const other = Math.max(0, text.length - indic - cjk - rtlThai - surrogatePairs * 2);
  return Math.ceil(indic / 1.5 + cjk / 1 + rtlThai / 2 + surrogatePairs * 2 + other / 4);
}

function isMediaAttachment(type?: string): boolean {
  const t = type || '';
  return t.startsWith('image/') || t.startsWith('audio/') || t.startsWith('video/');
}

const MEDIA_PART_TOKENS = 1000;

interface AttachmentLike {
  type?: string;
  width?: number;
  height?: number;
  duration?: number;
  base64?: string;
  textContent?: string;
}

/** 3 bytes per 4 base64 chars at ~4 bytes/token, floored at one media part. */
function base64MediaTokens(base64?: string, isPdf = false): number {
  if (!base64) return MEDIA_PART_TOKENS;
  const est = Math.max(MEDIA_PART_TOKENS, Math.ceil((base64.length * 0.75) / 4));
  return isPdf ? Math.min(est, MAX_PDF_BASE64_TOKENS) : est;
}

function isScanPlaceholder(type: string, textContent: string): boolean {
  return PDF_MIME_RE.test(type) && SCAN_PLACEHOLDER_RE.test(textContent);
}

function safeArgsString(args: unknown): string {
  if (args == null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args) || '';
  } catch {
    return '';
  }
}

function attachmentTokens(file: AttachmentLike): number {
  const type = (file.type || '').trim().toLowerCase();
  if (isMediaAttachment(type)) {
    if (type.startsWith('image/')) {
      return file.width && file.height
        ? calculateImageTokens(file.width, file.height)
        : MEDIA_PART_TOKENS;
    }
    if (type.startsWith('audio/') && file.duration) {
      return calculateAudioTokens(file.duration);
    }
    return base64MediaTokens(file.base64);
  }
  if (file.textContent && file.textContent.trim().length > 0 && !isScanPlaceholder(type, file.textContent)) {
    return scriptAwareTokensForChars(file.textContent);
  }
  return base64MediaTokens(file.base64, PDF_MIME_RE.test(type));
}

export const estimateMessageTokens = (message: ChatMessage): number => {
  let tokens = scriptAwareTokensForChars((message.text || '') + (message.promptSuffix || ''));

  if (message.toolCalls?.length) {
    for (const tc of message.toolCalls) {
      tokens += scriptAwareTokensForChars((tc.name || '') + safeArgsString(tc.args) + (tc.output || ''));
    }
  }

  if (message.file) {
    tokens += attachmentTokens(message.file);
  }
  if (message.additionalFiles) {
    tokens += message.additionalFiles.reduce((acc, f) => acc + attachmentTokens(f), 0);
  }

  return tokens;
};

export function estimatePayloadTokens(payload: ChatMessage[]): number {
  return payload.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
}
