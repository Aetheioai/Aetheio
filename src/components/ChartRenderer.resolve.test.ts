import { describe, it, expect } from 'vitest';
import { resolveXAxisKey, resolveSeries, sanitizeChartData } from './ChartRenderer';

/**
 * Guards the auto-resolution heuristics: when the model omits (or misspells)
 * `xAxisKey` / `series`, the renderer has to infer both from the data shape.
 * These cases are the ones that previously produced an empty chart.
 */
describe('resolveXAxisKey inference', () => {
  it('matches xAxisKey case-insensitively', () => {
    expect(resolveXAxisKey({ xAxisKey: 'Month' }, [{ month: 'Jan', revenue: 1 }])).toBe('month');
  });

  it('prefers a non-series column over a numeric series column', () => {
    const data = [{ revenue: 10, region: 'North' }];
    expect(resolveXAxisKey({ series: [{ dataKey: 'revenue' }] }, data)).toBe('region');
  });
});

describe('resolveSeries inference', () => {
  it('matches a series by name when dataKey is wrong', () => {
    const [s] = resolveSeries({ series: [{ dataKey: 'revenue', name: 'Revenue' }] }, [{ Revenue: 3 }], 'x');
    expect(s).toMatchObject({ dataKey: 'Revenue', name: 'Revenue' });
  });

  it('skips currency-formatted string columns that are not numeric', () => {
    const series = resolveSeries({}, [{ month: 'Jan', note: 'N/A', a: 1 }], 'month');
    expect(series.map((s) => s.dataKey)).toEqual(['a']);
  });
});

describe('sanitizeChartData', () => {
  it('coerces currency strings and defaults blanks to 0', () => {
    const out = sanitizeChartData(
      [{ label: 'A', v: '$1,200' }, { label: 'B', v: '' }, { label: 'C' }],
      'label',
      [{ dataKey: 'v' }],
    );
    expect(out.map((r) => r.v)).toEqual([1200, 0, 0]);
  });
});
