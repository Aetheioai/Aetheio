import React, { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { cn } from '../../lib/utils';
import {
  COMPACTION_TRIGGER_RATIO,
  CONTEXT_LIMITS,
  CONTEXT_WINDOW_PRESETS,
  resolveConfiguredContextWindow,
  useContextStore,
  type ContextWindowPreset,
} from '../../store/useContextStore';
import {
  SettingsPanel,
  SettingsRow,
  SettingsSection,
  SettingsViewTitle,
  stAction,
  stField,
} from './settings/SettingsShared';

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

const PRESET_LABELS: Record<(typeof CONTEXT_WINDOW_PRESETS)[number], string> = {
  128_000: '128k',
  272_000: '272k',
  512_000: '512k',
  1_000_000: '1M',
};

function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: Array<{ id: T; label: string; hint?: string }>;
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div
      className="flex w-full max-w-full flex-wrap rounded-full border border-[var(--st-line)] bg-[var(--st-surface)] p-0.5 sm:w-fit"
      role="radiogroup"
    >
      {options.map((o) => {
        const isSelected = value === o.id;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={isSelected}
            title={o.hint}
            onClick={() => onChange(o.id)}
            className={cn(
              'h-8 flex-1 whitespace-nowrap rounded-full px-3 text-[12.5px] cursor-pointer sm:flex-none',
              isSelected
                ? 'bg-[var(--st-ink)] font-medium text-[var(--st-surface)]'
                : 'text-[var(--st-muted)] hover:text-[var(--st-ink)]'
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export const ContextSettings: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const contextWindowPreset = useContextStore((s) => s.contextWindowPreset);
  const customContextTokens = useContextStore((s) => s.customContextTokens);
  const setContext = useContextStore((s) => s.set);
  const resetDefaults = useContextStore((s) => s.resetDefaults);

  const [customDraft, setCustomDraft] = useState(() => String(customContextTokens));

  useEffect(() => {
    setCustomDraft(String(customContextTokens));
  }, [customContextTokens]);

  const windowTokens = resolveConfiguredContextWindow({
    contextWindowPreset,
    customContextTokens,
  });
  const triggerTokens = Math.floor(windowTokens * COMPACTION_TRIGGER_RATIO);
  const triggerPercent = Math.round(COMPACTION_TRIGGER_RATIO * 100);

  const selectedId = String(contextWindowPreset);
  const options = [
    ...CONTEXT_WINDOW_PRESETS.map((preset) => ({
      id: String(preset),
      label: PRESET_LABELS[preset],
      hint:
        preset === 272_000
          ? `${fmt(preset)} tokens (default)`
          : `${fmt(preset)} tokens`,
    })),
    { id: 'custom', label: 'Custom', hint: 'Set a custom token limit' },
  ];

  const handleSelect = (id: string) => {
    setCustomDraft(String(customContextTokens));
    if (id === 'custom') {
      setContext({ contextWindowPreset: 'custom' });
      return;
    }
    const numeric = Number(id) as ContextWindowPreset;
    setContext({ contextWindowPreset: numeric });
  };

  const commitCustomDraft = () => {
    const trimmed = customDraft.trim();
    if (!trimmed) {
      setCustomDraft(String(customContextTokens));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setCustomDraft(String(customContextTokens));
      return;
    }
    const { min, max } = CONTEXT_LIMITS.contextWindowTokens;
    const clamped = Math.min(max, Math.max(min, Math.round(parsed)));
    setContext({ contextWindowPreset: 'custom', customContextTokens: clamped });
    setCustomDraft(String(clamped));
  };

  return (
    <div>
      {!embedded && (
        <SettingsViewTitle
          title="Context"
          detail={
            <>
              <span className="st-num">{fmt(windowTokens)}</span> tok window · compacts automatically at {triggerPercent}% (
              <span className="st-num">{fmt(triggerTokens)}</span> tok).
            </>
          }
          actions={
            <button
              type="button"
              onClick={() => resetDefaults()}
              title="Reset to defaults"
              className={stAction}
            >
              <RotateCcw size={13} />
              Reset
            </button>
          }
        />
      )}

      <div className={embedded ? '' : 'mt-7'}>
        <SettingsSection title="Context">
          <SettingsPanel flush>
            <SettingsRow
              title="Context window"
              stacked
              description={`Compacts automatically at ${triggerPercent}% of this limit using the active model.`}
              control={
                <div className="space-y-2.5">
                  <Segmented
                    value={selectedId}
                    onChange={handleSelect}
                    options={options}
                  />
                  {contextWindowPreset === 'custom' ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={CONTEXT_LIMITS.contextWindowTokens.min}
                          max={CONTEXT_LIMITS.contextWindowTokens.max}
                          step={CONTEXT_LIMITS.contextWindowTokens.step}
                          value={customDraft}
                          onChange={(e) => setCustomDraft(e.target.value)}
                          onBlur={commitCustomDraft}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitCustomDraft();
                            }
                          }}
                          aria-label="Custom context window in tokens"
                          className={cn(stField, 'st-num h-9 font-mono')}
                        />
                        <span className="shrink-0 text-[12px] text-[var(--st-muted)]">tokens</span>
                      </div>
                      <p className="st-num text-[11.5px] text-[var(--st-muted)]">
                        {fmt(CONTEXT_LIMITS.contextWindowTokens.min)} – {fmt(CONTEXT_LIMITS.contextWindowTokens.max)} · auto-compacts at {fmt(triggerTokens)} tok
                      </p>
                    </div>
                  ) : (
                    <p className="st-num text-[11.5px] text-[var(--st-muted)]">
                      {fmt(windowTokens)} tokens · auto-compacts at {fmt(triggerTokens)} tok
                    </p>
                  )}
                </div>
              }
            />
          </SettingsPanel>
        </SettingsSection>
      </div>
    </div>
  );
};
