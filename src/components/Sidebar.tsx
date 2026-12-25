import React, { useRef, useState, useEffect, useCallback, useMemo, memo } from 'react';
import { createPortal } from 'react-dom';
import {
    Settings,
    X,
    ChevronDown,
    ChevronRight,
    Folder,
    FolderOpen,
    FolderPlus,
    ListFilter,
    Check,
    Plus,
    Trash2,
    Search,
    MoreHorizontal,
} from 'lucide-react';
import type { ChatSession, NavView, UserProfile } from '../types';
import { ChatSessionItem } from './Chat/ChatSessionItem';
import { cn } from '../lib/utils';
import { AetheioLogo } from './icons';
import { usePinnedSessions } from '../hooks/usePinnedSessions';
import { nativeBridge } from '../services/native/bridge';
import { useLocalFolderStore } from '../services/native/localFolders';

const GROUP_LABEL = 'text-[11px] font-medium leading-none tracking-[0.02em] text-[var(--color-text-tertiary)]';

const monthName = (date: Date) => date.toLocaleDateString('en-US', { month: 'long' });

const parseDate = (val: unknown): Date => {
    if (!val) return new Date();
    if (typeof val === 'number') return new Date(val);
    if (typeof val === 'object' && typeof (val as { toDate?: () => Date }).toDate === 'function') {
        return (val as { toDate: () => Date }).toDate();
    }
    const d = new Date(val as string);
    return isNaN(d.getTime()) ? new Date() : d;
};

const getSessionGroup = (date: Date) => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const lastWeek = new Date(today);
    lastWeek.setDate(lastWeek.getDate() - 7);

    if (date >= today) return 'Today';
    if (date >= yesterday) return 'Yesterday';
    if (date >= lastWeek) return 'Last 7 days';
    if (date.getFullYear() === now.getFullYear()) return monthName(date);
    return `${monthName(date)} ${date.getFullYear()}`;
};

type SidebarItem =
    | { type: 'header'; id: string; label: string }
    | { type: 'session'; id: string; session: ChatSession };

const INITIAL_VISIBLE_ITEMS = 12;
const VISIBLE_ITEMS_BATCH = 12;
const SCROLL_GROW_THRESHOLD_PX = 120;
const PROJECT_CHATS_PREVIEW_LIMIT = 6;

type ProjectSortMode = 'recent' | 'name';

/* ── Session list ────────────────────────────────────────────────────────
 * The session list owns its own transient UI state (pinned ids, which row has
 * its menu open, infinite scroll) so a drawer drag or a viewport change in the
 * shell never re-renders a hundred chat rows. */
interface SidebarContentProps {
    isMobileDrawer: boolean;
    /** Both trees are always mounted once warm; only the open one may page in. */
    isOpen: boolean;
    chatSessions: ChatSession[];
    activeChatId: string | null;
    onSelectChat: (id: string | null) => void;
    loading: boolean;
    error: string | null;
    onLoginClick: () => void;
    onRenameChat?: (id: string, newTitle: string) => void;
    onDeleteChat?: (id: string) => void;
    currentView: NavView;
    onNavigate: (view: NavView) => void;
    userProfile: UserProfile | null;
    authUserEmail?: string | null;
    onOpenSettings: (tab?: string) => void;
    onLogout: () => void;
    onLoadMore: () => void;
    hasMore: boolean;
    isFetchingMore: boolean;
    closeSidebar: () => void;
    onNewChatInWorkspace: (workspaceId: string) => void;
    isLocalOnly?: boolean;
    onExitLocalMode?: () => void;
}

/**
 * One session row with its own stable handlers, so memo(ChatSessionItem) is
 * not defeated by a fresh inline callback on every sidebar render. The sidebar
 * re-renders on menu/pin/workspace changes; without this every row in a long
 * history re-rendered with it.
 */
const SessionRow = memo(function SessionRow({
    session,
    isActive,
    isMenuOpen,
    showRelativeTime,
    onSelectChat,
    onRenameChat,
    onDeleteChat,
    onTogglePin,
    onMenuOpenChange,
    closeSidebar,
}: {
    session: ChatSession;
    isActive: boolean;
    isMenuOpen: boolean;
    showRelativeTime?: boolean;
    onSelectChat: (id: string) => void;
    onRenameChat?: (id: string, title: string) => void;
    onDeleteChat?: (id: string) => void;
    onTogglePin: (id: string) => void;
    onMenuOpenChange: (sessionId: string | null) => void;
    closeSidebar: () => void;
}) {
    const handleSelect = useCallback(() => {
        closeSidebar();
        onSelectChat(session.id);
    }, [closeSidebar, onSelectChat, session.id]);
    const handleMenuOpenChange = useCallback(
        (open: boolean) => onMenuOpenChange(open ? session.id : null),
        [onMenuOpenChange, session.id]
    );

    return (
        <ChatSessionItem
            session={session}
            isActive={isActive}
            showRelativeTime={showRelativeTime}
            onSelect={handleSelect}
            onRename={onRenameChat}
            onDelete={onDeleteChat}
            onTogglePin={onTogglePin}
            isMenuOpen={isMenuOpen}
            onMenuOpenChange={handleMenuOpenChange}
        />
    );
});

const SidebarContent = memo(function SidebarContent({
    isMobileDrawer, isOpen,
    chatSessions, activeChatId, onSelectChat, loading, error,
    onLoginClick: _onLoginClick, onRenameChat, onDeleteChat, onNavigate, userProfile: _userProfile, authUserEmail: _authUserEmail,
    onOpenSettings, onLogout: _onLogout, onLoadMore, hasMore, isFetchingMore, closeSidebar,
    onNewChatInWorkspace, isLocalOnly: _isLocalOnly, onExitLocalMode: _onExitLocalMode,
}: SidebarContentProps) {
    const { pinnedIds, togglePin } = usePinnedSessions();
    const workspaces = useLocalFolderStore((state) => state.workspaces);
    const sessionWorkspaces = useLocalFolderStore((state) => state.sessionWorkspaces);
    const pendingWorkspaceId = useLocalFolderStore((state) => state.pendingWorkspaceId);
    const addFolder = useLocalFolderStore((state) => state.addFolder);
    const removeWorkspace = useLocalFolderStore((state) => state.removeWorkspace);
    const hasNativeBridge = nativeBridge() !== null;
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const filterBtnRef = useRef<HTMLButtonElement>(null);
    const filterMenuRef = useRef<HTMLDivElement>(null);
    const projectMenuRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [activeMenuSessionId, setActiveMenuSessionId] = useState<string | null>(null);
    const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<string[]>([]);
    const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
    const [conversationsExpanded, setConversationsExpanded] = useState(true);
    const [projectSort, setProjectSort] = useState<ProjectSortMode>('recent');
    const [hideEmptyProjects, setHideEmptyProjects] = useState(false);
    const [filterMenuOpen, setFilterMenuOpen] = useState(false);
    const [filterMenuPos, setFilterMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
    const [projectMenu, setProjectMenu] = useState<{ workspaceId: string; top: number; left: number } | null>(null);

    const activeWorkspaceId = activeChatId
        ? sessionWorkspaces[activeChatId]
        : pendingWorkspaceId ?? undefined;

    const toggleWorkspace = useCallback((workspaceId: string) => {
        setCollapsedWorkspaces((ids) =>
            ids.includes(workspaceId) ? ids.filter((id) => id !== workspaceId) : [...ids, workspaceId]
        );
    }, []);

    const toggleProjectSeeAll = useCallback((workspaceId: string) => {
        setExpandedProjects((prev) => ({ ...prev, [workspaceId]: !prev[workspaceId] }));
    }, []);

    useEffect(() => {
        if (!filterMenuOpen) return;
        const onPointerDown = (e: PointerEvent) => {
            const target = e.target as Node;
            if (filterMenuRef.current?.contains(target) || filterBtnRef.current?.contains(target)) return;
            setFilterMenuOpen(false);
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setFilterMenuOpen(false);
        };
        const onScrollOrResize = () => setFilterMenuOpen(false);
        document.addEventListener('pointerdown', onPointerDown);
        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('resize', onScrollOrResize);
        window.addEventListener('scroll', onScrollOrResize, true);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown);
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('resize', onScrollOrResize);
            window.removeEventListener('scroll', onScrollOrResize, true);
        };
    }, [filterMenuOpen]);

    useEffect(() => {
        if (!projectMenu) return;
        const onPointerDown = (e: PointerEvent) => {
            if (projectMenuRef.current?.contains(e.target as Node)) return;
            setProjectMenu(null);
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setProjectMenu(null);
        };
        const onScrollOrResize = () => setProjectMenu(null);
        document.addEventListener('pointerdown', onPointerDown);
        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('resize', onScrollOrResize);
        window.addEventListener('scroll', onScrollOrResize, true);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown);
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('resize', onScrollOrResize);
            window.removeEventListener('scroll', onScrollOrResize, true);
        };
    }, [projectMenu]);

    const navigateAndClose = useCallback((action: () => void) => {
        closeSidebar();
        action();
    }, [closeSidebar]);

    const normalizedSearch = searchQuery.trim().toLowerCase();

    const { pinnedSessions, flattenedItems, workspaceGroups } = useMemo(() => {
        const pinned: ChatSession[] = [];
        const unpinned: ChatSession[] = [];
        const byWorkspace = new Map<string, ChatSession[]>();
        const matchesSession = (session: ChatSession) =>
            !normalizedSearch || (session.title || 'untitled').toLowerCase().includes(normalizedSearch);

        for (const session of chatSessions || []) {
            const workspaceId = sessionWorkspaces[session.id];
            if (workspaceId && workspaces[workspaceId]) {
                const wsNameMatches = normalizedSearch
                    ? workspaces[workspaceId].name.toLowerCase().includes(normalizedSearch)
                    : true;
                if (wsNameMatches || matchesSession(session)) {
                    const list = byWorkspace.get(workspaceId) ?? [];
                    list.push(session);
                    byWorkspace.set(workspaceId, list);
                }
                continue;
            }
            if (!matchesSession(session)) continue;
            const isPinned = Boolean(session.isPinned || pinnedIds.includes(session.id));
            // Keep the original object when nothing changed: a fresh spread
            // every render defeats memoisation for every row below it.
            const decorated = session.isPinned === isPinned ? session : { ...session, isPinned };
            (isPinned ? pinned : unpinned).push(decorated);
        }

        const items: SidebarItem[] = [];
        let lastGroup = '';

        for (const session of unpinned) {
            const activityDate = parseDate(session.lastMessageAt || session.updatedAt || session.createdAt);
            const group = getSessionGroup(activityDate);
            if (group !== lastGroup) {
                items.push({ type: 'header', label: group, id: `header-${group}` });
                lastGroup = group;
            }
            items.push({ type: 'session', session, id: session.id });
        }

        const sessionTime = (s?: ChatSession) =>
            s ? parseDate(s.lastMessageAt || s.updatedAt || s.createdAt).getTime() : 0;

        let groups = Object.values(workspaces).map((workspace) => {
            const list = (byWorkspace.get(workspace.id) ?? []).slice().sort(
                (a, b) => sessionTime(b) - sessionTime(a)
            );
            return {
                workspace,
                sessions: list,
                latestAt: sessionTime(list[0]),
            };
        });

        if (normalizedSearch) {
            groups = groups.filter(
                (g) =>
                    g.sessions.length > 0 ||
                    g.workspace.name.toLowerCase().includes(normalizedSearch)
            );
        } else if (hideEmptyProjects) {
            groups = groups.filter((g) => g.sessions.length > 0);
        }

        groups.sort((a, b) => {
            if (projectSort === 'recent' && a.latestAt !== b.latestAt) {
                return b.latestAt - a.latestAt;
            }
            return a.workspace.name.localeCompare(b.workspace.name);
        });

        return { pinnedSessions: pinned, flattenedItems: items, workspaceGroups: groups };
    }, [chatSessions, pinnedIds, workspaces, sessionWorkspaces, hideEmptyProjects, projectSort, normalizedSearch]);

    // ── Local windowing ─────────────────────────────────────────────────────
    // All chats arrive in one local-first load, so the lag guard is render-
    // side: mount a first batch, then grow it as the reader scrolls toward
    // the bottom of the list.
    const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_ITEMS);

    useEffect(() => {
        // Account switch / emptied list: start over from the first batch.
        if (chatSessions.length === 0) setVisibleCount(INITIAL_VISIBLE_ITEMS);
    }, [chatSessions.length]);

    const growVisibleItems = useCallback(() => {
        setVisibleCount((count) => Math.min(count + VISIBLE_ITEMS_BATCH, flattenedItems.length));
    }, [flattenedItems.length]);

    const handleListScroll = useCallback(
        (event: React.UIEvent<HTMLDivElement>) => {
            const container = event.currentTarget;
            if (container.scrollTop + container.clientHeight >= container.scrollHeight - SCROLL_GROW_THRESHOLD_PX) {
                growVisibleItems();
            }
        },
        [growVisibleItems]
    );

    // Fill short viewports: when the rendered window doesn't overflow the
    // container, pull the next batch — or the next remote page once the
    // whole local list is on screen.
    useEffect(() => {
        if (!isOpen || chatSessions.length === 0) return;
        if (visibleCount >= flattenedItems.length && !hasMore) return;
        const timer = setTimeout(() => {
            const container = scrollContainerRef.current;
            if (container && container.scrollHeight <= container.clientHeight + 10) {
                if (visibleCount < flattenedItems.length) {
                    growVisibleItems();
                } else if (hasMore && !isFetchingMore) {
                    onLoadMore();
                }
            }
        }, 400);
        return () => clearTimeout(timer);
    }, [isOpen, chatSessions.length, visibleCount, flattenedItems.length, hasMore, isFetchingMore, growVisibleItems, onLoadMore]);

    const visibleItems = useMemo(() => {
        const sliced = flattenedItems.slice(0, visibleCount);
        // Never strand a date header at the cut with no rows under it.
        while (sliced.length > 0 && sliced[sliced.length - 1].type === 'header') sliced.pop();
        return sliced;
    }, [flattenedItems, visibleCount]);

    const renderRow = (session: ChatSession) => (
        <SessionRow
            key={session.id}
            session={session}
            isActive={activeChatId === session.id}
            isMenuOpen={activeMenuSessionId === session.id}
            showRelativeTime
            onSelectChat={onSelectChat}
            onRenameChat={onRenameChat}
            onDeleteChat={onDeleteChat}
            onTogglePin={togglePin}
            onMenuOpenChange={setActiveMenuSessionId}
            closeSidebar={closeSidebar}
        />
    );

    const hasNoGeneralSessions = flattenedItems.length === 0 && pinnedSessions.length === 0;

    return (
        <div className="app-sidebar flex h-full flex-col overflow-hidden bg-[var(--color-bg-sidebar)] text-[var(--color-text-primary)]">
            <div className={cn(
                "flex h-12 shrink-0 items-center justify-between gap-2 px-3",
                isMobileDrawer && "h-14 px-3.5"
            )}>
                <div className="flex min-w-0 items-center gap-2">
                    <AetheioLogo className="h-4 w-4 shrink-0" />
                    <span className="truncate text-[13px] font-medium leading-none text-[var(--color-text-primary)]">
                        Aetheio
                    </span>
                </div>
                <div className="flex items-center gap-0.5">
                    <button
                        type="button"
                        onClick={() => {
                            setSearchOpen((prev) => {
                                const next = !prev;
                                if (next) {
                                    requestAnimationFrame(() => searchInputRef.current?.focus());
                                } else {
                                    setSearchQuery('');
                                }
                                return next;
                            });
                        }}
                        aria-label="Search conversations"
                        aria-expanded={searchOpen || Boolean(searchQuery)}
                        title="Search conversations"
                        className={cn(
                            "sb-icon-button flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer",
                            (searchOpen || Boolean(searchQuery)) && "bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]"
                        )}
                    >
                        <Search size={14} strokeWidth={1.8} />
                    </button>
                    {isMobileDrawer && (
                        <button
                            onClick={closeSidebar}
                            className="sb-icon-button flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
                            aria-label="Close sidebar"
                        >
                            <X size={15} strokeWidth={1.9} />
                        </button>
                    )}
                </div>
            </div>

            <nav aria-label="Workspace" className={cn("shrink-0 px-2 pb-1", isMobileDrawer && "px-3")}>
                <button
                    type="button"
                    onClick={() => navigateAndClose(() => {
                        onSelectChat(null);
                        onNavigate('chat');
                    })}
                    className={cn(
                        "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer select-none",
                        isMobileDrawer && "h-9"
                    )}
                >
                    <Plus size={15} strokeWidth={1.9} className="shrink-0" />
                    <span className="truncate">New chat</span>
                </button>
            </nav>

            {(searchOpen || Boolean(searchQuery)) && (
                <div className={cn("shrink-0 px-2 pb-2", isMobileDrawer && "px-3")}>
                    <div className="relative flex items-center">
                        <Search
                            size={13}
                            strokeWidth={1.8}
                            className="pointer-events-none absolute left-2.5 text-[var(--color-text-tertiary)]"
                        />
                        <input
                            ref={searchInputRef}
                            type="text"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                    e.stopPropagation();
                                    setSearchQuery('');
                                    setSearchOpen(false);
                                }
                            }}
                            placeholder="Search chats…"
                            aria-label="Search conversations"
                            className="h-8 w-full rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] pl-8 pr-8 text-[12.5px] text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)] focus:border-[var(--color-border-strong)]"
                        />
                        {searchQuery && (
                            <button
                                type="button"
                                onClick={() => {
                                    setSearchQuery('');
                                    searchInputRef.current?.focus();
                                }}
                                aria-label="Clear search"
                                className="absolute right-1.5 flex size-6 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                            >
                                <X size={12} strokeWidth={2.2} />
                            </button>
                        )}
                    </div>
                </div>
            )}

            <div
                ref={scrollContainerRef}
                onScroll={handleListScroll}
                className={cn(
                    "custom-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-2",
                    isMobileDrawer && "px-3"
                )}
            >
                {normalizedSearch && workspaceGroups.length === 0 && hasNoGeneralSessions && (
                    <p className="px-2.5 pt-4 text-[12.5px] text-[var(--sb-muted)]">
                        No matching chats
                    </p>
                )}

                {(hasNativeBridge || Object.keys(workspaces).length > 0) &&
                    (!normalizedSearch || workspaceGroups.length > 0) && (
                <div className="pt-1">
                    <div className="flex h-7 items-center justify-between pl-2 pr-1">
                        <span className={GROUP_LABEL}>Projects</span>
                        <div className="flex items-center gap-0.5">
                            <button
                                ref={filterBtnRef}
                                type="button"
                                onClick={() => {
                                    const rect = filterBtnRef.current?.getBoundingClientRect();
                                    if (rect) {
                                        const menuW = 208;
                                        const menuH = 152;
                                        setFilterMenuPos({
                                            top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menuH - 8)),
                                            left: Math.max(8, Math.min(rect.left, window.innerWidth - menuW - 8)),
                                        });
                                    }
                                    setFilterMenuOpen((open) => !open);
                                }}
                                aria-label="Filter and sort projects"
                                aria-expanded={filterMenuOpen}
                                title="Filter and sort projects"
                                className={cn(
                                    'sb-icon-button flex size-6 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer',
                                    (hideEmptyProjects || projectSort !== 'recent') && 'text-[var(--color-brand-primary)]'
                                )}
                            >
                                <ListFilter size={13} strokeWidth={1.85} />
                            </button>
                            {hasNativeBridge && (
                                <button
                                    type="button"
                                    onClick={() => void addFolder()}
                                    aria-label="Add project folder"
                                    title="Add project folder"
                                    className="sb-icon-button flex size-6 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                                >
                                    <FolderPlus size={13} strokeWidth={1.85} />
                                </button>
                            )}
                        </div>
                    </div>

                    {filterMenuOpen && createPortal(
                        <div
                            ref={filterMenuRef}
                            role="menu"
                            style={{ top: filterMenuPos.top, left: filterMenuPos.left }}
                            className="ui-popover fixed z-[320] w-52 bg-[var(--color-bg-elevated)] p-1"
                        >
                            <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--sb-muted)]">
                                Sort projects
                            </div>
                            <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={projectSort === 'recent'}
                                onClick={() => {
                                    setProjectSort('recent');
                                    setFilterMenuOpen(false);
                                }}
                                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                            >
                                <span>Recent activity</span>
                                {projectSort === 'recent' && <Check size={13} className="text-[var(--color-brand-primary)]" />}
                            </button>
                            <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={projectSort === 'name'}
                                onClick={() => {
                                    setProjectSort('name');
                                    setFilterMenuOpen(false);
                                }}
                                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                            >
                                <span>Name (A-Z)</span>
                                {projectSort === 'name' && <Check size={13} className="text-[var(--color-brand-primary)]" />}
                            </button>
                            <div className="my-1 border-t border-[var(--color-border-subtle)]" />
                            <button
                                type="button"
                                role="menuitemcheckbox"
                                aria-checked={hideEmptyProjects}
                                onClick={() => {
                                    setHideEmptyProjects((v) => !v);
                                    setFilterMenuOpen(false);
                                }}
                                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                            >
                                <span>Hide empty projects</span>
                                {hideEmptyProjects && <Check size={13} className="text-[var(--color-brand-primary)]" />}
                            </button>
                        </div>,
                        document.body
                    )}

                    {projectMenu && workspaces[projectMenu.workspaceId] && createPortal(
                        <div
                            ref={projectMenuRef}
                            role="menu"
                            aria-label="Project options"
                            style={{ top: projectMenu.top, left: projectMenu.left }}
                            className="ui-popover fixed z-[320] w-48 bg-[var(--color-bg-elevated)] p-1"
                        >
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                    const id = projectMenu.workspaceId;
                                    setProjectMenu(null);
                                    navigateAndClose(() => onNewChatInWorkspace(id));
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                            >
                                <Plus size={13} strokeWidth={2} />
                                <span>New chat</span>
                            </button>
                            {hasNativeBridge && (
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                        const id = projectMenu.workspaceId;
                                        setProjectMenu(null);
                                        void nativeBridge()?.reveal(id)?.catch(() => undefined);
                                    }}
                                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                                >
                                    <FolderOpen size={13} strokeWidth={1.85} />
                                    <span>Open in Explorer</span>
                                </button>
                            )}
                            <div className="my-1 border-t border-[var(--color-border-subtle)]" />
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                    const id = projectMenu.workspaceId;
                                    setProjectMenu(null);
                                    void removeWorkspace(id);
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-red-500 hover:bg-red-500/10 cursor-pointer"
                            >
                                <Trash2 size={13} strokeWidth={1.85} />
                                <span>Remove from Projects</span>
                            </button>
                        </div>,
                        document.body
                    )}

                    {workspaceGroups.length === 0 ? (
                        hasNativeBridge ? (
                            <button
                                type="button"
                                onClick={() => void addFolder()}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--sb-muted)] hover:bg-[var(--color-bg-hover)]/55 hover:text-[var(--color-text-primary)] cursor-pointer transition-colors"
                            >
                                <FolderPlus size={13} strokeWidth={1.8} className="shrink-0" />
                                <span className="truncate">Add a project folder…</span>
                            </button>
                        ) : null
                    ) : (
                        <div className="space-y-0.5">
                            {workspaceGroups.map(({ workspace, sessions: groupSessions }) => {
                                const collapsed = !normalizedSearch && collapsedWorkspaces.includes(workspace.id);
                                const isActiveFolder = activeWorkspaceId === workspace.id;
                                const isMenuOpenForFolder = projectMenu?.workspaceId === workspace.id;
                                const showAll = Boolean(normalizedSearch || expandedProjects[workspace.id]);
                                const visibleProjectSessions = showAll
                                    ? groupSessions
                                    : groupSessions.slice(0, PROJECT_CHATS_PREVIEW_LIMIT);
                                const hasOverflow = !normalizedSearch && groupSessions.length > PROJECT_CHATS_PREVIEW_LIMIT;
                                return (
                                    <div key={workspace.id}>
                                        <div
                                            className={cn(
                                                "group/proj flex min-h-[36px] items-center rounded-md hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] lg:min-h-[32px]",
                                                isActiveFolder
                                                    ? "bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]"
                                                    : "text-[var(--color-text-secondary)]"
                                            )}
                                        >
                                            <button
                                                type="button"
                                                onClick={() => toggleWorkspace(workspace.id)}
                                                aria-expanded={!collapsed}
                                                title={workspace.root}
                                                className="flex min-h-[36px] min-w-0 flex-1 items-center gap-1.5 overflow-hidden px-2 pr-1 text-left lg:min-h-[32px] cursor-pointer"
                                            >
                                                <ChevronRight
                                                    size={12}
                                                    strokeWidth={2}
                                                    className={cn(
                                                        "shrink-0 text-[var(--color-text-tertiary)]",
                                                        !collapsed && "rotate-90"
                                                    )}
                                                />
                                                <Folder
                                                    size={14}
                                                    strokeWidth={1.75}
                                                    className="shrink-0 text-[var(--color-text-tertiary)]"
                                                />
                                                <span className={cn("truncate text-[13px]", isActiveFolder ? "font-medium" : "font-normal")}>
                                                    {workspace.name}
                                                </span>
                                            </button>
                                            <div
                                                className={cn(
                                                    "flex shrink-0 items-center pr-1",
                                                    isMenuOpenForFolder
                                                        ? "opacity-100"
                                                        : "opacity-100 lg:opacity-0 lg:group-hover/proj:opacity-100 lg:group-focus-within/proj:opacity-100"
                                                )}
                                            >
                                                <button
                                                    type="button"
                                                    onClick={() => navigateAndClose(() => onNewChatInWorkspace(workspace.id))}
                                                    title={`New chat in ${workspace.name}`}
                                                    aria-label={`New chat in ${workspace.name}`}
                                                    className="sb-icon-button flex size-6 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                                                >
                                                    <Plus size={14} strokeWidth={2} />
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        if (isMenuOpenForFolder) {
                                                            setProjectMenu(null);
                                                            return;
                                                        }
                                                        const rect = e.currentTarget.getBoundingClientRect();
                                                        const menuW = 192;
                                                        const menuH = 132;
                                                        setProjectMenu({
                                                            workspaceId: workspace.id,
                                                            top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menuH - 8)),
                                                            left: Math.max(8, Math.min(rect.right - menuW, window.innerWidth - menuW - 8)),
                                                        });
                                                    }}
                                                    aria-label={`More options for ${workspace.name}`}
                                                    aria-haspopup="menu"
                                                    aria-expanded={isMenuOpenForFolder}
                                                    className="sb-icon-button flex size-6 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                                                >
                                                    <MoreHorizontal size={14} strokeWidth={1.9} />
                                                </button>
                                            </div>
                                        </div>

                                        {!collapsed && (
                                            <div className="ml-2 mt-0.5 space-y-px pl-1">
                                                {groupSessions.length === 0 ? (
                                                    <p className="px-2.5 py-1.5 text-[12px] text-[var(--color-text-tertiary)]">
                                                        No conversations yet
                                                    </p>
                                                ) : (
                                                    <>
                                                        {visibleProjectSessions.map((s) => renderRow(s))}
                                                        {hasOverflow && (
                                                            <button
                                                                type="button"
                                                                onClick={() => toggleProjectSeeAll(workspace.id)}
                                                                className="sb-subtle-button w-full rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)]/55 hover:text-[var(--color-text-primary)] cursor-pointer"
                                                            >
                                                                {showAll ? 'Show less' : `See all (${groupSessions.length})`}
                                                            </button>
                                                        )}
                                                    </>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
                )}

                {(!normalizedSearch || !hasNoGeneralSessions) && (
                <div className="pt-3">
                    <div className="flex h-7 items-center justify-between pl-2 pr-1">
                        <button
                            type="button"
                            onClick={() => setConversationsExpanded((v) => !v)}
                            aria-expanded={conversationsExpanded}
                            className="flex items-center gap-1 text-left cursor-pointer group/conv"
                        >
                            <span className={cn(GROUP_LABEL, "group-hover/conv:text-[var(--color-text-primary)]")}>
                                Chats
                            </span>
                            <ChevronDown
                                size={12}
                                strokeWidth={2}
                                className={cn(
                                    "text-[var(--color-text-tertiary)]",
                                    !(conversationsExpanded || Boolean(normalizedSearch)) && "-rotate-90"
                                )}
                            />
                        </button>
                        <button
                            type="button"
                            onClick={() => navigateAndClose(() => {
                                onSelectChat(null);
                                onNavigate('chat');
                            })}
                            title="New general conversation"
                            aria-label="New general conversation"
                            className="sb-icon-button flex size-6 items-center justify-center rounded-md text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                        >
                            <Plus size={14} strokeWidth={2} />
                        </button>
                    </div>

                    {(conversationsExpanded || Boolean(normalizedSearch)) && (
                        <>
                            {pinnedSessions.length > 0 && (
                                <div className="pb-1">
                                    {pinnedSessions.map((s) => renderRow(s))}
                                </div>
                            )}

                            {loading && chatSessions.length === 0 ? (
                                <div className="flex items-center gap-2 px-2.5 py-2.5 text-[12.5px] text-[var(--color-text-tertiary)]">
                                    <span
                                        aria-hidden="true"
                                        className="h-3 w-3 shrink-0 animate-spin rounded-full border border-[var(--color-text-tertiary)] border-t-transparent"
                                    />
                                    Loading chats…
                                </div>
                            ) : error ? (
                                <p className="px-2.5 py-2 text-[12.5px] leading-[1.5] text-[var(--color-text-secondary)]">
                                    Unable to load chats. Refresh to try again.
                                </p>
                            ) : hasNoGeneralSessions ? (
                                <p className="px-2.5 py-2 text-[12px] leading-[1.5] text-[var(--color-text-tertiary)]">
                                    No conversations yet
                                </p>
                            ) : (
                                <div className="space-y-0.5">
                                    {visibleItems.map((item) => item.type === 'header' ? (
                                        <div key={item.id} className={cn(GROUP_LABEL, "px-2 pb-1 pt-3 first:pt-1")}>
                                            {item.label}
                                        </div>
                                    ) : (
                                        renderRow(item.session)
                                    ))}
                                </div>
                            )}
                        </>
                    )}
                </div>
                )}
            </div>

            <div className={cn(
                "shrink-0 border-t border-[var(--color-border-subtle)] px-2 py-2",
                isMobileDrawer && "px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
            )}>
                <button
                    type="button"
                    onClick={() => navigateAndClose(() => onOpenSettings('general'))}
                    className="sb-footer-action group flex h-9 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-[13px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer select-none"
                    title="Settings"
                >
                    <Settings className="h-4 w-4 shrink-0" strokeWidth={1.8} />
                    <span className="truncate">Settings</span>
                </button>
            </div>
        </div>
    );
});

interface SidebarProps {
    isOpen: boolean;
    closeSidebar: () => void;
    chatSessions: ChatSession[];
    activeChatId: string | null;
    onSelectChat: (id: string | null) => void;
    loading: boolean;
    error: string | null;
    onLoginClick: () => void;
    onRenameChat?: (id: string, newTitle: string) => void;
    onDeleteChat?: (id: string) => void;
    currentView: NavView;
    onNavigate: (view: NavView) => void;
    userProfile: UserProfile | null;
    authUserEmail?: string | null;
    onOpenSettings: (tab?: string) => void;
    onLogout: () => void;
    onLoadMore: () => void;
    hasMore: boolean;
    isFetchingMore: boolean;
    onNewChatInWorkspace: (workspaceId: string) => void;
    isLocalOnly?: boolean;
    onExitLocalMode?: () => void;
}

const Sidebar: React.FC<SidebarProps> = ({
    isOpen, closeSidebar,
    chatSessions, activeChatId, onSelectChat, loading, error,
    onRenameChat, onDeleteChat, onLoginClick, currentView, onNavigate,
    userProfile, authUserEmail, onOpenSettings, onLogout,
    onLoadMore, hasMore, isFetchingMore, onNewChatInWorkspace,
    isLocalOnly, onExitLocalMode,
}) => {

    // Mobile perf: the session list is the heaviest subtree in the sidebar.
    // The drawer previously rendered it on page load even while fully
    // off-screen. Now its content only mounts on the first open, and stays warm.
    const [drawerEverOpened, setDrawerEverOpened] = useState(isOpen);
    useEffect(() => {
        if (isOpen) setDrawerEverOpened(true);
    }, [isOpen]);

    // The desktop docked sidebar is CSS-hidden below `lg`, but React still
    // reconciled its full session list on every render — doubling the JS cost
    // of every sidebar update on phones. Render only the tree that matches
    // the actual viewport.
    const [isDesktopViewport, setIsDesktopViewport] = useState(() =>
        window.matchMedia('(min-width: 1024px)').matches
    );
    useEffect(() => {
        const mq = window.matchMedia('(min-width: 1024px)');
        const onChange = (e: MediaQueryListEvent) => setIsDesktopViewport(e.matches);
        mq.addEventListener('change', onChange);
        return () => mq.removeEventListener('change', onChange);
    }, []);

    // Alt+N for New Session (plain N is handled by useKeyboardShortcuts at the app shell).
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.altKey && e.key.toLowerCase() === 'n') {
                e.preventDefault();
                onSelectChat(null);
                closeSidebar();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [onSelectChat, closeSidebar]);

    const contentProps: SidebarContentProps = {
        isMobileDrawer: false,
        isOpen,
        chatSessions, activeChatId, onSelectChat, loading, error,
        onRenameChat, onDeleteChat, onLoginClick, currentView, onNavigate,
        userProfile, authUserEmail, onOpenSettings, onLogout,
        onLoadMore, hasMore, isFetchingMore, closeSidebar, onNewChatInWorkspace,
        isLocalOnly, onExitLocalMode,
    };

    return (
        <>
            {drawerEverOpened && createPortal(
                <div
                    className={cn(
                        "lg:hidden fixed inset-0 z-[100]",
                        isOpen ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"
                    )}
                    aria-hidden={!isOpen}
                    inert={!isOpen ? true : undefined}
                >
                    <div onClick={closeSidebar} className="absolute inset-0 bg-black/50" />
                    <div className="app-sidebar absolute inset-y-0 left-0 flex h-[100dvh] w-[88%] max-w-[340px] flex-col border-r border-[var(--color-border-subtle)] bg-[var(--color-bg-sidebar)] text-[var(--color-text-primary)]">
                        <SidebarContent {...contentProps} isMobileDrawer />
                    </div>
                </div>,
                document.body
            )}

            {isDesktopViewport && (
                // Docked desktop sidebar, resizes main content like ChatGPT.
                // Skipped entirely below `lg` so phones never pay for a
                // second, CSS-hidden copy of the session list.
                <aside
                    className={cn(
                        "hidden lg:flex shrink-0 h-[100dvh] flex-col overflow-hidden border-r border-[var(--color-border-subtle)] bg-[var(--color-bg-sidebar)]",
                        isOpen ? "w-[240px]" : "w-0 border-r-0"
                    )}
                    aria-hidden={!isOpen}
                    inert={!isOpen ? true : undefined}
                >
                    <div className="h-full w-[240px] shrink-0">
                        <SidebarContent {...contentProps} />
                    </div>
                </aside>
            )}
        </>
    );
};

export default memo(Sidebar);
