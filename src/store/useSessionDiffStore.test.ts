import { beforeEach, describe, expect, it } from 'vitest';
import {
  computeUnifiedDiff,
  normalizeSessionDiffPath,
  parseUnifiedDiffLines,
  useSessionDiffStore,
} from './useSessionDiffStore';

describe('useSessionDiffStore & unified diff utilities', () => {
  beforeEach(() => {
    useSessionDiffStore.getState().clearSession('s1');
  });

  it('computes accurate additions, deletions, and line-numbered unified diff', () => {
    const before = 'alpha\nbeta\ngamma\ndelta\n';
    const after = 'alpha\nbeta updated\ngamma\nepsilon\ndelta\n';
    const diff = computeUnifiedDiff(before, after, 'src/demo.ts');

    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(1);
    expect(diff.diffText).toContain('--- a/src/demo.ts');
    expect(diff.diffText).toContain('+++ b/src/demo.ts');

    const parsed = parseUnifiedDiffLines(diff.diffText);
    expect(parsed.some((line) => line.type === 'del' && line.text === 'beta')).toBe(true);
    expect(parsed.some((line) => line.type === 'add' && line.text === 'beta updated')).toBe(true);
    expect(parsed.some((line) => line.type === 'add' && line.text === 'epsilon')).toBe(true);
  });

  it('preserves initial pre-edit baseline across repeated edits in the same session', () => {
    const store = useSessionDiffStore.getState();
    store.recordChange('s1', {
      path: 'src/app.ts',
      kind: 'modified',
      beforeText: 'const x = 1;\n',
      afterText: 'const x = 2;\n',
    });
    store.recordChange('s1', {
      path: 'src/app.ts',
      kind: 'modified',
      beforeText: 'const x = 2;\n',
      afterText: 'const x = 3;\n',
    });

    const entry = useSessionDiffStore.getState().bySession['s1']?.['src/app.ts'];
    expect(entry?.beforeText).toBe('const x = 1;\n');
    expect(entry?.afterText).toBe('const x = 3;\n');
    expect(entry?.additions).toBe(1);
    expect(entry?.deletions).toBe(1);
  });

  it('keeps created status if a newly created file is subsequently edited', () => {
    const store = useSessionDiffStore.getState();
    store.recordChange('s1', {
      path: 'src/new.ts',
      kind: 'created',
      beforeText: '',
      afterText: 'export const a = 1;\n',
    });
    store.recordChange('s1', {
      path: 'src/new.ts',
      kind: 'modified',
      beforeText: 'export const a = 1;\n',
      afterText: 'export const a = 2;\n',
    });

    const entry = useSessionDiffStore.getState().bySession['s1']?.['src/new.ts'];
    expect(entry?.kind).toBe('created');
    expect(entry?.beforeText).toBe('');
    expect(entry?.afterText).toBe('export const a = 2;\n');
  });

  it('normalizes Windows absolute and backslash paths relative to the active folder root', () => {
    expect(
      normalizeSessionDiffPath('c:\\Users\\Dev\\Proj\\src\\App.tsx', 'C:\\Users\\Dev\\Proj\\')
    ).toBe('src/App.tsx');
    expect(normalizeSessionDiffPath('.\\src\\utils\\a.ts')).toBe('src/utils/a.ts');
    expect(
      normalizeSessionDiffPath('D:\\External\\notes.txt', 'C:\\Users\\Dev\\Proj')
    ).toBe('D:/External/notes.txt');
    expect(
      normalizeSessionDiffPath('C:\\Users\\Dev\\Proj\\\\src\\App.tsx', '  C:\\Users\\Dev\\Proj\\  ')
    ).toBe('src/App.tsx');
    expect(normalizeSessionDiffPath('././src/a.ts')).toBe('src/a.ts');
  });

  it('removes empty session maps when dropping the last change', () => {
    const store = useSessionDiffStore.getState();
    store.recordChange('s1', {
      path: 'only.ts',
      kind: 'modified',
      beforeText: 'a\n',
      afterText: 'b\n',
    });
    store.dropChange('s1', 'only.ts');
    expect('s1' in useSessionDiffStore.getState().bySession).toBe(false);

    const beforeClear = useSessionDiffStore.getState().bySession;
    store.clearSession('missing');
    expect(useSessionDiffStore.getState().bySession).toBe(beforeClear);
  });
});
