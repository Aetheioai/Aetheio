/**
 * Which fenced blocks are prose, not code.
 *
 * Models wrap emails, copy and one-line answers in ```text fences. Rendering
 * those as IDE-style code blocks looks broken, so the fence renderer asks this
 * module whether to show a document card instead. Pure classification: no
 * React, no DOM.
 */
import { parseFenceInfo } from './fenceInfo';
import { CODE_SIGNATURE, TEXT_BLOCK_LANGUAGES } from './repairs/fences';

const SUBJECT_RE = /^subject\s*:/im;
const GREETING_RE = /^(hi|hello|hey|dear)\b/im;
const SIGNOFF_RE = /^(best|regards|thanks|thank you|cheers|warmly|sincerely|kind regards)\b/im;
const PLACEHOLDER_RE = /\[.+?\]/;
const EXPLICIT_PROSE_LANGUAGES = new Set([
  'email', 'copy', 'copywriting', 'message', 'letter', 'subject',
]);
const WHITESPACE_SPLIT_RE = /\s+/;

function countAsciiLetters(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) count += 1;
  }
  return count;
}

export function isEmailCopyBlock(code: string): boolean {
  const trimmed = (code || '').trim();
  if (!trimmed || trimmed.length < 20 || trimmed.length > 8000) return false;
  if (CODE_SIGNATURE.test(trimmed)) return false;
  const hasSubject = SUBJECT_RE.test(trimmed);
  const hasGreeting = GREETING_RE.test(trimmed);
  const hasSignoff = SIGNOFF_RE.test(trimmed);
  if (hasSubject && (hasGreeting || hasSignoff)) return true;
  if (hasGreeting && hasSignoff && PLACEHOLDER_RE.test(trimmed)) return true;
  return false;
}

export function isProseLikeCodeBlock(code: string, language: string): boolean {
  // The fence info string may carry `title="..."` — only the language matters here.
  const lang = parseFenceInfo(language).language.toLowerCase().trim();
  if (TEXT_BLOCK_LANGUAGES.has(lang)) {
    const trimmed = (code || '').trim();
    if (!trimmed) return false;
    if (EXPLICIT_PROSE_LANGUAGES.has(lang)) {
      return !CODE_SIGNATURE.test(trimmed);
    }
    const lines = trimmed.split('\n');
    if (lines.length > 6 || trimmed.length > 600) return isEmailCopyBlock(trimmed);
    if (!trimmed.includes(' ')) return false;
    if (countAsciiLetters(trimmed) / Math.max(trimmed.length, 1) < 0.5) return false;
    if (CODE_SIGNATURE.test(trimmed)) return false;
    if (trimmed.split(WHITESPACE_SPLIT_RE).length < 3) return false;
    return true;
  }
  if (lang === 'markdown' || lang === 'md') {
    return isEmailCopyBlock(code);
  }
  return false;
}
