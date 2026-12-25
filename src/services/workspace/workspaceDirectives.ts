/**
 * `workspace://path/to/file` is the model's display directive.
 *
 * The chat renderer turns it into an inline artifact card exactly where the
 * link appears, so a chart can sit between the paragraph that introduces it and
 * the paragraph that interprets it. A workspace path is already the one and
 * only address of a file, so no extra registry or opaque id is needed.
 */
import { normalizeWorkspacePath } from './paths';

const WORKSPACE_SCHEME = /^workspace:(?:\/\/)?/i;

function stripWorkspaceRoot(value: string): string {
  let clean = value.trim().replaceAll('\\', '/');
  if (clean.startsWith('/workspace/')) clean = clean.slice('/workspace/'.length);
  else if (clean === '/workspace') clean = '';
  return clean;
}

/**
 * Normalises a path the model supplied either as `workspace://...`, a Pi
 * absolute path (`/workspace/...`), or a plain workspace-relative path.
 * Returns null instead of throwing so one malformed directive cannot break a
 * message.
 */
export function workspacePathFromInput(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim();
  if (!raw) return null;
  raw = raw.replace(WORKSPACE_SCHEME, '');
  raw = stripWorkspaceRoot(raw);
  try {
    return normalizeWorkspacePath(raw);
  } catch {
    return null;
  }
}

export function workspaceDirectivePath(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!WORKSPACE_SCHEME.test(trimmed)) return null;

  let raw = trimmed.replace(WORKSPACE_SCHEME, '');
  // Fragments/query strings are transport syntax, not part of the workspace
  // filename. Encoded `%23`/`%3F` survive because splitting happens first.
  raw = raw.split('#')[0].split('?')[0];
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Keep the raw value when it is not valid percent-encoding.
  }
  return workspacePathFromInput(raw);
}

const FENCED_CODE_RE = /(`{3,}|~{3,})[\s\S]*?\1/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;

function stripCode(markdown: string): string {
  return markdown
    .replace(FENCED_CODE_RE, '')
    .replace(INLINE_CODE_RE, '');
}

const MARKDOWN_LINK = /!?\[[^\]]*\]\(\s*(?:<(workspace:[^>]+)>|(workspace:[^)\s>]+))/gi;
const AUTOLINK = /<(workspace:[^>\s]+)>/gi;
const HTML_ATTRIBUTE = /\b(?:src|href)\s*=\s*(?:"(workspace:[^"]+)"|'(workspace:[^']+)')/gi;

/**
 * Every workspace file a finished message displays inline. The end-of-message
 * cards filter against this set so a chart is shown once, in its intended
 * position, rather than again at the bottom of the reply.
 */
export function extractWorkspaceDirectivePaths(markdown: string): Set<string> {
  const paths = new Set<string>();
  if (!markdown || !markdown.toLowerCase().includes('workspace:')) return paths;

  const text = stripCode(markdown);
  for (const pattern of [MARKDOWN_LINK, AUTOLINK, HTML_ATTRIBUTE]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const path = workspaceDirectivePath(match[1] ?? match[2]);
      if (path) paths.add(path);
    }
  }
  return paths;
}
