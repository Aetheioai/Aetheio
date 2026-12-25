import {
  WORKSPACE_MAX_DEPTH,
  WORKSPACE_MAX_PATH_LENGTH,
  WORKSPACE_TRASH_DIR,
} from './types';

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspacePathError';
  }
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const LEADING_SLASH_DRIVE_RE = /^\/+[a-zA-Z]:/;
const EXTERNAL_OR_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i;
const UNSAFE_SESSION_CHARS_RE = /[^a-zA-Z0-9._-]/g;

/**
 * Normalizes model/UI paths to forward-slash workspace-relative form.
 * Leading `/` is treated as workspace-root relative (models often emit `/src/app.js`).
 */
export function normalizeWorkspacePath(
  input: unknown,
  options: { allowInternal?: boolean } = {}
): string {
  if (typeof input !== 'string') {
    throw new WorkspacePathError('The file path must be a string.');
  }

  let raw = input.trim();
  if (!raw) throw new WorkspacePathError('The file path is empty.');
  raw = raw.replaceAll('\\', '/');
  if (WINDOWS_DRIVE_RE.test(raw) || LEADING_SLASH_DRIVE_RE.test(raw) || raw.startsWith('//')) {
    throw new WorkspacePathError('Absolute computer paths are not allowed. Use a path inside the workspace, e.g. "index.html".');
  }

  const parts: string[] = [];

  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) {
        throw new WorkspacePathError('The path cannot leave the workspace (".." is not allowed).');
      }
      parts.pop();
      continue;
    }
    if (CONTROL_CHARS.test(segment)) {
      throw new WorkspacePathError('The path contains control characters.');
    }
    if (!options.allowInternal && segment.toLowerCase().startsWith('.aetheio')) {
      throw new WorkspacePathError(`The folder "${segment}" is reserved by the workspace.`);
    }
    parts.push(segment);
  }

  if (parts.length === 0) throw new WorkspacePathError('The file path is empty.');
  if (parts.length > WORKSPACE_MAX_DEPTH) {
    throw new WorkspacePathError(`The path is too deep (max ${WORKSPACE_MAX_DEPTH} folders).`);
  }

  const normalized = parts.join('/');
  if (normalized.length > WORKSPACE_MAX_PATH_LENGTH) {
    throw new WorkspacePathError(`The path is too long (max ${WORKSPACE_MAX_PATH_LENGTH} characters).`);
  }
  return normalized;
}

export function isInternalWorkspacePath(path: string): boolean {
  const first = (path.replaceAll('\\', '/').split('/')[0] || '').toLowerCase();
  return first === WORKSPACE_TRASH_DIR.toLowerCase() || first.startsWith('.aetheio');
}

export function workspaceDirname(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index === -1 ? '' : path.slice(0, index);
}

export function workspaceBasename(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index === -1 ? path : path.slice(index + 1);
}

export function workspaceExtension(path: string): string {
  const name = workspaceBasename(path).toLowerCase();
  const index = name.lastIndexOf('.');
  return index === -1 ? '' : name.slice(index + 1);
}

/**
 * Resolves an HTML/CSS asset reference against its containing file, returning
 * null for external URLs, protocol handlers, or paths escaping the workspace.
 */
export function resolveWorkspaceAsset(fromPath: string, specifier: string): string | null {
  const trimmed = specifier.trim();
  if (!trimmed) return null;
  if (EXTERNAL_OR_SCHEME_RE.test(trimmed)) return null;

  let clean = trimmed.split('#')[0].split('?')[0];
  if (!clean) return null;
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // Keep the raw value when it is not valid percent-encoding.
  }

  const dir = workspaceDirname(fromPath);
  const combined = clean.startsWith('/') ? clean : dir ? `${dir}/${clean}` : clean;

  try {
    return normalizeWorkspacePath(combined);
  } catch {
    return null;
  }
}

/**
 * Stable, filesystem-safe directory name for a chat session. The hash keeps
 * collisions practically impossible while the readable prefix makes the
 * origin-private directory recognisable during debugging.
 */
export function workspaceSessionKey(sessionId: string): string {
  if (!sessionId) throw new WorkspacePathError('A chat session id is required.');
  let hash = 2166136261;
  for (let i = 0; i < sessionId.length; i++) {
    hash ^= sessionId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const safe = sessionId.replace(UNSAFE_SESSION_CHARS_RE, '_').slice(0, 32);
  return `w_${(hash >>> 0).toString(36)}_${safe}`;
}

export function isHtmlWorkspacePath(path: string): boolean {
  const ext = workspaceExtension(path);
  return ext === 'html' || ext === 'htm';
}

