'use client';
import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

interface Props {
  /** What this part of the screen is called, for the message ("map", "side panel"). */
  label: string;
  children: ReactNode;
}
interface State {
  failed: boolean;
}

/**
 * Keeps one broken part of the screen from taking the rest down with it. A record with an unexpected shape should cost
 * the person that panel, not the map and every other layer.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`WORLDTRACE: the ${this.props.label} stopped working.`, error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="m-3 rounded-md border border-danger/40 bg-panel p-3 text-[12.5px] leading-snug">
        <p className="font-medium text-danger">The {this.props.label} stopped working.</p>
        <p className="mt-1 text-muted">The rest of the page is still running. Try again, and reload the page if it keeps happening.</p>
        <button type="button" className="mt-2 rounded-md border border-line px-2 py-1 hover:bg-raised" onClick={() => this.setState({ failed: false })}>
          Try again
        </button>
      </div>
    );
  }
}
