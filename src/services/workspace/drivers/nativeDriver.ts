/**
 * Workspace driver backed by a real folder on the user's PC.
 *
 * Everything above this driver — the file tools, the shell, the Python mount,
 * previews and the Files panel — keeps working on relative workspace paths, so
 * local mode needs no second tool set.
 */
import type { WorkspaceDriver, WorkspaceDriverEntry } from '../types';
import { requireNativeBridge, nativeBridge } from '../../native/bridge';
import { ensureLocalFolders, localFolderFor } from '../../native/localFolders';
import { IdbWorkspaceDriver } from './idbDriver';

/**
 * A disconnected share, an offline placeholder or a locked file makes the
 * native file calls hang, and the workspace lock serialises every tool of a
 * chat behind the call, so the whole chat would freeze. Fail the one call.
 */
const NATIVE_OPERATION_TIMEOUT_MS = 20_000;

function withNativeDeadline<T>(operation: Promise<T>, action: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `The local folder did not answer ${action} within ${
                NATIVE_OPERATION_TIMEOUT_MS / 1000
              }s. Check that the folder is still connected and the file is not locked or offline, then try again.`
            )
          ),
        NATIVE_OPERATION_TIMEOUT_MS
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

class NativeWorkspaceDriver implements WorkspaceDriver {
  async init(): Promise<void> {
    await ensureLocalFolders();
  }

  async list(sessionId: string): Promise<WorkspaceDriverEntry[]> {
    const { entries } = await withNativeDeadline(
      requireNativeBridge().list(sessionId),
      'a workspace listing'
    );
    return entries;
  }

  async read(
    sessionId: string,
    path: string
  ): Promise<(WorkspaceDriverEntry & { bytes: Uint8Array }) | null> {
    try {
      const bytes = await withNativeDeadline(
        requireNativeBridge().read(sessionId, path),
        `the read of "${path}"`
      );
      return { path, size: bytes.byteLength, modifiedAt: Date.now(), bytes };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/ENOENT|Not a file|os error [23]\b|cannot find the (?:file|path)|No such file/i.test(msg)) return null;
      throw error;
    }
  }

  async write(sessionId: string, path: string, bytes: Uint8Array): Promise<void> {
    await withNativeDeadline(requireNativeBridge().write(sessionId, path, bytes), `the write of "${path}"`);
  }

  async remove(sessionId: string, path: string): Promise<void> {
    await withNativeDeadline(requireNativeBridge().remove(sessionId, path), `the delete of "${path}"`);
  }

  async deleteWorkspace(sessionId: string): Promise<void> {
    // Only delete managed per-chat desktop workspaces; never delete user-attached folders.
    if (localFolderFor(sessionId)) return;
    const promise = nativeBridge()?.deleteWorkspace?.(sessionId);
    if (promise) await withNativeDeadline(promise, 'deleting the workspace');
  }
}

/**
 * Routes each chat to its own backend: the chosen folder when one is attached,
 * otherwise the browser workspace (OPFS, then IndexedDB).
 */
export class HybridWorkspaceDriver implements WorkspaceDriver {
  private readonly native = new NativeWorkspaceDriver();
  private fallbackPromise: Promise<WorkspaceDriver> | null = null;

  async init(): Promise<void> {
    await ensureLocalFolders();
  }

  private fallbackDriver(): Promise<WorkspaceDriver> {
    if (!this.fallbackPromise) {
      const idb = new IdbWorkspaceDriver();
      this.fallbackPromise = idb
        .init()
        .then(() => idb)
        .catch((error) => {
          this.fallbackPromise = null;
          throw error;
        });
    }
    return this.fallbackPromise;
  }

  private async backing(): Promise<WorkspaceDriver> {
    await ensureLocalFolders();
    // In Electron desktop, every chat uses the native filesystem (either an attached
    // local folder or a managed per-chat directory under userData/workspaces).
    return nativeBridge() ? this.native : this.fallbackDriver();
  }

  async list(sessionId: string): Promise<WorkspaceDriverEntry[]> {
    return (await this.backing()).list(sessionId);
  }

  async read(
    sessionId: string,
    path: string
  ): Promise<(WorkspaceDriverEntry & { bytes: Uint8Array }) | null> {
    return (await this.backing()).read(sessionId, path);
  }

  async write(sessionId: string, path: string, bytes: Uint8Array): Promise<void> {
    return (await this.backing()).write(sessionId, path, bytes);
  }

  async remove(sessionId: string, path: string): Promise<void> {
    return (await this.backing()).remove(sessionId, path);
  }

  async deleteWorkspace(sessionId: string): Promise<void> {
    await ensureLocalFolders();
    if (localFolderFor(sessionId)) return;
    return (await this.backing()).deleteWorkspace(sessionId);
  }
}

export function hasLocalFolders(): boolean {
  return nativeBridge() !== null;
}
