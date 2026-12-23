import { useSyncExternalStore } from 'react';

export type AppearanceMode = 'system' | 'light' | 'dark';
export type AccentKey = 'default' | 'blue' | 'green' | 'yellow' | 'pink' | 'orange' | 'purple' | 'white' | 'custom';
type ReduceMotionChoice = 'system' | 'on' | 'off';
export type DiffMarkers = 'color' | 'symbols';

interface ModeProfile {
  theme: string;
  accent: AccentKey;
  customAccent: string;
  background: string | null;
  foreground: string | null;
  uiFontSize: number;
  codeFontSize: number;
}

interface AppearanceState {
  mode: AppearanceMode;
  separate: boolean;
  shared: ModeProfile;
  light: ModeProfile;
  dark: ModeProfile;
  reduceMotion: ReduceMotionChoice;
  contrast: number;
  diffMarkers: DiffMarkers;
}

interface BasePalette {
  bg: string;
  surface: string;
  sidebar?: string;
  border: string;
  ink: string;
  accent: string;
}

export interface ThemeSpec {
  id: string;
  name: string;
  light: BasePalette;
  dark: BasePalette;
}

export const THEMES: ThemeSpec[] = [
  {
    id: 'aetheio', name: 'Aetheio',
    light: { bg: '#FFFFFF', surface: '#F7F7F8', sidebar: '#F5F5F7', border: '#E4E4E7', ink: '#0A0A0C', accent: '#2F75C3' },
    dark: { bg: '#070708', surface: '#131316', sidebar: '#0C0C0E', border: '#242429', ink: '#FFFFFF', accent: '#2F71E3' },
  },
  {
    id: 'absolutely', name: 'Absolutely',
    light: { bg: '#FAFAF9', surface: '#FFFFFF', border: '#E4E4E7', ink: '#171A20', accent: '#6E6862' },
    dark: { bg: '#090909', surface: '#121212', border: '#232323', ink: '#DCE1E9', accent: '#D5CDCA' },
  },
  {
    id: 'ayu', name: 'Ayu',
    light: { bg: '#FAFAFA', surface: '#FFFFFF', border: '#E7E8E9', ink: '#5C6166', accent: '#E29A35' },
    dark: { bg: '#1F2430', surface: '#262B39', border: '#313847', ink: '#CBCCC6', accent: '#FFCC66' },
  },
  {
    id: 'catppuccin', name: 'Catppuccin',
    light: { bg: '#EFF1F5', surface: '#FFFFFF', border: '#CCD0DA', ink: '#4C4F69', accent: '#8839EF' },
    dark: { bg: '#1E1E2E', surface: '#262637', border: '#313244', ink: '#CDD6F4', accent: '#CBA6F7' },
  },
  {
    id: 'dracula', name: 'Dracula',
    light: { bg: '#F8F8F2', surface: '#FFFFFF', border: '#DDDDD4', ink: '#282A36', accent: '#6D42C4' },
    dark: { bg: '#282A36', surface: '#303241', border: '#44475A', ink: '#F8F8F2', accent: '#BD93F9' },
  },
  {
    id: 'everforest', name: 'Everforest',
    light: { bg: '#FDF6E3', surface: '#FFFCF2', border: '#DFDBC8', ink: '#5C6A72', accent: '#8DA101' },
    dark: { bg: '#2D353B', surface: '#343F44', border: '#475258', ink: '#D3C6AA', accent: '#A7C080' },
  },
  {
    id: 'github', name: 'GitHub',
    light: { bg: '#FFFFFF', surface: '#F6F8FA', border: '#D0D7DE', ink: '#1F2328', accent: '#0969DA' },
    dark: { bg: '#0D1117', surface: '#161B22', border: '#30363D', ink: '#E6EDF3', accent: '#4493F8' },
  },
  {
    id: 'gruvbox', name: 'Gruvbox',
    light: { bg: '#FBF1C7', surface: '#F7EBC2', border: '#D5C4A1', ink: '#3C3836', accent: '#AF3A03' },
    dark: { bg: '#282828', surface: '#32302F', border: '#3C3836', ink: '#EBDBB2', accent: '#FE8019' },
  },
  {
    id: 'linear', name: 'Linear',
    light: { bg: '#FFFFFF', surface: '#F9FAFB', border: '#E4E5E8', ink: '#191A1B', accent: '#5E6AD2' },
    dark: { bg: '#0F1011', surface: '#17181A', border: '#26282D', ink: '#F7F8F8', accent: '#5E6AD2' },
  },
  {
    id: 'lobster', name: 'Lobster',
    light: { bg: '#FFF8F6', surface: '#FFFFFF', border: '#F0DCD8', ink: '#261512', accent: '#D93036' },
    dark: { bg: '#150E0C', surface: '#1F1512', border: '#322420', ink: '#F2E9E7', accent: '#FF6B5E' },
  },
  {
    id: 'monokai', name: 'Monokai',
    light: { bg: '#F9F8EF', surface: '#FFFFFF', border: '#E3E1D0', ink: '#272822', accent: '#C07A00' },
    dark: { bg: '#272822', surface: '#2E2F28', border: '#3E3D32', ink: '#F8F8F2', accent: '#FD971F' },
  },
  {
    id: 'night-owl', name: 'Night Owl',
    light: { bg: '#FBFBFB', surface: '#FFFFFF', border: '#E0E0E6', ink: '#403F53', accent: '#4876D6' },
    dark: { bg: '#011627', surface: '#0A2239', border: '#122D42', ink: '#D6DEEB', accent: '#82AAFF' },
  },
  {
    id: 'nord', name: 'Nord',
    light: { bg: '#ECEFF4', surface: '#FFFFFF', border: '#D8DEE9', ink: '#2E3440', accent: '#5E81AC' },
    dark: { bg: '#2E3440', surface: '#3B4252', border: '#434C5E', ink: '#ECEFF4', accent: '#88C0D0' },
  },
  {
    id: 'notion', name: 'Notion',
    light: { bg: '#FFFFFF', surface: '#F7F7F5', border: '#E9E9E7', ink: '#37352F', accent: '#2383E2' },
    dark: { bg: '#191919', surface: '#202020', border: '#2F2F2F', ink: '#D4D4D4', accent: '#529CCA' },
  },
  {
    id: 'og', name: 'OG',
    light: { bg: '#FFFFFF', surface: '#F7F7F8', border: '#E5E5E5', ink: '#343541', accent: '#10A37F' },
    dark: { bg: '#343541', surface: '#40414F', sidebar: '#202123', border: '#4D4E5A', ink: '#ECECF1', accent: '#19C37D' },
  },
  {
    id: 'one', name: 'One',
    light: { bg: '#FAFAFA', surface: '#FFFFFF', border: '#E5E5E6', ink: '#383A42', accent: '#4078F2' },
    dark: { bg: '#282C34', surface: '#2C313A', border: '#3E4451', ink: '#ABB2BF', accent: '#61AFEF' },
  },
  {
    id: 'oscurange', name: 'Oscurange',
    light: { bg: '#FAF6F0', surface: '#FFFFFF', border: '#EADFD2', ink: '#231C13', accent: '#C2410C' },
    dark: { bg: '#100D09', surface: '#191510', border: '#2B241B', ink: '#EAE3D9', accent: '#FF8A3D' },
  },
  {
    id: 'raycast', name: 'Raycast',
    light: { bg: '#FFFFFF', surface: '#F6F6F7', border: '#E4E4E6', ink: '#19191A', accent: '#E5484D' },
    dark: { bg: '#1B1C1E', surface: '#232426', border: '#323336', ink: '#F5F5F5', accent: '#FF6363' },
  },
  {
    id: 'rose-pine', name: 'Rose Pine',
    light: { bg: '#FAF4ED', surface: '#FFFAF3', border: '#DFDAD9', ink: '#575279', accent: '#D7827E' },
    dark: { bg: '#191724', surface: '#201E2F', border: '#2E2B42', ink: '#E0DEF4', accent: '#EBBCBA' },
  },
  {
    id: 'sentry', name: 'Sentry',
    light: { bg: '#FAF9FB', surface: '#FFFFFF', border: '#E5E2EA', ink: '#2C2440', accent: '#6C5FC7' },
    dark: { bg: '#1B1526', surface: '#241D33', border: '#362D49', ink: '#EBE6F4', accent: '#9278FF' },
  },
  {
    id: 'solarized', name: 'Solarized',
    light: { bg: '#FDF6E3', surface: '#EEE8D5', border: '#D6CFB4', ink: '#586E75', accent: '#268BD2' },
    dark: { bg: '#002B36', surface: '#073642', border: '#0F4C5C', ink: '#93A1A1', accent: '#2AA198' },
  },
  {
    id: 'temple', name: 'Temple',
    light: { bg: '#FBF8EE', surface: '#FFFFFF', border: '#E8E1CB', ink: '#2A2517', accent: '#A38A1F' },
    dark: { bg: '#13110A', surface: '#1B1810', border: '#2E2919', ink: '#EDE6D4', accent: '#E2C044' },
  },
  {
    id: 'tokyo-night', name: 'Tokyo Night',
    light: { bg: '#E1E2E7', surface: '#ECEEF3', border: '#C4C8DA', ink: '#3760BF', accent: '#2E7DE9' },
    dark: { bg: '#1A1B26', surface: '#202130', border: '#292E42', ink: '#C0CAF5', accent: '#7AA2F7' },
  },
  {
    id: 'vercel', name: 'Vercel',
    light: { bg: '#FFFFFF', surface: '#FAFAFA', border: '#EAEAEA', ink: '#171717', accent: '#171717' },
    dark: { bg: '#000000', surface: '#0A0A0A', border: '#262626', ink: '#EDEDED', accent: '#EDEDED' },
  },
  {
    id: 'vs-code-plus', name: 'VS Code Plus',
    light: { bg: '#FFFFFF', surface: '#F3F3F3', border: '#DCDCDC', ink: '#1E1E1E', accent: '#005FB8' },
    dark: { bg: '#1E1E1E', surface: '#252526', border: '#3C3C3C', ink: '#D4D4D4', accent: '#3794FF' },
  },
  {
    id: 'xcode', name: 'Xcode',
    light: { bg: '#FFFFFF', surface: '#F5F5F7', border: '#DEDEE0', ink: '#262626', accent: '#0E639C' },
    dark: { bg: '#1F1F24', surface: '#28282D', border: '#38383D', ink: '#DFDFE0', accent: '#6BDFFF' },
  },
];

export const THEME_MAP: Record<string, ThemeSpec> = Object.fromEntries(THEMES.map((t) => [t.id, t]));

export const ACCENT_COLORS: Record<Exclude<AccentKey, 'default' | 'custom'>, string> = {
  blue: '#0285FF',
  green: '#2FBE6E',
  yellow: '#F5C400',
  pink: '#EC4899',
  orange: '#F97316',
  purple: '#8B5CF6',
  white: '#FFFFFF',
};

export const UI_FONT_SIZE_RANGE = { min: 12, max: 20 };
export const CODE_FONT_SIZE_RANGE = { min: 10, max: 18 };

const DEFAULT_PROFILE: ModeProfile = {
  theme: 'aetheio',
  accent: 'default',
  customAccent: '#05B7C7',
  background: null,
  foreground: null,
  uiFontSize: 16,
  codeFontSize: 14,
};

const DEFAULT_APPEARANCE: AppearanceState = {
  mode: 'light',
  separate: false,
  shared: { ...DEFAULT_PROFILE },
  light: { ...DEFAULT_PROFILE },
  dark: { ...DEFAULT_PROFILE },
  reduceMotion: 'system',
  contrast: 50,
  diffMarkers: 'color',
};

const STATE_KEY = 'aetheio_appearance';
const BOOT_KEY = 'aetheio_appearance_boot';
const LEGACY_KEY = 'aetheio_theme';

export function normalizeHex(value: string): string | null {
  let v = value.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(v)) v = v.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(v)) return null;
  return `#${v.toUpperCase()}`;
}

function rgb(hex: string): [number, number, number] {
  const v = hex.replace('#', '');
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

function toHex(r: number, g: number, b: number): string {
  const c = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`.toUpperCase();
}

function mix(a: string, b: string, t: number): string {
  const [ar, ag, ab] = rgb(a);
  const [br, bg, bb] = rgb(b);
  return toHex(ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t);
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const [r, g, b] = rgb(hex).map((n) => n / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToHex(h: number, s: number, v: number): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let [r, g, b] = [0, 0, 0];
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return toHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

export function resolveDark(mode: AppearanceMode): boolean {
  if (mode === 'light') return false;
  if (mode === 'dark') return true;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

export function activeProfile(state: AppearanceState, dark: boolean): ModeProfile {
  return state.separate ? (dark ? state.dark : state.light) : state.shared;
}

function resolveAccent(profile: ModeProfile, base: BasePalette, dark: boolean): string {
  if (profile.accent === 'default') return base.accent;
  if (profile.accent === 'custom') return normalizeHex(profile.customAccent) ?? base.accent;
  if (profile.accent === 'white') return dark ? '#FFFFFF' : '#111111';
  return ACCENT_COLORS[profile.accent];
}

interface ResolvedTheme {
  dark: boolean;
  profile: ModeProfile;
  accent: string;
  background: string;
  foreground: string;
  vars: Record<string, string>;
}

export function resolveTheme(state: AppearanceState): ResolvedTheme {
  const dark = resolveDark(state.mode);
  const profile = activeProfile(state, dark);
  const spec = THEME_MAP[profile.theme] ?? THEME_MAP.aetheio;
  const base = dark ? spec.dark : spec.light;

  const bg = normalizeHex(profile.background ?? '') ?? base.bg;
  const ink = normalizeHex(profile.foreground ?? '') ?? base.ink;
  const overrides = profile.background !== null || profile.foreground !== null;

  // Contrast pulls secondary tiers and rules toward the ink (positive) or
  // toward the ground (negative); 50 keeps the theme's native values.
  const c = (Math.max(0, Math.min(100, state.contrast)) - 50) / 50;
  const strengthen = (value: string, amount: number) =>
    c >= 0 ? mix(value, ink, c * amount) : mix(value, bg, -c * amount * 0.7);

  const surface = overrides
    ? (dark ? mix(bg, ink, 0.055) : mix(bg, '#FFFFFF', 0.65))
    : base.surface;
  const sidebar = overrides ? (dark ? bg : mix(bg, ink, 0.03)) : (base.sidebar ?? bg);
  const hover = mix(bg, ink, dark ? 0.09 : 0.06);
  const border = strengthen(overrides ? mix(bg, ink, 0.14) : base.border, 0.3);
  const borderSubtle = strengthen(mix(bg, ink, 0.08), 0.25);
  const borderStrong = strengthen(mix(bg, ink, 0.26), 0.3);
  const secondary = strengthen(mix(ink, bg, 0.3), 0.55);
  const tertiary = strengthen(mix(ink, bg, 0.52), 0.55);

  const accent = resolveAccent(profile, base, dark);
  const accentHover = mix(accent, luminance(accent) > 0.5 ? '#000000' : '#FFFFFF', 0.14);
  const onAccent = luminance(accent) > 0.45 ? '#0B0B0C' : '#FFFFFF';

  const vars: Record<string, string> = {
    '--color-brand-primary': accent,
    '--color-brand-hover': accentHover,
    '--color-accent': accent,
    '--color-on-accent': onAccent,
    '--color-bg-primary': bg,
    '--color-bg-secondary': surface,
    '--color-bg-sidebar': sidebar,
    '--color-bg-hover': hover,
    '--color-bg-elevated': surface,
    '--color-bg-muted': surface,
    '--color-text-primary': ink,
    '--color-text-secondary': secondary,
    '--color-text-tertiary': tertiary,
    '--color-text-main': ink,
    '--color-border': border,
    '--color-border-subtle': borderSubtle,
    '--color-border-strong': borderStrong,
    '--code-bg': bg,
    '--code-header-bg': surface,
    '--code-header-border': border,
    '--code-text': ink,
    '--code-comment': tertiary,
    '--code-string': dark ? '#34D399' : '#0D9488',
    '--code-keyword': dark ? '#818CF8' : '#4F46E5',
    '--code-function': accent,
    '--code-number': dark ? '#FBBF24' : '#D97706',
    '--code-type': dark ? '#C084FC' : '#7C3AED',
    '--code-border': border,
    '--ui-font-size': `${profile.uiFontSize}px`,
    '--code-font-size': `${profile.codeFontSize}px`,
  };

  return { dark, profile, accent, background: bg, foreground: ink, vars };
}

function clampProfile(p: ModeProfile): ModeProfile {
  return {
    ...p,
    theme: THEME_MAP[p.theme] ? p.theme : 'aetheio',
    uiFontSize: Math.max(UI_FONT_SIZE_RANGE.min, Math.min(UI_FONT_SIZE_RANGE.max, Math.round(p.uiFontSize) || DEFAULT_PROFILE.uiFontSize)),
    codeFontSize: Math.max(CODE_FONT_SIZE_RANGE.min, Math.min(CODE_FONT_SIZE_RANGE.max, Math.round(p.codeFontSize) || DEFAULT_PROFILE.codeFontSize)),
  };
}

function loadAppearance(): AppearanceState {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppearanceState>;
      const merged: AppearanceState = {
        ...DEFAULT_APPEARANCE,
        ...parsed,
        shared: clampProfile({ ...DEFAULT_PROFILE, ...parsed.shared }),
        light: clampProfile({ ...DEFAULT_PROFILE, ...parsed.light }),
        dark: clampProfile({ ...DEFAULT_PROFILE, ...parsed.dark }),
      };
      if (!['system', 'light', 'dark'].includes(merged.mode)) merged.mode = 'light';
      return merged;
    }
    // Before the appearance store existed the mode lived in a plain key;
    // carry an explicit choice over instead of resetting it.
    const legacy = localStorage.getItem(LEGACY_KEY) || localStorage.getItem('theme');
    if (legacy === 'light' || legacy === 'dark') {
      return { ...DEFAULT_APPEARANCE, mode: legacy };
    }
  } catch { /* corrupted or unavailable storage falls back to defaults */ }
  return { ...DEFAULT_APPEARANCE };
}

let state: AppearanceState = loadAppearance();
const listeners = new Set<() => void>();
let applying = false;

function getAppearance(): AppearanceState {
  return state;
}

function subscribeAppearance(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useAppearance(): AppearanceState {
  return useSyncExternalStore(subscribeAppearance, getAppearance, getAppearance);
}

function applyAppearance(next: AppearanceState): void {
  state = next;
  const resolved = resolveTheme(next);
  const root = document.documentElement;

  applying = true;
  root.classList.toggle('dark', resolved.dark);
  for (const [key, value] of Object.entries(resolved.vars)) root.style.setProperty(key, value);
  root.dataset.reduceMotion = next.reduceMotion;
  root.dataset.diffMarkers = next.diffMarkers;
  root.style.colorScheme = resolved.dark ? 'dark' : 'light';

  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(next));
    localStorage.setItem(BOOT_KEY, JSON.stringify({ dark: resolved.dark, vars: resolved.vars }));
    localStorage.setItem(LEGACY_KEY, resolved.dark ? 'dark' : 'light');
    localStorage.setItem('theme', resolved.dark ? 'dark' : 'light');
  } catch { /* private mode: the in-memory state still applies */ }

  const meta = document.querySelector('meta[name="theme-color"]:not([media])');
  meta?.setAttribute('content', resolved.background);

  window.dispatchEvent(new Event('theme-change'));
  window.dispatchEvent(new Event('appearance-change'));
  applying = false;
  listeners.forEach((fn) => fn());
}

export function updateAppearance(updater: (current: AppearanceState) => AppearanceState): void {
  applyAppearance(updater(state));
}

export function resetAppearance(): void {
  applyAppearance({
    ...DEFAULT_APPEARANCE,
    shared: { ...DEFAULT_PROFILE },
    light: { ...DEFAULT_PROFILE },
    dark: { ...DEFAULT_PROFILE },
  });
}

export function updateActiveProfile(patch: Partial<ModeProfile>): void {
  updateAppearance((s) => {
    const dark = resolveDark(s.mode);
    const key = s.separate ? (dark ? 'dark' : 'light') : 'shared';
    return { ...s, [key]: { ...s[key], ...patch } };
  });
}

export function initAppearance(): void {
  applyAppearance(state);

  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', () => {
    if (state.mode === 'system') applyAppearance(state);
  });

  // Toggles outside settings (login page, landing) flip the root class and
  // announce it; adopt that as an explicit mode so the store stays truthful.
  window.addEventListener('theme-change', () => {
    if (applying) return;
    const domDark = document.documentElement.classList.contains('dark');
    if (domDark !== resolveDark(state.mode)) {
      applyAppearance({ ...state, mode: domDark ? 'dark' : 'light' });
    }
  });
}

export function exportThemePayload(): string {
  const resolved = resolveTheme(state);
  const spec = THEME_MAP[resolved.profile.theme] ?? THEME_MAP.aetheio;
  return JSON.stringify(
    {
      format: 'aetheio-theme',
      version: 1,
      name: spec.name,
      mode: state.mode,
      profile: resolved.profile,
      contrast: state.contrast,
      colors: resolved.vars,
    },
    null,
    2
  );
}