import React, { useEffect, useState } from 'react';
import {
  Check, CheckCircle2, ExternalLink, Eye, EyeOff, Loader2, TriangleAlert,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { SEARCH_ENGINE_IDS, SEARCH_ENGINES, type SearchEngineId } from '../../config/searchProviders';
import { useSearchStore } from '../../store/useSearchStore';
import { useImageSearchStore } from '../../store/useImageSearchStore';
import { undecryptableApiKeyCount } from '../../store/byokVault';
import {
  SettingsPanel, SettingsSection, SettingsSelect, byokAction, byokBtnPrimary, stField,
} from './settings/SettingsShared';

const MAX_RESULT_OPTIONS = [3, 5, 8, 10].map((n) => ({
  value: String(n),
  label: String(n),
}));

export const WebSearchSettings: React.FC = () => {
  const engine = useSearchStore((s) => s.engine);
  const maxResults = useSearchStore((s) => s.maxResults);
  const engines = useSearchStore((s) => s.engines);
  const setEngine = useSearchStore((s) => s.setEngine);
  const setMaxResults = useSearchStore((s) => s.setMaxResults);
  const setApiKey = useSearchStore((s) => s.setApiKey);
  const clearApiKey = useSearchStore((s) => s.clearApiKey);
  const validateKey = useSearchStore((s) => s.validateKey);

  // Unsaved text is kept per engine, so switching engines to check another key
  // does not discard a half-typed one.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [showKey, setShowKey] = useState(false);
  const [undecryptableSearchKeys] = useState(
    () =>
      undecryptableApiKeyCount('aetheio-search-store') +
      undecryptableApiKeyCount('aetheio-image-search-store')
  );

  const activeDef = engine ? SEARCH_ENGINES[engine] : null;
  const activeState = engine ? engines[engine] : null;
  const status = activeState?.validationStatus ?? 'idle';
  const savedKey = activeState?.apiKey ?? '';
  const draft = engine ? drafts[engine] ?? savedKey : '';
  const setDraft = (value: string) =>
    setDrafts((prev) => (engine ? { ...prev, [engine]: value } : prev));
  const isDirty = draft.trim() !== savedKey.trim();

  useEffect(() => {
    setShowKey(false);
  }, [engine]);

  // Whether search can actually fire right now is a per-chat decision made
  // from the chat's + menu, so Settings only shows a neutral "connected" hint
  // instead of claiming on/off for every conversation.
  const ready = Boolean(engine) && Boolean(savedKey.trim());

  const handleVerify = async (id: SearchEngineId) => {
    const key = draft.trim();
    if (!key) return;
    if (isDirty) {
      setApiKey(id, key);
      // The draft and the stored key now match; let the field track storage.
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
    await validateKey(id);
  };

  return (
    <div className="mt-7">
      {undecryptableSearchKeys > 0 && (
        <div
          role="alert"
          className="mb-6 flex items-start gap-2 rounded-xl border border-[var(--st-warn-line)] bg-[var(--st-warn-bg)] px-3.5 py-3 text-[12.5px] leading-[1.55] text-[var(--st-warn-ink)]"
        >
          <TriangleAlert size={14} className="mt-px shrink-0" />
          <p>
            <span className="font-medium">
              {undecryptableSearchKeys === 1
                ? 'A saved search key could not be decrypted.'
                : `${undecryptableSearchKeys} saved search keys could not be decrypted.`}
            </span>{' '}
            The encryption key for this device is missing. The affected keys were left untouched — re-enter
            them to use them again.
          </p>
        </div>
      )}
      <SettingsSection
        title="Web search"
        description="A search engine the assistant can call mid-answer."
        meta={
          <p className={cn('text-[12.5px]', ready ? 'text-[var(--st-pos)]' : 'text-[var(--st-muted)]')}>
            {ready ? `${SEARCH_ENGINES[engine as SearchEngineId].label} connected` : 'Not set up'}
          </p>
        }
      >
        <SettingsPanel flush>
          <div role="radiogroup" aria-label="Search engine">
            {SEARCH_ENGINE_IDS.map((id) => {
              const def = SEARCH_ENGINES[id];
              const selected = engine === id;
              const keyed = Boolean(engines[id]?.apiKey?.trim());
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  title={def.blurb}
                  onClick={() => setEngine(id)}
                  className={cn(
                    'flex w-full items-center gap-3 border-t border-[var(--st-rule)] px-5 py-3 text-left cursor-pointer first:border-t-0',
                    selected ? 'bg-[var(--st-sunken)]' : 'hover:bg-[var(--st-sunken)]'
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'h-[7px] w-[7px] shrink-0',
                      selected ? 'bg-[var(--st-ink)]' : 'border border-[var(--st-line)]'
                    )}
                  />
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate text-[13.5px]',
                      selected ? 'font-medium text-[var(--st-ink)]' : 'text-[var(--st-muted)]'
                    )}
                  >
                    {def.label}
                  </span>
                  {def.recommended && (
                    <span className="shrink-0 rounded-full border border-[var(--st-line)] bg-[var(--st-sunken)] px-1.5 py-0.5 text-[9px] font-semibold text-[var(--st-muted)]">
                      Recommended
                    </span>
                  )}
                  {keyed && <span className="shrink-0 text-[12px] text-[var(--st-muted)]">Configured</span>}
                </button>
              );
            })}
          </div>

          {activeDef && (
            <>
              <div className="border-t border-[var(--st-rule)] px-5 py-3.5">
                <div className="mb-2 flex items-center justify-between gap-3">
                  <label htmlFor="web-search-key" className="text-[13px] font-medium leading-none text-[var(--st-ink)]">
                    {activeDef.label} API key
                  </label>
                  <a
                    href={activeDef.keyUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 text-[12px] text-[var(--st-ink)] underline decoration-[var(--st-line)] underline-offset-2 hover:decoration-[var(--st-ink)]"
                  >
                    Get a key
                    <ExternalLink size={11} />
                  </a>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <div className="relative flex-1">
                    <input
                      id="web-search-key"
                      type={showKey ? 'text' : 'password'}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleVerify(activeDef.id);
                      }}
                      placeholder={activeDef.keyPlaceholder}
                      autoComplete="off"
                      spellCheck={false}
                      className={cn(stField, 'h-9 pr-10 font-mono text-[12.5px]')}
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey((v) => !v)}
                      className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center text-[var(--st-muted)] hover:text-[var(--st-ink)] cursor-pointer"
                      title={showKey ? 'Hide key' : 'Show key'}
                      aria-label={showKey ? 'Hide API key' : 'Show API key'}
                    >
                      {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleVerify(activeDef.id)}
                      disabled={!draft.trim() || status === 'validating'}
                      className={byokBtnPrimary}
                    >
                      {status === 'validating' ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                      <span>{isDirty || !savedKey ? 'Save & verify' : 'Verify'}</span>
                    </button>
                    {savedKey && (
                      <button
                        type="button"
                        onClick={() => {
                          clearApiKey(activeDef.id);
                          setDraft('');
                        }}
                        className={byokAction}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>

                {status !== 'idle' && (
                  <div className="mt-2 flex items-center gap-1.5 text-[12px]">
                    {status === 'validating' ? (
                      <>
                        <Loader2 size={12} className="shrink-0 animate-spin text-[var(--st-muted)]" />
                        <span className="text-[var(--st-muted)]">Verifying…</span>
                      </>
                    ) : status === 'valid' ? (
                      <>
                        <CheckCircle2 size={12} className="shrink-0 text-[var(--st-pos)]" />
                        <span className="text-[var(--st-pos)]">Valid key</span>
                      </>
                    ) : status === 'invalid' ? (
                      <>
                        <TriangleAlert size={12} className="shrink-0 text-[var(--st-neg)]" />
                        <span className="truncate text-[var(--st-neg)]">
                          {activeState?.validationError || 'Invalid API key'}
                        </span>
                      </>
                    ) : null}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-3 border-t border-[var(--st-rule)] px-5 py-3.5">
                <label htmlFor="web-search-max-results" className="text-[13px] text-[var(--st-ink)]">
                  Results per search
                </label>
                <SettingsSelect
                  id="web-search-max-results"
                  value={String(maxResults)}
                  onChange={(next) => setMaxResults(Number(next))}
                  options={MAX_RESULT_OPTIONS}
                  ariaLabel="Results per search"
                  className="st-num w-[88px]"
                />
              </div>
            </>
          )}
        </SettingsPanel>
      </SettingsSection>

      <ImageSearchSettingsSection />
    </div>
  );
};

const ImageSearchSettingsSection: React.FC = () => {
  const pixabay = useImageSearchStore((s) => s.providers.pixabay);
  const setApiKey = useImageSearchStore((s) => s.setApiKey);
  const clearApiKey = useImageSearchStore((s) => s.clearApiKey);
  const validateKey = useImageSearchStore((s) => s.validateKey);

  const [draft, setDraft] = useState('');
  const [showKey, setShowKey] = useState(false);

  const savedKey = pixabay?.apiKey ?? '';
  const status = pixabay?.validationStatus ?? 'idle';

  useEffect(() => {
    setDraft(savedKey);
    setShowKey(false);
  }, [savedKey]);

  const ready = Boolean(savedKey.trim());
  const isDirty = draft.trim() !== savedKey.trim();

  const handleVerify = async () => {
    const key = draft.trim();
    if (!key) return;
    if (isDirty) setApiKey('pixabay', key);
    await validateKey('pixabay');
  };

  return (
    <SettingsSection
      title="Image search"
      description="Wikimedia Commons is always on — no key needed. A free Pixabay key (100 requests/min, no credit card) adds a second, stock-style photo library."
      meta={
        <p className={cn('text-[12.5px]', ready ? 'text-[var(--st-pos)]' : 'text-[var(--st-muted)]')}>
          {ready ? 'Pixabay connected' : 'Commons only'}
        </p>
      }
    >
      <SettingsPanel flush>
        <div className="px-5 py-3.5">
          <div className="mb-2 flex items-center justify-between gap-3">
            <label htmlFor="pixabay-key" className="text-[13px] font-medium leading-none text-[var(--st-ink)]">
              Pixabay API key
            </label>
            <a
              href="https://pixabay.com/api/docs/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-1 text-[12px] text-[var(--st-ink)] underline decoration-[var(--st-line)] underline-offset-2 hover:decoration-[var(--st-ink)]"
            >
              Get a key
              <ExternalLink size={11} />
            </a>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <input
                id="pixabay-key"
                type={showKey ? 'text' : 'password'}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleVerify();
                }}
                placeholder="Pixabay key"
                autoComplete="off"
                spellCheck={false}
                className={cn(stField, 'h-9 pr-10 font-mono text-[12.5px]')}
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center text-[var(--st-muted)] hover:text-[var(--st-ink)] cursor-pointer"
                title={showKey ? 'Hide key' : 'Show key'}
                aria-label={showKey ? 'Hide Pixabay API key' : 'Show Pixabay API key'}
              >
                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleVerify()}
                disabled={!draft.trim() || status === 'validating'}
                className={byokBtnPrimary}
              >
                {status === 'validating' ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                <span>{isDirty || !savedKey ? 'Save & verify' : 'Verify'}</span>
              </button>
              {savedKey && (
                <button
                  type="button"
                  onClick={() => {
                    clearApiKey('pixabay');
                    setDraft('');
                  }}
                  className={byokAction}
                >
                  Remove
                </button>
              )}
            </div>
          </div>

          {status !== 'idle' && (
            <div className="mt-2 flex items-center gap-1.5 text-[12px]">
              {status === 'validating' ? (
                <>
                  <Loader2 size={12} className="shrink-0 animate-spin text-[var(--st-muted)]" />
                  <span className="text-[var(--st-muted)]">Verifying…</span>
                </>
              ) : status === 'valid' ? (
                <>
                  <CheckCircle2 size={12} className="shrink-0 text-[var(--st-pos)]" />
                  <span className="text-[var(--st-pos)]">Valid key</span>
                </>
              ) : status === 'invalid' ? (
                <>
                  <TriangleAlert size={12} className="shrink-0 text-[var(--st-neg)]" />
                  <span className="truncate text-[var(--st-neg)]">{pixabay?.validationError || 'Invalid API key'}</span>
                </>
              ) : null}
            </div>
          )}
        </div>
      </SettingsPanel>
    </SettingsSection>
  );
};
