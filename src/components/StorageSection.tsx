import { Fragment, useEffect, useMemo, useState } from 'react';
import { useStore } from '../state/store';
import type { DbHealth, DbTable, RetentionPreview } from '../global';
import { Segmented } from './AppearancePanel';
import { TableRows } from './MonitorPanel';

type MaintenanceResult = Awaited<ReturnType<typeof window.api.analysis.dbMaintain>>;
type Options = Parameters<typeof window.api.analysis.dbMaintain>[0];

const MB = 1024 ** 2;
const DAYS = [30, 60, 90, 180, 365] as const;
/** The colours of the groups in the file's bar, in order of size. */
const SHADES = ['var(--accent)', '#7dcfff', '#bb9af7', '#e0af68', '#9ece6a', '#f7768e', '#73daca'];

function bytes(value: number | null | undefined) {
  const v = Math.max(0, value ?? 0);
  if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(1)} GB`;
  if (v >= MB) return `${v >= 10 * MB ? Math.round(v / MB) : (v / MB).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

interface Group {
  id: string;
  label: string;
  bytes: number;
  tables: DbTable[];
}

/**
 * Settings → Storage: the app's database, what it weighs, what is worth doing
 * about it, and the buttons that do it.
 *
 * It reads in three steps, the way a person asks: how big is it and how much of
 * that is nothing; is there anything I should do; and then, for whoever wants
 * it, what each part weighs and the clean-ups by age. Nothing runs because the
 * page was opened: every change is a button, and the ones that delete say how
 * much before they are pressed.
 */
export function Storage() {
  const [health, setHealth] = useState<DbHealth | null>(null);
  const [tables, setTables] = useState<DbTable[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<{ text: string; bad?: boolean } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [days, setDays] = useState<number>(90);
  const [preview, setPreview] = useState<RetentionPreview | null>(null);
  const [old30, setOld30] = useState<RetentionPreview | null>(null);

  const readHealth = (deep = false) => {
    setBusy(deep ? 'integrity' : (current) => current ?? 'reading');
    return window.api.analysis
      .dbHealth(deep)
      .then(setHealth)
      .catch((error) => setSaid({ text: `The database could not be read: ${String(error?.message ?? error)}`, bad: true }))
      .finally(() => setBusy((current) => (current === 'reading' || current === 'integrity' ? null : current)));
  };
  const readTables = (fresh = false) => window.api.analysis.dbTables(fresh).then(setTables).catch(() => setTables([]));

  useEffect(() => {
    void readHealth(false);
    void readTables(false);
    void window.api.analysis.dbRetentionPreview(30).then(setOld30).catch(() => {});
  }, []);
  useEffect(() => {
    let alive = true;
    window.api.analysis.dbRetentionPreview(days).then((answer) => alive && setPreview(answer)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [days, health]);

  const run = async (key: string, options: Options, describe: (r: MaintenanceResult) => string) => {
    setBusy(key);
    setConfirming(null);
    setSaid(null);
    try {
      const result = await window.api.analysis.dbMaintain(options);
      setHealth(result.after);
      setSaid({ text: describe(result) });
      void readTables(true);
      void window.api.analysis.dbRetentionPreview(30).then(setOld30).catch(() => {});
    } catch (error) {
      setSaid({ text: `That did not work: ${String((error as Error)?.message ?? error)}`, bad: true });
    } finally {
      setBusy(null);
    }
  };
  const rows = (op: string) => (r: MaintenanceResult) => r.done.find((d) => d.op === op)?.rows ?? 0;

  const groups = useMemo<Group[]>(() => {
    const by = new Map<string, Group>();
    for (const table of tables ?? []) {
      const id = table.group ?? 'other';
      const group = by.get(id) ?? { id, label: table.groupLabel ?? 'Other', bytes: 0, tables: [] };
      group.bytes += (table.bytes ?? 0) + (table.indexBytes ?? 0);
      group.tables.push(table);
      by.set(id, group);
    }
    return [...by.values()].sort((a, b) => b.bytes - a.bytes);
  }, [tables]);

  if (!health) return <p className="empty-state">{said?.text ?? 'Reading the database…'}</p>;

  const orphans = health.orphans.chunks + health.orphans.stats + health.orphans.briefs + health.orphans.messages + health.orphans.history;
  const file = health.bytes;
  const used = Math.max(0, file - health.wasted);
  const wal = health.walBytes ?? 0;
  const givesBack = health.autoVacuum === 2;
  const total = Math.max(1, file + wal);

  // What is worth doing, worked out from the readings, biggest first.
  const advice: Array<{ key: string; title: string; detail: string; action: string; options: Options; describe: (r: MaintenanceResult) => string; danger?: boolean }> = [];
  if (health.wasted >= Math.max(32 * MB, file * 0.1) || (!givesBack && health.wasted >= 8 * MB)) {
    advice.push({
      key: 'reclaim',
      title: `${bytes(health.wasted)} of the file holds nothing`,
      detail: givesBack
        ? 'Rows were deleted and their pages are waiting to be reused. Reclaiming rewrites the file without them; it takes a few seconds.'
        : 'Rows were deleted and their pages are kept for reuse, so the file never shrinks. Reclaiming rewrites it without them, a few seconds, and from then on it gives free space back on its own.',
      action: `Reclaim ${bytes(health.wasted)}`,
      options: { reclaim: true },
      describe: (r) => `Gave back ${bytes(r.freed)}.`,
    });
  }
  if (wal >= 64 * MB) {
    advice.push({
      key: 'checkpoint',
      title: `The write-ahead log is ${bytes(wal)}`,
      detail: 'Recent writes waiting to be folded into the file. Folding them in is instant and loses nothing.',
      action: 'Fold it in',
      options: { checkpoint: true },
      describe: (r) => `Folded ${bytes(r.done.find((d) => d.op === 'checkpoint')?.bytes ?? 0)} of log back in.`,
    });
  }
  if (orphans > 0) {
    advice.push({
      key: 'orphans',
      title: plural(orphans, 'row') + ' outlived their session',
      detail: 'Readings, summaries and messages of sessions that no longer exist. Nothing refers to them.',
      action: 'Clear them',
      options: { orphans: true },
      describe: (r) => `Removed ${plural(rows('orphans')(r), 'row')}.`,
    });
  }
  if (old30 && old30.messages.bytes >= 4 * MB) {
    advice.push({
      key: 'messages-advice',
      title: `${bytes(old30.messages.bytes)} of messages between sessions, delivered over a month ago`,
      detail: `${plural(old30.messages.rows, 'message')} that were delivered and read. Messages still waiting are never touched.`,
      action: 'Delete them',
      options: { messagesOlderThanDays: 30 },
      describe: (r) => `Deleted ${plural(rows('messages')(r), 'message')}.`,
    });
  }
  if (health.integrity && health.integrity !== 'ok') {
    advice.unshift({
      key: 'search-advice',
      title: 'The integrity check found problems',
      detail: `SQLite said: ${health.integrity}. Rebuilding the search index fixes the usual cause; if it persists, restore a backup from Housekeeping.`,
      action: 'Rebuild the search index',
      options: { rebuildSearch: true },
      describe: () => 'Search index rebuilt. Check the integrity again.',
    });
  }

  const confirmable = (key: string, label: string, warning: string, options: Options, describe: (r: MaintenanceResult) => string, { danger = false, disabled = false } = {}) =>
    confirming === key ? (
      <span className="stg-confirm">
        <em>{warning}</em>
        <button className={danger ? 'danger-btn tiny' : 'ghost-btn tiny is-primary'} onClick={() => run(key, options, describe)}>
          Yes, do it
        </button>
        <button className="ghost-btn tiny" onClick={() => setConfirming(null)}>
          Cancel
        </button>
      </span>
    ) : (
      <button className={danger ? 'danger-btn tiny' : 'ghost-btn tiny'} disabled={Boolean(busy) || disabled} onClick={() => setConfirming(key)}>
        {busy === key ? 'Working…' : label}
      </button>
    );

  const segments = [
    ...groups.slice(0, SHADES.length).map((group, index) => ({ key: group.id, label: group.label, bytes: group.bytes, colour: SHADES[index] })),
    ...(groups.length > SHADES.length
      ? [{ key: 'rest', label: 'Everything else', bytes: groups.slice(SHADES.length).reduce((n, g) => n + g.bytes, 0), colour: 'var(--text-faint)' }]
      : []),
  ];
  const measured = segments.reduce((n, s) => n + s.bytes, 0);
  // The page counts include SQLite's own schema pages; what is not in a group is said as "other".
  const unaccounted = tables && tables.some((t) => t.bytes !== null) ? Math.max(0, used - measured) : used;

  return (
    <div className="stg">
      <section className="stg-overview">
        <div className="stg-headline">
          <div>
            <span className="stg-kicker">Database</span>
            <strong className="stg-size">{bytes(health.onDisk)}</strong>
            <small>
              {bytes(used)} in use · {bytes(health.wasted)} free · {bytes(wal)} log · {plural(health.sessions.total, 'session')}, {health.sessions.open} open
            </small>
          </div>
          <div className="stg-badges">
            <span className={`stg-badge${givesBack ? ' is-ok' : ' is-warn'}`} title={givesBack ? 'Free pages are handed back to the disk a little at a time.' : 'Deleted rows leave pages behind that the file keeps for good, until it is reclaimed once.'}>
              {givesBack ? 'Gives space back on its own' : 'Keeps free space until reclaimed'}
            </span>
            <span className={`stg-badge${health.integrity === 'ok' ? ' is-ok' : health.integrity ? ' is-bad' : ''}`}>
              {health.integrity === 'ok' ? 'Integrity ok' : health.integrity ? 'Integrity: problems' : 'Integrity not checked'}
            </span>
          </div>
        </div>

        <div className="stg-bar" role="img" aria-label="What the file is made of">
          {tables === null && <span className="stg-seg is-loading" style={{ width: `${(used / total) * 100}%` }} />}
          {tables !== null &&
            segments.map((s) => <span key={s.key} className="stg-seg" style={{ width: `${(s.bytes / total) * 100}%`, background: s.colour }} title={`${s.label} — ${bytes(s.bytes)}`} />)}
          {tables !== null && unaccounted > 0 && <span className="stg-seg" style={{ width: `${(unaccounted / total) * 100}%`, background: 'var(--border-strong)' }} title={`Other — ${bytes(unaccounted)}`} />}
          {health.wasted > 0 && <span className="stg-seg is-free" style={{ width: `${(health.wasted / total) * 100}%` }} title={`Free pages — ${bytes(health.wasted)}`} />}
          {wal > 0 && <span className="stg-seg is-wal" style={{ width: `${(wal / total) * 100}%` }} title={`Write-ahead log — ${bytes(wal)}`} />}
        </div>
        <ul className="stg-legend">
          {tables === null && <li className="stg-note">Measuring the tables…</li>}
          {tables !== null &&
            segments.map((s) => (
              <li key={s.key}>
                <i style={{ background: s.colour }} />
                {s.label} <b>{bytes(s.bytes)}</b>
              </li>
            ))}
          <li>
            <i className="is-free" />
            Free <b>{bytes(health.wasted)}</b>
          </li>
          {wal > 0 && (
            <li>
              <i className="is-wal" />
              Log <b>{bytes(wal)}</b>
            </li>
          )}
          <li className="stg-note">Conversation snapshots beside the file: {bytes(health.snapshotBytes)}</li>
        </ul>
      </section>

      {said && <p className={`stg-said${said.bad ? ' is-bad' : ''}`}>{said.text}</p>}

      <section>
        <h3 className="stg-heading">Worth doing</h3>
        {advice.length === 0 ? (
          <p className="stg-fine">✓ Nothing to do: no free space worth reclaiming, no leftover rows, the log is folded in.</p>
        ) : (
          <div className="stg-advice">
            {advice.map((item) => (
              <div className="stg-card" key={item.key}>
                <div>
                  <strong>{item.title}</strong>
                  <p>{item.detail}</p>
                </div>
                <button className="ghost-btn tiny is-primary" disabled={Boolean(busy)} onClick={() => run(item.key, item.options, item.describe)}>
                  {busy === item.key ? 'Working…' : item.action}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="stg-heading-row">
          <h3 className="stg-heading">Clean up old data</h3>
          <Segmented value={days} options={DAYS.map((d) => [d, d === 365 ? '1 year' : `${d} days`] as const)} onChange={(d) => { setDays(d); setConfirming(null); }} />
        </div>
        <div className="stg-rows">
          <CleanRow
            title="Messages between sessions"
            detail={preview ? `${plural(preview.messages.rows, 'delivered message')} older than that, ${bytes(preview.messages.bytes)}. Undelivered ones stay.` : 'Counting…'}
            action={confirmable('messages', 'Delete', `Delete ${plural(preview?.messages.rows ?? 0, 'message')}?`, { messagesOlderThanDays: days }, (r) => `Deleted ${plural(rows('messages')(r), 'message')}.`, { disabled: !preview?.messages.rows })}
          />
          <CleanRow
            title="Saved conversations"
            detail={preview ? `${plural(preview.transcripts, 'ended session')} started before then keep a copy of their conversation. The record of the session stays.` : 'Counting…'}
            action={confirmable('transcripts', 'Forget', `Forget ${plural(preview?.transcripts ?? 0, 'conversation')}?`, { transcriptsOlderThanDays: days }, (r) => `Forgot ${plural(rows('transcripts')(r), 'conversation')}.`, { disabled: !preview?.transcripts })}
          />
          <CleanRow
            title="Monitor readings"
            detail={preview ? `${plural(preview.history, 'reading')} older than that. The sessions and their conversations stay.` : 'Counting…'}
            action={confirmable('history', 'Trim', `Remove ${plural(preview?.history ?? 0, 'reading')}?`, { historyOlderThanDays: days }, (r) => `Trimmed ${plural(rows('history')(r), 'reading')}.`, { disabled: !preview?.history })}
          />
          <CleanRow
            title="Ended sessions, entirely"
            detail={preview ? `${plural(preview.sessions, 'session')} that ended and started before then: their record, conversation, messages and readings. This cannot be undone.` : 'Counting…'}
            action={confirmable('sessions', 'Delete', `Delete ${plural(preview?.sessions ?? 0, 'session')} for good?`, { olderThanDays: days }, (r) => `Deleted ${plural(rows('sessions')(r), 'session')}.`, { danger: true, disabled: !preview?.sessions })}
          />
        </div>
        <p className="stg-note">Deleting frees pages inside the file; reclaim afterwards to give them back to the disk.</p>
      </section>

      <section>
        <div className="stg-heading-row">
          <h3 className="stg-heading">What is taking the room</h3>
          <button className="ghost-btn tiny" disabled={tables === null} onClick={() => { setTables(null); void readTables(true); }}>
            Measure again
          </button>
        </div>
        {tables === null ? <p className="stg-note">Measuring the tables, off the main thread…</p> : <TableGroups groups={groups} largest={groups[0]?.bytes ?? 1} />}
      </section>

      <section>
        <h3 className="stg-heading">Maintenance</h3>
        <div className="stg-rows">
          <CleanRow
            title="Reclaim free space"
            detail={`Rewrites the file without its ${bytes(health.wasted)} of free pages. A few seconds; the app waits meanwhile.`}
            action={<button className="ghost-btn tiny" disabled={Boolean(busy) || health.wasted === 0} onClick={() => run('reclaim-m', { reclaim: true }, (r) => `Gave back ${bytes(r.freed)}.`)}>{busy === 'reclaim-m' ? 'Reclaiming…' : 'Reclaim'}</button>}
          />
          <CleanRow
            title="Fold in the log"
            detail={`Writes the ${bytes(wal)} write-ahead log into the file. SQLite does this on its own, eventually.`}
            action={<button className="ghost-btn tiny" disabled={Boolean(busy)} onClick={() => run('checkpoint-m', { checkpoint: true }, (r) => { const freed = r.done.find((d) => d.op === 'checkpoint')?.bytes ?? 0; return freed ? `Folded ${bytes(freed)} of log back in.` : 'The log was already folded in.'; })}>{busy === 'checkpoint-m' ? 'Folding…' : 'Fold in'}</button>}
          />
          <CleanRow
            title="Re-measure indexes"
            detail="So SQLite plans queries for the data there is now, not for an empty database."
            action={<button className="ghost-btn tiny" disabled={Boolean(busy)} onClick={() => run('optimize', { optimize: true }, () => 'Indexes re-measured.')}>{busy === 'optimize' ? 'Measuring…' : 'Re-measure'}</button>}
          />
          <CleanRow
            title="Rebuild the search index"
            detail="Throws the conversation search index away and builds it again. The answer when search stops finding what it should."
            action={<button className="ghost-btn tiny" disabled={Boolean(busy)} onClick={() => run('search', { rebuildSearch: true }, (r) => { const failed = r.done.find((d) => d.op === 'search')?.error; return failed ? `The search index refused: ${failed}` : 'Search index rebuilt.'; })}>{busy === 'search' ? 'Rebuilding…' : 'Rebuild'}</button>}
          />
          <CleanRow
            title="Check integrity"
            detail={health.integrity ? `Last check: ${health.integrity}.` : 'Reads every page and says whether SQLite finds anything wrong. A second or two.'}
            action={<button className="ghost-btn tiny" disabled={Boolean(busy)} onClick={() => void readHealth(true)}>{busy === 'integrity' ? 'Checking…' : 'Check'}</button>}
          />
        </div>
        <p className="stg-note">
          The file itself is tended here. What sits beside it — saved conversations, build caches in your worktrees, the reviewer's clones, old installers and backups — is in{' '}
          <button className="link-btn" onClick={() => useStore.getState().openHousekeeping()}>
            Housekeeping
          </button>
          .
        </p>
      </section>
    </div>
  );
}

function CleanRow({ title, detail, action }: { title: string; detail: string; action: React.ReactNode }) {
  return (
    <div className="stg-row">
      <div>
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
      <div className="stg-row-action">{action}</div>
    </div>
  );
}

/** The tables by feature, biggest first; empty ones out of the way; one opened below its group. */
function TableGroups({ groups, largest }: { groups: Group[]; largest: number }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set(groups.slice(0, 1).map((g) => g.id)));
  const [showEmpty, setShowEmpty] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const empty = groups.reduce((n, g) => n + g.tables.filter((t) => t.rows === 0).length, 0);

  return (
    <div className="stg-groups">
      {groups.map((group) => {
        const shown = group.tables.filter((t) => showEmpty || t.rows > 0);
        if (!shown.length) return null;
        const isOpen = open.has(group.id);
        const widest = Math.max(1, ...shown.map((t) => (t.bytes ?? 0) + (t.indexBytes ?? 0)));
        const rowsIn = group.tables.reduce((n, t) => n + t.rows, 0);
        return (
          <Fragment key={group.id}>
            <button className={`stg-group${isOpen ? ' is-open' : ''}`} onClick={() => toggle(group.id)} aria-expanded={isOpen}>
              <svg className="stg-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
                <path d="M3.5 2l3 3-3 3" />
              </svg>
              <span className="stg-group-name">{group.label}</span>
              <span className="stg-meter">
                <span style={{ width: `${(group.bytes / largest) * 100}%` }} />
              </span>
              <small>
                {plural(group.tables.length, 'table')} · {plural(rowsIn, 'row')}
              </small>
              <b>{bytes(group.bytes)}</b>
            </button>
            {isOpen && (
              <div className="stg-tables">
                {shown.map((table) => {
                  const weight = (table.bytes ?? 0) + (table.indexBytes ?? 0);
                  return (
                    <Fragment key={table.name}>
                      <button
                        className={`stg-table${chosen === table.name ? ' is-on' : ''}`}
                        onClick={() => setChosen(chosen === table.name ? null : table.name)}
                        title={`${table.columns.length} columns — click to look inside`}
                      >
                        <span className="stg-table-name">{table.name}</span>
                        <span className="stg-meter is-thin">
                          <span style={{ width: `${(weight / widest) * 100}%` }} />
                        </span>
                        <small>{plural(table.rows, 'row')}</small>
                        <small title="Data · indexes">{table.bytes === null ? '—' : table.indexBytes ? `${bytes(table.bytes)} · ${bytes(table.indexBytes)} idx` : bytes(table.bytes)}</small>
                      </button>
                      {chosen === table.name && <TableRows name={table.name} onClose={() => setChosen(null)} />}
                    </Fragment>
                  );
                })}
              </div>
            )}
          </Fragment>
        );
      })}
      {empty > 0 && (
        <button className="link-btn stg-empty-toggle" onClick={() => setShowEmpty((v) => !v)}>
          {showEmpty ? 'Hide the empty tables' : `Show ${plural(empty, 'empty table')}`}
        </button>
      )}
    </div>
  );
}
