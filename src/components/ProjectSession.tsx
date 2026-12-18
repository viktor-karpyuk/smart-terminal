import { useEffect } from 'react';
import { asFilePanel, tellShowing, toggleProjectSession, useStore } from '../state/store';
import { TerminalSlot } from './TerminalSlot';
import { useCodeStripe } from './ToolWindows';

/*
 * The project's own session, docked at the right of its folder as IntelliJ
 * docks its right-hand tool windows: a stripe down the right edge, and the
 * session beside the editor when it is open.
 *
 * It is a normal Claude session — in the roster, the history, autopilot, the
 * messages between sessions — started in the project's folder and told about
 * it: what is open in the IDE, the other sessions' history it may read, and
 * whether it works when asked or as an agent (Settings → Sessions).
 */

const SESSION_ICON = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 3.5h11v7.2h-6l-3 2.3v-2.3h-2z" />
    <path d="M5.2 6.2 6.7 7.4 5.2 8.6M8 8.6h2.6" />
  </svg>
);

export function RightStripe({ panelId }: { panelId: string }) {
  const stripe = useCodeStripe(panelId);
  const open = useStore((s) => Boolean(asFilePanel(s.panels[panelId])?.sideOpen));
  const sideId = useStore((s) => asFilePanel(s.panels[panelId])?.sideSessionId ?? null);
  const state = useStore((s) => (sideId ? s.sessions[sideId] : undefined));
  if (!stripe) return null;
  const live = Boolean(state);
  return (
    <nav className="tool-rail is-in-folder is-right" aria-label="Tool windows on the right">
      <button
        className={`activity tool-window${open && live ? ' is-front' : live ? ' is-aside' : ''}`}
        title={live ? (open ? 'Hide the project session' : 'Show the project session') : 'Start a session for this project — it knows what is open here and can read the other sessions'}
        onClick={() => void toggleProjectSession(panelId)}
      >
        {SESSION_ICON}
        <span className="tool-window-label">Session</span>
        {state?.busy && <span className="tool-window-badge" title="Working" />}
        {state?.unread && !open && <span className="tool-window-badge is-paused" title="Has something new" />}
      </button>
    </nav>
  );
}

const MIN_WIDTH = 300;

export function ProjectSessionSide({ panelId }: { panelId: string }) {
  const panel = useStore((s) => asFilePanel(s.panels[panelId]));
  const patchPanel = useStore((s) => s.patchPanel);
  const sideId = panel?.sideSessionId ?? null;
  const session = useStore((s) => (sideId ? s.sessions[sideId] : undefined));
  const mode = useStore((s) => s.settings.projectSessionMode ?? 'onDemand');
  const reach = useStore((s) => s.settings.sessionHistoryReach ?? 'project');
  const active = panel?.active ?? null;
  const openCount = panel?.open?.length ?? 0;

  // What the folder shows, told to its session whenever it changes.
  useEffect(() => {
    if (sideId) tellShowing(panelId);
  }, [panelId, sideId, active, openCount]);

  if (!panel?.sideOpen || !sideId || !session) return null;
  const width = Math.max(MIN_WIDTH, panel.sideWidth ?? 440);

  const drag = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const move = (e: PointerEvent) => patchPanel(panelId, { sideWidth: Math.max(MIN_WIDTH, Math.min(1200, startWidth + (startX - e.clientX))) });
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <aside className="project-side" style={{ width }}>
      <div className="project-side-resizer" onPointerDown={drag} />
      <header className="project-side-head">
        <b>Session</b>
        <span className="project-side-name" title={session.cwd}>
          {session.customTitle ?? session.title}
        </span>
        <span className={`project-side-chip${mode === 'agent' ? ' is-agent' : ''}`} title={mode === 'agent' ? 'Works on its own, and hears about failed builds (Settings → Sessions)' : 'Does what it is asked (Settings → Sessions)'}>
          {mode === 'agent' ? 'agent' : 'on demand'}
        </span>
        <span className="project-side-chip" title="Whose history it can read (Settings → Sessions)">
          {reach === 'all' ? 'all sessions' : 'this project'}
        </span>
        <span style={{ flex: 1 }} />
        <button className="icon-btn tiny" title="New conversation" aria-label="New conversation" onClick={() => void toggleProjectSession(panelId, { fresh: true })}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M8 3.5v9M3.5 8h9" />
          </svg>
        </button>
        <button className="icon-btn tiny" title="Hide — it keeps running" aria-label="Hide" onClick={() => patchPanel(panelId, { sideOpen: false })}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M3.5 8h9" />
          </svg>
        </button>
      </header>
      <div className="project-side-body">
        <TerminalSlot key={sideId} sessionId={sideId} />
      </div>
    </aside>
  );
}
