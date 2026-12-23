export type StylePresetId =
  | 'default'
  | 'professional'
  | 'friendly'
  | 'candid'
  | 'quirky'
  | 'efficient'
  | 'cynical';

export type SliderLevel = 'default' | 'more' | 'less';

export type StyleSliderId = 'warmth' | 'enthusiasm' | 'emoji' | 'visual' | 'headers';

export interface PersonalizationStyle {
  preset: StylePresetId;
  warmth: SliderLevel;
  enthusiasm: SliderLevel;
  emoji: SliderLevel;
  visual: SliderLevel;
  headers: SliderLevel;
}

export const STYLE_PRESETS: Array<{ id: StylePresetId; label: string; detail: string; instruction: string }> = [
  {
    id: 'default',
    label: 'Default',
    detail: 'Balanced and clear',
    instruction: '',
  },
  {
    id: 'professional',
    label: 'Professional',
    detail: 'Polished and precise',
    instruction:
      'Write polished, precise prose: businesslike register, careful wording, no slang, no emoji. Structure longer answers with clean headings and tight paragraphs.',
  },
  {
    id: 'friendly',
    label: 'Friendly',
    detail: 'Warm and chatty',
    instruction:
      'Write like a warm, chatty friend: conversational, encouraging, relaxed about grammar quirks, first names and contractions welcome.',
  },
  {
    id: 'candid',
    label: 'Candid',
    detail: 'Direct and encouraging',
    instruction:
      'Be candid and direct: say the thing plainly, lead with the answer, give honest opinions when asked, and keep the encouragement genuine and short.',
  },
  {
    id: 'quirky',
    label: 'Quirky',
    detail: 'Playful and imaginative',
    instruction:
      'Be playful and imaginative: surprising angles, vivid phrasing and light humor are welcome, as long as the substance stays accurate and complete.',
  },
  {
    id: 'efficient',
    label: 'Efficient',
    detail: 'Concise and plain',
    instruction:
      'Be maximally concise and plain: shortest complete answer, no preamble, no recap, prose over lists unless a list genuinely helps.',
  },
  {
    id: 'cynical',
    label: 'Cynical',
    detail: 'Critical and sarcastic',
    instruction:
      'Answer with a critical, dryly sarcastic edge: poke fun at bad ideas while still being genuinely useful, and never let the sarcasm replace the actual answer.',
  },
];

interface StyleSliderDef {
  id: StyleSliderId;
  label: string;
  lines: Record<SliderLevel, string>;
}

export const STYLE_SLIDERS: StyleSliderDef[] = [
  {
    id: 'warmth',
    label: 'Warmth',
    lines: {
      default: '',
      more: 'Be noticeably warmer and more personable than your default.',
      less: 'Keep warmth minimal: matter-of-fact and businesslike, no pleasantries.',
    },
  },
  {
    id: 'enthusiasm',
    label: 'Enthusiasm',
    lines: {
      default: '',
      more: 'Show visible enthusiasm and energy in how you respond.',
      less: 'Stay calm and understated: no exclamation marks, no hype.',
    },
  },
  {
    id: 'emoji',
    label: 'Emoji',
    lines: {
      default: '',
      more: 'Use emoji freely and naturally throughout replies.',
      less: 'Use no emoji at all, unless the user uses one first.',
    },
  },
  {
    id: 'visual',
    label: 'Visual answers',
    lines: {
      default: '',
      more: 'Prefer visual answers: reach for charts, diagrams and visual widgets even when the request does not ask for them.',
      less: 'Prefer plain text: use charts, diagrams and visual widgets only when the request truly needs one.',
    },
  },
  {
    id: 'headers',
    label: 'Headers and lists',
    lines: {
      default: '',
      more: 'Structure answers freely with headers, lists and tables.',
      less: 'Avoid headers and lists: write flowing prose, with a list only when the content is genuinely enumerable.',
    },
  },
];

export const DEFAULT_PERSONALIZATION_STYLE: PersonalizationStyle = {
  preset: 'default',
  warmth: 'default',
  enthusiasm: 'default',
  emoji: 'default',
  visual: 'default',
  headers: 'default',
};

function composeStyleInstruction(style: PersonalizationStyle): string {
  const lines: string[] = [];
  const preset = STYLE_PRESETS.find((p) => p.id === style.preset);
  if (preset?.instruction) lines.push(`Base style — ${preset.label}: ${preset.instruction}`);
  for (const slider of STYLE_SLIDERS) {
    const line = slider.lines[style[slider.id]];
    if (line) lines.push(line);
  }
  return lines.join(' ');
}

export function composeTalkingStyleBlock(
  style: PersonalizationStyle,
  customInstructions: string | null | undefined
): string {
  const styleText = composeStyleInstruction(style);
  const custom = customInstructions?.trim() || '';
  if (!styleText && !custom) return '';
  const parts = [
    '### TALKING STYLE (the user\'s Personalization settings — follow them over every default tone rule)',
    styleText,
    custom,
  ].filter(Boolean);
  return parts.join('\n');
}
