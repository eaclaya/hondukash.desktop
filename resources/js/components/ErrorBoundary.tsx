import React from 'react';
import { t } from '../lib/i18n';

interface Props {
  children: React.ReactNode;
  /** Shown above the reload button — what the cashier should know or do. */
  reassurance?: string;
}

interface State {
  error: Error | null;
}

/**
 * Keeps a render error from blanking the till.
 *
 * There was no boundary anywhere in the app, so a single thrown exception
 * unmounted the whole React tree and left a white window. The cart lives in
 * React state rather than in Dexie, so a throw between ringing an item and
 * charging for it lost the sale outright, with no indication of what had
 * happened and nothing to click.
 *
 * Queued sales are safe either way — they are written to Dexie before the
 * receipt prints — so the copy says so, and offers the reload that recovers.
 */
export default class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div
        role="alert"
        className="min-h-screen flex items-center justify-center p-6 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200"
      >
        <div className="max-w-md w-full flex flex-col gap-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6">
          <h1 className="text-lg font-bold">{t('crashTitle')}</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            {this.props.reassurance ?? t('crashQueuedSalesSafe')}
          </p>
          <pre className="text-[11px] font-mono whitespace-pre-wrap break-words rounded-lg bg-zinc-100 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-3 text-zinc-600 dark:text-zinc-400 max-h-40 overflow-auto">
            {error.message || String(error)}
          </pre>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="w-full bg-indigo-600 hover:bg-indigo-500 text-white font-bold py-3 rounded-xl text-sm active:scale-95 transition cursor-pointer"
          >
            {t('crashReload')}
          </button>
        </div>
      </div>
    );
  }
}
