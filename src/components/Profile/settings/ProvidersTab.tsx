import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Check, CheckCircle2, ChevronRight, Copy, Eye, EyeOff, ExternalLink,
  Loader2, Pencil, Plus, RefreshCw, Trash2, Zap,
} from 'lucide-react';
import { isProviderReady, isVaultEncryptionAvailable, useByokStore } from '../../../store/useByokStore';
import { undecryptableApiKeyCount } from '../../../store/byokVault';
import { ProviderLogo } from '../../Chat/ProviderLogo';
import { useToast } from '../../ui/Toast';
import type { CustomProviderRecord } from '../../../config/byokProviders';
import {
  checkKeyPrefix,
  isCustomProviderId,
  type AnyProviderId,
} from '../../../config/byokProviders';
import {
  useAllProviderIds, getProviderDefOrFallback, getProviderLabel,
} from '../../../services/providerRegistry';
import { CustomProviderDialog } from '../../Chat/CustomProviderDialog';
import { WebSearchSettings } from '../WebSearchSettings';
import { cn } from '../../../lib/utils';
import {
  ConfirmDialog, SettingsNote, SettingsPanel, SettingsSection, SettingsSelect, SettingsViewTitle,
  byokAction, byokActionDanger, byokBtn, byokBtnPrimary, byokField, stAction,
  useConfirmation,
} from './SettingsShared';
const AUTH_METHOD_OPTIONS: ReadonlyArray<{ value: 'bearer' | 'anthropic' | 'none'; label: string }> = [
  { value: 'bearer', label: 'Bearer token' },
  { value: 'anthropic', label: 'x-api-key' },
  { value: 'none', label: 'No API key (Local)' },
];

/** Providers that can actually be asked for a model list: a builtin holding a
 *  key, or a no-auth local server. Refetching the rest only produces failures. */
const useConnectedProviderIds = () => {
  const allProviderIds = useAllProviderIds();
  const customProviders = useByokStore((s) => s.customProviders);
  const byokProviders = useByokStore((s) => s.providers);
  return useMemo(
    () => allProviderIds.filter((pid) => isProviderReady(pid)),
    // byokProviders is in the deps because isProviderReady reads it via getState.
    [allProviderIds, customProviders, byokProviders]
  );
};

export const ProvidersTab: React.FC = () => {
  const { showToast } = useToast();

  const activeByokProvider = useByokStore((s) => s.activeProvider);
  const byokProviders = useByokStore((s) => s.providers);
  const setActiveByokProvider = useByokStore((s) => s.setActiveProvider);
  const setProviderApiKey = useByokStore((s) => s.setProviderApiKey);
  const validateProviderKey = useByokStore((s) => s.validateProviderKey);
  const clearProviderApiKey = useByokStore((s) => s.clearProviderApiKey);
  const customModelsByProvider = useByokStore((s) => s.customModelsByProvider);
  const selectedModelByProvider = useByokStore((s) => s.selectedModelByProvider);
  const addModelForProvider = useByokStore((s) => s.addModelForProvider);
  const removeModelForProvider = useByokStore((s) => s.removeModelForProvider);
  const setSelectedModelForProvider = useByokStore((s) => s.setSelectedModelForProvider);
  const customProviders = useByokStore((s) => s.customProviders);
  const updateCustomProvider = useByokStore((s) => s.updateCustomProvider);
  const removeCustomProvider = useByokStore((s) => s.removeCustomProvider);
  const refreshProviderCatalog = useByokStore((s) => s.refreshProviderCatalog);

  const allProviderIds = useAllProviderIds();
  const connectedProviderIds = useConnectedProviderIds();
  const { confirmation, ask, close } = useConfirmation();
  // Secure-context check, captured once: it cannot change without a reload.
  const [canPersistKeys] = useState(isVaultEncryptionAvailable);
  // Keys hydrated from storage without their vault key are kept untouched but
  // skipped; say so instead of letting them look like "no key saved".
  const [undecryptableCount] = useState(() => undecryptableApiKeyCount('aetheio-byok-store'));

  // Settings' provider selection is deliberately decoupled from the chat's
  // active provider so users can add & configure other providers freely.
  const [selectedByokProvider, setSelectedByokProvider] = useState<AnyProviderId>(activeByokProvider);
  useEffect(() => {
    if (!allProviderIds.includes(selectedByokProvider)) {
      setSelectedByokProvider(activeByokProvider);
    }
  }, [allProviderIds, selectedByokProvider, activeByokProvider]);

  const [isRefetchingModels, setIsRefetchingModels] = useState(false);

  const handleRefetchAllModels = useCallback(async () => {
    if (isRefetchingModels || connectedProviderIds.length === 0) return;
    setIsRefetchingModels(true);
    try {
      const results = await Promise.allSettled(
        connectedProviderIds.map((pid) => refreshProviderCatalog(pid, undefined, true))
      );
      const ok = results.filter((r) => r.status === 'fulfilled' && r.value === true).length;
      if (ok === 0) {
        showToast('Could not refetch any model lists — check your connection and keys.', 'error');
      } else if (ok < connectedProviderIds.length) {
        showToast(`Refetched ${ok} of ${connectedProviderIds.length} model lists.`, 'info');
      } else {
        showToast(`Refetched ${ok} model list${ok === 1 ? '' : 's'}.`, 'success');
      }
    } finally {
      setIsRefetchingModels(false);
    }
  }, [isRefetchingModels, connectedProviderIds, refreshProviderCatalog, showToast]);

  const activeByokDef = getProviderDefOrFallback(selectedByokProvider);

  const [targetModelProvider, setTargetModelProvider] = useState<AnyProviderId>(selectedByokProvider);
  const [newModelId, setNewModelId] = useState('');
  const [newModelName, setNewModelName] = useState('');
  const modelIdInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!allProviderIds.includes(targetModelProvider)) {
      setTargetModelProvider(activeByokProvider);
    }
  }, [allProviderIds, targetModelProvider, activeByokProvider]);

  const providerSelectOptions = useMemo(
    () =>
      allProviderIds.map((pid) => {
        const def = getProviderDefOrFallback(pid);
        return {
          value: pid,
          label: def.label,
          icon: <ProviderLogo def={def} className="h-3.5 w-3.5 shrink-0 opacity-90" />,
        };
      }),
    [allProviderIds]
  );

  const customModelGroups = useMemo(
    () =>
      allProviderIds
        .map((pid) => ({
          providerId: pid,
          def: getProviderDefOrFallback(pid),
          models: customModelsByProvider[pid] ?? [],
        }))
        .filter((g) => g.models.length > 0),
    [allProviderIds, customModelsByProvider]
  );

  const totalCustomModels = useMemo(
    () => customModelGroups.reduce((sum, g) => sum + g.models.length, 0),
    [customModelGroups]
  );

  const handleAddModel = useCallback(() => {
    const id = newModelId.trim();
    if (!id) return;
    const targetDef = getProviderDefOrFallback(targetModelProvider);
    const existing = customModelsByProvider[targetModelProvider] ?? [];
    if (existing.some((m) => m.id === id)) {
      showToast(`Model "${id}" is already in ${targetDef.label}`, 'info');
      return;
    }
    const label = newModelName.trim() || undefined;
    addModelForProvider(targetModelProvider, id, label, { activate: false });
    setNewModelId('');
    setNewModelName('');
    showToast(`${label || id} added to ${targetDef.label}`, 'success');
    modelIdInputRef.current?.focus();
  }, [newModelId, newModelName, targetModelProvider, customModelsByProvider, addModelForProvider, showToast]);

  const activeProviderState = byokProviders[selectedByokProvider];
  const byokValidationStatus = activeProviderState?.validationStatus ?? 'idle';
  const byokValidationError = activeProviderState?.validationError ?? null;

  /**
   * The key field is a local draft, not a direct store binding. Writing every
   * keystroke through setProviderApiKey would re-encrypt and rewrite the whole
   * vault on each character, reset the validation badge mid-type, and could
   * hijack the active provider out from under the chat. The draft is committed
   * on blur, and the store is re-seeded only when the selected provider or its
   * stored key changes.
   */
  const [byokKeyDraft, setByokKeyDraft] = useState('');
  // The paste timer outlives a render, so it reads the draft through a ref.
  const byokKeyDraftRef = useRef(byokKeyDraft);
  byokKeyDraftRef.current = byokKeyDraft;
  const [showByokKey, setShowByokKey] = useState(false);
  // Re-seed only when the selection changes or the stored key itself changes.
  // Depending on the whole `providers` object wiped the draft on every
  // validation-status update, i.e. mid-paste.
  const storedByokKey = byokProviders[selectedByokProvider]?.apiKey ?? '';
  const seededByokKeyRef = useRef<{ provider: AnyProviderId; key: string } | null>(null);
  useEffect(() => {
    const seeded = seededByokKeyRef.current;
    if (seeded?.provider === selectedByokProvider && seeded.key === storedByokKey) return;
    seededByokKeyRef.current = { provider: selectedByokProvider, key: storedByokKey };
    setByokKeyDraft(storedByokKey);
    setShowByokKey(false);
  }, [selectedByokProvider, storedByokKey]);

  const commitByokKeyDraft = useCallback(() => {
    const stored = byokProviders[selectedByokProvider]?.apiKey ?? '';
    if (byokKeyDraft !== stored) setProviderApiKey(selectedByokProvider, byokKeyDraft);
  }, [byokKeyDraft, byokProviders, selectedByokProvider, setProviderApiKey]);

  const [validatingProvider, setValidatingProvider] = useState<AnyProviderId | null>(null);
  const validatingProviderRef = useRef<AnyProviderId | null>(validatingProvider);
  validatingProviderRef.current = validatingProvider;
  const isValidatingByok = validatingProvider === selectedByokProvider;

  /**
   * Validate the key currently in the store for a provider. Reads the store
   * fresh after the (async) validation resolves — the render-time snapshots
   * (`byokProviders` / `activeByokProvider`) are stale by then and caused the
   * "auto-activate" check to fire against outdated state.
   *
   * The in-flight flag is tracked per provider, not globally: one boolean for
   * all providers left a newly selected row showing the previous row's spinner
   * and blocked its own Test button.
   */
  const runByokValidation = useCallback(
    async (provider: AnyProviderId, silent = false, keyOverride?: string): Promise<boolean> => {
      setValidatingProvider(provider);
      try {
        const ok = await validateProviderKey(provider, keyOverride);
        if (ok) {
          if (!silent) showToast(`${getProviderLabel(provider)} API key is valid!`, 'success');
          const fresh = useByokStore.getState();
          if (!isProviderReady(fresh.activeProvider)) {
            setActiveByokProvider(provider);
          }
          return true;
        }
        if (!silent) showToast('Validation failed. Please check your key.', 'error');
        return false;
      } finally {
        setValidatingProvider(null);
      }
    },
    [validateProviderKey, showToast, setActiveByokProvider]
  );

  // Debounced auto-test right after a key is pasted — the most common
  // "adding a key" moment. The draft is the source of truth here (the store is
  // only written on blur), so the timer must commit before validating.
  const autoValidateTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (autoValidateTimerRef.current) window.clearTimeout(autoValidateTimerRef.current);
  }, []);

  const handleByokKeyPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text').trim();
    if (!pasted) return;
    if (autoValidateTimerRef.current) window.clearTimeout(autoValidateTimerRef.current);
    autoValidateTimerRef.current = window.setTimeout(() => {
      autoValidateTimerRef.current = null;
      // This timer outlives its render, so it must read the field and the
      // store through refs — the render-time commit closure is stale here and
      // would commit the pre-paste (empty) draft.
      const draft = byokKeyDraftRef.current.trim();
      if (draft !== pasted || validatingProviderRef.current === selectedByokProvider) return;
      useByokStore.getState().setProviderApiKey(selectedByokProvider, draft);
      void runByokValidation(selectedByokProvider, true);
    }, 450);
  };

  const [copiedField, setCopiedField] = useState<string | null>(null);
  const handleCopyByokKey = useCallback(async () => {
    if (!byokKeyDraft.trim()) return;
    try {
      await navigator.clipboard.writeText(byokKeyDraft.trim());
      setCopiedField('byok-key');
      window.setTimeout(() => setCopiedField((f) => (f === 'byok-key' ? null : f)), 2000);
      showToast('API key copied to clipboard.', 'success');
    } catch {
      showToast('Could not access the clipboard.', 'error');
    }
  }, [byokKeyDraft, showToast]);

  const [editingCustomProvider, setEditingCustomProvider] = useState<CustomProviderRecord | null>(null);
  const [isAddProviderOpen, setIsAddProviderOpen] = useState(false);

  const isNoneAuthCustom =
    isCustomProviderId(selectedByokProvider) &&
    customProviders.some((c) => c.id === selectedByokProvider && c.authStyle === 'none');

  const handleRemoveCustomProvider = () => {
    const label = getProviderLabel(selectedByokProvider);
    ask({
      title: `Remove ${label}?`,
      message: `${label}, its key, and its models are removed. Chat falls back to another configured provider.`,
      type: 'warning',
      confirmText: 'Remove provider',
      onConfirm: () => {
        if (isCustomProviderId(selectedByokProvider)) {
          removeCustomProvider(selectedByokProvider);
          setSelectedByokProvider(useByokStore.getState().activeProvider);
        }
        showToast(`${label} provider removed`, 'info');
      },
    });
  };

  const askRemoveKey = () => ask({
    title: `Remove ${activeByokDef.label} key?`,
    message: `Removes the saved ${activeByokDef.label} key from this device.`,
    type: 'warning',
    confirmText: 'Remove key',
    onConfirm: () => {
      clearProviderApiKey(selectedByokProvider);
      // The store no longer drives the field, so the draft has to be cleared
      // too or the removed key stays on screen.
      setByokKeyDraft('');
      setShowByokKey(false);
      showToast(`${activeByokDef.label} key removed`, 'info');
    },
  });

  const hasStoredKey = Boolean(byokKeyDraft.trim()) || isNoneAuthCustom;

  const statusDetail = connectedProviderIds.length === 0
    ? 'No keys yet. Keys are encrypted and stored on this device.'
    : `${connectedProviderIds.length} of ${allProviderIds.length} ready. Active: ${getProviderLabel(activeByokProvider)}.`;
  const syncModelsButton = (
    <button
      type="button"
      onClick={() => void handleRefetchAllModels()}
      disabled={isRefetchingModels || connectedProviderIds.length === 0}
      className={stAction}
      title="Fetch the latest model lists from every connected provider"
    >
      {isRefetchingModels ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
      {isRefetchingModels ? 'Syncing…' : 'Sync models'}
    </button>
  );

  return (
    <div>
      <SettingsViewTitle
        title="Providers"
        detail={statusDetail}
        actions={syncModelsButton}
      />

      <div className="mt-7">
        {/* A secure context is required to persist keys at all. Without it the
            vault silently writes empty strings, so the key works until the
            next reload and then looks "forgotten". Say so once, up front. */}
        {!canPersistKeys && (
          <div
            role="alert"
            className="mb-6 flex items-start gap-2 rounded-xl border border-[var(--st-warn-line)] bg-[var(--st-warn-bg)] px-3.5 py-3 text-[12.5px] leading-[1.55] text-[var(--st-warn-ink)]"
          >
            <AlertCircle size={14} className="mt-px shrink-0" />
            <p>
              <span className="font-medium">Keys cannot be saved on this connection.</span>{' '}
              Encryption needs HTTPS or <code className="font-mono">localhost</code>. Keys work until you reload.
            </p>
          </div>
        )}

        {undecryptableCount > 0 && (
          <div
            role="alert"
            className="mb-6 flex items-start gap-2 rounded-xl border border-[var(--st-warn-line)] bg-[var(--st-warn-bg)] px-3.5 py-3 text-[12.5px] leading-[1.55] text-[var(--st-warn-ink)]"
          >
            <AlertCircle size={14} className="mt-px shrink-0" />
            <p>
              <span className="font-medium">
                {undecryptableCount === 1
                  ? 'A saved key could not be decrypted.'
                  : `${undecryptableCount} saved keys could not be decrypted.`}
              </span>{' '}
              The encryption key for this device is missing. Those providers are skipped and their saved
              keys were left untouched — re-enter an affected key to use it again.
            </p>
          </div>
        )}

        <SettingsSection
          title="Connections"
          description="Select a provider to add or replace its key."
        >
          <SettingsPanel flush>
            <div role="listbox" aria-label="API providers">
              {allProviderIds.map((pid) => {
                const def = getProviderDefOrFallback(pid);
                const state = byokProviders[pid];
                const isNoneAuth = customProviders.some((c) => c.id === pid && c.authStyle === 'none');
                const hasKey = isProviderReady(pid);
                const status = state?.validationStatus ?? 'idle';
                const isSelected = pid === selectedByokProvider;
                const isChatActive = pid === activeByokProvider;
                const statusLabel = isNoneAuth
                  ? 'Local'
                  : !hasKey
                    ? 'No key'
                    : status === 'valid'
                      ? 'Ready'
                      : status === 'invalid'
                        ? 'Key rejected'
                        : status === 'validating'
                          ? 'Checking…'
                          : 'Saved';
                return (
                  <button
                    key={pid}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => {
                      setSelectedByokProvider(pid);
                      setTargetModelProvider(pid);
                      setShowByokKey(false);
                    }}
                    className={cn(
                      'flex w-full items-center gap-3 border-t border-[var(--st-rule)] px-5 py-3 text-left cursor-pointer first:border-t-0',
                      isSelected ? 'bg-[var(--st-sunken)]' : 'hover:bg-[var(--st-sunken)]'
                    )}
                  >
                    <ProviderLogo def={def} className="h-4 w-4 shrink-0 opacity-90" />
                    <span className="min-w-0 flex-1 truncate text-[13.5px] text-[var(--st-ink)]">
                      {def.label}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 text-[12.5px]',
                        status === 'invalid'
                          ? 'text-[var(--st-neg)]'
                          : isChatActive && hasKey
                            ? 'text-[var(--st-ink)]'
                            : 'text-[var(--st-muted)]'
                      )}
                    >
                      {isChatActive && hasKey ? 'Active' : statusLabel}
                    </span>
                    <ChevronRight
                      size={14}
                      className={cn('shrink-0', isSelected ? 'text-[var(--st-ink)]' : 'text-[var(--st-muted)]')}
                    />
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => {
                  setEditingCustomProvider(null);
                  setIsAddProviderOpen(true);
                }}
                className="flex w-full items-center gap-3 border-t border-[var(--st-rule)] px-5 py-3 text-left cursor-pointer hover:bg-[var(--st-sunken)]"
              >
                <Plus size={15} className="shrink-0 text-[var(--st-muted)]" />
                <span className="text-[13px] text-[var(--st-muted)]">Add a custom endpoint</span>
              </button>
            </div>
          </SettingsPanel>
        </SettingsSection>

        <SettingsSection
          title={activeByokDef.label}
          description={
            isNoneAuthCustom
              ? 'Local server. No key needed.'
              : 'Encrypted in this browser, sent only to this provider.'
          }
          meta={
            <div className="space-y-1.5">
              <p
                className={cn(
                  'text-[12.5px]',
                  byokValidationStatus === 'invalid' ? 'text-[var(--st-neg)]' : 'text-[var(--st-muted)]'
                )}
              >
                {selectedByokProvider === activeByokProvider
                  ? 'Active'
                  : isNoneAuthCustom
                    ? 'Local'
                    : !hasStoredKey
                      ? 'No key'
                      : byokValidationStatus === 'valid'
                        ? 'Verified'
                        : byokValidationStatus === 'invalid'
                          ? 'Rejected'
                          : 'Saved, unverified'}
              </p>
              {activeByokDef.getKeyUrl && (
                <a
                  href={activeByokDef.getKeyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[12.5px] text-[var(--st-ink)] underline decoration-[var(--st-line)] underline-offset-2 hover:decoration-[var(--st-ink)]"
                >
                  Get a key
                  <ExternalLink size={11} />
                </a>
              )}
            </div>
          }
        >
          <SettingsPanel className="space-y-4">
            {isCustomProviderId(selectedByokProvider) && (
              <div className="flex items-center justify-between gap-4">
                <label htmlFor="byok-auth-method" className="text-[13px] font-medium text-[var(--st-ink)]">
                  Auth method
                </label>
                <SettingsSelect
                  id="byok-auth-method"
                  value={customProviders.find((c) => c.id === selectedByokProvider)?.authStyle ?? 'bearer'}
                  onChange={(newAuth) => {
                    updateCustomProvider(selectedByokProvider, { authStyle: newAuth });
                    showToast(
                      `Auth set to ${newAuth === 'none' ? 'No key' : newAuth === 'bearer' ? 'Bearer' : 'x-api-key'}`,
                      'success'
                    );
                  }}
                  options={AUTH_METHOD_OPTIONS}
                  ariaLabel="Auth method"
                  className="w-[200px]"
                />
              </div>
            )}

            {isNoneAuthCustom ? (
              <p className="text-[13px] leading-[1.55] text-[var(--st-muted)]">
                Local endpoint. No API key required.
              </p>
            ) : (
              <div>
                <label
                  htmlFor={`byok-key-${selectedByokProvider}`}
                  className="mb-2 block text-[13px] font-medium leading-none text-[var(--st-ink)]"
                >
                  {activeByokDef.label} API key
                </label>
                <div className="relative flex items-center">
                  <input
                    id={`byok-key-${selectedByokProvider}`}
                    type={showByokKey ? 'text' : 'password'}
                    value={byokKeyDraft}
                    onChange={(e) => setByokKeyDraft(e.target.value)}
                    onBlur={commitByokKeyDraft}
                    onPaste={handleByokKeyPaste}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      commitByokKeyDraft();
                      if (byokKeyDraft.trim() && !isValidatingByok) void runByokValidation(selectedByokProvider);
                    }}
                    placeholder={activeByokDef.keyPlaceholder || 'Paste the key here'}
                    autoComplete="off"
                    spellCheck={false}
                    className={cn(byokField, 'h-9 pr-10 font-mono text-[12.5px]')}
                  />
                  <button
                    type="button"
                    onClick={() => setShowByokKey(!showByokKey)}
                    className="absolute right-1.5 flex h-7 w-7 items-center justify-center text-[var(--st-muted)] hover:text-[var(--st-ink)] cursor-pointer"
                    title={showByokKey ? 'Hide key' : 'Show key'}
                    aria-label={showByokKey ? 'Hide API key' : 'Show API key'}
                  >
                    {showByokKey ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>

                {(() => {
                  const prefixCheck =
                    !isCustomProviderId(selectedByokProvider) && byokKeyDraft.trim()
                      ? checkKeyPrefix(selectedByokProvider, byokKeyDraft)
                      : null;
                  if (prefixCheck?.level !== 'mismatch' || !prefixCheck.message) return null;
                  return (
                    <div className="mt-2 flex items-center gap-1.5 text-[12px] text-[var(--st-neg)]" role="status">
                      <AlertCircle size={12} className="shrink-0" />
                      <span>{prefixCheck.message}</span>
                    </div>
                  );
                })()}

                {/* Live region: the status changes after an async round-trip, so it has to be
                    announced rather than only drawn. */}
                {byokValidationStatus !== 'idle' && (
                  <div className="mt-2 flex items-center gap-1.5 text-[12px]" role="status" aria-live="polite">
                    {isValidatingByok || byokValidationStatus === 'validating' ? (
                      <>
                        <Loader2 size={12} className="shrink-0 animate-spin text-[var(--st-muted)]" />
                        <span className="text-[var(--st-muted)]">Verifying…</span>
                      </>
                    ) : byokValidationStatus === 'valid' ? (
                      <>
                        <CheckCircle2 size={12} className="shrink-0 text-[var(--st-pos)]" />
                        <span className="text-[var(--st-pos)]">Valid key</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle size={12} className="shrink-0 text-[var(--st-neg)]" />
                        <span className="truncate text-[var(--st-neg)]">{byokValidationError || 'Invalid API key'}</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={(!byokKeyDraft.trim() && !isNoneAuthCustom) || isValidatingByok}
                onClick={() => {
                  if (isValidatingByok) return;
                  if (!isNoneAuthCustom) commitByokKeyDraft();
                  const trimmed = byokKeyDraft.trim();
                  void runByokValidation(selectedByokProvider, false, !isNoneAuthCustom && trimmed ? trimmed : undefined);
                }}
                className={byokBtn}
              >
                {isValidatingByok ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />}
                <span>{isValidatingByok ? 'Verifying…' : 'Test connection'}</span>
              </button>

              {(hasStoredKey || Boolean(byokKeyDraft.trim())) && selectedByokProvider !== activeByokProvider && (
                <button
                  type="button"
                  onClick={() => {
                    if (!isNoneAuthCustom) commitByokKeyDraft();
                    setActiveByokProvider(selectedByokProvider);
                    showToast(`${activeByokDef.label} set as active`, 'success');
                  }}
                  className={byokBtnPrimary}
                >
                  <Check size={13} />
                  <span>Set as active</span>
                </button>
              )}

              <div className="ml-auto flex items-center gap-1">
                {isCustomProviderId(selectedByokProvider) && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingCustomProvider(customProviders.find((c) => c.id === selectedByokProvider) ?? null);
                      setIsAddProviderOpen(true);
                    }}
                    className={byokAction}
                  >
                    <Pencil size={12} />
                    <span>Edit</span>
                  </button>
                )}
                {!isNoneAuthCustom && Boolean(byokKeyDraft.trim()) && (
                  <>
                    <button type="button" onClick={() => void handleCopyByokKey()} className={byokAction}>
                      {copiedField === 'byok-key' ? <Check size={12} className="text-[var(--st-pos)]" /> : <Copy size={12} />}
                      <span>{copiedField === 'byok-key' ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button type="button" onClick={askRemoveKey} className={byokActionDanger}>
                      <Trash2 size={12} />
                      <span>Remove</span>
                    </button>
                  </>
                )}
                {isCustomProviderId(selectedByokProvider) && (
                  <button type="button" onClick={handleRemoveCustomProvider} className={byokActionDanger}>
                    <Trash2 size={12} />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            </div>
          </SettingsPanel>
        </SettingsSection>

        <SettingsSection
          title="Custom models"
          description="Add model IDs for any provider and manage them in one place."
          meta={
            totalCustomModels > 0 ? (
              <span className="st-num text-[12.5px] text-[var(--st-muted)]">
                {totalCustomModels} {totalCustomModels === 1 ? 'model' : 'models'}
              </span>
            ) : undefined
          }
        >
          <SettingsPanel flush>
            <div className="px-5 py-3.5">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <SettingsSelect<AnyProviderId>
                  value={targetModelProvider}
                  options={providerSelectOptions}
                  onChange={(pid) => setTargetModelProvider(pid)}
                  ariaLabel="Provider for custom model"
                  searchable={allProviderIds.length > 6}
                  className="sm:w-44 shrink-0"
                />
                <input
                  ref={modelIdInputRef}
                  type="text"
                  value={newModelId}
                  onChange={(e) => setNewModelId(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    handleAddModel();
                  }}
                  placeholder="Exact model ID"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="Model ID"
                  className={cn(byokField, 'h-9 font-mono text-[12.5px] sm:flex-1')}
                />
                <input
                  type="text"
                  value={newModelName}
                  onChange={(e) => setNewModelName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    handleAddModel();
                  }}
                  placeholder="Display name (optional)"
                  aria-label="Model display name"
                  className={cn(byokField, 'h-9 text-[12.5px] sm:w-40')}
                />
                <button
                  type="button"
                  onClick={handleAddModel}
                  disabled={!newModelId.trim()}
                  className={byokBtnPrimary}
                >
                  <Plus size={13} />
                  <span>Add</span>
                </button>
              </div>
            </div>

            {customModelGroups.length === 0 ? (
              <div className="border-t border-[var(--st-rule)] px-5 py-4 text-[12.5px] text-[var(--st-muted)]">
                No custom models added yet. Enter a model ID above to add one.
              </div>
            ) : (
              customModelGroups.map((group) => (
                <div key={group.providerId} className="border-t border-[var(--st-rule)]">
                  <div className="flex items-center gap-2 bg-[var(--st-sunken)]/50 px-5 py-2">
                    <ProviderLogo def={group.def} className="h-3.5 w-3.5 shrink-0 opacity-85" />
                    <span className="text-[12px] font-medium text-[var(--st-ink)]">{group.def.label}</span>
                    <span className="st-num text-[11.5px] text-[var(--st-muted)]">{group.models.length}</span>
                  </div>
                  {group.models.map((m) => {
                    const isActiveModel =
                      activeByokProvider === group.providerId &&
                      selectedModelByProvider[group.providerId] === m.id;
                    return (
                      <div
                        key={m.id}
                        className="group flex items-center justify-between gap-3 border-t border-[var(--st-rule)] px-5 py-2.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[13px] text-[var(--st-ink)]">{m.name}</span>
                            {isActiveModel && (
                              <span className="shrink-0 text-[11.5px] font-medium text-[var(--st-pos)]">
                                Active
                              </span>
                            )}
                          </div>
                          <span className="mt-0.5 block truncate font-mono text-[11.5px] text-[var(--st-muted)]">
                            {m.id}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {!isActiveModel && (
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedModelForProvider(group.providerId, m.id);
                                setActiveByokProvider(group.providerId);
                                showToast(`Using ${m.name} (${group.def.label})`, 'success');
                              }}
                              className={byokAction}
                            >
                              Use
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              removeModelForProvider(group.providerId, m.id);
                              showToast(`${m.name} removed`, 'info');
                            }}
                            className="shrink-0 p-1.5 text-[var(--st-muted)] hover:text-[var(--st-neg)] cursor-pointer sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
                            aria-label={`Remove ${m.name}`}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </SettingsPanel>
          <SettingsNote>
            IDs must match the provider's exactly, or requests will fail.
          </SettingsNote>
        </SettingsSection>
      </div>

      <WebSearchSettings />

      <ConfirmDialog confirmation={confirmation} onClose={close} />

      <CustomProviderDialog
        open={isAddProviderOpen}
        editing={editingCustomProvider}
        onClose={() => {
          setIsAddProviderOpen(false);
          setEditingCustomProvider(null);
        }}
        onDeleted={() => setSelectedByokProvider(useByokStore.getState().activeProvider)}
      />
    </div>
  );
};
