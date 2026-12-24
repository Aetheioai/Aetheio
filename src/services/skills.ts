import chartsDiagramsSkill from '../skills/read_charts_diagrams_skill.md?raw';
import mathDiagramsSkill from '../skills/read_math_diagrams_skill.md?raw';
import pdfSkill from '../skills/read_pdf_skill.md?raw';
import docxSkill from '../skills/read_docx_skill.md?raw';
import xlsxSkill from '../skills/read_xlsx_skill.md?raw';
import replyFormattingSkill from '../skills/read_reply_formatting_skill.md?raw';
import frontendCraftSkill from '../skills/read_frontend_craft_skill.md?raw';
import { TOGGLEABLE_TOOLS, type ToggleableToolMeta } from '../config/tools';

const SKILL_REGISTRY: Record<string, string> = {
    'read_charts_diagrams_skill.md': chartsDiagramsSkill,
    'read_math_diagrams_skill.md': mathDiagramsSkill,
    'read_pdf_skill.md': pdfSkill,
    'read_docx_skill.md': docxSkill,
    'read_xlsx_skill.md': xlsxSkill,
    'read_reply_formatting_skill.md': replyFormattingSkill,
    'read_frontend_craft_skill.md': frontendCraftSkill,
};

interface BuiltinSkill {
    id: string;
    label: string;
    whenToUse: string;
    skillFile: string;
}

type SkillMeta = ToggleableToolMeta | BuiltinSkill;

const BUILTIN_SKILLS: BuiltinSkill[] = [
    {
        id: 'reply_formatting',
        label: 'Reply Formatting',
        whenToUse: 'Callouts, ```compare/```stats/```timeline/```steps blocks, fold, or image grid.',
        skillFile: 'read_reply_formatting_skill.md',
    },
    {
        id: 'frontend_craft',
        label: 'Frontend Craft',
        whenToUse: 'Building, redesigning, or polishing a website, app, UI, component, dashboard, or landing page.',
        skillFile: 'read_frontend_craft_skill.md',
    },
];

/** Hard cap on one skill body returned to the model (~4k tokens). */
export const MAX_SKILL_CHARS = 16_000;

function normalizeSkillKey(raw: string): string {
    return (raw || '')
        .toLowerCase()
        .replace(/\.md$/, '')
        .replace(/^read[_\s-]+/, '')
        .replace(/[_\s-]+skill$/, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

type SkillResolution =
    | { status: 'found'; skill: SkillMeta }
    | { status: 'ambiguous'; candidates: SkillMeta[] }
    | { status: 'not_found' };

/** Forgiving match for small models, but never guesses between multiple matches. */
export function resolveSkill(query: string): SkillResolution {
    const key = normalizeSkillKey(query);
    if (!key) return { status: 'not_found' };

    const all: SkillMeta[] = [...TOGGLEABLE_TOOLS, ...BUILTIN_SKILLS];
    const exact = all.find(
        (s) => s.id === key || normalizeSkillKey(s.label) === key || normalizeSkillKey(s.skillFile || '') === key
    );
    if (exact) return { status: 'found', skill: exact };

    const partial = all.filter((s) => {
        const hay = [s.id, normalizeSkillKey(s.label)];
        return hay.some((h) => h.includes(key) || (h.length >= 4 && key.includes(h)));
    });
    if (partial.length === 1) return { status: 'found', skill: partial[0] };
    if (partial.length > 1) return { status: 'ambiguous', candidates: partial };
    return { status: 'not_found' };
}

export function getSkillBody(skill: { skillFile?: string }): string | null {
    const raw = skill.skillFile ? SKILL_REGISTRY[skill.skillFile] : undefined;
    if (!raw) return null;
    const body = raw.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return body.length > MAX_SKILL_CHARS ? body.slice(0, MAX_SKILL_CHARS) + '\n…[skill truncated]' : body;
}

export function getLoadableSkills(): SkillMeta[] {
    return [
        ...TOGGLEABLE_TOOLS.filter((s) => Boolean(s.skillFile && SKILL_REGISTRY[s.skillFile])),
        ...BUILTIN_SKILLS.filter((s) => Boolean(SKILL_REGISTRY[s.skillFile])),
    ];
}
