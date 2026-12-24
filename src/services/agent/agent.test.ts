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
import { readSkillTool } from './tools/readSkillTool';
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

    const again = await readSkillTool.execute({ skill: 'read_charts_diagrams_skill.md' }, ctx(turn));
    expect(again.output).toContain('already loaded');
    expect(again.output.length).toBeLessThan(first.output.length / 2);
  });

  it('loads every skill in the catalog without a per-turn cap', async () => {
    const turn = new Map<string, unknown>();
    for (const skill of getLoadableSkills()) {
      const result = await readSkillTool.execute({ skill: skill.id }, ctx(turn));
      expect(result.output).toContain('[Skill:');
    }
  });

  it('points a carried skill at the context block instead of reloading it', async () => {
    const turn = new Map<string, unknown>();
    seedCarriedContext(turn, {
      skills: ['charts_diagrams'],
      workspaceFiles: [],
      projectFiles: [],
    });

    const repeated = await readSkillTool.execute({ skill: 'charts_diagrams' }, ctx(turn));
    expect(repeated.output).toContain('already loaded in this chat');

    const fresh = await readSkillTool.execute({ skill: 'math_diagrams' }, ctx(turn));
    expect(fresh.output).toContain('[Skill:');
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
