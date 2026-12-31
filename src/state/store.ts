import { create } from 'zustand';
import { defaultLimits, governResources, pickToPause, type ResourceUsage } from '../lib/housekeeping';
import { FOLLOW_APP, resolveTerminalTheme, setExtensionPalettes, type TerminalPalette } from '../terminals/themes';
import { featureOn, setTerminalFeatures } from '../terminals/features';
import { revealLine } from '../lib/editorReveal';
import { activeTheme, isDarkMode, isLightSurface } from '../lib/looks';
import { generateSessionName } from '../lib/names';
import { shortContext, terminalSetup } from '../lib/extensionHost';
import { whatItDid } from '../lib/gitUpdate';
import { launchPlan } from '../lib/launcher';
import { forgetPanel, releasePanelHolds, whereEachPanelWas } from '../lib/panelHolds';
import { baseOf, movedPath, moveProblem, nameProblem, parentOf } from '../lib/fileOps';
import { arrangeGroup, moveGroupTo } from './groups';
import { placementOf, closePane, movePane, panePlace, restorePaneAt, splitEmpty, splitOffTabs, swapPanes } from './layout';
import { DIFF_TAB, GIT_TAB, isDiffTab, type RemoteStatus } from './types';
import type {
  Advice,
  MonitorPanel,
  Panel,
  SessionAnalysis,
  Buffer,
  FilePanel,
  GitView,
  GroupArrangement,
  MinimizedSection,
  MinimizedTab,
  PendingClose,
  SessionGroup,
} from './types';
import type { DropSide, ExtensionViewPanel, IdeHandoff, IdeHandoffSession, JenkinsPlace, LayoutNode, Profile, ReviewerPlace, Session, SessionKind, Settings } from './types';
import type {
  AuthStatus,
  DirEntry,
  ExtensionState,
  GitBranch,
  GitCommit,
  GitFile,
  GitMerge,
  GitResult,
  GroupRecord,
  UsageReport,
} from '../global';
import {
  allLeaves,
  allTabs,
  dropTab,
  evenOut,
  findLeaf,
  keepOnly,
  leafOfTab,
  makeLeaf,
  setActiveTab,
  setSizes,
  splitLeaf,
  removeTab,
  insertTab,
} from './layout';
import {
  applyAppearance,
  forgetScreens,
  setTerminalHooks,
  setTerminalFontSize,
  announce,
  disposeTerminal,
  focusTerminal,
  getTerminal,
  readTail,
  reportShownAgain,
  screenOf,
  writeToTerminal,
  type TerminalLook,
} from '../terminals/registry';
import { NAME_MAX_DEFAULT, sessionLabel } from '../lib/labels';
import { mediaKind } from '../lib/media';
import { setLanguageRules } from '../lib/languages/host';
import { onBuildEnded } from '../lib/buildStatus';
import { flushEdits } from '../lib/editorFlush';

/** Panels whose terminal is being started, so a second press cannot start another. */
const openingTerminal = new Set<string>();

export const DEFAULT_SETTINGS: Settings = {
  fontSize: 13,
  // What the editor's stylesheet had been falling back to all along, so nobody's
  // editors change size the first time they run a build that has this in it.
  editorFontSize: 12.5,
  askSessionName: true,
  nameMaxChars: NAME_MAX_DEFAULT,
  previewScripts: false,
  fontFamily: '"JetBrains Mono", "SF Mono", Menlo, "Fira Code", ui-monospace, monospace',
  sidebarVisible: true,
  sidebarWidth: 260,
  cursorBlink: true,
  /*
   * Five thousand lines, not twenty.
   *
   * Measured, not guessed: a terminal filled to twenty thousand lines at a
   * normal width holds fifty-two megabytes — clearing one gave exactly that
   * back — so half a dozen busy tabs was three hundred megabytes of scrollback
   * before anything else. Five thousand is thirteen, and is still far more
   * history than a terminal beside an editor is scrolled through.
   *
   * It is also not where a conversation is kept. A Claude session's transcript
   * is in the database, whole and searchable, whatever the terminal holds — so
   * this number is a convenience, not an archive.
   */
  scrollback: 5000,
  autoHandoff: true,
  defaultProfileId: null,
  recordConversations: true,
  conversationRetentionDays: null,
  sessionHistoryReach: 'project',
  projectSessionMode: 'onDemand',
  gitAutoFetchMinutes: 5,
  recordCommandOutput: true,
  autocompact: '',
  limitPattern:
    'usage limit reached|reached your usage limit|limit will reset|out of (?:credits|usage)|rate limit exceeded',
  theme: 'system',
  darkTheme: 'intellij-dark',
  lightTheme: 'paper',
  accent: null,
  uiScale: 1,
  corners: 'soft',
  terminalLineHeight: 1.2,
  terminalLetterSpacing: 0,
  terminalFontWeight: '400',
  cursorStyle: 'bar',
  terminalPalette: FOLLOW_APP,
  terminalOverrides: {},
  terminalFeaturesOff: [],
  sessionMessaging: 'group',
  fileIcons: 'colour',
  folderColour: '#7aa2f7',
  codeAssistance: {},
  codeStyle: {
    theme: 'app',
    followAppearance: false,
    lightTheme: 'java-paper',
    darkTheme: 'java-midnight',
    custom: [],
    fontFamily: '',
    lineHeight: 1.6,
    letterSpacing: 0,
    ligatures: false,
    indentGuides: true,
    diagnostics: true,
    symbolHighlight: true,
    folding: true,
    explorerMembers: false,
    explorerContent: true,
    explorerGit: true,
    explorerFollow: true,
    lineNumbers: true,
    showRightMargin: true,
    rightMargin: 120,
    softWrap: false,
    autoSave: 'afterDelay',
    autoSaveDelay: 1000,
  },
  languageConfig: {},
  languagesOff: [],
  folderStyle: 'open-shut',
  hibernateMinutes: 5,
  titleBar: { search: true, week: true, sessions: true, mem: true, swap: true, disk: true, load: true, today: true, cpuGraph: true, cpu: true, ram: true },
  tree: { fontSize: 'default', density: 'normal', iconSize: 'default', nameColour: null, detailColour: null, moduleBold: false, showDetail: true, showPath: false },
  sidebarPanelOpen: false,
  sidebarShowSessions: true,
  sidebarShowFolders: true,
  sidebarShowMonitor: true,
  pauseOnMinimize: false,
  maxRunningClaude: 0,
  limitCores: -1,
  limitMemoryGb: -1,
  sidebarShowClusters: true,
  sidebarShowReviewer: true,
  sidebarShowJenkins: true,
  sidebarSessionsCollapsed: false,
  sidebarFoldersCollapsed: false,
  sidebarMonitorCollapsed: false,
  sidebarClustersCollapsed: false,
  sidebarReviewerCollapsed: false,
  sidebarJenkinsCollapsed: false,
  sidebarOrder: ['sessions', 'folders', 'monitor', 'clusters', 'reviewer', 'jenkins'],
  sidebarSectionHeights: {},
  sessionAlerts: true,
  sessionSuggestions: true,
  advisorProfileId: null,
  tellSessions: false,
};

/** A value of the kind its default is: what a saved or imported file may set. */
export function sameKind(want: unknown, value: unknown): boolean {
  if (value === undefined) return false;
  if (want === null) return value === null || typeof value === 'string' || typeof value === 'number';
  if (value === null) return false;
  if (Array.isArray(want)) return Array.isArray(value);
  if (typeof want === 'object') return typeof value === 'object' && !Array.isArray(value);
  if (typeof want === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof want === typeof value;
}

/**
 * The code style from a file — saved, or imported from a teammate — field by
 * field against the defaults, and custom themes only when they have what a
 * theme needs. A theme without an id, taken as it was, broke the window on
 * every launch after.
 */
export function cleanCodeStyle(raw: unknown): Settings['codeStyle'] {
  const base = DEFAULT_SETTINGS.codeStyle as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...base };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out as unknown as Settings['codeStyle'];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(key in base)) {
      out[key] = value;
      continue;
    }
    if (!sameKind(base[key], value)) continue;
    if (key === 'custom') {
      out.custom = (value as unknown[]).filter(
        (theme): theme is Record<string, unknown> =>
          Boolean(theme) && typeof theme === 'object' && typeof (theme as { id?: unknown }).id === 'string' && typeof (theme as { name?: unknown }).name === 'string' &&
          (theme as { tokens?: unknown }).tokens !== null && typeof ((theme as { tokens?: unknown }).tokens ?? {}) === 'object' &&
          (theme as { editor?: unknown }).editor !== null && typeof ((theme as { editor?: unknown }).editor ?? {}) === 'object',
      );
      continue;
    }
    out[key] = value;
  }
  return out as unknown as Settings['codeStyle'];
}

/**
 * The file panel with this id, or null.
 *
 * A section can hold a folder or the monitor, and almost every caller wants the
 * first. Narrowing here rather than at each of twenty call sites keeps the check
 * in one place, and keeps a monitor tab from ever being read as a folder.
 */
/** Whether a folder shows a tool window stripe, so its Git and terminal open as tabs of its strip. */
function inStrip(panelId: string) {
  return typeof document !== 'undefined' && Boolean(document.querySelector(`[data-stripe-for="${CSS.escape(panelId)}"]`));
}

export function asFilePanel(panel: Panel | undefined | null): FilePanel | null {
  return panel?.kind === 'files' ? panel : null;
}

/** The sessions a panel is drawing inside itself right now: a folder's terminal, a pull request's. */
export function sessionsShownIn(panel: Panel | undefined | null): string[] {
  if (panel?.kind === 'files') return panel.terminalId ? [panel.terminalId] : [];
  if (panel?.kind !== 'extension' || !panel.term?.at) return [];
  const held = panel.term.byKey[panel.term.at];
  return held?.open ? [held.sessionId] : [];
}

/** The panel a session is drawn inside, and under which subject — or nothing, for a session that is a tab. */
export function panelHolding(panels: Record<string, Panel>, sessionId: string): { panelId: string; key: string } | null {
  for (const panel of Object.values(panels)) {
    if (panel.kind !== 'extension' || !panel.term) continue;
    for (const [key, held] of Object.entries(panel.term.byKey)) if (held.sessionId === sessionId) return { panelId: panel.id, key };
  }
  return null;
}

/** What to call a section holding a panel — the dock and the tab strip both ask. */
export function panelLabel(panel: Panel | undefined | null): string {
  if (panel?.kind === 'monitor') return 'Monitor';
  if (panel?.kind === 'extensions') return 'Extensions';
  if (panel?.kind === 'housekeeping') return 'Housekeeping';
  if (panel?.kind === 'settings') return 'Settings';
  if (panel?.kind === 'usages') return 'Find';
  if (panel?.kind === 'debug') return 'Debug';
  if (panel?.kind === 'git') return 'Git';
  if (panel?.kind === 'extension') return panel.title;
  const root = panel?.kind === 'files' ? panel.root : '';
  return root.split('/').filter(Boolean).pop() ?? 'section';
}

/** Whether the interface is currently dark, resolving `system` against the OS. */
export function isDarkAppearance(theme: Settings['theme']) {
  return isDarkMode(theme);
}

export function currentTerminalTheme(settings: Settings) {
  return resolveTerminalTheme(
    settings.terminalPalette,
    settings.terminalOverrides,
    activeTheme(settings).palette,
  );
}

/** Everything a terminal is drawn with, from the settings. */
export function terminalLook(settings: Settings): TerminalLook {
  return {
    fontSize: settings.fontSize,
    fontFamily: settings.fontFamily,
    fontWeight: settings.terminalFontWeight,
    lineHeight: settings.terminalLineHeight,
    letterSpacing: settings.terminalLetterSpacing,
    cursorBlink: settings.cursorBlink,
    cursorStyle: settings.cursorStyle,
    minimumContrastRatio: isLightSurface(currentTerminalTheme(settings).background) ? 4.5 : 1,
    theme: currentTerminalTheme(settings),
  };
}

/**
 * Hand the terminal what the Terminal extension switched on.
 *
 * Its palettes may be the one a person chose, so whoever calls this applies the
 * look again when the palettes may have changed.
 */
function syncTerminalExtension(settings: Settings, extensions: ExtensionState) {
  const contributed = extensions.terminal;
  // Before the first real listing arrives every feature looks off, and that is
  // not somebody switching screens off — so nothing is cleared until it has.
  const known = extensions.rows.length > 0;
  setTerminalFeatures(contributed?.features ?? [], settings.terminalFeaturesOff ?? []);
  setExtensionPalettes((contributed?.palettes ?? []) as TerminalPalette[]);
  const keeping = featureOn('keep-scrollback');
  if (known && keptScreens && !keeping) forgetScreens();
  if (known) keptScreens = keeping;
}

/** Whether screens were being kept, as of the last listing. */
let keptScreens = false;

/** Recent output per session, so a limit notice split across chunks is still matched. */
const outputTails = new Map<string, string>();
const TAIL = 512;

/**
 * The limit pattern is tested against every frame of terminal output, so it is
 * compiled once per distinct pattern instead of once per frame.
 */
let compiledLimit: { source: string; regex: RegExp | null } = { source: '', regex: null };
function limitRegex(source: string): RegExp | null {
  if (compiledLimit.source !== source) {
    let regex: RegExp | null = null;
    try {
      regex = new RegExp(source, 'i');
    } catch {
      regex = null; // a hand-edited pattern that does not compile just disables the check
    }
    compiledLimit = { source, regex };
  }
  return compiledLimit.regex;
}

/** ptyId -> sessionId. A session keeps its identity across restarts; the pty does not. */
const ptyIndex = new Map<string, string>();
/** Leading spinner and status glyphs of a terminal title (braille dots, Claude's stars, bullets). */
const TITLE_SPINNER = /^[\u2800-\u28FF\u2722-\u273D\u00B7\u2022\u25CF\u25CB\u2219*\s]+/u;

/** How long a terminal's size must hold before the program behind it is told. */
const RESIZE_SETTLE_MS = 120;
const resizeTimers = new Map<string, number>();
const busyTimers = new Map<string, number>();
/** Poll timers watching for a `claude auth login` to complete, keyed by profile id. */
const loginPolls = new Map<string, number>();
/** How often to ask again whether each account is signed in. The check is local and cheap. */
const AUTH_RECHECK_EVERY = 5 * 60 * 1000;

/** React StrictMode mounts effects twice in dev; the workspace must only boot once. */
let initStarted = false;

/**
 * Which folder each panel has asked to be told about.
 *
 * The watch in the main process is counted, so two panels on one folder both
 * hold it and the first to close does not blind the second. That only works if
 * every watch is matched by exactly one release, which is what this map is for:
 * a panel changes folders or closes, and what it was holding is known rather
 * than guessed at.
 */
/**
 * One read of a repository at a time, and at most one more queued behind it.
 *
 * A working tree that is being written to reports a change every few hundred
 * milliseconds, and reading a big one takes longer than that: a checkout, a
 * build, a session running `git add`. Without this the reads overlap — each
 * spawning git processes whose answer the next one overwrites, on a repository
 * that is now busy enough to be slow because of it. The read in flight is
 * allowed to finish, and everything asked for while it ran happens once, after.
 */
type RepoRead = 'status' | 'graph' | 'refs' | 'all';
const readingRepo = new Map<string, { running: Promise<void>; queued: RepoRead | null }>();

/** Of two things asked for, the one read that answers both. */
function covering(a: RepoRead | null, b: RepoRead): RepoRead {
  if (!a) return b;
  return a === b ? a : 'all';
}

const followedRoots = new Map<string, string>();

/**
 * Folders that changed again while they were being read.
 *
 * The listing that is on its way back is already out of date, so the read is
 * repeated once it lands rather than the request being dropped.
 */
const staleDirs = new Set<string>();
/** Folders being read right now. Kept outside the store so a read does not have to redraw the tree to say so. */
const readingDirs = new Set<string>();
/** Structural equality for small plain data: listings, git status. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Follow a folder for this panel, letting go of whatever it followed before.
 *
 * Passing `null` is how a panel stops following anything, which is what closing
 * one does.
 */
function followTree(panelId: string, root: string | null) {
  const before = followedRoots.get(panelId) ?? null;
  if (before === root) return;
  if (before) window.api.files.unwatchTree(before);
  if (root) {
    window.api.files.watchTree(root);
    followedRoots.set(panelId, root);
  } else {
    followedRoots.delete(panelId);
  }
}

/**
 * A path became another: every key that was the old path, or under it, is
 * now the new one — in every files panel, in the buffers, in the listings.
 *
 * The buffer moves with its edit: a file renamed while it has unsaved changes
 * keeps them, under the new name. The watch on the old path is released and
 * one on the new is taken, with the same mtime — the content did not change.
 */
type GetState = () => State;
type SetState = (update: (prev: State) => Partial<State>) => void;

function relocate(set: SetState, get: GetState, from: string, to: string) {
  const moved = (path: string) => movedPath(path, from, to);
  set((prev) => {
    const panels: typeof prev.panels = {};
    for (const [id, panel] of Object.entries(prev.panels)) {
      if (panel.kind !== 'files') {
        panels[id] = panel;
        continue;
      }
      panels[id] = {
        ...panel,
        root: moved(panel.root),
        expanded: panel.expanded.map(moved),
        open: panel.open.map(moved),
        active: panel.active ? moved(panel.active) : panel.active,
      };
    }
    const buffers: typeof prev.buffers = {};
    for (const [path, buffer] of Object.entries(prev.buffers)) {
      const now = moved(path);
      buffers[now] = now === path ? buffer : { ...buffer, path: now, error: null };
    }
    // Listings under the old path are stale by name; the folders are read again below.
    const dirs: typeof prev.dirs = {};
    for (const [path, listing] of Object.entries(prev.dirs)) {
      if (path === from || path.startsWith(`${from}/`)) continue;
      dirs[path] = listing;
    }
    return { panels, buffers, dirs };
  });
  for (const [path, buffer] of Object.entries(get().buffers)) {
    if (path !== movedPath(path, from, to)) continue;
    if (!path.startsWith(to) || (path !== to && !path.startsWith(`${to}/`))) continue;
    const before = path === to ? from : `${from}${path.slice(to.length)}`;
    window.api.files.unwatch(before);
    if (!buffer.error) window.api.files.watch(path, buffer.mtimeMs);
  }
  const state = get();
  for (const dir of new Set([parentOf(from), parentOf(to)])) {
    if (state.dirs[dir] || Object.values(state.panels).some((panel) => panel.kind === 'files' && panel.root === dir)) {
      void state.loadDir(dir);
    }
  }
  for (const panel of Object.values(state.panels)) {
    if (panel.kind === 'files' && panel.expanded.some((path) => path === to || path.startsWith(`${to}/`))) {
      for (const path of panel.expanded) if (path === to || path.startsWith(`${to}/`)) void state.loadDir(path);
    }
  }
  schedulePersist(get);
}

/** A path is gone: closed everywhere it was open, dropped from every listing and buffer. */
function forgetPath(set: SetState, get: GetState, path: string) {
  const under = (candidate: string) => candidate === path || candidate.startsWith(`${path}/`);
  for (const [id, panel] of Object.entries(get().panels)) {
    if (panel.kind !== 'files') continue;
    for (const open of panel.open) if (under(open)) get().closeFile(id, open);
  }
  /*
   * Which files are going, worked out before they are dropped.
   *
   * The unwatch loop used to run after the buffers had already been filtered
   * out of the store, so it walked what was left and matched nothing — dead
   * code by construction. Nothing was ever unwatched, and the main process went
   * on polling a deleted file with a synchronous `stat` every second and a half
   * for the life of the window, one more of them for every file ever trashed.
   */
  const going = Object.keys(get().buffers).filter(under);
  set((prev) => {
    const panels: typeof prev.panels = {};
    for (const [id, panel] of Object.entries(prev.panels)) {
      panels[id] = panel.kind === 'files' ? { ...panel, expanded: panel.expanded.filter((entry) => !under(entry)) } : panel;
    }
    const buffers: typeof prev.buffers = {};
    for (const [key, buffer] of Object.entries(prev.buffers)) if (!under(key)) buffers[key] = buffer;
    const dirs: typeof prev.dirs = {};
    for (const [key, listing] of Object.entries(prev.dirs)) if (!under(key)) dirs[key] = listing;
    return { panels, buffers, dirs };
  });
  for (const key of going) window.api.files.unwatch(key);
  void get().loadDir(parentOf(path));
  schedulePersist(get);
}

/** One repository's picture, refreshed rather than assumed to still be true. */
interface RepoState {
  loading: boolean;
  error: string | null;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  files: GitFile[];
  /** A merge in progress and what is still in conflict; null when there is none. */
  merge: GitMerge | null;
  /** A rebase, revert or cherry-pick stopped part-way; null when there is none. */
  operation: { kind: 'rebase' | 'revert' | 'cherry-pick'; conflicted: string[] } | null;
  /**
   * Whether the line counts beside each file were read.
   *
   * They are not, past a few thousand changed files: counting them means opening
   * every one of them, twice, on every refresh. False means the rows have no
   * numbers because nobody asked for them, not because the files have none.
   */
  counted: boolean;
  commits: GitCommit[];
  graphWidth: number;
  current: string | null;
  local: GitBranch[];
  remote: Array<{ name: string; sha: string; date: string }>;
  tags: Array<{ name: string; sha: string; date: string }>;
  stashes: Array<{ ref: string; subject: string; date: string }>;
  /** What a long-running verb is doing, and what it said when it finished. */
  busy: string | null;
  notice: {
    kind: 'ok' | 'warn' | 'bad';
    text: string;
    /** What an update brought, when it brought anything. */
    files?: Array<{ status: string; path: string }>;
  } | null;
}

interface State {
  ready: boolean;
  profiles: Profile[];
  sessions: Record<string, Session>;
  layout: LayoutNode;
  activeLeafId: string;
  /** The session in front, for anything that should follow where you are working. */
  activeSessionId: string | null;
  zoomedLeafId: string | null;
  settings: Settings;
  homedir: string;
  profileEditorOpen: boolean;
  launcherOpen: boolean;
  findOpenFor: string | null;
  renamingSessionId: string | null;
  /** Session currently being dragged, or null. Panes watch this to arm their drop overlay. */
  draggingSessionId: string | null;
  /** Group currently being dragged as a unit, or null. */
  draggingGroupId: string | null;
  /**
   * A whole section in flight, or null. Held here rather than in the pane that
   * started it: every *other* pane has to arm its drop layer, and only the one
   * being dragged would know otherwise.
   */
  draggingPaneId: string | null;
  /** Who each profile is signed in as, keyed by profile id. */
  authByProfile: Record<string, AuthStatus>;
  /** The open session context menu. Held here so one instance serves every list. */
  contextMenu: { sessionId: string; x: number; y: number } | null;
  /** Plan limits per account, and which reads are in flight. */
  usageByProfile: Record<string, UsageReport>;
  usageLoading: Record<string, boolean>;
  usagePanelOpen: boolean;
  /** Every extension and where it stands, with the rules the installed ones turn on. */
  extensions: ExtensionState;
  /**
   * The clusters in kubeconfig, and whether each answers.
   *
   * Kept by the app rather than by the panel, because the sidebar shows them
   * before any panel is open — and because probing is not free: one list,
   * probed once, is the difference between seven `kubectl` runs and fourteen.
   */
  clusters: {
    list: Array<{ name: string; cluster: string; user: string; namespace: string }>;
    /** What kubectl itself would use, which is only ever a default here. */
    current: string | null;
    /**
     * `up: null` has not been asked yet; `slow` is asked and not answered,
     * which is a different thing from answered with a no.
     */
    reach: Record<string, { up: boolean | null; slow?: boolean; error: string | null }>;
    probing: boolean;
    /** When they were last asked, so asking again is a decision rather than a redraw. */
    probedAt: number | null;
    /**
     * Whether kubeconfig has actually been read yet.
     *
     * Not the same question as "is the list empty", and the difference is the
     * whole of a bug this had: an empty list was drawn as "no clusters in
     * kubeconfig", which is a claim, and it was being made before anything had
     * looked.
     */
    loaded: boolean;
    error: string | null;
  };
  /** A new picture of what is installed, whatever brought it. */
  takeExtensions(state: ExtensionState): void;
  /** Read kubeconfig — a file, not a cluster, so it is cheap and always safe. */
  loadClusters(): Promise<void>;
  /**
   * Ask each cluster whether it is there, one at a time. Does nothing if they
   * have already been asked, unless told to ask again.
   */
  probeClusters(again?: boolean): Promise<void>;
  /** Open the Kubernetes panel on one cluster, or bring its tab forward. */
  openCluster(context: string): void;
  /** One cluster's tab, at one kind of resource — pods, services, configmaps — as Services' Kubernetes node asks. */
  openClusterAt(context: string, kind: string | null): void;
  /** The cluster panel from its button: the one already open, or kubeconfig's own cluster in a new tab. */
  launchClusters(): void;
  /**
   * Point a cluster tab at another cluster. If a tab is already on that
   * cluster, it is that tab that comes forward: one cluster in two tabs by
   * accident is two places to follow the same thing.
   */
  retargetCluster(panelId: string, context: string): void;
  /** A cluster tab opened on no cluster says which one it found: remembered, nothing else changed. */
  nameCluster(panelId: string, context: string): void;
  /**
   * The Code Reviewer, at a place in it — the board, a repository's pull
   * requests, settings. Opened if it is not, brought forward if it is.
   */
  openReviewerAt(place: ReviewerPlace): void;
  /** Show the Jenkins panel at a place — a folder, a job, a build, a view — opening it if it is not open. */
  openJenkinsAt(place: JenkinsPlace): void;
  /** What CI has said and nobody has looked at, newest first. */
  ciNotices: CiNotice[];
  /** Whether the system has refused a notification: the app then explains, once. */
  osNotificationsBlocked: boolean;
  pushCiNotice(notice: { title: string; body: string; place?: JenkinsPlace | null; at?: number }): void;
  readCiNotice(id: string): void;
  readAllCiNotices(): void;
  clearCiNotices(): void;
  setOsNotificationsBlocked(blocked: boolean): void;
  /** The last place the sidebar asked an extension panel to go, for that panel to hear. */
  extensionNav: { panelId: string; place: ReviewerPlace | JenkinsPlace; seq: number } | null;
  /** Ask one cluster whether it is there, whatever it answered last time. */
  probeCluster(context: string): Promise<void>;
  /** A shell aimed at one cluster: `k` means kubectl on that context, and nowhere else. */
  openClusterTerminal(context: string, namespace?: string): Promise<string | null>;
  /** Take a cluster out of kubeconfig, and its cluster and user entries with it if nothing else wants them. */
  removeCluster(context: string): Promise<void>;
  /** Make a context what a plain `kubectl` uses — the one place this app runs `use-context`. */
  makeClusterDefault(context: string): Promise<void>;
  /**
   * Open a shell running one line, near a tab rather than on top of it.
   *
   * Shared by the sidebar and by the Kubernetes panel, which both want the same
   * thing: a real terminal, already pointed somewhere, that did not just cover
   * up whatever you started it from.
   */
  openShellNear(
    nearPanelId: string | null,
    title: string,
    command: string,
    where?: { leafId?: string; side?: DropSide; cwd?: string },
  ): Promise<string | null>;
  /** The latest reading for each session, kept current by the monitor. */
  analysisBySession: Record<string, SessionAnalysis>;
  /** What the advisor last said about a session, and whether it is being asked. */
  adviceBySession: Record<string, Advice>;
  adviceAsking: Record<string, boolean>;
  /** Characters kept per open session, refreshed as they are recorded. */
  sessionSizes: Record<string, number>;
  /** Named sets of sessions that belong to the same piece of work, shared by every window. */
  groups: SessionGroup[];
  historyOpen: boolean;
  /** What the sessions take of the machine, as last measured; null until a limit is set. */
  resourceUsage: ResourceUsage | null;
  /** The last few minutes of it, oldest first: what the title bar draws. */
  resourceHistory: { cores: number; memoryBytes: number }[];
  /** The list of every group and what is in it, from the Groups menu. */
  groupsOpen: boolean;
  setGroupsOpen(open: boolean): void;
  /** Show a session wherever it is: brought back if it was set aside, then put in front. */
  goToSession(sessionId: string): void;
  /** What the health job last said: shown as a dot beside the housekeeping button. */
  housekeepingStatus: 'fine' | 'attention' | 'limit';
  /** Remote, the phone's server: on or failed, and which sessions a phone has open — and sized. */
  remote: RemoteStatus;
  appearanceOpen: boolean;
  /**
   * What the app knows about newer versions of itself. Owned by the main
   * process — this is a copy of its last broadcast, never a second opinion.
   */
  update: import('../global').UpdateState | null;
  updatePanelOpen: boolean;
  /** Session waiting on a close confirmation, if any. */
  pendingClose: PendingClose | null;
  /** Tabs set aside into the dock, in the order they were put there. */
  minimized: MinimizedTab[];
  /** Whole sections set aside, each remembering where it was. */
  minimizedSections: MinimizedSection[];
  /** Panels that are not sessions: a folder, its editor, and its repository. */
  panels: Record<string, Panel>;
  /**
   * What git last told us, per repository. Held apart from the panels so two
   * panels on the same repository never disagree about what is changed.
   */
  repos: Record<string, RepoState>;
  /** Open files, by path. Shared by every panel showing the same file. */
  buffers: Record<string, Buffer>;
  /** Folder listings, by path. Kept so re-opening a folder does not flicker. */
  dirs: Record<string, { entries: DirEntry[]; error: string | null; loading: boolean }>;

  init(): Promise<void>;
  newSession(options?: {
    profileId?: string;
    kind?: SessionKind;
    cwd?: string;
    leafId?: string;
    side?: DropSide;
    focus?: boolean;
    title?: string;
    resumeSessionId?: string;
    /**
     * A conversation to start from as a copy: Claude's own --fork-session, so
     * this session gets everything that was said and its own id, and the
     * original goes on untouched.
     */
    forkFrom?: string;
    resumedFrom?: string;
    groupId?: string | null;
    handoffFrom?: { profileId: string; at: number } | null;
    lastCommand?: string | null;
    resumeCommand?: boolean;
    /**
     * Whether this is somebody asking for a session, or the app making one.
     *
     * Only the first is worth interrupting with a question. A duplicate, a
     * restart, a handoff, a session an extension opens for its own panel — all
     * of those already know what they are for, and several pass a title saying
     * so.
     */
    ask?: boolean;
  }): Promise<string | null>;
  /**
   * The question being asked, while it is being asked.
   *
   * `cwd` is the folder the session would actually open in, resolved the same
   * way `newSession` resolves it — the option, then the account's own folder,
   * then home. Shown rather than re-derived, so the dialog cannot say one thing
   * while the session does another.
   */
  pendingSession: { suggested: string; cwd: string; options: Record<string, unknown> } | null;
  /** Start it, under this name and in this folder — the suggestion when blank. */
  confirmNewSession(name: string, cwd?: string): Promise<string | null>;
  cancelNewSession(): void;
  closeSession(sessionId: string): void;
  /** Bring back the session closed last in this window, and the one before it when asked again. */
  reopenClosed(): Promise<void>;
  restartSession(sessionId: string, options?: { fresh?: boolean }): Promise<void>;
  /** Stop it where it is, keeping everything, so it can be picked up later. */
  pauseSession(sessionId: string, by?: 'user' | 'minimize' | 'cap'): Promise<void>;
  /** Pause minimized Claude sessions until no more than the cap are running; the oldest idle go first. */
  enforceSessionCap(): void;
  /** Pick a paused session up again, on the same conversation. */
  resumeSession(sessionId: string): Promise<void>;
  duplicateSession(sessionId: string): Promise<void>;
  /** A new session with everything the conversation in this one said, to carry on elsewhere. */
  cloneSession(sessionId: string): Promise<string | null>;
  renameSession(sessionId: string, title: string | null): void;
  focusSession(sessionId: string, options?: { startClaude?: boolean }): void;
  setActiveLeaf(leafId: string): void;
  moveTab(tabId: string, targetLeafId: string, side: DropSide, index?: number): void;
  reorderTab(tabId: string, targetLeafId: string, index: number): void;
  splitActive(direction: 'row' | 'column'): Promise<void>;
  closePane(leafId: string): void;
  /** Put one section where another is, and the other where this one was. */
  swapSections(a: string, b: string): void;
  /** Take a whole section and put it on one side of another. */
  moveSection(paneId: string, targetLeafId: string, side: 'left' | 'right' | 'top' | 'bottom'): void;
  resizeSplit(splitId: string, sizes: number[]): void;
  evenSplits(): void;
  toggleZoom(): void;
  /** Maximize a named pane, from its own frame rather than from the title bar. */
  toggleZoomOf(leafId: string): void;
  minimizeSession(sessionId: string): void;
  /** Open a folder as a tab: tree on the left, whatever you open on the right. */
  openFilePanel(options?: { leafId?: string; side?: DropSide; root?: string; sessionId?: string }): string | null;
  closePanel(panelId: string): void;
  togglePanelTerminal(panelId: string): Promise<void>;
  setPanelTerminalHeight(panelId: string, height: number): void;
  /** A Claude session of an extension panel's own, shown inside it: the one this subject has, or a new one. */
  openPanelSession(panelId: string, key: string, options: { cwd: string; title: string; profileId?: string }): Promise<{ sessionId: string; fresh: boolean } | null>;
  /** Which subject the panel is showing, so the strip shows that one's session or none. */
  panelSessionAt(panelId: string, key: string | null): void;
  /** Fold a subject's strip away or bring it back; the session keeps running. */
  showPanelSession(panelId: string, key: string, open: boolean): void;
  /** End a subject's session. */
  closePanelSession(panelId: string, key: string): void;
  setPanelSessionHeight(panelId: string, height: number): void;
  /** Make a subject's session a tab like any other, beside the panel; the subject starts a new one when asked again. */
  popPanelSession(panelId: string, key: string): void;
  setPanelRoot(panelId: string, root: string): void;
  /** Open Git in the content row, beside the files. */
  openGit(panelId: string): Promise<void>;
  closeGit(panelId: string): void;
  setGitView(panelId: string, view: GitView): void;
  patchPanel(panelId: string, patch: Partial<FilePanel>): void;
  refreshRepo(root: string, what?: 'status' | 'graph' | 'refs' | 'all'): Promise<void>;
  /** Point a folder at the repository it is in, and keep its status current. */
  followFolderGit(panelId: string): Promise<void>;
  gitDo(root: string, name: string, args?: unknown, label?: string): Promise<GitResult>;
  focusPanel(leafId: string, panelId: string): void;
  loadDir(path: string): Promise<void>;
  toggleDir(panelId: string, path: string): void;
  openFile(panelId: string, path: string): Promise<void>;
  /** The file read into a buffer, if it is not already, without opening a tab for it. */
  ensureBuffer(path: string): Promise<void>;
  closeFile(panelId: string, path: string): void;
  setActiveFile(panelId: string, path: string): void;
  editBuffer(path: string, text: string): void;
  saveBuffer(path: string, options?: { force?: boolean }): Promise<boolean>;
  /** Every edited file that can be written without a question (no conflict, not read-only); answers how many stay unsaved. */
  saveAllBuffers(): Promise<number>;
  revertBuffer(path: string): void;
  sendSelectionTo(sessionId: string, path: string, text: string, from: number, to: number): void;
  minimizeSection(leafId: string): void;
  restoreSection(id: string): void;
  minimizeGroup(groupId: string): void;
  restoreMinimized(sessionId: string): void;
  restoreMinimizedGroup(groupId: string): void;
  focusDirection(direction: 'left' | 'right' | 'up' | 'down'): void;
  cycleTab(delta: number): void;
  /** The tab at this place in the pane in front, counted from one; nine is the last. */
  goToTab(place: number): void;
  sendInput(sessionId: string, data: string): void;
  notifyResize(sessionId: string, cols: number, rows: number): void;
  markActivity(sessionId: string): void;
  setTitle(sessionId: string, title: string): void;
  updateSettings(patch: Partial<Settings>): void;
  saveProfile(profile: Partial<Profile>): Promise<void>;
  removeProfile(id: string): Promise<void>;
  setProfileEditorOpen(open: boolean): void;
  setLauncherOpen(open: boolean): void;
  setFindOpenFor(sessionId: string | null): void;
  setRenamingSessionId(sessionId: string | null): void;
  setDraggingSessionId(sessionId: string | null): void;
  setDraggingGroupId(groupId: string | null): void;
  setDraggingPaneId(leafId: string | null): void;
  openContextMenu(sessionId: string, x: number, y: number): void;
  closeContextMenu(): void;
  refreshAuth(profileId: string, force?: boolean): Promise<AuthStatus | null>;
  refreshAllAuth(force?: boolean): Promise<void>;
  startLogin(profileId: string): Promise<void>;
  refreshUsage(profileId: string, force?: boolean): Promise<void>;
  refreshAllUsage(force?: boolean): Promise<void>;
  setUsagePanelOpen(open: boolean): void;
  openMonitor(sessionId?: string | null): void;
  openExtensions(): void;
  /** Open housekeeping, on a tab when one is named. */
  openHousekeeping(tab?: 'sessions' | 'worktrees' | 'app' | 'health' | 'log' | null): void;
  /** Settings as a tab, or the one already open brought forward; the window closes. */
  openSettingsTab(): void;
  /** The Find window, as a tab; placed by whoever opens it. */
  openUsagesPanel(): void;
  /** A tool window (Find, Debug) as a tab, once; placed by whoever opens it. */
  openToolPanel(kind: 'usages' | 'debug', root?: string): void;
  /** The tab the last open asked for; the panel reads it on mount and when it changes, then clears it. */
  housekeepingTab: 'sessions' | 'worktrees' | 'app' | 'health' | 'log' | null;
  clearHousekeepingTab(): void;
  /** The few numbers the title bar shows: memory, swap, disk, load, sessions. */
  housekeepingVitals: HousekeepingVitals | null;
  setHousekeepingVitals(vitals: HousekeepingVitals | null): void;
  /** Open a view an extension contributes, on a folder. */
  openExtensionView(viewId: string, root: string | null): void;
  /**
   * A second copy of an extension's panel, split off beside the one that asked,
   * starting where that one says. Two places in one cluster side by side.
   */
  openExtensionBeside(fromPanelId: string, resume: unknown, side: 'right' | 'bottom' | 'tab', title?: string): void;
  /** A tab's name, said by the panel in it: a shipped panel whose tab is about one thing among several. */
  titleExtension(panelId: string, title: string): void;
  /** What an extension panel asked to be given back, kept on the panel so it is saved with the workspace. */
  rememberPanel(panelId: string, resume: unknown): void;
  /** A view from its activity-bar button: in the section in front, bringing the one open copy over if there is one. */
  launchExtensionView(viewId: string): void;
  /** Show a file somewhere sensible — the app decides where, the asker does not. */
  revealFile(root: string, path: string): void;
  /**
   * Changing the tree. Each answers with the error to show, or null. Every
   * place the store knew a path by — buffers, tabs, expanded folders,
   * listings — follows it to its new name.
   */
  renameEntry(path: string, name: string): Promise<string | null>;
  moveEntry(path: string, dir: string): Promise<string | null>;
  createEntry(panelId: string, dir: string, name: string, kind: 'file' | 'folder'): Promise<string | null>;
  duplicateEntry(path: string): Promise<string | null>;
  /** What is ticked in a Files panel's tree, in the order it was ticked, and the row a Shift-click reaches from. */
  filesPicked: Record<string, { paths: string[]; anchor: string | null }>;
  setFilesPicked(panelId: string, paths: string[], anchor?: string | null): void;
  /** Files and folders onto the clipboard, where Finder can paste them too. */
  copyEntries(paths: string[]): Promise<string | null>;
  /** Copies of whatever files the clipboard holds, into a folder. Says what happened, in words. */
  pasteInto(dir: string): Promise<{ note: string; bad: boolean }>;
  trashEntry(path: string): Promise<string | null>;
  setMonitorSession(panelId: string, sessionId: string | null): void;
  refreshAnalysis(sessionId: string, force?: boolean): Promise<void>;
  setExtension(id: string, action: 'install' | 'remove' | 'enable' | 'disable'): Promise<void>;
  askAdvisor(sessionId: string, options?: { question?: string; force?: boolean }): Promise<void>;
  tellSession(sessionId: string, text: string): Promise<void>;
  setRecording(sessionId: string, recording: boolean): Promise<void>;
  refreshSessionSizes(): Promise<void>;
  createGroup(name: string, sessionIds: string[]): string;
  updateGroup(groupId: string, patch: Partial<Omit<SessionGroup, 'id'>>): void;
  updateSessionLook(sessionId: string, patch: Partial<Pick<Session, 'color' | 'fontSize'>>): void;
  setAutopilot(sessionId: string, on: boolean): Promise<void>;
  /** Type a command into a session and send it. */
  runCommandIn(sessionId: string, command: string): void;
  /** Whether this session starts its last command again when it comes back. */
  setResumeCommand(sessionId: string, on: boolean): void;
  dismissCommandOffer(sessionId: string): void;
  removeGroupOnly(groupId: string): void;
  assignToGroup(sessionId: string, groupId: string | null): void;
  arrangeGroupAs(groupId: string, arrangement: GroupArrangement): void;
  moveGroup(groupId: string, targetLeafId: string, side: DropSide): void;
  groupSection(groupId: string): string | null;
  membersOf(groupId: string): string[];
  reconcileGroup(tabId: string): void;
  addToGroup(sessionId: string, groupId: string): void;
  /** With `onlyIds`, only those of its history sessions come back; the rest stay closed. */
  restoreGroup(groupId: string, arrangement?: GroupArrangement, onlyIds?: string[]): Promise<number>;
  setHistoryOpen(open: boolean): void;
  setHousekeepingStatus(status: 'fine' | 'attention' | 'limit'): void;
  setRemoteStatus(status: RemoteStatus): void;
  /** Ask the phone's server where things stand; cheap, and called whenever it says something changed. */
  refreshRemoteStatus(): Promise<void>;
  setAppearanceOpen(open: boolean): void;
  setUpdatePanelOpen(open: boolean): void;
  /** Ask now. `force` also ignores a version that was skipped. */
  checkForUpdates(force?: boolean): Promise<void>;
  reopenSession(historyId: string, asProfileId?: string, options?: { closeHistory?: boolean }): Promise<string | null>;
  /**
   * Bring several back at once, in the order they were picked.
   *
   * Answers with what happened to each rather than a count: coming back can fail
   * one session at a time — an account that is not signed in, a conversation
   * that was never saved — and "4 of 7 restored" is the shape of an answer that
   * makes somebody open the list again to find out which three.
   */
  restoreSessions(historyIds: string[], asProfileId?: string): Promise<{ restored: string[]; failed: string[] }>;
  runClaudeIn(sessionId: string, profileId?: string): void;
  pickConversationIn(sessionId: string): void;
  requestClose(sessionId: string): void;
  requestCloseGroup(groupId: string): void;
  confirmClose(): void;
  cancelClose(): void;
  inspectForLimit(sessionId: string, chunk: string): void;
  handoffSession(sessionId: string, targetProfileId: string): Promise<string | null>;
  pickFallbackProfile(sessionId: string): Profile | null;
  dismissLimit(sessionId: string): void;
}

/** Hand the main process what this session is showing, straight from its terminal. */
function reportScreen(sessionId: string) {
  window.api.pty.reportScreen(sessionId, readTail(sessionId, 60));
}

let persistTimer: number | undefined;
/**
 * A pane that is really in the tree, to put something new into.
 *
 * `activeLeafId` is held outside the layout, so anything that rebuilds the tree
 * can leave it naming a pane that no longer exists — arranging a group as
 * columns did exactly that. Five places then read "the active pane is missing"
 * as "there is no workspace" and replaced the whole tree with a single new
 * pane: every other pane's tabs vanished from the layout, from the dock and
 * from the sidebar, their ptys left running and unreachable, and the next save
 * wrote the loss to disk. A stale id means "put it somewhere sensible", never
 * "start again".
 */
function landingLeaf(layout: LayoutNode, wanted?: string | null): string | null {
  if (wanted && findLeaf(layout, wanted)) return wanted;
  return allLeaves(layout)[0]?.id ?? null;
}

function schedulePersist(get: () => State) {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    const { layout, sessions, settings, minimized, minimizedSections, panels } = get();
    // A minimized tab is not in the layout, so its descriptor has to be gathered
    // from the dock too — otherwise it comes back as an id with nothing behind it
    // and is dropped as a pane that cannot be revived.
    // A section set aside holds tabs that are in neither the layout nor the dock,
    // so its descriptors have to be gathered too or they come back as ids with
    // nothing behind them.
    const saving = [
      ...allTabs(layout),
      ...minimized.map((entry) => entry.sessionId),
      ...minimizedSections.flatMap((entry) => entry.tabs),
    ];
    window.api.workspace.save({
      layout,
      settings,
      activeLeaf: get().activeLeafId,
      groups: get().groups,
      minimized,
      sections: minimizedSections,
      // Only the panels the layout still names; one closed a moment ago is gone.
      // And the tool windows docked in a folder, which are in no pane of the layout.
      panels: [...new Set([...allTabs(layout), ...minimizedSections.flatMap((entry) => entry.tabs), ...Object.values(panels).flatMap((panel) => (panel.kind === 'files' ? panel.dockTools ?? [] : []))])]
        .map((id) => panels[id])
        .filter(Boolean),
      sessions: saving
        .map((id) => sessions[id])
        .filter(Boolean)
        .map(
          ({
            id,
            profileId,
            cwd,
            kind,
            customTitle,
            claudeSessionId,
            handoffFrom,
            groupId,
            color,
            fontSize,
            autopilot,
          }) => ({
            id,
            profileId,
            cwd,
            kind,
            customTitle,
            claudeSessionId,
            handoffFrom,
            groupId,
            color,
            fontSize,
            autopilot,
          }),
        ),
    });
  }, 400);
}

const baseName = (path: string) => path.split('/').filter(Boolean).pop() ?? path;

export type { ReviewerPlace } from './types';

/** The Code Reviewer's panel, by its contributed id. */
export const REVIEWER_VIEW = 'code-review';

export type { JenkinsPlace } from './types';

/** The Jenkins panel, by its contributed id. */
export const JENKINS_VIEW = 'jenkins';

/**
 * Something CI wanted to say — a build ended, a deploy is waiting — kept inside
 * the app. A notification from the system can be refused (an app without a real
 * Apple signature is refused every one, silently), so what matters is also
 * here, where nobody's permission is needed: a toast when it arrives, a number
 * in the title bar and on the dock until it has been looked at.
 */
export interface CiNotice {
  id: string;
  title: string;
  body: string;
  /** Where clicking it goes, when the service said. */
  place: JenkinsPlace | null;
  at: number;
  read: boolean;
}

/** More than this and the oldest go: it is a list to glance at, not a log. */
const CI_NOTICES_MAX = 50;

/** Sessions closed in this window, oldest first: what Reopen Closed Session works back through. */
const closedLately: string[] = [];

/** The write each file is waiting on, so saves of one file go one after another. */
const savesInFlight = new Map<string, Promise<boolean>>();
type StoreSet = (partial: Partial<State> | ((prev: State) => Partial<State> | State)) => void;

async function writeBuffer(set: StoreSet, get: () => State, path: string, options: { force?: boolean }): Promise<boolean> {
  const buffer = get().buffers[path];
  if (!buffer || buffer.loading || buffer.readOnly) return false;
  if (!options.force && buffer.text === buffer.savedText && !buffer.conflict) return true;

  const text = buffer.text;
  const result = await window.api.files.write(path, text, {
    expectedMtimeMs: buffer.mtimeMs,
    force: options.force === true,
  });

  // Writing takes a moment, and a tab can be closed in it. Every branch below
  // spreads the buffer, and spreading one that is gone rebuilds it wrong.
  if (!get().buffers[path]) return result.ok === true;
  if (result.conflict) {
    set((prev) => ({
      buffers: {
        ...prev.buffers,
        [path]: {
          ...prev.buffers[path],
          conflict: { text: result.text ?? '', mtimeMs: result.mtimeMs ?? 0 },
        },
      },
    }));
    return false;
  }
  if (!result.ok) {
    set((prev) => ({
      buffers: { ...prev.buffers, [path]: { ...prev.buffers[path], error: result.error ?? 'Could not save.' } },
    }));
    return false;
  }

  set((prev) => ({
    buffers: {
      ...prev.buffers,
      [path]: {
        ...prev.buffers[path],
        savedText: text,
        mtimeMs: result.mtimeMs ?? 0,
        conflict: null,
        error: null,
      },
    },
  }));
  window.api.files.watch(path, result.mtimeMs ?? 0);
  return true;
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  profiles: [],
  sessions: {},
  layout: makeLeaf(),
  activeLeafId: '',
  activeSessionId: null,
  zoomedLeafId: null,
  settings: DEFAULT_SETTINGS,
  homedir: '',
  profileEditorOpen: false,
  launcherOpen: false,
  findOpenFor: null,
  renamingSessionId: null,
  draggingSessionId: null,
  draggingGroupId: null,
  draggingPaneId: null,
  authByProfile: {},
  contextMenu: null,
  usageByProfile: {},
  usageLoading: {},
  usagePanelOpen: false,
  extensions: { rows: [], previews: [], panels: [] },
  extensionNav: null,
  ciNotices: [],
  osNotificationsBlocked: false,
  clusters: { list: [], current: null, reach: {}, probing: false, probedAt: null, loaded: false, error: null },
  analysisBySession: {},
  adviceBySession: {},
  adviceAsking: {},
  sessionSizes: {},
  groups: [],
  historyOpen: false,
  resourceUsage: null,
  resourceHistory: [],
  groupsOpen: false,
  housekeepingStatus: 'fine',
  remote: { enabled: false, running: false, error: null, viewers: [] },
  housekeepingTab: null,
  housekeepingVitals: null,
  appearanceOpen: false,
  update: null,
  updatePanelOpen: false,
  pendingSession: null,
  pendingClose: null,
  minimized: [],
  minimizedSections: [],
  panels: {},
  repos: {},
  buffers: {},
  dirs: {},
  filesPicked: {},

  async init() {
    if (initStarted) return;
    initStarted = true;
    const [profiles, saved, homedir] = await Promise.all([
      window.api.profiles.list(),
      window.api.workspace.load(),
      window.api.system.homedir(),
    ]);

    // A fresh renderer owns no pty: anything still running belongs to a previous
    // load of this window and would otherwise linger unreachable.
    window.api.pty.releaseOrphans();
    // What another window handed this one, asked for before anything mounts: an unsaved edit has to be in
    // place before the editor that shows it reads the file from disk. After the orphans, so the terminals
    // it brings are never taken for this window's leftovers.
    const handoff = await window.api.ideWindow.take().catch(() => null);

    const settings = { ...DEFAULT_SETTINGS, ...(saved.settings || {}) };
    // A tree look saved before one of its parts existed keeps the rest and takes the new part's default.
    settings.tree = { ...DEFAULT_SETTINGS.tree, ...((saved.settings as Partial<Settings> | undefined)?.tree ?? {}) };
    settings.titleBar = { ...DEFAULT_SETTINGS.titleBar, ...((saved.settings as Partial<Settings> | undefined)?.titleBar ?? {}) };
    // Nested, so a field added after the settings were saved still gets its default.
    settings.codeStyle = cleanCodeStyle(saved.settings?.codeStyle);
    const baseLayout = saved.layout ?? makeLeaf();
    const baseMinimized = (saved.minimized ?? []).filter((entry) => entry?.sessionId);
    // A panel is a tab with no session behind it, so it has to be put back before
    // anything prunes the layout — otherwise its tab looks like a dead session.
    const baseSections = (saved.sections ?? []).filter((entry) => entry?.id && entry.tabs?.length);
    const basePanels = Object.fromEntries(
      (saved.panels ?? [])
        .filter((panel) => panel?.id)
        // A panel's terminal did not survive the restart, whatever the saved id
        // says. Clearing it here is what lets the panel come back open and start
        // a fresh shell, instead of showing a slot with nothing behind it.
        // A search is not restored either: a folder that opens into the middle of
        // one nobody remembers making is a folder that looks empty.
        .map((panel) => [panel.id, panel.kind === 'files' ? { ...panel, terminalId: null, sideSessionId: null, sideSessions: [], find: '' } : panel.kind === 'extension' ? { ...panel, term: undefined } : panel]),
    );
    // What each extension panel asked to be given back, handed to its frame when the frame says it is ready.
    for (const panel of Object.values(basePanels)) {
      if (panel.kind === 'extension' && panel.resume != null) whereEachPanelWas.set(panel.id, panel.resume);
    }
    set({
      profiles,
      settings,
      homedir,
      layout: baseLayout,
      minimized: baseMinimized,
      minimizedSections: baseSections,
      panels: basePanels,
      activeLeafId: allLeaves(baseLayout)[0]?.id ?? '',
      ready: true,
    });
    // A window made to take a project — or one a project is being moved back into — takes what was handed to it.
    if (handoff) applyHandoff(handoff);
    window.api.ideWindow.onHandoff(() => void takeHandoff());
    // A window of another computer asked for sessions this window has: they go to it.
    window.api.ideWindow.onGive(({ sessionIds, to }) => void giveSessions(sessionIds, to));

    /*
     * The update state, and then whatever it becomes.
     *
     * Read once at startup rather than waited for: the main process checks on
     * its own schedule, and a window opened in the middle of that should show
     * what is already known instead of an empty panel.
     */
    window.api.updates.onState((update) => set({ update }));
    window.api.updates.state().then((update) => {
      if (update) set({ update });
    });

    // What the terminals need from the app: where each shell is, how to open a
    // file its output points at, and how to make a program wait.
    void window.api.system.homedir().then((home) => setTerminalHooks({ home }));
    setTerminalHooks({
      cwdOf: (id) => get().sessions[id]?.cwd || null,
      keepsScreen: (id) => get().sessions[id]?.kind !== 'claude',
      flow: (id, paused) => {
        const ptyId = get().sessions[id]?.ptyId;
        if (ptyId) window.api.pty.flow(ptyId, paused);
      },
      shown: (id, visible) => {
        const ptyId = get().sessions[id]?.ptyId;
        if (ptyId) window.api.pty.shown(ptyId, visible);
      },
      openPath: (id, path, line, column) => {
        const cwd = get().sessions[id]?.cwd || '';
        const root = cwd && path.startsWith(`${cwd.replace(/\/+$/, '')}/`) ? cwd : path.slice(0, path.lastIndexOf('/')) || '/';
        get().revealFile(root, path);
        if (line) revealLine(path, line, column);
      },
    });

    window.api.pty.onData(({ id, data }) => {
      const sessionId = ptyIndex.get(id);
      if (!sessionId) return;
      writeToTerminal(sessionId, data);
      get().markActivity(sessionId);
      get().inspectForLimit(sessionId, data);
    });

    /*
     * A file the editor has open changed on disk — almost always a session that
     * has just rewritten it.
     *
     * With nothing unsaved, the editor simply takes it: there is nothing to
     * decide, and an editor showing a stale file is worse than one that moves.
     * With an edit in the buffer, nothing is touched and the panel is given both
     * versions to offer — choosing for the person is the one thing that would
     * lose work here.
     */
    window.api.files.onChanged((changes) => {
      for (const change of changes) {
        const buffer = get().buffers[change.path];
        if (!buffer || buffer.loading) continue;
        if (Math.abs(buffer.mtimeMs - change.mtimeMs) <= 1) continue;
        if (change.gone) {
          set((prev) => ({
            buffers: { ...prev.buffers, [change.path]: { ...prev.buffers[change.path], error: 'This file is gone.' } },
          }));
          continue;
        }
        if (buffer.text !== buffer.savedText) {
          window.api.files.read(change.path).then((result) => {
            // Closed while it was being read: putting it back would make a
            // buffer out of one field and leave it open with no view of it.
            if (!result.ok || !get().buffers[change.path]) return;
            set((prev) => ({
              buffers: {
                ...prev.buffers,
                [change.path]: {
                  ...prev.buffers[change.path],
                  conflict: { text: result.text ?? '', mtimeMs: result.mtimeMs ?? 0 },
                },
              },
            }));
          });
          continue;
        }
        window.api.files.read(change.path).then((result) => {
          if (!result.ok || !get().buffers[change.path]) return;
          set((prev) => ({
            buffers: {
              ...prev.buffers,
              [change.path]: {
                ...prev.buffers[change.path],
                text: result.text ?? '',
                savedText: result.text ?? '',
                mtimeMs: result.mtimeMs ?? 0,
                reloadedAt: Date.now(),
                error: null,
              },
            },
          }));
        });
      }
    });

    // What the monitor has already worked out, then every change it notices. A
    // window that opens late is as informed as one that was there all along.
    window.api.analysis.live().then((live) => {
      if (live && Object.keys(live).length) {
        set((state) => ({ analysisBySession: { ...live, ...state.analysisBySession } }));
      }
    });
    window.api.analysis.onChanged(({ sessionId, verdict }) => {
      set((state) => ({ analysisBySession: { ...state.analysisBySession, [sessionId]: verdict } }));
    });

    // A working tree changes under the app constantly — a session runs `git add`,
    // a build writes a file, a checkout swaps a branch. The panel follows.
    window.api.git.onChanged(({ root, kind }) => {
      // `noise` is churn inside a build folder: real to the tree, nothing git
      // should be asked about.
      if (kind === 'noise' || !get().repos[root]) return;
      // A change inside `.git` moved the repository itself, so the history and
      // the branch list are stale too; a change in the tree only moved the files.
      get().refreshRepo(root, kind === 'git' ? 'all' : 'status');
    });

    /**
     * And so does the tree.
     *
     * Until now the only thing that noticed a file changing was the poll over
     * files somebody had already opened — so a process writing into the folder
     * added files the tree never showed, renamed things it went on listing under
     * the old name, and deleted things that stayed. The folder itself is watched
     * now, and every listing under it that is being shown is read again.
     *
     * Only the folders already in the cache: those are the ones on screen or
     * recently on screen, and re-reading a folder nobody has opened would be
     * work done for nobody.
     */
    window.api.files.onTreeChanged(({ root, dirs, structural }) => {
      // Only contents changed, or only `.git`: no listing on screen is different.
      if (structural === false || (Array.isArray(dirs) && dirs.length === 0)) return;
      // The folders that changed, when the watcher could say; otherwise all of them.
      const touched = Array.isArray(dirs) ? new Set(dirs.map((dir) => dir.replace(/\/$/, ''))) : null;
      const inside = `${root.replace(/\/$/, '')}/`;
      /*
       * Read again only what is on screen: a panel's root and the folders
       * expanded in it. Every folder ever opened stayed in the cache, so a long
       * session re-read dozens of collapsed folders on each save. Those are
       * dropped instead, and whoever wants one next reads it fresh.
       */
      const shown = new Set<string>();
      for (const panel of Object.values(get().panels)) {
        if (panel.kind !== 'files') continue;
        if (panel.root) shown.add(panel.root);
        for (const dir of panel.expanded) shown.add(dir);
      }
      const dropped: string[] = [];
      for (const dir of Object.keys(get().dirs)) {
        if (dir !== root && !dir.startsWith(inside)) continue;
        if (touched && !touched.has(dir.replace(/\/$/, ''))) continue;
        if (shown.has(dir) || dir === root) get().loadDir(dir);
        else if (!readingDirs.has(dir)) dropped.push(dir);
      }
      if (dropped.length) {
        set((prev) => {
          const dirs = { ...prev.dirs };
          for (const dir of dropped) delete dirs[dir];
          return { dirs };
        });
      }
    });

    // What is installed decides what a file opens as, so it is read before the
    // first folder is drawn and followed from then on.
    window.api.extensions.list().then((state) => get().takeExtensions(state));
    window.api.extensions.onChanged((state) => get().takeExtensions(state));

    // Groups and the session roster belong to the workspace, not to this window.
    window.api.groups.list().then((groups) => set({ groups }));
    window.api.groups.onChanged((groups) => set({ groups }));

    // A session can be ended from another window; the one holding it has to let go.
    window.api.sessions.onStopped(({ sessionId }) => {
      if (get().sessions[sessionId]) get().closeSession(sessionId);
    });

    window.api.pty.onCwd((changes) => {
      set((state) => {
        let sessions = state.sessions;
        for (const { id, cwd, foreground, command } of changes) {
          const sessionId = ptyIndex.get(id);
          const session = sessions[sessionId ?? ''];
          if (!sessionId || !session) continue;

          const movedTo = cwd && cwd !== session.cwd ? cwd : null;
          if (!movedTo && session.foreground === foreground && session.lastCommand === (command ?? session.lastCommand)) {
            continue;
          }

          if (sessions === state.sessions) sessions = { ...sessions };
          sessions[sessionId] = {
            ...session,
            foreground,
            // Remembered here as well as in the database, so the offer after a
            // restart and the menu entry both have something to name.
            ...(command ? { lastCommand: command } : {}),
            ...(movedTo ? { cwd: movedTo } : {}),
          };
          // The database is what the next launch restores from, so where the
          // session moved to has to reach it, not just the screen.
          if (movedTo) window.api.history.updateCwd(sessionId, movedTo);
        }
        return sessions === state.sessions ? state : { sessions };
      });
      schedulePersist(get);
    });

    window.api.pty.onAdopted(({ sessionId, claudeSessionId }) => {
      set((state) =>
        state.sessions[sessionId]
          ? {
              sessions: {
                ...state.sessions,
                [sessionId]: { ...state.sessions[sessionId], claudeSessionId, recording: true },
              },
            }
          : state,
      );
      schedulePersist(get);
    });

    window.api.pty.onAutopilot(({ sessionId, on, state, asking }) => {
      set((prev) =>
        prev.sessions[sessionId]
          ? {
              sessions: {
                ...prev.sessions,
                [sessionId]: {
                  ...prev.sessions[sessionId],
                  autopilot: on,
                  autopilotState: state,
                  autopilotAsking: asking ?? null,
                  // A session that needs you is worth a mark in the tab strip even
                  // when you are looking at another pane.
                  unread:
                    state === 'waiting-for-you'
                      ? leafOfTab(get().layout, sessionId)?.active !== sessionId
                      : prev.sessions[sessionId].unread,
                },
              },
            }
          : prev,
      );
    });

    window.api.pty.onExit(({ id, exitCode }) => {
      const sessionId = ptyIndex.get(id);
      if (!sessionId) return;
      ptyIndex.delete(id);
      announce(
        sessionId,
        `\r\n\x1b[38;5;244m── session ended (exit ${exitCode}) · Cmd+R to restart ──\x1b[0m\r\n`,
      );
      set((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: state.sessions[sessionId]
            ? { ...state.sessions[sessionId], status: 'exited', exitCode, busy: false }
            : state.sessions[sessionId],
        },
      }));
    });

    // Bring the saved workspace back to life: same panes, same profiles, fresh processes.
    // Docked sessions are restored exactly like the ones in panes: they are still
    // running work, and the only difference is that no pane is showing them.
    const wanted = new Set([
      ...allTabs(baseLayout),
      ...baseMinimized.map((entry) => entry.sessionId),
      ...baseSections.flatMap((entry) => entry.tabs),
    ]);
    const restorable = (saved.sessions || []).filter((s) => wanted.has(s.id));
    if (restorable.length) {
      for (const descriptor of restorable) {
        const profile =
          profiles.find((p) => p.id === descriptor.profileId) ?? profiles[0];

        /*
         * A session that was put down stays down.
         *
         * Its tab comes back and its conversation is still there, but starting
         * it would be the app undoing the one thing pausing was for. It sits as
         * a tab until somebody picks it up.
         */
        if (descriptor.paused) {
          set((state) => ({
            sessions: {
              ...state.sessions,
              [descriptor.id]: {
                id: descriptor.id,
                profileId: profile?.id ?? descriptor.profileId,
                kind: descriptor.kind,
                cwd: descriptor.cwd,
                startCwd: descriptor.startCwd ?? descriptor.cwd,
                customTitle: descriptor.customTitle ?? null,
                title: descriptor.customTitle ?? '',
                claudeSessionId: descriptor.claudeSessionId ?? null,
                groupId: descriptor.groupId ?? null,
                color: descriptor.color ?? null,
                fontSize: descriptor.fontSize ?? null,
                autopilot: false,
                autopilotState: 'off',
                autopilotAsking: null,
                handoffFrom: null,
                ptyId: null,
                pid: null,
                status: 'paused',
                exitCode: null,
                unread: false,
                busy: false,
                createdAt: Date.now(),
              } as Session,
            },
          }));
          continue;
        }

        await spawnInto(set, get, {
          sessionId: descriptor.id,
          profile,
          kind: descriptor.kind,
          cwd: descriptor.cwd,
          startCwd: descriptor.startCwd,
          customTitle: descriptor.customTitle,
          groupId: descriptor.groupId ?? null,
          color: descriptor.color ?? null,
          fontSize: descriptor.fontSize ?? null,
          autopilot: descriptor.autopilot ?? false,
          // Pick the same conversation back up. The main process falls back to a
          // fresh one if no transcript was ever written for it.
          ...(descriptor.claudeSessionId && descriptor.kind === 'claude'
            ? { resumeSessionId: descriptor.claudeSessionId }
            : {}),
          handoffFrom: descriptor.handoffFrom ?? null,
          lastCommand: descriptor.lastCommand ?? null,
          resumeCommand: descriptor.resumeCommand ?? false,
        });

        /*
         * What it was running. Started again only if this session was told to;
         * otherwise it is offered, because the app cannot tell `npm run local`
         * from a migration and should not guess which one it is looking at.
         */
        // Never into a Claude session: its launch line is its own, and a line
        // typed into it lands in the conversation as a message. Rows written
        // before that was enforced at the source are still on disk.
        const line = descriptor.kind === 'claude' ? '' : descriptor.lastCommand?.trim();
        if (line) {
          if (descriptor.resumeCommand) {
            // After the shell has drawn its prompt; a line typed before that is
            // typed into nothing.
            window.setTimeout(() => get().runCommandIn(descriptor.id, line), 2500);
          } else {
            set((state) =>
              state.sessions[descriptor.id]
                ? {
                    sessions: {
                      ...state.sessions,
                      [descriptor.id]: { ...state.sessions[descriptor.id], offerCommand: line },
                    },
                  }
                : state,
            );
          }
        }
      }
      const alive = new Set([...Object.keys(get().sessions), ...Object.keys(get().panels)]);
      set((state) => ({
        layout: keepOnly(state.layout, alive),
        // The dock is pruned by the same rule as the panes: an entry whose session
        // never came back is a button with nothing behind it.
        minimized: state.minimized.filter((entry) => alive.has(entry.sessionId)),
        minimizedSections: state.minimizedSections
          .map((entry) => ({ ...entry, tabs: entry.tabs.filter((tab) => alive.has(tab)) }))
          .filter((entry) => entry.tabs.length > 0),
      }));
    }

    // A workspace whose tabs are all in the dock is not an empty one, and giving
    // it an unasked-for session would be a surprise on top of a restart.
    // Re-open the folders the panels had, the files they were showing, and ask
    // git again for anything a Git tab was looking at.
    for (const any of Object.values(get().panels)) {
      // A restored panel on a folder follows it again, the way it did when
      // it was opened; see `openExtensionView`.
      // The extension list may not have arrived yet, so what tells a folder
      // from a cluster here is the root itself: a folder is a path.
      if (any.kind === 'extension' && any.root?.startsWith('/')) followTree(any.id, any.root);
      const panel = asFilePanel(any);
      if (!panel) continue;
      if (panel.gitRoot) get().refreshRepo(panel.gitRoot, 'all');
      if (panel.root) followTree(panel.id, panel.root);
      if (panel.root) void get().followFolderGit(panel.id).catch(() => {});
      for (const dir of panel.expanded) get().loadDir(dir);
      /*
       * The Git tab's id is not a file. It used to be reopened as one — a
       * buffer read from a path called "::git", a tab with that name, saved
       * again and back after every restart — so it is dropped from what was
       * open, the files are reopened, and whatever was in front is put back in
       * front last (opening a file brings it forward, so order matters).
       */
      const files = panel.open.filter((file) => file !== GIT_TAB);
      if (files.length !== panel.open.length) get().patchPanel(panel.id, { open: files });
      for (const file of files) get().openFile(panel.id, file);
      if (panel.active) get().setActiveFile(panel.id, panel.active);
    }

    if (
      !allTabs(get().layout).length &&
      !get().minimized.length &&
      !get().minimizedSections.length &&
      profiles.length
    ) {
      await get().newSession({ kind: 'claude' });
    }

    /*
     * Nothing unsaved goes quietly.
     *
     * Editor buffers live in memory and are never persisted, so quitting with
     * an edited file open lost it with no prompt of any kind — and there was no
     * `beforeunload` anywhere in the app. The browser shows its own wording; all
     * this does is say there is something to lose.
     */
    window.addEventListener('beforeunload', (event) => {
      const unsaved = Object.values(get().buffers).filter((buffer) => buffer.text !== buffer.savedText);
      if (!unsaved.length) return;
      event.preventDefault();
      event.returnValue = '';
    });
    /*
     * And the main process is told how many, as it changes. Electron shows no
     * dialog for a refused unload: a quit went through ending every session
     * and closing the database, and only then met the refusal — a window left
     * standing over an app that was already gone. Knowing the count, the quit
     * asks first.
     */
    let saidUnsaved = '';
    let countedBuffers: State['buffers'] | null = null;
    let countedStyle: unknown = null;
    useStore.subscribe((state) => {
      // Every store update lands here; the count only moves with the buffers or the style.
      if (state.buffers === countedBuffers && state.settings.codeStyle === countedStyle) return;
      countedBuffers = state.buffers;
      countedStyle = state.settings.codeStyle;
      let count = 0;
      for (const buffer of Object.values(state.buffers)) if (buffer.text !== buffer.savedText) count += 1;
      // With Auto save on, a quit saves them without asking.
      const autoSave = (state.settings.codeStyle?.autoSave ?? 'afterDelay') !== 'off';
      const said = `${count}:${autoSave}`;
      if (said === saidUnsaved) return;
      saidUnsaved = said;
      window.api.system.unsaved(count, autoSave);
    });
    window.api.system.onSaveAll(() => get().saveAllBuffers());

    /*
     * The limits on what the sessions take of the machine. The main process
     * measures; this window decides about its own sessions, because only it
     * knows which of them are on screen.
     */
    let holdingCpu = false;
    let saidStuck = 0;
    if ((settings.limitCores ?? -1) < 0 || (settings.limitMemoryGb ?? -1) < 0) {
      // Never chosen: the default share of this machine, from here on a setting like any other.
      void window.api.resources.machine().then((machine) => {
        const share = defaultLimits(machine);
        const now = get().settings;
        get().updateSettings({
          limitCores: (now.limitCores ?? -1) < 0 ? share.limitCores : now.limitCores,
          limitMemoryGb: (now.limitMemoryGb ?? -1) < 0 ? share.limitMemoryGb : now.limitMemoryGb,
        });
      });
    } else {
      void window.api.resources.limits({ cores: settings.limitCores, memoryGb: settings.limitMemoryGb });
    }
    window.api.resources.onUsage((usage) => {
      const state = get();
      set({ resourceUsage: usage, resourceHistory: [...state.resourceHistory.slice(-59), usage.used] });
      const away = new Set([...state.minimized.map((m) => m.sessionId), ...state.minimizedSections.flatMap((m) => m.tabs)]);
      const front = new Set(allLeaves(state.layout).map((leaf) => leaf.active).filter(Boolean) as string[]);
      // A terminal drawn inside a panel is on screen when its panel is.
      for (const id of [...front]) for (const inside of sessionsShownIn(state.panels[id])) front.add(inside);
      const decided = governResources(
        usage,
        Object.values(state.sessions).map((s) => ({
          id: s.id,
          ptyId: s.ptyId,
          kind: s.kind,
          running: s.status === 'running',
          visible: front.has(s.id) && !away.has(s.id),
          busy: s.busy,
        })),
        holdingCpu,
      );
      holdingCpu = decided.holding;
      window.api.resources.hold(decided.hold);
      for (const id of decided.pause) void get().pauseSession(id, 'cap');
      // Said once in a while, where it will be read: nothing more can be given back without touching what is on screen.
      if (decided.stuck && Date.now() - saidStuck > 10 * 60_000 && state.activeSessionId) {
        saidStuck = Date.now();
        const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
        announce(state.activeSessionId, `\r\n\x1b[38;5;244m── the sessions hold ${gb(usage.used.memoryBytes)} GB, over your limit of ${gb(usage.limits.memoryBytes)} GB; what is left is on screen or mid-turn, so nothing more was paused ──\x1b[0m\r\n`);
      }
    });

    /*
     * The Groups menu is the app's own menu bar, which the main process draws:
     * it is told the groups and what each holds, when that changes and not
     * for every keystroke that moves anything else in the store.
     */
    let saidGroups = '';
    let toldFrom: unknown[] = [];
    const sayGroups = (state: State) => {
      const from = [state.groups, state.sessions, state.activeSessionId, state.homedir];
      if (from.every((one, i) => one === toldFrom[i])) return;
      toldFrom = from;
      const list = state.groups.map((group) => ({
        id: group.id,
        name: group.name,
        sessions: Object.values(state.sessions)
          .filter((session) => session.groupId === group.id)
          .map((session) => ({ id: session.id, name: sessionLabel(session, state.homedir), front: session.id === state.activeSessionId })),
      }));
      const text = JSON.stringify(list);
      if (text === saidGroups) return;
      saidGroups = text;
      window.api.system.groups(list);
    };
    useStore.subscribe(sayGroups);
    sayGroups(get());

    window.api.history.setRecordDefault(settings.recordConversations);
    window.api.history.setRetention(settings.conversationRetentionDays ?? null);
    get().refreshAllAuth();
    // Asked again now and then, not only at startup. This runs while a restored
    // workspace is spawning every one of its sessions, and a check that loses
    // that race used to leave the account marked signed out for the life of the
    // window — with the usage gauge and panel blank and no way to retry.
    window.setInterval(() => get().refreshAllAuth(true), AUTH_RECHECK_EVERY);
    get().refreshSessionSizes();
    window.setInterval(() => get().refreshSessionSizes(), 20000);
  },

  async newSession(options = {}) {
    const state = get();
    const profile =
      state.profiles.find((p) => p.id === options.profileId) ??
      state.profiles.find((p) => p.id === state.settings.defaultProfileId) ??
      state.profiles[0];
    if (!profile) return null;

    const sessionId = crypto.randomUUID();
    const cwd = options.cwd || profile.cwd || state.homedir;
    const kind = options.kind || 'claude';


    const targetLeafId = options.leafId || state.activeLeafId || allLeaves(state.layout)[0]?.id;
    const side = options.side || 'center';

    // A fresh session gets a name of its own; a continued or carried-over one keeps
    // the name it already had.
    const title =
      options.title ??
      (options.resumeSessionId
        ? null
        : generateSessionName(Object.values(state.sessions).map((s) => s.customTitle)));

    /*
     * Ask, when there is something to ask about.
     *
     * Only for a session somebody asked for, only when no name was handed in,
     * and only while the setting says so. The generated name is what the field
     * is filled with, so the fastest way through is the key you were already
     * going to press — and what it produces is what the app would have chosen
     * anyway.
     *
     * Asked *before* anything is put in the layout. It used to insert the tab
     * first, so pressing Escape left a tab id in the tree with no session and
     * no panel behind it: nothing to draw, and a pane that could not be closed,
     * filled or pruned because it counted as holding one tab. Confirming was no
     * better — it started again with a new id and left the first one in the
     * strip for ever.
     *
     * It returns null here, which every caller of `newSession` already handles:
     * a session that could not be started returns null too, and none of them
     * does anything with the id but focus it, which `confirmNewSession` does.
     */
    if (options.ask && !options.title && !options.resumeSessionId && state.settings.askSessionName) {
      set({ pendingSession: { suggested: title ?? '', cwd, options: { ...options, ask: false } } });
      return null;
    }

    set((prev) => {
      let layout = prev.layout;
      const target = landingLeaf(layout, targetLeafId);
      if (!target) {
        const leaf = makeLeaf([sessionId]);
        return { layout: leaf, activeLeafId: leaf.id };
      }
      if (side === 'center') {
        layout = insertTab(layout, target, sessionId);
        return { layout, activeLeafId: target };
      }
      const direction = side === 'left' || side === 'right' ? 'row' : 'column';
      const result = splitLeaf(layout, target, direction, sessionId);
      // A maximized pane covers the whole workspace, so a new pane behind it would
      // be invisible and splitting would look broken. Creating one leaves zoom.
      return { layout: result.root, activeLeafId: result.leafId, zoomedLeafId: null };
    });

    await spawnInto(set, get, {
      sessionId,
      profile,
      kind,
      cwd,
      customTitle: title,
      resumeSessionId: options.resumeSessionId,
      forkFrom: options.forkFrom,
      resumedFrom: options.resumedFrom,
      groupId: options.groupId ?? null,
      handoffFrom: options.handoffFrom ?? null,
    });
    if (options.focus !== false) get().focusSession(sessionId);
    schedulePersist(get);
    return sessionId;
  },

  closeSession(sessionId) {
    const session = get().sessions[sessionId];
    /*
     * Nothing goes on naming it. `activeSessionId` survived a close, so opening
     * the monitor with no argument pointed it at a session that was gone.
     */
    if (get().activeSessionId === sessionId) set({ activeSessionId: null });
    if (session?.ptyId) {
      window.api.pty.kill(session.ptyId);
      ptyIndex.delete(session.ptyId);
    }
    disposeTerminal(sessionId);
    outputTails.delete(sessionId);
    window.clearTimeout(busyTimers.get(sessionId));
    busyTimers.delete(sessionId);
    // Closing a sign-in tab means the sign-in was abandoned; stop polling for it.
    if (session?.kind === 'login') {
      window.clearInterval(loginPolls.get(session.profileId));
      loginPolls.delete(session.profileId);
    }
    // What a slip of ⌘W took can be asked back; a sign-in tab is not something to return to.
    if (session && session.kind !== 'login') {
      closedLately.push(sessionId);
      if (closedLately.length > 20) closedLately.shift();
    }
    // The conversation is kept so the session can be picked up again later.
    window.api.context.release(sessionId);
    window.api.history.endSession(sessionId, session?.exitCode ?? null);
    set((state) => {
      const sessions = { ...state.sessions };
      delete sessions[sessionId];
      const holder = panelHolding(state.panels, sessionId);
      let panels = state.panels;
      if (holder) {
        // It was a panel's own: the panel stops pointing at a session that is gone.
        const panel = state.panels[holder.panelId] as ExtensionViewPanel;
        const byKey = { ...panel.term!.byKey };
        delete byKey[holder.key];
        panels = { ...state.panels, [holder.panelId]: { ...panel, term: { ...panel.term!, byKey } } };
      }
      const layout = removeTab(state.layout, sessionId);
      const leaves = allLeaves(layout);
      const activeLeafId = leaves.some((l) => l.id === state.activeLeafId)
        ? state.activeLeafId
        : (leaves[0]?.id ?? '');
      return {
        sessions,
        panels,
        layout,
        activeLeafId,
        zoomedLeafId: leaves.some((l) => l.id === state.zoomedLeafId) ? state.zoomedLeafId : null,
        // A closed tab leaves the dock as well, or it stays there as a button
        // pointing at a session that is gone.
        minimized: state.minimized.filter((entry) => entry.sessionId !== sessionId),
        minimizedSections: state.minimizedSections
          .map((entry) => ({ ...entry, tabs: entry.tabs.filter((tab) => tab !== sessionId) }))
          .filter((entry) => entry.tabs.length > 0),
      };
    });
    schedulePersist(get);
  },

  /**
   * Start a session again.
   *
   * Two doors, and the difference is the whole point. By default it resumes the
   * conversation — Claude comes back with the thing itself, which no summary can
   * match. `fresh` is the other case: a session whose context has grown until
   * carrying it is the problem, or one whose conversation cannot be resumed at
   * all. That one starts a new conversation and opens it with the brief the
   * monitor has been keeping, which arrives once Claude is up and waiting.
   */
  async restartSession(sessionId, { fresh = false } = {}) {
    const state = get();
    const session = state.sessions[sessionId];
    if (!session) return;

    // Asked for before anything is killed: once the session is gone its
    // transcript may be unreadable, and the answer would arrive too late.
    const brief = fresh && session.kind === 'claude' ? await window.api.analysis.brief(sessionId) : null;

    // Everything measured about this session belongs to the conversation being
    // left behind. Kept even for the few seconds until the next sweep, it would
    // report the old session's trouble as the new one's.
    if (fresh) {
      window.api.analysis.forget(sessionId);
      set((prev) => {
        const analysisBySession = { ...prev.analysisBySession };
        const adviceBySession = { ...prev.adviceBySession };
        delete analysisBySession[sessionId];
        delete adviceBySession[sessionId];
        return { analysisBySession, adviceBySession };
      });
    }
    if (session.ptyId) {
      window.api.pty.kill(session.ptyId);
      ptyIndex.delete(session.ptyId);
    }
    getTerminal(sessionId)?.term.reset();
    const profile = state.profiles.find((p) => p.id === session.profileId) ?? state.profiles[0];
    await spawnInto(set, get, {
      sessionId,
      profile,
      kind: session.kind,
      cwd: session.cwd || session.startCwd,
      customTitle: session.customTitle,
      startCwd: session.startCwd,
      // What the tab was given stays the tab's: a restart rebuilt the record from nothing, and the group, the colour,
      // the text size and autopilot went with it — then were saved that way.
      groupId: session.groupId,
      color: session.color,
      fontSize: session.fontSize,
      autopilot: session.autopilot,
      lastCommand: session.lastCommand,
      resumeCommand: session.resumeCommand,
      record: session.recording,
      // Pick the conversation back up instead of throwing it away — unless the
      // whole point of this restart was to leave it behind.
      ...(!fresh && session.claudeSessionId && session.kind === 'claude'
        ? { resumeSessionId: session.claudeSessionId }
        : {}),
      handoffFrom: session.handoffFrom,
    });
    get().focusSession(sessionId);

    // Delivered through the same queue as a message between sessions, so it
    // lands when Claude is at its prompt rather than into whatever it is
    // printing while it starts up.
    if (brief?.text) window.api.analysis.handOver(sessionId, brief.text);
  },

  /**
   * Put a session down without losing it.
   *
   * Worth being exact about what this can and cannot do. A turn that is already
   * in flight cannot be frozen and continued from the same word — there is no
   * such thing to ask for. What happens instead is that Claude is interrupted
   * the way pressing Escape interrupts it, the conversation is written down as
   * it stands, and the process is stopped. Picking it up again resumes that
   * conversation: everything said, every file already written, every command
   * already run. The one thing that does not survive is a turn that was
   * half-spoken, and that turn is stopped on purpose rather than lost.
   *
   * What it buys is real: a paused session holds no process. Twenty sessions
   * are several gigabytes of Claude that a paused one gives back, and it stops
   * being something to keep an eye on.
   */
  async pauseSession(sessionId, by = 'user') {
    const session = get().sessions[sessionId];
    if (!session || session.status === 'paused') return;

    // Whether Claude was in the middle of a turn: only then is there anything to interrupt.
    const working = Boolean(session.busy);
    set((state) => ({
      sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], busy: false } },
    }));
    announce(sessionId, working
      ? `\r\n\x1b[38;5;244m── pausing: interrupting, then writing down where it got to ──\x1b[0m\r\n`
      : `\r\n\x1b[38;5;244m── pausing: writing down where it got to ──\x1b[0m\r\n`);

    const result = await window.api.session.pause(sessionId, session.ptyId ?? null, { working });
    if (session.ptyId) ptyIndex.delete(session.ptyId);
    // Pausing interrupts Claude and writes down where it got to, which takes
    // seconds — long enough to close the tab in. Spreading a record that is not
    // there any more would put back a session made of four fields.
    if (!get().sessions[sessionId]) return;

    set((state) => ({
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...state.sessions[sessionId],
          status: 'paused',
          ptyId: null,
          pid: null,
          busy: false,
          pausedBy: by,
          pauseWhenIdle: false,
          // Kept, because it is the whole of what makes picking it up possible.
          claudeSessionId: result?.conversation ?? state.sessions[sessionId].claudeSessionId,
        },
      },
    }));
    announce(
      sessionId,
      `\x1b[38;5;244m── paused. Nothing was lost; pick it up from the tab's menu ──\x1b[0m\r\n`,
    );
    schedulePersist(get);
  },

  /**
   * Pick a paused session up again.
   *
   * The same act as restarting one that kept its conversation, which is code
   * that already exists and is already trusted — so this is that, plus handing
   * back what it was in the middle of, since a resumed conversation knows what
   * was said but not which of it was still outstanding.
   */
  async resumeSession(sessionId) {
    const session = get().sessions[sessionId];
    if (!session || session.status !== 'paused') return;

    const profile = get().profiles.find((p) => p.id === session.profileId) ?? get().profiles[0];
    if (!profile) return;
    set((state) => ({ sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], pausedBy: null, pauseWhenIdle: false } } }));

    getTerminal(sessionId)?.term.reset();
    await spawnInto(set, get, {
      sessionId,
      profile,
      kind: session.kind,
      cwd: session.cwd || session.startCwd,
      customTitle: session.customTitle,
      startCwd: session.startCwd,
      groupId: session.groupId ?? null,
      color: session.color ?? null,
      fontSize: session.fontSize ?? null,
      autopilot: session.autopilot ?? false,
      ...(session.claudeSessionId && session.kind === 'claude'
        ? { resumeSessionId: session.claudeSessionId }
        : {}),
    });
    get().focusSession(sessionId);
    schedulePersist(get);
  },

  async cloneSession(sessionId) {
    const session = get().sessions[sessionId];
    if (!session?.claudeSessionId || session.kind !== 'claude') return null;
    const leaf = leafOfTab(get().layout, sessionId);
    const name = sessionLabel(session, get().homedir);
    return get().newSession({
      profileId: session.profileId,
      kind: 'claude',
      cwd: session.cwd,
      leafId: leaf?.id,
      // Beside the original, so the two can be read side by side.
      side: 'right',
      title: `${name} · clone`,
      forkFrom: session.claudeSessionId,
      resumedFrom: sessionId,
      groupId: session.groupId ?? null,
    });
  },

  async duplicateSession(sessionId) {
    const session = get().sessions[sessionId];
    if (!session) return;
    const leaf = leafOfTab(get().layout, sessionId);
    await get().newSession({
      profileId: session.profileId,
      kind: session.kind,
      cwd: session.cwd,
      leafId: leaf?.id,
      side: 'center',
    });
  },

  renameSession(sessionId, title) {
    set((state) => ({
      sessions: {
        ...state.sessions,
        [sessionId]: { ...state.sessions[sessionId], customTitle: title },
      },
    }));
    // The name has to reach the database too: that is where the workspace is read
    // back from on the next launch, so a rename kept only in memory is lost.
    window.api.history.rename(sessionId, title);
    schedulePersist(get);
  },

  /**
   * Bring a session into view. Coming to one from a list is also a request to use
   * it, so a Claude session found sitting at a bare prompt is started — its Claude
   * having exited is not a state anyone chose to be in.
   */
  focusSession(sessionId, options = {}) {
    set({ activeSessionId: sessionId });
    const session = get().sessions[sessionId];
    if (options.startClaude && session && isIdleClaudeSession(session)) {
      get().runClaudeIn(sessionId);
    }

    const leaf = leafOfTab(get().layout, sessionId);
    set((state) => ({
      layout: leaf ? setActiveTab(state.layout, leaf.id, sessionId) : state.layout,
      activeLeafId: leaf?.id ?? state.activeLeafId,
      sessions: state.sessions[sessionId]
        ? { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], unread: false } }
        : state.sessions,
    }));
    // Let the pane mount before handing it the caret.
    requestAnimationFrame(() => focusTerminal(sessionId));
    schedulePersist(get);
  },

  setActiveLeaf(leafId) {
    // Moving to another pane while one is maximized shows the one you moved to.
    const active = findLeaf(get().layout, leafId)?.active ?? null;
    set((state) => ({
      activeLeafId: leafId,
      activeSessionId: active,
      zoomedLeafId: state.zoomedLeafId && state.zoomedLeafId !== leafId ? leafId : state.zoomedLeafId,
    }));
    if (active) requestAnimationFrame(() => focusTerminal(active));
  },

  moveTab(tabId, targetLeafId, side, index) {
    set((state) => {
      const layout = dropTab(state.layout, tabId, targetLeafId, side, index);
      const leaf = leafOfTab(layout, tabId);
      return {
        layout,
        activeLeafId: leaf?.id ?? state.activeLeafId,
        zoomedLeafId: side === 'center' ? state.zoomedLeafId : null,
      };
    });
    get().reconcileGroup(tabId);
    get().focusSession(tabId);
    schedulePersist(get);
  },

  reorderTab(tabId, targetLeafId, index) {
    set((state) => {
      const selected = findLeaf(state.layout, targetLeafId)?.active ?? tabId;
      const moved = insertTab(removeTab(state.layout, tabId), targetLeafId, tabId, index, false);
      return { layout: setActiveTab(moved, targetLeafId, selected) };
    });
    get().reconcileGroup(tabId);
    schedulePersist(get);
  },

  /** Splitting makes room; what goes in it is the next decision, not this one. */
  async splitActive(direction) {
    const state = get();
    const leaf = findLeaf(state.layout, state.activeLeafId) ?? allLeaves(state.layout)[0];
    if (!leaf) return;
    set((prev) => {
      const result = splitEmpty(prev.layout, leaf.id, direction);
      return { layout: result.root, activeLeafId: result.leafId, zoomedLeafId: null };
    });
    schedulePersist(get);
  },

  /** Undo a split. Only for a pane with nothing in it; sessions are closed one by one. */
  closePane(leafId) {
    const leaf = findLeaf(get().layout, leafId);
    if (!leaf || leaf.tabs.length) return;
    set((state) => {
      const layout = closePane(state.layout, leafId);
      const leaves = allLeaves(layout);
      return {
        layout,
        activeLeafId: leaves.some((l) => l.id === state.activeLeafId)
          ? state.activeLeafId
          : (leaves[0]?.id ?? ''),
      };
    });
    schedulePersist(get);
  },

  setDraggingPaneId(leafId) {
    set({ draggingPaneId: leafId });
  },

  /**
   * Relocate a section beside another, keeping it one section.
   *
   * The other half of dropping a section: the middle of a pane means "trade
   * places with this", and an edge means "go there". Both are moves of the whole
   * thing — its tabs stay together either way, which is what makes a section a
   * section rather than a pile of tabs.
   */
  moveSection(paneId, targetLeafId, side) {
    if (paneId === targetLeafId) return;
    set((state) => ({ layout: movePane(state.layout, paneId, targetLeafId, side), draggingPaneId: null }));
    // The pane it landed in is a new one; focus whatever is now in front there.
    const moved = get().layout;
    const leaf = allLeaves(moved).find((entry) => entry.active && findLeaf(moved, entry.id));
    if (leaf) set({ activeLeafId: leaf.id });
    schedulePersist(get);
  },

  swapSections(a, b) {
    if (a === b) return;
    set((state) => ({ layout: swapPanes(state.layout, a, b), activeLeafId: b, draggingPaneId: null }));
    schedulePersist(get);
  },

  resizeSplit(splitId, sizes) {
    set((state) => ({ layout: setSizes(state.layout, splitId, sizes) }));
    schedulePersist(get);
  },

  evenSplits() {
    set((state) => ({ layout: evenOut(state.layout) }));
    schedulePersist(get);
  },

  toggleZoom() {
    set((state) => ({
      zoomedLeafId: state.zoomedLeafId ? null : state.activeLeafId,
    }));
  },

  /**
   * The same thing, aimed at a named pane. The title bar's button can only ever
   * mean "whichever pane is active", which is a detour when the section you want
   * to fill the screen is the one already under the pointer.
   */
  toggleZoomOf(leafId) {
    set((state) => ({
      zoomedLeafId: state.zoomedLeafId === leafId ? null : leafId,
      activeLeafId: leafId,
    }));
  },

  /**
   * Set a tab aside. Nothing about the session changes — it keeps running, keeps
   * its conversation, keeps its place in history. What it gives up is its pane,
   * and an emptied pane is pruned, which is how the space goes back to the panes
   * around it.
   */
  /**
   * Set one tab aside, whatever kind it is.
   *
   * Named for sessions because that is what it was first for, but a folder is a
   * tab in the same strip and there is no reason it should be the one thing that
   * can only be closed. Everything below this works on tab ids, so widening the
   * guard is the whole change.
   */
  minimizeSession(sessionId) {
    const state = get();
    if (!state.sessions[sessionId] && !state.panels[sessionId]) return;
    if (state.minimized.some((entry) => entry.sessionId === sessionId)) return;
    const from = leafOfTab(state.layout, sessionId);
    // Once it is out of the layout, the pause policy has its say.
    queueMicrotask(() => pauseMinimized(get, [sessionId]));

    set((prev) => {
      const layout = removeTab(prev.layout, sessionId);
      const leaves = allLeaves(layout);
      return {
        layout,
        minimized: [
          ...prev.minimized,
          {
            sessionId,
            leafId: from?.id ?? null,
            groupId: prev.sessions[sessionId]?.groupId ?? null,
            // Alone in its pane, the pane goes with it: remember beside what, to come back there.
            anchor: from && from.tabs.length === 1 ? placementOf(prev.layout, from.id) : null,
          },
        ],
        activeLeafId: leaves.some((leaf) => leaf.id === prev.activeLeafId)
          ? prev.activeLeafId
          : (leaves[0]?.id ?? ''),
        // The pane may have been the maximized one, and a maximized pane that no
        // longer exists leaves the workspace showing nothing at all.
        zoomedLeafId: leaves.some((leaf) => leaf.id === prev.zoomedLeafId)
          ? prev.zoomedLeafId
          : null,
      };
    });
    schedulePersist(get);
  },

  /**
   * Set a whole section aside, and remember where it was.
   *
   * Not the same as setting its tabs aside one at a time: a section has a place —
   * beside something, on a side, at a width — and keeping that is what makes
   * bringing it back an undo rather than a guess.
   */
  /**
   * Type a command into a session and send it.
   *
   * The Return goes separately, for the reason autopilot learned the hard way: a
   * shell takes the text and the newline in one write as a paste, and anything
   * TUI-shaped in the way swallows it. The pause is what makes it a line.
   */
  runCommandIn(sessionId, command) {
    const line = command.trim();
    if (!line) return;
    get().focusSession(sessionId);
    get().sendInput(sessionId, line);
    window.setTimeout(() => get().sendInput(sessionId, '\r'), 700);
    set((state) =>
      state.sessions[sessionId]
        ? { sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], offerCommand: null } } }
        : state,
    );
  },

  /**
   * Whether this session starts its command again by itself.
   *
   * Per session, and off unless asked: `npm run local` coming back is a
   * convenience, and a migration coming back is a disaster. The app cannot tell
   * them apart, so the person says which is which — once, per session.
   */
  setResumeCommand(sessionId, on) {
    set((state) =>
      state.sessions[sessionId]
        ? { sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], resumeCommand: on } } }
        : state,
    );
    window.api.history.setResumeCommand(sessionId, on);
  },

  dismissCommandOffer(sessionId) {
    set((state) =>
      state.sessions[sessionId]
        ? { sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], offerCommand: null } } }
        : state,
    );
  },

  minimizeSection(leafId) {
    const state = get();
    const leaf = findLeaf(state.layout, leafId);
    if (!leaf || !leaf.tabs.length) return;
    /*
     * The last pane is the workspace itself, so there is nowhere to set it
     * aside to — `closePane` says so by handing the tree straight back. Setting
     * it aside anyway put its tabs in the dock while they were still in the
     * layout, and restoring then spliced a second pane holding the same tabs:
     * two panes claiming one session, two terminal slots fighting over the one
     * xterm, and whichever unmounted last blanked the live terminal in the
     * other. Persisted, so it survived a restart.
     */
    if (closePane(state.layout, leafId) === state.layout) return;

    const place = panePlace(state.layout, leafId);
    // What to call it down there: the group if one owns the whole pane, else
    // whatever is in front of it.
    const owner = state.sessions[leaf.tabs[0]]?.groupId ?? null;
    const whole = owner && leaf.tabs.every((id) => state.sessions[id]?.groupId === owner);
    const group = whole ? state.groups.find((entry) => entry.id === owner) : null;
    const front = leaf.active ?? leaf.tabs[0];
    const label =
      group?.name ??
      state.sessions[front]?.customTitle ??
      state.sessions[front]?.title ??
      panelLabel(state.panels[front]);

    set((prev) => {
      const layout = closePane(prev.layout, leafId);
      const leaves = allLeaves(layout);
      return {
        layout,
        minimizedSections: [
          ...prev.minimizedSections,
          {
            id: crypto.randomUUID(),
            tabs: [...leaf.tabs],
            active: leaf.active,
            anchorTabId: place.anchorTabId,
            anchorTabs: place.anchorTabs,
            side: place.side,
            share: place.share,
            label,
            colour: group?.color ?? prev.sessions[front]?.color ?? null,
            at: Date.now(),
          },
        ],
        activeLeafId: leaves.some((entry) => entry.id === prev.activeLeafId)
          ? prev.activeLeafId
          : (leaves[0]?.id ?? ''),
        zoomedLeafId: leaves.some((entry) => entry.id === prev.zoomedLeafId) ? prev.zoomedLeafId : null,
      };
    });
    schedulePersist(get);
    pauseMinimized(get, [...leaf.tabs]);
  },

  /** Put a section back where it was, with everything it was holding. */
  restoreSection(id) {
    const state = get();
    const section = state.minimizedSections.find((entry) => entry.id === id);
    if (!section) return;

    // Anything closed while it was away simply is not in it any more.
    const alive = section.tabs.filter((tab) => state.sessions[tab] || state.panels[tab]);
    if (!alive.length) {
      set((prev) => ({ minimizedSections: prev.minimizedSections.filter((entry) => entry.id !== id) }));
      return;
    }

    const fallback = state.activeLeafId || allLeaves(state.layout)[0]?.id || '';
    const result = restorePaneAt(
      state.layout,
      alive,
      alive.includes(section.active ?? '') ? section.active : alive[0],
      {
        anchorTabId: section.anchorTabId,
        // Absent on a section set aside before the app knew to remember the
        // whole block; the restore falls back to the single tab in that case.
        anchorTabs: section.anchorTabs ?? [],
        side: section.side,
        share: section.share,
      },
      fallback,
    );

    set((prev) => ({
      layout: result.root,
      activeLeafId: result.leafId,
      minimizedSections: prev.minimizedSections.filter((entry) => entry.id !== id),
      zoomedLeafId: prev.zoomedLeafId ? result.leafId : null,
    }));
    const front = alive.includes(section.active ?? '') ? section.active : alive[0];
    if (front && get().sessions[front]) get().focusSession(front);
    schedulePersist(get);
    resumeRestored(get, alive);
  },

  enforceSessionCap() {
    const state = get();
    const cap = state.settings.maxRunningClaude ?? 0;
    if (!cap) return;
    const running = Object.values(state.sessions).filter((s) => s.kind === 'claude' && (s.status === 'running' || s.status === 'starting'));
    if (running.length <= cap) return;
    const away = new Set([...state.minimized.map((m) => m.sessionId), ...state.minimizedSections.flatMap((m) => m.tabs)]);
    const over = running.length - cap;
    const victims = pickToPause(
      running.map((s) => ({ id: s.id, minimized: away.has(s.id), busy: s.busy, lastActivityAt: lastSeen.get(s.id) ?? s.createdAt })),
      over,
    );
    for (const id of victims) void get().pauseSession(id, 'cap');
    if (victims.length < over) {
      announce(state.activeSessionId ?? running[running.length - 1].id, `\r\n\x1b[38;5;244m── ${running.length - victims.length} Claude sessions running, over your cap of ${cap}; minimize or pause some ──\x1b[0m\r\n`);
    }
  },

  /** Set aside a group wherever its sessions happen to be sitting. */
  minimizeGroup(groupId) {
    for (const sessionId of get().membersOf(groupId)) get().minimizeSession(sessionId);
  },

  /**
   * Open a folder as a tab of its own.
   *
   * It goes into the layout exactly where a new session would, and from that
   * moment the app treats it like any other tab — which is the entire reason it
   * is a tab and not a panel bolted to the side of the window.
   */
  openFilePanel(options = {}) {
    const state = get();
    const session = options.sessionId ? state.sessions[options.sessionId] : null;
    // No root means the folder has not been chosen yet, and the panel opens on a
    // chooser. Opening straight into somebody's home folder is a worse guess than
    // asking, and the folders worth offering are the ones sessions are in.
    const root = options.root || session?.cwd || '';

    const panelId = crypto.randomUUID();
    const panel: FilePanel = {
      id: panelId,
      kind: 'files',
      root,
      followsSessionId: options.sessionId ?? null,
      expanded: root ? [root] : [],
      treeWidth: 236,
      open: [],
      active: null,
      gitOpen: false,
      gitRoot: null,
      gitView: 'changes',
      gitGrouping: 'directory',
      gitCollapsed: [],
      message: '',
      amend: false,
      selectedSha: null,
      selectedPath: null,
      selectedBranch: null,
      terminalId: null,
      terminalOpen: false,
      terminalHeight: 220,
    };

    const targetLeafId = options.leafId || state.activeLeafId || allLeaves(state.layout)[0]?.id;
    const side = options.side || 'center';

    set((prev) => {
      const panels = { ...prev.panels, [panelId]: panel };
      let layout = prev.layout;
      const target = landingLeaf(layout, targetLeafId);
      if (!target) {
        const leaf = makeLeaf([panelId]);
        return { panels, layout: leaf, activeLeafId: leaf.id };
      }
      if (side === 'center') {
        layout = insertTab(layout, target, panelId);
        return { panels, layout, activeLeafId: target };
      }
      const direction = side === 'left' || side === 'right' ? 'row' : 'column';
      const result = splitLeaf(layout, targetLeafId, direction, panelId);
      return { panels, layout: result.root, activeLeafId: result.leafId, zoomedLeafId: null };
    });

    if (root) {
      get().loadDir(root);
      followTree(panelId, root);
      void get().followFolderGit(panelId).catch(() => {});
    }
    schedulePersist(get);
    return panelId;
  },

  /**
   * Open or shut the terminal under a panel's editor.
   *
   * Opening starts a shell in the folder the tree is rooted at — which is the
   * whole point of having it here rather than in a tab of its own: the terminal
   * you want when looking at a folder is the one already standing in it.
   */
  async togglePanelTerminal(panelId) {
    const panel = asFilePanel(get().panels[panelId]);
    if (!panel) return;
    // Opening one waits on a shell being spawned, and until that returns the
    // panel still says it has none. A second press in that gap opens a second
    // shell that nothing points at — a terminal running with no way to see it
    // and no way to stop it.
    if (openingTerminal.has(panelId)) return;

    if (panel.terminalId) {
      get().closeSession(panel.terminalId);
      set((prev) => {
        const current = asFilePanel(prev.panels[panelId]);
        if (!current) return prev;
        return {
          panels: { ...prev.panels, [panelId]: { ...current, terminalId: null, terminalOpen: false } },
        };
      });
      schedulePersist(get);
      return;
    }

    const state = get();
    const profile =
      state.profiles.find((p) => p.id === state.settings.defaultProfileId) ?? state.profiles[0];
    if (!profile) return;

    const sessionId = crypto.randomUUID();
    openingTerminal.add(panelId);
    try {
      // Straight to `spawnInto`, never `newSession`: this session must not go
      // into the layout. It is part of the panel, and a tab appearing for it
      // would be a second copy of the same terminal in a place nobody put it.
      await spawnInto(set, get, {
        sessionId,
        profile,
        kind: 'shell',
        cwd: panel.root || profile.cwd || state.homedir,
        customTitle: 'Terminal',
      });
    } finally {
      openingTerminal.delete(panelId);
    }

    const still = asFilePanel(get().panels[panelId]);
    if (!still) {
      // The panel was closed while the shell was starting. Nothing can reach
      // this one now, so it goes rather than being left running.
      get().closeSession(sessionId);
      return;
    }

    set((prev) => {
      const current = asFilePanel(prev.panels[panelId]);
      if (!current) return prev;
      return {
        panels: { ...prev.panels, [panelId]: { ...current, terminalId: sessionId, terminalOpen: true, ...(inStrip(panelId) ? { dockShown: '@terminal' } : {}) } },
      };
    });
    schedulePersist(get);
  },

  setPanelTerminalHeight(panelId, height) {
    set((prev) => {
      const panel = asFilePanel(prev.panels[panelId]);
      if (!panel) return prev;
      return {
        panels: { ...prev.panels, [panelId]: { ...panel, terminalHeight: Math.round(height) } },
      };
    });
    schedulePersist(get);
  },

  async openPanelSession(panelId, key, options) {
    const held = () => {
      const panel = get().panels[panelId];
      return panel?.kind === 'extension' ? panel : null;
    };
    const panel = held();
    if (!panel) return null;
    const show = (sessionId: string, title: string) =>
      set((prev) => {
        const current = prev.panels[panelId];
        if (current?.kind !== 'extension') return prev;
        const term = current.term ?? { at: key, byKey: {} };
        return { panels: { ...prev.panels, [panelId]: { ...current, term: { at: term.at ?? key, byKey: { ...term.byKey, [key]: { sessionId, open: true, title } } } } } };
      });
    const has = panel.term?.byKey[key];
    if (has && get().sessions[has.sessionId]) {
      show(has.sessionId, has.title);
      return { sessionId: has.sessionId, fresh: false };
    }
    // The same gap a folder's terminal has: a second press while the first is still spawning.
    const opening = `${panelId}\n${key}`;
    if (openingTerminal.has(opening)) return null;
    const state = get();
    const profile =
      state.profiles.find((p) => p.id === options.profileId) ??
      state.profiles.find((p) => p.id === state.settings.defaultProfileId) ??
      state.profiles[0];
    if (!profile) return null;
    const sessionId = crypto.randomUUID();
    openingTerminal.add(opening);
    try {
      // `spawnInto`, never `newSession`: it is part of the panel and must not become a tab.
      await spawnInto(set, get, { sessionId, profile, kind: 'claude', cwd: options.cwd || profile.cwd || state.homedir, customTitle: options.title });
    } finally {
      openingTerminal.delete(opening);
    }
    if (!held()) {
      get().closeSession(sessionId);
      return null;
    }
    show(sessionId, options.title);
    return { sessionId, fresh: true };
  },

  panelSessionAt(panelId, key) {
    set((prev) => {
      const panel = prev.panels[panelId];
      if (panel?.kind !== 'extension') return prev;
      const term = panel.term ?? { at: null, byKey: {} };
      if (term.at === key) return prev;
      return { panels: { ...prev.panels, [panelId]: { ...panel, term: { ...term, at: key } } } };
    });
  },

  showPanelSession(panelId, key, open) {
    set((prev) => {
      const panel = prev.panels[panelId];
      const held = panel?.kind === 'extension' ? panel.term?.byKey[key] : undefined;
      if (panel?.kind !== 'extension' || !panel.term || !held || held.open === open) return prev;
      return { panels: { ...prev.panels, [panelId]: { ...panel, term: { ...panel.term, byKey: { ...panel.term.byKey, [key]: { ...held, open } } } } } };
    });
  },

  closePanelSession(panelId, key) {
    const panel = get().panels[panelId];
    const held = panel?.kind === 'extension' ? panel.term?.byKey[key] : undefined;
    // `closeSession` takes it out of the panel as well.
    if (held) get().closeSession(held.sessionId);
  },

  popPanelSession(panelId, key) {
    const state = get();
    const panel = state.panels[panelId];
    const held = panel?.kind === 'extension' ? panel.term?.byKey[key] : undefined;
    const leaf = leafOfTab(state.layout, panelId);
    if (panel?.kind !== 'extension' || !panel.term || !held || !leaf) return;
    const byKey = { ...panel.term.byKey };
    delete byKey[key];
    set((prev) => ({
      panels: { ...prev.panels, [panelId]: { ...panel, term: { ...panel.term!, byKey } } },
      layout: insertTab(prev.layout, leaf.id, held.sessionId),
    }));
    get().focusSession(held.sessionId);
  },

  setPanelSessionHeight(panelId, height) {
    set((prev) => {
      const panel = prev.panels[panelId];
      if (panel?.kind !== 'extension') return prev;
      return { panels: { ...prev.panels, [panelId]: { ...panel, termHeight: Math.round(height) } } };
    });
    schedulePersist(get);
  },

  closePanel(panelId) {
    const panel = get().panels[panelId];
    if (!panel) return;
    // A pull request's sessions were drawn in this panel and nowhere else.
    if (panel.kind === 'extension') for (const held of Object.values(panel.term?.byKey ?? {})) get().closeSession(held.sessionId);
    // Its terminal goes with it: nothing else can reach that session, so leaving
    // it running would be a shell nobody can see and nobody can stop.
    const shell = asFilePanel(panel)?.terminalId;
    if (shell) get().closeSession(shell);
    followTree(panelId, null);
    followTree(`${panelId}:git`, null);
    // Anything an extension panel was holding open — a port-forward, a followed
    // log — and everything remembered about it by id. A frame being rebuilt is
    // not this; this is the panel itself going.
    forgetPanel(panelId);
    // Its buffers are not closed with it: another panel may be showing the same
    // file, and an unsaved edit must never be discarded by closing a view of it.
    set((prev) => {
      const panels = { ...prev.panels };
      delete panels[panelId];
      const layout = removeTab(prev.layout, panelId);
      const leaves = allLeaves(layout);
      return {
        panels,
        layout,
        activeLeafId: leaves.some((leaf) => leaf.id === prev.activeLeafId)
          ? prev.activeLeafId
          : (leaves[0]?.id ?? ''),
        zoomedLeafId: leaves.some((leaf) => leaf.id === prev.zoomedLeafId) ? prev.zoomedLeafId : null,
        minimized: prev.minimized.filter((entry) => entry.sessionId !== panelId),
      };
    });
    schedulePersist(get);
  },

  /** Bring a panel's tab to the front of its pane. */
  focusPanel(leafId, panelId) {
    set((state) => ({ layout: setActiveTab(state.layout, leafId, panelId), activeLeafId: leafId }));
    schedulePersist(get);
  },

  /**
   * Find the repository a folder is in, and start following it.
   *
   * Done when the folder opens rather than when Git does. The tab is the thing
   * that has to say there is something to commit, and it has to be right before
   * anybody has clicked anything — a badge that only appears once you have
   * already gone looking is a badge that never told you anything.
   *
   * It costs one `rev-parse` per folder, once, and a status read the repository
   * watcher then keeps current.
   */
  async followFolderGit(panelId) {
    const panel = filesPanel(get(), panelId);
    if (!panel?.root) return;

    let gitRoot = panel.gitRoot;
    if (!gitRoot) {
      const found = await window.api.git.call('root', panel.root);
      gitRoot = typeof found?.value === 'string' ? found.value : null;
      // Still here? The folder may have been closed or pointed somewhere else
      // while `rev-parse` was running, and answering for the old one would be
      // worse than not answering.
      const now = filesPanel(get(), panelId);
      if (!now || now.root !== panel.root) return;
      get().patchPanel(panelId, { gitRoot });
    }
    /*
     * Let go of the old repository's watch even when the new folder is not in
     * one. This used to return first, so pointing a panel at a folder outside
     * any repository kept the previous one watched for the life of the panel —
     * and its changes went on waking a refresh nobody was looking at.
     */
    if (!gitRoot) {
      followTree(`${panelId}:git`, null);
      return;
    }

    /*
     * The folder's own tree is already watched, and that is not enough: a commit
     * made in a terminal writes to `.git` and touches nothing under the folder
     * at all. When the folder *is* the repository the one watcher covers both;
     * when it is a directory inside one, the repository gets its own — under a
     * key of its own, so closing the panel releases exactly the two it took.
     */
    followTree(`${panelId}:git`, gitRoot === panel.root ? null : gitRoot);
    get().refreshRepo(gitRoot, 'status');
  },

  /**
   * Open Git as a tab in the content row.
   *
   * It is pointed at the repository the folder is *in*: a session working in
   * `src/state` still wants the whole repository's changes, and a view rooted
   * halfway down one hides things.
   */
  async openGit(panelId) {
    const panel = filesPanel(get(), panelId);
    if (!panel) return;
    let gitRoot = panel.gitRoot;
    if (!gitRoot && panel.root) {
      const found = await window.api.git.call('root', panel.root);
      gitRoot = typeof found.value === 'string' ? found.value : null;
    }
    // A folder with a tool window stripe shows Git as a tab of its strip; the editor keeps its file.
    if (inStrip(panelId)) get().patchPanel(panelId, { gitOpen: true, gitRoot, dockShown: '@git' });
    else get().patchPanel(panelId, { gitOpen: true, gitRoot, active: GIT_TAB });
    if (gitRoot) get().refreshRepo(gitRoot, 'all');
  },

  /** Close it, and land back on whatever file was open behind it. */
  closeGit(panelId) {
    const panel = filesPanel(get(), panelId);
    if (!panel) return;
    get().patchPanel(panelId, {
      gitOpen: false,
      active: panel.active === GIT_TAB ? (panel.open[panel.open.length - 1] ?? null) : panel.active,
    });
  },

  setGitView(panelId, view) {
    const panel = filesPanel(get(), panelId);
    if (!panel) return;
    get().patchPanel(panelId, { gitView: view });
    // Each view is a different question for git; ask it when it is opened rather
    // than keeping all three answers fresh for a panel nobody is looking at.
    if (panel.gitRoot) {
      get().refreshRepo(panel.gitRoot, view === 'history' ? 'graph' : view === 'branches' ? 'refs' : 'status');
    }
  },

  patchPanel(panelId, patch) {
    set((prev) => {
      const panel = filesPanel(prev, panelId);
      return panel ? { panels: { ...prev.panels, [panelId]: { ...panel, ...patch } } } : prev;
    });
    schedulePersist(get);
  },

  /**
   * Ask git again.
   *
   * Always after a verb, and on opening a view — never trusting the last answer,
   * because a session in the same folder commits and branches without telling
   * anyone, and a panel showing a stale picture is worse than a slow one.
   */
  async refreshRepo(root, what = 'status') {
    if (!root) return;
    // Somebody is already reading this one; ride along with it, and make sure
    // what is being asked for now happens once it lands. See `readingRepo`.
    const waiting = readingRepo.get(root);
    if (waiting) {
      waiting.queued = covering(waiting.queued, what);
      return waiting.running;
    }
    const turn: { running: Promise<void>; queued: RepoRead | null } = { running: Promise.resolve(), queued: null };
    readingRepo.set(root, turn);
    turn.running = (async () => {
      let next: RepoRead | null = what;
      while (next) {
        const now: RepoRead = next;
        turn.queued = null;
        await readRepo(now);
        next = turn.queued;
      }
      readingRepo.delete(root);
    })();
    return turn.running;

    async function readRepo(wanted: RepoRead) {
      const base: RepoState = get().repos[root] ?? {
        loading: false, error: null, branch: null, upstream: null, ahead: 0, behind: 0,
        detached: false, files: [], merge: null, operation: null, counted: true, commits: [], graphWidth: 1, current: null,
        local: [], remote: [], tags: [], stashes: [], busy: null, notice: null,
      };
      // Loading is shown for a first read only. A refresh of a repository
      // already on screen marked it and unmarked it again, redrawing every
      // view of git twice for a flag that blinked.
      if (!get().repos[root]) set((prev) => ({ repos: { ...prev.repos, [root]: { ...base, loading: true } } }));

      const wants = (kind: string) => wanted === 'all' || wanted === kind;
      const [status, graph, refs] = await Promise.all([
        wants('status') ? window.api.git.call('status', root) : Promise.resolve(null),
        wants('graph') ? window.api.git.call('graph', root, { limit: 200 }) : Promise.resolve(null),
        wants('refs') ? window.api.git.call('refs', root) : Promise.resolve(null),
      ]);

      set((prev) => {
        const current = prev.repos[root] ?? base;
        const error = [status, graph, refs].find((r) => r && !r.ok)?.error ?? null;
        const next: RepoState = {
              ...current,
              loading: false,
              error,
              ...(status?.ok
                ? {
                    branch: status.branch ?? null,
                    upstream: status.upstream ?? null,
                    ahead: status.ahead ?? 0,
                    behind: status.behind ?? 0,
                    detached: status.detached ?? false,
                    files: status.files ?? [],
                    merge: status.merge ?? null,
                    operation: status.operation ?? null,
                    counted: status.counted !== false,
                  }
                : {}),
              ...(graph?.ok ? { commits: graph.commits ?? [], graphWidth: graph.width ?? 1 } : {}),
              ...(refs?.ok
                ? {
                    current: refs.current ?? null,
                    local: refs.local ?? [],
                    remote: refs.remote ?? [],
                    tags: refs.tags ?? [],
                    stashes: refs.stashes ?? [],
                  }
                : {}),
        };
        // What a refresh usually finds is what was there: a file saved twice is still the same one change.
        if (prev.repos[root] && sameJson(current, next)) return prev;
        return { repos: { ...prev.repos, [root]: next } };
      });
    }
  },

  /**
   * Run one git verb and say what happened.
   *
   * A failure keeps git's own words. Every paraphrase this could write — "push
   * failed" — throws away the line that says *why*, which is the only part that
   * tells someone what to do next.
   */
  async gitDo(root, name, args, label) {
    // One at a time in a repository: a second press while the first still ran started a second git, which failed on
    // the lock and put its failure over the first one's success.
    const running = get().repos[root]?.busy;
    if (running) return { ok: false, error: `Still working on: ${running}` };
    set((prev) =>
      prev.repos[root]
        ? { repos: { ...prev.repos, [root]: { ...prev.repos[root], busy: label ?? name, notice: null } } }
        : prev,
    );
    const result = await window.api.git.call(name, root, args);
    set((prev) =>
      prev.repos[root]
        ? {
            repos: {
              ...prev.repos,
              [root]: {
                ...prev.repos[root],
                busy: null,
                notice: result.ok
                  ? whatItDid(name, label, result)
                  : { kind: 'bad', text: result.error ?? 'git failed' },
              },
            },
          }
        : prev,
    );
    await get().refreshRepo(root, 'all');
    return result;
  },

  /** Point an open panel at another folder, keeping the files already open. */
  setPanelRoot(panelId, root) {
    if (!root) return;
    set((prev) => {
      const panel = filesPanel(prev, panelId);
      return panel
        ? { panels: { ...prev.panels, [panelId]: { ...panel, root, expanded: [root] } } }
        : prev;
    });
    get().loadDir(root);
    followTree(panelId, root);
    // A different folder is a different repository, or none.
    get().patchPanel(panelId, { gitRoot: null });
    void get().followFolderGit(panelId).catch(() => {});
    schedulePersist(get);
  },

  /**
   * Read one folder again.
   *
   * A read already in flight is not a reason to skip this one, it is a reason
   * to do it again afterwards. Dropping it was safe while the only caller was a
   * click — nobody expands a folder twice in the same instant — but the watcher
   * calls this whenever the folder changes, and two changes close together are
   * ordinary. The first read would answer with a listing taken before the second
   * change, the second call would be thrown away, and the tree would sit there
   * wrong until something else happened to move.
   *
   * Reading a folder is a `readdir`, so doing it once more costs nothing worth
   * protecting against.
   */
  async loadDir(path) {
    if (readingDirs.has(path)) {
      // Somebody wants this folder read as it is *now*, not as it was when the
      // read in flight started. Noted, and done the moment that one lands.
      staleDirs.add(path);
      return;
    }
    readingDirs.add(path);
    // Only a folder never read before shows as loading. Marking a listing that
    // is already on screen redrew the whole tree twice per refresh, for a flag
    // nothing showed.
    if (!get().dirs[path]) {
      set((prev) => ({ dirs: { ...prev.dirs, [path]: { entries: [], error: null, loading: true } } }));
    }
    let result: Awaited<ReturnType<typeof window.api.files.list>>;
    try {
      result = await window.api.files.list(path);
    } finally {
      readingDirs.delete(path);
    }
    const entries = (result.entries ?? []) as DirEntry[];
    const error = result.ok ? null : (result.error ?? 'Could not read that folder.');
    const before = get().dirs[path];
    // The same listing as before is the usual answer to a refresh: a file
    // changed inside, the folder did not. Nothing to redraw.
    if (!(before && !before.loading && before.error === error && sameJson(before.entries, entries))) {
      set((prev) => ({ dirs: { ...prev.dirs, [path]: { entries, error, loading: false } } }));
    }
    if (staleDirs.delete(path)) get().loadDir(path);
  },

  toggleDir(panelId, path) {
    const panel = filesPanel(get(), panelId);
    if (!panel) return;
    const open = panel.expanded.includes(path);
    set((prev) => {
      const current = filesPanel(prev, panelId);
      if (!current) return prev;
      return {
        panels: {
          ...prev.panels,
          [panelId]: {
            ...current,
            expanded: open
              ? current.expanded.filter((entry) => entry !== path)
              : [...current.expanded, path],
          },
        },
      };
    });
    if (!open) get().loadDir(path);
    schedulePersist(get);
  },

  async openFile(panelId, path) {
    if (!filesPanel(get(), panelId)) return;
    // The Git tab is a view, not a file: bring it forward and read nothing.
    if (path === GIT_TAB) {
      get().setActiveFile(panelId, path);
      return;
    }
    // A diff tab: a tab of its own, reading the file it compares without opening that one as a tab too.
    const real = isDiffTab(path) ? path.slice(DIFF_TAB.length) : path;

    set((prev) => {
      const current = filesPanel(prev, panelId);
      if (!current) return prev;
      return {
        panels: {
          ...prev.panels,
          [panelId]: {
            ...current,
            open: current.open.includes(path) ? current.open : [...current.open, path],
            active: path,
          },
        },
      };
    });

    await get().ensureBuffer(real);
  },

  async ensureBuffer(path) {
    // Already loaded, and possibly edited — re-reading would throw that away.
    if (get().buffers[path]) return;

    // A picture, a video, a sound or a PDF is shown from disk as itself; there is no text to read.
    if (mediaKind(path)) {
      set((prev) => ({
        buffers: {
          ...prev.buffers,
          [path]: { path, text: '', savedText: '', mtimeMs: Date.now(), conflict: null, reloadedAt: null, loading: false, error: null, readOnly: true },
        },
      }));
      schedulePersist(get);
      return;
    }

    set((prev) => ({
      buffers: {
        ...prev.buffers,
        [path]: {
          path,
          text: '',
          savedText: '',
          mtimeMs: 0,
          conflict: null,
          reloadedAt: null,
          loading: true,
          error: null,
          readOnly: false,
        },
      },
    }));

    const result = await window.api.files.read(path);
    /*
     * The tab may have been closed while the file was being read.
     *
     * `closeFile` drops the buffer and unwatches when nothing was edited, which
     * for a buffer still showing "opening…" is always true — and this then put
     * it back without `path` or `conflict`, and registered a watch that nothing
     * would ever release. Reopening the file later found the malformed buffer
     * already there and showed its empty text as though it were saved.
     */
    if (!get().buffers[path]) return;
    set((prev) => ({
      buffers: {
        ...prev.buffers,
        [path]: {
          ...prev.buffers[path],
          text: result.text ?? '',
          savedText: result.text ?? '',
          mtimeMs: result.mtimeMs ?? 0,
          loading: false,
          error: result.ok ? null : (result.error ?? 'Could not open that file.'),
          readOnly: !result.ok,
        },
      },
    }));
    if (result.ok) window.api.files.watch(path, result.mtimeMs ?? 0);
    schedulePersist(get);
  },

  closeFile(panelId, path) {
    set((prev) => {
      const panel = filesPanel(prev, panelId);
      if (!panel) return prev;
      const open = panel.open.filter((entry) => entry !== path);
      const at = Math.min(panel.open.indexOf(path), open.length - 1);
      return {
        panels: {
          ...prev.panels,
          [panelId]: {
            ...panel,
            open,
            active: panel.active === path ? (open[at] ?? null) : panel.active,
          },
        },
      };
    });
    // The buffer only goes when no panel is showing it any more — and never while
    // it holds an edit nobody has saved.
    const stillOpen = Object.values(get().panels).some(
      (panel) => panel.kind === 'files' && panel.open.includes(path),
    );
    const buffer = get().buffers[path];
    if (!stillOpen && buffer && buffer.text === buffer.savedText) {
      window.api.files.unwatch(path);
      set((prev) => {
        const buffers = { ...prev.buffers };
        delete buffers[path];
        return { buffers };
      });
    }
    schedulePersist(get);
  },

  setActiveFile(panelId, path) {
    set((prev) => {
      const panel = filesPanel(prev, panelId);
      return panel ? { panels: { ...prev.panels, [panelId]: { ...panel, active: path } } } : prev;
    });
    schedulePersist(get);
  },

  async renameEntry(path, name) {
    const problem = nameProblem(name);
    if (problem) return problem;
    const to = `${parentOf(path)}/${name}`;
    if (to === path) return null;
    const result = await window.api.files.rename(path, to);
    if (!result.ok) return result.error ?? 'Could not rename that.';
    relocate(set, get, path, result.path ?? to);
    return null;
  },

  async moveEntry(path, dir) {
    const problem = moveProblem(path, dir);
    if (problem) return problem;
    if (parentOf(path) === dir) return null;
    const result = await window.api.files.move(path, dir);
    if (!result.ok) return result.error ?? 'Could not move that.';
    relocate(set, get, path, result.path ?? `${dir}/${baseOf(path)}`);
    return null;
  },

  async createEntry(panelId, dir, name, kind) {
    const problem = nameProblem(name);
    if (problem) return problem;
    const result = await window.api.files.create(dir, name, kind);
    if (!result.ok) return result.error ?? 'Could not create that.';
    // Where it went is shown: the folder opened, the listing read again, a file opened.
    const panel = filesPanel(get(), panelId);
    if (panel && !panel.expanded.includes(dir)) get().toggleDir(panelId, dir);
    await get().loadDir(dir);
    if (kind === 'file' && result.path) await get().openFile(panelId, result.path);
    return null;
  },

  setFilesPicked(panelId, paths, anchor) {
    set((prev) => ({
      filesPicked: {
        ...prev.filesPicked,
        [panelId]: { paths, anchor: anchor === undefined ? prev.filesPicked[panelId]?.anchor ?? null : anchor },
      },
    }));
  },

  async copyEntries(paths) {
    const result = await window.api.files.copy(paths);
    return result.ok ? null : result.error ?? 'Could not copy that.';
  },

  async pasteInto(dir) {
    const result = await window.api.files.paste(dir);
    await get().loadDir(dir);
    if (!('copied' in result)) return { note: result.error ?? 'Nothing was pasted.', bad: true };
    const done = result.copied.length;
    const failed = result.failed.length;
    if (!done) return { note: result.error ?? 'Nothing was pasted.', bad: true };
    const what = done === 1 ? baseName(result.copied[0]) : `${done} items`;
    return {
      note: failed
        ? `Pasted ${what}. ${failed} could not be: ${result.failed[0].error}.`
        : `Pasted ${what}.`,
      bad: failed > 0,
    };
  },

  async duplicateEntry(path) {
    const result = await window.api.files.duplicate(path);
    if (!result.ok) return result.error ?? 'Could not duplicate that.';
    await get().loadDir(parentOf(path));
    return null;
  },

  async trashEntry(path) {
    const result = await window.api.files.trash(path);
    if (!result.ok) return result.error ?? 'Could not delete that.';
    forgetPath(set, get, path);
    return null;
  },

  editBuffer(path, text) {
    set((prev) =>
      prev.buffers[path]
        ? { buffers: { ...prev.buffers, [path]: { ...prev.buffers[path], text, reloadedAt: null } } }
        : prev,
    );
  },

  /**
   * Write the buffer back — over the version it was read from, and no other.
   *
   * The main process compares modification times and refuses a write whose file
   * has moved on. That refusal is not an error to report and forget: it is a
   * session having edited this file while it was open here, and it becomes the
   * conflict the panel shows.
   */
  async saveBuffer(path, options = {}) {
    // Typing in a large file reaches the store coalesced: what is still held goes first.
    flushEdits(path);
    /*
     * One write at a time per file. Two at once — a ⌘S landing while an
     * automatic save is still on its way — both checked against the same
     * modification time, and the second, finding the file moved on by the
     * first, reported a conflict with the app's own write.
     */
    const before = savesInFlight.get(path) ?? Promise.resolve(true);
    const run = before.catch(() => false).then(() => writeBuffer(set, get, path, options));
    savesInFlight.set(path, run);
    try {
      return await run;
    } finally {
      if (savesInFlight.get(path) === run) savesInFlight.delete(path);
    }
  },

  async saveAllBuffers() {
    const paths = Object.values(get().buffers)
      .filter((buffer) => buffer.text !== buffer.savedText && !buffer.conflict && !buffer.readOnly && !buffer.loading)
      .map((buffer) => buffer.path);
    await Promise.all(paths.map((path) => get().saveBuffer(path)));
    return Object.values(get().buffers).filter((buffer) => buffer.text !== buffer.savedText).length;
  },

  /** Throw the edit away and take what is on disk. */
  async revertBuffer(path) {
    const result = await window.api.files.read(path);
    if (!result.ok) return;
    set((prev) =>
      prev.buffers[path]
        ? {
            buffers: {
              ...prev.buffers,
              [path]: {
                ...prev.buffers[path],
                text: result.text ?? '',
                savedText: result.text ?? '',
                mtimeMs: result.mtimeMs ?? 0,
                conflict: null,
                error: null,
              },
            },
          }
        : prev,
    );
    window.api.files.watch(path, result.mtimeMs ?? 0);
  },

  /**
   * Put a piece of a file into a session's prompt.
   *
   * The one thing this editor can do that no other editor can: the session it
   * goes to is already working in this folder, so the reference is enough — the
   * lines are named rather than pasted, and Claude reads them itself.
   */
  sendSelectionTo(sessionId, path, text, from, to) {
    const relative = path.startsWith(`${get().sessions[sessionId]?.cwd ?? ''}/`)
      ? path.slice((get().sessions[sessionId]?.cwd ?? '').length + 1)
      : path;
    const where = from === to ? `${relative}:${from}` : `${relative}:${from}-${to}`;
    get().focusSession(sessionId);
    get().sendInput(sessionId, `@${where} `);
    void text;
  },

  /**
   * Bring a tab back, from wherever it went.
   *
   * There are two docks — one for a tab on its own, one for a whole section set
   * aside — and this only ever knew about the first. So anything holding a
   * panel found in the second called this, nothing happened, and because a
   * panel *had* been found no new one was made either: clicking Monitor did
   * nothing at all, for ever, until the section was restored by hand.
   */
  restoreMinimized(sessionId) {
    const state = get();
    if (state.minimized.some((entry) => entry.sessionId === sessionId)) {
      restoreTabs(set, get, [sessionId]);
      return;
    }
    const section = state.minimizedSections.find((entry) => entry.tabs.includes(sessionId));
    if (section) get().restoreSection(section.id);
  },

  /** A group went into the dock as one thing, so it comes back as one thing. */
  restoreMinimizedGroup(groupId) {
    restoreTabs(
      set,
      get,
      get()
        .minimized.filter((entry) => entry.groupId === groupId)
        .map((entry) => entry.sessionId),
    );
  },

  focusDirection(direction) {
    const state = get();
    const current = document.querySelector<HTMLElement>(`[data-leaf-id="${state.activeLeafId}"]`);
    if (!current) return;
    const from = current.getBoundingClientRect();
    const fromX = from.left + from.width / 2;
    const fromY = from.top + from.height / 2;

    let best: { id: string; score: number } | null = null;
    for (const leaf of allLeaves(state.layout)) {
      if (leaf.id === state.activeLeafId) continue;
      const el = document.querySelector<HTMLElement>(`[data-leaf-id="${leaf.id}"]`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const dx = r.left + r.width / 2 - fromX;
      const dy = r.top + r.height / 2 - fromY;
      const along = direction === 'left' ? -dx : direction === 'right' ? dx : direction === 'up' ? -dy : dy;
      if (along <= 1) continue;
      const across = direction === 'left' || direction === 'right' ? Math.abs(dy) : Math.abs(dx);
      const score = along + across * 2;
      if (!best || score < best.score) best = { id: leaf.id, score };
    }
    if (best) get().setActiveLeaf(best.id);
  },

  cycleTab(delta) {
    const state = get();
    const leaf = findLeaf(state.layout, state.activeLeafId);
    if (!leaf || leaf.tabs.length < 2) return;
    const at = leaf.tabs.indexOf(leaf.active ?? leaf.tabs[0]);
    const next = leaf.tabs[(at + delta + leaf.tabs.length) % leaf.tabs.length];
    get().focusSession(next);
  },

  goToTab(place) {
    const state = get();
    const leaf = findLeaf(state.layout, state.activeLeafId);
    if (!leaf || !leaf.tabs.length) return;
    const wanted = place >= 9 ? leaf.tabs[leaf.tabs.length - 1] : leaf.tabs[place - 1];
    if (wanted && wanted !== leaf.active) get().focusSession(wanted);
  },

  sendInput(sessionId, data) {
    const session = get().sessions[sessionId];
    if (session?.ptyId) window.api.pty.write(session.ptyId, data);
  },

  notifyResize(sessionId, cols, rows) {
    /*
     * xterm has already redrawn at the new size; the program behind it is told on
     * the trailing edge. Dragging a divider resized every terminal beside it on
     * every pointer move, and each resize makes Claude repaint its whole screen.
     */
    window.clearTimeout(resizeTimers.get(sessionId));
    resizeTimers.set(
      sessionId,
      window.setTimeout(() => {
        resizeTimers.delete(sessionId);
        const session = get().sessions[sessionId];
        if (session?.ptyId) window.api.pty.resize(session.ptyId, cols, rows);
      }, RESIZE_SETTLE_MS),
    );
  },

  markActivity(sessionId) {
    const state = get();
    const session = state.sessions[sessionId];
    if (!session) return;

    // While output is already flowing there is nothing to change, so the layout
    // lookup — which walks the whole pane tree — is skipped. This runs on every
    // frame of terminal output, roughly a hundred times a second per session.
    if (!session.busy) {
      const leaf = leafOfTab(state.layout, sessionId);
      const visible = leaf?.active === sessionId;
      set((prev) => ({
        sessions: {
          ...prev.sessions,
          [sessionId]: { ...prev.sessions[sessionId], busy: true, unread: !visible },
        },
      }));
    }

    window.clearTimeout(busyTimers.get(sessionId));
    busyTimers.set(
      sessionId,
      window.setTimeout(() => {
        busyTimers.delete(sessionId);
        lastSeen.set(sessionId, Date.now());
        set((prev) =>
          prev.sessions[sessionId]
            ? { sessions: { ...prev.sessions, [sessionId]: { ...prev.sessions[sessionId], busy: false } } }
            : prev,
        );
        // Minimized while it was still talking: now that it is quiet, the pause policy gets its turn.
        const quiet = get().sessions[sessionId];
        if (quiet?.pauseWhenIdle && quiet.status === 'running') {
          const away = get().minimized.some((m) => m.sessionId === sessionId) || get().minimizedSections.some((m) => m.tabs.includes(sessionId));
          if (away && pausesOnMinimize(get, sessionId)) void get().pauseSession(sessionId, 'minimize');
          else set((prev) => ({ sessions: { ...prev.sessions, [sessionId]: { ...prev.sessions[sessionId], pauseWhenIdle: false } } }));
        }
        // A session that has stopped printing is showing its final screen, which
        // is the only place some questions ever appear.
        if (get().sessions[sessionId]?.autopilot) reportScreen(sessionId);
      }, 800),
    );
  },

  setTitle(sessionId, title) {
    // Claude animates a spinner at the front of its title while it works: kept, every
    // frame would replace the sessions map and re-render every tab, ten times a second.
    const clean = title.replace(TITLE_SPINNER, '').trim();
    if (!clean) return;
    set((state) =>
      state.sessions[sessionId] && state.sessions[sessionId].title !== clean
        ? { sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], title: clean } } }
        : state,
    );
  },

  updateSettings(patch) {
    const before = get().settings;
    set((state) => ({ settings: { ...state.settings, ...patch } }));
    const after = get().settings;

    // Dragging the sidebar fires this on every pointer move; reflowing every
    // terminal each time would refit and resize every pty at the frame rate.
    if (after.recordCommandOutput !== before.recordCommandOutput) {
      window.api.history.setCommandOutput(after.recordCommandOutput);
    }
    if (after.recordConversations !== before.recordConversations) {
      window.api.history.setRecordDefault(after.recordConversations);
    }
    if (after.conversationRetentionDays !== before.conversationRetentionDays) {
      window.api.history.setRetention(after.conversationRetentionDays ?? null);
    }
    if (after.limitCores !== before.limitCores || after.limitMemoryGb !== before.limitMemoryGb) {
      void window.api.resources.limits({ cores: Math.max(0, after.limitCores), memoryGb: Math.max(0, after.limitMemoryGb) });
    }

    if (after.terminalFeaturesOff !== before.terminalFeaturesOff) syncTerminalExtension(after, get().extensions);
    if (after.maxRunningClaude !== before.maxRunningClaude) {
      // The cap is also the health job's attention line for open sessions, so a crossing is said.
      void window.api.housekeeping.setThreshold('sessions.open', 'attention', after.maxRunningClaude > 0 ? after.maxRunningClaude : null).catch(() => {});
      get().enforceSessionCap();
    }

    const look = terminalLook(after);
    const was = terminalLook(before);
    if (
      after.terminalOverrides !== before.terminalOverrides ||
      (Object.keys(look) as Array<keyof TerminalLook>).some(
        (key) => key !== 'theme' && look[key] !== was[key],
      ) ||
      JSON.stringify(look.theme) !== JSON.stringify(was.theme)
    ) {
      applyAppearance(look);
      // A tab or group with a size of its own keeps it.
      applyGroupAppearance(get);
    }
    schedulePersist(get);
  },

  async saveProfile(profile) {
    if (profile.configDir) await window.api.profiles.ensureConfigDir(profile.configDir);
    const profiles = await window.api.profiles.save(profile);
    set({ profiles });
    const saved = profiles.find((p) => p.name === profile.name && p.configDir === (profile.configDir ?? null));
    if (saved) get().refreshAuth(saved.id, true);
  },

  async removeProfile(id) {
    const profiles = await window.api.profiles.remove(id);
    set({ profiles });
  },

  setProfileEditorOpen(open) {
    set({ profileEditorOpen: open });
  },

  setLauncherOpen(open) {
    set({ launcherOpen: open });
  },

  setFindOpenFor(sessionId) {
    set({ findOpenFor: sessionId });
  },

  setRenamingSessionId(sessionId) {
    set({ renamingSessionId: sessionId });
  },

  setDraggingSessionId(sessionId) {
    set({ draggingSessionId: sessionId });
  },

  setDraggingGroupId(groupId) {
    set({ draggingGroupId: groupId });
  },

  openContextMenu(sessionId, x, y) {
    set({ contextMenu: { sessionId, x, y } });
  },

  closeContextMenu() {
    set({ contextMenu: null });
  },

  /**
   * Watch a session's output for the account running out of usage. The notice can
   * straddle two chunks, so a short tail of recent output is matched, not just the
   * chunk that arrived.
   */
  inspectForLimit(sessionId, chunk) {
    const state = get();
    const session = state.sessions[sessionId];
    if (!session || session.kind !== 'claude' || session.limitHit) return;

    // Only the end of a chunk can matter, and a hidden terminal's chunk runs to a quarter megabyte.
    const tail = (outputTails.get(sessionId) ?? '') + (chunk.length > TAIL ? chunk.slice(-TAIL) : chunk);
    outputTails.set(sessionId, tail.slice(-TAIL));

    const pattern = limitRegex(state.settings.limitPattern);
    if (!pattern || !pattern.test(outputTails.get(sessionId) ?? '')) return;

    outputTails.set(sessionId, '');
    set((prev) => ({
      sessions: { ...prev.sessions, [sessionId]: { ...prev.sessions[sessionId], limitHit: true } },
    }));

    get().refreshUsage(session.profileId, true);

    if (state.settings.autoHandoff) {
      const target = get().pickFallbackProfile(sessionId);
      if (target) get().handoffSession(sessionId, target.id);
    }
  },

  /** The account to carry a session over to: the one configured, else any other signed-in one. */
  pickFallbackProfile(sessionId) {
    const state = get();
    const session = state.sessions[sessionId];
    if (!session) return null;

    const usable = (profile: Profile) =>
      profile.id !== session.profileId && state.authByProfile[profile.id]?.loggedIn;

    const profile = state.profiles.find((p) => p.id === session.profileId);
    const configured = profile?.fallbackProfileId
      ? state.profiles.find((p) => p.id === profile.fallbackProfileId)
      : null;
    if (configured && usable(configured)) return configured;

    // Skip accounts that just told us they are out too.
    const exhausted = new Set(
      Object.values(state.sessions).filter((s) => s.limitHit).map((s) => s.profileId),
    );
    return (
      state.profiles.find((p) => usable(p) && !exhausted.has(p.id)) ??
      state.profiles.find(usable) ??
      null
    );
  },

  /**
   * Carry a conversation to another account: copy its transcript into that account's
   * config dir, open a session there resuming it, and retire the original.
   */
  async handoffSession(sessionId, targetProfileId) {
    const state = get();
    const session = state.sessions[sessionId];
    const target = state.profiles.find((p) => p.id === targetProfileId);
    if (!session || !target || session.profileId === targetProfileId) return null;

    const leaf = leafOfTab(state.layout, sessionId);
    const from = state.profiles.find((p) => p.id === session.profileId);

    let moved;
    try {
      moved = await window.api.context.handoff({
        sessionId,
        targetProfileId,
        cwd: session.cwd || session.startCwd,
      });
    } catch (error) {
      announce(
        sessionId,
        `\r\n\x1b[38;5;203mCould not move this session: ${String(error)}\x1b[0m\r\n`,
      );
      return null;
    }

    const newId = await get().newSession({
      profileId: targetProfileId,
      kind: 'claude',
      cwd: moved.cwd,
      leafId: leaf?.id,
      side: 'center',
      title: session.customTitle ?? undefined,
      resumeSessionId: moved.claudeSessionId,
      handoffFrom: { profileId: session.profileId, at: Date.now() },
      // The same work under another account is still in the group it was in.
      groupId: session.groupId ?? undefined,
    });

    if (newId) {
      window.api.history.recordHandoff({
        reason: session.limitHit ? 'usage-limit' : 'manual',
        claudeSessionId: moved.claudeSessionId,
        fromSessionId: sessionId,
        toSessionId: newId,
        fromProfileId: session.profileId,
        fromProfileName: from?.name ?? null,
        toProfileId: targetProfileId,
        toProfileName: target.name,
      });
      announce(
        newId,
        `\r\n\x1b[38;5;244m── conversation carried over from ${from?.name ?? 'another account'} ──\x1b[0m\r\n`,
      );
      get().closeSession(sessionId);
    }
    return newId;
  },

  dismissLimit(sessionId) {
    set((state) =>
      state.sessions[sessionId]
        ? { sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], limitHit: false } } }
        : state,
    );
  },

  /**
   * Plan limits are read by driving a throwaway session to `/status` -> Usage, so
   * this takes several seconds. It is only ever done on request or after an
   * account reports it ran out.
   */
  async refreshUsage(profileId, force = false) {
    if (get().usageLoading[profileId]) return;
    set((state) => ({ usageLoading: { ...state.usageLoading, [profileId]: true } }));
    try {
      const report = await window.api.usage.read(profileId, force);
      set((state) => ({ usageByProfile: { ...state.usageByProfile, [profileId]: report } }));
    } catch (error) {
      set((state) => ({
        usageByProfile: {
          ...state.usageByProfile,
          [profileId]: { ok: false, error: String(error), readAt: Date.now() },
        },
      }));
    } finally {
      set((state) => ({ usageLoading: { ...state.usageLoading, [profileId]: false } }));
    }
  },

  async refreshAllUsage(force = false) {
    for (const profile of get().profiles) {
      if (get().authByProfile[profile.id]?.loggedIn) await get().refreshUsage(profile.id, force);
    }
  },

  /**
   * Open the monitor, on a session if one is meant.
   *
   * A section rather than a modal, and the difference is the whole point: what
   * the monitor says is only useful next to the session it is saying it about.
   * A dialog covers that session and has to be dismissed before anything can be
   * done with what it told you.
   *
   * One at a time. A second monitor would be a second view of the same readings,
   * so asking for it again points the one that exists at the session you meant
   * and brings its section forward.
   */
  openMonitor(sessionId = null) {
    const state = get();
    const wanted = sessionId ?? state.activeSessionId ?? null;
    const existing = Object.values(state.panels).find((panel) => panel.kind === 'monitor');

    if (existing) {
      const leaf = allLeaves(state.layout).find((candidate) => candidate.tabs.includes(existing.id));
      if (leaf) {
        if (wanted) get().setMonitorSession(existing.id, wanted);
        get().focusPanel(leaf.id, existing.id);
        if (wanted) get().refreshAnalysis(wanted);
        return;
      }
      // It exists but is not in the layout — set aside. Restoring it is the
      // honest answer to "open the monitor".
      get().restoreMinimized(existing.id);
      if (wanted) get().setMonitorSession(existing.id, wanted);
      if (wanted) get().refreshAnalysis(wanted);
      return;
    }

    const panelId = crypto.randomUUID();
    const panel: MonitorPanel = { id: panelId, kind: 'monitor', sessionId: wanted };
    const targetLeafId = state.activeLeafId || allLeaves(state.layout)[0]?.id;

    set((prev) => {
      const panels = { ...prev.panels, [panelId]: panel };
      const target = landingLeaf(prev.layout, targetLeafId);
      if (!target) {
        const leaf = makeLeaf([panelId]);
        return { panels, layout: leaf, activeLeafId: leaf.id };
      }
      return { panels, layout: insertTab(prev.layout, target, panelId), activeLeafId: target };
    });

    if (wanted) get().refreshAnalysis(wanted);
    schedulePersist(get);
  },

  /** Open the gallery, or bring the one that is already open forward. */
  openExtensions() {
    const state = get();
    const existing = Object.values(state.panels).find((panel) => panel.kind === 'extensions');
    if (existing) {
      const leaf = allLeaves(state.layout).find((candidate) => candidate.tabs.includes(existing.id));
      if (leaf) {
        get().focusPanel(leaf.id, existing.id);
        return;
      }
      get().restoreMinimized(existing.id);
      return;
    }

    const panelId = crypto.randomUUID();
    const targetLeafId = state.activeLeafId || allLeaves(state.layout)[0]?.id;
    set((prev) => {
      const panels = { ...prev.panels, [panelId]: { id: panelId, kind: 'extensions' as const } };
      const target = landingLeaf(prev.layout, targetLeafId);
      if (!target) {
        const leaf = makeLeaf([panelId]);
        return { panels, layout: leaf, activeLeafId: leaf.id };
      }
      return { panels, layout: insertTab(prev.layout, target, panelId), activeLeafId: target };
    });
    schedulePersist(get);
  },

  setHousekeepingStatus(status) {
    if (get().housekeepingStatus !== status) set({ housekeepingStatus: status });
  },

  setRemoteStatus(status) {
    if (JSON.stringify(get().remote) !== JSON.stringify(status)) set({ remote: status });
  },

  async refreshRemoteStatus() {
    try {
      const r = await window.api.remote.call('status');
      if (!r || r.ok === false) return;
      const viewers = Array.isArray(r.viewers) ? (r.viewers as RemoteStatus['viewers']) : [];
      get().setRemoteStatus({ enabled: Boolean(r.enabled), running: Boolean(r.running), error: typeof r.error === 'string' ? r.error : null, viewers });
    } catch {
      /* the app without its server: nothing to show */
    }
  },

  /** Open housekeeping, or bring the one that is already open forward. One is enough: it shows the whole disk. */
  setHousekeepingVitals(vitals) {
    set({ housekeepingVitals: vitals });
  },

  clearHousekeepingTab() {
    if (get().housekeepingTab !== null) set({ housekeepingTab: null });
  },

  openUsagesPanel() {
    get().openToolPanel('usages');
  },

  openToolPanel(kind, root) {
    const state = get();
    // One per project: a window opened from another folder is a window of its own.
    const existing = Object.values(state.panels).find((panel) => panel.kind === kind && ((panel as { root?: string }).root ?? '') === (root ?? ''));
    if (existing) {
      // Minimized: brought back rather than made twice.
      if (!allLeaves(state.layout).some((leaf) => leaf.tabs.includes(existing.id))) get().restoreMinimized(existing.id);
      return;
    }
    const panelId = crypto.randomUUID();
    const targetLeafId = state.activeLeafId || allLeaves(state.layout)[0]?.id;
    set((prev) => {
      const panels = { ...prev.panels, [panelId]: root ? { id: panelId, kind, root } : { id: panelId, kind } };
      const target = landingLeaf(prev.layout, targetLeafId);
      if (!target) {
        const leaf = makeLeaf([panelId]);
        return { panels, layout: leaf, activeLeafId: leaf.id };
      }
      return { panels, layout: insertTab(prev.layout, target, panelId), activeLeafId: target };
    });
    schedulePersist(get);
  },

  openSettingsTab() {
    set({ appearanceOpen: false });
    const state = get();
    const existing = Object.values(state.panels).find((panel) => panel.kind === 'settings');
    if (existing) {
      const leaf = allLeaves(state.layout).find((candidate) => candidate.tabs.includes(existing.id));
      if (leaf) get().focusPanel(leaf.id, existing.id);
      else get().restoreMinimized(existing.id);
      return;
    }
    const panelId = crypto.randomUUID();
    const targetLeafId = state.activeLeafId || allLeaves(state.layout)[0]?.id;
    set((prev) => {
      const panels = { ...prev.panels, [panelId]: { id: panelId, kind: 'settings' as const } };
      const target = landingLeaf(prev.layout, targetLeafId);
      if (!target) {
        const leaf = makeLeaf([panelId]);
        return { panels, layout: leaf, activeLeafId: leaf.id };
      }
      return { panels, layout: insertTab(prev.layout, target, panelId), activeLeafId: target };
    });
    schedulePersist(get);
  },

  openHousekeeping(tab = null) {
    if (tab) set({ housekeepingTab: tab });
    const state = get();
    const existing = Object.values(state.panels).find((panel) => panel.kind === 'housekeeping');
    if (existing) {
      const leaf = allLeaves(state.layout).find((candidate) => candidate.tabs.includes(existing.id));
      if (leaf) {
        get().focusPanel(leaf.id, existing.id);
        return;
      }
      get().restoreMinimized(existing.id);
      return;
    }

    const panelId = crypto.randomUUID();
    const targetLeafId = state.activeLeafId || allLeaves(state.layout)[0]?.id;
    set((prev) => {
      const panels = { ...prev.panels, [panelId]: { id: panelId, kind: 'housekeeping' as const } };
      const target = landingLeaf(prev.layout, targetLeafId);
      if (!target) {
        const leaf = makeLeaf([panelId]);
        return { panels, layout: leaf, activeLeafId: leaf.id };
      }
      return { panels, layout: insertTab(prev.layout, target, panelId), activeLeafId: target };
    });
    schedulePersist(get);
  },

  /**
   * The clusters, from the file that lists them.
   *
   * `kubectl config view` reads kubeconfig and contacts nothing, so this
   * answers instantly even when every cluster in the file is unreachable —
   * which is exactly the case where a list that waited would be useless.
   */
  async loadClusters() {
    /*
     * Every way out of this sets `loaded`, including the ways that fail.
     *
     * The list being empty and the list not having been read are different
     * things, and only the first of them is worth telling somebody about: an
     * empty list is drawn as "no clusters in kubeconfig", which is a claim, and
     * it must only be made by something that actually looked.
     */
    let result;
    try {
      result = await window.api.kube.call('contexts', {});
    } catch (error) {
      set((state) => ({
        clusters: { ...state.clusters, loaded: true, error: String((error as Error)?.message ?? error) },
      }));
      return;
    }
    if (!result.ok) {
      set((state) => ({
        clusters: { ...state.clusters, loaded: true, list: [], error: result.error ?? 'kubectl would not answer' },
      }));
      return;
    }
    set((state) => ({
      clusters: {
        ...state.clusters,
        list: result.contexts ?? [],
        current: result.current ?? null,
        loaded: true,
        error: null,
      },
    }));
  },

  /**
   * Ask each cluster whether it is there.
   *
   * One at a time, deliberately. Seven of these at once is seven kubectl
   * processes and seven credential plugins, all started at the moment somebody
   * opened a sidebar — and the answer is not urgent: the dots fill in over a
   * few seconds, which is as fast as this question deserves to be answered.
   */
  async probeClusters(again = false) {
    const { probing, probedAt, list } = get().clusters;
    /*
     * The once-ness lives here rather than in whatever draws the list. A
     * component's own "have I done this" flag is reset by a remount and
     * cancelled by its own cleanup — under React's development double-mount
     * that combination schedules the work and then throws it away, and the
     * dots never fill in. The store is the thing that knows.
     */
    if (probing || !list.length || (probedAt && !again)) return;
    set((state) => ({ clusters: { ...state.clusters, probing: true } }));
    for (const entry of get().clusters.list) {
      const answer = await window.api.kube.call('reachable', { context: entry.name });
      set((state) => ({
        clusters: {
          ...state.clusters,
          reach: {
            ...state.clusters.reach,
            [entry.name]: {
              up: answer.ok ? Boolean(answer.up) : false,
              slow: Boolean(answer.slow),
              error: (answer.error as string | undefined) ?? null,
            },
          },
        },
      }));
    }
    set((state) => ({ clusters: { ...state.clusters, probing: false, probedAt: Date.now() } }));
  },

  openReviewerAt(place) {
    const viewId = REVIEWER_VIEW;
    get().launchExtensionView(viewId);
    const panel = Object.values(get().panels).find((one) => one.kind === 'extension' && one.viewId === viewId && one.root === null);
    if (!panel) return;
    /*
     * Said twice, because the frame may not be there yet. A panel already
     * running hears `navigate`; one that is still loading reads where it was
     * in `context` when it says it is ready — so the place goes there too.
     */
    const was = whereEachPanelWas.get(panel.id);
    const resume = {
      ...(was && typeof was === 'object' ? (was as Record<string, unknown>) : {}),
      view: place.view,
      repoId: place.repoId ?? null,
      ...(place.view === 'pr' ? { prId: place.prId ?? null } : {}),
    };
    whereEachPanelWas.set(panel.id, resume);
    // Kept on the panel too, so the sidebar can light the row before the panel has said anything.
    get().rememberPanel(panel.id, resume);
    set({ extensionNav: { panelId: panel.id, place, seq: Date.now() } });
  },

  pushCiNotice(notice) {
    const at = notice.at ?? Date.now();
    set((state) => {
      // The same thing said twice within a moment (a favorite that is also followed) is one line.
      const twin = state.ciNotices.find((one) => one.title === notice.title && one.body === notice.body && Math.abs(one.at - at) < 4000);
      if (twin) return state;
      const next: CiNotice = {
        id: `ci-${at}-${Math.random().toString(36).slice(2, 7)}`,
        title: String(notice.title).slice(0, 160),
        body: String(notice.body).slice(0, 300),
        place: notice.place ?? null,
        at,
        read: false,
      };
      return { ciNotices: [next, ...state.ciNotices].slice(0, CI_NOTICES_MAX) };
    });
  },
  readCiNotice(id) {
    set((state) => ({ ciNotices: state.ciNotices.map((one) => (one.id === id ? { ...one, read: true } : one)) }));
  },
  readAllCiNotices() {
    set((state) => ({ ciNotices: state.ciNotices.map((one) => (one.read ? one : { ...one, read: true })) }));
  },
  clearCiNotices() {
    set({ ciNotices: [] });
  },
  setOsNotificationsBlocked(blocked) {
    set({ osNotificationsBlocked: blocked });
  },

  openJenkinsAt(requested) {
    // There is no separate Home: it was the dashboard's smaller twin. Anything that still says 'home' — a saved panel, a notification, an older build — lands on the dashboard.
    const place: JenkinsPlace = requested.page.type === 'home' ? { ...requested, page: { ...requested.page, type: 'dashboard' } } : requested;
    const viewId = JENKINS_VIEW;
    get().launchExtensionView(viewId);
    const panel = Object.values(get().panels).find((one) => one.kind === 'extension' && one.viewId === viewId && one.root === null);
    if (!panel) return;
    // Said twice, like the reviewer's: a running panel hears `navigate`, one still loading reads it in `context`.
    const was = whereEachPanelWas.get(panel.id);
    const resume = {
      ...(was && typeof was === 'object' ? (was as Record<string, unknown>) : {}),
      ...(place.server ? { server: place.server } : {}),
      page: place.page,
    };
    whereEachPanelWas.set(panel.id, resume);
    get().rememberPanel(panel.id, resume);
    // Going to what a notice was about is reading it.
    const same = (other: JenkinsPlace | null) =>
      Boolean(other) &&
      other!.page.type === place.page.type &&
      (other!.page.path ?? '') === (place.page.path ?? '') &&
      (other!.page.number ?? 0) === (place.page.number ?? 0);
    set((state) => ({
      extensionNav: { panelId: panel.id, place, seq: Date.now() },
      ciNotices: state.ciNotices.map((one) => (!one.read && same(one.place) ? { ...one, read: true } : one)),
    }));
  },

  openCluster(context) {
    const view = get().extensions.panels.find((panel) => panel.needs === 'kubernetes');
    if (!view) return;
    get().openExtensionView(view.id, context);
  },

  openClusterAt(context, kind) {
    const view = get().extensions.panels.find((panel) => panel.needs === 'kubernetes');
    if (!view) return;
    get().openExtensionView(view.id, context);
    if (!kind) return;
    const panel = Object.values(get().panels).find((one) => one.kind === 'extension' && one.viewId === view.id && one.root === context);
    if (!panel) return;
    // Said twice, like Jenkins': a running panel hears `navigate`, one still loading reads it from where it was.
    const place = { view: { type: 'kind', name: kind } };
    const was = whereEachPanelWas.get(panel.id);
    const resume = { ...(was && typeof was === 'object' ? (was as Record<string, unknown>) : {}), ...place, selected: null };
    whereEachPanelWas.set(panel.id, resume);
    get().rememberPanel(panel.id, resume);
    set({ extensionNav: { panelId: panel.id, place: place as unknown as JenkinsPlace, seq: Date.now() } });
  },

  launchClusters() {
    const state = get();
    const view = state.extensions.panels.find((panel) => panel.needs === 'kubernetes');
    if (!view) return;
    const open = Object.values(state.panels).filter((panel) => panel.kind === 'extension' && panel.viewId === view.id);
    // The one in the section in front, if there is one; otherwise any.
    const front = allLeaves(state.layout).find((leaf) => leaf.id === state.activeLeafId);
    const existing = open.find((panel) => front?.tabs.includes(panel.id)) ?? open[0];
    if (existing && existing.kind === 'extension') {
      get().openExtensionView(view.id, existing.root);
      return;
    }
    get().openExtensionView(view.id, state.clusters.current ?? state.clusters.list[0]?.name ?? null);
  },

  retargetCluster(panelId, context) {
    const state = get();
    const panel = state.panels[panelId];
    if (!panel || panel.kind !== 'extension' || !context || panel.root === context) return;
    const other = Object.values(state.panels).find(
      (one) => one.kind === 'extension' && one.id !== panelId && one.viewId === panel.viewId && one.root === context,
    );
    if (other) {
      get().openExtensionView(panel.viewId, context);
      return;
    }
    // What the tab was holding belonged to the cluster it was on: a followed log, a place in a table.
    releasePanelHolds(panelId);
    set((prev) => ({
      panels: { ...prev.panels, [panelId]: { ...panel, root: context, title: shortContext(context), resume: undefined } },
    }));
    schedulePersist(get);
  },

  nameCluster(panelId, context) {
    const panel = get().panels[panelId];
    if (!panel || panel.kind !== 'extension' || panel.root || !context) return;
    set((prev) => ({ panels: { ...prev.panels, [panelId]: { ...panel, root: context, title: shortContext(context) } } }));
    schedulePersist(get);
  },

  async probeCluster(context) {
    const answer = await window.api.kube.call('reachable', { context });
    set((state) => ({
      clusters: {
        ...state.clusters,
        reach: {
          ...state.clusters.reach,
          [context]: {
            up: answer.ok ? Boolean(answer.up) : false,
            slow: Boolean(answer.slow),
            error: (answer.error as string | undefined) ?? null,
          },
        },
      },
    }));
  },

  openClusterTerminal(context, namespace) {
    return get().openShellNear(
      null,
      `k ${shortContext(context)}`.slice(0, 28),
      terminalSetup({ context, namespace }),
    );
  },

  async removeCluster(context) {
    const result = await window.api.kube.call('removeContext', { name: context });
    if (!result.ok) {
      set((state) => ({ clusters: { ...state.clusters, error: result.error ?? 'it could not be removed' } }));
      return;
    }
    // Any tab open on it is now looking at something that is not there.
    for (const panel of Object.values(get().panels)) {
      if (panel.kind === 'extension' && panel.root === context) get().closePanel(panel.id);
    }
    set((state) => {
      const reach = { ...state.clusters.reach };
      delete reach[context];
      return {
        clusters: {
          ...state.clusters,
          reach,
          list: state.clusters.list.filter((entry) => entry.name !== context),
          current: state.clusters.current === context ? null : state.clusters.current,
          error: null,
        },
      };
    });
    // What kubeconfig says now, rather than what this thinks it should say.
    void get().loadClusters();
  },

  async makeClusterDefault(context) {
    const result = await window.api.kube.call('useContext', { name: context });
    if (result.ok) set((state) => ({ clusters: { ...state.clusters, current: context } }));
  },

  async openShellNear(nearPanelId, title, command, where = undefined) {
    /*
     * Below, never on top.
     *
     * A panel you clicked from disappearing the moment you click is the oldest
     * bad habit in this kind of tool. The caller usually says where — a strip
     * under the panel it belongs to, reused so terminals gather there — and
     * when nobody says, it splits below whatever asked.
     */
    const { layout } = get();
    const mine = nearPanelId ? leafOfTab(layout, nearPanelId) : null;
    const place = where ?? (mine ? { leafId: mine.id, side: 'bottom' as const } : {});

    // Started where the caller says, when it says: a build runs in its module,
    // and a shell that starts there is one the person can keep working in.
    const sessionId = await get().newSession({ kind: 'shell', title, ...place });
    if (!sessionId) return null;
    /*
     * After the shell has drawn its prompt. A line typed into a zsh that is
     * still sourcing its profile comes back mangled — half of it echoed, the
     * rest run against a shell that had not finished starting.
     */
    window.setTimeout(() => get().runCommandIn(sessionId, command), 2500);
    return sessionId;
  },

  /**
   * Open a view an extension contributes.
   *
   * Keyed on the view *and* the folder: two repositories are two different
   * things to look at, and bringing forward the graph of another repository
   * because it happens to be the same extension would be the wrong answer to
   * "show me this one".
   */
  launchExtensionView(viewId) {
    const state = get();
    const existing = Object.values(state.panels).find((panel) => panel.kind === 'extension' && panel.viewId === viewId && panel.root === null);
    const plan = launchPlan({
      leaves: allLeaves(state.layout).map((leaf) => ({ id: leaf.id, tabs: leaf.tabs, active: leaf.active })),
      activeLeafId: state.activeLeafId,
      existingId: existing?.id ?? null,
      minimizedIds: state.minimized.map((entry) => entry.sessionId),
    });
    if (plan.action === 'open') {
      get().openExtensionView(viewId, null);
    } else if (plan.action === 'focus') {
      get().focusPanel(plan.leafId, plan.panelId);
    } else if (plan.action === 'move') {
      get().moveTab(plan.panelId, plan.leafId, 'center');
    } else {
      // Back from the dock first — it lands wherever it came from — then into the section that was in front.
      get().restoreMinimized(plan.panelId);
      const after = get();
      const holder = allLeaves(after.layout).find((leaf) => leaf.tabs.includes(plan.panelId));
      if (plan.leafId && holder && holder.id !== plan.leafId && findLeaf(after.layout, plan.leafId)) {
        get().moveTab(plan.panelId, plan.leafId, 'center');
      }
    }
  },

  openExtensionView(viewId, root) {
    const state = get();
    const view = state.extensions.panels.find((candidate) => candidate.id === viewId);
    const existing = Object.values(state.panels).find(
      (panel) => panel.kind === 'extension' && panel.viewId === viewId && panel.root === root,
    );
    if (existing) {
      const leaf = allLeaves(state.layout).find((candidate) => candidate.tabs.includes(existing.id));
      if (leaf) {
        get().focusPanel(leaf.id, existing.id);
        return;
      }
      get().restoreMinimized(existing.id);
      return;
    }

    const panelId = crypto.randomUUID();
    const targetLeafId = state.activeLeafId || allLeaves(state.layout)[0]?.id;
    const panel = {
      id: panelId,
      kind: 'extension' as const,
      viewId,
      // A tab per cluster wants the cluster's name on it. "Kubernetes" three
      // times over says nothing about which three.
      // A build tab, likewise, wants the project's name: two projects open
      // are two tabs, and "Maven" twice says nothing.
      title:
        view?.needs === 'kubernetes' && root
          ? shortContext(root)
          : view?.needs === 'build' && root
            ? root.slice(root.lastIndexOf('/') + 1) || root
            : (view?.title ?? viewId),
      root,
    };
    set((prev) => {
      const panels = { ...prev.panels, [panelId]: panel };
      const target = landingLeaf(prev.layout, targetLeafId);
      if (!target) {
        const leaf = makeLeaf([panelId]);
        return { panels, layout: leaf, activeLeafId: leaf.id };
      }
      return { panels, layout: insertTab(prev.layout, target, panelId), activeLeafId: target };
    });
    /*
     * A panel about a folder follows that folder itself. It used to rely on a
     * Files tab happening to watch the same path — which a build root under a
     * repository root is not, and which closing that tab took away. A cluster
     * is not a folder and follows nothing.
     */
    if (root && view?.needs !== 'kubernetes') followTree(panelId, root);
    schedulePersist(get);
  },

  rememberPanel(panelId, resume) {
    const panel = get().panels[panelId];
    if (!panel || panel.kind !== 'extension') return;
    // The same thing said again is not a change: no new object, no save.
    if (JSON.stringify(panel.resume ?? null) === JSON.stringify(resume ?? null)) return;
    set((prev) => ({ panels: { ...prev.panels, [panelId]: { ...panel, resume } } }));
    schedulePersist(get);
  },

  openExtensionBeside(fromPanelId, resume, side, title) {
    const state = get();
    const from = state.panels[fromPanelId];
    const leaf = leafOfTab(state.layout, fromPanelId);
    if (!from || from.kind !== 'extension' || !leaf) return;
    const panelId = crypto.randomUUID();
    // Handed to the new frame when it says it is ready, as a rebuilt one would be.
    whereEachPanelWas.set(panelId, resume ?? null);
    set((prev) => {
      // A tab of its own sits with the one it came from; a copy beside it splits the section.
      const layout = side === 'tab' ? insertTab(prev.layout, leaf.id, panelId) : dropTab(prev.layout, panelId, leaf.id, side);
      return {
        panels: { ...prev.panels, [panelId]: { ...from, id: panelId, title: title || from.title, resume: resume ?? undefined } },
        layout,
        activeLeafId: leafOfTab(layout, panelId)?.id ?? prev.activeLeafId,
        // Side by side is the point; a maximised section would hide the new one. A tab is in the same section.
        zoomedLeafId: side === 'tab' ? prev.zoomedLeafId : null,
      };
    });
    schedulePersist(get);
  },

  titleExtension(panelId, title) {
    const panel = get().panels[panelId];
    if (!panel || panel.kind !== 'extension' || !title || panel.title === title) return;
    set((prev) => ({ panels: { ...prev.panels, [panelId]: { ...panel, title } } }));
    schedulePersist(get);
  },

  /**
   * Show a file, without being told where to put it.
   *
   * Asked for by a panel that has no idea what else is open — an extension can
   * say "show this file" and nothing more, which is the right amount of power
   * for it to have. Somewhere sensible means: a folder tab already on that
   * repository, preferring the one in front; failing that, a new one.
   */
  revealFile(root, path) {
    const state = get();
    const leaves = allLeaves(state.layout);
    const active = leaves.find((leaf) => leaf.id === state.activeLeafId);

    const suits = (panel: Panel | undefined) => {
      const files = asFilePanel(panel);
      return Boolean(files && (files.gitRoot === root || (files.root && path.startsWith(files.root))));
    };

    // The one in front first: opening a file into a tab somebody is looking at
    // is the answer they expected, even when an older tab would also have fit.
    const inFront = active?.tabs.map((id) => state.panels[id]).find(suits);
    const anywhere = inFront ?? Object.values(state.panels).find(suits);
    if (anywhere) {
      const leaf = leaves.find((candidate) => candidate.tabs.includes(anywhere.id));
      if (leaf) {
        get().focusPanel(leaf.id, anywhere.id);
      } else {
        // The panel that suits is in a dock somewhere. Opening the file into it
        // while it is out of sight looked like the click had done nothing.
        get().restoreMinimized(anywhere.id);
      }
      get().openFile(anywhere.id, path);
      return;
    }

    const panelId = get().openFilePanel({ root });
    if (panelId) get().openFile(panelId, path);
  },

  /**
   * Read one session again.
   *
   * The monitor in the main process is already following every session, so this
   * usually returns a reading it has had for a while; `force` is the panel's
   * Refresh, for when someone is watching the number and wants it re-read now.
   */
  async refreshAnalysis(sessionId, force = false) {
    const verdict = await window.api.analysis.session(sessionId, force);
    if (!verdict) return;
    set((state) => ({ analysisBySession: { ...state.analysisBySession, [sessionId]: verdict } }));
  },

  /**
   * Ask a model what to make of the measurements.
   *
   * The other sessions go along as one line each — a session duplicating another
   * one's work cannot be seen from inside either of them, and that is exactly the
   * sort of thing arithmetic will never notice.
   */
  async askAdvisor(sessionId, { question, force } = {}) {
    if (get().adviceAsking[sessionId]) return;
    set((state) => ({ adviceAsking: { ...state.adviceAsking, [sessionId]: true } }));
    try {
      const alongside = Object.values(get().sessions)
        .filter((session) => session.kind === 'claude' && session.id !== sessionId)
        .map((session) => session.id);
      const advice = await window.api.analysis.advice({ sessionId, question, alongside, force });
      set((state) => ({ adviceBySession: { ...state.adviceBySession, [sessionId]: advice } }));
    } finally {
      set((state) => ({ adviceAsking: { ...state.adviceAsking, [sessionId]: false } }));
    }
  },

  /** Put a reading into the session it is about. Always asked for by name. */
  async tellSession(sessionId, text) {
    await window.api.analysis.tell(sessionId, text);
  },

  /**
   * Install one, remove one, or turn one off without removing it.
   *
   * The answer replaces the whole state rather than patching it: what an
   * extension contributes can overlap with what another does, so the effect of
   * a change is a property of the set and not of the one that changed.
   */
  async setExtension(id, action) {
    const api = window.api.extensions;
    const next =
      action === 'install'
        ? await api.install(id)
        : action === 'remove'
          ? await api.remove(id)
          : await api.enable(id, action === 'enable');
    // Through the same door as every other way a new state arrives. Setting it
    // directly here is what made installing the Kubernetes extension leave an
    // empty cluster list until the next restart: the sidebar was told there was
    // a cluster view, and nothing ever went and read the clusters.
    get().takeExtensions(next);
  },

  /**
   * A new picture of what is installed, whatever brought it.
   *
   * The first read at startup, a change made in another window, and this
   * window's own install all end up here, because they all mean the same thing
   * and the consequences should not depend on which one it was.
   */
  takeExtensions(state) {
    set({ extensions: state });
    syncTerminalExtension(get().settings, state);
    applyAppearance(terminalLook(get().settings));
    applyGroupAppearance(get);
    // The languages they speak: a provider whose extension went away is stopped now.
    setLanguageRules(state.languages ?? [], get().settings.languagesOff);
    /*
     * Installing the Kubernetes extension is what puts clusters on the sidebar,
     * so the list is read the moment it appears rather than at startup — an app
     * nobody runs Kubernetes from never asks kubectl anything. Reading
     * kubeconfig contacts no cluster; whether each one answers is a separate
     * question, asked a moment later and one at a time.
     */
    const wanted = state.panels.some((panel) => panel.needs === 'kubernetes');
    if (wanted && !get().clusters.list.length) {
      void get()
        .loadClusters()
        .then(() => {
          window.setTimeout(() => void get().probeClusters(), 1500);
        });
    }
    // Turned off or uninstalled: the list goes with it rather than sitting
    // there as a section nothing can act on.
    if (!wanted && get().clusters.list.length) {
      set({ clusters: { list: [], current: null, reach: {}, probing: false, probedAt: null, loaded: false, error: null } });
    }
  },

  /** Point the monitor at a different session. */
  setMonitorSession(panelId, sessionId) {
    set((prev) => {
      const panel = prev.panels[panelId];
      if (panel?.kind !== 'monitor') return prev;
      return { panels: { ...prev.panels, [panelId]: { ...panel, sessionId } } };
    });
    if (sessionId) get().refreshAnalysis(sessionId);
    schedulePersist(get);
  },

  setUsagePanelOpen(open) {
    set({ usagePanelOpen: open });
    if (open) get().refreshAllUsage();
  },

  setHistoryOpen(open) {
    set({ historyOpen: open });
  },

  setGroupsOpen(open) {
    set({ groupsOpen: open });
  },

  goToSession(sessionId) {
    if (!get().sessions[sessionId]) return;
    const holder = panelHolding(get().panels, sessionId);
    if (holder) {
      // Drawn inside a panel: bring the panel forward and its strip up; the panel is told to show that subject.
      get().restoreMinimized(holder.panelId);
      get().focusSession(holder.panelId);
      // The reviewer is sent to that pull request, or it would say it is on another and the strip would follow it there.
      const [repoId, prId] = holder.key.split('#');
      const panel = get().panels[holder.panelId];
      if (panel?.kind === 'extension' && panel.viewId === REVIEWER_VIEW && Number(prId)) get().openReviewerAt({ view: 'pr', repoId, prId: Number(prId) });
      get().panelSessionAt(holder.panelId, holder.key);
      get().showPanelSession(holder.panelId, holder.key, true);
      requestAnimationFrame(() => focusTerminal(sessionId));
      return;
    }
    get().restoreMinimized(sessionId);
    get().focusSession(sessionId);
  },

  /**
   * Turn the stored copy of a conversation on or off. Turning it off deletes what
   * was kept — the point of the switch is that nothing is retained against your
   * wishes, so a half-kept conversation would defeat it.
   */
  /** How much each open session has kept, so a tab can say what it is costing. */
  /** Make a group out of sessions that are already working together. */
  createGroup(name, sessionIds) {
    const id = crypto.randomUUID();
    const used = new Set(get().groups.map((g) => g.color));
    const color = GROUP_COLORS.find((c) => !used.has(c)) ?? GROUP_COLORS[0];
    set((state) => {
      // A new group gets a section of its own, the way splitting does. Grouping
      // and then hunting for the members among unrelated tabs is not grouping.
      // Members scattered across panes are collected first, or only the ones that
      // happened to share a pane would end up in the section.
      const gathered = arrangeGroup(state.layout, sessionIds, 'tabs');
      const { root, leafId } = splitOffTabs(gathered, sessionIds);
      return {
        groups: [
          ...state.groups,
          { id, name, color, fontSize: null, collapsed: false, arrangement: 'tabs' as const },
        ],
        sessions: withGroup(state.sessions, sessionIds, id),
        layout: root,
        activeLeafId: leafId || state.activeLeafId,
      };
    });
    window.api.groups.save(get().groups);
    schedulePersist(get);
    return id;
  },

  /**
   * A tab's own colour and text size, for one that is not in a group. Kept on the
   * session rather than applied to the terminal and forgotten, so it survives a
   * restart — and so joining a group only hides it, never destroys it.
   */
  /**
   * Let a session carry on by itself. Only the stops that need a person survive:
   * a question about what to do next is left alone, and the run halts there.
   */
  async setAutopilot(sessionId, on) {
    const active = await window.api.pty.autopilot(sessionId, on);
    // Whatever is on screen right now may already be a question — it usually is,
    // since this gets switched on precisely when a session has stopped.
    if (active) reportScreen(sessionId);
    set((state) =>
      state.sessions[sessionId]
        ? {
            sessions: {
              ...state.sessions,
              [sessionId]: {
                ...state.sessions[sessionId],
                autopilot: active,
                autopilotState: active ? 'watching' : 'off',
                autopilotAsking: null,
              },
            },
          }
        : state,
    );
    schedulePersist(get);
  },

  updateSessionLook(sessionId, patch) {
    set((state) =>
      state.sessions[sessionId]
        ? {
            sessions: {
              ...state.sessions,
              [sessionId]: { ...state.sessions[sessionId], ...patch },
            },
          }
        : state,
    );
    if (patch.fontSize !== undefined) applyGroupAppearance(get);
    schedulePersist(get);
  },

  updateGroup(groupId, patch) {
    set((state) => ({
      groups: state.groups.map((group) => (group.id === groupId ? { ...group, ...patch } : group)),
    }));
    // A group's own text size has to reach its terminals, not just its label.
    if (patch.fontSize !== undefined) applyGroupAppearance(get);
    window.api.groups.save(get().groups);
    schedulePersist(get);
  },

  /** Disband the group; its sessions stay exactly where they are. */
  removeGroupOnly(groupId) {
    set((state) => ({
      groups: state.groups.filter((group) => group.id !== groupId),
      sessions: Object.fromEntries(
        Object.entries(state.sessions).map(([id, session]) => [
          id,
          session.groupId === groupId ? { ...session, groupId: null } : session,
        ]),
      ),
    }));
    applyGroupAppearance(get);
    window.api.groups.forget(groupId);
    schedulePersist(get);
  },

  assignToGroup(sessionId, groupId) {
    set((state) => ({ sessions: withGroup(state.sessions, [sessionId], groupId) }));
    applyGroupAppearance(get);
    schedulePersist(get);
  },

  arrangeGroupAs(groupId, arrangement) {
    const members = get().membersOf(groupId);
    if (!members.length) return;
    set((state) => {
      /*
       * Arranging swaps the pane that held the group for new ones, so the pane
       * the app was pointing at is gone — and a pointer to a pane that is not
       * there used to be read as "there is no workspace", which threw the rest
       * of it away on the next thing opened.
       */
      const layout = arrangeGroup(state.layout, members, arrangement);
      return {
        layout,
        activeLeafId: landingLeaf(layout, state.activeLeafId) ?? state.activeLeafId,
        // Remembered on the group, not just applied: closing it and opening it again
        // should give back the arrangement that was chosen, not a default.
        groups: state.groups.map((group) =>
          group.id === groupId ? { ...group, arrangement } : group,
        ),
      };
    });
    window.api.groups.save(get().groups);
    schedulePersist(get);
  },

  /**
   * Move a group. When it has a section to itself the whole section travels, so
   * it stays one pane; otherwise its tabs are gathered wherever they land.
   */
  moveGroup(groupId, targetLeafId, side) {
    const members = get().membersOf(groupId);
    if (!members.length) return;

    const section = get().groupSection(groupId);
    set((state) => ({
      layout:
        section && section !== targetLeafId && side !== 'center'
          ? movePane(state.layout, section, targetLeafId, side)
          : moveGroupTo(state.layout, members, targetLeafId, side),
    }));
    schedulePersist(get);
  },

  /** The pane this group has entirely to itself, if it has one. */
  groupSection(groupId) {
    const state = get();
    const members = state.membersOf(groupId);
    if (!members.length) return null;
    const leaf = leafOfTab(state.layout, members[0]);
    if (!leaf) return null;
    const ownsIt = leaf.tabs.every((id) => state.sessions[id]?.groupId === groupId);
    const allHere = members.every((id) => leaf.tabs.includes(id));
    return ownsIt && allHere ? leaf.id : null;
  },

  /**
   * Bring a whole group back from history: every session it had, each continuing
   * its own conversation, gathered in one pane under the group it belonged to.
   *
   * Sessions still open are left alone and simply re-joined, so restoring twice
   * does not give you two of everything.
   */
  async restoreGroup(groupId, arrangement, onlyIds) {
    const [record] = (await window.api.history.groups({ limit: 500 })).filter((g) => g.id === groupId);
    const members = await window.api.history.groupMembers(groupId);
    if (!record || !members.length) return 0;

    const live = get().sessions;
    const wanted = onlyIds ? new Set(onlyIds) : null;
    const alreadyOpen = members.filter((member) => live[member.id]);
    const toOpen = members.filter((member) => !live[member.id] && (!wanted || wanted.has(member.id)));
    if (wanted && !toOpen.length) return 0;

    // Recreate the group itself first, so each session can join as it opens.
    recreateGroup(set, get, record);
    for (const member of alreadyOpen) get().assignToGroup(member.id, groupId);

    const profiles = get().profiles;
    for (const member of toOpen) {
      const profile =
        profiles.find((p) => p.id === member.profileId) ??
        profiles.find((p) => p.name === member.profileName) ??
        profiles[0];
      if (!profile) continue;
      await get().newSession({
        profileId: profile.id,
        kind: member.kind === 'login' ? 'shell' : member.kind,
        cwd: member.lastCwd || member.startCwd,
        title: member.title ?? undefined,
        resumeSessionId: member.claudeSessionId ?? undefined,
        resumedFrom: member.id,
        groupId,
      });
    }

    // Whatever it was arranged as when it was closed, unless asked for otherwise.
    get().arrangeGroupAs(groupId, arrangement ?? record.arrangement ?? 'tabs');
    set({ historyOpen: false });
    return toOpen.length;
  },

  /**
   * Put a tab into a group by name rather than by dragging.
   *
   * The tab moves to sit with the group's other members, because a group is a run
   * of neighbouring tabs on screen as much as it is a set — leaving it stranded
   * across the strip would make the label lie about what it covers.
   */
  addToGroup(sessionId, groupId) {
    const members = get().membersOf(groupId).filter((id) => id !== sessionId);
    if (!members.length) {
      get().assignToGroup(sessionId, groupId);
      return;
    }

    const anchor = leafOfTab(get().layout, members[members.length - 1]);
    if (anchor) {
      const alreadyThere = anchor.tabs.includes(sessionId);
      const lastMemberAt = anchor.tabs.lastIndexOf(members[members.length - 1]);
      // After the run's last member; removing it first shifts the gap when the tab
      // already sits earlier in this same strip.
      const gap = alreadyThere && anchor.tabs.indexOf(sessionId) < lastMemberAt
        ? lastMemberAt
        : lastMemberAt + 1;
      if (alreadyThere) get().reorderTab(sessionId, anchor.id, gap);
      else get().moveTab(sessionId, anchor.id, 'center', gap);
    }
    get().assignToGroup(sessionId, groupId);
  },

  /**
   * A tab's group follows where it sits, the way a browser's does.
   *
   * Joining takes a deliberate drop — between two tabs of the same group — but
   * staying only takes touching it. That asymmetry is what makes a group you add
   * to explicitly hold together: a tab put at the end of the run has a member on
   * one side only, and demanding members on both would eject it immediately.
   */
  reconcileGroup(tabId) {
    const state = get();
    const session = state.sessions[tabId];
    if (!session) return;

    const leaf = leafOfTab(state.layout, tabId);
    if (!leaf) return;

    const at = leaf.tabs.indexOf(tabId);
    const groupAt = (index: number) =>
      index >= 0 && index < leaf.tabs.length ? (state.sessions[leaf.tabs[index]]?.groupId ?? null) : null;

    const before = groupAt(at - 1);
    const after = groupAt(at + 1);

    if (session.groupId) {
      // Still touching its own run? Then it is still in it.
      const touching = before === session.groupId || after === session.groupId;
      if (!touching) get().assignToGroup(tabId, null);
      return;
    }

    // Landing inside a run — a member on each side — is how a loose tab joins.
    if (before && before === after) get().assignToGroup(tabId, before);
  },

  /** In workspace order, so an arrangement keeps the order you see. */
  membersOf(groupId) {
    const state = get();
    return allTabs(state.layout).filter((id) => state.sessions[id]?.groupId === groupId);
  },

  async refreshSessionSizes() {
    const open = Object.keys(get().sessions);
    if (!open.length) return;
    /*
     * The sessions that are open, and only their size.
     *
     * This runs every twenty seconds for as long as the app is open. It used to
     * ask for every column of the four hundred most recent sessions — a hundred
     * kilobytes across the bridge and a fresh object into the store — to read
     * one number for each of the dozen tabs actually on screen.
     */
    const sizes = await window.api.history.sessionSizes(open);

    // And only tell anybody when something changed: replacing the object on a
    // timer re-renders every tab that reads it, twenty seconds at a time,
    // whether or not a single conversation grew.
    const before = get().sessionSizes;
    const keys = Object.keys(sizes);
    const same =
      keys.length === Object.keys(before).length && keys.every((id) => before[id] === sizes[id]);
    if (same) return;
    set({ sessionSizes: sizes });
  },

  async setRecording(sessionId, recording) {
    await window.api.history.setStoreTranscript(sessionId, recording);
    get().refreshSessionSizes();
    set((state) =>
      state.sessions[sessionId]
        ? { sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], recording } } }
        : state,
    );
  },

  setAppearanceOpen(open) {
    set({ appearanceOpen: open });
  },

  /**
   * Start the session that was waiting on a name.
   *
   * Blank means the suggestion, because an empty field is somebody pressing
   * Enter to get on with it rather than somebody asking for a session with no
   * name at all.
   */
  async confirmNewSession(name, cwd) {
    const pending = get().pendingSession;
    if (!pending) return null;
    set({ pendingSession: null });
    const chosen = name.trim() || pending.suggested;
    return get().newSession({
      ...(pending.options as Parameters<State['newSession']>[0]),
      title: chosen,
      // Passed explicitly even when unchanged: the folder shown is the folder
      // used, and leaving it to be resolved a second time is how those two come
      // apart.
      cwd: (cwd ?? pending.cwd) || undefined,
    });
  },

  /** Changed your mind: nothing was started, so there is nothing to undo. */
  cancelNewSession() {
    set({ pendingSession: null });
  },

  setUpdatePanelOpen(open) {
    set({ updatePanelOpen: open });
    // Opening it is itself a reason to look: somebody who went to the trouble
    // of asking should not be told what the answer was six hours ago.
    if (open) get().checkForUpdates(false);
  },

  async checkForUpdates(force = false) {
    const state = await window.api.updates.check(force);
    if (state) set({ update: state });
  },

  /**
   * Continue a session that was closed earlier. It comes back as a new session
   * resuming the same conversation, with a trail back to the one it continues.
   */
  async reopenClosed() {
    // One that history no longer has is passed over for the one closed before it.
    while (closedLately.length) {
      const id = closedLately.pop() as string;
      if (await get().reopenSession(id, undefined, { closeHistory: false })) return;
    }
  },

  async reopenSession(historyId, asProfileId, options) {
    const past = await window.api.history.session(historyId);
    if (!past) return null;

    const original =
      get().profiles.find((p) => p.id === past.profileId) ??
      get().profiles.find((p) => p.name === past.profileName) ??
      get().profiles[0];
    const profile = asProfileId
      ? (get().profiles.find((p) => p.id === asProfileId) ?? original)
      : original;
    if (!profile) return null;

    // Coming back on a different account means the conversation has to exist under
    // that account before anything tries to resume it, and it has to be filed under
    // the folder it actually belongs to — not wherever the session was last seen.
    let conversation = past.claudeSessionId ?? undefined;
    let cwd = past.lastCwd || past.startCwd;
    let note: string | null = null;
    const moving = profile.id !== original?.id;
    if (moving) {
      const carried = await window.api.history.carryOver(past.id, profile.id);
      if (!carried) return null;
      conversation = carried.claudeSessionId ?? undefined;
      cwd = carried.cwd || cwd;
      // Say so rather than quietly opening an empty tab that looks like the old one.
      if (past.claudeSessionId && !conversation) {
        note = `nothing was saved for that conversation, so it comes back on ${profile.name} without its thread`;
      }
    }

    // Restoring several keeps the list up until the last one is through, so the
    // panel does not vanish out from under a selection that is still being acted on.
    if (options?.closeHistory !== false) set({ historyOpen: false });

    // Back in the group it was in, or the tab comes back looking like it never
    // had one. The group may have closed with it, in which case it is rebuilt
    // from history; one deleted since is simply not there to return to.
    let groupId: string | null = null;
    if (past.groupId) {
      if (get().groups.some((group) => group.id === past.groupId)) groupId = past.groupId;
      else {
        const [record] = (await window.api.history.groups({ limit: 500 })).filter((g) => g.id === past.groupId);
        if (record) groupId = recreateGroup(set, get, record);
      }
    }

    const newId = await get().newSession({
      profileId: profile.id,
      kind: past.kind === 'login' ? 'shell' : past.kind,
      cwd,
      title: past.title ?? undefined,
      resumeSessionId: conversation,
      resumedFrom: past.id,
      handoffFrom: moving && original ? { profileId: original.id, at: Date.now() } : undefined,
      groupId,
    });
    // Beside the members already open, so the group's label covers it.
    if (newId && groupId) get().addToGroup(newId, groupId);

    if (newId && note) {
      announce(newId, `\r\n\x1b[38;5;214m── ${note} ──\x1b[0m\r\n`);
    }
    if (newId && moving && conversation && original) {
      window.api.history.recordHandoff({
        reason: 'restore',
        claudeSessionId: conversation,
        fromSessionId: past.id,
        toSessionId: newId,
        fromProfileId: original.id,
        fromProfileName: original.name,
        toProfileId: profile.id,
        toProfileName: profile.name,
      });
      announce(
        newId,
        `\r\n\x1b[38;5;244m── reopened on ${profile.name}, carrying the conversation from ${original.name} ──\x1b[0m\r\n`,
      );
    }
    return newId;
  },

  /**
   * Bring back everything that was picked.
   *
   * One at a time, and deliberately so. Each one creates a session, spawns a
   * process and puts a tab in the layout, and firing seven of those at the same
   * instant is seven writes racing over the same split tree — the tabs arrive in
   * whatever order the promises settle, which is not the order anybody picked
   * them in. Sequential costs a second and gives back the order.
   *
   * A failure is kept rather than thrown. Six that came back and one that could
   * not is a useful outcome; an exception halfway through is six tabs and no
   * explanation.
   */
  async restoreSessions(historyIds, asProfileId) {
    const restored: string[] = [];
    const failed: string[] = [];
    for (const id of historyIds) {
      try {
        const newId = await get().reopenSession(id, asProfileId, { closeHistory: false });
        if (newId) restored.push(id);
        else failed.push(id);
      } catch {
        failed.push(id);
      }
    }
    if (restored.length) set({ historyOpen: false });
    return { restored, failed };
  },

  /**
   * Start Claude in a tab that is sitting at a shell. The main process decides
   * whether that means continuing the conversation or opening one, since only it
   * can see whether a transcript exists.
   */
  runClaudeIn(sessionId, profileId) {
    const session = get().sessions[sessionId];
    if (!session) return;
    if (session.status === 'exited') {
      get().restartSession(sessionId);
      return;
    }

    // A terminal's environment was settled when its shell was spawned, so running
    // Claude as another account cannot mean editing that environment. The account
    // rides on the command line, and the tab moves over to it so that its colour,
    // its conversation tracking and its history all agree with what is running.
    const switching = profileId && profileId !== session.profileId ? profileId : null;
    if (switching) {
      set((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: { ...state.sessions[sessionId], profileId: switching },
        },
      }));
      window.api.pty.reassign(sessionId, switching);
      schedulePersist(get);
    }

    window.api.pty.launchLine(sessionId, switching ?? undefined).then((line) => {
      if (line) get().sendInput(sessionId, `${line}\r`);
    });
  },

  /**
   * Open Claude's own picker in this tab. The app can lose track of which
   * conversation a session belonged to; Claude never does, because the transcripts
   * are its own. This is the way back to one the app cannot name.
   */
  pickConversationIn(sessionId) {
    const state = get();
    const session = state.sessions[sessionId];
    const profile = state.profiles.find((p) => p.id === session?.profileId);
    if (!session || !profile) return;
    const bin = profile.claudeCommand || 'claude';
    const prefix = bin.includes('/') ? '' : 'command ';
    get().sendInput(sessionId, `${prefix}${bin} --resume\r`);
  },

  requestClose(sessionId) {
    const session = get().sessions[sessionId];
    if (!session) return;
    // A finished session has nothing left to lose, so it just goes.
    if (session.status === 'exited') {
      get().closeSession(sessionId);
      return;
    }
    set({ pendingClose: { sessionIds: [sessionId], groupId: null } });
  },

  /**
   * Put a whole group away. The group itself is kept — its name, colour, text size
   * and arrangement — so what comes back later is the group as it was, not a
   * handful of sessions that happen to share a name.
   */
  requestCloseGroup(groupId) {
    /*
     * A group can be part in the layout, part in the dock, and part inside a
     * section that was set aside. Closing it means all of it: the third was
     * missed, so closing a group left whatever was in a set-aside section
     * running with no group left to close it from.
     */
    const state = get();
    const members = [
      ...new Set([
        ...state.membersOf(groupId),
        ...state.minimized.filter((entry) => entry.groupId === groupId).map((entry) => entry.sessionId),
        ...state.minimizedSections
          .flatMap((entry) => entry.tabs)
          .filter((tab) => state.sessions[tab]?.groupId === groupId),
      ]),
    ];
    if (!members.length) return;
    const alive = members.filter((id) => get().sessions[id]?.status !== 'exited');
    if (!alive.length) {
      for (const id of members) get().closeSession(id);
      return;
    }
    set({ pendingClose: { sessionIds: members, groupId } });
  },

  confirmClose() {
    const pending = get().pendingClose;
    set({ pendingClose: null });
    if (!pending) return;
    for (const id of pending.sessionIds) get().closeSession(id);
    // The group record outlives its sessions on purpose: that is what History
    // reopens, and what carries the arrangement back with it.
    if (pending.groupId) window.api.groups.save(get().groups);
  },

  cancelClose() {
    set({ pendingClose: null });
  },

  async refreshAuth(profileId, force = false) {
    const profile = get().profiles.find((p) => p.id === profileId);
    if (!profile) return null;
    const status = await window.api.auth.status(profile, force);
    set((state) => ({ authByProfile: { ...state.authByProfile, [profileId]: status } }));
    return status;
  },

  async refreshAllAuth(force = false) {
    // Sequential: each check spawns the CLI, and a burst of them is slower than a queue.
    for (const profile of get().profiles) {
      await get().refreshAuth(profile.id, force);
    }
  },

  /**
   * Sign a profile in from inside the app: make sure its credential folder exists,
   * then open a session running `claude auth login` against it. The CLI drives the
   * browser handshake; we poll until the account shows up as signed in.
   */
  async startLogin(profileId) {
    const profile = get().profiles.find((p) => p.id === profileId);
    if (!profile) return;
    if (profile.configDir) await window.api.profiles.ensureConfigDir(profile.configDir);

    await get().newSession({
      profileId,
      kind: 'login',
      cwd: profile.cwd,
      title: `sign in · ${profile.name}`,
    });

    window.clearInterval(loginPolls.get(profileId));
    let attempts = 0;
    const timer = window.setInterval(async () => {
      attempts += 1;
      const status = await get().refreshAuth(profileId, true);
      if (status?.loggedIn || attempts > 75) {
        window.clearInterval(timer);
        loginPolls.delete(profileId);
      }
    }, 4000);
    loginPolls.set(profileId, timer);
  },
}));

/** Start a pty for a session id that already exists (or is about to) in the layout. */
/** The files panel with this id, or null — a Git tab is not one. */
function filesPanel(state: State, panelId: string): FilePanel | null {
  const found = state.panels[panelId];
  return found?.kind === 'files' ? found : null;
}

/**
 * Bring docked tabs back into the layout.
 *
 * Where they land is the whole question. A tab goes back to the pane it came
 * from whenever that pane is still there. Usually it is not — minimizing a
 * section is what freed it — and then a set of more than one is given a pane of
 * its own beside the active one, so a group comes back as the section it was
 * instead of being poured in as tabs among somebody else's work. A single tab has
 * no section to rebuild, so it simply joins the pane in front.
 */
/** Put a group from history back in the workspace, unless it is there already. */
function recreateGroup(set: SetState, get: GetState, record: GroupRecord): string {
  if (!get().groups.some((group) => group.id === record.id)) {
    set((state) => ({
      groups: [
        ...state.groups,
        {
          id: record.id,
          name: record.name,
          color: record.color ?? '#7dcfff',
          fontSize: record.fontSize,
          collapsed: false,
          arrangement: record.arrangement ?? 'tabs',
        },
      ],
    }));
    window.api.groups.save(get().groups);
  }
  return record.id;
}

function restoreTabs(
  set: (fn: (state: State) => Partial<State>) => void,
  get: () => State,
  sessionIds: string[],
) {
  const state = get();
  const entries = state.minimized.filter(
    (entry) =>
      sessionIds.includes(entry.sessionId) &&
      (state.sessions[entry.sessionId] || state.panels[entry.sessionId]),
  );
  if (!entries.length) return;

  let layout = state.layout;
  const home = entries[0].leafId;
  let target = home && findLeaf(layout, home) ? home : null;

  if (!target) {
    const landing = findLeaf(layout, state.activeLeafId) ?? allLeaves(layout)[0];
    if (!landing) return;
    // An empty pane is already somewhere to go; splitting it would leave a spare.
    if (entries.length > 1 && landing.tabs.length > 0) {
      const made = splitEmpty(layout, landing.id, 'row');
      layout = made.root;
      target = made.leafId;
    } else {
      target = landing.id;
    }
  }

  for (const entry of entries) layout = insertTab(layout, target, entry.sessionId);

  const restored = new Set(entries.map((entry) => entry.sessionId));
  const landed = target;
  set((prev) => ({
    layout,
    minimized: prev.minimized.filter((entry) => !restored.has(entry.sessionId)),
    activeLeafId: landed,
    // Same rule the panes already follow: while one is maximized, arriving
    // somewhere else shows where you arrived rather than hiding it.
    zoomedLeafId: prev.zoomedLeafId ? landed : null,
  }));

  get().focusSession(entries[entries.length - 1].sessionId);
  schedulePersist(get);
  resumeRestored(get, [...restored]);
}

/** When each session last printed anything: the order in which the cap picks what to pause. */
const lastSeen = new Map<string, number>();

/** Whether this session's tab is paused when minimized: its group's answer, else the app's. */
function pausesOnMinimize(get: () => State, sessionId: string): boolean {
  const state = get();
  const session = state.sessions[sessionId];
  if (!session || session.kind !== 'claude') return false;
  const group = session.groupId ? state.groups.find((g) => g.id === session.groupId) : null;
  const own = group?.pauseOnMinimize;
  return own === true || own === false ? own : Boolean(state.settings.pauseOnMinimize);
}

/**
 * Minimized under a pause policy: the process is given back. One in the middle
 * of a turn is left to finish it and paused the moment it goes quiet, so the
 * policy never cuts a thought in half.
 */
function pauseMinimized(get: () => State, sessionIds: string[]) {
  for (const id of sessionIds) {
    const session = get().sessions[id];
    if (!session || session.status !== 'running' || !pausesOnMinimize(get, id)) continue;
    if (session.busy) {
      useStore.setState((state) => ({ sessions: { ...state.sessions, [id]: { ...state.sessions[id], pauseWhenIdle: true } } }));
    } else {
      void get().pauseSession(id, 'minimize');
    }
  }
}

/** Back on screen: what the policy or the cap paused, the policy brings back; what the person paused waits. */
function resumeRestored(get: () => State, sessionIds: string[]) {
  for (const id of sessionIds) {
    const session = get().sessions[id];
    if (!session) continue;
    if (session.pauseWhenIdle) useStore.setState((state) => ({ sessions: { ...state.sessions, [id]: { ...state.sessions[id], pauseWhenIdle: false } } }));
    if (session.status === 'paused' && (session.pausedBy === 'minimize' || session.pausedBy === 'cap')) void get().resumeSession(id);
  }
  // Something came back running: the cap may now be exceeded by one that is minimized.
  setTimeout(() => get().enforceSessionCap(), 1500);
}



async function spawnInto(
  set: (fn: (state: State) => Partial<State>) => void,
  get: () => State,
  args: {
    sessionId: string;
    profile: Profile;
    kind: SessionKind;
    cwd: string;
    customTitle: string | null;
    resumeSessionId?: string;
    forkFrom?: string;
    claudeSessionId?: string;
    resumedFrom?: string;
    handoffFrom?: { profileId: string; at: number } | null;
    record?: boolean;
    groupId?: string | null;
    color?: string | null;
    fontSize?: number | null;
    autopilot?: boolean;
    /** What it was running before, and whether it should start that again. */
    lastCommand?: string | null;
    resumeCommand?: boolean;
    /** Where the session first opened, as a second place to look for its conversation. */
    startCwd?: string;
    /** A project's session: what it is told about its project when it starts. */
    project?: { root: string; mode: 'onDemand' | 'agent'; prompt: string } | null;
  },
) {
  const { sessionId, profile, kind, cwd, customTitle } = args;
  /*
   * Where it started, which is not where it is.
   *
   * Both `restartSession` and `resumeSession` hand this in — the folder the
   * session was first opened in — and it was being thrown away and replaced
   * with wherever the session happens to be now. So a session opened in a
   * project and moved with `cd` forgot the project the first time it was
   * restarted, and the two facts the app keeps about a session's folder
   * collapsed into one.
   *
   * Nothing downstream depended on the old behaviour: the restart itself uses
   * `cwd`, which is the moved-to folder and is what comes back. This is about
   * `startCwd` continuing to mean what it says.
   */
  const startedIn = args.startCwd ?? cwd;
  const terminal = getTerminal(sessionId);
  // Recording only makes sense for a Claude session — a shell has no conversation.
  args.record = kind === 'claude' && (args.record ?? get().settings.recordConversations);
  // Every Claude conversation gets an id we choose, so its transcript file has a
  // predictable path — that is what makes snapshotting and handoff possible.
  const claudeSessionId =
    kind === 'claude'
      ? (args.resumeSessionId ?? args.claudeSessionId ?? crypto.randomUUID())
      : null;

  set((state) => ({
    sessions: {
      ...state.sessions,
      [sessionId]: {
        id: sessionId,
        title: customTitle || defaultTitle(kind, profile),
        customTitle,
        profileId: profile.id,
        cwd,
        startCwd: startedIn,
        kind,
        pid: null,
        ptyId: null,
        claudeSessionId,
        limitHit: false,
        handoffFrom: args.handoffFrom ?? null,
        recording: Boolean(args.record),
        foreground: null,
        lastCommand: args.lastCommand ?? null,
        resumeCommand: args.resumeCommand ?? false,
        offerCommand: null,
        groupId: args.groupId ?? null,
        color: args.color ?? null,
        fontSize: args.fontSize ?? null,
        autopilot: Boolean(args.autopilot),
        autopilotState: args.autopilot ? 'watching' : 'off',
        autopilotAsking: null,
        status: 'starting',
        exitCode: null,
        unread: false,
        busy: false,
        createdAt: Date.now(),
      },
    },
  }));

  try {
    const result = await window.api.pty.create({
      profileId: profile.id,
      sessionId,
      cwd,
      kind,
      cols: terminal?.term.cols ?? 100,
      rows: terminal?.term.rows ?? 30,
      title: customTitle,
      resumedFrom: args.resumedFrom,
      record: args.record,
      recordCommands: get().settings.recordCommandOutput,
      startCwd: args.startCwd,
      // Empty means say nothing and let Claude's own default apply, which is
      // what every session did before this was a setting.
      autocompact: get().settings.autocompact || null,
      ...(args.resumeSessionId
        ? { resumeSessionId: args.resumeSessionId }
        : claudeSessionId
          ? { claudeSessionId }
          : {}),
      // A copy: the old conversation is read, and this one is written under the new id above.
      ...(args.forkFrom && claudeSessionId && !args.resumeSessionId ? { forkFrom: args.forkFrom } : {}),
      ...(args.project ? { project: args.project } : {}),
    });
    /*
     * The tab may be gone: starting takes a moment, and closing one that says
     * "starting…" is an ordinary thing to do.
     *
     * `closeSession` kills the pty by the id on the record, and the record has
     * none yet — so nothing was killed, and this line then put the session back
     * as `{ptyId, pid, cwd, status}` with no id, no title and no kind: a real
     * Claude running with no tab, no entry in the roster, and no way to stop it
     * short of restarting the app. Kill what we just started instead.
     */
    if (!get().sessions[sessionId]) {
      window.api.pty.kill(result.id);
      return;
    }
    ptyIndex.set(result.id, sessionId);
    queueMicrotask(() => reportShownAgain(sessionId));
    set((state) => ({
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...state.sessions[sessionId],
          ptyId: result.id,
          pid: result.pid,
          cwd: result.cwd,
          status: 'running',
          exitCode: null,
        },
      },
    }));
    // A session that was left on autopilot comes back on it. The pty has to exist
    // first — there is nothing to watch until then.
    if (args.autopilot) window.api.pty.autopilot(sessionId, true);
    // One more running: if that is over the cap, a minimized one gives its process back.
    if (kind === 'claude') setTimeout(() => get().enforceSessionCap(), 500);
    // Its text size is stored, but a terminal is born at the global size. Without
    // this, a group's size — or a tab's own — is remembered everywhere except in
    // the one place it shows.
    if (args.groupId || args.fontSize != null) applyGroupAppearance(get);
  } catch (error) {
    announce(sessionId, `\r\n\x1b[38;5;203mFailed to start session: ${String(error)}\x1b[0m\r\n`);
    if (!get().sessions[sessionId]) return;
    set((state) => ({
      sessions: {
        ...state.sessions,
        [sessionId]: { ...state.sessions[sessionId], status: 'exited', exitCode: -1 },
      },
    }));
  }
  schedulePersist(get);
}

/**
 * A session that hosts Claude but is not running it right now.
 *
 * Having a conversation counts as much as being opened as one: typing `claude`
 * into a shell tab is how most sessions actually start, and such a tab is no less
 * a Claude session than one the app launched. A shell that never ran Claude is
 * left alone.
 */
function isIdleClaudeSession(session: Session) {
  const hostsClaude = session.kind === 'claude' || Boolean(session.claudeSessionId);
  if (!hostsClaude) return false;
  if (session.status === 'exited') return true;
  return !session.foreground?.includes('claude');
}

function defaultTitle(kind: SessionKind, profile: Profile) {
  if (kind === 'claude') return 'claude';
  if (kind === 'login') return 'sign in';
  return (profile.shell || 'shell').split('/').pop() || 'shell';
}

/** Chrome-like group colours, distinct from the account palette. */
const GROUP_COLORS = ['#7dcfff', '#f7768e', '#9ece6a', '#e0af68', '#bb9af7', '#41a6b5', '#ff9e64'];

function withGroup(
  sessions: Record<string, Session>,
  ids: string[],
  groupId: string | null,
): Record<string, Session> {
  const next = { ...sessions };
  for (const id of ids) if (next[id]) next[id] = { ...next[id], groupId };
  return next;
}

/**
 * Push each group's text size down to its terminals. A group that sets none falls
 * back to the global size, so removing the override restores it rather than
 * leaving the terminal at whatever it happened to be.
 */
function applyGroupAppearance(get: () => State) {
  const state = get();
  for (const session of Object.values(state.sessions)) setTerminalFontSize(session.id, terminalFontSizeFor(state, session.id));
}

/**
 * The text size one session's terminal is drawn at.
 *
 * A group speaks for everything inside it; a tab on its own speaks for itself.
 * Either way, no override means the global size — so clearing one restores it
 * instead of leaving the terminal wherever it happened to be.
 *
 * Asked when a terminal is made as well as when a size changes. A terminal is
 * made the first time its tab is shown, and it used to be made at the global
 * size: so a group's size reached the tabs already open and missed every other
 * tab in the group until the size was changed again.
 */
export function terminalFontSizeFor(state: Pick<State, 'sessions' | 'groups' | 'settings'>, sessionId: string): number {
  const session = state.sessions[sessionId];
  if (!session) return state.settings.fontSize;
  const override = session.groupId ? state.groups.find((group) => group.id === session.groupId)?.fontSize : session.fontSize;
  return override ?? state.settings.fontSize;
}

/** Every terminal at its own size again, after something set them all to the global one. */
export function reapplyTerminalSizes() {
  applyGroupAppearance(() => useStore.getState());
}

/* ---------- A project in an IDE window of its own ---------- */

/** Everything a folder panel takes with it to another window: itself, its docked tools, its unsaved edits, its terminal. */
function bundleOf(panelId: string) {
  const state = useStore.getState();
  const panel = state.panels[panelId];
  if (!panel || panel.kind !== 'files') return null;
  const docked = (panel.dockTools ?? []).map((id) => state.panels[id]).filter((one): one is Panel => Boolean(one));
  // The terminal docked under it, still running; one taken out into the workbench as a tab of its own stays there.
  const shellId = panel.terminalId && !panel.terminalOut && state.sessions[panel.terminalId] ? panel.terminalId : null;
  const sideIds = sideSessionsOf(panel, state.sessions);
  const sideId = panel.sideSessionId && sideIds.includes(panel.sideSessionId) ? panel.sideSessionId : (sideIds[0] ?? null);
  const sessions: IdeHandoffSession[] = [
    ...(shellId ? [{ id: shellId, panelId, slot: 'terminal' as const, ptyId: state.sessions[shellId].ptyId, session: state.sessions[shellId], screen: screenOf(shellId) }] : []),
    ...sideIds.map((id) => ({ id, panelId, slot: 'side' as const, ptyId: state.sessions[id].ptyId, session: state.sessions[id], screen: screenOf(id) })),
  ];
  const buffers = panel.open
    .map((path) => state.buffers[path])
    .filter((buffer): buffer is Buffer => Boolean(buffer && !buffer.loading && buffer.text !== buffer.savedText));
  const moved: FilePanel = { ...panel, terminalId: shellId, terminalOut: shellId ? panel.terminalOut ?? null : null, sideSessionId: sideId, sideSessions: sideIds };
  return { panel: moved, panels: [moved, ...docked], buffers, sessions };
}

/** The panel, its tools and its terminal leave this window: forgotten here, and nothing stopped. */
function letGo(bundle: NonNullable<ReturnType<typeof bundleOf>>) {
  const panelId = bundle.panel.id;
  for (const one of bundle.sessions) {
    // The other window keeps the screen from now on; an old copy here would come back above it.
    window.api.pty.forgetScrollback(one.id);
    if (one.ptyId) ptyIndex.delete(one.ptyId);
    disposeTerminal(one.id);
    outputTails.delete(one.id);
    window.clearTimeout(busyTimers.get(one.id));
    busyTimers.delete(one.id);
  }
  followTree(panelId, null);
  followTree(`${panelId}:git`, null);
  for (const panel of bundle.panels) forgetPanel(panel.id);
  useStore.setState((prev) => {
    const panels = { ...prev.panels };
    for (const panel of bundle.panels) delete panels[panel.id];
    const sessions = { ...prev.sessions };
    for (const one of bundle.sessions) delete sessions[one.id];
    // An unsaved edit lives in one window at a time: it went, unless another folder here still shows the file.
    const stillOpen = new Set(Object.values(panels).flatMap((panel) => (panel.kind === 'files' ? panel.open : [])));
    const buffers = { ...prev.buffers };
    for (const buffer of bundle.buffers) if (!stillOpen.has(buffer.path)) delete buffers[buffer.path];
    const layout = removeTab(prev.layout, panelId);
    const leaves = allLeaves(layout);
    return {
      panels,
      sessions,
      buffers,
      layout,
      activeLeafId: leaves.some((leaf) => leaf.id === prev.activeLeafId) ? prev.activeLeafId : (leaves[0]?.id ?? ''),
      zoomedLeafId: leaves.some((leaf) => leaf.id === prev.zoomedLeafId) ? prev.zoomedLeafId : null,
      minimized: prev.minimized.filter((entry) => entry.sessionId !== panelId),
    };
  });
  schedulePersist(() => useStore.getState());
}

/**
 * Take a project out into an IDE window of its own: the folder, its open
 * files, its unsaved edits, its tool windows and its running terminal. When
 * it is already in one, that window comes to the front and nothing moves.
 */
export async function openInIdeWindow(panelId: string): Promise<{ ok: boolean; focused?: boolean; error?: string }> {
  const bundle = bundleOf(panelId);
  if (!bundle) return { ok: false, error: 'Only a folder can go into an IDE window.' };
  const leaf = makeLeaf([panelId]);
  const answer = await window.api.ideWindow.open({
    root: bundle.panel.root,
    layout: leaf,
    activeLeaf: leaf.id,
    settings: useStore.getState().settings,
    panels: bundle.panels,
    buffers: bundle.buffers,
    sessions: bundle.sessions,
    bounds: null,
  });
  if (answer.ok && !answer.focused) letGo(bundle);
  return answer;
}

/**
 * An extension's panel, out into a window of its own — a board or a cluster on
 * a second screen — and back. What the panel shows is read again there: its
 * frame starts over, the way it does after it hibernated.
 */
function extensionBundle(panelId: string) {
  const panel = useStore.getState().panels[panelId];
  if (!panel || panel.kind !== 'extension') return null;
  return { panel: panel as unknown as FilePanel, panels: [panel], buffers: [] as Buffer[], sessions: [] as IdeHandoffSession[] };
}

export async function openInPanelWindow(panelId: string): Promise<{ ok: boolean; error?: string }> {
  const bundle = extensionBundle(panelId);
  if (!bundle) return { ok: false, error: 'Only an extension\'s view can go into a window of its own.' };
  const leaf = makeLeaf([panelId]);
  const answer = await window.api.ideWindow.open({
    kind: 'panel',
    root: '',
    layout: leaf,
    activeLeaf: leaf.id,
    settings: useStore.getState().settings,
    panels: bundle.panels,
    buffers: [],
    sessions: [],
    bounds: null,
  });
  if (answer.ok) letGo(bundle);
  return answer;
}

/** The IDE window's project, back into the workbench as a tab; this window then closes. */
export async function moveBackToWorkbench(): Promise<{ ok: boolean; error?: string }> {
  const state = useStore.getState();
  const panelId = allTabs(state.layout).find((id) => state.panels[id]?.kind === 'files');
  const extensionId = panelId ? null : allTabs(state.layout).find((id) => state.panels[id]?.kind === 'extension');
  const bundle = panelId ? bundleOf(panelId) : extensionId ? extensionBundle(extensionId) : null;
  if (!bundle) return { ok: false, error: 'There is no project here to move back.' };
  const answer = await window.api.ideWindow.giveBack({ panels: bundle.panels, buffers: bundle.buffers, sessions: bundle.sessions });
  if (answer.ok) letGo(bundle);
  return answer;
}

/**
 * Running sessions to another window as tabs of their own: a window of another
 * computer takes them from this one, and gives them back. They go on running;
 * their screen goes with them. Only tabs, in the layout or the dock: a folder's
 * terminal goes with its folder.
 */
export async function giveSessions(sessionIds: string[], to: string): Promise<{ ok: boolean; error?: string }> {
  const state = useStore.getState();
  const tabs = new Set([...allTabs(state.layout), ...state.minimized.map((entry) => entry.sessionId)]);
  const ids = sessionIds.filter((id) => state.sessions[id] && tabs.has(id));
  if (!ids.length) return { ok: false, error: 'Only a session that is a tab of its own can move.' };
  const sessions: IdeHandoffSession[] = ids.map((id) => ({ id, panelId: '', slot: 'tab' as const, ptyId: state.sessions[id].ptyId, session: state.sessions[id], screen: screenOf(id) }));
  const answer = await window.api.ideWindow.giveSessions({ to, sessions });
  if (answer.ok) letGoSessions(ids);
  return answer;
}

/** Tabs that went to another window: forgotten here, and nothing stopped. */
function letGoSessions(ids: string[]) {
  for (const id of ids) {
    const ptyId = useStore.getState().sessions[id]?.ptyId;
    window.api.pty.forgetScrollback(id);
    if (ptyId) ptyIndex.delete(ptyId);
    disposeTerminal(id);
    outputTails.delete(id);
    window.clearTimeout(busyTimers.get(id));
    busyTimers.delete(id);
  }
  useStore.setState((prev) => {
    const sessions = { ...prev.sessions };
    let layout = prev.layout;
    for (const id of ids) {
      delete sessions[id];
      layout = removeTab(layout, id);
    }
    const leaves = allLeaves(layout);
    return {
      sessions,
      layout,
      activeLeafId: leaves.some((leaf) => leaf.id === prev.activeLeafId) ? prev.activeLeafId : (leaves[0]?.id ?? ''),
      zoomedLeafId: leaves.some((leaf) => leaf.id === prev.zoomedLeafId) ? prev.zoomedLeafId : null,
      minimized: prev.minimized.filter((entry) => !ids.includes(entry.sessionId)),
    };
  });
  schedulePersist(() => useStore.getState());
}

/** Take what another window handed this one: unsaved edits, running terminals and, coming back, the panels. */
async function takeHandoff() {
  const handoff = await window.api.ideWindow.take().catch(() => null);
  if (handoff) applyHandoff(handoff);
}

function applyHandoff(handoff: IdeHandoff) {
  const arriving = handoff.panels ?? [];
  useStore.setState((prev) => {
    const buffers = { ...prev.buffers };
    for (const buffer of handoff.buffers) buffers[buffer.path] = buffer;
    const sessions = { ...prev.sessions };
    // A tab's group was its old window's: groups are each window's own.
    for (const one of handoff.sessions) sessions[one.id] = one.slot === 'tab' ? { ...one.session, groupId: null } : one.session;
    const panels = { ...prev.panels };
    for (const panel of arriving) panels[panel.id] = panel;
    // Each terminal back under the folder it belonged to: a window's boot leaves a folder's terminal empty.
    for (const one of handoff.sessions) {
      const owner = panels[one.panelId];
      if (owner?.kind !== 'files') continue;
      if (one.slot === 'side') {
        const list = [...new Set([...(owner.sideSessions ?? []), one.id])];
        panels[one.panelId] = { ...owner, sideSessions: list, sideSessionId: owner.sideSessionId && list.includes(owner.sideSessionId) ? owner.sideSessionId : one.id };
      } else panels[one.panelId] = { ...owner, terminalId: one.id };
    }
    let layout = prev.layout;
    let activeLeafId = prev.activeLeafId;
    const tab = arriving.find((panel) => panel.kind === 'files') ?? arriving.find((panel) => panel.kind === 'extension');
    if (tab) {
      const leafId = findLeaf(layout, activeLeafId) ? activeLeafId : (allLeaves(layout)[0]?.id ?? '');
      layout = insertTab(layout, leafId, tab.id);
      activeLeafId = leafId;
    }
    // Sessions that came as tabs of their own, into the pane in front.
    for (const one of handoff.sessions) {
      if (one.slot !== 'tab') continue;
      const leafId = findLeaf(layout, activeLeafId) ? activeLeafId : (allLeaves(layout)[0]?.id ?? '');
      layout = insertTab(layout, leafId, one.id);
      activeLeafId = leafId;
    }
    return { buffers, sessions, panels, layout, activeLeafId };
  });
  // Its screen as it left, then whatever it printed on the way, then the live output.
  for (const one of handoff.sessions) {
    if (one.ptyId) ptyIndex.set(one.ptyId, one.id);
    if (one.screen) writeToTerminal(one.id, one.screen);
    const since = one.ptyId ? handoff.output[one.ptyId] : '';
    if (since) writeToTerminal(one.id, since);
  }
  for (const panel of arriving) if (panel.kind === 'files') void useStore.getState().followFolderGit(panel.id);
  schedulePersist(() => useStore.getState());
}

/* ---------- A project's own session, at the right of its folder ---------- */

/** What a project's session is told when it starts: what it is for, what it can see, and how to work. */
function projectPrompt(root: string, projectFile: string | null | undefined, mode: 'onDemand' | 'agent', reach: 'project' | 'all') {
  return [
    `You are the session of the project at ${root}${projectFile ? ` (opened from ${projectFile})` : ''}, docked beside it in Smart Terminal's IDE.`,
    'You are a normal session. What is different is what you can see:',
    '- ide_context: the file in front and the files open in the IDE right now. Ask it before acting on "this file" or "the open one".',
    `- history_sessions, history_search, history_read: the other sessions this machine has kept — ${reach === 'all' ? 'every one of them' : "this project's"} — what was asked, answered and run in them. Look there for earlier work, decisions and failures before redoing anything, and say which session you found it in.`,
    mode === 'agent'
      ? 'How to work: as an agent. Take the next step on your own within this project and keep going until the task is done; say what you did as you go. Build failures in this project are sent to you: look at why and fix them. Anything that publishes outside this machine — pushing, opening a pull request, deploying — still needs the person to say yes.'
      : 'How to work: on demand. Do what you are asked; ask before going beyond it.',
  ].join('\n');
}

/** The sessions docked in a folder that are still there, in order. */
export function sideSessionsOf(panel: FilePanel, sessions: Record<string, Session>): string[] {
  const ids = [...(panel.sideSessions ?? []), ...(panel.sideSessionId ? [panel.sideSessionId] : [])];
  return [...new Set(ids)].filter((id) => sessions[id]);
}

function patchFolder(panelId: string, patch: Partial<FilePanel>) {
  useStore.getState().patchPanel(panelId, patch);
}

/** The Sessions tool window: shown or put away. Opening it with nothing in it offers to start or continue one. */
export async function toggleProjectSession(panelId: string, { fresh = false }: { fresh?: boolean } = {}) {
  const state = useStore.getState();
  const panel = state.panels[panelId];
  if (!panel || panel.kind !== 'files' || !panel.root) return;
  if (fresh) {
    await startProjectSession(panelId);
    return;
  }
  const live = sideSessionsOf(panel, state.sessions);
  if (!live.length && !(panel.sideKept ?? []).length && !panel.sideOpen) {
    await startProjectSession(panelId);
    return;
  }
  patchFolder(panelId, { sideOpen: !panel.sideOpen, ...(live.length && !live.includes(panel.sideSessionId ?? '') ? { sideSessionId: live[0] } : {}) });
}

/**
 * A new session for the project, docked in its folder: in a group when one is
 * given, continuing a conversation when one is given.
 */
export async function startProjectSession(panelId: string, { groupId = null, resume }: { groupId?: string | null; resume?: string } = {}) {
  const state = useStore.getState();
  const panel = state.panels[panelId];
  if (!panel || panel.kind !== 'files' || !panel.root) return;
  const profile = state.profiles.find((p) => p.id === state.settings.defaultProfileId) ?? state.profiles[0];
  if (!profile) return;
  const mode = state.settings.projectSessionMode ?? 'onDemand';
  const reach = state.settings.sessionHistoryReach ?? 'project';
  const sessionId = crypto.randomUUID();
  patchFolder(panelId, { sideSessions: [...sideSessionsOf(panel, state.sessions), sessionId], sideSessionId: sessionId, sideOpen: true });
  await spawnInto(useStore.setState as never, useStore.getState, {
    sessionId,
    profile,
    kind: 'claude',
    cwd: panel.root,
    customTitle: null,
    groupId,
    ...(resume ? { resumeSessionId: resume } : {}),
    autopilot: mode === 'agent',
    project: { root: panel.root, mode, prompt: projectPrompt(panel.root, panel.projectFile, mode, reach) },
  });
  const started = useStore.getState().sessions[sessionId];
  if (started?.claudeSessionId) {
    const now = useStore.getState().panels[panelId];
    if (now?.kind === 'files') {
      const kept = (now.sideKept ?? []).filter((one) => one.conversation !== started.claudeSessionId);
      patchFolder(panelId, { sideConversation: started.claudeSessionId, sideKept: [{ conversation: started.claudeSessionId, title: null, groupId }, ...kept].slice(0, 12) });
    }
  }
  if (groupId) applyGroupAppearance(useStore.getState);
  tellShowing(panelId);
}

/** Put a session docked here in front. */
export function showSideSession(panelId: string, sessionId: string) {
  patchFolder(panelId, { sideSessionId: sessionId, sideOpen: true });
  useStore.getState().markActivity?.(sessionId);
}

/** Close one of the folder's sessions; the next one takes the front. */
export function closeSideSession(panelId: string, sessionId: string) {
  const state = useStore.getState();
  const panel = state.panels[panelId];
  if (!panel || panel.kind !== 'files') return;
  state.requestClose(sessionId);
  // Asked about first when it is running; gone from the list once it is gone.
  const tidy = () => {
    const now = useStore.getState();
    const current = now.panels[panelId];
    if (!current || current.kind !== 'files') return;
    const left = sideSessionsOf(current, now.sessions);
    // The last one closed takes the panel with it, rather than leaving an empty column beside the editor.
    patchFolder(panelId, {
      sideSessions: left,
      sideSessionId: left.includes(current.sideSessionId ?? '') ? current.sideSessionId : (left[0] ?? null),
      ...(left.length ? {} : { sideOpen: false }),
    });
  };
  tidy();
  window.setTimeout(tidy, 400);
}

/** A session from the workbench, brought into the folder: its tab goes, it is docked here. */
export function bringIntoSide(panelId: string, sessionId: string) {
  const state = useStore.getState();
  const panel = state.panels[panelId];
  if (!panel || panel.kind !== 'files' || !state.sessions[sessionId]) return;
  useStore.setState((prev) => {
    const layout = removeTab(prev.layout, sessionId);
    const leaves = allLeaves(layout);
    return {
      layout,
      activeLeafId: leaves.some((leaf) => leaf.id === prev.activeLeafId) ? prev.activeLeafId : (leaves[0]?.id ?? ''),
      minimized: prev.minimized.filter((entry) => entry.sessionId !== sessionId),
    };
  });
  patchFolder(panelId, { sideSessions: [...sideSessionsOf(panel, state.sessions), sessionId], sideSessionId: sessionId, sideOpen: true });
  tellShowing(panelId);
}

/** And back out: a tab of the workbench again, in the pane in front. */
export function sendToWorkbench(panelId: string, sessionId: string) {
  const state = useStore.getState();
  const panel = state.panels[panelId];
  if (!panel || panel.kind !== 'files') return;
  const left = sideSessionsOf(panel, state.sessions).filter((id) => id !== sessionId);
  patchFolder(panelId, { sideSessions: left, sideSessionId: left[0] ?? null });
  useStore.setState((prev) => {
    const leafId = findLeaf(prev.layout, prev.activeLeafId) ? prev.activeLeafId : (allLeaves(prev.layout)[0]?.id ?? '');
    return { layout: insertTab(prev.layout, leafId, sessionId), activeLeafId: leafId };
  });
  schedulePersist(() => useStore.getState());
}

/** A group made of sessions docked in a folder. Not `createGroup`, which gathers its members into a pane of their own. */
export function groupSideSessions(sessionIds: string[], name: string) {
  const id = crypto.randomUUID();
  const used = new Set(useStore.getState().groups.map((g) => g.color));
  const color = GROUP_COLORS.find((c) => !used.has(c)) ?? GROUP_COLORS[0];
  useStore.setState((state) => ({
    groups: [...state.groups, { id, name, color, fontSize: null, collapsed: false, arrangement: 'tabs' as const }],
    sessions: withGroup(state.sessions, sessionIds, id),
  }));
  window.api.groups.save(useStore.getState().groups);
  applyGroupAppearance(useStore.getState);
  schedulePersist(() => useStore.getState());
  return id;
}

/** Tell a folder's project session what the folder shows: the file in front, the files open. */
export function tellShowing(panelId: string) {
  const panel = useStore.getState().panels[panelId];
  if (!panel || panel.kind !== 'files') return;
  for (const id of panel.sideSessions ?? []) window.api.ideWindow.showing(id, panel.active ?? null, panel.open ?? []);
}

// An agent hears about a build that failed in its project, without being asked to look.
onBuildEnded((task) => {
  if (task.status !== 'failed') return;
  const state = useStore.getState();
  if ((state.settings.projectSessionMode ?? 'onDemand') !== 'agent') return;
  for (const panel of Object.values(state.panels)) {
    if (panel.kind !== 'files' || !panel.root || !panel.sideSessionId) continue;
    const session = state.sessions[panel.sideSessionId];
    if (!session?.ptyId || !(task.cwd === panel.root || task.cwd.startsWith(`${panel.root}/`))) continue;
    const sideId = panel.sideSessionId;
    const what = `The build "${task.title}"${task.module ? ` of ${task.module}` : ''} failed${task.error ? `: ${task.error}` : ''} (${task.command}, in ${task.cwd}). Find out why and fix it.`;
    state.sendInput(sideId, what);
    window.setTimeout(() => useStore.getState().sendInput(sideId, '\r'), 150);
  }
});
