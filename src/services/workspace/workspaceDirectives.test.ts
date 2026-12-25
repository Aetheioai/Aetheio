import { describe, expect, it } from 'vitest';
import {
  extractWorkspaceDirectivePaths,
  workspaceDirectivePath,
  workspacePathFromInput,
} from './workspaceDirectives';

describe('workspace display directives', () => {
  it('accepts the scheme, Pi absolute paths and plain relative paths', () => {
    expect(workspaceDirectivePath('workspace://data/revenue.png')).toBe('data/revenue.png');
    expect(workspaceDirectivePath('workspace:///data/revenue.png')).toBe('data/revenue.png');
    expect(workspaceDirectivePath('workspace:/data/revenue.png')).toBe('data/revenue.png');
    expect(workspaceDirectivePath('workspace://data/revenue%20chart.png')).toBe(
      'data/revenue chart.png'
    );
    expect(workspacePathFromInput('/workspace/projects/app/index.html')).toBe(
      'projects/app/index.html'
    );
    expect(workspacePathFromInput('notes/plan.md')).toBe('notes/plan.md');
  });

  it('rejects traversal, drives, internal folders and non-workspace URLs', () => {
    expect(workspaceDirectivePath('workspace://../../secret.txt')).toBeNull();
    expect(workspaceDirectivePath('workspace://C:/Windows/system.ini')).toBeNull();
    expect(workspaceDirectivePath('workspace:///C:/Windows/system.ini')).toBeNull();
    expect(workspaceDirectivePath('workspace:///\\server\\share\\file.txt')).toBeNull();
    expect(workspaceDirectivePath('workspace://.aetheio-trash/old.png')).toBeNull();
    expect(workspaceDirectivePath('workspace://.AETHEIO-trash/old.png')).toBeNull();
    expect(workspaceDirectivePath('https://example.com/chart.png')).toBeNull();
    expect(workspaceDirectivePath('workspace://')).toBeNull();
  });

  it('extracts markdown images, links, autolinks and raw HTML attributes', () => {
    const markdown = [
      'Before',
      '',
      '![Revenue](workspace://data/revenue.png)',
      '',
      '![Chart](<workspace://data/my chart.png>)',
      '',
      '[Dashboard](workspace://projects/dashboard/index.html)',
      '',
      '<workspace://notes/summary.md>',
      '',
      '<img src="workspace://assets/logo\'s.svg" />',
      '',
      '<img src="workspace://assets/mismatched.svg\' />',
      '',
      'After',
    ].join('\n');

    expect([...extractWorkspaceDirectivePaths(markdown)].sort()).toEqual([
      "assets/logo's.svg",
      'data/my chart.png',
      'data/revenue.png',
      'notes/summary.md',
      'projects/dashboard/index.html',
    ]);
  });

  it('ignores examples inside fenced and inline code', () => {
    const markdown = [
      '````md',
      '```',
      '![Nested](workspace://data/nested-example.png)',
      '```',
      '![Example](workspace://data/not-displayed.png)',
      '````',
      '',
      '`![Example](workspace://notes/also-not-displayed.md)`',
      '',
      '![Real](workspace://data/real.png)',
    ].join('\n');

    expect([...extractWorkspaceDirectivePaths(markdown)]).toEqual(['data/real.png']);
  });
});
