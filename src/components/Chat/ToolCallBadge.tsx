import { ToolCallItem } from '../../types';
import { resolveToolIconKind, type ToolIconKind } from '../ui/ToolMotionIcons';

const PATCH_FILE_RE = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)/i;

interface ToolCallDisplay {
  label: string;
  detail: string;
  iconKind: ToolIconKind;
}

function subjectFromArgs(tool: ToolCallItem): string {
  const args: any = tool.args;
  if (!args) return '';
  if (typeof args === 'string') return args.trim();
  if (typeof args === 'object') {
    for (const key of [
      'query',
      'pattern',
      'target',
      'title',
      'input',
      'q',
      'entry',
      'skill',
      'prompt',
      'file_name',
      'file',
      'path',
      'destination',
      'process_id',
      'name',
      'command',
      'code',
      'urls',
      'url',
      'action',
    ]) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) return value[0].trim();
    }
    if (typeof args.patch === 'string') {
      const match = PATCH_FILE_RE.exec(args.patch);
      if (match?.[1]) return match[1].trim();
    }
  }
  return '';
}

export function describeToolCall(tool: ToolCallItem): ToolCallDisplay {
  const name = (tool?.name || '').toLowerCase();
  const subject = subjectFromArgs(tool);
  const iconKind = resolveToolIconKind(name, subject);
  const wrap = (label: string, detail: string): ToolCallDisplay => ({
    label,
    detail,
    iconKind,
  });

  if (name === 'web_search') return wrap('Web search', subject);
  if (name === 'web_fetch') return wrap('Fetch page', subject);
  if (name === 'image_search') return wrap('Image search', subject);
  if (name === 'read_skill') {
    const skillName =
      typeof tool.args === 'object' && tool.args?.skill ? String(tool.args.skill) : subject || 'Skill';
    return wrap(
      'Skill',
      skillName.replace('read_', '').replace('_skill.md', '').replace(/_/g, ' ')
    );
  }
  if (name === 'read_project_file') return wrap('Project file', subject);
  if (name === 'memory') {
    const action = typeof tool.args === 'object' && typeof tool.args?.action === 'string' ? tool.args.action : '';
    const detail = action === 'read' || action === 'list' ? 'Inspecting' : action || 'Updating';
    return wrap('Memory', detail);
  }
  if (name === 'calendar') {
    const title = typeof tool.args === 'object' && typeof tool.args?.title === 'string' ? tool.args.title : '';
    const date = typeof tool.args === 'object' && typeof tool.args?.date === 'string' ? tool.args.date : '';
    const action = typeof tool.args === 'object' && typeof tool.args?.action === 'string' ? tool.args.action : '';
    return wrap('Calendar', title || date || action || 'Schedule');
  }
  if (name === 'notes') {
    const title = typeof tool.args === 'object' && typeof tool.args?.title === 'string' ? tool.args.title : '';
    const q = typeof tool.args === 'object' && typeof tool.args?.query === 'string' ? tool.args.query : '';
    const action = typeof tool.args === 'object' && typeof tool.args?.action === 'string' ? tool.args.action : '';
    return wrap('Notes', title || q || action || 'Notes');
  }
  if (name === 'search_chats') {
    const q = typeof tool.args === 'object' && typeof tool.args?.query === 'string' ? tool.args.query : '';
    return wrap('Past chats', q || 'History');
  }
  if (name === 'list_files' || name === 'ls' || name === 'list') return wrap('Files', 'Workspace');
  if (name === 'list_dir') return wrap('List folder', subject || '.');
  if (name === 'search') {
    const mode = typeof tool.args === 'object' && typeof tool.args?.mode === 'string' ? tool.args.mode : 'content';
    return wrap(mode === 'files' ? 'Find files' : 'Search code', subject);
  }
  if (name === 'glob') return wrap('Find files', subject || '*');
  if (name === 'grep') return wrap('Search code', subject);
  if (name === 'workspace_tree' || name === 'tree') return wrap('Folder tree', subject || 'All files');
  if (name === 'read_file' || name === 'read') return wrap('Read file', subject);
  if (name === 'write_file' || name === 'write') return wrap('Write file', subject);
  if (name === 'edit_file' || name === 'edit' || name === 'patch') return wrap('Edit file', subject);
  if (name === 'apply_patch') return wrap('Apply patch', subject || 'Multi-file patch');
  if (name === 'manage_file') {
    const action = typeof tool.args === 'object' && typeof tool.args?.action === 'string' ? tool.args.action : '';
    const pathArg = typeof tool.args === 'object' && typeof tool.args?.path === 'string' ? tool.args.path : subject;
    const destArg = typeof tool.args === 'object' && typeof tool.args?.destination === 'string' ? tool.args.destination : '';
    const labelMap: Record<string, string> = {
      mkdir: 'Create folder',
      move: 'Move file',
      copy: 'Copy file',
      delete: 'Delete file',
    };
    return wrap(labelMap[action] || 'Manage file', destArg ? `${pathArg} -> ${destArg}` : pathArg);
  }
  if (name === 'delete_file' || name === 'delete' || name === 'remove') return wrap('Delete file', subject);
  if (name === 'read_diagnostics') return wrap('Diagnostics', 'Checks');
  if (name === 'run_file') return wrap('Run', subject);
  if (name === 'run_command') {
    const cmd = typeof tool.args === 'object' && typeof tool.args?.command === 'string' ? tool.args.command : subject;
    return wrap('PowerShell', cmd.split('\n')[0].slice(0, 100));
  }
  if (name === 'manage_process') {
    const action = typeof tool.args === 'object' && typeof tool.args?.action === 'string' ? tool.args.action : 'list';
    const procId = typeof tool.args === 'object' && typeof tool.args?.process_id === 'string' ? tool.args.process_id : '';
    return wrap('Process', procId ? `${action} ${procId}` : action);
  }
  if (name === 'run_python') return wrap('Python', subject.split('\n')[0].slice(0, 100));
  if (name === 'run_shell') return wrap('Terminal', subject.split('\n')[0].slice(0, 100));
  if (name === 'codemode') return wrap('Codemode', subject.split('\n')[0].slice(0, 100));
  if (name === 'preview_app' || name === 'preview_file') return wrap('Preview', subject || 'index.html');
  if (name === 'create_pdf') return wrap('Create PDF', subject);
  if (name === 'create_docx' || name === 'create_document' || name === 'write_docx') {
    return wrap('Create Word doc', subject);
  }
  if (name === 'create_xlsx' || name === 'create_spreadsheet' || name === 'write_xlsx') {
    return wrap('Create spreadsheet', subject);
  }
  if (name === 'create_pptx' || name === 'create_slides' || name === 'write_pptx') {
    return wrap('Create slides', subject);
  }
  if (name === 'prompt_enhancer') return wrap('Prompt Enhancer', subject);
  if (name === 'math_solver') return wrap('Math Solver', subject);
  return wrap('Tool', subject || tool.name);
}

/** Degrade stale 'executing' rows to 'completed' once the message finishes streaming. */
export function getEffectiveToolStatus(
  tool: ToolCallItem,
  isStreaming: boolean
): 'executing' | 'completed' | 'error' {
  const status = tool.status ?? 'completed';
  if (status === 'executing' && !isStreaming) return 'completed';
  return status;
}

export function isToolBatchRunning(tools: ToolCallItem[], isStreaming: boolean): boolean {
  if (!isStreaming) return false;
  return tools.some((t) => getEffectiveToolStatus(t, isStreaming) === 'executing');
}

/** Drives the activity-trail header only (before answer text starts); rows use getEffectiveToolStatus. */
export function isToolActivityLive(isLoading: boolean, hasResponseText: boolean): boolean {
  return Boolean(isLoading) && !hasResponseText;
}

function hasNonEmptyArgs(args: unknown): boolean {
  if (!args) return false;
  if (typeof args === 'string') return args.trim().length > 0;
  if (Array.isArray(args)) return args.length > 0;
  if (typeof args === 'object') return Object.keys(args as Record<string, unknown>).length > 0;
  return true;
}

/** Errors remain expandable so the failure reason in output stays inspectable. */
export function isToolCallExpandable(tool: ToolCallItem): boolean {
  return Boolean((typeof tool.output === 'string' && tool.output.trim()) || hasNonEmptyArgs(tool.args));
}
