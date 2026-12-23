import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

/** Typed access to the Windows-native desktop backend (Tauri). */

export interface NativeWorkspaceInfo {
  id: string;
  root: string;
  name: string;
  allowCommands: boolean;
}

interface NativeState {
  workspaces: Record<string, NativeWorkspaceInfo>;
  sessions: Record<string, string>;
}

interface NativeAttachResult {
  sessionId: string;
  workspace: NativeWorkspaceInfo;
}

interface NativeListEntry {
  path: string;
  size: number;
  modifiedAt: number;
}

interface NativeListResult {
  entries: NativeListEntry[];
  truncated: boolean;
}

interface NativeStatResult {
  exists: boolean;
  kind: 'file' | 'directory' | 'other' | 'none';
  size: number;
  modifiedAt: number;
  resolvedPath: string;
}

interface NativePathAccessOptions {
  allowExternal?: boolean;
}

export interface NativeProcessInfo {
  processId: string;
  sessionId: string;
  command: string;
  cwd: string;
  pid: number | null;
  status: 'running' | 'exited' | 'killed';
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  urls: string[];
  outputLength: number;
}

export interface NativeProcessReadResult extends NativeProcessInfo {
  output: string;
  truncated?: boolean;
}

export interface NativeGitInfo {
  isRepo: boolean;
  branch: string | null;
  detached: boolean;
  unborn: boolean;
  hasChanges: boolean;
  branches: string[];
  missing?: boolean;
}

export interface NativeGitDiffFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  diff?: string;
}

interface NativeGitDiffResult {
  isRepo: boolean;
  files: NativeGitDiffFile[];
}

interface NativeGitCheckoutResult {
  ok: boolean;
  info: NativeGitInfo;
  error?: string;
}

export interface NativeRepoInstruction {
  filename: string;
  path: string;
  content: string;
}

export interface NativeEnvContext {
  platform: string;
  osRelease: string;
  arch: string;
  shellKind: 'pwsh' | 'powershell' | 'posix';
  shellName: string;
  homeDir: string;
  activeRoot: string;
  activeName: string;
  isAttachedFolder: boolean;
  allowCommands: boolean;
  git: NativeGitInfo;
  repoInstructions: NativeRepoInstruction[];
}

interface NativeFsChangedEvent {
  sessionId: string;
  root: string;
  paths: string[];
  timestamp: number;
}

export interface NativeApi {
  state(): Promise<NativeState>;
  envContext?(sessionId: string, options?: { skipRepoInstructions?: boolean }): Promise<NativeEnvContext>;
  addFolder?(): Promise<NativeWorkspaceInfo | null>;
  chooseFolder(sessionId: string): Promise<NativeAttachResult | null>;
  linkSession(sessionId: string, workspaceId: string): Promise<NativeWorkspaceInfo>;
  unlinkSession(sessionId: string): Promise<boolean>;
  removeWorkspace(workspaceId: string): Promise<boolean>;
  setAllowCommands(workspaceId: string, allow: boolean): Promise<NativeWorkspaceInfo>;
  reveal(workspaceId: string, relative?: string): Promise<string | null>;
  revealPath?(sessionId: string, targetPath?: string): Promise<string | null>;
  gitInfo?(workspaceId: string): Promise<NativeGitInfo>;
  gitDiff?(sessionId: string, relativePath?: string): Promise<NativeGitDiffResult>;
  gitCheckout?(workspaceId: string, branch: string, createNew?: boolean): Promise<NativeGitCheckoutResult>;
  list(sessionId: string): Promise<NativeListResult>;
  stat?(sessionId: string, targetPath: string, options?: NativePathAccessOptions): Promise<NativeStatResult>;
  read(sessionId: string, targetPath: string, options?: NativePathAccessOptions): Promise<Uint8Array>;
  write(sessionId: string, targetPath: string, bytes: Uint8Array, options?: NativePathAccessOptions): Promise<boolean>;
  remove(sessionId: string, targetPath: string, options?: NativePathAccessOptions): Promise<boolean>;
  watchFolder?(sessionId: string): Promise<boolean>;
  unwatchFolder?(sessionId: string): Promise<boolean>;
  onFsChanged?(callback: (payload: NativeFsChangedEvent) => void): () => void;
  deleteWorkspace?(sessionId: string): Promise<boolean>;
  openTerminal?(sessionId: string, cwd?: string): Promise<NativeProcessInfo>;
  listProcesses?(sessionId?: string): Promise<NativeProcessInfo[]>;
  readProcess?(processId: string, tailChars?: number, sessionId?: string): Promise<NativeProcessReadResult>;
  sendProcessInput?(processId: string, text: string, echoText?: string, sessionId?: string): Promise<boolean>;
  stopProcess?(processId: string, sessionId?: string): Promise<boolean>;
  captureUrl?(
    url: string,
    options?: { width?: number; height?: number }
  ): Promise<{ base64: string; mimeType: string; width: number; height: number; title?: string }>;
  onProcessUpdated?(callback: (payload: NativeProcessInfo) => void): () => void;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined
  );
}

export function subscribeTauriEvent<T>(eventName: string, callback: (payload: T) => void): () => void {
  if (!isTauriRuntime()) return () => {};
  let active = true;
  let unlisten: UnlistenFn | null = null;
  try {
    void listen<T>(eventName, (event) => {
      if (active) callback(event.payload);
    })
      .then((fn) => {
        if (!active) {
          try {
            fn();
          } catch {}
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Ignore listener registration errors if window tears down.
      });
  } catch {
    return () => {};
  }
  return () => {
    active = false;
    if (unlisten) {
      try {
        unlisten();
      } catch {}
      unlisten = null;
    }
  };
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x2000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(''));
}

let tauriNativeApi: NativeApi | null = null;

function getTauriNativeApi(): NativeApi {
  if (tauriNativeApi) return tauriNativeApi;
  tauriNativeApi = {
    state: () => invoke<NativeState>('native_state'),
    envContext: (sessionId, options) => invoke<NativeEnvContext>('native_env_context', { sessionId, options }),
    addFolder: () => invoke<NativeWorkspaceInfo | null>('native_add_folder'),
    chooseFolder: (sessionId) => invoke<NativeAttachResult | null>('native_choose', { sessionId }),
    linkSession: (sessionId, workspaceId) => invoke<NativeWorkspaceInfo>('native_link', { sessionId, workspaceId }),
    unlinkSession: (sessionId) => invoke<boolean>('native_unlink', { sessionId }),
    removeWorkspace: (workspaceId) => invoke<boolean>('native_remove_workspace', { workspaceId }),
    setAllowCommands: (workspaceId, allow) =>
      invoke<NativeWorkspaceInfo>('native_allow_commands', { workspaceId, allow }),
    reveal: (workspaceId, relative) => invoke<string | null>('native_reveal', { workspaceId, relative }),
    revealPath: (sessionId, targetPath) => invoke<string | null>('native_reveal_path', { sessionId, targetPath }),
    gitInfo: (workspaceId) => invoke<NativeGitInfo>('native_git_info', { workspaceId }),
    gitDiff: (sessionId, relativePath) => invoke<NativeGitDiffResult>('native_git_diff', { sessionId, relativePath }),
    gitCheckout: (workspaceId, branch, createNew) =>
      invoke<NativeGitCheckoutResult>('native_git_checkout', { workspaceId, branch, createNew }),
    list: (sessionId) => invoke<NativeListResult>('native_fs_list', { sessionId }),
    stat: (sessionId, targetPath, options) =>
      invoke<NativeStatResult>('native_fs_stat', { sessionId, targetPath, options }),
    read: async (sessionId, targetPath, options) => {
      const data = await invoke<Uint8Array | ArrayBuffer | number[]>('native_fs_read', {
        sessionId,
        targetPath,
        options,
      });
      return data instanceof Uint8Array ? data : new Uint8Array(data);
    },
    write: (sessionId, targetPath, bytes, options) =>
      invoke<boolean>('native_fs_write', {
        sessionId,
        targetPath,
        ...(bytes instanceof Uint8Array
          ? { contentBase64: uint8ArrayToBase64(bytes) }
          : { bytes }),
        options,
      }),
    remove: (sessionId, targetPath, options) =>
      invoke<boolean>('native_fs_remove', { sessionId, targetPath, options }),
    watchFolder: (sessionId) => invoke<boolean>('native_fs_watch', { sessionId }),
    unwatchFolder: (sessionId) => invoke<boolean>('native_fs_unwatch', { sessionId }),
    onFsChanged: (callback) => subscribeTauriEvent<NativeFsChangedEvent>('native:fs:changed', callback),
    deleteWorkspace: (sessionId) => invoke<boolean>('native_fs_delete_workspace', { sessionId }),
    openTerminal: (sessionId, cwd) =>
      invoke<NativeProcessInfo>('native_process_open_terminal', { sessionId, cwd }),
    listProcesses: (sessionId) => invoke<NativeProcessInfo[]>('native_process_list', { sessionId }),
    readProcess: (processId, tailChars, sessionId) =>
      invoke<NativeProcessReadResult>('native_process_read', { processId, tailChars, sessionId }),
    sendProcessInput: (processId, text, echoText, sessionId) =>
      invoke<boolean>('native_process_input', { processId, text, echoText, sessionId }),
    stopProcess: (processId, sessionId) => invoke<boolean>('native_process_stop', { processId, sessionId }),
    captureUrl: (url, options) =>
      invoke<{ base64: string; mimeType: string; width: number; height: number; title?: string }>(
        'native_preview_capture',
        { rawUrl: url, options }
      ),
    onProcessUpdated: (callback) => subscribeTauriEvent<NativeProcessInfo>('native:process:updated', callback),
  };
  return tauriNativeApi;
}

export function nativeBridge(): NativeApi | null {
  if (!isTauriRuntime()) return null;
  return getTauriNativeApi();
}

export function requireNativeBridge(): NativeApi {
  const api = nativeBridge();
  if (!api) throw new Error('Native Windows tools are only available in the desktop app.');
  return api;
}
