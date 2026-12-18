import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../state/store';
import { sessionLabel } from '../lib/labels';
import { legible } from '../lib/looks';

/**
 * Closing kills running processes, so it is always asked about first — for one
 * session, or for a whole group at once.
 */
export function CloseConfirm() {
  const pending = useStore((s) => s.pendingClose);
  const confirmClose = useStore((s) => s.confirmClose);
  const cancelClose = useStore((s) => s.cancelClose);
  /*
   * What the thing being closed is called.
   *
   * "Close session" over a shell is the app using its own word for something
   * the person is looking at and calling a terminal — and next to a Kubernetes
   * panel, where the shell was opened by a button that said Terminal, it reads
   * as though it were about to close something else.
   */
  const onlyShells = useStore((s) => {
    const ids = pending?.sessionIds ?? [];
    return ids.length > 0 && ids.every((id) => s.sessions[id]?.kind !== 'claude');
  });

  const updateSettings = useStore((s) => s.updateSettings);
  const [dontAsk, setDontAsk] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Read while rendering the dialog's first frame, before its button takes focus: typing goes back there after.
  const before = useRef<HTMLElement | null>(null);
  if (pending && !box.current) before.current = document.activeElement as HTMLElement | null;
  const close = () => {
    if (dontAsk) updateSettings({ askBeforeClosing: false });
    confirmClose();
  };

  // Enter closes, Escape keeps, the arrows move between the two buttons.
  useEffect(() => {
    if (!pending) return;
    setDontAsk(false);
    const back = before.current;
    const onKey = (event: KeyboardEvent) => {
      const buttons = [...(box.current?.querySelectorAll<HTMLButtonElement>('.confirm-actions button') ?? [])];
      if (event.key === 'Escape') cancelClose();
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(at + (event.key === 'ArrowLeft' ? buttons.length - 1 : 1)) % buttons.length]?.focus();
      } else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) buttons.at(-1)?.click();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (back?.isConnected) back.focus();
    };
  }, [pending, cancelClose]);

  if (!pending) return null;
  return (
    <div className="modal-backdrop" onMouseDown={cancelClose}>
      <div className="confirm" ref={box} onMouseDown={(event) => event.stopPropagation()}>
        {pending.groupId ? (
          <GroupBody groupId={pending.groupId} sessionIds={pending.sessionIds} />
        ) : (
          <SessionBody sessionId={pending.sessionIds[0]} />
        )}
        <div className="confirm-actions">
          {!pending.groupId && (
            <label className="confirm-dont-ask">
              <input type="checkbox" checked={dontAsk} onChange={(event) => setDontAsk(event.target.checked)} />
              Don't ask again
            </label>
          )}
          <button className="ghost-btn" onClick={cancelClose}>
            Keep {pending.sessionIds.length > 1 ? 'them' : 'it'}
          </button>
          <button className="danger-btn" onClick={close} autoFocus>
            {pending.groupId
              ? `Close ${pending.sessionIds.length} session${pending.sessionIds.length === 1 ? '' : 's'}`
              : onlyShells
                ? 'Close terminal'
                : 'Close session'}
          </button>
        </div>
      </div>
    </div>
  );
}

function SessionBody({ sessionId }: { sessionId: string }) {
  const session = useStore((s) => s.sessions[sessionId]);
  const profile = useStore((s) => s.profiles.find((p) => p.id === session?.profileId));
  const homedir = useStore((s) => s.homedir);
  if (!session) return null;

  return (
    <>
      <h3>
        Close <span style={{ color: legible(profile?.color ?? '') }}>{sessionLabel(session, homedir)}</span>?
      </h3>
      <p>
        {session.kind === 'claude'
          ? 'The process stops, but the conversation is saved — you can continue it later from History.'
          : 'The shell stops. Anything running in it is ended.'}
      </p>
    </>
  );
}

function GroupBody({ groupId, sessionIds }: { groupId: string; sessionIds: string[] }) {
  const group = useStore((s) => s.groups.find((g) => g.id === groupId));
  const homedir = useStore((s) => s.homedir);
  // Compared shallowly: a selector that builds a fresh array every render makes
  // the store look changed on every render, and the app never settles.
  const sessions = useStore(
    useShallow((s) => sessionIds.map((id) => s.sessions[id]).filter(Boolean)),
  );
  if (!group) return null;

  const withConversation = sessions.filter((s) => s.claudeSessionId).length;

  return (
    <>
      <h3>
        Close everything in{' '}
        <span style={{ color: legible(group.color) }}>
          <i className="group-dot" style={{ background: group.color, marginRight: 6 }} />
          {group.name}
        </span>
        ?
      </h3>
      <p>
        {sessions.length} session{sessions.length === 1 ? '' : 's'} stop
        {sessions.length === 1 ? 's' : ''}
        {withConversation > 0 &&
          `, and ${withConversation === sessions.length ? 'their' : `${withConversation} of their`} conversation${withConversation === 1 ? '' : 's'} ${withConversation === 1 ? 'is' : 'are'} saved`}
        . The group itself is kept — its colour, text size and arrangement — so
        History can bring the whole thing back as it is now.
      </p>
      <ul className="confirm-list">
        {sessions.slice(0, 6).map((session) => (
          <li key={session.id}>{sessionLabel(session, homedir)}</li>
        ))}
        {sessions.length > 6 && <li className="is-more">and {sessions.length - 6} more</li>}
      </ul>
    </>
  );
}
