import type { AgentTool, AgentToolContext, AgentToolResult } from '../toolRegistry';
import { getLoadableSkills, getSkillBody, resolveSkill } from '../../skills';
import { carriedSkillIds } from '../carriedContext';

export const MAX_SKILLS_PER_TURN = 8;
const LOADED_KEY = 'loadedSkillIds';

function loadedSet(ctx: AgentToolContext): Set<string> {
    // Without turn state (direct calls, tests) there is nothing to dedupe against.
    if (!ctx.turn) return new Set();
    let set = ctx.turn.get(LOADED_KEY) as Set<string> | undefined;
    if (!set) {
        set = new Set();
        ctx.turn.set(LOADED_KEY, set);
    }
    return set;
}

/** Models emit `{skill}`, `{name}`, `{id}`, or a bare string — take any. */
function extractSkillQuery(args: any): string {
    if (typeof args === 'string') return args;
    for (const key of ['skill', 'name', 'id', 'skill_name']) {
        if (typeof args?.[key] === 'string' && args[key].trim()) return args[key];
    }
    return '';
}

export const readSkillTool: AgentTool = {
    name: 'read_skill',
    countsTowardBudget: false,
    getDefinition: () => {
        const skills = getLoadableSkills();
        if (skills.length === 0) return null;
        return {
            type: 'function',
            function: {
                name: 'read_skill',
                description:
                    'Load one specialist skill by catalog id when a request matches. Skip skills already loaded in context.',
                parameters: {
                    type: 'object',
                    properties: {
                        skill: {
                            type: 'string',
                            enum: skills.map((s) => s.id).sort(),
                            description: 'Skill id exactly as listed in the catalog.',
                        },
                    },
                    required: ['skill'],
                },
            },
        };
    },
    execute(args, ctx): AgentToolResult {
        const query = extractSkillQuery(args);
        const resolution = resolveSkill(query);

        if (resolution.status === 'not_found') {
            // Repeating the whole catalog here made this error long and noisy;
            // the same ids are already listed in the skills section.
            return {
                output: `No skill matches "${query}". Use one exact id from the skills catalog in your instructions, or answer without a skill.`,
                uiSummary: 'Skill not found',
                madeProgress: false,
                failed: true,
            };
        }
        if (resolution.status === 'ambiguous') {
            const options = resolution.candidates.map((s) => s.id).join(', ');
            return {
                output: `"${query}" matches several skills: ${options}. Call read_skill again with ONE exact id.`,
                uiSummary: 'Skill ambiguous',
                madeProgress: false,
                failed: true,
            };
        }

        const { skill } = resolution;
        const loaded = loadedSet(ctx);
        if (loaded.has(skill.id)) {
            return {
                output: `Skill "${skill.id}" is already loaded earlier in this reply — its instructions are above. Apply them and write the answer now.`,
                uiSummary: `${skill.label} (already loaded)`,
                madeProgress: false,
            };
        }
        // Carried from an earlier turn by the CONTEXT ALREADY LOADED block. It
        // is not counted against this turn's cap — a chat that already used a
        // skill must still be able to load a different one.
        if (carriedSkillIds(ctx.turn).has(skill.id.toLowerCase())) {
            return {
                output:
                    `Skill "${skill.id}" is already loaded in this chat — its instructions are above. ` +
                    'Apply them and write the answer now; do not call read_skill for it again.',
                uiSummary: `${skill.label} (already loaded)`,
                madeProgress: false,
            };
        }
        if (loaded.size >= MAX_SKILLS_PER_TURN) {
            return {
                output: `Skill limit reached (${MAX_SKILLS_PER_TURN} per reply). Answer using the skills already loaded.`,
                uiSummary: 'Skill limit reached',
                madeProgress: false,
                failed: true,
            };
        }
        const body = getSkillBody(skill);
        if (!body) {
            return { output: `Skill "${skill.id}" has no instructions available. Answer without it.`, uiSummary: 'Skill unavailable', madeProgress: false, failed: true };
        }

        loaded.add(skill.id);
        return {
            output:
                `[Skill: ${skill.label}]\n${body}\n\n` +
                `[End of skill] Apply these instructions and write the complete answer for the user. Do not call read_skill for this skill again or mention the skill to the user.`,
            uiSummary: `Loaded ${skill.label}`,
        };
    },
};
