import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../../types';

const getProjectFile = vi.fn();

vi.mock('../../localFileService', () => ({
  localFileService: { getProjectFile: (...args: any[]) => getProjectFile(...args) },
}));

import { readProjectFileTool } from './readProjectFileTool';
import { useProjectStore } from '../../../store/useProjectStore';
import { seedCarriedContext } from '../carriedContext';

const baseProject: Project = {
  id: 'project-1',
  userId: 'user-1',
  name: 'Project',
  objective: 'Objective',
  instructions: 'Instructions',
  files: [
    { id: 'file-1', name: 'notes.md', type: 'text/markdown', size: 20, createdAt: 1 },
  ],
  createdAt: 1,
  updatedAt: 1,
};

describe('readProjectFileTool', () => {
  beforeEach(() => {
    getProjectFile.mockReset();
    useProjectStore.setState({ projects: [baseProject] });
  });

  afterEach(() => {
    useProjectStore.setState({ projects: [] });
  });

  it('is offered whenever the active project exists so adding files mid-chat keeps tools cache-stable', () => {
    expect(readProjectFileTool.getDefinition({ pinnedSkillIds: [], projectId: 'project-1' })).not.toBeNull();
    expect(readProjectFileTool.getDefinition({ pinnedSkillIds: [], projectId: 'missing' })).toBeNull();
    useProjectStore.setState({
      projects: [{ ...baseProject, files: [] }],
    });
    expect(readProjectFileTool.getDefinition({ pinnedSkillIds: [], projectId: 'project-1' })).not.toBeNull();
    expect(readProjectFileTool.getDefinition({ pinnedSkillIds: [] })).toBeNull();
  });

  it('returns text content marked as untrusted data', async () => {
    getProjectFile.mockResolvedValue({ base64: 'aGVsbG8=', textContent: 'hello notes' });
    const result = await readProjectFileTool.execute(
      { file_name: 'notes.md' },
      { env: { pinnedSkillIds: [], projectId: 'project-1' } }
    );
    expect(result.output).toContain('hello notes');
    expect(result.output).toContain('<untrusted_project_file');
    expect(result.uiSummary).toBe('Read notes.md');
  });

  it('answers a redundant read with a pointer to the carried copy', async () => {
    getProjectFile.mockResolvedValue({ base64: 'aGVsbG8=', textContent: 'hello notes' });
    const turn = new Map();
    seedCarriedContext(turn, {
      skills: [],
      workspaceFiles: [],
      projectFiles: ['notes.md'],
    });

    const result = await readProjectFileTool.execute(
      { file_name: 'notes.md' },
      { turn, env: { pinnedSkillIds: [], projectId: 'project-1' } }
    );
    expect(result.output).toContain('already loaded in this chat');
    expect(result.madeProgress).toBe(false);
    expect(getProjectFile).not.toHaveBeenCalled();
  });

  it('caps large unnumbered single-line files via the fast-path byte ceiling', async () => {
    const hugeSingleLine = 'x'.repeat(150_000);
    getProjectFile.mockResolvedValue({ base64: '', textContent: hugeSingleLine });

    const res = await readProjectFileTool.execute(
      { file_name: 'notes.md' },
      { env: { pinnedSkillIds: [], projectId: 'project-1' } }
    );
    expect(res.output).toContain('[truncated]');
    expect(res.output.length).toBeLessThanOrEqual(120_200);
  });

  it('caps large project files at 400 lines by default and supports start_line/limit slicing', async () => {
    const bigText = Array.from({ length: 500 }, (_, i) => `row ${i + 1}`).join('\n');
    getProjectFile.mockResolvedValue({ base64: '', textContent: bigText });

    const defaultRes = await readProjectFileTool.execute(
      { file_name: 'notes.md' },
      { env: { pinnedSkillIds: [], projectId: 'project-1' } }
    );
    expect(defaultRes.output).toContain('[Showing lines 1-400 of 500. Pass start_line=401 to read more.]');

    const sliceRes = await readProjectFileTool.execute(
      { file_name: 'notes.md', start_line: 401, limit: 10 },
      { env: { pinnedSkillIds: [], projectId: 'project-1' } }
    );
    expect(sliceRes.output).toContain('401: row 401');
    expect(sliceRes.output).toContain('[Showing lines 401-410 of 500. Pass start_line=411 to read more.]');
  });
});
