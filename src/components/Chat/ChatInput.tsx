import React, { useState, useEffect, useLayoutEffect, useRef, memo, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Paperclip, X, StopCircle, Search, ChevronDown, Plus, Image as ImageIcon, FileText, ArrowUp, Quote, Layers, Folder, Check,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { useChatStore } from '../../store/useChatStore';
import { useSearchStore } from '../../store/useSearchStore';
import { getModelDisplayName, isProviderReady, useByokStore } from '../../store/useByokStore';
import { getProviderDefOrFallback, useAllProviderIds } from '../../services/providerRegistry';
import { MessageQuote, ProjectFile } from '../../types';
import { LocalFolderDialog } from './LocalFolderDialog';
import { isTauriRuntime, nativeBridge } from '../../services/native/bridge';
import { steerTauriAgent } from '../../services/chat-engine/tauriAgent';
import { useLocalFolderStore } from '../../services/native/localFolders';
import { CompactModelPicker } from './CompactModelPicker';
import { modelDisplayName } from './compactModels';
import { ProviderLogo } from './ProviderLogo';
import { useIsMobile, useKeyboardVisible } from '../../hooks/useIsMobile';
import { useCssPresence } from '../../hooks/useCssPresence';
import { ComposerContextBar } from './ComposerContextBar';
import { LocalPermissionsButton, PermissionApprovalBanner } from './LocalPermissionsControl';
import { useContextUsageStore } from '../../store/useContextUsageStore';
import { reasoningLevelLabel } from '../../config/reasoningLevels';

interface ChatInputProps {
  input: string;
  setInput: (val: string | ((prev: string) => string)) => void;
  handleSend: (textOverride?: string) => void;
  handleFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handlePaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onDropFiles?: (files: File[]) => void;
  isLoading: boolean;
  onStopGeneration: () => void;
  isUploading: boolean;
  uploadedFile: any;
  additionalFiles: any[];
  attachmentCount: number;
  onRemoveAttachment?: (index: number) => void;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  placeholder: string;
  pendingQuotes?: MessageQuote[];
  onRemoveQuote?: (index: number) => void;
  activeChatId?: string | null;
  /** Files offered after typing "@" in a project chat. */
  projectFiles?: ProjectFile[];
  onCompactChat?: () => void;
  isCompacting?: boolean;
  /** True when the current chat has no messages yet (shows top project/branch bar). */
  isEmptyChat?: boolean;
  /** Compact embedded composer. */
  embedded?: boolean;
}

interface ProjectMentionState {
  start: number;
  query: string;
  index: number;
}
/** Stable empty list so the queue selector never returns a fresh array. */
const NO_QUEUED_MESSAGES: never[] = [];

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(tokens);
}

const ContextRing: React.FC<{ activeChatId?: string | null }> = memo(({ activeChatId }) => {
  const usage = useContextUsageStore((s) => (activeChatId ? s.sessions[activeChatId] : undefined));
  const [hovered, setHovered] = useState(false);
  const [pos, setPos] = useState<{ bottom: number; right: number }>({ bottom: 0, right: 0 });
  const ringRef = useRef<HTMLButtonElement>(null);

  const pct =
    usage && usage.windowTokens > 0
      ? Math.min(100, Math.max(0, Math.round((usage.usedTokens / usage.windowTokens) * 100)))
      : 0;
  const r = 6;
  const c = 2 * Math.PI * r;
  const dashOffset = c - (pct / 100) * c;
  const strokeColor =
    pct >= 90 ? '#ef4444' : pct >= 75 ? '#f59e0b' : 'var(--color-brand-primary)';

  useLayoutEffect(() => {
    if (!hovered || !ringRef.current) return;
    const rect = ringRef.current.getBoundingClientRect();
    setPos({
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
      right: Math.max(8, window.innerWidth - rect.right),
    });
  }, [hovered]);

  return (
    <>
      <button
        ref={ringRef}
        type="button"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        aria-label={`Context usage ${pct}%`}
        className="hidden sm:inline-flex size-7 items-center justify-center rounded-full text-[var(--ui-muted)] hover:bg-[var(--color-bg-hover)] transition-colors cursor-default"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" className="-rotate-90">
          <circle
            cx="8"
            cy="8"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            className="opacity-25"
          />
          {pct > 0 && (
            <circle
              cx="8"
              cy="8"
              r={r}
              fill="none"
              stroke={strokeColor}
              strokeWidth="1.6"
              strokeDasharray={c}
              strokeDashoffset={dashOffset}
              strokeLinecap="round"
            />
          )}
        </svg>
      </button>

      {hovered &&
        createPortal(
          <div
            role="tooltip"
            style={{ bottom: pos.bottom, right: pos.right }}
            className="pointer-events-none fixed z-[1250] min-w-[168px] rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-3 py-2 text-[12px] shadow-lg"
          >
            <div className="flex items-center justify-between gap-4 font-medium text-[var(--color-text-primary)]">
              <span>Context window</span>
              <span className="tabular-nums">{pct}%</span>
            </div>
            <div className="mt-1 text-[11px] text-[var(--ui-muted)] tabular-nums">
              {usage && usage.windowTokens > 0
                ? `${formatCompactTokens(usage.usedTokens)} / ${formatCompactTokens(usage.windowTokens)} tokens`
                : 'Empty · 0 tokens used'}
            </div>
            {usage?.compacting && (
              <div className="mt-1 text-[11px] font-medium text-[var(--color-brand-primary)]">
                Compacting…
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
});
ContextRing.displayName = 'ContextRing';

export const ChatInput = memo(function ChatInput(props: ChatInputProps) {
  const {
    input, setInput, handleSend, handleFileChange, onDropFiles, isLoading, onStopGeneration,
    isUploading, uploadedFile, additionalFiles, attachmentCount, onRemoveAttachment,
    fileInputRef, textareaRef, placeholder,
    pendingQuotes = [], onRemoveQuote,
    activeChatId, projectFiles,
    onCompactChat, isCompacting, isEmptyChat = false, embedded = false,
  } = props;

  const [mention, setMention] = useState<ProjectMentionState | null>(null);
  const mentionMenuRef = useRef<HTMLDivElement>(null);

  const [modelOpen, setModelOpen] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  // Hold the "+" menu mounted through its (deliberately faster) close.
  const plusMenu = useCssPresence(plusMenuOpen, 170);
  const [isLocalFolderOpen, setIsLocalFolderOpen] = useState(false);
  const attachedWorkspace = useLocalFolderStore((state) => {
    const workspaceId = activeChatId ? state.sessionWorkspaces[activeChatId] : undefined;
    return workspaceId ? state.workspaces[workspaceId] : undefined;
  });
  // A chat that has not been created yet still shows the folder it will join.
  const pendingFolder = useLocalFolderStore((state) =>
    state.pendingWorkspaceId ? state.workspaces[state.pendingWorkspaceId] : undefined
  );
  const localFolder = attachedWorkspace ?? (activeChatId ? undefined : pendingFolder);
  const localFolderAvailable = nativeBridge() !== null;
  const localFolderName = localFolder ? localFolder.name : '';
  const [previewingImage, setPreviewingImage] = useState<{ url: string; title: string } | null>(null);
  const [steerSent, setSteerSent] = useState(false);
  const steerTimerRef = useRef<number | null>(null);
  const steerInFlightRef = useRef(false);
  const activeChatIdRef = useRef(activeChatId);
  activeChatIdRef.current = activeChatId;

  useEffect(() => {
    return () => {
      if (steerTimerRef.current !== null) window.clearTimeout(steerTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isLoading) setSteerSent(false);
  }, [isLoading]);

  const effectivePlaceholder = isLoading ? 'Queue a follow-up…' : placeholder;

  // Derived layout mode - instant and zero-lag without secondary re-render
  const expanded = input.includes('\n') || input.length > 50;

  // Web search state — a PER CHAT override (off in new chats). Search itself
  // is always available once an engine is connected; this switch only makes it
  // mandatory for the next turn. Settings owns which engine is wired up.
  const searchEnabled = useChatStore((s) => s.webSearchOn);
  const setSearchEnabled = useChatStore((s) => s.setWebSearchOn);
  const searchEngine = useSearchStore((s) => s.engine);
  const searchKeyPresent = useSearchStore((s) =>
    Boolean(s.engine && (s.engines[s.engine]?.apiKey || '').trim())
  );
  const searchConfigured = Boolean(searchEngine) && searchKeyPresent;

  const isMobileViewport = useIsMobile();

  // BYOK state
  const activeByokProvider = useByokStore((state) => state.activeProvider);
  const byokSelectedModel = useByokStore((state) => state.selectedModelByProvider[state.activeProvider] ?? '');
  const reasoningLevel = useChatStore((state) => state.reasoningLevel);
  const byokPinnedEndpoint = useByokStore((state) =>
    state.activeProvider === 'openrouter'
      ? state.selectedEndpointByModel[state.selectedModelByProvider.openrouter ?? ''] ?? ''
      : ''
  );

  // Repair the active provider if it can no longer serve traffic — the same
  // fallback the store applies on hydration, so a stale or deleted provider
  // never leaves the composer pointing at nothing.
  const providersByokMap = useByokStore((state) => state.providers);
  const customByokProviders = useByokStore((state) => state.customProviders);
  const allProviderIds = useAllProviderIds();
  useEffect(() => {
    if (isProviderReady(activeByokProvider)) return;
    const fallback = allProviderIds.find((id) => isProviderReady(id));
    if (fallback) useByokStore.getState().setActiveProvider(fallback);
  }, [activeByokProvider, providersByokMap, customByokProviders, allProviderIds]);

  const activeByokProviderDef = getProviderDefOrFallback(activeByokProvider);

  const modelBtnRef = useRef<HTMLButtonElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);

  const allCurrentFiles = [uploadedFile, ...(additionalFiles || [])].filter(Boolean);

  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);

  const hasDraggedFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files');

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!onDropFiles || !hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  }, [onDropFiles]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!onDropFiles || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, [onDropFiles]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!onDropFiles) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDraggingFiles(false);
  }, [onDropFiles]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    if (!onDropFiles) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      onDropFiles(files);
      textareaRef.current?.focus();
    }
  }, [onDropFiles, textareaRef]);

  // Click/tap outside closes the plus popover (single handler — touchstart
  // covers taps, mousedown covers mice). Only attached while the menu is open:
  // otherwise every click in the app pays for a listener and a no-op state set.
  useEffect(() => {
    if (!plusMenuOpen) return;
    const rafId = requestAnimationFrame(() => {
      plusMenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    });
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      const isClickInsidePlusMenu = plusMenuRef.current?.contains(target);
      const isClickOnPlusBtn = plusBtnRef.current?.contains(target);
      if (!isClickInsidePlusMenu && !isClickOnPlusBtn) {
        setPlusMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside);
    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [plusMenuOpen]);

  const handlePlusMenuKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const items = Array.from(
      plusMenuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []
    );
    if (items.length === 0) return;
    e.preventDefault();
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = 0;
    if (e.key === 'ArrowDown') nextIndex = (currentIndex + 1 + items.length) % items.length;
    else if (e.key === 'ArrowUp') nextIndex = (currentIndex - 1 + items.length) % items.length;
    else if (e.key === 'End') nextIndex = items.length - 1;
    items[nextIndex]?.focus();
  }, []);

  useEffect(() => {
    if (!previewingImage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreviewingImage(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewingImage]);

  // Escape closes the composer's popovers from anywhere inside them. The
  // textarea's own handler only fires while the caret sits in the composer, so
  // a focused menu item used to trap Escape.
  const composerPopoverOpen = plusMenuOpen || modelOpen || mention !== null;
  useEffect(() => {
    if (!composerPopoverOpen) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // A modal that owns the screen handles its own Escape.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (mention) setMention(null);
      else if (plusMenuOpen) setPlusMenuOpen(false);
      else setModelOpen(false);
      // The closed popover may have held focus; park it back in the composer
      // rather than dropping it on <body>.
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (!active || active === document.body) textareaRef.current?.focus();
      });
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [composerPopoverOpen, mention, plusMenuOpen]);

  // Gap 2: iOS PWA keyboard handling — visualViewport tells us when the
  // keyboard covers the composer so the container can shrink instead of
  // relying solely on interactive-widget=resizes-content (unreliable on iOS).
  const keyboardVisible = useKeyboardVisible();
  useLayoutEffect(() => {
    const inputEl = textareaRef.current;
    if (!inputEl) return;

    inputEl.style.height = 'auto';
    const contentHeight = inputEl.scrollHeight;
    const minHeight = (expanded || isMobileViewport) ? 36 : 28;
    // Mobile keyboards eat most of the viewport — cap growth lower there so
    // the composer never crowds out what's being typed; desktop gets more room.
    const maxHeight = keyboardVisible ? 96 : isMobileViewport ? 128 : 176;
    inputEl.style.height = `${Math.min(Math.max(contentHeight, minHeight), maxHeight)}px`;
    inputEl.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden';
  }, [input, expanded, isMobileViewport, keyboardVisible, textareaRef]);

  const canSend =
    !isUploading &&
    (input.trim().length > 0 || attachmentCount > 0 || pendingQuotes.length > 0);
  const queuedMessages = useChatStore((s) =>
    activeChatId ? s.queuedMessages[activeChatId] ?? NO_QUEUED_MESSAGES : NO_QUEUED_MESSAGES
  );
  const canSteer =
    isLoading &&
    canSend &&
    isTauriRuntime() &&
    Boolean(activeChatId) &&
    input.trim().length > 0 &&
    attachmentCount === 0 &&
    pendingQuotes.length === 0;

  const handleSteer = useCallback(async () => {
    if (steerInFlightRef.current) return;
    const trimmed = input.trim();
    const targetChatId = activeChatId;
    if (!isLoading || !targetChatId || !trimmed || attachmentCount > 0 || pendingQuotes.length > 0) {
      return;
    }
    steerInFlightRef.current = true;
    try {
      const steered = await steerTauriAgent(targetChatId, trimmed);
      if (activeChatIdRef.current !== targetChatId) return;
      if (!steered) {
        // The turn settled before the steer landed; queue instead of dropping it.
        handleSend(trimmed);
        return;
      }
      setInput('');
      setSteerSent(true);
      if (steerTimerRef.current !== null) window.clearTimeout(steerTimerRef.current);
      steerTimerRef.current = window.setTimeout(() => {
        setSteerSent(false);
        steerTimerRef.current = null;
      }, 3000);
      requestAnimationFrame(() => {
        if (document.activeElement !== textareaRef.current) {
          textareaRef.current?.focus();
        }
      });
    } finally {
      steerInFlightRef.current = false;
    }
  }, [isLoading, activeChatId, input, attachmentCount, pendingQuotes.length, setInput, handleSend, textareaRef]);

  // ── @ project file mentions ───────────────────────────────────────────────────
  const mentionItems = useMemo(() => {
    if (!mention || !projectFiles || projectFiles.length === 0) return [];
    const q = mention.query.trim().toLowerCase();
    return q
      ? projectFiles.filter((file) => file.name.toLowerCase().includes(q))
      : projectFiles;
  }, [mention, projectFiles]);

  const mentionOpen = mention !== null && mentionItems.length > 0;
  const activeMentionIndex =
    mention && mentionItems.length > 0
      ? Math.min(mention.index, mentionItems.length - 1)
      : 0;

  const detectMention = (value: string, caret: number) => {
    if (!projectFiles || projectFiles.length === 0) {
      setMention(null);
      return;
    }
    const before = value.slice(0, caret);
    const at = before.lastIndexOf('@');
    if (at === -1) {
      setMention(null);
      return;
    }
    const query = before.slice(at + 1);
    // Whitespace ends a single-token @command; a preceding word character means
    // this is an email address rather than an intentional command.
    if (/\s/.test(query)) {
      setMention(null);
      return;
    }
    const previous = at > 0 ? before[at - 1] : '';
    if (previous && /[A-Za-z0-9_@]/.test(previous)) {
      setMention(null);
      return;
    }
    setMention((current) =>
      current && current.start === at && current.query === query
        ? current
        : { start: at, query, index: 0 }
    );
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setInput(value);
    detectMention(value, e.target.selectionStart ?? value.length);
  };

  const selectMentionFile = useCallback(
    (file: ProjectFile) => {
      if (!mention) return;
      const textarea = textareaRef.current;
      const caret = textarea?.selectionStart ?? input.length;
      if (caret !== mention.start + 1 + mention.query.length) {
        setMention(null);
        return;
      }
      const before = input.slice(0, mention.start);
      const after = input.slice(caret);
      const insertion = `@${file.name} `;
      setInput(`${before}${insertion}${after}`);
      setMention(null);
      requestAnimationFrame(() => {
        textarea?.focus();
        const position = before.length + insertion.length;
        textarea?.setSelectionRange(position, position);
      });
    },
    [input, mention, setInput, textareaRef]
  );

  useEffect(() => {
    if (!input) {
      setMention(null);
    }
  }, [input]);

  useEffect(() => {
    if (!mentionOpen) return;
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (!mentionMenuRef.current?.contains(target)) {
        setMention(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [mentionOpen]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMention(null);
        return;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
        setMention(null);
      } else {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setMention((current) =>
            current ? { ...current, index: (current.index + 1) % mentionItems.length } : current
          );
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setMention((current) =>
            current
              ? { ...current, index: (current.index - 1 + mentionItems.length) % mentionItems.length }
              : current
          );
          return;
        }
        if (
          (e.key === 'Enter' || e.key === 'Tab') &&
          !e.shiftKey &&
          !e.nativeEvent.isComposing &&
          e.nativeEvent.keyCode !== 229
        ) {
          e.preventDefault();
          const chosen = mentionItems[activeMentionIndex];
          if (chosen) selectMentionFile(chosen);
          return;
        }
      }
    }

    if (e.key === 'Escape') {
      setModelOpen(false);
      setPlusMenuOpen(false);
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
      // Use the reactive matchMedia-backed isMobileViewport (declared above)
      // rather than a raw innerWidth check — the latter only evaluates at
      // render time and goes stale on resize/rotation.
      if (isMobileViewport) return;
      e.preventDefault();
      if (e.repeat) return;

      if (!isUploading && (input.trim() || attachmentCount > 0 || pendingQuotes.length > 0)) {
        handleSend();
        // Return focus to the composer so users can keep typing immediately.
        // Guarded: only if focus was lost (it shouldn't be — Enter was pressed
        // IN the textarea), so we never fight an in-progress focus change.
        requestAnimationFrame(() => {
          if (document.activeElement !== textareaRef.current) {
            textareaRef.current?.focus();
          }
        });
      }
    }
  };

  // Ctrl+P (app-shell shortcut) or Live app control opens the model picker.
  useEffect(() => {
    if (embedded) return;
    const openModelSelector = (event: Event) => {
      const force = Boolean((event as CustomEvent<{ force?: boolean }>)?.detail?.force);
      if (!force && document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      setPlusMenuOpen(false);
      setModelOpen((prev) => (force ? true : !prev));
    };
    window.addEventListener('aetheio-open-model-selector', openModelSelector);
    return () => window.removeEventListener('aetheio-open-model-selector', openModelSelector);
  }, [embedded]);

  return (
    <>
      <div className="w-full relative flex flex-col justify-end">
        {!embedded && (
          <CompactModelPicker
            isOpen={modelOpen}
            onClose={() => setModelOpen(false)}
            triggerRef={modelBtnRef}
            sessionId={activeChatId}
            className="absolute left-0 bottom-full z-40 mb-2.5 origin-bottom-left"
          />
        )}

        {plusMenu.mounted && (
          <div
            ref={plusMenuRef}
            role="menu"
            onKeyDown={handlePlusMenuKeyDown}
            className={cn(
              "ui-popover absolute left-0 bottom-full z-50 mb-2 w-full sm:w-64 max-h-[min(420px,55dvh)] select-none origin-bottom-left overflow-y-auto custom-scrollbar bg-[var(--color-bg-elevated)] p-1 pb-[max(4px,env(safe-area-inset-bottom))] sm:pb-1",
              plusMenu.exiting ? "anim-scale-out-fast" : "anim-scale-in-fast"
            )}
          >
              <button
                type="button"
                onClick={() => {
                  setPlusMenuOpen(false);
                  fileInputRef.current?.click();
                }}
                className="group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
              >
                <Paperclip size={16} className="shrink-0 text-[var(--ui-muted)] group-hover:text-[var(--color-text-primary)]" strokeWidth={1.75} />
                <span>Upload files</span>
              </button>

              {/* Local folder — desktop only. Read/write is immediate; running real
                  commands is a separate switch inside the panel. */}
              {!embedded && localFolderAvailable && (
                <button
                  type="button"
                  onClick={() => {
                    setPlusMenuOpen(false);
                    setIsLocalFolderOpen(true);
                  }}
                  className="group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
                >
                  <Folder size={16} strokeWidth={1.75} className="shrink-0 text-[var(--ui-muted)] group-hover:text-[var(--color-text-primary)]" />
                  <span>Local folder</span>
                  <span className="ml-auto min-w-0 max-w-[7.5rem] truncate text-[11px] text-[var(--ui-muted)]">
                    {localFolder ? localFolderName : 'Choose'}
                  </span>
                </button>
              )}

              {/* Web search — the model can always search once an engine is
                  connected, so this is not an on/off switch for the tool: it
                  forces a search before the model answers. */}
              {!embedded && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={searchEnabled}
                  disabled={!searchConfigured}
                  title={
                    searchConfigured
                      ? searchEnabled
                        ? 'The model must search the web before answering'
                        : 'The model searches when it judges it needs to'
                      : 'No search engine connected. Add one in Settings -> Providers -> Web search'
                  }
                  onClick={() => {
                    setPlusMenuOpen(false);
                    setSearchEnabled(!searchEnabled);
                  }}
                  className={cn(
                    'group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--color-text-primary)]',
                    searchConfigured
                      ? 'hover:bg-[var(--color-bg-hover)] cursor-pointer'
                      : 'cursor-default opacity-45'
                  )}
                >
                  <Search size={16} strokeWidth={1.75} className="shrink-0 text-[var(--ui-muted)] group-hover:text-[var(--color-text-primary)]" />
                  <span>Web search</span>
                  <span
                    className={cn(
                      'ml-auto shrink-0 text-[11px] font-medium',
                      searchEnabled ? 'text-[var(--color-text-primary)]' : 'text-[var(--color-text-tertiary)]'
                    )}
                  >
                    {searchConfigured ? (searchEnabled ? 'Forced' : 'Auto') : 'No engine'}
                  </span>
                </button>
              )}

              {/* Compact chat now — force a background summarizer pass over
                  whatever history overflows the model's context window. Only
                  meaningful inside an existing chat. */}
              {!embedded && activeChatId && onCompactChat && (
                <button
                  type="button"
                  disabled={isCompacting}
                  onClick={() => {
                    setPlusMenuOpen(false);
                    onCompactChat();
                  }}
                  className="group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                >
                  {isCompacting ? (
                    <div className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-[var(--ui-muted)] border-t-transparent" />
                  ) : (
                    <Layers size={16} className="shrink-0 text-[var(--ui-muted)] group-hover:text-[var(--color-text-primary)]" strokeWidth={1.75} />
                  )}
                  <span>{isCompacting ? 'Compacting…' : 'Compact chat now'}</span>
                </button>
              )}

            </div>
          )}

        {mentionOpen && (
          <div
            id="at-command-popover"
            ref={mentionMenuRef}
            role="listbox"
            aria-label="Project files"
            className="ui-popover absolute left-0 bottom-full z-50 mb-2 w-full sm:w-80 max-h-[min(320px,45dvh)] select-none origin-bottom-left overflow-y-auto custom-scrollbar bg-[var(--color-bg-elevated)] p-1.5"
          >
            <ul role="presentation" className="space-y-0.5">
              {mentionItems.map((file, index) => {
                const isSelectedRow = index === activeMentionIndex;
                return (
                  <li key={file.id} role="presentation">
                    <button
                      type="button"
                      id={`mention-option-${index}`}
                      role="option"
                      aria-selected={isSelectedRow}
                      data-mention-index={index}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => selectMentionFile(file)}
                      onMouseEnter={() =>
                        setMention((current) => (current ? { ...current, index } : current))
                      }
                      className={cn(
                        'flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors cursor-pointer',
                        isSelectedRow ? 'bg-[var(--color-bg-hover)]' : 'hover:bg-[var(--color-bg-hover)]/50'
                      )}
                    >
                      <span className="flex size-6 shrink-0 items-center justify-center text-[var(--ui-muted)]">
                        {file.type.startsWith('image/') ? (
                          <ImageIcon size={14} strokeWidth={1.7} />
                        ) : (
                          <FileText size={14} strokeWidth={1.7} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12.5px] leading-5 text-[var(--color-text-primary)]">
                          {file.name}
                        </span>
                        {file.type && (
                          <span className="block text-[10.5px] leading-4 text-[var(--ui-muted)]">
                            {file.type.split('/').pop()}
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <PermissionApprovalBanner activeChatId={activeChatId} />

        {steerSent && (
          <div
            role="status"
            aria-live="polite"
            className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] text-[var(--color-text-tertiary)]"
          >
            <Check size={11} strokeWidth={2.5} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>Steered into this reply</span>
          </div>
        )}

        {queuedMessages.length > 0 && (
          <div className="mb-2 flex flex-col gap-1.5">
            <div className="flex items-center justify-between px-1 text-[11px] text-[var(--ui-muted)]">
              <span>{queuedMessages.length > 1 ? `Queued (${queuedMessages.length})` : 'Queued'}</span>
              <span>{isLoading ? 'Sends when this reply finishes' : 'Waiting to send'}</span>
            </div>
            <div
              role="list"
              aria-label="Queued messages"
              className="flex max-h-36 flex-col overflow-y-auto custom-scrollbar rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-secondary)]/60"
            >
              {queuedMessages.map((queued, index) => {
                const quoteCount = queued.quotes?.length ?? 0;
                const attachmentCount = (queued.file ? 1 : 0) + (queued.additionalFiles?.length ?? 0);
                const preview =
                  queued.text.trim() ||
                  queued.file?.name ||
                  (attachmentCount > 0
                    ? `${attachmentCount} attachment${attachmentCount === 1 ? '' : 's'}`
                    : quoteCount > 0
                    ? `${quoteCount} selection${quoteCount === 1 ? '' : 's'}`
                    : 'Queued message');
                return (
                <div
                  key={queued.id}
                  role="listitem"
                  className={cn(
                    'flex items-center gap-2 px-3 py-2',
                    index > 0 && 'border-t border-[var(--color-border-subtle)]'
                  )}
                >
                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--color-text-secondary)]">
                    {preview}
                  </span>
                  <button
                    type="button"
                    aria-label="Remove queued message"
                    onClick={() =>
                      activeChatId &&
                      useChatStore.getState().removeQueuedMessage(activeChatId, queued.id)
                    }
                    className="-my-1.5 -mr-1.5 flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--ui-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                  >
                    <X size={12} strokeWidth={2.2} />
                  </button>
                </div>
                );
              })}
            </div>
          </div>
        )}

        <div
          className={cn(
            !embedded
              ? 'rounded-[16px] border border-[var(--color-border)] bg-[var(--color-bg-secondary)]/75 p-1'
              : ''
          )}
        >
          {isEmptyChat && !embedded && (
            <div className="flex items-center gap-1 px-1 pb-1 pt-0.5">
              <ComposerContextBar
                activeChatId={activeChatId}
                activeWorkspace={localFolder}
                onOpenFolderSettings={() => setIsLocalFolderOpen(true)}
              />
            </div>
          )}
          <div
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onMouseDown={(e) => {
              // Focus the prompt textarea when clicking empty padding inside the composer shell.
              const target = e.target as HTMLElement;
              if (target.closest('button, a, input, textarea, [role="button"]')) return;
              if (textareaRef.current && document.activeElement !== textareaRef.current) {
                e.preventDefault();
                textareaRef.current.focus();
              }
            }}
            className={cn(
              "relative isolate flex flex-col gap-0.5 overflow-hidden bg-[var(--color-bg-elevated)] px-2 py-1.5 transition-colors duration-200 border",
              !embedded ? "rounded-[12px]" : "rounded-[16px]",
              isDraggingFiles
                ? "border-dashed border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)]/[0.03]"
                : "border-[var(--color-border)]"
            )}
          >
          {isDraggingFiles && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--color-bg-elevated)]/85 backdrop-blur-[1px]">
              <div className="flex items-center gap-2 rounded-lg border border-dashed border-[var(--color-brand-primary)]/60 bg-[var(--color-bg-primary)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--color-text-primary)]">
                <Paperclip size={14} className="text-[var(--color-brand-primary)]" />
                <span>Drop files to attach</span>
              </div>
            </div>
          )}

          {allCurrentFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-1 pt-0.5">
                {allCurrentFiles.map((file, i) => {
                  const fileObj = (file as any).file || file;
                  const fileName = fileObj?.name || (file as any).name || 'file';
                  const previewUrl = (file as any).previewUrl || (file as any).url || '';
                  const isImg = (fileObj?.type || '').startsWith('image/');
                  return (
                    <span
                      key={`${fileName}-${i}`}
                      className="flex h-7 items-center gap-1.5 rounded-lg border border-[var(--ui-rule)] bg-[var(--ui-sunken)] py-1 pl-1.5 pr-1 text-[11.5px] text-[var(--color-text-secondary)] pop-in-chip"
                    >
                      {isImg && previewUrl ? (
                        <button
                          type="button"
                          onClick={() => setPreviewingImage({ url: previewUrl, title: fileName })}
                          title={`Preview ${fileName}`}
                          className="shrink-0 overflow-hidden rounded cursor-pointer"
                        >
                          <img
                            src={previewUrl}
                            alt=""
                            className="size-5 rounded object-cover"
                          />
                        </button>
                      ) : isImg ? (
                        <ImageIcon size={12} className="ml-0.5 shrink-0 text-[var(--ui-muted)]" />
                      ) : (
                        <FileText size={12} className="ml-0.5 shrink-0 text-[var(--ui-muted)]" />
                      )}
                      <span
                        onClick={() => {
                          if (isImg && previewUrl) {
                            setPreviewingImage({ url: previewUrl, title: fileName });
                          }
                        }}
                        className={cn("max-w-36 sm:max-w-48 truncate font-medium", isImg && previewUrl && "cursor-pointer hover:underline")}
                      >
                        {fileName}
                      </span>
                      <button
                        type="button"
                        aria-label={`Remove ${fileName}`}
                        onClick={() => onRemoveAttachment?.(i)}
                        className="flex size-6 items-center justify-center text-[var(--ui-muted)] hover:text-[var(--color-text-primary)] cursor-pointer sm:size-4"
                      >
                        <X size={10} strokeWidth={2.5} />
                      </button>
                    </span>
                  );
                })}
            </div>
          )}

          {pendingQuotes.length > 0 && (
            <div className="mx-1 mt-1">
              <div
                role="list"
                aria-label="Quoted selections"
                className="custom-scrollbar grid max-h-[140px] gap-1.5 overflow-y-auto overscroll-contain"
                style={{
                  gridTemplateColumns: `repeat(${Math.min(pendingQuotes.length, 3)}, minmax(0, 1fr))`,
                }}
              >
                {pendingQuotes.map((quote, index) => (
                  <div
                    key={`${index}-${quote.text.slice(0, 24)}`}
                    role="listitem"
                    className="group relative min-w-0 rounded-xl border border-[var(--ui-rule)] bg-[var(--ui-sunken)] px-2.5 py-2"
                  >
                    <p className="line-clamp-3 pr-3 text-[11.5px] leading-[1.45] text-[var(--color-text-secondary)]">
                      {quote.text}
                    </p>
                    <div className="mt-1.5 flex items-center gap-1 text-[10.5px] font-medium text-[var(--ui-muted)]">
                      <Quote size={11} className="shrink-0" />
                      <span>Selection {index + 1}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => onRemoveQuote?.(index)}
                      aria-label={`Remove selection ${index + 1}`}
                      title="Remove selection"
                      className="absolute right-0.5 top-0.5 flex size-5 items-center justify-center rounded-full text-[var(--ui-muted)] transition-opacity duration-150 hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100"
                    >
                      <X size={10} strokeWidth={2.5} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            role="combobox"
            aria-expanded={mentionOpen}
            aria-controls={mentionOpen ? 'at-command-popover' : undefined}
            aria-autocomplete="list"
            aria-activedescendant={
              mentionOpen ? `mention-option-${activeMentionIndex}` : undefined
            }
            onPaste={props.handlePaste}
            onFocus={() => {
              setModelOpen(false);
              setPlusMenuOpen(false);
            }}
            onClick={() => {
              if (modelOpen) setModelOpen(false);
              if (plusMenuOpen) setPlusMenuOpen(false);
            }}
            placeholder={effectivePlaceholder}
            aria-label="Prompt"
            autoCapitalize="sentences"
            autoCorrect="on"
            className="custom-scrollbar min-h-6 w-full min-w-0 resize-none bg-transparent px-1.5 py-1 font-sans text-[14px] leading-[1.4] text-[var(--color-text-primary)] outline-none placeholder:text-[var(--ui-muted)]"
          />

          <div className="flex items-center justify-between w-full pt-0.5 px-0.5 gap-2">
            {/* Left cluster: + · Model */}
            <div className="flex items-center gap-1 min-w-0 overflow-x-auto no-scrollbar">
              {/* Plus Button — skills, uploads and context live in its menu */}
              <button
                ref={plusBtnRef}
                type="button"
                aria-label="Add attachments"
                title="Add attachments"
                aria-expanded={plusMenuOpen}
                onClick={() => {
                  setPlusMenuOpen((prev) => !prev);
                  setModelOpen(false);
                }}
                className={cn(
                  "relative flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-medium cursor-pointer select-none sm:size-7",
                  plusMenuOpen || allCurrentFiles.length > 0
                    ? "bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]"
                    : "text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]"
                )}
              >
                {isUploading ? (
                  <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin shrink-0" />
                ) : (
                  <Plus
                    size={15}
                    strokeWidth={2.2}
                    className={cn(
                      // Turns into an × while open; the shorter duration keeps
                      // the icon in step with the menu's faster close.
                      "transition-transform duration-150 ease-out",
                      plusMenuOpen && "rotate-45"
                    )}
                  />
                )}
                {/* A force is on for the next turn (search). A dot,
                    not a fill: the state lives in the menu, but it must not
                    be invisible from the composer. */}
                {!embedded && (searchEnabled && searchConfigured) && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-1.5 top-1.5 size-1.5 rounded-full bg-[var(--color-brand-primary)] sm:right-1 sm:top-1"
                  />
                )}
              </button>

              {!embedded && (
                <>
                  {/* Model Selector Pill — desktop only; on mobile the header
                      carries model switching, keeping the composer row clean.
                      Effort and context live inside the same picker, so there is
                      no second chip. */}
                  <button
                    ref={modelBtnRef}
                    type="button"
                    aria-expanded={modelOpen}
                    aria-label="Select model"
                    title={
                      byokSelectedModel
                        ? `Model: ${byokSelectedModel}${byokPinnedEndpoint ? ` · Provider: ${byokPinnedEndpoint}` : ''}`
                        : 'Select model'
                    }
                    onClick={() => {
                      setModelOpen((prev) => !prev);
                      setPlusMenuOpen(false);
                    }}
                    className={cn(
                      'hidden sm:flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2',
                      'text-[12.5px] font-medium text-[var(--color-text-primary)]',
                      'hover:bg-[var(--color-bg-hover)] cursor-pointer select-none'
                    )}
                  >
                    <ProviderLogo def={activeByokProviderDef} className="w-3.5 h-3.5 shrink-0" />
                    <span className="max-w-[110px] truncate font-medium sm:max-w-[170px]">
                      {byokSelectedModel
                        ? modelDisplayName(getModelDisplayName(byokSelectedModel), byokSelectedModel)
                        : 'Select Model'}
                    </span>
                    {byokSelectedModel && reasoningLevel !== 'auto' && (
                      <span className="hidden md:inline text-[12px] font-normal text-[var(--ui-muted)]">
                        {reasoningLevelLabel(reasoningLevel)}
                      </span>
                    )}
                    <ChevronDown
                      size={12}
                      strokeWidth={2.2}
                      className={cn('shrink-0 text-[var(--ui-muted)] transition-transform', modelOpen && 'rotate-180')}
                    />
                  </button>
                </>
              )}
            </div>

            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {!embedded && (
                <>
                  <LocalPermissionsButton activeChatId={activeChatId} />
                  <ContextRing activeChatId={activeChatId} />
                </>
              )}
              {isLoading ? (
                <div className="flex items-center gap-1.5">
                  {isTauriRuntime() && (
                    <button
                      type="button"
                      aria-label="Steer the running reply"
                      title={
                        canSteer
                          ? 'Send this into the running reply at its next step'
                          : 'Steer needs plain text without attachments'
                      }
                      disabled={!canSteer}
                      onPointerDown={(e) => {
                        if (e.pointerType !== 'mouse') e.preventDefault();
                      }}
                      onClick={() => void handleSteer()}
                      className={cn(
                        'h-9 shrink-0 rounded-full px-3 text-[12px] font-medium transition-colors sm:h-7',
                        canSteer
                          ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)] hover:bg-[var(--color-border)] cursor-pointer'
                          : 'text-[var(--ui-muted)] opacity-50 cursor-not-allowed'
                      )}
                    >
                      Steer
                    </button>
                  )}
                  {canSend && (
                    <button
                      type="button"
                      aria-label="Queue message"
                      title="Queue this message — sends when the reply finishes"
                      onPointerDown={(e) => {
                        if (e.pointerType !== 'mouse') e.preventDefault();
                      }}
                      onClick={() => handleSend()}
                      className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-hover)] text-[var(--color-text-primary)] hover:bg-[var(--color-border)] cursor-pointer sm:size-7"
                    >
                      <ArrowUp size={14} strokeWidth={2.4} />
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Stop generation"
                    onPointerDown={(e) => {
                      if (e.pointerType !== 'mouse') e.preventDefault();
                    }}
                    onClick={() => onStopGeneration()}
                    className="flex size-9 shrink-0 items-center justify-center rounded-full bg-rose-600 text-white hover:bg-rose-700 transition-colors cursor-pointer sm:size-7"
                  >
                    <StopCircle size={14} strokeWidth={2.4} />
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    aria-label="Send"
                    disabled={!canSend}
                    // Mobile keyboard bounce fix: a plain tap blurs the textarea
                    // (button steals focus) → keyboard starts closing → the
                    // post-send refocus reopens it → focus churn collapses it
                    // again. Preventing the pointerdown keeps focus IN the
                    // textarea across the whole send, so the keyboard never
                    // moves. Desktop unaffected (mouse blur is harmless).
                    onPointerDown={(e) => {
                      if (e.pointerType !== 'mouse') e.preventDefault();
                    }}
                    onClick={() => handleSend()}
                    className={cn(
                      "flex size-9 shrink-0 items-center justify-center rounded-full cursor-pointer transition-[background-color,color,opacity,transform] duration-150 sm:size-7",
                      canSend
                        ? "bg-[var(--color-brand-primary)] text-[var(--color-on-accent)] hover:bg-[var(--color-brand-hover)] active:scale-95"
                        : "bg-[var(--color-bg-hover)] text-[var(--ui-muted)] opacity-60 cursor-not-allowed"
                    )}
                  >
                    <ArrowUp size={14} strokeWidth={2.5} />
                  </button>
                </>
              )}
            </div>
          </div>
          </div>
        </div>

        <input
          id="aetheio-file-upload-input"
          type="file"
          ref={fileInputRef}
          onChange={handleFileChange}
          className="hidden"
          multiple
        />
      </div>

      {/* Portaled: the composer's rise-in transform would otherwise become
          the containing block for this fixed overlay. */}
      {previewingImage &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={previewingImage.title || 'Image preview'}
            className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/85 backdrop-blur-md p-4 sm:p-8 select-none"
            onClick={() => setPreviewingImage(null)}
          >
            <div
              className="relative max-w-4xl max-h-[90vh] flex flex-col items-center justify-center"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="absolute -top-12 left-0 right-0 flex items-center justify-between px-2 text-white">
                <span className="text-sm font-semibold truncate max-w-[80%] font-mono">{previewingImage.title}</span>
                <button
                  type="button"
                  onClick={() => setPreviewingImage(null)}
                  className="w-8 h-8 rounded-full bg-white/20 hover:bg-white/30 text-white flex items-center justify-center cursor-pointer"
                  title="Close preview"
                >
                  <X size={18} strokeWidth={2.5} />
                </button>
              </div>
              <div className="overflow-hidden rounded-2xl border border-white/10 bg-black/50 shadow-2xl flex items-center justify-center p-2">
                <img
                  src={previewingImage.url}
                  alt={previewingImage.title}
                  className="max-h-[80vh] max-w-full object-contain rounded-xl"
                />
              </div>
            </div>
          </div>,
          document.body
        )}

      <LocalFolderDialog
        isOpen={isLocalFolderOpen}
        onClose={() => {
          setIsLocalFolderOpen(false);
          textareaRef.current?.focus();
        }}
        sessionId={activeChatId}
      />

    </>
  );
});
