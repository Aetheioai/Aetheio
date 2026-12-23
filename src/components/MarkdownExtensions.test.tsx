import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import {
  REMARK_PLUGINS,
  REHYPE_PLUGINS,
  MARKDOWN_COMPONENTS,
  repairMarkdownTables,
  parseFenceInfo,
  prepareMarkdownForChat,
  repairWeakModelFences,
} from './MarkdownRenderers';
import { rehomeDisplayMath } from '../markdown/repairs/math';
import {
  parseCompareFence,
  parseStatsFence,
  parseTimelineFence,
  splitRow,
} from './markdown/AnswerBlocks';
import { BlockMath } from './MathRenderers';
import { MemoizedMarkdown } from './ChatMessage';

/** Renders through the exact pipeline the chat uses. */
const renderChat = (markdown: string) =>
  renderToStaticMarkup(
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={MARKDOWN_COMPONENTS}
    >
      {markdown}
    </ReactMarkdown>
  );

/** Renders structure only (no app components) — for asserting on markdown shapes. */
const renderStructure = (markdown: string) =>
  renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS}>
      {markdown}
    </ReactMarkdown>
  );

describe('table repair', () => {
  it('inserts a missing delimiter row', () => {
    const input = '| Name | Score |\n| Ana | 92 |\n| Ben | 81 |';
    const out = repairMarkdownTables(input);
    expect(out).toContain('| --- | --- |');
    expect(renderStructure(out)).toContain('<table>');
  });

  it('pads ragged rows instead of dropping cells', () => {
    const input = '| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |';
    const out = repairMarkdownTables(input);
    const rows = out.split('\n');
    expect(rows).toHaveLength(3);
    // Third row gained a third (empty) cell.
    expect(rows[2].split('|').length).toBe(rows[0].split('|').length);
  });

  it('does not invent a table from prose that merely contains pipes', () => {
    const input = 'Use the pipe | operator here\nand another | pipe here';
    expect(repairMarkdownTables(input)).toBe(input);
  });

  it('leaves LaTeX matrices and display math untouched', () => {
    const matrix = '\\begin{pmatrix}\n| a & b \\\\\n| c & d \\\\\n\\end{pmatrix}';
    expect(repairMarkdownTables(matrix)).toBe(matrix);

    const math = '$$\n|x| \\quad \\text{if } x > 0\n$$';
    expect(repairMarkdownTables(math)).toBe(math);
  });

  it('never rewrites the inside of fenced code blocks', () => {
    const input = '```text\n| a | b |\n| c | d |\n```';
    expect(repairMarkdownTables(input)).toBe(input);
  });

  it('keeps alignment markers', () => {
    const out = repairMarkdownTables('| L | C | R |\n|:---|---:|:---:|\n| 1 | 2 | 3 |');
    expect(out).toContain(':---');
    expect(out).toContain('---:');
  });

  it('preserves escaped pipes inside cells', () => {
    const out = repairMarkdownTables('| Expr | Meaning |\n| a \\| b | or |');
    expect(out).toContain('a \\| b');
  });
});

describe('model HTML sanitization', () => {
  it('removes raw SVG, MathML and event handlers', () => {
    const html = renderStructure(
      '<svg onload="alert(1)"><circle /></svg>\n\n<math><mi>x</mi></math>\n\n<div onclick="alert(1)">Safe</div>'
    );
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('<math');
    expect(html).not.toContain('onload');
    expect(html).not.toContain('onclick');
    expect(html).toContain('Safe');
  });

  it('drops javascript links', () => {
    const html = renderStructure('<a href="javascript:alert(1)">click</a>');
    expect(html).not.toContain('javascript:');
  });

  it('drops unlisted tags like iframe, form, and text inputs while keeping GFM checkboxes', () => {
    const html = renderStructure(
      '<iframe src="https://evil.test"></iframe><form action="https://evil.test"><input type="text" value="x"></form>\n\n- [x] Done'
    );
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('type="text"');
    expect(html).toContain('type="checkbox"');
  });
});

describe('fence info', () => {
  it('reads an explicit title attribute', () => {
    expect(parseFenceInfo('tsx title="App.tsx"')).toEqual({ language: 'tsx', filename: 'App.tsx' });
    expect(parseFenceInfo("py title='main.py'")).toEqual({ language: 'py', filename: 'main.py' });
    expect(parseFenceInfo('json title=config.json')).toEqual({ language: 'json', filename: 'config.json' });
  });

  it('infers the language from a path fence', () => {
    const info = parseFenceInfo('src/App.tsx');
    expect(info.filename).toBe('src/App.tsx');
    expect(info.language).toBe('tsx');
  });

  it('ignores non-title metadata such as a visual id', () => {
    expect(parseFenceInfo('visual id="orbit" title="Orbit"')).toEqual({
      language: 'visual',
      filename: 'Orbit',
    });
    expect(parseFenceInfo('visual-edit id="orbit"')).toEqual({
      language: 'visual-edit',
      filename: null,
    });
  });
});

describe('answer blocks', () => {
  it('parses escaped pipes and rejects half-written fences', () => {
    expect(splitRow('a \\| b | c')).toEqual(['a | b', 'c']);
    expect(parseCompareFence('header: A | B\n(a | b)')).toBeNull();
    expect(parseStatsFence('Revenue | 10')).toBeNull();
    expect(parseTimelineFence('2024 | One event')).toBeNull();
  });
});

describe('prepareMarkdownForChat', () => {
  it('repairs tables and protects prices in one pass', () => {
    const out = prepareMarkdownForChat('| A | B |\n| 1 | 2 |\n\nIt costs $100 to $200.');
    expect(out).toContain('| --- | --- |');
    // Lone dollars are escaped so they render literally, never as math.
    expect(out).toContain('\\$100');
  });

  it('keeps ==highlight== and multiple ^sup^ runs out of the math pipeline', () => {
    // Two bare inline superscripts used to satisfy the "bare LaTeX" heuristic,
    // which wrapped the whole sentence in $...$ and lost both the mark and the
    // exponents. Verified through the real preprocessing entry point.
    const prepared = prepareMarkdownForChat('==a== ==b== and x^1^ y^2^');
    expect(prepared).not.toContain('$');

    const html = renderChat(prepared);
    expect(html).toContain('<mark');
    expect((html.match(/<sup/g) || []).length).toBe(2);
  });

  it('does not read an HTML tag with attributes as an inequality', () => {
    // The `$`-ish look of `style="..."` must not trip the math heuristics, and
    // the tag itself must still render as HTML. The `style` attribute is
    // deliberately dropped by the sanitizer, so the text survives bare.
    const md = 'hello world <span style="color:red">red</span>';
    const prepared = prepareMarkdownForChat(md);
    expect(prepared).toBe(md);
    const html = renderChat(prepared);
    expect(html).toContain('<span>red</span>');
    expect(html).not.toContain('style=');
  });
});

/**
 * Weaker models fence things that are not code: an equation in ```latex, or one
 * opening fence they never close, which used to swallow the rest of the answer
 * into a single code block. The renderer repairs both without touching real
 * code, widget or document fences.
 */
describe('weak-model fence repair', () => {
  const EQUATION = [
    '$$ \\begin{aligned}',
    'E &= \\gamma mc^2 \\\\',
    '\\gamma &= \\frac{1}{\\sqrt{1 - \\frac{v^2}{c^2}}}',
    '\\end{aligned}$$',
  ].join('\n');

  const ANSWER_HEAD = [
    'According to Einstein\u2019s theory of special relativity, as an object with mass',
    'accelerates, its kinetic energy increases, and it approaches infinity.',
  ].join('\n');

  const ANSWER_TAIL = [
    'As the velocity $v$ approaches $c$, the denominator approaches zero.',
    '',
    '### 2. The Geometry of Spacetime',
    'Space and time are one fabric, and every object moves through it at $c$.',
  ].join('\n');

  it('unwraps a math fence into a real equation', () => {
    const prepared = prepareMarkdownForChat(`${ANSWER_HEAD}\n\n\`\`\`latex\n${EQUATION}\n\`\`\`\n\n${ANSWER_TAIL}`);
    expect(prepared).not.toContain('```');
    expect(prepared).toContain('$$');

    const html = renderChat(prepared);
    // No code block, no raw delimiters on screen.
    expect(html).not.toContain('<pre');
    expect(html).not.toContain('$$');
    expect(html).toContain('<h3');
    expect(html).toContain('The Geometry of Spacetime');

    // The equation that reaches KaTeX is the equation — nothing else.
    const tex = prepared.split('$$\n')[1].trim();
    expect(tex.startsWith('\\begin{aligned}')).toBe(true);
    expect(renderToStaticMarkup(<BlockMath tex={tex} />)).toContain('katex');

    // And the same reply, end to end through the component the chat uses.
    const e2e = renderToStaticMarkup(
      <MemoizedMarkdown
        content={`${ANSWER_HEAD}\n\n\`\`\`latex\n${EQUATION}\n\`\`\`\n\n${ANSWER_TAIL}`}
        messageId="m1"
      />
    );
    expect(e2e).not.toContain('<pre');
    expect(e2e).toContain('<h3');
    expect(e2e).toContain('The Geometry of Spacetime');
  });

  it('unwraps an untagged fence that never closes instead of coding the rest of the reply', () => {
    const prepared = prepareMarkdownForChat(`${ANSWER_HEAD}\n\n\`\`\`\n${EQUATION}\n${ANSWER_TAIL}`);
    const html = renderChat(prepared);

    // The screenshot failure: one unclosed fence turned the whole tail into code.
    expect(html).not.toContain('<pre');
    expect(html).toContain('<h3');
    expect(html).toContain('The Geometry of Spacetime');
  });

  it('unwraps an untagged fence holding a whole answer, so it reads as text', () => {
    const prose = [
      'Hi Priya, thanks for the invite. I cannot make the 9am slot, but I would love to be there.',
      '',
      'Would Thursday afternoon work instead? I can be flexible after 2pm either day.',
      '',
      'Best,',
      'Sam',
    ].join('\n');
    const prepared = prepareMarkdownForChat(`\`\`\`\n${prose}\n\`\`\``);
    // Prose is handed back to the markdown pipeline, which renders the greeting
    // as a paragraph rather than a code block.
    expect(renderChat(prepared)).not.toContain('<pre');
    expect(renderChat(prepared)).toContain('Hi Priya');
  });

  it('leaves a short untagged snippet alone, because that could be real code', () => {
    const md = '```\nnpm run build\n```';
    expect(repairWeakModelFences(md)).toBe(md);
    expect(renderChat(md)).toContain('<pre');
  });

  it('closes a display block the model never closed, at the heading that ends it', () => {
    const md = [
      'Intro text.',
      '',
      '$$ \\begin{aligned}',
      'E &= mc^2\\\\',
      '',
      '### 2. The Geometry of Spacetime',
      'Space and time are one fabric.',
    ].join('\n');

    const prepared = prepareMarkdownForChat(md);
    // The equation is closed before the heading, on its own line.
    expect(prepared).toMatch(/E &= mc\^2\\\\\n\$\$\n\n### 2\. The Geometry/);

    const html = renderChat(prepared);
    expect(html).not.toContain('<pre');
    expect(html).toContain('<h3');
    expect(html).toContain('The Geometry of Spacetime');
  });

  it('leaves a `$$` inside a code fence alone', () => {
    const md = '```bash\nkill -9 $$\n```\n\n## Next\nBody.';
    expect(repairWeakModelFences(md)).toBe(md);
  });

  it('leaves code, widget and document fences alone', () => {
    const cases = [
      '```python\ndef f(x):\n    return x + 1\n```',
      '```tsx title="App.tsx"\nconst a = 1;\n```',
      '```chart\n{ "type": "bar", "title": "Sales", "xAxisKey": "c", "data": [{ "c": "A", "v": 1 }], "series": [{ "dataKey": "v", "name": "V" }] }\n```',
      '```mermaid\nflowchart LR\n  A["Start"] --> B["End"]\n```',
      '```steps\ntitle: Ship it\n- **Build** — run the build\n```',
      '```text\nSubject: Notes\nHi Ana,\n\nHere are the notes.\n```',
    ];
    for (const md of cases) {
      expect(repairWeakModelFences(md)).toBe(md);
    }
  });

  it('leaves inline code and prose backticks untouched', () => {
    const md = 'Run `npm install` then open `src/App.tsx`.';
    expect(repairWeakModelFences(md)).toBe(md);
  });

  it('never mistakes an unclosed code fence for prose', () => {
    const md = '```javascript\nconst total = items.reduce((a, b) => a + b, 0);\n';
    expect(repairWeakModelFences(md)).toBe(md);
  });
});

/**
 * remark-math ends a display block only on a line that *starts* with the
 * closing `$$`. Models routinely write the opening delimiter with the equation
 * on the same line and close it the same way, so the block never terminates and
 * swallows every heading and paragraph after it into one unrenderable equation.
 * The preprocessor re-homes the delimiters before the markdown parser sees it.
 */
describe('display math delimiters', () => {
  it('puts the delimiters on their own lines when the block is multi-line', () => {
    const fixed = rehomeDisplayMath('$$ \\begin{aligned}\nE &= mc^2\\\\\n\\end{aligned}$$');
    expect(fixed).toBe('$$\n\\begin{aligned}\nE &= mc^2\\\\\n\\end{aligned}\n$$');
    // Idempotent: a well-formed block is returned unchanged.
    expect(rehomeDisplayMath(fixed)).toBe(fixed);
  });

  it('leaves single-line display math alone', () => {
    expect(rehomeDisplayMath('$$E = mc^2$$')).toBe('$$E = mc^2$$');
  });

  it('does not let the equation swallow the rest of the reply', () => {
    const prepared = prepareMarkdownForChat(
      'Intro text.\n\n$$ \\begin{aligned}\nE &= mc^2\\\\\n\\end{aligned}$$\n\n### Section\nBody text.'
    );
    // The math node holds the equation, not the tail.
    expect(prepared.split('$$\n')[1].trim()).toBe('\\begin{aligned}\nE &= mc^2\\\\\n\\end{aligned}');

    const html = renderChat(prepared);
    expect(html).not.toContain('math-error-chip');
    expect(html).toContain('<h3');
    expect(html).toContain('Body text.');
  });
});
