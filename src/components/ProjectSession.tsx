import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  asFilePanel,
  bringIntoSide,
  closeSideSession,
  groupSideSessions,
  sendToWorkbench,
  showSideSession,
  sideSessionsOf,
  startProjectSession,
  tellShowing,
  useStore,
} from '../state/store';
import { allTabs } from '../state/layout';
import { sessionLabel } from '../lib/labels';
import type { FilePanel, Session, SessionGroup } from '../state/types';
import { Popover } from './Popover';
import { TerminalSlot } from './TerminalSlot';
import { useCodeStripe } from './ToolWindows';

/*
 * The project's sessions, docked in its folder as IntelliJ docks its
 * right-hand tool windows: one button per session down the right stripe —
 * by group, each group in its colour — and the one picked open beside the
 * editor, or along the foot.
 *
 * Each is a normal Claude session — in the roster, the history, autopilot, the
 * messages between sessions — started in the project's folder and told about
 * it: what is open in the IDE, the other sessions' history it may read, and
 * whether it works when asked or as an agent (Settings → Sessions). A session
 * from the workbench can be brought in, and sent back out.
 */

const SESSION_ICON = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 3.5h11v7.2h-6l-3 2.3v-2.3h-2z" />
    <path d="M5.2 6.2 6.7 7.4 5.2 8.6M8 8.6h2.6" />
  </svg>
);
const PLUS = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <path d="M8 3.5v9M3.5 8h9" />
  </svg>
);

const NO_IDS: string[] = [];

/** The folder's docked sessions, by group: the groups in the order they were made, the ungrouped last. */
function useDocked(panelId: string) {
  const panel = useStore((s) => asFilePanel(s.panels[panelId]) as FilePanel | null);
  const ids = useStore(useShallow((s) => {
    const p = asFilePanel(s.panels[panelId]) as FilePanel | null;
    return p ? sideSessionsOf(p, s.sessions) : NO_IDS;
  }));
  const sessions = useStore(useShallow((s) => ids.map((id) => s.sessions[id]).filter(Boolean) as Session[]));
  const groups = useStore((s) => s.groups);
  const order = (session: Session) => {
    const at = groups.findIndex((g) => g.id === session.groupId);
    return at === -1 ? groups.length : at;
  };
  const sorted = [...sessions].sort((a, b) => order(a) - order(b));
  return { panel, sessions: sorted, groups };
}

function shortName(session: Session, home: string) {
  const name = session.customTitle ?? sessionLabel(session, home);
  return name.length > 9 ? `${name.slice(0, 8)}…` : name;
}

export function RightStripe({ panelId }: { panelId: string }) {
  const stripe = useCodeStripe(panelId);
  const { panel, sessions, groups } = useDocked(panelId);
  const home = useStore((s) => s.homedir);
  const [adding, setAdding] = useState(false);
  const plus = useRef<HTMLButtonElement>(null);
  if (!stripe || !panel) return null;
  const front = panel.sideOpen ? panel.sideSessionId : null;
  let lastGroup: string | null | undefined;

  return (
    <nav className="tool-rail is-in-folder is-right" aria-label="The project's sessions">
      <div className="tool-stripe">
        {sessions.map((session) => {
          const group = groups.find((g) => g.id === session.groupId) ?? null;
          const divider = lastGroup !== undefined && lastGroup !== (group?.id ?? null);
          lastGroup = group?.id ?? null;
          const on = front === session.id;
          return (
            <div key={session.id} className="side-stripe-item">
              {divider && <span className="side-stripe-divider" />}
              <button
                className={`activity tool-window${on ? ' is-front' : ''}`}
                style={group ? ({ '--group': group.color } as React.CSSProperties) : undefined}
                data-grouped={group ? '' : undefined}
                title={`${session.customTitle ?? sessionLabel(session, home)}${group ? ` — ${group.name}` : ''}\n${session.cwd}`}
                onClick={() => (on ? useStore.getState().patchPanel(panelId, { sideOpen: false }) : showSideSession(panelId, session.id))}
              >
                {SESSION_ICON}
                <span className="tool-window-label">{shortName(session, home)}</span>
                {session.busy && <span className="tool-window-badge" title="Working" />}
                {!session.busy && session.unread && !on && <span className="tool-window-badge is-paused" title="Has something new" />}
              </button>
            </div>
          );
        })}
        <button
          ref={plus}
          className={`activity tool-window is-more${adding ? ' is-front' : ''}`}
          title={sessions.length ? 'Another session for this project…' : 'A session for this project — it knows what is open here and can read the other sessions'}
          onClick={() => setAdding((was) => !was)}
        >
          {PLUS}
          <span className="tool-window-label">{sessions.length ? 'New' : 'Session'}</span>
        </button>
      </div>
      {adding && <AddMenu panelId={panelId} anchorEl={plus.current} onClose={() => setAdding(false)} />}
    </nav>
  );
}

/** What the + offers: a new session, one in a group, a conversation to continue, a workbench session to bring in. */
function AddMenu({ panelId, anchorEl, onClose }: { panelId: string; anchorEl: HTMLElement | null; onClose(): void }) {
  const panel = useStore((s) => asFilePanel(s.panels[panelId]) as FilePanel | null);
  const groups = useStore((s) => s.groups);
  const home = useStore((s) => s.homedir);
  // Workbench sessions of this window, this project's first: the ones that can be brought in.
  const outside = useStore(useShallow((s) => {
    const p = asFilePanel(s.panels[panelId]) as FilePanel | null;
    if (!p?.root) return [] as Session[];
    const tabs = new Set([...allTabs(s.layout), ...s.minimized.map((m) => m.sessionId)]);
    return Object.values(s.sessions)
      .filter((one) => tabs.has(one.id) && one.kind === 'claude')
      .sort((a, b) => Number(b.cwd.startsWith(p.root!)) - Number(a.cwd.startsWith(p.root!)));
  }));
  const live = useStore(useShallow((s) => new Set(Object.values(s.sessions).map((one) => one.claudeSessionId).filter(Boolean))));
  if (!panel) return null;
  const kept = (panel.sideKept ?? []).filter((one) => !live.has(one.conversation));
  const go = (fn: () => void) => () => {
    onClose();
    fn();
  };
  return (
    <Popover anchorEl={anchorEl} onClose={onClose} menu>
      <div className="side-menu">
        <button className="menu-item" onClick={go(() => void startProjectSession(panelId))}>
          <span>New session</span>
          <kbd>in {panel.root?.split('/').pop()}</kbd>
        </button>
        {groups.length > 0 && <div className="menu-label">New session in a group</div>}
        {groups.map((group) => (
          <button key={group.id} className="menu-item" onClick={go(() => void startProjectSession(panelId, { groupId: group.id }))}>
            <span>
              <i className="side-swatch" style={{ background: group.color }} />
              {group.name}
            </span>
          </button>
        ))}
        {kept.length > 0 && (
          <>
            <div className="menu-separator" />
            <div className="menu-label">Continue a conversation</div>
            {kept.slice(0, 6).map((one) => (
              <button key={one.conversation} className="menu-item" onClick={go(() => void startProjectSession(panelId, { resume: one.conversation, groupId: one.groupId }))}>
                <span>{one.title ?? `Conversation ${one.conversation.slice(0, 8)}`}</span>
              </button>
            ))}
          </>
        )}
        {outside.length > 0 && window.api.windowKind !== 'ide' && (
          <>
            <div className="menu-separator" />
            <div className="menu-label">Bring a session here</div>
            {outside.slice(0, 10).map((one) => (
              <button key={one.id} className="menu-item" onClick={go(() => bringIntoSide(panelId, one.id))} title={one.cwd}>
                <span>{one.customTitle ?? sessionLabel(one, home)}</span>
                <kbd>{one.cwd.split('/').pop()}</kbd>
              </button>
            ))}
          </>
        )}
      </div>
    </Popover>
  );
}

const MIN_WIDTH = 300;
const MIN_HEIGHT = 140;

/** Folds the panel away, keeping its session running: the stripe's button brings it back. */
function HideButton({ panelId, place }: { panelId: string; place: 'right' | 'bottom' }) {
  return (
    <button
      className="icon-btn tiny"
      title="Hide the panel — the session keeps running"
      aria-label="Hide the panel"
      onClick={() => useStore.getState().patchPanel(panelId, { sideOpen: false })}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        {place === 'right' ? <path d="M6 4l4 4-4 4" /> : <path d="M4 6l4 4 4-4" />}
      </svg>
    </button>
  );
}

/** The session picked, open beside the editor or along the foot. */
export function ProjectSessionSide({ panelId, place }: { panelId: string; place: 'right' | 'bottom' }) {
  const panel = useStore((s) => asFilePanel(s.panels[panelId]) as FilePanel | null);
  const patchPanel = useStore((s) => s.patchPanel);
  const sideId = panel?.sideSessionId ?? null;
  const session = useStore((s) => (sideId ? s.sessions[sideId] : undefined));
  const group = useStore((s) => (session?.groupId ? s.groups.find((g) => g.id === session.groupId) ?? null : null));
  const mode = useStore((s) => s.settings.projectSessionMode ?? 'onDemand');
  const reach = useStore((s) => s.settings.sessionHistoryReach ?? 'project');
  const home = useStore((s) => s.homedir);
  const active = panel?.active ?? null;
  const openCount = panel?.open?.length ?? 0;
  const [grouping, setGrouping] = useState(false);
  const groupChip = useRef<HTMLButtonElement>(null);

  // What the folder shows, told to its sessions whenever it changes.
  useEffect(() => {
    if (sideId) tellShowing(panelId);
  }, [panelId, sideId, active, openCount]);

  /*
   * A session that ended some other way — it exited, or was closed from its tab
   * — takes the panel with it too. Only when there was one: the empty panel a
   * person opened on purpose, to start a session, stays.
   */
  const hadSession = useRef(false);
  const showing = Boolean(panel?.sideOpen && sideId && session);
  useEffect(() => {
    if (showing) hadSession.current = true;
    else if (hadSession.current && panel?.sideOpen && !session) {
      hadSession.current = false;
      patchPanel(panelId, { sideOpen: false });
    }
  }, [showing, session, panel?.sideOpen, panelId, patchPanel]);

  const myPlace = panel?.sidePlace ?? 'right';
  if (!panel?.sideOpen || myPlace !== place) return null;

  if (!sideId || !session) {
    return (
      <aside className={`project-side is-${place} is-empty`} style={place === 'right' ? { width: Math.max(MIN_WIDTH, panel.sideWidth ?? 440) } : { height: Math.max(MIN_HEIGHT, panel.sideHeight ?? 300) }}>
        <header className="project-side-head">
          <span className="project-side-name">Project session</span>
          <span style={{ flex: 1 }} />
          <HideButton panelId={panelId} place={place} />
        </header>
        <div className="project-side-empty">
          <p>No session open for this project.</p>
          <button className="primary-btn" onClick={() => void startProjectSession(panelId)}>
            New session
          </button>
          {(panel.sideKept ?? []).slice(0, 3).map((one) => (
            <button key={one.conversation} className="ghost-btn" onClick={() => void startProjectSession(panelId, { resume: one.conversation, groupId: one.groupId })}>
              Continue {one.title ?? `conversation ${one.conversation.slice(0, 8)}`}
            </button>
          ))}
        </div>
      </aside>
    );
  }

  const width = Math.max(MIN_WIDTH, panel.sideWidth ?? 440);
  const height = Math.max(MIN_HEIGHT, panel.sideHeight ?? 300);
  const drag = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const move = (e: PointerEvent) =>
      place === 'right'
        ? patchPanel(panelId, { sideWidth: Math.max(MIN_WIDTH, Math.min(1400, width + (startX - e.clientX))) })
        : patchPanel(panelId, { sideHeight: Math.max(MIN_HEIGHT, Math.min(1000, height + (startY - e.clientY))) });
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <aside className={`project-side is-${place}`} style={place === 'right' ? { width } : { height }}>
      <div className={`project-side-resizer is-${place}`} onPointerDown={drag} />
      <header className="project-side-head">
        <span className="project-side-name" title={session.cwd}>
          {session.customTitle ?? sessionLabel(session, home)}
        </span>
        <button
          ref={groupChip}
          className={`project-side-chip is-button${group ? ' is-group' : ''}`}
          style={group ? ({ '--group': group.color } as React.CSSProperties) : undefined}
          title="Its group"
          onClick={() => setGrouping((was) => !was)}
        >
          {group ? group.name : 'No group'} ▾
        </button>
        <span className={`project-side-chip${mode === 'agent' ? ' is-agent' : ''}`} title={mode === 'agent' ? 'Works on its own, and hears about failed builds (Settings → Sessions)' : 'Does what it is asked (Settings → Sessions)'}>
          {mode === 'agent' ? 'agent' : 'on demand'}
        </span>
        <span className="project-side-chip" title="Whose history it can read (Settings → Sessions)">
          {reach === 'all' ? 'all history' : 'project history'}
        </span>
        <span style={{ flex: 1 }} />
        <button
          className="icon-btn tiny"
          title={place === 'right' ? 'Dock along the foot' : 'Dock at the right'}
          aria-label="Move"
          onClick={() => patchPanel(panelId, { sidePlace: place === 'right' ? 'bottom' : 'right' })}
        >
          {place === 'right' ? (
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <rect x="2" y="2.5" width="12" height="11" rx="1.2" />
              <path d="M2 9.5h12" />
            </svg>
          ) : (
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <rect x="2" y="2.5" width="12" height="11" rx="1.2" />
              <path d="M10 2.5v11" />
            </svg>
          )}
        </button>
        {window.api.windowKind !== 'ide' && (
          <button className="icon-btn tiny" title="Out to the workbench, as a tab" aria-label="Out to the workbench" onClick={() => sendToWorkbench(panelId, session.id)}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="4.5" width="9.5" height="9" rx="1.2" />
              <path d="M6 2.5h7.5V10M9 7l4.5-4.5" />
            </svg>
          </button>
        )}
        <HideButton panelId={panelId} place={place} />
        <button className="icon-btn tiny" title="Close this session" aria-label="Close session" onClick={() => closeSideSession(panelId, session.id)}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
          </svg>
        </button>
        <button className="icon-btn tiny" title="Hide — it keeps running" aria-label="Hide" onClick={() => patchPanel(panelId, { sideOpen: false })}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M3.5 8h9" />
          </svg>
        </button>
      </header>
      {grouping && <GroupMenu sessionId={session.id} anchorEl={groupChip.current} onClose={() => setGrouping(false)} />}
      <div className="project-side-body">
        <TerminalSlot key={sideId} sessionId={sideId} />
      </div>
    </aside>
  );
}

/** Which group a docked session is in: none, one there is, or a new one. */
function GroupMenu({ sessionId, anchorEl, onClose }: { sessionId: string; anchorEl: HTMLElement | null; onClose(): void }) {
  const groups = useStore((s) => s.groups);
  const current = useStore((s) => s.sessions[sessionId]?.groupId ?? null);
  const [naming, setNaming] = useState(false);
  const pick = (group: SessionGroup | null) => {
    useStore.getState().assignToGroup(sessionId, group?.id ?? null);
    onClose();
  };
  return (
    <Popover anchorEl={anchorEl} onClose={onClose} menu>
      <div className="side-menu">
        <button className={`menu-item${current === null ? ' is-on' : ''}`} onClick={() => pick(null)}>
          <span>No group</span>
        </button>
        {groups.map((group) => (
          <button key={group.id} className={`menu-item${current === group.id ? ' is-on' : ''}`} onClick={() => pick(group)}>
            <span>
              <i className="side-swatch" style={{ background: group.color }} />
              {group.name}
            </span>
          </button>
        ))}
        <div className="menu-separator" />
        {naming ? (
          <label className="field">
            <span>New group</span>
            <input
              autoFocus
              placeholder="Backend, Reviews…"
              onKeyDown={(event) => {
                if (event.key === 'Escape') setNaming(false);
                if (event.key !== 'Enter') return;
                const name = (event.target as HTMLInputElement).value.trim();
                if (name) groupSideSessions([sessionId], name);
                onClose();
              }}
            />
          </label>
        ) : (
          <button className="menu-item" onClick={() => setNaming(true)}>
            <span>New group…</span>
          </button>
        )}
      </div>
    </Popover>
  );
}
