import { describe, it, expect } from 'vitest';
import { pivotLongFormatData, detectSecondaryAxis } from './ChartRenderer';

describe('pivotLongFormatData', () => {
  it('melts long-format expense rows into a wide multi-series matrix', () => {
    const data = [
      { month: 'Jan', category: 'Rent', amount: 40 },
      { month: 'Jan', category: 'Food', amount: 22 },
      { month: 'Jan', category: 'Transport', amount: 12 },
      { month: 'Feb', category: 'Rent', amount: 40 },
      { month: 'Feb', category: 'Food', amount: 24 },
      { month: 'Feb', category: 'Transport', amount: 11 },
    ];
    const out = pivotLongFormatData(data, 'month');
    expect(out).not.toBeNull();
    expect(out!.data).toEqual([
      { month: 'Jan', Rent: 40, Food: 22, Transport: 12 },
      { month: 'Feb', Rent: 40, Food: 24, Transport: 11 },
    ]);
    expect(out!.series.map((s) => s.dataKey)).toEqual(['Rent', 'Food', 'Transport']);
  });

  it('coerces currency strings in the value column', () => {
    const data = [
      { month: 'Jan', cat: 'Rent', amount: '$1,200' },
      { month: 'Jan', cat: 'Food', amount: '300' },
      { month: 'Feb', cat: 'Rent', amount: '$1,250' },
      { month: 'Feb', cat: 'Food', amount: '310' },
    ];
    const out = pivotLongFormatData(data, 'month');
    expect(out!.data[0].Rent).toBe(1200);
    expect(out!.data[1].Food).toBe(310);
  });
});

describe('detectSecondaryAxis', () => {
  it('flags a percent series dwarfed by a dollar series', () => {
    const series = [
      { dataKey: 'revenue' },
      { dataKey: 'margin' },
    ];
    const data = [
      { q: 'Q1', revenue: 100, margin: 12 },
      { q: 'Q2', revenue: 850, margin: 34 },
    ];
    const secondary = detectSecondaryAxis(series as any, data);
    // The LARGE series gets moved to the secondary (right) axis so its scale
    // doesn't flatten the small one.
    expect(secondary?.dataKey).toBe('revenue');
  });
});
