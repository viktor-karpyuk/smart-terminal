export type Direction = 'row' | 'column';

/** A pane: one rectangle on screen holding a tab strip of sessions. */
export interface LeafNode {
  id: string;
  type: 'leaf';
  tabs: string[];
  active: string | null;
  /**
   * An empty pane that was asked for, not one left behind. Splitting the screen
   * gives you somewhere to put something; a pane emptied by closing its last tab
   * is just gone. Without the distinction, pruning cannot tell them apart.
   */
  placeholder?: boolean;
}

/** A container splitting its area between children along one axis. */
export interface SplitNode {
  id: string;
  type: 'split';
  direction: Direction;
  children: LayoutNode[];
  sizes: number[];
}

export type LayoutNode = LeafNode | SplitNode;

export type DropSide = 'left' | 'right' | 'top' | 'bottom' | 'center';

/**
 * A tab set aside. It is out of the layout — which is exactly what hands its pane
 * back to its neighbours — but its session keeps running, so this is only about
 * where it is shown, never about what it is doing.
 *
 * Because it is not in the layout, the window has to name it somewhere else or a
 * restart would lose it; `electron/restore.js` reads this list alongside the tree.
 */
export interface MinimizedTab {
  sessionId: string;
  /** The pane it came from, so it goes back there if that pane is still around. */
  leafId: string | null;
  /** Minimized together, and restored together: one click brings the set back. */
  groupId: string | null;
  /**
   * Where its pane sat, for when that pane is gone by the time it comes back (it
   * was alone in it): a neighbouring pane and the side of it, so a tool window
   * put to the right comes back to the right.
   */
  anchor?: { leafId: string; side: 'left' | 'right' | 'top' | 'bottom' } | null;
}

/** `login` runs `claude auth login` so a profile can be signed in from inside the app. */
export type SessionKind = 'claude' | 'shell' | 'login';

export interface Session {
  id: string;
  title: string;
  customTitle: string | null;
  profileId: string;
  /** Where the shell is *right now* — tracked live, since the user can `cd` freely. */
  cwd: string;
  /** The folder the session was started in, kept so a restart lands in the same place. */
  startCwd: string;
  kind: SessionKind;
  pid: number | null;
  /** Current pty in the main process; changes when the session is restarted. */
  ptyId: string | null;
  /** The conversation id passed to `claude --session-id`, so its transcript is findable. */
  claudeSessionId: string | null;
  /** Set when the account behind this session reported it was out of usage. */
  limitHit: boolean;
  /** Which account this conversation was carried over from, if any. */
  handoffFrom: { profileId: string; at: number } | null;
  /** Whether this session's conversation is being kept in the database. */
  recording: boolean;
  /** The command the shell is currently running, or null at a prompt. */
  foreground: string | null;
  /**
   * The whole command line of whatever was last running here, kept so it can be
   * offered again after a restart. `foreground` is the short name for showing;
   * this is the line, which is the only thing that can actually be re-run.
   */
  lastCommand: string | null;
  /** Start that command again by itself when this session comes back. */
  resumeCommand: boolean;
  /** Set on a restored session that has a command waiting to be offered. */
  offerCommand: string | null;
  /** The group this session belongs to, if any. */
  groupId: string | null;
  /**
   * A look of its own, for a tab that stands alone. A group governs the look of
   * everything in it, so these only apply while `groupId` is null — joining a group
   * hides them rather than discarding them, and leaving one brings them back.
   */
  color: string | null;
  fontSize: number | null;
  /**
   * Keep going on its own when the only thing stopping it is nobody saying "go".
   * It never answers a question that needs a person; those are exactly the stops
   * worth keeping.
   */
  autopilot: boolean;
  /** What autopilot last saw: working, waiting on you, finished, or off. */
  autopilotState: 'off' | 'watching' | 'working' | 'nudged' | 'waiting-for-you' | 'done';
  /** The tool it is asking permission for, while it waits on you. */
  autopilotAsking: string | null;
  /**
   * `paused` is not a kind of `exited`. Exited is what happened to it; paused is
   * a decision about it, and the difference is what it does next: an exited tab
   * offers to restart, a paused one offers to pick up exactly where it stopped.
   */
  status: 'starting' | 'running' | 'exited' | 'paused';
  exitCode: number | null;
  /** Output seen since the session was last focused. */
  unread: boolean;
  /** True while output is still arriving — a rough "Claude is working" light. */
  busy: boolean;
  createdAt: number;
  /**
   * Who paused it: the person, the minimize policy, or the running cap. A
   * session the policy paused is resumed by the policy when it comes back;
   * one the person paused waits for the person.
   */
  pausedBy?: 'user' | 'minimize' | 'cap' | null;
  /** Minimized mid-turn under a pause policy: paused the moment it goes quiet. */
  pauseWhenIdle?: boolean;
}

export interface Profile {
  id: string;
  name: string;
  color: string;
  configDir: string | null;
  cwd: string;
  shell: string | null;
  claudeCommand: string;
  claudeArgs: string[];
  env: Record<string, string>;
  /** Account to carry sessions over to when this one runs out of usage. */
  fallbackProfileId: string | null;
}

/**
 * A named set of sessions that belong to the same piece of work — "KS-ERP", say.
 *
 * A group is deliberately not part of the layout tree: its members can sit in one
 * pane as tabs or be spread across several, and the group survives either way.
 * That is what lets it be re-arranged as a unit without losing what it is.
 */
export interface SessionGroup {
  id: string;
  name: string;
  color: string;
  /** Overrides the global text size for every session in the group. */
  fontSize: number | null;
  /**
   * Whether its Claude sessions are paused when minimized: a process given back
   * while nobody is looking at the tab. null follows the app's own setting.
   */
  pauseOnMinimize?: boolean | null;
  /** Collapsed in the tab strip, the way a browser folds a tab group away. */
  collapsed: boolean;
  /**
   * How its sessions were last laid out. Remembered so that closing a group and
   * opening it again gives back the arrangement someone chose, not a default pile
   * of tabs that merely share a name.
   */
  arrangement: GroupArrangement | null;
}

/** How a group's sessions are arranged when it is laid out as a unit. */
export type GroupArrangement = 'tabs' | 'columns' | 'rows' | 'grid';

/**
 * A tab that is not a session: a folder on the left, the file you are looking at
 * on the right.
 *
 * It is a tab rather than a sidebar on purpose. Everything the app can already do
 * to a section — split it, drag it somewhere else, fill the window with it, set
 * it aside — it can then do to this, for free and without a single special case.
 */
export interface FilePanel {
  id: string;
  kind: 'files';
  /** The folder the tree is rooted at. */
  root: string;
  /**
   * Git is not a tab of its own — it is the same tab looking at the same folder
   * a different way, reached from the icon in the tree's own corner. A second
   * tab would have meant choosing between them in the strip, when what is
   * wanted is the repository *of the folder you are already in*.
   */
  /**
   * Git is open as a tab in the content row, beside the files. Not a mode: the
   * tree never goes away, and closing Git leaves you on whatever file you had —
   * so there is nothing to be in and nothing to remember.
   */
  gitOpen: boolean;
  /** The repository `root` is inside, once git has been asked. */
  gitRoot: string | null;
  gitView: GitView;
  gitGrouping: GitGrouping;
  /** Folders collapsed in the changes tree. */
  gitCollapsed: string[];
  message: string;
  amend: boolean;
  selectedSha: string | null;
  /** The changed file whose diff is showing, as a repository-relative path. */
  selectedPath: string | null;
  selectedBranch: string | null;
  /** Which session's folder this followed, if it was opened from one. */
  followsSessionId: string | null;
  /**
   * What is typed in the tree's search box.
   *
   * Not kept across a restart on purpose: a folder that opens into the middle
   * of a search nobody remembers making is a folder that looks empty. The
   * tree's own shape below is untouched while this is set, so clearing it puts
   * everything back exactly as it was.
   */
  find?: string;
  /** Which view the side column shows: the folder's files, or a search inside them. */
  sideView?: 'explorer' | 'search' | 'outline' | 'commit';
  /** Opened as a project from this build file (Open as Project): its modules, ../ ones too, are the project. */
  projectFile?: string | null;
  /** The side column folded away (IntelliJ's Project button hides its window). */
  treeHidden?: boolean;
  /**
   * Tool windows docked in this folder, as IntelliJ docks them: tabs in a
   * strip at the foot of the folder, right of its stripe. `dockShown` is the
   * one in front (null: the strip is folded away), `dockHeight` its height.
   */
  dockTools?: string[];
  dockShown?: string | null;
  dockHeight?: number;
  /** Structure shown under the side view, as IntelliJ stacks it under Commit. */
  structureBelow?: boolean;
  /**
   * How the explorer shows the folder: its files as they are on disk
   * (`files`), or a view a language extension contributes — Java's packages,
   * or the project's modules, source roots and dependencies.
   */
  explorerView?: string;
  /** The folder itself folded away in the explorer, the way an editor's root section folds. */
  rootCollapsed?: boolean;
  /** Folders opened in the tree, so it keeps its shape across a restart. */
  expanded: string[];
  /** How wide the tree is. Per panel, because two folders are not equally deep. */
  treeWidth: number;
  /**
   * How wide the changed-files list is inside Git, as a percentage of the pane.
   *
   * A percentage rather than pixels because this divider sits inside a pane
   * that is itself resizable: a list pinned at 380px is a third of one window
   * and the whole of another. Per panel, like the tree's own width — somebody
   * reading a diff wants one thing, somebody staging forty files wants another.
   */
  gitListWidth?: number;
  /** Files open in the editor, in tab order. */
  open: string[];
  /** The one in front. */
  active: string | null;
  /**
   * A terminal under the editor, the way an editor has always had one.
   *
   * It is a real session with a real shell, rooted at this folder — but it is not
   * a tab: it belongs to the panel, is not in the layout, and is not saved. That
   * last part is deliberate rather than lazy. A shell's worth is the process
   * running in it, and no restart brings that back; reopening a folder to a fresh
   * prompt is honest, where reopening it to a dead one is not.
   */
  terminalId: string | null;
  /** Whether it is showing. Kept across a restart even though the shell is not. */
  terminalOpen: boolean;
  /** Its terminal, moved out of the folder into a tab of the workbench: the arrow on that tab puts it back. */
  terminalOut?: string | null;
  /** The project's own session, docked at the right: a normal Claude session that knows the project. */
  sideSessionId?: string | null;
  sideOpen?: boolean;
  sideWidth?: number;
  /** Its conversation, so it can be continued after a restart. */
  sideConversation?: string | null;
  /** Every session docked in the folder's Sessions tool window; `sideSessionId` is the one in front. */
  sideSessions?: string[];
  /** Where the Sessions tool window docks: at the right, or along the foot. */
  sidePlace?: 'right' | 'bottom';
  sideHeight?: number;
  /** The conversations it had, so a restart can offer them back. */
  sideKept?: Array<{ conversation: string; title: string | null; groupId: string | null }>;
  /** Its Build window is open, as a tab of its strip: the builds run on this project. */
  buildOpen?: boolean;
  /** How tall, in pixels. Per panel: two folders are not worked on the same way. */
  terminalHeight: number;
}

/**
 * The session monitor, as a tab.
 *
 * A modal was the wrong shape for it. Watching a session is something you do
 * *while* working, not instead of working — and the app already has the right
 * container: a section, which can sit beside the terminal it is reporting on,
 * be moved, split, set aside and come back after a restart like anything else.
 */
export interface MonitorPanel {
  id: string;
  kind: 'monitor';
  /** The session it is showing, or null while none has been picked. */
  sessionId: string | null;
}

/**
 * The monitor looking at the database rather than at a session.
 *
 * A sentinel in the same slot a session id goes in, because it is the same
 * question — how is this doing — asked of the other thing the app keeps.
 */
export const STORAGE = '::storage';

/**
 * The extensions gallery, as a tab.
 *
 * A section for the same reason the monitor is one: it is something you read
 * while working, and a dialog would cover the thing you were about to change.
 */
export interface ExtensionsPanel {
  id: string;
  kind: 'extensions';
}

/**
 * A view an extension contributes, as a section of its own.
 *
 * It carries the folder rather than looking one up, because a panel that
 * follows whatever happens to be focused is a panel that changes what it is
 * showing while you are reading it. This one was opened on a repository and
 * stays on that repository until it is closed.
 */
export interface ExtensionViewPanel {
  id: string;
  kind: 'extension';
  /** Which contributed panel this is — `contributes.panels[].id`. */
  viewId: string;
  /** What it is called, kept here so the tab has a name before the frame loads. */
  title: string;
  /** The repository it was opened on, for a panel that needs one. */
  root: string | null;
  /**
   * What the panel asked to be given back when it comes back — its open tabs,
   * where it was looking. Opaque here and read by nothing but that panel.
   * Saved with the workspace, so it survives the app restarting and not only
   * the frame being rebuilt.
   */
  resume?: unknown;
  /**
   * Terminals of the panel's own, drawn inside it — the reviewer's, one per
   * pull request. Real sessions that are not tabs: not in the layout, and not
   * saved, for the same reason a folder's terminal is not.
   */
  term?: PanelTerminals;
  /** How tall the strip they are shown in is, in pixels. This one is kept. */
  termHeight?: number;
}

export interface PanelTerminals {
  /** Which subject the panel is showing now — a pull request's key — or none. */
  at: string | null;
  /** The session each subject has, and whether its strip is open. */
  byKey: Record<string, { sessionId: string; open: boolean; title: string }>;
}

/**
 * Housekeeping, as a tab: what the app and the work around it leave on disk,
 * and the buttons that give it back. A section rather than a dialog for the
 * same reason the monitor is one — it is read while working, and acted on in
 * passes, and a dialog would cover the terminal whose folder it is about.
 */
export interface HousekeepingPanel {
  id: string;
  kind: 'housekeeping';
}

/** Settings, as a tab: the same window, full size, beside the work it changes. */
export interface SettingsPanel {
  id: string;
  kind: 'settings';
}

/** The Find window: Find Usages' results, under the folder they were searched in. */
export interface UsagesPanel {
  id: string;
  kind: 'usages';
  /** The project it searches: each folder with code has a Find window of its own. */
  root?: string;
}

/** The Debug window: the stack, the variables and the controls of a stopped program. */
export interface DebugPanel {
  id: string;
  kind: 'debug';
  /** The project it debugs: each folder with code has a Debug window of its own. */
  root?: string;
}

/** A folder's Git, moved out of its tool strip into a pane of its own. */
export interface GitWindowPanel {
  id: string;
  kind: 'git';
  /** The folder whose Git this is. */
  files: string;
  root?: string;
}

/** What a section can hold besides a terminal. */
export type Panel = FilePanel | MonitorPanel | ExtensionsPanel | ExtensionViewPanel | HousekeepingPanel | SettingsPanel | UsagesPanel | DebugPanel | GitWindowPanel;

/**
 * Git's place in the content row. A file path is always absolute, so this can
 * never be mistaken for one.
 */
/** What the app's own chrome shows of Remote, the phone's server. */
export interface RemoteStatus {
  enabled: boolean;
  running: boolean;
  error: string | null;
  viewers: Array<{ ch: string; title: string; from: string; sessionId: string; deviceId: string; at: number; driven: boolean; resuming?: boolean }>;
}

export const GIT_TAB = '::git';

/** A diff tab in the editor's row, IntelliJ's "Commit: file": this prefix, then the file's absolute path. */
export const DIFF_TAB = '::diff:';
export const isDiffTab = (entry: string | null | undefined): boolean => Boolean(entry && entry.startsWith(DIFF_TAB));

export type GitView = 'changes' | 'history' | 'branches';
export type GitGrouping = 'directory' | 'module' | 'both' | 'files';

/**
 * A whole section set aside, and where it was.
 *
 * Unlike a single tab, a section has a *place* — it was beside something, on a
 * side, at a width. All three are kept so bringing it back is genuinely undoing
 * the minimize rather than dropping its tabs somewhere plausible.
 */
export interface MinimizedSection {
  id: string;
  tabs: string[];
  active: string | null;
  /** A tab in the pane it sat beside; a tab id survives the tree being rebuilt. */
  anchorTabId: string | null;
  /**
   * Every tab in the block it sat beside. Optional because sections set aside by
   * an earlier build were saved without it, and those still have to come back.
   */
  anchorTabs?: string[];
  side: 'left' | 'right' | 'top' | 'bottom' | null;
  share: number;
  /** What to call it in the dock: the group it belongs to, or its own tabs. */
  label: string;
  colour: string | null;
  at: number;
}

/**
 * A file being edited. Held apart from the panels because two panels showing the
 * same file must show the same unsaved text — the buffer belongs to the file, not
 * to the pane looking at it.
 */
export interface Buffer {
  path: string;
  /** What is in the editor now. */
  text: string;
  /** What was last read from or written to disk; equal to `text` means saved. */
  savedText: string;
  /** The modification time the text was read at, which is what a save is checked against. */
  mtimeMs: number;
  /** Set when the file changed on disk under an edit that is not saved yet. */
  conflict: { text: string; mtimeMs: number } | null;
  /** True while the file changed on disk and the editor took it silently. */
  reloadedAt: number | null;
  loading: boolean;
  error: string | null;
  readOnly: boolean;
}

/** What a close confirmation is about: one session, or a whole group of them. */
export interface PendingClose {
  sessionIds: string[];
  groupId: string | null;
}

export interface Settings {
  fontSize: number;
  /**
   * How big the text is in a file editor.
   *
   * Its own number, not the terminal's. They are read differently — a terminal
   * is watched at arm's length while something scrolls past, a file is read
   * closely and edited — and somebody who wants one bigger very often wants the
   * other left alone. The editor used to have no number at all: its stylesheet
   * asked for `--editor-size` and nothing ever set it, so every editor was
   * 12.5px and stayed 12.5px through anything you did to it.
   */
  editorFontSize: number;
  fontFamily: string;
  sidebarVisible: boolean;
  sidebarWidth: number;
  cursorBlink: boolean;
  scrollback: number;
  /**
   * Ask what a new session should be called before starting it.
   *
   * The app has always named them itself — `moraine`, `spindle`, `wren` — which
   * is a fine answer to "it needs *a* name" and a poor one to "which of these
   * nineteen tabs is the billing work". The generated name is offered as the
   * suggestion, so accepting it is one keystroke and nothing is slower than it
   * was for anybody who does not care.
   */
  askSessionName: boolean;
  /** At most this many characters of a name on a tab or in a list; the whole name is in its tooltip. */
  nameMaxChars: number;
  /**
   * Let a previewed HTML page run its own scripts.
   *
   * Off by default and worth keeping that way: a working tree is full of pages
   * nobody wrote to be opened here — a scraped article, a fixture, a saved
   * invoice — and a preview that runs them is a preview that can be made to
   * phone home the moment somebody clicks a file. On, a page behaves as it does
   * in a browser: its arrows, its tabs, its slides all work.
   *
   * Either way the frame has no origin of its own, so nothing it runs can read
   * the disk, the app, or anything the app has. What scripts buy is behaviour;
   * what they cost is that the page can talk to the network.
   */
  previewScripts: boolean;
  /** Move a session to another account by itself when its own runs out. */
  autoHandoff: boolean;
  /** Account new sessions belong to unless one is chosen explicitly. */
  defaultProfileId: string | null;
  /** Regex matched against session output to notice a usage limit. */
  limitPattern: string;
  /**
   * When Claude compacts a session by itself.
   *
   * The monitor has always been able to *say* that a session was running out of
   * room; this is the one thing that lets it be acted on. `auto` leaves Claude
   * to decide. A number is a window in tokens — a smaller one compacts sooner
   * and more often, which trades some history for never hitting the wall
   * mid-task; a larger one keeps more and compacts later.
   *
   * Empty means the app says nothing and Claude's own default applies, which is
   * what every session did before this existed.
   */
  autocompact: string;
  /** Keep a readable, searchable copy of every conversation in the database. */
  recordConversations: boolean;
  /** Include what each command printed. This is most of what the copies weigh. */
  recordCommandOutput: boolean;
  /** Days a conversation is kept; null keeps everything. Older rows and saved copies are removed. */
  conversationRetentionDays: number | null;
  /** How far a session sees into the others' history: its project's sessions, or all of them. */
  sessionHistoryReach?: 'project' | 'all';
  /** How a project's session works: when asked, or as an agent that acts on its own. */
  projectSessionMode?: 'onDemand' | 'agent';
  /** Minutes between quiet fetches of the open projects' repositories, for the incoming arrows; 0 never fetches on its own. */
  gitAutoFetchMinutes?: number;
  /** Interface appearance. `system` follows the OS setting. */
  theme: 'system' | 'light' | 'dark';
  /**
   * The interface theme used when the app is dark, and the one used when it is
   * light. Two, not one, so that following the system can still honour a
   * choice: the app moves between them as the OS does.
   */
  darkTheme: string;
  lightTheme: string;
  /** An accent of the person's own over the theme's, or null for the theme's. */
  accent: string | null;
  /** How big the interface's own text is, as a factor of the type scale. */
  uiScale: number;
  /** How rounded panels, buttons and menus are. */
  corners: 'square' | 'soft' | 'round';
  /** Terminal line height, as a multiple of the font size. */
  terminalLineHeight: number;
  /** Extra space between characters, in pixels. */
  terminalLetterSpacing: number;
  /** The weight regular text is drawn at; bold is drawn one step heavier. */
  terminalFontWeight: '300' | '400' | '500';
  cursorStyle: 'bar' | 'block' | 'underline';
  /** Terminal palette id, or `follow-app` to track the interface. */
  terminalPalette: string;
  /** Hand-picked colours layered over the chosen palette. */
  terminalOverrides: Record<string, string>;
  /** Terminal extension features turned off by hand; the rest follow the extension. */
  terminalFeaturesOff: string[];
  /**
   * How far a session can reach when it talks to other sessions through MCP.
   *
   * `group` — the default — is the other sessions in its own group, which is the
   * app's word for "the same piece of work". `all` is every running session.
   * `off` closes the channel. An ungrouped session reaches nobody on `group`:
   * not being in a group is not a group.
   */
  sessionMessaging: 'off' | 'group' | 'all';
  /**
   * How the file tree draws its icons. `colour` tints each one by what the file
   * is, which is the difference between finding a stylesheet by looking and
   * finding it by reading forty names.
   */
  fileIcons: 'outline' | 'solid' | 'colour' | 'none';
  /**
   * Folders are set apart from files on purpose. They are the thing you navigate
   * by, so their colour is worth choosing rather than inheriting whatever the
   * files happen to be — and `match` is for anyone who would rather they did.
   */
  folderColour: string;
  /** Whether an open folder is drawn differently from a shut one. */
  folderStyle: 'plain' | 'open-shut';
  /** How the project tree reads: its size, its colours, and what each row shows. */
  tree: TreeLook;
  /** Which readings the title bar shows: each one can be turned off. */
  titleBar: TitleBarItems;
  /**
   * Minutes an extension's panel may stay out of sight before its frame is let
   * go — a process of its own, 90 to 170 MB — and drawn again from where it was
   * when it is looked at. 0 keeps every one alive.
   */
  hibernateMinutes: number;
  /**
   * How code looks in the editor: which colour theme, the person's own themes,
   * and the typography and guides around it. Saved with the rest of the
   * settings, so it follows the person rather than the file.
   */
  /** Code Assistance (the IDE's tool windows) per folder: forced on or off; a folder not listed is decided by what it is. */
  codeAssistance: Record<string, 'on' | 'off'>;
  codeStyle: CodeStyleSettings;
  /** Settings language extensions declare, by extension id then key: `{ java: { 'format.indentSize': 4 } }`. */
  languageConfig: Record<string, Record<string, unknown>>;
  /** Language extensions the person has switched off for the editor, by language id, without uninstalling them. */
  languagesOff: string[];
  /**
   * Which lists the sidebar shows. Both by default: they are different things —
   * a session is work in progress, a folder is a place — and someone running
   * twenty sessions and one folder wants a different sidebar from someone
   * reading four repositories.
   */
  /**
   * Whether the lists beside the activity bar are open. Off, the sidebar is
   * only its strip of icons; the arrow at the top of the strip opens them, and
   * so does any of the three list buttons.
   */
  sidebarPanelOpen: boolean;
  sidebarShowSessions: boolean;
  sidebarShowFolders: boolean;
  /** The fleet's health, as a list beside the other two. */
  sidebarShowMonitor: boolean;
  /** Pause a Claude session when its tab is minimized, unless its group says otherwise. */
  pauseOnMinimize: boolean;
  /** Keep at most this many Claude sessions running; the rest, minimized ones first, are paused. 0 is no cap. */
  maxRunningClaude: number;
  /**
   * The most cores the sessions may take between them, and the most memory in GB.
   * 0 is no limit. -1 is "never chosen": at start it becomes the default share of
   * this machine, which cannot be written down before the machine is known.
   */
  limitCores: number;
  limitMemoryGb: number;
  /**
   * The clusters, when the Kubernetes extension is on.
   *
   * Only then: a list of clusters on the sidebar of somebody who does not run
   * Kubernetes is a permanent empty box. Installing the extension is what puts
   * it there, and uninstalling takes it away.
   */
  sidebarShowClusters: boolean;
  /**
   * The Code Reviewer's own menu — Dashboard, each repository, Coordination,
   * Usage, Settings — when the reviewer is installed. While it is on the
   * sidebar the panel drops its own row of the same links and keeps the room.
   */
  sidebarShowReviewer: boolean;
  /**
   * Jenkins' own menu — the tree of folders and jobs, and the views — when the
   * Jenkins extension is installed. While it is on the sidebar the panel drops
   * its own copy of it and keeps the room, like the reviewer's.
   */
  sidebarShowJenkins: boolean;
  /**
   * Folded away rather than closed. Two different acts: collapsing keeps the
   * heading, so you can see the count and open it again without remembering it
   * was ever there; closing takes the whole thing off the sidebar.
   */
  sidebarSessionsCollapsed: boolean;
  sidebarFoldersCollapsed: boolean;
  sidebarMonitorCollapsed: boolean;
  sidebarClustersCollapsed: boolean;
  sidebarReviewerCollapsed: boolean;
  sidebarJenkinsCollapsed: boolean;
  /** Which lines of the reviewer's menu are unfolded: `dash`, `repos`, `repo:<id>`. Missing means the default. */
  sidebarReviewerOpen?: Record<string, boolean>;
  /** Which lines of Jenkins' tree are unfolded: `t:<folder path>`, `j:<job path>`, `v:<view path>`, `g:smart`, `g:views`. */
  sidebarJenkinsOpen?: Record<string, boolean>;
  /** Per panel kind (the view id): whether its own navigator is folded away. */
  extensionNavHidden?: Record<string, boolean>;
  /** Per panel kind (the view id): how wide its navigator was dragged. */
  extensionNavWidth?: Record<string, number>;
  /** Folders and jobs, or views — the switch at the top of the Jenkins list. */
  sidebarJenkinsMode?: 'tree' | 'views';
  /** Which Jenkins server the list shows, when more than one is set up. */
  sidebarJenkinsServer?: string | null;
  /** Which of the sidebar's lists comes first. Dragging a heading changes it. */
  sidebarOrder: Array<'sessions' | 'folders' | 'monitor' | 'clusters' | 'reviewer' | 'jenkins'>;
  /**
   * The height somebody has *chosen* for a list, in pixels.
   *
   * Only the ones they dragged. A list nobody has touched is as tall as what is
   * in it — four clusters take four rows, not a quarter of the sidebar — and
   * that is the difference between a sidebar and four boxes of blank space. A
   * dragged one keeps the size it was given, and scrolls inside if it holds
   * more than that.
   */
  sidebarSectionHeights: Record<string, number>;
  /**
   * Whether a session that is behaving badly says so on its own tab.
   *
   * The reading is always there to be opened; this is only about whether it
   * comes to you. Off is a defensible choice — an alert nobody asked for on
   * work that is going fine is just noise — so it is a setting rather than a
   * decision made here.
   */
  sessionAlerts: boolean;
  /**
   * Whether the panel offers what to do about each finding, or only reports it.
   * Someone who already knows the answer does not need the paragraph.
   */
  sessionSuggestions: boolean;
  /**
   * The account the advisor spends on. `null` follows whichever account the app
   * would use anyway; naming one keeps a second opinion from eating the
   * allowance of the work it is reporting on.
   */
  advisorProfileId: string | null;
  /**
   * Whether the monitor may write into a session that has gone badly wrong.
   *
   * Off by default, and deliberately: this is the only part of the monitor that
   * acts rather than reports. When on, it says one thing — the worst finding and
   * its fix — at most twice an hour, and only through the channel that waits for
   * the session to be at its prompt.
   */
  tellSessions: boolean;
}

/** What a one-shot advisor said about a session. */
export interface Advice {
  ok: boolean;
  error?: string;
  sessionId?: string;
  text?: string;
  at?: number;
  account?: string | null;
}

/** One thing the analyser noticed about a session, and what to do about it. */
export interface Finding {
  id: string;
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
  suggestion: string;
}

/** Everything read out of one session's transcript. */
export interface SessionAnalysis {
  sessionId: string;
  ok: boolean;
  reason?: 'no-transcript' | 'empty';
  model: string | null;
  requests: number;
  firstAt: number | null;
  lastAt: number | null;
  spanMs: number;
  totals: { input: number; output: number; cacheWrite: number; cacheRead: number };
  effectiveInput: number;
  context: {
    window: number;
    peak: number;
    last: number;
    mean: number;
    turnsAbove: number;
    share: number;
    curve: Array<{ at: number | null; context: number; output: number; effective: number }>;
  };
  latency: { turns: number; p50: number; p95: number; totalMs: number };
  /** Where it is heading at the rate it has been going, or null if it is flat. */
  projection: { requests: number; ms: number; perRequest: number } | null;
  /** How well the session is being used, with every point off accounted for. */
  quality: {
    score: number;
    grade: 'healthy' | 'fine' | 'strained' | 'struggling';
    reasons: Array<{ cost: number; label: string }>;
  } | null;
  compactions: Array<{
    at: number | null;
    trigger: string;
    preTokens: number;
    postTokens: number;
    droppedTokens: number;
    /** The running total for the session, which is not this one's share of it. */
    droppedSoFar: number;
    durationMs: number;
  }>;
  reprimes: { count: number; tokens: number };
  tools: Array<{ name: string; calls: number; bytes: number; fails: number; tokens: number }>;
  repeated: Array<{ tool: string; times: number }>;
  errors: Array<{ at: number | null; kind: string | number }>;
  findings: Finding[];
  worst: 'high' | 'medium' | 'low' | null;
  readAt: number;
  size: number;
}

/**
 * Where in the Code Reviewer the sidebar can send somebody. Here rather than
 * in the store so global.d.ts can name it without pulling the store (and the
 * terminal registry) into every compile of src/lib.
 */
export interface ReviewerPlace {
  view: 'dashboard' | 'plan' | 'repos' | 'prs' | 'pr' | 'migrations' | 'bus' | 'usage' | 'settings';
  repoId?: string | null;
  /** With `pr`: which pull request, opened in a tab of its own. */
  prId?: number | null;
  /** With `pr`: what on it to bring into sight — its conflict card, for a "Conflicts now" notification. */
  focus?: 'conflicts';
}

/**
 * Where in Jenkins the sidebar can send somebody. A page of the panel, on one
 * of the servers: the panel switches server if it has to and shows the page.
 */
export interface JenkinsPlace {
  server?: string | null;
  page: {
    type: 'home' | 'dashboard' | 'queue' | 'setup' | 'job' | 'build' | 'folder' | 'view';
    path?: string;
    number?: number;
    /** With `view`: one the app works out (`smart`) or one Jenkins keeps (`jenkins`). */
    kind?: 'smart' | 'jenkins';
    name?: string;
  };
}

/** The editor's look. Theme ids are `app` (follows the window), an extension's, or `custom:<id>`. */
export interface CodeStyleSettings {
  theme: string;
  /** A light and a dark theme to follow the window's appearance with, when `followAppearance` is on. */
  followAppearance: boolean;
  lightTheme: string;
  darkTheme: string;
  custom: import('../global').CodeTheme[];
  fontFamily: string;
  lineHeight: number;
  letterSpacing: number;
  ligatures: boolean;
  indentGuides: boolean;
  /** Squiggles under errors and warnings, and the markers in the gutter. */
  diagnostics: boolean;
  /** Highlight every use of the symbol under the caret. */
  symbolHighlight: boolean;
  /** Fold markers in the gutter. */
  folding: boolean;
  /** Show the symbols of a file under it in the explorer. */
  explorerMembers: boolean;
  /** Ask the language extension what a file is, and draw it that way in the explorer. */
  explorerContent: boolean;
  /** Changes from git beside each name in the explorer. */
  explorerGit: boolean;
  /** The tree follows the editor: the open file is revealed and selected whenever it changes or is clicked in. */
  explorerFollow: boolean;
  lineNumbers: boolean;
  /** A line down the editor at this column, as IntelliJ draws at 120. */
  showRightMargin: boolean;
  rightMargin: number;
  /** Long lines wrap instead of scrolling sideways. */
  softWrap: boolean;
  /**
   * When an edited file is written without ⌘S: off; a moment after typing
   * stops (`autoSaveDelay` ms); or when the editor loses the focus. Leaving
   * the window and quitting save too, in both on modes.
   */
  autoSave: 'off' | 'afterDelay' | 'onFocusChange';
  autoSaveDelay: number;
}

/** The project tree's look (Files, Packages, Project): set in Settings → Files. */
export interface TreeLook {
  fontSize: 'small' | 'default' | 'large' | 'larger';
  density: 'compact' | 'normal' | 'comfortable';
  iconSize: 'small' | 'default' | 'large';
  /** A colour for names, or null for the theme's. */
  nameColour: string | null;
  /** A colour for the grey detail beside a name — "Maven · v.2.1" — or null for the theme's. */
  detailColour: string | null;
  /** Modules in bold, as IntelliJ draws them. */
  moduleBold: boolean;
  /** "Maven · v.2.1", "sources", a count: the detail beside a name. */
  showDetail: boolean;
  /** A module's folder beside its name — `~/dev/shop/agent-ms` — as IntelliJ's Project view shows it. */
  showPath: boolean;
}

/** The title bar's readings, each shown or not. */
export interface TitleBarItems {
  /** The search pill: Quick Open for the mouse. Missing in settings saved before it existed, which means shown. */
  search?: boolean;
  week: boolean;
  sessions: boolean;
  mem: boolean;
  swap: boolean;
  disk: boolean;
  load: boolean;
  today: boolean;
  cpuGraph: boolean;
  cpu: boolean;
  ram: boolean;
}

/** A running terminal on its way to another window: the session, and its screen as it was when it left. */
export interface IdeHandoffSession {
  id: string;
  /** The folder panel whose terminal it is, so the panel finds it again on the other side. */
  panelId: string;
  /** Where in the panel: its terminal at the foot, or its project session at the right; or a tab of its own. */
  slot?: 'terminal' | 'side' | 'tab';
  ptyId: string | null;
  session: Session;
  screen: string;
}

/** What a window writes for the IDE window it is making: the project's panels, and the window around them. */
export interface IdeOpenPayload {
  /** A project's IDE (the default), or one extension view on its own. */
  kind?: 'ide' | 'panel';
  root: string;
  layout: LayoutNode;
  activeLeaf: string;
  settings: Settings;
  panels: Panel[];
  buffers: Buffer[];
  sessions: IdeHandoffSession[];
  bounds?: { x?: number; y?: number; width: number; height: number } | null;
}

/** What one window hands the next: unsaved edits, running terminals and, going back, the panels themselves. */
export interface IdeHandoff {
  from: string;
  closeFrom?: boolean;
  panels?: Panel[];
  buffers: Buffer[];
  sessions: IdeHandoffSession[];
  /** What each terminal printed while it was on the way, by pty. */
  output: Record<string, string>;
}
