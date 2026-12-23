/**
 * One classification for every workspace file the chat can display.
 *
 * The Files panel and the chat artifact card must agree on what an extension
 * means: a `.svg` is an image, a `.html` is a live preview, a `.pdf` is a
 * document card, and an unknown binary is a download. Keeping the sets here
 * stops the two surfaces from drifting apart.
 */
import { workspaceExtension } from './paths';

export type WorkspaceArtifactKind =
  | 'image'
  | 'html'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'audio'
  | 'video'
  | 'text'
  | 'binary';

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'jfif',
  'pjpeg',
  'gif',
  'webp',
  'avif',
  'bmp',
  'ico',
  'svg',
  'apng',
  'tif',
  'tiff',
  'heic',
  'heif',
]);

const AUDIO_EXTENSIONS = new Set([
  'mp3',
  'wav',
  'ogg',
  'oga',
  'm4a',
  'aac',
  'flac',
  'opus',
  'weba',
]);

const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov', 'mkv']);

const TEXT_EXTENSIONS = new Set([
  'txt',
  'text',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'ndjson',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'log',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'tsx',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'sql',
  'r',
  'swift',
  'kt',
  'kts',
  'vue',
  'svelte',
  'astro',
  'graphql',
  'gql',
  'env',
]);

/** True when the path or MIME is an image the browser may be able to decode. */
export function isImageArtifactPath(path: string, mime = ''): boolean {
  const type = mime.toLowerCase();
  if (type.startsWith('image/')) return true;
  return IMAGE_EXTENSIONS.has(workspaceExtension(path));
}

function isHtmlArtifactPath(path: string, mime = ''): boolean {
  const type = mime.toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml') return true;
  const extension = workspaceExtension(path);
  return extension === 'html' || extension === 'htm';
}

export function workspaceArtifactKind(path: string, mime = ''): WorkspaceArtifactKind {
  const type = mime.toLowerCase();
  const extension = workspaceExtension(path);

  if (isImageArtifactPath(path, type)) return 'image';
  if (isHtmlArtifactPath(path, type)) return 'html';
  if (extension === 'pdf' || type === 'application/pdf') return 'pdf';
  if (
    extension === 'docx' ||
    type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'docx';
  }
  if (
    extension === 'xlsx' ||
    type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    return 'xlsx';
  }
  if (type.startsWith('audio/') || AUDIO_EXTENSIONS.has(extension)) return 'audio';
  if (type.startsWith('video/') || VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type.endsWith('+json') ||
    type.includes('xml') ||
    TEXT_EXTENSIONS.has(extension)
  ) {
    return 'text';
  }
  return 'binary';
}
