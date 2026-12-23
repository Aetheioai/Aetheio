const WORKSPACE_TOOL_NAMES = [
  'read_file',
  'write_file',
  'edit_file',
  'apply_patch',
  'manage_file',
  'list_dir',
  'search',
  'glob',
  'grep',
  'run_command',
  'manage_process',
  'preview_file',
  'preview_app',
  'run_python',
  'run_shell',
] as const;

type WorkspaceToolName = (typeof WORKSPACE_TOOL_NAMES)[number];

export function isWorkspaceToolName(name: string): name is WorkspaceToolName {
  return (WORKSPACE_TOOL_NAMES as readonly string[]).includes(name);
}

/** Internal folder that receives soft-deleted files. Never shown to the model or UI. */
export const WORKSPACE_TRASH_DIR = '.aetheio-trash';

export const WORKSPACE_MAX_FILE_BYTES = 20_000_000;
export const WORKSPACE_MAX_TOTAL_BYTES = 200_000_000;
export const WORKSPACE_MAX_FILES = 1_000;
export const WORKSPACE_MAX_PATH_LENGTH = 240;
export const WORKSPACE_MAX_DEPTH = 20;
export const WORKSPACE_TRASH_KEEP = 100;
/** Trash is excluded from `WORKSPACE_MAX_TOTAL_BYTES` so a full workspace can still be emptied. */
export const WORKSPACE_TRASH_MAX_BYTES = 50_000_000;

export interface WorkspaceFileEntry {
  path: string;
  size: number;
  modifiedAt: number;
}

export interface WorkspaceDriverEntry extends WorkspaceFileEntry {}

export interface WorkspaceDriver {
  init(): Promise<void>;
  list(sessionId: string): Promise<WorkspaceDriverEntry[]>;
  read(sessionId: string, path: string): Promise<(WorkspaceDriverEntry & { bytes: Uint8Array }) | null>;
  write(sessionId: string, path: string, bytes: Uint8Array): Promise<void>;
  remove(sessionId: string, path: string): Promise<void>;
  deleteWorkspace(sessionId: string): Promise<void>;
}

export interface WorkspaceTextFile {
  path: string;
  content: string;
}

export interface WorkspaceWriteResult {
  path: string;
  created: boolean;
  changed: boolean;
  size: number;
}

export interface WorkspaceEditResult {
  path: string;
  replacements: number;
  size: number;
}
