import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ProjectSessionSide, RightStripe } from './ProjectSession';
import { RepoSync } from './RepoSync';
import { BuildMark, buildWords } from './BuildMark';
import { listenFolderNotice, tellFolder } from '../lib/folderNotice';
import { belongsTo, onBuildEnded, useModuleBuild } from '../lib/buildStatus';
import { DOCK_BUILD as BUILD_TAB, showBuild as showBuildWindow } from '../lib/toolDock';
import { startDrag } from '../lib/resize';
import { useShallow } from 'zustand/react/shallow';
import { startNear, useNearView } from '../lib/rowSight';
import { asFilePanel, isDarkAppearance, useStore } from '../state/store';
import { activeTheme, previewInkFor } from '../lib/looks';
import type { DirEntry, SearchResult } from '../global';
import { DIFF_TAB, GIT_TAB, isDiffTab } from '../state/types';
import { DiffTab } from './DiffTab';
import { leafOfTab } from '../state/layout';
import { Editor } from './Editor';
import { revealLine } from '../lib/editorReveal';
import { Popover } from './Popover';
import { FileIcon, colourFor } from '../lib/fileIcons';
import { previewDocument, previewKind, setPreviewInk } from '../lib/preview';
import { renderWithExtension } from '../lib/extensionRender';
import type { PreviewKind, PreviewRule } from '../lib/preview';
import { GitPanel } from './GitPanel';
import { CommitView } from './CommitView';
import { TerminalSlot } from './TerminalSlot';
import { readAll } from '../terminals/registry';
import { FILE_MIME } from '../lib/drag';
import { isInside, nameProblem, parentOf } from '../lib/fileOps';
import { mediaKind, mediaUrl, type MediaKind } from '../lib/media';
import { CodeIcon } from './CodeIcon';
import { dirtyUnder } from '../lib/dirtyIndex';
import { MkHeading, MkItem, MkMenu, MkSep, MkSub } from './MenuKit';
import { findUsages } from '../lib/usages';
import { MARK_COLOR, MARK_LABEL, excludedGlobs, isBuildFile, markFolder, openAsProject, openProjectInPanel, openProjectStructure, pickAndOpenProject, useFolderMark } from '../lib/projectStructure';
import { CodeAssistanceButton, CodeStripe, ToolDock, useCodeStripe } from './ToolWindows';
import { canDiagram } from './ClassDiagram';
import {
  canReference,
  copyReferenceText,
  compareFiles,
  compareWithClipboard,
  compareWithEditor,
  copyAbsolutePath,
  copyFileName,
  copyPathFromRoot,
  copyReference,
  reloadFromDisk,
  rollback,
  showDiagram,
  showGitDiff,
} from '../lib/fileActions';
import {
  ContributedView,
  ExplorerViews,
  GitLetter,
  LanguageStatus,
  MemberRows,
  OutlineView,
  SymbolCrumbs,
  SyncButton,
  contributedMenu,
  ContributedSections,
  menuTitle,
  explorerCommand,
  runContributed,
  setRevealHook,
  useDeletedIn,
  useRowLook,
  useIsBuildProject,
  useProjectMarker,
  runInFilesTerminal,
  registerEntryMenu,
} from './LanguageViews';
import { onNavigate } from '../lib/languages/analysisStore';
import { languageFor, languageRules } from '../lib/languages/host';
import { forgetDescriptions, nestEntries, setDescribeSettings } from '../lib/languages/explorer';
import { settingsFor } from '../lib/languages/config';
import { moduleOf, openServices, runService, servicesAvailable } from '../lib/languages/services';

/*
 * A language's provider describes files with the person's settings for it, and
 * a definition in another file is opened in the panel it was asked from — the
 * first one showing the folder it is in.
 */
setDescribeSettings((extensionId) => {
  const state = useStore.getState();
  return settingsFor(extensionId, state.extensions.workbench, state.settings.languageConfig);
});
setRevealHook((path, from, to) => {
  const text = useStore.getState().buffers[path]?.text;
  if (text === undefined || useStore.getState().buffers[path]?.loading) return false;
  const before = text.slice(0, from);
  const line = before.split('\n').length;
  const col = from - (before.lastIndexOf('\n') + 1);
  const endBefore = text.slice(0, to);
  const sameLine = endBefore.split('\n').length === line;
  // revealLine counts columns from 1, and its end is exclusive.
  revealLine(path, line, col + 1, sameLine ? to - (endBefore.lastIndexOf('\n') + 1) + 1 : col + 1);
  return true;
});

/**
 * Entries whose row should open for renaming the moment it appears — a file
 * or folder just created under a placeholder name. The row is not there yet
 * when the request is made, so it is left for the row to find.
 */
const pendingRenames = new Set<string>();

/** A word to the person about a change to the tree, shown by the panel that asked. Red unless it went well. */
function tell(panelId: string, text: string, good = false) {
  tellFolder(panelId, text, good);
}

/*
 * Picking several rows, and copying and pasting them.
 *
 * A plain click does what it always did — opens a file, folds a folder — and
 * forgets what was picked. ⌘-click (Ctrl elsewhere) picks or unpicks one row
 * without opening it; Shift-click picks every row between the last one clicked
 * and this one, in the order they are on screen. ⌘C copies what is picked, or
 * the row last clicked when nothing is; ⌘V pastes into the folder last
 * clicked, or beside the file last clicked, or into the root.
 */
function rowClick(event: React.MouseEvent, panelId: string, path: string): boolean {
  const store = useStore.getState();
  const now = store.filesPicked[panelId] ?? { paths: [], anchor: null };
  if (event.metaKey || event.ctrlKey) {
    const paths = now.paths.includes(path) ? now.paths.filter((one) => one !== path) : [...now.paths, path];
    store.setFilesPicked(panelId, paths, path);
    return true;
  }
  if (event.shiftKey && now.anchor) {
    const rows = [...document.querySelectorAll<HTMLElement>(`[data-files-panel="${CSS.escape(panelId)}"] [data-files-path]`)]
      .map((row) => row.dataset.filesPath as string);
    const a = rows.indexOf(now.anchor);
    const b = rows.indexOf(path);
    if (a >= 0 && b >= 0) {
      const range = rows.slice(Math.min(a, b), Math.max(a, b) + 1);
      store.setFilesPicked(panelId, [...new Set([...now.paths, ...range])], now.anchor);
      return true;
    }
  }
  // An ordinary click: nothing picked any more, and this is where ⌘V pastes and Shift-click starts from.
  store.setFilesPicked(panelId, [], path);
  return false;
}

const NOTHING_PICKED: string[] = [];

/** What ⌘C copies: what is picked, or else the row last clicked. */
function copyTargets(panelId: string, fallback: string | null): string[] {
  const now = useStore.getState().filesPicked[panelId];
  if (now?.paths.length) return now.paths;
  return fallback ? [fallback] : [];
}

/** The folder a paste lands in: a folder itself, or the folder a file is in. */
function pasteDir(path: string | null, root: string): string {
  if (!path) return root;
  const dirs = useStore.getState().dirs;
  const isDir = Object.keys(dirs).includes(path) || Boolean(dirs[parentOf(path)]?.entries.find((entry) => entry.path === path)?.isDirectory);
  return isDir ? path : parentOf(path);
}

async function copyNow(panelId: string, paths: string[]) {
  if (!paths.length) return;
  // A copy after a cut is a copy: the next paste must not move what was cut before.
  cutPaths = null;
  const problem = await useStore.getState().copyEntries(paths);
  if (problem) tell(panelId, problem);
  else tell(panelId, paths.length === 1 ? `Copied ${paths[0].split('/').pop()}.` : `Copied ${paths.length} items.`, true);
}

/** Cut: copied now, and moved rather than copied when it is pasted. */
let cutPaths: string[] | null = null;
async function cutNow(panelId: string, paths: string[]) {
  if (!paths.length) return;
  const problem = await useStore.getState().copyEntries(paths);
  if (problem) {
    tell(panelId, problem);
    return;
  }
  cutPaths = paths;
  tell(panelId, paths.length === 1 ? `Cut ${paths[0].split('/').pop()}: paste to move it.` : `Cut ${paths.length} items: paste to move them.`, true);
}

async function pasteNow(panelId: string, dir: string) {
  if (cutPaths) {
    // Moved only if the clipboard still holds what was cut — not after a copy in Finder or anywhere else.
    const now = (await window.api.files.clipboard()).paths ?? [];
    const same = now.length === cutPaths.length && cutPaths.every((one) => now.includes(one));
    if (!same) cutPaths = null;
  }
  if (cutPaths) {
    const moving = cutPaths.filter((path) => parentOf(path) !== dir && !isInside(dir, path));
    cutPaths = null;
    const problems: string[] = [];
    for (const path of moving) {
      const problem = await useStore.getState().moveEntry(path, dir);
      if (problem) problems.push(problem);
    }
    tell(panelId, problems[0] ?? (moving.length === 1 ? `Moved ${moving[0].split('/').pop()}.` : `Moved ${moving.length} items.`), !problems.length);
    return;
  }
  const { note, bad } = await useStore.getState().pasteInto(dir);
  tell(panelId, note, !bad);
}

function treeKeys(event: React.KeyboardEvent, panelId: string, root: string) {
  // Only the tree's own keys: typing in the find box or renaming a row is typing.
  const target = event.target as HTMLElement;
  if (target.closest('input, textarea, [contenteditable="true"]')) return;
  const mod = event.metaKey || event.ctrlKey;
  const anchor = useStore.getState().filesPicked[panelId]?.anchor ?? null;
  if (mod && event.key.toLowerCase() === 'x') {
    event.preventDefault();
    void cutNow(panelId, copyTargets(panelId, anchor));
  } else if (mod && event.key.toLowerCase() === 'c') {
    event.preventDefault();
    void copyNow(panelId, copyTargets(panelId, anchor));
  } else if (mod && event.key.toLowerCase() === 'v') {
    event.preventDefault();
    void pasteNow(panelId, pasteDir(anchor, root));
  } else if (mod && event.key.toLowerCase() === 'a') {
    event.preventDefault();
    const rows = [...document.querySelectorAll<HTMLElement>(`[data-files-panel="${CSS.escape(panelId)}"] [data-files-path]`)];
    useStore.getState().setFilesPicked(panelId, rows.map((row) => row.dataset.filesPath as string));
  } else if (event.key === 'Escape') {
    useStore.getState().setFilesPicked(panelId, []);
  }
}

/**
 * A folder on the left, the file you are looking at on the right.
 *
 * This is a tab, not a sidebar — so it splits, moves between sections, fills the
 * window and goes into the dock like everything else, without one line of code
 * for any of it.
 */
export function FilesPanel({ panelId }: { panelId: string }) {
  // Narrowed here once: everything below this belongs to a files panel.
  const panel = useStore((s) => {
    const found = asFilePanel(s.panels[panelId]);
    return found?.kind === 'files' ? found : null;
  });
  const homedir = useStore((s) => s.homedir);
  const patchPanel = useStore((s) => s.patchPanel);
  const closeFile = useStore((s) => s.closeFile);
  const setActiveFile = useStore((s) => s.setActiveFile);
  const saveBuffer = useStore((s) => s.saveBuffer);
  /*
   * A selection belongs to the file it was made in.
   *
   * It lives out here while the editor below remounts on every tab switch, and
   * a fresh editor reports no selection — so switching files left "Ln 10–20
   * selected" and the Send button in place, and pressing it handed the session
   * `@the-new-file:10-20` with the old file's text and line numbers nobody had
   * looked at.
   */
  const [selection, setSelection] = useState<{ from: number; to: number; text: string; path: string } | null>(null);
  const [notice, setNotice] = useState<{ text: string; good: boolean } | null>(null);
  useEffect(() => listenFolderNotice(panelId, setNotice), [panelId]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // A build of this project ended while its window was not in front: said here, green or red, at once.
  const buildRoot = panel?.root ?? null;
  useEffect(() => {
    if (!buildRoot) return;
    return onBuildEnded((task) => {
      if (!belongsTo(task, buildRoot, panelId) || task.status === 'cancelled') return;
      if (asFilePanel(useStore.getState().panels[panelId])?.dockShown === BUILD_TAB) return;
      tell(panelId, buildWords(task), task.status === 'done');
    });
  }, [buildRoot, panelId]);

  // A definition in another file: this panel opens it when it is showing the folder that file is in.
  const panelRoot = panel?.root ?? null;
  useEffect(() => {
    if (!panelRoot) return;
    const stop = onNavigate((target, from) => {
      // Its own files; and a library's (the JDK's Integer, a jar's class), when the click was in a file this panel has open.
      const mine = target.path.startsWith(`${panelRoot}/`);
      const fromHere = from.startsWith(`${panelRoot}/`) || Boolean(asFilePanel(useStore.getState().panels[panelId])?.open.includes(from));
      if (!mine && !fromHere) return false;
      void useStore.getState().openFile(panelId, target.path);
      return true;
    });
    return () => {
      stop();
    };
  }, [panelId, panelRoot]);
  /*
   * The tree follows the editor, the way an IDE's "always select opened file"
   * does: a file brought forward, or clicked in, is opened to in the tree.
   */
  const follow = useStore((s) => s.settings.codeStyle.explorerFollow);
  const activeFile = panel?.active ?? null;
  useEffect(() => {
    if (!follow || !activeFile || activeFile === GIT_TAB || isDiffTab(activeFile)) return;
    void locateOpenFile(panelId, true);
  }, [follow, activeFile, panelId]);
  // Something changed under the folder: what the languages said about those files is stale.
  useEffect(() => {
    if (!panelRoot) return;
    const stop = window.api.git.onChanged(({ root: changed, kind, dirs }) => {
      if (kind !== 'tree' || !(changed.startsWith(panelRoot) || panelRoot.startsWith(changed))) return;
      // Only the folders that changed: forgetting the whole root sent every row on
      // screen back to the disk to be described again, after every save.
      if (Array.isArray(dirs)) for (const dir of dirs) forgetDescriptions(dir);
      else forgetDescriptions(changed);
    });
    return () => {
      stop();
    };
  }, [panelRoot]);

  // With the stripe, the terminal is a tab of the strip at the foot, beside Services and Find.
  const stripe = useCodeStripe(panelId);
  if (!panel) return null;
  // With the stripe, Git is a tab of the strip below, not of the editor.
  const active = stripe && panel.active === GIT_TAB ? (panel.open[panel.open.length - 1] ?? null) : panel.active;

  // Opened without a folder. Asking is better than guessing: the folders worth
  // offering are the ones sessions are actually working in.
  if (!panel.root) return <ChooseFolder panelId={panelId} />;

  return (
    <div className="files-panel">
      {/* IntelliJ's tool window stripe, this folder's own: left of its tree, when it is code. */}
      <CodeStripe panelId={panelId} />
      <div className="files-main">
      <div className="files-body">
      {/* The tree never moves, whatever is open on the right. */}
      {!panel.treeHidden && (
      <div
        className={`files-tree${panel.structureBelow && panel.sideView !== 'outline' ? ' has-structure' : ''}`}
        style={{ flexBasis: panel.treeWidth ?? 236 }}
        data-files-panel={panelId}
        tabIndex={-1}
        onKeyDown={(event) => treeKeys(event, panelId, panel.root!)}
      >
        <SideHeader panelId={panelId} />
        {/*
          Both views stay mounted, the way an editor's side bar keeps them: going
          to Search and back must not throw away the tree's scroll, and coming
          back to Search must find the last results still there.
        */}
        <div className="files-side-view" hidden={(panel.sideView ?? 'explorer') !== 'explorer'}>
          <RootSection panelId={panelId} root={panel.root} homedir={homedir} />
          <ExplorerViews panelId={panelId} />
          {!panel.rootCollapsed &&
            (panel.explorerView && panel.explorerView !== 'files' ? (
              <ContributedView key={`${panel.root}:${panel.explorerView}`} panelId={panelId} viewId={panel.explorerView} />
            ) : panel.find?.trim() ? (
              <NarrowedTree panelId={panelId} root={panel.root} query={panel.find} />
            ) : (
              <DropZone panelId={panelId} dir={panel.root} className="files-tree-scroll">
                <Dir panelId={panelId} path={panel.root} depth={0} />
              </DropZone>
            ))}
        </div>
        <div className="files-side-view" hidden={panel.sideView !== 'search'}>
          <SearchView panelId={panelId} root={panel.root} />
        </div>
        {panel.sideView === 'outline' && (
          <div className="files-side-view">
            <OutlineView panelId={panelId} />
          </div>
        )}
        {panel.sideView === 'commit' && (
          <div className="files-side-view is-commit">
            <CommitView panelId={panelId} />
          </div>
        )}
        {panel.structureBelow && panel.sideView !== 'outline' && (
          <div className="files-side-structure">
            <div className="files-side-structure-head">
              <span>Structure</span>
              <button className="icon-btn tiny" title="Hide Structure" onClick={() => patchPanel(panelId, { structureBelow: false })}>
                −
              </button>
            </div>
            <OutlineView panelId={panelId} />
          </div>
        )}
        {notice && (
          <div className={`git-notice is-floating${notice.good ? '' : ' is-bad'}`} onClick={() => setNotice(null)}>
            {notice.text}
          </div>
        )}
      </div>
      )}

      {!panel.treeHidden && <TreeResizer panelId={panelId} />}

      <div
        className="files-editor"
        onMouseDown={(event) => {
          // Clicked in: the tree shows where this file is, if it scrolled away or was folded.
          if (useStore.getState().settings.codeStyle.explorerFollow && (event.target as HTMLElement).closest('.cm-content')) {
            void locateOpenFile(panelId, true);
          }
        }}
      >
        {(panel.open.length > 0 || (panel.gitOpen && !stripe)) && (
          <div className="file-tabs">
            {panel.gitOpen && !stripe && <GitTab panelId={panelId} selected={active === GIT_TAB} />}
            {panel.open.map((path) => isDiffTab(path) ? (
              <DiffFileTab
                key={path}
                path={path.slice(DIFF_TAB.length)}
                selected={path === active}
                onSelect={() => setActiveFile(panelId, path)}
                onClose={() => closeFile(panelId, path)}
              />
            ) : (
              <FileTab
                key={path}
                path={path}
                selected={path === active}
                onSelect={() => setActiveFile(panelId, path)}
                onClose={() => closeFile(panelId, path)}
              />
            ))}
          </div>
        )}

        {active === GIT_TAB ? (
          <GitPanel panelId={panelId} />
        ) : isDiffTab(active) ? (
          <DiffTab key={active} panelId={panelId} path={(active ?? "").slice(DIFF_TAB.length)} />
        ) : active ? (
          <OpenFile
            key={active}
            panelId={panelId}
            path={active}
            root={panel.root}
            onSave={() => saveBuffer(active)}
            selection={selection?.path === active ? selection : null}
            onSelection={(from, to, text) =>
              // Typing moves the caret on every key; with nothing selected there is nothing to show, so the panel is left alone.
              setSelection((prev) =>
                !text ? null : prev && prev.path === active && prev.from === from && prev.to === to && prev.text === text ? prev : { from, to, text, path: active },
              )
            }
          />
        ) : (
          <div className="files-empty">
            <p>Pick a file on the left.</p>
            <p className="form-hint">⌘S and Ctrl+S both save.</p>
          </div>
        )}

        {panel.terminalId && !stripe && (
          <>
            <TerminalResizer panelId={panelId} />
            <div className="files-terminal" style={{ height: panel.terminalHeight ?? 220 }}>
              {/*
                A strip of its own, so the terminal can be shut from where it is
                rather than from the button that opened it — the same reason every
                panel that can be closed carries its own cross.
              */}
              <header className="files-terminal-head">
                <TerminalName sessionId={panel.terminalId} />
                <CopyOutput sessionId={panel.terminalId} />
                <button
                  className="tab-close"
                  title="Close the terminal"
                  aria-label="Close the terminal"
                  onClick={() => useStore.getState().togglePanelTerminal(panelId)}
                >
                  ×
                </button>
              </header>
              <TerminalSlot key={panel.terminalId} sessionId={panel.terminalId} />
            </div>
          </>
        )}
      </div>
      </div>
      {/* The project's sessions, when they dock along the foot. */}
      <ProjectSessionSide panelId={panelId} place="bottom" />
      {/* Its tool windows, docked at its foot: Services, Find, Debug. */}
      <ToolDock panelId={panelId} />
      </div>
      {/* The project's sessions at the right, and the stripe with one button for each. */}
      <ProjectSessionSide panelId={panelId} place="right" />
      <RightStripe panelId={panelId} />
    </div>
  );
}

/**
 * What the terminal is called: where it actually is.
 *
 * Named after the shell's own directory rather than the tree's root, and the two
 * come apart in both directions — re-rooting the tree does not move a running
 * shell, and typing `cd` in the shell does not move the tree. Whichever way they
 * drift, the strip has to say where the prompt you are looking at is standing.
 */
export function TerminalName({ sessionId }: { sessionId: string }) {
  const cwd = useStore((s) => s.sessions[sessionId]?.cwd ?? '');
  const homedir = useStore((s) => s.homedir);
  const here = cwd.split('/').filter(Boolean).pop() ?? cwd;
  const full = cwd.startsWith(homedir) ? `~${cwd.slice(homedir.length)}` : cwd;

  return (
    <span className="files-terminal-name" title={full}>
      Terminal — {cwd === homedir ? '~' : here}
    </span>
  );
}

/**
 * Take everything the terminal has said.
 *
 * A selection is the answer when you want part of it; this is the answer when
 * you want the lot — the output of the build you just ran, to paste somewhere
 * that is not this app. It says what it took, because a copy button that gives
 * no sign of having worked is a button people press twice.
 */
export function CopyOutput({ sessionId }: { sessionId: string }) {
  const [took, setTook] = useState<number | null>(null);

  return (
    <button
      className="files-terminal-copy"
      title="Copy everything in this terminal"
      onClick={() => {
        const text = readAll(sessionId);
        if (!text) {
          setTook(0);
          window.setTimeout(() => setTook(null), 1600);
          return;
        }
        navigator.clipboard.writeText(text);
        setTook(text.split('\n').length);
        window.setTimeout(() => setTook(null), 1600);
      }}
    >
      {took === null ? 'Copy output' : took === 0 ? 'Nothing yet' : `Copied ${took} lines`}
    </button>
  );
}

/**
 * The divider between the editor and the terminal below it.
 *
 * Dragged upward makes the terminal taller, which is the direction that reads as
 * "give me more terminal" — and the numbers are clamped so neither half can be
 * dragged out of existence, since a zero-height editor looks exactly like a bug.
 */
function TerminalResizer({ panelId }: { panelId: string }) {
  const setHeight = useStore((s) => s.setPanelTerminalHeight);

  return (
    <div
      className="files-terminal-resizer"
      role="separator"
      aria-orientation="horizontal"
      onPointerDown={(event) => {
        event.preventDefault();
        const panel = asFilePanel(useStore.getState().panels[panelId]);
        const startY = event.clientY;
        const startHeight = panel?.terminalHeight ?? 220;
        const editor = event.currentTarget.parentElement;
        const room = editor ? editor.getBoundingClientRect().height : 600;

        const move = (moveEvent: PointerEvent) => {
          const wanted = startHeight + (startY - moveEvent.clientY);
          setHeight(panelId, Math.max(80, Math.min(room - 120, wanted)));
        };
        const done = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', done);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', done);
      }}
    />
  );
}

/** Opens and shuts the terminal, and says which it will do. */
function TerminalButton({ panelId }: { panelId: string }) {
  const open = useStore((s) => Boolean(asFilePanel(s.panels[panelId])?.terminalId));
  const toggle = useStore((s) => s.togglePanelTerminal);

  return (
    <button
      className={`files-tool${open ? ' is-on' : ''}`}
      title={open ? 'Close the terminal' : 'Open a terminal in this folder'}
      aria-label="Terminal"
      onClick={() => toggle(panelId)}
    >
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.6 4.4 5.4 7l-2.8 2.6M7.4 9.8h4" />
      </svg>
    </button>
  );
}

/**
 * A document as it is meant to be read.
 *
 * In a frame with no origin, and by default with no scripts. A working tree is
 * full of files nobody wrote to be opened here, so the preview renders and does
 * not execute — the cost is stated on screen rather than left to be discovered.
 *
 * But a page whose arrows do nothing is not a preview of that page. So scripts
 * can be turned on for one file from its own footer, or for good in Appearance.
 * The frame never gets an origin either way: `allow-scripts` without
 * `allow-same-origin` leaves the page in an origin of its own, unable to read
 * the disk, this app, or anything this app holds. What it buys is behaviour;
 * what it costs is that the page can talk to the network, which is a thing
 * worth being asked about rather than assumed.
 */
function Preview({ path, text, kind }: { path: string; text: string; kind: NonNullable<PreviewKind> }) {
  const dark = useStore((s) => isDarkAppearance(s.settings.theme));
  // The theme and the accent, so a preview is repainted when either changes.
  const look = useStore((s) => `${activeTheme(s.settings).id} ${s.settings.accent ?? ''}`);
  const settings = useStore((s) => s.settings);
  const always = useStore((s) => s.settings.previewScripts);
  // Just this one, just this time: forgotten when the file changes or the tab closes.
  const [justThisOne, setJustThisOne] = useState(false);
  useEffect(() => setJustThisOne(false), [path]);
  const scripts = always || justThisOne;
  // The rule that matched, so an extension's own renderer can be found. Only its
  // source matters here, and a string is a stable thing to select.
  const source = useStore(
    (s) => s.extensions.previews.find((rule) => rule.kind === kind)?.source ?? null,
  );
  const [fromExtension, setFromExtension] = useState<{ html: string } | { error: string } | null>(null);

  /**
   * An extension's renderer is asked in a worker, so the answer arrives later.
   * What is on screen while it does is deliberately the last good answer rather
   * than a blank: retyping in a file should not make the preview flicker.
   */
  useEffect(() => {
    if (!source) {
      setFromExtension(null);
      return;
    }
    let alive = true;
    renderWithExtension(kind, source, { path, text, dark, ink: previewInkFor(settings) })
      .then((html) => alive && setFromExtension({ html }))
      .catch((error: Error) => alive && setFromExtension({ error: error.message }));
    return () => {
      alive = false;
    };
  }, [kind, source, path, text, dark, look]);

  const built = useMemo(
    () => {
      if (source) return '';
      // Painted with this render's theme, not the one the document still shows.
      setPreviewInk(previewInkFor(settings));
      return previewDocument(path, text, dark, 3, kind);
    },
    [source, path, text, dark, kind, look],
  );

  const failed = fromExtension && 'error' in fromExtension ? fromExtension.error : null;
  const doc = source ? (fromExtension && 'html' in fromExtension ? fromExtension.html : '') : built;

  return (
    <div className="file-preview">
      {source && !fromExtension && <p className="file-preview-note">Asking the extension…</p>}
      {failed && (
        <p className="file-preview-note is-warn">
          The extension could not render this: {failed}
        </p>
      )}
      <iframe
        // Remounted when scripts are turned on, or the page that was already
        // drawn keeps the frame it was drawn in and nothing starts running.
        key={scripts ? 'live' : 'inert'}
        className="file-preview-frame"
        title={`Preview of ${path.split('/').pop()}`}
        /*
         * `allow-same-origin` is never here, whatever else is: without it the
         * page sits in an origin of its own and cannot read this app, its
         * storage or the disk. Adding scripts to that lets the page behave;
         * it does not let it reach anything.
         */
        sandbox={scripts ? 'allow-scripts' : ''}
        srcDoc={doc}
      />
      {kind === 'html' && (
        <p className="file-preview-note">
          {scripts ? (
            <>
              Running this page&rsquo;s own scripts{always ? '' : ' — just this once'}. It still cannot
              read files from beside it, so images and stylesheets it loads from disk are missing.
              {!always && (
                <button className="link-btn" onClick={() => setJustThisOne(false)}>
                  Stop running them
                </button>
              )}
            </>
          ) : (
            <>
              Rendered without scripts, so its own buttons, arrows and slides do nothing. It cannot
              read files from beside it either — images and stylesheets it loads from disk will be
              missing.
              <button className="link-btn" onClick={() => setJustThisOne(true)}>
                Run this page&rsquo;s scripts
              </button>
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** What a Files tab shows before a folder has been picked. */
function ChooseFolder({ panelId }: { panelId: string }) {
  const homedir = useStore((s) => s.homedir);
  const setPanelRoot = useStore((s) => s.setPanelRoot);
  const folders = useStore(
    useShallow((s) => {
      const seen = new Map<string, string[]>();
      for (const session of Object.values(s.sessions)) {
        if (!session.cwd) continue;
        const names = seen.get(session.cwd) ?? [];
        names.push(session.customTitle ?? session.title);
        seen.set(session.cwd, names);
      }
      return [...seen.entries()].map(([cwd, names]) => `${cwd}\u0000${names.join(', ')}`);
    }),
  );
  // Where sessions worked lately, from history: the folders worth a click.
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => {
    void window.api.history.recentFolders(12).then(setRecent, () => setRecent([]));
  }, []);
  // Projects opened before (Open as Project), IntelliJ's Open Recent.
  const [projects, setProjects] = useState<import('../global').RecentProject[]>([]);
  useEffect(() => {
    void window.api.project.recents().then((answer) => setProjects(answer.recents), () => setProjects([]));
  }, []);

  const short = (path: string) => (path.startsWith(homedir) ? `~${path.slice(homedir.length)}` : path);
  const working = folders.map((entry) => entry.split('\u0000') as [string, string]);
  const earlier = recent.filter((dir) => !working.some(([cwd]) => cwd === dir)).slice(0, 8);
  const openFolder = async () => {
    const picked = await window.api.system.pickDirectory(homedir);
    if (picked) setPanelRoot(panelId, picked);
  };
  // What Open Project has to say: a file picked that is no build file, or a folder without one.
  const [projectNote, setProjectNote] = useState<string | null>(null);

  return (
    <div className="files-panel">
      <div className="files-tree files-no-folder" style={{ flexBasis: 280 }}>
        <div className="files-side-head">
          <div className="files-side-views">
            <span className="files-side-title">Explorer</span>
          </div>
        </div>
        <div className="files-root-section">
          <svg className="files-chevron is-open" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M4.5 2.5L8 6l-3.5 3.5" />
          </svg>
          <span className="files-root-section-name">No Folder Opened</span>
        </div>
        <div className="files-no-folder-body">
          <p>You have not yet opened a folder.</p>
          <div className="files-open-row">
            <button className="primary-btn files-open-folder" onClick={() => void openFolder()}>
              Open Folder
            </button>
            <button className="ghost-btn files-open-folder" title="A pom.xml or build.gradle, or the folder that holds one, opened as a project: its modules imported" onClick={() => void pickAndOpenProject(panelId, homedir).then(setProjectNote)}>
              Open Project
            </button>
          </div>
          {projectNote && <p className="form-hint">{projectNote}</p>}
          {projects.length > 0 && (
            <>
              <p className="files-no-folder-label">Recent Projects</p>
              <div className="files-choose-list">
                {projects.map((one) => (
                  <div key={one.file} className="recent-project">
                    <button className="menu-item" title={one.file} onClick={() => void openProjectInPanel(panelId, one.file)}>
                      <span className="recent-project-name">
                        <span className="recent-project-badge">{one.name.slice(0, 2).toUpperCase()}</span>
                        {one.name}
                      </span>
                      <kbd>{short(one.file.slice(0, one.file.lastIndexOf('/')))}</kbd>
                    </button>
                    <button
                      className="recent-project-x"
                      title="Remove from Recent Projects"
                      onClick={() => void window.api.project.forget(one.file).then((answer) => setProjects(answer.recents))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
          {working.length > 0 && (
            <>
              <p className="files-no-folder-label">Where your sessions are working</p>
              <div className="files-choose-list">
                {working.map(([cwd, who]) => (
                  <button key={cwd} className="menu-item" title={cwd} onClick={() => setPanelRoot(panelId, cwd)}>
                    <span>{cwd.split('/').filter(Boolean).pop()}</span>
                    <kbd>{who}</kbd>
                  </button>
                ))}
              </div>
            </>
          )}
          {earlier.length > 0 && (
            <>
              <p className="files-no-folder-label">Recent</p>
              <div className="files-choose-list">
                {earlier.map((dir) => (
                  <button key={dir} className="menu-item" title={dir} onClick={() => setPanelRoot(panelId, dir)}>
                    <span>{dir.split('/').filter(Boolean).pop() ?? dir}</span>
                    <kbd>{short(dir.slice(0, dir.lastIndexOf('/')) || '/')}</kbd>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
      <div className="files-editor">
        <div className="files-empty">
          <p>Open a folder to see its files.</p>
          <p className="form-hint">Its contents show on the left, as a tree you can fold.</p>
        </div>
      </div>
    </div>
  );
}

/** The top of the side column: which view it shows, and the folder's tools. */
function SideHeader({ panelId }: { panelId: string }) {
  const stripe = useCodeStripe(panelId);
  const view = useStore((s) => asFilePanel(s.panels[panelId])?.sideView ?? 'explorer');
  const patch = useStore((s) => s.patchPanel);

  // ⇧⌘F, the way every editor has it: to Search, with the box ready to type in.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key.toLowerCase() !== 'f') return;
      const { layout, activeLeafId } = useStore.getState();
      const leaf = leafOfTab(layout, panelId);
      if (!leaf || leaf.id !== activeLeafId || leaf.active !== panelId) return;
      event.preventDefault();
      patch(panelId, { sideView: 'search' });
      requestAnimationFrame(() => {
        const box = document.querySelector<HTMLInputElement>(`[data-search-panel="${CSS.escape(panelId)}"]`);
        box?.focus();
        box?.select();
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panelId, patch]);

  return (
    <div className={`files-side-head${stripe ? ' has-stripe' : ''}`}>
      <div className="files-side-views" role="tablist" aria-label="Side view">
        {!stripe && (
        <button
          role="tab"
          aria-selected={view === 'explorer'}
          className={`files-side-view-btn${view === 'explorer' ? ' is-on' : ''}`}
          title="Explorer"
          onClick={() => patch(panelId, { sideView: 'explorer' })}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
            <path d="M4.5 1.75h4.75L12.5 5v6.25a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-8.5a1 1 0 0 1 1-1z" />
            <path d="M9.25 1.75V5h3.25" />
            <path d="M1.75 4.5v9a1 1 0 0 0 1 1h7" />
          </svg>
        </button>
        )}
        <button
          role="tab"
          aria-selected={view === 'search'}
          className={`files-side-view-btn${view === 'search' ? ' is-on' : ''}`}
          title="Search in files (⇧⌘F)"
          onClick={() => patch(panelId, { sideView: 'search' })}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.4 10.4L14 14" />
          </svg>
        </button>
        {!stripe && (
        <button
          role="tab"
          aria-selected={view === 'outline'}
          className={`files-side-view-btn${view === 'outline' ? ' is-on' : ''}`}
          title="Structure of the open file"
          onClick={() => patch(panelId, { sideView: 'outline' })}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
            <path d="M2.5 3.5h3M5 8h4M5 12.5h4M2.5 3.5v9h2.5M2.5 8H5" />
            <circle cx="11.5" cy="8" r="1.4" />
            <circle cx="11.5" cy="12.5" r="1.4" />
          </svg>
        </button>
        )}
        {!stripe && (
        <button
          role="tab"
          aria-selected={view === 'commit'}
          className={`files-side-view-btn${view === 'commit' ? ' is-on' : ''}`}
          title="Commit: the changes, and the message"
          onClick={() => patch(panelId, { sideView: 'commit' })}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <circle cx="8" cy="8" r="2.6" />
            <path d="M1.5 8h3.9M10.6 8h3.9" />
          </svg>
        </button>
        )}
        {/* The tab icons say where you are; a word beside them only got cut in half. */}
        <span className={`files-side-title${stripe ? '' : ' is-compact'}`}>{view === 'search' ? 'Search' : view === 'outline' ? 'Structure' : view === 'commit' ? 'Commit' : 'Explorer'}</span>
      </div>
      <div className="files-head-tools">
        <CodeAssistanceButton panelId={panelId} />
        {/* With the stripe, Services, Git and Terminal are there, at its foot. */}
        {!stripe && <ServicesButton panelId={panelId} />}
        {!stripe && <GitButton panelId={panelId} />}
        {!stripe && <TerminalButton panelId={panelId} />}
        <ExtensionButtons panelId={panelId} />
      </div>
    </div>
  );
}

/**
 * Read the folder from the disk again.
 *
 * A listing is read when a folder is opened and kept; a file made by something
 * else — a script, another session, a download — is not in it until it is read
 * again. This reads the root and every folder that is open, so what is on screen
 * is what is on the disk, and nothing is collapsed or moved by doing it.
 */
function RefreshButton({
  panelId,
  root,
  className = 'files-tool',
  size = 12,
}: {
  panelId: string;
  root: string;
  className?: string;
  size?: number;
}) {
  const loadDir = useStore((s) => s.loadDir);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    const open = asFilePanel(useStore.getState().panels[panelId])?.expanded ?? [];
    try {
      await Promise.all([root, ...open].map((dir) => loadDir(dir)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <button className={className} aria-label="Refresh from disk" title="Refresh from disk" disabled={busy} onClick={() => void refresh()}>
      <svg className={busy ? 'files-refresh is-spinning' : 'files-refresh'} width={size} height={size} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M11.6 7a4.6 4.6 0 1 1-1.5-3.4" />
        <path d="M11.8 1.8v2.6H9.2" />
      </svg>
    </button>
  );
}

/**
 * The folder itself, as the explorer's one section: a heading that folds the
 * whole tree away, the folder's name in capitals the way an editor writes it,
 * and — on hover — up a level, another folder, fold every subfolder.
 */
function RootSection({ panelId, root, homedir }: { panelId: string; root: string; homedir: string }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const collapsed = useStore((s) => Boolean(asFilePanel(s.panels[panelId])?.rootCollapsed));
  const sessionIds = useStore(useShallow((state) => Object.keys(state.sessions)));
  const setPanelRoot = useStore((s) => s.setPanelRoot);
  const patch = useStore((s) => s.patchPanel);
  const short = root.startsWith(homedir) ? `~${root.slice(homedir.length)}` : root;
  const name = root.split('/').filter(Boolean).pop() ?? root;
  const kind = useProjectMarker(root);
  const parent = (() => {
    const cut = root.replace(/\/+$/, '').lastIndexOf('/');
    if (cut <= 0) return root === '/' ? null : '/';
    return root.slice(0, cut);
  })();

  return (
    <>
      <div className="files-explorer-find">
        <FindBox panelId={panelId} root={root} />
      </div>
      <div
        className={`files-root-section${collapsed ? ' is-collapsed' : ''}`}
        title={kind ? `${short}\n${kind.label} project` : short}
        role="button"
        aria-expanded={!collapsed}
        tabIndex={0}
        onClick={() => patch(panelId, { rootCollapsed: !collapsed })}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            patch(panelId, { rootCollapsed: !collapsed });
          }
        }}
      >
        <svg className={`files-chevron${collapsed ? '' : ' is-open'}`} width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M4.5 2.5L8 6l-3.5 3.5" />
        </svg>
        {kind?.icon && <CodeIcon spec={kind.icon} size={13} />}
        <span className="files-root-section-name">{name}</span>
        {kind && <span className="files-root-kind" title={`${kind.label} project`}>{kind.label}</span>}
        <span className="files-root-section-actions" onClick={(event) => event.stopPropagation()}>
          <button
            className="files-root-action"
            disabled={!parent}
            title={parent ? `Up to ${parent.split('/').filter(Boolean).pop() ?? '/'}` : 'Already at the top'}
            aria-label="Up to the parent folder"
            onClick={() => parent && setPanelRoot(panelId, parent)}
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M7 11.2V3.2M3.4 6.6L7 3l3.6 3.6" />
            </svg>
          </button>
          <NewButton panelId={panelId} root={root} />
          <button
            className="files-root-action"
            title="Select the open file"
            aria-label="Select the open file in the tree"
            onClick={() => void locateOpenFile(panelId)}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <circle cx="8" cy="8" r="5" />
              <circle cx="8" cy="8" r="1.4" fill="currentColor" />
              <path d="M8 1v2.2M8 12.8V15M1 8h2.2M12.8 8H15" />
            </svg>
          </button>
          <button
            className="files-root-action"
            title="Expand all"
            aria-label="Expand every folder"
            onClick={() => void expandEverything(panelId)}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 6l3-3 3 3M5 10l3 3 3-3" />
            </svg>
          </button>
          <button
            className="files-root-action"
            title="Collapse folders"
            aria-label="Collapse every folder"
            onClick={() => {
              patch(panelId, { expanded: [] });
              explorerCommand(panelId, 'collapseAll');
            }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
              <path d="M5.5 8h5" />
            </svg>
          </button>
          <RefreshButton panelId={panelId} root={root} className="files-root-action" size={13} />
          <button
            ref={buttonRef}
            className="files-root-action"
            title="Open another folder"
            aria-label="Open another folder"
            onClick={() => setOpen((o) => !o)}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
              <circle cx="3.5" cy="8" r="1.2" />
              <circle cx="8" cy="8" r="1.2" />
              <circle cx="12.5" cy="8" r="1.2" />
            </svg>
          </button>
        </span>
      </div>
      {open && (
        <Popover anchorEl={buttonRef.current} onClose={() => setOpen(false)}>
          <div className="popover-header"><span>Open the folder of</span></div>
          {sessionIds.map((id) => {
            const session = useStore.getState().sessions[id];
            if (!session?.cwd) return null;
            const { cwd } = session;
            return (
              <button
                key={id}
                className="menu-item"
                onClick={() => {
                  setOpen(false);
                  setPanelRoot(panelId, cwd);
                }}
              >
                <span>{session.customTitle ?? session.title}</span>
                <kbd title={cwd}>{cwd.split('/').filter(Boolean).pop()}</kbd>
              </button>
            );
          })}
          <div className="menu-separator" />
          <button
            className="menu-item"
            onClick={async () => {
              setOpen(false);
              const picked = await window.api.system.pickDirectory(root);
              if (picked) setPanelRoot(panelId, picked);
            }}
          >
            <span>Open Folder…</span>
            <kbd>choose it</kbd>
          </button>
        </Popover>
      )}
    </>
  );
}

/** What a search was, and what it found — kept per panel while the app runs. */
interface SearchState {
  query: string;
  replacement: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string;
  exclude: string;
  showReplace: boolean;
  showDetails: boolean;
}
const searches = new Map<string, SearchState>();
/** Asked of a panel's Search view from outside it: Find Usages. */
const searchRequests = new Map<string, (query: string, extra?: Partial<SearchState>) => void>();
function findInFolder(panelId: string, query: string, extra?: Partial<SearchState>) {
  useStore.getState().patchPanel(panelId, { sideView: 'search' });
  // The view may not be mounted yet the first time it is opened.
  if (searchRequests.has(panelId)) searchRequests.get(panelId)!(query, extra);
  else window.setTimeout(() => searchRequests.get(panelId)?.(query, extra), 60);
}
const EMPTY_SEARCH: SearchState = {
  query: '',
  replacement: '',
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  include: '',
  exclude: '',
  showReplace: false,
  showDetails: false,
};

/**
 * Search inside every file of the folder, the way an editor's Search view does:
 * match case, whole word, regular expression; files to include and exclude;
 * results grouped by file, each line clickable; and Replace, for one file or all.
 */
function SearchView({ panelId, root }: { panelId: string; root: string }) {
  const openFile = useStore((s) => s.openFile);
  const iconStyle = useStore((s) => s.settings.fileIcons);
  const [state, setState] = useState<SearchState>(() => searches.get(panelId) ?? EMPTY_SEARCH);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const [note, setNote] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [seq, setSeq] = useState(0);

  const update = (patch: Partial<SearchState>) =>
    setState((was) => {
      const next = { ...was, ...patch };
      searches.set(panelId, next);
      return next;
    });
  // Find Usages from the editor: the name, as a whole word and matching case, across the folder.
  useEffect(() => {
    searchRequests.set(panelId, (query, extra) => update(extra ? { query, include: '', ...extra } : { query, wholeWord: true, caseSensitive: true, regex: false }));
    return () => {
      searchRequests.delete(panelId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId]);

  const options = {
    query: state.query,
    caseSensitive: state.caseSensitive,
    wholeWord: state.wholeWord,
    regex: state.regex,
    include: state.include,
    // Folders marked Excluded in Project Structure are never searched, as in IntelliJ.
    exclude: [state.exclude, ...excludedGlobs(root)].filter(Boolean).join(', '),
  };

  useEffect(() => {
    if (!state.query) {
      setResult(null);
      setBusy(false);
      return;
    }
    let alive = true;
    setBusy(true);
    const timer = window.setTimeout(() => {
      window.api.files.search(root, options).then(
        (answer) => {
          if (!alive) return;
          setResult(answer);
          setBusy(false);
        },
        (error) => {
          if (!alive) return;
          setResult({ ok: false, error: String(error?.message ?? error) });
          setBusy(false);
        },
      );
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, state.query, state.caseSensitive, state.wholeWord, state.regex, state.include, state.exclude, seq]);

  const files = result?.ok ? (result.files ?? []) : [];
  const total = result?.matches ?? 0;

  const go = async (file: string, line: number, from: number, to: number) => {
    await openFile(panelId, file);
    revealLine(file, line, from + 1, to + 1);
  };

  const replace = async (targets: string[]) => {
    const answer = await window.api.files.replace(root, targets, { ...options, replacement: state.replacement });
    setArmed(null);
    if (!answer.ok) setNote(answer.error ?? 'It could not replace.');
    else {
      const failed = answer.failed?.length ?? 0;
      setNote(
        `Replaced ${answer.replaced ?? 0} in ${answer.changed?.length ?? 0} file${answer.changed?.length === 1 ? '' : 's'}` +
          (failed ? `; ${failed} could not be written.` : '.'),
      );
    }
    setSeq((n) => n + 1);
  };

  const toggle = (key: 'caseSensitive' | 'wholeWord' | 'regex', label: string, glyph: React.ReactNode) => (
    <button
      className={`search-toggle${state[key] ? ' is-on' : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={state[key]}
      onClick={() => update({ [key]: !state[key] } as Partial<SearchState>)}
    >
      {glyph}
    </button>
  );

  return (
    <div className="search-view">
      <div className="search-form">
        <button
          className={`search-replace-toggle${state.showReplace ? ' is-open' : ''}`}
          title={state.showReplace ? 'Hide Replace' : 'Show Replace'}
          aria-label="Toggle Replace"
          aria-expanded={state.showReplace}
          onClick={() => update({ showReplace: !state.showReplace })}
        >
          <svg className={`files-chevron${state.showReplace ? ' is-open' : ''}`} width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M4.5 2.5L8 6l-3.5 3.5" />
          </svg>
        </button>
        <div className="search-fields">
          <div className="search-box">
            <input
              data-search-panel={panelId}
              placeholder="Search"
              aria-label="Search in files"
              value={state.query}
              spellCheck={false}
              onChange={(event) => update({ query: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter') setSeq((n) => n + 1);
                if (event.key === 'Escape') update({ query: '' });
              }}
            />
            {toggle('caseSensitive', 'Match Case', <span className="search-glyph">Aa</span>)}
            {toggle('wholeWord', 'Match Whole Word', <span className="search-glyph is-underlined">ab</span>)}
            {toggle('regex', 'Use Regular Expression', <span className="search-glyph">.*</span>)}
          </div>
          {state.showReplace && (
            <div className="search-box">
              <input
                placeholder="Replace"
                aria-label="Replace with"
                value={state.replacement}
                spellCheck={false}
                onChange={(event) => update({ replacement: event.target.value })}
              />
              <button
                className={`search-toggle${armed === '*' ? ' is-armed' : ''}`}
                title={armed === '*' ? `Click again to replace in all ${files.length} files` : 'Replace All'}
                aria-label="Replace All"
                disabled={!files.length}
                onClick={() => (armed === '*' ? void replace(files.map((file) => file.path)) : setArmed('*'))}
                onBlur={() => setArmed((was) => (was === '*' ? null : was))}
              >
                <span className="search-glyph">{armed === '*' ? 'Sure?' : 'All'}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="search-details-row">
        <button
          className="search-details-toggle"
          title={state.showDetails ? 'Hide files to include and exclude' : 'Files to include and exclude'}
          aria-expanded={state.showDetails}
          onClick={() => update({ showDetails: !state.showDetails })}
        >
          ···
        </button>
      </div>
      {state.showDetails && (
        <div className="search-details">
          <label>
            <span>files to include</span>
            <input
              placeholder="e.g. src/**, *.ts"
              value={state.include}
              spellCheck={false}
              onChange={(event) => update({ include: event.target.value })}
            />
          </label>
          <label>
            <span>files to exclude</span>
            <input
              placeholder="e.g. *.test.ts, docs"
              value={state.exclude}
              spellCheck={false}
              onChange={(event) => update({ exclude: event.target.value })}
            />
          </label>
        </div>
      )}

      <div className={`search-summary${busy ? ' is-busy' : ''}`}>
        {result && !result.ok ? (
          <span className="is-bad">{result.error}</span>
        ) : result && state.query ? (
          total ? (
            <>
              {total} result{total === 1 ? '' : 's'} in {files.length} file{files.length === 1 ? '' : 's'}
              {result.cut ? ' — stopped early, narrow it down' : ''}
            </>
          ) : busy ? (
            'Searching…'
          ) : (
            'No results found.'
          )
        ) : busy ? (
          'Searching…'
        ) : null}
        {files.length > 0 && (
          <button
            className="link-btn"
            onClick={() => setFolded(folded.size ? new Set() : new Set(files.map((file) => file.path)))}
          >
            {folded.size ? 'Expand all' : 'Collapse all'}
          </button>
        )}
      </div>
      {note && (
        <p className="search-note">
          {note}{' '}
          <button className="link-btn" onClick={() => setNote(null)}>
            Dismiss
          </button>
        </p>
      )}

      <div className="search-results">
        {files.map((file) => {
          const isFolded = folded.has(file.path);
          const name = file.relative.split('/').pop() ?? file.relative;
          const dir = file.relative.includes('/') ? file.relative.slice(0, file.relative.lastIndexOf('/')) : '';
          return (
            <div className="search-file" key={file.path}>
              <div
                className="search-file-head"
                title={file.relative}
                onClick={() =>
                  setFolded((was) => {
                    const next = new Set(was);
                    if (next.has(file.path)) next.delete(file.path);
                    else next.add(file.path);
                    return next;
                  })
                }
              >
                <svg className={`files-chevron${isFolded ? '' : ' is-open'}`} width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path d="M4.5 2.5L8 6l-3.5 3.5" />
                </svg>
                <FileIcon name={name} isDirectory={false} style={iconStyle} />
                <span className="search-file-name">{name}</span>
                <span className="search-file-dir">{dir}</span>
                {state.showReplace && (
                  <button
                    className={`search-file-replace${armed === file.path ? ' is-armed' : ''}`}
                    title={armed === file.path ? 'Click again to replace in this file' : 'Replace in this file'}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (armed === file.path) void replace([file.path]);
                      else setArmed(file.path);
                    }}
                    onBlur={() => setArmed((was) => (was === file.path ? null : was))}
                  >
                    {armed === file.path ? 'Sure?' : 'Replace'}
                  </button>
                )}
                <span className="search-file-count">{file.count}</span>
              </div>
              {!isFolded &&
                file.matches.map((match) => (
                  <button
                    key={match.line}
                    className="search-match"
                    title={`Line ${match.line}`}
                    onClick={() => {
                      const first = match.ranges[0];
                      const offset = match.column - 1 - (first?.[0] ?? 0);
                      void go(file.path, match.line, (first?.[0] ?? 0) + offset, (first?.[1] ?? 0) + offset);
                    }}
                  >
                    <span className="search-match-text">{highlight(match.text, match.ranges, state.showReplace ? state.replacement : null)}</span>
                  </button>
                ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A result line with what matched marked — and, while replacing, what it would become. */
function highlight(text: string, ranges: [number, number][], replacement: string | null) {
  const out: React.ReactNode[] = [];
  let at = 0;
  // Leading indentation says nothing in a list of results.
  const lead = text.length - text.trimStart().length;
  ranges.forEach(([from, to], index) => {
    if (from < at) return;
    out.push(text.slice(Math.max(at, index === 0 ? Math.min(lead, from) : at), from));
    if (replacement !== null) {
      out.push(<del key={`d${index}`}>{text.slice(from, to)}</del>);
      out.push(<ins key={`i${index}`}>{replacement}</ins>);
    } else out.push(<mark key={`m${index}`}>{text.slice(from, to)}</mark>);
    at = to;
  });
  out.push(text.slice(Math.max(at, ranges.length ? at : lead)));
  return out;
}

/**
 * What a folder or a file in the tree can be asked to do.
 *
 * The two that matter are the two ways of taking a folder somewhere: a section
 * of its own beside this one, or a window of its own. A subfolder is very often
 * a project in its own right — a submodule, a sibling checkout — and until now
 * the only way to open one was to go back to the chooser and find it again.
 */
function EntryMenu({
  panelId,
  entry,
  at,
  onClose,
  onRename,
  onTrash,
}: {
  panelId: string;
  entry: DirEntry;
  at: { x: number; y: number };
  onClose(): void;
  onRename(): void;
  onTrash(): void;
}) {
  const openFilePanel = useStore((s) => s.openFilePanel);
  const openFile = useStore((s) => s.openFile);
  const setPanelRoot = useStore((s) => s.setPanelRoot);
  const createEntry = useStore((s) => s.createEntry);
  const duplicateEntry = useStore((s) => s.duplicateEntry);
  const moveEntry = useStore((s) => s.moveEntry);
  const layout = useStore((s) => s.layout);
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const iconStyle = useStore((s) => s.settings.fileIcons);
  const folderMark = useFolderMark(root ?? '', entry.path);
  const dirty = useStore((s) => {
    const b = s.buffers[entry.path] as { text?: string; savedText?: string } | undefined;
    return Boolean(b && b.text !== b.savedText);
  });

  const act = (fn: () => unknown) => () => {
    onClose();
    void fn();
  };
  /** Run, then tell the person what happened when there is something to say. */
  const say = (fn: () => Promise<string | null> | string | null, good = true) =>
    act(async () => {
      const text = await fn();
      if (text) tell(panelId, text, good);
    });
  /*
   * What Copy takes: everything picked when this row is one of them, which is
   * what right-clicking a selection means everywhere; otherwise this row alone.
   */
  // A fixed empty list, never a new one: a selector that returns a fresh array on
  // every read never settles, and React gives up on the whole window.
  const pickedHere = useStore((s) => s.filesPicked[panelId]?.paths ?? NOTHING_PICKED);
  const copying = pickedHere.includes(entry.path) ? pickedHere : [entry.path];
  // Asked when the menu opens, so it can say how many — from here or from Finder.
  const [pasteCount, setPasteCount] = useState(0);
  useEffect(() => {
    let alive = true;
    void window.api.files.clipboard().then((answer) => alive && setPasteCount(answer.paths.length));
    return () => {
      alive = false;
    };
  }, []);
  const leafId = leafOfTab(layout, panelId)?.id;
  // A new thing goes into this folder, or beside this file.
  const into = entry.isDirectory ? entry.path : parentOf(entry.path);
  const make = (kind: 'file' | 'folder') =>
    act(async () => {
      const name = await freeName(into, kind === 'file' ? 'untitled.txt' : 'untitled folder');
      // Under a placeholder name, and straight into renaming it: the wish is
      // left before the row exists, because the row looks for it as it appears.
      pendingRenames.add(`${into}/${name}`);
      const problem = await createEntry(panelId, into, name, kind);
      if (problem) {
        pendingRenames.delete(`${into}/${name}`);
        tell(panelId, problem);
      }
    });

  // What installed extensions add here: New › Java Class, Run 'App', Build Module…
  const workbench = useStore((s) => s.extensions.workbench);
  const contributed = contributedMenu(workbench, entry);
  const newItems = contributed.filter((item) => item.group === 'New');
  const runItems = contributed.filter((item) => item.group === 'Run');
  const referenceItem = contributed.find((item) => item.command === 'qualifiedName');
  const otherItems = contributed.filter((item) => item.group !== 'New' && item.group !== 'Run' && item.command !== 'qualifiedName');
  const [asking, setAsking] = useState<
    | { kind: 'contributed'; item: (typeof contributed)[number] }
    | { kind: 'move' }
    | { kind: 'compare' }
    | { kind: 'rollback' }
    | null
  >(null);
  const runItem = async (item: (typeof contributed)[number], name: string | null) => {
    onClose();
    const problem = await runContributed(item, entry, panelId, name);
    if (problem) tell(panelId, problem);
    else if (item.command === 'qualifiedName') tell(panelId, 'Copied the reference.', true);
  };
  const pick = (item: (typeof contributed)[number]) => (item.ask ? setAsking({ kind: 'contributed', item }) : void runItem(item, null));
  const icon = (item: (typeof contributed)[number]) => (item.icon && workbench?.icons[item.icon] ? <CodeIcon spec={workbench.icons[item.icon]} size={14} /> : null);
  const relative = root && entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.name;
  const isJava = !entry.isDirectory && canDiagram(entry.path, false);
  const diagram = entry.isDirectory ? canDiagram(entry.path, true) : isJava;
  const twoFiles = copying.length === 2 && copying.every((p) => !useStore.getState().dirs[p]);

  if (asking) {
    const body =
      asking.kind === 'contributed' ? (
        <AskName
          title={asking.item.ask ?? 'Name'}
          icon={asking.item.icon ? workbench?.icons[asking.item.icon] ?? null : null}
          onDone={(name) => (name ? void runItem(asking.item, name) : onClose())}
        />
      ) : asking.kind === 'move' ? (
        <AskName
          title={`Move ${entry.name} to folder`}
          icon={null}
          initial={root && parentOf(entry.path).startsWith(root) ? parentOf(entry.path).slice(root.length + 1) : ''}
          hint="A folder, from the root · Enter to move · Esc to cancel"
          onDone={(folder) => {
            onClose();
            if (folder == null || !root) return;
            const target = folder === '.' || folder === '' ? root : `${root}/${folder.replace(/^\/+|\/+$/g, '')}`;
            void moveEntry(entry.path, target).then((problem) => tell(panelId, problem ?? `Moved ${entry.name}.`, !problem));
          }}
        />
      ) : asking.kind === 'compare' ? (
        <AskName
          title={`Compare ${entry.name} with`}
          icon={null}
          initial={parentOf(relative) === relative ? '' : `${parentOf(relative)}/`}
          hint="Another file, from the root · Enter to compare"
          onDone={(other) => {
            onClose();
            if (!other || !root) return;
            void compareFiles(entry.path, other.startsWith('/') ? other : `${root}/${other}`).then((problem) => problem && tell(panelId, problem));
          }}
        />
      ) : (
        <div className="ask-name">
          <MkHeading icon="rollback" title={`Roll back ${entry.name}?`} />
          <p className="form-hint">
            {entry.isDirectory ? 'Every change in this folder' : 'Its changes'} since the last commit will be lost. A file git never had goes to the Trash.
          </p>
          <div className="ask-actions">
            <button className="ghost-btn" onClick={onClose}>
              Cancel
            </button>
            <button
              className="danger-btn"
              autoFocus
              onClick={() => {
                onClose();
                void rollback(entry.path, entry.isDirectory).then((answer) => tell(panelId, answer.text, answer.good));
              }}
            >
              Roll Back
            </button>
          </div>
        </div>
      );
    return (
      <Popover anchorPoint={at} onClose={onClose}>
        {body}
      </Popover>
    );
  }

  return (
    <Popover anchorPoint={at} onClose={onClose}>
      <MkMenu>
        <MkHeading
          icon={<FileIcon name={entry.name} isDirectory={entry.isDirectory} style={iconStyle} />}
          title={<span style={{ color: entry.repo ? 'var(--git-new)' : undefined }}>{entry.name}</span>}
          detail={entry.repo ? 'its own repository' : parentOf(relative) !== relative ? parentOf(relative) : undefined}
        />

        <MkSub icon="new" label="New">
          <MkItem icon="file" label="File" onClick={make('file')} />
          <MkItem icon="folder" label="Directory" onClick={make('folder')} />
          {newItems.length > 0 && <MkSep />}
          {newItems.map((item) => (
            <MkItem key={item.id} icon={icon(item)} label={menuTitle(item, entry)} onClick={() => pick(item)} />
          ))}
        </MkSub>
        {!entry.isDirectory && isBuildFile(entry.name) && (
          <MkItem
            icon="build"
            label="Open as Project"
            detail="imports its modules"
            onClick={act(() => void openAsProject(entry.path, leafId))}
          />
        )}
        {!entry.isDirectory && <MkItem icon="open" label="Open" shortcut="⏎" onClick={act(() => openFile(panelId, entry.path))} />}
        <MkSep />

        <MkItem icon="cut" label={copying.length > 1 ? `Cut ${copying.length} Items` : 'Cut'} shortcut="⌘X" onClick={act(() => cutNow(panelId, copying))} />
        <MkItem icon="copy" label={copying.length > 1 ? `Copy ${copying.length} Items` : 'Copy'} shortcut="⌘C" onClick={act(() => copyNow(panelId, copying))} />
        <MkSub icon="link" label="Copy Path/Reference">
          <MkItem label="Absolute Path" shortcut="⇧⌘C" detail={entry.path.length > 48 ? `…${entry.path.slice(-46)}` : entry.path} onClick={say(() => copyAbsolutePath(entry.path))} />
          <MkItem label="Path From Root" detail={relative} onClick={say(() => copyPathFromRoot(entry.path, root))} />
          <MkItem label="File Name" detail={entry.name} onClick={say(() => copyFileName(entry.path))} />
          {(referenceItem || (!entry.isDirectory && canReference(entry.path))) && (
            <>
              <MkSep />
              <MkItem label="Reference" shortcut="⌥⇧⌘C" onClick={say(() => copyReference(entry.path))} />
            </>
          )}
        </MkSub>
        <MkItem
          icon="paste"
          label={pasteCount > 1 ? `Paste ${pasteCount} Items` : 'Paste'}
          shortcut="⌘V"
          detail={pasteCount ? (entry.isDirectory ? 'into this folder' : 'beside it') : undefined}
          disabled={pasteCount === 0}
          onClick={act(() => pasteNow(panelId, into))}
        />
        <MkSep />

        {entry.isDirectory ? (
          <MkItem icon="search" label="Find in Folder…" shortcut="⇧⌘F" onClick={act(() => findInFolder(panelId, '', { include: root && entry.path !== root ? `${relative}/**` : '' }))} />
        ) : (
          <MkItem
            icon="usages"
            label="Find Usages"
            shortcut="⌥F7"
            detail={entry.name.replace(/\.[^.]+$/, '')}
            onClick={act(async () => {
              const name = entry.name.replace(/\.[^.]+$/, '');
              if (!isJava) return findInFolder(panelId, entry.name);
              // The file's own class: its full name keeps namesakes elsewhere out.
              const reference = canReference(entry.path) ? await copyReferenceText(entry.path) : null;
              void findUsages({ filesPanelId: panelId, name, path: entry.path, qualified: reference, declaration: null });
            })}
          />
        )}
        <MkItem icon="rename" label="Rename…" shortcut="⇧F6" onClick={act(onRename)} />
        <MkSub icon="refactor" label="Refactor">
          <MkItem icon="rename" label="Rename…" shortcut="⇧F6" onClick={act(onRename)} />
          <MkItem icon="move" label="Move…" shortcut="F6" onClick={() => setAsking({ kind: 'move' })} />
          <MkItem icon="duplicate" label={entry.isDirectory ? 'Copy Directory' : 'Copy File'} shortcut="F5" onClick={say(async () => await duplicateEntry(entry.path), false)} />
          <MkSep />
          <MkItem icon="trash" label="Safe Delete…" shortcut="⌘⌫" onClick={act(onTrash)} />
        </MkSub>
        {otherItems.length > 0 && <MkSep />}
        <ContributedSections items={otherItems} entry={entry} workbench={workbench} onPick={pick} />
        <MkSep />
        <MkItem icon="trash" label="Delete…" shortcut="⌫" danger onClick={act(onTrash)} />
        {entry.isDirectory && root && entry.path.startsWith(`${root}/`) && (
          <MkSub icon="folder" label="Mark Directory as">
            {(['sources', 'tests', 'resources', 'test-resources', 'excluded'] as const).map((mark) => (
              <MkItem
                key={mark}
                icon={<span className="mark-dot" style={{ background: MARK_COLOR[mark] }} />}
                label={MARK_LABEL[mark]}
                checked={folderMark === mark}
                onClick={act(() => void markFolder(root, entry.path, mark))}
              />
            ))}
            {folderMark && (
              <>
                <MkSep />
                <MkItem label={`Unmark as ${MARK_LABEL[folderMark]}`} onClick={act(() => void markFolder(root, entry.path, null))} />
              </>
            )}
          </MkSub>
        )}
        {root && (
          <MkItem icon="build" label="Project Structure…" shortcut="⌘;" onClick={act(() => openProjectStructure(root, entry.isDirectory ? 'modules' : 'project'))} />
        )}

        {runItems.length > 0 && <MkSep />}
        {runItems.map((item) => (
          <MkItem key={item.id} icon={icon(item)} label={menuTitle(item, entry)} shortcut={item.id.endsWith('debugFile') || /debug/i.test(item.title) ? '⌃D' : '⌃R'} onClick={() => pick(item)} />
        ))}
        <MkSep />

        {!entry.isDirectory && (
          <MkItem
            icon="split"
            label="Open in Right Split"
            shortcut="⇧⏎"
            onClick={act(() => {
              const id = openFilePanel({ leafId, side: 'right', root: root ?? parentOf(entry.path) });
              if (id) void openFile(id, entry.path);
            })}
          />
        )}
        <MkSub icon="open" label="Open In">
          <MkItem icon="finder" label="Finder" onClick={act(() => window.api.files.reveal(entry.path))} />
          <MkItem icon="terminal" label="Terminal" onClick={say(() => runInFilesTerminal(panelId, into, 'clear'), false)} />
          {entry.isDirectory && (
            <>
              <MkSep />
              <MkItem icon="split" label="New Section" detail="beside this one" onClick={act(() => openFilePanel({ leafId, side: 'right', root: entry.path }))} />
              <MkItem
                icon="window"
                label="New Window"
                shortcut="⌘N"
                onClick={act(() => {
                  // The window opens empty and the folder is opened into it; there is
                  // no way to hand a new window a job before it has booted.
                  window.api.newWindow();
                  openFilePanel({ leafId, side: 'center', root: entry.path });
                })}
              />
              <MkItem icon="root" label="This Panel, as Its Root" onClick={act(() => setPanelRoot(panelId, entry.path))} />
            </>
          )}
        </MkSub>
        <MkSep />

        <MkSub icon="git" label="Git">
          <MkItem icon="compare" label="Show Diff" shortcut="⌘D" onClick={say(() => showGitDiff(entry.path, entry.isDirectory), false)} />
          <MkItem icon="rollback" label="Rollback…" shortcut="⌥⌘Z" onClick={() => setAsking({ kind: 'rollback' })} />
        </MkSub>
        <MkItem icon="reload" label="Reload from Disk" onClick={say(() => reloadFromDisk(entry.path, entry.isDirectory))} />
        {!entry.isDirectory && (
          <>
            <MkSep />
            {twoFiles ? (
              <MkItem icon="compare" label="Compare Files" shortcut="⌘D" onClick={say(() => compareFiles(copying[0], copying[1]), false)} />
            ) : (
              <MkItem icon="compare" label="Compare With…" shortcut="⌘D" onClick={() => setAsking({ kind: 'compare' })} />
            )}
            <MkItem icon="clipboard" label="Compare with Clipboard" onClick={say(() => compareWithClipboard(entry.path), false)} />
            <MkItem icon="compare" label="Compare File with Editor" disabled={!dirty} onClick={say(() => compareWithEditor(entry.path), false)} />
          </>
        )}
        {diagram && (
          <>
            <MkSep />
            <MkSub icon="diagram" label="Diagrams">
              <MkItem icon="diagram" label="Show Diagram…" shortcut="⌥⇧⌘U" onClick={act(() => showDiagram(entry.path, entry.isDirectory, false, root ? { panelId, root } : null))} />
              <MkItem icon="diagram" label="Show Diagram Popup…" shortcut="⌥⌘U" onClick={act(() => showDiagram(entry.path, entry.isDirectory, true, root ? { panelId, root } : null))} />
            </MkSub>
          </>
        )}
      </MkMenu>
    </Popover>
  );
}

/** The same menu, for a row of a language's view (Packages, Project): renaming and the Trash asked here, since that tree has no row to rename in. */
function ViewEntryMenu({ panelId, entry, at, onClose, onProblem }: { panelId: string; entry: DirEntry; at: { x: number; y: number }; onClose(): void; onProblem(text: string): void }) {
  const [mode, setMode] = useState<'menu' | 'rename' | 'trash'>('menu');
  const switching = useRef(false);
  const renameEntry = useStore((s) => s.renameEntry);
  const trashEntry = useStore((s) => s.trashEntry);
  const dirtyCount = useStore((s) => dirtyUnder(s.buffers, entry.path));
  if (mode === 'rename') {
    return (
      <Popover anchorPoint={at} onClose={onClose}>
        <AskName
          title={`Rename ${entry.name}`}
          icon={null}
          initial={entry.name}
          hint="Enter to rename · Esc to cancel"
          onDone={(name) => {
            onClose();
            if (name && name !== entry.name) void renameEntry(entry.path, name).then((problem) => problem && onProblem(problem));
          }}
        />
      </Popover>
    );
  }
  if (mode === 'trash') {
    return (
      <TrashConfirm
        entry={entry}
        dirtyCount={dirtyCount}
        onAnswer={(yes) => {
          onClose();
          if (yes) void trashEntry(entry.path).then((problem) => problem && onProblem(problem));
        }}
      />
    );
  }
  // The menu closes itself before it asks for a rename or the Trash; the close
  // waits a moment, so it is not taken for a dismissal when one of those follows.
  return (
    <EntryMenu
      panelId={panelId}
      entry={entry}
      at={at}
      onClose={() => window.setTimeout(() => !switching.current && onClose(), 0)}
      onRename={() => {
        switching.current = true;
        setMode('rename');
      }}
      onTrash={() => {
        switching.current = true;
        setMode('trash');
      }}
    />
  );
}
registerEntryMenu(ViewEntryMenu);

/*
 * The explorer's own toolbar, the way IntelliJ's Project window has it: new,
 * select the open file, expand all, collapse all. In a view a language adds
 * (Packages, Project) the view does each one to its own tree.
 */

/** The folders on screen, opened down to a few levels: everything there is, short of a whole repository. */
async function expandEverything(panelId: string) {
  const panel = asFilePanel(useStore.getState().panels[panelId]);
  if (!panel?.root) return;
  if (panel.explorerView && panel.explorerView !== 'files') {
    explorerCommand(panelId, 'expandAll');
    return;
  }
  const opened = new Set(panel.expanded);
  let level = [panel.root];
  for (let depth = 0; depth < 4 && level.length && opened.size < 600; depth += 1) {
    const next: string[] = [];
    for (const dir of level) {
      if (!useStore.getState().dirs[dir]) await useStore.getState().loadDir(dir);
      for (const entry of useStore.getState().dirs[dir]?.entries ?? []) {
        if (!entry.isDirectory || entry.noise) continue;
        opened.add(entry.path);
        next.push(entry.path);
      }
    }
    level = next.slice(0, 300);
  }
  useStore.getState().patchPanel(panelId, { expanded: [...opened] });
}

/** Open every folder above the file being edited, and bring its row into view. `quiet`: no flash, and no scroll when it is already in view. */
async function locateOpenFile(panelId: string, quiet = false) {
  const panel = asFilePanel(useStore.getState().panels[panelId]);
  const active = panel?.active;
  if (!panel?.root || !active || active === GIT_TAB || isDiffTab(active)) return;
  if (panel.explorerView && panel.explorerView !== 'files') {
    explorerCommand(panelId, 'locate');
    return;
  }
  if (!active.startsWith(`${panel.root}/`)) return;
  // Nothing to open when every folder above it already is.
  if (quiet && panel.expanded.length) {
    let up = active.slice(0, active.lastIndexOf('/'));
    let all = true;
    while (up.length > panel.root.length) {
      if (!panel.expanded.includes(up)) {
        all = false;
        break;
      }
      up = up.slice(0, up.lastIndexOf('/'));
    }
    if (all && !panel.rootCollapsed) {
      const row = document.querySelector<HTMLElement>(`[data-files-panel="${CSS.escape(panelId)}"] [data-files-path="${CSS.escape(active)}"]`);
      const box = row?.closest('.files-tree-scroll')?.getBoundingClientRect();
      const at = row?.getBoundingClientRect();
      if (row && box && at && at.top >= box.top && at.bottom <= box.bottom) return;
    }
  }
  const opened = new Set(panel.expanded);
  let at = active.slice(0, active.lastIndexOf('/'));
  const chain: string[] = [];
  while (at.length > panel.root.length) {
    chain.unshift(at);
    at = at.slice(0, at.lastIndexOf('/'));
  }
  for (const dir of chain) {
    opened.add(dir);
    if (!useStore.getState().dirs[dir]) await useStore.getState().loadDir(dir);
  }
  useStore.getState().patchPanel(panelId, { expanded: [...opened], rootCollapsed: false });
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`[data-files-panel="${CSS.escape(panelId)}"] [data-files-path="${CSS.escape(active)}"]`);
      row?.scrollIntoView({ block: quiet ? 'nearest' : 'center' });
      if (quiet) return;
      row?.classList.add('is-flash');
      window.setTimeout(() => row?.classList.remove('is-flash'), 900);
    }),
  );
}

/** New: a file or a folder, and whatever the installed languages add (a Java class, a package…). */
function NewButton({ panelId, root }: { panelId: string; root: string }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const workbench = useStore((s) => s.extensions.workbench);
  const createEntry = useStore((s) => s.createEntry);
  const [asking, setAsking] = useState<ReturnType<typeof contributedMenu>[number] | null>(null);
  // Into the folder last clicked, or beside the file last clicked, or into the root.
  const anchor = useStore((s) => s.filesPicked[panelId]?.anchor ?? null);
  const into = pasteDir(anchor, root);
  const target: DirEntry = { name: into.split('/').pop() ?? into, path: into, isDirectory: true, noise: false } as DirEntry;
  const items = contributedMenu(workbench, target).filter((item) => (item.group || '') === 'New');
  const make = async (kind: 'file' | 'folder') => {
    setOpen(false);
    const name = await freeName(into, kind === 'file' ? 'untitled.txt' : 'untitled folder');
    pendingRenames.add(`${into}/${name}`);
    const problem = await createEntry(panelId, into, name, kind);
    if (problem) {
      pendingRenames.delete(`${into}/${name}`);
      tell(panelId, problem);
    }
  };
  return (
    <>
      <button ref={buttonRef} className="files-root-action" title={`New, in ${target.name}`} aria-label="New file or folder" onClick={() => setOpen((o) => !o)}>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
          <path d="M8 3v10M3 8h10" />
        </svg>
      </button>
      {open && (
        <Popover anchorEl={buttonRef.current} onClose={() => setOpen(false)}>
          {asking ? (
            <AskName
              title={asking.ask ?? 'Name'}
              icon={asking.icon ? workbench?.icons[asking.icon] ?? null : null}
              onDone={(name) => {
                setOpen(false);
                const item = asking;
                setAsking(null);
                if (name) void runContributed(item, target, panelId, name).then((problem) => problem && tell(panelId, problem));
              }}
            />
          ) : (
            <>
              <div className="popover-header"><span>New in {target.name}</span></div>
              <MenuRow label="File" onClick={() => void make('file')} />
              <MenuRow label="Folder" onClick={() => void make('folder')} />
              {items.length > 0 && <div className="menu-separator" />}
              {items.map((item) => (
                <button key={item.id} className="menu-item" onClick={() => (item.ask ? setAsking(item) : (setOpen(false), void runContributed(item, target, panelId, null)))}>
                  <span className="menu-item-with-icon">
                    {item.icon && workbench?.icons[item.icon] ? <CodeIcon spec={workbench.icons[item.icon]} size={13} /> : null}
                    {menuTitle(item, target)}
                  </span>
                </button>
              ))}
            </>
          )}
        </Popover>
      )}
    </>
  );
}

/** `untitled.txt`, or `untitled 2.txt` when that is taken — read from the listing the tree already has. */
async function freeName(dir: string, wanted: string): Promise<string> {
  let listing = useStore.getState().dirs[dir];
  if (!listing) {
    await useStore.getState().loadDir(dir);
    listing = useStore.getState().dirs[dir];
  }
  const taken = new Set((listing?.entries ?? []).map((entry) => entry.name));
  if (!taken.has(wanted)) return wanted;
  const dot = wanted.lastIndexOf('.');
  const stem = dot > 0 ? wanted.slice(0, dot) : wanted;
  const ext = dot > 0 ? wanted.slice(dot) : '';
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${stem} ${n}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${stem} ${Date.now()}${ext}`;
}

/**
 * A folder that takes what is dropped on it.
 *
 * Wraps the whole tree at the root and each folder row below; a file dragged
 * from anywhere in the tree lands in whichever it is let go over. A folder is
 * refused its own contents, and a file dropped where it already is is nothing.
 */
function DropZone({
  panelId,
  dir,
  className,
  style,
  children,
  onClick,
  onContextMenu,
  title,
  path,
  draggable,
  onDragStart,
  onDragEnd,
  rowRef,
}: {
  panelId: string;
  dir: string;
  className: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
  onClick?: (event: React.MouseEvent) => void;
  onContextMenu?: (event: React.MouseEvent) => void;
  title?: string;
  /** The row's own path, so a Shift-click can find the rows between two. */
  path?: string;
  draggable?: boolean;
  onDragStart?: (event: React.DragEvent) => void;
  onDragEnd?: () => void;
  rowRef?: (el: HTMLElement | null) => void;
}) {
  const moveEntry = useStore((s) => s.moveEntry);
  const [over, setOver] = useState(false);
  const accepts = (event: React.DragEvent) => event.dataTransfer.types.includes(FILE_MIME);
  return (
    <div
      ref={rowRef}
      className={`${className}${over ? ' is-drop' : ''}`}
      style={style}
      title={title}
      data-files-path={path}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onDragOver={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        if (!over) setOver(true);
      }}
      onDragLeave={(event) => {
        // Leaving for a child of this element is not leaving.
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setOver(false);
      }}
      onDrop={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(false);
        const from = event.dataTransfer.getData(FILE_MIME);
        if (!from || parentOf(from) === dir) return;
        // Said, not swallowed: a folder let go over its own contents looks like it should have gone somewhere.
        if (isInside(dir, from)) {
          tell(panelId, 'A folder cannot be moved into itself.');
          return;
        }
        void moveEntry(from, dir).then((problem) => {
          if (problem) tell(panelId, problem);
        });
      }}
    >
      {children}
    </div>
  );
}


/** A name for something an extension is about to create: Enter creates it, Escape does not. */
function AskName({
  title,
  icon,
  onDone,
  initial = '',
  hint = 'Enter to create · Esc to cancel',
}: {
  title: string;
  icon: import('../global').IconSpec | null;
  onDone(name: string | null): void;
  initial?: string;
  hint?: string;
}) {
  const [value, setValue] = useState(initial);
  return (
    <div className="ask-name">
      <div className="menu-heading">
        <span className="menu-item-with-icon">
          {icon && <CodeIcon spec={icon} size={13} />}
          {title}
        </span>
      </div>
      <input
        autoFocus
        className="files-rename"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onDone(value.trim() || null);
          if (event.key === 'Escape') onDone(null);
        }}
      />
      <p className="form-hint">{hint}</p>
    </div>
  );
}

function MenuRow({ label, hint, danger, onClick }: { label: string; hint?: string; danger?: boolean; onClick(): void }) {
  return (
    <button className={`menu-item${danger ? ' is-danger' : ''}`} onClick={onClick}>
      <span>{label}</span>
      {hint && <kbd title={hint}>{hint}</kbd>}
    </button>
  );
}

/**
 * The divider between the tree and the file.
 *
 * A tree of `src/state/components/…` needs room a tree of `migrations/` does
 * not, so the width belongs to the panel rather than to the app — two folders
 * open at once keep their own. Pointer capture rather than window listeners, so
 * a drag that leaves the window still ends where the pointer does.
 */
function TreeResizer({ panelId }: { panelId: string }) {
  const patchPanel = useStore((s) => s.patchPanel);

  return (
    <div
      className="tree-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the tree"
      onDoubleClick={() => patchPanel(panelId, { treeWidth: 236 })}
      onPointerDown={(event) => {
        event.preventDefault();
        // Capture is a nicety — the listeners below are on the window, so the
        // drag works without it. It can throw when the pointer is already gone,
        // and a throw here would take the listeners with it and leave a divider
        // that silently does nothing.
        try {
          (event.target as HTMLElement).setPointerCapture(event.pointerId);
        } catch {
          /* no capture; the window listeners still see the whole drag */
        }
        const startX = event.clientX;
        const startWidth = asFilePanel(useStore.getState().panels[panelId])?.treeWidth ?? 236;

        const onMove = (move: PointerEvent) => {
          // Narrower than this and the names are all ellipsis; wider and the file
          // has nowhere to be.
          const next = Math.round(Math.min(640, Math.max(140, startWidth + move.clientX - startX)));
          patchPanel(panelId, { treeWidth: next });
        };
        startDrag(onMove);
      }}
    />
  );
}

/**
 * The way into Git, in the tree's own corner.
 *
 * It opens Git as a tab on the right rather than replacing anything: the tree is
 * what you navigate by and it should not vanish because you glanced at what
 * changed. The count is what makes the button findable — a bare glyph in a
 * corner is not read.
 */
/**
 * Services: the applications in this folder — or imported by its build — run
 * the way IntelliJ's Services window runs them, docked under the editor.
 */
function ServicesButton({ panelId }: { panelId: string }) {
  const available = useStore((s) => s.extensions.panels.some((panel) => panel.from === 'spring-boot' && !panel.error));
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const projectFiles = useStore((s) => s.extensions.workbench?.projectFiles);
  const isProject = useIsBuildProject(root, projectFiles);
  if (!available || !isProject) return null;
  return (
    <button
      className="files-tool"
      aria-label="Services"
      title="Services — run, stop and watch the applications of this project"
      onClick={() => {
        const problem = openServices(panelId);
        if (problem) tell(panelId, problem);
      }}
    >
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
        <rect x="1.8" y="2.5" width="12.4" height="11" rx="2" />
        <path d="M6.4 5.8v4.4L10.2 8z" fill="currentColor" />
      </svg>
    </button>
  );
}

function GitButton({ panelId }: { panelId: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const gitRoot = useStore((s) => asFilePanel(s.panels[panelId])?.gitRoot ?? null);
  const changed = useStore((s) => (gitRoot ? (s.repos[gitRoot]?.files.length ?? 0) : 0));
  const branch = useStore((s) => (gitRoot ? (s.repos[gitRoot]?.branch ?? null) : null));
  const showing = useStore((s) => Boolean(asFilePanel(s.panels[panelId])?.gitOpen));
  const openGit = useStore((s) => s.openGit);
  const closeGit = useStore((s) => s.closeGit);
  const [isRepo, setIsRepo] = useState<boolean | null>(null);

  /**
   * Watch the repository for as long as this panel has one.
   *
   * Held by the panel rather than by the Git tab: the button carries a count of
   * what has changed, and a count that only updates when you open the thing it
   * is a count of is not worth having. Counted in the main process, so two
   * panels on one repository share a single watch.
   */
  useEffect(() => {
    if (!gitRoot) return;
    window.api.git.watch(gitRoot);
    return () => window.api.git.unwatch(gitRoot);
  }, [gitRoot]);

  // Asked once. Offering Git where there is no repository is a button that can
  // only ever disappoint.
  useEffect(() => {
    if (!root) return;
    if (gitRoot) {
      setIsRepo(true);
      return;
    }
    let alive = true;
    window.api.git.call('root', root).then((result) => {
      if (alive) setIsRepo(typeof result.value === 'string' && Boolean(result.value));
    });
    return () => {
      alive = false;
    };
  }, [root, gitRoot]);

  if (isRepo === false) return null;

  return (
    <button
      // The same button both ways, like the terminal beside it: pressing the
      // thing that opened something is how anyone expects to shut it again.
      className={`files-tool${showing ? ' is-on' : ''}${changed ? ' has-changes' : ''}`}
      onClick={() => (showing ? closeGit(panelId) : openGit(panelId))}
      aria-label="Git"
      aria-pressed={showing}
      title={
        showing
          ? 'Close Git'
          : branch
            ? `Git — on ${branch}${changed ? `, ${changed} changed` : ''}`
            : 'Git'
      }
    >
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
        <circle cx="3.6" cy="3.2" r="1.7" />
        <circle cx="3.6" cy="10.8" r="1.7" />
        <circle cx="10.4" cy="6.4" r="1.7" />
        <path d="M3.6 4.9v4.2M5.2 3.9c2.6.4 3.8 1.3 4 2.3" />
      </svg>
      {changed > 0 && <span className="files-git-count">{changed}</span>}
    </button>
  );
}

/**
 * One ⋮ for every view the installed extensions bring to this folder.
 *
 * Nothing here knows what any of them do. An extension says it has a panel and
 * what that panel needs, and this offers it where what it needs is there — so
 * the app grows an entry without the app being edited, which is the whole point
 * of the thing being an extension rather than a feature.
 *
 * A menu rather than a button each, and the reason is arithmetic. These sat in a
 * column beside the folder's name, so every extension that applied made the
 * header 21px taller: two tools cost 40px, five cost 103px — more than the
 * folder name, its path and four rows of tree together. The count only goes up.
 * Behind one ⋮ the header stops growing, and the long tail gets what it needed
 * most, which is **names**: nobody was ever going to learn that a cube is Maven
 * and brackets are the reviewer.
 */
function ExtensionButtons({ panelId }: { panelId: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const gitRoot = useStore((s) => asFilePanel(s.panels[panelId])?.gitRoot ?? null);
  // Ids only: a selector that builds a fresh array of objects re-renders this
  // for ever, which is a lesson this file has already learned once.
  const viewIds = useStore(
    useShallow((s) => s.extensions.panels.map((view) => `${view.id}\u0000${view.title}\u0000${view.needs ?? ''}`)),
  );
  // Asked only when something would be offered for the answer.
  const wantsBuild = viewIds.some((packed) => packed.endsWith('\u0000build'));
  const buildRoot = useBuildRoot(wantsBuild ? root : '');
  const openExtensionView = useStore((s) => s.openExtensionView);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  /*
   * Which of them this folder can actually offer, worked out once.
   *
   * Each rule is the same one it has always been: a panel that needs a
   * repository is not offered on a folder that is not one, a panel about a
   * folder needs one on screen, a build panel needs a pom or a Gradle build at
   * or above here. And a panel about something else entirely — a cluster — is
   * opened from Extensions, where it is not pretending to have anything to do
   * with what is on screen.
   */
  const views = useMemo(
    () =>
      viewIds
        .map((packed) => {
          const [id, title, needs] = packed.split('\u0000');
          return { id, title, needs };
        })
        .filter(({ needs }) => {
          if (needs === 'repository') return Boolean(gitRoot);
          if (needs === 'folder') return Boolean(root);
          if (needs === 'build') return Boolean(buildRoot);
          return !needs;
        })
        .map((view) => ({
          ...view,
          on: view.needs === 'repository' ? gitRoot : view.needs === 'build' ? buildRoot : root || null,
        })),
    [viewIds, gitRoot, root, buildRoot],
  );

  if (!views.length) return null;

  return (
    <>
      <button
        ref={anchorRef}
        className={`files-tool${open ? ' is-on' : ''}`}
        aria-label="What else this folder opens"
        aria-expanded={open}
        title={
          views.length === 1
            ? views[0].title
            : `${views.length} more things this folder opens`
        }
        onClick={() => setOpen((was) => !was)}
      >
        <svg width="12" height="12" viewBox="0 0 14 14" fill="currentColor">
          <circle cx="7" cy="3" r="1.15" />
          <circle cx="7" cy="7" r="1.15" />
          <circle cx="7" cy="11" r="1.15" />
        </svg>
      </button>
      {open && (
        <Popover anchorEl={anchorRef.current} onClose={() => setOpen(false)}>
          <div className="menu-label">Open in this folder</div>
          {views.map((view) => (
            <button
              key={view.id}
              className="menu-item"
              onClick={() => {
                setOpen(false);
                openExtensionView(view.id, view.on);
              }}
            >
              <span>
                <i className="menu-glyph">{extensionGlyph(view.needs)}</i>
                {view.title}
              </span>
            </button>
          ))}
        </Popover>
      )}
    </>
  );
}

/**
 * A mark for what a panel is about, kept small on purpose.
 *
 * In the menu the name does the work — this is only there so the rows have a
 * left edge to line up on. It is the one place these marks are allowed to be
 * ambiguous, because nothing depends on reading them.
 */
function extensionGlyph(needs: string) {
  if (needs === 'folder') {
    return (
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
        <path d="M4 2.2v9.6l7.4-4.8z" />
      </svg>
    );
  }
  if (needs === 'build') {
    return (
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
        <path d="M7 1.8 12.4 4.5 7 7.2 1.6 4.5z" />
        <path d="M1.6 7.2 7 9.9l5.4-2.7M1.6 9.9 7 12.6l5.4-2.7" />
      </svg>
    );
  }
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
      <path d="M2 10.5V3.2M2 3.2a1.4 1.4 0 1 0 0-.1M2 10.8a1.4 1.4 0 1 0 0 .1" />
      <path d="M7 11.2V6.4c0-1 .8-1.8 1.8-1.8H11" />
      <circle cx="7" cy="12" r="1.4" />
      <circle cx="12" cy="4.6" r="1.4" />
    </svg>
  );
}

/**
 * Whether a folder is inside a Maven or Gradle project, and where that is.
 *
 * Asked once per folder and remembered for the window: it is a handful of
 * stats up the directory tree, but it is asked by every folder tab on every
 * render, and a cache is cheaper than being clever about renders. Asked again
 * when the tree changes, because the answer changes when somebody adds a pom.
 */
const buildRoots = new Map<string, string | null>();
function useBuildRoot(root: string): string | null {
  const [found, setFound] = useState<string | null>(() => (root ? (buildRoots.get(root) ?? null) : null));
  useEffect(() => {
    if (!root) {
      setFound(null);
      return;
    }
    let alive = true;
    // What was known, first, so a tab pointed at a new folder never offers
    // the old folder's project for the length of a round trip.
    setFound(buildRoots.get(root) ?? null);
    const ask = () =>
      void window.api.build.call('root', { dir: root }).then((answer) => {
        const where = answer.ok && typeof answer.root === 'string' ? answer.root : null;
        buildRoots.set(root, where);
        if (alive) setFound(where);
      });
    // Asked again on every mount, cache or no cache: the listener below is
    // only there while this tab is in front, and a pom that arrived while it
    // was behind another is a pom nobody was told about.
    ask();
    const stop = window.api.files.onTreeChanged((change) => {
      // `git` is not "only git": a burst is reported as its strongest kind,
      // and a checkout that rewrites the pom arrives as one.
      if (change.root === root && change.kind !== 'noise') ask();
    });
    return () => {
      alive = false;
      stop();
    };
  }, [root]);
  return found;
}

/** Git's own tab in the content row, first, with a close of its own. */
function GitTab({ panelId, selected }: { panelId: string; selected: boolean }) {
  const gitRoot = useStore((s) => asFilePanel(s.panels[panelId])?.gitRoot ?? null);
  const changed = useStore((s) => (gitRoot ? (s.repos[gitRoot]?.files.length ?? 0) : 0));
  const setActiveFile = useStore((s) => s.setActiveFile);
  const closeGit = useStore((s) => s.closeGit);

  return (
    <div
      className={`file-tab is-git${selected ? ' is-selected' : ''}`}
      onMouseDown={() => setActiveFile(panelId, GIT_TAB)}
      title="Git"
    >
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" strokeWidth="1.3" style={{ stroke: 'var(--git-new)' }}>
        <circle cx="3.6" cy="3.2" r="1.7" />
        <circle cx="3.6" cy="10.8" r="1.7" />
        <circle cx="10.4" cy="6.4" r="1.7" />
        <path d="M3.6 4.9v4.2M5.2 3.9c2.6.4 3.8 1.3 4 2.3" />
      </svg>
      <span className="file-tab-name">Git</span>
      {changed > 0 && <span className="files-git-count">{changed}</span>}
      <button
        className="tab-close"
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          closeGit(panelId);
        }}
        aria-label="Close Git"
      >
        ×
      </button>
    </div>
  );
}

/** One folder's children. Each level subscribes only to its own listing. */
/**
 * Finding a file by name, without leaving the folder you are in.
 *
 * A file tree answers "what is in here" and, until now, nothing else — the
 * question people actually arrive with is "where is that thing", and answering
 * it meant Finder, or a terminal, or knowing.
 *
 * It narrows the tree rather than replacing it. Typing takes rows away; the
 * folders that still hold something stay, opened down to what matched, and
 * everything else goes. That is what a search box does everywhere else, and the
 * reason it matters here is that the shape of the tree is half the answer:
 * seeing *where* the three files called `config` are is the thing being asked.
 * Deleting the tree and printing a list instead throws that away and makes the
 * panel blink on every keystroke.
 */

/**
 * What the tree may still draw while a search is on.
 *
 * `keep` is every match plus every folder above it, so a branch survives only
 * because something inside it did. `matched` is the matches themselves, which
 * are the rows worth marking. Null means no search: draw everything.
 */
const FindNarrowing = createContext<{ keep: Set<string>; matched: Set<string> } | null>(null);

function FindBox({ panelId, root }: { panelId: string; root: string }) {
  const query = useStore((s) => asFilePanel(s.panels[panelId])?.find ?? '');
  const patch = useStore((s) => s.patchPanel);
  const inputRef = useRef<HTMLInputElement>(null);

  // The folder changed under it: an answer about the last one is worse than none.
  useEffect(() => {
    if (query) patch(panelId, { find: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // ⌘P is Quick Open's now (files by name across the folder); ⌥⌘F reaches this box, the tree's own filter.
      if ((event.metaKey || event.ctrlKey) && event.altKey && event.key.toLowerCase() === 'f' && !event.shiftKey) {
        // Only the folder somebody is actually in: several are often open, and
        // every one of them is listening.
        const { layout, activeLeafId } = useStore.getState();
        const leaf = leafOfTab(layout, panelId);
        if (!leaf || leaf.id !== activeLeafId || leaf.active !== panelId) return;
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panelId]);

  return (
    <div className="files-find">
      <svg className="files-find-icon" width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
        <circle cx="6.2" cy="6.2" r="3.9" />
        <path d="M9.2 9.2L12 12" />
      </svg>
      <input
        ref={inputRef}
        type="search"
        className="files-find-input"
        placeholder="Find a file or folder"
        aria-label="Find a file or folder in this folder"
        value={query}
        onChange={(event) => patch(panelId, { find: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            patch(panelId, { find: '' });
            event.currentTarget.blur();
          }
        }}
      />
      {query && (
        <button className="files-find-clear" aria-label="Stop searching" onClick={() => patch(panelId, { find: '' })}>
          ×
        </button>
      )}
    </div>
  );
}

/**
 * The tree, with everything that does not match taken out of it.
 *
 * The narrowing arrives from the main process, so it lags the keystroke by a
 * moment. What is on screen meanwhile is the *previous* narrowing rather than
 * nothing: a search that blanks between answers flickers once per letter, and
 * the rows that are about to go are the ones already being looked past.
 */
function NarrowedTree({ panelId, root, query }: { panelId: string; root: string; query: string }) {
  const [found, setFound] = useState<{ query: string; keep: Set<string>; matched: Set<string>; cut: boolean; error: string | null } | null>(null);

  useEffect(() => {
    if (!query.trim()) {
      setFound(null);
      return;
    }
    let alive = true;
    const at = window.setTimeout(() => {
      window.api.files.find(root, query).then(
        (result) => {
          if (!alive) return;
          const keep = new Set<string>();
          const matched = new Set<string>();
          for (const row of result.results ?? []) {
            matched.add(row.path);
            // Every folder above it, so the branch it lives in survives with it.
            let at = row.path;
            while (at.length > root.length) {
              keep.add(at);
              const cut = at.lastIndexOf('/');
              if (cut <= 0) break;
              at = at.slice(0, cut);
            }
          }
          setFound({ query, keep, matched, cut: Boolean(result.cut), error: result.ok ? null : (result.error ?? 'It could not look.') });
        },
        (error) => alive && setFound({ query, keep: new Set(), matched: new Set(), cut: false, error: String(error?.message ?? error) }),
      );
    }, 140);
    return () => {
      alive = false;
      window.clearTimeout(at);
    };
  }, [root, query]);

  const narrowing = useMemo(
    () => (found ? { keep: found.keep, matched: found.matched } : null),
    [found],
  );
  const behind = Boolean(found && found.query !== query);

  return (
    <FindNarrowing.Provider value={narrowing}>
      <DropZone panelId={panelId} dir={root} className={`files-tree-scroll${behind ? ' is-behind' : ''}`}>
        <Dir panelId={panelId} path={root} depth={0} />
        {found?.error && <p className="files-find-note is-bad">{found.error}</p>}
        {found && !found.error && found.matched.size === 0 && !behind && (
          <p className="files-find-note">Nothing here is called that.</p>
        )}
        {found?.cut && (
          <p className="files-find-note">
            It stopped before reaching the end of this folder — a few more words will narrow it.
          </p>
        )}
      </DropZone>
    </FindNarrowing.Provider>
  );
}

function Dir({ panelId, path, depth }: { panelId: string; path: string; depth: number }) {
  const listing = useStore((s) => s.dirs[path]);
  const expanded = useStore(
    useShallow((s) => {
      const panel = asFilePanel(s.panels[panelId]);
      return panel?.kind === 'files' ? panel.expanded : [];
    }),
  );
  const loadDir = useStore((s) => s.loadDir);
  const narrowing = useContext(FindNarrowing);
  const deleted = useDeletedIn(panelId, path);
  const workbench = useStore((s) => s.extensions.workbench);
  const languageConfig = useStore((s) => s.settings.languageConfig);
  const languagesOff = useStore((s) => s.settings.languagesOff);
  // A component's template, styles and spec under its class — when an extension says so and a search is not on.
  const nested = useMemo(() => {
    const entries = listing?.entries ?? [];
    if (narrowing || !workbench?.nesting?.length) return { top: entries, under: new Map<string, DirEntry[]>() };
    return nestEntries(workbench, entries, (rule) => {
      // Off with the extension's languages: every one it speaks switched off is the extension switched off here.
      const spoken = languageRules().filter((language) => language.from === rule.from);
      if (spoken.length && spoken.every((language) => languagesOff.includes(language.id))) return false;
      return !rule.setting || settingsFor(rule.from, workbench, languageConfig)[rule.setting] !== false;
    });
  }, [listing, narrowing, workbench, languageConfig, languagesOff]);


  useEffect(() => {
    if (!listing) loadDir(path);
  }, [path, listing, loadDir]);

  if (listing?.error) return <p className="files-note" style={{ paddingLeft: 24 + depth * 12 }}>{listing.error}</p>;
  if (!listing || (listing.loading && !listing.entries.length)) {
    return <p className="files-note" style={{ paddingLeft: 24 + depth * 12 }}>reading…</p>;
  }
  if (!listing.entries.length) {
    return <p className="files-note" style={{ paddingLeft: 24 + depth * 12 }}>empty</p>;
  }

  // What survives the search, if one is on. A folder is kept because something
  // inside it matched, and is then opened so that something can be seen.
  const rows = narrowing ? listing.entries.filter((entry) => narrowing.keep.has(entry.path)) : nested.top;
  const ghosts = narrowing ? [] : deleted.filter((file) => !listing.entries.some((entry) => entry.path === file.absolute));
  if (!rows.length && !ghosts.length) return null;

  return (
    <>
      {rows.map((entry) => (
        <Row
          key={entry.path}
          panelId={panelId}
          entry={entry}
          depth={depth}
          expanded={narrowing ? entry.isDirectory : expanded.includes(entry.path)}
          matched={narrowing ? narrowing.matched.has(entry.path) : false}
          nested={nested.under.get(entry.path)}
        />
      ))}
      {/* Deleted, and git still remembers it: not in the folder, but not silently gone either. */}
      {ghosts.map((file) => (
        <div key={`ghost:${file.absolute}`} className="files-row is-ghost" style={{ paddingLeft: 6 + depth * 12 }} title={`${file.path} — deleted, not committed yet`}>
          <span className="files-chevron" />
          <FileIcon name={file.name} isDirectory={false} style="outline" />
          <span className="files-name">{file.name}</span>
          <span className="files-git is-deleted">D</span>
        </div>
      ))}
    </>
  );
}

/*
 * Memoised: a folder re-renders whenever its listing or the panel's expanded
 * list changes, and every row under it used to re-render with it, each one
 * working out its icon, git mark and members again for the same props.
 */
type RowProps = {
  panelId: string;
  entry: DirEntry;
  depth: number;
  expanded: boolean;
  /** Files drawn under this one: a component's template, styles and spec. */
  nested?: DirEntry[];
  /** This row is what the search was looking for, rather than a folder on the way to it. */
  matched?: boolean;
};

/*
 * A row is drawn in full only near the visible part of the tree, and as its
 * icon and name elsewhere (see rowSight). What is under an open folder is
 * drawn either way, so the tree keeps its length and its order.
 */
const Row = memo(function Row(props: RowProps) {
  const { panelId, entry, depth, expanded } = props;
  const [near, sightRef] = useNearView(startNear);
  // Kept in full while something is going on in it — a menu, a rename, a drag — wherever it has scrolled to.
  const [pinned, setPinned] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  return (
    <>
      {near || pinned || membersOpen ? (
        <RowLive {...props} rowRef={sightRef} onPin={setPinned} membersOpen={membersOpen} setMembersOpen={setMembersOpen} />
      ) : (
        <RowStill entry={entry} depth={depth} expanded={expanded} rowRef={sightRef} />
      )}
      {entry.isDirectory && expanded && <Dir panelId={panelId} path={entry.path} depth={depth + 1} />}
    </>
  );
});

/** A row away from the view: what it is and where, without anything that has to be kept up to date. */
function RowStill({ entry, depth, expanded, rowRef }: { entry: DirEntry; depth: number; expanded: boolean; rowRef(el: HTMLElement | null): void }) {
  const look = useStore(useShallow((s) => ({ iconStyle: s.settings.fileIcons, folderColour: s.settings.folderColour, folderStyle: s.settings.folderStyle })));
  return (
    <div ref={rowRef} className={`files-row${entry.noise ? ' is-noise' : ''}`} style={{ paddingLeft: 6 + depth * 12 }} data-files-path={entry.path}>
      {entry.isDirectory ? (
        <svg className={`files-chevron${expanded ? ' is-open' : ''}`} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M4.5 2.5L8 6l-3.5 3.5" />
        </svg>
      ) : (
        <span className="files-chevron" />
      )}
      {look.iconStyle !== 'none' && (
        <FileIcon name={entry.name} isDirectory={entry.isDirectory} open={expanded} style={look.iconStyle} folderColour={look.folderColour} folderStyle={look.folderStyle} />
      )}
      <span className="files-name">{entry.name}</span>
    </div>
  );
}

function RowLive({
  panelId,
  entry,
  depth,
  expanded,
  matched = false,
  nested,
  rowRef,
  onPin,
  membersOpen,
  setMembersOpen,
}: RowProps & {
  rowRef(el: HTMLElement | null): void;
  onPin(pinned: boolean): void;
  membersOpen: boolean;
  setMembersOpen: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  const toggleDir = useStore((s) => s.toggleDir);
  const openFile = useStore((s) => s.openFile);
  const isOpen = useStore((s) => {
    const panel = asFilePanel(s.panels[panelId]);
    return panel?.kind === 'files' && panel.active === entry.path;
  });
  /*
   * Unsaved work under this entry, not only in it.
   *
   * Asked of the entry's own path, a folder is never dirty — so trashing one
   * said "everything in it goes with it, it can be put back from the Trash"
   * while the edits inside it could not: the file in the Trash holds the last
   * *saved* version, and buffers are never written to disk. The number is what
   * makes it a warning rather than a footnote.
   */
  const dirtyCount = useStore((s) => dirtyUnder(s.buffers, entry.path));
  const dirty = dirtyCount > 0;
  const iconStyle = useStore((s) => s.settings.fileIcons);
  const folderColour = useStore((s) => s.settings.folderColour);
  const folderStyle = useStore((s) => s.settings.folderStyle);
  const renameEntry = useStore((s) => s.renameEntry);
  const trashEntry = useStore((s) => s.trashEntry);
  const picked = useStore((s) => Boolean(s.filesPicked[panelId]?.paths.includes(entry.path)));
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [asking, setAsking] = useState(false);
  const [dragging, setDragging] = useState(false);
  // What the installed languages say it is: its icon, its name, git, its members.
  const look = useRowLook(panelId, entry, expanded);
  // The newest build run in this folder, when it is a module: marked beside its name.
  const moduleBuild = useModuleBuild(entry.isDirectory ? entry.path : null);
  const hasMembers = Boolean(look.symbols?.length) || Boolean(nested?.length);

  // Just created under a placeholder name: straight into renaming it.
  useEffect(() => {
    if (pendingRenames.delete(entry.path)) setRenaming(true);
  }, [entry.path]);

  const busy = Boolean(menuAt) || renaming || asking || dragging;
  useEffect(() => {
    onPin(busy);
  }, [busy, onPin]);
  useEffect(() => () => onPin(false), [onPin]);

  const commitRename = async (name: string) => {
    setRenaming(false);
    if (!name || name === entry.name) return;
    const problem = await renameEntry(entry.path, name);
    if (problem) tell(panelId, problem);
  };

  const rowClass = `files-row${picked ? ' is-picked' : ''}${isOpen ? ' is-open' : ''}${entry.noise || look.excluded ? ' is-noise' : ''}${look.excluded ? ' is-excluded' : ''}${dragging ? ' is-dragging' : ''}${matched ? ' is-match' : ''}`;
  const rowStyle = { paddingLeft: 6 + depth * 12 };
  const onContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setMenuAt({ x: event.clientX, y: event.clientY });
  };
  const onDragStart = (event: React.DragEvent) => {
    event.dataTransfer.setData(FILE_MIME, entry.path);
    event.dataTransfer.effectAllowed = 'move';
    setDragging(true);
  };
  const body = (
    <>
        {entry.isDirectory ? (
          <svg className={`files-chevron${expanded ? ' is-open' : ''}`} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M4.5 2.5L8 6l-3.5 3.5" />
          </svg>
        ) : hasMembers ? (
          <svg
            className={`files-chevron${membersOpen ? ' is-open' : ''}`}
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            onClick={(event) => {
              event.stopPropagation();
              setMembersOpen((open) => !open);
            }}
          >
            <path d="M4.5 2.5L8 6l-3.5 3.5" />
          </svg>
        ) : (
          <span className="files-chevron" />
        )}
        {look.icon && iconStyle !== 'none' ? (
          <CodeIcon spec={look.icon} open={expanded} />
        ) : (
          <FileIcon
            name={entry.name}
            isDirectory={entry.isDirectory}
            open={expanded}
            style={iconStyle}
            folderColour={folderColour}
            folderStyle={folderStyle}
          />
        )}
        {renaming ? (
          <RenameBox name={entry.name} isDirectory={entry.isDirectory} onDone={commitRename} />
        ) : (
          <span
            className="files-name"
            // In colour mode the name takes the icon's tint too, faintly — an icon
            // on its own is a small target for the eye at this size.
            style={
              look.git || (look.gitBelow && entry.isDirectory)
                ? undefined
                : iconStyle === 'colour' && !entry.isDirectory && !look.icon
                  ? { color: colourFor(entry.name, false, 'colour') }
                  : undefined
            }
            data-git={look.git?.tone ?? (entry.isDirectory ? look.gitBelow ?? undefined : undefined)}
          >
            {look.label}
          </span>
        )}
        {look.hint && !renaming && <span className="files-hint" style={look.markColor ? { color: look.markColor } : undefined}>{look.hint}</span>}
        {entry.isDirectory && !renaming && <BuildMark task={moduleBuild} onClick={() => showBuildWindow(panelId)} />}
        {look.errors > 0 && <span className="files-errors" title={`${look.errors} error${look.errors === 1 ? '' : 's'} in this file`}>{look.errors}</span>}
        {look.git && <GitLetter mark={look.git} />}
        {!look.git && entry.isDirectory && look.gitBelow && <span className={`files-git-dot is-${look.gitBelow}`} title="Changes inside" />}
        {entry.repo && !renaming && <RepoSync root={entry.path} />}
        {/* Its own checkout, not just a folder: a submodule, a sibling
            repository, something vendored in. Worth knowing before you open it. */}
        {entry.repo && (
          <svg
            className="files-repo"
            width="11"
            height="11"
            viewBox="0 0 14 14"
            fill="none"
            strokeWidth="1.4"
            style={{ stroke: 'var(--git-new)' }}
          >
            <circle cx="3.6" cy="3.2" r="1.7" />
            <circle cx="3.6" cy="10.8" r="1.7" />
            <circle cx="10.4" cy="6.4" r="1.7" />
            <path d="M3.6 4.9v4.2M5.2 3.9c2.6.4 3.8 1.3 4 2.3" />
          </svg>
        )}
        {/*
          A link, and where it goes. Two folders with nearly the same name, one
          of them a link into somewhere else entirely, is how somebody spends an
          afternoon reading a copy that stopped syncing weeks ago. The tree
          followed links already; it simply never said that it had.
        */}
        {entry.link && (
          <span
            className={`files-link${entry.link.broken ? ' is-broken' : ''}`}
            title={entry.link.broken
              ? `A link to ${entry.link.to ?? 'somewhere'} — nothing is there any more`
              : `A link to ${entry.link.to ?? 'somewhere else'}`}
          >
            <svg width="11" height="11" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
              <path d="M6 8a2.6 2.6 0 0 0 3.9.3l2-2a2.6 2.6 0 0 0-3.7-3.7l-1.1 1.1" />
              <path d="M8 6a2.6 2.6 0 0 0-3.9-.3l-2 2a2.6 2.6 0 0 0 3.7 3.7l1.1-1.1" />
            </svg>
          </span>
        )}
        {dirty && <span className="files-dirty" title="unsaved" />}
    </>
  );

  return (
    <>
      {entry.isDirectory ? (
        <DropZone
          panelId={panelId}
          dir={entry.path}
          className={rowClass}
          style={rowStyle}
          title={look.tooltip ?? entry.path}
          path={entry.path}
          rowRef={rowRef}
          draggable={!renaming}
          onDragStart={onDragStart}
          onDragEnd={() => setDragging(false)}
          onClick={(event) => {
            if (renaming) return;
            if (!rowClick(event, panelId, entry.path)) toggleDir(panelId, entry.path);
          }}
          onContextMenu={onContextMenu}
        >
          {body}
        </DropZone>
      ) : (
        <div
          ref={rowRef}
          className={rowClass}
          style={rowStyle}
          title={look.tooltip ?? entry.path}
          data-files-path={entry.path}
          draggable={!renaming}
          onDragStart={onDragStart}
          onDragEnd={() => setDragging(false)}
          onClick={(event) => {
            if (renaming) return;
            if (!rowClick(event, panelId, entry.path)) openFile(panelId, entry.path);
          }}
          onContextMenu={onContextMenu}
        >
          {body}
        </div>
      )}
      {menuAt && (
        <EntryMenu
          panelId={panelId}
          entry={entry}
          at={menuAt}
          onClose={() => setMenuAt(null)}
          onRename={() => setRenaming(true)}
          onTrash={() => setAsking(true)}
        />
      )}
      {asking && (
        <TrashConfirm
          entry={entry}
          dirtyCount={dirtyCount}
          onAnswer={(yes) => {
            setAsking(false);
            if (!yes) return;
            void trashEntry(entry.path).then((problem) => {
              if (problem) tell(panelId, problem);
            });
          }}
        />
      )}
      {!entry.isDirectory && membersOpen && nested?.map((child) => (
        <Row key={child.path} panelId={panelId} entry={child} depth={depth + 1} expanded={false} />
      ))}
      {!entry.isDirectory && membersOpen && look.symbols && (
        <MemberRows symbols={look.symbols} depth={depth + 1} path={entry.path} panelId={panelId} />
      )}
    </>
  );
}

/**
 * The name, editable where it was. The stem is selected and the extension is
 * not, which is the part of a rename that is nearly always meant. Enter
 * keeps, Escape leaves it as it was, and clicking elsewhere keeps too — the
 * way every file manager does it.
 */
function RenameBox({ name, isDirectory, onDone }: { name: string; isDirectory: boolean; onDone(name: string): void }) {
  const box = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    const input = box.current;
    if (!input) return;
    input.focus();
    const dot = isDirectory || name.startsWith('.') ? -1 : name.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : name.length);
  }, [name, isDirectory]);
  const finish = (keep: boolean) => {
    const input = box.current;
    if (!input) return;
    const value = input.value.trim();
    if (keep && value !== name && nameProblem(value)) {
      setProblem(nameProblem(value));
      return;
    }
    onDone(keep ? value : name);
  };
  return (
    <input
      ref={box}
      className={`files-rename${problem ? ' is-bad' : ''}`}
      defaultValue={name}
      spellCheck={false}
      title={problem ?? undefined}
      onClick={(event) => event.stopPropagation()}
      onBlur={() => finish(true)}
      onInput={() => setProblem(null)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          finish(false);
        }
        event.stopPropagation();
      }}
    />
  );
}

/**
 * The one question the tree asks. To the Trash, so it can be undone from
 * there — but a folder is a folder, and a file with an edit nobody saved is
 * an edit that goes with it.
 */
function TrashConfirm({ entry, dirtyCount, onAnswer }: { entry: DirEntry; dirtyCount: number; onAnswer(yes: boolean): void }) {
  return (
    <div className="modal-backdrop" onMouseDown={() => onAnswer(false)}>
      <div className="confirm" onMouseDown={(event) => event.stopPropagation()}>
        <h3>Move {entry.isDirectory ? `the folder ${entry.name}` : entry.name} to the Trash?</h3>
        <p>
          {entry.isDirectory ? 'Everything in it goes with it. ' : ''}
          It can be put back from the Trash.
        </p>
        {/*
          * Said on its own line and last, because it is the only part that
          * cannot be undone: what is in the Trash is the last saved version.
          */}
        {dirtyCount > 0 && (
          <p className="confirm-warn">
            {dirtyCount === 1
              ? 'One open file has changes that were never saved. They are not in the Trash copy, and they are gone.'
              : `${dirtyCount} open files have changes that were never saved. They are not in the Trash copy, and they are gone.`}
          </p>
        )}
        <div className="confirm-actions">
          <button className="ghost-btn" autoFocus onClick={() => onAnswer(false)}>
            Keep it
          </button>
          <button className="danger-btn" onClick={() => onAnswer(true)}>
            Move to Trash
          </button>
        </div>
      </div>
    </div>
  );
}

function FileTab({
  path,
  selected,
  onSelect,
  onClose,
}: {
  path: string;
  selected: boolean;
  onSelect(): void;
  onClose(): void;
}) {
  const dirty = useStore((s) => {
    const buffer = s.buffers[path];
    return buffer ? buffer.text !== buffer.savedText : false;
  });
  return (
    <div className={`file-tab${selected ? ' is-selected' : ''}`} onMouseDown={onSelect} title={path}>
      <span className="file-tab-name">{path.split('/').pop()}</span>
      {dirty ? (
        <span className="file-tab-dirty" title="unsaved" />
      ) : (
        <button
          className="tab-close"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
          aria-label="Close file"
        >
          ×
        </button>
      )}
    </div>
  );
}

/** A diff's tab, IntelliJ's "Commit: file": the compare icon and the file's name. */
function DiffFileTab({ path, selected, onSelect, onClose }: { path: string; selected: boolean; onSelect(): void; onClose(): void }) {
  return (
    <div className={`file-tab is-diff${selected ? ' is-selected' : ''}`} onMouseDown={onSelect} title={`Changes in ${path}`}>
      <svg className="file-tab-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5.5 2.5v11M2.5 5.5 5.5 2.5l3 3M10.5 13.5v-11M7.5 10.5l3 3 3-3" />
      </svg>
      <span className="file-tab-name">Commit: {path.split('/').pop()}</span>
      <button
        className="tab-close"
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        aria-label="Close diff"
      >
        ×
      </button>
    </div>
  );
}

function OpenFile({
  panelId,
  path,
  root,
  onSave,
  selection,
  onSelection,
}: {
  panelId: string;
  path: string;
  root: string;
  onSave(): void;
  selection: { from: number; to: number; text: string } | null;
  onSelection(from: number, to: number, text: string): void;
}) {
  const buffer = useStore((s) => s.buffers[path]);
  const saveBuffer = useStore((s) => s.saveBuffer);
  const rules = useStore((s) => s.extensions.previews) as PreviewRule[];
  // Which files preview at all is decided by what is installed, so the rules
  // come from the store rather than from the module's own list.
  const kind = previewKind(path, rules);
  /*
   * Per open file, and not remembered: which way you want to look at a document
   * is a question about this minute, not a setting.
   *
   * YAML and XML open in the editor rather than the preview, unlike everything
   * else that previews. Their preview adds folding and a tree — worth having,
   * and a button away — but the colours are now the same on both sides, and
   * opening a file you meant to edit in a thing you cannot type into is a
   * detour when the editor already reads as well.
   */
  // A file an installed language reads — an Angular template — is code first: its rendering is a button away.
  const readsWellInTheEditor = kind === 'yaml' || kind === 'xml' || Boolean(languageFor(path)?.source);
  const [showing, setShowing] = useState<'code' | 'preview' | 'both'>(
    kind && !readsWellInTheEditor ? 'preview' : 'code',
  );
  const revertBuffer = useStore((s) => s.revertBuffer);
  const sendSelectionTo = useStore((s) => s.sendSelectionTo);
  // Sessions working in this folder — the ones a selection can usefully go to.
  const nearby = useStore(
    useShallow((s) =>
      Object.values(s.sessions)
        .filter((session) => path.startsWith(session.cwd))
        .map((session) => session.id),
    ),
  );

  const media = mediaKind(path);
  if (!buffer) return <div className="files-empty"><p>opening…</p></div>;
  if (media) return <MediaView path={path} kind={media} version={buffer.mtimeMs} />;
  if (buffer.loading) return <div className="files-empty"><p>opening…</p></div>;
  if (buffer.error && buffer.readOnly) {
    return (
      <div className="files-empty">
        <p>{buffer.error}</p>
        <button className="ghost-btn" onClick={() => window.api.files.reveal(path)}>Show in Finder</button>
      </div>
    );
  }

  const relative = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  const dirty = buffer.text !== buffer.savedText;

  return (
    <>
      <div className="file-crumbs">
        {relative.split('/').map((part, index, all) => (
          <span key={`${part}-${index}`} className={index === all.length - 1 ? 'is-file' : undefined}>
            {part}
            {index < all.length - 1 && <i>›</i>}
          </span>
        ))}
        <SymbolCrumbs path={path} />
        {/* XML is code: edited in the editor, in the same colours as every other file, with no preview to switch to. */}
        {kind && kind !== 'xml' && (
          <span className="file-view">
            <button className={showing === 'code' ? 'is-on' : ''} onClick={() => setShowing('code')}>
              Code
            </button>
            <button className={showing === 'preview' ? 'is-on' : ''} onClick={() => setShowing('preview')}>
              Preview
            </button>
            <button className={showing === 'both' ? 'is-on' : ''} onClick={() => setShowing('both')}>
              Both
            </button>
          </span>
        )}
      </div>

      {/* A session rewrote this while it was open and nothing was unsaved. */}
      {buffer.reloadedAt && !dirty && (
        <div className="file-bar is-quiet">
          <span className="file-bar-dot is-ok" />
          <span>Updated — a session just changed this file.</span>
        </div>
      )}

      {/*
        The one that matters: it changed on disk while an edit was in the buffer.
        Nothing has been touched, and nothing will be until this is answered.
      */}
      {buffer.conflict && (
        <div className="file-bar is-warn">
          <span className="file-bar-dot is-warn" />
          <span className="file-bar-text">This file changed on disk while you were editing it.</span>
          <button className="ghost-btn" onClick={() => saveBuffer(path, { force: true })}>Keep mine</button>
          <button className="ghost-btn" onClick={() => revertBuffer(path)}>Take theirs</button>
        </div>
      )}

      {buffer.error && !buffer.readOnly && (
        <div className="file-bar is-danger">
          <span className="file-bar-dot is-danger" />
          <span className="file-bar-text">{buffer.error}</span>
        </div>
      )}

      <div className={`editor-wrap${kind && kind !== 'xml' && showing === 'both' ? ' is-split' : ''}`}>
        {(!kind || kind === 'xml' || showing !== 'preview') && (
          <>
            <Editor
              path={path}
              root={root}
              onFindInProject={(text, target) => (target ? void findUsages({ filesPanelId: panelId, name: text, path, declaration: target.declaration, qualified: target.qualified }) : findInFolder(panelId, text))}
              onRenameFile={async (name) => {
                const problem = await useStore.getState().renameEntry(path, name);
                return problem ?? null;
              }}
              onSave={onSave}
              onSelection={onSelection}
              onRun={
                servicesAvailable() && moduleOf(path)
                  ? (debug) => void runService(panelId, moduleOf(path)!, { debug }).then((problem) => problem && tell(panelId, problem))
                  : undefined
              }
            />
            <SyncButton panelId={panelId} path={path} />
          </>
        )}
        {kind && kind !== 'xml' && showing !== 'code' && <Preview path={path} text={buffer.text} kind={kind} />}
      </div>

      <footer className="files-status">
        <span className="files-status-name">{path.split('/').pop()}</span>
        {selection && selection.text ? (
          <span className="files-status-sel">
            Ln {selection.from}
            {selection.to !== selection.from ? `–${selection.to}` : ''} selected
          </span>
        ) : null}
        <span style={{ flex: 1 }} />
        {selection && selection.text && nearby.length > 0 && (
          <span className="files-send">
            {nearby.slice(0, 3).map((id) => {
              const session = useStore.getState().sessions[id];
              const name = session?.customTitle ?? session?.title ?? 'session';
              return (
                <button
                  key={id}
                  className="link-btn"
                  title={`Put ${relative}:${selection.from}–${selection.to} into ${name}'s prompt`}
                  onClick={() => sendSelectionTo(id, path, selection.text, selection.from, selection.to)}
                >
                  Send to {name}
                </button>
              );
            })}
          </span>
        )}
        <LanguageStatus path={path} />
        <span className={dirty ? 'files-status-dirty' : undefined}>{dirty ? 'unsaved · ⌘S' : 'saved'}</span>
      </footer>
    </>
  );
}

/**
 * A picture, a video, a sound or a PDF, shown as what it is.
 *
 * Served by the app's own `media:` scheme rather than read into memory, so a
 * video plays while it streams and scrubbing asks only for what it needs. A
 * picture opens fitted to the pane and goes to its real size on a click, over
 * a checkerboard so transparency is visible. What is known about it — its
 * size in pixels or its length, and its size on disk — sits in a bar above.
 */
function MediaView({ path, kind, version }: { path: string; kind: MediaKind; version: number }) {
  const [actual, setActual] = useState(false);
  const [facts, setFacts] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const url = mediaUrl(path, `${version}-${reload}`);
  const name = path.split('/').pop() ?? path;
  useEffect(() => {
    setFacts(null);
    setFailed(false);
    setActual(false);
  }, [path]);

  const length = (seconds: number) => {
    if (!Number.isFinite(seconds)) return '';
    const s = Math.round(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rest = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
  };

  return (
    <div className="media-view">
      <div className="media-bar">
        <span className="media-name" title={path}>{name}</span>
        {facts && <span className="media-facts">{facts}</span>}
        <span className="media-spacer" />
        {kind === 'image' && !failed && (
          <button className="ghost-btn tiny" onClick={() => setActual((on) => !on)}>
            {actual ? 'Fit' : 'Actual size'}
          </button>
        )}
        <button className="ghost-btn tiny" title="Read it from disk again" onClick={() => setReload((n) => n + 1)}>
          Reload
        </button>
        <button className="ghost-btn tiny" onClick={() => window.api.files.reveal(path)}>
          Show in Finder
        </button>
      </div>
      <div className={`media-stage is-${kind}${actual ? ' is-actual' : ''}`}>
        {failed ? (
          <div className="files-empty">
            <p>This {kind === 'image' ? 'picture' : kind} could not be shown here.</p>
            <button className="ghost-btn" onClick={() => window.api.files.reveal(path)}>Show in Finder</button>
          </div>
        ) : kind === 'image' ? (
          <img
            key={url}
            src={url}
            alt={name}
            draggable={false}
            onClick={() => setActual((on) => !on)}
            onLoad={(event) => setFacts(`${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight}`)}
            onError={() => setFailed(true)}
          />
        ) : kind === 'video' ? (
          <video
            key={url}
            src={url}
            controls
            preload="metadata"
            onLoadedMetadata={(event) => {
              const v = event.currentTarget;
              setFacts([v.videoWidth && `${v.videoWidth} × ${v.videoHeight}`, length(v.duration)].filter(Boolean).join(' · '));
            }}
            onError={() => setFailed(true)}
          />
        ) : kind === 'audio' ? (
          <audio
            key={url}
            src={url}
            controls
            preload="metadata"
            onLoadedMetadata={(event) => setFacts(length(event.currentTarget.duration))}
            onError={() => setFailed(true)}
          />
        ) : (
          <iframe key={url} className="media-pdf" src={url} title={name} />
        )}
      </div>
    </div>
  );
}
