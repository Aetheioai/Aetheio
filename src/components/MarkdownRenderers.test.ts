import { describe, it, expect } from 'vitest';
import { preprocessLaTeX, safeUrlTransform, normalizeIndentedMarkdown } from './MarkdownRenderers';
import { sanitizeMermaidSvg } from './mermaidSvg';
import katex from 'katex';
import 'katex/contrib/mhchem';

describe('URL and SVG sanitizers', () => {
  it('allows raster data images only as image sources and rejects SVG data URIs', () => {
    const png = 'data:image/png;base64,AAAA';
    const svg = 'data:image/svg+xml;base64,AAAA';
    expect(safeUrlTransform(png, 'src')).toBe(png);
    expect(safeUrlTransform(png, 'href')).toBe('');
    expect(safeUrlTransform(svg, 'src')).toBe('');
    expect(safeUrlTransform('javascript:alert(1)', 'href')).toBe('');
  });

  it('strips entity-encoded javascript from Mermaid links', () => {
    const dirty =
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="jav&#x61;script:alert(1)"><text>x</text></a><style>.node{}</style><script>alert(1)</script></svg>';
    const out = sanitizeMermaidSvg(dirty);
    expect(out).not.toContain('href=');
    expect(out).not.toContain('<script');
    expect(out).toContain('<style>');
  });

  it('strips slash-delimited event handlers, self-closing script tags, SMIL animations, CSS @import, and SVG data URIs', () => {
    const dirty =
      '<svg/onload=alert(1) xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.test/x.css"); .node{fill:red}</style><script href="https://evil.test/x.js"/><animate onbegin="alert(1)"/><use xlink:href="data:image/svg+xml;base64,AAAA"/><rect formaction="javascript:alert(1)" srcdoc="<script>1</script>"/></svg>';
    const out = sanitizeMermaidSvg(dirty);
    expect(out).not.toContain('onload=');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('<animate');
    expect(out).not.toContain('@import');
    expect(out).toContain('.node{fill:red}');
    expect(out).not.toContain('xlink:href=');
    expect(out).not.toContain('formaction=');
    expect(out).not.toContain('srcdoc=');
  });
});

describe('Markdown & KaTeX chemistry / math rendering', () => {
  it('handles $\\ce{...}$ properly without nested dollars', () => {
    const input = 'Strong-field ligands ( $\\ce{CN^-}, \\ce{CO}, \\ce{NH_3}$ ): produce a large \\Delta > P';
    const out = preprocessLaTeX(input);
    expect(out).not.toContain('$$');
    expect(out).toContain('$\\ce{CN^-}, \\ce{CO}, \\ce{NH_3}$');
  });

  it('handles bare \\ce{...} outside math properly', () => {
    const input = 'Strong-field ligands ( \\ce{CN^-}, \\ce{CO}, \\ce{NH_3} ): produce a large \\Delta > P';
    const out = preprocessLaTeX(input);
    expect(out).not.toContain('$$');
    expect(out).toContain('$\\ce{CN^-}$');
    expect(out).toContain('$\\ce{CO}$');
    expect(out).toContain('$\\ce{NH_3}$');
  });

  it('handles bare orbitals e^g, t_2g, dxy', () => {
    const input = 'e^g (higher energy): dz^2 and dx^2-y^2; t_2g (lower energy): dxy, dxz, dyz';
    const out = preprocessLaTeX(input);
    expect(out).toContain('$e_g$');
    expect(out).toContain('$t_{2g}$');
    expect(out).toContain('$d_{xy}$');
    expect(out).toContain('$d_{xz}$');
    expect(out).toContain('$d_{yz}$');
  });

  it('handles Bengali chemistry and arrow notations', () => {
    const input = '• শক্তিশালী লিগ্যান্ড (CN^-, CO, NH_3) \\to বড় \\Delta > P \\to লো স্পিন';
    const out = preprocessLaTeX(input);
    expect(out).toContain('$\\to$');
    expect(out).toContain('$\\Delta  > P$');
  });

  it('handles delta approx fraction relations', () => {
    const input = '\\Delta_t \\approx 4/9 \\Delta_o';
    const out = preprocessLaTeX(input);
    expect(out).toContain('\\Delta_{t} \\approx \\frac{4}{9} \\Delta_{o}');
  });

  it('keeps the middle dot in unit labels while still translating a real divide sign', () => {
    const out = preprocessLaTeX('$R = 8.314\\,\\text{J/(mol·K)}$');
    expect(out).toContain('mol·K');
    expect(out).not.toContain('\\div');
    const html = katex.renderToString(out.replace(/^\$|\$$/g, ''), { strict: false, throwOnError: false });
    expect(html).not.toContain('katex-error');

    expect(preprocessLaTeX('$a ÷ b$')).toContain('\\div');
  });
});

/**
 * The LaTeX pass is the last place that used to carry its own block scanner
 * (`split(/(```[\s\S]*?```|\$\$[\s\S]*?\$\$)/)`). Because that regex only
 * matched CLOSED fences, any message whose code block was still streaming got
 * its body run through the math heuristics — `$HOME` in a shell snippet became
 * inline math. These pin the lexer-backed behaviour.
 */
describe('preprocessLaTeX treats non-prose blocks as opaque', () => {
  it('never rewrites a dollar inside a fence that follows prose', () => {
    const input = 'Run this to check:\n```bash\necho $HOME and $PATH\n```';
    const out = preprocessLaTeX(input);
    expect(out).toContain('echo $HOME and $PATH');
    expect(out).not.toContain('\\$');
  });

  it('never rewrites a dollar inside an unclosed streaming fence', () => {
    // No closing marker yet: the old scanner saw no fence at all and processed
    // the whole body as prose.
    const input = 'Run this to check:\n```bash\necho $HOME';
    const out = preprocessLaTeX(input, true);
    expect(out).toContain('echo $HOME');
    expect(out).not.toContain('\\$');
  });

  it('leaves a display-math block byte-identical, because the pipeline re-homes it', () => {
    const input = 'Before.\n\n$$\nx = \\frac{1}{2}\n$$\n\nAfter.';
    expect(preprocessLaTeX(input)).toBe(input);
  });

  it('leaves a latex fence alone instead of re-wrapping its body', () => {
    const input = '```latex\n\\begin{aligned} a &= b \\end{aligned}\n```';
    expect(preprocessLaTeX(input)).toBe(input);
  });

  it('still processes the prose on either side of a fence', () => {
    const input = 'Energy is \\Delta > P here.\n```bash\necho $HOME\n```\nThen \\ce{NH_3} again.';
    const out = preprocessLaTeX(input);
    expect(out).toContain('echo $HOME');
    expect(out).toContain('$\\ce{NH_3}$');
  });
});

describe('normalizeIndentedMarkdown', () => {
  it('preserves code block indentation inside tilde fences', () => {
    const tildeCode = '~~~python\n  def foo():\n    return 42\n~~~';
    expect(normalizeIndentedMarkdown(tildeCode)).toBe(tildeCode);
  });

  it('preserves 2-space continuation lines in lists', () => {
    const list = '- Item 1\n  Continuation paragraph\n  Second line';
    expect(normalizeIndentedMarkdown(list)).toBe(list);
  });
});
