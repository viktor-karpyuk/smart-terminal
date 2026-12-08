import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../state/store';
import { sessionLabel } from '../lib/labels';
import type { Session } from '../state/types';

/** What a session is doing, in a word: enough to tell which of a group's sessions is the one wanted. */
function doing(session: Session, aside: boolean): string {
  const what = session.busy ? 'working' : session.kind === 'shell' ? (session.foreground ?? 'shell') : 'Claude';
  return aside ? `${what} · set aside` : what;
}

/**
 * Every group, searched, each with the sessions it holds.
 *
 * The tab strip shows a group only where its tabs are, and the session menu
 * lists groups only as somewhere to put a session. Neither answers "where is
 * the thing I filed under KS-ERP" once there are thirty of them. Typing
 * narrows by group name or by session name; a match on a session opens its
 * group. ↑↓ move, → and ← open and fold a group, Enter goes to the session.
 */
export function GroupsPalette() {
  const groups = useStore((s) => s.groups);
  const sessions = useStore((s) => s.sessions);
  const minimized = useStore((s) => s.minimized);
  const minimizedSections = useStore((s) => s.minimizedSections);
  const activeSessionId = useStore((s) => s.activeSessionId);
  const homedir = useStore((s) => s.homedir);
  const close = useStore((s) => s.setGroupsOpen);
  const goTo = useStore((s) => s.goToSession);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>(() => {
    // The group of the session in front starts open: it is the likeliest place to be looking from.
    const mine = activeSessionId ? sessions[activeSessionId]?.groupId : null;
    return mine ? { [mine]: true } : {};
  });
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  const aside = useMemo(() => {
    const ids = new Set<string>(minimized.map((entry) => entry.sessionId));
    for (const section of minimizedSections) for (const id of section.tabs) ids.add(id);
    return ids;
  }, [minimized, minimizedSections]);

  const wanted = query.trim().toLowerCase();
  const rows = useMemo(() => {
    const out: ({ kind: 'group'; id: string; name: string; color: string; count: number; open: boolean } | { kind: 'session'; id: string; session: Session })[] = [];
    const all = Object.values(sessions);
    for (const group of groups) {
      const own = all.filter((session) => session.groupId === group.id);
      const named = !wanted || group.name.toLowerCase().includes(wanted);
      const hits = wanted ? own.filter((session) => sessionLabel(session, homedir).toLowerCase().includes(wanted)) : [];
      if (!named && !hits.length) continue;
      // A search that found a session shows it; otherwise the group is as open as it was left.
      const isOpen = hits.length ? true : Boolean(open[group.id]);
      out.push({ kind: 'group', id: group.id, name: group.name, color: group.color, count: own.length, open: isOpen });
      if (isOpen) for (const session of hits.length && !named ? hits : own) out.push({ kind: 'session', id: session.id, session });
    }
    return out;
  }, [groups, sessions, wanted, open, homedir]);

  const cursor = Math.min(at, Math.max(0, rows.length - 1));
  useEffect(() => {
    list.current?.querySelector('.is-cursor')?.scrollIntoView({ block: 'nearest' });
  }, [cursor, rows.length]);

  const act = (row: (typeof rows)[number] | undefined) => {
    if (!row) return;
    if (row.kind === 'session') { close(false); goTo(row.id); return; }
    setOpen((was) => ({ ...was, [row.id]: !row.open }));
  };

  return (
    <div className="modal-backdrop is-top" onMouseDown={() => close(false)}>
      <div className="modal groups-palette" role="dialog" aria-label="Groups" onMouseDown={(event) => event.stopPropagation()}>
        <input
          autoFocus
          className="groups-find"
          type="search"
          value={query}
          placeholder="Find a group or a session…"
          aria-label="Find a group or a session"
          onChange={(event) => { setQuery(event.target.value); setAt(0); }}
          onKeyDown={(event) => {
            const row = rows[cursor];
            if (event.key === 'Escape') { event.preventDefault(); if (query) setQuery(''); else close(false); }
            else if (event.key === 'ArrowDown') { event.preventDefault(); setAt(Math.min(rows.length - 1, cursor + 1)); }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setAt(Math.max(0, cursor - 1)); }
            else if (event.key === 'Enter') { event.preventDefault(); act(row); }
            else if (event.key === 'ArrowRight' && row?.kind === 'group' && !row.open && !query) { event.preventDefault(); act(row); }
            else if (event.key === 'ArrowLeft' && row?.kind === 'group' && row.open && !query) { event.preventDefault(); act(row); }
          }}
        />
        <div className="groups-list" ref={list}>
          {groups.length === 0 && <div className="groups-empty">No groups yet. Right-click a session and choose New group…</div>}
          {groups.length > 0 && rows.length === 0 && <div className="groups-empty">No group or session is called that.</div>}
          {rows.map((row, index) =>
            row.kind === 'group' ? (
              <button
                key={row.id}
                className={`groups-row is-group${index === cursor ? ' is-cursor' : ''}`}
                aria-expanded={row.open}
                onMouseMove={() => setAt(index)}
                onClick={() => act(row)}
              >
                <span>
                  <i className={`menu-fold-mark${row.open ? ' is-open' : ''}`} aria-hidden="true">›</i>
                  <i className="group-dot" style={{ background: row.color, marginRight: 7 }} />
                  {row.name}
                </span>
                <kbd>{row.count === 0 ? 'empty' : `${row.count} session${row.count === 1 ? '' : 's'}`}</kbd>
              </button>
            ) : (
              <button
                key={row.id}
                className={`groups-row is-session${index === cursor ? ' is-cursor' : ''}${row.id === activeSessionId ? ' is-here' : ''}`}
                onMouseMove={() => setAt(index)}
                onClick={() => act(row)}
              >
                <span>{sessionLabel(row.session, homedir)}</span>
                <kbd>{row.id === activeSessionId ? 'in front' : doing(row.session, aside.has(row.id))}</kbd>
              </button>
            ),
          )}
        </div>
      </div>
    </div>
  );
}
