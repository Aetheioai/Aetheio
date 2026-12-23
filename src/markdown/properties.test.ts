import { describe, it, expect } from 'vitest';
import { prepareMarkdownForChat, prepareMarkdownForChatIncremental } from '../components/MarkdownRenderers';
import { createPipelineState } from './incremental';
import { splitStreamingMarkdown } from './stream';

const CORPUS: string[] = [
  'A single paragraph with no markdown at all.',
  '## Heading\n\nBody text.\n\n### Sub\n\nMore body.',
  '# Title\n\nBody.',
  '#Title\n\nBody.',
  '| A | B |\n| 1 | 2 |\n\nAfter the table.',
  '| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |',
  '| Quantity | Formula |\n| Kinetic | $E_k = \\frac{1}{2}mv^2$ |',
  'Name | Score\nAna | 92',
  '- one\n- two\n- three',
  '    - indented one\n    - indented two',
  '1) first\n2) second',
  '-one\n-two',
  '> [!NOTE]\n> Quoted note.',
  '```tsx title="App.tsx"\nconst a = 1;\n```',
  '```python\ndef f(x):\n    return x + 1\n```',
  '```\nSome prose that was fenced for no reason at all.\n\nSecond paragraph of it.\n```',
  '```latex\n$$E = mc^2$$\n```',
  '```merimaid\nflowchart LR\n  A-->B\n```',
  '```json\n{"type": "bar", "data": [{"name": "A", "value": 1}]}\n```',
  '````md\n```js\nx\n```\n````',
  '~~~js\nconst a = 1;\n~~~',
  '```javascript\nconst total = items.reduce((a, b) => a + b, 0);\n',
  '$$\nx = 1\n\ny = 2\n$$',
  '$$ \\begin{aligned}\nE &= mc^2\\\\\n\\end{aligned}$$',
  'Intro.\n\n$$ \\begin{aligned}\nE &= mc^2\\\\\n\n### Next\nBody.',
  'It costs $5 and $10.',
  'Run `npm install` then open `src/App.tsx`.',
  'a<br><br><br><br>b',
  '<details>\n<summary>More</summary>\n\nInner body.\n\n</details>',
  'Para one.\r\n\r\nPara two.\r\n',
  '\uFEFFa\u200Bb\u202Ec',
  'Para one.\n\nPara two.\n\nPara three',
  '- a\n\n- b\n\n- c',
  '## H\nBody without a blank line.\n\nNext.',
  '```bash\nkill -9 $$\n```\n\n## Next\nBody.',
  '1. First\n   continuation\n2. Second',
];

/** Every prefix length worth checking, thinned so the suite stays fast. */
function prefixLengths(text: string): number[] {
  const lengths: number[] = [];
  for (let i = 0; i <= text.length; i += 7) lengths.push(i);
  if (lengths[lengths.length - 1] !== text.length) lengths.push(text.length);
  return lengths;
}

describe('prefix stability', () => {
  it('never re-slices an earlier segment as the message grows', () => {
    for (const document of CORPUS) {
      const full = splitStreamingMarkdown(document).segments;

      for (const length of prefixLengths(document)) {
        const prefix = document.slice(0, length);
        const part = splitStreamingMarkdown(prefix);

        expect(
          full.slice(0, part.segments.length),
          `prefix ${length} of ${JSON.stringify(document.slice(0, 24))}`
        ).toEqual(part.segments);

        expect(part.segments.join('') + part.tail).toBe(prefix);
      }
    }
  });

  it('never splits a list or a table mid-block', () => {
    const list = splitStreamingMarkdown('- a\n- b\n- c');
    expect(list.segments).toEqual([]);

    const table = splitStreamingMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |');
    expect(table.segments).toEqual([]);
  });
});

describe('idempotence', () => {
  it('produces the same output when run twice', () => {
    for (const document of CORPUS) {
      const once = prepareMarkdownForChat(document);
      const twice = prepareMarkdownForChat(once);
      expect(twice, JSON.stringify(document.slice(0, 40))).toBe(once);
    }
  });
});

describe('incremental equals batch', () => {
  it('keeps an open fence verdict stable while the tail grows', () => {
    const first =
      '```\n- First point\n- Second point\n- Third point that is long enough to push the body over one hundred and twenty characters total\n';
    const grown = `${first}\nconst x = 1;`;

    const frameOne = prepareMarkdownForChatIncremental(first, true, createPipelineState());
    const frameTwo = prepareMarkdownForChatIncremental(grown, true, frameOne.state);

    expect(frameOne.output).not.toContain('```');
    expect(frameTwo.output).not.toContain('```');
  });

  it('matches the batch pipeline at every growth step', () => {
    for (const document of CORPUS) {
      const state = createPipelineState();

      for (const length of prefixLengths(document)) {
        const prefix = document.slice(0, length);
        const result = prepareMarkdownForChatIncremental(prefix, true, state);
        const batch = prepareMarkdownForChat(prefix, true);
        expect(result.output, `prefix ${length} of ${JSON.stringify(document.slice(0, 24))}`).toBe(batch);
        // The state is threaded through, so the next step reuses segments.
        Object.assign(state, result.state);
      }
    }
  });

  it('resets when the text is edited rather than appended to', () => {
    const state = createPipelineState();
    prepareMarkdownForChatIncremental('First version.', true, state);
    const edited = prepareMarkdownForChatIncremental('Second version.', false, state);
    expect(edited.output).toBe(prepareMarkdownForChat('Second version.', false));
  });
});

describe('fuzz', () => {
  const TOKENS = [
    '```', '~~~', '````', '$$', '|', '| --- |', '#', '## ', '- ', '1) ', '    ',
    '<br>', '$', '\n', '\n\n', '\n\n\n', 'text', '```ts', '```mermaid', '>', '[!NOTE]',
    '\u200B', '\r\n', '\\frac{1}{2}', '`code`', '<details>', '</details>', '**bold**',
  ];

  function seeded(seed: number): () => number {
    let value = seed >>> 0;
    return () => {
      value = (value * 1664525 + 1013904223) >>> 0;
      return value / 0x100000000;
    };
  }

  it('never throws, stays linear in time and does not explode the text', () => {
    const random = seeded(0x5eed);
    const budget = 40;
    // The point of this bound is "no catastrophic backtracking", not "fast on
    // an idle machine". A 40-token document is a few hundred characters, so a
    // pathological regex blows up by seconds, not milliseconds; 60 ms per
    // document was tight enough to fail under full-suite CPU contention while
    // still passing in isolation. 400 ms still catches a real blowup.
    const perDocumentBudgetMs = 400;

    for (let round = 0; round < 120; round += 1) {
      let document = '';
      const tokenCount = 1 + Math.floor(random() * budget);
      for (let i = 0; i < tokenCount; i += 1) {
        document += TOKENS[Math.floor(random() * TOKENS.length)];
      }

      const started = performance.now();
      const output = prepareMarkdownForChat(document, round % 2 === 0);
      const elapsed = performance.now() - started;

      expect(typeof output).toBe('string');
      expect(elapsed).toBeLessThan(perDocumentBudgetMs);
      expect(output.length).toBeLessThan(Math.max(document.length * 4, 64));
    }
  });
});
