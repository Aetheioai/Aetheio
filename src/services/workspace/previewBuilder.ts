/**
 * buildWorkspacePreview — turns the workspace into ONE self-contained HTML
 * document for a sandboxed iframe.
 *
 * Why inline instead of serving files: the app already has a PWA service
 * worker at scope `/`, and a second service worker cannot share that scope.
 * Inlining avoids that conflict entirely and works identically in dev, the
 * PWA and Electron. Local CSS and classic/module scripts are
 * inlined; remote resources are dropped and all network access is blocked by
 * the injected CSP. The iframe is sandboxed without same-origin, so preview
 * code cannot touch the app, its keys, storage or DOM.
 */
import {
  isHtmlWorkspacePath,
  normalizeWorkspacePath,
  resolveWorkspaceAsset,
  workspaceExtension,
  workspaceBasename,
} from './paths';
import {
  listWorkspaceFiles,
  readAllWorkspaceTextFiles,
  readWorkspaceFileBytes,
  waitForWorkspaceIdle,
} from './workspaceService';
import { isImageArtifactPath } from './artifactKinds';
import { mimeForWorkspacePath } from './downloadWorkspaceFile';
import type { WorkspaceFileEntry } from './types';

interface PreparedWorkspacePreview {
  html: string;
  entry: string;
  inlined: string[];
  skipped: number;
}

const PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  'worker-src blob:',
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const PREVIEW_RUNTIME = `(function () {
  function send(type, message, stack) {
    try {
      parent.postMessage({
        source: 'aetheio-preview',
        type: type,
        message: String(message || ''),
        stack: stack ? String(stack).slice(0, 4000) : ''
      }, '*');
    } catch (_) {}
  }
  window.addEventListener('error', function (event) {
    send('error', event.message || 'Script error', event.error && event.error.stack);
  });
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event.reason;
    send('error', 'Unhandled rejection: ' + (reason && reason.message ? reason.message : reason));
  });
  window.addEventListener('click', function (event) {
    var target = event.target;
    var anchor = target && target.closest ? target.closest('a[href]') : null;
    if (anchor) {
      event.preventDefault();
      send('link', anchor.getAttribute('href'));
    }
  }, true);
  window.addEventListener('submit', function (event) {
    event.preventDefault();
    send('error', 'Forms are disabled in the local preview.');
  }, true);
  var originalError = console.error;
  console.error = function () {
    var args = Array.prototype.slice.call(arguments).map(function (value) {
      try { return typeof value === 'string' ? value : JSON.stringify(value); }
      catch (_) { return String(value); }
    });
    send('console', args.join(' '));
    return originalError.apply(console, arguments);
  };
})();`;

const CLOSING_STYLE_RE = /<\/style/gi;
const CLOSING_SCRIPT_RE = /<\/script/gi;
const WHITESPACE_RE = /\s+/;
const DATA_URI_RE = /^data:/i;
const STRIPPED_SCRIPT_ATTRS = new Set(['src', 'integrity', 'crossorigin', 'nonce']);

function safeStyleText(content: string): string {
  return content.replace(CLOSING_STYLE_RE, '<\\/style');
}

function safeScriptText(content: string): string {
  return content.replace(CLOSING_SCRIPT_RE, '<\\/script');
}

function findPreviewEntry(
  files: WorkspaceFileEntry[],
  requested?: string | null
): string | null {
  const matches = (path: string): WorkspaceFileEntry | undefined => {
    const exact = files.find((file) => file.path === path);
    if (exact) return exact;
    const lower = path.toLowerCase();
    return files.find((file) => file.path.toLowerCase() === lower);
  };

  if (requested && requested.trim()) {
    try {
      const normalized = normalizeWorkspacePath(requested);
      const match = matches(normalized);
      return match && isHtmlWorkspacePath(match.path) ? match.path : null;
    } catch {
      return null;
    }
  }

  const index = matches('index.html');
  if (index) return index.path;
  return files.find((file) => isHtmlWorkspacePath(file.path))?.path ?? null;
}

function listPreviewEntries(files: WorkspaceFileEntry[]): string[] {
  return files
    .map((file) => file.path)
    .filter((path) => isHtmlWorkspacePath(path))
    .sort((a, b) => {
      const aIndex = workspaceBasename(a).toLowerCase() === 'index.html' ? 0 : 1;
      const bIndex = workspaceBasename(b).toLowerCase() === 'index.html' ? 0 : 1;
      return aIndex - bIndex || a.localeCompare(b);
    });
}

function injectHeadRuntime(doc: Document): void {
  const head = doc.head || doc.documentElement;
  if (!head) return;

  doc.querySelectorAll('meta[http-equiv]').forEach((meta) => {
    const equiv = (meta.getAttribute('http-equiv') || '').toLowerCase();
    if (equiv === 'content-security-policy' || equiv === 'refresh') meta.remove();
  });
  doc.querySelectorAll('base').forEach((base) => base.remove());

  const charset = doc.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  head.insertBefore(charset, head.firstChild);

  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', PREVIEW_CSP);
  head.insertBefore(csp, charset);

  const runtime = doc.createElement('script');
  runtime.textContent = PREVIEW_RUNTIME;
  head.insertBefore(runtime, charset.nextSibling);
}

function lookupCaseInsensitive(
  contents: Map<string, string>,
  lowerContents: Map<string, string>,
  resolved: string | null
): string | undefined {
  if (!resolved) return undefined;
  return contents.get(resolved) ?? lowerContents.get(resolved.toLowerCase());
}

function inlineStyles(
  doc: Document,
  entry: string,
  contents: Map<string, string>,
  lowerContents: Map<string, string>,
  inlined: string[]
): void {
  doc.querySelectorAll('link[href]').forEach((link) => {
    const rel = (link.getAttribute('rel') || '').toLowerCase().split(WHITESPACE_RE);
    const href = link.getAttribute('href') || '';
    if (!rel.includes('stylesheet')) {
      link.remove();
      return;
    }
    const resolved = resolveWorkspaceAsset(entry, href);
    const css = lookupCaseInsensitive(contents, lowerContents, resolved);
    if (!resolved || css === undefined) {
      link.remove();
      return;
    }
    const style = doc.createElement('style');
    const media = link.getAttribute('media');
    if (media) style.setAttribute('media', media);
    style.setAttribute('data-workspace-source', resolved);
    style.textContent = safeStyleText(css);
    link.replaceWith(style);
    inlined.push(resolved);
  });
}

function inlineScripts(
  doc: Document,
  entry: string,
  contents: Map<string, string>,
  lowerContents: Map<string, string>,
  inlined: string[]
): void {
  doc.querySelectorAll('script').forEach((script) => {
    const src = script.getAttribute('src');
    if (!src) return;

    const resolved = resolveWorkspaceAsset(entry, src);
    const code = lookupCaseInsensitive(contents, lowerContents, resolved);
    if (!resolved || code === undefined) {
      script.remove();
      return;
    }

    const replacement = doc.createElement('script');
    for (const attribute of Array.from(script.attributes)) {
      if (STRIPPED_SCRIPT_ATTRS.has(attribute.name.toLowerCase())) continue;
      replacement.setAttribute(attribute.name, attribute.value);
    }
    replacement.setAttribute('data-workspace-source', resolved);
    replacement.textContent = safeScriptText(code);
    script.replaceWith(replacement);
    inlined.push(resolved);
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

/**
 * Inlines local images so an HTML component keeps its pictures inside the
 * sandbox. The preview iframe has no same-origin access, so a normal
 * `blob:`/workspace URL would never resolve. The budget keeps one large image
 * from turning the preview into a multi-megabyte data URL.
 */
async function inlineImages(
  doc: Document,
  sessionId: string,
  entry: string,
  contents: Map<string, string>,
  lowerContents: Map<string, string>,
  entryPathByLower: Map<string, string>,
  inlined: string[]
): Promise<void> {
  const images = Array.from(doc.querySelectorAll('img[src]'));
  let binaryBudget = 8_000_000;

  for (const img of images) {
    const src = img.getAttribute('src') || '';
    // blob: URLs are origin-bound and fail inside a non-same-origin sandboxed iframe.
    if (DATA_URI_RE.test(src)) continue;
    const resolved = resolveWorkspaceAsset(entry, src);
    const diskPath = resolved
      ? (contents.has(resolved) ? resolved : entryPathByLower.get(resolved.toLowerCase()) ?? resolved)
      : null;
    const svg = lookupCaseInsensitive(contents, lowerContents, resolved);
    if (diskPath && svg !== undefined && workspaceExtension(diskPath) === 'svg') {
      img.setAttribute(
        'src',
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
      );
      inlined.push(diskPath);
      continue;
    }

    if (diskPath && isImageArtifactPath(diskPath)) {
      try {
        const bytes = await readWorkspaceFileBytes(sessionId, diskPath);
        if (bytes && bytes.byteLength <= 4_000_000 && bytes.byteLength <= binaryBudget) {
          const mime = mimeForWorkspacePath(diskPath);
          img.setAttribute('src', `data:${mime};base64,${bytesToBase64(bytes)}`);
          binaryBudget -= bytes.byteLength;
          inlined.push(diskPath);
          continue;
        }
      } catch {
      }
    }

    img.removeAttribute('src');
    img.setAttribute('data-aetheio-blocked', 'binary-or-remote');
  }

  doc.querySelectorAll('img[srcset]').forEach((img) => {
    const src = img.getAttribute('src') || '';
    if (!DATA_URI_RE.test(src)) img.removeAttribute('srcset');
  });
}

export async function prepareWorkspacePreview(
  sessionId: string,
  requestedEntry?: string | null
): Promise<PreparedWorkspacePreview> {
  if (typeof DOMParser === 'undefined') {
    throw new Error('Preview is only available in the browser app.');
  }

  await waitForWorkspaceIdle(sessionId);
  const entries = await listWorkspaceFiles(sessionId);
  if (entries.length === 0) {
    throw new Error('This workspace is empty. Ask the assistant to build something first.');
  }

  const entry = findPreviewEntry(entries, requestedEntry);
  if (!entry) {
    const htmlFiles = listPreviewEntries(entries);
    throw new Error(
      htmlFiles.length > 0
        ? `Could not find "${requestedEntry || 'index.html'}". Available HTML files: ${htmlFiles.join(', ')}.`
        : 'This workspace has no HTML entry file. Ask the assistant to create index.html.'
    );
  }

  const snapshot = await readAllWorkspaceTextFiles(sessionId, 3_000_000, [entry]);
  const contents = new Map(snapshot.files.map((file) => [file.path, file.content]));
  const lowerContents = new Map(snapshot.files.map((file) => [file.path.toLowerCase(), file.content]));
  const entryPathByLower = new Map(entries.map((item) => [item.path.toLowerCase(), item.path]));
  const entryHtml = contents.get(entry);
  if (entryHtml === undefined) {
    throw new Error(`"${entry}" is not readable text, so it cannot be previewed.`);
  }

  const doc = new DOMParser().parseFromString(entryHtml, 'text/html');
  if (!doc.documentElement) {
    throw new Error(`"${entry}" could not be parsed as HTML.`);
  }

  doc.querySelectorAll('iframe, object, embed, portal').forEach((node) => node.remove());
  doc.querySelectorAll('video[src], audio[src], source[src]').forEach((node) => node.removeAttribute('src'));

  const inlined: string[] = [];
  inlineStyles(doc, entry, contents, lowerContents, inlined);
  inlineScripts(doc, entry, contents, lowerContents, inlined);
  await inlineImages(doc, sessionId, entry, contents, lowerContents, entryPathByLower, inlined);
  injectHeadRuntime(doc);

  const html = `<!doctype html>\n${doc.documentElement.outerHTML}`;
  return {
    html,
    entry,
    inlined: Array.from(new Set(inlined)),
    skipped: snapshot.skipped,
  };
}
