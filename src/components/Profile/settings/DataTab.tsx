import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2, Download, Loader2, MessageSquare, RefreshCw, ShieldCheck, Trash2, Upload,
} from 'lucide-react';
import { useToast } from '../../ui/Toast';
import {
  storageManager, formatBytes,
  type StorageEstimateInfo, type DetailedStorageBreakdown,
} from '../../../services/storageManager';
import {
  buildBackupArchive, downloadBackupArchive, readBackupArchive, restoreBackupArchive,
} from '../../../services/backupArchive';
import { cn } from '../../../lib/utils';
import { usePersonalizationStore } from '../../../store/usePersonalizationStore';
import { useLanguageStore } from '../../../store/useLanguageStore';
import {
  ConfirmDialog, SettingsNote, SettingsPanel, SettingsRow, SettingsSection, SettingsViewTitle,
  StatusPill, stAction, stActionDanger, stBtn, stBtnDanger, stBtnPrimary, useConfirmation,
} from './SettingsShared';

const BackupFileInput = React.forwardRef<
  HTMLInputElement,
  { onPick: (file: File) => void }
>(({ onPick }, ref) => (
  <input
    ref={ref}
    type="file"
    accept=".zip,application/zip,.json,application/json"
    onChange={(e) => {
      const file = e.target.files?.[0];
      if (file) onPick(file);
      e.target.value = '';
    }}
    className="hidden"
    aria-hidden="true"
    tabIndex={-1}
  />
));
BackupFileInput.displayName = 'BackupFileInput';

const backupFilename = () => {
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${`${now.getMonth() + 1}`.padStart(2, '0')}-${`${now.getDate()}`.padStart(2, '0')}`;
  return `aetheio-backup-${dateStr}.zip`;
};

export const DataTab: React.FC<{
  userProfileId?: string;
  onPurgeAllData: () => Promise<void>;
  onDeleteChatHistory: () => Promise<void>;
}> = ({ userProfileId, onPurgeAllData, onDeleteChatHistory }) => {
  const { showToast } = useToast();
  const { confirmation, ask, close } = useConfirmation();
  const [storageEstimate, setStorageEstimate] = useState<StorageEstimateInfo | null>(null);
  const [storageBreakdown, setStorageBreakdown] = useState<DetailedStorageBreakdown | null>(null);
  const [isLoadingStorage, setIsLoadingStorage] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [isDraggingBackup, setIsDraggingBackup] = useState(false);
  const backupFileInputRef = useRef<HTMLInputElement | null>(null);

  const loadStorageMetrics = useCallback(async () => {
    setIsLoadingStorage(true);
    try {
      // The browser estimate is instant; the per-category split re-reads every
      // message, so land the meter first and fill the counts in after it.
      setStorageEstimate(await storageManager.getStorageEstimate());
      setStorageBreakdown(await storageManager.getDetailedBreakdown(userProfileId));
    } catch (err) {
      console.warn('[SettingsView] Failed to load storage metrics:', err);
    } finally {
      setIsLoadingStorage(false);
    }
  }, [userProfileId]);

  useEffect(() => {
    void loadStorageMetrics();
  }, [loadStorageMetrics]);

  const handleRequestPersistentStorage = async () => {
    try {
      const granted = await storageManager.requestPersistentStorage();
      if (granted) {
        showToast('Persistent on-device storage granted!', 'success');
        setStorageEstimate((prev) => (prev ? { ...prev, isPersisted: true } : prev));
      } else {
        showToast('Storage persistence was not granted by browser.', 'info');
      }
    } catch {
      showToast('Failed to request persistent storage.', 'error');
    }
  };

  const handleExportBackup = async () => {
    if (isExporting || isImporting) return;
    if (!userProfileId) {
      showToast('Sign in to create a backup.', 'error');
      return;
    }
    setIsExporting(true);
    try {
      const { blob, filename, counts } = await buildBackupArchive(userProfileId);
      downloadBackupArchive(blob, filename);
      showToast(`Backup saved: ${counts.chats} chats, ${counts.messages} messages (${filename}).`, 'success');
    } catch (err) {
      showToast((err as Error)?.message || 'Failed to export backup.', 'error');
    } finally {
      setIsExporting(false);
    }
  };

  const handleImportFile = async (file: File) => {
    if (isImporting || isExporting) return;
    const isZip = /\.zip$/i.test(file.name) || file.type === 'application/zip';
    const isLegacyJson = !isZip && (/\.json$/i.test(file.name) || file.type === 'application/json');
    if (!isZip && !isLegacyJson) {
      showToast('Please choose the .zip backup exported from Aetheio.', 'error');
      return;
    }
    if (!userProfileId) {
      showToast('Sign in to restore a backup.', 'error');
      return;
    }
    setIsImporting(true);
    try {
      if (isLegacyJson) {
        const result = await storageManager.importBackupData(await file.text(), userProfileId);
        showToast(
          result.restoredSessions === 0 && result.restoredMessages === 0
            ? 'Backup matched this device — nothing new to restore.'
            : `Restored ${result.restoredSessions} chats and ${result.restoredMessages} messages from a JSON backup.`,
          'success'
        );
        window.dispatchEvent(new CustomEvent('aetheio-chats-updated'));
      } else {
        const archive = await readBackupArchive(file);
        const summary = await restoreBackupArchive(archive, userProfileId);
        const restored =
          summary.chats +
          summary.messages +
          summary.projects +
          summary.projectFiles +
          summary.workspaceFiles;
        showToast(
          restored === 0 && !summary.settings
            ? 'Backup matched this device — nothing new to restore.'
            : `Restored ${summary.chats} chats and ${summary.messages} messages${summary.projects ? `, ${summary.projects} projects` : ''}${summary.workspaceFiles ? `, ${summary.workspaceFiles} workspace files` : ''}.`,
          'success'
        );
      }
      void loadStorageMetrics();
    } catch (err) {
      showToast((err as Error)?.message || 'Failed to import backup.', 'error');
    } finally {
      setIsImporting(false);
    }
  };

  const handleClearLocalAssets = () => ask({
    title: 'Clear orphaned files and offline asset cache?',
    message: 'Removes unreferenced local files and offline asset caches. Your chats and attachments are not deleted.',
    type: 'warning',
    confirmText: 'Clear cache',
    onConfirm: async () => {
      try {
        await storageManager.clearLocalCache();
        await loadStorageMetrics();
        showToast('Local cache cleared. Chat history was not affected.', 'success');
      } catch {
        showToast('Failed to clear cache.', 'error');
      }
    },
  });

  const handleHardReset = () => ask({
    title: 'Clear app cache and reload?',
    message: 'Fetches the newest app assets. Your chats and settings stay.',
    type: 'warning',
    confirmText: 'Clear cache & reload',
    onConfirm: async () => {
      showToast('Clearing asset cache and reloading...', 'info');
      try {
        if ('caches' in window) {
          const cacheKeys = await caches.keys();
          await Promise.all(cacheKeys.map((key) => caches.delete(key)));
        }
        const url = new URL(window.location.href);
        url.searchParams.set('cache_bust', Date.now().toString());
        window.location.replace(url.toString());
      } catch (err) {
        console.error('Asset cache purge error:', err);
        window.location.reload();
      }
    },
  });

  const handleClearApiKeys = () => ask({
    title: 'Clear all stored API keys?',
    message: 'Removes all saved API keys from this device.',
    type: 'warning',
    confirmText: 'Clear keys',
    onConfirm: async () => {
      try {
        await storageManager.clearAllApiKeys();
        showToast('All saved API keys cleared.', 'success');
      } catch {
        showToast('Failed to clear API keys.', 'error');
      }
    },
  });

  const handleDeleteChatHistory = () => ask({
    title: 'Delete all chat history?',
    message: 'Permanently deletes all conversations on this device. Cache and settings stay.',
    type: 'danger',
    confirmText: 'Delete history',
    onConfirm: async () => {
      try {
        await onDeleteChatHistory();
      } catch { /* the caller surfaces its own error */ }
    },
  });

  const handlePurgeAllData = () => ask({
    title: 'Delete everything on this device?',
    message: 'Permanently erases chats, files, cache, keys, and preferences on this device. Cannot be undone.',
    type: 'danger',
    confirmText: 'Delete all',
    onConfirm: async () => {
      try {
        await onPurgeAllData();
        await storageManager.clearAllApiKeys();
        usePersonalizationStore.getState().resetStyle();
        useLanguageStore.getState().setLanguage('english');
        await loadStorageMetrics();
        showToast('All data deleted cleanly.', 'success');
      } catch {
        showToast('Failed to delete data.', 'error');
      }
    },
  });

  const usedBytes = storageEstimate?.usageBytes ?? 0;
  const quotaBytes = storageEstimate?.quotaBytes ?? 0;
  const percentUsed = storageEstimate?.percentUsed ?? 0;
  const sessions = storageBreakdown?.sessionsCount ?? 0;
  const messages = storageBreakdown?.messagesCount ?? 0;
  const files = storageBreakdown?.filesCount ?? 0;

  return (
    <div>
      <SettingsViewTitle
        title="Data & privacy"
        detail={
          storageEstimate
            ? `${formatBytes(usedBytes)} across ${sessions} chats, ${messages} messages, ${files} files. Stored on this device only.`
            : 'Calculating local storage usage…'
        }
        actions={
          <button
            type="button"
            onClick={() => void loadStorageMetrics()}
            disabled={isLoadingStorage}
            className={stAction}
            title="Refresh storage statistics"
          >
            <RefreshCw size={13} className={cn(isLoadingStorage && 'animate-spin')} />
            {isLoadingStorage ? 'Reading…' : 'Refresh'}
          </button>
        }
      />

      <div className="mt-7">
        <SettingsSection
          title="Local storage"
          meta={
            storageEstimate?.isPersisted ? (
              <StatusPill tone="positive">
                <CheckCircle2 size={11} strokeWidth={2.4} className="-ml-0.5 mr-1 inline" />
                Protected from eviction
              </StatusPill>
            ) : (
              <button type="button" onClick={() => void handleRequestPersistentStorage()} className={stAction}>
                Protect from eviction
              </button>
            )
          }
        >
          <SettingsPanel>
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <p className="st-num text-[26px] font-normal leading-none text-[var(--st-ink)]">
                {storageEstimate ? formatBytes(usedBytes) : '—'}
              </p>
              <p className="st-num text-[12.5px] text-[var(--st-muted)]">
                of {formatBytes(quotaBytes)} quota
              </p>
            </div>

            <div
              role="meter"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(percentUsed)}
              aria-label="Share of the storage budget used"
              className="mt-3 h-2 w-full bg-[var(--st-track)]"
            >
              <div
                className="h-full bg-[var(--st-accent)]"
                style={{ width: `${percentUsed}%` }}
              />
            </div>
            <div className="mt-1.5 flex justify-between text-[11.5px] text-[var(--st-muted)]">
              <span>0</span>
              <span className="st-num">{percentUsed.toFixed(1)}% used</span>
              <span className="st-num">{formatBytes(quotaBytes)}</span>
            </div>

            <div className="mt-4 grid grid-cols-3 divide-x divide-[var(--st-rule)] border-t border-[var(--st-rule)] pt-3">
              <StorageCount label="Chats" count={sessions} bytes={storageBreakdown?.sessionsSizeBytes ?? 0} />
              <StorageCount label="Messages" count={messages} bytes={storageBreakdown?.messagesSizeBytes ?? 0} />
              <StorageCount label="Files" count={files} bytes={storageBreakdown?.filesSizeBytes ?? 0} />
            </div>
          </SettingsPanel>
          <SettingsNote>
            Clearing site data or the cache below removes your chats, messages, and keys.
          </SettingsNote>
        </SettingsSection>

        <SettingsSection
          title="Backup"
          description="Everything in one ZIP, ready for another device."
        >
          <SettingsPanel>
            <BackupFileInput ref={backupFileInputRef} onPick={(file) => void handleImportFile(file)} />
            <div aria-live="polite" className="sr-only">
              {isExporting ? 'Exporting backup…' : isImporting ? 'Importing backup…' : ''}
            </div>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingBackup(true);
              }}
              onDragLeave={() => setIsDraggingBackup(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDraggingBackup(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void handleImportFile(file);
              }}
              className={cn(
                'flex flex-wrap items-center gap-2 rounded-xl transition-colors',
                isDraggingBackup && 'bg-[var(--st-sunken)] outline outline-1 outline-dashed outline-[var(--st-line)]'
              )}
            >
              <button
                type="button"
                onClick={() => void handleExportBackup()}
                disabled={isExporting || isImporting}
                aria-busy={isExporting}
                className={stBtnPrimary}
              >
                {isExporting ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                {isExporting ? 'Exporting…' : 'Export backup'}
              </button>
              <button
                type="button"
                onClick={() => backupFileInputRef.current?.click()}
                disabled={isImporting || isExporting}
                aria-busy={isImporting}
                className={stBtn}
              >
                {isImporting ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
                {isImporting ? 'Restoring…' : 'Restore backup'}
              </button>
            </div>
          </SettingsPanel>
          <SettingsNote>
            Saved as <span className="font-mono text-[11.5px]">{backupFilename()}</span>. Drop a backup here to
            restore (up to 300 MB).
          </SettingsNote>
        </SettingsSection>

        <SettingsSection
          title="Maintenance"
          description="Clear caches without touching your chats."
        >
          <SettingsPanel flush>
            <SettingsRow
              title="Clear cache"
              description="Orphaned local files and offline asset caches."
              control={<button type="button" onClick={handleClearLocalAssets} className={stAction}>Clear</button>}
            />
            <SettingsRow
              title="Clear app cache and reload"
              description="Assets and service workers, then reload."
              control={
                <button
                  type="button"
                  onClick={handleHardReset}
                  className={stAction}
                  title="Troubleshoot cache issues by fetching the newest app assets"
                >
                  Reload
                </button>
              }
            />
            <SettingsRow
              title="Clear API keys"
              description="Remove all provider keys."
              control={<button type="button" onClick={handleClearApiKeys} className={stAction}>Clear keys</button>}
            />
          </SettingsPanel>
        </SettingsSection>

        <SettingsSection
          title="Chat history"
          description="Delete every conversation at once."
        >
          <SettingsPanel>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-[13px] leading-[1.55] text-[var(--st-muted)]">
                {messages === 0 && sessions === 0
                  ? 'No conversations are stored on this device.'
                  : `${sessions} conversations and ${messages} messages are stored.`}
              </p>
              <button type="button" onClick={handleDeleteChatHistory} className={stActionDanger}>
                <MessageSquare size={13} />
                Delete chat history
              </button>
            </div>
          </SettingsPanel>
        </SettingsSection>

        <SettingsSection
          title="Delete everything"
          description="Chats, files, cache, and keys on this device."
        >
          <SettingsPanel className="border-[var(--st-neg)]/35">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="flex items-start gap-2 text-[13px] leading-[1.55] text-[var(--st-muted)]">
                <ShieldCheck size={14} className="mt-0.5 shrink-0 text-[var(--st-muted)]" />
                This cannot be undone.
              </p>
              <button type="button" onClick={handlePurgeAllData} className={stBtnDanger}>
                <Trash2 size={13} />
                Delete all data
              </button>
            </div>
          </SettingsPanel>
        </SettingsSection>
      </div>

      <ConfirmDialog confirmation={confirmation} onClose={close} />
    </div>
  );
};

const StorageCount: React.FC<{ label: string; count: number; bytes: number }> = ({ label, count, bytes }) => (
  <div className="px-3 first:pl-0">
    <p className="text-[12px] leading-none text-[var(--st-muted)]">{label}</p>
    <p className="st-num mt-1.5 text-[16px] leading-none text-[var(--st-ink)]">{count}</p>
    <p className="st-num mt-1 text-[11.5px] leading-none text-[var(--st-muted)]">{formatBytes(bytes)}</p>
  </div>
);
