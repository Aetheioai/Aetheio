import {
  isCustomProviderId,
  isValidCustomBaseUrl,
  normalizeCustomBaseUrl,
  type ByokSchema,
  type CustomAuthStyle,
  type CustomProviderRecord,
} from '../../config/byokProviders';
import type { Project } from '../../types';
import type { ByokCustomModel, FavoriteModel } from '../../store/useByokStore';
import type { ContextSettings } from '../../store/useContextStore';
import type { SearchEngineId } from '../../config/searchProviders';

export const BACKUP_ARCHIVE_FORMAT = 'aetheio-backup';
export const BACKUP_ARCHIVE_VERSION = 2;
/** v1 archives predate per-chat workspaces; they remain readable. */
export const SUPPORTED_BACKUP_ARCHIVE_VERSIONS: readonly number[] = [1, 2];

export const BACKUP_ARCHIVE_LIMITS = {
  maxFileBytes: 300 * 1024 * 1024,
  maxEntryBytes: 350 * 1024 * 1024,
  maxTotalUncompressedBytes: 512 * 1024 * 1024,
  maxWorkspaceBytes: 200 * 1024 * 1024,
  maxWorkspaceFiles: 20_000,
} as const;

export interface ArchivedWorkspaceFile {
  sessionId: string;
  path: string;
  bytes: Uint8Array;
}

export interface BackupManifest {
  format: typeof BACKUP_ARCHIVE_FORMAT;
  version: typeof BACKUP_ARCHIVE_VERSION;
  app: 'Aetheio';
  createdAt: string;
  build: string;
  counts: {
    chats: number;
    messages: number;
    projects: number;
    projectFiles: number;
    workspaceFiles: number;
  };
  skipped?: {
    chats?: number;
    projectFiles?: number;
    workspaceFiles?: number;
  };
  warnings?: string[];
}

export interface ArchivedProject extends Project {
  fileContents: Array<{
    fileId: string;
    base64: string;
    textContent?: string;
  }>;
}

export interface BackupPreferences {
  language: string;
  chat: {
    webSearchOn: boolean;
    selectedInteractiveModel: string;
    reasoningLevel: string;
    isSimpleModel?: boolean;
  };
  context: ContextSettings;
  byok: {
    /** Legacy field from older backups; omitted on export and ignored on restore. */
    apiKeys?: Record<string, string>;
    favorites: FavoriteModel[];
    customProviders: CustomProviderRecord[];
    customModelsByProvider: Record<string, ByokCustomModel[]>;
    selectedModelByProvider: Record<string, string>;
  };
  search: {
    engine: string | null;
    maxResults: number;
    /** Legacy field from older backups; omitted on export and ignored on restore. */
    apiKeys?: Partial<Record<SearchEngineId, string>>;
  };
}

export interface BackupArchiveData {
  manifest: BackupManifest;
  chats: {
    sessions: unknown[];
    messages: Record<string, unknown[]>;
  };
  projects: unknown[];
  /** Raw workspace files keyed by the chat session that owns them. */
  workspaces: ArchivedWorkspaceFile[];
  settings: unknown;
}

export interface BackupCounts {
  chats: number;
  messages: number;
  projects: number;
  projectFiles: number;
  workspaceFiles: number;
}

export interface RestoreSummary {
  chats: number;
  messages: number;
  projects: number;
  projectFiles: number;
  workspaceFiles: number;
  failedWorkspaceFiles?: number;
  settings: boolean;
  warnings?: string[];
}

// API keys are opaque credentials, but a hand-edited archive must not be able
// to smuggle an unbounded blob into the store.
const MAX_ARCHIVED_API_KEY_LENGTH = 4096;

export function cleanArchivedApiKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  if (!key || key.length > MAX_ARCHIVED_API_KEY_LENGTH) return null;
  return key;
}

export function cleanCustomProvider(raw: any): CustomProviderRecord | null {
  if (!raw || typeof raw !== 'object' || !isCustomProviderId(raw.id)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
  const baseUrl = typeof raw.baseUrl === 'string' ? normalizeCustomBaseUrl(raw.baseUrl) : '';
  const schema: ByokSchema | null = raw.schema === 'openai' || raw.schema === 'anthropic' ? raw.schema : null;
  const authStyle: CustomAuthStyle | null =
    raw.authStyle === 'bearer' || raw.authStyle === 'anthropic' || raw.authStyle === 'none'
      ? raw.authStyle
      : null;
  if (!name || !baseUrl || !isValidCustomBaseUrl(baseUrl) || !schema || !authStyle) return null;
  return {
    id: raw.id,
    name,
    baseUrl,
    schema,
    authStyle,
    getKeyUrl: typeof raw.getKeyUrl === 'string' ? raw.getKeyUrl : '',
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
  };
}

export function cleanCustomModel(raw: any): ByokCustomModel | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 256) return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : id;
  return { id, name };
}

export function cleanFavorite(raw: any, knownProviders: Set<string>): FavoriteModel | null {
  if (!raw || typeof raw !== 'object') return null;
  const provider = raw.provider;
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  if (!knownProviders.has(provider) || !modelId || modelId.length > 256) return null;
  return {
    provider,
    modelId,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : modelId,
  };
}
