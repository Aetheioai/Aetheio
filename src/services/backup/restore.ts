import { strFromU8, unzip, unzipSync } from 'fflate';
import { BYOK_PROVIDER_IDS } from '../../config/byokProviders';
import { isReasoningLevel } from '../../config/reasoningLevels';
import { SEARCH_ENGINE_IDS, type SearchEngineId } from '../../config/searchProviders';
import { LANGUAGE_NAMES, useLanguageStore, type Language } from '../../store/useLanguageStore';
import { useChatStore } from '../../store/useChatStore';
import {
  MAX_CUSTOM_MODELS,
  MAX_CUSTOM_PROVIDERS,
  useByokStore,
  type ByokCustomModel,
  type FavoriteModel,
} from '../../store/useByokStore';
import { useSearchStore } from '../../store/useSearchStore';
import { useContextStore, sanitizeContextSettings } from '../../store/useContextStore';
import { useProjectStore } from '../../store/useProjectStore';
import type { Project, ProjectFile } from '../../types';
import { dbService } from '../supabaseService';
import { localFileService } from '../localFileService';
import { storageManager } from '../storageManager';
import { writeRestoredWorkspaceFiles } from '../workspace/workspaceService';
import { normalizeWorkspacePath } from '../workspace/paths';
import { mapWithConcurrency } from './concurrency';
import {
  BACKUP_ARCHIVE_FORMAT,
  BACKUP_ARCHIVE_LIMITS,
  BACKUP_ARCHIVE_VERSION,
  SUPPORTED_BACKUP_ARCHIVE_VERSIONS,
  cleanCustomModel,
  cleanCustomProvider,
  cleanFavorite,
  type ArchivedProject,
  type ArchivedWorkspaceFile,
  type BackupArchiveData,
  type BackupManifest,
  type RestoreSummary,
} from './schema';

const unzipArchive = async (bytes: Uint8Array): Promise<Record<string, Uint8Array>> => {
  let cumulativeBytes = 0;
  let limitExceeded = false;
  const filter = (file: { originalSize: number }) => {
    if (file.originalSize > BACKUP_ARCHIVE_LIMITS.maxEntryBytes) {
      limitExceeded = true;
      return false;
    }
    cumulativeBytes += file.originalSize;
    if (cumulativeBytes > BACKUP_ARCHIVE_LIMITS.maxTotalUncompressedBytes) {
      limitExceeded = true;
      return false;
    }
    return true;
  };

  try {
    const result = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
      unzip(bytes, { filter }, (err, data) => {
        if (err) reject(err);
        else resolve(data);
      });
    });
    if (limitExceeded) {
      throw new Error('This backup exceeds the maximum safe uncompressed size.');
    }
    return result;
  } catch (err) {
    if (limitExceeded) {
      throw new Error('This backup exceeds the maximum safe uncompressed size.');
    }
    // Only fall back to main-thread unzipSync when Web Workers are unavailable.
    if (typeof Worker !== 'undefined') {
      throw new Error('This ZIP could not be opened. It may be damaged.');
    }
    cumulativeBytes = 0;
    limitExceeded = false;
    try {
      const result = unzipSync(bytes, { filter });
      if (limitExceeded) {
        throw new Error('This backup exceeds the maximum safe uncompressed size.');
      }
      return result;
    } catch {
      throw new Error(
        limitExceeded
          ? 'This backup exceeds the maximum safe uncompressed size.'
          : 'This ZIP could not be opened. It may be damaged.'
      );
    }
  }
};

function readJsonEntry(entries: Record<string, Uint8Array>, name: string): unknown {
  const raw = entries[name];
  if (!raw) return null;
  if (raw.length > BACKUP_ARCHIVE_LIMITS.maxEntryBytes) {
    throw new Error('This backup is too large for this device.');
  }
  try {
    return JSON.parse(strFromU8(raw));
  } catch {
    throw new Error(`The backup's ${name} file is corrupted.`);
  }
}

export async function readBackupArchive(file: File): Promise<BackupArchiveData> {
  if (!file || file.size <= 0) {
    throw new Error('That file is empty.');
  }
  if (/\.json$/i.test(file.name)) {
    throw new Error('That is an older JSON backup. Choose the .zip backup file.');
  }
  if (!/\.zip$/i.test(file.name) && file.type && !/zip/i.test(file.type)) {
    throw new Error('Choose the .zip backup exported from Aetheio.');
  }
  if (file.size > BACKUP_ARCHIVE_LIMITS.maxFileBytes) {
    throw new Error('That backup is too large (over 300 MB).');
  }

  let entries: Record<string, Uint8Array>;
  try {
    entries = await unzipArchive(new Uint8Array(await file.arrayBuffer()));
  } catch {
    throw new Error('This ZIP could not be opened. It may be damaged.');
  }

  const manifest = readJsonEntry(entries, 'manifest.json') as Partial<BackupManifest> | null;
  if (!manifest || manifest.format !== BACKUP_ARCHIVE_FORMAT) {
    throw new Error('This file is not an Aetheio backup.');
  }
  if (!SUPPORTED_BACKUP_ARCHIVE_VERSIONS.includes(Number(manifest.version))) {
    throw new Error('This backup was made by a different version of Aetheio.');
  }
  if (!entries['chats.json'] && !entries['projects.json'] && !entries['settings.json']) {
    throw new Error('This backup is empty or incomplete.');
  }

  const chatsRaw = readJsonEntry(entries, 'chats.json') as any;
  const projectsRaw = readJsonEntry(entries, 'projects.json') as any;
  const settings = readJsonEntry(entries, 'settings.json') ?? {};

  // Workspace files are stored as raw ZIP entries, not base64 JSON, so large
  // text trees do not pay a 33% size penalty. The prefix structure is
  // workspaces/<uri-encoded session id>/<workspace-relative path>.
  const workspaces: ArchivedWorkspaceFile[] = [];
  for (const [name, bytes] of Object.entries(entries)) {
    if (!name.startsWith('workspaces/')) continue;
    if (workspaces.length >= BACKUP_ARCHIVE_LIMITS.maxWorkspaceFiles) break;
    const rest = name.slice('workspaces/'.length);
    const separator = rest.indexOf('/');
    if (separator <= 0) continue;
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(rest.slice(0, separator));
    } catch {
      continue;
    }
    if (!sessionId || sessionId.length > 200) continue;
    let path: string;
    try {
      path = normalizeWorkspacePath(rest.slice(separator + 1));
    } catch {
      continue;
    }
    workspaces.push({ sessionId, path, bytes });
  }

  return {
    manifest: {
      format: BACKUP_ARCHIVE_FORMAT,
      version: BACKUP_ARCHIVE_VERSION,
      app: 'Aetheio',
      createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : new Date().toISOString(),
      build: typeof manifest.build === 'string' ? manifest.build : '',
      counts: {
        chats: Number(manifest.counts?.chats) || 0,
        messages: Number(manifest.counts?.messages) || 0,
        projects: Number(manifest.counts?.projects) || 0,
        projectFiles: Number(manifest.counts?.projectFiles) || 0,
        workspaceFiles: Number(manifest.counts?.workspaceFiles) || workspaces.length,
      },
    },
    chats: {
      sessions: Array.isArray(chatsRaw?.sessions) ? chatsRaw.sessions : [],
      messages:
        chatsRaw?.messages && typeof chatsRaw.messages === 'object' && !Array.isArray(chatsRaw.messages)
          ? chatsRaw.messages
          : {},
    },
    projects: Array.isArray(projectsRaw?.projects) ? projectsRaw.projects : [],
    workspaces,
    settings,
  };
}

const emptyProviderKeyState = () => ({
  apiKey: '',
  validationStatus: 'idle' as const,
  validationError: null,
  keyErrorKind: null,
  keyInfo: null,
});

function hasNonEmptyKeys(rawKeys: unknown): boolean {
  if (!rawKeys || typeof rawKeys !== 'object' || Array.isArray(rawKeys)) return false;
  return Object.values(rawKeys as Record<string, unknown>).some(
    (v) => typeof v === 'string' && v.trim().length > 0
  );
}

interface StagedByokUpdate {
  providers: ReturnType<typeof useByokStore.getState>['providers'];
  customProviders: ReturnType<typeof useByokStore.getState>['customProviders'];
  customModelsByProvider: ReturnType<typeof useByokStore.getState>['customModelsByProvider'];
  selectedModelByProvider: ReturnType<typeof useByokStore.getState>['selectedModelByProvider'];
  favorites: FavoriteModel[];
  hadLegacyKeys: boolean;
}

function stageByok(raw: any): StagedByokUpdate {
  const state = useByokStore.getState();
  const mergedProviders = [...state.customProviders];
  const providers = { ...state.providers };
  const incomingProviders: any[] = Array.isArray(raw?.customProviders) ? raw.customProviders : [];

  for (const entry of incomingProviders) {
    if (mergedProviders.length >= MAX_CUSTOM_PROVIDERS) break;
    const clean = cleanCustomProvider(entry);
    if (!clean || mergedProviders.some((p) => p.id === clean.id)) continue;
    mergedProviders.push(clean);
    providers[clean.id] = providers[clean.id] ?? emptyProviderKeyState();
  }

  const known = new Set<string>([
    ...BYOK_PROVIDER_IDS,
    ...mergedProviders.map((provider) => provider.id),
  ]);

  // C2: Ignore/strip legacy plaintext API keys from backups.
  const hadLegacyKeys = hasNonEmptyKeys(raw?.apiKeys);

  const customModelsByProvider = { ...state.customModelsByProvider };
  const rawModels = raw?.customModelsByProvider;
  if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
    for (const [provider, entries] of Object.entries(rawModels)) {
      if (!known.has(provider) || !Array.isArray(entries)) continue;
      const map = new Map<string, ByokCustomModel>();
      for (const model of customModelsByProvider[provider] ?? []) {
        if (model?.id) map.set(model.id, model);
      }
      for (const entry of entries) {
        const clean = cleanCustomModel(entry);
        if (clean && !map.has(clean.id)) map.set(clean.id, clean);
      }
      customModelsByProvider[provider] = [...map.values()].slice(0, MAX_CUSTOM_MODELS);
    }
  }

  const selectedModelByProvider = { ...state.selectedModelByProvider };
  const rawSelections = raw?.selectedModelByProvider;
  if (rawSelections && typeof rawSelections === 'object' && !Array.isArray(rawSelections)) {
    for (const [provider, modelId] of Object.entries(rawSelections)) {
      if (known.has(provider) && typeof modelId === 'string' && modelId.trim()) {
        selectedModelByProvider[provider] = modelId.trim().slice(0, 256);
      }
    }
  }

  const favoritesByKey = new Map<string, FavoriteModel>();
  const rawFavorites: any[] = Array.isArray(raw?.favorites) ? raw.favorites : [];
  for (const entry of rawFavorites) {
    const clean = cleanFavorite(entry, known);
    if (clean) favoritesByKey.set(`${clean.provider}::${clean.modelId}`, clean);
  }
  for (const favorite of state.favorites) {
    const key = `${favorite.provider}::${favorite.modelId}`;
    if (!favoritesByKey.has(key)) favoritesByKey.set(key, favorite);
  }

  return {
    providers,
    customProviders: mergedProviders,
    customModelsByProvider,
    selectedModelByProvider,
    favorites: [...favoritesByKey.values()],
    hadLegacyKeys,
  };
}

interface StagedPreferences {
  applied: boolean;
  language: Language | null;
  chatPatch: Partial<{
    webSearchOn: boolean;
    selectedInteractiveModel: string;
    reasoningLevel: ReturnType<typeof useChatStore.getState>['reasoningLevel'];
  }> | null;
  contextPatch: ReturnType<typeof sanitizeContextSettings> | null;
  searchPatch: {
    engine: SearchEngineId | null;
    maxResults: number;
  } | null;
  hadLegacySearchKeys: boolean;
}

function stagePreferences(raw: any): StagedPreferences {
  if (!raw || typeof raw !== 'object') {
    return {
      applied: false,
      language: null,
      chatPatch: null,
      contextPatch: null,
      searchPatch: null,
      hadLegacySearchKeys: false,
    };
  }
  let applied = false;

  const language =
    typeof raw.language === 'string' &&
    Object.prototype.hasOwnProperty.call(LANGUAGE_NAMES, raw.language)
      ? (raw.language as Language)
      : null;
  if (language) applied = true;

  let chatPatch: StagedPreferences['chatPatch'] = null;
  if (raw.chat && typeof raw.chat === 'object') {
    const current = useChatStore.getState();
    chatPatch = {
      webSearchOn:
        typeof raw.chat.webSearchOn === 'boolean' ? raw.chat.webSearchOn : current.webSearchOn,
      selectedInteractiveModel:
        typeof raw.chat.selectedInteractiveModel === 'string' &&
        raw.chat.selectedInteractiveModel.trim()
          ? raw.chat.selectedInteractiveModel.trim().slice(0, 256)
          : current.selectedInteractiveModel,
      reasoningLevel: isReasoningLevel(raw.chat.reasoningLevel)
        ? raw.chat.reasoningLevel
        : current.reasoningLevel,
    };
    applied = true;
  }

  let contextPatch: StagedPreferences['contextPatch'] = null;
  if (raw.context && typeof raw.context === 'object') {
    contextPatch = sanitizeContextSettings(raw.context);
    applied = true;
  }

  let searchPatch: StagedPreferences['searchPatch'] = null;
  let hadLegacySearchKeys = false;
  if (raw.search && typeof raw.search === 'object') {
    const current = useSearchStore.getState();
    const engine: SearchEngineId | null =
      raw.search.engine === null
        ? null
        : typeof raw.search.engine === 'string' &&
            SEARCH_ENGINE_IDS.includes(raw.search.engine as SearchEngineId)
          ? (raw.search.engine as SearchEngineId)
          : current.engine;
    const maxResults =
      typeof raw.search.maxResults === 'number' && Number.isFinite(raw.search.maxResults)
        ? Math.min(10, Math.max(1, Math.round(raw.search.maxResults)))
        : current.maxResults;
    hadLegacySearchKeys = hasNonEmptyKeys((raw.search as any).apiKeys);
    searchPatch = { engine, maxResults };
    applied = true;
  }

  return {
    applied,
    language,
    chatPatch,
    contextPatch,
    searchPatch,
    hadLegacySearchKeys,
  };
}

function cleanArchivedProject(raw: any, userId: string): ArchivedProject | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!id || !name) return null;
  const files: ProjectFile[] = Array.isArray(raw.files)
    ? raw.files.filter(
        (f: any) => f && typeof f === 'object' && typeof f.id === 'string' && typeof f.name === 'string'
      )
    : [];
  const fileContents = Array.isArray(raw.fileContents)
    ? raw.fileContents.filter(
        (fc: any) =>
          fc &&
          typeof fc === 'object' &&
          typeof fc.fileId === 'string' &&
          typeof fc.base64 === 'string'
      )
    : [];
  return {
    id,
    userId,
    name,
    objective: typeof raw.objective === 'string' ? raw.objective : '',
    instructions: typeof raw.instructions === 'string' ? raw.instructions : '',
    files,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    fileContents,
  };
}

async function restoreProjects(
  rawProjects: unknown[],
  userId: string
): Promise<{ projects: number; projectFiles: number; failedProjectFiles: number }> {
  const valid = rawProjects
    .map((p) => cleanArchivedProject(p, userId))
    .filter((p): p is ArchivedProject => p !== null);
  if (valid.length === 0) {
    return { projects: 0, projectFiles: 0, failedProjectFiles: 0 };
  }

  const current = useProjectStore.getState().projects;
  const projectMap = new Map<string, Project>();
  for (const p of current) {
    projectMap.set(p.id, p);
  }

  let restoredProjects = 0;
  let restoredProjectFiles = 0;
  let failedProjectFiles = 0;

  for (const incoming of valid) {
    const { fileContents, ...projectData } = incoming;
    const existing = projectMap.get(projectData.id);
    if (!existing) {
      projectMap.set(projectData.id, projectData);
      restoredProjects++;
    } else if ((projectData.updatedAt || 0) > (existing.updatedAt || 0)) {
      projectMap.set(projectData.id, projectData);
    }

    for (const fc of fileContents) {
      try {
        await localFileService.saveProjectFile(
          projectData.id,
          fc.fileId,
          fc.base64,
          fc.textContent
        );
        restoredProjectFiles++;
      } catch {
        failedProjectFiles++;
      }
    }
  }

  useProjectStore.setState({ projects: [...projectMap.values()] });
  return { projects: restoredProjects, projectFiles: restoredProjectFiles, failedProjectFiles };
}

function stripLegacyProjectIds(data: BackupArchiveData): {
  sessions: unknown[];
  messages: Record<string, unknown[]>;
} {
  const sessions = data.chats.sessions.map((session: any) => {
    if (!session || typeof session !== 'object') return session;
    const next = { ...session };
    delete next.projectId;
    return next;
  });

  const messages: Record<string, unknown[]> = {};
  for (const [sessionId, list] of Object.entries(data.chats.messages)) {
    if (!Array.isArray(list)) continue;
    messages[sessionId] = list.map((message: any) => {
      if (!message || typeof message !== 'object' || typeof message.projectId !== 'string') {
        return message;
      }
      const next = { ...message };
      delete next.projectId;
      return next;
    });
  }
  return { sessions, messages };
}

async function restoreWorkspaceFiles(
  files: ArchivedWorkspaceFile[],
  allowedSessionIds: Set<string>
): Promise<{ written: number; failed: number }> {
  // One batch per chat: the batch write lists the workspace once, so restoring
  // n files costs one listing instead of one full walk per file.
  const bySession = new Map<string, Array<{ path: string; bytes: Uint8Array }>>();
  for (const file of files) {
    if (!allowedSessionIds.has(file.sessionId)) continue;
    const batch = bySession.get(file.sessionId);
    if (batch) batch.push({ path: file.path, bytes: file.bytes });
    else bySession.set(file.sessionId, [{ path: file.path, bytes: file.bytes }]);
  }

  const results = await mapWithConcurrency([...bySession.entries()], 6, async ([sessionId, batch]) => {
    try {
      const result = await writeRestoredWorkspaceFiles(sessionId, batch);
      const failed = Math.max(0, batch.length - result.written - result.skipped);
      return { written: result.written, failed };
    } catch {
      return { written: 0, failed: batch.length };
    }
  });
  return results.reduce(
    (acc, item) => ({ written: acc.written + item.written, failed: acc.failed + item.failed }),
    { written: 0, failed: 0 }
  );
}

export async function restoreBackupArchive(
  data: BackupArchiveData,
  userId: string
): Promise<RestoreSummary> {
  if (!userId) throw new Error('Sign in to restore a backup.');
  if (!data || typeof data !== 'object' || !data.chats || !Array.isArray(data.chats.sessions)) {
    throw new Error('Invalid backup archive.');
  }

  // Stage and validate settings & chats before mutating any stores.
  const stagedByok = stageByok((data.settings as any)?.byok);
  const stagedPrefs = stagePreferences(data.settings);
  const warnings: string[] = [];
  if (stagedByok.hadLegacyKeys || stagedPrefs.hadLegacySearchKeys) {
    warnings.push(
      'Legacy plaintext API keys in this backup were ignored for security. Re-enter your API keys in Settings.'
    );
  }

  let chats = 0;
  let messages = 0;
  let workspaceFiles = 0;
  let failedWorkspaceFiles = 0;
  const mappedChats = stripLegacyProjectIds(data);
  if (mappedChats.sessions.length > 0) {
    const allowedSessionIds = new Set<string>();
    for (const session of mappedChats.sessions) {
      if (session && typeof (session as { id?: unknown }).id === 'string') {
        allowedSessionIds.add((session as { id: string }).id);
      }
    }
    const [chatResult, workspaceResult] = await Promise.all([
      storageManager.importBackupObject(
        {
          version: 2,
          app: 'Aetheio',
          sessions: mappedChats.sessions,
          messages: mappedChats.messages,
        },
        userId
      ),
      restoreWorkspaceFiles(
        Array.isArray(data.workspaces) ? data.workspaces : [],
        allowedSessionIds
      ),
    ]);
    chats = chatResult.restoredSessions;
    messages = chatResult.restoredMessages;
    workspaceFiles = workspaceResult.written;
    failedWorkspaceFiles = workspaceResult.failed;
  }

  const projectResult = await restoreProjects(
    Array.isArray(data.projects) ? data.projects : [],
    userId
  );

  // Commit staged store mutations only after validation and durable writes succeed.
  useByokStore.setState({
    providers: stagedByok.providers,
    customProviders: stagedByok.customProviders,
    customModelsByProvider: stagedByok.customModelsByProvider,
    selectedModelByProvider: stagedByok.selectedModelByProvider,
    favorites: stagedByok.favorites,
  });
  if (stagedPrefs.language) {
    useLanguageStore.getState().setLanguage(stagedPrefs.language);
    void dbService.updateUserProfile(userId, { language: stagedPrefs.language }).catch(() => {});
  }
  if (stagedPrefs.chatPatch) {
    useChatStore.setState(stagedPrefs.chatPatch);
  }
  if (stagedPrefs.contextPatch) {
    useContextStore.setState(stagedPrefs.contextPatch);
  }
  if (stagedPrefs.searchPatch) {
    useSearchStore.setState(stagedPrefs.searchPatch);
  }

  if (failedWorkspaceFiles > 0) {
    warnings.push(`${failedWorkspaceFiles} workspace file(s) failed to restore.`);
  }
  if (projectResult.failedProjectFiles > 0) {
    warnings.push(`${projectResult.failedProjectFiles} project file(s) failed to restore.`);
  }

  // One refresh at the end, once every write has landed: refreshing mid-restore
  // closed the dialog while files were still being written and left the chat
  // list re-reading storage under the running restore.
  if (
    typeof window !== 'undefined' &&
    (chats > 0 || messages > 0 || workspaceFiles > 0 || projectResult.projects > 0)
  ) {
    window.dispatchEvent(new CustomEvent('aetheio-chats-updated'));
  }

  return {
    chats,
    messages,
    projects: projectResult.projects,
    projectFiles: projectResult.projectFiles,
    workspaceFiles,
    ...(failedWorkspaceFiles > 0 ? { failedWorkspaceFiles } : {}),
    settings: stagedPrefs.applied,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
