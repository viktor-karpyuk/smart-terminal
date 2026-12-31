import { useEffect, useState } from 'react';
import { useStore, giveSessions } from '../state/store';
import type { Session } from '../state/types';
import { Popover } from './Popover';
import { leafOfTab } from '../state/layout';
import { legible } from '../lib/looks';
import { handOverSession } from '../lib/remoteWork';
import type { RemoteComputer } from '../global';

/** Where the fold of the menu's groups is remembered, and from how many groups a search is worth its row. */
const GROUPS_FOLDED = 'st.menu.groups.folded';
const GROUPS_SEARCH_FROM = 6;

/** Right-click menu for a session, wherever it is listed. */
export function SessionContextMenu() {
  const menu = useStore((s) => s.contextMenu);
  const onClose = useStore((s) => s.closeContextMenu);
  if (!menu) return null;
  return <Menu sessionId={menu.sessionId} x={menu.x} y={menu.y} onClose={onClose} />;
}

function Menu({
  sessionId,
  x,
  y,
  onClose,
}: {
  sessionId: string;
  x: number;
  y: number;
  onClose(): void;
}) {
  const session = useStore((s) => s.sessions[sessionId]);
  const profile = useStore((s) => s.profiles.find((p) => p.id === s.sessions[sessionId]?.profileId));
  const profiles = useStore((s) => s.profiles);
  const authByProfile = useStore((s) => s.authByProfile);
  const [pickingAccount, setPickingAccount] = useState(false);
  // The person's other computers, asked for when the menu opens: there are none on most machines, and then nothing is shown.
  const [computers, setComputers] = useState<RemoteComputer[]>([]);
  useEffect(() => {
    let live = true;
    window.api.remoteWork.call('computers').then((answer) => live && answer?.ok && setComputers(answer.computers ?? []), () => undefined);
    return () => {
      live = false;
    };
  }, []);
  /**
   * How this session is going, as one short string.
   *
   * A string rather than the verdict itself: selecting the object would hand back
   * a new reference every time the monitor sweeps, and a menu that rebuilds while
   * somebody is reading it is worse than one that says nothing.
   */
  const healthText = useStore((s) => {
    const verdict = s.analysisBySession[sessionId];
    if (!verdict?.ok) return null;
    const share = verdict.context.window
      ? Math.round((verdict.context.last / verdict.context.window) * 100)
      : 0;
    return verdict.worst ? `${share}% · ${verdict.worst}` : `${share}%`;
  });
  const healthWorst = useStore((s) => s.analysisBySession[sessionId]?.worst ?? null);
  /** Whether this session's own size is the thing worth restarting to escape. */
  const heavy = useStore((s) => {
    const verdict = s.analysisBySession[sessionId];
    if (!verdict?.ok || !verdict.context.window) return false;
    return verdict.context.last / verdict.context.window >= 0.6;
  });
  const health = healthText ? { text: healthText, worst: healthWorst } : null;
  const store = useStore.getState();
  if (!session) return null;

  // What is actually happening in this tab right now. The menu turns on this:
  // offering "Run Claude here" while Claude is running types the words into
  // Claude's own prompt, which is worse than not offering it at all.
  const exited = session.status === 'exited';
  const paused = session.status === 'paused';
  const foreground = session.foreground ?? null;
  const claudeUp = Boolean(foreground?.includes('claude'));
  const settling = !exited && !claudeUp && session.status === 'starting';
  const busyWith = !exited && !claudeUp && foreground ? foreground : null;
  const hostsClaude = session.kind === 'claude' || Boolean(session.claudeSessionId);
  const idle = !exited && !claudeUp && !settling && !busyWith;

  const state = exited
    ? `exited${session.exitCode !== null ? ` (${session.exitCode})` : ''}`
    : claudeUp
      ? session.busy
        ? 'Claude · working'
        : 'Claude · waiting for you'
      : settling
        ? 'starting…'
        : busyWith
          ? `running ${busyWith}`
          : 'shell';

  // Somewhere else to run Claude from. An account you are not signed in to would
  // only put you at a login prompt, so it is not offered as a place to run.
  const signedInElsewhere = profiles.filter(
    (p) => p.id !== session.profileId && authByProfile[p.id]?.loggedIn,
  );
  // A tab with no conversation of its own can simply change hands. One that has a
  // thread moves by handoff instead, so the thread travels with it.
  const otherAccounts = session.claudeSessionId ? [] : signedInElsewhere;
  const moveTargets = session.claudeSessionId ? signedInElsewhere : [];

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    <Popover anchorPoint={{ x, y }} onClose={onClose}>
      <div className="menu-heading">
        <span className="tab-dot" style={{ background: profile?.color }} />
        <span style={{ color: legible(profile?.color ?? '') }}>{profile?.name}</span>
        <span className="menu-heading-pid">{state}</span>
      </div>

      {/*
        First, and always there, because it is the one item that is about the
        session rather than about doing something to it — and it carries its own
        answer: the reading is already in hand, so the menu can say how the
        session is doing without being opened.
      */}
      {/* In a window of another computer: back to that computer's own window, still running. */}
      {window.api.remoteMachine && (
        <MenuItem
          label={`Give back to ${window.api.remoteMachine}`}
          hint="keeps running"
          onClick={run(() => void giveSessions([sessionId], 'workbench'))}
        />
      )}
      <MenuItem
        label="Session monitor"
        hint={health?.text}
        hintTone={health?.worst ?? null}
        onClick={run(() => store.openMonitor(sessionId))}
      />

      {/*
        The conversation behind the tab. Worth being able to reach: it is what
        `claude --resume` takes, what names the transcript on disk, and what one
        session gives another when it needs to point at an exact thread.
      */}
      {session.claudeSessionId && (
        <MenuItem
          label="Copy the conversation id"
          hint={session.claudeSessionId.slice(0, 8)}
          onClick={run(() => navigator.clipboard.writeText(session.claudeSessionId as string))}
        />
      )}

      {exited && (
        <MenuItem label="Start again" hint="⌘R" onClick={run(() => store.restartSession(sessionId))} />
      )}

      {/*
        Paused is its own state, so it gets its own pair of verbs. Picking one
        up is not restarting it — the conversation is still there and comes back
        whole, which is the entire point of having put it down.
      */}
      {paused && (
        <MenuItem
          label="Pick it up"
          hint="same conversation"
          onClick={run(() => store.resumeSession(sessionId))}
        />
      )}

      {!exited && !paused && hostsClaude && (
        <MenuItem
          label="Pause"
          hint="stops it, keeps everything"
          onClick={run(() => store.pauseSession(sessionId))}
        />
      )}

      {/*
        Two ways to start over, and they are not variations of each other.
        Resuming brings the conversation back whole, which is almost always what
        is wanted. Starting clean throws it away and opens the new one with a
        brief instead — the answer when the conversation's own weight is the
        problem, which is exactly when the monitor is complaining.
      */}
      {session.kind === 'claude' && session.claudeSessionId && !exited && (
        <MenuItem
          label="Start again, clean"
          hint={heavy ? 'drops the context' : 'no conversation'}
          hintTone={heavy ? 'high' : null}
          onClick={run(() => store.restartSession(sessionId, { fresh: true }))}
        />
      )}

      {claudeUp && (
        <MenuItem
          label="Interrupt Claude"
          hint="esc"
          onClick={run(() => store.sendInput(sessionId, '\x1b'))}
        />
      )}

      {busyWith && (
        <MenuItem
          label={`Interrupt ${busyWith}`}
          hint="⌃C"
          onClick={run(() => store.sendInput(sessionId, '\x03'))}
        />
      )}

      {idle && (
        <>
          <MenuItem
            label={session.claudeSessionId ? 'Continue the conversation' : 'Run Claude here'}
            hint="⌘⏎"
            onClick={run(() => store.runClaudeIn(sessionId))}
          />
          {otherAccounts.length > 0 &&
            (pickingAccount ? (
              <>
                <div className="menu-label">Run Claude as</div>
                {otherAccounts.map((target) => (
                  <button
                    key={target.id}
                    className="menu-item"
                    onClick={run(() => store.runClaudeIn(sessionId, target.id))}
                  >
                    <span>
                      <i className="group-dot" style={{ background: target.color, marginRight: 7 }} />
                      {target.name}
                    </span>
                    <kbd title={authByProfile[target.id]?.email ?? 'signed in'}>
                      {authByProfile[target.id]?.email ?? 'signed in'}
                    </kbd>
                  </button>
                ))}
                <p className="form-hint">
                  Starts a new conversation on that account and moves this tab to it. The
                  conversation already here stays where it is.
                </p>
              </>
            ) : (
              <MenuItem label="Run Claude as…" hint="other account" onClick={() => setPickingAccount(true)} />
            ))}
          <MenuItem
            label="Resume a conversation…"
            onClick={run(() => store.pickConversationIn(sessionId))}
          />
        </>
      )}

      {/*
        Everything here that is on or off, together and drawn one way: the
        label says what it does and never changes, the switch says whether it
        is on. Flipping one leaves the menu open, so the switch is seen to move.
      */}
      {(hostsClaude || session.lastCommand) && (
        <>
          <div className="menu-separator" />
          {hostsClaude && (
            <MenuToggle
              label="Keep working on its own"
              on={Boolean(session.autopilot)}
              status={session.autopilot ? autopilotHint(session, { short: true }) : undefined}
              title={
                session.autopilot
                  ? `It carries on by itself, and stops when something needs you. Now: ${autopilotHint(session)}`
                  : 'Let it carry on by itself between turns'
              }
              onToggle={() => store.setAutopilot(sessionId, !session.autopilot)}
            />
          )}
          {hostsClaude && (
            <MenuToggle
              label="Record the conversation"
              on={Boolean(session.recording)}
              onToggle={() => store.setRecording(sessionId, !session.recording)}
            />
          )}
          {/*
            Only worth offering once there is something to bring back. The app
            cannot tell a dev server from a migration, so this is per session
            and off until someone says otherwise.
          */}
          {session.lastCommand && (
            <MenuToggle
              label="Rerun its command on return"
              on={Boolean(session.resumeCommand)}
              title={`Start ${session.lastCommand} again whenever this session comes back`}
              onToggle={() => store.setResumeCommand(sessionId, !session.resumeCommand)}
            />
          )}
        </>
      )}

      <LookSection session={session} />
      <GroupSection session={session} onClose={onClose} />
      <div className="menu-separator" />
      <MenuItem
        label="Set aside"
        hint="keeps running"
        onClick={run(() => store.minimizeSession(sessionId))}
      />
      <MenuItem label="Rename…" hint="⌘E" onClick={run(() => store.setRenamingSessionId(sessionId))} />
      <MenuItem label="Duplicate" hint="⇧⌘K" onClick={run(() => store.duplicateSession(sessionId))} />
      {/*
        The conversation, not only the folder: a new session that already knows
        everything this one was told, to take somewhere else. Claude's own
        --fork-session, so the original carries on exactly as it was.
      */}
      {session.kind === 'claude' && session.claudeSessionId && (
        <MenuItem
          label="Clone the conversation"
          hint="new session, same context"
          onClick={run(() => void store.cloneSession(sessionId))}
        />
      )}
      {!exited && (
        <MenuItem
          label="Restart"
          hint={claudeUp || busyWith ? 'ends what is running' : '⌘R'}
          danger={claudeUp || Boolean(busyWith)}
          onClick={run(() => store.restartSession(sessionId))}
        />
      )}

      {moveTargets.length > 0 && (
        <>
          <div className="menu-separator" />
          <div className="menu-label">Move conversation to</div>
          {moveTargets.map((target) => (
            <MenuItem
              key={target.id}
              label={target.name}
              hint={authByProfile[target.id]?.subscriptionType ?? undefined}
              onClick={run(() => store.handoffSession(sessionId, target.id))}
            />
          ))}
        </>
      )}

      {session.claudeSessionId && !exited && computers.length > 0 && (
        <>
          <div className="menu-separator" />
          {/* Its conversation, its branch and what is not committed go on there; it closes here once that computer has it. */}
          <div className="menu-label">Hand over to computer</div>
          {computers.map((computer) => (
            <MenuItem
              key={computer.key}
              label={computer.label}
              hint={computer.online ? 'goes on there' : 'not connected'}
              onClick={run(() => void handOverSession(sessionId, computer))}
            />
          ))}
        </>
      )}

      <div className="menu-separator" />
      {/*
        The folder this session is working in, opened beside it. A session
        already knows where it is — asking which folder, when the answer is on
        the tab you right-clicked, is a question with one answer.
      */}
      <MenuItem
        label="Open its folder"
        hint={folderName(session.cwd)}
        onClick={run(() => {
          const leaf = leafOfTab(store.layout, sessionId);
          store.openFilePanel({ leafId: leaf?.id, side: 'right', root: session.cwd });
        })}
      />
      <MenuItem
        label="Open its folder here"
        hint="same section"
        onClick={run(() => {
          const leaf = leafOfTab(store.layout, sessionId);
          store.openFilePanel({ leafId: leaf?.id, side: 'center', root: session.cwd });
        })}
      />

      <div className="menu-separator" />
      <MenuItem label="Split right" hint="⌘D" onClick={run(() => store.splitActive('row'))} />
      <MenuItem label="Split down" hint="⇧⌘D" onClick={run(() => store.splitActive('column'))} />
      <div className="menu-separator" />
      <MenuItem label="Close" hint="⌘W" danger onClick={run(() => store.requestClose(sessionId))} />
    </Popover>
  );
}

/** The last part of a path, which is what a folder is called in conversation. */
function folderName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

/** What autopilot is doing right now, in the fewest words that still say it. */
function autopilotHint(session: Session, { short = false } = {}): string {
  if (!session.autopilot) return 'off';
  switch (session.autopilotState) {
    case 'waiting-for-you':
      // Beside a switch there is room for the state, not for the question; the question is in the hover.
      return session.autopilotAsking && !short ? `needs you · ${session.autopilotAsking}` : 'needs you';
    case 'done':
      return 'nothing left';
    case 'working':
      return 'working';
    case 'nudged':
      return 'carrying on';
    default:
      return 'on';
  }
}

const TAB_COLORS = ['#7dcfff', '#f7768e', '#9ece6a', '#e0af68', '#bb9af7', '#41a6b5', '#ff9e64'];
const SIZES = [null, 11, 12, 13, 14, 16, 18] as const;

/**
 * Colour and text size for a tab standing on its own — the same two things a group
 * decides for its members. Inside a group there is nothing to decide here, so it
 * says who is deciding instead of showing controls that would not take effect.
 */
function LookSection({ session }: { session: Session }) {
  const group = useStore((s) => s.groups.find((g) => g.id === session.groupId) ?? null);
  const updateSessionLook = useStore((s) => s.updateSessionLook);

  if (group) {
    return (
      <>
        <div className="menu-separator" />
        <div className="menu-label">
          <i className="group-dot" style={{ background: group.color, marginRight: 7 }} />
          {group.name} sets the colour and text size
        </div>
      </>
    );
  }

  return (
    <>
      <div className="menu-separator" />
      <div className="menu-label">This tab</div>
      <div className="menu-row">
        <span>Colour</span>
        <div className="menu-swatches" role="radiogroup" aria-label="Tab colour">
          <button
            className={`swatch is-none${session.color ? '' : ' is-selected'}`}
            title="No colour of its own"
            role="radio"
            aria-checked={!session.color}
            aria-label="no colour"
            onClick={() => updateSessionLook(session.id, { color: null })}
          />
          {TAB_COLORS.map((color) => (
            <button
              key={color}
              className={`swatch${session.color === color ? ' is-selected' : ''}`}
              style={{ background: color }}
              role="radio"
              aria-checked={session.color === color}
              aria-label={color}
              onClick={() => updateSessionLook(session.id, { color })}
            />
          ))}
        </div>
      </div>
      <div className="menu-row">
        <span>Text size</span>
        <div className="segmented is-compact" role="radiogroup" aria-label="Text size for this tab">
          {SIZES.map((size) => (
            <button
              key={String(size)}
              className={(session.fontSize ?? null) === size ? 'is-on' : ''}
              role="radio"
              aria-checked={(session.fontSize ?? null) === size}
              title={size === null ? "The app's own text size" : `${size} pt`}
              onClick={() => updateSessionLook(session.id, { fontSize: size })}
            >
              {size ?? 'auto'}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

/**
 * Putting a tab into a group without dragging it. The group it is already in
 * comes first, as the thing to leave; the rest are places to go.
 */
function GroupSection({
  session,
  onClose,
}: {
  session: { id: string; groupId: string | null };
  onClose(): void;
}) {
  const groups = useStore((s) => s.groups);
  const addToGroup = useStore((s) => s.addToGroup);
  const assignToGroup = useStore((s) => s.assignToGroup);
  const createGroup = useStore((s) => s.createGroup);
  const requestCloseGroup = useStore((s) => s.requestCloseGroup);
  const removeGroupOnly = useStore((s) => s.removeGroupOnly);
  const [naming, setNaming] = useState(false);
  // Folded or not is remembered: somebody who never files sessions should not scroll past thirty groups each time.
  const [folded, setFolded] = useState(() => {
    try { return localStorage.getItem(GROUPS_FOLDED) === '1'; } catch { return false; }
  });
  const [query, setQuery] = useState('');

  const current = groups.find((group) => group.id === session.groupId);
  const others = groups.filter((group) => group.id !== session.groupId);
  const wanted = query.trim().toLowerCase();
  const shown = wanted ? others.filter((group) => group.name.toLowerCase().includes(wanted)) : others;
  const fold = () => {
    const next = !folded;
    setFolded(next);
    try { localStorage.setItem(GROUPS_FOLDED, next ? '1' : '0'); } catch { /* remembered for this menu only */ }
  };

  if (naming) {
    return (
      <label className="field menu-field">
        <span>New group</span>
        <input
          autoFocus
          placeholder="KS-ERP"
          onKeyDown={(event) => {
            if (event.key === 'Escape') setNaming(false);
            if (event.key !== 'Enter') return;
            const name = (event.target as HTMLInputElement).value.trim();
            if (!name) return;
            createGroup(name, [session.id]);
            onClose();
          }}
        />
      </label>
    );
  }

  return (
    <>
      <div className="menu-separator" />
      <button
        className="menu-label menu-fold"
        aria-expanded={!folded}
        title={folded ? 'Show the groups' : 'Hide the groups'}
        onClick={fold}
      >
        <span>
          <i className={`menu-fold-mark${folded ? '' : ' is-open'}`} aria-hidden="true">›</i>
          Group
        </span>
        <span>{current ? current.name : others.length ? others.length : ''}</span>
      </button>
      {!folded && current && (
        <>
          <button
            className="menu-item"
            onClick={() => {
              onClose();
              assignToGroup(session.id, null);
            }}
          >
            <span>Remove from {current.name}</span>
            <kbd title="leaves it open">leaves it open</kbd>
          </button>
          <button
            className="menu-item is-danger"
            onClick={() => {
              onClose();
              requestCloseGroup(current.id);
            }}
          >
            <span>Close all of {current.name}</span>
            <kbd title="reopen from History">reopen from History</kbd>
          </button>
          {/*
            Getting rid of the group itself, which is a different act from
            leaving it and from closing it. Nothing that is running stops.
          */}
          <button
            className="menu-item"
            onClick={() => {
              onClose();
              removeGroupOnly(current.id);
            }}
          >
            <span>Delete {current.name}</span>
            <kbd title="the sessions stay open and ungrouped">keeps the sessions</kbd>
          </button>
        </>
      )}
      {/*
        Every other group is offered here as somewhere to put this session, so
        this list is exactly as long as the number of groups that have ever been
        made — and groups outlive the work they were made for. The × is how one
        stops being offered, without touching anything that is in it.
      */}
      {!folded && others.length > GROUPS_SEARCH_FROM && (
        <input
          className="menu-search"
          type="search"
          value={query}
          placeholder="Find a group…"
          aria-label="Find a group"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            // Escape clears what was typed first, and closes the menu only when there is nothing to clear.
            if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery(''); return; }
            if (event.key !== 'Enter' || !wanted || !shown.length) return;
            onClose();
            addToGroup(session.id, shown[0].id);
          }}
        />
      )}
      {/* A box of its own height: the menu is as long with forty groups as with four. */}
      {!folded && others.length > 0 && (
      <div className="menu-groups" role="group" aria-label="Groups">
      {shown.length === 0 && <div className="menu-empty">No group is called that.</div>}
      {shown.map((group) => (
        <div className="menu-item menu-item-pair" key={group.id}>
          <button
            className="menu-item-main"
            onClick={() => {
              onClose();
              addToGroup(session.id, group.id);
            }}
          >
            <span>
              <i className="group-dot" style={{ background: group.color, marginRight: 7 }} />
              Add to {group.name}
            </span>
          </button>
          <button
            className="menu-item-drop"
            title={`Delete ${group.name}. The sessions in it stay open.`}
            aria-label={`Delete the group ${group.name}`}
            onClick={(event) => {
              event.stopPropagation();
              removeGroupOnly(group.id);
            }}
          >
            &times;
          </button>
        </div>
      ))}
      </div>
      )}
      <button className="menu-item" onClick={() => setNaming(true)}>
        <span>New group…</span>
      </button>
    </>
  );
}

/**
 * A setting that is on or off. The label is the setting's name and stays the
 * same whichever way it is set; the switch carries the state, and a short
 * status may sit beside it when being on means something more (autopilot).
 */
function MenuToggle({
  label,
  on,
  status,
  title,
  onToggle,
}: {
  label: string;
  on: boolean;
  status?: string;
  title?: string;
  onToggle(): void;
}) {
  return (
    <button
      className="menu-item menu-toggle"
      role="menuitemcheckbox"
      aria-checked={on}
      title={title}
      onClick={onToggle}
    >
      <span>{label}</span>
      <span className="menu-toggle-end">
        {status && <kbd title={status}>{status}</kbd>}
        <i className={`switch${on ? ' is-on' : ''}`} aria-hidden="true" />
      </span>
    </button>
  );
}

function MenuItem({
  label,
  hint,
  hintTone,
  danger,
  onClick,
}: {
  label: string;
  hint?: string;
  /** Colours the hint by severity, for the one item that reports rather than acts. */
  hintTone?: 'high' | 'medium' | 'low' | null;
  danger?: boolean;
  onClick(): void;
}) {
  return (
    <button className={`menu-item${danger ? ' is-danger' : ''}`} onClick={onClick}>
      <span>{label}</span>
      {/* The hint is trimmed before the label is, so hovering is how the rest of it is read. */}
      {hint && (
        <kbd className={hintTone ? `is-${hintTone}` : undefined} title={hint}>
          {hint}
        </kbd>
      )}
    </button>
  );
}
