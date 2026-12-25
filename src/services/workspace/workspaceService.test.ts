import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  deleteWorkspace,
  deleteWorkspaceFile,
  deleteWorkspaceFiles,
  editWorkspaceTextFile,
  listWorkspaceFiles,
  readAllWorkspaceTextFiles,
  readWorkspaceFileBytes,
  readWorkspaceTextFile,
  setWorkspaceDriverForTests,
  waitForWorkspaceIdle,
  writeWorkspaceFilesBytes,
  writeRestoredWorkspaceFiles,
  writeWorkspaceTextFile,
} from './workspaceService';
import {
  normalizeWorkspacePath,
  resolveWorkspaceAsset,
  workspaceBasename,
  workspaceDirname,
  workspaceSessionKey,
  WorkspacePathError,
} from './paths';
import {
  WORKSPACE_MAX_DEPTH,
  WORKSPACE_MAX_FILES,
  WORKSPACE_MAX_FILE_BYTES,
  WORKSPACE_MAX_PATH_LENGTH,
  WORKSPACE_MAX_TOTAL_BYTES,
  WORKSPACE_TRASH_DIR,
  WORKSPACE_TRASH_KEEP,
  WORKSPACE_TRASH_MAX_BYTES,
  type WorkspaceDriver,
  type WorkspaceDriverEntry,
} from './types';

class MemoryDriver implements WorkspaceDriver {
  readonly sessions = new Map<string, Map<string, { bytes: Uint8Array; modifiedAt: number }>>();

  async init(): Promise<void> {}

  private files(sessionId: string): Map<string, { bytes: Uint8Array; modifiedAt: number }> {
    let files = this.sessions.get(sessionId);
    if (!files) {
      files = new Map();
      this.sessions.set(sessionId, files);
    }
    return files;
  }

  async list(sessionId: string): Promise<WorkspaceDriverEntry[]> {
    return Array.from(this.files(sessionId).entries()).map(([path, value]) => ({
      path,
      size: value.bytes.byteLength,
      modifiedAt: value.modifiedAt,
    }));
  }

  async read(sessionId: string, path: string) {
    const value = this.files(sessionId).get(path);
    return value ? { path, size: value.bytes.byteLength, modifiedAt: value.modifiedAt, bytes: value.bytes } : null;
  }

  async write(sessionId: string, path: string, bytes: Uint8Array): Promise<void> {
    this.files(sessionId).set(path, { bytes: new Uint8Array(bytes), modifiedAt: Date.now() });
  }

  async remove(sessionId: string, path: string): Promise<void> {
    this.files(sessionId).delete(path);
  }

  async deleteWorkspace(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }
}

const SESSION = 'chat_123';

let driver: MemoryDriver;

beforeEach(() => {
  driver = new MemoryDriver();
  setWorkspaceDriverForTests(driver);
});

afterEach(() => {
  setWorkspaceDriverForTests(null);
  vi.restoreAllMocks();
});

describe('workspace paths', () => {
  it('normalises root-relative, nested and backslash paths', () => {
    expect(normalizeWorkspacePath('/src/app.js')).toBe('src/app.js');
    expect(normalizeWorkspacePath('src\\app.js')).toBe('src/app.js');
    expect(normalizeWorkspacePath('./a/../b')).toBe('b');
  });

  it('rejects traversal, drive letters, UNC paths and reserved paths', () => {
    expect(() => normalizeWorkspacePath('../secret.txt')).toThrow(WorkspacePathError);
    expect(() => normalizeWorkspacePath('C:\\secret.txt')).toThrow(WorkspacePathError);
    expect(() => normalizeWorkspacePath('C:secret.txt')).toThrow(WorkspacePathError);
    expect(() => normalizeWorkspacePath('//server/share/secret.txt')).toThrow(WorkspacePathError);
    expect(() => normalizeWorkspacePath('.aetheio-trash/hidden.txt')).toThrow(WorkspacePathError);
  });

  it('resolves local assets relative to the containing file', () => {
    expect(resolveWorkspaceAsset('app/index.html', './style.css')).toBe('app/style.css');
    expect(resolveWorkspaceAsset('app/index.html', '/style.css')).toBe('style.css');
    expect(resolveWorkspaceAsset('app/index.html', 'https://cdn.example/x.js')).toBeNull();
    expect(resolveWorkspaceAsset('app/index.html', '../../escape.js')).toBeNull();
  });

  it('keeps hostile or very long session ids inside one safe directory name', () => {
    for (const sessionId of ['../../etc', 'a/b\\c:d', '😀 chat', 'x'.repeat(5_000)]) {
      const key = workspaceSessionKey(sessionId);
      expect(key).not.toMatch(/[\\/]/);
      expect(key.length).toBeLessThan(64);
      expect(workspaceSessionKey(sessionId)).toBe(key);
    }
    expect(() => workspaceSessionKey('')).toThrow(WorkspacePathError);
  });

  it('rejects host-style and escaping paths and enforces exact limits', () => {
    const invalid = [
      '\\\\server\\share\\file.txt',
      '/\\server\\share\\file.txt',
      '\\/server/share/file.txt',
      'C:/absolute.txt',
      '/C:/Windows/system.ini',
      'c:relative.txt',
      'a/../..',
      '..',
      '.',
      '/',
      '   ',
      'bad\u0000name.txt',
      'bad\tname.txt',
      'bad\u007fname.txt',
      'src/.aetheio-cache/state.json',
      '.AETHEIO-trash/hidden.txt',
      '.aetheio-settings',
    ];
    for (const input of invalid) {
      expect(() => normalizeWorkspacePath(input), input).toThrow(WorkspacePathError);
    }

    expect(workspaceBasename('src\\components\\App.tsx')).toBe('App.tsx');
    expect(workspaceDirname('src\\components\\App.tsx')).toBe('src\\components');

    expect(normalizeWorkspacePath('.aetheio-state/chat.json', { allowInternal: true })).toBe(
      '.aetheio-state/chat.json'
    );

    const maxDepth = Array.from({ length: WORKSPACE_MAX_DEPTH }, (_, index) => `d${index}`).join(
      '/'
    );
    expect(normalizeWorkspacePath(maxDepth)).toBe(maxDepth);
    expect(() => normalizeWorkspacePath(`${maxDepth}/x.txt`)).toThrow(/too deep/);

    const maxLength = 'p'.repeat(WORKSPACE_MAX_PATH_LENGTH);
    expect(normalizeWorkspacePath(maxLength)).toBe(maxLength);
    expect(() => normalizeWorkspacePath('p'.repeat(WORKSPACE_MAX_PATH_LENGTH + 1))).toThrow(
      /too long/
    );
  });
});

describe('workspace filesystem', () => {
  it('isolates every chat, including unusual session ids', async () => {
    const sessions = ['chat_123', 'chat/with\\slashes', '😀-chat', 'x'.repeat(500)];
    for (const [index, sessionId] of sessions.entries()) {
      await writeWorkspaceTextFile(sessionId, 'same.txt', `chat-${index}`);
    }
    for (const [index, sessionId] of sessions.entries()) {
      expect(await readWorkspaceTextFile(sessionId, 'same.txt')).toBe(`chat-${index}`);
      expect((await listWorkspaceFiles(sessionId)).map((file) => file.path)).toEqual(['same.txt']);
    }

    await deleteWorkspaceFile(sessions[0], 'same.txt');
    expect(await listWorkspaceFiles(sessions[0])).toEqual([]);
    expect(await readWorkspaceTextFile(sessions[1], 'same.txt')).toBe('chat-1');
  });

  it('edits only unique matches unless replace_all is set', async () => {
    await writeWorkspaceTextFile(SESSION, 'a.txt', 'one two one');

    await expect(editWorkspaceTextFile(SESSION, 'a.txt', 'one', 'three')).rejects.toMatchObject({
      code: 'ambiguous',
    });

    await editWorkspaceTextFile(SESSION, 'a.txt', 'one', 'three', true);
    expect(await readWorkspaceTextFile(SESSION, 'a.txt')).toBe('three two three');

    await expect(editWorkspaceTextFile(SESSION, 'a.txt', 'missing', 'x')).rejects.toMatchObject({
      code: 'no_match',
    });
  });

  it('treats replacement text literally instead of expanding $ patterns', async () => {
    await writeWorkspaceTextFile(SESSION, 'cost.txt', 'cost 10');
    await editWorkspaceTextFile(SESSION, 'cost.txt', '10', '$& dollars $1');
    expect(await readWorkspaceTextFile(SESSION, 'cost.txt')).toBe('cost $& dollars $1');
  });

  it('soft-deletes into hidden trash and keeps the bytes', async () => {
    await writeWorkspaceTextFile(SESSION, 'notes.txt', 'keep me');
    await deleteWorkspaceFile(SESSION, 'notes.txt');

    expect(await listWorkspaceFiles(SESSION)).toEqual([]);
    const all = await driver.list(SESSION);
    const trash = all.filter((entry) => entry.path.startsWith(`${WORKSPACE_TRASH_DIR}/`));
    expect(trash).toHaveLength(1);
    await expect(readWorkspaceTextFile(SESSION, 'notes.txt')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('writes a batch with one listing and reports invalid paths', async () => {
    const list = vi.spyOn(driver, 'list');
    const result = await writeWorkspaceFilesBytes(SESSION, [
      { path: 'notes/a.txt', bytes: new TextEncoder().encode('alpha') },
      { path: 'notes/b.txt', bytes: new TextEncoder().encode('beta') },
      { path: '../escape.txt', bytes: new TextEncoder().encode('nope') },
    ]);

    expect(result.written.map((entry) => entry.path)).toEqual(['notes/a.txt', 'notes/b.txt']);
    expect(result.failed.map((entry) => entry.path)).toEqual(['../escape.txt']);
    expect(list).toHaveBeenCalledTimes(1);
    expect(await readWorkspaceTextFile(SESSION, 'notes/a.txt')).toBe('alpha');
    expect(await readWorkspaceTextFile(SESSION, 'notes/b.txt')).toBe('beta');
  });

  it('deletes a batch with one listing and keeps the trash copies', async () => {
    await writeWorkspaceTextFile(SESSION, 'notes/a.txt', 'alpha');
    await writeWorkspaceTextFile(SESSION, 'notes/b.txt', 'beta');
    const list = vi.spyOn(driver, 'list');

    const result = await deleteWorkspaceFiles(SESSION, [
      'notes/a.txt',
      'notes/b.txt',
      'notes/missing.txt',
    ]);

    expect(result.deleted.map((entry) => entry.path).sort()).toEqual([
      'notes/a.txt',
      'notes/b.txt',
    ]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(await listWorkspaceFiles(SESSION)).toEqual([]);
    const trash = (await driver.list(SESSION)).filter((entry) =>
      entry.path.startsWith(`${WORKSPACE_TRASH_DIR}/`)
    );
    expect(trash).toHaveLength(2);
  });

  it('refuses to read binary data as text', async () => {
    await driver.write(SESSION, 'image.bin', new Uint8Array([0, 1, 2, 3]));
    await expect(readWorkspaceTextFile(SESSION, 'image.bin')).rejects.toMatchObject({ code: 'binary' });
  });

  it('enforces the per-file size limit', async () => {
    const huge = 'x'.repeat(WORKSPACE_MAX_FILE_BYTES + 1);
    await expect(writeWorkspaceTextFile(SESSION, 'huge.txt', huge)).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('frees quota after a deletion instead of counting the trash copy', async () => {
    // Sizes are stubbed: materialising a full 200 MB workspace would only make
    // the suite slow. The point is the accounting, not the bytes.
    const perFile = WORKSPACE_MAX_FILE_BYTES;
    const count = Math.round(WORKSPACE_MAX_TOTAL_BYTES / perFile);
    const files = new Map<string, { path: string; size: number; modifiedAt: number }>();
    for (let index = 0; index < count; index++) {
      files.set(`bulk-${index}.bin`, { path: `bulk-${index}.bin`, size: perFile, modifiedAt: 0 });
    }
    driver.list = async () => [...files.values()];
    driver.read = async (_sessionId, path) => {
      const entry = files.get(path);
      return entry ? { ...entry, bytes: new Uint8Array(1) } : null;
    };
    driver.write = async (_sessionId, path, bytes) => {
      files.set(path, { path, size: bytes.byteLength, modifiedAt: 0 });
    };
    driver.remove = async (_sessionId, path) => {
      files.delete(path);
    };

    await deleteWorkspaceFile(SESSION, 'bulk-0.bin');
    const rewrite = await writeWorkspaceTextFile(SESSION, 'after-delete.txt', 'fits again');
    expect(rewrite.created).toBe(true);
    expect(files.has('after-delete.txt')).toBe(true);
    expect(files.has('bulk-0.bin')).toBe(false);
  });

  it('deletes the file even when its trash copy cannot be written', async () => {
    await writeWorkspaceTextFile(SESSION, 'notes.txt', 'keep me');
    const originalWrite = driver.write.bind(driver);
    driver.write = async (sessionId, path, bytes) => {
      if (path.startsWith(`${WORKSPACE_TRASH_DIR}/`)) {
        const error = new Error('The quota has been exceeded.');
        error.name = 'QuotaExceededError';
        throw error;
      }
      return originalWrite(sessionId, path, bytes);
    };

    const result = await deleteWorkspaceFile(SESSION, 'notes.txt');
    expect(result.path).toBe('notes.txt');
    expect(await listWorkspaceFiles(SESSION)).toEqual([]);
    await expect(readWorkspaceTextFile(SESSION, 'notes.txt')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('waits for queued writes before a read-only caller proceeds', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalWrite = driver.write.bind(driver);
    driver.write = async (sessionId, path, bytes) => {
      await gate;
      return originalWrite(sessionId, path, bytes);
    };

    const write = writeWorkspaceTextFile(SESSION, 'slow.txt', 'written');
    const idle = waitForWorkspaceIdle(SESSION);
    let idleSettled = false;
    void idle.then(() => {
      idleSettled = true;
    });
    await Promise.resolve();
    expect(idleSettled).toBe(false);

    release();
    await write;
    await idle;
    expect(await readWorkspaceTextFile(SESSION, 'slow.txt')).toBe('written');
  });

  it('does not let an in-flight write resurrect a deleted workspace', async () => {
    const write = writeWorkspaceTextFile(SESSION, 'in-flight.txt', 'data');
    const remove = deleteWorkspace(SESSION);

    await Promise.all([write, remove]);
    expect(await listWorkspaceFiles(SESSION)).toEqual([]);
  });
});

describe('workspace listing and byte access', () => {
  it('restores a batch with one listing and keeps existing local work', async () => {
    await writeWorkspaceTextFile(SESSION, 'existing.txt', 'local');
    const listSpy = vi.spyOn(driver, 'list');

    const result = await writeRestoredWorkspaceFiles(SESSION, [
      { path: 'existing.txt', bytes: new TextEncoder().encode('backup') },
      { path: 'new/a.txt', bytes: new TextEncoder().encode('a') },
      { path: 'new/b.txt', bytes: new TextEncoder().encode('b') },
      { path: '../escape.txt', bytes: new Uint8Array([1]) },
    ]);

    expect(result).toEqual({ written: 2, skipped: 1 });
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(await readWorkspaceTextFile(SESSION, 'existing.txt')).toBe('local');
    expect(await readWorkspaceTextFile(SESSION, 'new/a.txt')).toBe('a');
    expect(await readWorkspaceTextFile(SESSION, 'new/b.txt')).toBe('b');
  });
});

describe('workspace service limits and storage errors', () => {
  it('maps both browser quota error names from every driver operation', async () => {
    for (const name of ['QuotaExceededError', 'NS_ERROR_DOM_QUOTA_REACHED']) {
      const failure = Object.assign(new Error('storage full'), { name });
      const originalWrite = driver.write.bind(driver);
      const originalList = driver.list.bind(driver);
      const originalRead = driver.read.bind(driver);

      driver.write = async () => {
        throw failure;
      };
      await expect(writeWorkspaceTextFile(SESSION, 'quota.txt', 'x')).rejects.toMatchObject({
        code: 'quota',
      });
      driver.write = originalWrite;

      driver.list = async () => {
        throw failure;
      };
      await expect(listWorkspaceFiles(SESSION)).rejects.toMatchObject({ code: 'quota' });
      driver.list = originalList;

      driver.read = async () => {
        throw failure;
      };
      await expect(readWorkspaceFileBytes(SESSION, 'quota.bin')).rejects.toMatchObject({
        code: 'quota',
      });
      driver.read = originalRead;
    }
  });

  it('enforces the file-count limit while still allowing overwrites at the cap', async () => {
    const entries = Array.from({ length: WORKSPACE_MAX_FILES }, (_, index) => ({
      path: index === 0 ? 'existing.txt' : `file-${index}.txt`,
      size: 1,
      modifiedAt: 0,
    }));
    driver.list = async () => entries;

    await expect(writeWorkspaceTextFile(SESSION, 'new.txt', 'x')).rejects.toMatchObject({
      code: 'limit',
    });
    const overwrite = await writeWorkspaceTextFile(SESSION, 'existing.txt', 'x');
    expect(overwrite).toMatchObject({ path: 'existing.txt', created: false, changed: true });
  });

  it('does not count internal trash files against the file or byte limits', async () => {
    driver.list = async () =>
      Array.from({ length: WORKSPACE_MAX_FILES }, (_, index) => ({
        path: `${WORKSPACE_TRASH_DIR}/old-${index}.txt`,
        size: WORKSPACE_MAX_FILE_BYTES,
        modifiedAt: 0,
      }));

    const fresh = await writeWorkspaceTextFile(SESSION, 'fresh.txt', 'ok');
    expect(fresh).toMatchObject({ path: 'fresh.txt', created: true, changed: true });
  });

  it('prunes trash copies down to the documented cap', async () => {
    const count = WORKSPACE_TRASH_KEEP + 5;
    for (let index = 0; index < count; index++) {
      await driver.write(SESSION, `old-${index}.txt`, new Uint8Array([index]));
    }
    for (let index = 0; index < count; index++) {
      await deleteWorkspaceFile(SESSION, `old-${index}.txt`);
    }

    const trash = (await driver.list(SESSION)).filter((entry) =>
      entry.path.startsWith(`${WORKSPACE_TRASH_DIR}/`)
    );
    expect(trash).toHaveLength(WORKSPACE_TRASH_KEEP);
    expect(await listWorkspaceFiles(SESSION)).toEqual([]);
  });

  it('holds the trash byte budget even though trash is outside the workspace limits', async () => {
    // Trash is excluded from the workspace cap (so a full workspace can still be
    // emptied), which is exactly why it needs its own byte budget. The stored
    // sizes are stubbed so the test does not have to allocate tens of megabytes.
    await driver.write(SESSION, 'doomed.bin', new Uint8Array([1, 2, 3]));
    const trashEntry = (index: number) => ({
      path: `${WORKSPACE_TRASH_DIR}/${String(index).padStart(14, '0')}_${index}.bin`,
      size: Math.ceil(WORKSPACE_TRASH_MAX_BYTES / 2) + 1,
      modifiedAt: 0,
    });
    const existingTrash = [trashEntry(1), trashEntry(2), trashEntry(3)];
    driver.list = async () => existingTrash;

    const removed: string[] = [];
    driver.remove = async (_sessionId: string, path: string) => {
      removed.push(path);
    };

    await deleteWorkspaceFile(SESSION, 'doomed.bin');

    // Each entry alone is over half the budget, so only the newest survives:
    // the prune frees space for the incoming copy, oldest first.
    expect(removed.filter((path) => path.startsWith(`${WORKSPACE_TRASH_DIR}/`))).toEqual([
      existingTrash[0].path,
      existingTrash[1].path,
    ]);
  });

  it('prunes enough trash slots for the full batch delete and deduplicates paths', async () => {
    const existingTrash = Array.from({ length: WORKSPACE_TRASH_KEEP }, (_, index) => ({
      path: `${WORKSPACE_TRASH_DIR}/${String(index).padStart(14, '0')}_${index}.txt`,
      size: 1,
      modifiedAt: 0,
    }));
    const files = ['a.txt', 'b.txt', 'c.txt'];
    for (const name of files) {
      await driver.write(SESSION, name, new Uint8Array([1]));
    }
    const originalList = driver.list.bind(driver);
    driver.list = async (sessionId) => [...existingTrash, ...(await originalList(sessionId))];

    const result = await deleteWorkspaceFiles(SESSION, ['a.txt', './a.txt', 'b.txt', 'c.txt']);
    expect(result.deleted.map((d) => d.path)).toEqual(['a.txt', 'b.txt', 'c.txt']);

    const remainingTrash = (await originalList(SESSION)).filter((e) =>
      e.path.startsWith(`${WORKSPACE_TRASH_DIR}/`)
    );
    expect(remainingTrash).toHaveLength(3);
  });

  it('skips files that would exceed readAllWorkspaceTextFiles budget', async () => {
    await writeWorkspaceTextFile(SESSION, 'a.txt', '123456');
    await writeWorkspaceTextFile(SESSION, 'b.txt', '1234567890');

    const result = await readAllWorkspaceTextFiles(SESSION, 10);
    expect(result.files.map((f) => f.path)).toEqual(['a.txt']);
    expect(result.totalBytes).toBe(6);
    expect(result.skipped).toBe(1);
  });
});
