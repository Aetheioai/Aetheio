import type { WorkspaceDriver, WorkspaceDriverEntry } from '../services/workspace/types';

interface StoredFile {
  bytes: Uint8Array;
  modifiedAt: number;
}

export class MemoryWorkspaceDriver implements WorkspaceDriver {
  readonly sessions = new Map<string, Map<string, StoredFile>>();
  writeError: Error | null = null;
  readError: Error | null = null;
  listError: Error | null = null;
  removeError: Error | null = null;
  deleteError: Error | null = null;
  /** 'null' mirrors OPFS/IDB; 'throw' raises NotFoundError. */
  missingBehavior: 'null' | 'throw' = 'null';
  writeAbort: { afterBytes: number; error?: Error } | null = null;
  initCalls = 0;
  writeCount = 0;
  abortedWrites = 0;
  lastStagedBytes = 0;

  async init(): Promise<void> {
    this.initCalls++;
  }

  private files(sessionId: string, create: boolean): Map<string, StoredFile> | undefined {
    let files = this.sessions.get(sessionId);
    if (!files && create) {
      files = new Map();
      this.sessions.set(sessionId, files);
    }
    return files;
  }

  private missing(message: string): null {
    if (this.missingBehavior === 'throw') throw notFoundError(message);
    return null;
  }

  async list(sessionId: string): Promise<WorkspaceDriverEntry[]> {
    if (this.listError) throw this.listError;
    const files = this.files(sessionId, false);
    if (!files) return this.missing(`Workspace "${sessionId}" was not found.`) ?? [];
    return Array.from(files.entries()).map(([path, value]) => ({
      path,
      size: value.bytes.byteLength,
      modifiedAt: value.modifiedAt,
    }));
  }

  async read(sessionId: string, path: string) {
    if (this.readError) throw this.readError;
    const files = this.files(sessionId, false);
    if (!files) return this.missing(`Workspace "${sessionId}" was not found.`);
    const value = files.get(path);
    if (!value) return this.missing(`"${path}" was not found.`);
    return {
      path,
      size: value.bytes.byteLength,
      modifiedAt: value.modifiedAt,
      bytes: new Uint8Array(value.bytes),
    };
  }

  async write(sessionId: string, path: string, bytes: Uint8Array): Promise<void> {
    if (this.writeError) throw this.writeError;
    if (this.writeAbort) {
      // OPFS writes into a swap file; a failed close() aborts and discards it.
      // Record how far the partial write got, then leave the store untouched.
      this.abortedWrites++;
      this.lastStagedBytes = Math.max(0, Math.min(bytes.byteLength, this.writeAbort.afterBytes));
      throw this.writeAbort.error ?? abortError();
    }
    this.writeCount++;
    this.files(sessionId, true)!.set(path, {
      bytes: new Uint8Array(bytes),
      modifiedAt: Date.now(),
    });
  }

  async remove(sessionId: string, path: string): Promise<void> {
    if (this.removeError) throw this.removeError;
    const files = this.files(sessionId, false);
    if (!files || !files.has(path)) {
      this.missing(`"${path}" was not found.`);
      return;
    }
    files.delete(path);
  }

  async deleteWorkspace(sessionId: string): Promise<void> {
    if (this.deleteError) throw this.deleteError;
    if (!this.sessions.has(sessionId)) {
      this.missing(`Workspace "${sessionId}" was not found.`);
      return;
    }
    this.sessions.delete(sessionId);
  }

  visiblePaths(sessionId: string): string[] {
    return Array.from(this.files(sessionId, false)?.keys() ?? [])
      .filter((path) => !path.startsWith('.aetheio'))
      .sort();
  }

  allPaths(sessionId: string): string[] {
    return Array.from(this.files(sessionId, false)?.keys() ?? []).sort();
  }
}

function notFoundError(message = 'The requested workspace entry was not found.'): Error {
  if (typeof DOMException !== 'undefined') return new DOMException(message, 'NotFoundError');
  const error = new Error(message);
  error.name = 'NotFoundError';
  return error;
}

function abortError(message = 'The write was aborted.'): Error {
  if (typeof DOMException !== 'undefined') return new DOMException(message, 'AbortError');
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}
