import type {
  FilePanel,
  MinimizedSection,
  LayoutNode,
  MinimizedTab,
  Profile,
  Session,
  Panel,
  SessionAnalysis,
  SessionGroup,
  Settings,
  JenkinsPlace,
  ReviewerPlace,
  Buffer as EditorBuffer,
  IdeHandoff,
  IdeHandoffSession,
  IdeOpenPayload,
} from './state/types';

export interface PtyCreateOptions {
  profileId: string;
  /** The app's session id, so the main process can track its transcript. */
  sessionId?: string;
  /** Pin a new conversation's id. */
  claudeSessionId?: string;
  /** Start as a copy of this conversation (Claude's --fork-session), written under claudeSessionId. */
  forkFrom?: string;
  /** Continue an existing conversation instead of starting one. */
  resumeSessionId?: string;
  /** Where the session first opened, as a second place to look for its conversation. */
  startCwd?: string;
  /** The closed session this one continues, for the history trail. */
  resumedFrom?: string;
  title?: string | null;
  /** Keep this session's conversation in the database, searchable and readable. */
  record?: boolean;
  /** Include what commands printed in the kept copy. */
  recordCommands?: boolean;
  /** `auto`, a token window like `200k`, or null to let Claude decide. */
  autocompact?: string | null;
  cwd?: string;
  kind?: 'claude' | 'shell' | 'login';
  /** A project's session: its folder, how it works, and what it is told about them when it starts. */
  project?: { root: string; mode: 'onDemand' | 'agent'; prompt: string } | null;
  cols?: number;
  rows?: number;
  extraArgs?: string[];
  command?: string | null;
}

export interface PtyCreateResult {
  id: string;
  pid: number;
  cwd: string;
  shell: string;
  kind: 'claude' | 'shell' | 'login';
  profileId: string;
}

export interface PersistedWorkspace {
  layout: LayoutNode | null;
  sessions: Array<
    Pick<
      Session,
      | 'id'
      | 'profileId'
      | 'cwd'
      | 'kind'
      | 'customTitle'
      | 'claudeSessionId'
      | 'handoffFrom'
      | 'groupId'
      | 'color'
      | 'fontSize'
      | 'autopilot'
    > & { startCwd?: string; lastCommand?: string | null; resumeCommand?: boolean; paused?: boolean }
  >;
  settings: Partial<Settings>;
  /** Which pane had focus, so a crash restores it too. */
  activeLeaf?: string | null;
  groups?: SessionGroup[];
  /** Tabs set aside in the dock. Saved apart from the layout because they are not in it. */
  minimized?: MinimizedTab[];
  /** Panels that occupy tabs in the layout but are not sessions. */
  panels?: Panel[];
  /** Whole sections set aside, each remembering where it was. */
  sections?: MinimizedSection[];
}

/**
 * Everything `kube:call` can hand back.
 *
 * One shape for every verb, the way the git one is: a caller checks `ok` and
 * then reads the field its verb fills in. A row is deliberately loose — the
 * columns differ per kind, and a custom resource has whatever its operator
 * decided to put in its status.
 */
export interface KubeResult {
  ok: boolean;
  error?: string;
  /** Reading a table. */
  kind?: string;
  columns?: string[];
  rows?: KubeRow[];
  /** Reading one object. */
  yaml?: string;
  text?: string;
  /** Reading the cluster itself. */
  contexts?: Array<{ name: string; cluster: string; user: string; namespace: string }>;
  current?: string | null;
  resources?: Array<{
    name: string;
    kind: string;
    apiVersion: string;
    namespaced: boolean;
    short: string[];
    group: string;
    builtIn: boolean;
  }>;
  metrics?: Record<string, { cpu: string; memory: string }>;
  missing?: string | null;
  [key: string]: unknown;
}

/** A forwarded port, as the main process keeps it. */
export interface KubeForward {
  id: string;
  context: string;
  namespace: string;
  kind: string;
  name: string;
  remote: number;
  /** The local port asked for; 0 is "any free one". */
  asked: number;
  /** The local port it got, once kubectl said so. Kept across reconnects. */
  port: number | null;
  state: 'starting' | 'up' | 'reconnecting' | 'failed';
  error: string | null;
  warning: string | null;
  attempts: number;
  failures: number;
  startedAt: string;
  upAt: string | null;
}

export interface KubeRow {
  uid: string;
  name: string;
  namespace: string;
  age: string;
  status?: string;
  health?: 'ok' | 'warn' | 'bad' | 'idle';
  [key: string]: unknown;
}

/** Everything `git:call` can hand back, in one shape. */
export interface GitResult {
  ok: boolean;
  error?: string;
  value?: unknown;
  stdout?: string;
  branch?: string | null;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  detached?: boolean;
  files?: GitFile[];
  /** Whether the line counts beside each file were read; see `status` in main. */
  counted?: boolean;
  /** A merge in progress, and the files still in conflict (unmerged, or with markers left in). */
  merge?: GitMerge | null;
  /** A rebase, revert or cherry-pick stopped part-way, and the files still in conflict. */
  operation?: { kind: 'rebase' | 'revert' | 'cherry-pick'; conflicted: string[] } | null;
  /** A conflict fix's progress, from `conflictsJob` and the steps after it. */
  job?: GitConflictJob | null;
  commits?: GitCommit[];
  width?: number;
  current?: string | null;
  /** The commit an amend would rewrite: its whole message, and what was in it. */
  sha?: string;
  message?: string;
  author?: string;
  date?: string;
  local?: GitBranch[];
  remote?: Array<{ name: string; sha: string; date: string }>;
  tags?: Array<{ name: string; sha: string; date: string }>;
  stashes?: Array<{ ref: string; subject: string; date: string }>;
  patch?: string;
  /** What a pull brought in: nothing, or how many of what. */
  changed?: GitPullSummary;
}

/** The count behind "Updated 12 files — 8 updated, 3 new, 1 deleted." */
export interface GitPullSummary {
  commits: number;
  added: number;
  updated: number;
  removed: number;
  renamed: number;
  total: number;
  files?: Array<{ status: string; path: string }>;
}

export interface GitMerge {
  head: string;
  message: string;
  conflicted: string[];
  /** Fixed by hand and not added yet: concluding adds them. */
  settled: string[];
}

export interface GitConflictPlan {
  cause: string;
  summary: string;
  risks: string;
  files: Array<{ path: string; approach: 'OURS' | 'THEIRS' | 'COMBINE' | 'MANUAL'; what: string; proposal: string; loses?: string }>;
}

export interface GitConflictJob {
  step: 'ANALYZING' | 'PROPOSED' | 'RESOLVING' | 'RESOLVED' | 'FAILED';
  busy: boolean;
  lines: string[];
  plan?: GitConflictPlan;
  error?: string | null;
  summary?: string;
  resolved?: string[];
  /** Other files Claude changed to make the resolution work, staged with it. */
  touched?: string[];
  incoming?: string;
  /** Each resolved file beside both sides, for the review before concluding. */
  files?: GitConflictFileReview[];
  /** The file being sent back to Claude right now. */
  redoing?: string | null;
  /** Files Claude changed during a redo that could not be put back. */
  strays?: string[];
  /** New files Claude created during a redo: the person removes them or keeps them. */
  created?: string[];
}

export interface GitConflictFileReview {
  path: string;
  kind: string;
  /** The tool (by the proposal's side) or Claude. */
  by: 'tool' | 'model';
  side: 'OURS' | 'THEIRS' | null;
  did: string | null;
  /** The note it was last sent back with. */
  redone: string | null;
  /** Exactly one side as it was. */
  sameAs: 'ours' | 'theirs' | null;
  vsOurs: string | null;
  vsTheirs: string | null;
  truncated: boolean;
  lines: { ours: { added: number; removed: number } | null; theirs: { added: number; removed: number } | null };
  /** Changed since the resolution was reviewed (by hand): the diffs are what is on disk now. */
  edited?: boolean;
  /** That edit is not staged yet; Conclude stages it. */
  unstaged?: boolean;
  /** That edit has conflict markers in it again. */
  markers?: boolean;
}

export interface GitFile {
  path: string;
  absolute: string;
  dir: string;
  name: string;
  index: string;
  worktree: string;
  untracked: boolean;
  conflicted: boolean;
  staged: boolean;
  partial: boolean;
  letter: string;
  from?: string;
  added?: number | null;
  removed?: number | null;
  /** Still has conflict markers in it, while a merge is going on. */
  markers?: boolean;
  /** In conflict with no markers to edit: a binary git could not merge, or a submodule both sides moved. */
  undecided?: 'binary' | 'submodule';
  /** Unmerged entries only: git's two-letter code (UU, AA, UD, DU, AU, UA, DD), whether it is a submodule, and our side's blob. */
  unmerged?: string;
  submodule?: boolean;
  oursBlob?: string;
}

export interface GitRef {
  kind: 'local' | 'remote' | 'tag' | 'head' | 'other';
  name: string;
  head: boolean;
}

export interface GitCommit {
  sha: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
  /** The rest of the message, under the subject line. Empty when there is none. */
  body: string;
  refs: GitRef[];
  /** Filled in by the lane layout: where this commit's dot and lines go. */
  lane: number;
  colour: string;
  through: Array<{ lane: number; colour: string }>;
  edges: Array<{ sha: string; from: number; to: number; kind: string; colour: string }>;
  merge: boolean;
  root: boolean;
}

export interface GitBranch {
  name: string;
  sha: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
  date: string;
}

/** One entry in a folder listing. */
export interface DirEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  /** A folder that is a git checkout of its own. */
  repo?: boolean;
  /** Build output, dot-files, node_modules — shown, but dimmed. */
  noise: boolean;
  /**
   * Set when the entry is a symbolic link. `to` is where it points, resolved
   * to a full path; `broken` when nothing is there any more. Null for an
   * ordinary file or folder — two folders with similar names, one of them a
   * link somewhere else, is how an afternoon goes missing.
   */
  link?: { to: string | null; broken: boolean } | null;
}

/** One answer from a search over names under a folder. */
export interface FoundEntry {
  name: string;
  path: string;
  /** Where it is, relative to the folder that was searched. */
  relative: string;
  /** The folders above it, relative to the root; empty at the top. */
  dir: string;
  isDirectory: boolean;
  link: boolean;
}

export interface FileRead {
  ok: boolean;
  text?: string;
  mtimeMs?: number;
  size?: number;
  error?: string;
  binary?: boolean;
}

/** The answer to changing the tree: where the thing is now, or why not. */
export interface FileChange {
  ok: boolean;
  path?: string;
  error?: string;
}

export interface FileWrite {
  ok: boolean;
  mtimeMs?: number;
  size?: number;
  /** The file moved on disk since it was read; `text` is what is there now. */
  conflict?: boolean;
  text?: string | null;
  error?: string;
}

export interface ContextInfo {
  sessionId: string;
  tracked: boolean;
  meta: {
    claudeSessionId: string;
    cwd: string;
    configDir: string | null;
    profileId: string | null;
    bytes: number;
    savedAt: number;
  } | null;
  liveBytes: number | null;
}

export interface UsageBlock {
  percentUsed: number;
  resets: string | null;
}

export interface UsageReport {
  ok: boolean;
  profileId?: string;
  error?: string;
  readAt: number;
  session?: UsageBlock | null;
  week?: (UsageBlock & { model: string }) | null;
  perModel?: Array<UsageBlock & { model: string }>;
  windows?: Array<{
    label: string;
    summary: string;
    behaviours: Array<{ percent: number; what: string }>;
    extras: string[];
  }>;
  raw?: string;
}

export interface HistorySession {
  id: string;
  profileId: string;
  profileName: string | null;
  claudeSessionId: string | null;
  kind: 'claude' | 'shell' | 'login';
  title: string | null;
  startCwd: string;
  lastCwd: string | null;
  startedAt: number;
  endedAt: number | null;
  lastActiveAt: number | null;
  /** When something last happened here: a turn landing, or somebody typing. */
  lastWorkedAt: number | null;
  exitCode: number | null;
  resumedFrom: string | null;
  storeTranscript: boolean;
  /** Which window is showing it, when it is open. */
  windowId: string | null;
  /** The group it belonged to, if any. */
  groupId: string | null;
  /** Characters of conversation kept for this session. */
  transcriptBytes: number | null;
  open: boolean;
  durationMs: number;
  /**
   * What was measured while it ran, when anything was.
   *
   * Null for a session that did no work — a shell tab has no requests and no
   * tokens, and a row of zeros says less than no row at all.
   */
  stats: {
    requests: number;
    /** How long it was actually working, as opposed to how long it was open. */
    spanMs: number;
    inputTokens: number;
    outputTokens: number;
    cacheRead: number;
    cacheWrite: number;
    contextPeak: number;
    contextWindow: number;
    compactions: number;
  } | null;
  matchedTranscript?: boolean;
}

export interface TranscriptEntry {
  seq: number;
  at: number | null;
  role: 'user' | 'assistant' | 'thinking' | 'tool' | 'result';
  text: string;
}

/** A session as the other windows see it: enough to list it and go to it. */
export interface RosterEntry {
  id: string;
  windowId: string | null;
  profileId: string;
  profileName: string | null;
  title: string | null;
  cwd: string;
  kind: 'claude' | 'shell' | 'login';
  groupId: string | null;
}

export interface RecentProject {
  file: string;
  name: string;
  openedAt: number;
}

export type FolderMark = 'sources' | 'tests' | 'resources' | 'test-resources' | 'excluded';
export interface ProjectConfig {
  sdk: string | null;
  languageLevel: string | null;
  name: string | null;
  /** By path from the root. */
  marks: Record<string, FolderMark>;
  /** A module's own JDK, by its path from the root. */
  moduleSdk: Record<string, string>;
  /** A module's own language level, by its path from the root. */
  moduleLevel: Record<string, string>;
  /** Files left out of a module, IntelliJ's "Exclude files": `*.log;tmp*`. */
  excludeFiles: Record<string, string>;
  /** Where IntelliJ would put compiled classes; Maven builds into each module's target/ either way. */
  compilerOutput: string | null;
}
export interface ProjectLibrary {
  key: string;
  groupId: string;
  artifactId: string;
  version: string | null;
  scopes: string[];
  modules: string[];
  managedBy: string | null;
  files: Record<'classes' | 'sources' | 'javadoc', { path: string; exists: boolean }> | null;
}
export interface ProjectFacet {
  kind: 'Spring' | 'Web' | 'JPA';
  module: string;
}
export interface ProjectArtifact {
  module: string;
  name: string;
  path: string;
  built: boolean;
  size: number | null;
  builtAt: number | null;
}
export interface ProjectDependency {
  groupId: string;
  artifactId: string;
  version: string | null;
  scope: string;
  managedBy: string | null;
  module: string | null;
}
export interface ProjectModule {
  dir: string;
  relative: string;
  name: string;
  groupId: string | null;
  artifactId: string | null;
  version: string | null;
  packaging: string;
  parent: string | null;
  javaVersion: string | null;
  dependencies: Array<{ groupId: string; artifactId: string; version: string | null; scope: string }>;
  modules: string[];
  roots: Record<string, FolderMark>;
  displayName?: string | null;
  description?: string | null;
  springBoot?: string | null;
  libraries?: ProjectDependency[];
  output?: { classes: string; testClasses: string; artifact: string } | null;
  parentModule?: string | null;
}

/** What the debugger says happened. */
export interface DebugEvent {
  type: 'attached' | 'paused' | 'resumed' | 'detached' | 'output' | 'error';
  runId: string;
  name?: string;
  port?: number;
  /** The folder the debugged run was started in. */
  dir?: string | null;
  thread?: string;
  className?: string;
  method?: string;
  line?: number;
  reason?: string;
  text?: string;
  message?: string;
}

export interface SearchOptions {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  /** Comma-separated globs: `src/**, *.ts`. */
  include?: string;
  exclude?: string;
}

export interface SearchMatch {
  line: number;
  column: number;
  text: string;
  ranges: [number, number][];
  count: number;
}

export interface SearchResult {
  ok: boolean;
  files?: { path: string; relative: string; matches: SearchMatch[]; count: number }[];
  matches?: number;
  cut?: boolean;
  error?: string;
}

/** What deleting sessions did to the worktrees they worked in. */
export interface WorktreeCleanup {
  removed: string[];
  kept: { path: string; reason: string }[];
  error?: string;
}

export interface GroupRecord {
  id: string;
  name: string;
  color: string | null;
  fontSize: number | null;
  /** How it was laid out when it was last arranged, so it comes back that way. */
  arrangement: 'tabs' | 'columns' | 'rows' | 'grid' | null;
  members: number;
  open: number;
  resumable: number;
  lastActiveAt: number;
}

export interface HandoffRecord {
  id: number;
  at: number;
  reason: string;
  claude_session_id: string | null;
  from_session_id: string | null;
  to_session_id: string | null;
  from_profile_name: string | null;
  to_profile_name: string | null;
}

export interface AuthStatus {
  available: boolean;
  loggedIn: boolean;
  email?: string | null;
  orgName?: string | null;
  subscriptionType?: string | null;
  authMethod?: string | null;
  error?: string;
}

export interface ConfigDirSuggestion {
  dir: string;
  label: string;
  detail: string;
  recommended: boolean;
  /** The folder already holds a signed-in account. */
  hasLogin: boolean;
}

/** What a session would be told if it had to start over without its conversation. */
export interface SessionBrief {
  at: number;
  title: string | null;
  lastPrompt: string | null;
  cwd: string | null;
  branch: string | null;
  turns: number;
  open: Array<{ id: string; subject: string; status: string }>;
  done: Array<{ id: string; subject: string; status: string }>;
  text: string | null;
}

/** One reading kept from the past, so the present has something to be compared to. */
export interface HistorySample {
  id: number;
  session_id: string;
  conversation_id: string | null;
  at: number;
  requests: number;
  context_last: number;
  context_window: number;
  context_peak: number;
  output_tokens: number;
  effective_input: number;
  compactions: number;
  auto_compactions: number;
  latency_p50: number;
  latency_p95: number;
  errors: number;
  worst: 'high' | 'medium' | 'low' | null;
}

/** A compaction, kept with what the session was doing just before it. */
export interface CompactionRecord {
  session_id: string;
  at: number;
  conversation_id: string | null;
  trigger: string | null;
  pre_tokens: number;
  post_tokens: number;
  dropped_tokens: number;
  duration_ms: number;
  context_before: number;
  requests_before: number;
  title: string | null;
  last_prompt: string | null;
  open_tasks: Array<{ id: string; subject: string; status: string }>;
}

/** What a typical session looks like, as medians across everything measured. */
export interface Norms {
  sessions: number;
  contextShare: number;
  effectiveInput: number;
  output: number;
  requests: number;
  autoCompactions: number;
}

/** One extension, and where it stands. */
/** A release as the update panel sees it. */
export interface UpdateRelease {
  version: string;
  tag: string;
  name: string;
  /** The release notes, as the Markdown they were written in. */
  notes: string;
  url: string;
  publishedAt: string | null;
  prerelease: boolean;
  asset: { name: string; size: number; url: string; digest: string | null } | null;
}

/**
 * Everything the update panel draws, as one object.
 *
 * One phase rather than a set of booleans: "downloading" and "ready" are not
 * things that can both be true, and a panel that has to decide what to show when
 * they are is a panel with a bug in it.
 */
/** One of the person's other computers, paired with this one. */
export interface RemoteComputer {
  key: string;
  label: string;
  online: boolean;
}

/** Work sent to another computer, or taken from one: what it is, where, and how it stands. */
export interface RemoteJob {
  id: string;
  direction: 'in' | 'out';
  kind: 'new' | 'handover';
  title: string;
  repo: string;
  branch: string;
  state: 'sending' | 'working' | 'needs-you' | 'done' | 'ended' | 'refused' | 'failed';
  summary: string;
  at: string;
  to?: { key: string; label: string };
  from?: { key: string; label: string };
  folder?: string;
  sessionId?: string | null;
}

export type RemoteWorkEvent =
  | { type: 'open'; id: string }
  | { type: 'job'; job: RemoteJob }
  | { type: 'notice'; title: string; body: string };

/** A part of a setup file: what can be exported, ticked and imported as one thing. */
export type SetupSection = 'accounts' | 'files' | 'repos' | 'review' | 'jenkins' | 'databases' | 'forwards' | 'settings';

/** What this computer has to take with it, as numbers — and the home-folder files that may travel. */
export interface SetupInventory {
  accounts: number;
  review: number;
  jenkins: number;
  databases: number;
  forwards: number;
  files: Array<{ path: string; bytes: number }>;
}

/** One thing a setup file holds, said without any secret, and whether it is already here. */
export interface SetupItem {
  name: string;
  detail: string;
  exists: boolean;
}

export type SetupPreview = Partial<Record<SetupSection, SetupItem[]>>;

export interface SetupProgress {
  section: SetupSection;
  done: number;
  total: number;
  name: string | null;
}

export type SetupReport = Partial<
  Record<SetupSection, { added: string[]; skipped: Array<{ name: string; reason: string }>; failed: Array<{ name: string; reason: string }> }>
>;

type SetupFailure = { ok: false; error: string };

/** The setup kept on the company's server: when it was left there, how big, and from which machine. Never the file. */
export interface SetupKept {
  updatedAt: number;
  bytes: number;
  device: string;
}

/** Whether this app is signed in to a company's server, and what is kept there. */
export interface SetupServer {
  signedIn: boolean;
  server: string;
  kept: SetupKept | null;
  error: string | null;
}

export interface UpdateState {
  phase: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'handed-off' | 'error';
  current: { version: string; build: number | null };
  release: UpdateRelease | null;
  /** Everything newer than this copy, newest first; `release` is the first of them. */
  releases: UpdateRelease[];
  progress: { received: number; total: number } | null;
  /** The downloaded file, once there is one. */
  file: string | null;
  error: string | null;
  checkedAt: number | null;
  /** A version that was waved away; anything newer is offered again. */
  skipped: string | null;
  auto: boolean;
  prereleases: boolean;
  /** Whether this copy can replace itself, and in plain words why not. */
  install: { can: boolean; kind: 'dmg' | 'appimage' | 'deb' | null; why: string | null; target?: string };
}

export interface ExtensionRow {
  id: string;
  name: string;
  version: string;
  author: string | null;
  summary: string;
  description: string;
  contributes: {
    previews?: Array<{ kind: string; extensions?: string[]; files?: string[]; prefixes?: string[] }>;
    panels?: Array<{ id: string; title?: string; summary?: string; needs?: string | null }>;
  };
  /** What it looks like: the file names only, read one at a time when shown. */
  screenshots?: Array<{ file: string; caption: string }>;
  builtIn: boolean;
  /** What it may ask the app to do, when it did not ship with the app. */
  permissions: string[];
  /** Where it was downloaded from, when it was. */
  source: { repo: string; commit: string | null; ref: string | null; reviewed: boolean; installedAt: number | null } | null;
  /** What the registry lists for it, when it lists it. */
  listed?: { repo: string; commit: string; version: string; permissions: string[] };
  /** Only in the registry; not on this machine. */
  remote?: boolean;
  enabled: boolean;
  installedVersion: string | null;
  installedAt: number | null;
  /** `available` is an offer, `update` is a newer version than the one installed,
   *  and `gone` is one that was installed and whose folder is no longer there. */
  status: 'available' | 'installed' | 'update' | 'gone';
}

/** One extension downloaded and read, waiting for a yes. */
export interface ExtensionOffer {
  token: string;
  id: string;
  name: string;
  version: string;
  author: string | null;
  summary: string;
  permissions: Array<{ name: string; text: string; added: boolean }>;
  contributes: { previews: number; panels: number };
  repo: string;
  commit: string;
  ref: string | null;
  how: string;
  reviewed: boolean;
  replacing: { version: string; downgrade: boolean } | null;
}

/** The gallery, and the rules the installed ones turn on. */
export interface ExtensionState {
  rows: ExtensionRow[];
  previews: Array<{
    kind: string;
    extensions: string[];
    files: string[];
    prefixes: string[];
    /** The extension's own renderer, as source. Null when the app draws this kind. */
    source: string | null;
    /** Which extension contributed it, and why its renderer could not be read. */
    from: string;
    /** Shipped with the app. A preview from anywhere else runs with no network. */
    trusted?: boolean;
    error?: string;
  }>;
  panels: ExtensionPanelView[];
  /** What switched-on extensions add to the terminal: features the app implements, and palettes. */
  terminal?: {
    features: string[];
    palettes: Array<{ id: string; name: string; mode: 'light' | 'dark'; theme: Record<string, string>; from: string }>;
    problems: Array<{ from: string; error: string }>;
    from: string[];
  };
  /** Languages installed extensions speak, each with its provider's code. */
  languages?: LanguageRule[];
  /** The data language extensions bring: icons, explorer rules, menus, themes, settings. */
  workbench?: WorkbenchContributions;
}

/** One language an extension speaks. See docs/language-extensions.md. */
export interface LanguageRule {
  id: string;
  name: string;
  extensions: string[];
  files: string[];
  priority: number;
  capabilities: string[];
  lexical: LexicalGrammar | null;
  comments: { line?: string; block?: [string, string] } | null;
  indent: { unit?: number; increase?: string; decrease?: string } | null;
  brackets: string[][] | null;
  provider: string | null;
  source: string | null;
  from: string;
  trusted?: boolean;
  error?: string;
}

/** Enough of a language's surface to colour it before its provider has said a word. */
export interface LexicalGrammar {
  lineComment?: string;
  blockComment?: [string, string];
  docComment?: string;
  docTag?: string;
  strings?: Array<{ open: string; close: string; escape?: string; multiline?: boolean; type?: string }>;
  keywords?: Record<string, string[]>;
  number?: string;
  annotation?: string;
  identifier?: string;
  operator?: string;
  punctuation?: string;
  constant?: string;
  typeName?: string;
}

/** An icon drawn by the app from a fixed vocabulary of shapes. */
export interface IconSpec {
  shape: string;
  color?: string;
  letter?: string;
  overlay?: string;
  path?: string;
  outline?: boolean;
  from?: string;
}

export interface WorkbenchContributions {
  icons: Record<string, IconSpec>;
  fileIcons: { extensions: Record<string, string>; names: Record<string, string>; folders: Record<string, string> };
  describe: Array<{ extensions: string[]; language: string; from: string }>;
  folders: Array<{ match: string; icon: string | null; label: string; tint: string | null; priority: number; from: string }>;
  markers: Array<{ file: string; contains?: string | null; icon: string | null; label: string; priority?: number; from: string }>;
  /** Files drawn under another: `parent` matches a file name, `children` are names with $1… from its groups. */
  nesting?: Array<{ parent: string; children: string[]; setting: string | null; from: string }>;
  views: Array<{ id: string; title: string; language: string; from: string }>;
  projectFiles: Array<{ language: string; extensions: string[]; names: string[]; read: string[]; detect?: Array<{ file: string; contains: string | null }> | null; from: string }>;
  /** Build files whose changes are loaded on request: the "Load Maven changes" button. */
  sync?: Array<{ files: string[]; command: string; action?: BuildAction | null; args: Record<string, unknown>; language: string; title: string; from: string }>;
  menus: Array<{
    id: string;
    title: string;
    group: string;
    icon: string | null;
    command: string;
    /** A build declared as data, for an extension with no provider to ask. */
    action?: BuildAction | null;
    language: string;
    args: Record<string, unknown>;
    ask: string | null;
    when: { folder: string | null; file: string | null; marker?: string | null; badge?: string | null };
    from: string;
  }>;
  codeThemes: CodeTheme[];
  configuration: Array<{ extension: string; title: string; properties: Record<string, ConfigProperty> }>;
}

/** A build the app runs in the background, as Background Tasks shows it. */
export interface BuildTask {
  id: string;
  title: string;
  command: string;
  cwd: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  module: string | null;
  stage: string | null;
  done: number;
  total: number;
  result: 'success' | 'failure' | null;
  error: string | null;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  reload: boolean;
  gone?: boolean;
}

/** A build an extension declares: the app resolves the module and checks every word. */
export interface BuildAction {
  /** Run, debug or show the folder's applications in Services, instead of a build. */
  service?: 'run' | 'debug' | 'open';
  build?: {
    tool: 'maven' | 'gradle';
    goals: string[];
    extra: string[];
    /** A module the opened folder's pom aggregates is run from that reactor with -pl. */
    fromReactor: boolean;
    /** With -am: the modules it depends on are built too. */
    alsoMake: boolean;
    /** The build's shape may change: read the project views again. */
    reload: boolean;
  };
}

export interface ConfigProperty {
  type: 'boolean' | 'number' | 'string' | 'enum';
  default: unknown;
  description?: string;
  enum?: Array<string | number>;
  enumLabels?: string[];
  minimum?: number;
  maximum?: number;
}

/** How code looks: the editor's own colours, and a style per kind of token. */
export interface CodeTheme {
  id: string;
  name: string;
  dark: boolean;
  editor: Partial<Record<CodeEditorColour, string>>;
  tokens: Record<string, TokenStyle>;
  from?: string;
}

export type CodeEditorColour =
  | 'background'
  | 'foreground'
  | 'selection'
  | 'activeLine'
  | 'caret'
  | 'lineNumber'
  | 'activeLineNumber'
  | 'indentGuide'
  | 'activeIndentGuide'
  | 'matchingBracket'
  | 'searchMatch'
  | 'symbolHighlight'
  | 'symbolWriteHighlight'
  | 'error'
  | 'warning'
  | 'info'
  | 'gutter';

export interface TokenStyle {
  color?: string;
  background?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

/**
 * A whole view an extension contributes, as the document it is.
 *
 * Not a render function like a preview: a panel is worked in rather than looked
 * at, so it ships a document that runs in a frame of its own and talks to the
 * app by message.
 */
/** One Spring Boot run, as the panel sees it: no console, no process. */
export interface SpringRun {
  id: string;
  root: string | null;
  appId: string;
  appName: string;
  dir: string;
  tool: 'maven' | 'gradle';
  status: 'building' | 'starting' | 'up' | 'failing' | 'failed' | 'buildFailed' | 'stopping' | 'stopped' | 'exited';
  phase: string;
  port: number | null;
  scheme: string;
  contextPath: string;
  profiles: string[];
  reason: string;
  done: boolean;
  managementPort: number | null;
  managementBasePath: string;
  actuator: boolean;
  debugPort: number | null;
  debugListening: boolean;
  debugSuspend: boolean;
  jdk: { home: string; version: string; name: string } | null;
  mode: 'run' | 'jar';
  startedAt: number;
  upAt: number | null;
  endedAt: number | null;
  seconds: number | null;
  code: number | null;
  pid: number | null;
  steps: string[];
  step: number;
  portFromLog: boolean;
  /** Sent once, when a run is forgotten, so every panel drops it. */
  forgotten?: boolean;
}

export interface ExtensionPanelView {
  id: string;
  title: string;
  summary: string;
  /** What it cannot work without — `"repository"` means a folder that is one, `"folder"` any folder, `"build"` a Maven or Gradle project. */
  needs: string | null;
  /** The things the app pushes that this panel asked to hear: `"spring"` for the runs' console and state. */
  listens: string[];
  /** A button of its own in the activity bar, for a view that needs no folder. */
  launcher?: boolean;
  /** Which of the app's own icons that button wears, or null for the generic one. */
  icon?: string | null;
  render: string;
  from: string;
  /** Shipped with the app: may call anything the host offers. */
  trusted?: boolean;
  /** What it may call, when it did not ship with the app. */
  permissions?: string[];
  source: string | null;
  error?: string;
}

/**
 * What the build reader answers. Loosely typed on purpose: the shape belongs
 * to the panel that asked, and the app only ever passes it through.
 */
export interface BuildResult {
  ok: boolean;
  error?: string;
  tool?: 'maven' | 'gradle' | null;
  root?: string | null;
  [key: string]: unknown;
}

/** One table, with what it holds and roughly what it weighs. */
export interface DbTable {
  name: string;
  rows: number;
  /** On disk, from SQLite's page counts; null where they could not be read. */
  bytes: number | null;
  /** What its indexes take, apart from the table. */
  indexBytes?: number | null;
  columns: string[];
  /** The feature it belongs to, and its name for people. */
  group?: string;
  groupLabel?: string;
}

/** A value too long to move whole, cut down with its real length noted. */
export type DbCell = string | number | null | { cut: true; text: string; length: number };

/** One page of one table. */
export interface DbPage {
  ok: boolean;
  error?: string;
  name?: string;
  columns?: string[];
  rows?: Array<Record<string, DbCell>>;
  total?: number;
  offset?: number;
  limit?: number;
}

/** How the database is doing: what it weighs, what of that is empty, what is rot. */
/** What a clean-up older than some days would take. */
export interface RetentionPreview {
  days: number;
  sessions: number;
  transcripts: number;
  history: number;
  messages: { rows: number; bytes: number };
}

export interface DbHealth {
  pageSize: number;
  /** 0 none, 1 full, 2 incremental. */
  autoVacuum?: number;
  bytes: number;
  wasted: number;
  pages: number;
  freePages: number;
  tables: Array<{ name: string; rows: number; bytes: number | null }>;
  orphans: { chunks: number; stats: number; briefs: number; messages: number; history: number };
  sessions: {
    total: number;
    open: number;
    ended: number;
    olderThan30: number;
    olderThan90: number;
    oldest: number | null;
  };
  integrity: string | null;
  readAt: number;
  onDisk: number;
  walBytes: number;
  snapshotBytes: number;
}

/** One session's row in the monitor's saved history. */
export interface SessionStats {
  session_id: string;
  measured_at: number;
  requests: number;
  span_ms: number;
  context_window: number;
  context_peak: number;
  context_last: number;
  context_mean: number;
  turns_above: number;
  input_tokens: number;
  output_tokens: number;
  cache_write: number;
  cache_read: number;
  effective_input: number;
  compactions: number;
  auto_compactions: number;
  dropped_tokens: number;
  reprimed_tokens: number;
  latency_p50: number;
  latency_p95: number;
  errors: number;
  worst: 'high' | 'medium' | 'low' | null;
  findings: Array<{ id: string; severity: 'high' | 'medium' | 'low'; title: string }>;
  title: string | null;
  profile_name: string | null;
  start_cwd: string | null;
  started_at: number | null;
  ended_at: number | null;
}

declare global {
  /**
 * A burst of changes under a watched root. `dirs` names the folders whose listings
 * may have changed (null: too many to say, read everything shown); `structural` is
 * false when only file contents changed, which no listing shows.
 */
interface TreeChange {
  root: string;
  kind: 'tree' | 'git' | 'noise';
  dirs?: string[] | null;
  structural?: boolean;
}

interface Window {
    api: {
      platform: string;
      /** The other computer this window is, or '' in this computer's own windows. */
      remoteMachine: string;
      windowId: string;
      /** The whole workbench, or one project in an IDE window of its own. */
      windowKind: 'main' | 'ide' | 'panel';
      ideWindow: {
        open(payload: IdeOpenPayload): Promise<{ ok: boolean; focused?: boolean; windowId?: string; error?: string }>;
        giveBack(payload: { panels: Panel[]; buffers: EditorBuffer[]; sessions: IdeHandoffSession[] }): Promise<{ ok: boolean; error?: string }>;
        take(): Promise<IdeHandoff | null>;
        onHandoff(handler: () => void): () => void;
        giveSessions(payload: { to: string; sessions: IdeHandoffSession[] }): Promise<{ ok: boolean; error?: string }>;
        sessionsElsewhere(): Promise<{ id: string; title: string; kind: string; cwd: string; windowId: string; window: string }[]>;
        takeSessions(sessionIds: string[]): Promise<{ ok: boolean; error?: string }>;
        onGive(handler: (payload: { sessionIds: string[]; to: string }) => void): () => void;
        showing(sessionId: string, active: string | null, open: string[]): void;
      };
      newWindow(): void;
      /** Open the last window that was closed, with everything that was in it. */
      reopenWindow(): void;
      version(): Promise<{
        version: string;
        build: number | null;
        builtAt: string | null;
        electron: string;
        node: string;
      }>;
      updates: {
        state(): Promise<UpdateState | null>;
        check(force?: boolean): Promise<UpdateState | null>;
        download(): Promise<UpdateState | null>;
        install(): Promise<UpdateState | null>;
        skip(): Promise<UpdateState | null>;
        configure(options: { auto?: boolean; prereleases?: boolean }): Promise<UpdateState | null>;
        cancel(): void;
        openLog(): void;
        onState(handler: (state: UpdateState) => void): () => void;
      };
      pty: {
        create(options: PtyCreateOptions): Promise<PtyCreateResult>;
        write(id: string, data: string): void;
        resize(id: string, cols: number, rows: number): void;
        flow(id: string, paused: boolean): void;
        shown(id: string, visible: boolean): void;
        saveScrollback(id: string, text: string): void;
        readScrollback(id: string): Promise<string | null>;
        forgetScrollback(id: string): void;
        clearScrollback(): void;
        kill(id: string): void;
        releaseOrphans(): void;
        launchLine(sessionId: string, profileId?: string): Promise<string | null>;
        autopilot(sessionId: string, on: boolean): Promise<boolean>;
        reportScreen(sessionId: string, text: string): void;
        onAutopilot(
          handler: (payload: {
            sessionId: string;
            on: boolean;
            state: 'off' | 'watching' | 'working' | 'nudged' | 'waiting-for-you' | 'done';
            asking?: string | null;
            nudges?: number;
          }) => void,
        ): () => void;
        reassign(sessionId: string, profileId: string): Promise<boolean>;
        onData(handler: (payload: { id: string; data: string }) => void): () => void;
        onExit(
          handler: (payload: { id: string; exitCode: number; signal?: number }) => void,
        ): () => void;
        onCwd(
          handler: (
            changes: Array<{
              id: string;
              cwd?: string;
              foreground: string | null;
              /** The whole line, for offering it again after a restart. */
              command?: string | null;
            }>,
          ) => void,
        ): () => void;
        onAdopted(
          handler: (payload: { sessionId: string; claudeSessionId: string }) => void,
        ): () => void;
      };
      /** Work on another of your computers. One door; what comes back always says `ok`, and why not when it is not. */
      remoteWork: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        call(name: 'computers' | 'list' | 'send' | 'handOver' | 'say' | 'setAccepts' | 'claim', args?: Record<string, unknown>): Promise<any>;
        onEvent(handler: (event: RemoteWorkEvent) => void): () => void;
      };
      /** The setup file. The file never comes to the page: a passphrase and ticks go in, names and counts come back. */
      setup: {
        inventory(): Promise<SetupInventory>;
        export(options: {
          passphrase: string;
          sections: SetupSection[];
          files: string[];
          settings: Settings | null;
        }): Promise<
          | SetupFailure
          | { ok: true; canceled: true }
          | { ok: true; canceled?: false; saved: true; name: string; counts: Record<string, number>; left: Array<{ section: string; name: string; reason: string }> }
        >;
        pick(): Promise<
          SetupFailure | { ok: true; canceled: true } | { ok: true; canceled?: false; name: string; createdAt: string; app: string; platform: string }
        >;
        unlock(passphrase: string): Promise<SetupFailure | { ok: true; preview: SetupPreview }>;
        apply(sections: SetupSection[]): Promise<SetupFailure | { ok: true; result: SetupReport; settings: Record<string, unknown> | null }>;
        forget(): void;
        server(): Promise<SetupServer>;
        keep(options: { passphrase: string; sections: SetupSection[]; files: string[]; settings: Settings | null }): Promise<
          | SetupFailure
          | { ok: true; saved: true; name: string; kept: SetupKept | null; counts: Record<string, number>; left: Array<{ section: string; name: string; reason: string }> }
        >;
        fetch(): Promise<SetupFailure | { ok: true; name: string; createdAt: string; app: string; platform: string }>;
        unkeep(): Promise<SetupFailure | { ok: true }>;
        onOffer(handler: (kept: SetupKept & { server: string }) => void): () => void;
        onProgress(handler: (step: SetupProgress) => void): () => void;
      };
      profiles: {
        list(): Promise<Profile[]>;
        save(profile: Partial<Profile>): Promise<Profile[]>;
        remove(id: string): Promise<Profile[]>;
        discover(): Promise<Array<{ name: string; dir: string }>>;
        suggestConfigDirs(name: string): Promise<ConfigDirSuggestion[]>;
        ensureConfigDir(dir: string): Promise<string>;
      };
      auth: {
        status(profile: Partial<Profile>, force?: boolean): Promise<AuthStatus>;
      };
      usage: {
        read(profileId: string, force?: boolean): Promise<UsageReport>;
      };
      session: {
        pause(sessionId: string, ptyId: string | null, options?: { working?: boolean }): Promise<{ ok: boolean; error?: string; brief?: string | null; conversation?: string | null }>;
      };
      analysis: {
        session(sessionId: string, force?: boolean): Promise<SessionAnalysis | null>;
        all(): Promise<SessionStats[]>;
        live(): Promise<Record<string, SessionAnalysis>>;
        advice(payload: {
          sessionId: string;
          question?: string;
          alongside?: string[];
          force?: boolean;
        }): Promise<Advice>;
        adviceHeld(sessionId: string): Promise<Advice | null>;
        tell(sessionId: string, text: string): Promise<{ ok: boolean; detail?: string; error?: string }>;
        brief(sessionId: string): Promise<SessionBrief | null>;
        forget(sessionId: string): void;
        history(sessionId: string): Promise<{
          samples: HistorySample[];
          norms: Norms | null;
          compactions: CompactionRecord[];
        }>;
        handOver(sessionId: string, text: string): Promise<{ ok: boolean; delivered?: boolean; error?: string }>;
        dbHealth(deep?: boolean): Promise<DbHealth>;
        dbMaintain(options: {
          orphans?: boolean;
          olderThanDays?: number | null;
          transcriptsOlderThanDays?: number | null;
          historyOlderThanDays?: number | null;
          messagesOlderThanDays?: number | null;
          checkpoint?: boolean;
          optimize?: boolean;
          rebuildSearch?: boolean;
          reclaim?: boolean;
        }): Promise<{
          done: Array<{ op: string; rows: number; bytes?: number; error?: string }>;
          freed: number;
          after: DbHealth;
        }>;
        dbTables(fresh?: boolean): Promise<DbTable[]>;
        dbRetentionPreview(days: number): Promise<RetentionPreview>;
        dbTableRows(query: {
          name: string;
          limit?: number;
          offset?: number;
          search?: string;
          orderBy?: string | null;
          descending?: boolean;
        }): Promise<DbPage>;
        dbTableValue(query: { name: string; column: string; rowid: number }): Promise<string | null>;
        onChanged(fn: (payload: { sessionId: string; verdict: SessionAnalysis }) => void): () => void;
      };
      context: {
        info(sessionId: string): Promise<ContextInfo>;
        save(sessionId: string): Promise<ContextInfo | null>;
        handoff(payload: {
          sessionId: string;
          targetProfileId: string;
          cwd?: string;
        }): Promise<{ claudeSessionId: string; cwd: string; transcript: string }>;
        forget(sessionId: string): void;
        release(sessionId: string): void;
      };
      groups: {
        list(): Promise<SessionGroup[]>;
        save(groups: SessionGroup[]): void;
        forget(groupId: string): void;
        onChanged(handler: (groups: SessionGroup[]) => void): () => void;
      };
      sessions: {
        roster(): Promise<RosterEntry[]>;
        stop(sessionId: string): Promise<boolean>;
        onStopped(handler: (payload: { sessionId: string }) => void): () => void;
        onRoster(handler: (roster: RosterEntry[]) => void): () => void;
        focusWindow(windowId: string): void;
      };
      history: {
        sessionSizes(ids: string[]): Promise<Record<string, number>>;
        sessions(options?: {
          query?: string;
          profileId?: string | null;
          includeOpen?: boolean;
          limit?: number;
        }): Promise<HistorySession[]>;
        session(id: string): Promise<HistorySession | null>;
        handoffs(limit?: number): Promise<HandoffRecord[]>;
        carryOver(
          sessionId: string,
          profileId: string,
        ): Promise<{ claudeSessionId: string | null; cwd: string } | null>;
        /** Also removes the git worktrees it worked in that nothing else uses and that hold no uncommitted work. */
        deleteSession(sessionId: string): Promise<{ removed: boolean; worktrees: WorktreeCleanup }>;
        clearHistory(options?: { before?: number }): Promise<{ removed: number; worktrees: WorktreeCleanup }>;
        groups(options?: { limit?: number }): Promise<GroupRecord[]>;
        recentFolders(limit?: number): Promise<string[]>;
        groupMembers(groupId: string): Promise<HistorySession[]>;
        deleteGroup(groupId: string): Promise<void>;
        excerpts(sessionId: string, query: string): Promise<string[]>;
        setStoreTranscript(sessionId: string, enabled: boolean): Promise<HistorySession | null>;
        transcript(sessionId: string, limit?: number): Promise<TranscriptEntry[]>;
        storage(): Promise<{
          entries: number;
          textBytes: number;
          commandBytes: number;
          sessions: number;
          recording: number;
          onDisk: number;
          snapshotBytes: number;
          retention: { ok: boolean; removed?: number; copies?: number; error?: string; at: number; days: number } | null;
          retentionRunning: boolean;
          compactOnQuit: boolean;
        }>;
        setCommandOutput(withCommands: boolean): void;
        setRecordDefault(enabled: boolean): void;
        setRetention(days: number | null): void;
        forgetAllTranscripts(): Promise<{ entries: number; snapshots: number }>;
        rename(sessionId: string, title: string | null): void;
        setResumeCommand(sessionId: string, on: boolean): void;
        updateCwd(sessionId: string, cwd: string): void;
        endSession(sessionId: string, exitCode?: number | null): void;
        recordHandoff(entry: Record<string, unknown>): void;
      };
      workspace: {
        load(): Promise<PersistedWorkspace>;
        save(state: PersistedWorkspace): void;
      };
      tasks: {
        start(args: { tool: 'mvn' | 'gradle'; args: string[]; cwd: string; title?: string; reload?: boolean; wrapper?: boolean }): Promise<{ ok: boolean; task?: BuildTask; error?: string }>;
        list(): Promise<{ ok: boolean; tasks: BuildTask[] }>;
        output(id: string): Promise<{ ok: boolean; lines: string[] }>;
        cancel(id: string): Promise<{ ok: boolean }>;
        dismiss(id: string): Promise<{ ok: boolean }>;
        onChanged(fn: (task: BuildTask | { id: string; gone: true }) => void): () => void;
      };
      project: {
        get(root: string): Promise<{ ok: boolean; config: ProjectConfig; sdks: Array<{ home: string; name: string }> }>;
        set(root: string, patch: Partial<ProjectConfig>): Promise<{ ok: boolean; config: ProjectConfig }>;
        modules(root: string): Promise<{
          ok: boolean;
          error?: string;
          modules: ProjectModule[];
          missing?: Array<{ from: string; name: string; dir: string }>;
          libraries?: ProjectLibrary[];
          facets?: ProjectFacet[];
          artifacts?: ProjectArtifact[];
        }>;
        sdks(): Promise<{ ok: boolean; detected: Array<{ home: string; name: string; version: string; vendor?: string }>; added: Array<{ home: string; name: string }> }>;
        addSdk(home: string, name?: string | null): Promise<{ ok: boolean; error?: string; sdks?: Array<{ home: string; name: string }> }>;
        removeSdk(home: string): Promise<{ ok: boolean; sdks: Array<{ home: string; name: string }> }>;
        recents(): Promise<{ ok: boolean; recents: RecentProject[] }>;
        remember(file: string, name?: string | null): Promise<{ ok: boolean; recents: RecentProject[] }>;
        forget(file: string): Promise<{ ok: boolean; recents: RecentProject[] }>;
        /** Open Project's dialog: a folder, or on macOS its build file too. */
        pick(startIn?: string): Promise<{ path: string; directory: boolean } | null>;
        buildFileIn(dir: string): Promise<{ ok: boolean; file: string | null }>;
      };
      debug: {
        breakpoints(list: Array<{ className: string; line: number }>): Promise<{ ok: boolean; sessions?: number }>;
        command(args: { runId?: string; action: string; expr?: string; count?: number }): Promise<{
          ok: boolean;
          error?: string;
          text?: string;
          value?: string;
          note?: string | null;
          frames?: Array<{ index: number; className: string; method: string; file: string; line: number | null }>;
          variables?: Array<{ name: string; value: string; kind: string }>;
          fields?: Array<{ name: string; value: string }>;
        }>;
        sessions(): Promise<{ ok: boolean; sessions: Array<{ runId: string; name: string; port: number; paused: unknown; dir?: string | null }> }>;
        onEvent(fn: (payload: DebugEvent) => void): () => void;
      };
      lang: {
        heads(items: Array<{ path: string; mtimeMs?: number }>): Promise<{
          ok: boolean;
          files: Array<{ path: string; mtimeMs?: number; text?: string; same?: boolean; error?: string; cut?: boolean }>;
        }>;
        probe(dirs: string[], names: string[], checks?: Array<{ file: string; contains: string }>): Promise<{ ok: boolean; found: Record<string, string[]> }>;
        walk(
          root: string,
          options: { extensions?: string[]; names?: string[]; read?: string[] },
        ): Promise<{ ok: boolean; files: string[]; buildFiles: Record<string, string>; cut?: boolean; error?: string }>;
        locate(root: string, tails: string[]): Promise<{ ok: boolean; paths: string[]; error?: string }>;
        /** A class outside the project: its source from the JDK or a sources jar, or the class read back. */
        librarySource(
          names: string[],
          from: string | null,
        ): Promise<{ ok: true; path: string; kind: 'source' | 'decompiled'; origin: string; name: string } | { ok: false; error: string }>;
      };
      extensions: {
        list(): Promise<ExtensionState>;
        install(id: string): Promise<ExtensionState>;
        remove(id: string): Promise<ExtensionState>;
        /** Put a panel's document where its own frame can fetch it. Null html removes it. */
        stagePanel(id: string, html: string | null): Promise<{ ok: boolean; url?: string }>;
        /** One of an extension's screenshots, as a data URI, or null. */
        picture(id: string, file: string): Promise<string | null>;
        enable(id: string, on: boolean): Promise<ExtensionState>;
        /** The registry's listing folded into the gallery. Fetched only when asked. */
        catalog(refresh?: boolean): Promise<ExtensionState & { catalog: { error: string | null; problems: number; url: string } }>;
        /** Download and read one, installing nothing: what the consent screen shows. */
        inspect(from: { repo?: string; id?: string }): Promise<{ ok: true; offer: ExtensionOffer } | { ok: false; error: string }>;
        /** Install exactly what was inspected. */
        commit(token: string): Promise<{ ok: true; state: ExtensionState } | { ok: false; error: string }>;
        discard(token: string): Promise<{ ok: boolean }>;
        /** Off the disk, for one that did not ship with the app. */
        uninstall(id: string): Promise<{ ok: true; state: ExtensionState } | { ok: false; error: string }>;
        onChanged(fn: (state: ExtensionState) => void): () => void;
      };
      git: {
        watch(root: string): void;
        unwatch(root: string): void;
        onChanged(fn: (payload: TreeChange) => void): () => void;
        call(name: string, root: string, args?: unknown): Promise<GitResult>;
      };
      kube: {
        call(name: string, args?: unknown): Promise<KubeResult>;
        stream(
          id: string,
          op: 'logs' | 'portForward' | 'watch' | 'drain',
          args?: unknown,
        ): Promise<{ ok: boolean; id?: string; error?: string }>;
        stopStream(id: string): Promise<{ ok: boolean }>;
        /** The forwards these ids name, as they stand now. */
        forwards(ids: string[]): Promise<{ ok: boolean; forwards: KubeForward[] }>;
        /** Open a forward that is up at http://localhost:<its port>. */
        openForward(id: string): Promise<{ ok: boolean; error?: string }>;
        onStream(
          handler: (payload: {
            id: string;
            /** Log and port-forward output. A watch sends `events` instead. */
            text: string;
            stream?: 'out' | 'err';
            /** What a watch saw, already shaped into rows. */
            events?: Array<{ type: string; row?: KubeRow; error?: string }>;
            /** Where a forward stands, each time that changes. */
            forward?: KubeForward;
            done: boolean;
            code?: number | null;
          }) => void,
        ): () => void;
      };
      helm: {
        call(name: string, args?: unknown): Promise<KubeResult>;
      };
      /** Spring Boot: the applications under a folder, and the ones running. */
      spring: {
        call(name: string, args?: unknown): Promise<{ ok: boolean; error?: string; [key: string]: unknown }>;
        onOutput(
          handler: (payload: { id: string; root: string | null; dir: string; seq: number; text: string; stream: 'out' | 'err' | 'app' }) => void,
        ): () => void;
        onState(handler: (payload: SpringRun) => void): () => void;
      };
      /** Code Reviewer: every verb through one call; progress and changes through one event. */
      org: {
        /** The Organization panel's calls: signing in to a company server, and what is shared with it. */
        call(name: string, args?: unknown): Promise<{ ok: boolean; error?: string } & Record<string, unknown>>;
      };
      teams: {
        /** The Teams panel's own calls. Delivering is asked of the app, never of this. */
        call(name: string, args?: unknown): Promise<{ ok: boolean; error?: string } & Record<string, unknown>>;
        onEvent(handler: (event: { type: string }) => void): () => void;
      };
      /** The person's other computers: pairing, and whether they may control this one. */
      computers: {
        call(name: string, args?: unknown): Promise<{ ok: boolean; error?: string } & Record<string, unknown>>;
        onChanged(handler: (status: Record<string, unknown>) => void): () => void;
      };
      /** Remote: the phone's server. Every verb through one call; one event for "read it again". */
      remote: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
        onEvent(handler: (event: { type: string; sessionId?: string | null; from?: string | null }) => void): () => void;
      };
      /** Databases: every verb through one call. A panel names a connection by id and never holds its password. */
      rdb: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
      };
      /** Port Forward: saved forwards the app keeps running, and their changes of state. */
      /** JavaScript and TypeScript applications of a folder: found, run, stopped. */
      js: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
        onOutput(fn: (payload: { id: string; dir: string | null; lines: string[] }) => void): () => void;
        onState(fn: (payload: { id: string; dir?: string; [key: string]: unknown }) => void): () => void;
      };
      /** Docker, through its CLI: compose projects, containers, images, networks, volumes. */
      docker: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
      };
      pf: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
        onEvent(handler: (event: { type: string; [key: string]: unknown }) => void): () => void;
      };
      /** Remote Control: saved computers by id, and news of their connections. A screen's pictures arrive on a port, not here. */
      rc: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
        onEvent(handler: (event: { type: string; [key: string]: unknown }) => void): () => void;
      };
      /** Jenkins: every verb through one call, and one event for "something changed, read it again". */
      jenkins: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
        onEvent(handler: (event: { type: string; [key: string]: unknown }) => void): () => void;
        /** A Jenkins notification was clicked; where it was about. */
        onOpen(handler: (place: JenkinsPlace) => void): () => void;
        /** What a notification would have said, delivered inside the app. */
        onNotice(handler: (notice: { title: string; body: string; place: JenkinsPlace | null; at: number }) => void): () => void;
        /** The system refused to show a notification. */
        onNoticeBlocked(handler: (info: { reason: string }) => void): () => void;
      };
      /** Tasks: the person's Timelogbook boards worked from here, through the Timelogbook connection. */
      taskBoard: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
        onEvent(handler: (event: { type: string; [key: string]: unknown }) => void): () => void;
      };
      /** Timelogbook v4: every verb through one call; the API key never reaches the renderer. */
      timelogbook: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
        onEvent(handler: (event: { type: string; [key: string]: unknown }) => void): () => void;
      };
      /** Kubrik OS: every verb through one call; the API key never reaches the renderer. */
      kubrik: {
        call(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string; [key: string]: unknown }>;
        onEvent(handler: (event: { type: string; [key: string]: unknown }) => void): () => void;
      };
      review: {
        call(name: string, args?: unknown): Promise<{ ok: boolean; error?: string; [key: string]: unknown }>;
        onEvent(handler: (payload: { type: string; repoId?: string; prId?: number | null; [key: string]: unknown }) => void): () => void;
        /** A notification about a pull request was clicked. */
        onOpen(handler: (place: ReviewerPlace) => void): () => void;
      };
      /** Maven and Gradle projects, read — never run — by the main process. */
      build: {
        call(name: string, args?: unknown): Promise<BuildResult>;
      };
      files: {
        list(dir: string): Promise<{ ok: boolean; entries?: DirEntry[]; error?: string }>;
        /** Names under `root` that match. Bounded: `cut` says the answer is partial. */
        find(
          root: string,
          query: string,
          options?: { hidden?: boolean },
        ): Promise<{ ok: boolean; results?: FoundEntry[]; scanned?: number; cut?: boolean; error?: string }>;
        /** Text inside the files under `root`: the Search view. */
        search(root: string, options: SearchOptions): Promise<SearchResult>;
        /** Replace every match in these files; only files under `root` are touched. */
        replace(
          root: string,
          files: string[],
          options: SearchOptions & { replacement: string },
        ): Promise<{ ok: boolean; changed?: string[]; replaced?: number; failed?: { path: string; error: string }[]; error?: string }>;
        read(file: string): Promise<FileRead>;
        which(paths: string[]): Promise<string[]>;
        write(
          file: string,
          text: string,
          options?: { expectedMtimeMs?: number | null; force?: boolean },
        ): Promise<FileWrite>;
        watch(file: string, mtimeMs: number): void;
        unwatch(file: string): void;
        onChanged(
          handler: (changes: Array<{ path: string; mtimeMs: number; gone?: boolean }>) => void,
        ): () => void;
        watchTree(root: string): void;
        unwatchTree(root: string): void;
        onTreeChanged(handler: (payload: TreeChange) => void): () => void;
        reveal(file: string): void;
        rename(from: string, to: string): Promise<FileChange>;
        move(from: string, dir: string): Promise<FileChange>;
        create(dir: string, name: string, kind: 'file' | 'folder'): Promise<FileChange>;
        duplicate(file: string): Promise<FileChange>;
        copy(paths: string[]): Promise<{ ok: true; count: number } | { ok: false; error: string }>;
        clipboard(): Promise<{ ok: boolean; paths: string[] }>;
        paste(dir: string): Promise<
          | { ok: boolean; copied: string[]; failed: Array<{ path: string; error: string }>; error: string | null }
          | { ok: false; error: string }
        >;
        trash(file: string): Promise<FileChange>;
      };
      system: {
        pickDirectory(startIn?: string): Promise<string | null>;
        homedir(): Promise<string>;
        paths(): Promise<{ home: string; accountsRoot: string }>;
        openExternal(url: string): void;
        /** How many files this window holds edited and unsaved. */
        unsaved(count: number, autoSave?: boolean): void;
        onSaveAll(handler: () => Promise<number>): () => void;
        /** This window's groups and the sessions in each, for the Groups menu. */
        groups(list: { id: string; name: string; sessions: { id: string; name: string; front: boolean }[] }[]): void;
        /** Save some text to a file the person picks. The dialog is the consent. */
        saveText(
          name: string,
          text: string,
        ): Promise<{ ok: boolean; path?: string; bytes?: number; canceled?: boolean; error?: string }>;
        /** An image from the clipboard, written into the app's folder. */
        saveImage(
          data: Uint8Array,
          type: string,
        ): Promise<{ ok: boolean; file?: string; bytes?: number; error?: string }>;
        /** The dock's number (the taskbar's elsewhere): how much is waiting on you. */
        setBadge(count: number): Promise<void>;
      };
      /** A ceiling on what the sessions take of the machine. See electron/resource-governor.js. */
      resources: {
        limits(limits: { cores: number; memoryGb: number }): Promise<{ cores: number; memoryBytes: number; machine: { cores: number; memoryBytes: number } }>;
        machine(): Promise<{ cores: number; memoryBytes: number }>;
        /** Which of this window's terminals to hold in the background; none lets them all go. */
        hold(ptyIds: string[]): void;
        onUsage(handler: (usage: import('./lib/housekeeping').ResourceUsage) => void): () => void;
      };
      /** What is on disk and can be given back. See electron/housekeeping.js. */
      housekeeping: {
        inventory(): Promise<HousekeepingInventory>;
        measure(paths: string[], force?: boolean): Promise<Record<string, number>>;
        free(ids: string[]): Promise<{ results: HousekeepingResult[]; freed: number }>;
        deleteSessions(ids: string[]): Promise<{ deleted: string[]; skipped: string[]; bytes: number }>;
        forgetTranscripts(ids: string[]): Promise<{ count: number; bytes: number }>;
        discardWorkshops(ids: string[]): Promise<{ results: HousekeepingResult[] }>;
        removeWorktrees(ids: string[]): Promise<{ results: HousekeepingResult[]; freed: number }>;
        repairWorktrees(ids: string[]): Promise<{ results: HousekeepingResult[] }>;
        /** Ask GitHub again about the pull requests of these worktrees, or of all of them. */
        /** Tell main a worktree is being closed from the panel, so ending its session offers nothing. */
        closing(path: string): Promise<boolean>;
        refreshPrs(ids?: string[] | null): Promise<HousekeepingPulls[]>;
        onPrs(handler: (answer: HousekeepingPulls) => void): () => void;
        worktreeBrief(path: string): Promise<string>;
        /** Several worktrees for one session: their facts, what they share, and the ask to resolve them as a set. */
        worktreesBrief(paths: string[]): Promise<string>;
        /** What a pull request from the worktree would be: bases, title, whether it must be pushed, who takes it. */
        /** Compare the worktree's work with its base by content: patches found there, touched files identical. */
        inBase(path: string): Promise<HousekeepingInBase>;
        /** Look at one worktree again now (git state, blockers, PRs); the fresh row also arrives through onWorktree. */
        refreshWorktree(path: string): Promise<HousekeepingItem | null>;
        onWorktree(handler: (item: HousekeepingItem) => void): () => void;
        markInBase(input: { path: string; head: string; base: string }): Promise<boolean>;
        prDraft(path: string): Promise<HousekeepingPrDraft>;
        createPr(input: { path: string; title: string; body?: string; base: string; push?: boolean }): Promise<{ id: number | null; url: string; base: string; branch: string; existing?: boolean }>;
        roots(): Promise<HousekeepingRoot[]>;
        addRoot(folder: string): Promise<HousekeepingRoot[]>;
        removeRoot(folder: string): Promise<HousekeepingRoot[]>;
        log(limit?: number): Promise<HousekeepingLogRow[]>;
        onSize(handler: (payload: { path: string; bytes: number; files: number; partial?: boolean }) => void): () => void;
        onProgress(handler: (payload: HousekeepingProgress) => void): () => void;
        health(fresh?: boolean): Promise<HousekeepingHealth | null>;
        setThreshold(metric: string, level: 'attention' | 'limit', value: number | null): Promise<HousekeepingHealth | null>;
        measureNow(): Promise<HousekeepingHealth | null>;
        brief(question?: string | null): Promise<string>;
        snapshot(): Promise<(HousekeepingInventory & { stale: boolean }) | null>;
        regenerable(list?: string[] | string): Promise<string[]>;
        stats(days?: number): Promise<HousekeepingStats | null>;
        advice(): Promise<HousekeepingProposal[]>;
        act(id: string, ids?: string[]): Promise<{ freed?: number; results?: HousekeepingResult[]; deleted?: string[]; count?: number; bytes?: number }>;
        jobs(): Promise<HousekeepingJob[]>;
        jobStart(kind: HousekeepingJobKind, ids: string[], labels?: Record<string, string>, title?: string | null): Promise<HousekeepingJob>;
        jobPause(id: number): Promise<HousekeepingJob>;
        jobResume(id: number): Promise<HousekeepingJob>;
        jobCancel(id: number): Promise<HousekeepingJob>;
        jobDismiss(id: number): Promise<boolean>;
        onJob(handler: (job: HousekeepingJob) => void): () => void;
        checkSessionWorktree(ptyId: string | null): Promise<{ found: boolean; path?: string; finished?: boolean; state?: string; blockers?: string[]; declined?: boolean; job?: number }>;
        pref(key: string, value?: unknown): Promise<unknown>;
        onHealth(handler: (payload: { status: HousekeepingStatus; conditions: HousekeepingCondition[]; vitals?: HousekeepingVitals }) => void): () => void;
        onOpen(handler: (payload: { metric?: string; tab?: string }) => void): () => void;
      };
      onMenuAction(handler: (payload: { id: string }) => void): () => void;
    };
  }

  type HousekeepingKind =
    | 'session'
    | 'build-cache'
    | 'worktree'
    | 'workshop'
    | 'db-backup'
    | 'install-backup'
    | 'installer'
    | 'pasted'
    | 'browser-cache'
    | 'trash';
  type HousekeepingBucket = 'sessions' | 'worktrees' | 'app';

  /** One removable thing on disk, whatever it is. */
  interface HousekeepingInBase {
    path: string;
    branch: string | null;
    head: string;
    base: string;
    ancestor: boolean;
    commits: { sha: string; subject: string; inBase: boolean }[];
    patches: number;
    touched: number;
    differing: string[];
    dirtyCount: number;
    verdict: 'in' | 'partly' | 'not';
  }

  interface HousekeepingPrDraft {
    path: string;
    branch: string;
    upstream: string | null;
    trackedElsewhere?: string | null;
    ahead: number;
    mustPush: boolean;
    remote: string | null;
    dirtyCount: number;
    bases: { name: string; remoteless: string; ahead: number | null }[];
    base: string | null;
    title: string;
    body: string;
    /** Who takes the request: the reviewer's forge (Bitbucket or GitHub), gh, or nobody. */
    via: 'Bitbucket' | 'GitHub' | 'Forgejo' | 'gh' | null;
    reason: string | null;
  }

  /** One pull request a worktree's branch opened. */
  interface HousekeepingPull {
    number: number;
    title: string;
    state: 'OPEN' | 'MERGED' | 'CLOSED';
    base: string;
    url: string;
    mergedAt: string | null;
    draft: boolean;
    updatedAt: string | null;
    review: string | null;
  }

  /** What GitHub says about a worktree's branch: its PRs and the verdict over them. */
  interface HousekeepingPulls {
    root?: string;
    branch?: string;
    prs: HousekeepingPull[];
    checkedAt: number;
    error: string | null;
    merged: number;
    open: number;
    closed: number;
    allMerged: boolean;
    /** Every PR landed or is waiting: the work has left the worktree. */
    closable: boolean;
    stale?: boolean;
  }

  interface HousekeepingItem {
    id: string;
    kind: HousekeepingKind;
    bucket: HousekeepingBucket;
    /** Comes back by itself if removed (a cache, an installer); false for the only copy of something. */
    reversible: boolean;
    label: string;
    path: string | null;
    bytes: number;
    lastActivityAt: number | null;
    state: string | null;
    /** Why it cannot be removed right now, as text; empty when nothing stands in the way. */
    blockers: string[];
    detail: string | null;
    meta: Record<string, unknown> | null;
  }

  interface HousekeepingTotals {
    bytes: number;
    count: number;
    blocked: number;
    reversibleBytes: number;
  }

  interface HousekeepingRoot {
    path: string;
    addedAt: number;
  }

  interface HousekeepingLogRow {
    id: number;
    at: number;
    action: string;
    kind: HousekeepingKind;
    label: string;
    bytes: number;
    ok: boolean;
    detail: string | null;
  }

  interface HousekeepingResult {
    id: string;
    ok: boolean;
    bytes?: number;
    error?: string;
    note?: string;
  }

  type HousekeepingStatus = 'fine' | 'attention' | 'limit';

  interface HousekeepingCondition {
    metric: string;
    label: string;
    level: 'attention' | 'limit';
    value: number;
    unit: string;
    threshold: number;
    direction: 'above' | 'below';
    why: string;
    at: number;
  }

  interface HousekeepingThreshold {
    label: string;
    unit: string;
    direction: 'above' | 'below';
    attention: number | null;
    limit: number | null;
    why: string;
  }

  interface HousekeepingHealth {
    status: HousekeepingStatus;
    conditions: HousekeepingCondition[];
    vitals: HousekeepingVitals;
    latest: Record<string, { value: number; at: number }>;
    thresholds: Record<string, HousekeepingThreshold>;
    /** Bytes (or units) per week each tracked metric moves; null without two days of readings. */
    growthPerWeek: Record<string, number | null>;
    daysUntilFull: number | null;
    lastInventoryAt: number | null;
    readAt: number;
  }

  type HousekeepingJobKind = 'free' | 'remove-worktrees' | 'remove-worktrees-forced' | 'forget-transcripts' | 'delete-sessions' | 'discard-workshops' | 'repair-worktrees';
  type HousekeepingJobStatus = 'queued' | 'running' | 'paused' | 'interrupted' | 'done' | 'cancelled' | 'failed';

  interface HousekeepingJob {
    id: number;
    kind: HousekeepingJobKind;
    title: string;
    status: HousekeepingJobStatus;
    ids: string[];
    labels: Record<string, string>;
    results: Record<string, { ok: boolean; bytes: number; error: string | null; at: number }>;
    current: string | null;
    index: number;
    freed: number;
    failed: number;
    createdAt: number;
    startedAt: number | null;
    updatedAt: number;
    finishedAt: number | null;
  }

  /** The few numbers a title bar carries. */
  interface HousekeepingVitals {
    memUsedPct: number | null;
    memFree: number | null;
    swapPct: number | null;
    swapUsed: number | null;
    pageouts: number | null;
    diskFree: number | null;
    diskFreePct: number | null;
    load: number | null;
    sessions: number | null;
    /** Resident memory of every process under the terminals, added up. */
    sessionsRss: number | null;
    /** Today's balance: what housekeeping freed, what the disk consumed, how used space moved and by what share of its start. */
    todayFreed: number;
    todayConsumed: number | null;
    todayUsedDelta: number | null;
    todayUsedPct: number | null;
    at: number;
  }

  interface HousekeepingProgress {
    op: string;
    index?: number;
    total?: number;
    label?: string | null;
    phase?: string;
    detail?: string;
    freed?: number;
    failed?: number;
    /** Inside one item: bytes gone so far of what was expected. */
    itemBytes?: number;
    itemExpected?: number;
    files?: number;
    done: boolean;
  }

  interface HousekeepingProposal {
    id: string;
    priority: 'now' | 'soon' | 'later';
    title: string;
    detail: string;
    effect: string | null;
    bytes: number;
    action: { id: string; label: string; ids?: string[]; danger?: boolean } | null;
  }

  interface HousekeepingBalance {
    days: number;
    freed: number;
    removals: number;
    /** How the disk's used bytes moved over the period; null without readings covering it. */
    usedDelta: number | null;
    /** The movement plus what was freed: what would have been consumed had nothing been removed. */
    consumed: number | null;
    /** Days of readings the period actually has. */
    covered: number;
  }

  interface HousekeepingStats {
    balance: Record<'day' | 'week' | 'month' | 'year', HousekeepingBalance>;
    days: number;
    freed: { n: number; bytes: number; byAction: Record<string, { n: number; bytes: number }> };
    moved: Record<string, { from: number; to: number; fromAt: number; toAt: number } | null>;
    weeks: { start: number; end: number; bytes: number; n: number }[];
  }

  interface HousekeepingInventory {
    items: HousekeepingItem[];
    totals: Record<'all' | HousekeepingBucket, HousekeepingTotals>;
    /** Paths whose size is not known yet; `measure` walks them. */
    unsized: string[];
    roots: HousekeepingRoot[];
    checkouts: number;
    disk: { free: number | null; total: number | null };
    log: HousekeepingLogRow[];
    readAt: number;
  }
}
