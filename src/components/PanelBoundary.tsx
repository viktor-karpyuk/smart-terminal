import { Component, type ReactNode } from 'react';

type Props = { name: string; children: ReactNode };
type State = { error: Error | null };

/**
 * A panel that throws while drawing shows what broke, and only it goes.
 *
 * Without this, one panel's error unmounts the whole window: React has nothing
 * else to show, the renderer is still alive so no crash prompt comes up, and the
 * person is left looking at a blank window over sessions that are still running.
 */
export class PanelBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error(`[panel] ${this.props.name} failed:`, error, info.componentStack ?? '');
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="panel-failed" role="alert">
        <div className="panel-failed-title">{this.props.name} stopped working</div>
        <div className="panel-failed-detail">{String(error.message || error).slice(0, 400)}</div>
        <button type="button" className="panel-failed-retry" onClick={() => this.setState({ error: null })}>
          Reload panel
        </button>
      </div>
    );
  }
}
