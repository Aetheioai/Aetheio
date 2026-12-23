import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  ShieldCheck,
  TriangleAlert,
  X,
  Zap,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { isVaultEncryptionAvailable, useByokStore } from '../../store/useByokStore';
import { ProviderLogo } from './ProviderLogo';
import type { AnyProviderId } from '../../config/byokProviders';
import { checkKeyPrefix, isByokProviderId, isCustomProviderId } from '../../config/byokProviders';
import { useAllProviderIds, getProviderDefOrFallback, getProviderLabel } from '../../services/providerRegistry';

/**
 * KeyQuickAddModal — compact "add / update an API key" dialog.
 *
 * Opens via the `aetheio-open-key-setup` CustomEvent with an optional
 * `detail: { provider?: AnyProviderId }` to preselect a provider.
 * This is a pure BYOK-management surface: it validates a key against the
 * provider and commits it through the normal encrypted store.
 *
 * Copy is English only, matching the Settings → Providers tab it mirrors.
 * Provider choice is a select rather than a row of scrolling pills: the pill
 * strip overflowed horizontally, which is awkward to reach with a mouse and
 * gave no hint that more providers existed off-screen.
 */

const COPY = {
  title: 'Add an API key',
  headerSub: 'Connect any provider with a key of your own.',
  providerLabel: 'Provider',
  keyLabel: 'API key',
  /** Suffix appended to a provider that already has a stored key. */
  keyAdded: 'key added',
  sub: 'Paste your key — it validates instantly and stays encrypted on this device (AES-256-GCM).',
  getKey: 'Get a {provider} key',
  verify: 'Verify & connect',
  connect: 'Connect',
  verifying: 'Verifying…',
  keyVerified: 'Key verified — connected!',
  invalidFallback: 'That key did not validate. Double-check you copied the whole key.',
  networkError: (name: string) =>
    `Could not reach ${name} to validate the key. Check your connection and try again.`,
  privacy: 'Sent directly to the provider — never through Aetheio.',
  privacyUnsafe: 'Sent directly to the provider — but this connection cannot store it, so it is lost on reload.',
  alreadyAdded: 'Key added · manage in Settings → Providers',
  step1: 'Choose provider',
  step2: 'Paste your key',
  step3: 'Connect',
  noAuthBody: (name: string) =>
    `${name} is set to connect without an API key — requests go straight to its endpoint.`,
  noAuthWarn: 'This is a remote HTTPS endpoint. If requests fail with 401 Unauthorized, it needs a key.',
  switchToBearer: 'Switch to Bearer token',
};


/** One field recipe for the select and the key input so they line up exactly. */
const FIELD =
  'w-full rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] transition-colors focus:outline-none focus:border-[var(--color-border-strong)] focus:ring-2 focus:ring-[var(--color-brand-primary)]/15';

/** Tiny numbered badge + label marking each stage of the connect flow. */
const StepChip: React.FC<{ n: string; label: string }> = ({ n, label }) => (
  <span className="inline-flex items-center gap-1.5">
    <span
      aria-hidden="true"
      className="flex size-4 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-secondary)] text-[9.5px] font-bold leading-none text-[var(--color-text-tertiary)]"
    >
      {n}
    </span>
    <span className="text-[11.5px] font-semibold text-[var(--color-text-tertiary)]">
      {label}
    </span>
  </span>
);
export const KeyQuickAddModal: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const [provider, setProvider] = useState<AnyProviderId>('gemini');
  // All builtin + user-added providers so any endpoint can be connected here.
  const providerIds = useAllProviderIds();
  // Subscribed (not read via getState) so the "key added" markers stay honest.
  const byokProviders = useByokStore((s) => s.providers);
  const [keyDraft, setKeyDraft] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<'idle' | 'valid' | 'invalid'>('idle');
  const [verifyError, setVerifyError] = useState('');
  const [copiedNotice, setCopiedNotice] = useState(false);

  const commitProviderKey = useByokStore((s) => s.commitProviderKey);
  const validateProviderKey = useByokStore((s) => s.validateProviderKey);

  const inputRef = useRef<HTMLInputElement>(null);

  // Instant offline hint when a key looks like it belongs to another
  // provider — catches the classic "pasted into the wrong field" mistake
  // before a network round-trip that can only end in a confusing 401.
  const prefixWarning = useMemo(() => {
    const def = getProviderDefOrFallback(provider);
    if (def.custom || !isByokProviderId(provider)) return '';
    const check = checkKeyPrefix(provider, keyDraft);
    return check.level === 'mismatch' ? check.message || '' : '';
  }, [provider, keyDraft]);

  const providerIdsRef = useRef(providerIds);
  providerIdsRef.current = providerIds;

  useEffect(() => {
    const open = (e: Event) => {
      const detail = (e as CustomEvent).detail as { provider?: AnyProviderId } | undefined;
      const knownIds = providerIdsRef.current;
      if (detail?.provider && knownIds.includes(detail.provider)) {
        setProvider(detail.provider);
      } else {
        // Default to the active provider so the most relevant choice is selected.
        const active = useByokStore.getState().activeProvider;
        if (knownIds.includes(active)) setProvider(active);
      }
      setKeyDraft('');
      setShowKey(false);
      setVerifyResult('idle');
      setVerifyError('');
      setVerifying(false);
      setCopiedNotice(false);
      setIsOpen(true);
    };
    window.addEventListener('aetheio-open-key-setup', open);
    return () => window.removeEventListener('aetheio-open-key-setup', open);
  }, []);

  // Focus the input shortly after open (and after provider switches).
  useEffect(() => {
    if (!isOpen) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 120);
    return () => window.clearTimeout(t);
  }, [isOpen, provider]);

  // Escape closes unless a verify is in flight.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !verifying) setIsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, verifying]);

  const switchProvider = useCallback(
    (pid: AnyProviderId) => {
      if (pid === provider) return;
      setProvider(pid);
      setKeyDraft('');
      setShowKey(false);
      setVerifyResult('idle');
      setVerifyError('');
    },
    [provider]
  );

  /** Auto-dismiss after a successful connect; cleared on unmount and on reopen. */
  const dismissTimerRef = useRef<number | null>(null);
  const dismissSoon = useCallback(() => {
    if (dismissTimerRef.current) window.clearTimeout(dismissTimerRef.current);
    dismissTimerRef.current = window.setTimeout(() => setIsOpen(false), 900);
  }, []);
  useEffect(() => () => {
    if (dismissTimerRef.current) window.clearTimeout(dismissTimerRef.current);
  }, []);

  const handleVerify = useCallback(async () => {
    const trimmed = keyDraft.trim();
    if (!trimmed || verifying) return;
    setVerifying(true);
    setVerifyResult('idle');
    setVerifyError('');
    try {
      // Validate the candidate first (no store write) so an invalid key never
      // lands in the encrypted vault.
      const ok = await validateProviderKey(provider, trimmed);
      if (!ok) {
        setVerifyResult('invalid');
        const st = useByokStore.getState().providers[provider];
        // A network failure is not a bad key — tell the user to retry instead
        // of implying they mistyped the key.
        setVerifyError(
          st?.keyErrorKind === 'network'
            ? COPY.networkError(getProviderLabel(provider))
            : st?.validationError || COPY.invalidFallback
        );
        return;
      }
      commitProviderKey(provider, trimmed, useByokStore.getState().providers[provider]?.keyInfo);
      useByokStore.getState().setActiveProvider(provider);
      setVerifyResult('valid');
      setCopiedNotice(true);
      // Let the success state register, then auto-dismiss.
      dismissSoon();
    } catch {
      setVerifyResult('invalid');
      setVerifyError(COPY.networkError(getProviderLabel(provider)));
    } finally {
      setVerifying(false);
    }
  }, [keyDraft, verifying, provider, validateProviderKey, commitProviderKey, dismissSoon]);

  /** Connect a no-auth custom provider without any key input. */
  const handleConnectNoAuth = useCallback(() => {
    if (verifying) return;
    commitProviderKey(provider, '');
    useByokStore.getState().setActiveProvider(provider);
    setVerifyResult('valid');
    setCopiedNotice(true);
    dismissSoon();
  }, [verifying, provider, commitProviderKey, dismissSoon]);

  const def = getProviderDefOrFallback(provider);
  const isNoAuth = def.authStyle === 'none';
  // A non-secure origin (plain http on a LAN, some in-app webviews) cannot
  // persist an encrypted key, so the usual privacy copy would be a promise the
  // app cannot keep. Say what actually happens instead.
  const canPersistKeys = isVaultEncryptionAvailable();

  const switchToManage = () => {
    setIsOpen(false);
    window.dispatchEvent(
      new CustomEvent('aetheio-navigate', {
        detail: { view: 'settings', settingsTab: 'byok', tab: 'byok' },
      })
    );
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label={COPY.title}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15, ease: 'easeOut' }}
          className="fixed inset-0 z-[640] flex items-center justify-center bg-black/50 p-3 backdrop-blur-[2px] sm:p-4"
          onClick={() => {
            if (!verifying) setIsOpen(false);
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 6 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            className="max-h-[calc(100dvh-1.5rem)] w-full max-w-[460px] overflow-y-auto custom-scrollbar rounded-2xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] p-4 shadow-2xl sm:p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)]">
                  <KeyRound size={16} strokeWidth={1.9} className="text-[var(--color-brand-primary)]" />
                </span>
                <div>
                  <h2 className="text-[15px] font-semibold leading-tight text-[var(--color-text-primary)]">
                    {COPY.title}
                  </h2>
                  <p className="mt-0.5 text-[11.5px] text-[var(--color-text-tertiary)]">{COPY.headerSub}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                aria-label="Close"
                className="shrink-0 rounded-lg p-1.5 text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
              >
                <X size={15} />
              </button>
            </div>

            <label
              htmlFor="key-quick-add-provider"
              className="mt-5 block cursor-pointer"
            >
              <StepChip n="1" label={COPY.step1} />
            </label>
            <div className="relative mt-2 flex items-center">
              <span className="pointer-events-none absolute left-3.5 flex items-center">
                <ProviderLogo def={def} className="size-4" />
              </span>
              <select
                id="key-quick-add-provider"
                aria-label={COPY.providerLabel}
                value={provider}
                onChange={(e) => switchProvider(e.target.value as AnyProviderId)}
                className={cn(FIELD, 'h-11 cursor-pointer appearance-none pl-10 pr-9 text-[13px] font-medium')}
              >
                {providerIds.map((pid) => {
                  const pdef = getProviderDefOrFallback(pid);
                  const hasKey = Boolean(byokProviders[pid]?.apiKey?.trim());
                  return (
                    <option key={pid} value={pid}>
                      {pdef.shortLabel}
                      {hasKey ? ` — ${COPY.keyAdded}` : ''}
                    </option>
                  );
                })}
              </select>
              <ChevronDown
                size={16}
                strokeWidth={2}
                aria-hidden="true"
                className="pointer-events-none absolute right-3.5 text-[var(--color-text-tertiary)]"
              />
            </div>

            {/* Key input, or the no-key notice for no-auth providers */}
            {isNoAuth ? (
              <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] px-3.5 py-3">
                <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-500" />
                <div className="min-w-0 flex-1">
                  <p className="text-[11.5px] leading-relaxed text-[var(--color-text-secondary)]">
                    {COPY.noAuthBody(def.label)}
                  </p>
                  <p className="mt-1 truncate font-mono text-[10.5px] text-[var(--color-text-tertiary)]">
                    {def.chatEndpoint}
                  </p>
                  {def.chatEndpoint.startsWith('https://') && (
                    <p className="mt-1.5 text-[11px] font-medium leading-relaxed text-amber-600 dark:text-amber-400">
                      {COPY.noAuthWarn}
                    </p>
                  )}
                  {isCustomProviderId(provider) && (
                    <button
                      type="button"
                      onClick={() => useByokStore.getState().updateCustomProvider(provider, { authStyle: 'bearer' })}
                      className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-[var(--color-brand-primary)] px-3 py-1.5 text-xs font-semibold text-[var(--color-bg-primary)] transition-all hover:opacity-90 active:scale-95 cursor-pointer"
                    >
                      <KeyRound size={12} />
                      {COPY.switchToBearer}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <>
                <div className="mt-5 flex items-center justify-between gap-3">
                  <label
                    htmlFor="key-quick-add-input"
                    className="block cursor-pointer"
                  >
                    <StepChip n="2" label={COPY.step2} />
                  </label>
                  {/* Right slot: where to get a key, or the endpoint a custom
                      provider actually talks to (it has no key dashboard). */}
                  {def.getKeyUrl ? (
                    <a
                      href={def.getKeyUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-semibold text-[var(--color-brand-primary)] hover:underline cursor-pointer"
                    >
                      {COPY.getKey.replace('{provider}', def.label)}
                      <ExternalLink size={11} strokeWidth={2.2} />
                    </a>
                  ) : (
                    <span
                      className="min-w-0 max-w-[58%] truncate font-mono text-[10.5px] text-[var(--color-text-tertiary)]"
                      title={def.chatEndpoint}
                    >
                      {def.chatEndpoint}
                    </span>
                  )}
                </div>
                <div className="relative mt-2">
                  <input
                    id="key-quick-add-input"
                    ref={inputRef}
                    type={showKey ? 'text' : 'password'}
                    aria-label={COPY.keyLabel.replace('{provider}', def.label)}
                    value={keyDraft}
                    onChange={(e) => {
                      setKeyDraft(e.target.value);
                      setVerifyResult('idle');
                      setVerifyError('');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleVerify();
                    }}
                    placeholder={def.keyPlaceholder}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    autoComplete="off"
                    className={cn(FIELD, 'h-11 px-3.5 pr-20 font-mono text-[12.5px]')}
                  />
                  <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
                    {keyDraft && (
                      <button
                        type="button"
                        onClick={() => {
                          setKeyDraft('');
                          inputRef.current?.focus();
                        }}
                        aria-label="Clear key"
                        className="rounded-lg p-1.5 text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                      >
                        <X size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowKey((s) => !s)}
                      aria-label={showKey ? 'Hide key' : 'Show key'}
                      title={showKey ? 'Hide key' : 'Show key'}
                      aria-pressed={showKey}
                      className="rounded-lg p-1.5 text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                    >
                      {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-[var(--color-text-tertiary)]">{COPY.sub}</p>
                {!canPersistKeys && (
                  <p
                    role="alert"
                    className="mt-1.5 flex items-start gap-1.5 text-[11px] font-medium leading-snug text-amber-600 dark:text-amber-400"
                  >
                    <TriangleAlert size={13} className="mt-0.5 shrink-0" />
                    This connection isn't secure (needs HTTPS), so the key can't be stored — it will be lost when you
                    reload.
                  </p>
                )}
                {prefixWarning && (
                  <p
                    role="alert"
                    className="mt-1.5 flex items-start gap-1.5 text-[11px] font-medium leading-snug text-amber-600 dark:text-amber-400"
                  >
                    <TriangleAlert size={13} className="mt-0.5 shrink-0" />
                    {prefixWarning}
                  </p>
                )}
              </>
            )}

            {/* Status — fixed height so the dialog never jumps mid-verify */}
            <div className="mt-2.5 flex min-h-[18px] items-center gap-1.5" aria-live="polite">
              {verifyResult === 'valid' && (
                <span className="flex items-center gap-1.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 size={14} />
                  {COPY.keyVerified}
                </span>
              )}
              {verifyResult === 'invalid' && (
                <span className="flex items-start gap-1.5 text-xs font-medium leading-snug text-red-500">
                  <X size={14} className="mt-0.5 shrink-0" />
                  <span>{verifyError || COPY.invalidFallback}</span>
                </span>
              )}
            </div>

            {/* Where you are in the flow — 1 choose · 2 paste · 3 connect.
                A check fills in as each stage completes, so the dialog always
                answers "what do I do next?" at a glance. */}
            <div className="mt-1 flex items-center justify-center gap-2" aria-hidden="true">
              {[
                { n: '1', label: COPY.step1, done: true },
                { n: '2', label: COPY.step2, done: isNoAuth || keyDraft.trim().length > 0 },
                { n: '3', label: COPY.step3, done: verifyResult === 'valid' },
              ].map((s, i) => (
                <React.Fragment key={s.n}>
                  {i > 0 && <span className="h-px w-4 bg-[var(--color-border-subtle)]" />}
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none transition-colors',
                      s.done
                        ? 'bg-emerald-500/[0.12] text-emerald-600 dark:text-emerald-400'
                        : 'text-[var(--color-text-tertiary)]'
                    )}
                  >
                    {s.done ? <Check size={10} strokeWidth={3} /> : <span className="font-bold">{s.n}</span>}
                    {s.label}
                  </span>
                </React.Fragment>
              ))}
            </div>

            <button
              type="button"
              onClick={isNoAuth ? handleConnectNoAuth : handleVerify}
              disabled={(!isNoAuth && !keyDraft.trim()) || verifying}
              className={cn(
                'mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-xl px-4 text-[13px] font-semibold transition-all active:scale-[0.98]',
                (!isNoAuth && !keyDraft.trim()) || verifying
                  ? 'bg-[var(--color-bg-secondary)] text-[var(--color-text-tertiary)] cursor-not-allowed'
                  : 'bg-[var(--color-text-primary)] text-[var(--color-bg-primary)] hover:opacity-85 cursor-pointer'
              )}
            >
              {verifying ? (
                <>
                  <Loader2 size={14} className="animate-spin" />
                  {COPY.verifying}
                </>
              ) : verifyResult === 'valid' ? (
                <>
                  <CheckCircle2 size={14} />
                  {COPY.keyVerified}
                </>
              ) : (
                <>
                  <Zap size={14} strokeWidth={2.2} />
                  {isNoAuth ? COPY.connect : COPY.verify}
                </>
              )}
            </button>

            {copiedNotice && (
              <button
                type="button"
                onClick={switchToManage}
                className="mt-2.5 w-full text-center text-[11px] text-[var(--color-text-tertiary)] underline-offset-2 transition-colors hover:text-[var(--color-text-secondary)] hover:underline cursor-pointer"
              >
                {COPY.alreadyAdded}
              </button>
            )}

        <p className="mt-3 flex items-center gap-1.5 border-t border-[var(--color-border-subtle)] pt-3 text-[10.5px] text-[var(--color-text-tertiary)]">
          <ShieldCheck size={12} className="shrink-0 text-emerald-500" />
          {canPersistKeys ? COPY.privacy : COPY.privacyUnsafe}
        </p>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
