import { describe, it, expect } from 'vitest';
import { addSplice, applySplices, type Splice } from './splice';

describe('applySplices', () => {
  it('applies disjoint splices in source order', () => {
    const splices: Splice[] = [
      { start: 2, end: 3, text: 'X', id: 'text.replace' },
      { start: 0, end: 1, text: 'Y', id: 'text.replace' },
    ];
    expect(applySplices('abc', splices)).toBe('YbX');
  });

  it('supports pure insertions', () => {
    expect(applySplices('ab', [{ start: 1, end: 1, text: '-', id: 'text.insert' }])).toBe('a-b');
  });

  it('drops a splice that overlaps one already applied', () => {
    const splices: Splice[] = [
      { start: 0, end: 3, text: 'ZZZ', id: 'fence.unwrap' },
      { start: 1, end: 2, text: 'x', id: 'text.replace' },
    ];
    expect(applySplices('abcdef', splices)).toBe('ZZZdef');
  });

  it('clamps out-of-range offsets instead of throwing', () => {
    expect(applySplices('ab', [{ start: 99, end: 120, text: '!', id: 'text.replace' }])).toBe('ab!');
  });
});

describe('addSplice', () => {
  it('drops a lower-priority splice that collides with a higher one', () => {
    const target: Splice[] = [];
    addSplice(target, { start: 0, end: 5, text: 'fence', id: 'fence.unwrap' });
    addSplice(target, { start: 1, end: 2, text: 'text', id: 'text.replace' });
    expect(target).toHaveLength(1);
    expect(target[0].id).toBe('fence.unwrap');
  });

  it('replaces a lower-priority splice with a higher-priority one', () => {
    const target: Splice[] = [];
    addSplice(target, { start: 0, end: 5, text: 'text', id: 'text.replace' });
    addSplice(target, { start: 1, end: 2, text: 'fence', id: 'fence.unwrap' });
    expect(target).toHaveLength(1);
    expect(target[0].id).toBe('fence.unwrap');
  });
});
