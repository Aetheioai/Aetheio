import React, { Suspense, lazy } from 'react';
import { ErrorBoundary } from './ErrorBoundary';

/** Deferred to keep recharts (~150 KB gz) out of the initial chat bundle. */
const ChartRenderer = lazy(() =>
  import('./ChartRenderer').then((m) => ({ default: m.ChartRenderer }))
);

/** Matches the rendered chart card height (~350px) to prevent layout shift on load. */
const ChartSkeleton = () => (
  <div
    className="my-6 rounded-xl overflow-hidden p-3 border"
    style={{
      borderColor: 'var(--color-border, #e5e7eb)',
      backgroundColor: 'var(--color-bg-primary, #fff)',
      height: 350,
    }}
    aria-busy="true"
    aria-label="Chart loading"
  >
    <div
      className="h-full w-full flex items-center justify-center gap-2.5 text-xs font-mono"
      style={{ color: 'var(--color-text-tertiary, #999)' }}
    >
      <span className="relative flex h-2 w-2">
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--color-brand-primary,#3b82f6)] opacity-60" />
        <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--color-brand-primary,#3b82f6)]" />
      </span>
      <span>Preparing chart…</span>
    </div>
  </div>
);

export const LazyChartRenderer: React.FC<{ code: string }> = ({ code }) => {
  return (
    <ErrorBoundary name="ChartRenderer">
      <Suspense fallback={<ChartSkeleton />}>
        <ChartRenderer code={code} />
      </Suspense>
    </ErrorBoundary>
  );
};
