import React, { useState } from 'react';
import { motion } from 'motion/react';
import { Plus, ChevronRight, ChevronLeft, FolderKanban, Files } from 'lucide-react';
import { ChatSession } from '../../types';
import { getModelDisplayName, useByokStore } from '../../store/useByokStore';
import { getProviderDefOrFallback } from '../../services/providerRegistry';
import { CompactModelPicker } from './CompactModelPicker';
import { modelDisplayName } from './compactModels';
import { ProviderLogo } from './ProviderLogo';
import { SidebarToggleButton } from '../ui/SidebarToggleButton';
import { useSessionDiffStore } from '../../store/useSessionDiffStore';
import { cn } from '../../lib/utils';

interface ChatHeaderProps {
  onNewChat: () => void;
  onToggleSidebar?: () => void;
  activeSession?: ChatSession;
  /** Present when the chat is running inside a project workspace. */
  projectName?: string;
  onBackToProjects?: () => void;
  onToggleProjectDetails?: () => void;
  /** Present when the active chat has a workspace to open. */
  onToggleWorkspace?: () => void;
  workspaceOpen?: boolean;
}

const ChatHeaderComponent: React.FC<ChatHeaderProps> = ({
  onNewChat,
  onToggleSidebar,
  activeSession,
  projectName,
  onBackToProjects,
  onToggleProjectDetails,
  onToggleWorkspace,
  workspaceOpen = false,
}) => {
  const [isModelOpen, setIsModelOpen] = useState(false);

  const activeByokProvider = useByokStore((state) => state.activeProvider);
  const byokSelectedModel = useByokStore((state) => state.selectedModelByProvider[state.activeProvider] ?? '');
  const activeByokProviderDef = getProviderDefOrFallback(activeByokProvider);
  const changedFilesCount = useSessionDiffStore((state) => {
    const map = activeSession?.id ? state.bySession[activeSession.id] : undefined;
    return map ? Object.keys(map).length : 0;
  });

  const mobileModelBtnRef = React.useRef<HTMLButtonElement>(null);

  return (
    <motion.header
      initial={{ opacity: 0, y: -8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: 'easeOut' }}
      className="h-[calc(3.25rem+env(safe-area-inset-top,0px))] sm:h-[calc(3.5rem+env(safe-area-inset-top,0px))] pt-safe flex items-center justify-between px-2.5 sm:px-4 bg-transparent z-[var(--z-sticky)] relative select-none pointer-events-none"
    >
      <div className="flex items-center gap-1.5 sm:gap-2.5 pointer-events-auto min-w-0">
        <SidebarToggleButton onClick={onToggleSidebar} />

        {projectName ? (
          <div className="flex items-center gap-1 sm:gap-1.5 min-w-0">
            <button
              type="button"
              onClick={onBackToProjects}
              title="Back to projects"
              className="flex items-center gap-0.5 sm:gap-1 shrink-0 h-10 px-1 sm:px-2 rounded-lg text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] cursor-pointer"
            >
              <ChevronLeft size={15} strokeWidth={2} />
              <span className="hidden sm:inline text-[12.5px] font-medium">Projects</span>
            </button>
            <span className="hidden sm:inline text-[var(--color-border-strong)]">/</span>
            <span className="font-normal text-[19px] sm:text-[22px] leading-none tracking-[-0.01em] text-[var(--color-text-primary)] font-display truncate">
              {projectName}
            </span>
          </div>
        ) : (
          /* Brand Name — desktop only; hidden on mobile to save header space */
          <div className="hidden sm:flex items-center gap-2 px-1 min-w-0">
            <span className="font-normal text-[20px] sm:text-[22px] leading-none tracking-[-0.01em] text-[var(--color-text-primary)] font-display truncate">
              Aetheio
            </span>
          </div>
        )}
      </div>

      <div className="flex items-center gap-1.5 sm:gap-2 pointer-events-auto shrink-0">
        {/* Mobile Model Selector — on phones the header carries model switching
            (the composer pill is desktop-only), so there's never a duplicate. */}
        <div className="relative sm:hidden">
          <button
            ref={mobileModelBtnRef}
            type="button"
            onClick={() => setIsModelOpen((prev) => !prev)}
            className="flex h-9 min-h-[36px] items-center gap-1.5 px-2.5 rounded-xl bg-[var(--color-bg-secondary)] border border-[var(--color-border-subtle)] text-xs font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] transition-colors cursor-pointer"
            aria-label="Select model"
            aria-expanded={isModelOpen}
            aria-haspopup="dialog"
          >
            <ProviderLogo def={activeByokProviderDef} className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate max-w-[70px] text-[11.5px] font-medium">
              {byokSelectedModel
                ? modelDisplayName(getModelDisplayName(byokSelectedModel), byokSelectedModel)
                : 'Select Model'}
            </span>
            <ChevronRight size={11} strokeWidth={2.2} className="rotate-90 text-[var(--color-text-tertiary)] shrink-0" />
          </button>

          <CompactModelPicker
            isOpen={isModelOpen}
            onClose={() => setIsModelOpen(false)}
            triggerRef={mobileModelBtnRef}
            sessionId={activeSession?.id ?? null}
            className="absolute top-full right-0 mt-2 origin-top-right"
          />
        </div>

        {projectName && onToggleProjectDetails && (
          <button
            type="button"
            onClick={onToggleProjectDetails}
            aria-label="Toggle project details"
            title="Project details"
            className="h-9 w-9 min-w-[36px] min-h-[36px] shrink-0 flex items-center justify-center rounded-xl bg-[var(--color-bg-secondary)] border border-[var(--color-border-subtle)] text-[var(--color-text-secondary)] shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] active:scale-95 transition-[background-color,color,border-color,transform] duration-150 cursor-pointer"
          >
            <FolderKanban size={16} strokeWidth={1.8} />
          </button>
        )}

        {onToggleWorkspace && (
          <button
            type="button"
            onClick={onToggleWorkspace}
            aria-label={
              changedFilesCount > 0
                ? `Open chat files (${changedFilesCount} edited)`
                : 'Open chat files'
            }
            aria-pressed={workspaceOpen}
            title={
              changedFilesCount > 0
                ? `Files in this chat (${changedFilesCount} edited)`
                : 'Files in this chat'
            }
            className={cn(
              'h-9 min-h-[36px] shrink-0 flex items-center justify-center gap-1.5 rounded-xl border shadow-[0_1px_2px_rgba(0,0,0,0.03)] active:scale-95 transition-[background-color,color,border-color,transform] duration-150 cursor-pointer',
              changedFilesCount > 0 ? 'px-2.5' : 'w-9 min-w-[36px]',
              workspaceOpen
                ? 'bg-[var(--color-bg-secondary)] border-[var(--color-brand-primary)]/35 text-[var(--color-brand-primary)]'
                : 'bg-[var(--color-bg-secondary)] border-[var(--color-border-subtle)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]'
            )}
          >
            <Files size={16} strokeWidth={1.8} />
            {changedFilesCount > 0 && (
              <span className="text-[12px] font-medium tabular-nums leading-none">
                {changedFilesCount}
              </span>
            )}
          </button>
        )}

        <button
          id="new-chat-header-btn"
          type="button"
          onClick={onNewChat}
          aria-label="Start new chat"
          title="Start new chat"
          className="h-9 w-9 min-w-[36px] min-h-[36px] shrink-0 flex items-center justify-center rounded-xl bg-[var(--color-bg-secondary)] border border-[var(--color-border-subtle)] text-[var(--color-text-secondary)] shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] active:scale-95 transition-[background-color,color,border-color,transform] duration-150 cursor-pointer"
        >
          <Plus size={18} strokeWidth={1.8} />
        </button>
      </div>
    </motion.header>
  );
};

export const ChatHeader = React.memo(ChatHeaderComponent);
ChatHeader.displayName = 'ChatHeader';
