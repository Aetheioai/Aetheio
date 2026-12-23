import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { X } from 'lucide-react';
import type { UserProfile } from '../../types';
import { useCssPresence } from '../../hooks/useCssPresence';
import { useTranslation } from '../../lib/translations';
import { APP_VERSION } from '../../data/changelog';
import { AetheioLogo } from '../icons';
import { GeneralTab } from './settings/GeneralTab';
import { AppearanceTab } from './settings/AppearanceTab';
import { ProvidersTab } from './settings/ProvidersTab';
import { AgentTab } from './settings/AgentTab';
import { DataTab } from './settings/DataTab';
import { PersonalizationTab } from './settings/PersonalizationTab';
import { SETTINGS_TAB_ICONS } from './settings/SettingsTabIcons';
import { cn } from '../../lib/utils';

interface SettingsViewProps {
  isOpen: boolean;
  onClose: () => void;
  userProfile: UserProfile | null;
  onUpdateProfile: (profile: UserProfile | null) => void;
  onPurgeAllData: () => Promise<void>;
  onDeleteChatHistory: () => Promise<void>;
  onRestoreBackup: () => void;
  initialTab?: string;
  onMounted?: () => void;
}

export type SettingsTab =
  | 'general'
  | 'appearance'
  | 'personalization'
  | 'providers'
  | 'agent'
  | 'data';

// Keep legacy deep links working.
const normalizeSettingsTab = (tab: unknown): SettingsTab | undefined => {
  if (tab === 'memory' || tab === 'context') return 'personalization';
  if (tab === 'byok' || tab === 'models') return 'providers';
  if (tab === 'changelog' || tab === 'packages') return 'general';
  if (tab === 'mcp' || tab === 'diagnostics' || tab === 'doctor') return 'agent';
  if (
    tab === 'general' ||
    tab === 'appearance' ||
    tab === 'providers' ||
    tab === 'personalization' ||
    tab === 'agent' ||
    tab === 'data'
  ) {
    return tab;
  }
  return undefined;
};

const SETTINGS_NAV: { key: SettingsTab; label: string }[] = [
  { key: 'general', label: 'General' },
  { key: 'appearance', label: 'Appearance' },
  { key: 'personalization', label: 'Personalization' },
  { key: 'providers', label: 'Providers' },
  { key: 'agent', label: 'Agent' },
  { key: 'data', label: 'Data & privacy' },
];

const TAB_ORDER = SETTINGS_NAV.map((entry) => entry.key);

// Hover state lives per-row so pointer movement doesn't re-render every tab's motion tree.
const SettingsNavRow: React.FC<{
  tab: SettingsTab;
  label: string;
  isActive: boolean;
  onSelect: (tab: SettingsTab) => void;
}> = ({ tab, label, isActive, onSelect }) => {
  const [hovered, setHovered] = useState(false);
  const Icon = SETTINGS_TAB_ICONS[tab];

  return (
    <button
      type="button"
      onClick={() => onSelect(tab)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setHovered(true)}
      onBlur={() => setHovered(false)}
      aria-current={isActive ? 'page' : undefined}
      className={cn(
        'relative flex h-[34px] w-full items-center gap-2.5 rounded-lg px-3 text-left text-[13.5px] cursor-pointer',
        isActive
          ? 'font-medium text-[var(--st-ink)]'
          : 'text-[var(--st-muted)] hover:text-[var(--st-ink)]'
      )}
    >
      {isActive && (
        <motion.span
          layoutId="active-settings-pill"
          transition={{ type: 'spring', stiffness: 450, damping: 34, mass: 0.85 }}
          className="absolute inset-0 rounded-lg bg-[var(--st-active)]"
        />
      )}
      {isActive && (
        <motion.span
          layoutId="active-settings-bar"
          transition={{ type: 'spring', stiffness: 480, damping: 34, mass: 0.8 }}
          className="absolute bottom-2 left-0 top-2 w-[2.5px] rounded-full bg-[var(--st-ink)]"
        />
      )}
      <span className="relative z-10 flex items-center gap-2.5">
        <Icon active={hovered || isActive} />
        <span className="truncate">{label}</span>
      </span>
    </button>
  );
};

const SettingsNav: React.FC<{
  active: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
}> = ({ active, onSelect, onClose }) => {
  return (
    <nav
      aria-label="Settings areas"
      className="hidden w-[232px] shrink-0 flex-col border-r border-[var(--st-border)] bg-[var(--st-ground)] lg:flex"
    >
      <div className="flex items-start justify-between gap-2 px-5 pb-2 pt-5">
        <div className="flex min-w-0 items-center gap-2">
          <AetheioLogo className="h-[18px] w-[18px] shrink-0 text-[var(--st-ink)]" />
          <div className="min-w-0">
            <p className="font-display text-[16px] leading-none text-[var(--st-ink)]">Aetheio</p>
            <p className="mt-1 text-[11.5px] leading-none text-[var(--st-muted)]">Settings</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="-mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--st-muted)] hover:bg-[var(--st-active)] hover:text-[var(--st-ink)] cursor-pointer"
          title="Close settings"
          aria-label="Close settings"
        >
          <X size={16} />
        </button>
      </div>

      <div className="mt-4 flex flex-col gap-px px-2 pb-4">
        {SETTINGS_NAV.map(({ key, label }) => (
          <SettingsNavRow
            key={key}
            tab={key}
            label={label}
            isActive={active === key}
            onSelect={onSelect}
          />
        ))}
      </div>

      <div className="mt-auto px-5 py-4 text-[11.5px] text-[var(--st-muted)]">
        v{APP_VERSION}
      </div>
    </nav>
  );
};

export const SettingsView: React.FC<SettingsViewProps> = ({
  isOpen,
  onClose,
  userProfile,
  onUpdateProfile,
  onPurgeAllData,
  onDeleteChatHistory,
  onRestoreBackup,
  initialTab,
  onMounted,
}) => {
  const { t } = useTranslation();
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>(
    () => normalizeSettingsTab(initialTab) ?? 'general'
  );
  const [direction, setDirection] = useState(1);

  const selectSettingsTab = (next: SettingsTab) => {
    if (next === activeSettingsTab) return;
    const nextIndex = TAB_ORDER.indexOf(next);
    setDirection(nextIndex >= TAB_ORDER.indexOf(activeSettingsTab) ? 1 : -1);
    setActiveSettingsTab(next);
  };

  // Hold the panel mounted through its close so the sheet/dialog can animate out.
  const settingsPresence = useCssPresence(isOpen, 200);

  // Each area is its own page, so a new one starts at the top rather than
  // inheriting the scroll offset of the area it replaced.
  const canvasRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (canvasRef.current) canvasRef.current.scrollTop = 0;
  }, [activeSettingsTab]);

  useEffect(() => {
    if (isOpen && initialTab) {
      setActiveSettingsTab(normalizeSettingsTab(initialTab) ?? 'general');
    }
  }, [isOpen, initialTab]);

  // The parent clears its initialTab once the panel has consumed it, so it can
  // never re-open a stale link on a later toggle. One-shot per open: onMounted
  // is an inline callback at the call site, so it changes identity on every
  // parent render.
  const mountedNotifiedRef = useRef(false);
  useEffect(() => {
    if (!isOpen) {
      mountedNotifiedRef.current = false;
      return;
    }
    if (mountedNotifiedRef.current) return;
    mountedNotifiedRef.current = true;
    onMounted?.();
  }, [isOpen, onMounted]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // A nested dialog or an open select owns Escape first.
      if (document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length > 1) return;
      if (document.querySelector('[role="listbox"]')) return;
      // Fields save on blur; commit them before the panel unmounts.
      (document.activeElement as HTMLElement | null)?.blur?.();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);

  if (!settingsPresence.mounted) return null;

  const tab = (() => {
    switch (activeSettingsTab) {
      case 'appearance':
        return <AppearanceTab />;
      case 'personalization':
        return <PersonalizationTab userProfile={userProfile} onUpdateProfile={onUpdateProfile} />;
      case 'providers':
        return <ProvidersTab />;
      case 'agent':
        return <AgentTab />;
      case 'data':
        return (
          <DataTab
            userProfileId={userProfile?.id}
            onPurgeAllData={onPurgeAllData}
            onDeleteChatHistory={onDeleteChatHistory}
          />
        );
      case 'general':
      default:
        return (
          <GeneralTab
            userProfile={userProfile}
            onUpdateProfile={onUpdateProfile}
            onRestoreBackup={onRestoreBackup}
          />
        );
    }
  })();

  return (
    <div className="settings-screen fixed inset-0 z-[500] flex items-center justify-center md:p-4 p-0">
      <div
        onClick={onClose}
        className={cn(
          'absolute inset-0 bg-black/75 hidden md:block',
          settingsPresence.exiting ? 'anim-backdrop-out' : 'anim-fade-in'
        )}
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        className={cn(
          'relative z-50 flex h-[100dvh] w-full flex-col overflow-hidden border-0 bg-[var(--st-ground)] lg:h-[86vh] lg:max-h-[820px] lg:max-w-[1180px] lg:flex-row lg:rounded-2xl lg:border lg:border-[var(--st-border)]',
          settingsPresence.exiting ? 'settings-panel-out' : 'settings-panel-in'
        )}
      >
        <header className="flex h-[calc(3rem+env(safe-area-inset-top))] shrink-0 items-center justify-between border-b border-[var(--st-border)] px-4 pt-safe lg:hidden">
          <span className="flex items-center gap-2">
            <AetheioLogo className="h-4 w-4 text-[var(--st-ink)]" />
            <span className="text-[13px] font-medium text-[var(--st-muted)]">Settings</span>
          </span>
          <button
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--st-muted)] hover:text-[var(--st-ink)] cursor-pointer"
            aria-label="Close settings"
          >
            <X size={18} />
          </button>
        </header>

        <div className="grid shrink-0 grid-cols-3 border-b border-[var(--st-border)] lg:hidden">
          {SETTINGS_NAV.map(({ key, label }) => {
            const isActive = activeSettingsTab === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => selectSettingsTab(key)}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  'flex h-10 items-center px-4 text-left text-[12.5px] cursor-pointer',
                  isActive ? 'font-medium text-[var(--st-ink)]' : 'text-[var(--st-muted)]'
                )}
              >
                <span
                  className={cn(
                    'block max-w-full truncate pb-0.5',
                    isActive && 'border-b-2 border-[var(--st-ink)]'
                  )}
                >
                  {label}
                </span>
              </button>
            );
          })}
        </div>

        <SettingsNav active={activeSettingsTab} onSelect={selectSettingsTab} onClose={onClose} />

        <div
          ref={canvasRef}
          className="custom-scrollbar relative h-full flex-1 overflow-y-auto px-5 py-6 pb-[calc(2.5rem+env(safe-area-inset-bottom))] lg:px-10 lg:py-8"
        >
          {/* Only the incoming page animates. Animating both panels at once
              (or scaling the whole page) doubled the work per switch and is
              what made the pane feel heavy. */}
          <motion.div
            key={activeSettingsTab}
            initial={{ opacity: 0, y: direction >= 0 ? 14 : -14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="mx-auto w-full max-w-[780px]"
          >
            {tab}
          </motion.div>
        </div>
      </div>
    </div>
  );
};
