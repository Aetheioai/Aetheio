type WorkspaceDocumentKind = 'pdf' | 'docx' | 'xlsx';

type WorkspaceFilePreviewKind =
  | WorkspaceDocumentKind
  | 'image'
  | 'markdown'
  | 'code'
  | 'text'
  | 'legacy-document';

const DOCUMENT_EXTENSIONS: Record<string, WorkspaceDocumentKind> = {
  pdf: 'pdf',
  docx: 'docx',
  xlsx: 'xlsx',
};

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};

const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdx', 'mdown']);

/**
 * Extension → the language token the highlighter understands. The highlighter
 * has dedicated rules for html/xml/svg and diff and a shared C-like tokenizer,
 * so several of these map to the same rendering; the label is still the right
 * one for the header.
 */
const CODE_LANGUAGES: Record<string, string> = {
  py: 'python',
  pyw: 'python',
  pyi: 'python',
  ipynb: 'json',
  ts: 'typescript',
  tsx: 'tsx',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'jsx',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  vue: 'html',
  svelte: 'html',
  astro: 'html',
  xml: 'xml',
  xsl: 'xml',
  plist: 'xml',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'ini',
  properties: 'ini',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',
  ps1: 'powershell',
  bat: 'batch',
  cmd: 'batch',
  sql: 'sql',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  r: 'r',
  pl: 'perl',
  dart: 'dart',
  scala: 'scala',
  ex: 'elixir',
  exs: 'elixir',
  erl: 'erlang',
  clj: 'clojure',
  hs: 'haskell',
  zig: 'zig',
  nim: 'nim',
  v: 'verilog',
  graphql: 'graphql',
  gql: 'graphql',
  proto: 'protobuf',
  gradle: 'groovy',
  groovy: 'groovy',
  cmake: 'cmake',
  mk: 'makefile',
  makefile: 'makefile',
  dockerfile: 'dockerfile',
  gitignore: 'gitignore',
  dockerignore: 'gitignore',
  editorconfig: 'ini',
  lock: 'text',
};

const TEXT_EXTENSIONS = new Set([
  'txt',
  'log',
  'csv',
  'tsv',
  'diff',
  'patch',
  'rst',
  'tex',
  'bib',
  'srt',
  'vtt',
]);

const LEGACY_DOCUMENT_EXTENSIONS = new Set([
  'doc',
  'xls',
  'ppt',
  'pptx',
  'odt',
  'ods',
  'odp',
  'rtf',
  'pages',
  'numbers',
  'key',
]);

const BASENAME_KINDS: Record<string, { kind: WorkspaceFilePreviewKind; language?: string }> = {
  dockerfile: { kind: 'code', language: 'dockerfile' },
  containerfile: { kind: 'code', language: 'dockerfile' },
  makefile: { kind: 'code', language: 'makefile' },
  'cmakelists.txt': { kind: 'code', language: 'cmake' },
  gemfile: { kind: 'code', language: 'ruby' },
  rakefile: { kind: 'code', language: 'ruby' },
  procfile: { kind: 'text' },
  license: { kind: 'text' },
  notice: { kind: 'text' },
  readme: { kind: 'text' },
  changelog: { kind: 'text' },
  // Dotfiles have no extension as far as `lastIndexOf('.')` is concerned.
  '.gitignore': { kind: 'code', language: 'gitignore' },
  '.dockerignore': { kind: 'code', language: 'gitignore' },
  '.npmignore': { kind: 'code', language: 'gitignore' },
  '.editorconfig': { kind: 'code', language: 'ini' },
  '.env': { kind: 'code', language: 'ini' },
};

function basename(pathOrName: string): string {
  const cleaned = pathOrName.trim().replaceAll('\\', '/');
  return cleaned.slice(cleaned.lastIndexOf('/') + 1).toLowerCase();
}

function extensionOf(pathOrName: string): string {
  const name = basename(pathOrName);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1);
}

export function workspaceFilePreviewKind(pathOrName: string): WorkspaceFilePreviewKind | null {
  const name = basename(pathOrName);
  const byName = BASENAME_KINDS[name];
  if (byName) return byName.kind;
  // `.env.local`, `.env.example`: configuration, not an unknown binary.
  if (name.startsWith('.env')) return 'code';

  const extension = extensionOf(pathOrName);
  if (!extension) return null;
  if (DOCUMENT_EXTENSIONS[extension]) return DOCUMENT_EXTENSIONS[extension];
  if (IMAGE_MIME[extension]) return 'image';
  if (MARKDOWN_EXTENSIONS.has(extension)) return 'markdown';
  if (CODE_LANGUAGES[extension]) return 'code';
  if (TEXT_EXTENSIONS.has(extension)) return 'text';
  if (LEGACY_DOCUMENT_EXTENSIONS.has(extension)) return 'legacy-document';
  return null;
}

export function workspaceDocumentKind(pathOrName: string): WorkspaceDocumentKind | null {
  const kind = workspaceFilePreviewKind(pathOrName);
  return kind === 'pdf' || kind === 'docx' || kind === 'xlsx' ? kind : null;
}

export function workspaceImageMime(pathOrName: string): string {
  return IMAGE_MIME[extensionOf(pathOrName)] ?? 'application/octet-stream';
}

export function workspaceCodeLanguage(pathOrName: string): string {
  const name = basename(pathOrName);
  const byName = BASENAME_KINDS[name];
  if (byName?.language) return byName.language;
  if (name.startsWith('.env')) return 'ini';
  return CODE_LANGUAGES[extensionOf(pathOrName)] ?? 'text';
}

export function workspaceFileFormatLabel(pathOrName: string): string {
  const extension = extensionOf(pathOrName);
  if (!extension) return 'This format';
  if (extension === 'doc') return 'Legacy Word (.doc)';
  if (extension === 'xls') return 'Legacy Excel (.xls)';
  if (extension === 'ppt' || extension === 'pptx') return 'PowerPoint';
  if (extension === 'rtf') return 'RTF';
  return `.${extension}`;
}
