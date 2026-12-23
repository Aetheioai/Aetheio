import { describe, it, expect } from 'vitest';
import { prepareMarkdownForChat } from '../components/MarkdownRenderers';
import { prepareMarkdownIncremental, createPipelineState } from './incremental';
import { prepareMarkdownDocument } from './pipeline';
import { canonicalWidgetTag, detectJsonWidget } from './repairs/widgets';

const prepare = (text: string, streaming = false) => prepareMarkdownForChat(text, streaming);
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe('fence repair', () => {
  it('does not append a stray fence to a titled fence', () => {
    const md = '```tsx title="App.tsx"\nconst a = 1;\n```';
    const out = prepare(md);
    expect(count(out, '```')).toBe(2);
    expect(out).toContain('title="App.tsx"');
  });

  it('does not append a stray $$ for a dollar inside a bash fence', () => {
    const md = '```bash\nkill -9 $$\n```\n\n## Next\nBody.';
    const out = prepare(md);
    expect(count(out, '$$')).toBe(1);
    expect(out).toContain('## Next');
  });

  it('closes an unterminated code fence exactly once on the final pass', () => {
    const md = '```python\ndef f():\n    return 1';
    expect(count(prepare(md), '```')).toBe(2);
    // Streaming never force-closes: that is what produced stray fences.
    expect(count(prepare(md, true), '```')).toBe(1);
  });

  it('unwraps an unterminated untagged fence holding prose', () => {
    const prose = 'Hi Ana, thanks for the invite.\n\nWould Thursday work instead? I can be flexible.';
    const out = prepare(`\`\`\`\n${prose}`);
    expect(out).not.toContain('```');
    expect(out).toContain('Would Thursday work instead?');
  });

  it('unwraps a ```latex equation into real display math', () => {
    const out = prepare('```latex\n$$E = mc^2$$\n```');
    expect(out).not.toContain('```');
    expect(out).toContain('$$E = mc^2$$');
  });

  it('unwraps a ```markdown fence holding only a list', () => {
    const out = prepare('```markdown\n- one\n- two\n```');
    expect(out).not.toContain('```');
    expect(out).toContain('- one');
  });

  it('unwraps a ```markdown wrapper holding prose and a code block', () => {
    const md = '```markdown\nHere is the code you asked for.\n\n```ts\nconst x = 1;\n```\n\nIt returns one.\n```';
    const out = prepare(md);
    expect(out).not.toContain('```markdown');
    expect(out).toContain('```ts');
    expect(out.trim().endsWith('It returns one.')).toBe(true);
  });

  it('unwraps an untagged wrapper around a fenced code block', () => {
    const md = '```\nHere is the code you asked for.\n\n```ts\nconst x = 1;\n```\n\nIt returns one.\n```';
    const out = prepare(md);
    expect(out.startsWith('Here is the code')).toBe(true);
    expect(out).toContain('```ts');
    expect(out.trim().endsWith('It returns one.')).toBe(true);
  });

  it('leaves a markdown fence holding only code as code', () => {
    const out = prepare('```markdown\nconst x = 1;\n```');
    expect(out.startsWith('```markdown')).toBe(true);
  });

  it('closes a fence that is indented by four spaces', () => {
    const out = prepare('```js\nconst a = 1;\n    ```\n\nAfter.');
    expect(out).toContain('After.');
    expect(count(out, '```')).toBe(2);
  });

  it('keeps a four-backtick fence containing triple backticks intact', () => {
    const md = '````md\n```js\nx\n```\n````';
    expect(prepare(md)).toBe(md);
  });
});

describe('table repair', () => {
  it('inserts the missing delimiter row', () => {
    expect(prepare('| A | B |\n| 1 | 2 |')).toContain('| --- | --- |');
  });

  it('pads a ragged row', () => {
    const out = prepare('| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |');
    expect(out.split('\n')[2]).toBe('| 1 | 2 |  |');
  });

  it('repairs a table whose cells hold inline math', () => {
    const out = prepare('| Quantity | Formula |\n| Kinetic | $E_k = 1$ |');
    expect(out).toContain('| --- | --- |');
  });

  it('repairs a table with no leading pipes', () => {
    const out = prepare('Name | Score\nAna | 92');
    expect(out).toContain('| Name | Score |');
    expect(out).toContain('| --- | --- |');
  });

  it('leaves a LaTeX matrix untouched', () => {
    const matrix = '\\begin{pmatrix}\n| a & b \\\\\n| c & d \\\\\n\\end{pmatrix}';
    expect(prepare(matrix)).toBe(matrix);
  });

  it('leaves prose containing a single pipe untouched', () => {
    const md = 'Use the pipe | operator here\nand another | pipe here';
    expect(prepare(md)).toBe(md);
  });
});

describe('text hygiene', () => {
  it('turns four-space-indented bullets into a list without math in the text', () => {
    expect(prepare('    - one\n    - two')).toBe('  - one\n  - two');
  });

  it('demotes an H1 and leaves an H2 alone', () => {
    expect(prepare('# Title')).toBe('## Title');
    expect(prepare('## Section')).toBe('## Section');
  });

  it('strips BOM, zero-width and bidi characters', () => {
    expect(prepare('\uFEFFa\u200Bb\u202Ec')).toBe('abc');
  });

  it('leaves a run of blank lines alone, because HTML collapses them anyway', () => {
    // Collapsing them would re-slice an earlier streaming segment, and a run of
    // blank lines renders identically to a single one.
    expect(prepare('a\n\n\n\n\nb')).toBe('a\n\n\n\n\nb');
  });

  it('collapses <br> spam into a paragraph break', () => {
    const out = prepare('a<br><br><br><br>b');
    expect(out).toBe('a\n\nb');
  });
});

describe('truncated workspace directive repair', () => {
  const image =
    'Intro.\n\n![DNA double helix](workspace://assets/scientific-diagrams/dna-double-helix.png';

  it('closes a trailing image directive cut off before its parenthesis', () => {
    expect(prepare(image)).toBe(`${image})`);
  });

  it('closes a trailing file link', () => {
    const link = 'See [the report](workspace://documents/q3-report.pdf';
    expect(prepare(link)).toBe(`${link})`);
  });

  it('closes a truncated angle-bracket destination', () => {
    const link = '![Chart](<workspace://assets/chart.png';
    expect(prepare(link)).toBe(`${link}>)`);
  });

  it('leaves streaming text open until the closing markdown arrives', () => {
    expect(prepare(image, true)).toBe(image);
  });

  it('closes a directive captured in a completed incremental segment', () => {
    const content = `${image}\n\n`;
    const result = prepareMarkdownIncremental(content, false, createPipelineState());
    expect(result.output).toContain(`${image})\n\n`);
  });

  it('leaves a closed directive and non-workspace links untouched', () => {
    const closed = '![Chart](workspace://assets/chart.png)';
    const external = 'See [the docs](https://example.com/guide';
    expect(prepare(closed)).toBe(closed);
    expect(prepare(external)).toBe(external);
  });

  it('does not close a directive that is only an example', () => {
    const fenced = '```text\n![Chart](workspace://assets/chart.png\n```';
    const inline = '`![Chart](workspace://assets/chart.png`';
    expect(prepare(fenced)).toBe(fenced);
    expect(prepare(inline)).toBe(inline);
  });
});

describe('display math repair', () => {
  it('closes an unterminated block at the heading that ends it', () => {
    const md = 'Intro.\n\n$$ \\begin{aligned}\nE &= mc^2\\\\\n\n### Next\nBody.';
    expect(prepare(md)).toMatch(/E &= mc\^2\\\\\n\$\$\n\n### Next/);
  });

  it('closes a bare $$ opener that follows a paragraph line', () => {
    // No blank line before the opener: the paragraph scanner used to absorb the
    // `$$` line, so the block never existed and this repair never ran.
    const md = 'The formula:\n$$\nE = mc^2\n## Why it matters\nBecause mass is energy.';
    const out = prepare(md);
    expect(out).toBe('The formula:\n$$\nE = mc^2\n$$\n## Why it matters\nBecause mass is energy.');
  });

  it('closes an unterminated block at end of message', () => {
    expect(count(prepare('$$\nx = 1'), '$$')).toBe(2);
  });

  it('closes an unterminated block before a prose paragraph', () => {
    const md = 'The answer:\n$$\nx = 1\nthen this sentence explains the result.';
    expect(prepare(md)).toBe(
      'The answer:\n$$\nx = 1\n$$\nthen this sentence explains the result.'
    );
  });

  it('closes an unterminated block before a list', () => {
    const md = 'Intro.\n$$\nx = 1\n- a list item\n- another item';
    expect(prepare(md)).toBe('Intro.\n$$\nx = 1\n$$\n- a list item\n- another item');
  });

  it('closes an unterminated block before a table', () => {
    const md = 'Intro.\n$$\nx = 1\n| a | b |\n| --- | --- |\n| 1 | 2 |';
    expect(prepare(md)).toBe(
      'Intro.\n$$\nx = 1\n$$\n| a | b |\n| --- | --- |\n| 1 | 2 |'
    );
  });

  it('does not treat a multi-line text argument as prose', () => {
    const md = String.raw`Intro.
$$
\text{The total energy
is conserved}
E = mc^2`;
    expect(prepare(md)).toBe(
      String.raw`Intro.
$$
\text{The total energy
is conserved}
E = mc^2
$$`
    );
  });

  it('re-homes delimiters written on the content line', () => {
    const out = prepare('$$ \\begin{aligned}\nE &= mc^2\\\\\n\\end{aligned}$$');
    expect(out).toBe('$$\n\\begin{aligned}\nE &= mc^2\\\\\n\\end{aligned}\n$$');
  });

  it('escapes prices instead of treating them as math', () => {
    const out = prepare('It costs $5 and $10.');
    expect(out).toContain('\\$5');
    expect(out).toContain('\\$10');
  });
});

describe('widget tags', () => {
  it('recovers a misspelled mermaid tag', () => {
    const out = prepare('```merimaid\nflowchart LR\n  A-->B\n```');
    expect(out).toContain('```mermaid');
  });

  it('promotes a json fence holding a chart config', () => {
    const out = prepare('```json\n{"type": "bar", "data": [{"name": "A", "value": 1}]}\n```');
    expect(out).toContain('```chart');
  });

  it('keeps a title when rewriting the tag', () => {
    const out = prepare('```merimaid title="Flow"\nflowchart LR\n  A-->B\n```');
    expect(out).toContain('```mermaid title="Flow"');
  });

  it('does not promote a typo whose body is not that widget', () => {
    // A known alias (`merimaid`) is trusted; an unknown misspelling needs the
    // body to corroborate it.
    expect(canonicalWidgetTag('mermaaid', 'Just some prose about a pipeline.')).toBeNull();
    expect(canonicalWidgetTag('mermaaid', 'flowchart LR\n  A-->B')).toBe('mermaid');
  });

  it('recovers a misspelled answer block only when the body matches', () => {
    const compareBody = 'header: A | B\nX | 1 | 2\nY | 3 | 4';
    expect(canonicalWidgetTag('compar', compareBody)).toBe('compare');
    expect(canonicalWidgetTag('compar', 'Just prose.')).toBeNull();
    expect(canonicalWidgetTag('timline', '2024 | A\n2025 | B')).toBe('timeline');
    expect(canonicalWidgetTag('stats', 'Revenue | 10\nCost | 4')).toBe('stats');
  });

  it('resolves visual-edit spellings without a body check', () => {
    expect(canonicalWidgetTag('visual-edit', 'anything')).toBe('visual-edit');
    expect(canonicalWidgetTag('visual_edit', 'anything')).toBe('visual-edit');
    expect(canonicalWidgetTag('edit-visual', 'anything')).toBe('visual-edit');
    expect(canonicalWidgetTag('visualupdate', 'anything')).toBe('visual-edit');
  });

  it('never rewrites a real code tag', () => {
    expect(canonicalWidgetTag('python', 'def f(): pass')).toBeNull();
    expect(detectJsonWidget('json', '{"a": 1}')).toBeNull();
  });

  it('recognises interactive visual tags and only promotes real HTML', () => {
    const body =
      '<div id="sim"><input type="range" id="speed"></div>\n<script>const el = document.querySelector("#speed");</script>';
    expect(canonicalWidgetTag('interactive', body)).toBe('visual');
    expect(canonicalWidgetTag('simulation', body)).toBe('visual');
    expect(canonicalWidgetTag('visul', body)).toBe('visual');
    expect(canonicalWidgetTag('visul', 'Just prose about a simulation.')).toBeNull();
  });
});

describe('opaque blocks', () => {
  it('never rewrites a table inside a fence', () => {
    const md = '```text\n| a | b |\n| c | d |\n```';
    expect(prepare(md)).toBe(md);
  });

  it('leaves an HTML block opaque', () => {
    const md = '<details>\n<summary>More</summary>\n\n## Inner\n\n</details>';
    const out = prepareMarkdownDocument(md);
    expect(out).toContain('## Inner');
  });

  it('correctly repairs tables with currency / dollar signs without padding phantom columns', () => {
    const input = '| Item | Price | Note |\n| Apple | $5 | Fresh |\n| Banana | $10 | Organic |';
    const out = prepareMarkdownDocument(input);
    expect(out).toBe(
      '| Item | Price | Note |\n| --- | --- | --- |\n| Apple | $5 | Fresh |\n| Banana | $10 | Organic |'
    );
  });

  it('repairs tables containing ampersands in cell text', () => {
    const input = '| Company | Category |\n| AT&T | Telecom |\n| R&D | Research |';
    const out = prepareMarkdownDocument(input);
    expect(out).toBe(
      '| Company | Category |\n| --- | --- |\n| AT&T | Telecom |\n| R&D | Research |'
    );
  });

  it('does not turn negative numbers or CLI flags into bullet list items', () => {
    const input = '-5 degrees Celsius\n-10% decrease\n-v for verbose';
    const out = prepareMarkdownDocument(input);
    expect(out).toBe('-5 degrees Celsius\n-10% decrease\n-v for verbose');
  });

  it('does not convert numbered references like #1 or #10 into headings', () => {
    const input = '#1 rule of thumb\n#10 things to know';
    const out = prepareMarkdownDocument(input);
    expect(out).toBe('#1 rule of thumb\n#10 things to know');
  });

  it('escapes pipes inside inline math in table cells so GFM never splits columns', () => {
    const input = '| Metric | Formula |\n| --- | --- |\n| Norm | $\\|v\\|$ |\n| Conditional | $P(A|B)$ |';
    const out = prepare(input);
    expect(out).toContain('| Norm | $\\Vert v\\Vert$ |');
    expect(out).toContain('| Conditional | $P(A\\vert B)$ |');
  });

  it('preserves currency right next to inline math on the same line', () => {
    const out = prepare('The price is $50 and $\\frac{1}{2}$ of it is tax.');
    expect(out).toContain('\\$50');
    expect(out).toContain('$\\frac{1}{2}$');
  });

  it('never strips backticks inside fenced code blocks containing escapes', () => {
    const md = '```ts\nconst msg = `hello\\nworld`;\n```';
    expect(prepare(md)).toBe(md);
  });

  it('protects lowercase generic type parameters like Array<string> from rehype-raw', () => {
    const out = prepare('Use Array<string> and Map<string, number> here.');
    expect(out).toContain('Array&lt;string&gt;');
    expect(out).toContain('Map&lt;string, number&gt;');
  });

  it('repairs punctuation-adjacent bold delimiters next to letters or non-Latin scripts', () => {
    const out = prepare('This is **"quoted"**text and **৫০%**এর বেশি।');
    expect(out).toContain('<strong>"quoted"</strong>text');
    expect(out).toContain('<strong>৫০%</strong>এর');
  });
});

