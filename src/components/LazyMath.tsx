import React, { Component, Suspense, lazy, type ReactNode } from 'react';

class MathErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

/** Deferred KaTeX wrappers so non-math messages skip the ~255 KB KaTeX parse cost. */
const LazyInlineMath = lazy(() =>
  import('./MathRenderers').then((m) => ({ default: m.InlineMath }))
);
const LazyBlockMath = lazy(() =>
  import('./MathRenderers').then((m) => ({ default: m.BlockMath }))
);

const InlineMathFallback = () => (
  <span
    className="inline-block align-middle text-[0.9em] text-[var(--color-text-tertiary)]"
    aria-hidden="true"
  >
    …
  </span>
);

const BlockMathFallback = () => (
  <div
    className="my-3 h-10 rounded-xl bg-[var(--color-bg-secondary)]/60 animate-pulse"
    aria-hidden="true"
  />
);

const InlineMath: React.FC<{ tex: string }> = ({ tex }) => (
  <MathErrorBoundary fallback={<code>{tex}</code>}>
    <Suspense fallback={<InlineMathFallback />}>
      <LazyInlineMath tex={tex} />
    </Suspense>
  </MathErrorBoundary>
);

export const BlockMath: React.FC<{ tex: string }> = ({ tex }) => (
  <MathErrorBoundary fallback={<pre className="my-3 overflow-x-auto text-sm font-mono"><code>{tex}</code></pre>}>
    <Suspense fallback={<BlockMathFallback />}>
      <LazyBlockMath tex={tex} />
    </Suspense>
  </MathErrorBoundary>
);

export const MathCode: React.FC<any> = ({ node: _node, className, children, ...props }) => {
  const cls = className || '';
  if (cls.includes('math-inline')) {
    return <InlineMath tex={String(children || '').trim()} />;
  }
  const match = /language-(\w+)/.exec(cls);
  const isInline = !match;
  return isInline ? (
    <code className="bg-[var(--color-bg-secondary)] px-1.5 py-0.5 rounded-md text-[0.88em] font-mono font-medium text-[var(--color-text-primary)] [overflow-wrap:anywhere]" {...props}>
      {children}
    </code>
  ) : (
    <code className="bg-transparent border-none p-0 text-[var(--color-text-main)] text-sm font-mono" {...props}>
      {children}
    </code>
  );
};
