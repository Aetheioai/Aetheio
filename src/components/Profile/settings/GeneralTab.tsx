import React, { useCallback, useEffect, useState } from 'react';
import {
  ArchiveRestore, Bug, CheckCircle2, Lightbulb, Loader2,
  Sparkles, X,
} from 'lucide-react';
import { APP_VERSION, CHANGELOG } from '../../../data/changelog';
import type { UserProfile } from '../../../types';
import { dbService } from '../../../services/supabaseService';
import { LOCAL_ONLY_UID, updateLocalProfile } from '../../../hooks/useAppAuth';
import { useToast } from '../../ui/Toast';
import { cn } from '../../../lib/utils';
import { PERMISSION_MODES, usePermissionStore, type PermissionMode } from '../../../store/usePermissionStore';
import {
  SavedStamp, SettingsField, SettingsPanel, SettingsRow, SettingsSection,
  SettingsSelect, SettingsViewTitle, stBtn, stBtnPrimary, stField,
  useSavedStamp,
} from './SettingsShared';
const FEEDBACK_CATEGORIES = [
  { id: 'bug' as const, label: 'Bug', icon: Bug },
  { id: 'improvement' as const, label: 'Improvement', icon: Lightbulb },
  { id: 'feature' as const, label: 'Feature', icon: Sparkles },
];

const ChangelogModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Changelog"
        className="relative flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--st-border)] bg-[var(--st-surface)] shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--st-rule)] px-5 py-4">
          <div>
            <h2 className="font-display text-[16px] font-medium text-[var(--st-ink)]">What's new</h2>
            <p className="mt-0.5 text-[12px] text-[var(--st-muted)]">
              This device runs <span className="st-num font-mono">{APP_VERSION}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close changelog"
            className="rounded-lg p-2 text-[var(--st-muted)] hover:bg-[var(--st-sunken)] hover:text-[var(--st-ink)] cursor-pointer"
          >
            <X size={15} />
          </button>
        </div>
        <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-5 py-2">
          <ol>
            {CHANGELOG.map((release, index) => (
              <li
                key={release.version}
                className="border-t border-[var(--st-rule)] py-5 first:border-t-0"
              >
                <div className="mb-2 flex items-center gap-2">
                  <h3 className="text-[14px] font-medium text-[var(--st-ink)]">{release.title}</h3>
                  <span className="st-num font-mono text-[11.5px] text-[var(--st-muted)]">v{release.version} · {release.date}</span>
                  {index === 0 && (
                    <span className="inline-flex items-center rounded-full bg-[var(--st-active)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--st-ink)]">
                      Latest
                    </span>
                  )}
                </div>
                <ul className="space-y-1.5">
                  {release.changes.map((change) => (
                    <li key={change} className="text-[13px] leading-[1.6] text-[var(--st-muted)]">
                      {change}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
};

const ReportProblemPanel: React.FC = () => {
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<'bug' | 'improvement' | 'feature'>('bug');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);

  const submit = async () => {
    if (!text.trim()) {
      showToast('Please describe your report first.', 'error');
      return;
    }
    setSending(true);
    try {
      await dbService.submitUserFeedback(category, text);
      setText('');
      setOpen(false);
      showToast('Report sent. Thank you!', 'success');
    } catch (err) {
      console.error('Failed to submit report:', err);
      showToast((err as Error)?.message || 'Failed to send your report. Please try again.', 'error');
    } finally {
      setSending(false);
    }
  };

  if (!open) {
    return (
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <button type="button" onClick={() => setOpen(true)} className={stBtn}>
          <Bug size={14} strokeWidth={1.75} />
          Report a problem
        </button>
        <span className="text-[12px] text-[var(--st-muted)]">Diagnostics attach automatically.</span>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div role="radiogroup" aria-label="Report type" className="flex flex-wrap gap-2">
        {FEEDBACK_CATEGORIES.map((cat) => {
          const active = category === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setCategory(cat.id)}
              className={cn(
                'inline-flex h-8 items-center gap-1.5 border px-2.5 text-[12.5px] cursor-pointer',
                active
                  ? 'border-[var(--st-ink)] bg-[var(--st-ink)] font-medium text-[var(--st-surface)]'
                  : 'border-[var(--st-line)] text-[var(--st-muted)] hover:text-[var(--st-ink)]'
              )}
            >
              <cat.icon size={13} strokeWidth={1.75} />
              {cat.label}
            </button>
          );
        })}
      </div>

      <SettingsField
        label="What happened"
        htmlFor="settings-report"
        hint={`${text.length} of 4000 characters`}
      >
        <textarea
          id="settings-report"
          value={text}
          onChange={(e) => setText(e.target.value.slice(0, 4000))}
          placeholder={
            category === 'bug'
              ? 'What happened, and what did you expect instead?'
              : category === 'improvement'
                ? 'What would you improve, and how would it help?'
                : 'Which feature would you like to see?'
          }
          rows={4}
          maxLength={4000}
          className={cn(stField, 'min-h-[96px] resize-y py-2.5 leading-[1.55]')}
        />
      </SettingsField>

      <div className="flex items-center justify-end gap-2">
        <button type="button" onClick={() => setOpen(false)} disabled={sending} className={stBtn}>
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={sending || !text.trim()}
          className={stBtnPrimary}
        >
          {sending ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
          {sending ? 'Sending…' : 'Send report'}
        </button>
      </div>
    </div>
  );
};

export const GeneralTab: React.FC<{
  userProfile: UserProfile | null;
  onUpdateProfile: (profile: UserProfile | null) => void;
  onRestoreBackup: () => void;
}> = ({ userProfile, onUpdateProfile, onRestoreBackup }) => {
  const { showToast } = useToast();

  const [profileName, setProfileName] = useState(userProfile?.name || '');
  const [isChangelogOpen, setIsChangelogOpen] = useState(false);
  const profileSaved = useSavedStamp();
  const permissionDefault = usePermissionStore((s) => s.defaultMode);
  const setPermissionDefault = usePermissionStore((s) => s.setDefaultMode);
  const permissionSaved = useSavedStamp();

  useEffect(() => {
    if (userProfile?.name !== undefined) setProfileName(userProfile.name);
  }, [userProfile?.name]);


  const isLocalOnly = userProfile?.id === LOCAL_ONLY_UID;

  const saveProfileName = useCallback(async (name: string) => {
    if (!userProfile) return;
    const next = name.trim();
    if (next === (userProfile.name ?? '')) return;
    if (isLocalOnly) {
      updateLocalProfile({ name: next });
      onUpdateProfile({ ...userProfile, name: next });
      profileSaved.markSaved();
      return;
    }
    try {
      await dbService.updateUserProfile(userProfile.id, { name: next });
      onUpdateProfile({ ...userProfile, name: next });
      profileSaved.markSaved();
    } catch {
      showToast('Failed to update profile name.', 'error');
    }
  }, [userProfile, isLocalOnly, onUpdateProfile, showToast, profileSaved]);

  return (
    <div className="space-y-0">
      <SettingsViewTitle title="General" />

      <div className="mt-7">
        <SettingsSection
          title="Profile"
          meta={<SavedStamp visible={profileSaved.saved} />}
        >
          <SettingsPanel flush>
            <SettingsRow
              title="Name"
              stacked
              control={
                <input
                  id="settings-name"
                  type="text"
                  value={profileName}
                  disabled={!userProfile}
                  onChange={(e) => setProfileName(e.target.value)}
                  onBlur={() => void saveProfileName(profileName)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void saveProfileName(profileName);
                    }
                  }}
                  className={cn(stField, 'h-9')}
                  placeholder="Enter your name"
                />
              }
            />
          </SettingsPanel>
        </SettingsSection>

        <SettingsSection
          title="Local Permissions"
          meta={<SavedStamp visible={permissionSaved.saved} />}
        >
          <SettingsPanel flush>
            <SettingsRow
              title="Default command policy"
              description={PERMISSION_MODES.find((m) => m.id === permissionDefault)?.description}
              control={
                <SettingsSelect
                  value={permissionDefault}
                  onChange={(val) => {
                    setPermissionDefault(val as PermissionMode);
                    permissionSaved.markSaved();
                  }}
                  options={PERMISSION_MODES.map((m) => ({ value: m.id, label: m.label }))}
                  ariaLabel="Default local permission mode"
                  className="w-full sm:w-[196px]"
                  menuMinWidth={210}
                />
              }
            />
          </SettingsPanel>
        </SettingsSection>

        <SettingsSection title="Recovery">
          <SettingsPanel>
            <SettingsRow
              title="Restore from backup"
              description="Import chats, projects, and keys from a .zip."
              control={
                <button type="button" onClick={onRestoreBackup} className={stBtn}>
                  <ArchiveRestore size={14} strokeWidth={1.75} />
                  Restore backup
                </button>
              }
            />
          </SettingsPanel>
        </SettingsSection>

        <SettingsSection title="Feedback" description="Bugs, ideas, and requests to the team.">
          <SettingsPanel>
            <ReportProblemPanel />
          </SettingsPanel>
        </SettingsSection>

        <SettingsSection
          title="Updates"
          description={`Running v${APP_VERSION}.`}
        >
          <SettingsPanel>
            <SettingsRow
              title="Changelog"
              control={
                <button type="button" onClick={() => setIsChangelogOpen(true)} className={stBtn}>
                  <Sparkles size={14} strokeWidth={1.75} />
                  View changes
                </button>
              }
            />
          </SettingsPanel>
        </SettingsSection>
      </div>

      {isChangelogOpen && <ChangelogModal onClose={() => setIsChangelogOpen(false)} />}
    </div>
  );
};
