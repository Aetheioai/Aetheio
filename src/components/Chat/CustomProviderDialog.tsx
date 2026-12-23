import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Globe, KeyRound, Loader2, Pencil, Trash2, Search, CheckCircle2, Server } from 'lucide-react';
import { cn } from '../../lib/utils';
import { MAX_CUSTOM_PROVIDERS, useByokStore } from '../../store/useByokStore';
import {
  buildCustomProviderDef,
  classifyKeyError,
  isValidCustomBaseUrl,
  normalizeCustomBaseUrl,
  type ByokSchema,
  type ByokValidationResult,
  type CustomProviderRecord,
} from '../../config/byokProviders';
import {
  CUSTOM_PROVIDER_TEMPLATES,
  detectProviderFromUrl,
  type DetectedProvider,
  type CustomProviderTemplate,
} from '../../config/customProviderTemplates';
import { useToast } from '../ui/Toast';
import { ProviderLogo } from './ProviderLogo';
import { getCustomProviderLogo, getTemplateLogo } from '../../config/providerLogos';

interface CustomProviderDialogProps {
  open: boolean;
  /** Pass a record to edit an existing custom provider; omit to add. */
  editing?: CustomProviderRecord | null;
  onClose: () => void;
  /** Called with the new provider id after a successful add. */
  onAdded?: (id: string) => void;
  /** Called with the provider id after a successful deletion. */
  onDeleted?: (id: string) => void;
}

/**
 * CustomProviderDialog — add or edit a user-defined BYOK provider.
 *
 * Deliberately simple: pick a known provider from a searchable list, or
 * paste any base URL and let detection infer name/schema/auth. The only
 * other field the user ever sees is the API key (when the endpoint needs
 * one). Advanced details (schema, auth style) remain editable for power
 * users via Settings → provider row.
 */
export const CustomProviderDialog: React.FC<CustomProviderDialogProps> = ({
  open,
  editing,
  onClose,
  onAdded,
  onDeleted,
}) => {
  const addCustomProvider = useByokStore((s) => s.addCustomProvider);
  const updateCustomProvider = useByokStore((s) => s.updateCustomProvider);
  const removeCustomProvider = useByokStore((s) => s.removeCustomProvider);
  const { showToast } = useToast();

  // '' = show the picker; otherwise the chosen template id.
  const [templateId, setTemplateId] = useState('');
  /**
   * The template the user actually picked, kept as an object rather than
   * re-derived from templateId. A pasted URL can resolve to a provider that has
   * no entry in CUSTOM_PROVIDER_TEMPLATES (OpenRouter, OpenAI, an Anthropic
   * proxy…), so looking the id back up silently dropped its key dashboard,
   * hint and placeholder.
   */
  const [chosenTemplate, setChosenTemplate] = useState<CustomProviderTemplate | null>(null);
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [schema, setSchema] = useState<ByokSchema>('openai');
  const [authStyle, setAuthStyle] = useState<'bearer' | 'anthropic' | 'none'>('bearer');
  const [apiKey, setApiKey] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');

  // A provider picked out of the "Your providers" list is edited in place, so
  // the dialog always has one record it is acting on, however it was opened.
  const [pickedProvider, setPickedProvider] = useState<CustomProviderRecord | null>(null);
  const target = editing ?? pickedProvider;
  const isEditing = Boolean(target);
  const customProviders = useByokStore((s) => s.customProviders);

  /** The user's own providers, filtered by the same query as the templates. */
  const matchingProviders = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return customProviders;
    return customProviders.filter(
      (p) => p.name.toLowerCase().includes(q) || p.baseUrl.toLowerCase().includes(q)
    );
  }, [customProviders, query]);

  /**
   * Picker order: the generic "Custom" entry leads the templates. It is the
   * escape hatch that fits any endpoint, but it used to sit last in the list —
   * below the fold, behind six curated providers. The catalog itself keeps its
   * curated order so the shipped set stays stable and auditable.
   */
  const orderedTemplates = useMemo(() => {
    const generic = CUSTOM_PROVIDER_TEMPLATES.filter((t) => t.id === 'custom');
    const curated = CUSTOM_PROVIDER_TEMPLATES.filter((t) => t.id !== 'custom');
    return [...generic, ...curated];
  }, []);

  // (Re)seed the form whenever the dialog opens.
  useEffect(() => {
    if (!open) return;
    setError('');
    setVerifying(false);
    setPickedProvider(null);
    if (editing) {
      setTemplateId('');
      setChosenTemplate(null);
      setQuery('');
      setName(editing.name);
      setBaseUrl(editing.baseUrl);
      setSchema(editing.schema);
      setAuthStyle(editing.authStyle);
      setApiKey('');
    } else {
      setTemplateId('');
      setChosenTemplate(null);
      setQuery('');
      setName('');
      setBaseUrl('');
      setSchema('openai');
      setAuthStyle('bearer');
      setApiKey('');
    }
  }, [open, editing]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Smart detection while the user types a URL in the picker step.
  const detected: DetectedProvider | null = useMemo(() => {
    if (isEditing || templateId) return null;
    const trimmed = baseUrl.trim();
    if (!trimmed || !isValidCustomBaseUrl(trimmed)) return null;
    return detectProviderFromUrl(trimmed);
  }, [baseUrl, isEditing, templateId]);

  const chooseTemplate = (t: CustomProviderTemplate) => {
    setTemplateId(t.id);
    setChosenTemplate(t);
    setName(t.name);
    setBaseUrl(t.baseUrl);
    setSchema(t.schema);
    setAuthStyle(t.authStyle);
    setError('');
  };

  /** Jump straight into reviewing one of the user's existing providers. */
  const chooseExistingProvider = (record: CustomProviderRecord) => {
    setPickedProvider(record);
    setTemplateId('');
    setChosenTemplate(null);
    setQuery('');
    setName(record.name);
    setBaseUrl(record.baseUrl);
    setSchema(record.schema);
    setAuthStyle(record.authStyle);
    setApiKey('');
    setError('');
  };

  /** Return to the picker, dropping whatever was picked there. */
  const backToPicker = () => {
    setPickedProvider(null);
    setTemplateId('');
    setChosenTemplate(null);
    setQuery('');
    setError('');
  };

  // A pasted URL in picker step with a confident match auto-advances the
  // user to the (optional) key step with everything prefilled.
  const canSave = name.trim().length > 0 && isValidCustomBaseUrl(baseUrl);

  const handleSave = async () => {
    if (!canSave || verifying) return;
    setError('');
    setVerifying(true);
    try {
      const trimmedName = name.trim();
      const nextBaseUrl = normalizeCustomBaseUrl(baseUrl);
      const nextKey = apiKey.trim();
      const storedKey = target
        ? (useByokStore.getState().providers[target.id]?.apiKey ?? '').trim()
        : '';
      const effectiveKey = nextKey || storedKey;
      // A name-only edit needs no network. Anything that changes where or how
      // requests are sent — or supplies a new key — must prove it works first.
      const connectionChanged =
        !target ||
        target.baseUrl !== nextBaseUrl ||
        target.schema !== schema ||
        target.authStyle !== authStyle;
      const shouldProbe = connectionChanged || Boolean(nextKey);
      const canProbe = authStyle === 'none' || Boolean(effectiveKey);

      let probe: ByokValidationResult | null = null;
      let probeUnreachable = false;
      if (shouldProbe && canProbe) {
        const previewRecord: CustomProviderRecord = {
          id: (target?.id ?? 'custom:preview') as CustomProviderRecord['id'],
          name: trimmedName,
          baseUrl: nextBaseUrl,
          schema,
          authStyle,
          getKeyUrl: chosenTemplate?.getKeyUrl || target?.getKeyUrl || '',
          createdAt: target?.createdAt ?? Date.now(),
        };
        probe = await buildCustomProviderDef(previewRecord).validate(effectiveKey);
        if (!probe.ok) {
          // A wrong key or URL is a hard stop. A network failure is not: the
          // user may be configuring a local runtime that is not running yet,
          // so the provider is saved but explicitly marked unreachable.
          if (classifyKeyError(probe.error, probe.status).kind !== 'network') {
            setError(probe.error || 'Could not connect to this endpoint — check the URL and key.');
            return;
          }
          probeUnreachable = true;
        }
      }

      if (target) {
        const ok = updateCustomProvider(target.id, {
          name: trimmedName,
          baseUrl: nextBaseUrl,
          schema,
          authStyle,
        });
        if (!ok) {
          setError('Could not save changes — check the values.');
          return;
        }
        // A key typed here used to be silently dropped when editing; save it
        // instead, so "remove and re-add" is never needed to rotate a key.
        if (nextKey) {
          useByokStore.getState().setProviderApiKey(target.id, nextKey);
        }
        if (probe) {
          useByokStore.getState().setProviderValidation(target.id, probe);
        }
        if (probe?.ok) {
          void useByokStore.getState().refreshProviderCatalog(target.id, nextKey || undefined).catch(() => {});
        }
        showToast(
          probeUnreachable
            ? `${trimmedName} saved — endpoint not reachable right now`
            : `${trimmedName} updated`,
          probeUnreachable ? 'warning' : 'success'
        );
        onClose();
        return;
      }

      // addCustomProvider returns null for two different reasons — a rejected name or
      // URL, and the provider cap — so the cap is checked first to say which.
      if (customProviders.length >= MAX_CUSTOM_PROVIDERS) {
        setError(`You can connect up to ${MAX_CUSTOM_PROVIDERS} custom providers. Remove one to add another.`);
        return;
      }
      const id = addCustomProvider({
        name: trimmedName,
        baseUrl: nextBaseUrl,
        schema,
        authStyle,
        getKeyUrl: chosenTemplate?.getKeyUrl || '',
      });
      if (!id) {
        setError('Could not add the provider — check the name and the endpoint URL.');
        return;
      }

      if (nextKey) {
        useByokStore.getState().setProviderApiKey(id, nextKey);
      }
      if (probe) {
        useByokStore.getState().setProviderValidation(id, probe);
      }
      if (probe?.ok) {
        void useByokStore.getState().refreshProviderCatalog(id, nextKey || undefined).catch(() => {});
      }
      showToast(
        probeUnreachable
          ? `${trimmedName} saved — endpoint not reachable right now`
          : probe?.ok
            ? `${trimmedName} connected — fetching models…`
            : `${trimmedName} added — add an API key to start chatting`,
        probeUnreachable ? 'warning' : 'success'
      );
      onAdded?.(id);
      onClose();
    } finally {
      setVerifying(false);
    }
  };

  const handleDelete = () => {
    if (!target) return;
    const providerId = target.id;
    const providerName = target.name;
    removeCustomProvider(providerId);
    showToast(`${providerName} provider removed`, 'info');
    onDeleted?.(providerId);
    onClose();
  };

  if (!open) return null;

  const pickerStep = !isEditing && !templateId && (
    <div className="stagger space-y-3">
      <div className="relative">
        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-tertiary)]" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search providers or paste an endpoint URL…"
          autoFocus
          className="w-full pl-9 pr-3 py-2.5 text-[13px] bg-[var(--color-bg-secondary)] rounded-xl text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-border-strong)]"
        />
      </div>

      {detected && (
        <button
          type="button"
          onClick={() => chooseTemplate({
            id: detected.templateId || 'custom',
            label: detected.name || 'Custom endpoint',
            name: detected.name || 'Custom endpoint',
            baseUrl: baseUrl.trim(),
            schema: detected.schema,
            authStyle: detected.authStyle,
            keyPlaceholder: detected.keyPlaceholder,
            getKeyUrl: detected.getKeyUrl,
            hint: detected.hint,
            description: detected.hint,
          })}
          className="w-full text-left px-3.5 py-3 rounded-xl border border-[var(--color-brand-primary)]/40 bg-[var(--color-brand-primary)]/[0.06] hover:bg-[var(--color-brand-primary)]/[0.1] transition-colors cursor-pointer"
        >
          <div className="flex items-center gap-2">
            <Globe size={14} className="text-[var(--color-brand-primary)] shrink-0" />
            <span className="text-[13px] font-semibold text-[var(--color-text-primary)] truncate">
              {detected.name || 'Use this endpoint'}
            </span>
            <span className="ml-auto text-[10px] font-bold text-[var(--color-brand-primary)] shrink-0">
              Detected
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[var(--color-text-tertiary)] font-mono truncate">
            {normalizeCustomBaseUrl(baseUrl)}
          </div>
          {detected.hint && (
            <div className="mt-1 text-[11px] text-[var(--color-text-tertiary)]">{detected.hint}</div>
          )}
        </button>
      )}

      {/* One scroll container: the providers the user already added come first,
          so the list opens on their own endpoints instead of templates. */}
      <div className="max-h-64 overflow-y-auto custom-scrollbar -mx-1 px-1 space-y-0.5">
        {matchingProviders.length > 0 && (
          <>
            <div className="px-3 pb-1 pt-2 text-[10px] font-semibold text-[var(--color-text-tertiary)]">
              Your providers
            </div>
            {matchingProviders.map((p) => {
              const pLogo = getCustomProviderLogo(p);
              return (
              <button
                key={p.id}
                type="button"
                onClick={() => chooseExistingProvider(p)}
                className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-[var(--color-bg-hover)] transition-colors cursor-pointer flex items-center gap-2.5"
              >
                {pLogo ? (
                  <ProviderLogo def={pLogo} className="w-6 h-6 shrink-0" />
                ) : (
                  <span className="w-6 h-6 rounded-md bg-[var(--color-brand-primary)]/10 border border-[var(--color-brand-primary)]/20 flex items-center justify-center text-[11px] font-bold text-[var(--color-brand-primary)] shrink-0">
                    {p.name.charAt(0).toUpperCase()}
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium text-[var(--color-text-primary)] truncate">
                    {p.name}
                  </span>
                  <span className="block text-[11px] font-mono text-[var(--color-text-tertiary)] truncate">
                    {p.baseUrl}
                  </span>
                </span>
                <Pencil size={12} className="shrink-0 text-[var(--color-text-tertiary)]" />
              </button>
              );
            })}
            <div className="px-3 pb-1 pt-3 text-[10px] font-semibold text-[var(--color-text-tertiary)]">
              Add a provider
            </div>
          </>
        )}

        {orderedTemplates.filter((t) => {
          if (!query.trim()) return true;
          // Hide the generic Custom chip once a URL is being typed.
          if (t.id === 'custom' && detected) return false;
          const q = query.toLowerCase();
          return t.label.toLowerCase().includes(q) || t.description.toLowerCase().includes(q);
        }).map((t) => {
          const tLogo = getTemplateLogo(t.id);
          return (
          <button
            key={t.id}
            type="button"
            onClick={() => chooseTemplate(t)}
            className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-[var(--color-bg-hover)] transition-colors cursor-pointer flex items-center gap-2.5"
          >
            {tLogo ? (
              <ProviderLogo def={tLogo} className="w-6 h-6 shrink-0" />
            ) : (
              <span className="w-6 h-6 rounded-md bg-[var(--color-bg-secondary)] border border-[var(--color-border-subtle)] flex items-center justify-center text-[11px] font-bold text-[var(--color-text-secondary)] shrink-0">
                {t.label.charAt(0)}
              </span>
            )}
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-[var(--color-text-primary)] truncate">{t.label}</span>
              <span className="block text-[11px] text-[var(--color-text-tertiary)] truncate">{t.description}</span>
            </span>
          </button>
          );
        })}
      </div>
    </div>
  );

  const detailStep = (isEditing || Boolean(templateId)) && (
    <div className="space-y-4">
      <label className="block">
        <span className="block text-[11px] font-semibold text-[var(--color-text-tertiary)] mb-1.5">
          Name
        </span>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. My Company Proxy"
          className="w-full px-3 py-2 text-[12.5px] bg-[var(--color-bg-secondary)] rounded-lg text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-border-strong)]"
        />
      </label>

      <label className="block">
        <span className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--color-text-tertiary)] mb-1.5">
          <Globe size={11} /> Base URL
        </span>
        <input
          type="text"
          value={baseUrl}
          onChange={(e) => {
            const val = e.target.value;
            setBaseUrl(val);
            // Keep detection in sync when the user edits a prefilled URL.
            const d = isValidCustomBaseUrl(val) ? detectProviderFromUrl(val) : null;
            if (d && d.templateId && d.templateId !== 'custom' && d.templateId !== templateId) {
              // Adopt schema/auth from the new URL but keep the user's name.
              setSchema(d.schema);
              setAuthStyle(d.authStyle);
            } else if (val.trim().startsWith('http://') && /localhost|127\.0\.0\.1/.test(val)) {
              setAuthStyle('none');
            } else if (val.trim().startsWith('https://') && authStyle === 'none') {
              setAuthStyle('bearer');
            }
          }}
          placeholder="e.g. https://api.example.com/v1"
          className="w-full px-3 py-2 text-[12.5px] font-mono bg-[var(--color-bg-secondary)] rounded-lg text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] placeholder:font-sans focus:outline-none focus:ring-1 focus:ring-[var(--color-border-strong)]"
        />
        {(chosenTemplate?.hint) && (
          <span className="block mt-1.5 text-[11px] leading-relaxed text-[var(--color-text-tertiary)]">
            {chosenTemplate?.hint}
          </span>
        )}
      </label>

      {authStyle !== 'none' && (
        <label className="block">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--color-text-tertiary)] mb-1.5">
            <KeyRound size={11} /> API key (optional)
          </span>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && canSave && !verifying) void handleSave();
            }}
            placeholder={chosenTemplate?.keyPlaceholder || 'sk-...'}
            autoComplete="off"
            spellCheck={false}
            className="w-full px-3 py-2 text-[12.5px] font-mono bg-[var(--color-bg-secondary)] rounded-lg text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] placeholder:font-sans focus:outline-none focus:ring-1 focus:ring-[var(--color-border-strong)]"
          />
          <span className="mt-1.5 text-[11px] text-[var(--color-text-tertiary)] flex items-center gap-1.5">
            {chosenTemplate?.getKeyUrl ? (
              <a
                href={chosenTemplate?.getKeyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--color-brand-primary)] font-semibold hover:underline"
              >
                Get a key ↗
              </a>
            ) : null}
            {target
              ? 'Leave blank to keep the saved key.'
              : 'Stored encrypted on this device. You can add it later in Settings.'}
          </span>
        </label>
      )}

      {error && (
        <p className="text-[11.5px] leading-relaxed text-red-500" role="alert">
          {error}
        </p>
      )}
    </div>
  );

  const body = (
    <div className="fixed inset-0 z-[700] flex items-end sm:items-center justify-center" role="dialog" aria-modal="true" aria-label={isEditing ? 'Edit custom provider' : 'Connect provider'}>
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 w-full h-full bg-black/40 cursor-default anim-fade-in"
      />
      <div
        className={cn(
          'relative w-full sm:max-w-md max-h-[92dvh] overflow-y-auto custom-scrollbar anim-pop',
          'rounded-t-3xl sm:rounded-2xl bg-[var(--color-bg-primary)]',
          'ring-1 ring-black/10 dark:ring-white/10 shadow-2xl',
          'p-4 sm:p-5 space-y-4'
        )}
      >
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-[14px] font-semibold text-[var(--color-text-primary)]">
            {isEditing ? <Pencil size={14} /> : <Server size={14} />}
            {isEditing ? 'Edit provider' : 'Connect provider'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-full text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] active:scale-90 transition-all cursor-pointer"
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        {pickerStep}
        {detailStep}

        {(isEditing || templateId) && (
          <div className="flex items-center justify-between pt-1 gap-2">
            <div className="flex items-center gap-1">
              {/* Back is only offered when the picker was reachable in this
                  session; opening straight into an edit has nowhere to go. */}
              {!editing && (
                <button
                  type="button"
                  onClick={backToPicker}
                  className="px-3 py-2 text-xs font-medium rounded-lg text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                >
                  Back
                </button>
              )}
              {isEditing && (
                <button
                  type="button"
                  onClick={handleDelete}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg text-red-500 hover:text-red-600 hover:bg-red-500/10 active:scale-95 cursor-pointer transition-colors"
                >
                  <Trash2 size={13} />
                  <span>Remove provider</span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3 py-2 text-xs font-medium rounded-lg text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!canSave || verifying}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-[var(--color-text-primary)] text-[var(--color-bg-primary)] disabled:opacity-40 hover:opacity-85 active:scale-[0.98] cursor-pointer transition-all"
              >
                {verifying ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                {isEditing ? 'Save changes' : 'Connect'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return createPortal(body, document.body);
};
