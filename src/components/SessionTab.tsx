import { memo } from 'react';
import { useStore } from '../state/store';
import { dockTerminal, terminalHome } from '../lib/toolDock';
import { formatBytes, sessionLabel, cutName } from '../lib/labels';
import { SESSION_MIME } from '../lib/drag';
import { SessionMark, CloseGlyph, MinusGlyph } from './icons';
import { useNameMax } from '../lib/useNameMax';
import { followTaskTabs, useTaskTabs, type TaskTab } from '../lib/taskTabs';

followTaskTabs();

/** Where a task's work stands, in one word: what the tab's dot and its hover say. */
function workState(task: TaskTab, busy: boolean): { word: string; tone: string } {
  if (task.stage === 'merged') return { word: 'Merged', tone: 'merged' };
  if (task.pr?.state === 'OPEN') return { word: 'In review', tone: 'review' };
  if (busy) return { word: 'Working', tone: 'working' };
  return { word: 'Waiting for you', tone: 'waiting' };
}

function PriorityGlyph({ code }: { code?: string }) {
  const c = String(code ?? '').toLowerCase();
  if (!c) return null;
  const d = c === 'highest' || c === 'critical' || c === 'urgent' ? 'M3 9l5-4 5 4M3 13l5-4 5 4' : c === 'high' ? 'M3 11l5-5 5 5' : c === 'medium' ? 'M3 6h10M3 10h10' : c === 'low' ? 'M3 5l5 5 5-5' : 'M3 3l5 4 5-4M3 7l5 4 5-4';
  return (
    <svg className={`tab-task-prio is-${c}`} width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

interface Props {
  sessionId: string;
  selected: boolean;
  /** Space is short: drop everything but the name and the state. */
  tight?: boolean;
  /** Part of a group, so it wears the group's tint. */
  grouped?: boolean;
}

/**
 * One tab. It subscribes to its own session rather than the whole map, so a
 * session streaming output only re-renders its own tab — not every pane in the
 * window, several times a second.
 */
function SessionTabView({ sessionId, selected, tight, grouped }: Props) {
  const nameMax = useNameMax();
  const session = useStore((s) => s.sessions[sessionId]);
  const profile = useStore((s) => {
    const owner = s.sessions[sessionId]?.profileId;
    return owner ? s.profiles.find((p) => p.id === owner) : undefined;
  });
  const homedir = useStore((s) => s.homedir);
  // A primitive, deliberately: selecting the verdict object would hand back a new
  // reference on every sweep and redraw every tab in the window for nothing.
  const alert = useStore((s) =>
    s.settings.sessionAlerts && s.analysisBySession[sessionId]?.worst !== 'low'
      ? (s.analysisBySession[sessionId]?.worst ?? null)
      : null,
  );
  const kept = useStore((s) => s.sessionSizes[sessionId]);
  const groupColor = useStore((s) => {
    const owner = s.sessions[sessionId]?.groupId;
    return owner ? (s.groups.find((g) => g.id === owner)?.color ?? null) : null;
  });
  // A tab standing on its own can carry a colour of its own. Inside a group the
  // group's colour wins, so the run of matching underlines stays unbroken.
  const ownColor = useStore((s) =>
    s.sessions[sessionId]?.groupId ? null : (s.sessions[sessionId]?.color ?? null),
  );
  const cameFrom = useStore((s) => {
    const origin = s.sessions[sessionId]?.handoffFrom?.profileId;
    return origin ? (s.profiles.find((p) => p.id === origin)?.name ?? null) : null;
  });
  const renaming = useStore((s) => s.renamingSessionId === sessionId);

  const setRenamingId = useStore((s) => s.setRenamingSessionId);
  const setDraggingId = useStore((s) => s.setDraggingSessionId);
  const focusSession = useStore((s) => s.focusSession);
  const requestClose = useStore((s) => s.requestClose);
  const renameSession = useStore((s) => s.renameSession);
  const openContextMenu = useStore((s) => s.openContextMenu);
  const minimizeSession = useStore((s) => s.minimizeSession);
  // A folder's terminal moved out of it: the arrow puts it back in the folder's strip.
  const home = useStore((s) => terminalHome(sessionId, s));
  // Started from a task on the board: the tab is that task.
  const task = useTaskTabs((s) => s.bySession[sessionId]);

  if (!session) return null;
  const color = profile?.color ?? '#5c6370';

  return (
    <div
      className={`tab${selected ? ' tab-selected' : ''}${session.status === 'exited' ? ' tab-exited' : ''}${session.status === 'paused' ? ' tab-paused' : ''}${tight ? ' is-tight' : ''}${grouped || ownColor ? ' is-grouped' : ''}`}
      style={{
        // A grouped tab is underlined in its group's colour, selected or not:
        // the run of matching underlines is what shows the group at a glance.
        // Ungrouped, the underline marks the selected tab in its account's colour.
        ...(groupColor || ownColor
          ? { ['--group' as string]: groupColor ?? ownColor }
          : selected
            ? { boxShadow: `inset 0 -2px 0 ${color}` }
            : null),
      }}
      draggable={!renaming}
      title={[
        ...(task
          ? [
              `${task.key} — ${task.title}`,
              `${task.status?.label ?? ''}${task.priority?.label ? ` · ${task.priority.label} priority` : ''}`,
              `${workState(task, Boolean(session.busy)).word}${task.pr?.number ? ` · PR #${task.pr.number} ${String(task.pr.state ?? '').toLowerCase()}` : ' · no pull request yet'}`,
              `branch ${task.branch}${task.minutes ? ` · ${Math.floor(task.minutes / 60)}:${String(task.minutes % 60).padStart(2, '0')} effective` : ''}`,
              ...(task.suggest ? [`offered: move it to ${task.suggest.label ?? ''}`] : []),
              '',
            ]
          : []),
        // The whole name first: the tab may be showing only the start of it.
        sessionLabel(session, homedir),
        `${profile?.name ?? 'account'}${profile?.configDir ? '' : ' (default config)'}`,
        session.cwd,
        session.title,
        session.pid ? `pid ${session.pid}` : session.status,
        ...(session.recording ? [`recording · ${formatBytes(kept ?? 0)} kept`] : []),
        ...(cameFrom ? [`conversation carried over from ${cameFrom}`] : []),
      ].join('\n')}
      onDragStart={(event) => {
        setDraggingId(sessionId);
        event.dataTransfer.setData(SESSION_MIME, sessionId);
        event.dataTransfer.effectAllowed = 'move';
      }}
      onDragEnd={() => setDraggingId(null)}
      onMouseDown={() => focusSession(sessionId)}
      onDoubleClick={() => setRenamingId(sessionId)}
      onContextMenu={(event) => {
        event.preventDefault();
        focusSession(sessionId);
        openContextMenu(sessionId, event.clientX, event.clientY);
      }}
    >
      {/*
        The account as a colour, and what the tab *is* as a shape.

        The account used to be spelled out in front of every tab, which cost more
        room than the name of the session itself — and the name is the part you
        are reading. This says it in nine pixels, and hovering says it in words.
        The shape is the second thing it says: with seventeen tabs open, which of
        them are conversations and which are plain shells is exactly what you
        were squinting for, and it costs no width at all.
      */}
      <span
        className="tab-mark"
        title={`${kindOf(session.kind)} · ${profile?.name ?? 'account'}${profile?.configDir ? '' : ' (default config)'}`}
      >
        <SessionMark kind={session.kind} color={color} />
      </span>
      {alert && (
        <span
          className={`tab-alert is-${alert}`}
          title="This session needs a look — open the monitor"
          onClick={(event) => {
            event.stopPropagation();
            useStore.getState().openMonitor(sessionId);
          }}
        />
      )}
      {session.handoffFrom && (
        <span className="tab-handoff" title={`Conversation carried over from ${cameFrom ?? 'another account'}`}>
          ↷
        </span>
      )}
      {session.recording && (
        <span
          className="tab-record"
          title={`Conversation kept and searchable — ${formatBytes(kept ?? 0)} so far`}
        />
      )}
      {session.busy && (
        <span className="tab-busy" style={{ borderColor: color, borderTopColor: 'transparent' }} />
      )}
      {renaming ? (
        <input
          className="tab-rename"
          autoFocus
          defaultValue={session.customTitle ?? sessionLabel(session, homedir)}
          onBlur={(event) => {
            renameSession(sessionId, event.target.value.trim() || null);
            setRenamingId(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
            if (event.key === 'Escape') setRenamingId(null);
          }}
        />
      ) : (
        task ? (
          <span className="tab-task">
            <span className={`tab-task-dot is-${workState(task, Boolean(session.busy)).tone}`} />
            <span className="tab-task-key">{task.key}</span>
            <PriorityGlyph code={task.priority?.code} />
            {!tight && <span className="tab-task-title">{cutName(task.title, Math.max(12, nameMax - task.key.length - 4))}</span>}
            {task.pr?.state === 'OPEN' && <span className="tab-task-pr">PR</span>}
          </span>
        ) : (
          <span className="tab-title">{cutName(sessionLabel(session, homedir), nameMax)}</span>
        )
      )}
      {/* Running by itself, or stopped because it needs you — the second is the one
          worth spotting from across the screen. */}
      {session.autopilot && (
        <span
          className={`tab-auto${session.autopilotState === 'waiting-for-you' ? ' needs-you' : ''}`}
          title={
            session.autopilotState === 'waiting-for-you'
              ? `Stopped for you${session.autopilotAsking ? ` — ${session.autopilotAsking}` : ''}`
              : session.autopilotState === 'done'
                ? 'Working on its own — nothing left to do'
                : 'Working on its own'
          }
        >
          {session.autopilotState === 'waiting-for-you' ? '✋' : '⏵⏵'}
        </span>
      )}
      {session.unread && !selected && <span className="tab-unread" />}
      {/* Set aside, then closed: the reversible one comes first, so the reach for
          it is never a reach past the one that ends the conversation. */}
      {home && (
        <button
          className="tab-min tab-dock"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            dockTerminal(home, sessionId);
          }}
          title="Back into the folder — docked at its foot, beside its stripe"
          aria-label="Back into the folder"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8.5 7.5V3.5M8.5 7.5h4M8.5 7.5 13 3" />
            <path d="M11.5 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.5" />
          </svg>
        </button>
      )}
      <button
        className="tab-min"
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          minimizeSession(sessionId);
        }}
        title="Set this tab aside — it keeps running, and you get its space back"
        aria-label="Minimize session"
      >
        <MinusGlyph />
      </button>
      <button
        className="tab-close"
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          requestClose(sessionId);
        }}
        aria-label="Close session"
      >
        <CloseGlyph />
      </button>
    </div>
  );
}

/** What a tab is, in one word, for what you get when you hover its mark. */
function kindOf(kind: 'claude' | 'shell' | 'login') {
  if (kind === 'shell') return 'shell';
  if (kind === 'login') return 'signing in';
  return 'Claude';
}

/** Memoized: a parent re-rendering with the same props leaves it alone. */
export const SessionTab = memo(SessionTabView);
