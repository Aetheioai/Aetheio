/**
 * workspaceService.ts — the single API every workspace consumer uses.
 *
 * Responsibilities:
 *  • normalise and validate paths before they reach a driver
 *  • enforce every quota in one place
 *  • serialise mutations per chat so parallel tool calls cannot lose writes
 *  • keep deleted files recoverable in an internal trash folder
 *  • keep binary detection and byte/string conversion out of the tools
 */
import { IdbWorkspaceDriver } from './drivers/idbDriver';
import { HybridWorkspaceDriver, hasLocalFolders } from './drivers/nativeDriver';
import { isLocalSession } from '../native/localFolders';
import {
  WORKSPACE_MAX_FILE_BYTES,
  WORKSPACE_MAX_FILES,
  WORKSPACE_MAX_TOTAL_BYTES,
  WORKSPACE_TRASH_DIR,
  WORKSPACE_TRASH_KEEP,
  WORKSPACE_TRASH_MAX_BYTES,
  type WorkspaceDriver,
  type WorkspaceDriverEntry,
  type WorkspaceEditResult,
  type WorkspaceFileEntry,
  type WorkspaceTextFile,
  type WorkspaceWriteResult,
} from './types';
import {
  isInternalWorkspacePath,
  normalizeWorkspacePath,
  workspaceBasename,
  WorkspacePathError,
} from './paths';

type WorkspaceErrorCode =
  | 'invalid_session'
  | 'invalid_path'
  | 'not_found'
  | 'binary'
  | 'too_large'
  | 'limit'
  | 'no_match'
  | 'ambiguous'
  | 'quota'
  | 'storage';

export class WorkspaceFsError extends Error {
  constructor(
    public readonly code: WorkspaceErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'WorkspaceFsError';
  }
}

let driverOverride: WorkspaceDriver | null = null;
let driverPromise: Promise<WorkspaceDriver> | null = null;

export function setWorkspaceDriverForTests(driver: WorkspaceDriver | null): void {
  driverOverride = driver;
  driverPromise = null;
}

async function createDefaultDriver(): Promise<WorkspaceDriver> {
  // In the desktop app a chat may be attached to a real folder; the hybrid
  // driver routes that chat there and everything else to the IndexedDB store.
  if (hasLocalFolders()) {
    const hybrid = new HybridWorkspaceDriver();
    await hybrid.init();
    return hybrid;
  }
  try {
    const idb = new IdbWorkspaceDriver();
    await idb.init();
    return idb;
  } catch (error) {
    console.error('[workspace] no usable local storage backend:', error);
    throw new WorkspaceFsError(
      'storage',
      'The app could not open local workspace storage. Check that storage is allowed and not full.'
    );
  }
}

async function getDriver(): Promise<WorkspaceDriver> {
  if (driverOverride) return driverOverride;
  if (!driverPromise) {
    driverPromise = createDefaultDriver().catch((error) => {
      driverPromise = null;
      throw error;
    });
  }
  return driverPromise;
}

/**
 * Human byte size for limit messages, in the same decimal units the limits are
 * declared in (20_000_000 → "20 MB", 512_000 → "512 KB") so the number in the
 * message is the number in the constant. GB comes from 1024-style displays,
 * which would call the 20 MB limit "19.1 MB".
 */
function formatSize(bytes: number): string {
  if (bytes < 1_000) return `${Math.round(bytes)} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
  const mb = bytes / 1_000_000;
  // Exact limits stay round ("20 MB"); a real overshoot keeps its decimal
  // ("23.4 MB") instead of silently reading as the limit itself.
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

function requireSession(sessionId: unknown): string {
  // Trim here, not just in the check: the id is a storage key, and a padded
  // `"  chat_1  "` must not open a second workspace beside `"chat_1"`.
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) {
    throw new WorkspaceFsError(
      'invalid_session',
      'No active chat workspace. Send a message in this chat first, then try again.'
    );
  }
  return id;
}

function validatePath(path: unknown): string {
  try {
    return normalizeWorkspacePath(path);
  } catch (error) {
    if (error instanceof WorkspacePathError) {
      throw new WorkspaceFsError('invalid_path', error.message);
    }
    throw error;
  }
}

const QUOTA_MESSAGE =
  'Local storage is full. Delete unused workspace files or clear old files in Settings, then try again.';

function isQuotaError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

function mapStorageError(error: unknown): never {
  if (error instanceof WorkspaceFsError) throw error;
  if (isQuotaError(error)) throw new WorkspaceFsError('quota', QUOTA_MESSAGE);
  throw error;
}

/** Friendly message for a per-file batch failure, without aborting the batch. */
function storageErrorMessage(error: unknown): string {
  if (isQuotaError(error)) return QUOTA_MESSAGE;
  return error instanceof Error ? error.message : String(error);
}

// ── Mutation serialisation ───────────────────────────────────────────
// Tool calls in one model pass execute concurrently. Without this queue two
// writes to the same chat could both read the old tree and one would vanish.

const workspaceLocks = new Map<string, Promise<unknown>>();

function withWorkspaceLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const previous = workspaceLocks.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  workspaceLocks.set(sessionId, next);
  void next
    .finally(() => {
      if (workspaceLocks.get(sessionId) === next) workspaceLocks.delete(sessionId);
    })
    .catch(() => {});
  return next;
}

/**
 * Waits for mutations already queued for a chat. Read-only tools use this so a
 * read issued in the same model pass as a write sees the written file.
 *
 * This is a queue drain, not a barrier: it only waits for writes that were
 * *already* enqueued. Tool calls in one pass run concurrently, so the guarantee
 * holds when the model emits the write before the read (the usual order) — a
 * read that starts first still sees the pre-write bytes.
 */
export async function waitForWorkspaceIdle(sessionId: string): Promise<void> {
  const id = requireSession(sessionId);
  let pending = workspaceLocks.get(id);
  while (pending) {
    await pending.catch(() => undefined);
    const current = workspaceLocks.get(id);
    if (current === pending) break;
    pending = current;
  }
}

// ── Text helpers ─────────────────────────────────────────────────────

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

function assertReadableText(bytes: Uint8Array, path: string): string {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8_192));
  if (sample.includes(0)) {
    throw new WorkspaceFsError(
      'binary',
      `"${path}" is a binary file. Workspace tools read UTF-8 text only; preview the workspace to view it.`
    );
  }
  return decodeUtf8(bytes);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count++;
    index = found + needle.length;
  }
  return count;
}

// ── Reads ────────────────────────────────────────────────────────────

export async function listWorkspaceFiles(sessionId: string): Promise<WorkspaceFileEntry[]> {
  const id = requireSession(sessionId);
  const driver = await getDriver();
  try {
    const entries = await driver.list(id);
    return entries
      .filter((entry) => !isInternalWorkspacePath(entry.path))
      .map(({ path, size, modifiedAt }) => ({ path, size, modifiedAt }))
      .sort((a, b) => a.path.localeCompare(b.path));
  } catch (error) {
    mapStorageError(error);
  }
}

export async function readWorkspaceFileBytes(
  sessionId: string,
  path: string
): Promise<Uint8Array | null> {
  const id = requireSession(sessionId);
  const safePath = validatePath(path);
  const driver = await getDriver();
  try {
    return (await driver.read(id, safePath))?.bytes ?? null;
  } catch (error) {
    mapStorageError(error);
  }
}

export async function readWorkspaceTextFile(sessionId: string, path: string): Promise<string> {
  const safePath = validatePath(path);
  const bytes = await readWorkspaceFileBytes(sessionId, safePath);
  if (!bytes) {
    throw new WorkspaceFsError(
      'not_found',
      `"${safePath}" does not exist. Check the workspace files and use an existing path.`
    );
  }
  return assertReadableText(bytes, safePath);
}

/**
 * Reads every text file for preview/run in one pass. Binary files are skipped
 * rather than failing the whole operation, and the byte budget prevents a
 * large workspace from being copied into an iframe.
 */
export async function readAllWorkspaceTextFiles(
  sessionId: string,
  budgetBytes = 3_000_000,
  prioritizePaths: string[] = []
): Promise<{ files: WorkspaceTextFile[]; skipped: number; totalBytes: number }> {
  const id = requireSession(sessionId);
  const entries = await listWorkspaceFiles(id);
  const driver = await getDriver();
  const files: WorkspaceTextFile[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let totalBytes = 0;

  const entriesByPath = new Map(entries.map((entry) => [entry.path, entry]));
  const ordered = [
    ...prioritizePaths
      .map((path) => {
        try {
          return normalizeWorkspacePath(path);
        } catch {
          return null;
        }
      })
      .filter((path): path is string => Boolean(path)),
    ...entries.map((entry) => entry.path),
  ];

  const uniquePaths: string[] = [];
  for (const path of ordered) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (entriesByPath.has(path)) uniquePaths.push(path);
  }

  const READ_BATCH = 8;
  for (let i = 0; i < uniquePaths.length && totalBytes < budgetBytes; i += READ_BATCH) {
    const batch = uniquePaths.slice(i, i + READ_BATCH);
    let results: Array<{ path: string; stored: (WorkspaceDriverEntry & { bytes: Uint8Array }) | null }>;
    try {
      results = await Promise.all(
        batch.map(async (path) => ({ path, stored: await driver.read(id, path) }))
      );
    } catch (error) {
      mapStorageError(error);
    }
    for (const { path, stored } of results) {
      if (totalBytes >= budgetBytes) break;
      if (!stored) continue;
      const sample = stored.bytes.subarray(0, Math.min(stored.bytes.length, 8_192));
      if (sample.includes(0)) {
        skipped++;
        continue;
      }
      if (totalBytes + stored.bytes.byteLength > budgetBytes) {
        skipped++;
        continue;
      }
      const content = decodeUtf8(stored.bytes);
      files.push({ path, content });
      totalBytes += stored.bytes.byteLength;
    }
  }

  return { files, skipped, totalBytes };
}

// ── Writes ───────────────────────────────────────────────────────────

async function assertWorkspaceSpace(
  driver: WorkspaceDriver,
  sessionId: string,
  path: string,
  byteLength: number
): Promise<WorkspaceDriverEntry | undefined> {
  const allEntries = await driver.list(sessionId);
  const publicEntries = allEntries.filter((entry) => !isInternalWorkspacePath(entry.path));
  const existing = publicEntries.find((entry) => entry.path === path);

  // An attached folder is the user's own project: its size and file count are
  // theirs, not a quota this app set.
  if (isLocalSession(sessionId)) return existing;

  if (!existing && publicEntries.length >= WORKSPACE_MAX_FILES) {
    throw new WorkspaceFsError(
      'limit',
      `This workspace has reached its ${WORKSPACE_MAX_FILES}-file limit. Delete files that are no longer needed before adding more.`
    );
  }

  const totalBytes = publicEntries.reduce((sum, entry) => sum + entry.size, 0);
  const projected = totalBytes - (existing?.size ?? 0) + byteLength;
  if (projected > WORKSPACE_MAX_TOTAL_BYTES) {
    throw new WorkspaceFsError(
      'limit',
      `This workspace is at its ${formatSize(WORKSPACE_MAX_TOTAL_BYTES)} limit ` +
        `(${formatSize(totalBytes)} across ${publicEntries.length} files). ` +
        `Writing this file needs ${formatSize(byteLength)}. ` +
        'Delete files that are no longer needed, or write a smaller file.'
    );
  }
  return existing;
}

async function writeTextUnlocked(
  driver: WorkspaceDriver,
  sessionId: string,
  path: string,
  encoded: Uint8Array
): Promise<WorkspaceWriteResult> {
  const byteLength = encoded.byteLength;
  const existing = await assertWorkspaceSpace(driver, sessionId, path, byteLength);

  if (existing) {
    const previous = await driver.read(sessionId, path);
    if (previous && bytesEqual(previous.bytes, encoded)) {
      return { path, created: false, changed: false, size: byteLength };
    }
  }

  await driver.write(sessionId, path, encoded);
  return { path, created: !existing, changed: true, size: byteLength };
}

export async function writeWorkspaceTextFile(
  sessionId: string,
  path: string,
  content: string
): Promise<WorkspaceWriteResult> {
  const id = requireSession(sessionId);
  const safePath = validatePath(path);
  if (typeof content !== 'string') {
    throw new WorkspaceFsError('invalid_path', 'File content must be a string.');
  }
  const encoded = textEncoder.encode(content);
  const byteLength = encoded.byteLength;
  if (byteLength > WORKSPACE_MAX_FILE_BYTES) {
    throw new WorkspaceFsError(
      'too_large',
      `"${safePath}" is ${formatSize(byteLength)}; the per-file limit is ${formatSize(
        WORKSPACE_MAX_FILE_BYTES
      )}. Split it into smaller files.`
    );
  }

  return withWorkspaceLock(id, async () => {
    const driver = await getDriver();
    try {
      return await writeTextUnlocked(driver, id, safePath, encoded);
    } catch (error) {
      mapStorageError(error);
    }
  });
}

/**
 * Byte-level write used by backup restore (and future binary tools). The
 * public text tools stay UTF-8 only; the storage layer is binary-safe so a
 * restored archive does not have to round-trip through text.
 */
export async function writeWorkspaceFileBytes(
  sessionId: string,
  path: string,
  bytes: Uint8Array,
  options: { overwrite?: boolean } = {}
): Promise<{ path: string; written: boolean; size: number }> {
  const id = requireSession(sessionId);
  const safePath = validatePath(path);
  if (!(bytes instanceof Uint8Array)) {
    throw new WorkspaceFsError('invalid_path', 'File bytes must be a Uint8Array.');
  }
  if (bytes.byteLength > WORKSPACE_MAX_FILE_BYTES) {
    throw new WorkspaceFsError(
      'too_large',
      `"${safePath}" is ${formatSize(bytes.byteLength)}; the per-file limit is ${formatSize(
        WORKSPACE_MAX_FILE_BYTES
      )}. Split it into smaller files.`
    );
  }

  return withWorkspaceLock(id, async () => {
    const driver = await getDriver();
    try {
      const existing = await assertWorkspaceSpace(driver, id, safePath, bytes.byteLength);
      if (existing && options.overwrite === false) {
        return { path: safePath, written: false, size: existing.size };
      }
      await driver.write(id, safePath, bytes);
      return { path: safePath, written: true, size: bytes.byteLength };
    } catch (error) {
      mapStorageError(error);
    }
  });
}

interface WorkspaceBatchWriteResult {
  written: Array<{ path: string; size: number }>;
  failed: Array<{ path: string; error: string }>;
}

/**
 * Writes several files under one lock and one workspace listing.
 *
 * The Python sandbox can save dozens of generated files in one run; calling
 * `writeWorkspaceFileBytes` per file re-listed the whole workspace each time.
 * This keeps the same quota rules while making the walk O(1) in listing count.
 */
export async function writeWorkspaceFilesBytes(
  sessionId: string,
  files: readonly { path: string; bytes: Uint8Array }[],
  signal?: AbortSignal
): Promise<WorkspaceBatchWriteResult> {
  const id = requireSession(sessionId);
  const written: Array<{ path: string; size: number }> = [];
  const failed: Array<{ path: string; error: string }> = [];
  if (files.length === 0) return { written, failed };

  return withWorkspaceLock(id, async () => {
    const driver = await getDriver();
    let allEntries: WorkspaceDriverEntry[];
    try {
      allEntries = await driver.list(id);
    } catch (error) {
      mapStorageError(error);
    }
    const publicEntries = allEntries.filter((entry) => !isInternalWorkspacePath(entry.path));
    const existing = new Map(publicEntries.map((entry) => [entry.path, entry.size]));
    let totalBytes = publicEntries.reduce((sum, entry) => sum + entry.size, 0);
    let fileCount = publicEntries.length;
    const local = isLocalSession(id);

    for (const file of files) {
      signal?.throwIfAborted();
      let safePath: string;
      try {
        safePath = validatePath(file.path);
      } catch (error) {
        failed.push({ path: file.path, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (!(file.bytes instanceof Uint8Array)) {
        failed.push({ path: safePath, error: 'File bytes must be a Uint8Array.' });
        continue;
      }
      if (file.bytes.byteLength > WORKSPACE_MAX_FILE_BYTES) {
        failed.push({
          path: safePath,
          error: `"${safePath}" is ${formatSize(file.bytes.byteLength)}; the per-file limit is ${formatSize(WORKSPACE_MAX_FILE_BYTES)}.`,
        });
        continue;
      }
      const previous = existing.get(safePath);
      if (!local) {
        if (previous === undefined && fileCount >= WORKSPACE_MAX_FILES) {
          failed.push({
            path: safePath,
            error: `This workspace has reached its ${WORKSPACE_MAX_FILES}-file limit.`,
          });
          continue;
        }
        const projected = totalBytes - (previous ?? 0) + file.bytes.byteLength;
        if (projected > WORKSPACE_MAX_TOTAL_BYTES) {
          failed.push({
            path: safePath,
            error: `This workspace is at its ${formatSize(WORKSPACE_MAX_TOTAL_BYTES)} limit.`,
          });
          continue;
        }
      }
      try {
        await driver.write(id, safePath, file.bytes);
      } catch (error) {
        failed.push({ path: safePath, error: storageErrorMessage(error) });
        continue;
      }
      if (previous === undefined) fileCount += 1;
      totalBytes = totalBytes - (previous ?? 0) + file.bytes.byteLength;
      existing.set(safePath, file.bytes.byteLength);
      written.push({ path: safePath, size: file.bytes.byteLength });
    }

    return { written, failed };
  });
}

/**
 * Backup-restore write path: many files into one chat under a single lock,
 * with one listing. `writeWorkspaceFileBytes` lists the whole workspace on
 * every call, which turns a restore of n files into n full walks (quadratic —
 * a chat with a few hundred files takes minutes). Merge-only: an existing
 * local file wins, matching the archive's policy.
 */
export async function writeRestoredWorkspaceFiles(
  sessionId: string,
  files: readonly { path: string; bytes: Uint8Array }[]
): Promise<{ written: number; skipped: number }> {
  const id = requireSession(sessionId);
  const enforceQuota = !isLocalSession(id);
  const prepared: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const file of files) {
    if (!(file.bytes instanceof Uint8Array)) continue;
    if (enforceQuota && file.bytes.byteLength > WORKSPACE_MAX_FILE_BYTES) continue;
    let safePath: string;
    try {
      safePath = validatePath(file.path);
    } catch {
      continue;
    }
    prepared.push({ path: safePath, bytes: file.bytes });
  }
  if (prepared.length === 0) return { written: 0, skipped: 0 };

  return withWorkspaceLock(id, async () => {
    const driver = await getDriver();
    try {
      const existing = new Map<string, number>();
      let totalBytes = 0;
      for (const entry of await driver.list(id)) {
        if (isInternalWorkspacePath(entry.path)) continue;
        existing.set(entry.path, entry.size);
        totalBytes += entry.size;
      }

      let written = 0;
      let skipped = 0;
      for (const file of prepared) {
        if (existing.has(file.path)) {
          skipped++;
          continue;
        }
        if (
          enforceQuota &&
          (existing.size >= WORKSPACE_MAX_FILES || totalBytes + file.bytes.byteLength > WORKSPACE_MAX_TOTAL_BYTES)
        ) {
          skipped++;
          continue;
        }
        await driver.write(id, file.path, file.bytes);
        existing.set(file.path, file.bytes.byteLength);
        totalBytes += file.bytes.byteLength;
        written++;
      }
      return { written, skipped };
    } catch (error) {
      mapStorageError(error);
    }
  });
}

export async function editWorkspaceTextFile(
  sessionId: string,
  path: string,
  oldString: string,
  newString: string,
  replaceAll = false
): Promise<WorkspaceEditResult> {
  const id = requireSession(sessionId);
  const safePath = validatePath(path);
  if (typeof oldString !== 'string' || typeof newString !== 'string') {
    throw new WorkspaceFsError('invalid_path', 'old_string and new_string must be strings.');
  }
  if (!oldString) {
    throw new WorkspaceFsError('no_match', 'old_string is empty. Provide the exact text to replace.');
  }
  if (oldString === newString) {
    throw new WorkspaceFsError('no_match', 'old_string and new_string are identical; nothing to change.');
  }

  return withWorkspaceLock(id, async () => {
    const driver = await getDriver();
    try {
      const current = await readWorkspaceTextFile(id, safePath);
      const occurrences = countOccurrences(current, oldString);
      if (occurrences === 0) {
        throw new WorkspaceFsError(
          'no_match',
          `old_string was not found in "${safePath}". Read the file again and copy the exact text, including whitespace.`
        );
      }
      if (occurrences > 1 && !replaceAll) {
        throw new WorkspaceFsError(
          'ambiguous',
          `old_string appears ${occurrences} times in "${safePath}". Include more surrounding text to make it unique, or pass replace_all: true to change every occurrence.`
        );
      }

      const matchIndex = current.indexOf(oldString);
      const next = replaceAll
        ? current.split(oldString).join(newString)
        : current.slice(0, matchIndex) + newString + current.slice(matchIndex + oldString.length);
      const encoded = textEncoder.encode(next);
      const byteLength = encoded.byteLength;
      if (byteLength > WORKSPACE_MAX_FILE_BYTES) {
        throw new WorkspaceFsError(
          'too_large',
          `The edited file would be ${formatSize(byteLength)}; the per-file limit is ${formatSize(
            WORKSPACE_MAX_FILE_BYTES
          )}.`
        );
      }
      await writeTextUnlocked(driver, id, safePath, encoded);
      return {
        path: safePath,
        replacements: replaceAll ? occurrences : 1,
        size: byteLength,
      };
    } catch (error) {
      mapStorageError(error);
    }
  });
}

// ── Deletes & trash ──────────────────────────────────────────────────

/**
 * Keeps soft-deleted copies inside a bounded budget. Trash is deliberately
 * excluded from the workspace file/byte limits so a full workspace can always
 * be emptied, which means the trash folder needs its own cap: without one, a
 * handful of deleted 20 MB reports would occupy space that no limit accounts
 * for.
 *
 * `incomingBytes` is the copy about to be written, so the budget holds *after*
 * the new entry lands rather than one delete late.
 */
async function pruneTrash(
  driver: WorkspaceDriver,
  sessionId: string,
  incomingBytes = 0,
  listed?: WorkspaceDriverEntry[],
  incomingCount = 1
): Promise<void> {
  const entries = listed ?? (await driver.list(sessionId));
  const trash = entries
    .filter((entry) => entry.path.startsWith(`${WORKSPACE_TRASH_DIR}/`))
    .sort((a, b) => a.path.localeCompare(b.path));

  let count = trash.length;
  let bytes = trash.reduce((sum, entry) => sum + entry.size, 0);
  let index = 0;
  // Oldest first (paths start with a zero-padded timestamp).
  while (
    index < trash.length &&
    (count + incomingCount > WORKSPACE_TRASH_KEEP || bytes + incomingBytes > WORKSPACE_TRASH_MAX_BYTES)
  ) {
    const entry = trash[index];
    await driver.remove(sessionId, entry.path).catch(() => {});
    count -= 1;
    bytes -= entry.size;
    index += 1;
  }
}

export async function deleteWorkspaceFile(
  sessionId: string,
  path: string
): Promise<{ path: string; size: number }> {
  const id = requireSession(sessionId);
  const safePath = validatePath(path);

  return withWorkspaceLock(id, async () => {
    const driver = await getDriver();
    try {
      const existing = await driver.read(id, safePath);
      if (!existing) {
        throw new WorkspaceFsError(
          'not_found',
          `"${safePath}" does not exist. Check the workspace files and use an existing path.`
        );
      }
      const stamp = String(Date.now()).padStart(14, '0');
      const random = Math.random().toString(36).slice(2, 8);
      const trashPath = `${WORKSPACE_TRASH_DIR}/${stamp}_${random}_${workspaceBasename(safePath)}`;
      try {
        // Make room first: a copy that cannot fit the trash budget would only
        // be pruned by the next delete, so free the space it needs now.
        await pruneTrash(driver, id, existing.bytes.byteLength);
      } catch {
        // Pruning is best-effort; the delete still has to go through.
      }
      try {
        await driver.write(id, trashPath, existing.bytes);
      } catch {
        // The deletion itself must succeed even when the trash copy cannot be
        // written; otherwise a full workspace cannot be emptied.
      }
      await driver.remove(id, safePath);
      return { path: safePath, size: existing.size };
    } catch (error) {
      mapStorageError(error);
    }
  });
}

interface WorkspaceBatchDeleteResult {
  deleted: Array<{ path: string; size: number }>;
  failed: Array<{ path: string; error: string }>;
}

/**
 * Deletes several files under one lock and one listing.
 *
 * Recursive deletes previously called `deleteWorkspaceFile` per path, and each
 * call re-listed the whole workspace (including trash) to prune it. This keeps
 * the same trash budget while making a folder delete a single walk.
 */
export async function deleteWorkspaceFiles(
  sessionId: string,
  paths: readonly string[],
  signal?: AbortSignal
): Promise<WorkspaceBatchDeleteResult> {
  const id = requireSession(sessionId);
  const deleted: Array<{ path: string; size: number }> = [];
  const failed: Array<{ path: string; error: string }> = [];
  if (paths.length === 0) return { deleted, failed };

  return withWorkspaceLock(id, async () => {
    const driver = await getDriver();
    let listed: WorkspaceDriverEntry[];
    try {
      listed = await driver.list(id);
    } catch (error) {
      mapStorageError(error);
    }
    const entries = new Map(listed.map((entry) => [entry.path, entry]));
    const pending: Array<{ path: string; size: number }> = [];
    const seen = new Set<string>();
    let incomingBytes = 0;

    for (const rawPath of paths) {
      signal?.throwIfAborted();
      let safePath: string;
      try {
        safePath = validatePath(rawPath);
      } catch (error) {
        failed.push({ path: rawPath, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (isInternalWorkspacePath(safePath) || seen.has(safePath)) continue;
      seen.add(safePath);
      const entry = entries.get(safePath);
      if (!entry) continue;
      pending.push({ path: safePath, size: entry.size });
      incomingBytes += entry.size;
    }

    if (pending.length === 0) return { deleted, failed };

    try {
      await pruneTrash(driver, id, incomingBytes, listed, pending.length);
    } catch {
      // Pruning is best-effort; deletion still has to go through.
    }

    for (const item of pending) {
      signal?.throwIfAborted();
      // Read one file at a time: a recursive delete can cover a whole folder,
      // and holding every byte at once would spike memory in the browser.
      let stored: (WorkspaceDriverEntry & { bytes: Uint8Array }) | null;
      try {
        stored = await driver.read(id, item.path);
      } catch (error) {
        failed.push({ path: item.path, error: storageErrorMessage(error) });
        continue;
      }
      if (!stored) continue;
      const stamp = String(Date.now()).padStart(14, '0');
      const random = Math.random().toString(36).slice(2, 8);
      const trashPath = `${WORKSPACE_TRASH_DIR}/${stamp}_${random}_${workspaceBasename(item.path)}`;
      try {
        await driver.write(id, trashPath, stored.bytes);
      } catch {
        // A full trash folder must not block emptying the workspace.
      }
      try {
        await driver.remove(id, item.path);
        deleted.push({ path: item.path, size: item.size });
      } catch (error) {
        failed.push({ path: item.path, error: storageErrorMessage(error) });
      }
    }

    return { deleted, failed };
  });
}

export async function deleteWorkspace(sessionId: string): Promise<void> {
  const id = requireSession(sessionId);
  return withWorkspaceLock(id, async () => {
    const driver = await getDriver();
    try {
      await driver.deleteWorkspace(id);
    } catch (error) {
      mapStorageError(error);
    }
  });
}

