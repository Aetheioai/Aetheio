import { describe, it, expect } from 'vitest';
import { renderMathInMermaidText } from './mermaidSvg';
import { sanitizeMermaidCode } from './MermaidRenderer';

describe('Mermaid LaTeX / KaTeX rendering engine', () => {

  it('preserves plain snake_case words like user_id without falsely turning them into math', () => {
    const result = renderMathInMermaidText('User profile user_id and file_name');
    expect(result).toBe('User profile user_id and file_name');
    expect(result).not.toContain('katex');
  });

  it('sanitizes unquoted Mermaid labels with math and parentheses', () => {
    const raw = `graph LR\n  Agent -->|Action (a_t)| Environment\n  Environment -->|State (s_{t+1})| Agent\n  A[\\(\\alpha\\)-Acyloxy] --> B`;
    const sanitized = sanitizeMermaidCode(raw);
    expect(sanitized).toContain('-->|"Action (a_t)"|');
    expect(sanitized).toContain('-->|"State (s_{t+1})"|');
    expect(sanitized).toContain('A["\\(\\alpha\\)-Acyloxy"]');
  });
});
