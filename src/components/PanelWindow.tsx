import { useState } from 'react';
import { allTabs } from '../state/layout';
import { moveBackToWorkbench, useStore } from '../state/store';
import { ExtensionView } from './ExtensionView';
import { PanelBoundary } from './PanelBoundary';

/**
 * One extension view in a window of its own — a board or a cluster on a second
 * screen — with nothing of the workbench around it, and the way back into it.
 */
export function PanelWindow() {
  const panelId = useStore((s) => allTabs(s.layout).find((id) => s.panels[id]?.kind === 'extension') ?? null);
  const title = useStore((s) => {
    const panel = panelId ? s.panels[panelId] : null;
    if (!panel || panel.kind !== 'extension') return '';
    return s.extensions.panels.find((view) => view.id === panel.viewId)?.title ?? 'Extension';
  });
  const [problem, setProblem] = useState<string | null>(null);

  const back = async () => {
    const answer = await moveBackToWorkbench();
    if (!answer.ok) setProblem(answer.error ?? 'It could not be moved back.');
  };

  return (
    <div className="panel-window">
      <header className={`panel-window-bar${window.api.platform === 'darwin' ? ' is-mac' : ''}`}>
        <span className="panel-window-title">{title}</span>
        <span className="panel-window-spacer" />
        {problem && <span className="panel-window-problem">{problem}</span>}
        <button className="panel-window-back" onClick={() => void back()} title="Back into the workbench, as a tab">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6.5 3.5L2 8l4.5 4.5M2.5 8H14" />
          </svg>
          Back to the workbench
        </button>
      </header>
      <div className="pane-body panel-window-body">
        {panelId ? (
          <PanelBoundary name="This view">
            <ExtensionView panelId={panelId} showing />
          </PanelBoundary>
        ) : (
          <div className="panel-failed">Nothing here: it went back to the workbench.</div>
        )}
      </div>
    </div>
  );
}
