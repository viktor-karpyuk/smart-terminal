import { useState, memo } from 'react';
import { ProjectBranchWidget } from './ProjectBranches';
import { openInIdeWindow, openInPanelWindow, useStore } from '../state/store';
import { leafOfTab } from '../state/layout';
import { Popover } from './Popover';
import { PANEL_MIME } from '../lib/drag';
import { folderGit } from '../lib/folderGit';
import { CloseGlyph, MinusGlyph } from './icons';
import { cutName, nameTip } from '../lib/labels';
import { useNameMax } from '../lib/useNameMax';
import { dockGit, dockTool } from '../lib/toolDock';
import { CodeIcon } from './CodeIcon';
import { useProjectMarker } from './LanguageViews';
import { dirtyTotal, dirtyUnder } from '../lib/dirtyIndex';

/**
 * The tab a file panel wears.
 *
 * It sits in the same strip as the sessions, because it is the same kind of
 * thing — and it carries the one signal a session tab does not have room for:
 * whether anything in it is unsaved.
 */
function PanelTabView({
  panelId,
  selected,
  leafId,
}: {
  panelId: string;
  selected: boolean;
  leafId: string;
}) {
  // Both kinds, on purpose: the strip is where a section says what it holds, and
  // it holds either a folder or the monitor.
  const panel = useStore((s) => s.panels[panelId] ?? null);
  const closePanel = useStore((s) => s.closePanel);
  const setDraggingId = useStore((s) => s.setDraggingSessionId);
  const setActiveLeaf = useStore((s) => s.setActiveLeaf);
  const focusPanel = useStore((s) => s.focusPanel);
  /*
   * Unsaved text, in *this* folder.
   *
   * It used to be every buffer the app had open, so a file edited in one folder
   * put the dot on every folder tab on screen — which says the opposite of what
   * a dot on a tab is for.
   */
  const folder = panel?.kind === 'files' ? panel.root : '';
  // What kind of project the folder is (Angular, Maven...), as its extensions recognise it.
  const kind = useProjectMarker(folder);
  // Read from one index built per change to the buffers, not a walk of every buffer on every store update.
  const unsaved = useStore((s) => (folder ? dirtyUnder(s.buffers, folder) > 0 : dirtyTotal(s.buffers) > 0));
  /*
   * And what the repository underneath it is waiting for.
   *
   * The folder finds its repository when it opens rather than when Git does, so
   * this is answered before anybody has clicked anything — see followFolderGit.
   */
  const gitRoot = panel?.kind === 'files' ? panel.gitRoot : null;
  const repo = useStore((s) => (gitRoot ? s.repos[gitRoot] : undefined));
  const git = folderGit(repo);

  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const nameMax = useNameMax();
  // A tool window out in the workbench, with its folder open: the arrow puts it back in the folder's strip.
  const home = useStore((s) => {
    const own = s.panels[panelId];
    if (own?.kind === 'git') return s.panels[own.files] ? own.files : null;
    const tool = own && (own.kind === 'usages' || own.kind === 'debug' || (own.kind === 'extension' && own.viewId === 'spring-boot'));
    const toolRoot = tool ? ((own as { root?: string }).root ?? '') : '';
    if (!toolRoot) return null;
    return Object.values(s.panels).find((one) => one.kind === 'files' && one.root === toolRoot)?.id ?? null;
  });

  if (!panel) return null;
  const monitor = panel.kind === 'monitor';
  const shop = panel.kind === 'extensions';
  const housekeeping = panel.kind === 'housekeeping';
  const settings = panel.kind === 'settings';
  const usages = panel.kind === 'usages';
  const debug = panel.kind === 'debug';
  const gitWindow = panel.kind === 'git';
  // A view an extension brought. It carries its own name — the cluster, for a
  // Kubernetes tab — and without this it wore the folder icon and the word
  // "Files", which is neither what it is nor what it shows.
  const view = panel.kind === 'extension' ? panel : null;
  const root = panel.kind === 'files' ? panel.root : '';
  const project = panel.kind === 'files' && panel.projectFile ? panel.projectFile : null;
  const name = monitor
    ? 'Monitor'
    : shop
      ? 'Extensions'
      : housekeeping
        ? 'Housekeeping'
      : settings
        ? 'Settings'
      : usages
        ? 'Find'
      : debug
        ? 'Debug'
      : gitWindow
        ? 'Git'
      : view
        ? view.title
        : (root.split('/').filter(Boolean).pop() ?? 'Files');

  return (
    <div
      className={`tab${selected ? ' tab-selected' : ''}`}
      style={{ boxShadow: selected ? 'inset 0 -2px 0 var(--accent)' : undefined }}
      title={
        monitor
          ? 'How every session is behaving'
          : shop
            ? 'What the app can be taught to open'
            : housekeeping
              ? 'What is on disk, and giving it back'
            : settings
              ? 'How the app looks and behaves'
            : usages
              ? 'Find Usages'
            : debug
              ? 'The debugger: stack, variables, stepping'
            : gitWindow
              ? 'Git: changes, history and branches'
            : view
              ? nameTip(view.title, view.root)
              : root
                ? `${nameTip(name, root)}${kind ? `\n${kind.label} project` : ''}`
                : 'No folder chosen yet'
      }
      // A folder tab moves like a session tab: the panes already know how to
      // take a tab, and a folder is one.
      draggable
      onDragStart={(event) => {
        setDraggingId(panelId);
        event.dataTransfer.setData(PANEL_MIME, panelId);
        event.dataTransfer.effectAllowed = 'move';
      }}
      onDragEnd={() => setDraggingId(null)}
      onMouseDown={() => {
        setActiveLeaf(leafId);
        focusPanel(leafId, panelId);
      }}
      onContextMenu={(event) => {
        // Only a view that was opened on a folder has a folder to offer.
        if (!view?.root?.startsWith('/')) return;
        event.preventDefault();
        setMenuAt({ x: event.clientX, y: event.clientY });
      }}
    >
      {kind?.icon ? <CodeIcon spec={kind.icon} size={13} /> : (
      <svg width="13" height="13" viewBox="0 0 14 14" fill="none" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" style={{ stroke: 'var(--accent)' }}>
        {view ? (
          // The helm, when it is a cluster; the extension's blocks otherwise.
          view.root && view.viewId === 'kubernetes' ? (
            <>
              <circle cx="7" cy="7" r="5.1" />
              <circle cx="7" cy="7" r="1.7" />
              <path d="M7 1.9v3.4M7 8.7v3.4M1.9 7h3.4M8.7 7h3.4" />
            </>
          ) : view.root && view.viewId === 'mvn' ? (
            // The layers of an artifact, for a build.
            <>
              <path d="M7 1.8 12.4 4.5 7 7.2 1.6 4.5z" />
              <path d="M1.6 7.2 7 9.9l5.4-2.7M1.6 9.9 7 12.6l5.4-2.7" />
            </>
          ) : (
            <path d="M2 5.2h4.2v4.2H2zM7.8 2.6h4.2v4.2H7.8zM7.8 8.4h4.2v4.2H7.8z" />
          )
        ) : shop ? (
          <path d="M2.2 4.6h4.2v4.2H2.2zM7.6 2.4h4v4h-4zM7.6 8.2h4v3.4h-4z" />
        ) : monitor ? (
          <path d="M1.4 8h2.3l1.4-3.9L7.2 10l1.5-3.2 1 1.2h2.9" />
        ) : housekeeping ? (
          <path d="M3 3.5h8M4 3.5l.7 8h4.6l.7-8M5.8 3.5V2.2h2.4v1.3" />
        ) : debug ? (
          <>
            <path d="M4.6 5.6c0-1.6 1.1-2.8 2.4-2.8s2.4 1.2 2.4 2.8v3c0 1.5-1.1 2.7-2.4 2.7S4.6 10.1 4.6 8.6z" />
            <path d="M2.2 7h2.4M9.4 7h2.4M2.8 4l1.8 1.2M11.2 4 9.4 5.2M2.8 10.6l1.8-1.1M11.2 10.6l-1.8-1.1" />
          </>
        ) : usages ? (
          <>
            <circle cx="6" cy="6" r="3.8" />
            <path d="m8.8 8.8 3.4 3.4" />
          </>
        ) : settings ? (
          <>
            <circle cx="7" cy="7" r="2" />
            <path d="M7 1.6v1.6M7 10.8v1.6M1.6 7h1.6M10.8 7h1.6M3.2 3.2l1.1 1.1M9.7 9.7l1.1 1.1M3.2 10.8l1.1-1.1M9.7 4.3l1.1-1.1" />
          </>
        ) : (
          <path d="M1.6 3.4h3.4l1.1 1.4h6.3v6.2H1.6z" />
        )}
      </svg>
      )}
      <span className="tab-title">{cutName(name, nameMax)}</span>
      {project && (
        <span className="tab-project" title={`Opened as a project from ${project.split('/').pop()}`}>
          project
        </span>
      )}
      {project && <ProjectBranchWidget panelId={panelId} />}
      {!monitor && !view && !shop && !housekeeping && !settings && !usages && !debug && unsaved && <span className="file-tab-dirty" title="unsaved changes" />}
      {/*
        The same two colours the Git tab uses for the same two things, so a
        folder tab and the panel behind it are never saying different things:
        amber for work that is only in the working tree, green for commits that
        are only on this machine.
      */}
      {!monitor && !view && !shop && !housekeeping && !settings && !usages && !debug && git.state === 'uncommitted' && (
        <span className="tab-git-dot" title={git.title} aria-label={git.title} />
      )}
      {!monitor && !view && !shop && !housekeeping && !settings && !usages && !debug && git.state === 'unpushed' && (
        <span className="tab-git-up" title={git.title} aria-label={git.title}>
          ↑{git.count}
        </span>
      )}
      {home && (
        <button
          className="tab-min tab-dock"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (gitWindow) dockGit(home, panelId);
            else dockTool(home, panelId);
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
      {/* A folder, out into a window of its own that is only the IDE: the way IntelliJ opens a project. */}
      {panel.kind === 'files' && window.api.windowKind !== 'ide' && (
        <button
          className="tab-min tab-ide"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            void openInIdeWindow(panelId);
          }}
          title="Open in IDE Window (⌥⌘E) — this folder in a window of its own, with its files, edits and terminal"
          aria-label="Open in IDE window"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="4.5" width="9.5" height="9" rx="1.2" />
            <path d="M6 2.5h7.5V10M9 7l4.5-4.5" />
          </svg>
        </button>
      )}
      {/* An extension's view, out into a window of its own: a board on a second screen. */}
      {panel.kind === 'extension' && window.api.windowKind === 'main' && (
        <button
          className="tab-min tab-ide"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            void openInPanelWindow(panelId);
          }}
          title="Open in a window of its own — on another screen; Back to the workbench brings it here again"
          aria-label="Open in a window of its own"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="4.5" width="9.5" height="9" rx="1.2" />
            <path d="M6 2.5h7.5V10M9 7l4.5-4.5" />
          </svg>
        </button>
      )}
      {/* A folder can be put down without being closed, the same as a session:
          the tree it is showing takes real work to get back to. */}
      <button
        className="tab-min"
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          useStore.getState().minimizeSession(panelId);
        }}
        title="Set this folder aside — it keeps its tree, and you get its space back"
        aria-label="Minimize folder"
      >
        <MinusGlyph />
      </button>
      <button
        className="tab-close"
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          closePanel(panelId);
        }}
        aria-label="Close files"
      >
        <CloseGlyph />
      </button>
      {menuAt && view?.root && (
        <FolderMenu
          panelId={panelId}
          leafId={leafId}
          title={view.title}
          folder={view.root}
          at={menuAt}
          onClose={() => setMenuAt(null)}
        />
      )}
    </div>
  );
}

/**
 * The folder an extension's view is working on, one click away.
 *
 * A Code Reviewer, a build or a Spring Boot tab is about one folder and says
 * which in its tooltip — and getting to that folder meant opening Files and
 * finding it again by hand. If it is already open somewhere, this goes there
 * instead of opening a second copy of it.
 */
function FolderMenu({
  panelId,
  leafId,
  title,
  folder,
  at,
  onClose,
}: {
  panelId: string;
  leafId: string;
  title: string;
  folder: string;
  at: { x: number; y: number };
  onClose(): void;
}) {
  const open = useStore((s) =>
    Object.values(s.panels).find((one) => one.kind === 'files' && one.root === folder) ?? null,
  );
  const name = folder.split('/').filter(Boolean).pop() ?? folder;
  const act = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const store = useStore.getState();

  return (
    <Popover anchorPoint={at} onClose={onClose}>
      <div className="menu-heading">
        <span>{title}</span>
        <span className="menu-heading-pid">{name}</span>
      </div>
      {open && (
        <button
          className="menu-item"
          onClick={act(() => {
            const there = leafOfTab(useStore.getState().layout, open.id);
            if (!there) return;
            store.setActiveLeaf(there.id);
            store.focusPanel(there.id, open.id);
          })}
        >
          <span>Go to its folder</span>
          <kbd>already open</kbd>
        </button>
      )}
      <button className="menu-item" onClick={act(() => store.openFilePanel({ leafId, side: 'right', root: folder }))}>
        <span>{open ? 'Open its folder again' : 'Open its folder'}</span>
        <kbd>beside this one</kbd>
      </button>
      <button className="menu-item" onClick={act(() => store.openFilePanel({ leafId, side: 'center', root: folder }))}>
        <span>Open its folder here</span>
        <kbd>same section</kbd>
      </button>
      <div className="menu-separator" />
      <button className="menu-item" onClick={act(() => void navigator.clipboard?.writeText(folder))}>
        <span>Copy path</span>
        <kbd title={folder}>{name}</kbd>
      </button>
      <button className="menu-item" onClick={act(() => window.api.files.reveal(folder))}>
        <span>Show in Finder</span>
      </button>
      <div className="menu-separator" />
      <button className="menu-item is-danger" onClick={act(() => store.closePanel(panelId))}>
        <span>Close</span>
      </button>
    </Popover>
  );
}

/** Memoized: a parent re-rendering with the same props leaves it alone. */
export const PanelTab = memo(PanelTabView);
