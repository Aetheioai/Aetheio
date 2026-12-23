import { describe, it, expect } from 'vitest';
import { lexMarkdown, splitLines, splitTableRow } from './lexer';
import type { FenceBlock, TableBlock, ListBlock, DisplayMathBlock } from './types';

const kinds = (text: string) => lexMarkdown(text).blocks.map((block) => block.kind);
const firstFence = (text: string) => lexMarkdown(text).blocks.find((b) => b.kind === 'fence') as FenceBlock;

describe('splitLines', () => {
  it('returns no lines for empty input', () => {
    expect(splitLines('')).toEqual([]);
  });

  it('excludes the terminator from text but keeps offsets contiguous', () => {
    const lines = splitLines('a\r\nb\nc');
    expect(lines.map((l) => l.text)).toEqual(['a', 'b', 'c']);
    expect(lines[0].end).toBe(lines[1].start);
    expect(lines[1].end).toBe(lines[2].start);
    expect(lines[2].end).toBe(6);
  });
});

describe('block kinds', () => {
  it('folds a run of blank lines into one block', () => {
    const doc = lexMarkdown('a\n\n\n\nb');
    const blank = doc.blocks.find((b) => b.kind === 'blank');
    expect(blank && 'count' in blank ? blank.count : 0).toBe(3);
  });

  it('keeps a table together and reports its column count', () => {
    const doc = lexMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |');
    const table = doc.blocks[0] as TableBlock;
    expect(table.kind).toBe('table');
    expect(table.columnCount).toBe(2);
    expect(table.delimiterIndex).toBe(1);
  });

  it('does not invent a table from prose containing a single pipe', () => {
    expect(kinds('Use the pipe | operator here\nand another | pipe here')).toEqual(['paragraph']);
  });
});

describe('fences', () => {
  it('records the full info string including title meta', () => {
    const fence = firstFence('```tsx title="App.tsx"\nconst a = 1;\n```');
    expect(fence.closed).toBe(true);
    expect(fence.info).toBe('tsx title="App.tsx"');
    expect(fence.lang).toBe('tsx');
  });

  it('points infoStart/infoEnd at the language token only', () => {
    const text = '```tsx title="App.tsx"\nx\n```';
    const fence = firstFence(text);
    expect(text.slice(fence.infoStart, fence.infoEnd)).toBe('tsx');
  });

  it('closes a fence that is indented by four spaces', () => {
    const fence = firstFence('```js\nconst a = 1;\n    ```');
    expect(fence.closed).toBe(true);
  });

  it('does not let an inner triple fence close a four-backtick fence', () => {
    const fence = firstFence('````md\n```js\nx\n```\n````');
    expect(fence.closed).toBe(true);
    expect(fence.markerLen).toBe(4);
    expect(fence.bodyStart).toBe(7);
  });

  it('never closes a backtick fence with tildes', () => {
    const fence = firstFence('```js\nx\n~~~');
    expect(fence.closed).toBe(false);
  });

  it('marks an unterminated fence as open rather than guessing', () => {
    const fence = firstFence('```python\ndef f():\n    pass');
    expect(fence.closed).toBe(false);
    expect(fence.closeLine).toBeNull();
  });

  it('treats an unclosed fence with interior blank lines as one block', () => {
    const doc = lexMarkdown('```chart\n{"type": "bar",\n\n"data": [1, 2');
    expect(doc.blocks).toHaveLength(1);
    expect(doc.boundaries).toEqual([]);
  });

  it('does not open a fence on an inline backtick span', () => {
    expect(kinds('run `npm i` then stop')).toEqual(['paragraph']);
  });
});

describe('display math', () => {
  it('treats a $$ block as opaque, interior blank lines included', () => {
    const doc = lexMarkdown('$$\nx = 1\n\ny = 2\n$$');
    const math = doc.blocks[0] as DisplayMathBlock;
    expect(math.kind).toBe('displayMath');
    expect(math.closed).toBe(true);
    expect(doc.blocks).toHaveLength(1);
  });

  it('closes a single-line $$x$$ block on the same line', () => {
    const math = lexMarkdown('$$E = mc^2$$').blocks[0] as DisplayMathBlock;
    expect(math.closed).toBe(true);
    expect(math.closeLineInline).toBe(true);
  });

  it('leaves a lone $$ unclosed at EOF', () => {
    const math = lexMarkdown('$$\nx = 1').blocks[0] as DisplayMathBlock;
    expect(math.closed).toBe(false);
  });

  it('lets a bare $$ end a running paragraph', () => {
    // The canonical weak-model shape: an intro line, then `$$` on its own line.
    // While the paragraph scanner did not treat `$$` as a block start, the
    // opener was absorbed into the paragraph, so no display-math block existed
    // and the "close before the heading" repair could never fire. The block is
    // still unclosed here — deciding where it really ends is the repair's job.
    const doc = lexMarkdown('The formula:\n$$\nE = mc^2\n## Why it matters');
    expect(kinds('The formula:\n$$\nE = mc^2\n## Why it matters')).toEqual(['paragraph', 'displayMath']);
    const math = doc.blocks[1] as DisplayMathBlock;
    expect(math.closed).toBe(false);
    expect(math.startLine).toBe(1);
  });

  it('still keeps a price inside the paragraph it belongs to', () => {
    expect(kinds('It costs\n$$5 for a coffee')).toEqual(['paragraph']);
  });

  it('ignores $$ inside a fence', () => {
    const doc = lexMarkdown('```bash\nkill -9 $$\n```');
    expect(doc.blocks).toHaveLength(1);
    expect(doc.blocks[0].kind).toBe('fence');
  });
});

describe('lists', () => {
  it('records the absolute marker and content offsets', () => {
    const text = '  - one';
    const list = lexMarkdown(text).blocks[0] as ListBlock;
    expect(text.slice(list.items[0].markerStart, list.items[0].markerStart + 1)).toBe('-');
    expect(text.slice(list.items[0].contentStart)).toBe('one');
  });

  it('treats a blank line as the end of the list, for prefix stability', () => {
    expect(kinds('- a\n\n- b')).toEqual(['list', 'blank', 'list']);
  });

  it('ends a list at a heading', () => {
    expect(kinds('- a\n## H')).toEqual(['list', 'heading']);
  });
});

describe('boundaries', () => {
  it('emits one boundary per completed block followed by a blank line', () => {
    const doc = lexMarkdown('Para one.\n\nPara two.\n\nPara three');
    expect(doc.boundaries).toEqual([11, 22]);
  });

  it('emits no boundary inside an open fence', () => {
    const doc = lexMarkdown('Intro.\n\n```chart\n{"a": 1,\n\n"b": 2');
    expect(doc.boundaries).toEqual([8]);
  });

  it('preserves CRLF offsets', () => {
    const text = 'Para one.\r\n\r\nPara two';
    const doc = lexMarkdown(text);
    expect(doc.boundaries).toEqual([13]);
    expect(text.slice(0, 13)).toBe('Para one.\r\n\r\n');
  });
});

describe('splitTableRow', () => {
  it('keeps escaped pipes inside a cell', () => {
    expect(splitTableRow('| a \\| b | or |').cells).toEqual(['a \\| b', 'or']);
  });

  it('keeps a pipe inside inline math in the cell', () => {
    expect(splitTableRow('| $|x|$ | norm |').cells).toEqual(['$|x|$', 'norm']);
  });

  it('keeps a pipe inside a code span in the cell', () => {
    expect(splitTableRow('| `a|b` | op |').cells).toEqual(['`a|b`', 'op']);
  });
});
