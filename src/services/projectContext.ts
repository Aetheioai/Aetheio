import type { Project } from '../types';

const TEXT_FILE_EXTENSIONS =
  /\.(txt|md|markdown|csv|tsv|json|jsonl|js|jsx|ts|tsx|py|rb|php|html?|css|scss|sass|less|c|cpp|h|hpp|cs|java|kt|go|rs|swift|sh|bash|zsh|ps1|sql|xml|yaml|yml|toml|ini|cfg|conf|log|tex|latex|rtf)$/i;
const CLOSING_PROJECT_TAG_RE = /<\/(project_brief|project_files)>/gi;

export function isTextProjectFile(file: { name: string; type: string }): boolean {
  if (file.type.startsWith('text/')) return true;
  if (file.type === 'application/json' || file.type === 'application/xml') return true;
  return TEXT_FILE_EXTENSIONS.test(file.name);
}

function formatProjectFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  const formatted = Number.isInteger(value) || value >= 10 ? String(Math.round(value)) : value.toFixed(1);
  return `${formatted} ${units[exponent]}`;
}

/** One-line file name for prompt catalogs; newlines would break the list. */
function promptSafeFileName(name: string): string {
  return escapeProjectTags(name.replace(/[\r\n]+/g, ' ').trim());
}

function escapeProjectTags(text: string): string {
  return text.replace(CLOSING_PROJECT_TAG_RE, '<\\/$1>');
}

/**
 * The complete project brief injected into every project-chat turn. File
 * contents are deliberately omitted: only names and metadata are listed, and
 * the model must call read_project_file to see what is inside one.
 */
export function buildProjectContext(project: Project): string {
  const objective = escapeProjectTags(project.objective.trim()) || '(not set)';
  const instructions = escapeProjectTags(project.instructions.trim()) || '(none)';

  const files = project.files.length > 0
    ? project.files
        .map((file) => `- ${promptSafeFileName(file.name)} (${escapeProjectTags(file.type || 'file')}, ${formatProjectFileSize(file.size)})`)
        .join('\n')
    : '(no files have been added)';

  return `### PROJECT BRIEF
<project_brief>
Name: ${promptSafeFileName(project.name)}
Objective: ${objective}
Custom instructions: ${instructions}
</project_brief>

### PROJECT FILES
The project's files are stored locally and are NOT loaded into your context. Call read_project_file with an exact name when a task depends on one.
<project_files>
${files}
</project_files>`;
}
