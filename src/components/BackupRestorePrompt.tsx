import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertCircle, ArchiveRestore, FileArchive, Loader2, UploadCloud, X } from 'lucide-react';
import { formatBytes } from '../services/storageManager';
import {
  readBackupArchive,
  restoreBackupArchive,
  type RestoreSummary,
} from '../services/backupArchive';
import { useToast } from './ui/Toast';
import { cn } from '../lib/utils';

interface BackupRestorePromptProps {
  isOpen: boolean;
  userId: string;
  onClose: () => void;
  onRestored?: (summary: RestoreSummary) => void;
}

export const BackupRestorePrompt: React.FC<BackupRestorePromptProps> = ({
  isOpen,
  userId,
  onClose,
  onRestored,
}) => {
  const { showToast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setFile(null);
      setIsDragging(false);
      setIsRestoring(false);
      setError(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isRestoring) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isRestoring, onClose]);

  const pickFile = (next: File | undefined | null) => {
    if (!next) return;
    setFile(next);
    setError(null);
  };

  const handleRestore = async () => {
    if (!file || isRestoring) return;
    setIsRestoring(true);
    setError(null);
    try {
      const archive = await readBackupArchive(file);
      const summary = await restoreBackupArchive(archive, userId);
      const parts: string[] = [];
      if (summary.chats > 0) parts.push(`${summary.chats} chat${summary.chats === 1 ? '' : 's'}`);
      if (summary.projects > 0) parts.push(`${summary.projects} project${summary.projects === 1 ? '' : 's'}`);
      if (summary.workspaceFiles > 0) {
        parts.push(`${summary.workspaceFiles} workspace file${summary.workspaceFiles === 1 ? '' : 's'}`);
      }
      const hasAnything =
        parts.length > 0 ||
        summary.messages > 0 ||
        summary.settings;
      showToast(
        !hasAnything
          ? 'Nothing new to restore.'
          : parts.length > 0
            ? `Restored ${parts.join(' and ')}.`
            : 'Backup restored.',
        hasAnything ? 'success' : 'info'
      );
      onRestored?.(summary);
      onClose();
    } catch (err) {
      setError((err as Error)?.message || 'Could not restore this backup.');
    } finally {
      setIsRestoring(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key="restore-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={() => {
            if (!isRestoring) onClose();
          }}
          className="fixed inset-0 z-[999] flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm"
        >
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            transition={{ duration: 0.15 }}
            role="dialog"
            aria-modal="true"
            aria-labelledby="restore-backup-title"
            style={{ willChange: 'transform, opacity' }}
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-md bg-[var(--color-bg-elevated)] rounded-2xl overflow-hidden shadow-2xl border border-[var(--color-border-subtle)]"
          >
            <div className="px-7 pt-8 pb-6">
              <button
                onClick={onClose}
                disabled={isRestoring}
                className="absolute top-3.5 right-3.5 p-2 rounded-lg text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] transition-colors disabled:opacity-40 cursor-pointer disabled:cursor-default"
                aria-label="Start fresh"
              >
                <X size={16} />
              </button>

              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)]">
                <ArchiveRestore size={20} strokeWidth={1.9} />
              </div>

              <h2
                id="restore-backup-title"
                className="mt-5 text-xl font-semibold tracking-tight text-[var(--color-text-primary)]"
              >
                Have you used Aetheio before?
              </h2>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--color-text-secondary)]">
                Restore your chats, projects, settings, API keys, and pinned models from a backup.
              </p>

              <input
                ref={inputRef}
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                onChange={(e) => {
                  pickFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />

              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  pickFile(e.dataTransfer.files?.[0]);
                }}
                disabled={isRestoring}
                className={cn(
                  'mt-5 flex w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center transition-colors cursor-pointer disabled:cursor-default',
                  isDragging
                    ? 'border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)]/[0.06]'
                    : 'border-[var(--color-border-strong)]/60 hover:border-[var(--color-border-strong)] hover:bg-[var(--color-bg-hover)]/50'
                )}
              >
                {file ? (
                  <>
                    <FileArchive size={20} strokeWidth={1.7} className="text-[var(--color-brand-primary)]" />
                    <span className="max-w-full truncate text-[12.5px] font-medium text-[var(--color-text-primary)]">
                      {file.name}
                    </span>
                    <span className="text-[11px] text-[var(--color-text-tertiary)]">
                      {formatBytes(file.size)} · click to change
                    </span>
                  </>
                ) : (
                  <>
                    <UploadCloud size={20} strokeWidth={1.7} className="text-[var(--color-text-tertiary)]" />
                    <span className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
                      Drop your backup here
                    </span>
                    <span className="text-[11px] text-[var(--color-text-tertiary)]">
                      or browse for a .zip file
                    </span>
                  </>
                )}
              </button>

              {error && (
                <p className="mt-4 flex items-start gap-1.5 rounded-lg border border-red-500/20 bg-red-500/[0.06] px-3 py-2 text-[12px] leading-snug text-red-600 dark:text-red-400">
                  <AlertCircle size={13} className="mt-0.5 shrink-0" />
                  {error}
                </p>
              )}

              <div className="mt-5 flex flex-col gap-2">
                <button
                  onClick={() => void handleRestore()}
                  disabled={!file || isRestoring}
                  aria-busy={isRestoring}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--color-text-primary)] px-4 py-3 text-[13px] font-semibold text-[var(--color-bg-primary)] transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer disabled:cursor-default"
                >
                  {isRestoring ? <Loader2 size={15} className="animate-spin" /> : <ArchiveRestore size={15} />}
                  {isRestoring ? 'Restoring…' : 'Restore backup'}
                </button>
                <button
                  onClick={onClose}
                  disabled={isRestoring}
                  className="w-full rounded-xl px-4 py-2.5 text-[12px] font-medium text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-secondary)] disabled:opacity-40 cursor-pointer"
                >
                  Start fresh
                </button>
              </div>

              <p className="mt-4 text-center text-[10.5px] text-[var(--color-text-tertiary)]">
                Backups may contain API keys and pinned models. Keep this file private.
              </p>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
