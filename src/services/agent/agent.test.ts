/**
 * Auto-skill system: catalog size, forgiving resolution, once-per-turn loading,
 * loop guard, and output caps — the properties that keep small models from
 * looping and keep token cost bounded.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_TOOL_OUTPUT_CHARS,
  truncateToolOutput,
  type AgentToolContext,
} from './toolRegistry';
import { MAX_SKILLS_PER_TURN, readSkillTool } from './tools/readSkillTool';
import { getLoadableSkills } from '../skills';
import { seedCarriedContext } from './carriedContext';

const ctx = (turn: Map<string, unknown>): AgentToolContext => ({
  turn,
  env: { pinnedSkillIds: [] },
});

describe('read_skill tool', () => {
  it('returns the body once, then only a short pointer', async () => {
    const turn = new Map<string, unknown>();
    const first = await readSkillTool.execute({ skill: 'charts_diagrams' }, ctx(turn));
    expect(first.output).toContain('# Diagrams & Charts');
    expect(first.madeProgress).not.toBe(false);

    const again = await readSkillTool.execute({ skill: 'read_charts_diagrams_skill.md' }, ctx(turn));
    expect(again.output).toContain('already loaded');
    expect(again.output.length).toBeLessThan(first.output.length / 2);
    expect(again.madeProgress).toBe(false);
  });

  it(`caps loaded skills at ${MAX_SKILLS_PER_TURN} per turn`, async () => {
    const turn = new Map<string, unknown>();
    const ids = getLoadableSkills().map((s) => s.id);
    const seedCount = Math.max(0, MAX_SKILLS_PER_TURN - 1);
    turn.set(
      'loadedSkillIds',
      new Set(Array.from({ length: seedCount }, (_, i) => `synthetic-skill-${i}`))
    );
    const lastAllowed = await readSkillTool.execute({ skill: ids[0] }, ctx(turn));
    expect(lastAllowed.madeProgress).not.toBe(false);
    const over = await readSkillTool.execute({ skill: ids[1] }, ctx(turn));
    expect(over.output).toContain('Skill limit reached');
    expect(over.madeProgress).toBe(false);
  });

  it('points a carried skill at the context block without spending the turn cap', async () => {
    const turn = new Map<string, unknown>();
    seedCarriedContext(turn, {
      skills: ['charts_diagrams'],
      workspaceFiles: [],
      projectFiles: [],
    });

    const repeated = await readSkillTool.execute({ skill: 'charts_diagrams' }, ctx(turn));
    expect(repeated.output).toContain('already loaded in this chat');
    expect(repeated.madeProgress).toBe(false);

    const fresh = await readSkillTool.execute({ skill: 'math_diagrams' }, ctx(turn));
    expect(fresh.output).toContain('[Skill:');
    expect(fresh.madeProgress).not.toBe(false);
  });
});

describe('tool output cap', () => {
  it('truncates oversized results', () => {
    const big = 'x'.repeat(MAX_TOOL_OUTPUT_CHARS + 500);
    const out = truncateToolOutput(big);
    expect(out.length).toBeLessThan(big.length);
    expect(out).toContain('output truncated');
    expect(truncateToolOutput('short')).toBe('short');
  });
});
