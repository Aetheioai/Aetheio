import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderX,
  GitBranch,
  Plus,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import {
  nativeBridge,
  type NativeGitInfo,
  type NativeWorkspaceInfo,
} from '../../services/native/bridge';
import { useLocalFolderStore } from '../../services/native/localFolders';
import { useSessionDiffStore } from '../../store/useSessionDiffStore';
import { useToast } from '../ui/Toast';

interface ComposerContextBarProps {
  activeChatId?: string | null;
  activeWorkspace?: NativeWorkspaceInfo;
  onOpenFolderSettings: () => void;
}

type OpenMenuKind = 'folder' | 'branch' | null;

interface MenuPos {
  bottom: number;
  left: number;
}

function computeAbovePosition(trigger: DOMRect, menuWidth: number): MenuPos {
  const left = Math.min(
    Math.max(8, trigger.left),
    Math.max(8, window.innerWidth - menuWidth - 8)
  );
  return {
    bottom: Math.max(8, window.innerHeight - trigger.top + 6),
    left,
  };
}

const TRIGGER_CLASS = cn(
  'composer-toggle inline-flex h-7 max-w-[145px] shrink-0 items-center gap-1 rounded-full px-2 text-[12px] font-medium',
  'text-[var(--color-text-secondary)] transition-colors cursor-pointer select-none',
  'hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]',
  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--color-brand-primary)]'
);

const ITEM_CLASS = cn(
  'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px]',
  'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]',
  'cursor-pointer select-none transition-colors'
);

export const ComposerContextBar: React.FC<ComposerContextBarProps> = memo(
  ({ activeChatId, activeWorkspace, onOpenFolderSettings }) => {
    const { showToast } = useToast();
    const workspacesMap = useLocalFolderStore((s) => s.workspaces);
    const addFolder = useLocalFolderStore((s) => s.addFolder);
    const attach = useLocalFolderStore((s) => s.attach);
    const join = useLocalFolderStore((s) => s.join);
    const detach = useLocalFolderStore((s) => s.detach);
    const setPendingWorkspace = useLocalFolderStore((s) => s.setPendingWorkspace);

    const workspaces = useMemo(
      () => Object.values(workspacesMap).sort((a, b) => a.name.localeCompare(b.name)),
      [workspacesMap]
    );
    const sessionDiffTick = useSessionDiffStore((s) => {
      const map = activeChatId ? s.bySession[activeChatId] : undefined;
      if (!map) return 0;
      let latest = 0;
      for (const item of Object.values(map)) {
        if (item.updatedAt > latest) latest = item.updatedAt;
      }
      return latest;
    });

    const [openMenu, setOpenMenu] = useState<OpenMenuKind>(null);
    const [menuPos, setMenuPos] = useState<MenuPos>({ bottom: 0, left: 0 });
    const [gitInfo, setGitInfo] = useState<NativeGitInfo | null>(null);
    const [gitLoading, setGitLoading] = useState(false);
    const [gitBusy, setGitBusy] = useState(false);
    const [gitError, setGitError] = useState<string | null>(null);
    const [newBranchName, setNewBranchName] = useState('');
    const [creatingBranch, setCreatingBranch] = useState(false);

    const folderBtnRef = useRef<HTMLButtonElement>(null);
    const branchBtnRef = useRef<HTMLButtonElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const newBranchInputRef = useRef<HTMLInputElement>(null);
    const gitReqSeqRef = useRef(0);

    const refreshGitInfo = useCallback(async (workspaceId: string | undefined) => {
      const seq = ++gitReqSeqRef.current;
      const api = nativeBridge();
      if (!workspaceId || !api?.gitInfo) {
        setGitInfo(null);
        setGitError(null);
        setGitLoading(false);
        return;
      }
      setGitLoading(true);
      setGitError(null);
      try {
        const info = await api.gitInfo(workspaceId);
        if (gitReqSeqRef.current !== seq) return;
        setGitInfo(info);
      } catch {
        if (gitReqSeqRef.current !== seq) return;
        setGitInfo(null);
      } finally {
        if (gitReqSeqRef.current === seq) setGitLoading(false);
      }
    }, []);

    useEffect(() => {
      setOpenMenu(null);
      setCreatingBranch(false);
      setNewBranchName('');
      setGitError(null);
      void refreshGitInfo(activeWorkspace?.id);
    }, [activeWorkspace?.id, activeChatId, refreshGitInfo]);

    // Refresh Git branch/dirty indicator when the active folder changes on disk
    // or the agent records a new file edit in this session.
    useEffect(() => {
      const workspaceId = activeWorkspace?.id;
      const workspaceRoot = activeWorkspace?.root;
      const api = nativeBridge();
      if (!workspaceId || !api?.onFsChanged) return;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const unsubscribe = api.onFsChanged((payload) => {
        if (payload.sessionId !== activeChatId && payload.root !== workspaceRoot) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          void refreshGitInfo(workspaceId);
        }, 400);
      });
      return () => {
        if (timer) clearTimeout(timer);
        unsubscribe();
      };
    }, [activeWorkspace?.id, activeWorkspace?.root, activeChatId, refreshGitInfo]);

    useEffect(() => {
      if (!activeWorkspace?.id || sessionDiffTick === 0) return;
      void refreshGitInfo(activeWorkspace.id);
    }, [activeWorkspace?.id, sessionDiffTick, refreshGitInfo]);

    useEffect(() => {
      if (!creatingBranch) return;
      const id = requestAnimationFrame(() => newBranchInputRef.current?.focus());
      return () => cancelAnimationFrame(id);
    }, [creatingBranch]);

    const updatePositionFor = useCallback((kind: Exclude<OpenMenuKind, null>) => {
      const btn = kind === 'folder' ? folderBtnRef.current : branchBtnRef.current;
      if (!btn) return;
      const width = kind === 'folder' ? 280 : 270;
      setMenuPos(computeAbovePosition(btn.getBoundingClientRect(), width));
    }, []);

    const toggleMenu = useCallback(
      (kind: Exclude<OpenMenuKind, null>) => {
        setGitError(null);
        setCreatingBranch(false);
        setOpenMenu((prev) => {
          if (prev === kind) return null;
          updatePositionFor(kind);
          if (kind === 'branch' && activeWorkspace?.id) {
            void refreshGitInfo(activeWorkspace.id);
          }
          return kind;
        });
      },
      [activeWorkspace?.id, refreshGitInfo, updatePositionFor]
    );

    useLayoutEffect(() => {
      if (!openMenu) return;
      updatePositionFor(openMenu);
    }, [openMenu, updatePositionFor]);

    useEffect(() => {
      if (!openMenu) return;
      const rafId = requestAnimationFrame(() => {
        menuRef.current?.querySelector<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)')?.focus();
      });
      const onPointerDown = (e: PointerEvent) => {
        const target = e.target as Node;
        if (
          menuRef.current?.contains(target) ||
          folderBtnRef.current?.contains(target) ||
          branchBtnRef.current?.contains(target)
        ) {
          return;
        }
        setOpenMenu(null);
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          const trigger = openMenu === 'folder' ? folderBtnRef.current : branchBtnRef.current;
          setOpenMenu(null);
          requestAnimationFrame(() => trigger?.focus());
          return;
        }
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
          if (document.activeElement === newBranchInputRef.current) return;
          const items = Array.from(
            menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)') ?? []
          );
          if (items.length === 0) return;
          e.preventDefault();
          const idx = items.indexOf(document.activeElement as HTMLButtonElement);
          let next = 0;
          if (e.key === 'ArrowDown') next = (idx + 1 + items.length) % items.length;
          else if (e.key === 'ArrowUp') next = (idx - 1 + items.length) % items.length;
          else if (e.key === 'End') next = items.length - 1;
          items[next]?.focus();
        }
      };
      const onResize = () => updatePositionFor(openMenu);
      document.addEventListener('pointerdown', onPointerDown);
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('resize', onResize);
      return () => {
        cancelAnimationFrame(rafId);
        document.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('resize', onResize);
      };
    }, [openMenu, updatePositionFor]);

    const selectGeneralMode = useCallback(async () => {
      setOpenMenu(null);
      try {
        if (activeChatId) {
          await detach(activeChatId);
        } else {
          setPendingWorkspace(null);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not detach folder.', 'error');
      }
    }, [activeChatId, detach, setPendingWorkspace, showToast]);

    const selectWorkspace = useCallback(
      async (workspaceId: string) => {
        setOpenMenu(null);
        try {
          if (activeChatId) {
            await join(activeChatId, workspaceId);
          } else {
            setPendingWorkspace(workspaceId);
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Could not attach folder.', 'error');
        }
      },
      [activeChatId, join, setPendingWorkspace, showToast]
    );

    const handleAddFolder = useCallback(async () => {
      setOpenMenu(null);
      if (!nativeBridge()) {
        showToast('Folder picker is only available inside the desktop app.', 'warning');
        return;
      }
      try {
        if (activeChatId) {
          const chosen = await attach(activeChatId);
          if (chosen) showToast(`Attached "${chosen.name}"`, 'success');
          return;
        }
        const added = await addFolder();
        if (added) {
          setPendingWorkspace(added.id);
          showToast(`Added "${added.name}"`, 'success');
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not open folder picker.', 'error');
      }
    }, [activeChatId, addFolder, attach, setPendingWorkspace, showToast]);

    const handleCheckout = useCallback(
      async (branch: string, createNew: boolean) => {
        const api = nativeBridge();
        if (!activeWorkspace || !api?.gitCheckout) return;
        const trimmed = branch.trim();
        if (!trimmed) return;
        setGitBusy(true);
        setGitError(null);
        try {
          const res = await api.gitCheckout(activeWorkspace.id, trimmed, createNew);
          setGitInfo(res.info);
          if (!res.ok) {
            const msg = res.error || `Could not switch to "${trimmed}".`;
            setGitError(msg);
            showToast(msg, 'error');
            return;
          }
          setCreatingBranch(false);
          setNewBranchName('');
          setOpenMenu(null);
          showToast(
            createNew ? `Created & switched to "${trimmed}"` : `Switched to "${trimmed}"`,
            'success'
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Git branch switch failed.';
          setGitError(msg);
          showToast(msg, 'error');
        } finally {
          setGitBusy(false);
        }
      },
      [activeWorkspace, showToast]
    );

    const handleReveal = useCallback(() => {
      setOpenMenu(null);
      if (!activeWorkspace) return;
      void nativeBridge()?.reveal(activeWorkspace.id);
    }, [activeWorkspace]);

    const branchLabel = gitInfo?.detached
      ? `detached (${gitInfo.branch || 'HEAD'})`
      : gitInfo?.branch || 'HEAD';

    // On web without Electron native bridge or known folders, hide the dead folder switcher.
    if (!nativeBridge() && workspaces.length === 0 && !activeWorkspace) {
      return null;
    }

    return (
      <>
        <button
          ref={folderBtnRef}
          type="button"
          onClick={() => toggleMenu('folder')}
          aria-expanded={openMenu === 'folder'}
          aria-haspopup="menu"
          title={activeWorkspace ? activeWorkspace.root : 'Choose a project folder or work across any folder'}
          data-on={Boolean(activeWorkspace) || openMenu === 'folder'}
          className={TRIGGER_CLASS}
        >
          <Folder
            size={12}
            strokeWidth={1.85}
            className={cn(
              'shrink-0',
              activeWorkspace ? 'text-[var(--color-text-secondary)]' : 'text-[var(--ui-muted)]'
            )}
          />
          <span className="truncate">
            {activeWorkspace ? activeWorkspace.name : 'No Project'}
          </span>
          <ChevronDown
            size={11}
            className={cn(
              'shrink-0 text-[var(--ui-muted)] transition-transform duration-150',
              openMenu === 'folder' && 'rotate-180'
            )}
          />
        </button>

        {activeWorkspace && gitInfo?.isRepo && (
          <button
            ref={branchBtnRef}
            type="button"
            onClick={() => toggleMenu('branch')}
            aria-expanded={openMenu === 'branch'}
            aria-haspopup="menu"
            title={`Git branch: ${branchLabel}${gitInfo.hasChanges ? ' (uncommitted changes)' : ''}`}
            data-on={openMenu === 'branch'}
            className={TRIGGER_CLASS}
          >
            <GitBranch size={12} strokeWidth={1.85} className="shrink-0 text-[var(--ui-muted)]" />
            <span className="truncate">{branchLabel}</span>
            {gitInfo.hasChanges && (
              <span
                aria-label="Uncommitted changes"
                className="shrink-0 font-mono text-[11px] font-semibold leading-none text-amber-600 dark:text-amber-400"
              >
                *
              </span>
            )}
            <ChevronDown
              size={11}
              className={cn(
                'shrink-0 text-[var(--ui-muted)] transition-transform duration-150',
                openMenu === 'branch' && 'rotate-180'
              )}
            />
          </button>
        )}

        {openMenu &&
          createPortal(
            <div
              ref={menuRef}
              role="menu"
              style={{ bottom: menuPos.bottom, left: menuPos.left }}
              className={cn(
                'ui-popover fixed z-[1200] bg-[var(--color-bg-elevated)] p-1.5',
                openMenu === 'folder' ? 'w-[280px]' : 'w-[270px]'
              )}
            >
              {openMenu === 'folder' && (
                <div className="space-y-0.5">
                  {workspaces.length > 0 && (
                    <div className="max-h-52 overflow-y-auto custom-scrollbar space-y-0.5">
                      {workspaces.map((ws) => {
                        const selected = activeWorkspace?.id === ws.id;
                        return (
                          <button
                            key={ws.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            onClick={() => void selectWorkspace(ws.id)}
                            title={ws.root}
                            className={ITEM_CLASS}
                          >
                            <Folder size={13} className="shrink-0 text-[var(--ui-muted)]" />
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-[var(--color-text-primary)]">
                                {ws.name}
                              </div>
                            </div>
                            {selected && (
                              <Check size={13} className="shrink-0 text-[var(--color-text-primary)]" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {workspaces.length > 0 && (
                    <div className="my-1 border-t border-[var(--color-border-subtle)]" />
                  )}

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleAddFolder()}
                    className={ITEM_CLASS}
                  >
                    <FolderPlus size={13} className="shrink-0 text-[var(--ui-muted)]" />
                    <span>New Project</span>
                  </button>

                  <div className="my-1 border-t border-[var(--color-border-subtle)]" />

                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={!activeWorkspace}
                    onClick={() => void selectGeneralMode()}
                    className={ITEM_CLASS}
                  >
                    <FolderX size={13} className="shrink-0 text-[var(--ui-muted)]" />
                    <span className="flex-1 truncate">No Project</span>
                    {!activeWorkspace && (
                      <Check size={13} className="shrink-0 text-[var(--color-text-primary)]" />
                    )}
                  </button>

                  {activeWorkspace && (
                    <>
                      <div className="my-1 border-t border-[var(--color-border-subtle)]" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={handleReveal}
                        className={ITEM_CLASS}
                      >
                        <FolderOpen size={13} className="shrink-0 text-[var(--ui-muted)]" />
                        <span>Open in Explorer</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenFolderSettings();
                        }}
                        className={ITEM_CLASS}
                      >
                        <SlidersHorizontal size={13} className="shrink-0 text-[var(--ui-muted)]" />
                        <span>Folder permissions…</span>
                      </button>
                    </>
                  )}
                </div>
              )}

              {openMenu === 'branch' && activeWorkspace && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between px-2.5 py-1">
                    <span className="text-[11px] font-medium text-[var(--ui-muted)]">
                      Git Branches
                    </span>
                    <button
                      type="button"
                      onClick={() => void refreshGitInfo(activeWorkspace.id)}
                      disabled={gitLoading || gitBusy}
                      aria-label="Refresh branches"
                      title="Refresh branches"
                      className="rounded p-1 text-[var(--ui-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer disabled:opacity-40"
                    >
                      <RefreshCw size={11} className={gitLoading ? 'animate-spin' : ''} />
                    </button>
                  </div>

                  {gitError && (
                    <div className="mx-1 flex items-start gap-1.5 rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-500">
                      <AlertCircle size={12} className="mt-0.5 shrink-0" />
                      <span className="break-words">{gitError}</span>
                    </div>
                  )}

                  {gitInfo?.unborn && (
                    <div className="mx-1 rounded-lg bg-[var(--ui-sunken)] px-2.5 py-1.5 text-[11px] text-[var(--ui-muted)]">
                      Repository has no commits yet ({gitInfo.branch}).
                    </div>
                  )}

                  <div className="max-h-52 overflow-y-auto custom-scrollbar space-y-0.5">
                    {(gitInfo?.branches ?? []).map((branch) => {
                      const isCurrent = !gitInfo?.detached && gitInfo?.branch === branch;
                      return (
                        <button
                          key={branch}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isCurrent}
                          disabled={gitBusy}
                          onClick={() => {
                            if (isCurrent) {
                              setOpenMenu(null);
                              return;
                            }
                            void handleCheckout(branch, false);
                          }}
                          className={cn(ITEM_CLASS, gitBusy && 'opacity-50 pointer-events-none')}
                        >
                          <GitBranch size={13} className="shrink-0 text-[var(--ui-muted)]" />
                          <span className="min-w-0 flex-1 truncate">{branch}</span>
                          {isCurrent && (
                            <Check size={13} className="shrink-0 text-[var(--color-brand-primary)]" />
                          )}
                        </button>
                      );
                    })}
                    {(gitInfo?.branches.length ?? 0) === 0 && !gitInfo?.unborn && (
                      <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--ui-muted)]">
                        No local branches found
                      </div>
                    )}
                  </div>

                  <div className="my-1 border-t border-[var(--color-border-subtle)]" />

                  {creatingBranch ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleCheckout(newBranchName, true);
                      }}
                      className="flex items-center gap-1 px-1 pb-0.5"
                    >
                      <input
                        ref={newBranchInputRef}
                        type="text"
                        value={newBranchName}
                        onChange={(e) => setNewBranchName(e.target.value)}
                        placeholder="new-branch-name"
                        disabled={gitBusy}
                        className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-primary)] px-2 text-[12px] text-[var(--color-text-primary)] outline-none focus:border-[var(--color-brand-primary)]"
                      />
                      <button
                        type="submit"
                        disabled={gitBusy || !newBranchName.trim()}
                        className="h-7 shrink-0 rounded-lg bg-[var(--color-brand-primary)] px-2.5 text-[11.5px] font-medium text-white cursor-pointer disabled:opacity-40"
                      >
                        Create
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={gitBusy}
                      onClick={() => setCreatingBranch(true)}
                      className={ITEM_CLASS}
                    >
                      <Plus size={13} className="shrink-0" />
                      <span>Create new branch…</span>
                    </button>
                  )}
                </div>
              )}
            </div>,
            document.body
          )}
      </>
    );
  }
);
