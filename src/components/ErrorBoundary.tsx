import React, { Component, type ReactNode, type ErrorInfo } from 'react';
import { AlertTriangle, RotateCcw, RefreshCw } from 'lucide-react';
import { reportError } from '../utils/errorReporter';
import { requestAutoReload } from '../utils/reloadGuard';

interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
  name?: string;
  onReset?: () => void;
  /** Auto-reset the boundary when any value in this array changes (e.g. activeChatId). */
  resetKeys?: readonly unknown[];
  /** Use the full-page recovery screen instead of the inline card (root-level boundaries). */
  fullPage?: boolean;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

interface DefaultFallbackProps {
  error: Error;
  reset: () => void;
  name?: string;
}

const DefaultErrorFallback: React.FC<DefaultFallbackProps> = ({ reset, name }) => {
  return (
    <div
      role="alert"
      className="my-3 flex flex-col gap-2.5 rounded-xl border border-amber-500/20 bg-amber-500/5 p-3.5 text-xs text-[var(--color-text-secondary)] transition-all sm:text-sm"
    >
      <div className="flex items-center gap-2 font-medium text-amber-600 dark:text-amber-400">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span>{name ? `Unable to render ${name}` : 'Unable to render this section'}</span>
      </div>
      <p className="text-[11px] text-[var(--color-text-tertiary)]">
        Something went wrong while rendering this view. Try again to reload it.
      </p>
      <div className="pt-1">
        <button
          type="button"
          onClick={reset}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-secondary)] active:scale-[0.98] transition-all cursor-pointer shadow-xs"
        >
          <RotateCcw className="h-3.5 w-3.5 shrink-0" />
          <span>Retry</span>
        </button>
      </div>
    </div>
  );
};

/** Dependency-light root fallback so it renders even if stores/hooks/motion crashed. */
const RootErrorFallback: React.FC<DefaultFallbackProps> = ({ reset }) => {
  const handleFullReload = () => {
    try {
      if (requestAutoReload()) {
        window.location.reload();
        return;
      }
    } catch {}
    // Guard exhausted — force past it so a desperate user can still get a
    // manual reload; one more loop attempt beats an unrecoverable blank tab.
    window.location.reload();
  };
  return (
    <div
      role="alert"
      className="min-h-screen w-full flex items-center justify-center bg-[var(--color-bg-primary,#fff)] p-6"
    >
      <div className="max-w-md w-full rounded-3xl border border-[var(--color-border-subtle,#e5e7eb)] bg-[var(--color-bg-elevated,#fff)] p-8 text-center space-y-4 shadow-sm">
        <div className="w-14 h-14 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center mx-auto">
          <AlertTriangle size={26} />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-lg font-bold text-[var(--color-text-primary,#111)]">Something went wrong</h1>
          <p className="text-xs text-[var(--color-text-secondary,#555)] leading-relaxed">
            Aetheio hit an unexpected error and couldn't recover on its own. Your chats and settings are safe on this device.
          </p>
        </div>
        <div className="flex items-center justify-center gap-2.5 pt-1">
          <button
            type="button"
            onClick={reset}
            className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold bg-[var(--color-text-primary,#111)] text-[var(--color-bg-primary,#fff)] hover:opacity-90 active:scale-[0.98] transition-all cursor-pointer"
          >
            <RotateCcw size={13} />
            Try again
          </button>
          <button
            type="button"
            onClick={handleFullReload}
            className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold border border-[var(--color-border-subtle,#e5e7eb)] text-[var(--color-text-primary,#111)] hover:bg-[var(--color-bg-hover,#f5f5f5)] active:scale-[0.98] transition-all cursor-pointer"
          >
            <RefreshCw size={13} />
            Reload app
          </button>
        </div>
      </div>
    </div>
  );
};

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public override state: ErrorBoundaryState = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const normalized =
      error instanceof Error
        ? error
        : new Error(error ? String(error) : 'Unknown render error');
    return { hasError: true, error: normalized };
  }

  public override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (!this.state.hasError) return;
    const prev = prevProps.resetKeys;
    const next = this.props.resetKeys;
    if (!prev || !next) return;
    if (prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]))) {
      this.handleReset();
    }
  }

  public override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    reportError(error, {
      source: 'react',
      severity: 'error',
      componentStack: errorInfo?.componentStack || undefined,
    });
    if (this.props.onError) {
      this.props.onError(error, errorInfo);
    } else {
      console.error(
        `[ErrorBoundary${this.props.name ? `:${this.props.name}` : ''}] Caught error:`,
        error,
        errorInfo
      );
    }
  }

  public handleReset = (): void => {
    try {
      this.props.onReset?.();
    } finally {
      this.setState({ hasError: false, error: null });
    }
  };

  public override render(): ReactNode {
    if (this.state.hasError && this.state.error) {
      if (this.props.fallback !== undefined) {
        if (typeof this.props.fallback === 'function') {
          return this.props.fallback(this.state.error, this.handleReset);
        }
        return this.props.fallback;
      }
      if (this.props.fullPage) {
        return (
          <RootErrorFallback
            error={this.state.error}
            reset={this.handleReset}
            name={this.props.name}
          />
        );
      }
      return (
        <DefaultErrorFallback
          error={this.state.error}
          reset={this.handleReset}
          name={this.props.name}
        />
      );
    }
    return this.props.children;
  }
}
