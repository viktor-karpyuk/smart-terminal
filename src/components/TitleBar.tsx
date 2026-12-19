import { useEffect, useMemo, useRef, useState } from 'react';
import { openQuickOpen } from './QuickOpen';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../state/store';
import { allTabs } from '../state/layout';
import { SplitRightIcon, SplitDownIcon, EvenSplitsIcon, MaximizeIcon } from './icons';
import { UsageGauge } from './UsageGauge';
import { CiBell } from './CiNotices';
import { legible } from '../lib/looks';
import { sessionLabel } from '../lib/labels';
import { Popover } from './Popover';
import { TITLE_BAR_ITEMS } from '../lib/titleBarItems';
import { openSettingsOn } from './AppearancePanel';
import type { Session } from '../state/types';

export function TitleBar() {
  const shown = useStore((s) => s.settings.titleBar);
  const [itemsMenu, setItemsMenu] = useState<{ x: number; y: number } | null>(null);
  const settings = useStore((s) => s.settings);
  const updateSettings = useStore((s) => s.updateSettings);
  const splitActive = useStore((s) => s.splitActive);
  const evenSplits = useStore((s) => s.evenSplits);
  const toggleZoom = useStore((s) => s.toggleZoom);
  const zoomed = useStore((s) => s.zoomedLeafId);
  const profiles = useStore((s) => s.profiles);
  const authByProfile = useStore((s) => s.authByProfile);
  // Only the account of the tab in front: the session object is replaced on every
  // busy flip, which would re-render the whole title bar with it.
  const activeProfileId = useStore((s) => {
    const leaf = findLeafShallow(s.layout, s.activeLeafId);
    return leaf?.active ? (s.sessions[leaf.active]?.profileId ?? null) : null;
  });
  const activeProfile = profiles.find((p) => p.id === activeProfileId);
  /*
   * The limits belong to an account, not to whichever tab is in front — and with
   * a folder or a Git view in front there is no session to ask. Falling back to
   * the default account keeps the gauge where it is instead of blinking out
   * every time you look at a file.
   */
  const gaugeProfile =
    activeProfile ??
    profiles.find((p) => p.id === settings.defaultProfileId) ??
    profiles[0];

  return (
    <header className="titlebar">
      <div className="titlebar-drag">
        {/*
          The way back to the sidebar, and nothing else. It said "Sessions" when
          the sidebar held only sessions; it holds folders too now, and a menu
          button that names one of the things behind it is worse than one that
          names none.
        */}
        {/* Switches the sidebar's strip of icons on and off; its arrow opens the lists. */}
        <button
          className={`icon-btn show-sidebar${settings.sidebarVisible ? ' is-on' : ''}`}
          title={settings.sidebarVisible ? 'Hide the sidebar (⌘B)' : 'Show the sidebar (⌘B)'}
          aria-label={settings.sidebarVisible ? 'Hide the sidebar' : 'Show the sidebar'}
          aria-pressed={settings.sidebarVisible}
          onClick={() => updateSettings({ sidebarVisible: !settings.sidebarVisible })}
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4">
            <path d="M2 3.5h10M2 7h10M2 10.5h10" />
          </svg>
        </button>
        <AppMark />
        {activeProfile && (
          <span
            className="titlebar-chip"
            style={{ borderColor: legible(activeProfile.color), color: legible(activeProfile.color) }}
            title={
              authByProfile[activeProfile.id]?.loggedIn
                ? `Signed in as ${authByProfile[activeProfile.id].email}`
                : 'Not signed in'
            }
          >
            {activeProfile.name}
            {authByProfile[activeProfile.id]?.email && (
              <em className="titlebar-chip-email">{authByProfile[activeProfile.id].email}</em>
            )}
          </span>
        )}
        <WaitingOnYou />
      </div>

      {/*
        The middle of the window, centred on the window itself rather than on
        whatever happens to be to its left. It is the one thing here you look at
        rather than press, and the middle is where the eye goes.
      */}
      <div className="titlebar-centre" onContextMenu={(event) => { event.preventDefault(); setItemsMenu({ x: event.clientX, y: event.clientY }); }}>
        {gaugeProfile && shown.week && <UsageGauge profileId={gaugeProfile.id} />}
        <SystemVitals />
        <PerformanceMonitor />
        {itemsMenu && <TitleBarItemsMenu at={itemsMenu} onClose={() => setItemsMenu(null)} />}
      </div>

      <div className="titlebar-actions">
        {shown.search !== false && (
          <button className="titlebar-search" onClick={() => openQuickOpen()} title="Files, commands (>), lines (:), symbols (@) and text (%)">
            <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <circle cx="6.2" cy="6.2" r="3.9" />
              <path d="M9.2 9.2L12 12" />
            </svg>
            <span>Search</span>
            <kbd>⌘P</kbd>
          </button>
        )}
        <UpdateNotice />
        <HousekeepingButton />
        <CiBell />
        <button className="icon-btn" title="Split right (⌘D)" aria-label="Split right" onClick={() => splitActive('row')}>
          <SplitRightIcon />
        </button>
        <button className="icon-btn" title="Split down (⇧⌘D)" aria-label="Split down" onClick={() => splitActive('column')}>
          <SplitDownIcon />
        </button>
        <button className="icon-btn" title="Even out splits (⌥⌘0)" aria-label="Even out splits" onClick={evenSplits}>
          <EvenSplitsIcon />
        </button>
        <button
          className={`icon-btn${zoomed ? ' is-on' : ''}`}
          title="Maximize pane (⌥⌘⏎)"
          aria-label="Maximize pane"
          onClick={toggleZoom}
        >
          <MaximizeIcon restore={Boolean(zoomed)} />
        </button>
      </div>
    </header>
  );
}

/**
 * A newer version, said where it is always seen.
 *
 * The build line at the foot of the sidebar said it too, and still does — but
 * it is out of sight with the sidebar closed, and easy to miss with it open.
 * Only when looking for updates on its own is switched on: that switch is
 * somebody asking to be told.
 */
function UpdateNotice() {
  const update = useStore((s) => s.update);
  const openUpdates = useStore((s) => s.setUpdatePanelOpen);
  if (!update?.auto || !update.release) return null;
  if (update.phase !== 'available' && update.phase !== 'downloading' && update.phase !== 'ready') return null;
  const version = update.release.version;
  const label =
    update.phase === 'downloading'
      ? `Downloading ${version}…`
      : update.phase === 'ready'
        ? `${version} ready to install`
        : `${version} available`;
  return (
    <button
      className="titlebar-update"
      title={`Smart Terminal ${version} is out — you are running ${update.current.version}.${String.fromCharCode(10)}Click to see what is in it.`}
      onClick={() => openUpdates(true)}
    >
      <span className="build-update-dot" />
      {label}
    </button>
  );
}

/**
 * What this app is and which build of it you are running, where the window's
 * name goes anyway.
 *
 * The build number is the useful half: "is the fix even installed?" comes up
 * constantly while iterating, and it should be answerable without opening a
 * panel. The description is there for anyone meeting the app for the first
 * time, and gets out of the way as the window narrows.
 */
function AppMark() {
  const [info, setInfo] = useState<Awaited<ReturnType<typeof window.api.version>> | null>(null);

  useEffect(() => {
    window.api.version().then(setInfo);
  }, []);

  const built = info?.builtAt ? new Date(info.builtAt) : null;
  return (
    <span
      className="app-mark"
      title={
        info
          ? `Smart Terminal ${info.version} · build ${info.build}\nBuilt ${built?.toLocaleString() ?? '—'}` +
            '\n\nA workbench for running many Claude Code sessions at once,\neach on its own account, beside the files they are working on.'
          : 'Smart Terminal'
      }
    >
      {/* The name alone. The build is at the foot of the sidebar and in this
          tooltip; saying it twice in the chrome was saying it once too often. */}
      <span className="app-name">Smart Terminal</span>
    </span>
  );
}

function findLeafShallow(node: import('../state/types').LayoutNode, id: string): import('../state/types').LeafNode | null {
  if (node.type === 'leaf') return node.id === id ? node : null;
  for (const child of node.children) {
    const found = findLeafShallow(child, id);
    if (found) return found;
  }
  return null;
}

/**
 * Decisions are what actually halt a run, so they are worth counting in one place.
 * One session stopped on a question is easy to miss; three of them piled up is the
 * moment to go and clear them.
 */
function WaitingOnYou() {
  const waiting = useStore(
    useShallow((s) =>
      allTabs(s.layout).filter((id) => s.sessions[id]?.autopilotState === 'waiting-for-you'),
    ),
  );
  const focusSession = useStore((s) => s.focusSession);
  if (!waiting.length) return null;

  return (
    <button
      className="titlebar-waiting"
      title="Sessions running on their own that have stopped on a question"
      onClick={() => focusSession(waiting[0])}
    >
      {waiting.length} waiting on you
    </button>
  );
}

/**
 * Housekeeping, from the window's own bar: the system menu bar belongs to
 * whichever app is in front, and a person with two copies open was looking at
 * the wrong one. The dot is the health job's status, the same as the sidebar's.
 */
function HousekeepingButton() {
  const status = useStore((s) => s.housekeepingStatus);
  const open = useStore((s) => s.openHousekeeping);
  const title =
    status === 'limit'
      ? 'Housekeeping: something is at a limit (⇧⌘H)'
      : status === 'attention'
        ? 'Housekeeping: something needs attention (⇧⌘H)'
        : 'Housekeeping: what is on disk, and how the machine is doing (⇧⌘H)';
  return (
    <button className={`icon-btn housekeeping-dot is-${status}`} title={title} aria-label="Housekeeping" onClick={() => open()}>
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden>
        <path d="M3 3.5h8M4 3.5l.7 8h4.6l.7-8M5.8 3.5V2.2h2.4v1.3" />
      </svg>
    </button>
  );
}

/** Points for a polyline through the samples, newest at the right edge, in a box `w` by `h`. */
function sparkPoints(values: number[], top: number, w: number, h: number, slots = 60): string {
  if (!values.length) return '';
  const stepX = w / (slots - 1);
  const start = w - (values.length - 1) * stepX;
  return values
    .map((value, index) => `${(start + index * stepX).toFixed(1)},${(h - 1 - (Math.min(value, top) / (top || 1)) * (h - 2)).toFixed(1)}`)
    .join(' ');
}

/**
 * The sessions, heaviest first. Its own component, mounted only while the panel
 * is open: the button above would otherwise follow every change to every session.
 */
function PerfRows({ usage, onGo }: { usage: NonNullable<ReturnType<typeof useStore.getState>['resourceUsage']>; onGo: () => void }) {
  const sessions = useStore((s) => s.sessions);
  const homedir = useStore((s) => s.homedir);
  const goTo = useStore((s) => s.goToSession);
  const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)}`;
  const rows = useMemo(() => {
    const byPty = new Map(Object.values(sessions).filter((one) => one.ptyId).map((one) => [one.ptyId as string, one]));
    return usage.sessions
      .map((one) => ({ ...one, session: byPty.get(one.ptyId) }))
      .filter((one) => one.session)
      .sort((a, b) => b.cpu - a.cpu || b.rss - a.rss);
  }, [usage, sessions]);
  return (
    <div className="perf-list">
      {rows.length === 0 && <div className="groups-empty">No sessions are running.</div>}
      {rows.map((row) => (
        <button
          key={row.ptyId}
          className="perf-row"
          title="Go to this session"
          onClick={() => { onGo(); goTo((row.session as Session).id); }}
        >
          <span className="perf-name">
            {sessionLabel(row.session as Session, homedir)}
            {row.held && <i title="Held at background priority while the CPU limit is passed">background</i>}
          </span>
          <span className="perf-num">{(row.cpu / 100).toFixed(1)} <small>cores</small></span>
          <span className="perf-num">{row.rss >= 1024 ** 3 ? `${gb(row.rss)} ` : `${Math.round(row.rss / 1024 ** 2)} `}<small>{row.rss >= 1024 ** 3 ? 'GB' : 'MB'}</small></span>
        </button>
      ))}
    </div>
  );
}

/**
 * What the sessions are taking of the machine, live, in the title bar: the
 * cores over the last five minutes as a line, and cores and memory as numbers
 * against their limits. Clicking it lists the sessions, the heaviest first —
 * which one it is, is the question the totals raise.
 */
function PerformanceMonitor() {
  const usage = useStore((s) => s.resourceUsage);
  const history = useStore((s) => s.resourceHistory);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const shown = useStore((s) => s.settings.titleBar);
  if (!usage || !(shown.cpuGraph || shown.cpu || shown.ram)) return null;
  const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)}`;
  const { used, limits, machine, over } = usage;
  const coreTop = Math.max(limits.cores || 0, ...history.map((one) => one.cores), 1);
  const memTop = limits.memoryBytes || machine.memoryBytes;
  const W = 64;
  const H = 16;
  return (
    <>
      <button
        ref={anchor}
        className={`titlebar-vitals titlebar-perf${over.cores || over.memory ? ' is-limit' : ''}`}
        onClick={() => setOpen((was) => !was)}
        aria-label="Performance of the sessions"
        aria-expanded={open}
        title={`The sessions are using ${used.cores.toFixed(1)} of ${limits.cores || machine.cores} cores and ${gb(used.memoryBytes)} of ${gb(memTop)} GB${limits.cores || limits.memoryBytes ? ' (your limits)' : ''}.\nClick for each session.`}
      >
        {shown.cpuGraph && <svg className="perf-spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
          {limits.cores > 0 && (
            <line className="perf-limit" x1="0" x2={W} y1={H - 1 - (limits.cores / coreTop) * (H - 2)} y2={H - 1 - (limits.cores / coreTop) * (H - 2)} />
          )}
          <polyline points={sparkPoints(history.map((one) => one.cores), coreTop, W, H)} />
        </svg>}
        {shown.cpu && <span className={`titlebar-vital${over.cores ? ' is-limit' : ''}`}>
          <small>CPU</small> {used.cores.toFixed(1)}
          <em>/{limits.cores || machine.cores}</em>
        </span>}
        {shown.ram && <span className={`titlebar-vital${over.memory ? ' is-limit' : ''}`}>
          <small>RAM</small> {gb(used.memoryBytes)}
          <em>/{gb(memTop).replace(/\.0$/, '')} GB</em>
        </span>}
      </button>
      {open && (
        <Popover anchorEl={anchor.current} onClose={() => setOpen(false)}>
          <div className="perf-panel">
            <div className="perf-head">
              <strong>Performance</strong>
              <span>the sessions, heaviest first</span>
            </div>
            <PerfBar label="CPU" used={used.cores} limit={limits.cores} total={machine.cores} text={`${used.cores.toFixed(1)} of ${limits.cores || machine.cores} cores`} />
            <PerfBar label="Memory" used={used.memoryBytes} limit={limits.memoryBytes} total={machine.memoryBytes} text={`${gb(used.memoryBytes)} of ${gb(memTop).replace(/\.0$/, '')} GB`} />
            <PerfRows usage={usage} onGo={() => setOpen(false)} />
            <button className="link-btn perf-settings" onClick={() => { setOpen(false); openSettingsOn('resources'); }}>
              Change the limits…
            </button>
          </div>
        </Popover>
      )}
    </>
  );
}

/** One resource as a bar: what is used, and a mark where the limit is. */
function PerfBar({ label, used, limit, total, text }: { label: string; used: number; limit: number; total: number; text: string }) {
  const pct = (value: number) => `${Math.min(100, (value / (total || 1)) * 100).toFixed(1)}%`;
  return (
    <div className="perf-bar">
      <div className="perf-bar-text"><span>{label}</span><span>{text}</span></div>
      <div className={`perf-bar-track${limit && used > limit ? ' is-over' : ''}`}>
        <div style={{ width: pct(used) }} />
        {limit > 0 && limit < total && <i style={{ left: pct(limit) }} title="Your limit" />}
      </div>
    </div>
  );
}

/**
 * The machine, in the title bar: memory used, swap, disk free, sessions. The
 * health job reads them every minute; the colour is its verdict. Clicking
 * opens Housekeeping on Health, where the numbers are explained.
 */
function SystemVitals() {
  const vitals = useStore((s) => s.housekeepingVitals);
  const status = useStore((s) => s.housekeepingStatus);
  const open = useStore((s) => s.openHousekeeping);
  const cap = useStore((s) => s.settings.maxRunningClaude);
  // The renderer knows what the main process cannot: which running sessions are on screen and which are set aside.
  const shown = useStore((s) => s.settings.titleBar);
  const counts = useStore(
    useShallow((s) => {
      const away = new Set([...s.minimized.map((m) => m.sessionId), ...s.minimizedSections.flatMap((m) => m.tabs)]);
      let running = 0;
      let visible = 0;
      let minimized = 0;
      let paused = 0;
      let shells = 0;
      for (const one of Object.values(s.sessions)) {
        if (one.status === 'paused') paused += 1;
        else if (one.status === 'running' || one.status === 'starting') {
          if (one.kind === 'claude') {
            running += 1;
            if (away.has(one.id)) minimized += 1;
            else visible += 1;
          } else shells += 1;
        }
      }
      return { running, visible, minimized, paused, shells };
    }),
  );
  if (!vitals) return null;
  const anyVital = shown.sessions || shown.mem || shown.swap || shown.disk || shown.load || shown.today;
  if (!anyVital) return null;
  const gb = (n: number | null) => (n === null ? '—' : n >= 100 * 1024 ** 3 ? `${Math.round(n / 1024 ** 3)} GB` : `${(n / 1024 ** 3).toFixed(1)} GB`);
  const level = (value: number | null, warn: number, bad: number, below = false) => {
    if (value === null) return '';
    const worse = below ? value < bad : value > bad;
    const warnish = below ? value < warn : value > warn;
    return worse ? ' is-limit' : warnish ? ' is-attention' : '';
  };
  return (
    <button
      className={`titlebar-vitals is-${status}`}
      onClick={() => open('health')}
      title={[
        `Memory ${vitals.memUsedPct ?? '—'}% used, ${gb(vitals.memFree)} free`,
        `Swap ${vitals.swapPct ?? '—'}% used${vitals.pageouts ? `, ${vitals.pageouts} pages/min out` : ''}`,
        `Disk ${gb(vitals.diskFree)} free${vitals.diskFreePct !== null ? ` (${vitals.diskFreePct}%)` : ''}`,
        `Load ${vitals.load ?? '—'} per core`,
        `${vitals.sessions ?? 0} sessions open`,
        'Click for Housekeeping › Health',
      ].join('\n')}
      aria-label="System vitals"
    >
      {shown.sessions && <span
        className={`titlebar-vital${cap && counts.running > cap ? ' is-attention' : ''}`}
        title={`${counts.running} Claude session${counts.running === 1 ? '' : 's'} running: ${counts.visible} on screen, ${counts.minimized} minimized${counts.paused ? `; ${counts.paused} paused` : ''}${counts.shells ? `; ${counts.shells} shell${counts.shells === 1 ? '' : 's'}` : ''}${cap ? `; cap ${cap}` : ''}\nThey hold ${gb(vitals.sessionsRss)} of memory`}
      >
        <small>SESSIONS</small> {counts.running}
        {counts.minimized ? <em> ({counts.visible} active)</em> : null} · {gb(vitals.sessionsRss)}
      </span>}
      {shown.mem && <span className={`titlebar-vital${level(vitals.memUsedPct, 85, 93)}`}>
        <small>MEM</small> {vitals.memUsedPct ?? '—'}%
      </span>}
      {shown.swap && <span className={`titlebar-vital${level(vitals.swapPct, 50, 80)}`}>
        <small>SWAP</small> {vitals.swapPct ?? '—'}%
      </span>}
      {shown.disk && <span className={`titlebar-vital${level(vitals.diskFreePct, 15, 8, true)}`}>
        <small>DISK</small> {gb(vitals.diskFree)}
      </span>}
      {shown.load && <span className={`titlebar-vital${level(vitals.load, 1, 2)}`}>
        <small>LOAD</small> {vitals.load ?? '—'}
      </span>}
      {shown.today && (vitals.todayFreed > 0 || (vitals.todayConsumed ?? 0) > 0) && (
        <span
          className={`titlebar-vital titlebar-today${vitals.todayUsedDelta !== null && vitals.todayUsedDelta < 0 ? ' is-good' : vitals.todayUsedDelta !== null && vitals.todayUsedDelta > 0 ? ' is-warm' : ''}`}
          title={`Today: ${gb(vitals.todayFreed)} freed by housekeeping, ${vitals.todayConsumed === null ? '—' : gb(vitals.todayConsumed)} consumed; used space ${vitals.todayUsedDelta === null ? 'not measured yet' : `${vitals.todayUsedDelta >= 0 ? 'up' : 'down'} ${gb(Math.abs(vitals.todayUsedDelta))}`}${vitals.todayUsedPct !== null ? ` (${vitals.todayUsedPct > 0 ? '+' : ''}${vitals.todayUsedPct}%)` : ''}`}
        >
          <small>TODAY</small> −{gb(vitals.todayFreed)} / +{vitals.todayConsumed === null ? '—' : gb(vitals.todayConsumed)}
          {vitals.todayUsedPct !== null ? ` · ${vitals.todayUsedPct > 0 ? '+' : ''}${vitals.todayUsedPct}%` : ''}
        </span>
      )}
    </button>
  );
}

/** Right-click on the title bar's readings: each one on or off, at once. */
function TitleBarItemsMenu({ at, onClose }: { at: { x: number; y: number }; onClose(): void }) {
  const shown = useStore((s) => s.settings.titleBar);
  const updateSettings = useStore((s) => s.updateSettings);
  return (
    <Popover anchorPoint={at} menu onClose={onClose}>
      <div className="popover-header"><span>Show in the title bar</span></div>
      {TITLE_BAR_ITEMS.map(([key, label, what]) => (
        <button key={key} className={`menu-item menu-check${shown[key] !== false ? ' is-on' : ''}`} title={what} onClick={() => updateSettings({ titleBar: { ...shown, [key]: shown[key] === false } })}>
          <span>{shown[key] !== false ? <i className="check">✓</i> : <i className="check" style={{ visibility: 'hidden' }}>✓</i>} {label}</span>
          <kbd>{what}</kbd>
        </button>
      ))}
      <div className="menu-separator" />
      <button className="menu-item" onClick={() => { updateSettings({ titleBar: Object.fromEntries(TITLE_BAR_ITEMS.map(([key]) => [key, true])) as unknown as import('../state/types').TitleBarItems }); onClose(); }}>
        <span>Show everything</span>
      </button>
    </Popover>
  );
}
