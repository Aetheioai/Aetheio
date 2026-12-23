import { describe, it, expect } from 'vitest';
import { splitStreamingMarkdown } from './streamMarkdown';
import { isChartConfigComplete } from '../components/ChartRenderer';

describe('splitStreamingMarkdown', () => {
  it('splits paragraphs on blank lines and leaves the rest in the tail', () => {
    const { segments, tail } = splitStreamingMarkdown('Para one.\n\nPara two.\n\nPara three still streaming');
    expect(segments).toEqual(['Para one.\n\n', 'Para two.\n\n']);
    expect(tail).toBe('Para three still streaming');
  });

  it('keeps a complete fenced code block as one segment and the remainder as tail', () => {
    const text = 'Intro paragraph.\n\n```js\nconst a = 1;\n```\n\nTrailing streamed text';
    const { segments, tail } = splitStreamingMarkdown(text);
    expect(segments).toEqual(['Intro paragraph.\n\n', '```js\nconst a = 1;\n```\n\n']);
    expect(tail).toBe('Trailing streamed text');
  });

  it('treats an unclosed fence (with interior blank lines) as one growing tail', () => {
    const text = 'Intro.\n\n```chart\n{"type": "bar",\n\n"data": [1, 2';
    const { segments, tail } = splitStreamingMarkdown(text);
    expect(segments).toEqual(['Intro.\n\n']);
    expect(tail).toBe('```chart\n{"type": "bar",\n\n"data": [1, 2');
  });

  it('keeps a complete $$…$$ math block intact, including interior blank lines', () => {
    const text = 'Before.\n\n$$\nx = 1\n\ny = 2\n$$\n\nAfter streaming';
    const { segments, tail } = splitStreamingMarkdown(text);
    expect(segments[1]).toBe('$$\nx = 1\n\ny = 2\n$$\n\n');
    expect(tail).toBe('After streaming');
  });

  it('does NOT split single newlines (list items stay with their list)', () => {
    const text = '- item one\n- item two\n- item three';
    const { segments, tail } = splitStreamingMarkdown(text);
    expect(segments).toEqual([]);
    expect(tail).toBe(text);
  });

  it('is append-stable: prefixes produce identical completed segments', () => {
    const part1 = 'First paragraph.\n\nSecond';
    const part2 = 'First paragraph.\n\nSecond paragraph.\n\nThird';
    const a = splitStreamingMarkdown(part1);
    const b = splitStreamingMarkdown(part2);
    expect(b.segments.slice(0, a.segments.length)).toEqual(a.segments);
  });
});

describe('isChartConfigComplete', () => {
  it('accepts a fully closed config with type and data', () => {
    const code = JSON.stringify({ type: 'bar', data: [{ name: 'A', value: 1 }], series: [{ dataKey: 'value' }] });
    expect(isChartConfigComplete(code)).toBe(true);
  });

  it('rejects an unclosed JSON object', () => {
    expect(isChartConfigComplete('{"type": "bar", "data": [{"name": "A"')).toBe(false);
  });

  it('rejects a data row that is still an unclosed object literal', () => {
    expect(isChartConfigComplete('{"type": "bar", "data": [{"name": "A", "value": 1}')).toBe(false);
  });
});
