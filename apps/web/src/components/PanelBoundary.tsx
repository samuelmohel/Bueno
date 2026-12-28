'use client';

import React from 'react';

/**
 * Keeps one broken panel from taking down the whole portal.
 *
 * Every tab in the admin and siding portals renders inside the same React
 * tree, so an exception raised while drawing the Terminal Information ledger
 * unmounts the navigation, the sidebar and every other tab with it. What the
 * user sees is the application replaced by a full-screen error page, which
 * reads as "the website is down" rather than "this one table has a problem" —
 * and from that screen there is no way back except retyping the address.
 *
 * With a boundary around each panel the failure stays inside the panel. The
 * tabs keep working, the officer can carry on with the rest of their job, and
 * the message says which panel failed and why instead of showing a number.
 */

interface Props {
  /** Shown to the user, e.g. "Terminal Information Ledger". */
  name: string;
  children: React.ReactNode;
}

interface State {
  error: Error | null;
  copied: boolean;
}

export class PanelBoundary extends React.Component<Props, State> {
  state: State = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // Left in deliberately. This is the only record of what actually failed
    // on a user's machine, and the panel below shows the same text so they
    // can send it on without being asked to open developer tools.
    console.error(`[${this.props.name}] panel failed to render`, error, info.componentStack);
  }

  private reset = () => this.setState({ error: null, copied: false });

  private copy = () => {
    const { error } = this.state;
    if (!error) return;
    const detail = [
      `Panel: ${this.props.name}`,
      `Error: ${error.message}`,
      `Page: ${typeof window !== 'undefined' ? window.location.href : 'unknown'}`,
      `Time: ${new Date().toISOString()}`,
      '',
      error.stack || '(no stack)',
    ].join('\n');

    navigator.clipboard?.writeText(detail).then(
      () => {
        this.setState({ copied: true });
        setTimeout(() => this.setState({ copied: false }), 4000);
      },
      () => {
        /* Clipboard refused — the text is on screen regardless. */
      }
    );
  };

  render() {
    const { error, copied } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="rounded-2xl border border-rose-200 bg-rose-50 p-7">
        <h3 className="text-xl font-bold text-slate-900">
          {this.props.name} could not open
        </h3>
        <p className="mt-2 text-base text-slate-700 leading-relaxed max-w-2xl">
          Something in this panel stopped working. Nothing has been lost, and the rest of the
          portal is still running — use the menu to carry on with another screen.
        </p>

        <p className="mt-4 text-base text-slate-900 font-semibold">What went wrong</p>
        <pre className="mt-1 whitespace-pre-wrap break-words rounded-xl border border-rose-200 bg-white p-4 text-sm text-slate-800">
          {error.message || 'No message was given.'}
        </pre>

        <div className="mt-5 flex flex-wrap gap-3">
          <button
            onClick={this.reset}
            className="bg-brand hover:bg-brand-dark text-white text-sm font-bold px-5 py-3 rounded-xl transition-colors"
          >
            Try this panel again
          </button>
          <button
            onClick={this.copy}
            className="bg-white hover:bg-slate-50 text-slate-800 text-sm font-bold px-5 py-3 rounded-xl border border-slate-300 transition-colors"
          >
            {copied ? 'Copied — send it to support' : 'Copy the details'}
          </button>
        </div>
      </div>
    );
  }
}
