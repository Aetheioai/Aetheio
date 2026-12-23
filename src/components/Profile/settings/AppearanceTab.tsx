import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, Copy, Download } from 'lucide-react';
import {
  ACCENT_COLORS, CODE_FONT_SIZE_RANGE, THEMES, THEME_MAP, UI_FONT_SIZE_RANGE,
  activeProfile, exportThemePayload, resetAppearance, resolveDark, resolveTheme, updateActiveProfile,
  updateAppearance, useAppearance,
} from '../../../lib/appearance';
import type { AccentKey, AppearanceMode, ThemeSpec } from '../../../lib/appearance';
import { downloadBlob } from '../../../lib/download';
import { cn } from '../../../lib/utils';
import { useToast } from '../../ui/Toast';
import { ColorPickerPopover } from './ColorPicker';
import {
  SettingsNote, SettingsPanel, SettingsRow, SettingsSelect, SettingsViewTitle,
  Switch, stAction, stField,
} from './SettingsShared';

const AaBadge: React.FC<{ theme: ThemeSpec }> = ({ theme }) => (
  <span
    aria-hidden
    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold"
    style={{ background: theme.dark.bg, color: theme.dark.accent, boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.14)' }}
  >
    Aa
  </span>
);

const Dot: React.FC<{ color: string }> = ({ color }) => (
  <span
    aria-hidden
    className="h-3.5 w-3.5 shrink-0 rounded-full"
    style={{ background: color, boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.18)' }}
  />
);

const HexChip: React.FC<{ color: string; label: string; onOpen: (anchor: HTMLElement) => void }> = ({
  color, label, onOpen,
}) => (
  <button
    type="button"
    onClick={(event) => onOpen(event.currentTarget)}
    aria-label={`${label} color, ${color}`}
    className="flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-[var(--st-line)] bg-[var(--st-surface)] px-3 transition-colors hover:bg-[var(--st-sunken)]"
  >
    <Dot color={color} />
    <span className="text-[12px] font-medium tabular-nums text-[var(--st-ink)]">{color}</span>
  </button>
);

function Segmented<T extends string>({ value, options, onChange, ariaLabel }: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex rounded-full border border-[var(--st-line)] bg-[var(--st-surface)] p-0.5">
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(option.value)}
            className={cn(
              'h-7 cursor-pointer rounded-full px-3 text-[12.5px]',
              selected
                ? 'bg-[var(--st-ink)] font-medium text-[var(--st-surface)]'
                : 'text-[var(--st-muted)] hover:text-[var(--st-ink)]'
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

const FontSizeInput: React.FC<{
  value: number;
  min: number;
  max: number;
  label: string;
  onCommit: (value: number) => void;
}> = ({ value, min, max, label, onCommit }) => {
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setDraft(String(value));
  }, [value, focused]);

  const commit = () => {
    const parsed = parseInt(draft, 10);
    if (Number.isFinite(parsed)) onCommit(Math.max(min, Math.min(max, parsed)));
    else setDraft(String(value));
  };

  return (
    <span className="flex items-center gap-1.5">
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={draft}
        aria-label={label}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); commit(); }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') { commit(); event.currentTarget.blur(); }
        }}
        className={cn(stField, 'h-8 w-16 text-center text-[13px]')}
      />
      <span className="text-[12px] text-[var(--st-muted)]">px</span>
    </span>
  );
};

const MockWindow: React.FC<{ dark: boolean }> = ({ dark }) => (
  <span
    className="flex h-full w-full flex-col gap-[4px] p-[7px]"
    style={{ background: dark ? '#161616' : '#F4F4F3' }}
  >
    <span className="h-[4px] w-[4px] rounded-full" style={{ background: dark ? '#3A3A3A' : '#D8D5CE' }} />
    <span className="mt-[2px] h-[3px] w-3/4 rounded-full" style={{ background: dark ? '#343434' : '#DFDCD5' }} />
    <span className="h-[3px] w-full rounded-full" style={{ background: '#4C8DF5' }} />
    <span className="h-[3px] w-2/3 rounded-full" style={{ background: dark ? '#343434' : '#DFDCD5' }} />
    <span className="h-[3px] w-1/2 rounded-full" style={{ background: '#4C8DF5' }} />
  </span>
);

const MODE_CARDS: { value: AppearanceMode; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

const ModeCards: React.FC<{ value: AppearanceMode; onChange: (mode: AppearanceMode) => void }> = ({
  value, onChange,
}) => (
  <div role="radiogroup" aria-label="Mode" className="flex items-center gap-3">
    {MODE_CARDS.map((card) => {
      const selected = value === card.value;
      return (
        <button
          key={card.value}
          type="button"
          role="radio"
          aria-checked={selected}
          aria-label={card.label}
          title={card.label}
          onClick={() => onChange(card.value)}
          className={cn(
            'h-[56px] w-[80px] cursor-pointer overflow-hidden rounded-lg transition-shadow',
            selected
              ? 'ring-2 ring-[var(--st-accent)] ring-offset-2 ring-offset-[var(--st-surface)]'
              : 'ring-1 ring-[var(--st-line)] hover:ring-[var(--st-muted)]'
          )}
        >
          {card.value === 'system' ? (
            <span className="grid h-full w-full grid-cols-2">
              <MockWindow dark={false} />
              <MockWindow dark />
            </span>
          ) : (
            <MockWindow dark={card.value === 'dark'} />
          )}
        </button>
      );
    })}
  </div>
);

const REDUCE_MOTION_OPTIONS: ReadonlyArray<{ value: 'system' | 'on' | 'off'; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

const DIFF_MARKER_OPTIONS: ReadonlyArray<{ value: 'color' | 'symbols'; label: string }> = [
  { value: 'color', label: 'Color' },
  { value: 'symbols', label: '+/-' },
];

type PickerTarget = 'accent' | 'background' | 'foreground';

export const AppearanceTab: React.FC = () => {
  const state = useAppearance();
  const resolved = resolveTheme(state);
  const profile = resolved.profile;
  const { showToast } = useToast();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [picker, setPicker] = useState<{ target: PickerTarget; anchor: HTMLElement } | null>(null);
  const viewTransitionRef = useRef<{ skipTransition: () => void; finished: Promise<void> } | null>(null);

  const baseAccent = (THEME_MAP[profile.theme] ?? THEME_MAP.aetheio)[resolved.dark ? 'dark' : 'light'].accent;

  const setMode = (mode: AppearanceMode) => {
    if (mode === state.mode) return;
    const run = () => updateAppearance((s) => ({ ...s, mode }));
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { skipTransition: () => void; finished: Promise<void> };
    };
    if (typeof doc.startViewTransition === 'function') {
      viewTransitionRef.current?.skipTransition();
      const vt = doc.startViewTransition(run);
      viewTransitionRef.current = vt;
      void vt.finished
        .catch(() => { /* navigated mid-crossfade */ })
        .finally(() => { if (viewTransitionRef.current === vt) viewTransitionRef.current = null; });
    } else {
      run();
    }
  };

  const toggleSeparate = (on: boolean) => {
    updateAppearance((s) => {
      if (on) return { ...s, separate: true, light: { ...s.shared }, dark: { ...s.shared } };
      return { ...s, separate: false, shared: { ...activeProfile(s, resolveDark(s.mode)) } };
    });
  };

  const exportTheme = () => {
    downloadBlob(
      new Blob([exportThemePayload()], { type: 'application/json' }),
      `aetheio-theme-${profile.theme}.json`
    );
    showToast('Theme downloaded.');
  };

  const copyTheme = async () => {
    try {
      await navigator.clipboard.writeText(exportThemePayload());
      showToast('Theme copied to clipboard.');
    } catch {
      showToast('Could not copy the theme.', 'error');
    }
  };

  const accentOptions: { value: AccentKey; label: string; icon?: React.ReactNode }[] = [
    { value: 'default', label: 'Default', icon: <Dot color={baseAccent} /> },
    ...(Object.keys(ACCENT_COLORS) as Array<keyof typeof ACCENT_COLORS>).map((key) => ({
      value: key as AccentKey,
      label: key.charAt(0).toUpperCase() + key.slice(1),
      icon: <Dot color={ACCENT_COLORS[key]} />,
    })),
    {
      value: 'custom',
      label: 'Custom',
      icon: (
        <span
          aria-hidden
          className="h-3.5 w-3.5 shrink-0 rounded-full"
          style={{ background: 'conic-gradient(#F43F5E, #F59E0B, #84CC16, #06B6D4, #8B5CF6, #F43F5E)' }}
        />
      ),
    },
  ];

  const pickerValue = picker
    ? (picker.target === 'accent' ? resolved.accent : picker.target === 'background' ? resolved.background : resolved.foreground)
    : resolved.accent;

  const onPickerChange = (hex: string) => {
    if (!picker) return;
    if (picker.target === 'accent') updateActiveProfile({ accent: 'custom', customAccent: hex });
    else if (picker.target === 'background') updateActiveProfile({ background: hex });
    else updateActiveProfile({ foreground: hex });
  };

  return (
    <div className="w-full">
      <SettingsViewTitle title="Appearance" />

      <h2 className="mt-7 text-[15px] font-medium text-[var(--st-ink)]">Visual style</h2>

      <div className="mt-3 space-y-4">
        <SettingsPanel flush>
          <SettingsRow title="Mode" control={<ModeCards value={state.mode} onChange={setMode} />} />
        </SettingsPanel>

        <SettingsPanel flush>
          <SettingsRow
            title="Theme"
            control={
              <span className="flex items-center gap-1.5">
                <button type="button" onClick={exportTheme} aria-label="Download theme" title="Download theme" className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-[var(--st-muted)] hover:bg-[var(--st-sunken)] hover:text-[var(--st-ink)]">
                  <Download size={15} strokeWidth={1.9} />
                </button>
                <button type="button" onClick={() => void copyTheme()} aria-label="Copy theme" title="Copy theme" className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-[var(--st-muted)] hover:bg-[var(--st-sunken)] hover:text-[var(--st-ink)]">
                  <Copy size={15} strokeWidth={1.9} />
                </button>
                <SettingsSelect
                  value={profile.theme}
                  options={THEMES.map((theme) => ({ value: theme.id, label: theme.name, icon: <AaBadge theme={theme} /> }))}
                  onChange={(theme) => updateActiveProfile({ theme, background: null, foreground: null })}
                  ariaLabel="Theme"
                  className="w-[168px]"
                  menuMinWidth={200}
                />
              </span>
            }
          />
          <SettingsRow
            title="Accent"
            control={
              <span className="flex items-center gap-2">
                <SettingsSelect
                  value={profile.accent}
                  options={accentOptions}
                  onChange={(accent) => updateActiveProfile({ accent })}
                  ariaLabel="Accent color"
                  className="w-[124px]"
                />
                <HexChip color={resolved.accent} label="Accent" onOpen={(anchor) => setPicker({ target: 'accent', anchor })} />
              </span>
            }
          />
          <SettingsRow
            title="Background"
            control={<HexChip color={resolved.background} label="Background" onOpen={(anchor) => setPicker({ target: 'background', anchor })} />}
          />
          <SettingsRow
            title="Foreground"
            control={<HexChip color={resolved.foreground} label="Foreground" onOpen={(anchor) => setPicker({ target: 'foreground', anchor })} />}
          />
        </SettingsPanel>
      </div>

      {state.separate && (
        <SettingsNote>
          Editing the {resolved.dark ? 'dark' : 'light'} mode profile.
        </SettingsNote>
      )}

      <div className="mt-9 flex items-center justify-between">
        <button
          type="button"
          onClick={() => setAdvancedOpen((open) => !open)}
          aria-expanded={advancedOpen}
          className="flex cursor-pointer items-center gap-1 text-[15px] font-medium text-[var(--st-muted)] transition-colors hover:text-[var(--st-ink)]"
        >
          Advanced
          <ChevronRight size={16} className={cn('transition-transform duration-200 motion-reduce:transition-none', advancedOpen && 'rotate-90')} />
        </button>
        <button
          type="button"
          onClick={() => { resetAppearance(); showToast('Appearance reset to default.'); }}
          className={stAction}
        >
          Reset to default
        </button>
      </div>

      {advancedOpen && (
        <div className="mt-4 space-y-4">
          <SettingsPanel flush>
            <SettingsRow
              title="UI font size"
              description="Base size for chat text."
              control={
                <FontSizeInput
                  value={profile.uiFontSize}
                  min={UI_FONT_SIZE_RANGE.min}
                  max={UI_FONT_SIZE_RANGE.max}
                  label="UI font size"
                  onCommit={(size) => updateActiveProfile({ uiFontSize: size })}
                />
              }
            />
            <SettingsRow
              title="Code font size"
              description="Base size for code."
              control={
                <FontSizeInput
                  value={profile.codeFontSize}
                  min={CODE_FONT_SIZE_RANGE.min}
                  max={CODE_FONT_SIZE_RANGE.max}
                  label="Code font size"
                  onCommit={(size) => updateActiveProfile({ codeFontSize: size })}
                />
              }
            />
          </SettingsPanel>

          <SettingsPanel flush>
            <SettingsRow
              title="Reduce motion"
              description="Fewer animations, or match your system."
              control={
                <Segmented
                  value={state.reduceMotion}
                  options={REDUCE_MOTION_OPTIONS}
                  onChange={(reduceMotion) => updateAppearance((s) => ({ ...s, reduceMotion }))}
                  ariaLabel="Reduce motion"
                />
              }
            />
            <SettingsRow
              title="Separate light and dark modes"
              description="A theme, colors, and font for each."
              control={<Switch checked={state.separate} onChange={toggleSeparate} label="Separate light and dark modes" />}
            />
          </SettingsPanel>

          <SettingsPanel flush>
            <SettingsRow
              title="Contrast"
              control={
                <span className="flex items-center gap-3">
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={state.contrast}
                    onChange={(event) => updateAppearance((s) => ({ ...s, contrast: Number(event.target.value) }))}
                    aria-label="Contrast"
                    className="st-range w-40"
                  />
                  <span className="w-8 text-right text-[13px] tabular-nums text-[var(--st-ink)]">{state.contrast}</span>
                </span>
              }
            />
          </SettingsPanel>

          <SettingsPanel flush>
            <SettingsRow
              title="Diff markers"
              description="Colors or +/- markers."
              control={
                <Segmented
                  value={state.diffMarkers}
                  options={DIFF_MARKER_OPTIONS}
                  onChange={(diffMarkers) => updateAppearance((s) => ({ ...s, diffMarkers }))}
                  ariaLabel="Diff markers"
                />
              }
            />
          </SettingsPanel>
        </div>
      )}

      {picker && (
        <ColorPickerPopover
          value={pickerValue}
          anchor={picker.anchor}
          label={picker.target.charAt(0).toUpperCase() + picker.target.slice(1)}
          onChange={onPickerChange}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
};