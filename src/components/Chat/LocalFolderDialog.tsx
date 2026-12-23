import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { AlertTriangle, Check, FolderOpen, X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { nativeBridge } from '../../services/native/bridge';
import { useLocalFolderStore } from '../../services/native/localFolders';

interface LocalFolderDialogProps {
  isOpen: boolean;
  onClose: () => void;
  sessionId?: string | null;
}

export const LocalFolderDialog = ({ isOpen, onClose, sessionId }: LocalFolderDialogProps) => {
  const workspaceId = useLocalFolderStore((state) =>
    sessionId ? state.sessionWorkspaces[sessionId] : state.pendingWorkspaceId
  );
  const workspace = useLocalFolderStore((state) =>
    workspaceId ? state.workspaces[workspaceId] : undefined
  );
  const workspaces = useLocalFolderStore((state) => state.workspaces);
  const sessionWorkspaces = useLocalFolderStore((state) => state.sessionWorkspaces);
  const addFolder = useLocalFolderStore((state) => state.addFolder);
  const attach = useLocalFolderStore((state) => state.attach);
  const join = useLocalFolderStore((state) => state.join);
  const detach = useLocalFolderStore((state) => state.detach);
  const setAllowCommands = useLocalFolderStore((state) => state.setAllowCommands);
  const setPendingWorkspace = useLocalFolderStore((state) => state.setPendingWorkspace);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const available = nativeBridge() !== null;

  const chatCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const id of Object.values(sessionWorkspaces)) {
      counts[id] = (counts[id] ?? 0) + 1;
    }
    return counts;
  }, [sessionWorkspaces]);

  const otherWorkspaces = useMemo(
    () =>
      Object.values(workspaces)
        .filter((entry) => entry.id !== workspaceId)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [workspaces, workspaceId]
  );

  useEffect(() => {
    if (!isOpen) {
      setError(null);
      setBusy(false);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const useWorkspace = (id: string) => {
    if (sessionId) {
      void run(() => join(sessionId, id));
      return;
    }
    setPendingWorkspace(id);
  };

  const releaseWorkspace = () => {
    if (sessionId) {
      void run(() => detach(sessionId));
      return;
    }
    setPendingWorkspace(null);
  };

  const body = (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.17 }}
        className="absolute inset-0 bg-black/55 backdrop-blur-[2px]"
        onClick={onClose}
      />
      <motion.div
        initial={{ opacity: 0, scale: 0.97, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.97, y: 8 }}
        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="local-folder-title"
        className="ui-popover relative flex w-full max-w-md flex-col overflow-hidden rounded-2xl bg-[var(--color-bg-elevated)]"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--color-border-subtle)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <FolderOpen size={17} strokeWidth={1.8} className="text-[var(--color-text-secondary)]" />
            <div>
              <h3 id="local-folder-title" className="text-sm font-semibold leading-tight text-[var(--color-text-primary)]">
                Local folder
              </h3>
              <p className="mt-0.5 text-[11px] leading-tight text-[var(--color-text-tertiary)]">
                Work in a real folder on this PC
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg p-1.5 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
          >
            <X size={16} strokeWidth={1.8} />
          </button>
        </div>

        <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-5">
          {!available ? (
            <p className="text-[12.5px] leading-relaxed text-[var(--color-text-secondary)]">
              Local folders are part of the Windows app. This chat keeps using the private
              workspace stored in your browser.
            </p>
          ) : workspace ? (
            <>
              <div className="rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] px-3 py-2.5">
                <p className="break-all font-mono text-[11.5px] leading-relaxed text-[var(--color-text-secondary)]">
                  {workspace.root}
                </p>
              </div>

              {!sessionId && (
                <p className="text-[11px] leading-relaxed text-[var(--color-text-tertiary)]">
                  This chat joins the folder when you send its first message.
                </p>
              )}

              <button
                type="button"
                onClick={() => run(async () => void (await nativeBridge()?.reveal(workspace.id)))}
                className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[12.5px] text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-bg-hover)] cursor-pointer"
              >
                <span>Open in Explorer</span>
                <FolderOpen size={14} strokeWidth={1.8} className="text-[var(--color-text-tertiary)]" />
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={workspace.allowCommands}
                onClick={() => run(() => setAllowCommands(workspace.id, !workspace.allowCommands))}
                className="flex w-full items-start justify-between gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-[var(--color-bg-hover)] cursor-pointer"
              >
                <span className="min-w-0">
                  <span className="block text-[12.5px] text-[var(--color-text-primary)]">
                    Run commands
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-[var(--color-text-tertiary)]">
                    The agent can run PowerShell commands, git, npm, and scripts in this folder.
                  </span>
                </span>
                <span
                  className={cn(
                    'mt-0.5 flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors',
                    workspace.allowCommands
                      ? 'border-[var(--color-text-primary)] bg-[var(--color-text-primary)]'
                      : 'border-[var(--color-border-strong)] bg-transparent'
                  )}
                >
                  <span
                    className={cn(
                      'size-3.5 rounded-full transition-transform',
                      workspace.allowCommands
                        ? 'translate-x-[18px] bg-[var(--color-bg-primary)]'
                        : 'translate-x-[3px] bg-[var(--color-border-strong)]'
                    )}
                  />
                </span>
              </button>

              {workspace.allowCommands && (
                <p className="flex items-start gap-2 rounded-xl bg-[var(--color-bg-secondary)] px-3 py-2 text-[11px] leading-relaxed text-[var(--color-text-secondary)]">
                  <AlertTriangle size={13} strokeWidth={1.8} className="mt-0.5 shrink-0 text-[var(--color-text-tertiary)]" />
                  Commands run with your Windows account and apply to every chat in this folder.
                  Only enable this for a folder you trust the agent to change.
                </p>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={releaseWorkspace}
                className="w-full rounded-xl px-3 py-2 text-left text-[12px] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
              >
                {sessionId ? 'Remove from this chat' : "Don't use this folder"}
              </button>
            </>
          ) : (
            <>
              <p className="text-[12.5px] leading-relaxed text-[var(--color-text-secondary)]">
                Pick a project folder to set it as the default working directory. The agent reads
                and edits files directly on this PC.
              </p>
              {!sessionId && (
                <p className="text-[11px] leading-relaxed text-[var(--color-text-tertiary)]">
                  This new chat will open inside the folder you choose.
                </p>
              )}
              <button
                type="button"
                autoFocus
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    if (sessionId) {
                      await attach(sessionId);
                      return;
                    }
                    const added = await addFolder();
                    if (added) setPendingWorkspace(added.id);
                  })
                }
                className="w-full rounded-xl bg-[var(--color-text-primary)] px-4 py-2.5 text-[12.5px] font-semibold text-[var(--color-bg-primary)] transition-opacity hover:opacity-85 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
              >
                {busy ? 'Choosing…' : 'Choose a folder…'}
              </button>
            </>
          )}

          {available && otherWorkspaces.length > 0 && (
            <div className="space-y-1">
              <p className="px-3 text-[11px] leading-relaxed text-[var(--color-text-tertiary)]">
                Folders on this PC
              </p>
              {otherWorkspaces.map((entry) => {
                const count = chatCounts[entry.id] ?? 0;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    disabled={busy}
                    onClick={() => useWorkspace(entry.id)}
                    className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors hover:bg-[var(--color-bg-hover)] cursor-pointer"
                  >
                    <FolderOpen size={14} strokeWidth={1.8} className="shrink-0 text-[var(--color-text-tertiary)]" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] text-[var(--color-text-primary)]">
                        {entry.name}
                      </span>
                      <span className="block truncate font-mono text-[10.5px] text-[var(--color-text-tertiary)]">
                        {entry.root}
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--color-text-tertiary)]">
                      {count === 1 ? '1 chat' : `${count} chats`}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {error && (
            <p role="alert" className="text-[11.5px] leading-relaxed text-[var(--color-text-secondary)]">
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end border-t border-[var(--color-border-subtle)] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="flex items-center gap-1.5 rounded-lg bg-[var(--color-text-primary)] px-4 py-1.5 text-[12px] font-semibold text-[var(--color-bg-primary)] transition-opacity hover:opacity-85 active:scale-[0.97] cursor-pointer"
          >
            <Check size={13} strokeWidth={2.4} />
            Done
          </button>
        </div>
      </motion.div>
    </div>
  );

  // The portal has to sit outside AnimatePresence: a portal cannot be its
  // child, and it would render nothing.
  const content = <AnimatePresence>{isOpen && body}</AnimatePresence>;
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
};
