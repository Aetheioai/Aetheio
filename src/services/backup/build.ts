import { strToU8, Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { APP_BUILD_ID } from '../../version';
import type { ChatMessage, ChatSession } from '../../types';
import { useLanguageStore } from '../../store/useLanguageStore';
import { useChatStore } from '../../store/useChatStore';
import { useByokStore } from '../../store/useByokStore';
import { useSearchStore } from '../../store/useSearchStore';
import { useContextStore, type ContextSettings } from '../../store/useContextStore';
import { useProjectStore } from '../../store/useProjectStore';
import { dbService } from '../supabaseService';
import { localFileService } from '../localFileService';
import { isLocalSession } from '../native/localFolders';
import { listWorkspaceFiles, readWorkspaceFileBytes } from '../workspace/workspaceService';
import {
  BACKUP_ARCHIVE_FORMAT,
  BACKUP_ARCHIVE_LIMITS,
  BACKUP_ARCHIVE_VERSION,
  type ArchivedProject,
  type BackupCounts,
  type BackupManifest,
  type BackupPreferences,
} from './schema';
import { mapWithConcurrency, mapOrdered } from './concurrency';

const jsonBytes = (value: unknown): Uint8Array => strToU8(JSON.stringify(value));

/** Already-compressed formats gain nothing from deflate. */
const STORE_EXTENSIONS = new Set([
  'avif', 'bmp', 'docx', 'gif', 'gz', 'heic', 'ico', 'jpeg', 'jpg', 'm4a', 'mkv', 'mov',
  'mp3', 'mp4', 'ogg', 'pdf', 'png', 'pptx', 'tif', 'tiff', 'webm', 'webp', 'xlsx', 'zip',
]);

interface ZipEntry {
  name: string;
  bytes?: Uint8Array;
  parts?: AsyncIterable<Uint8Array>;
  store?: boolean;
}

/**
 * Writes the archive incrementally so peak memory is one input file plus a
 * 16 MB output buffer, instead of every input file plus the finished archive.
 */
async function zipArchive(entries: AsyncIterable<ZipEntry>): Promise<Blob> {
  const parts: BlobPart[] = [];
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let failure: Error | null = null;
  let finished = false;
  let lastYield = performance.now();

  const flush = () => {
    if (pending.length === 0) return;
    parts.push(new Blob(pending));
    pending = [];
    pendingBytes = 0;
  };

  const stream = new Zip((err, chunk, final) => {
    if (err) {
      failure = err;
      return;
    }
    if (chunk) {
      pending.push(chunk);
      pendingBytes += chunk.byteLength;
      if (pendingBytes >= 16 * 1024 * 1024) flush();
    }
    if (final) finished = true;
  });

  for await (const entry of entries) {
    if (failure) throw failure;
    const file = entry.store
      ? new ZipPassThrough(entry.name)
      : new ZipDeflate(entry.name, { level: 1 });
    stream.add(file);
    if (entry.parts) {
      for await (const chunk of entry.parts) {
        if (chunk.byteLength > 0) file.push(chunk);
      }
      file.push(new Uint8Array(0), true);
    } else {
      file.push(entry.bytes ?? new Uint8Array(0), true);
    }
    if (failure) throw failure;
    if (performance.now() - lastYield > 40) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }

  stream.end();
  if (failure) throw failure;
  if (!finished) throw new Error('ZIP writer did not finish');
  flush();
  return new Blob(parts, { type: 'application/zip' });
}

function storesWithoutCompression(path: string): boolean {
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  return STORE_EXTENSIONS.has(extension);
}

function readContextSettings(): ContextSettings {
  const s = useContextStore.getState();
  return {
    contextWindowPreset: s.contextWindowPreset,
    customContextTokens: s.customContextTokens,
  };
}

function collectPreferences(): BackupPreferences {
  const chat = useChatStore.getState();
  const byok = useByokStore.getState();
  const search = useSearchStore.getState();

  return {
    language: useLanguageStore.getState().language,
    chat: {
      webSearchOn: chat.webSearchOn,
      selectedInteractiveModel: chat.selectedInteractiveModel,
      reasoningLevel: chat.reasoningLevel,
    },
    context: readContextSettings(),
    byok: {
      favorites: byok.favorites,
      customProviders: byok.customProviders,
      customModelsByProvider: byok.customModelsByProvider,
      selectedModelByProvider: byok.selectedModelByProvider,
    },
    search: {
      engine: search.engine,
      maxResults: search.maxResults,
    },
  };
}

type Attachment = NonNullable<ChatMessage['file']>;

/**
 * Archives keep one copy of each attachment: `base64`, never the same bytes
 * again inside a data: URL. Legacy attachments still in the file store are
 * pulled here so the archive stays portable.
 */
async function compactAttachment(messageId: string, file: Attachment, index: number): Promise<Attachment> {
  const dataUrl = typeof file.url === 'string' && file.url.startsWith('data:') ? file.url : '';
  let base64 = file.base64;
  if (!base64 && dataUrl) {
    const comma = dataUrl.indexOf(',');
    if (comma >= 0) base64 = dataUrl.slice(comma + 1);
  }
  if (!base64) {
    try {
      base64 = (await localFileService.getFileLocally(messageId, index)) || undefined;
    } catch {}
  }
  if (!base64) {
    return typeof file.url === 'string' && file.url.startsWith('blob:') ? { ...file, url: undefined } : file;
  }
  const externalUrl =
    typeof file.url === 'string' && !file.url.startsWith('data:') && !file.url.startsWith('blob:')
      ? file.url
      : undefined;
  return { ...file, base64, url: externalUrl };
}

async function messagesForBackup(
  sessionId: string
): Promise<{ messages: ChatMessage[]; failed: boolean }> {
  try {
    const messages = (await dbService.getMessages(sessionId, { skipHydration: true })) || [];
    const compacted = await mapWithConcurrency(messages, 8, async (message) => {
      if (!message.file && !message.additionalFiles) return message;
      const [file, additionalFiles] = await Promise.all([
        message.file ? compactAttachment(message.id, message.file, 0) : undefined,
        message.additionalFiles
          ? mapWithConcurrency(message.additionalFiles, 6, (entry, index) =>
              compactAttachment(message.id, entry, index)
            )
          : undefined,
      ]);
      return {
        ...message,
        ...(file ? { file } : {}),
        ...(additionalFiles ? { additionalFiles } : {}),
      };
    });
    return { messages: compacted, failed: false };
  } catch {
    return { messages: [], failed: true };
  }
}

export async function buildBackupArchive(userId: string): Promise<{
  blob: Blob;
  filename: string;
  counts: BackupCounts;
}> {
  if (!userId) throw new Error('Sign in to create a backup.');

  let sessions: ChatSession[];
  try {
    sessions = await dbService.getLocalSessions(userId);
  } catch {
    throw new Error('Could not read your chats. Please try again.');
  }

  const exportedAt = new Date().toISOString();
  const counts: BackupCounts = {
    chats: sessions.length,
    messages: 0,
    projects: 0,
    projectFiles: 0,
    workspaceFiles: 0,
  };

  const skipped = {
    chats: 0,
    projectFiles: 0,
    workspaceFiles: 0,
  };
  const warnings: string[] = [];

  const userProjects = useProjectStore
    .getState()
    .projects.filter((project) => project.userId === userId);
  const exportedProjects: ArchivedProject[] = await mapWithConcurrency(
    userProjects,
    4,
    async (project) => {
      const fileContents: ArchivedProject['fileContents'] = [];
      for (const file of project.files || []) {
        try {
          const data = await localFileService.getProjectFile(project.id, file.id);
          if (data) {
            fileContents.push({
              fileId: file.id,
              base64: data.base64,
              ...(data.textContent !== undefined ? { textContent: data.textContent } : {}),
            });
            counts.projectFiles++;
          } else {
            skipped.projectFiles++;
          }
        } catch {
          skipped.projectFiles++;
        }
      }
      counts.projects++;
      return { ...project, userId: '', fileContents };
    }
  );
  if (skipped.projectFiles > 0) {
    warnings.push(`${skipped.projectFiles} project file(s) could not be read and were skipped.`);
  }

  const chatSessions = sessions.map((session) => ({ ...session, userId: '' }));

  async function* chatChunks(): AsyncIterable<Uint8Array> {
    yield strToU8(
      `{"version":2,"app":"Aetheio","exportedAt":${JSON.stringify(exportedAt)},` +
        `"sessions":${JSON.stringify(chatSessions)},"messages":{`
    );
    let first = true;
    // Sessions stream in order while several message reads stay in flight, so
    // the ZIP writer never waits on one IndexedDB round-trip at a time.
    for await (const loaded of mapOrdered(sessions, 6, async (session) => {
      if (!session || typeof session.id !== 'string') {
        return { session, messages: [] as ChatMessage[], failed: true };
      }
      const res = await messagesForBackup(session.id);
      return { session, messages: res.messages, failed: res.failed };
    })) {
      if (loaded.failed) {
        skipped.chats++;
        continue;
      }
      if (loaded.messages.length === 0) continue;
      counts.messages += loaded.messages.length;
      yield strToU8(
        `${first ? '' : ','}${JSON.stringify(loaded.session.id)}:${JSON.stringify(loaded.messages)}`
      );
      first = false;
    }
    yield strToU8(
      `},"metadata":${JSON.stringify({ totalSessions: sessions.length, totalMessages: counts.messages })}}`
    );
  }

  async function* workspaceEntries(): AsyncIterable<ZipEntry> {
    let workspaceBytes = 0;
    const maxBytes = BACKUP_ARCHIVE_LIMITS.maxWorkspaceBytes;
    const listings = await mapWithConcurrency(
      sessions,
      8,
      async (session): Promise<Array<{ sessionId: string; path: string }>> => {
        if (!session || typeof session.id !== 'string' || isLocalSession(session.id)) return [];
        try {
          const files = await listWorkspaceFiles(session.id);
          return files.map((entry) => ({ sessionId: session.id, path: entry.path }));
        } catch {
          skipped.workspaceFiles++;
          return [];
        }
      }
    );
    const paths = listings.flat();
    for await (const item of mapOrdered(paths, 8, async ({ sessionId, path }) => {
      try {
        const bytes = await readWorkspaceFileBytes(sessionId, path);
        if (!bytes) {
          skipped.workspaceFiles++;
          return null;
        }
        return { sessionId, path, bytes };
      } catch {
        skipped.workspaceFiles++;
        return null;
      }
    })) {
      if (!item) continue;
      if (workspaceBytes + item.bytes.byteLength > maxBytes) {
        skipped.workspaceFiles++;
        continue;
      }
      workspaceBytes += item.bytes.byteLength;
      counts.workspaceFiles++;
      yield {
        name: `workspaces/${encodeURIComponent(item.sessionId)}/${item.path}`,
        bytes: item.bytes,
        store: storesWithoutCompression(item.path),
      };
    }
  }

  const manifest = (): BackupManifest => {
    const finalWarnings = [...warnings];
    if (skipped.chats > 0) {
      finalWarnings.push(`${skipped.chats} chat transcript(s) could not be read and were skipped.`);
    }
    if (skipped.workspaceFiles > 0) {
      finalWarnings.push(`${skipped.workspaceFiles} workspace file(s) were skipped (read error or size limit).`);
    }
    const hasSkipped = skipped.chats > 0 || skipped.projectFiles > 0 || skipped.workspaceFiles > 0;
    return {
      format: BACKUP_ARCHIVE_FORMAT,
      version: BACKUP_ARCHIVE_VERSION,
      app: 'Aetheio',
      createdAt: exportedAt,
      build: APP_BUILD_ID,
      counts,
      ...(hasSkipped ? { skipped } : {}),
      ...(finalWarnings.length > 0 ? { warnings: finalWarnings } : {}),
    };
  };

  const entries = (async function* (): AsyncIterable<ZipEntry> {
    yield { name: 'chats.json', parts: chatChunks() };
    yield { name: 'projects.json', bytes: jsonBytes({ projects: exportedProjects }) };
    yield { name: 'settings.json', bytes: jsonBytes(collectPreferences()) };
    yield* workspaceEntries();
    yield { name: 'manifest.json', bytes: jsonBytes(manifest()) };
  })();

  let blob: Blob;
  try {
    blob = await zipArchive(entries);
  } catch {
    throw new Error('Could not package your data. Please try again.');
  }

  const date = exportedAt.slice(0, 10);
  return {
    blob,
    filename: `aetheio-backup-${date}.zip`,
    counts,
  };
}

export function downloadBackupArchive(blob: Blob, filename: string): void {
  if (typeof document === 'undefined') {
    throw new Error('Downloads are not available here.');
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  // Revoking immediately can cancel the download in some browsers.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
