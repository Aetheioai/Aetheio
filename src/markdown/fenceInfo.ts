const EXT_TO_LANGUAGE: Record<string, string> = {
  ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', sh: 'bash',
  bash: 'bash', zsh: 'bash', ps1: 'powershell', sql: 'sql', json: 'json', yml: 'yaml', yaml: 'yaml',
  toml: 'toml', xml: 'xml', html: 'html', css: 'css', scss: 'scss', vue: 'vue', svelte: 'svelte',
  dart: 'dart', lua: 'lua', r: 'r', m: 'objectivec', scala: 'scala', ex: 'elixir', exs: 'elixir',
  dockerfile: 'dockerfile', makefile: 'makefile', ini: 'ini', env: 'bash', txt: 'text', md: 'markdown',
};

const TITLE_ATTR_RE = /\btitle\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))/i;
const WHITESPACE_RE = /\s+/;

export function parseFenceInfo(info: string): { language: string; filename: string | null } {
  const raw = (info || '').trim();
  if (!raw) return { language: '', filename: null };

  const titleMatch = TITLE_ATTR_RE.exec(raw);
  const title = titleMatch ? (titleMatch[1] || titleMatch[2] || titleMatch[3] || '').trim() : '';

  // Only the first token is the language; trailing metadata (title=, id=) must not fold into it.
  const first = raw.split(WHITESPACE_RE)[0];
  const dotIndex = first.lastIndexOf('.');
  if (dotIndex > 0 && dotIndex < first.length - 1) {
    const ext = first.slice(dotIndex + 1).toLowerCase();
    return { language: EXT_TO_LANGUAGE[ext] || ext, filename: title || first };
  }
  if (first.includes('/')) {
    return { language: '', filename: title || first };
  }

  return { language: first, filename: title || null };
}

export function fenceLanguage(info: string): string {
  return parseFenceInfo(info).language.toLowerCase().trim();
}
