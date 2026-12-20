import { PanelBoundary } from './PanelBoundary';
import { useEffect, useRef, useState } from 'react';
import { useProjectBuild } from '../lib/buildStatus';
import { buildWords, useMarked } from './BuildMark';
import { asFilePanel, useStore } from '../state/store';
import { Popover } from './Popover';
import { useIsBuildProject } from './LanguageViews';
import { MkItem, MkMenu, MkSep, MkSub } from './MenuKit';
import { openAsProject, openProjectStructure, pickAndOpenProject } from '../lib/projectStructure';
import { allLeaves, leafOfTab } from '../state/layout';
import { databasesAvailable, javascriptAvailable, openDatabases, openJavaScript, openServices } from '../lib/languages/services';
import { frontFilesPanel } from '../lib/fileActions';
import { showDebugPanel, useDebug } from '../lib/debug';
import { toolPanelOf, useUsages } from '../lib/usages';
import { DOCK_BUILD, closeDockBuild, toggleDockBuild, dockTool, hasDock, DOCK_GIT, DOCK_TERMINAL, closeDockGit, closeDockTerminal, gitWindowOf, toggleDockGit, undockGit, undockTerminal, closeDocked, dockOwner, placeTool, showDocked, toggleDockTerminal, toggleDocked, undockTool } from '../lib/toolDock';
import { TerminalSlot } from './TerminalSlot';
import { GitPanel } from './GitPanel';
import { BuildWindow } from './BuildWindow';
import { CopyOutput, TerminalName } from './FilesPanel';
import { ExtensionView } from './ExtensionView';
import { UsagesPanel } from './UsagesPanel';
import { DebugPanel } from './DebugPanel';
import { panelLabel } from '../state/store';
import type { Panel } from '../state/types';

/*
 * IntelliJ's tool window stripe, a column of its own left of the code:
 * Project, Commit and Structure at the top; Find, Debug, Services, Terminal
 * and Git at the foot. A click shows the window, a click on the one in front sets
 * it aside, and a window set aside stays here, marked, to be brought back —
 * rather than in the dock with the sessions.
 */

type Tool = 'services' | 'usages' | 'debug' | 'database' | 'javascript';

/** The Databases extension's view: a folder's Database window when it was opened for that folder. */
const DB_VIEW = 'databases';
/** The JavaScript extension's view: the frontend's Services, beside Spring Boot's. */
const JS_VIEW = 'javascript';

export const TOOL_KINDS = new Set(['usages', 'debug']);
/** A tool window set aside lives in this stripe, not in the dock. */
export function isToolPanel(panel: Panel | undefined): boolean {
  return Boolean(panel && (TOOL_KINDS.has(panel.kind) || (panel.kind === 'extension' && (panel.viewId === 'spring-boot' || panel.viewId === JS_VIEW || (panel.viewId === DB_VIEW && Boolean(panel.root))))));
}

/** The tool window of this folder: each project has its own Find, Debug and Services. */
function panelOf(tool: Tool, files: string | null, state = useStore.getState()): Panel | undefined {
  const root = files ? asFilePanel(state.panels[files])?.root ?? '' : '';
  if (tool === 'services') return Object.values(state.panels).find((panel) => panel.kind === 'extension' && panel.viewId === 'spring-boot' && (panel.root ?? '') === root);
  // The folder's own copy: one opened from the activity bar, anywhere, is not this folder's window.
  if (tool === 'database') return root ? Object.values(state.panels).find((panel) => panel.kind === 'extension' && panel.viewId === DB_VIEW && panel.root === root) : undefined;
  if (tool === 'javascript') return Object.values(state.panels).find((panel) => panel.kind === 'extension' && panel.viewId === JS_VIEW && (panel.root ?? '') === root);
  return toolPanelOf(state.panels, tool, root);
}

/**
 * A tool window sits under the editor, as IntelliJ docks them: one that came
 * back into the same section as the folder (beside the code, as a tab) is
 * moved down under it.
 */
function placeBelow(panelId: string, files: string | null) {
  const state = useStore.getState();
  const leaf = leafOfTab(state.layout, panelId);
  if (!leaf || !files) return;
  const filesLeaf = leafOfTab(state.layout, files);
  if (!filesLeaf) return;
  // Already in a section of its own, or beside another tool window: where it belongs.
  const besideCode = leaf.id === filesLeaf.id || leaf.tabs.some((id) => state.panels[id]?.kind === 'files' || state.sessions[id]);
  if (besideCode) state.moveTab(panelId, filesLeaf.id, 'bottom');
}

/** Where a window out in the workbench stands: in front of its pane, behind another tab, or set aside. */
function workbenchState(s: ReturnType<typeof useStore.getState>, id: string): 'front' | 'open' | 'aside' {
  if (s.minimized.some((entry) => entry.sessionId === id)) return 'aside';
  const leaf = allLeaves(s.layout).find((one) => one.tabs.includes(id));
  return leaf?.active === id ? 'front' : 'open';
}

/** A window out in the workbench, from its stripe button: brought back, forward, or set aside. */
function toggleOut(panel: { id: string }, files: string | null) {
  const store = useStore.getState();
  const aside = store.minimized.find((entry) => entry.sessionId === panel.id);
  if (aside) {
    const homeGone = !aside.leafId || !allLeaves(store.layout).some((leaf) => leaf.id === aside.leafId);
    const anchor = aside.anchor && allLeaves(store.layout).some((leaf) => leaf.id === aside.anchor!.leafId) ? aside.anchor : null;
    store.restoreMinimized(panel.id);
    if (homeGone && anchor) useStore.getState().moveTab(panel.id, anchor.leafId, anchor.side);
    else if (homeGone) placeBelow(panel.id, files);
    return;
  }
  const leaf = leafOfTab(store.layout, panel.id);
  if (leaf && leaf.active === panel.id) store.minimizeSession(panel.id);
  else if (leaf) store.focusPanel(leaf.id, panel.id);
}

function toggle(tool: Tool, files: string | null = frontFilesPanel()) {
  const store = useStore.getState();
  const panel = panelOf(tool, files);
  // Docked in a folder's strip: brought to its front, or the strip folded when it already is.
  const owner = panel ? dockOwner(panel.id) : null;
  // Docked in another folder open on the same project: brought into this one, in front, rather than toggled out of sight.
  if (panel && owner && files && owner !== files && hasDock(files)) {
    dockTool(files, panel.id);
    return;
  }
  if (panel && owner) {
    toggleDocked(owner, panel.id);
    return;
  }
  if (panel) {
    const aside = store.minimized.find((entry) => entry.sessionId === panel.id);
    if (aside) {
      // Back where it was left; only when that section is gone does it go under the code, its default.
      const homeGone = !aside.leafId || !allLeaves(store.layout).some((leaf) => leaf.id === aside.leafId);
      const anchor = aside.anchor && allLeaves(store.layout).some((leaf) => leaf.id === aside.anchor!.leafId) ? aside.anchor : null;
      store.restoreMinimized(panel.id);
      if (homeGone && anchor) useStore.getState().moveTab(panel.id, anchor.leafId, anchor.side);
      else if (homeGone) placeBelow(panel.id, files);
      return;
    }
    const leaf = leafOfTab(store.layout, panel.id);
    if (leaf && leaf.active === panel.id) {
      store.minimizeSession(panel.id);
      return;
    }
    if (leaf) {
      // Wherever it was put, it stays: brought forward there.
      store.focusPanel(leaf.id, panel.id);
      return;
    }
  }
  if (tool === 'services') {
    if (files) openServices(files);
  } else if (tool === 'database') {
    if (files) openDatabases(files);
  } else if (tool === 'javascript') {
    if (files) openJavaScript(files);
  } else if (tool === 'debug') {
    showDebugPanel(files);
  } else {
    const root = files ? asFilePanel(store.panels[files])?.root ?? '' : '';
    store.openToolPanel('usages', root || undefined);
    const after = useStore.getState();
    const opened = toolPanelOf(after.panels, 'usages', root);
    if (opened && placeTool(files, opened.id, true)) return;
    const filesLeaf = files ? leafOfTab(after.layout, files) : null;
    if (opened && filesLeaf) after.moveTab(opened.id, filesLeaf.id, 'bottom');
  }
}

const ICONS: Record<Tool, React.ReactElement> = {
  javascript: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.5" y="2.5" width="13" height="13" rx="2.5" />
      <path d="M8 7v4.6c0 1-.6 1.6-1.5 1.6S5 12.7 5 12M13 7.6c-.4-.5-1-.8-1.6-.8-.8 0-1.4.5-1.4 1.1 0 1.6 3.2 1 3.2 2.9 0 .8-.7 1.4-1.7 1.4-.8 0-1.5-.4-1.8-1" />
    </svg>
  ),
  database: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <ellipse cx="9" cy="4.6" rx="5.5" ry="2.1" />
      <path d="M3.5 4.6v8.8c0 1.2 2.5 2.1 5.5 2.1s5.5-.9 5.5-2.1V4.6M3.5 9c0 1.2 2.5 2.1 5.5 2.1s5.5-.9 5.5-2.1" />
    </svg>
  ),
  services: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <rect x="2.5" y="3" width="13" height="12" rx="2.5" />
      <path d="M7.5 6.5v5l4-2.5z" />
    </svg>
  ),
  usages: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <circle cx="8" cy="8" r="4.8" />
      <path d="m11.6 11.6 3.9 3.9" />
    </svg>
  ),
  debug: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <path d="M5.8 7c0-1.9 1.4-3.3 3.2-3.3s3.2 1.4 3.2 3.3v3.6c0 1.9-1.4 3.4-3.2 3.4s-3.2-1.5-3.2-3.4z" />
      <path d="M9 8v5.5M2.5 9h3.3M12.2 9h3.3M3.4 5.2l2.4 1.6M14.6 5.2l-2.4 1.6M3.4 13.4l2.4-1.4M14.6 13.4l-2.4-1.4M7.4 4 6.2 2.5M10.6 4l1.2-1.5" />
    </svg>
  ),
};

/** The small icon each tab of a folder's strip wears: the same drawing as its stripe button. */
function tabIcon(kind: string): React.ReactElement {
  const icon = kind === 'usages' ? ICONS.usages : kind === 'debug' ? ICONS.debug : kind === 'database' ? ICONS.database : kind === 'javascript' ? ICONS.javascript : kind === 'terminal' ? TERMINAL_ICON : kind === 'git' ? GIT_ICON : kind === 'build' ? BUILD_ICON : ICONS.services;
  return <span className="tool-dock-tab-icon" aria-hidden="true">{icon}</span>;
}

/** A hammer: IntelliJ's Build window. */
const BUILD_ICON = (
  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10.2 3.2l4.6 4.6-1.6 1.6-1.4-1.4-6.6 6.6a1.4 1.4 0 0 1-2-2l6.6-6.6-1.4-1.4z" />
  </svg>
);

const TERMINAL_ICON = (
  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2.5" y="3" width="13" height="12" rx="2.5" />
    <path d="m5.5 7 2.2 2-2.2 2M9.5 11.5h3" />
  </svg>
);

const GIT_ICON = (
  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
    <circle cx="5" cy="4" r="1.6" />
    <circle cx="5" cy="14" r="1.6" />
    <circle cx="13" cy="7" r="1.6" />
    <path d="M5 5.6v6.8M13 8.6c0 2.4-2 3.4-6.4 4.4" />
  </svg>
);

export function ToolWindowButtons({ panelId }: { panelId: string }) {
  // One string for the three windows' states, so the stripe draws again only when one of them changes.
  const states = useStore((s) =>
    (['usages', 'debug', 'services', 'database', 'javascript'] as Tool[])
      .map((tool) => {
        const panel = panelOf(tool, panelId, s);
        if (!panel) return 'closed';
        const owner = dockOwner(panel.id, s);
        // Docked in another folder on the same project: not in front here, whatever it is there.
        if (owner && owner !== panelId) return 'aside';
        if (owner) return asFilePanel(s.panels[owner])?.dockShown === panel.id ? 'front' : 'aside';
        if (s.minimized.some((entry) => entry.sessionId === panel.id)) return 'aside';
        const leaf = allLeaves(s.layout).find((one) => one.tabs.includes(panel.id));
        return leaf?.active === panel.id ? 'front' : 'open';
      })
      .join('|'),
  );
  const ownRoot = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const searches = useUsages((s) => s.searches.filter((one) => one.root === ownRoot).length);
  // This project's programs only: a JVM of another folder is that folder's stripe's business.
  const mine = (dir: string | null | undefined) => !dir || !ownRoot || dir === ownRoot || dir.startsWith(`${ownRoot}/`) || ownRoot.startsWith(`${dir}/`);
  const paused = useDebug((s) => Boolean(s.paused && mine(s.sessions[s.paused.runId]?.dir)));
  const attached = useDebug((s) => Object.values(s.sessions).filter((one) => mine(one.dir)).length);
  const files = panelId;
  // Out in the workbench, the terminal and Git say where they stand there, like the other windows.
  const terminalOut = useStore((s) => {
    const out = asFilePanel(s.panels[panelId])?.terminalOut;
    return out && s.sessions[out] ? out : null;
  });
  const gitOut = useStore((s) => gitWindowOf(panelId, s));
  const terminal = useStore((s) => {
    if (terminalOut) return workbenchState(s, terminalOut);
    const own = asFilePanel(s.panels[panelId]);
    return !own?.terminalId || !s.sessions[own.terminalId] ? 'closed' : own.dockShown === DOCK_TERMINAL ? 'front' : 'aside';
  });
  const build = useStore((s) => {
    const own = asFilePanel(s.panels[panelId]);
    return !own?.buildOpen ? 'closed' : own.dockShown === DOCK_BUILD ? 'front' : 'aside';
  });
  // The project's newest build, on the button: blue while it runs, then green or red.
  const buildRoot = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const lastBuild = useMarked(useProjectBuild(buildRoot, panelId));
  const git = useStore((s) => {
    if (gitOut) return workbenchState(s, gitOut);
    const own = asFilePanel(s.panels[panelId]);
    return !own?.gitOpen ? 'closed' : own.dockShown === DOCK_GIT ? 'front' : 'aside';
  });
  const stateOf = (tool: Tool) => states.split('|')[(['usages', 'debug', 'services', 'database', 'javascript'] as Tool[]).indexOf(tool)];
  // Shown when the extension is on and the folder is a JavaScript one: a package.json or an angular.json at its root.
  const hasJavaScript = useStore((s) => s.extensions.panels.some((panel) => panel.from === 'javascript' && !panel.error) && Boolean(s.dirs[ownRoot]?.entries?.some((entry) => entry.name === 'package.json' || entry.name === 'angular.json')));
  // Shown when the Databases extension is installed and on.
  const hasDatabases = useStore((s) => s.extensions.panels.some((panel) => panel.from === 'databases' && !panel.error));
  const items: Array<{ tool: Tool; label: string; show: boolean; badge?: string | null }> = [
    { tool: 'usages', label: 'Find', show: true, badge: searches ? String(searches) : null },
    { tool: 'debug', label: 'Debug', show: true, badge: paused ? 'paused' : attached ? 'attached' : null },
    { tool: 'services', label: 'Services', show: true },
    { tool: 'javascript', label: 'JavaScript', show: hasJavaScript },
    { tool: 'database', label: 'Database', show: hasDatabases },
  ];
  return (
    <div className="tool-stripe" role="toolbar" aria-label="Bottom tool windows">
      {items
        .filter((item) => item.show)
        .map((item) => {
          const state = stateOf(item.tool);
          return (
            <button
              key={item.tool}
              className={`activity tool-window is-${state}`}
              data-tip={`${item.label}${state === 'aside' ? ' — set aside, click to bring back' : state === 'front' ? ' — click to set aside' : ''}`}
              aria-label={item.label}
              aria-pressed={state === 'front'}
              onClick={() => toggle(item.tool, panelId)}
            >
              {ICONS[item.tool]}
              <span className="tool-window-label">{item.label}</span>
              {item.badge && (item.tool === 'debug' ? <span className={`tool-window-badge${paused ? ' is-paused' : ''}`} aria-label={item.badge} /> : <span className="tool-window-badge is-count">{item.badge}</span>)}
            </button>
          );
        })}
      <button className={`activity tool-window is-${build}`} data-tip={lastBuild ? buildWords(lastBuild) : `Build${build === 'aside' ? ' — set aside, click to bring back' : build === 'front' ? ' — click to set aside' : ' — this project\'s builds and their output'}`} aria-label="Build" aria-pressed={build === 'front'} disabled={!files} onClick={() => toggleDockBuild(files)}>
        {BUILD_ICON}
        <span className="tool-window-label">Build</span>
        {lastBuild && <span className={`tool-window-badge is-build-${lastBuild.status}`} aria-label={buildWords(lastBuild)} />}
      </button>
      <button className={`activity tool-window is-${terminal}`} data-tip={`Terminal${terminal === 'aside' ? ' — set aside, click to bring back' : terminal === 'front' ? ' — click to set aside' : ' — in the folder'}`} aria-label="Terminal" aria-pressed={terminal === 'front'} disabled={!files} onClick={() => (terminalOut ? toggleOut({ id: terminalOut }, files) : void toggleDockTerminal(files))}>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.5" y="3" width="13" height="12" rx="2.5" />
          <path d="m5.5 7 2.2 2-2.2 2M9.5 11.5h3" />
        </svg>
        <span className="tool-window-label">Terminal</span>
      </button>
      <button className={`activity tool-window is-${git}`} data-tip={`Git${git === 'aside' ? ' — set aside, click to bring back' : git === 'front' ? ' — click to set aside' : ' — changes, history and branches'}`} aria-label="Git" aria-pressed={git === 'front'} disabled={!files} onClick={() => (gitOut ? toggleOut({ id: gitOut }, files) : void toggleDockGit(files))}>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
          <circle cx="5" cy="4" r="1.6" />
          <circle cx="5" cy="14" r="1.6" />
          <circle cx="13" cy="7" r="1.6" />
          <path d="M5 5.6v6.8M13 8.6c0 2.4-2 3.4-6.4 4.4" />
        </svg>
        <span className="tool-window-label">Git</span>
      </button>
    </div>
  );
}

/* --- the top of the stripe: Project, Commit, Structure, and the rest ------------------ */


type Side = 'project' | 'commit' | 'structure';

function sideToggle(which: Side, id: string) {
  const store = useStore.getState();
  const panel = asFilePanel(store.panels[id]);
  if (!panel) return;
  const view = panel.sideView ?? 'explorer';
  if (which === 'structure') {
    store.patchPanel(id, { structureBelow: !panel.structureBelow || Boolean(panel.treeHidden), treeHidden: false });
    return;
  }
  const wanted = which === 'project' ? 'explorer' : 'commit';
  // The window in front is folded away by its own button; another one takes its place.
  if (!panel.treeHidden && view === wanted) store.patchPanel(id, { treeHidden: true });
  else store.patchPanel(id, { treeHidden: false, sideView: wanted });
}

const SIDE_ICONS: Record<Side, React.ReactElement> = {
  project: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M2.5 4.5h4.6l1.6 1.7h6.8v8.3h-13z" />
    </svg>
  ),
  commit: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <circle cx="9" cy="9" r="2.8" />
      <path d="M1.8 9h4.4M11.8 9h4.4" />
    </svg>
  ),
  structure: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <rect x="2.5" y="2.5" width="5" height="4" rx="1" />
      <rect x="9.5" y="7" width="6" height="3.6" rx="1" />
      <rect x="9.5" y="12" width="6" height="3.6" rx="1" />
      <path d="M5 6.5v7h4.5M5 8.8h4.5" />
    </svg>
  ),
};

export function ToolWindowTop({ panelId }: { panelId: string }) {
  const id = panelId;
  // Only what the buttons show: which side view, whether the tree is folded, Structure below.
  useStore((s) => {
    const own = asFilePanel(s.panels[id]);
    return own ? `${own.sideView ?? 'explorer'}|${own.treeHidden ? 1 : 0}|${own.structureBelow ? 1 : 0}|${own.root ?? ''}` : '';
  });
  const panel = asFilePanel(useStore.getState().panels[id]);
  const view = panel?.sideView ?? 'explorer';
  const stateOf = (which: Side) => {
    if (!panel || panel.treeHidden) return 'closed';
    if (which === 'structure') return panel.structureBelow || view === 'outline' ? 'front' : 'closed';
    return (which === 'project' ? view === 'explorer' || view === 'search' : view === 'commit') ? 'front' : 'closed';
  };
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [recents, setRecents] = useState<import('../global').RecentProject[]>([]);
  useEffect(() => {
    if (open) void window.api.project.recents().then((answer) => setRecents(answer.recents));
  }, [open]);
  const items: Array<[Side, string, string]> = [
    ['project', 'Project', 'Project — the folder\'s tree'],
    ['commit', 'Commit', 'Commit — the changes, and the message'],
    ['structure', 'Structure', 'Structure of the open file'],
  ];
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  return (
    <div className="tool-stripe is-top" role="toolbar" aria-label="Side windows">
      {items.map(([which, label, tip]) => {
        const state = stateOf(which);
        return (
          <button key={which} className={`activity tool-window is-${state}`} data-tip={tip} aria-label={label} aria-pressed={state === 'front'} disabled={!panel} onClick={() => sideToggle(which, id)}>
            {SIDE_ICONS[which]}
            <span className="tool-window-label">{label}</span>
          </button>
        );
      })}
      <button ref={more} className="activity tool-window is-closed is-more" data-tip="More tool windows" aria-label="More tool windows" onClick={() => setOpen((o) => !o)}>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor">
          <circle cx="4" cy="9" r="1.4" />
          <circle cx="9" cy="9" r="1.4" />
          <circle cx="14" cy="9" r="1.4" />
        </svg>
      </button>
      {open && (
        <Popover anchorEl={more.current} onClose={() => setOpen(false)} menu>
          <MkMenu>
            <MkItem icon="build" label="Open Project…" onClick={run(() => void pickAndOpenProject(null, useStore.getState().homedir))} />
            <MkSub icon="history" label="Open Recent">
              {recents.length ? (
                recents.map((one) => <MkItem key={one.file} label={one.name} detail={one.file.split('/').slice(-3, -1).join('/')} onClick={run(() => void openAsProject(one.file))} />)
              ) : (
                <MkItem label="No recent projects" disabled onClick={() => {}} />
              )}
            </MkSub>
            {id && panel?.root && <MkItem icon="build" label="Project Structure…" shortcut="⌘;" onClick={run(() => openProjectStructure(panel.root!))} />}
            <MkSep />
            <MkItem icon="search" label="Search in Files" shortcut="⇧⌘F" disabled={!id} onClick={run(() => id && useStore.getState().patchPanel(id, { sideView: 'search', treeHidden: false }))} />
            <MkItem icon="usages" label="Find" onClick={run(() => toggle('usages', id))} />
            <MkItem icon="git" label="Git" disabled={!id} onClick={run(() => id && void useStore.getState().openGit(id))} />
            <MkItem icon="terminal" label="Terminal" disabled={!id} onClick={run(() => id && void useStore.getState().togglePanelTerminal(id))} />
            <MkSep />
            <MkItem icon="debug" label="Debug" onClick={run(() => toggle('debug', id))} />
            <MkItem icon="run" label="Services" onClick={run(() => toggle('services', id))} />
            {javascriptAvailable() && <MkItem icon="run" label="JavaScript" onClick={run(() => toggle('javascript', id))} />}
            {databasesAvailable() && <MkItem icon="database" label="Database" onClick={run(() => toggle('database', id))} />}
            <MkSep />
            <MkItem icon="build" label="Extensions" onClick={run(() => useStore.getState().openExtensions())} />
            <MkItem icon="trash" label="Housekeeping" onClick={run(() => useStore.getState().openHousekeeping())} />
          </MkMenu>
        </Popover>
      )}
    </div>
  );
}

const NO_FILES: never[] = [];

/** Code Assistance for one folder: Auto (what it is decides), On, or Off. */
export function CodeAssistanceButton({ panelId }: { panelId: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const projectFiles = useStore((s) => s.extensions.workbench?.projectFiles ?? NO_FILES);
  const detected = useIsBuildProject(root, projectFiles);
  const forced = useStore((s) => s.settings.codeAssistance?.[root] ?? null);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const on = forced === 'on' || (forced !== 'off' && detected);
  const set = (value: 'on' | 'off' | null) => {
    setOpen(false);
    const all = { ...(useStore.getState().settings.codeAssistance ?? {}) };
    if (value) all[root] = value;
    else delete all[root];
    useStore.getState().updateSettings({ codeAssistance: all });
  };
  if (!root) return null;
  return (
    <>
      <button
        ref={anchor}
        className={`files-tool${on ? ' is-on' : ''}`}
        aria-label="Code Assistance"
        title={`Code Assistance: ${on ? 'on' : 'off'}${forced ? ' (set for this folder)' : detected ? ' (a code project)' : ' (not a code project)'}`}
        onClick={() => setOpen((o) => !o)}
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5.5 4 1.8 8l3.7 4M10.5 4l3.7 4-3.7 4" />
        </svg>
      </button>
      {open && (
        <Popover anchorEl={anchor.current} onClose={() => setOpen(false)} menu>
          <MkMenu>
            <div className="mk-heading">
              <span className="mk-heading-title">Code Assistance</span>
              <span className="mk-heading-detail">{root.split('/').pop()}</span>
            </div>
            <MkItem label="Auto" detail={detected ? 'a code project: on' : 'not a code project: off'} checked={!forced} onClick={() => set(null)} />
            <MkItem label="On for this folder" checked={forced === 'on'} onClick={() => set('on')} />
            <MkItem label="Off for this folder" checked={forced === 'off'} onClick={() => set('off')} />
          </MkMenu>
        </Popover>
      )}
    </>
  );
}

/**
 * The stripe of one folder, left of its tree: there when that folder has Code
 * Assistance (a code project, or switched on for it), absent for a plain folder.
 */
/** Whether this folder shows the stripe: Code Assistance on (a code project, or switched on for it). */
export function useCodeStripe(panelId: string): boolean {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const projectFiles = useStore((s) => s.extensions.workbench?.projectFiles ?? NO_FILES);
  const forced = useStore((s) => (root ? s.settings.codeAssistance?.[root] ?? null : null));
  const detected = useIsBuildProject(root, projectFiles);
  return Boolean(root) && (forced === 'on' || (forced !== 'off' && detected));
}

export function CodeStripe({ panelId }: { panelId: string }) {
  if (!useCodeStripe(panelId)) return null;
  return (
    <nav className="tool-rail is-in-folder" aria-label="Tool windows" data-stripe-for={panelId}>
      <ToolWindowTop panelId={panelId} />
      <span className="activity-spacer" />
      <ToolWindowButtons panelId={panelId} />
    </nav>
  );
}

/* --- the strip at the foot of the folder ------------------------------------------- */

const NO_TOOLS: string[] = [];

/**
 * The folder's tool windows, docked as IntelliJ docks them: tabs in a strip
 * under the tree and the editor, right of the stripe, its height dragged
 * from the top edge. Each tab can be taken out into the workbench with the
 * arrow, and put back from there with the arrow on its own tab.
 */
export function ToolDock({ panelId }: { panelId: string }) {
  const tools = useStore((s) => asFilePanel(s.panels[panelId])?.dockTools ?? NO_TOOLS);
  const shown = useStore((s) => asFilePanel(s.panels[panelId])?.dockShown ?? null);
  const height = useStore((s) => asFilePanel(s.panels[panelId])?.dockHeight ?? 300);
  const labels = useStore((s) => tools.map((id) => (s.panels[id] ? panelLabel(s.panels[id]) : '')).join('\u0000'));
  const kinds = useStore((s) => tools.map((id) => s.panels[id]?.kind ?? '').join('|'));
  const views = useStore((s) => tools.map((id) => { const p = s.panels[id]; return p?.kind === 'extension' ? p.viewId : ''; }).join('|'));
  const terminalId = useStore((s) => {
    const id = asFilePanel(s.panels[panelId])?.terminalId;
    return id && s.sessions[id] ? id : null;
  });
  const gitOpen = useStore((s) => Boolean(asFilePanel(s.panels[panelId])?.gitOpen));
  const buildOpen = useStore((s) => Boolean(asFilePanel(s.panels[panelId])?.buildOpen));
  const dockRoot = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const dockBuild = useMarked(useProjectBuild(dockRoot, panelId));
  const box = useRef<HTMLDivElement>(null);
  // The folder's terminal is a tab like the others, after them.
  const live = [...tools.filter((id) => useStore.getState().panels[id]), ...(buildOpen ? [DOCK_BUILD] : []), ...(terminalId ? [DOCK_TERMINAL] : []), ...(gitOpen ? [DOCK_GIT] : [])];
  if (!live.length || !shown || !live.includes(shown)) return null;
  const nameOf = (id: string) => (id === DOCK_TERMINAL ? 'Terminal' : id === DOCK_GIT ? 'Git' : id === DOCK_BUILD ? 'Build' : names[tools.indexOf(id)] || 'Tool');
  const close = (id: string) => (id === DOCK_TERMINAL ? closeDockTerminal(panelId) : id === DOCK_GIT ? closeDockGit(panelId) : id === DOCK_BUILD ? closeDockBuild(panelId) : closeDocked(panelId, id));
  const names = labels.split('\u0000');
  const kindOf = (id: string) => kinds.split('|')[tools.indexOf(id)];
  const startResize = (event: React.PointerEvent) => {
    event.preventDefault();
    const startY = event.clientY;
    const start = box.current?.getBoundingClientRect().height ?? height;
    const parent = box.current?.parentElement?.getBoundingClientRect().height ?? 800;
    const move = (e: PointerEvent) => {
      const next = Math.round(Math.min(parent - 120, Math.max(120, start + (startY - e.clientY))));
      if (box.current) box.current.style.height = `${next}px`;
    };
    const up = (e: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const next = Math.round(Math.min(parent - 120, Math.max(120, start + (startY - e.clientY))));
      useStore.getState().patchPanel(panelId, { dockHeight: next });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  // One window docked: no line of tabs over it — its own toolbar carries the two controls.
  const alone = live.length === 1;
  const controls = (
    <>
      {shown !== DOCK_BUILD && <button className="tool-dock-tool" data-tip="Move out of the folder — a pane of its own" aria-label="Move out of the folder" onClick={() => (shown === DOCK_TERMINAL ? undockTerminal(panelId) : shown === DOCK_GIT ? undockGit(panelId) : undockTool(panelId, shown))}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d="M9 3h4v4M13 3 7.5 8.5" /><path d="M11.5 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.5" /></svg>
      </button>}
      <button className="tool-dock-tool" data-tip="Hide — its stripe button brings it back" aria-label="Hide" onClick={() => useStore.getState().patchPanel(panelId, { dockShown: null })}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3.5 8h9" /></svg>
      </button>
    </>
  );
  return (
    <div className="tool-dock" ref={box} style={{ height }}>
      <div className="tool-dock-resize" onPointerDown={startResize} role="separator" aria-orientation="horizontal" aria-label="Resize the tool windows" />
      {!alone && (
      <div className="tool-dock-head" role="tablist" aria-label="Tool windows">
        {live.map((id) => (
          <div key={id} role="tab" tabIndex={0} aria-selected={id === shown} className={`tool-dock-tab${id === shown ? ' is-on' : ''}${id === DOCK_BUILD && dockBuild ? ` is-build-${dockBuild.status}` : ''}`} onClick={() => showDocked(panelId, id)} onKeyDown={(event) => event.key === 'Enter' && showDocked(panelId, id)}>
            {tabIcon(id === DOCK_TERMINAL ? 'terminal' : id === DOCK_GIT ? 'git' : id === DOCK_BUILD ? 'build' : views.split('|')[tools.indexOf(id)] === DB_VIEW ? 'database' : views.split('|')[tools.indexOf(id)] === JS_VIEW ? 'javascript' : kindOf(id))}
            <span className="tool-dock-tab-name">{nameOf(id)}</span>
            <button className="tool-dock-x" aria-label={`Close ${nameOf(id)}`} title="Close" onClick={(event) => { event.stopPropagation(); close(id); }}>
              <svg width="10" height="10" viewBox="0 0 10 10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" /></svg>
            </button>
          </div>
        ))}
        <span className="tool-dock-spacer" />
        {shown === DOCK_TERMINAL && terminalId && <CopyOutput sessionId={terminalId} />}
        {controls}
      </div>
      )}
      <div className="tool-dock-body">
        {/* An extension's frame stays mounted while docked, told when it is not being looked at — as in a pane. */}
        {live.filter((id) => kindOf(id) === 'extension').map((id) => (
          <PanelBoundary key={id} name="This view"><ExtensionView panelId={id} showing={id === shown} /></PanelBoundary>
        ))}
        <PanelBoundary key={shown ?? 'none'} name="This tool window">
        {kindOf(shown) === 'usages' && <UsagesPanel key={shown} panelId={shown} actions={alone ? controls : undefined} />}
        {kindOf(shown) === 'debug' && <DebugPanel key={shown} panelId={shown} actions={alone ? controls : undefined} />}
        {shown === DOCK_BUILD && buildOpen && <BuildWindow panelId={panelId} actions={alone ? controls : undefined} />}
        {shown === DOCK_GIT && gitOpen && <GitPanel panelId={panelId} actions={alone ? controls : undefined} />}
        {shown === DOCK_TERMINAL && terminalId && (
          <div className="tool-dock-terminal">
            {alone && (
              <header className="files-terminal-head">
                <TerminalName sessionId={terminalId} />
                <span className="tool-dock-spacer" />
                <CopyOutput sessionId={terminalId} />
                {controls}
                <button className="tool-dock-tool" data-tip="Close the terminal" aria-label="Close the terminal" onClick={() => closeDockTerminal(panelId)}>
                  <svg width="12" height="12" viewBox="0 0 10 10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" /></svg>
                </button>
              </header>
            )}
            <TerminalSlot key={terminalId} sessionId={terminalId} />
          </div>
        )}
        </PanelBoundary>
      </div>
    </div>
  );
}
