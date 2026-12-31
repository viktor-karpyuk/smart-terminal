'use strict';
const fs = require('node:fs');
const { fileURLToPath, pathToFileURL } = require('node:url');
const os = require('node:os');
const { ResourceGovernor } = require('./resource-governor');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, dialog, protocol, session, shell, net, Notification, safeStorage, clipboard, ClipboardItem, powerMonitor, webContents, utilityProcess, MessageChannelMain } = require('electron');
// Before anything registers: what the app answers is kept by channel too, so a window on another of the person's computers is answered by the same code.
const ipcRegistry = require('./ipc-registry');
ipcRegistry.install(ipcMain);
const { RemoteHost, isRemoteWindow } = require('./remote-host');
const { RemoteClient } = require('./remote-client');
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');

const { PtyManager, claudeLaunchLine, quoteArg } = require('./pty-manager');
const { OrgRelay } = require('./org-relay');
const { DeviceLinksService } = require('./device-links-service');
const { PtySizer } = require('./pty-sizer');
const { presenceState } = require('./presence');
const { TeamService } = require('./team-service');
const { WeekReview } = require('./week-review');
/** Whether the screen is locked: away, whatever the idle time says. */
let screenLocked = false;
const { isPrivate, repoName } = require('./org-report');
const { ActivityMeter, summarize } = require('./activity-meter');
const { ActivityStore, localDay } = require('./activity-store');
const { readUsage } = require('./usage');
const { ProfileStore, discoverAccountDirs } = require('./profiles');
const { accountsRoot, authStatus, ensureConfigDir, invalidateAuthCache, suggestConfigDirs } = require('./auth');
const { JsonStore } = require('./store');
const setupBundle = require('./setup-bundle');
const setupTransfer = require('./setup-transfer');
const { RemoteWork } = require('./remote-work');
const { RemoteWorkFiles, remoteKey } = require('./remote-work-files');
const { workDevicesOver } = require('./remote-work-devices');
const { trustFolder } = require('./claude-trust');
const { Database } = require('./database');
const { sizeReader } = require('./db-sizes');
const { buildMenu } = require('./menu');
const { WorktreeCleanup } = require('./worktree-cleanup');
const { createOffer } = require('./worktree-offer');
const { CwdWatcher, worthRemembering } = require('./cwd-watcher');
const { ContextStore, transcriptPath, locateTranscript, readTurnState, snapshotRoot } = require('./context-store');
const { TranscriptRetention } = require('./transcript-retention');
const { Housekeeping } = require('./housekeeping');
const { remoteIsRepo } = require('./review-forge');
const { HousekeepingStore } = require('./housekeeping-store');
const { DiskUsage } = require('./disk-usage');
const { HousekeepingMonitor, topProcesses } = require('./housekeeping-monitor');
const { composeBrief } = require('./housekeeping-brief');
const { proposals } = require('./housekeeping-advice');
const { JobRunner } = require('./housekeeping-jobs');
const rules = require('./review-rules');
const { SessionMonitor, workerReader } = require('./session-monitor');
const { summarise, oneLine } = require('./session-analysis');
const { Advisor } = require('./advisor');
const { render: renderBrief } = require('./session-brief');
const { RepoWatcher } = require('./repo-watcher');
const {
  discover,
  gallery,
  previewRules,
  withSources,
  panelViews,
  languageRules,
  withLanguageSources,
  workbenchContributions,
  withPanelSources,
  terminalContributions,
  readPicture,
} = require('./extensions');
const { withCatalog } = require('./extensions');
const { ScrollbackStore } = require('./scrollback-store');
const { McpHttp } = require('./mcp-http');
const sessionHistory = require('./session-history');
const { RemoteServer, RecentOutput } = require('./remote-server');
const { Tailscale } = require('./tailscale');
const { registry: makeRegistry } = require('./extension-registry');
const { installer: makeInstaller } = require('./extension-installer');
const { parseReport, replyFor, wantsBrief, compactionNote } = require('./hooks');
const { Autopilot, looksLikeADecision } = require('./autopilot');
const { tabsInLayout, minimizedIds, sectionIds, sessionsToRestore, unaccountedTabs } = require('./restore');
const { MessageBridge } = require('./message-bridge');
const {
  listDir,
  findInTree,
  readTextFile,
  writeTextFile,
  FileWatcher,
  savePastedImage,
  forgetOldPastes,
  renamePath,
  moveInto,
  createEntry,
  duplicatePath,
  copyInto,
  filenamesPlist,
  readFilenamesPlist,
} = require('./files');
const langFiles = require('./lang-files');
const { projectRepos } = require('./project-repos');
const docker = require('./docker');
const jsApps = require('./js-apps');
const git = require('./git');
const { searchInTree, replaceInFiles } = require('./file-search');
const { removeWorktrees, cwdsInTranscript } = require('./session-worktrees');
const { OrgService, peopleFor } = require('./org-service');
const { LocalConflicts } = require('./git-conflicts');
const { layout: layoutGraph } = require('./git-graph');
const kube = require('./kube');
const helm = require('./helm');
const spring = require('./spring');
const { BuildTasks } = require('./build-tasks');
/** Builds the app runs in the background — Build Module, a Maven sync — with their progress. */
const buildTasks = new BuildTasks({ environment: () => spring.environment(), onChange: (task) => send('tasks:changed', task) });
const buildTools = require('./build-tools');
const angularWorkspace = require('./angular-workspace');
const { Updates, repoSlug } = require('./updates');
const { ReviewService } = require('./review-service');
const { TeamsService } = require('./teams-service');
const { JenkinsService } = require('./jenkins-service');
const { RdbService } = require('./rdb-service');
const { PfService } = require('./pf-service');
const { RcService } = require('./rc-service');
const { RcEngineHost } = require('./rc-engine-host');
const { RcHost } = require('./rc-host');
const { JenkinsMcp } = require('./jenkins-mcp');
const { TimelogbookService } = require('./timelogbook-service');
const { TasksService, fileStore: tasksStore } = require('./tasks-service');
const { KubrikService } = require('./kubrik-service');
const { ForgeMcp } = require('./forge-mcp');
const { SessionSecrets } = require('./session-secrets');
const { ensurePrivateDir } = require('./socket-guard');
const { serveMedia, pathFrom: mediaPathFrom } = require('./media');
/** The most of a media file a window of another computer is sent at once. */
const MEDIA_PIECE = 8 * 1024 * 1024;
const { TeamsBot } = require('./teams-bot');
const { resolvedPath } = require('./cli-env');

/**
 * What this build is. Written at package time, so the answer comes from the app
 * itself rather than from guessing at file dates in a release folder.
 */
const buildInfo = (() => {
  try {
    const stamped = require('./build-info.json');
    return { ...stamped, electron: process.versions.electron, node: process.versions.node };
  } catch {
    return {
      version: app.getVersion(),
      build: null,
      builtAt: null,
      electron: process.versions.electron,
      node: process.versions.node,
    };
  }
})();

/**
 * Which version is out there, and taking it.
 *
 * Created once the app is ready, because it needs `net` and the userData path.
 */
let updates = null;

/**
 * A scheme of its own for the views extensions bring.
 *
 * They used to be `srcdoc`, and a `srcdoc` document inherits its parent's
 * Content-Security-Policy. The packaged app has a strict one — `script-src
 * 'self'` — so every panel's script was blocked and every panel rendered as its
 * static HTML and nothing else. It worked in development for the one reason
 * that made it hard to see: there is no CSP there.
 *
 * Served over a scheme, a panel is its own document with its own policy rather
 * than an heir to the app's. It is still sandboxed, still in an opaque origin,
 * and still reaches the app only by message — and it can now be told, in that
 * policy, that it may not reach the network at all, which was the one hole this
 * design had left open.
 *
 * `standard` so it has an origin at all; `secure` so it is not treated as
 * mixed content inside the app.
 */
protocol.registerSchemesAsPrivileged([
  { scheme: 'panel', privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false } },
  // Pictures, video, sound and PDFs from disk, for the Files panel. `stream` so a video plays while it loads.
  { scheme: 'media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: false } },
]);

const isDev = process.env.SMART_TERMINAL_DEV === '1';

/**
 * A link handed to the system to open. Only what a browser or a mail program
 * opens: `file:`, `smb:` and an application's own scheme are opened by the
 * system as whatever they name, and a link in something the app drew — a
 * README, a build log, a pull request — is not a reason to do that.
 */
function openOutside(url) {
  const text = String(url ?? '');
  if (!/^(https?|mailto):/i.test(text)) return Promise.resolve();
  return shell.openExternal(text);
}

// A separate profile directory lets a development copy run beside an installed
// one without the two fighting over the same sessions and database.
if (process.env.SMART_TERMINAL_USER_DATA) {
  app.setPath('userData', process.env.SMART_TERMINAL_USER_DATA);
}

/*
 * One database, one app.
 *
 * Installing a new build launches it while the old one is still up, and the two
 * share `smart-terminal.db`. The second copy reads the windows and sessions of
 * the first, and then the first writes its own shutdown over them: rows marked
 * ended, windows marked closed. A window marked closed does not come back, and
 * its sessions have nowhere to come back to — they survive only in History.
 * That is how a window's worth of live sessions was lost once.
 *
 * The lock file lives in `userData`, which was just repointed above, so a
 * development copy running on its own data directory still starts normally.
 */
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) {
  // Not `app.quit()`: this copy has opened nothing, and quitting would run the
  // shutdown that is the whole problem.
  app.exit(0);
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  // From here on, an error nobody caught is written down rather than lost.
  require('./crash-log').installCrashLog(app.getPath('userData'));
}

/** Every open window, by the id its workspace is stored under. */
const windows = new Map();
let profiles = null;
let workspace = null;
let ptys = null;
let cwdWatcher = null;
let adoptionSweep = null;
/** Quitting closes every window, but that is not the same as closing them. */
let isQuitting = false;
/** Set once the person has confirmed, so the question is asked exactly once. */
let quitConfirmed = false;
/** Files edited and not saved, per window, as each window says. */
const unsavedByWindow = new Map();
/** Windows whose unsaved edits the person agreed to lose: their refusal to unload is overruled. */
const discardingWindows = new Set();
let discardAll = false;
/** Restart, rather than quit: the app opens again once the quit has gone through. Undone by a quit that is cancelled. */
let relaunchRequested = false;

/** "2 files have changes that were not saved" — asked before anything is ended. True to go on and lose them. */
async function confirmDiscarding(parent, count, scope) {
  const { response } = await dialog.showMessageBox(parent ?? undefined, {
    type: 'warning',
    buttons: [scope === 'window' ? 'Close without saving' : 'Quit without saving', 'Keep working'],
    defaultId: 1,
    cancelId: 1,
    message: `${count} file${count === 1 ? ' has' : 's have'} changes that could not be saved.`,
    detail: 'They changed on disk under the edit, are read-only, or the write failed. What was typed and not saved is lost.',
  });
  return response === 0;
}

/** Save, don't save, or keep working: the question about edited files, with saving on offer. */
async function askAboutUnsaved(parent, count, scope) {
  const { response } = await dialog.showMessageBox(parent ?? undefined, {
    type: 'warning',
    buttons: ['Save', scope === 'window' ? "Don't Save" : "Quit Without Saving", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    message: `${count} file${count === 1 ? ' has' : 's have'} changes that were not saved.`,
    detail: 'They are open in Files. Settings → Code → Editor → Auto save writes them on its own.',
  });
  return response === 0 ? 'save' : response === 1 ? 'discard' : 'cancel';
}

/** Windows whose edits are saved on their own (Auto save on): a quit or a close saves them without asking. */
const autoSaveByWindow = new Map();
let saveRequestSeq = 0;
const saveRequests = new Map();
/** Ask one window to write what it can; answers how many files stay unsaved there (-1: no answer). */
function saveAllIn(win) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(0);
    const id = ++saveRequestSeq;
    const timer = setTimeout(() => {
      saveRequests.delete(id);
      resolve(-1);
    }, 10_000);
    saveRequests.set(id, (left) => {
      clearTimeout(timer);
      saveRequests.delete(id);
      resolve(left);
    });
    win.webContents.send('system:save-all', id);
  });
}
/**
 * Before a window closes or the app quits: edits saved on their own where Auto
 * save is on, the question asked where it is not (or where some would not
 * save). True when it may go on.
 */
async function settleUnsaved(entries, scope) {
  // entries: [windowId, BrowserWindow] pairs, the app's own ids.
  const unsavedIn = ([id]) => unsavedByWindow.get(id) ?? 0;
  const live = () => entries.filter((entry) => entry[1] && !entry[1].isDestroyed() && unsavedIn(entry) > 0);
  const total = () => live().reduce((sum, entry) => sum + unsavedIn(entry), 0);
  await Promise.all(live().filter(([id]) => autoSaveByWindow.get(id)).map(([, win]) => saveAllIn(win)));
  if (!total()) return true;
  const parent = BrowserWindow.getFocusedWindow() ?? live()[0]?.[1];
  const choice = await askAboutUnsaved(parent, total(), scope);
  if (choice === 'cancel') return false;
  if (choice === 'discard') return true;
  await Promise.all(live().map(([, win]) => saveAllIn(win)));
  return !total() || confirmDiscarding(parent, total(), scope);
}
/** Set once the company server has been told this device is closing, so it is told once. */
let orgToldBye = false;
/** Windows allowed to close without asking again. */
const closingWindows = new Set();
/** Latest foreground reading per pty, so adoption can keep trying. */
const foregroundByPty = new Map();
/**
 * The last screen and the last output time per session, kept for anyone deciding
 * whether it is safe to type into one. Autopilot keeps its own copy for the
 * sessions it drives; a session can receive a message without being driven.
 */
const screenBySession = new Map();
const lastOutputBySession = new Map();
/** What the renderer last said about how far a session may reach. Narrow until told. */
let messagingReach = 'group';
let messages = null;
let advisor = null;
/** The account the advisor spends on. Null means whichever a session is using. */
let advisorProfileId = null;
/** Whether the monitor may put a note into a session that has gone badly wrong. */
let tellSessions = false;
/** sessionId -> when it was last told, so a bad session is not nagged. */
const told = new Map();
const TELL_COOLDOWN_MS = 30 * 60 * 1000;
let fileWatcher = null;
let mcpConfigPath = null;
/** The sessions' MCP server inside the app, over HTTP; null until it is listening, and then sessions use it instead of a process each. */
let mcpHttp = null;
/** A session's own MCP config: where the app's server is, and its secret to prove who it is. */
function sessionMcpConfig(sessionId) {
  return path.join(app.getPath('userData'), 'mcp', `${String(sessionId).replace(/[^\w-]/g, '')}.json`);
}
/** The app's own plugin, handed to each session with `--plugin-dir`. */
let pluginPath = null;

/** Keeps sessions moving when the only thing stopping them is nobody saying "go". */
let autopilot = null;
/** Every pty this launch started, and the session it belongs to. */
const sessionByPty = new Map();
/**
 * Every pty this launch started, and the window that started it.
 *
 * Output goes to that window alone. The renderer already threw away chunks for
 * ptys it had not spawned — but only after the bytes had been serialised, sent
 * across the process boundary and woken the window's main thread. With three
 * windows open, every byte Claude printed anywhere did that three times, and
 * the windows it did not concern paid as much as the one it did.
 */
const windowByPty = new Map();
/*
 * Taking a project out into an IDE window of its own, and back.
 *
 * `windowKinds` says what each open window is. A hand-over is what one window
 * gives the next — the project's panels, its unsaved edits, the terminals it was
 * running — kept here until the window taking it asks. A terminal being handed
 * over keeps running; what it prints in between waits in `heldPtyOutput`, so
 * nothing it said is lost on the way.
 */
const windowKinds = new Map();
/*
 * A project's session: a normal Claude session, opened from a folder's side
 * stripe, told about its project when it starts and able to ask the IDE what is
 * open. By session id: { root, mode }. And what the IDE last said it shows.
 */
const projectSessions = new Map();
const ideShowing = new Map();
/** How far a session sees into the others' history: 'project' or 'all'. */
let historyReach = 'project';
const handoffs = new Map();
const heldPtyOutput = new Map();
/** Mirrors the renderer's preference, so an adopted session starts recording too. */
let recordByDefault = true;
let context = null;
let db = null;
/** How long conversations are kept, and the pass that keeps to it. */
let retention = null;
/**
 * The Code Reviewer extension's engine: reviews, fixes and the automatic sweep.
 *
 * App-owned rather than window-owned, like the Spring Boot runs: a review keeps
 * going when the tab that started it closes, and every window's panel hears
 * about it. Its tables live in this app's own database.
 */
let reviewService = null;
/** What the app and the work around it leave on disk, and giving it back — see housekeeping.js. */
let housekeeping = null;
let diskUsage = null;
/** The health job: readings on a clock, said when they cross a line. */
let housekeepingMonitor = null;
/** Removals as jobs: queued, stoppable, resumable after a restart. */
let housekeepingJobs = null;
let worktreeCleanup = null;
let worktreeOffer = null;
let teamsService = null;
/** Your sessions on your phone: this computer serving them itself, when the person turns it on. */
let remoteServer = null;
/** What each session printed lately, kept only while a phone may open sessions. */
const recentOutput = new RecentOutput();
/** Who has each session's size: the app, a paired phone, or a browser through the company's server. */
const sizer = new PtySizer((ptyId, cols, rows) => ptys.resize(ptyId, cols, rows));
/** Jenkins: the credentials, the poller, and the verbs the panel may call. Its tables live in this app's own database. */
let jenkinsService = null;
/** The Databases extension: saved connections, and the live ones behind its panels. */
let rdbService = null;
let pfService = null;
let rcService = null;
/** What Claude sessions may ask of it: read-only, and a dialog for anything that starts a build. */
let jenkinsMcp = null;
let forgeMcp = null;
/** Timelogbook v4: the address and the API key, and the verbs its panel and Claude sessions may call. */
let timelogbookService = null;
/** Tasks: the person's Timelogbook boards, worked from here, over the Timelogbook connection. */
let tasksService = null;
/** Kubrik OS (kubrik.io): the same kind of door, to the ERP's MCP gateway. */
let kubrikService = null;
/** The native yes-or-no every tool that acts outward goes through; set once messaging starts. */
let askPerson = null;
/**
 * What each session was told at its start that no other session knows. The roster gives every session every other's id, so
 * an id proves nothing; the bridge asks for this where it matters (see session-secrets.js).
 */
const sessionSecrets = new SessionSecrets();
/** Signed in to a company's Smart Terminal server, and reporting to it. */
let orgService = null;
let orgRelay = null;
/** The team through the company's server: who is there, the chat, agents' messages. */
let teamService = null;
/** Review my week, and loading it into Timelogbook's draft. */
let weekReview = null;
/** The Code Reviewer's bot: reads what Teams said from the Azure queue, and answers as the bot. */
let teamsBot = null;
/** Where the bus's MCP server lives and the socket it talks to, once messaging has opened it. */
let reviewBusServer = null;
let monitor = null;
/**
 * Watches the working trees the app has open, so the Git panel is current
 * rather than merely recent. Built once and kept: it is counted per repository,
 * so two panels on the same one share a single watch.
 */
// One watcher for both the Git panel and the file tree: they are looking at the
// same folder, and a file appearing is news to each of them. Ref-counted inside,
// so either can hold the same root without blinding the other.
// `dirs`: the folders whose listings changed (null: too many to say); `structural`:
// whether any listing changed at all, or only what is inside files.
const repos = new RepoWatcher({ emit: (root, kind, change) => send('tree:changed', { root, kind, ...change }) });
/**
 * The kubectl processes that keep talking — a followed log, a forwarded port.
 *
 * Owned by the window that asked for one, so closing that window closes them.
 * A port-forward that outlives its panel is a hole in a cluster that nothing on
 * screen accounts for, which is a worse bug than the panel not having one.
 */
const kubeStreams = new kube.Streams();
/** Forwarded ports: records that outlive a panel's frame, and reconnect when a connection drops. */
const kubeForwards = new kube.Forwards();
const kubeStreamOwners = new Map();

/**
 * The Spring Boot applications this app started.
 *
 * Owned by the app rather than by a window: closing the tab that started one,
 * or the window, does not stop it — reopening the panel finds it running with
 * everything it printed. Quitting the app does stop them all, because a JVM
 * nobody can see is a port taken for no reason. Every window is told every
 * change; a panel keeps the runs that are under its own folder.
 */
/** Project Structure (⌘;): SDKs and marked folders, per folder, on this machine. */
const projectStructure = new (require('./project-structure').ProjectStructure)({ dataDir: app.getPath('userData') });
/** The debugger behind the editor's breakpoints: attaches itself to every run started with Debug. */
const debuggers = new (require('./java-debugger').Debuggers)({ send: (channel, payload) => send(channel, payload) });
const springRuns = new spring.Runs({
  onOutput: (payload) => send('spring:output', payload),
  onState: (payload) => {
    send('spring:state', payload);
    debuggers.onRunState(payload);
  },
  scratch: path.join(app.getPath('userData'), 'spring-boot'),
});
let springConfigs = null;
/** JavaScript and TypeScript applications — Angular, npm scripts, Node — run the same way: theirs to keep, not a tab's. */
const jsRuns = new jsApps.Runs({ environment: () => spring.environment() });
const jsOutputQueue = new Map();
jsRuns.on('output', (payload) => {
  // A dev server prints in bursts: lines go out together, a few times a second, rather than one message each.
  const run = jsRuns.byId.get(payload.id);
  const list = jsOutputQueue.get(payload.id) ?? [];
  list.push(payload.line);
  jsOutputQueue.set(payload.id, list);
  if (list.length === 1) setTimeout(() => {
    const lines = jsOutputQueue.get(payload.id) ?? [];
    jsOutputQueue.delete(payload.id);
    send('js:output', { id: payload.id, dir: run?.app.dir ?? null, lines });
  }, 120);
});
jsRuns.on('state', (payload) => send('js:state', payload));
let jsConfigs = null;
const jsConfigsFile = () => (jsConfigs ??= new jsApps.Configs(path.join(app.getPath('userData'), 'js-apps.json')));
/** What each folder was last found to hold, so a start does not walk the folder again. */
const springProjects = new Map();
const SPRING_PROJECTS_TTL = 60 * 1000;

/** App session ids whose processes this launch started, so quitting can close their rows. */
const liveSessions = new Set();
const usageCache = new Map();
const usageInFlight = new Map();
const USAGE_TTL = 5 * 60 * 1000;

/**
 * The reviewer's dependencies on the app, in one place: the database handle,
 * tokens encrypted by the OS keychain through safeStorage, the accounts,
 * notifications and a folder picker. Nothing else of Electron reaches it.
 */
/**
 * What the Teams panel may ask for. `send` is not here: an extension asks the
 * app to deliver, and the app decides which delivery extension answers.
 */
const TEAMS_VERBS = {
  overview: (service) => ({ ok: true, ...service.overview() }),
  /*
   * Deliver, on behalf of whichever extension is asking. The app names the
   * caller from the panel it came from; nothing in the message can claim to be
   * somebody else.
   */
  deliverFor: (service, args) => service.send(String(args.appId ?? ''), String(args.appName ?? ''), args.message ?? {}),
  saveConnection: (service, args) => ({ ok: true, connection: service.saveConnection(args.connection ?? {}) }),
  saveSettings: (service, args) => ({ ok: true, settings: service.saveSettings(args.settings ?? {}) }),
  test: (service, args) => service.test(String(args.to ?? '')),
  saveChannel: (service, args) => ({ ok: true, channels: service.saveChannel(args.channel ?? {}) }),
  forgetChannel: (service, args) => ({ ok: true, channels: service.forgetChannel(String(args.name ?? '')) }),
  testChannel: (service, args) => service.testChannel(String(args.name ?? '')),
  // Your own words, from the Teams screen: to a room, to a person, or both at once.
  compose: (service, args) => service.compose(args.message ?? {}),
  // Signing in as yourself: a code to type at Microsoft, and the way back out.
  signIn: (service) => service.signIn(),
  signOut: (service) => ({ ok: true, connection: service.signOut() }),
  setAppStance: (service, args) => ({ ok: true, app: service.store.setAppStance(String(args.id ?? ''), String(args.stance ?? 'ASK')) }),
  setAppCap: (service, args) => ({ ok: true, app: service.store.setAppCap(String(args.id ?? ''), args.cap) }),
  matchPerson: (service, args) => ({ ok: true, person: service.store.matchPerson(String(args.handle ?? ''), String(args.address ?? '')) }),
  approve: (service, args) => service.approve(String(args.id ?? '')),
  skip: (service, args) => service.skip(String(args.id ?? '')),
  retry: (service, args) => service.retry(String(args.id ?? '')),
  botState: (service) => ({ ok: true, bot: service.bot ? service.bot.state() : null }),
  renameBotRoom: (service, args) => ({ ok: true, bot: service.renameBotRoom(args.id, args.name) }),
  forgetBotRoom: (service, args) => ({ ok: true, bot: service.forgetBotRoom(args.id) }),
  saveBot: (service, args) => {
    if (!service.bot) throw new Error('The bot needs both Teams and the Code Reviewer running.');
    return { ok: true, bot: service.bot.save(args.bot ?? {}) };
  },
};

/**
 * What the company server is told comes from here: the sessions running in this
 * app, what git says about the folder each is in, and each account's usage.
 */
async function gatherForOrg() {
  const rows = roster();
  const sessions = rows.map((row) => {
    const full = db.getSession(row.id);
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      cwd: row.cwd,
      profileName: row.profileName,
      lastWorkedAt: full?.lastWorkedAt ?? null,
      lastOutputAt: lastOutputBySession.get(row.id) ?? null,
    };
  });
  const repos = new Map();
  for (const cwd of new Set(sessions.map((s) => s.cwd).filter(Boolean))) {
    const root = await git.repoRoot(cwd).catch(() => null);
    if (!root) continue;
    const ask = async (args) => {
      const out = await git.run(root, args).catch(() => null);
      return out?.ok ? out.stdout.trim() : '';
    };
    repos.set(cwd, {
      root,
      remote: await ask(['remote', 'get-url', 'origin']),
      branch: await ask(['rev-parse', '--abbrev-ref', 'HEAD']),
      subject: await ask(['log', '-1', '--format=%s']),
    });
  }
  // Every account with a session open, read no more often than the usage cache allows.
  const accounts = [];
  const used = new Set(rows.map((row) => row.profileId));
  for (const profile of profiles.list().filter((p) => used.has(p.id))) {
    let usage = usageCache.get(profile.id);
    if (!usage || Date.now() - usage.readAt > USAGE_TTL) {
      usage = await readUsage(profile).then((r) => ({ ...r, readAt: Date.now() })).catch(() => null);
      if (usage?.ok) usageCache.set(profile.id, usage);
    }
    const auth = await authStatus(profile).catch(() => null);
    accounts.push({ name: profile.name, email: auth?.email ?? '', plan: auth?.subscriptionType ?? '', usage: usage?.ok ? usage : null });
  }
  return { sessions, repos, accounts };
}

/** The pty a session runs in now, or null. */
function ptyOfSession(sessionId) {
  for (const [ptyId, owner] of sessionByPty) if (owner === sessionId) return ptyId;
  return null;
}

/**
 * Remote: the phone's server, run by this app. Everything it reaches is named
 * here — a session is a pty, typing is writing to it — and it starts listening
 * only once the person has turned it on in its panel.
 */
function createRemoteServer() {
  try {
    return new RemoteServer({
      file: path.join(app.getPath('userData'), 'remote.json'),
      version: app.getVersion(),
      webDir: path.join(__dirname, '..', 'extensions', 'remote', 'web'),
      assets: {
        'xterm.js': require.resolve('@xterm/xterm/lib/xterm.js'),
        'xterm.css': require.resolve('@xterm/xterm/css/xterm.css'),
        'addon-fit.js': require.resolve('@xterm/addon-fit/lib/addon-fit.js'),
      },
      sessions: () => roster().filter((row) => ptyOfSession(row.id)).map((row) => ({ id: row.id, title: row.title, kind: row.kind, cwd: row.cwd })),
      attach: (sessionId) => {
        const ptyId = ptyOfSession(sessionId);
        const size = ptyId ? ptys.size(ptyId) : null;
        if (!size) return null;
        return { ptyId, cols: size.cols, rows: size.rows, kind: size.kind, title: db.getSession(sessionId)?.title ?? '', replay: recentOutput.get(ptyId) };
      },
      write: (ptyId, data) => {
        if (typeof data === 'string' && data.includes('\r')) cwdWatcher?.wake();
        noteTyping(sessionByPty.get(ptyId));
        ptys.write(ptyId, data);
      },
      resize: (ptyId, cols, rows) => sizer.from(remoteServer, ptyId, cols, rows),
      // One row shorter and back: the program is told the size changed, and draws everything again.
      redraw: (ptyId) => {
        const size = ptys.size(ptyId);
        if (!size || size.rows < 3) return;
        ptys.resize(ptyId, size.cols, size.rows - 1);
        // Back to the size it had, unless a phone sized it in the meantime: then that size stands.
        setTimeout(() => {
          const now = ptys.size(ptyId);
          if (now && now.cols === size.cols && now.rows === size.rows - 1) ptys.resize(ptyId, size.cols, size.rows);
        }, 80);
      },
      describe: (sessionId) => describeSession(sessionId),
      notify: (title, body) => {
        if (Notification.isSupported()) new Notification({ title, body }).show();
      },
      changed: () => send('remote:event', { type: 'changed' }),
      // A phone took a session's size or gave it back: the pane says so, with a way to take it back.
      driven: (ptyId, from) => send('remote:event', { type: 'driven', sessionId: sessionByPty.get(ptyId) ?? null, from }),
      log: (line) => console.log(`[remote] ${line}`),
      // Away from home the phone comes in through Tailscale; this reads what it says, and configures nothing.
      tailscale: new Tailscale(),
    });
  } catch (error) {
    console.error('[remote] could not start:', error);
    return null;
  }
}

/**
 * This computer's links to the person's other computers (device-links-service.js):
 * one for the app, made with the relay that carries them.
 */
let deviceLinks = null;
/** This computer, controlled from another one of the person's (remote-host.js); and the others, in windows here (remote-client.js). */
let remoteHost = null;
let remoteClient = null;

/** What the page shows in Computers: the links, and who controls what. */
function computersStatus() {
  return {
    ...deviceLinks.status(),
    // Whether this computer is signed in to a team server and connected to it: links ride that connection.
    connected: Boolean(orgRelay?.connected),
    allowed: deviceLinks.links.allowed !== false,
    name: os.hostname().replace(/\.local$/, ''),
    controlledBy: remoteHost?.list() ?? [],
    windows: remoteClient?.list() ?? [],
  };
}

/** A window of another computer: this app's own page, its calls sent there (preload.js, remote-client.js). */
/**
 * Each other computer's windows in a session of their own: what their pages
 * keep is kept apart, and their media comes from that computer, not this one.
 * Panels are staged here, by the page: their documents came from over there.
 */
const remotePartitions = new Set();
function remotePartition(key) {
  const name = `persist:remote-${createHash('sha256').update(String(key)).digest('hex').slice(0, 24)}`;
  if (!remotePartitions.has(name)) {
    remotePartitions.add(name);
    const ses = session.fromPartition(name);
    ses.protocol.handle('panel', (request) => servePanel(request));
    ses.protocol.handle('media', (request) => remoteClient.media(key, request));
  }
  return name;
}

function makeRemoteWindow({ windowId, label, platform, key }) {
  const win = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 820,
    minHeight: 520,
    show: false,
    title: `${label} — Smart Terminal`,
    backgroundColor: '#11131a',
    ...(process.platform === 'darwin' ? {} : { icon: path.join(__dirname, 'app-icon.png') }),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [
        `--smart-terminal-window=${windowId}`,
        '--smart-terminal-window-kind=main',
        `--smart-terminal-remote=${encodeURIComponent(label)}`,
        `--smart-terminal-remote-platform=${platform || process.platform}`,
      ],
      partition: remotePartition(key),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  if (isDev) win.loadURL(`http://localhost:${Number(process.env.SMART_TERMINAL_DEV_PORT) || 5173}`);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  // Links open in this computer's browser, never as a page inside the window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  return win;
}

function createDeviceLinks() {
  try {
    deviceLinks = new DeviceLinksService({ dir: app.getPath('userData'), log: (line) => console.log(`[links] ${line}`) });
    deviceLinks.attach((m) => orgRelay?.sendLink(m));
    let drawn = null;
    const changed = () => {
      // Many changes come together (a peers list, a link closing): the page hears once per turn.
      if (drawn) return;
      drawn = setImmediate(() => {
        drawn = null;
        send('computers:changed', computersStatus());
      });
    };
    deviceLinks.on('changed', changed);
    remoteHost = new RemoteHost({
      registry: ipcRegistry,
      info: () => ({ label: os.hostname().replace(/\.local$/, ''), platform: process.platform }),
      log: (line) => console.log(`[remote-control] ${line}`),
    });
    let notified = new Set();
    remoteHost.on('changed', () => {
      // Being controlled is never silent: said once each time a computer takes over, and shown in Computers while it lasts.
      for (const one of remoteHost.list()) {
        if (notified.has(one.windowId)) continue;
        if (Notification.isSupported()) new Notification({ title: `${one.label} is controlling this computer`, body: 'Through Smart Terminal. Turn it off in Computers at any time.' }).show();
      }
      notified = new Set(remoteHost.list().map((one) => one.windowId));
      changed();
    });
    deviceLinks.register('control', (link, first) => remoteHost.accept(link, first));
    // Work sent to another computer, sessions moved to it, and how they ended (remote-work.js): over the same links, only between paired computers.
    attachWorkLinks({
      links: deviceLinks.links,
      paired: () => deviceLinks.paired(),
      register: (name, handler) => deviceLinks.register(name, handler),
      open: (peerId, key, name, first) => deviceLinks.open(peerId, key, name, first),
    });
    remoteClient = new RemoteClient({
      service: deviceLinks,
      makeWindow: ({ windowId, label, platform, key }) => makeRemoteWindow({ windowId, label, platform, key }),
      label: () => os.hostname().replace(/\.local$/, ''),
      log: (line) => console.log(`[remote-machine] ${line}`),
    });
    remoteClient.on('changed', changed);
  } catch (error) {
    console.error('[links] could not start:', error);
    deviceLinks = null;
  }
  return deviceLinks;
}

function createOrgRelay() {
  const links = deviceLinks ?? createDeviceLinks();
  return new OrgRelay({
    linkKey: links?.key ?? '',
    onLink: (m) => links?.handle(m),
    sessions: () => roster().filter((row) => ptyOfSession(row.id)).map((row) => ({ id: row.id, title: row.title, kind: row.kind, cwd: row.cwd })),
    attach: (sessionId) => {
      const ptyId = ptyOfSession(sessionId);
      const size = ptyId ? ptys.size(ptyId) : null;
      if (!size) return null;
      return { ptyId, cols: size.cols, rows: size.rows, kind: size.kind, title: db.getSession(sessionId)?.title ?? '', replay: recentOutput.get(ptyId) };
    },
    write: (ptyId, data) => {
      if (typeof data === 'string' && data.includes('\r')) cwdWatcher?.wake();
      noteTyping(sessionByPty.get(ptyId));
      ptys.write(ptyId, data);
    },
    resize: (ptyId, cols, rows) => sizer.from(orgRelay, ptyId, cols, rows),
    // One row shorter and back: the program is told the size changed, and draws everything again.
    redraw: (ptyId) => {
      const size = ptys.size(ptyId);
      if (!size || size.rows < 3) return;
      ptys.resize(ptyId, size.cols, size.rows - 1);
      // Only if nothing else sized it meanwhile, such as a phone taking it at its own width.
      setTimeout(() => {
        const now = ptys.size(ptyId);
        if (now && now.cols === size.cols && now.rows === size.rows - 1) ptys.resize(ptyId, size.cols, size.rows);
      }, 80);
    },
    isPrivate: (cwd) => isPrivate(cwd, orgService?.state.privateFolders ?? []),
    allowed: () => Boolean(orgService?.state.allowWeb),
    onPush: (m) => {
      if (m?.t === 'plan') return reviewService?.planSync?.onPush(m);
      return teamService?.onPush(m);
    },
    onWelcome: () => {
      // Back within reach of the server: whether the plan changed hands meanwhile is asked now.
      void reviewService?.planSync?.pull();
      return teamService?.refreshInbox();
    },
    presence: () => presenceState({
      idleSeconds: powerMonitor.getSystemIdleTime(),
      focused: Boolean(BrowserWindow.getFocusedWindow()),
      locked: screenLocked,
    }),
    notify: (title, body) => {
      if (Notification.isSupported()) new Notification({ title, body }).show();
    },
    changed: () => send('org:changed', orgService?.overview()),
    log: (line) => console.log(`[org] ${line}`),
  });
}

// --- My activity: the meter, minute by minute, on this machine ---------------------
let activityStore = null;
let activityMeter = null;
let activityTimer = null;
/** cwd → { at, repo, branch, subject }: read again at most once a minute, never waited for. */
const gitFactsByCwd = new Map();

function gitFacts(cwd) {
  if (!cwd) return {};
  const held = gitFactsByCwd.get(cwd);
  if (!held || Date.now() - held.at > 60_000) {
    gitFactsByCwd.set(cwd, { ...(held ?? {}), at: Date.now() });
    void (async () => {
      const root = await git.repoRoot(cwd).catch(() => null);
      if (!root) return gitFactsByCwd.set(cwd, { at: Date.now() });
      const ask = async (args) => {
        const out = await git.run(root, args).catch(() => null);
        return out?.ok ? out.stdout.trim() : '';
      };
      gitFactsByCwd.set(cwd, {
        at: Date.now(),
        repo: repoName(await ask(['remote', 'get-url', 'origin'])) || path.basename(root),
        branch: await ask(['rev-parse', '--abbrev-ref', 'HEAD']),
        subject: await ask(['log', '-1', '--format=%s']),
      });
    })();
  }
  return gitFactsByCwd.get(cwd) ?? {};
}

/** Measured only while signed in to a company with its notice accepted. */
function sampleActivity() {
  if (!activityMeter) return;
  const s = orgService?.state;
  const measuring = Boolean(s?.token) && !orgService.noticeNeeded();
  if (!measuring) return activityMeter.sample({ at: Date.now(), paused: true });
  const now = Date.now();
  const sessions = roster().map((row) => {
    // A session in a never-shared folder is counted, never described.
    const hidden = isPrivate(row.cwd, s.privateFolders ?? []);
    const facts = hidden ? {} : gitFacts(row.cwd);
    return {
      id: row.id,
      kind: row.kind,
      title: hidden ? '' : row.title,
      folder: hidden ? '' : path.basename(String(row.cwd ?? '')),
      repo: facts.repo ?? '',
      branch: facts.branch ?? '',
      subject: facts.subject ?? '',
      lastWorkedAt: db.getSession(row.id)?.lastWorkedAt ?? null,
      busy: now - (lastOutputBySession.get(row.id) ?? 0) < 20_000,
    };
  });
  activityMeter.sample({ at: now, idleSeconds: powerMonitor.getSystemIdleTime(), focused: Boolean(BrowserWindow.getFocusedWindow()), locked: screenLocked, sessions });
}

/**
 * Freed pages handed back to the filesystem a few megabytes at a time, once
 * the database is in incremental mode (the first Compact puts it there).
 * Retention deletes rows every day; without this the file never shrank.
 */
let pageTimer = null;
function startFreeingPages() {
  if (pageTimer) return;
  pageTimer = setInterval(() => {
    try { db?.freeSomePages(2048); } catch { /* next time */ }
  }, 10 * 60_000);
  pageTimer.unref?.();
}

function startActivity() {
  try {
    activityStore = new ActivityStore(path.join(app.getPath('userData'), 'activity'));
    activityStore.prune();
    activityMeter = new ActivityMeter({
      ticketPattern: () => orgService?.state.policy?.ticketPattern ?? '',
      emit: (minute) => activityStore.append(minute),
    });
    activityTimer = setInterval(() => {
      try { sampleActivity(); } catch (error) { console.error('[activity] sample:', error); }
    }, 15_000);
    activityTimer.unref?.();
  } catch (error) {
    console.error('[activity] could not start:', error);
  }
}

/** My activity, for the panel: today on this machine, and the week's human time by day. */
function myActivity() {
  if (!activityStore) return { ok: false, error: 'Not measuring on this machine.' };
  const today = localDay(Date.now());
  const week = [];
  for (let i = 6; i >= 0; i--) {
    const d = localDay(Date.now() - i * 86_400_000);
    const sum = summarize(activityStore.day(d));
    week.push({ day: d, human: sum.human, agent: sum.agent });
  }
  return { ok: true, today: { day: today, ...summarize(activityStore.day(today)) }, week };
}

function createOrgService() {
  try {
    orgRelay = createOrgRelay();
    return new OrgService({
      relay: orgRelay,
      file: path.join(app.getPath('userData'), 'organization.json'),
      secrets: {
        encrypt: (text) => {
          if (!safeStorage.isEncryptionAvailable()) throw new Error('This system offers no encrypted storage, so the sign-in cannot be kept safely.');
          return safeStorage.encryptString(text).toString('base64');
        },
        decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
      },
      fetch: (url, init) => net.fetch(url, init),
      openExternal: (url) => shell.openExternal(url),
      gather: gatherForOrg,
      activity: {
        unsent: () => activityStore?.unsent() ?? [],
        markSent: (upTo) => activityStore?.markSent(upTo),
      },
      appVersion: app.getVersion(),
      changed: () => {
        send('org:changed', orgService?.overview());
        offerKeptSetup();
      },
      log: (line) => console.log(`[org] ${line}`),
    });
  } catch (error) {
    console.error('[org] could not start:', error);
    return null;
  }
}

/** What the Remote panel may ask for. */
const REMOTE_VERBS = {
  overview: async (s) => ({ ok: true, ...(await s.overviewFresh()) }),
  status: (s) => ({ ok: true, ...s.status() }),
  setEnabled: (s, args) => (typeof args.enabled === 'boolean' ? s.setEnabled(args.enabled) : { ok: false, error: 'On or off, nothing else.' }),
  setBind: (s, args) => s.setBind(args.bind),
  release: (s, args) => s.release(String(args.ch ?? '')),
  /** A session's size back from the phone that has it, by session: the pane's own button. */
  releaseSession: (s, args) => {
    const ptyId = ptyOfSession(String(args.sessionId ?? ''));
    const viewer = ptyId ? s.status().viewers.find((v) => v.driven && v.sessionId === String(args.sessionId)) : null;
    return viewer ? s.release(viewer.ch) : { ok: false, error: 'No phone has that session\'s size.' };
  },
  setPort: (s, args) => s.setPort(args.port),
  pair: (s) => s.newPairingCode(),
  cancelPairing: (s) => s.cancelPairing(),
  revoke: (s, args) => s.revoke(String(args.id ?? '')),
  disconnect: (s, args) => s.disconnect(args.ch ? String(args.ch) : null),
  // The page in this computer's own browser, to try it: only an address the server itself listed — or Tailscale's download page.
  open: (s, args) => {
    const url = String(args.url ?? '');
    if (url !== 'https://tailscale.com/download' && !s.allAddresses().includes(url)) return { ok: false, error: 'Not one of this computer\'s addresses.' };
    shell.openExternal(url);
    return { ok: true };
  },
};

const ORG_VERBS = {
  overview: (s) => ({ ok: true, ...s.overview() }),
  providers: (s, args) => s.providers({ server: args.server }),
  loginPassword: (s, args) => s.loginWithPassword({ server: args.server, email: String(args.email ?? ''), password: String(args.password ?? '') }),
  loginProvider: (s, args) => s.loginWithProvider({ server: args.server, provider: String(args.provider ?? '') }),
  cancelSignIn: (s) => s.cancelSignIn(),
  stats: (s, args) => s.stats({ days: Number(args.days) }),
  openWeb: (s, args) => s.openWeb(String(args.page ?? 'mine')),
  logout: (s) => s.logout(),
  acceptNotice: (s) => s.acceptNotice(),
  activity: () => myActivity(),
  team: async () => (teamService ? teamService.team() : { ok: false, error: 'Sign in to your company first.' }),
  // The people this person is shown in Organization: everyone, the teams they lead, or their own team.
  myTeam: async (s) => {
    if (!teamService) return { ok: false, error: 'Sign in to your company first.' };
    const [, team] = await Promise.all([s.refreshMe().catch(() => {}), teamService.team()]);
    return { ok: true, user: s.state.user ?? null, ...peopleFor(s.state.user, team.people) };
  },
  chatHistory: (_s, args) => teamService.history(args.with ? String(args.with) : null),
  chat: (_s, args) => teamService.chat(args.to ? String(args.to) : null, String(args.body ?? '')),
  decideAgentMessage: (_s, args) => teamService.decide(String(args.id ?? ''), args.decision === 'approve' ? 'approve' : 'reject'),
  trustPeer: (_s, args) => teamService.setTrust(String(args.user ?? ''), args.trust === true),
  reviewWeek: (_s, args) => weekReview.review({ day: args.day ? String(args.day) : undefined, placed: args.placed ?? {} }),
  resolveWeek: (_s, args) => weekReview.resolve({ day: args.day ? String(args.day) : undefined, placed: args.placed ?? {} }),
  loadWeek: (_s, args) => weekReview.load({ day: args.day ? String(args.day) : undefined, placed: args.placed ?? {}, picks: args.picks ?? {} }),
  allowWeb: (s, args) => s.setAllowWeb(args.allow === true),
  disconnectWeb: (s, args) => {
    orgRelay?.disconnect(args.ch ? String(args.ch) : null);
    return { ok: true, ...s.overview() };
  },
  addPrivateFolder: async (s) => {
    const picked = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() ?? undefined, { title: 'Never share this folder', buttonLabel: 'Never share', properties: ['openDirectory'] });
    if (picked.canceled || !picked.filePaths[0]) return { ok: true, ...s.overview() };
    return s.setPrivateFolders([...(s.overview().privateFolders ?? []), picked.filePaths[0]]);
  },
  removePrivateFolder: (s, args) => s.setPrivateFolders((s.overview().privateFolders ?? []).filter((f) => f !== String(args.folder ?? ''))),
  sendNow: async (s) => {
    await s.sendNow();
    return { ok: true, ...s.overview() };
  },
};

function createTeamsService() {
  const secrets = {
    encrypt: (text) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('This system offers no encrypted storage, so the credentials cannot be kept safely.');
      return safeStorage.encryptString(text).toString('base64');
    },
    decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
  };
  try {
    return new TeamsService({
      db: db.db,
      secrets,
      fetch: (url, init) => net.fetch(url, init),
      notify: (title, body) => {
        if (Notification.isSupported()) new Notification({ title, body }).show();
      },
      emit: (event) => send('teams:event', event),
      // Microsoft's sign-in page, where the code is typed. Only ever the web.
      openExternal: (url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); },
    });
  } catch (error) {
    // Nothing else depends on it; an extension that cannot start says so and stays out of the way.
    console.error('[teams] could not start:', error);
    return null;
  }
}

/** Notifications from Jenkins that are on screen and can still be clicked. */
const jenkinsNotes = new Set();
/** A banner the system never closes would sit here for ever: past this many the oldest let go. */
const JENKINS_NOTES_MAX = 50;
/** The Code Reviewer's notifications that open a pull request when clicked, held the same way. */
const reviewNotes = new Set();

/**
 * The one window a notice is for: the one in front, or the first there is.
 *
 * Said to every window, each would show its own toast, a click would open a
 * Jenkins tab in all of them, and the dock's number would be whichever window
 * wrote last.
 */
function windowForNotice() {
  const all = [...windows.values()].filter((one) => !one.isDestroyed());
  return all.find((one) => one.isFocused()) ?? all[0] ?? null;
}

/**
 * Remote Control. What it needs of the app: the database handle for its own
 * table, the keychain for the passwords of the computers saved, and this
 * computer's clipboard — read here when somebody asks for it to be sent, so a
 * panel never sees it.
 */
function createRcService() {
  const secrets = {
    encrypt: (text) => {
      // A password stored in the clear is worse than a password not stored: refuse, and say why.
      if (!safeStorage.isEncryptionAvailable()) throw new Error('This system offers no encrypted storage, so the password cannot be kept safely. Leave it empty and type it when connecting.');
      return safeStorage.encryptString(text).toString('base64');
    },
    decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
  };
  try {
    /*
     * The connections live in a process of their own, started the first time
     * one is made. Reading and unpacking another computer's screen is
     * megabytes a second of work, and none of it is to be done on the thread
     * every window of the app depends on.
     */
    const engine = new RcEngineHost({
      fork: () => utilityProcess.fork(path.join(__dirname, 'rc-engine-process.js'), [], { serviceName: 'Smart Terminal Remote Control' }),
      onEvent: (event) => rcService?.engineEvent(event),
    });
    return new RcService({
      db: db.db,
      secrets,
      engine,
      // This computer as the one being reached: what it is, and switching its own sharing on where a program may.
      host: new RcHost({ openExternal: (url) => shell.openExternal(url) }),
      // The sign-in to the company's server, which is where a support session across the internet is asked for.
      org: {
        signedIn: () => Boolean(orgService?.state.token),
        server: () => orgService.serverUrl(),
        token: () => orgService.token(),
        call: (method, route, options) => orgService.call(method, route, options),
      },
      /*
       * The pipe between a panel and the engine. One end goes to the engine;
       * the other to the window that asked, labelled with the panel it is for.
       * From then on the two talk without this process in between.
       */
      channel: (from, tag, id) => {
        const contents = from == null ? null : webContents.fromId(from);
        if (!contents || contents.isDestroyed()) return null;
        const { port1, port2 } = new MessageChannelMain();
        contents.postMessage('rc:port', { tag, id }, [port2]);
        return port1;
      },
      emit: (event) => send('rc:event', event),
      readClipboard: () => clipboard.readText(),
      // What was copied on the other computer, for a computer whose clipboard somebody chose to share.
      writeClipboard: (text) => clipboard.writeText(String(text).slice(0, 1024 * 1024)),
      /*
       * The Remote Desktop helper: a program of its own, beside the app rather
       * than inside its archive, because it is started and an archive cannot
       * be. A build without one says so when a Remote Desktop computer is
       * connected to; VNC needs nothing of the kind.
       */
      rdpHelper: () => {
        const places = [
          process.env.SMART_TERMINAL_RDP_HELPER,
          path.join(process.resourcesPath ?? '', 'rdp', 'rc-rdp-helper'),
          path.join(__dirname, '..', 'native', 'rdp-helper', 'out', 'rc-rdp-helper'),
        ];
        return places.find((place) => place && fs.existsSync(place)) ?? null;
      },
    });
  } catch (error) {
    // Nothing else depends on it; an extension that cannot start says so and stays out of the way.
    console.error('[remote-control] could not start:', error);
    return null;
  }
}

/**
 * Port Forward. What it needs of the app: the database handle for its own
 * tables, the browser for a forward that is up, and the system's dialog for a
 * file of forwards to bring in. Credentials are kubeconfig's and never here.
 */
function createPfService() {
  try {
    return new PfService({
      db: db.db,
      emit: (event) => send('pf:event', event),
      // A forward that was up and is not any more, said even with its panel closed.
      notify: (title, body) => {
        if (Notification.isSupported()) new Notification({ title, body }).show();
      },
      openUrl: (url) => openOutside(url),
      pickFile: async () => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = await dialog.showOpenDialog(owner, {
          title: 'Import forwards',
          properties: ['openFile'],
          filters: [{ name: 'Forwards', extensions: ['json'] }, { name: 'All files', extensions: ['*'] }],
        });
        return picked.canceled ? null : picked.filePaths[0] ?? null;
      },
    });
  } catch (error) {
    // Nothing else depends on it; an extension that cannot start says so and stays out of the way.
    console.error('[port-forward] could not start:', error);
    return null;
  }
}

/**
 * Databases. What it needs of the app: the database handle for its own tables,
 * the keychain for passwords, and the two system dialogs — one to choose a
 * SQLite file, one to say where an export goes. The dialog is the person's
 * consent to that path; no panel ever names a file to read or write.
 */
function createRdbService() {
  const secrets = {
    encrypt: (text) => {
      // A password stored in the clear is worse than a password not stored: refuse, and say why.
      if (!safeStorage.isEncryptionAvailable()) throw new Error('This system offers no encrypted storage, so the password cannot be kept safely.');
      return safeStorage.encryptString(text).toString('base64');
    },
    decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
  };
  try {
    return new RdbService({
      // A watched server that has something new wrong with it says so even when no panel is open.
      notify: ({ title, body }) => {
        if (Notification.isSupported()) new Notification({ title: String(title).slice(0, 120), body: String(body).slice(0, 400) }).show();
      },
      db: db.db,
      secrets,
      pickFile: async () => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = await dialog.showOpenDialog(owner, {
          title: 'Open a SQLite database',
          properties: ['openFile'],
          filters: [
            { name: 'SQLite', extensions: ['sqlite', 'sqlite3', 'db', 'db3', 's3db'] },
            { name: 'All files', extensions: ['*'] },
          ],
        });
        return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
      },
      pickSavePath: async ({ suggestedName, extension }) => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const kind = String(extension || 'sql');
        const picked = await dialog.showSaveDialog(owner, {
          title: 'Back up to',
          defaultPath: path.join(app.getPath('documents'), String(suggestedName || `backup.${kind}`)),
          filters: [{ name: kind.toUpperCase(), extensions: [kind] }],
        });
        return picked.canceled || !picked.filePath ? null : picked.filePath;
      },
      pickScript: async () => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = await dialog.showOpenDialog(owner, {
          title: 'Open a script',
          properties: ['openFile'],
          filters: [{ name: 'SQL', extensions: ['sql', 'psql', 'ddl', 'txt'] }, { name: 'All files', extensions: ['*'] }],
        });
        return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
      },
      pickCsv: async () => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = await dialog.showOpenDialog(owner, {
          title: 'Import rows from',
          properties: ['openFile'],
          filters: [{ name: 'Delimited text', extensions: ['csv', 'tsv', 'txt'] }, { name: 'All files', extensions: ['*'] }],
        });
        return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
      },
      // A terminal's password file, for the minute it exists: inside the app's own folder, not the shared temp one.
      scratch: path.join(app.getPath('userData'), 'databases-tmp'),
      pickBackup: async () => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = await dialog.showOpenDialog(owner, {
          title: 'Restore from',
          properties: ['openFile'],
          filters: [{ name: 'Backups', extensions: ['sql', 'dump', 'backup', 'bak'] }, { name: 'All files', extensions: ['*'] }],
        });
        return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
      },
      // The place is asked for first and the query run after, so cancelling the dialog runs nothing.
      saveFile: async ({ suggestedName, extension, build, title }) => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const kind = String(extension || 'csv');
        const picked = await dialog.showSaveDialog(owner, {
          title: String(title || 'Export rows'),
          defaultPath: path.join(app.getPath('downloads'), String(suggestedName || `export.${kind}`)),
          filters: [{ name: kind.toUpperCase(), extensions: [kind] }],
        });
        if (picked.canceled || !picked.filePath) return null;
        await fs.promises.writeFile(picked.filePath, await build(), 'utf8');
        return { name: path.basename(picked.filePath) };
      },
    });
  } catch (error) {
    // Nothing else depends on it; an extension that cannot start says so and stays out of the way.
    console.error('[databases] could not start:', error);
    return null;
  }
}

function createJenkinsService() {
  const secrets = {
    encrypt: (text) => {
      // A token stored in the clear is worse than a token not stored: refuse, and say why.
      if (!safeStorage.isEncryptionAvailable()) throw new Error('This system offers no encrypted storage, so the token cannot be kept safely.');
      return safeStorage.encryptString(text).toString('base64');
    },
    decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
  };
  try {
    /*
     * What finished builds leave behind lives in a file of its own, not in the
     * app's database: a console can be tens of megabytes, and this one can be
     * deleted without touching anything else. Without it the archive is just
     * not kept; Jenkins still works.
     */
    // Null, said plainly: the service then keeps its archive in memory and never in the app's own database.
    let archiveDb = null;
    try {
      const { DatabaseSync } = require('node:sqlite');
      archiveDb = new DatabaseSync(path.join(app.getPath('userData'), 'jenkins-archive.sqlite'));
    } catch (error) {
      console.error('[jenkins] no local archive:', error);
    }
    /*
     * Jenkins gets a session of its own — and a new one whenever what the person
     * trusts changes.
     *
     * A Jenkins behind a company's certificate authority, or a self-signed one,
     * is refused by Chromium. The person can say "trust this certificate for this
     * server": the service remembers a fingerprint per host and this is the one
     * place that hears it. Chromium caches its verdict per session and nothing
     * short of a new session makes it ask again (measured: re-setting the proc,
     * closing connections and clearing every cache all leave the old answer in
     * place), so trusting, forgetting or changing a server's host builds a fresh
     * one. It is not persistent, which also gives Jenkins traffic a cookie jar of
     * its own. `-3` hands every other host back to Chromium's verdict; `0` is only
     * ever returned for a host and fingerprint the person approved.
     */
    let jenkinsSession = null;
    let jenkinsSessions = 0;
    const makeJenkinsSession = () => {
      const previous = jenkinsSession;
      // What was in flight on the old session is let finish; its idle connections are not kept for ever.
      if (previous) setTimeout(() => { try { previous.closeAllConnections?.(); } catch { /* it was closed already */ } }, 60_000).unref?.();
      jenkinsSession = session.fromPartition(`jenkins-${++jenkinsSessions}`);
      jenkinsSession.setCertificateVerifyProc((request, callback) => {
        let trusted = false;
        try {
          trusted = Boolean(jenkinsService?.isTrustedCertificate?.(request.hostname, request.certificate?.fingerprint));
        } catch {
          trusted = false;
        }
        callback(trusted ? 0 : -3);
      });
    };
    makeJenkinsSession();
    return new JenkinsService({
      db: db.db,
      archiveDb,
      secrets,
      certificatesChanged: makeJenkinsSession,
      // A pipeline's room on Teams: told through the Teams service as the app 'jenkins', so its rules, its outbox and its Apps tab apply.
      tell: (message) => (teamsService ? teamsService.send('jenkins', 'Jenkins', message, { chosen: true }) : Promise.resolve({ ok: false, why: 'no-delivery' })),
      // The rooms with a webhook of their own, and the one webhook there always was (what a name nobody set up falls back to).
      rooms: () => {
        if (!teamsService) return [];
        const named = teamsService.channels().filter((one) => one.hasWebhook).map((one) => one.name);
        return teamsService.connection().hasWebhook && !named.includes('Default room') ? ['Default room', ...named] : named;
      },
      // Opening a build in the browser: the service builds the address from the server it knows and checks it; this only opens web addresses.
      openExternal: (url) => {
        if (/^https?:\/\//i.test(String(url))) return shell.openExternal(String(url));
        throw new Error('Only web addresses can be opened.');
      },
      /*
       * A JSON file of servers, chosen by the person in the system's own dialog.
       * The panel cannot reach the disk and never names a path: it asks, and the
       * person picks. Only the text comes back, and only up to a megabyte — this
       * is a few lines of credentials, not a file worth reading whole.
       */
      pickFile: async () => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = await dialog.showOpenDialog(owner, {
          title: 'Import Jenkins servers',
          properties: ['openFile'],
          filters: [{ name: 'JSON', extensions: ['json'] }, { name: 'All files', extensions: ['*'] }],
        });
        if (picked.canceled || !picked.filePaths[0]) return null;
        const file = picked.filePaths[0];
        if (fs.statSync(file).size > 1_000_000) throw new Error('That file is too big to be a list of servers.');
        return { name: path.basename(file), text: fs.readFileSync(file, 'utf8') };
      },
      /*
       * The other way: a JSON file of servers, written where the person says.
       *
       * The place is asked for first and the text built after, so cancelling
       * the dialog never decrypts a token. The file is the person's own, made
       * readable by them alone — it holds API tokens in the clear, which is the
       * whole point of it and the reason nothing but this process ever sees it.
       */
      saveFile: async ({ suggestedName, build }) => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = await dialog.showSaveDialog(owner, {
          title: 'Export Jenkins servers',
          defaultPath: path.join(app.getPath('documents'), String(suggestedName || 'jenkins-servers.json')),
          filters: [{ name: 'JSON', extensions: ['json'] }],
        });
        if (picked.canceled || !picked.filePath) return null;
        const text = await build();
        /*
         * Written beside the target with its mode from the first byte and then
         * moved into place: writing over a file that already existed would put
         * the tokens in it under whatever mode it had, for as long as it took to
         * chmod it.
         */
        const temp = `${picked.filePath}.${process.pid}.tmp`;
        try {
          fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
          fs.renameSync(temp, picked.filePath);
        } catch (error) {
          try { fs.rmSync(temp, { force: true }); } catch { /* it was never there */ }
          throw error;
        }
        return { name: path.basename(picked.filePath) };
      },
      fetch: (url, init) => jenkinsSession.fetch(url, init),
      notify: (title, body, place) => {
        const supported = Notification.isSupported();
        // The app in front is told in the app, and only then: a banner from the system on top of one the person is already looking at is noise.
        const focused = [...windows.values()].some((one) => !one.isDestroyed() && one.isFocused());
        // Said in the log too: a notification the system swallowed (permission, focus mode) leaves no other trace.
        if (!app.isPackaged) console.log(`[jenkins] notify (${supported ? 'supported' : 'NOT supported'}${focused ? ', app in front' : ''}): ${title} | ${body}`);
        // Always inside the app: it needs no permission from anybody, and it is what survives an unsigned build.
        windowForNotice()?.webContents.send('jenkins:notice', { title, body, place: place ?? null, at: Date.now() });
        if (focused) return;
        // Out of sight, the dock says so: that works without any notification permission too.
        if (process.platform === 'darwin') app.dock?.bounce('informational');
        if (!supported) return;
        const note = new Notification({ title, body });
        /*
         * Held until it is clicked or closed: a notification nobody references
         * can be collected before the person gets to it, and then clicking it
         * does nothing at all.
         */
        jenkinsNotes.add(note);
        while (jenkinsNotes.size > JENKINS_NOTES_MAX) jenkinsNotes.delete(jenkinsNotes.values().next().value);
        const done = () => jenkinsNotes.delete(note);
        note.on('close', done);
        note.on('failed', (_event, reason) => {
          done();
          /*
           * The system refused it. On macOS an app that is not signed with a
           * real Apple identity is refused every notification, silently, and
           * this event is the only way to hear about it — so the app says so,
           * once, in words, instead of leaving "my notifications don't arrive"
           * to be a mystery.
           */
          console.log(`[jenkins] the system refused a notification: ${String(reason ?? 'no reason given')}`);
          send('jenkins:notice-blocked', { reason: String(reason ?? '') });
        });
        note.on('click', () => {
          done();
          // Where it was about, when the service said: the build, the job, the server's home.
          const win = windowForNotice();
          if (win) {
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
            if (place) win.webContents.send('jenkins:open', place);
          }
        });
        note.show();
      },
      emit: (event) => {
        // A console is up to 400 KB every second and a half: only the window that
        // follows it is sent it, not every window and every Jenkins frame in them.
        const owner = event?.type === 'log' ? jenkinsLogOwners.get(event.id) : null;
        const win = owner ? [...windows.values()].find((one) => !one.isDestroyed() && one.webContents.id === owner) : null;
        if (owner && !win) jenkinsLogOwners.delete(event.id);
        if (win) win.webContents.send('jenkins:event', event);
        else send('jenkins:event', event);
      },
    });
  } catch (error) {
    // Nothing else depends on it; an extension that cannot start says so and stays out of the way.
    console.error('[jenkins] could not start:', error);
    return null;
  }
}

/** What both API-key products are handed: the keychain, the network, the person, and a way to say something changed. */
function keyProductOptions(channel) {
  return {
    db: db.db,
    secrets: {
      encrypt: (text) => {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('This system offers no encrypted storage, so the API key cannot be kept safely.');
        return safeStorage.encryptString(text).toString('base64');
      },
      decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
    },
    fetch: (url, init) => net.fetch(url, init),
    confirm: (question) => (askPerson ? askPerson(question) : Promise.resolve('unavailable')),
    openExternal: (url) => {
      if (/^https?:\/\//i.test(String(url))) return shell.openExternal(String(url));
      throw new Error('Only web addresses can be opened.');
    },
    language: () => (String(app.getLocale() || '').toLowerCase().startsWith('es') ? 'es' : 'en'),
    emit: (event) => send(`${channel}:event`, event),
    log: (line) => console.log(line),
  };
}

function createKubrikService() {
  try {
    return new KubrikService(keyProductOptions('kubrik'));
  } catch (error) {
    console.error('[kubrik] could not start:', error);
    return null;
  }
}

function createTimelogbookService() {
  try {
    return new TimelogbookService(keyProductOptions('timelogbook'));
  } catch (error) {
    console.error('[timelogbook] could not start:', error);
    return null;
  }
}

function createReviewService() {
  const secrets = {
    encrypt: (text) => {
      // A token stored in the clear is worse than a token not stored: refuse, and say why.
      if (!safeStorage.isEncryptionAvailable()) throw new Error('This system offers no encrypted storage, so the token cannot be kept safely.');
      return safeStorage.encryptString(text).toString('base64');
    },
    decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
  };
  try {
    return new ReviewService({
      db: db.db,
      secrets,
      fetch: (url, init) => net.fetch(url, init),
      // The company's server, for the plan kept there. Read when used: signing in and out happens long after this is made.
      org: {
        signedIn: () => Boolean(orgService?.overview().signedIn),
        name: () => setupServerName(),
        api: (method, route, body) => orgService.api(method, route, body),
      },
      /*
       * Where a forge redirects a request, not followed: net.fetch forwards the
       * token to any host it is redirected to, and throws on 'manual' without
       * saying where. A build log is then fetched from there without the token.
       */
      redirectOf: (url, headers) => new Promise((resolve) => {
        let request;
        try {
          request = net.request({ url, method: 'GET', redirect: 'manual', useSessionCookies: false });
          for (const [name, value] of Object.entries(headers ?? {})) request.setHeader(name, String(value));
        } catch {
          resolve(null);
          return;
        }
        const done = (value) => {
          clearTimeout(timer);
          try { request.abort(); } catch { /* already over */ }
          resolve(value);
        };
        const timer = setTimeout(() => done(null), 30000);
        request.on('redirect', (_status, _method, location) => done(String(location ?? '') || null));
        request.on('response', () => done(null));
        request.on('error', () => done(null));
        request.end();
      }),
      profiles,
      resolvePath: (profileShell) => resolvedPath(profileShell || process.env.SHELL || '/bin/zsh'),
      notify: (title, body, place) => {
        if (!Notification.isSupported()) return;
        const note = new Notification({ title, body });
        if (place) {
          // Held until clicked or closed: one nobody references can be collected, and its click does nothing.
          reviewNotes.add(note);
          while (reviewNotes.size > JENKINS_NOTES_MAX) reviewNotes.delete(reviewNotes.values().next().value);
          note.on('close', () => reviewNotes.delete(note));
          // The pull request it is about, opened where the next step is.
          note.on('click', () => {
            reviewNotes.delete(note);
            const win = windowForNotice();
            if (!win) return;
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
            win.webContents.send('review:open', place);
          });
        }
        note.show();
      },
      emit: (event) => {
        // A session that resolves a stuck pull request is opened by a window: with every window closed (the app still running), one is opened for it.
        if (event?.type === 'plan-resolve' && !isQuitting && ![...windows.values()].some((win) => !win.isDestroyed())) createWindow();
        send('review:event', event);
      },
      dataDir: app.getPath('userData'),
      pickFolder: async () => {
        const owner = BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = await dialog.showOpenDialog(owner, { properties: ['openDirectory'] });
        return picked.canceled ? null : picked.filePaths[0] ?? null;
      },
      openExternal: (url) => openOutside(url),
      DatabaseSync,
      /*
       * The Jenkins extension, for a pull request whose build runs there: the
       * failing console read and the build re-run with the servers and tokens
       * already set up in it. Only those two verbs — the reviewer is not handed
       * the rest of Jenkins.
       */
      jenkins: {
        servers: () => jenkinsService?.store.servers() ?? [],
        call: (name, args) => {
          if (!jenkinsService) return Promise.resolve({ ok: false, error: 'Jenkins is not running.' });
          if (name !== 'brief' && name !== 'rebuild') return Promise.resolve({ ok: false, error: `Not a verb the reviewer uses: ${String(name).slice(0, 40)}` });
          return jenkinsService.call(name, args);
        },
      },
      // Known once messaging has opened its socket; a fix started before that runs without the bus.
      busServer: () => reviewBusServer,
      /*
       * How a reminder leaves the pull request, when anything can carry it.
       *
       * The reviewer is handed a way to deliver, not a Teams client: it names a
       * person the way Bitbucket does and says a sentence. With nothing
       * installed that can deliver, this answers `no-delivery` and the reviewer
       * says so in its own screen rather than believing it sent something.
       */
      deliver: async (message) => {
        if (!teamsService) return { ok: false, why: 'no-delivery' };
        /*
         * Answered for the destination this message actually has.
         *
         * `ready` on its own means "one of the two ways works", which is not a
         * question anything asks: a reminder to a person cannot ride a webhook,
         * and an announcement to a room does not need an app registration.
         * Asked the old way, a room-only setup accepted a reminder for somebody
         * and then failed on the wire, which reads to the sender as the message
         * having been lost rather than never having been possible.
         */
        const connection = teamsService.connection();
        const wants = message?.to?.channel ? connection.channel : connection.person;
        if (!wants?.ready) return { ok: false, why: 'no-delivery' };
        return teamsService.send('code-review', 'Code Reviewer', message);
      },
      /*
       * What can actually be reached, told apart.
       *
       * `ready` on its own meant "one of the two ways works", and the reviewer
       * uses it to decide whether to offer a button that sends somebody a
       * direct message — so a webhook and no app registration drew a green
       * button that answered "the app registration is not filled in". A room and
       * a person are reached differently and each has to be asked about
       * separately.
       */
      /*
       * Who somebody is in Teams, said from the reviewer at the moment a message
       * to them could not go — instead of a bare "no-address" and a trip to the
       * Teams panel's People page. The same record that page edits.
       */
      matchPerson: (handle, address) => {
        if (!teamsService) return { ok: false, why: 'no-delivery' };
        const person = teamsService.store.matchPerson(handle, address);
        return { ok: true, person: { handle: person?.handle, address: person?.address } };
      },
      personAddress: (handle, hint) => teamsService?.addressOf(handle, hint) ?? null,
      /*
       * A Timelogbook task by its key, read with the person's own Timelogbook
       * key, for the pull request that names it. Read only: `tasks_get_task`
       * changes nothing, so nothing is asked.
       */
      taskInfo: async (key) => {
        const conn = timelogbookService?.connection();
        if (!conn || conn.keyError) return { ok: false, why: 'no-timelogbook' };
        // A personal task (T-42) is in My work; a project's (KS-830) in Tasks.
        const tool = /^T-\d+$/i.test(key) ? 'me_get_task' : 'tasks_get_task';
        let result;
        try {
          result = await timelogbookService.run(tool, { key }, 'The Code Reviewer');
        } catch (error) {
          // Unreachable, every app's list fails and the tool "cannot be used": the reason is what reaching it said.
          return { ok: false, why: 'failed', detail: String(timelogbookService.found?.error || error?.message || error).slice(0, 300) };
        }
        // Only "no such task" is an answer; a server that was slow, down or refused is a failure, asked again soon.
        if (result.isError || !result.data) {
          const code = String(result.data?.code ?? '');
          return { ok: false, why: code === 'NOT_FOUND' || (!code && !result.isError) ? 'not-found' : 'failed', detail: String(result.data?.message ?? result.text ?? '').slice(0, 300) };
        }
        const site = timelogbookService.site(conn.base);
        return { ok: true, task: result.data, site };
      },
      deliveryState: () => {
        const connection = teamsService?.connection();
        return {
          id: 'teams',
          name: 'Teams',
          installed: Boolean(teamsService),
          ready: Boolean(connection?.ready),
          channel: Boolean(connection?.channel?.ready),
          person: Boolean(connection?.person?.ready),
          // The rooms it knows by name, so a repository can be pointed at one. Names only.
          channels: connection?.channels ?? [],
          defaultChannel: Boolean(connection?.hasWebhook),
          // Who signed in, which is also how the reviewer knows which pull requests are yours.
          signedInName: connection?.signedInAs?.name ?? '',
        };
      },
    });
  } catch (error) {
    // The rest of the app does not depend on the reviewer; a reviewer that cannot start says so and stays out of the way.
    console.error('[code-review] could not start:', error);
    return null;
  }
}

/** Broadcast to every window; session events can concern any of them. */
/** Which window follows which Jenkins console, by stream id: its log events go there only. */
const jenkinsLogOwners = new Map();

function send(channel, payload) {
  for (const win of windows.values()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
  remoteHost?.broadcast(channel, payload);
}

/**
 * Which window asked for which tree watch, and how many times.
 *
 * A watch is released by the renderer that took it — and a window closing
 * destroys its renderer without releasing anything. So every recursive watch a
 * closed window held stayed open for the life of the app, still waking a
 * refresh and still broadcasting changes for folders no window was showing.
 */
const treesByWindow = new Map();

function watchTree(windowId, root) {
  if (!windowId || !root) return;
  const held = treesByWindow.get(windowId) ?? new Map();
  treesByWindow.set(windowId, held);
  held.set(root, (held.get(root) ?? 0) + 1);
  repos.watch(root);
}

function releaseTree(windowId, root) {
  const held = treesByWindow.get(windowId);
  const count = held?.get(root) ?? 0;
  if (!count) return;
  if (count === 1) held.delete(root);
  else held.set(root, count - 1);
  repos.release(root);
}

/** A window has gone: let go of every watch it was holding, as many times as it held it. */
function releaseTreesOf(windowId) {
  const held = treesByWindow.get(windowId);
  if (!held) return;
  for (const [root, count] of held) for (let i = 0; i < count; i += 1) repos.release(root);
  treesByWindow.delete(windowId);
}

/**
 * Everything this launch remembered about one pty, dropped together.
 *
 * In one place because it is the thing most easily got wrong: each map here was
 * added for its own reason, and a pty forgotten by some of them and not the
 * others is worse than one forgotten by none — the app then answers questions
 * about a process that is not there.
 */
function forgetPty(ptyId) {
  // A secret ends with the process it was given to: nothing running can use it afterwards.
  const owner = sessionByPty.get(ptyId);
  sessionByPty.delete(ptyId);
  /*
   * Unless the session already has another: a restart kills the old process
   * and starts the new one back to back, and the old one's exit arrives
   * after the new one was given its secret. Forgetting it then left the
   * session unable to prove who it is to any of the app's own tools.
   */
  if (owner && ![...sessionByPty.values()].includes(owner)) {
    sessionSecrets.forget(owner);
    // Its tools' server and the config that pointed at it go with it.
    mcpHttp?.forget(owner);
    try {
      fs.rmSync(sessionMcpConfig(owner), { force: true });
    } catch {
      /* already gone */
    }
  }
  windowByPty.delete(ptyId);
  foregroundByPty.delete(ptyId);
}

/**
 * To the one window that shows this pty, when that is known.
 *
 * A pty nobody is on record as owning — the map is only written by `pty:spawn`,
 * and a window can be gone by the time its last bytes arrive — falls back to
 * everyone, which is what always happened and loses nothing but time.
 */
function sendToPtyOwner(channel, payload) {
  // A terminal on its way to another window: what it prints meanwhile waits for the window taking it.
  const held = heldPtyOutput.get(payload.id);
  if (held) {
    held.push({ channel, payload });
    return;
  }
  const owner = windowByPty.get(payload.id);
  /*
   * A session of a window on another computer goes there, or nowhere while it
   * is not connected: its recent output is kept, and is what it sees when it
   * comes back. Never to this computer's own windows, which have no use for it.
   */
  if (isRemoteWindow(owner)) {
    remoteHost?.deliver(owner, channel, payload);
    return;
  }
  const win = windows.get(owner);
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  else send(channel, payload);
}

/** The words for a file system refusal, when Node's are a code. */
function friendlyFileError(error) {
  switch (error?.code) {
    case 'ENOENT':
      return 'That is not there any more.';
    case 'EEXIST':
      return 'There is already something with that name there.';
    case 'EACCES':
    case 'EPERM':
      return 'macOS did not allow that. Check the folder’s permissions.';
    case 'ENOTEMPTY':
      return 'That folder is not empty.';
    case 'EBUSY':
      return 'Something is using it right now.';
    default:
      return String(error?.message ?? error);
  }
}

/**
 * A finished task leaves its worktree behind, and the Code Reviewer its workshop. This finds them and asks before
 * taking them away (see worktree-offer.js for the questions).
 */
function offerWorktreeCleanup(options) {
  worktreeOffer ??= createOffer({
    cleanup: (worktreeCleanup ??= new WorktreeCleanup({
      folders: () => [
        // Where each live session is standing right now, as the cwd watcher last saw it.
        ...ptys.list().map((one) => cwdWatcher?.known?.get(one.id)?.cwd),
        ...(reviewService?.store?.repos?.() ?? []).map((repo) => repo.localPath),
      ].filter(Boolean),
      workshops: async () => reviewService?.finishedWorkshops?.() ?? [],
    })),
    sessionsKnown: () => ptys.list().every((one) => cwdWatcher?.known?.get(one.id)?.cwd),
    ask: async ({ message, detail, buttons }) => {
      const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? undefined;
      const answer = await dialog.showMessageBox(owner, { type: 'question', buttons, defaultId: buttons.length - 1, cancelId: buttons.length - 1, message, detail });
      return answer.response;
    },
    tell: ({ type, message, detail }) => dialog.showMessageBox(BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? undefined, { type, message, detail }),
  });
  return worktreeOffer.offer(options);
}

/** Menu commands act on the window in front. */
/** Holds the sessions to the cores and the memory the settings give them. */
let resourceGovernor = null;

/** Each window's groups and their sessions, as its page last said them: what the Groups menu lists. */
const groupsByWindow = new Map();
let menuTimer = null;
let menuDrawn = '';

function drawMenu() {
  const front = BrowserWindow.getFocusedWindow() ?? [...windows.values()][0];
  let groups = [];
  for (const [id, win] of windows) if (win === front) groups = groupsByWindow.get(id) ?? [];
  // Not rebuilt for nothing: setting the menu closes one that is open.
  const said = JSON.stringify(groups);
  if (menuDrawn && said === menuDrawn) return;
  menuDrawn = said;
  buildMenu(sendToFocused, () => createWindow(), () => {
    const found = db.lastClosedWindow([...windows.keys()]);
    if (found) createWindow(found.id, found.bounds);
  }, () => offerWorktreeCleanup(), groups, appOps);
}

/*
 * What the app menu does to the app and its windows. Every close goes through
 * the window's own close, so each still asks about unsaved files and running
 * sessions; restart is a quit, with the same questions, that opens again.
 */
const appOps = {
  restart() {
    relaunchRequested = true;
    app.quit();
  },
  reloadWindow() {
    const win = BrowserWindow.getFocusedWindow();
    if (win && !win.isDestroyed()) win.webContents.reload();
  },
  closeWindow() {
    BrowserWindow.getFocusedWindow()?.close();
  },
  closeOtherWindows() {
    const front = BrowserWindow.getFocusedWindow();
    for (const win of BrowserWindow.getAllWindows()) if (win !== front && !win.isDestroyed()) win.close();
  },
  closeAllWindows() {
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.close();
  },
};

function drawMenuSoon() {
  clearTimeout(menuTimer);
  menuTimer = setTimeout(drawMenu, 150);
}

function sendToFocused(channel, payload) {
  const win = BrowserWindow.getFocusedWindow() ?? [...windows.values()][0];
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** Keep a hand-over for a window, and start holding what its terminals print until it is taken. */
function holdHandoff(windowId, handoff) {
  for (const session of handoff.sessions ?? []) if (session?.ptyId && !heldPtyOutput.has(session.ptyId)) heldPtyOutput.set(session.ptyId, []);
  handoffs.set(windowId, handoff);
  // A window that never comes up to take it must not hold the terminals for ever.
  setTimeout(() => {
    if (handoffs.get(windowId) !== handoff) return;
    handoffs.delete(windowId);
    for (const session of handoff.sessions ?? []) {
      if (!session?.ptyId) continue;
      const held = heldPtyOutput.get(session.ptyId) ?? [];
      heldPtyOutput.delete(session.ptyId);
      for (const one of held) sendToPtyOwner(one.channel, one.payload);
    }
  }, 60_000).unref?.();
}

/** The workbench window last in front: where a project moved back from an IDE window goes. */
let lastWorkbenchId = null;
function lastWorkbenchWindow() {
  const alive = (id) => id && windows.has(id) && !windows.get(id).isDestroyed() && windowKinds.get(id) === 'main';
  if (alive(lastWorkbenchId)) return lastWorkbenchId;
  return [...windows.keys()].find(alive) ?? null;
}
/** IDE windows whose project went back: their record is deleted, and closing must not write it again. */
const forgottenWindows = new Set();

/** A setup file that was read and is waiting for its passphrase or its go-ahead, by the page that chose it. */
const setupPending = new Map();

/** What went wrong with a setup file, in a sentence. Never a stack, and never a path the person did not choose. */
function setupWords(error) {
  if (error instanceof setupBundle.SetupError) return error.message;
  return String(error?.message ?? 'That did not work.').split('\n')[0].slice(0, 300);
}

/**
 * git, for reading where a folder was cloned from and for cloning it again.
 *
 * Arguments as an array, never a shell line. It may not stop to ask: no
 * terminal is attached to answer a password prompt, and a clone that waits for
 * one waits for ever. A host this computer has never met is accepted the first
 * time — a new machine has met nobody — and one whose key has *changed* is
 * still refused.
 */
function setupGit(cwd, args, { timeout = 30000 } = {}) {
  const { execFile } = require('node:child_process');
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'color.ui=false', ...args],
      {
        cwd,
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
        },
      },
      (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || String(error?.message ?? '') }),
    );
  });
}

/*
 * Work on another of the person's computers (remote-work.js): sent there, or a
 * session handed over, and how it went said back.
 *
 * What it needs of the app is gathered here. The links to the paired computers
 * are the one part that is somebody else's: `workDevices` is what answers for
 * them, and until the links are there it answers that no computer is paired —
 * so everything below is in place and nothing can be sent or taken.
 */
let remoteWork = null;
let workDevices = {
  list: () => [],
  connect: async () => { throw new Error('No other computer of yours is paired with this one.'); },
};
/**
 * The links to the paired computers are up: work goes over them from now on.
 * Called once by whatever makes the DeviceLinks, with the computers this one
 * was paired with (`paired()` → `[{ key, label }]`, as stored when they paired)
 * and, when it has them, its `register(app, handler)` and its
 * `open(peerId, key, app, first)`.
 * Links are shared with whatever else rides them; what is not under this
 * app's name on one is left alone.
 */
function attachWorkLinks({ links, paired, register = null, open = null }) {
  workDevices = workDevicesOver({ links, paired, open });
  // Where links are handed out by what their first message is for, this app's are asked for by name, and that first message comes with the link.
  if (register) register('work', (link, first) => remoteWork?.onLink(link, first));
  else links.on('link', (link) => remoteWork?.onLink(link));
  // A computer came back: what it was not told while it was away is said now.
  links.on('peers', () => void remoteWork?.flush());
}

/** Sessions the other computer asked this one to open, waiting for a window to open them: id → what to open, and who is waiting to hear. */
const remoteOpens = new Map();
const REMOTE_OPEN_MS = 2 * 60 * 1000;

/** git for that work: arguments as an array, an environment of its own when asked (a second index), and never a prompt nobody can answer. */
function workGit(cwd, args, { env = {}, timeout = 60000, buffer = false } = {}) {
  const { execFile } = require('node:child_process');
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'color.ui=false', ...args],
      {
        cwd,
        timeout,
        maxBuffer: 96 * 1024 * 1024,
        windowsHide: true,
        encoding: buffer ? 'buffer' : 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new', ...env },
      },
      (error, stdout, stderr) => resolve({ ok: !error, stdout: stdout ?? '', stderr: String(stderr ?? '') || String(error?.message ?? '') }),
    );
  });
}

/**
 * The clone of a repository on this computer, by where it is cloned from: the
 * Code Reviewer's repositories and the folders worked in lately. Asked of git
 * once and kept a few minutes — a request arrives rarely, and the folders do
 * not change under it.
 */
const clonesByRemote = { at: 0, map: new Map() };
async function cloneOfRemote(key) {
  if (Date.now() - clonesByRemote.at > 5 * 60 * 1000) {
    const folders = [...new Set([...(reviewService?.store?.repos?.() ?? []).map((repo) => repo.localPath), ...db.recentFolders(200)])].filter(Boolean);
    const map = new Map();
    await Promise.all(folders.map(async (folder) => {
      const root = (await workGit(folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'])).stdout.split('\n').map((line) => line.trim());
      // A linked worktree is a view of a clone, not the clone: the work is cut from the clone itself.
      if (!root[0] || path.resolve(folder, root[2] ?? '') !== path.resolve(root[1] ?? '')) return;
      const remote = (await workGit(root[0], ['config', '--get', 'remote.origin.url'])).stdout.trim();
      const found = remoteKey(remote);
      if (found && !map.has(found)) map.set(found, root[0]);
    }));
    clonesByRemote.map = map;
    clonesByRemote.at = Date.now();
  }
  return clonesByRemote.map.get(key) ?? null;
}

/** Stop a session for good: its process, its row, and every window told. */
function stopSession(sessionId) {
  let stopped = false;
  for (const [ptyId, owner] of sessionByPty) {
    if (owner !== sessionId) continue;
    ptys.kill(ptyId);
    forgetPty(ptyId);
    stopped = true;
  }
  liveSessions.delete(sessionId);
  db.endSession(sessionId, null);
  send('session:stopped', { sessionId });
  announceRoster();
  remoteWork?.sessionEnded(sessionId);
  return stopped;
}

function createRemoteWork() {
  const workRoot = path.join(app.getPath('userData'), 'remote-work');
  const store = new JsonStore('remote-work.json', { jobs: [], accepts: true });
  // The account a session that arrives is opened as, and under which its conversation is filed: the first one, as a new tab would be.
  const account = () => profiles.list()[0] ?? null;
  const files = new RemoteWorkFiles({
    git: workGit,
    home: os.homedir(),
    workRoot,
    findRepo: cloneOfRemote,
    transcriptOf: async (sessionId) => {
      const row = db.getSession(sessionId);
      if (!row?.claudeSessionId) return null;
      const found = locateTranscript(profiles.get(row.profileId)?.configDir ?? null, row.claudeSessionId, [row.lastCwd, row.startCwd]);
      return found ? { file: found.file, claudeSessionId: row.claudeSessionId, cwd: found.cwd ?? row.lastCwd ?? row.startCwd } : null;
    },
    transcriptFile: ({ cwd, claudeSessionId }) => transcriptPath({ configDir: account()?.configDir ?? null, cwd, claudeSessionId }),
    // The worktrees the app makes for that work, and nothing else: Claude starts in one with nobody there to say it is trusted.
    trust: (dir) => trustFolder(dir, { root: workRoot, profiles: profiles.list() }),
  });
  return new RemoteWork({
    store,
    files,
    devices: {
      list: () => workDevices.list(),
      connect: (key, first) => workDevices.connect(key, first),
      label: () => orgService?.deviceName() ?? os.hostname(),
    },
    accepts: () => store.get().accepts !== false,
    sessions: {
      isFree: (sessionId) => sessionIsFree(sessionId),
      folderOf: (sessionId) => cwdWatcher?.known?.get(ptyOfSession(sessionId))?.cwd ?? db.getSession(sessionId)?.lastCwd ?? db.getSession(sessionId)?.startCwd ?? null,
      titleOf: (sessionId) => db.getSession(sessionId)?.title ?? null,
      /*
       * The main process cannot open a session: it says there is one to open,
       * and the first window to claim it does (src/lib/remoteWork.ts). With no
       * window at all, one is made — the computer may be sitting there alone.
       */
      open: ({ id, folder, title, resume }) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          remoteOpens.delete(id);
          reject(new Error('No window on that computer opened the session.'));
        }, REMOTE_OPEN_MS);
        remoteOpens.set(id, { folder, title, resume, profileId: account()?.id ?? null, claimed: false, resolve, reject, timer });
        if (![...windows.values()].some((win) => !win.isDestroyed())) createWindow();
        send('remote-work:event', { type: 'open', id });
      }),
      tell: async (sessionId, text) => {
        if (!messages) throw new Error('Session messaging is not running.');
        const queued = messages.handOver(sessionId, text);
        if (queued?.ok === false) throw new Error(queued.error || 'It could not be given to the session.');
      },
      close: (sessionId) => stopSession(sessionId),
      note: (sessionId, text) => messages?.handOver(sessionId, text),
    },
    notify: (title, body) => {
      send('remote-work:event', { type: 'notice', title, body });
      if (Notification.isSupported()) new Notification({ title, body }).show();
    },
    emit: (event) => send('remote-work:event', event),
    log: (line) => console.log(`[remote-work] ${line}`),
  });
}

/** Sessions that asked to be handed over: it happens when their turn ends, since a conversation is not moved in the middle of one. */
const pendingHandOvers = new Map();

/** Told to a session of this computer about work on another: queued, and typed when it is at its prompt. */
function noteAboutWork(sessionId, text) {
  try {
    messages?.handOver(sessionId, text);
  } catch {
    /* the session is gone: there is nobody to tell */
  }
}

/**
 * A session's own tools (group-mcp.js), for a session that proved who it is.
 *
 * Nothing here waits for the other computer: a session's tool call has
 * seconds, and taking work means making a folder and opening a session there.
 * So the tool is answered at once and what came of it is told to the session
 * when it is known.
 */
async function workForSession(request) {
  if (!remoteWork) return { ok: false, error: 'Work on other computers is not running.' };
  const me = request.session ?? {};
  try {
    if (request.action === 'computers') {
      const all = remoteWork.computers();
      if (!all.length) return { ok: true, detail: 'No other computer of the user is paired with this one. Pairing is done by the user, in the app, on both computers.' };
      return { ok: true, detail: all.map((one) => `${one.label} — ${one.online ? 'connected' : 'not connected right now'}`).join('\n') };
    }
    if (request.action === 'list') {
      const jobs = remoteWork.list().slice(0, 30);
      if (!jobs.length) return { ok: true, detail: 'No work has been sent to another computer, or taken from one.' };
      return { ok: true, detail: jobs.map((job) => `${job.id} · ${job.direction === 'out' ? `sent to ${job.to.label}` : `from ${job.from.label}`} · ${job.title} · ${job.state}${job.summary ? `: ${job.summary}` : ''}`).join('\n') };
    }
    if (request.action === 'send') {
      const computer = remoteWork.computer(request.computer);
      const folder = await remoteWork.sessions.folderOf(me.id);
      void remoteWork.send({ to: computer.key, prompt: request.work, title: request.title, folder, askedBy: me.id }).then(
        (job) => noteAboutWork(me.id, job.state === 'working'
          ? `[Smart Terminal · from your computer ${computer.label}] It took "${job.title}" and is working on it (id ${job.id}). You will be told when it finishes or needs the user.`
          : `[Smart Terminal · from your computer ${computer.label}] It did not take "${job.title}": ${job.summary}`),
        (error) => noteAboutWork(me.id, `[Smart Terminal] The work was not sent to ${computer.label}: ${String(error?.message ?? error).slice(0, 300)}`),
      );
      return { ok: true, detail: `Being sent to ${computer.label}. Do not wait for it: you are told here when that computer takes it, and again when it finishes or needs the user.` };
    }
    if (request.action === 'handOver') {
      const computer = remoteWork.computer(request.computer);
      pendingHandOvers.set(me.id, { to: computer.key, label: computer.label, note: String(request.note ?? '') });
      return { ok: true, detail: `This session is handed over to ${computer.label} as soon as you stop: say so and end your turn now. If it cannot go — commits not pushed, or that computer does not take it — you are told here and the session stays.` };
    }
    if (request.action === 'say') {
      const said = remoteWork.say({ id: String(request.id ?? ''), text: request.message });
      const waited = await Promise.race([said.then(() => 'told'), new Promise((resolve) => setTimeout(() => resolve('late'), 8000))]);
      if (waited === 'late') {
        said.then(() => noteAboutWork(me.id, '[Smart Terminal] What you said was given to the session on the other computer.'), (error) => noteAboutWork(me.id, `[Smart Terminal] It could not be told: ${String(error?.message ?? error).slice(0, 300)}`));
        return { ok: true, detail: 'Still on its way: you are told here whether it arrived.' };
      }
      return { ok: true, detail: 'Given to the session there, as the user\'s words. It goes on from where it stopped.' };
    }
    return { ok: false, error: 'No such action.' };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).split('\n')[0].slice(0, 300) };
  }
}

/** The turn of a session that asked to be handed over ended: now it goes. A few tries, since "at its prompt" is a few seconds after the last output. */
function handOverWhenStopped(sessionId, tries = 0) {
  const asked = pendingHandOvers.get(sessionId);
  if (!asked || !remoteWork) return;
  setTimeout(async () => {
    if (!sessionIsFree(sessionId) && tries < 6) return handOverWhenStopped(sessionId, tries + 1);
    pendingHandOvers.delete(sessionId);
    const say = (title, body) => {
      send('remote-work:event', { type: 'notice', title, body });
      if (Notification.isSupported()) new Notification({ title, body }).show();
    };
    try {
      const job = await remoteWork.handOver({ to: asked.to, sessionId, note: asked.note });
      if (job.state === 'working') return say(`Handed over to ${asked.label}`, `${job.title} goes on there. It is closed here; its conversation stays in History.`);
      noteAboutWork(sessionId, `[Smart Terminal] This session was not handed over to ${asked.label}: ${job.summary}`);
      say(`Not handed over to ${asked.label}`, job.summary);
    } catch (error) {
      const why = String(error?.message ?? error).split('\n')[0].slice(0, 300);
      noteAboutWork(sessionId, `[Smart Terminal] This session was not handed over to ${asked.label}: ${why}`);
      say(`Not handed over to ${asked.label}`, why);
    }
  }, 3000).unref?.();
}

/** What a window, or a session through its tools, may ask of it. */
const REMOTE_WORK_VERBS = {
  computers: (work) => ({ ok: true, computers: work.computers(), accepts: work.accepts() }),
  list: (work) => ({ ok: true, jobs: work.list() }),
  send: async (work, args) => {
    const sessionId = args.sessionId ? String(args.sessionId) : null;
    const folder = args.folder ? String(args.folder) : sessionId ? await work.sessions.folderOf(sessionId) : null;
    return { ok: true, job: await work.send({ to: args.to, prompt: args.prompt, title: args.title, folder, askedBy: args.tellMe === false ? null : sessionId }) };
  },
  handOver: async (work, args) => ({ ok: true, job: await work.handOver({ to: args.to, sessionId: String(args.sessionId ?? ''), note: args.note }) }),
  say: async (work, args) => ({ ok: true, job: await work.say({ id: String(args.id ?? ''), text: args.text }) }),
  setAccepts: (work, args) => {
    work.store.set({ ...work.store.get(), accepts: args.accepts !== false });
    return { ok: true, accepts: work.accepts() };
  },
  /*
   * A window opening a session that was asked for from another computer. The
   * first to ask takes it and is told what to open; it then says which session
   * it opened, which is what the other computer is waiting to hear.
   */
  claim: (_work, args) => {
    const pending = remoteOpens.get(String(args.id ?? ''));
    if (!pending) return { ok: true, take: false };
    if (!args.sessionId) {
      if (pending.claimed) return { ok: true, take: false };
      pending.claimed = true;
      return { ok: true, take: true, cwd: pending.folder, title: pending.title, resume: pending.resume ?? null, profileId: pending.profileId };
    }
    clearTimeout(pending.timer);
    remoteOpens.delete(String(args.id));
    pending.resolve(String(args.sessionId));
    return { ok: true, take: true };
  },
};

/** Gather what was ticked and seal it. The one place a setup is made, whether it goes to a disk or to the server. */
async function sealSetup({ passphrase, sections, files, settings }) {
  const gathered = await setupTransfer.collect(
    {
      sections: Array.isArray(sections) ? sections.map(String) : setupTransfer.SECTIONS,
      files: Array.isArray(files) ? files.map(String) : [],
      settings: settings && typeof settings === 'object' ? settings : null,
    },
    setupDeps(),
  );
  const text = await setupBundle.seal(gathered.payload, passphrase, { app: buildInfo.version, platform: process.platform });
  return { gathered, text };
}

/** The company's server as a person would say it: its host, not its address. */
function setupServerName() {
  try {
    return new URL(orgService?.state.server ?? '').host;
  } catch {
    return 'the server';
  }
}

/**
 * Signing in on a machine that has no setup yet is the moment the one kept on
 * the server is wanted: the window is told there is one, once per sign-in, and
 * opens Settings → Move on it. Only when it came from another machine — the
 * one that made it does not need it back.
 */
let orgSignedInBefore = null;
function offerKeptSetup() {
  // Called while the service is still being made: there is nothing to compare yet.
  if (!orgService) return;
  const signedIn = Boolean(orgService.overview().signedIn);
  const was = orgSignedInBefore;
  orgSignedInBefore = signedIn;
  if (was !== false || !signedIn) return;
  void orgService.setupInfo().then((kept) => {
    if (kept && kept.device !== orgService.deviceName()) sendToFocused('setup:offer', { server: setupServerName(), ...kept });
  }).catch(() => {});
}

/** What moving a setup needs of the app: the stores as they are right now, git, the disk and the home folder. */
function setupDeps() {
  return {
    home: os.homedir(),
    platform: process.platform,
    fs,
    git: setupGit,
    profiles,
    folders: (limit) => db.recentFolders(limit),
    review: reviewService
      ? {
          count: () => reviewService.store.get('SELECT COUNT(*) AS n FROM cr_repo').n,
          repos: () => reviewService.store.repos(),
          save: (input) => reviewService.saveRepo(input),
          prefs: () => reviewService.store.prefs(),
          pref: (key) => reviewService.store.pref(key),
          setPref: (key, value) => reviewService.store.setPref(key, value),
          guidelines: (repoId) => reviewService.store.guidelines(repoId),
          saveGuideline: (doc) => reviewService.store.saveGuideline(doc),
        }
      : null,
    jenkins: jenkinsService
      ? {
          count: () => jenkinsService.store.count(),
          servers: () => jenkinsService.store.servers(),
          secrets: () => jenkinsService.store.servers().map((one) => ({ ...one, ...jenkinsService.store.server(one.id) })),
          importServers: async (servers) => {
            const done = await jenkinsService.call('importServers', { text: JSON.stringify(servers) });
            if (done?.ok === false) throw new Error(done.error || 'Jenkins could not keep them');
            return done;
          },
        }
      : null,
    rdb: rdbService ? rdbService.store : null,
    pf: pfService ? pfService.store : null,
  };
}

function windowIdOf(event) {
  // A window of this app open on another of the person's computers (remote-host.js).
  if (event?.remoteWindowId) return event.remoteWindowId;
  const win = BrowserWindow.fromWebContents(event.sender);
  for (const [id, candidate] of windows) if (candidate === win) return id;
  return null;
}

function createWindow(windowId = randomUUID(), bounds = null, kind = 'main') {
  // A workbench, a project's IDE, or one panel — an extension's — taken out on its own.
  const shown = kind === 'ide' || kind === 'panel' ? kind : 'main';
  const ide = shown !== 'main';
  const win = new BrowserWindow({
    ...(bounds ?? {}),
    width: bounds?.width ?? (shown === 'panel' ? 1280 : 1500),
    height: bounds?.height ?? (shown === 'panel' ? 860 : 950),
    minWidth: 820,
    minHeight: 520,
    show: false,
    backgroundColor: '#11131a',
    /*
     * The window's own icon on Linux and Windows. Linux takes it from here when
     * nothing installed matches the window (an AppImage installs nothing);
     * macOS ignores it and uses the bundle's.
     */
    ...(process.platform === 'darwin' ? {} : { icon: path.join(__dirname, 'app-icon.png') }),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: ide ? { x: 12, y: 12 } : { x: 14, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // The renderer needs to know which workspace it is showing.
      additionalArguments: [`--smart-terminal-window=${windowId}`, `--smart-terminal-window-kind=${shown}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // A terminal in a background pane must keep drawing its output; Chromium's
      // default throttling would stall rendering whenever the window loses focus.
      backgroundThrottling: false,
    },
  });

  windows.set(windowId, win);
  windowKinds.set(windowId, shown);

  /*
   * Put the window back where it was, and mean it.
   *
   * macOS cascades new windows so they do not sit exactly on top of one
   * another, and it does that *after* the constructor has been given a
   * position. The window then fires `moved`, the new position is written down
   * as though the user had dragged it there, and every relaunch shifts every
   * window a little further down and to the right for ever.
   *
   * Setting the bounds again once the window exists is what beats the cascade,
   * and `placed` is what stops the cascade's own `moved` from being recorded as
   * a preference.
   */
  let placed = !bounds;
  win.once('ready-to-show', () => {
    if (bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)) {
      win.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width ?? 1500),
        height: Math.round(bounds.height ?? 950),
      });
    }
    win.show();
    // Anything after this really is the user moving the window.
    setTimeout(() => {
      placed = true;
    }, 400);
  });

  if (isDev) {
    // Surface renderer errors in the terminal running `npm run dev`.
    win.webContents.on('console-message', (event) => {
      const level = ['debug', 'info', 'warning', 'error'][event.level] ?? event.level;
      console.log(`[renderer:${level}] ${event.message} (${event.sourceId}:${event.lineNumber})`);
    });
    // Another port when another development copy already holds 5173 — several sessions test at once.
    win.loadURL(`http://localhost:${Number(process.env.SMART_TERMINAL_DEV_PORT) || 5173}`);
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  const rememberBounds = () => {
    if (win.isDestroyed() || win.isMinimized() || !placed) return;
    db?.saveWorkspace(windowId, { ...(db.loadWorkspace(windowId) ?? {}), bounds: win.getBounds() });
  };
  win.on('resized', rememberBounds);
  win.on('moved', rememberBounds);

  win.on('close', (event) => {
    if (isQuitting || quitConfirmed || closingWindows.has(windowId)) return;
    const running = runningIn(windowId);
    const unsaved = discardingWindows.has(windowId) ? 0 : unsavedByWindow.get(windowId) ?? 0;
    if (!running.total && !unsaved) return;

    // preventDefault has to happen before the first await, or the window is gone.
    event.preventDefault();
    (async () => {
      if (unsaved && !(await settleUnsaved([[windowId, win]], 'window'))) return;
      if (unsaved) discardingWindows.add(windowId);
      if (running.total && !(await confirmClosing(win, running, 'window'))) return;
      closingWindows.add(windowId);
      setImmediate(() => win.close());
    })();
  });

  /*
   * The page refuses to unload while a file is edited and unsaved, and
   * Electron asks nobody: the refusal simply stood, so Close did nothing.
   * When the question was already asked and answered, it is overruled here;
   * when it was not — a reload — it is asked now.
   */
  /*
   * A window whose page died showed a blank rectangle until the app was
   * quit. The shells are not in the page: they are still running, and a
   * reload puts them back on screen.
   */
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details?.reason === 'clean-exit' || win.isDestroyed()) return;
    console.error('[window] the page stopped:', details?.reason, details?.exitCode);
    dialog
      .showMessageBox(win, {
        type: 'warning',
        message: 'This window stopped working.',
        detail: `Its sessions are still running. Reloading the window brings them back.\n\n(${details?.reason ?? 'unknown'})`,
        buttons: ['Reload', 'Not now'],
        defaultId: 0,
        cancelId: 1,
      })
      .then(({ response }) => { if (response === 0 && !win.isDestroyed()) win.webContents.reload(); })
      .catch(() => {});
  });

  win.webContents.on('will-prevent-unload', (event) => {
    // A quit under way has already asked about unsaved files, and ended the sessions:
    // staying now would leave a window over an app that has stopped.
    if (discardAll || isQuitting || discardingWindows.has(windowId)) { event.preventDefault(); return; }
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Leave without saving', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      message: 'Some files have changes that were not saved.',
      detail: 'What was typed and not saved is lost.',
    });
    if (choice === 0) event.preventDefault();
  });

  win.on('closed', () => {
    windows.delete(windowId);
    windowKinds.delete(windowId);
    groupsByWindow.delete(windowId);
    resourceGovernor?.forgetWindow(windowId);
    /*
     * This window is closed; the next one under this id has not agreed to
     * anything. Cmd+Shift+T deliberately rebuilds a window under the same id, so
     * leaving the id here meant the window that came back — with whatever
     * sessions were started in it since — closed on a stray Cmd+W with no
     * confirmation and no chance to cancel.
     */
    closingWindows.delete(windowId);
    discardingWindows.delete(windowId);
    unsavedByWindow.delete(windowId);
    autoSaveByWindow.delete(windowId);
    for (const [streamId, owner] of [...kubeStreamOwners]) {
      if (owner !== windowId) continue;
      kubeStreams.stop(streamId);
      kubeForwards.stop(streamId);
      kubeStreamOwners.delete(streamId);
    }
    // A window the app took down on its way out is meant to come back next launch.
    if (isQuitting) return;
    /*
     * Closing a window ends its sessions; they are not coming back with it.
     *
     * "Ends" used to mean only the row. The shell and the Claude inside it were
     * left running with nothing on screen accounting for them — and autopilot
     * went on nudging them every two and a half seconds, because it watches the
     * session and nothing had told it otherwise. A window closed with a session
     * on autopilot kept spending tokens and writing files for as long as the app
     * stayed open, and the roster it would have been stoppable from no longer
     * listed it.
     */
    for (const sessionId of [...liveSessions]) {
      if (db?.getSession(sessionId)?.windowId !== windowId) continue;
      for (const [ptyId, owner] of sessionByPty) {
        if (owner !== sessionId) continue;
        ptys?.kill(ptyId);
        forgetPty(ptyId);
      }
      liveSessions.delete(sessionId);
      autopilot?.forget(sessionId);
      screenBySession.delete(sessionId);
      lastOutputBySession.delete(sessionId);
      db?.endSession(sessionId, null);
    }
    releaseTreesOf(windowId);
    if (!forgottenWindows.has(windowId)) db?.closeWindow(windowId);
  });

  // Keep navigation inside the app; anything else opens in the real browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  return win;
}

/**
 * Housekeeping is the other modules' knowledge, pointed at the disk: sessions
 * from the database, their copies from the context store, the Code Reviewer's
 * clones from its fix engine, and the folders the person named. It is given
 * adapters rather than the services, so what it may do to each is written here
 * and nowhere else.
 */
function createHousekeeping() {
  const userData = app.getPath('userData');
  const store = new HousekeepingStore(db.db);
  diskUsage = new DiskUsage({ store });
  const review = reviewService
    ? {
        /** The fix clones on disk, each with its pull request's state and whether anything in it is still owed. */
        workshops: async () => {
          const fixer = reviewService.fixer;
          const root = fixer?.root;
          if (!root || !fs.existsSync(root)) return [];
          const running = fixer.running();
          const out = [];
          for (const repo of reviewService.store.repos()) {
            const prefix = `${rules.workshopName(repo)}-pr`;
            for (const name of fs.readdirSync(root)) {
              if (!name.startsWith(prefix)) continue;
              const prId = Number(name.slice(prefix.length));
              if (!Number.isInteger(prId)) continue;
              const pr = reviewService.store.pr(repo.id, prId);
              out.push({
                repoId: repo.id,
                repoName: repo.name,
                prId,
                dir: path.join(root, name),
                title: pr?.title ?? null,
                prState: pr?.state ?? null,
                pendingReturn: reviewService.store.pendingReturn(repo.id, prId).length,
                busy: running.some((run) => run.repoId === repo.id && String(run.prId) === String(prId)),
              });
            }
          }
          return out;
        },
        /** The clone folders on disk, for the sizes to be allowed to walk them. */
        dirs: () => {
          const root = reviewService.fixer?.root;
          try {
            return root ? fs.readdirSync(root).map((name) => path.join(root, name)) : [];
          } catch {
            return [];
          }
        },
        dirOf: (repoId, prId) => {
          const repo = reviewService.store.repos().find((one) => one.id === repoId);
          return repo && reviewService.fixer?.root ? path.join(reviewService.fixer.root, `${rules.workshopName(repo)}-pr${prId}`) : null;
        },
        discard: (repoId, prId) => reviewService.fixer.discard(repoId, prId),
        /** The forge adapter of the reviewer's repository a git remote URL points at (`remoteIsRepo`), or null. */
        forgeByRemote: (url) => {
          const repo = reviewService.store.repos().find((one) => !one.movedTo && remoteIsRepo(one, url));
          return repo ? reviewService.forge.of(repo) : null;
        },
      }
    : null;
  const browser = {
    size: () => session.defaultSession.getCacheSize(),
    clear: () => session.defaultSession.clearCache(),
  };
  return new Housekeeping({
    db,
    store,
    sizes: diskUsage,
    userData,
    context,
    review,
    browser,
    // Where each live session is standing right now, as the cwd watcher last saw it.
    live: () => (ptys?.list() ?? []).map((one) => cwdWatcher?.known?.get(one.id)?.cwd).filter(Boolean),
    // The Code Reviewer's repositories: their worktrees are listed too.
    repoFolders: () => (reviewService?.store?.repos?.() ?? []).map((repo) => repo.localPath).filter(Boolean),
    emit: (name, payload) => send(`housekeeping:${name}`, payload),
  });
}

/** What was declined in this run, by worktree path, so a background offer does not ask twice. */
const declinedWorktreeOffers = new Set();

/**
 * A session closed, or the person asked: is the folder it stood in a worktree
 * whose work is done? If so, offer to remove it — as a job, with the same
 * checks and the same progress as the panel. `quiet` says nothing when there
 * is nothing to say; from the menu, there is always an answer.
 */
async function offerWorktreeFor(cwd, { quiet = true, exceptPty = null } = {}) {
  const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? undefined;
  const say = async (type, message, detail) => {
    if (quiet) return;
    await dialog.showMessageBox(owner, { type, message, detail });
  };
  if (!cwd || !housekeeping) {
    await say('info', 'This session is not standing in a folder the app knows.', 'Open a terminal in a worktree and try again.');
    return { found: false };
  }
  let rows;
  try {
    // The session asking is not "inside": it is the one being closed, or the one that asked.
    const live = housekeeping.live;
    if (exceptPty) housekeeping.live = () => (ptys?.list() ?? []).filter((one) => one.id !== exceptPty).map((one) => cwdWatcher?.known?.get(one.id)?.cwd).filter(Boolean);
    try {
      rows = await housekeeping.worktrees.list();
    } finally {
      housekeeping.live = live;
    }
  } catch (error) {
    await say('error', 'The worktrees could not be checked.', String(error?.message ?? error));
    return { found: false };
  }
  const real = (one) => { try { return fs.realpathSync(one); } catch { return path.resolve(one); } };
  const here = real(cwd);
  const row = rows.filter((one) => !one.main).find((one) => here === one.path || here.startsWith(one.path + path.sep));
  if (!row) {
    await say('info', 'This session is not in a worktree.', `${cwd} is a main working tree or no checkout at all; there is nothing to tidy.`);
    return { found: false };
  }
  if (!row.finished) {
    await say('info', `${row.label} is still in progress.`, `Its state is "${row.state}". Housekeeping offers a worktree only once its work is merged, or its branch is gone on origin.`);
    return { found: true, path: row.path, finished: false, state: row.state };
  }
  if (row.blockers.length) {
    await say('warning', `${row.label} is finished, but cannot go yet.`, row.blockers.join('\n'));
    return { found: true, path: row.path, finished: true, blockers: row.blockers };
  }
  if (quiet && declinedWorktreeOffers.has(row.path)) return { found: true, path: row.path, finished: true, declined: true };
  const bytes = housekeeping.sizes.known(row.path)?.bytes ?? 0;
  const answer = await dialog.showMessageBox(owner, {
    type: 'question',
    buttons: ['Remove it', 'Keep it'],
    defaultId: 1,
    cancelId: 1,
    message: `Remove the worktree ${row.label}?`,
    detail: `Its work is ${row.state}${bytes ? `, and it weighs ${require('./housekeeping-items').formatBytes(bytes)}` : ''}. It is clean and nobody is inside it. Removal runs as a Housekeeping job: git worktree remove, never forced; a merged branch is deleted, an unmerged one kept.`,
  });
  if (answer.response !== 0) {
    declinedWorktreeOffers.add(row.path);
    return { found: true, path: row.path, finished: true, declined: true };
  }
  const job = housekeepingJobs.start({ kind: 'remove-worktrees', ids: [`worktree:${row.path}`], labels: { [`worktree:${row.path}`]: row.label }, title: `Remove ${row.label} after its session closed` });
  send('housekeeping:open', { tab: 'worktrees' });
  return { found: true, path: row.path, finished: true, job: job.id };
}

function registerIpc() {
  ipcMain.handle('pty:create', (_e, options = {}) => {
    /*
     * A window of another computer that connects again asks to start the
     * sessions it had. They never stopped: it is given the running one, and
     * what it printed lately, instead of a second one.
     */
    const asking = windowIdOf(_e);
    if (isRemoteWindow(asking) && options.sessionId) {
      const running = [...sessionByPty].find(([ptyId, sessionId]) => sessionId === options.sessionId && windowByPty.get(ptyId) === asking && ptys.size(ptyId));
      if (running) {
        const [ptyId] = running;
        const replay = recentOutput.get(ptyId);
        if (replay) setTimeout(() => remoteHost?.deliver(asking, 'pty:data', { id: ptyId, data: replay }), 60);
        if (options.cols && options.rows) ptys.resize(ptyId, options.cols, options.rows);
        return { id: ptyId, pid: ptys.list().find((one) => one.id === ptyId)?.pid ?? null, cwd: cwdWatcher?.known?.get(ptyId)?.cwd ?? options.cwd ?? null };
      }
    }
    const profile = profiles.get(options.profileId);
    if (!profile) throw new Error(`Unknown profile: ${options.profileId}`);
    const kind = options.kind || 'claude';
    const cwd = options.cwd || profile.cwd;

    // Pinning the conversation id up front makes the transcript path predictable,
    // which is what lets the app snapshot it and later move it to another account.
    const extraArgs = [...(options.extraArgs || [])];
    let resumeId = options.resumeSessionId || null;
    // A clone reads the old conversation and writes a new one: located the same way as a resume.
    const forking = !resumeId && kind === 'claude' && Boolean(options.forkFrom) && Boolean(options.claudeSessionId);
    if (forking) resumeId = String(options.forkFrom);
    let workdir = cwd;
    if (resumeId) {
      // Resume has to run from the folder the conversation is filed under, and
      // that is not always where the shell was last seen. Losing track of it is
      // how a resume becomes a new, empty conversation.
      const found = locateTranscript(profile.configDir ?? null, resumeId, [cwd, options.startCwd]);
      if (found) {
        if (found.cwd && fs.existsSync(found.cwd)) workdir = found.cwd;
      } else {
        resumeId = null;
      }
    }
    if (kind === 'claude') {
      // Falling back from --resume must still claim the id, or the conversation
      // would get an id we do not know and become impossible to track.
      const pinned = options.resumeSessionId || options.claudeSessionId;
      if (forking && resumeId) {
        // Claude's own copy of a conversation: everything said so far, under an id we chose.
        extraArgs.unshift('--resume', resumeId, '--fork-session', '--session-id', options.claudeSessionId);
      } else if (resumeId) extraArgs.unshift('--resume', resumeId);
      else if (pinned) extraArgs.unshift('--session-id', pinned);
    }

    // The channel to the other sessions. Attached to every Claude session, not
    // only to grouped ones: a session can be put in a group at any time, and
    // adding its tools would otherwise mean restarting it. What it may reach is
    // decided when it asks, never here.
    // One secret per start: the same one goes into the environment below and, when the app's own server is up, into the config.
    const sessionSecret = options.sessionId ? sessionSecrets.issue(options.sessionId) : '';
    if (kind === 'claude' && options.sessionId && mcpHttp?.url()) {
      /*
       * The app's own server, over HTTP: no process per session. The config is
       * this session's alone — its secret is in it — readable by this user only,
       * and removed when the session ends.
       */
      const file = sessionMcpConfig(options.sessionId);
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          file,
          `${JSON.stringify({ mcpServers: { 'smart-terminal': { type: 'http', url: mcpHttp.url(), headers: { Authorization: `Bearer ${options.sessionId}:${sessionSecret}` } } } }, null, 2)}\n`,
          { mode: 0o600 },
        );
        extraArgs.push('--mcp-config', file);
      } catch (error) {
        console.log(`[mcp] could not write ${file}: ${error.message}; using a process for this session`);
        if (mcpConfigPath) extraArgs.push('--mcp-config', mcpConfigPath);
      }
    } else if (kind === 'claude' && mcpConfigPath && options.sessionId) {
      extraArgs.push('--mcp-config', mcpConfigPath);
    }

    /*
      The app's own plugin, for this session only.

      `--plugin-dir` rather than anything installed: the hooks in it are part of
      the app and are versioned with it, so a session gets the ones that match
      the app it is running inside and nothing is left behind on the machine
      when the app is not there. Nobody has to install anything, and a session
      started outside the app is unaffected.
    */
    if (kind === 'claude' && pluginPath && options.sessionId) {
      extraArgs.push('--plugin-dir', pluginPath);
    }

    /*
      When Claude compacts by itself.

      The monitor could always say a session was filling up; this is the only
      thing that lets that be acted on rather than only reported. Validated
      here rather than trusted: this becomes a command-line argument, and the
      only shapes Claude accepts are `auto` or a token count.
    */
    if (kind === 'claude' && options.autocompact) {
      const wanted = String(options.autocompact).trim().toLowerCase();
      if (wanted === 'auto' || /^\d+k?$/.test(wanted)) extraArgs.push('--autocompact', wanted);
    }
    // A project's session is told what it is for, once, at the end of its system prompt.
    if (kind === 'claude' && options.project && typeof options.project.root === 'string') {
      const mode = options.project.mode === 'agent' ? 'agent' : 'onDemand';
      if (options.sessionId) projectSessions.set(options.sessionId, { root: options.project.root, mode });
      // Through a file: the launch line is typed into a shell, and a prompt with new lines and apostrophes in it
      // does not survive being quoted for one.
      if (typeof options.project.prompt === 'string' && options.project.prompt.trim()) {
        try {
          const dir = path.join(app.getPath('userData'), 'project-prompts');
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `${String(options.sessionId || randomUUID()).replace(/[^\w-]/g, '')}.txt`);
          fs.writeFileSync(file, options.project.prompt.slice(0, 8000));
          extraArgs.push('--append-system-prompt-file', file);
        } catch (error) {
          console.log(`[project-session] could not write its prompt: ${error.message}`);
        }
      }
    }

    const result = ptys.create({
      profile,
      cwd: workdir,
      kind,
      cols: options.cols,
      rows: options.rows,
      extraArgs,
      command: options.command || null,
      env: {
        SMART_TERMINAL_SESSION_ID: options.sessionId || '',
        // Known to this session and to the app, and in no roster: how a session proves it is the one it says it is.
        SMART_TERMINAL_SESSION_SECRET: sessionSecret,
        // How a hook finds its way home. The MCP server is told the same path
        // through its own config; a hook is a plain child of Claude, so the
        // only way it can be told is the environment the shell was given.
        SMART_TERMINAL_BRIDGE: socketPathFor(app.getPath('userData')),
      },
    });

    const claudeSessionId = options.resumeSessionId || options.claudeSessionId;
    windowByPty.set(result.id, windowIdOf(_e));
    try {
      if (options.sessionId) {
        liveSessions.add(options.sessionId);
        sessionByPty.set(result.id, options.sessionId);
        announceRoster();
        db.openSession({
          id: options.sessionId,
          profileId: profile.id,
          profileName: profile.name,
          claudeSessionId: claudeSessionId ?? null,
          kind,
          title: options.title ?? null,
          startCwd: result.cwd,
          resumedFrom: options.resumedFrom ?? null,
          windowId: windowIdOf(_e),
        });
      }
      if (kind === 'claude' && claudeSessionId && options.sessionId) {
        context.track(options.sessionId, {
          claudeSessionId,
          cwd: result.cwd,
          configDir: profile.configDir ?? null,
          profileId: profile.id,
          record: Boolean(options.record),
          withCommands: options.recordCommands !== false,
          ptyId: result.id,
        });
        if (options.record) db.updateSession(options.sessionId, { storeTranscript: true });
      }
    } catch (error) {
      // The window never hears of this process, so nothing would ever close it: a
      // shell and a `claude` running unseen until quit, still in the roster.
      try { ptys.kill(result.id); } catch { /* already gone */ }
      forgetPty(result.id);
      if (options.sessionId && ![...sessionByPty.values()].includes(options.sessionId)) {
        liveSessions.delete(options.sessionId);
        context.untrack(options.sessionId);
        announceRoster();
      }
      throw error;
    }
    return result;
  });

  ipcMain.on('pty:write', (_e, { id, data }) => {
    // A command run is the cheapest possible hint that the picture is about to
    // change, and it is what lets the cwd watcher idle without anyone noticing.
    // Only Enter: every other key kept fifteen sessions' poll at full rate.
    if (typeof data === 'string' && data.includes('\r')) cwdWatcher?.wake();
    noteTyping(sessionByPty.get(id));
    ptys.write(id, data);
  });
  ipcMain.on('pty:resize', (_e, { id, cols, rows }) => {
    // While a phone has the session at its own size, the app's size waits for the phone to let go.
    sizer.app(id, cols, rows);
    remoteServer?.resized(id, cols, rows);
    orgRelay?.resized(id, cols, rows);
  });
  ipcMain.on('pty:flow', (_e, { id, paused }) => ptys.flow(id, paused));
  ipcMain.on('pty:shown', (_e, { id, visible }) => ptys.shown(id, visible));

  /*
   * What each terminal was showing, for after a restart. Only while the
   * Terminal extension keeps screens: the renderer stops saving and clears them
   * when that is switched off.
   */
  const scrollback = new ScrollbackStore(path.join(app.getPath('userData'), 'scrollback'));
  setTimeout(() => scrollback.prune(), 30_000).unref?.();
  ipcMain.on('scrollback:save', (_e, { id, text }) => scrollback.save(id, text));
  ipcMain.handle('scrollback:read', (_e, id) => scrollback.read(id));
  ipcMain.on('scrollback:forget', (_e, id) => scrollback.forget(id));
  ipcMain.on('scrollback:clear', () => scrollback.clear());
  ipcMain.on('pty:kill', (_e, { id }) => {
    // Where it was standing, before the watcher forgets: a session closed in a finished worktree is the moment to offer the worktree.
    const cwd = cwdWatcher?.known?.get(id)?.cwd ?? null;
    cwdWatcher.forget(id);
    ptys.kill(id);
    // Housekeeping closing the worktree itself ended this session: it already asked, so no second offer.
    if (cwd && housekeeping?.pref?.('offer-on-close', true) && !housekeeping.closing?.(cwd)) {
      const timer = setTimeout(() => offerWorktreeFor(cwd, { quiet: true }).catch(() => {}), 1500);
      timer.unref?.();
    }
  });
  /** The menu's check of the session in front: the folder its pty is in, and the offer, with an answer even when there is nothing. */
  ipcMain.handle('housekeeping:check-session-worktree', (_e, ptyId) => {
    const cwd = cwdWatcher?.known?.get(String(ptyId))?.cwd ?? null;
    return offerWorktreeFor(cwd, { quiet: false, exceptPty: String(ptyId) });
  });
  ipcMain.handle('housekeeping:pref', (_e, { key, value } = {}) => (value === undefined ? housekeeping.pref(String(key), null) : housekeeping.setPref(String(key), value)));

  /**
   * The command to start Claude inside a session that already has a shell. The
   * choice between continuing a conversation and starting one belongs here: only
   * the main process can see whether a transcript was ever written.
   */
  ipcMain.handle('pty:launch-line', (_e, { sessionId, profileId }) => {
    const row = db.getSession(sessionId);
    if (!row) return null;
    // Running Claude as another account in a terminal that is already open: the
    // shell's environment was fixed when it was spawned, so the account has to
    // travel on the command line itself.
    // An account is only ever named explicitly to override the shell's own, so the
    // check is whether one was named — not whether it differs from the row, which
    // by now may already have been moved over.
    const asOther = Boolean(profileId);
    const profile = asOther ? profiles.exactly(profileId) : profiles.get(row.profileId);
    if (!profile) return null;

    // A conversation belongs to the account that holds it. Asking for a different
    // account means starting fresh, not carrying someone else's thread across.
    const conversation = asOther ? null : row.claudeSessionId;
    // Look for the transcript wherever it is filed, not only under the folder the
    // session is sitting in now. Guessing one folder and falling back to
    // `--session-id` hands the same id to a conversation that already exists —
    // which is how a thread gets abandoned without anything looking wrong.
    const found = conversation
      ? locateTranscript(profile.configDir ?? null, conversation, [row.lastCwd, row.startCwd])
      : null;

    const flag = conversation
      ? found
        ? ['--resume', conversation]
        : ['--session-id', conversation]
      : [];
    let line = claudeLaunchLine(profile, flag);

    if (asOther) {
      const overrides = { ...(profile.env || {}) };
      if (profile.configDir) overrides.CLAUDE_CONFIG_DIR = profile.configDir;
      else overrides.CLAUDE_CONFIG_DIR = path.join(os.homedir(), '.claude');
      /*
       * Shell quoting, not JSON quoting.
       *
       * `JSON.stringify` wraps a value in double quotes, and inside double
       * quotes a shell still expands `$` and a backtick — so a folder like
       * `~/scratch/$USER-notes` became a different path, the resume landed
       * where the conversation is not filed and the thread was abandoned; a
       * backtick ran whatever was between the pair. `quoteArg` is the one the
       * rest of the launch line already uses.
       */
      const prefix = Object.entries(overrides)
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => `${key}=${quoteArg(String(value))}`)
        .join(' ');
      if (prefix) line = `${prefix} ${line}`;
    }

    // The line is typed into a shell that is sitting wherever it was left. A
    // resume run from the wrong folder finds no conversation, so walk there first.
    const workdir = found?.cwd && fs.existsSync(found.cwd) ? found.cwd : null;
    return workdir ? `cd ${quoteArg(workdir)} && ${line}` : line;
  });

  /**
   * Hand a session to another account without moving any conversation: the tab
   * keeps its place and its folder, and everything downstream — colour, tracking,
   * where an adopted conversation gets looked for — follows the new account.
   */
  ipcMain.handle('session:reassign', (_e, { sessionId, profileId }) => {
    const row = db.getSession(sessionId);
    const profile = profiles.exactly(profileId);
    if (!row || !profile) return false;
    // Only ever called for a tab with no conversation of its own — one that does
    // has to travel by handoff, or its thread would be orphaned on the old account.
    if (row.claudeSessionId) return false;
    db.updateSession(sessionId, { profileId, profileName: profile.name });
    context.untrack(sessionId);
    return true;
  });

  ipcMain.on('pty:release-orphans', (event) => {
    // This window's renderer reloaded, so the ptys it started are unreachable.
    // Another window's sessions are none of its business.
    const windowId = windowIdOf(event);
    // Not so for a window of another computer: its page starting again is it connecting again, and it takes them back.
    if (isRemoteWindow(windowId)) return;
    for (const [ptyId, sessionId] of sessionByPty) {
      if (db.getSession(sessionId)?.windowId !== windowId) continue;
      ptys.kill(ptyId);
      forgetPty(ptyId);
      liveSessions.delete(sessionId);
      // Without this the row stays marked running for ever, and the history shows
      // sessions that no longer exist.
      db.endSession(sessionId, null);
    }
    announceRoster();
  });

  ipcMain.handle('usage:read', async (_e, { profileId, force } = {}) => {
    const profile = profiles.get(profileId);
    if (!profile) throw new Error(`Unknown account: ${profileId}`);

    const cached = usageCache.get(profileId);
    if (!force && cached && Date.now() - cached.readAt < USAGE_TTL) return cached;
    // Reading spawns a session, so concurrent asks share one read.
    if (usageInFlight.has(profileId)) return usageInFlight.get(profileId);

    const pending = readUsage(profile)
      .then((result) => {
        const stamped = { ...result, profileId, readAt: Date.now() };
        if (stamped.ok) usageCache.set(profileId, stamped);
        return stamped;
      })
      .finally(() => usageInFlight.delete(profileId));

    usageInFlight.set(profileId, pending);
    return pending;
  });

  /**
   * How a session is behaving: the token accounting, the context curve, and the
   * handful of findings that come out of them.
   *
   * The monitor is already reading these on its own, so the panel usually gets an
   * answer it has had for a while. `force` is Refresh — the one case where
   * someone is looking at the number and wants it re-read now.
   */
  ipcMain.handle('analysis:session', (_e, { sessionId, force = false } = {}) => {
    if (!sessionId) return null;
    // Asked: answered when the reading is done, on its own thread.
    return monitor.readAsync(sessionId, { force });
  });

  /** Every session that has ever been measured — the monitor's fleet view. */
  ipcMain.handle('analysis:all', () => {
    try {
      return db.listStats();
    } catch {
      return [];
    }
  });

  /**
   * A read of one session from a model, rather than from arithmetic.
   *
   * Costs tokens — one short request — so it is never called on its own: only
   * when someone asks for it, on the account they chose, with a cooldown so a
   * panel left open cannot turn into a subscription.
   */
  ipcMain.handle('analysis:advice', async (_e, { sessionId, question = null, alongside = [], force = false } = {}) => {
    if (!sessionId || !advisor) return { ok: false, error: 'The advisor is not available.' };
    return advisor.ask(sessionId, { question, alongside, profileId: advisorProfileId, force });
  });

  /** Whatever the advisor last said, without asking it anything. */
  ipcMain.handle('analysis:advice-held', (_e, sessionId) => advisor?.peek(sessionId) ?? null);

  /**
   * Put a reading into the session it is about.
   *
   * The one thing here that acts rather than reports, so it happens only when
   * asked for by name. It goes through the message bridge, which delivers when
   * the session is next waiting at its prompt — never onto work in progress.
   */
  ipcMain.handle('analysis:tell', (_e, { sessionId, text } = {}) => {
    if (!messages) return { ok: false, error: 'Session messaging is not running.' };
    return messages.note(sessionId, text, { subject: 'this session' });
  });

  /**
   * What a session would be told if it started over, as the words to say to it.
   *
   * Read from the database rather than the transcript on purpose: this has to
   * answer for a session whose conversation is gone, which is most of the reason
   * it is kept at all.
   */
  ipcMain.handle('analysis:brief', (_e, sessionId) => {
    if (!sessionId) return null;
    const entry = db.getBrief(sessionId);
    if (!entry) return null;
    const row = db.getSession(sessionId);
    return {
      ...entry,
      text: renderBrief(entry, { command: row?.lastCommand ?? null, name: row?.title ?? null }),
    };
  });

  /** Say it to the session — used when one is restarted without its conversation. */
  ipcMain.handle('analysis:hand-over', (_e, { sessionId, text } = {}) => {
    if (!messages) return { ok: false, error: 'Session messaging is not running.' };
    return messages.handOver(sessionId, text);
  });

  /**
   * How the database is doing, with the file sizes the database itself cannot
   * see: the write-ahead log, and the snapshots kept beside it.
   */
  // --- housekeeping: what is on disk, and giving it back. Every removal is asked for by id. ---
  ipcMain.handle('housekeeping:inventory', () => housekeeping.inventory());
  ipcMain.handle('housekeeping:measure', (_e, { paths = [], force = false } = {}) => housekeeping.measure(Array.isArray(paths) ? paths : [], { force }));
  ipcMain.handle('housekeeping:free', (_e, ids = []) => housekeeping.free(Array.isArray(ids) ? ids : []));
  ipcMain.handle('housekeeping:delete-sessions', (_e, ids = []) => housekeeping.deleteSessions(Array.isArray(ids) ? ids : []));
  ipcMain.handle('housekeeping:forget-transcripts', (_e, ids = []) => housekeeping.forgetTranscripts(Array.isArray(ids) ? ids : []));
  ipcMain.handle('housekeeping:discard-workshops', (_e, ids = []) => housekeeping.discardWorkshops(Array.isArray(ids) ? ids : []));
  ipcMain.handle('housekeeping:remove-worktrees', (_e, ids = []) => housekeeping.removeWorktrees(Array.isArray(ids) ? ids : []));
  ipcMain.handle('housekeeping:repair-worktrees', (_e, ids = []) => housekeeping.repairWorktrees(Array.isArray(ids) ? ids : []));
  ipcMain.handle('housekeeping:closing', (_e, target) => housekeeping.markClosing(String(target ?? '')));
  ipcMain.handle('housekeeping:refresh-prs', (_e, ids = null) => housekeeping.refreshPulls(Array.isArray(ids) ? ids : null));
  /** What a Claude session opened in a worktree is told. Text; nothing runs. */
  ipcMain.handle('housekeeping:refresh-worktree', (_e, target) => housekeeping.refreshWorktree(String(target ?? '')));
  ipcMain.handle('housekeeping:in-base', (_e, target) => housekeeping.inBase(String(target ?? '')));
  ipcMain.handle('housekeeping:mark-in-base', (_e, { path: target, head, base } = {}) => housekeeping.markInBase(String(target ?? ''), String(head ?? ''), String(base ?? '')));
  ipcMain.handle('housekeeping:pr-draft', (_e, target) => housekeeping.prDraft(String(target ?? '')));
  ipcMain.handle('housekeeping:create-pr', (_e, { path: target, title, body, base, push } = {}) => housekeeping.createPr(String(target ?? ''), { title, body, base, push }));
  ipcMain.handle('housekeeping:worktrees-brief', (_e, targets) => housekeeping.worktreesBrief(Array.isArray(targets) ? targets : []));
  ipcMain.handle('housekeeping:worktree-brief', (_e, target) => housekeeping.worktreeBrief(String(target ?? '')));
  ipcMain.handle('housekeeping:roots', () => housekeeping.roots());
  ipcMain.handle('housekeeping:add-root', (_e, folder) => housekeeping.addRoot(String(folder ?? '')));
  ipcMain.handle('housekeeping:remove-root', (_e, folder) => housekeeping.removeRoot(String(folder ?? '')));
  ipcMain.handle('housekeeping:log', (_e, limit) => housekeeping.log(Number(limit) || 50));
  ipcMain.handle('housekeeping:health', async (_e, { fresh = false } = {}) => {
    if (fresh) await housekeepingMonitor?.tickSystem();
    return housekeepingMonitor?.report() ?? null;
  });
  ipcMain.handle('housekeeping:set-threshold', (_e, { metric, level, value } = {}) => {
    housekeepingMonitor?.setThreshold(String(metric), String(level), value);
    return housekeepingMonitor?.report() ?? null;
  });
  ipcMain.handle('housekeeping:snapshot', () => housekeeping.snapshot());
  ipcMain.handle('housekeeping:regenerable', (_e, list) => (list === undefined ? housekeeping.regenerable() : housekeeping.setRegenerable(list)));
  ipcMain.handle('housekeeping:stats', (_e, days) => housekeepingMonitor?.stats(Number(days) || 30) ?? null);
  /** The panel's own plan: what to do, in order, with the action that does it when there is one. */
  ipcMain.handle('housekeeping:advice', async () => {
    const snapshot = housekeeping.snapshot();
    const inventory = snapshot && !snapshot.stale ? snapshot : await housekeeping.inventory();
    let dbHealth = null;
    try {
      const health = db.health();
      dbHealth = { bytes: health.bytes, wasted: health.wasted };
    } catch {
      /* the plan does without */
    }
    return proposals({ report: housekeepingMonitor?.report() ?? null, inventory, processes: topProcesses(8), dbHealth });
  });
  ipcMain.handle('housekeeping:act', (_e, { id, ids = [] } = {}) => housekeeping.act(String(id), Array.isArray(ids) ? ids : []));
  // Jobs: the long removals, one item at a time, with their place kept in the database.
  ipcMain.handle('housekeeping:jobs', () => housekeepingJobs?.list() ?? []);
  ipcMain.handle('housekeeping:job-start', (_e, { kind, ids = [], labels = {}, title = null } = {}) => housekeepingJobs.start({ kind: String(kind), ids: Array.isArray(ids) ? ids : [], labels: labels && typeof labels === 'object' ? labels : {}, title: title ? String(title).slice(0, 120) : null }));
  ipcMain.handle('housekeeping:job-pause', (_e, id) => housekeepingJobs.pause(Number(id)));
  ipcMain.handle('housekeeping:job-resume', (_e, id) => housekeepingJobs.resume(Number(id)));
  ipcMain.handle('housekeeping:job-cancel', (_e, id) => housekeepingJobs.cancel(Number(id)));
  ipcMain.handle('housekeeping:job-dismiss', (_e, id) => housekeepingJobs.dismiss(Number(id)));
  /** What Ask Claude hands over: the health report, the inventory, the processes, as text. Nothing is run. */
  ipcMain.handle('housekeeping:brief', async (_e, { question = null } = {}) => {
    await housekeepingMonitor?.tickSystem();
    const inventory = housekeeping.last && Date.now() - housekeeping.last.at < 10 * 60_000 ? { items: housekeeping.last.items, totals: require('./housekeeping-items').totals(housekeeping.last.items), disk: require('./housekeeping').diskFree(app.getPath('userData')) } : await housekeeping.inventory();
    return composeBrief({ report: housekeepingMonitor?.report() ?? null, inventory, processes: topProcesses(12), openSessions: ptys?.list().length ?? 0, question: question ? String(question).slice(0, 2000) : null });
  });
  ipcMain.handle('housekeeping:measure-now', async () => {
    await housekeepingMonitor?.tickInventory();
    return housekeepingMonitor?.report() ?? null;
  });

  // The tables' sizes, read off the main thread from the same file.
  const tableSizes = sizeReader(path.join(app.getPath('userData'), 'smart-terminal.db'));
  ipcMain.handle('db:health', (_e, { deep = false } = {}) => {
    const health = db.health({ deep });
    const file = path.join(app.getPath('userData'), 'smart-terminal.db');
    const sizeOf = (suffix) => {
      try {
        return fs.statSync(file + suffix).size;
      } catch {
        return 0;
      }
    };
    return {
      ...health,
      onDisk: sizeOf('') + sizeOf('-wal') + sizeOf('-shm'),
      walBytes: sizeOf('-wal'),
      snapshotBytes: context.diskUsage(),
    };
  });

  /** Every extension and where it stands, plus what the installed ones turn on. */
  ipcMain.handle('extensions:list', () => extensionState());

  /**
   * One picture an extension shows of itself.
   *
   * Asked for by the detail pane, one at a time, rather than sent with every
   * listing — see the note on `readPicture`. The folder is looked up here from
   * the id rather than taken from the renderer, so the only paths that can be
   * read are inside an extension the app itself found.
   */
  /**
   * Put a panel's document where its frame can fetch it, and take it away again.
   *
   * The renderer stages before it creates the frame, so the document is there
   * by the time the navigation happens — and drops it when the panel closes, so
   * this does not become a pile of every panel ever opened.
   */
  ipcMain.handle('extensions:stage-panel', (_e, { id, html } = {}) => {
    const key = String(id ?? '');
    if (!key) return { ok: false };
    if (html == null) stagedPanels.delete(key);
    else stagedPanels.set(key, String(html));
    return { ok: true, url: `panel://${key}/` };
  });

  /**
   * Write some text to a file the person chooses.
   *
   * The dialog is the consent: an extension can ask to save something, and what
   * it can save is text it already had, to a place a human just pointed at. No
   * path comes from the caller — only a suggested name, which the dialog is
   * free to ignore.
   */
  ipcMain.handle('system:save-text', async (event, { name, text } = {}) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath('downloads'), String(name || 'output.txt').replace(/[/\\]/g, '-')),
      title: 'Save',
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(filePath, String(text ?? ''), 'utf8');
      return { ok: true, path: filePath, bytes: Buffer.byteLength(String(text ?? '')) };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /**
   * An image from the clipboard, written down so a terminal can name it.
   *
   * No dialog, unlike saving text: this is one half of a paste, and a paste
   * that stops to ask where to put something is not a paste. The bytes come
   * from the renderer's own clipboard read; the folder is the app's, so nothing
   * the renderer says decides where this lands.
   */
  ipcMain.handle('system:save-image', async (_e, { data, type } = {}) => {
    const dir = path.join(app.getPath('userData'), 'pasted');
    const saved = await savePastedImage(dir, data, type);
    // Old ones go on the way past, which is often enough for a folder nobody
    // opens and never costs anybody a wait.
    if (saved.ok) void forgetOldPastes(dir).catch(() => {});
    return saved;
  });

  ipcMain.handle('extensions:picture', (_e, { id, file } = {}) => {
    // `builtInExtensions` is both places already: the ones shipped, and the
    // ones under the user's data directory.
    const found = builtInExtensions().find((manifest) => manifest.id === id);
    if (!found?.dir) return null;
    return readPicture(found.dir, String(file ?? ''));
  });

  ipcMain.handle('extensions:install', (_e, id) => {
    const found = builtInExtensions().find((manifest) => manifest.id === id);
    if (!found) return extensionState();
    db.installExtension(found);
    return sendExtensions();
  });

  ipcMain.handle('extensions:remove', (_e, id) => {
    db.removeExtension(id);
    return sendExtensions();
  });

  /*
   * Extensions from other people: the registry's listing, and installing from a
   * repository in two steps with the person in between. See
   * extension-installer.js for why there are two.
   */
  ipcMain.handle('extensions:catalog', async (_e, { refresh = false } = {}) => {
    const held = await extensionRegistry().list({ refresh });
    catalog = held;
    const state = sendExtensions();
    return { ...state, catalog: { error: held.error, problems: held.problems.length, url: held.url } };
  });

  ipcMain.handle('extensions:inspect', async (_e, { repo, id } = {}) => {
    try {
      return { ok: true, offer: await extensionInstaller().inspect({ repo, id }) };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  ipcMain.handle('extensions:commit', (_e, token) => {
    try {
      const manifest = extensionInstaller().commit(token);
      db.installExtension(manifest);
      return { ok: true, state: sendExtensions() };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  ipcMain.handle('extensions:discard', (_e, token) => {
    extensionInstaller().discard(token);
    return { ok: true };
  });

  /** Off the disk and out of the record. Only for ones that did not ship with the app. */
  ipcMain.handle('extensions:uninstall', (_e, id) => {
    try {
      extensionInstaller().uninstall(id);
      db.removeExtension(id);
      return { ok: true, state: sendExtensions() };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  ipcMain.handle('extensions:enable', (_e, { id, on }) => {
    db.enableExtension(id, on !== false);
    return sendExtensions();
  });

  // Held while a panel has a repository open. Counted, so closing one of two
  // panels on the same repository does not blind the other.
  ipcMain.on('git:watch', (_e, root) => watchTree(windowIdOf(_e), root));
  ipcMain.on('git:unwatch', (_e, root) => releaseTree(windowIdOf(_e), root));

  /** Tidying, and only what was asked for. Never on a timer, never as a side effect. */
  ipcMain.handle('db:maintain', (_e, options = {}) => {
    storageKept = null;
    tableSizes.forget();
    return db.maintain(options ?? {});
  });

  ipcMain.handle('db:retention-preview', (_e, { days } = {}) => db.retentionPreview(days));

  /*
   * Every table, with what it holds — the list a browser starts from.
   *
   * Measured in a worker from SQLite's page counts. Summing every value of every
   * table here, as this did, held the main process still for seconds on a
   * large database each time Storage was opened.
   */
  ipcMain.handle('db:tables', async (_e, { fresh = false } = {}) => {
    try {
      return await tableSizes.read({ fresh });
    } catch {
      try {
        return db.tables();
      } catch {
        return [];
      }
    }
  });

  /**
   * One page of one table.
   *
   * The renderer names a table; it never sends SQL. There is no version of
   * browsing a database that needs arbitrary statements, and an app that will
   * run a string from its own interface will run one from anywhere.
   */
  ipcMain.handle('db:table-rows', (_e, { name, limit, offset, search, orderBy, descending } = {}) => {
    if (!name) return { ok: false, error: 'No table named.' };
    try {
      return db.tableRows(name, { limit, offset, search, orderBy, descending });
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /** One value in full, when the cut-down version in the grid is not enough. */
  ipcMain.handle('db:table-value', (_e, { name, column, rowid } = {}) => {
    try {
      return db.tableValue(name, column, rowid);
    } catch {
      return null;
    }
  });

  /**
   * Drop what was read for a session.
   *
   * Sent when a session is deliberately started over on a new conversation: what
   * was measured belongs to the one it replaced, and holding it even until the
   * next sweep means the panel reports the old session's trouble as the new
   * one's.
   */
  ipcMain.on('analysis:forget', (_e, sessionId) => monitor?.forget(sessionId));

  /**
   * Put a session down without losing where it was.
   *
   * Three things in an order that matters. The turn is interrupted first, the
   * way Escape interrupts it, so the shell stops at a boundary of its own
   * choosing instead of being cut off mid-write. Then the conversation is
   * copied and what it was doing is written down — both have to happen while
   * the transcript is still being written to, because after the process is gone
   * a partial last line is all anybody would get. Only then is it killed.
   *
   * What comes back is the brief, so the caller can show it and hand it over
   * again when the session is picked up.
   */
  ipcMain.handle('session:pause', async (_e, { sessionId, ptyId, working = true } = {}) => {
    if (!sessionId) return { ok: false, error: 'no session' };
    const row = db.getSession(sessionId);

    if (ptyId && working) {
      /*
       * One Escape, and only to a Claude in the middle of a turn: it stops the
       * turn. Two in a row — as this used to send, "to be sure it does not
       * carry on" — is Claude Code's own key for rewinding the conversation:
       * the second opened "Restore the code and/or conversation to the point
       * before…" over the session, and that is what the process was stopped
       * in. Nothing carries on anyway: the process is stopped just below.
       */
      ptys.write(ptyId, '\x1b');
      // Long enough for the interrupt to land and the last turn to be flushed
      // to the transcript, short enough that pausing still feels immediate.
      await new Promise((resolve) => setTimeout(resolve, 1200));
    } else if (ptyId) {
      // At its prompt already: nothing to interrupt, only the last turn to be flushed.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    let brief = null;
    try {
      context?.snapshot(sessionId, { force: true });
      monitor?.read(sessionId, { force: true });
      const entry = db.getBrief(sessionId);
      if (entry) {
        brief = renderBrief(entry, { command: row?.lastCommand ?? null, name: row?.title ?? null });
      }
    } catch (error) {
      console.log(`[pause] could not write down ${sessionId}: ${error.message}`);
    }

    if (ptyId) ptys.kill(ptyId);
    // Ended in the record, but not forgotten: the conversation id stays on the
    // row, which is the whole of what makes picking it up again possible.
    db.pauseSession?.(sessionId);
    return { ok: true, brief, conversation: row?.claudeSessionId ?? null };
  });

  /** How one session has been doing over time, and what typical looks like. */
  ipcMain.handle('analysis:history', (_e, sessionId) => {
    if (!sessionId) return { samples: [], norms: null, compactions: [] };
    try {
      return { samples: db.history(sessionId), norms: db.norms(), compactions: db.compactions(sessionId) };
    } catch {
      return { samples: [], norms: null, compactions: [] };
    }
  });

  /** What the monitor is following right now, without re-reading anything. */
  ipcMain.handle('analysis:live', () => {
    const out = {};
    for (const sessionId of monitor.sessions()) {
      const verdict = monitor.peek(sessionId);
      if (verdict) out[sessionId] = verdict;
    }
    return out;
  });

  ipcMain.handle('context:info', (_e, sessionId) => context.info(sessionId));
  ipcMain.handle('context:save', (_e, sessionId) => context.snapshot(sessionId, { force: true }));
  ipcMain.handle('context:handoff', (_e, { sessionId, targetProfileId, cwd }) => {
    const target = profiles.get(targetProfileId);
    if (!target) throw new Error(`Unknown account: ${targetProfileId}`);
    if (target.configDir) ensureConfigDir(target.configDir);
    return context.handoff(sessionId, { targetConfigDir: target.configDir ?? null, cwd });
  });
  ipcMain.on('context:forget', (_e, sessionId) => context.forget(sessionId));
  ipcMain.on('context:release', (_e, sessionId) => context.release(sessionId));

  ipcMain.handle('profiles:list', () => profiles.list());
  ipcMain.handle('profiles:save', (_e, profile) => {
    profiles.save(profile);
    return profiles.list();
  });
  ipcMain.handle('profiles:remove', (_e, id) => profiles.remove(id));
  ipcMain.handle('profiles:discover', () => discoverAccountDirs());
  ipcMain.handle('profiles:suggest-config-dirs', (_e, name) => suggestConfigDirs(name));
  ipcMain.handle('profiles:ensure-config-dir', (_e, dir) => {
    ensureConfigDir(dir);
    invalidateAuthCache();
    return dir;
  });

  ipcMain.handle('auth:status', (_e, { profile, force } = {}) => authStatus(profile || {}, { force }));

  ipcMain.handle('workspace:load', (event) => {
    const windowId = windowIdOf(event);
    const stored = windowId ? db.loadWorkspace(windowId) : null;
    /*
     * The legacy file is what a window gets when there is nothing in the
     * database for it — but only on the one launch that migrates it, and only
     * for a window that existed before. A window made *after* the migration has
     * no stored layout by definition, and handing it `workspace.json` gave it
     * the pre-migration layout and session list instead of an empty workspace.
     */
    if (!stored?.layout) return db.openWindows().length > 1 ? {} : workspace.get();
    // Asked for by id rather than by a page of history: the layout is the record
    // of what this window had, and a session it is not handed back is a pane the
    // renderer prunes out of the layout and then saves without.
    // The dock is asked for by the same call: a minimized session has no pane to
    // name it, so leaving it out here is the whole of losing it.
    const minimized = stored.minimized ?? [];
    // A section set aside whole holds tabs that are in neither the layout nor
    // the dock, so its sessions have to be asked for by name or they come back
    // as ids with nothing behind them.
    const sections = stored.sections ?? [];
    const rows = db.sessionsForRestore(
      [...tabsInLayout(stored.layout), ...minimizedIds(minimized), ...sectionIds(sections)],
      windowId,
    );
    const missing = unaccountedTabs(stored.layout, rows, minimized, sections);
    if (missing.length) {
      console.log(`[workspace] ${missing.length} pane(s) name a session with no row left`);
    }
    return {
      layout: stored.layout,
      settings: stored.settings,
      groups: stored.groups ?? [],
      minimized,
      // The tabs that are not sessions: folder tabs, the monitor, the extensions
      // gallery, a panel an extension brought. The layout names them, nothing
      // else does, and a tab whose panel is missing is pruned as a dead session.
      panels: stored.panels ?? [],
      // And the sections set aside whole, whose tabs are in neither the layout
      // nor the dock.
      sections: stored.sections ?? [],
      // Which sessions to bring back, and what each was in the middle of.
      sessions: sessionsToRestore({
        windowId,
        layout: stored.layout,
        minimized,
        sections,
        rows,
        // Every window this launch is bringing back, so a session held by one of
        // the others is left to it instead of being started twice.
        openWindowIds: [...windows.keys()],
      }).map((row) => ({
          id: row.id,
          profileId: row.profileId,
          // Where the shell actually was, not where it started: a session that was
          // moved with `cd` belongs to that folder now, and its conversation is
          // filed under it too.
          cwd: row.lastCwd || row.startCwd,
          startCwd: row.startCwd,
          kind: row.kind,
          customTitle: row.title,
          claudeSessionId: row.claudeSessionId,
          groupId: row.groupId ?? null,
          fontSize: row.fontSize ?? null,
          color: row.color ?? null,
          // What it was running, and whether it was told to start that again.
          lastCommand: row.lastCommand ?? null,
          resumeCommand: row.resumeCommand ?? false,
          // Put down on purpose. It comes back as the tab it was, not as a
          // process — the point of pausing was not to be running.
          paused: row.paused ?? false,
          handoffFrom: null,
        })),
    };
  });

  ipcMain.on('workspace:save', (event, state) => {
    const windowId = windowIdOf(event);
    if (!windowId || forgottenWindows.has(windowId)) return;
    // Reach is read at the moment a session asks, not when it started, so changing
    // it takes effect on every running session without restarting any of them.
    if (state.settings?.sessionMessaging) messagingReach = state.settings.sessionMessaging;
    // Same reason: the account the advisor spends on is read when it is asked.
    if ('advisorProfileId' in (state.settings ?? {})) advisorProfileId = state.settings.advisorProfileId;
    if ('tellSessions' in (state.settings ?? {})) tellSessions = Boolean(state.settings.tellSessions);
    if (state.settings?.sessionHistoryReach) historyReach = state.settings.sessionHistoryReach === 'all' ? 'all' : 'project';
    // Written on every change: a crash then costs at most the last few hundred ms.
    // In one transaction: one commit for the window, its groups and its sessions, not one each.
    db.transaction(() => saveWorkspaceOf(windowId, state));
  });

  /**
   * The look of each session as last written, so a save writes only the ones
   * that changed. A save comes every few hundred milliseconds while anything
   * moves, and rewrote every session of the window each time — and stamped
   * each one as just used, which is what the history then sorted by.
   */
  const sessionLooks = new Map();
  function saveWorkspaceOf(windowId, state) {
    db.saveWorkspace(windowId, {
      layout: state.layout,
      settings: state.settings,
      activeLeaf: state.activeLeaf ?? null,
      groups: state.groups ?? [],
      minimized: state.minimized ?? [],
      // Sent by the renderer since the day panels existed, and dropped here
      // until now: a folder tab, the monitor and a panel an extension brought
      // are tabs with no session behind them, so an id on its own restores
      // nothing.
      panels: state.panels ?? [],
      sections: state.sections ?? [],
    });
    db.saveGroups(windowId, state.groups ?? []);
    for (const session of state.sessions ?? []) {
      const size = Number(session.fontSize);
      const look = {
        groupId: session.groupId ?? null,
        // Its own look, so a restart brings it back as it was left.
        fontSize: Number.isFinite(size) && size >= 6 && size <= 72 ? size : null,
        color: typeof session.color === 'string' && session.color.length <= 64 ? session.color : null,
      };
      const key = `${look.groupId}\u0000${look.fontSize}\u0000${look.color}`;
      if (sessionLooks.get(session.id) === key) continue;
      db.updateSession(session.id, look, { touch: false });
      sessionLooks.set(session.id, key);
    }
  }

  // --- the file tree and the editor -----------------------------------------
  //
  // Errors come back as values rather than as thrown exceptions: a folder that
  // cannot be read is something the tree has to draw, not something that should
  // reject a promise in the renderer and leave a pane blank.
  ipcMain.handle('files:list', async (_e, dir) => {
    try {
      return { ok: true, entries: await listDir(dir) };
    } catch (error) {
      return { ok: false, error: error.code === 'ENOENT' ? 'That folder is not there any more.' : error.message };
    }
  });

  /**
   * Find a file or a folder by name, under the folder a panel is showing.
   *
   * Bounded in the main process rather than trusted to stop on its own: a root
   * somebody points at a home folder, or at a synced drive that fetches what it
   * is asked for, is a walk that would otherwise run until the window is closed.
   */
  ipcMain.handle('files:find', async (_e, { root, query, hidden } = {}) => {
    try {
      return await findInTree(String(root ?? ''), String(query ?? ''), { hidden: Boolean(hidden) });
    } catch (error) {
      return { ok: false, error: error.code === 'ENOENT' ? 'That folder is not there any more.' : error.message };
    }
  });

  /*
   * For language extensions: their providers run with no filesystem, so the
   * explorer asks here for what they describe — the opening of a file, which
   * build files a folder holds, the sources under a project, where a type lives.
   */
  /* Background Tasks: builds with a progress bar, cancelled, looked into. */
  ipcMain.handle('tasks:start', async (_e, args = {}) => {
    try {
      return { ok: true, task: await buildTasks.start(args) };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });
  ipcMain.handle('tasks:list', () => ({ ok: true, tasks: buildTasks.list() }));
  ipcMain.handle('tasks:output', (_e, id) => ({ ok: true, lines: buildTasks.output(id) }));
  ipcMain.handle('tasks:cancel', (_e, id) => ({ ok: buildTasks.cancel(id) }));
  ipcMain.handle('tasks:dismiss', (_e, id) => ({ ok: buildTasks.dismiss(id) }));

  ipcMain.handle('lang:heads', async (_e, { items } = {}) => {
    try {
      return { ok: true, files: await langFiles.heads(items) };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), files: [] };
    }
  });
  ipcMain.handle('lang:probe', async (_e, { dirs, names, checks } = {}) => {
    try {
      return { ok: true, found: await langFiles.probe(dirs, names, checks) };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), found: {} };
    }
  });
  ipcMain.handle('lang:walk', async (_e, { root, ...options } = {}) => {
    try {
      return await langFiles.walk(root, {
        extensions: Array.isArray(options.extensions) ? options.extensions : [],
        names: Array.isArray(options.names) ? options.names : [],
        read: Array.isArray(options.read) ? options.read : [],
      });
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), files: [], buildFiles: {} };
    }
  });
  // A class outside the project, ⌘-clicked: its JDK or dependency source, or the class read back.
  const librarySources = new (require('./library-sources').LibrarySources)({
    dataDir: app.getPath('userData'),
    env: async () => ({ ...process.env, PATH: await require('./cli-env').resolvedPath().catch(() => process.env.PATH) }),
  });
  ipcMain.handle('project:get', (_e, { root } = {}) => ({ ok: true, config: projectStructure.get(String(root ?? '')), sdks: projectStructure.sdks() }));
  ipcMain.handle('project:set', (_e, { root, patch } = {}) => ({ ok: true, config: projectStructure.set(String(root ?? ''), patch ?? {}) }));
  ipcMain.handle('project:modules', (_e, { root } = {}) => {
    try {
      const found = projectStructure.project(String(root ?? ''));
      return { ok: true, ...found };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), modules: [] };
    }
  });
  ipcMain.handle('project:recents', () => ({ ok: true, recents: projectStructure.recents() }));
  ipcMain.handle('project:remember', (_e, { file, name } = {}) => ({ ok: true, recents: projectStructure.remember(String(file ?? ''), name ? String(name) : null) }));
  ipcMain.handle('project:forget', (_e, { file } = {}) => ({ ok: true, recents: projectStructure.forget(String(file ?? '')) }));
  // Open Project…: a folder, or its build file itself (pom.xml, build.gradle) — the way IntelliJ asks.
  // macOS takes both in one dialog; elsewhere the dialog is for one or the other, and a folder is the safer ask.
  ipcMain.handle('project:pick', async (event, { startIn } = {}) => {
    const mac = process.platform === 'darwin';
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender) ?? undefined, {
      title: 'Open Project',
      buttonLabel: 'Open',
      message: mac ? 'Pick a project folder, or its pom.xml or build.gradle' : undefined,
      properties: mac ? ['openFile', 'openDirectory'] : ['openDirectory'],
      filters: mac ? [{ name: 'Build files', extensions: ['xml', 'gradle', 'kts'] }] : undefined,
      defaultPath: typeof startIn === 'string' && startIn ? startIn : os.homedir(),
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const picked = result.filePaths[0];
    let directory = true;
    try {
      directory = fs.statSync(picked).isDirectory();
    } catch {}
    return { path: picked, directory };
  });
  ipcMain.handle('project:buildFileIn', (_e, { dir } = {}) => ({ ok: true, file: projectStructure.buildFileIn(String(dir ?? '')) }));
  ipcMain.handle('project:sdks', async () => ({ ok: true, detected: (await spring.jdks()).jdks ?? [], added: projectStructure.sdks() }));
  ipcMain.handle('project:addSdk', (_e, { home, name } = {}) => projectStructure.addSdk(String(home ?? ''), name ? String(name) : null));
  ipcMain.handle('project:removeSdk', (_e, { home } = {}) => projectStructure.removeSdk(String(home ?? '')));

  ipcMain.handle('debug:breakpoints', (_e, { list } = {}) => debuggers.setBreakpoints(list));
  ipcMain.handle('debug:command', (_e, args = {}) => debuggers.command(args));
  ipcMain.handle('debug:sessions', () => ({ ok: true, sessions: debuggers.list() }));

  ipcMain.handle('lang:librarySource', async (_e, { names, from } = {}) => {
    try {
      return await librarySources.open({ names: Array.isArray(names) ? names.slice(0, 20) : [], from: typeof from === 'string' ? from : null });
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  ipcMain.handle('lang:locate', async (_e, { root, tails } = {}) => {
    try {
      return await langFiles.locate(root, tails);
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), paths: [] };
    }
  });

  // Searching inside the files, and replacing what was found: the Search view.
  ipcMain.handle('files:search', async (_e, { root, ...options } = {}) => {
    try {
      return await searchInTree(String(root ?? ''), options);
    } catch (error) {
      return { ok: false, error: error.code === 'ENOENT' ? 'That folder is not there any more.' : error.message };
    }
  });
  ipcMain.handle('files:replace', async (_e, { root, files, ...options } = {}) => {
    try {
      return await replaceInFiles(String(root ?? ''), options, Array.isArray(files) ? files : []);
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('files:read', async (_e, file) => {
    try {
      return await readTextFile(file);
    } catch (error) {
      return { ok: false, error: error.code === 'ENOENT' ? 'That file is not there any more.' : error.message };
    }
  });

  /**
   * Which of these are files. Asked by the terminal before it underlines a path,
   * so only something that would open looks like it would. Capped, absolute
   * paths only, and the answer is a yes or no — nothing about what is inside.
   */
  ipcMain.handle('files:which', async (_e, paths) => {
    const wanted = (Array.isArray(paths) ? paths : []).slice(0, 50).filter((one) => typeof one === 'string' && path.isAbsolute(one));
    const found = await Promise.all(
      wanted.map((one) => fs.promises.stat(one).then((stat) => (stat.isFile() ? one : null), () => null)),
    );
    return found.filter(Boolean);
  });

  ipcMain.handle('files:write', async (_e, { file, text, expectedMtimeMs = null, force = false }) => {
    try {
      return await writeTextFile(file, text, { expectedMtimeMs, force });
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.on('files:watch', (_e, { file, mtimeMs }) => fileWatcher?.watch(file, mtimeMs ?? 0));
  ipcMain.on('files:unwatch', (_e, { file }) => fileWatcher?.forget(file));
  // The tree, as opposed to a file that is open in the editor. A folder a panel
  // is showing has to notice a file appearing, being renamed or going away —
  // which the per-file poll cannot see, because it only knows about files
  // somebody already opened.
  ipcMain.on('files:watch-tree', (_e, root) => watchTree(windowIdOf(_e), root));
  ipcMain.on('files:unwatch-tree', (_e, root) => releaseTree(windowIdOf(_e), root));
  ipcMain.on('files:reveal', (_e, file) => shell.showItemInFolder(file));

  /*
   * Changing the tree. Each answers `{ ok, path }` or `{ ok: false, error }`
   * in words the tree can show. Nothing here overwrites anything, and delete
   * is a move to the Trash, which the person can undo from there.
   */
  const changing = (work) => async (_e, args) => {
    try {
      return await work(args ?? {});
    } catch (error) {
      return { ok: false, error: friendlyFileError(error) };
    }
  };
  ipcMain.handle('files:rename', changing(({ from, to }) => renamePath(from, to)));
  ipcMain.handle('files:move', changing(({ from, dir }) => moveInto(from, dir)));
  ipcMain.handle('files:create', changing(({ dir, name, kind }) => createEntry(dir, name, kind === 'folder' ? 'folder' : 'file')));
  ipcMain.handle('files:duplicate', changing(({ file }) => duplicatePath(file)));

  /*
   * Copying files, and pasting them into a folder.
   *
   * The list goes on the system clipboard in every shape that is read for
   * files: Finder's own list on macOS, the standard list of file URLs that
   * Linux desktops and most apps read, and the paths as plain text for
   * anything else. So what is copied here pastes in Finder, and what is copied
   * in Finder pastes here. One write, so the three can never disagree.
   */
  const FINDER_FILES = 'electron application/osclipboard;format="NSFilenamesPboardType"';
  async function clipboardFiles() {
    const items = await clipboard.read().catch(() => []);
    for (const item of items) {
      if (item.types.includes(FINDER_FILES)) {
        const blob = await item.getType(FINDER_FILES);
        const found = readFilenamesPlist(await blob.text());
        if (found.length) return found;
      }
      if (item.types.includes('text/uri-list')) {
        const blob = await item.getType('text/uri-list');
        const found = (await blob.text()).split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.startsWith('file://'))
          .map((line) => { try { return fileURLToPath(line); } catch { return null; } })
          .filter(Boolean);
        if (found.length) return found;
      }
    }
    return [];
  }
  ipcMain.handle('files:copy', changing(async ({ paths }) => {
    const list = (Array.isArray(paths) ? paths : []).map(String).filter((one) => path.isAbsolute(one));
    if (!list.length) throw new Error('There is nothing to copy.');
    const shapes = {
      'text/plain': list.join('\n'),
      'text/uri-list': list.map((one) => pathToFileURL(one).href).join('\r\n'),
    };
    if (process.platform === 'darwin') shapes[FINDER_FILES] = new Blob([filenamesPlist(list)]);
    await clipboard.write([new ClipboardItem(shapes)]);
    return { ok: true, count: list.length };
  }));
  ipcMain.handle('files:clipboard', async () => {
    const there = [];
    for (const one of await clipboardFiles()) if (fs.existsSync(one)) there.push(one);
    return { ok: true, paths: there };
  });
  ipcMain.handle('files:paste', changing(async ({ dir }) => {
    const list = await clipboardFiles();
    if (!list.length) throw new Error('The clipboard has no files on it.');
    return copyInto(list, dir);
  }));
  ipcMain.handle(
    'files:trash',
    changing(async ({ file }) => {
      const target = String(file ?? '');
      if (!path.isAbsolute(target)) throw new Error('The path to delete must be a full path');
      await shell.trashItem(target);
      return { ok: true, path: target };
    }),
  );

  /*
   * Git, as one call with a name.
   *
   * The names are a fixed table rather than anything derived from the argument —
   * a renderer bug must not be able to reach a git subcommand nobody wrote a
   * handler for, and every one of these takes its arguments as an array that
   * never touches a shell.
   */
  /** How many changed files are still worth counting the lines of. See `status`. */
  const COUNTED_LIMIT = 2000;

  /** Conflicts in a working copy, fixed with the Claude the reviewer already runs. */
  const localConflicts = new LocalConflicts({
    claude: () => reviewService?.claude ?? null,
    language: () => reviewService?.engine?.language?.() ?? 'español',
  });
  const GIT = {
    root: (root) => git.repoRoot(root),
    // The checkouts a project's build names — a build pom's `../agent-ms` modules — each once.
    projectRepos: async (root) => ({ ok: true, repos: await projectRepos(root, git.repoRoot) }),
    status: async (root) => {
      const state = await git.status(root);
      if (!state.ok) return state;
      /*
       * Line counts, unless counting them is the slowest thing the panel does.
       *
       * `git diff --numstat` opens every changed file to count its lines: a
       * tenth of a millisecond each, which is nothing at forty files and most of
       * a second at eight thousand — twice, because staged and unstaged are two
       * diffs. And a working tree that big is usually one being written to, so
       * that cost is paid again every time anything changes. Past this many the
       * numbers go, and the panel says why rather than showing rows that have
       * lost their numbers for no reason.
       */
      if (state.files.length > COUNTED_LIMIT) {
        for (const file of state.files) {
          file.added = null;
          file.removed = null;
        }
        return { ...state, counted: false };
      }
      const [unstaged, staged] = await Promise.all([
        git.stat(root, { staged: false }),
        git.stat(root, { staged: true }),
      ]);
      // A file's line counts live in whichever diff it is actually in.
      for (const file of state.files) {
        const counts = staged[file.path] ?? unstaged[file.path] ?? null;
        file.added = counts?.added ?? null;
        file.removed = counts?.removed ?? null;
      }
      return { ...state, counted: true };
    },
    graph: async (root, { limit = 200 } = {}) => {
      const result = await git.log(root, { limit });
      if (!result.ok) return result;
      const { rows, width } = layoutGraph(result.commits);
      // The lane belongs beside its commit, not in a parallel array the renderer
      // has to keep lined up.
      return {
        ok: true,
        width,
        commits: result.commits.map((commit, index) => ({ ...commit, ...rows[index] })),
      };
    },
    refs: (root) => git.refs(root),
    compare: (root, { a, b }) => git.compare(root, a, b),
    commitFiles: (root, { sha }) => git.commitFiles(root, sha),
    // What Push would send, for the confirmation before it.
    outgoing: (root, options) => git.outgoing(root, options ?? {}),
    fetchQuietly: (root) => git.fetchQuietly(root),
    blame: (root, { file }) => git.blame(root, file),
    head: (root) => git.head(root),
    diff: (root, options) => git.diff(root, options ?? {}),
    'show-file': (root, options) => git.showFile(root, options ?? {}),
    'stage-content': (root, options) => git.stageContent(root, options ?? {}),
    stage: (root, { paths }) => git.stage(root, paths),
    unstage: (root, { paths }) => git.unstage(root, paths),
    commit: (root, { message, amend, expect }) => git.commit(root, message, { amend, expect: typeof expect === 'string' ? expect : null }),
    push: (root, options) => git.push(root, options ?? {}),
    pull: (root, options) => git.pull(root, options ?? {}),
    fetch: (root) => git.fetch(root),
    checkout: (root, { ref }) => git.checkout(root, ref),
    createBranch: (root, { name, from }) => git.createBranch(root, name, from),
    renameBranch: (root, { from, to }) => git.renameBranch(root, from, to),
    trackRemote: (root, { remote, local }) => git.trackRemote(root, remote, local),
    deleteBranch: (root, { name, force }) => git.deleteBranch(root, name, { force }),
    merge: (root, { ref }) => git.merge(root, ref),
    rebase: (root, { ref }) => git.rebase(root, ref),
    // What git never had goes to the Trash, not away.
    discard: (root, { paths }) => git.discard(root, Array.isArray(paths) ? paths : [], { remove: (full) => shell.trashItem(full) }),
    abortOperation: (root) => git.abortOperation(root),
    continueOperation: (root) => git.continueOperation(root),
    abortMerge: async (root) => {
      const result = await git.abortMerge(root);
      if (result.ok) localConflicts.discard(root);
      return result;
    },
    /*
     * A merge stopped on conflicts in this working copy: what happened and a
     * proposal (reads only), the proposal carried out and staged, and the merge
     * commit once nothing is left in conflict.
     */
    // Read again when a resolved file was edited since (by hand, staged or not): the per-file review says what is there now.
    conflictsJob: async (root) => ({ ok: true, job: await localConflicts.fresh(root) }),
    conflictsAnalyze: async (root) => ({ ok: true, job: await localConflicts.analyze(root) }),
    conflictsResolve: async (root, { note }) => ({ ok: true, job: await localConflicts.resolve(root, { note: String(note ?? '').slice(0, 2000) }) }),
    // One resolved file back to Claude with what is wrong with it; the others stay as they are.
    conflictsRedoFile: async (root, { path: file, note }) => ({ ok: true, job: await localConflicts.redoFile(root, { path: String(file ?? ''), note: String(note ?? '').slice(0, 2000) }) }),
    // Files Claude created while redoing one: removed (all, or the ones picked), or kept and no longer listed.
    conflictsRemoveCreated: async (root, { paths } = {}) => ({ ok: true, job: await localConflicts.removeCreated(root, { paths: Array.isArray(paths) ? paths.map(String) : null }) }),
    conflictsKeepCreated: (root) => ({ ok: true, job: localConflicts.keepCreated(root) }),
    conflictsCancel: (root) => ({ ok: localConflicts.cancel(root) }),
    conflictsDiscard: (root) => ({ ok: localConflicts.discard(root) }),
    concludeMerge: (root) => localConflicts.conclude(root),
    revert: (root, { sha }) => git.revertCommit(root, sha),
    stash: (root, { message }) => git.stashPush(root, message),
    stashPop: (root, { ref }) => git.stashPop(root, ref),
  };

  ipcMain.handle('git:call', async (_e, { name, root, args }) => {
    const handler = GIT[name];
    if (!handler) return { ok: false, error: `No such git action: ${name}` };
    if (!root) return { ok: false, error: 'No folder.' };
    try {
      const result = await handler(root, args ?? {});
      // The plain verbs come back as a run() result; give them all one shape.
      if (result && typeof result === 'object') return result;
      return { ok: true, value: result ?? null };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /**
   * Kubernetes, through kubectl.
   *
   * The same shape as `git:call` and for the same reason: one door, and a table
   * of names on this side of it rather than anything assembled from what was
   * asked. A panel names a verb; if the name is not here, nothing runs.
   *
   * Every one of these carries its own context. The app never runs
   * `use-context`, so looking at a cluster in a panel cannot change what the
   * person's own shell does anywhere else.
   */
  const KUBE = {
    contexts: (args) => kube.contexts(args),
    reachable: (args) => kube.reachable(args),
    resources: (args) => kube.resources(args),
    list: (args) => kube.offload('list', args),
    manifest: (args) => kube.manifest(args),
    object: (args) => kube.object(args),
    describe: (args) => kube.describe(args),
    logs: (args) => kube.logs(args),
    events: (args) => kube.offload('events', args),
    top: (args) => kube.top(args),
    summary: (args) => kube.offload('summary', args),
    topology: (args) => kube.offload('topology', args),
    can: (args) => kube.can(args),
    plan: (args) => kube.plan(args),
    brief: (args) => kube.brief(args),
    prometheus: (args) => kube.prometheus(args),
    promQuery: (args) => kube.promQuery(args),
    promNow: (args) => kube.promNow(args),
    remove: (args) => kube.remove(args),
    scale: (args) => kube.scale(args),
    restart: (args) => kube.restart(args),
    apply: (args) => kube.apply(args),
    configure: (args) => kube.configure(args),
    cordon: (args) => kube.cordon(args),
    cordonMany: (args) => kube.cordonMany(args),
    history: (args) => kube.history(args),
    rollback: (args) => kube.rollback(args),
    pause: (args) => kube.pause(args),
    suspend: (args) => kube.suspend(args),
    trigger: (args) => kube.trigger(args),
    removeContext: (args) => kube.removeContext(args),
    useContext: (args) => kube.useContext(args),
  };

  ipcMain.handle('kube:call', async (_e, { name, args } = {}) => {
    const handler = KUBE[name];
    if (!handler) return { ok: false, error: `No such Kubernetes action: ${name}` };
    try {
      return await handler(args ?? {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /**
   * Start something that keeps talking: a followed log, or a forwarded port.
   *
   * Its output is pushed to the window that asked, in the chunks it arrives in.
   * Nothing is buffered here — a log that has been running for an hour is the
   * panel's problem to bound, and it is the only one that knows how much of it
   * is worth keeping.
   */
  ipcMain.handle('kube:stream', async (event, { id, op, args } = {}) => {
    const windowId = windowIdOf(event);
    const streamId = String(id ?? '');
    if (!streamId) return { ok: false, error: 'A stream needs an id.' };

    let argv;
    try {
      argv =
        op === 'portForward'
          ? kube.forwardArgs(args ?? {})
          : op === 'watch'
            ? kube.watchArgs(args ?? {})
            : op === 'drain'
              ? kube.drainArgs(args ?? {})
              : kube.followArgs(args ?? {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }

    const sender = event.sender;
    const push = (channel, payload) => {
      if (!sender.isDestroyed()) sender.send(channel, payload);
    };

    /*
     * A forward is a record rather than a process: it says where it stands
     * (starting, up on which port, reconnecting, failed and why), and it is
     * started again on the same local port when its connection drops.
     */
    if (op === 'portForward') {
      kubeStreamOwners.set(streamId, windowId);
      try {
        return await kubeForwards.start(streamId, args ?? {}, {
          onChange: (forward) => push('kube:stream-data', { id: streamId, forward }),
          onEnd: (payload) => {
            kubeStreamOwners.delete(streamId);
            push('kube:stream-end', payload);
          },
        });
      } catch (error) {
        kubeStreamOwners.delete(streamId);
        return { ok: false, error: String(error?.message ?? error) };
      }
    }

    /*
     * A watch is turned into rows here rather than sent on raw.
     *
     * The API server has seventeen kilobytes to say about a pod whose restart
     * count went up by one, and the table has six columns. Shaping on this side
     * is the same decision as for lists, and it matters more here: a busy
     * namespace produces these continuously.
     */
    const kind = op === 'watch' ? String(args?.as || args?.kind || '') : null;
    let pending = '';
    const onData = (payload) => {
      if (op !== 'watch') return push('kube:stream-data', payload);
      const { lines, rest } = kube.wholeLines(pending + payload.text);
      pending = rest;
      const events = lines.map((line) => kube.watchRow(kind, line)).filter(Boolean);
      if (events.length) push('kube:stream-data', { id: payload.id, events });
    };

    kubeStreamOwners.set(streamId, windowId);
    return kubeStreams.start(streamId, argv, {
      onData,
      onEnd: (payload) => {
        kubeStreamOwners.delete(streamId);
        push('kube:stream-end', payload);
      },
    });
  });

  /**
   * Spring Boot: the applications under a folder, and running them.
   *
   * The same door as the others — a table of names — and the same rule: the
   * panel names an application it was told about and a configuration it filled
   * in, and the argv is assembled in `spring.js` from named parts. Reading the
   * actuator is loopback-only and from a fixed list of endpoints.
   */
  const configsFile = () => {
    if (!springConfigs) springConfigs = new spring.Configs(path.join(app.getPath('userData'), 'spring-boot.json'));
    return springConfigs;
  };
  /*
   * Every call names the folder the panel was opened on, and the renderer —
   * not the panel — is what puts it there. A run, an application or a
   * configuration outside that folder is not this panel's to see or touch.
   */
  const rootOf = (args) => {
    const root = String(args?.root ?? '');
    if (!root || !path.isAbsolute(root)) throw new Error('A folder is needed');
    return root;
  };
  const under = (dir, root) => dir === root || dir.startsWith(`${root}${path.sep}`);
  /*
   * An application this folder may touch: one under it, or one its build
   * imports from beside it (`<module>../x</module>`) — found by this side's own
   * discovery, never because a panel named it.
   */
  const reachable = async (dir, root) => {
    if (under(dir, root)) return true;
    const found = (await projectsIn(root)).apps.some((candidate) => candidate.dir === dir);
    return found || (await projectsIn(root, { fresh: true })).apps.some((candidate) => candidate.dir === dir);
  };
  const runOr = (id, root) => {
    const run = springRuns.get(String(id ?? ''));
    if (!run || !spring.underRoot(run, root)) throw new Error('That run is not known — it may have been forgotten');
    return run;
  };
  /** The applications under a folder, as last found — walked again when that is more than a minute old. */
  const projectsIn = async (root, { fresh = false } = {}) => {
    const held = springProjects.get(root);
    if (!fresh && held && Date.now() - held.at < SPRING_PROJECTS_TTL) return held.value;
    const value = await spring.projects(root);
    springProjects.set(root, { at: Date.now(), value });
    return value;
  };
  const SPRING = {
    projects: async (args = {}) => projectsIn(rootOf(args), { fresh: true }),
    jdks: () => spring.jdks(),
    configs: async (args = {}) => {
      const root = rootOf(args);
      // Its own, and those of the applications its build imports from beside it.
      const imported = new Set((await projectsIn(root)).apps.map((candidate) => candidate.dir));
      const all = configsFile().forRoot('');
      return { ok: true, configs: Object.fromEntries(Object.entries(all).filter(([dir]) => under(dir, root) || imported.has(dir))) };
    },
    saveConfig: async (args = {}) => {
      const root = rootOf(args);
      const dir = String(args.app ?? '');
      if (!dir || !(await reachable(dir, root))) throw new Error('That application is not under this folder');
      return { ok: true, config: configsFile().save(dir, args.config ?? {}) };
    },
    runs: (args = {}) => ({ ok: true, runs: springRuns.list(rootOf(args)) }),
    output: (args = {}) => {
      const run = runOr(args.id, rootOf(args));
      return { ok: true, ...springRuns.output(run.id) };
    },
    start: async (args = {}) => {
      const root = rootOf(args);
      /*
       * The application is what this side found under the folder, looked up by
       * its dir — never the object the panel sent. A panel is untrusted by
       * design, and an object it could shape is an executable it could choose.
       */
      const dir = String(args.app?.dir ?? '');
      if (!dir || !(await reachable(dir, root))) throw new Error('That application is not under this folder');
      let application = (await projectsIn(root)).apps.find((candidate) => candidate.dir === dir);
      if (!application) application = (await projectsIn(root, { fresh: true })).apps.find((candidate) => candidate.dir === dir);
      if (!application) throw new Error('That application is no longer under this folder');
      // The JDK is chosen here, from the machine's own list, by the version the
      // project asks for — or the one the configuration names.
      const list = (await spring.jdks()).jdks;
      const config = args.config && typeof args.config === 'object' ? args.config : {};
      const named = config.jdk ? list.find((candidate) => candidate.home === String(config.jdk)) : null;
      // Then Project Structure's: the module's SDK, or the project's.
      const structureRoot = projectStructure.rootOf(dir) ?? root;
      const sdkHome = projectStructure.sdkFor(structureRoot, dir);
      const fromStructure = sdkHome ? list.find((candidate) => candidate.home === sdkHome) ?? (fs.existsSync(path.join(sdkHome, 'bin', 'java')) ? { home: sdkHome, name: path.basename(sdkHome), version: '' } : null) : null;
      const chosen = named ?? fromStructure ?? spring.chooseJdk(list, application.javaVersion);
      const id = randomUUID();
      const started = await springRuns.start({ id, root, app: application, config, jdk: chosen, debug: args.debug === true });
      return { ok: true, run: started };
    },
    stop: (args = {}) => springRuns.stop(runOr(args.id, rootOf(args)).id),
    forget: (args = {}) => {
      const root = rootOf(args);
      const run = springRuns.get(String(args.id ?? ''));
      // Already gone — forgotten from another panel — is the state asked for.
      if (!run) return { ok: true };
      if (!spring.underRoot(run, root)) throw new Error('That run is not known — it may have been forgotten');
      const gone = spring.summary(run);
      const result = springRuns.forget(run.id);
      // Every panel drops it, not only the one that asked.
      if (result.ok) send('spring:state', { ...gone, forgotten: true });
      return result;
    },
    /*
     * Read on a port the application itself printed, and only while it is up.
     * A port from the configuration is a number somebody wrote in a file, and
     * a file in a folder is not a reason to send a request to a port.
     */
    readable: (run) => {
      const s = spring.summary(run);
      if (s.status !== 'up' || !s.portFromLog) throw new Error('The actuator can be read once the application is up');
      return s;
    },
    actuator: async (args = {}) => {
      const run = runOr(args.id, rootOf(args));
      const url = spring.actuatorUrl(SPRING.readable(run), String(args.endpoint ?? ''), args.name ? String(args.name) : '');
      return spring.fetchJson(url);
    },
    setLogLevel: async (args = {}) => {
      const run = runOr(args.id, rootOf(args));
      const summary = SPRING.readable(run);
      const wanted = String(args.level ?? '').toUpperCase();
      if (wanted !== 'NULL' && !spring.LEVELS.has(wanted)) throw new Error(`"${args.level}" is not a log level`);
      const url = spring.actuatorUrl(summary, 'loggers', String(args.logger ?? ''));
      return spring.fetchJson(url, { method: 'POST', body: { configuredLevel: wanted === 'NULL' ? null : wanted } });
    },
    brief: (args = {}) => {
      const run = runOr(args.id, rootOf(args));
      const held = springRuns.output(run.id);
      const text = held.lines.map((line) => line.text).join('\n') + (held.rest ? `\n${held.rest}` : '');
      return spring.brief(run, text, { focus: typeof args.focus === 'string' ? args.focus.slice(0, 600) : '' });
    },
  };

  /**
   * Code Reviewer. One door, a table of verbs on the other side of it; the
   * panel names repositories, PRs and findings, never paths or commands.
   */
  /**
   * Teams: one connection, many senders.
   *
   * Its verbs are the panel's; the one other extensions use is `send`, and they
   * reach it through the app rather than through this channel — a panel cannot
   * name another extension's service, and should not be able to.
   */
  /** Remote: the phone's server, one door for its panel. */
  ipcMain.handle('remote:call', async (_e, { name, args } = {}) => {
    if (!remoteServer) return { ok: false, error: 'Remote could not start in this app; restart Smart Terminal and look at the log.' };
    try {
      const handler = REMOTE_VERBS[String(name ?? '')];
      if (!handler) return { ok: false, error: `No such Remote action: ${name}` };
      return (await handler(remoteServer, args ?? {})) ?? { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /** A window of another computer: its calls, answered over there (remote-client.js). */
  ipcMain.handle('remote-machine:invoke', (event, channel, args) => {
    if (!remoteClient?.owns(event.sender.id)) throw new Error('Not a window of another computer.');
    return remoteClient.invoke(event.sender.id, String(channel), Array.isArray(args) ? args : []);
  });
  ipcMain.on('remote-machine:send', (event, channel, args) => {
    if (remoteClient?.owns(event.sender.id)) remoteClient.send(event.sender.id, String(channel), Array.isArray(args) ? args : []);
  });

  /** Computers: this one's links to the person's other computers, pairing, and whether they may control it. */
  ipcMain.handle('computers:call', async (_e, { name, args } = {}) => {
    if (!deviceLinks) return { ok: false, error: 'Links to your other computers could not start on this one.' };
    const a = args ?? {};
    try {
      switch (name) {
        case 'status':
          return { ok: true, ...computersStatus() };
        case 'pair':
          return { ok: true, pairing: await deviceLinks.pair(String(a.peerId ?? '')) };
        case 'confirm':
          deviceLinks.confirmPairing(String(a.id ?? ''));
          return { ok: true };
        case 'cancel':
          deviceLinks.cancelPairing(String(a.id ?? ''));
          return { ok: true };
        case 'wait':
          deviceLinks.waitForPairing();
          return { ok: true };
        case 'stopWaiting':
          deviceLinks.stopWaiting();
          return { ok: true };
        case 'forget':
          return { ok: deviceLinks.forget(String(a.key ?? '')) };
        case 'rename':
          return { ok: deviceLinks.rename(String(a.key ?? ''), a.label) };
        case 'allowControl':
          deviceLinks.setAllowControl(a.on === true);
          return { ok: true };
        case 'openRemote':
          return await remoteClient.open(String(a.key ?? ''));
        case 'endControl':
          // From in front of this computer: one that controls it, or every one.
          if (a.windowId) remoteHost?.viewers.get(String(a.windowId))?.link.close('Stopped from that computer.');
          else remoteHost?.closeAll('Stopped from that computer.');
          return { ok: true };
        default:
          return { ok: false, error: `Unknown: ${name}` };
      }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  ipcMain.handle('org:call', async (_e, { name, args } = {}) => {
    if (!orgService) return { ok: false, error: 'The organization service is not running.' };
    const handler = Object.prototype.hasOwnProperty.call(ORG_VERBS, String(name)) ? ORG_VERBS[name] : null;
    if (!handler) return { ok: false, error: `No such organization action: ${name}` };
    try {
      return await handler(orgService, args ?? {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  ipcMain.handle('teams:call', async (_e, { name, args } = {}) => {
    if (!teamsService) return { ok: false, error: 'Teams is not running.' };
    try {
      const handler = TEAMS_VERBS[String(name ?? '')];
      if (!handler) return { ok: false, error: `No such Teams action: ${name}` };
      return (await handler(teamsService, args ?? {})) ?? { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /** Jenkins: a table of verbs on the other side of one door, like Teams. */
  ipcMain.handle('jenkins:call', async (_e, { name, args } = {}) => {
    if (!jenkinsService) return { ok: false, error: 'Jenkins is not running.' };
    if (name === 'followLog' && typeof args?.id === 'string') {
      if (jenkinsLogOwners.size > 500) jenkinsLogOwners.clear();
      jenkinsLogOwners.set(args.id, _e.sender.id);
    }
    return jenkinsService.call(String(name ?? ''), args ?? {});
  });

  /** Timelogbook: the same single door. The key never crosses it. */
  ipcMain.handle('tasks:call', async (_e, { name, args } = {}) => {
    if (!tasksService) return { ok: false, error: 'Tasks is not running: Timelogbook could not start.' };
    return tasksService.call(String(name ?? ''), args ?? {});
  });
  ipcMain.handle('timelogbook:call', async (_e, { name, args } = {}) => {
    if (!timelogbookService) return { ok: false, error: 'Timelogbook is not running.' };
    return timelogbookService.call(String(name ?? ''), args ?? {});
  });

  /** Kubrik OS: the same single door. The key never crosses it. */
  ipcMain.handle('kubrik:call', async (_e, { name, args } = {}) => {
    if (!kubrikService) return { ok: false, error: 'Kubrik OS is not running.' };
    return kubrikService.call(String(name ?? ''), args ?? {});
  });

  /** Databases: the same one door. Every verb is named on the other side of it. */
  ipcMain.handle('rdb:call', async (_e, { name, args } = {}) => {
    if (!rdbService) return { ok: false, error: 'Databases is not running.' };
    return rdbService.call(String(name ?? ''), args ?? {});
  });

  /** Port Forward: saved forwards the app keeps running. The same one door. */
  /*
   * Docker, for the Services window: compose projects, containers, images,
   * networks and volumes, through the docker CLI. One table of verbs; a name
   * not in it does not run.
   */
  /*
   * One answer for every panel that asks within two seconds: three folders
   * with Services open were three sets of docker processes on the same beat.
   */
  let dockerOverview = null;
  const sharedOverview = () => {
    if (dockerOverview && Date.now() - dockerOverview.at < 2000) return dockerOverview.promise;
    const promise = docker.overview();
    dockerOverview = { at: Date.now(), promise };
    promise.then((answer) => { if (!answer?.ok) dockerOverview = null; }, () => { dockerOverview = null; });
    return promise;
  };
  const forgetOverview = (promise) => promise.finally(() => { dockerOverview = null; });
  const DOCKER = {
    overview: () => sharedOverview(),
    images: () => docker.images(),
    networks: () => docker.networks(),
    volumes: () => docker.volumes(),
    inspect: (args) => docker.inspect(args),
    logs: (args) => docker.logs(args),
    containerAction: (args) => forgetOverview(docker.containerAction(args)),
    composeAction: (args) => forgetOverview(docker.composeAction(args)),
    removeImage: (args) => forgetOverview(docker.removeImage(args)),
    removeVolume: (args) => forgetOverview(docker.removeVolume(args)),
    removeNetwork: (args) => forgetOverview(docker.removeNetwork(args)),
    prune: (args) => forgetOverview(docker.prune(args)),
    shellCommand: (args) => docker.shellCommand(args),
  };
  ipcMain.handle('docker:call', async (_e, { name, args } = {}) => {
    const handler = DOCKER[name];
    if (!handler) return { ok: false, error: `No such Docker action: ${name}` };
    try {
      return await handler(args ?? {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /** Remote Control: another computer's screen. The same one door; addresses and passwords stay on this side of it. */
  ipcMain.handle('rc:call', async (_e, { name, args } = {}) => {
    if (!rcService) return { ok: false, error: 'Remote Control is not running.' };
    return rcService.call(String(name ?? ''), args ?? {}, _e.sender.id);
  });

  ipcMain.handle('pf:call', async (_e, { name, args } = {}) => {
    if (!pfService) return { ok: false, error: 'Port Forward is not running.' };
    return pfService.call(String(name ?? ''), args ?? {});
  });

  ipcMain.handle('review:call', async (_e, { name, args } = {}) => {
    if (!reviewService) return { ok: false, error: 'The Code Reviewer is not running.' };
    return reviewService.call(String(name ?? ''), args ?? {});
  });

  /*
   * JavaScript and TypeScript applications of a folder. The folder is the
   * renderer's to name (the panel's own), and an application is only ever one
   * this side found under it.
   */
  const jsAppOf = (root, id) => {
    const found = jsApps.discover(root);
    const app = [...found.apps, ...found.others].find((one) => one.id === String(id ?? ''));
    if (!app) throw new Error('That application is not under this folder.');
    return app;
  };
  const JS = {
    discover: (args = {}) => jsApps.discover(rootOf(args)),
    configs: (args = {}) => {
      const root = rootOf(args);
      return { ok: true, configs: jsConfigsFile().forDirs((dir) => under(dir, root)) };
    },
    saveConfig: (args = {}) => {
      const app = jsAppOf(rootOf(args), args.app);
      return { ok: true, config: jsConfigsFile().save(app.id, args.config ?? {}) };
    },
    runs: (args = {}) => ({ ok: true, runs: jsRuns.list(rootOf(args)) }),
    output: (args = {}) => {
      const root = rootOf(args);
      const run = jsRuns.list(root).find((one) => one.id === String(args.id ?? ''));
      if (!run) throw new Error('No such run here.');
      return { ok: true, ...jsRuns.output(run.id) };
    },
    start: async (args = {}) => {
      const app = jsAppOf(rootOf(args), args.app);
      const config = { ...jsConfigsFile().get(app.id), ...(args.config && typeof args.config === 'object' ? args.config : {}) };
      return { ok: true, run: await jsRuns.start(app, config) };
    },
    stop: (args = {}) => {
      const run = jsRuns.list(rootOf(args)).find((one) => one.id === String(args.id ?? ''));
      if (!run) throw new Error('No such run here.');
      return jsRuns.stop(run.id);
    },
    forget: (args = {}) => {
      const run = jsRuns.list(rootOf(args)).find((one) => one.id === String(args.id ?? ''));
      if (!run) throw new Error('No such run here.');
      return jsRuns.forget(run.id);
    },
  };
  ipcMain.handle('js:call', async (_e, { name, args } = {}) => {
    const handler = JS[name];
    if (!handler) return { ok: false, error: `No such JavaScript action: ${name}` };
    try {
      return await handler(args ?? {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  ipcMain.handle('spring:call', async (_e, { name, args } = {}) => {
    const handler = name === 'readable' ? null : SPRING[name];
    if (!handler) return { ok: false, error: `No such Spring Boot action: ${name}` };
    try {
      return await handler(args ?? {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /**
   * Helm, which is a different tool answering a different question.
   *
   * Its own channel rather than a corner of the Kubernetes one: a release is
   * not a thing in a cluster, it is a record of what was installed, and the
   * verbs are historical — what changed, what were the values, put it back.
   */
  const HELM = {
    version: () => helm.version(),
    releases: (args) => helm.releases(args),
    history: (args) => helm.history(args),
    values: (args) => helm.values(args),
    manifest: (args) => helm.manifest(args),
    notes: (args) => helm.notes(args),
    rollback: (args) => helm.rollback(args),
    uninstall: (args) => helm.uninstall(args),
  };

  ipcMain.handle('helm:call', async (_e, { name, args } = {}) => {
    const handler = HELM[name];
    if (!handler) return { ok: false, error: `No such Helm action: ${name}` };
    try {
      return await handler(args ?? {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  /**
   * Maven and Gradle, read rather than run.
   *
   * Reading only. Nothing here runs a build: a build runs in a real terminal
   * the app opens under the panel, from a command line the app writes. The
   * one thing that does spawn a process is asking Gradle what its tasks are,
   * which is the only way to know, and is cached until a build file changes.
   */
  const BUILD = {
    root: (args) => buildTools.root(args),
    project: (args) => buildTools.project(args),
    tasks: (args) => buildTools.gradleTasks(String(args?.root ?? ''), { force: Boolean(args?.force) }),
    dependencies: (args) => buildTools.gradleDependencies(String(args?.root ?? ''), args),
    // An Angular workspace: its projects, their targets and configurations, the scripts, the package manager.
    angular: (args) => angularWorkspace.read({ root: String(args?.root ?? '') }),
  };

  ipcMain.handle('build:call', async (_e, { name, args } = {}) => {
    const handler = BUILD[name];
    if (!handler) return { ok: false, error: `No such build action: ${name}` };
    try {
      return await handler(args ?? {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  });

  ipcMain.handle('kube:stream-stop', (_e, id) => {
    kubeStreamOwners.delete(String(id ?? ''));
    const forward = kubeForwards.stop(String(id ?? ''));
    return { ok: kubeStreams.stop(String(id ?? '')) || forward };
  });

  /** The forwards these ids name, as they stand — for a panel whose frame was rebuilt. */
  ipcMain.handle('kube:forwards', (_e, ids) => ({ ok: true, forwards: kubeForwards.list(Array.isArray(ids) ? ids.map(String) : []) }));

  /*
   * Open a forward in the browser. Only ever `http://localhost:<the port it
   * got>` — the panel names a forward, never an address, so it cannot use this
   * to open anything else.
   */
  ipcMain.handle('kube:forward-open', async (_e, id) => {
    const forward = kubeForwards.get(String(id ?? ''));
    if (!forward?.port || forward.state !== 'up') return { ok: false, error: 'That forward is not up.' };
    await shell.openExternal(`http://localhost:${forward.port}/`);
    return { ok: true };
  });

  ipcMain.handle('db:sessions', (_e, options) => db.listSessions(options || {}));
  ipcMain.handle('db:session-sizes', (_e, ids) => db.sessionSizes(Array.isArray(ids) ? ids : []));
  ipcMain.handle('db:session', (_e, id) => db.getSession(id));
  ipcMain.handle('db:handoffs', (_e, limit) => db.listHandoffs(limit || 100));

  /**
   * Bring a closed session back on a different account: file a copy of its
   * conversation under that account first, so the resume there has something to
   * find. Answers with where the copy landed, since the folder the conversation
   * belongs to is not always the one the session was last seen in.
   */
  ipcMain.handle('db:carry-over', (_e, { sessionId, profileId }) => {
    const row = db.getSession(sessionId);
    const target = profiles.exactly(profileId);
    if (!row || !target) return null;

    const cwd = row.lastCwd || row.startCwd;
    if (!row.claudeSessionId) return { claudeSessionId: null, cwd };

    const source = profiles.get(row.profileId);
    try {
      return context.carryOver({
        configDir: source?.configDir ?? null,
        cwd,
        claudeSessionId: row.claudeSessionId,
        targetConfigDir: target.configDir ?? null,
      });
    } catch (error) {
      // Nothing was saved for it, so there is no conversation to carry. The
      // session can still come back on that account — just without its thread.
      console.log(`[db] nothing to carry over for ${sessionId.slice(0, 8)}: ${error.message}`);
      return { claudeSessionId: null, cwd };
    }
  });
  ipcMain.handle('db:groups', (_e, options) => db.listGroups(options || {}));
  ipcMain.handle('db:recent-folders', (_e, limit) => db.recentFolders(limit || 8));

  /**
   * Groups belong to the workspace, not to a window. Every window is told about
   * every change so a group made in one is usable from all of them.
   */
  ipcMain.handle('groups:list', () => db.allGroups());
  ipcMain.on('groups:save', (event, groups) => {
    db.saveGroups(windowIdOf(event), groups);
    send('groups:changed', db.allGroups());
  });
  ipcMain.on('groups:forget', (_e, groupId) => {
    db.deleteGroup(groupId);
    send('groups:changed', db.allGroups());
  });

  /** Everything running anywhere, so a window can show what the others hold. */
  ipcMain.handle('sessions:roster', () => roster());

  /**
   * End a session from anywhere, including a window that is not this one. The pty
   * is killed here and the owning window is told, so its tab goes with it rather
   * than being left behind pointing at a dead process.
   */
  ipcMain.handle('sessions:stop', (_e, sessionId) => stopSession(sessionId));

  /** Work on another of the person's computers: the one door for it. */
  ipcMain.handle('remote-work:call', async (_e, { name, args } = {}) => {
    if (!remoteWork) return { ok: false, error: 'Work on other computers is not running.' };
    const verb = Object.hasOwn(REMOTE_WORK_VERBS, String(name)) ? REMOTE_WORK_VERBS[String(name)] : null;
    if (!verb) return { ok: false, error: `No such action: ${String(name).slice(0, 60)}` };
    try {
      return await verb(remoteWork, args && typeof args === 'object' ? args : {});
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).split('\n')[0].slice(0, 300) };
    }
  });
  ipcMain.on('window:focus', (_e, windowId) => {
    const win = windows.get(windowId);
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  ipcMain.handle('db:group-members', (_e, groupId) => db.groupMembers(groupId));
  ipcMain.handle('db:delete-group', (_e, groupId) => db.deleteGroup(groupId));
  /**
   * Where a session worked: its first and last folder, and every folder its
   * conversation was in. Read before it is deleted, while the transcript is
   * still there to read.
   */
  const foldersOf = (sessionId) => {
    const row = db.getSession(sessionId);
    const dirs = new Set([row?.startCwd, row?.lastCwd].filter(Boolean));
    for (const dir of cwdsInTranscript(context.transcriptFor(sessionId))) dirs.add(dir);
    return [...dirs];
  };
  const dropWorktrees = async (dirs) => {
    try {
      return await removeWorktrees({ dirs, stillUsed: db.sessionCwds() });
    } catch (error) {
      return { removed: [], kept: [], error: String(error?.message ?? error) };
    }
  };
  ipcMain.handle('db:delete-session', async (_e, sessionId) => {
    storageKept = null;
    const dirs = foldersOf(sessionId);
    const removed = db.deleteSession(sessionId);
    // Its saved conversation goes with it; nothing is left pointing at nothing.
    if (removed) {
      context.forget(sessionId);
      monitor?.forget(sessionId);
    }
    // And the worktrees it worked in, unless something else still needs them.
    const worktrees = removed ? await dropWorktrees(dirs) : { removed: [], kept: [] };
    return { removed, worktrees };
  });
  ipcMain.handle('db:clear-history', async (_e, options) => {
    storageKept = null;
    const finished = db.finishedSessionIds(options || {});
    const dirs = [...new Set(finished.flatMap(foldersOf))];
    const removed = db.clearHistory(options || {});
    // Their saved conversations go with them; nothing is left pointing at nothing.
    for (const id of removed) {
      context.forget(id);
      monitor?.forget(id);
    }
    const worktrees = removed.length ? await dropWorktrees(dirs) : { removed: [], kept: [] };
    return { removed: removed.length, worktrees };
  });
  ipcMain.handle('db:excerpts', (_e, { sessionId, query }) => db.searchInSession(sessionId, query));
  ipcMain.handle('db:store-transcript', (_e, { sessionId, enabled }) => {
    storageKept = null;
    db.updateSession(sessionId, { storeTranscript: enabled });
    context.setRecording(sessionId, enabled);
    if (!enabled) db.forgetTranscript(sessionId);
    else context.ingestInto(db, sessionId);
    return db.getSession(sessionId);
  });
  ipcMain.on('db:command-output', (_e, withCommands) => context.setCommandOutput(withCommands));
  ipcMain.on('db:record-default', (_e, enabled) => {
    recordByDefault = enabled;
  });
  ipcMain.on('db:retention', (_e, days) => retention?.setDays(days));
  /*
   * The storage card asks every fifteen seconds while it is open, and the
   * answer is an aggregate over every stored chunk — a scan of the biggest
   * table in the database. Kept for a little, and dropped by anything that
   * changes what is stored through this window.
   */
  ipcMain.handle('db:storage', () => {
    if (storageKept && Date.now() - storageKept.at < 60_000) {
      return { ...storageKept.stats, retention: retention?.last ?? null, retentionRunning: Boolean(retention?.running), compactOnQuit: Boolean(retention?.compactOnQuit) };
    }
    const stats = db.storageStats();
    const file = path.join(app.getPath('userData'), 'smart-terminal.db');
    let onDisk = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        onDisk += fs.statSync(file + suffix).size;
      } catch {
        /* the wal and shm files only exist while the database is open */
      }
    }
    storageKept = { at: Date.now(), stats: { ...stats, onDisk, snapshotBytes: context.diskUsage() } };
    return { ...storageKept.stats, retention: retention?.last ?? null, retentionRunning: Boolean(retention?.running), compactOnQuit: Boolean(retention?.compactOnQuit) };
  });

  ipcMain.handle('db:forget-all-transcripts', () => {
    storageKept = null;
    const removed = db.forgetAllTranscripts();
    for (const [id] of context.tracked) context.setRecording(id, false);
    // The saved JSONL copies are the other half of "stored"; leaving any behind
    // would mean the space never comes back. A session still recording will start
    // a fresh copy on its next turn, which is what recording means.
    const files = context.forgetAllExcept([]);
    return { entries: removed, snapshots: files };
  });
  ipcMain.handle('db:transcript', (_e, { sessionId, limit }) => db.readTranscript(sessionId, limit || 2000));
  ipcMain.on('db:cwd', (_e, { sessionId, cwd }) => db.updateSession(sessionId, { lastCwd: cwd }));
  ipcMain.on('db:resume-command', (_e, { sessionId, on }) => {
    db.updateSession(sessionId, { resumeCommand: on ? 1 : 0 });
  });

  ipcMain.on('db:rename', (_e, { sessionId, title }) => {
    db.updateSession(sessionId, { title });
    announceRoster();
  });
  ipcMain.on('db:end-session', (_e, { sessionId, exitCode }) => {
    liveSessions.delete(sessionId);
    adoptWaits.delete(sessionId);
    autopilot?.forget(sessionId);
    // Anything still queued for it would be delivered to nobody.
    db.dropMessagesFor(sessionId);
    screenBySession.delete(sessionId);
    lastOutputBySession.delete(sessionId);
    for (const [ptyId, owner] of sessionByPty) if (owner === sessionId) forgetPty(ptyId);
    db.endSession(sessionId, exitCode ?? null);
    announceRoster();
  });
  ipcMain.on('db:handoff', (_e, entry) => db.recordHandoff(entry));

  ipcMain.on('autopilot:screen', (_e, { sessionId, text }) => {
    // Kept for the message bridge too: the screen is the only place some questions
    // ever appear, and typing a message into one of those answers it instead.
    screenBySession.set(sessionId, text || '');
    autopilot.setScreen(sessionId, text);
  });

  ipcMain.handle('autopilot:set', (_e, { sessionId, on }) => {
    autopilot.set(sessionId, Boolean(on));
    return autopilot.isOn(sessionId);
  });

  ipcMain.on('window:new', () => createWindow());

  /**
   * Open the last window that was closed, exactly as it was.
   *
   * Closing a window has always kept its whole record — layout, panels,
   * sections, bounds — and killed its sessions. Bringing it back is therefore
   * the same act as bringing a window back at startup, which is code that
   * already exists and is already trusted: create the window under its own id,
   * and the renderer's own restore does the rest, conversations included.
   */
  ipcMain.on('window:reopen', () => {
    const found = db.lastClosedWindow([...windows.keys()]);
    if (!found) return;
    createWindow(found.id, found.bounds, found.kind);
  });

  /*
   * A project taken out into an IDE window of its own.
   *
   * The new window's workspace is written before the window exists, so it
   * boots straight into the project the way any window boots into what it had
   * — there is no "tell it what to open once it is up". What cannot be written
   * there — the unsaved edits, the running terminals — waits as a hand-over the
   * window takes once it has started. A project already in an IDE window is
   * not opened twice: that window comes to the front instead.
   */
  // What a folder is showing, for its project's session: the file in front and the ones open.
  ipcMain.on('ide:showing', (_e, { sessionId, active, open } = {}) => {
    if (typeof sessionId !== 'string' || !sessionId) return;
    ideShowing.set(sessionId, {
      active: typeof active === 'string' ? active : null,
      open: Array.isArray(open) ? open.filter((one) => typeof one === 'string').slice(0, 50) : [],
    });
  });

  ipcMain.handle('window:open-ide', (event, payload = {}) => {
    const from = windowIdOf(event);
    // One panel on its own — an extension's — or a project's IDE.
    const kind = payload.kind === 'panel' ? 'panel' : 'ide';
    if (!from || (kind === 'ide' && !payload.root) || !Array.isArray(payload.panels) || !payload.panels.length) return { ok: false, error: 'Nothing to take out.' };
    for (const [id, kind] of windowKinds) {
      if (payload.kind === 'panel') break;
      if (kind !== 'ide' || id === from) continue;
      const stored = db.loadWorkspace(id);
      if ((stored?.panels ?? []).some((panel) => panel?.kind === 'files' && panel.root === payload.root)) {
        const win = windows.get(id);
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore();
          win.focus();
        }
        return { ok: true, focused: true, windowId: id };
      }
    }
    const id = randomUUID();
    db.saveWorkspace(id, {
      layout: payload.layout,
      settings: payload.settings ?? {},
      activeLeaf: payload.activeLeaf ?? null,
      bounds: payload.bounds ?? null,
      groups: [],
      minimized: [],
      panels: payload.panels,
      sections: [],
    });
    db.setWindowKind(id, kind);
    holdHandoff(id, { from, buffers: payload.buffers ?? [], sessions: payload.sessions ?? [] });
    createWindow(id, payload.bounds ?? null, kind);
    return { ok: true, windowId: id };
  });

  /*
   * And back: the IDE window's project goes into the workbench window last in
   * front — or a new one when there is none — and the IDE window closes once
   * the workbench has taken it, not before, so its terminals are never left
   * with nobody to belong to.
   */
  /*
   * Running sessions moved between windows as tabs.
   *
   * Made for a window of another computer: it takes the sessions this
   * computer's own windows have open, and gives them back, the way a project
   * goes into an IDE window and back — the process never stops, its screen and
   * what it printed on the way go with it. The window that has a session is
   * the one that gives it: it holds the screen.
   */
  ipcMain.handle('window:sessions-elsewhere', (event) => {
    const me = windowIdOf(event);
    const out = [];
    for (const id of liveSessions) {
      const row = db.getSession(id);
      if (!row?.windowId || row.windowId === me || isRemoteWindow(row.windowId)) continue;
      const win = windows.get(row.windowId);
      if (!win || win.isDestroyed()) continue;
      out.push({ id, title: row.title ?? '', kind: row.kind, cwd: row.lastCwd || row.startCwd || '', windowId: row.windowId, window: win.getTitle() });
    }
    return out;
  });
  ipcMain.handle('window:take-sessions', (event, { sessionIds } = {}) => {
    const me = windowIdOf(event);
    if (!me || !Array.isArray(sessionIds) || !sessionIds.length) return { ok: false, error: 'Nothing to take.' };
    const byWindow = new Map();
    for (const id of sessionIds.map(String)) {
      const owner = db.getSession(id)?.windowId;
      if (!owner || owner === me || !windows.has(owner)) continue;
      byWindow.set(owner, [...(byWindow.get(owner) ?? []), id]);
    }
    if (!byWindow.size) return { ok: false, error: 'Those sessions are not open in a window here any more.' };
    for (const [owner, ids] of byWindow) {
      const win = windows.get(owner);
      if (win && !win.isDestroyed()) win.webContents.send('window:give', { sessionIds: ids, to: me });
    }
    return { ok: true };
  });
  ipcMain.handle('window:give-sessions', (event, { to, sessions } = {}) => {
    const from = windowIdOf(event);
    if (!from || !Array.isArray(sessions) || !sessions.length) return { ok: false, error: 'Nothing to move.' };
    // Back to where this computer's own work is: its workbench last in front.
    const target = to === 'workbench' ? lastWorkbenchWindow() : String(to ?? '');
    const local = Boolean(target && windows.has(target) && !windows.get(target).isDestroyed());
    const remote = isRemoteWindow(target) && Boolean(remoteHost?.connected(target));
    if (!target || target === from || (!local && !remote)) return { ok: false, error: 'That window is not open.' };
    holdHandoff(target, { from, buffers: [], sessions: sessions.map((one) => ({ ...one, panelId: '', slot: 'tab' })) });
    if (local) windows.get(target).webContents.send('window:handoff');
    else remoteHost.deliver(target, 'window:handoff');
    return { ok: true };
  });

  ipcMain.handle('window:return-ide', (event, payload = {}) => {
    const from = windowIdOf(event);
    if (!from || !Array.isArray(payload.panels) || !payload.panels.length) return { ok: false, error: 'Nothing to move back.' };
    const target = lastWorkbenchWindow();
    const deliver = (to) => holdHandoff(to, { from, closeFrom: true, panels: payload.panels, buffers: payload.buffers ?? [], sessions: payload.sessions ?? [] });
    if (target) {
      deliver(target);
      const win = windows.get(target);
      if (win.isMinimized()) win.restore();
      win.focus();
      win.webContents.send('window:handoff');
    } else {
      const id = randomUUID();
      deliver(id);
      createWindow(id, null, 'main');
    }
    return { ok: true };
  });

  ipcMain.handle('window:take-handoff', (event) => {
    const to = windowIdOf(event);
    const handoff = to ? handoffs.get(to) : null;
    if (!handoff) return null;
    handoffs.delete(to);
    // The terminals are this window's now: on record, in the routing, and what they printed on the way.
    const output = {};
    for (const session of handoff.sessions) {
      if (!session?.id) continue;
      db.updateSession(session.id, { windowId: to });
      if (!session.ptyId) continue;
      windowByPty.set(session.ptyId, to);
      const held = heldPtyOutput.get(session.ptyId) ?? [];
      heldPtyOutput.delete(session.ptyId);
      output[session.ptyId] = held.filter((one) => one.channel === 'pty:data').map((one) => one.payload.data).join('');
      // An exit that happened on the way still has to reach somebody.
      for (const one of held) if (one.channel !== 'pty:data') sendToPtyOwner(one.channel, one.payload);
    }
    if (handoff.closeFrom) {
      const win = windows.get(handoff.from);
      if (win && !win.isDestroyed()) {
        // Nothing of its own is left in it to ask about, and it is not coming back.
        closingWindows.add(handoff.from);
        db.forgetWindow(handoff.from);
        forgottenWindows.add(handoff.from);
        win.close();
      }
    }
    return { ...handoff, output };
  });
  ipcMain.handle('app:version', () => buildInfo);

  /*
   * The setup file: this computer's accounts, repositories, servers and
   * connections, sealed with a passphrase, and the same thing arriving.
   *
   * The renderer never holds the file. It names a passphrase and ticks boxes;
   * the text that was read, and what it opened to, stay here against the
   * window that asked, and what goes back is names and counts — a token never
   * crosses to a page. Both dialogs are the person's consent to that one path.
   */
  ipcMain.handle('setup:inventory', () => setupTransfer.inventory(setupDeps()));

  ipcMain.handle('setup:export', async (event, { passphrase, sections, files, settings } = {}) => {
    try {
      if (typeof passphrase !== 'string' || passphrase.length < setupBundle.MIN_PASSPHRASE) {
        throw new setupBundle.SetupError(`The passphrase needs at least ${setupBundle.MIN_PASSPHRASE} characters.`);
      }
      const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      // The place is asked for first: cancelling the dialog reads no token at all.
      const picked = await dialog.showSaveDialog(owner, {
        title: 'Export setup',
        defaultPath: path.join(app.getPath('documents'), `smart-terminal-${new Date().toISOString().slice(0, 10)}.stsetup`),
        filters: [{ name: 'Smart Terminal setup', extensions: ['stsetup'] }],
      });
      if (picked.canceled || !picked.filePath) return { ok: true, canceled: true };
      const { gathered, text } = await sealSetup({ passphrase, sections, files, settings });
      // Its mode from the first byte, then moved into place: it is sealed, and it is still nobody else's to read.
      const temp = `${picked.filePath}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temp, picked.filePath);
      } catch (error) {
        try { fs.rmSync(temp, { force: true }); } catch { /* it was never there */ }
        throw error;
      }
      return { ok: true, saved: true, name: path.basename(picked.filePath), counts: gathered.counts, left: gathered.left };
    } catch (error) {
      return { ok: false, error: setupWords(error) };
    }
  });

  /*
   * The same file, kept on the company's server instead of on a disk: sealed
   * here first, so what arrives there is something the server cannot read.
   */
  ipcMain.handle('setup:server', async () => {
    const overview = orgService?.overview();
    if (!overview?.signedIn) return { signedIn: false, server: '', kept: null, error: null };
    const server = setupServerName();
    try {
      return { signedIn: true, server, kept: await orgService.setupInfo(), error: null };
    } catch (error) {
      // A server from before this existed answers 404: there, the file is the only way, and nothing here offers otherwise.
      if (error?.status === 404) return { signedIn: false, server: '', kept: null, error: null };
      return { signedIn: true, server, kept: null, error: setupWords(error) };
    }
  });

  ipcMain.handle('setup:keep', async (_event, { passphrase, sections, files, settings } = {}) => {
    try {
      if (typeof passphrase !== 'string' || passphrase.length < setupBundle.MIN_PASSPHRASE) {
        throw new setupBundle.SetupError(`The passphrase needs at least ${setupBundle.MIN_PASSPHRASE} characters.`);
      }
      if (!orgService?.overview().signedIn) throw new setupBundle.SetupError('Sign in to your company\'s server first.');
      const { gathered, text } = await sealSetup({ passphrase, sections, files, settings });
      const kept = await orgService.putSetup(text);
      return { ok: true, saved: true, name: setupServerName(), kept, counts: gathered.counts, left: gathered.left };
    } catch (error) {
      return { ok: false, error: setupWords(error) };
    }
  });

  ipcMain.handle('setup:fetch', async (event) => {
    try {
      if (!orgService?.overview().signedIn) throw new setupBundle.SetupError('Sign in to your company\'s server first.');
      const kept = await orgService.getSetup();
      if (!kept?.sealed) throw new setupBundle.SetupError('There is no setup kept on the server.');
      const header = setupBundle.readHeader(kept.sealed);
      const sender = event.sender;
      if (!setupPending.has(sender.id)) sender.once('destroyed', () => setupPending.delete(sender.id));
      setupPending.set(sender.id, { text: kept.sealed, payload: null });
      return { ok: true, name: setupServerName(), createdAt: header.createdAt, app: header.app, platform: header.platform };
    } catch (error) {
      return { ok: false, error: setupWords(error) };
    }
  });

  ipcMain.handle('setup:unkeep', async () => {
    try {
      await orgService?.dropSetup();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: setupWords(error) };
    }
  });

  ipcMain.handle('setup:pick', async (event) => {
    try {
      const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const picked = await dialog.showOpenDialog(owner, {
        title: 'Import setup',
        properties: ['openFile'],
        filters: [{ name: 'Smart Terminal setup', extensions: ['stsetup'] }, { name: 'All files', extensions: ['*'] }],
      });
      if (picked.canceled || !picked.filePaths[0]) return { ok: true, canceled: true };
      const file = picked.filePaths[0];
      if (fs.statSync(file).size > setupBundle.MAX_FILE_BYTES) throw new setupBundle.SetupError('That file is too big to be a setup file.');
      const text = fs.readFileSync(file, 'utf8');
      const header = setupBundle.readHeader(text);
      const sender = event.sender;
      if (!setupPending.has(sender.id)) sender.once('destroyed', () => setupPending.delete(sender.id));
      setupPending.set(sender.id, { text, payload: null });
      return { ok: true, name: path.basename(file), createdAt: header.createdAt, app: header.app, platform: header.platform };
    } catch (error) {
      return { ok: false, error: setupWords(error) };
    }
  });

  ipcMain.handle('setup:unlock', async (event, { passphrase } = {}) => {
    try {
      const pending = setupPending.get(event.sender.id);
      if (!pending) throw new setupBundle.SetupError('Choose the setup file again.');
      const opened = await setupBundle.open(pending.text, passphrase);
      pending.payload = opened.payload;
      return { ok: true, preview: setupTransfer.preview(opened.payload, setupDeps()) };
    } catch (error) {
      return { ok: false, error: setupWords(error) };
    }
  });

  ipcMain.handle('setup:apply', async (event, { sections } = {}) => {
    try {
      const pending = setupPending.get(event.sender.id);
      if (!pending?.payload) throw new setupBundle.SetupError('Choose the setup file again.');
      const sender = event.sender;
      const done = await setupTransfer.apply(
        pending.payload,
        { sections: Array.isArray(sections) ? sections.map(String) : setupTransfer.SECTIONS },
        setupDeps(),
        (step) => { if (!sender.isDestroyed()) sender.send('setup:progress', step); },
      );
      setupPending.delete(sender.id);
      // Accounts may have arrived with folders that did not exist a moment ago, and forwards with them.
      invalidateAuthCache();
      if (done.result.forwards) pfService?.emit({ type: 'changed' });
      return { ok: true, result: done.result, settings: done.settings };
    } catch (error) {
      return { ok: false, error: setupWords(error) };
    }
  });

  ipcMain.on('setup:forget', (event) => setupPending.delete(event.sender.id));

  /*
   * Updates. Every one of these answers with the whole state rather than with
   * the result of the one thing it did, so the panel never has to reconcile a
   * reply against a broadcast that arrived first.
   */
  ipcMain.handle('updates:state', () => updates?.snapshot() ?? null);
  ipcMain.handle('updates:check', (_e, options) => updates?.check(options ?? {}) ?? null);
  ipcMain.handle('updates:download', () => updates?.download() ?? null);
  ipcMain.handle('updates:install', () => updates?.install() ?? null);
  ipcMain.handle('updates:skip', () => updates?.skip() ?? null);
  ipcMain.handle('updates:configure', (_e, options) => updates?.configure(options ?? {}) ?? null);
  ipcMain.on('updates:cancel', () => updates?.cancel());
  ipcMain.on('updates:open-log', () => {
    if (updates) shell.openPath(updates.logPath());
  });
  /*
   * The dock's number: how many things are waiting on you, as the renderer counts them.
   * It needs no permission from the system, which is why it is here beside the
   * notifications that may be refused.
   */
  ipcMain.handle('app:set-badge', (_e, count) => {
    const n = Math.max(0, Math.min(999, Math.floor(Number(count) || 0)));
    if (process.platform === 'darwin') app.dock?.setBadge(n ? String(n) : '');
    else app.setBadgeCount(n);
  });
  ipcMain.handle('system:homedir', () => os.homedir());
  ipcMain.handle('system:paths', () => ({ home: os.homedir(), accountsRoot: accountsRoot() }));
  /*
   * A picture or a video a window of another computer shows, read here: the
   * media protocol there asks for it over the link. One piece at a time, at
   * most 8 MB, so a film is played as it is asked for and never sent whole.
   */
  ipcMain.handle('media:fetch', async (_e, { url, range } = {}) => {
    const file = mediaPathFrom(String(url ?? ''));
    if (!file) return { status: 400, headers: {}, body: null };
    let asked = range ? String(range) : null;
    if (!asked) {
      try {
        if (fs.statSync(file).size > MEDIA_PIECE) asked = `bytes=0-${MEDIA_PIECE - 1}`;
      } catch { /* the answer says it is not there */ }
    } else {
      const m = /^bytes=(\d+)-(\d*)$/.exec(asked);
      if (m && (!m[2] || Number(m[2]) - Number(m[1]) >= MEDIA_PIECE)) asked = `bytes=${m[1]}-${Number(m[1]) + MEDIA_PIECE - 1}`;
    }
    const answer = await serveMedia(new Request(String(url), { headers: asked ? { range: asked } : {} }));
    const body = answer.body ? Buffer.from(await answer.arrayBuffer()) : null;
    return { status: answer.status, headers: Object.fromEntries(answer.headers), body };
  });

  ipcMain.handle('system:pick-directory', async (event, startIn) => {
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender) ?? undefined, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: startIn || os.homedir(),
    });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.on('system:open-external', (_e, url) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
  });
  ipcMain.handle('resources:machine', () => resourceGovernor?.machine ?? { cores: os.cpus().length, memoryBytes: os.totalmem() });
  // One set of limits for the app: the window that changed them last is the one that is believed.
  ipcMain.handle('resources:limits', (_event, limits) => resourceGovernor?.setLimits(limits ?? {}) ?? null);
  ipcMain.on('resources:hold', (event, ptyIds) => {
    const windowId = windowIdOf(event);
    if (windowId) resourceGovernor?.hold(windowId, ptyIds);
  });

  ipcMain.on('system:groups', (event, list) => {
    const windowId = windowIdOf(event);
    if (!windowId) return;
    // Names and ids only, and no more of them than a menu can hold.
    const clean = (Array.isArray(list) ? list : []).slice(0, 200).map((group) => ({
      id: String(group?.id ?? ''),
      name: String(group?.name ?? '').slice(0, 80) || 'Unnamed',
      sessions: (Array.isArray(group?.sessions) ? group.sessions : []).slice(0, 200).map((session) => ({
        id: String(session?.id ?? '').replace(/[^\w-]/g, ''),
        name: String(session?.name ?? '').slice(0, 80) || 'session',
        front: Boolean(session?.front),
      })),
    }));
    groupsByWindow.set(windowId, clean);
    drawMenuSoon();
  });

  ipcMain.on('system:saved-all', (_event, requestId, left) => {
    saveRequests.get(Number(requestId))?.(Number(left));
  });

  ipcMain.on('system:unsaved', (event, count, autoSave) => {
    const windowId = windowIdOf(event);
    autoSaveByWindow.set(windowId, autoSave === true);
    const n = Math.max(0, Math.floor(Number(count)) || 0);
    if (n) unsavedByWindow.set(windowId, n);
    else unsavedByWindow.delete(windowId);
    // Saved, or discarded in the panel itself: an old agreement to lose edits is not one about new ones.
    if (!n) discardingWindows.delete(windowId);
  });
}

app.setAboutPanelOptions({
  applicationName: 'Smart Terminal',
  applicationVersion: `${buildInfo.version}${buildInfo.build ? ` (build ${buildInfo.build})` : ''}`,
  version: buildInfo.builtAt ? new Date(buildInfo.builtAt).toLocaleString() : '',
  credits: `Electron ${buildInfo.electron} · Node ${buildInfo.node}`,
});

/**
 * The documents the panel scheme serves, by the panel showing them.
 *
 * Staged by the renderer just before its frame is created, and dropped when the
 * frame goes. Nothing is read from disk here: the document was assembled in the
 * renderer, out of an extension's own file and the app's theme, and this only
 * hands it back to the frame that asked for it.
 */
const stagedPanels = new Map();

/** A staged panel's document, for its frame: in this computer's windows, and in windows of another computer. */
function servePanel(request) {
  const id = new URL(request.url).hostname;
  const html = stagedPanels.get(id);
  if (!html) return new Response('no such panel', { status: 404, headers: { 'content-type': 'text/plain' } });
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      /*
       * The panel's own policy, and a tighter one than the app's.
       *
       * Inline scripts and styles are exactly what a panel *is* — an
       * extension brings one document and it runs — so those are allowed.
       * Everything else is not: `default-src 'none'` covers `connect-src`,
       * which means a panel can no longer reach the network. That was the one
       * thing the sandbox never closed, and it closes here for free.
       */
      'content-security-policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "img-src data:; font-src data:; connect-src 'none'",
    },
  });
}

/*
 * A launch that cannot get as far as a window must say so.
 *
 * Everything below — opening the database, closing what a crash left open,
 * pruning, migrating, creating the window — ran inside one `then` with no
 * rejection handler. A database that is corrupt or locked throws before the
 * window is made: the app launches, opens nothing, says nothing, and sits in the
 * dock; clicking it calls `createWindow` again, which throws again on the null
 * database. A dialog and an honest exit beat a window that never comes.
 */
function launchFailed(error) {
  const message = String(error?.stack ?? error?.message ?? error);
  console.error('[start] the app could not start:', message);
  try {
    dialog.showErrorBox(
      'Smart Terminal could not start',
      `Something went wrong before any window could open.\n\n${message.slice(0, 800)}`,
    );
  } catch {
    /* no dialog available this early; the log above is what there is */
  }
  app.exit(1);
}

if (isPrimaryInstance) app.whenReady().then(() => {
  protocol.handle('media', (request) => serveMedia(request));
  protocol.handle('panel', (request) => servePanel(request));

  profiles = new ProfileStore();
  db = new Database();
  // How long conversations are kept: nothing happens until the settings name a limit.
  retention = new TranscriptRetention({
    file: db.file,
    snapshotRoot: snapshotRoot(),
    workerFile: path.join(__dirname, 'transcript-retention.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`),
    liveIds: () => [...(context?.tracked?.keys() ?? [])],
    done: (result) => {
      if (result.ok) console.log(`[db] retention: ${result.removed} old conversation rows and ${result.copies} saved copies removed`);
      else console.warn(`[db] retention pass failed: ${result.error}`);
    },
  });
  // Anything still marked running belongs to a previous launch that did not get
  // to close cleanly; the rows are closed so their duration is not open-ended.
  const crashed = db.closeStaleSessions();
  if (crashed.length) console.log(`[db] closed ${crashed.length} session(s) left open by a previous run`);
  // Those rows were open a second ago, so they are tabs being carried across a
  // restart, not history — and history is the only thing the prune is for.
  // And whatever a window still has as a tab: after a clean quit every row is ended, and a tab left paused for months
  // — or a shell older than the thousand newest — was history to the prune, and was erased from under its tab.
  const tabbed = [];
  try {
    for (const one of db.openWindows()) {
      const stored = db.loadWorkspace(one.id);
      if (stored) tabbed.push(...tabsInLayout(stored.layout), ...minimizedIds(stored.minimized ?? []), ...sectionIds(stored.sections ?? []));
    }
  } catch { /* a layout that cannot be read keeps nothing extra */ }
  db.prune({ keep: [...crashed, ...tabbed] });
  teamsService = createTeamsService();
  orgService = createOrgService();
  // Starting already signed in is not a sign-in: only a change from here on is.
  orgSignedInBefore = Boolean(orgService?.overview().signedIn);
  // Only once signed in: a machine that never joined a company says nothing to anybody.
  orgService?.start();
  startActivity();
  startFreeingPages();
  if (orgService) {
    teamService = new TeamService({
      org: orgService,
      // Into the session the way the sessions' own messages go: when it is free, never over its typing.
      deliver: (sessionId, { fromName, text }) => {
        if (!messages || !liveRoster().some((r) => r.id === sessionId)) return false;
        messages.store.queue({ from: 'team', to: sessionId, fromName, body: text });
        messages.flush();
        return true;
      },
      exists: (sessionId) => liveRoster().some((r) => r.id === sessionId),
      notify: (title, body) => { if (Notification.isSupported()) new Notification({ title, body }).show(); },
      changed: () => send('org:changed', orgService?.overview()),
      log: (line) => console.log(`[team] ${line}`),
    });
    weekReview = new WeekReview({
      org: orgService,
      // This computer's own count, by day and task, when the company's server cannot say.
      localDays: (from, to) => {
        if (!activityStore) return [];
        return activityStore.days().filter((d) => d >= from && d <= to).flatMap((d) => summarize(activityStore.day(d)).tasks.map((t) => ({ day: d, task: t.task, human: t.human, agent: t.agent })));
      },
      defaultBase: () => timelogbookService?.setting?.('base') ?? '',
      fetch: (url, init) => net.fetch(url, init),
      notify: (title, body) => { if (Notification.isSupported()) new Notification({ title, body }).show(); },
      log: (line) => console.log(`[hours] ${line}`),
    });
    const reminders = setInterval(() => { try { weekReview?.remind(); } catch (error) { console.error('[hours] reminder:', error); } }, 5 * 60_000);
    reminders.unref?.();
  }
  // Asleep is away: the company sees it now rather than minutes later, and sees the person back on waking.
  const { powerMonitor } = require('electron');
  powerMonitor.on('suspend', () => {
    activityMeter?.flush(Date.now());
    void orgService?.goodbye();
  });
  powerMonitor.on('resume', () => { void orgService?.sendNow(); });
  powerMonitor.on('lock-screen', () => { screenLocked = true; });
  powerMonitor.on('unlock-screen', () => { screenLocked = false; });
  // What the hours held back is looked at again on a clock of its own: the
  // delivery extension promises the morning, and something has to bring it.
  teamsService?.start();
  // The phone's server: it listens only if the person turned it on last time.
  remoteServer = createRemoteServer();
  remoteServer?.start();
  // Builds that finish while no panel is open are noticed here, on a clock of its own.
  jenkinsService = createJenkinsService();
  jenkinsService?.start();
  timelogbookService = createTimelogbookService();
  if (timelogbookService) {
    tasksService = new TasksService({
      timelogbook: timelogbookService,
      store: tasksStore(path.join(app.getPath('userData'), 'tasks.json')),
      // The same answers the worktree inventory keeps: gh, or the Code Reviewer's forge for the repository.
      pulls: async (root, branch) => (housekeeping?.pulls ? housekeeping.pulls.lookup(root, branch) : null),
      // Where the person works: the folders of their sessions, newest first, and the Code Reviewer's checkouts.
      knownFolders: () => {
        if (!db?.db) return [];
        const folders = db.db.prepare('SELECT start_cwd AS a, last_cwd AS b FROM sessions ORDER BY started_at DESC LIMIT 400').all().flatMap((row) => [row.b, row.a]);
        try {
          folders.push(...db.db.prepare('SELECT local_path AS p FROM cr_repo').all().map((row) => row.p));
        } catch {
          /* no Code Reviewer */
        }
        return folders.filter(Boolean);
      },
      // Every pull request the Code Reviewer follows, open or closed, for the cards that name a task.
      knownPulls: () => {
        if (!reviewService || !db?.db) return [];
        return db.db
          .prepare(`SELECT p.pr_id AS number, p.title, p.source, p.target, p.url, p.state, p.updated_on AS updatedAt, p.is_draft AS draft, r.name AS repo
                    FROM cr_pr p LEFT JOIN cr_repo r ON r.id = p.repo_id ORDER BY p.updated_on DESC LIMIT 5000`)
          .all();
      },
      sessions: () => [...liveSessions].map((id) => ({ id, lastOutputAt: lastOutputBySession.get(id) ?? null, lastTypedAt: db?.getSession(id)?.lastWorkedAt ?? null })),
      idleSeconds: () => powerMonitor.getSystemIdleTime(),
      locked: () => screenLocked,
      emit: (event) => send('tasks:event', event),
      chooseFolder: async ({ title }) => {
        const picked = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() ?? undefined, { title, properties: ['openDirectory'] });
        return picked.canceled ? null : picked.filePaths[0] ?? null;
      },
      log: (line) => console.log(line),
    });
    tasksService.start();
  }
  kubrikService = createKubrikService();
  // Connections that nobody is using are let go on a clock of its own.
  rdbService = createRdbService();
  rdbService?.start();
  // Saved forwards marked to start with the app.
  pfService = createPfService();
  pfService?.start();
  rcService = createRcService();
  rcService?.start();
  // A laptop that slept comes back to dead connections: the forwards waiting to try again try now, not in a minute.
  powerMonitor.on('resume', () => pfService?.wake());
  reviewService = createReviewService();
  if (teamsService && reviewService) {
    teamsBot = new TeamsBot({
      store: teamsService.store,
      review: { call: (name, args) => reviewService.call(name, args) },
      fetch: (url, init) => net.fetch(url, init),
      log: (line) => console.log(`[teams-bot] ${line}`),
      changed: () => teamsService.changed(),
    });
    teamsService.setBot(teamsBot);
    reviewService.snoozed = (repoId, prId) => teamsBot.snoozed(repoId, prId);
    reviewService.onRepoMoved = (repoId, { from, to } = {}) => {
      teamsBot.forgetRepo(repoId);
      if (from && to) teamsService.carryPeople(from, to);
    };
    // Only when it has been set up: an unconfigured bot asks nothing of anybody.
    teamsBot.start();
  }

  workspace = new JsonStore('workspace.json', { layout: null, sessions: [], settings: {} });
  migrateWorkspaceIntoDb();
  retireLegacyWorkspace();
  resourceGovernor = new ResourceGovernor({
    ptys: () => (ptys?.list() ?? []).map((one) => ({ id: one.id, pid: one.proc?.pid ?? one.pid })),
    emit: (payload) => send('resources:usage', payload),
  });
  resourceGovernor.start();
  ptys = new PtyManager((channel, payload) => {
    // Every chunk a session prints resets its quiet clock, which is how autopilot
    // tells a session that is still thinking from one that has stopped.
    if (channel === 'pty:data') {
      const owner = sessionByPty.get(payload.id);
      if (owner) {
        autopilot.noteOutput(owner);
        lastOutputBySession.set(owner, Date.now());
      }
      // One buffer serves both Remote and Org: it is only dropped when neither is on.
      // And for a session of a window on another computer: what it shows when that window connects again.
      const keepAll = remoteServer?.running || orgRelay?.target;
      if (keepAll || isRemoteWindow(windowByPty.get(payload.id))) recentOutput.add(payload.id, payload.data);
      else if (recentOutput.byPty.size) for (const id of recentOutput.byPty.keys()) if (!isRemoteWindow(windowByPty.get(id))) recentOutput.forget(id);
      if (orgRelay?.target) orgRelay.output(payload.id, payload.data);
      if (remoteServer?.running) remoteServer.output(payload.id, payload.data);
    }
    sendToPtyOwner(channel, payload);
    /*
     * A pty that has gone stops being anybody's.
     *
     * Only the window was forgotten here, so a dead pty stayed in
     * `sessionByPty` — and everything that turns a session back into a pty
     * scans that map and takes the FIRST match. After a restart the dead one is
     * the older entry, so it always won: `ptys.write` on an unknown id is a
     * silent no-op, and both callers reported the write as delivered. The
     * hand-over brief a fresh restart exists to carry was written into nothing
     * and marked as delivered; every autopilot nudge after that typed nowhere
     * while the session was driven on towards "done". Its last reading in
     * `foregroundByPty` was frozen too, because the watcher only ever polls
     * living ptys — so "is Claude up" answered for a process that had exited.
     */
    if (channel === 'pty:exit') {
      forgetPty(payload.id);
      recentOutput.forget(payload.id);
      sizer.forget(payload.id);
      remoteServer?.exited(payload.id);
      orgRelay?.exited(payload.id);
    }
  });

  autopilot = new Autopilot({
    readTurn: (sessionId) => turnStateOf(sessionId),
    send: (sessionId, text) => {
      for (const [ptyId, owner] of sessionByPty) {
        if (owner !== sessionId) continue;
        ptys.write(ptyId, text);
        return true;
      }
      return false;
    },
    isClaudeUp: (sessionId) => {
      for (const [ptyId, owner] of sessionByPty) {
        if (owner !== sessionId) continue;
        return Boolean(foregroundByPty.get(ptyId)?.foreground?.includes('claude'));
      }
      return false;
    },
    emit: (sessionId, state) => send('autopilot:state', { sessionId, ...state }),
  });
  cwdWatcher = new CwdWatcher(
    () => ptys.list(),
    (changes) => {
      for (const change of changes) {
        if (change.foreground) foregroundByPty.set(change.id, change);
        else foregroundByPty.delete(change.id);
        // A session that moves into a never-shared folder is closed in the browser at once.
        if (change.cwd) orgRelay?.cwdChanged(change.id, change.cwd);

        /*
         * Remember what a session is running, so it can be offered back after a
         * restart. Only something worth restarting: the shell itself is not a
         * command, and Claude is already brought back by its own machinery.
         *
         * In a try of its own, because everything after it in this loop depends
         * on it not throwing — and what is above it is the app's only idea of
         * what each session is running.
         */
        try {
          const owner = sessionByPty.get(change.id);
          if (owner && change.command && worthRemembering(change.foreground, change.command, change)) {
            db.updateSession(owner, { lastCommand: change.command });
          }
        } catch (error) {
          console.error('[pty] could not remember what a session is running:', error);
        }
      }
      send('pty:cwd', changes);
    },
  );
  // Adoption is retried rather than done once: a conversation has no transcript
  // until its first turn, which is usually well after Claude starts.
  adoptionSweep = setInterval(() => {
    for (const change of foregroundByPty.values()) adoptStartedByHand(change);
  }, 5000);
  adoptionSweep.unref?.();
  cwdWatcher.start();
  startMessaging();
  fileWatcher = new FileWatcher((changes) => send('files:changed', changes));
  context = new ContextStore(db);
  housekeeping = createHousekeeping();
  // Removals a previous run started and did not finish, finished now. Nothing new is removed.
  void housekeeping.sweep().catch(() => {});
  housekeepingMonitor = new HousekeepingMonitor({
    store: housekeeping.store,
    housekeeping,
    userData: app.getPath('userData'),
    openSessions: () => ptys?.list().length ?? 0,
    sessionPids: () => (ptys?.list() ?? []).map((one) => one.pid).filter(Boolean),
    notify: ({ title, body, metric }) => {
      if (!Notification.isSupported()) return;
      const note = new Notification({ title, body });
      // Clicking opens the panel on the tab the metric belongs to.
      note.on('click', () => send('housekeeping:open', { metric }));
      note.show();
    },
    emit: (name, payload) => send(`housekeeping:${name}`, payload),
  });
  housekeepingMonitor.start();
  housekeepingJobs = new JobRunner({
    store: housekeeping.store,
    housekeeping,
    emit: (name, payload) => {
      send(`housekeeping:${name}`, payload);
      // A job that ended moved the disk: the title bar's figures are read again now, not at the next minute.
      if (name === 'job' && ['done', 'cancelled', 'failed'].includes(payload?.status)) housekeepingMonitor?.tickSystem().catch(() => {});
    },
  });
  // Watching how sessions behave is a separate job from keeping copies of them,
  // but it needs the same two things — where a transcript is, and which sessions
  // have one — so it is handed the store rather than working them out again.
  monitor = new SessionMonitor({
    context,
    db,
    // Parsing and analysing transcripts on a thread of its own: a 471 MB conversation was 2.9 s of this one, then 400 ms each time it grew.
    reader: workerReader(path.join(__dirname, 'session-monitor-worker.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`)),
    conversationOf: (sessionId) => db.getSession(sessionId)?.claudeSessionId ?? null,
    emit: (sessionId, verdict) => {
      send('analysis:changed', { sessionId, verdict });
      tellIfSerious(sessionId, verdict);
    },
  });
  monitor.start();

  // What shipped with the app starts installed; after that the table is the
  // record of what was decided, and something new arriving later is an offer
  // unless its manifest asks to be installed on the upgrade that brings it.
  try {
    db.seedExtensions(builtInExtensions());
  } catch {
    /* the gallery still works; nothing is on until it is chosen */
  }

  // Judgement, kept apart from measurement on purpose. One shot of `claude -p`
  // per reading: no conversation, so it cannot become the kind of session it is
  // there to warn about.
  advisor = new Advisor({
    profileFor: (profileId) => profiles.get(profileId ?? advisorProfileId ?? undefined) ?? null,
    verdictFor: (sessionId) => monitor.read(sessionId),
    nameFor: (sessionId) => db.getSession(sessionId)?.title ?? 'the session',
  });
  context.start();
  // Saved conversations whose session row is gone are dead weight from a crash.
  const orphans = context.sweepOrphans(db.allSessionIds());
  if (orphans) console.log(`[db] removed ${orphans} orphaned conversation copies`);

  /*
   * What is published, against what is running.
   *
   * The version it compares against can be overridden from the environment,
   * which is the only way to rehearse the whole sequence — offer, download,
   * verify, swap — without cutting a release first. It is read once, here, and
   * nothing else in the app knows about it.
   */
  updates = new Updates({
    current: {
      version: process.env.SMART_TERMINAL_UPDATE_AS_VERSION || buildInfo.version,
      build: buildInfo.build ?? null,
    },
    slug: process.env.SMART_TERMINAL_UPDATE_REPO || repoSlug(require('../package.json').repository?.url),
    dir: path.join(app.getPath('userData'), 'updates'),
    electron: { app, net, shell },
    settings: new JsonStore('updates.json', { auto: true, skipped: null, prereleases: false, checkedAt: null }),
  });
  updates.on('state', (state) => send('updates:state', state));
  /*
   * The install is the quit. The script is already running and waiting on this
   * process, so `app.quit()` is what lets it start — and the confirmation a
   * quit puts up when sessions are live is the confirmation this needs too,
   * rather than a second one of its own.
   */
  updates.on('quit-for-install', () => app.quit());
  /*
   * A copy made to work on this app does not update itself.
   *
   * It is built from a branch, so the newest published release is almost always
   * *older* than what it is running — and taking it would quietly replace the
   * thing being tested with the thing it is being tested against. The panel
   * still works; it simply is not asked on a timer.
   */
  if (buildInfo.variant !== 'dev') updates.start();
  else console.log('[updates] this is a dev copy; it does not update itself');

  registerIpc();
  drawMenu();
  // The Groups menu is the window in front's.
  app.on('browser-window-focus', (_event, win) => {
    for (const [id, candidate] of windows) if (candidate === win && windowKinds.get(id) === 'main') lastWorkbenchId = id;
    drawMenuSoon();
  });

  // Bring back every window that was open, the way an editor does.
  const previous = db.openWindows();
  // Not a window of another computer: that one opens over there, when it connects.
  const own = previous.filter(({ id }) => !isRemoteWindow(id));
  if (own.length) own.forEach(({ id, bounds, kind }) => createWindow(id, bounds, kind));
  else createWindow();
  // After the windows: a review resumed from a previous launch must have somewhere to be seen.
  reviewService?.start();
  // Work sent to other computers, and taken from them. News that was not acknowledged before the app closed is said again.
  try {
    remoteWork = createRemoteWork();
    void remoteWork.flush();
  } catch (error) {
    console.error('[remote-work] could not start:', error);
  }
  // A minute after start, and then hourly: a finished task is noticed without anybody having to remember it.
  if (app.isPackaged) {
    setTimeout(() => offerWorktreeCleanup({ quiet: true }).catch(() => {}), 60_000).unref();
    setInterval(() => offerWorktreeCleanup({ quiet: true }).catch(() => {}), 3_600_000).unref();
  }

  app.on('activate', () => {
    // Not on the way out: the database is closed and a window would open onto nothing.
    if (isQuitting) return;
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch(launchFailed);

app.on('window-all-closed', () => {
  ptys?.killAll();
  // Every window was closed on purpose; there is nobody left to ask.
  if (process.platform !== 'darwin') {
    quitConfirmed = true;
    app.quit();
  }
});

/**
 * Open the channel sessions talk to each other on, and write the MCP config that
 * points them at it.
 *
 * The config is one static file for the whole app. It can be, because the only
 * thing that differs between sessions — which session this is — reaches the MCP
 * server through the environment it inherits. Attaching it to every Claude
 * session regardless of the current reach is deliberate: the reach is enforced
 * when a tool is called, so turning messaging on or off is immediate instead of
 * something that only applies to sessions started afterwards.
 */
function startMessaging() {
  const dir = app.getPath('userData');
  mcpConfigPath = path.join(dir, 'mcp-sessions.json');

  // Packaged, the app's own files live inside an asar that a plain-node child
  // cannot read, so the server scripts are unpacked beside it (see sessionScript below).
  const socketPath = socketPathFor(dir);

  // Packaged, this lives inside the asar, which `node` in a hook cannot read —
  // the same reason the MCP server is unpacked beside it.
  const plugin = path.join(__dirname, '..', 'plugin').replace(
    `app.asar${path.sep}`,
    `app.asar.unpacked${path.sep}`,
  );
  pluginPath = fs.existsSync(path.join(plugin, '.claude-plugin', 'plugin.json')) ? plugin : null;
  if (!pluginPath) console.log('[hooks] the plugin folder is not there; sessions will run without it');

  // The Code Reviewer's bus, beside the sessions' server and started the same way.
  const busScript = path.join(__dirname, 'review-bus-mcp.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  reviewBusServer = { command: process.execPath, script: busScript, socketPath };
  // The one server every session gets: the sessions' own tools, the bus, Jenkins, pull requests, Timelogbook and Kubrik OS.
  const sessionScript = path.join(__dirname, 'session-mcp.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

  try {
    fs.writeFileSync(
      mcpConfigPath,
      `${JSON.stringify(
        {
          mcpServers: {
            /*
             * One server for everything the app gives a session: the sessions'
             * own tools, the Code Reviewer's bus, Jenkins, pull requests,
             * Timelogbook and Kubrik OS. Six processes per session were sixty
             * with ten sessions open; see session-mcp.js.
             */
            'smart-terminal': {
              command: process.execPath,
              args: [sessionScript],
              // Electron's own binary is the only node this app is sure to have.
              env: { ELECTRON_RUN_AS_NODE: '1', SMART_TERMINAL_BRIDGE: socketPath },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
  } catch (error) {
    console.log(`[messages] could not write the MCP config: ${error.message}`);
    mcpConfigPath = null;
  }

  // And the same server inside the app, over HTTP, so a session needs no process of its own for its tools.
  // Until it is listening — or if it cannot listen — sessions start with the process above, as they always have.
  try {
    fs.rmSync(path.join(dir, 'mcp'), { recursive: true, force: true }); // configs of sessions that are not running any more
  } catch {
    /* nothing to tidy */
  }
  if (process.env.SMART_TERMINAL_MCP_PROCESS !== '1') {
    const server = new McpHttp({ bridge: socketPath, verify: (id, secret) => sessionSecrets.verify(id, secret) });
    server
      .start()
      .then(() => {
        mcpHttp = server;
      })
      .catch((error) => console.log(`[mcp] the in-app server could not listen (${error.message}); sessions use a process each`));
  }

  /*
   * What a session may ask of Jenkins. It can ask to run a job; a native
   * dialog — not something a terminal or a model can answer — is where a
   * person says yes or no, and nothing starts unless they do.
   */
  /** A yes or no from a person, in a native dialog nothing else can answer. Shared by every tool that acts outward. */
  const askInDialog = async ({ title, message, detail, confirmLabel, timeoutMs }) => {
    const owner = BrowserWindow.getFocusedWindow() ?? [...windows.values()].find((one) => !one.isDestroyed()) ?? undefined;
    // No window to hang the question on: on macOS an unparented dialog ignores the abort signal and would wait for ever, and a
    // question nobody can see is not one anybody answered. Say so, and nothing is started.
    if (!owner) return 'unavailable';
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const answer = await dialog.showMessageBox(owner, {
        type: 'question',
        title,
        message,
        detail,
        // Cancel is first and the default: a stray Enter must not start a build or open a pull request.
        buttons: ['Cancel', confirmLabel || 'Run'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal: abort.signal,
      });
      // Aborting resolves the dialog as if it were cancelled: nobody said no, nobody was there.
      if (abort.signal.aborted) return 'timeout';
      return answer.response === 1 ? 'yes' : 'no';
    } catch (error) {
      // The signal aborted the dialog, or it could not be shown: either way nobody said yes.
      return abort.signal.aborted ? 'timeout' : 'no';
    } finally {
      clearTimeout(timer);
    }
  };

  askPerson = askInDialog;

  forgeMcp = new ForgeMcp({
    review: () => reviewService,
    confirm: askInDialog,
    asks: () => reviewService?.store?.pref('sessions.pr.ask', 'false') === 'true',
    // A pull request a session opened is a pull request Housekeeping shows a moment later.
    created: () => housekeeping?.refreshPulls?.().catch(() => {}),
    log: (line) => console.log(line),
  });

  jenkinsMcp = new JenkinsMcp({
    service: () => jenkinsService,
    log: (line) => console.log(line),
    // How long the person has to answer a request to run a job. Only for testing the dialog without waiting two minutes.
    limits: process.env.SMART_TERMINAL_JENKINS_ASK_TIMEOUT_MS
      ? { runTimeout: Math.min(300_000, Math.max(3000, Number(process.env.SMART_TERMINAL_JENKINS_ASK_TIMEOUT_MS) || 120_000)) }
      : {},
    confirm: askInDialog,
  });

  messages = new MessageBridge({
    socketPath,
    reach: () => messagingReach,
    roster: liveRoster,
    write: (sessionId, text) => {
      for (const [ptyId, owner] of sessionByPty) {
        if (owner !== sessionId) continue;
        ptys.write(ptyId, text);
        return true;
      }
      return false;
    },
    isFree: sessionIsFree,
    onHook: (request) => handleHook(request),
    onBus: (request) => (reviewService ? reviewService.bus.handle(request, liveRoster()) : { ok: false, error: 'The Code Reviewer is not running.' }),
    onJenkins: (request) => jenkinsMcp.handle(request),
    onForge: (request) => forgeMcp.handle(request),
    onTimelogbook: (request) => (timelogbookService ? timelogbookService.handleSession(request) : { ok: false, error: 'Timelogbook is not running.' }),
    onKubrik: (request) => (kubrikService ? kubrikService.handleSession(request) : { ok: false, error: 'Kubrik OS is not running.' }),
    onTeam: (request) => (teamService ? teamService.handleSession(request) : { ok: false, error: 'This app is not signed in to a company\'s team server.' }),
    onWork: (request) => workForSession(request),
    onHistory: (request) => {
      const id = request.session?.id;
      const root = projectSessions.get(id)?.root ?? db.getSession(id)?.startCwd ?? null;
      if (!root && historyReach !== 'all') return { ok: false, error: 'Smart Terminal does not know which project this session is for.' };
      return sessionHistory.answer(db, { id, root }, historyReach, request);
    },
    onIde: (request) => {
      const id = request.session?.id;
      const project = projectSessions.get(id);
      const showing = ideShowing.get(id);
      const root = project?.root ?? db.getSession(id)?.startCwd ?? null;
      const lines = [
        `Project: ${root ?? 'unknown'}`,
        `How to work: ${project?.mode === 'agent' ? 'as an agent — act on your own within the project, and say what you did' : 'on demand — do what you are asked, and ask before anything beyond it'}`,
        `History you can read: ${historyReach === 'all' ? 'every session on this machine' : 'the sessions of this project'} (history_sessions, history_search, history_read)`,
        showing?.active ? `In front: ${showing.active}` : 'In front: no file',
        showing?.open?.length ? `Open: ${showing.open.join(', ')}` : null,
      ].filter(Boolean);
      return { ok: true, text: lines.join('\n') };
    },
    verifySession: (id, secret) => sessionSecrets.verify(id, secret),
    // Sessions the app knows but is not running. Without this, a message to a
    // session that has ended comes back as "no such session", which is false and
    // leaves the sender nothing to do but try again.
    lookup: (query) => {
      const row = db.findSession(query);
      return row ? { id: row.id, title: row.title, endedAt: row.endedAt ?? null } : null;
    },
    // A session asking how it is going gets the monitor's own reading, in prose.
    // Free to answer: the reading already exists, and nothing here is a request.
    health: (sessionId, { brief = false } = {}) => {
      const verdict = monitor?.read(sessionId);
      if (!verdict) return null;
      const name = db.getSession(sessionId)?.title ?? 'session';
      // Asking about yourself is worth the whole reading; asking about the others
      // is a roster, and six paragraphs of someone else's numbers is not one.
      return brief ? oneLine(verdict, name) : summarise(verdict, { name: 'You' });
    },
    store: {
      queue: (message) => db.queueMessage(message),
      pending: (to, options) => db.messagesFor(to, options),
      markDelivered: (ids) => db.markMessagesDelivered(ids),
      markRead: (ids) => db.markMessagesRead(ids),
    },
  });
  messages.start();
}

/**
 * Where the channel listens.
 *
 * A unix socket path is capped at around 104 bytes on macOS, and the cap counts
 * the whole path. The app's data directory is normally well inside it, but it is
 * chosen by whoever launches the app — the isolated-instance recipe points it at
 * a temp folder — and one character over the line makes `listen` fail with a bare
 * EINVAL, leaving every session with tools that cannot reach anything. So a long
 * one falls back to a short name in the temp directory, keyed by the data
 * directory it belongs to: two instances must never share a socket, or a session
 * in one would be addressable from the other.
 */
function socketPathFor(dir) {
  const preferred = path.join(dir, 'sessions.sock');
  if (Buffer.byteLength(preferred) <= 100) return preferred;
  if (socketPaths.has(dir)) return socketPaths.get(dir);
  const key = createHash('sha1').update(dir).digest('hex').slice(0, 10);
  /*
   * Somewhere short enough, and nobody else's. A fixed name in a shared /tmp can be taken by whoever gets there first, so the
   * socket goes in a directory of its own that is checked to be ours and private; if that cannot be had, in one made fresh
   * with a name nobody can guess. Kept for the life of the app: every session is told the path once, when it starts.
   */
  let place;
  try {
    place = ensurePrivateDir(path.join(os.tmpdir(), `smart-terminal-${process.getuid?.() ?? 'user'}`));
  } catch (error) {
    console.log(`[messages] ${error.message}; using a directory of its own`);
    place = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-terminal-'));
  }
  const fallback = path.join(place, `${key}.sock`);
  console.log(`[messages] ${preferred} is too long for a socket; using ${fallback}`);
  socketPaths.set(dir, fallback);
  return fallback;
}
/** Where `socketPathFor` settled, so asking twice is the same answer. */
const socketPaths = new Map();

/** Every live session, as the thing on the other end of the channel sees it. */
/**
 * Tell a session, in its own conversation, that it has gone badly wrong.
 *
 * Off unless asked for, because it writes into a running session — and even then
 * only for the worst grade of finding, at most twice an hour, and only through
 * the bridge, which waits until the session is at its prompt. The note names the
 * one finding and its fix; a session does not need the whole report to act.
 */
function tellIfSerious(sessionId, verdict) {
  if (!tellSessions || !messages) return;
  if (!verdict?.ok || verdict.worst !== 'high') return;
  const last = told.get(sessionId) ?? 0;
  if (Date.now() - last < TELL_COOLDOWN_MS) return;
  const finding = verdict.findings.find((entry) => entry.severity === 'high');
  if (!finding) return;
  told.set(sessionId, Date.now());
  messages.note(sessionId, `${finding.title}. ${finding.detail}\n\n${finding.suggestion}`, {
    subject: 'this session',
  });
}

/**
 * The extensions that came with the app.
 *
 * Read from disk on every ask rather than cached: in development the folder is
 * the repository, and having to restart the app to see a manifest you just
 * edited is exactly the friction that stops anyone writing one.
 */
function builtInExtensions() {
  const roots = [
    { root: path.join(app.getAppPath(), 'extensions'), builtIn: true },
    { root: path.join(app.getPath('userData'), 'extensions'), builtIn: false },
  ];
  const found = [];
  const seen = new Set();
  for (const { root, builtIn } of roots) {
    for (const manifest of discover(root, { builtIn })) {
      // The user's own copy of an id wins: it is the one they put there.
      if (seen.has(manifest.id)) continue;
      seen.add(manifest.id);
      found.push(manifest);
    }
  }
  return found;
}

/** What the registry last said. Read only when somebody opens Extensions, never at startup. */
let catalog = null;
let registryHandle = null;
let installerHandle = null;

function extensionRegistry() {
  registryHandle ??= makeRegistry({ fetch: (...args) => net.fetch(...args) });
  return registryHandle;
}

function extensionInstaller() {
  if (!installerHandle) {
    installerHandle = makeInstaller({
      root: path.join(app.getPath('userData'), 'extensions'),
      fetch: (...args) => net.fetch(...args),
      registry: extensionRegistry(),
      builtInIds: () => new Set(discover(path.join(app.getAppPath(), 'extensions'), { builtIn: true }).map((m) => m.id)),
    });
    // Whatever a crash or a closed window left half-done.
    installerHandle.sweep();
  }
  return installerHandle;
}

/** The gallery, and the rules the renderer needs to act on it. */
function extensionState() {
  const rows = withCatalog(gallery(builtInExtensions(), db.installedExtensions()), catalog?.entries ?? []);
  // The renderer needs the code, not a path to it: it runs in a worker built
  // from a blob, which has no filesystem to read one from.
  return {
    rows,
    previews: withSources(previewRules(rows)),
    panels: withPanelSources(panelViews(rows)),
    terminal: terminalContributions(rows),
    languages: withLanguageSources(languageRules(rows)),
    workbench: workbenchContributions(rows),
  };
}

/** Answer the caller and tell every window, since this changes what files open as. */
function sendExtensions() {
  const state = extensionState();
  send('extensions:changed', state);
  return state;
}

/**
 * Claude just told us something. Do whatever that means, and answer.
 *
 * Everything here is best-effort and none of it may throw: the session is
 * waiting on this, and an exception in the app's bookkeeping must not be
 * something a person feels while working. The reply is the only part Claude
 * ever sees, and for three of the four events it is deliberately empty.
 */
function handleHook(request) {
  const report = parseReport(request);
  if (!report.ok) return { ok: false, error: report.error, reply: {} };

  // The app's own id where it has one; otherwise place the session by the
  // conversation, which is how a session somebody started by hand is found.
  let sessionId = report.session && db.getSession(report.session) ? report.session : null;
  if (!sessionId && report.conversation) {
    sessionId = liveRoster().find((entry) => entry.conversation === report.conversation)?.id ?? null;
  }
  if (!sessionId) return { ok: true, reply: {}, detail: 'not a session this app is following' };
  if (process.env.SMART_TERMINAL_DEV === '1') {
    console.log(`[hooks] ${report.event}${report.source ? ` (${report.source})` : ''} from ${sessionId.slice(0, 8)}`);
  }

  try {
    if (report.event === 'PreCompact') {
      // The moment, and only the moment. What was in the context is
      // reconstructed from the transcript afterwards and reconstructed exactly;
      // what cannot be had later is that this is happening *now*, whether it
      // was asked for, and what a manual compaction was told to keep.
      context?.snapshot(sessionId, { force: true });
      monitor?.read(sessionId, { force: true });
      pendingCompaction.set(sessionId, compactionNote(report));
    }

    if (report.event === 'Stop') {
      // A turn ended. The monitor reads on a timer and would have found this
      // within the sweep; being told means the reading is never stale at the
      // one moment somebody is most likely to be looking at it.
      monitor?.read(sessionId, { force: true });
      // Work another computer sent here stopped: that computer is told how. A moment later, so the turn that just ended is in the transcript.
      if (remoteWork?.jobOfSession(sessionId)) setTimeout(() => remoteWork?.sessionStopped(sessionId, turnStateOf(sessionId)), 1500).unref?.();
      // It asked to go on on another computer, and its turn is over: it goes now.
      if (pendingHandOvers.has(sessionId)) handOverWhenStopped(sessionId);
      // The session may have committed, pushed or opened a pull request in a worktree Housekeeping lists: that row is looked at again.
      for (const [ptyId, owner] of sessionByPty) {
        if (owner !== sessionId) continue;
        const cwd = cwdWatcher?.known?.get(ptyId)?.cwd ?? null;
        if (cwd && housekeeping?.last) housekeeping.refreshWorktreeSoon(cwd);
        break;
      }
    }

    if (report.event === 'SessionEnd') {
      context?.snapshot(sessionId, { force: true });
      remoteWork?.sessionEnded(sessionId);
    }

    if (wantsBrief(report)) {
      const entry = db.getBrief(sessionId);
      const row = db.getSession(sessionId);
      const carried = renderBrief(entry, { name: row?.title ?? null, command: null });
      if (carried) {
        if (process.env.SMART_TERMINAL_DEV === '1') {
          console.log(`[hooks] handed ${sessionId.slice(0, 8)} its brief after ${report.source} (${carried.length} chars)`);
        }
        return {
          ok: true,
          reply: replyFor(report, carried),
          detail: `handed ${sessionId} its brief after ${report.source}`,
        };
      }
    }
  } catch (error) {
    // Said out loud in the log and nowhere else: the session carries on.
    console.log(`[hooks] ${report.event} for ${sessionId}: ${error.message}`);
  }

  return { ok: true, reply: {} };
}

/**
 * What a compaction was told, waiting for the transcript to catch up.
 *
 * `PreCompact` fires before the compaction is written down, so what it knows —
 * the trigger, the instructions — arrives before the row it belongs to exists.
 * It is held here until the monitor files that compaction.
 */
const pendingCompaction = new Map();

function liveRoster() {
  const groupNames = new Map(db.listGroups({ limit: 500 }).map((group) => [group.id, group.name]));
  const roster = [];
  for (const sessionId of liveSessions) {
    const row = db.getSession(sessionId);
    if (!row) continue;
    const cwd = row.lastCwd || row.startCwd || '';
    roster.push({
      id: sessionId,
      name: row.title || path.basename(cwd) || 'session',
      profile: profiles.get(row.profileId)?.name ?? 'account',
      cwd,
      // The conversation behind the session, so one session can point another at
      // an exact thread rather than describing it — and so anyone reading a
      // roster can match a tab to a transcript on disk.
      conversation: row.claudeSessionId ?? null,
      groupId: row.groupId ?? null,
      groupName: row.groupId ? (groupNames.get(row.groupId) ?? null) : null,
      state: describeSession(sessionId),
    });
  }
  return roster;
}

/** A short, honest word for what a session is doing, for the roster. */
function describeSession(sessionId) {
  if (!claudeIsUp(sessionId)) return 'not running Claude right now';
  if (Date.now() - (lastOutputBySession.get(sessionId) ?? 0) < 2500) return 'working';
  if (looksLikeADecision(screenBySession.get(sessionId))) return 'stopped, waiting on the user';
  const turn = turnStateOf(sessionId);
  if (turn?.state === 'awaiting-decision') return 'stopped, waiting on the user';
  if (turn?.state === 'turn-finished') return 'idle at its prompt';
  return 'busy';
}

function claudeIsUp(sessionId) {
  for (const [ptyId, owner] of sessionByPty) {
    if (owner !== sessionId) continue;
    return Boolean(foregroundByPty.get(ptyId)?.foreground?.includes('claude'));
  }
  return false;
}

/**
 * Where each session's transcript was last found. Finding it again costs a
 * database read and a walk of Claude's project folders, and the roster, the
 * message sweep and autopilot all ask every few seconds; it only moves when the
 * conversation changes or the file goes.
 */
const transcriptBySession = new Map();

/** The storage card's last answer, `{ at, stats }`; dropped by whatever changes what is stored. */
let storageKept = null;

function turnStateOf(sessionId) {
  const row = db.getSession(sessionId);
  if (!row?.claudeSessionId) {
    transcriptBySession.delete(sessionId);
    return null;
  }
  const known = transcriptBySession.get(sessionId);
  if (known?.conversation === row.claudeSessionId) {
    const turn = readTurnState(known.file);
    if (turn || fs.existsSync(known.file)) return turn;
  }
  const profile = profiles.get(row.profileId);
  const found = locateTranscript(profile?.configDir ?? null, row.claudeSessionId, [
    row.lastCwd,
    row.startCwd,
  ]);
  if (!found) {
    transcriptBySession.delete(sessionId);
    return null;
  }
  transcriptBySession.set(sessionId, { conversation: row.claudeSessionId, file: found.file });
  return readTurnState(found.file);
}

/**
 * Whether a message may be typed into this session right now.
 *
 * Every one of these is a veto, and the order is the order autopilot learned:
 * the screen first, because a dialog leaves no trace in the transcript and
 * typing into one answers it rather than delivering anything.
 */
function sessionIsFree(sessionId) {
  if (!claudeIsUp(sessionId)) return false;
  // Still printing: the input box is not where the keystrokes would land.
  if (Date.now() - (lastOutputBySession.get(sessionId) ?? 0) < 2500) return false;
  if (looksLikeADecision(screenBySession.get(sessionId))) return false;
  /*
   * A session that has never said anything is waiting to be asked.
   *
   * The turn state is read out of Claude's transcript, and a Claude that has
   * just started has a transcript with no turns in it — so this returned false
   * for the one case it most needed to say yes to, and anything queued for a
   * brand-new session sat in the queue for ever. Which is what "Ask Claude"
   * does every time it opens one: the briefing was gathered, queued, and never
   * arrived, and the session sat there empty looking like it had been given
   * nothing. It had.
   *
   * Nothing is being risked by saying yes. Claude is the foreground process,
   * it has printed nothing for two and a half seconds, and there is no dialog
   * on the screen — that is a prompt waiting for input by every measure this
   * has.
   */
  const turn = turnStateOf(sessionId);
  return turn ? turn.state === 'turn-finished' : true;
}

/** One-time move of the old JSON workspace into the database. */
function migrateWorkspaceIntoDb() {
  if (db.openWindows().length) return;
  const legacy = workspace.get();
  if (!legacy?.layout) return;
  db.saveWorkspace('main', { layout: legacy.layout, settings: legacy.settings, activeLeaf: null });
  for (const session of legacy.sessions || []) {
    db.openSession({
      id: session.id,
      profileId: session.profileId,
      profileName: profiles.get(session.profileId)?.name ?? null,
      claudeSessionId: session.claudeSessionId ?? null,
      kind: session.kind,
      title: session.customTitle ?? null,
      startCwd: session.cwd,
    });
    db.endSession(session.id, null);
  }
  console.log('[db] migrated the previous workspace');
}

/**
 * Typing `claude` into a tab is the normal way to work, and the app has no hand in
 * it. Noticing that a session is running one lets it be treated like any other:
 * continued later, moved to another account, read back.
 */
/** Sessions running a Claude whose conversation has not been found yet, and when to look again. */
const adoptWaits = new Map();

function adoptStartedByHand({ id, cwd, foreground }) {
  if (!foreground || !foreground.includes('claude')) return;

  // A shell session is never "tracked" until it turns out to be running Claude,
  // so the pty has to be resolved from the launch record, not from tracking.
  const sessionId = sessionByPty.get(id);
  if (!sessionId) return;
  const row = db.getSession(sessionId);
  if (!row || row.claudeSessionId) return;

  /*
   * A Claude sitting at its prompt has no transcript yet, and looking for one is a
   * listing of its projects folder and a stat of every conversation in it. Asked
   * every five seconds for as long as it sat there; now less and less often, up
   * to once a minute, until one turns up.
   */
  const held = adoptWaits.get(sessionId);
  if (held && Date.now() < held.next) return;

  const profile = profiles.get(row.profileId);
  const workdir = cwd || row.lastCwd || row.startCwd;
  const found = context.adopt(sessionId, {
    configDir: profile?.configDir ?? null,
    cwd: workdir,
    startedAt: row.startedAt,
    // Two sessions in the same folder would otherwise both claim the newest
    // transcript, and one conversation cannot belong to two terminals.
    taken: claimedConversations(sessionId),
  });
  if (!found) {
    const wait = Math.min(60_000, (held?.wait ?? 2500) * 2);
    adoptWaits.set(sessionId, { wait, next: Date.now() + wait });
    return;
  }
  adoptWaits.delete(sessionId);

  db.updateSession(sessionId, { claudeSessionId: found });
  // Now that there is a conversation, follow it like any other.
  context.track(sessionId, {
    claudeSessionId: found,
    cwd: workdir,
    configDir: profile?.configDir ?? null,
    profileId: row.profileId,
    record: Boolean(row.storeTranscript) || recordByDefault,
    withCommands: true,
    ptyId: id,
  });
  send('pty:adopted', { sessionId, claudeSessionId: found });
  console.log(`[db] adopted the conversation started by hand in ${sessionId.slice(0, 8)}`);
}

/** What is running, described the way it matters when deciding to close. */
function runningIn(windowId = null) {
  const rows = [...liveSessions]
    .map((id) => db.getSession(id))
    .filter((row) => row && (!windowId || row.windowId === windowId));
  return {
    total: rows.length,
    claude: rows.filter((row) => row.kind === 'claude' || row.claudeSessionId).length,
  };
}

/**
 * Closing takes running work down with it, so it is worth a question — but only
 * when there is something to lose. The wording says how much, and what survives:
 * the conversations are saved, which is the part people actually worry about.
 */
async function confirmClosing(parent, { total, claude, spring: apps = 0 }, scope) {
  const sessions =
    total && apps
      ? `${total} session${total === 1 ? '' : 's'} and ${apps} Spring Boot application${apps === 1 ? '' : 's'}`
      : apps
        ? `${apps} Spring Boot application${apps === 1 ? '' : 's'}`
        : `${total} session${total === 1 ? '' : 's'}`;
  const kept =
    claude > 0
      ? `\n\nThe ${claude === total ? '' : `${claude} `}Claude conversation${claude === 1 ? '' : 's'} ${claude === 1 ? 'is' : 'are'} saved — you can continue ${claude === 1 ? 'it' : 'them'} later from History.`
      : '';

  const { response } = await dialog.showMessageBox(parent ?? undefined, {
    type: 'warning',
    buttons: [scope === 'window' ? 'Close window' : scope === 'restart' ? 'Restart' : 'Quit', 'Keep working'],
    defaultId: 1,
    cancelId: 1,
    message:
      scope === 'window'
        ? `Close this window and end ${sessions}?`
        : scope === 'restart'
          ? `Restart and end ${sessions}?`
          : `Quit and end ${sessions}?`,
    detail: `Whatever those terminals are running stops.${scope === 'restart' ? ' The windows open again as they were.' : ''}${kept}`,
  });
  return response === 0;
}

/** Conversations already spoken for by another live session. */
function claimedConversations(exceptSessionId) {
  const claimed = new Set();
  for (const id of liveSessions) {
    if (id === exceptSessionId) continue;
    const conversation = db.getSession(id)?.claudeSessionId;
    if (conversation) claimed.add(conversation);
  }
  return claimed;
}

/** Live sessions across every window, for the lists that show more than one. */
function roster() {
  return [...liveSessions]
    .map((id) => db.getSession(id))
    .filter(Boolean)
    .map((row) => ({
      id: row.id,
      windowId: row.windowId,
      profileId: row.profileId,
      profileName: row.profileName,
      title: row.title,
      cwd: row.lastCwd || row.startCwd,
      kind: row.kind,
      groupId: row.groupId,
    }));
}

let rosterTimer = null;
/**
 * Somebody typed into a session, which is the plainest evidence there is that
 * they are working in it.
 *
 * The other evidence is a turn landing in the conversation, and that one is
 * recorded where the turns are read. This covers what that cannot: a shell,
 * and a session whose conversation is not being kept.
 *
 * Deliberately *not* output. A restore prints in every tab it reopens — Claude's
 * banner, a resumed command's first line — so an app that counted printing as
 * work would mark thirty-nine sessions as worked on the moment it launched,
 * which is the exact bug this is here to fix.
 *
 * Throttled, because a keystroke is a keystroke: a minute's resolution is more
 * than a list sorted by day needs, and the alternative is a database write per
 * character typed.
 */
const NOTE_TYPING_EVERY = 60 * 1000;
const lastNoted = new Map();
function noteTyping(sessionId) {
  if (!sessionId || !db) return;
  const now = Date.now();
  if (now - (lastNoted.get(sessionId) ?? 0) < NOTE_TYPING_EVERY) return;
  lastNoted.set(sessionId, now);
  try {
    db.noteWork(sessionId, now);
  } catch {
    /* a history that is a minute stale is not worth failing a keystroke over */
  }
}

/** Coalesced: a burst of session changes should cost one broadcast, not ten. */
function announceRoster() {
  clearTimeout(rosterTimer);
  rosterTimer = setTimeout(() => send('sessions:roster', roster()), 250);
}

/** Once migrated, the old JSON file is a stale second copy of the same data. */
function retireLegacyWorkspace() {
  const file = path.join(app.getPath('userData'), 'workspace.json');
  try {
    if (db.openWindows().length && fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
      console.log('[db] removed the superseded workspace.json');
    }
  } catch {
    /* leaving it costs nothing but a few KB */
  }
}

/**
 * Nothing this app spawned outlives it.
 *
 * The window's own handler already stops the streams it owns, and that covers
 * every ordinary way a window goes away. This is the other ways — quit while a
 * window is mid-close, a reload, anything that skips it — because a `kubectl
 * port-forward` nobody stopped is a port still open on the machine, and a
 * followed log is a process still talking to a cluster on behalf of an app that
 * is gone.
 */

/*
 * The applications are stopped and given a moment to go before the app does.
 * A quit that returned while the JVMs were still shutting down would leave
 * them running with nothing on screen to show it.
 */
let springStopped = false;
app.on('will-quit', () => {
  debuggers.closeAll();
  // What the meter had open is settled, so it is not lost with the app.
  try { activityMeter?.flush(Date.now()); } catch { /* quitting either way */ }
  // The phones are told the computer is going, rather than left to time out.
  remoteServer?.stop('Smart Terminal quit on the computer.');
  kubeStreams.stopAll();
  kubeForwards.stopAll();
  // A saved forward left running would be an open port into a cluster with no app to show it.
  pfService?.stop();
  rcService?.stop();
  // A `claude -p` nobody can see would go on spending on the person's account.
  reviewService?.stop();
  // Nothing is left in the background class by an app that is gone.
  resourceGovernor?.stop();
  jenkinsService?.stop();
  tasksService?.stop();
  // Open connections are closed rather than left for each server to time out.
  rdbService?.stop();
  orgService?.stop();
  teamsBot?.stop();
  diskUsage?.stop();
  housekeepingMonitor?.stop();
  // A Gradle client asked for a task list is a JVM that would otherwise
  // outlive the app by up to three minutes.
  buildTools.stopAll();
  // Whatever is still going — a run that began after the stop — gets its signal on the way out.
  if (!springStopped) springRuns.stopAll({ grace: 0 });
  jsRuns.stopAll();
  buildTasks.stopAll();
  // Closed last, once everything that writes to it has been told to stop.
  db?.close();
  /*
   * The database file given back its space, once: after old conversations
   * went and before incremental vacuum was on. The windows are gone and the
   * main connection closed by now, so the seconds it takes are seen by nobody.
   */
  retention?.stop();
  try {
    if (retention?.compactNow()) console.log('[db] compacted after removing old conversations');
  } catch (error) {
    console.warn(`[db] compacting failed: ${error?.message ?? error}`);
  }
});

/*
 * One hole, stated rather than papered over: a `kill` from outside.
 *
 * Electron's main process terminates on SIGTERM without running any JavaScript,
 * so a handler here would be a promise that is never kept — measured, not
 * assumed. Quitting, closing the window and `app.quit()` all reap properly; a
 * force-kill can leave a `kubectl` watching a cluster for an app that is gone,
 * and the honest answer is that it happens during development and not to
 * anybody using the app.
 */

/**
 * A step of the quit failed after the quit was held back for it: nothing would
 * ever start it again, and an install waiting on it would wait forever.
 */
function quitFailed(error) {
  console.warn(`[quit] a step failed: ${error?.stack ?? error}`);
  relaunchRequested = false;
  updates?.quitCancelled();
}

app.on('before-quit', (event) => {
  // Before anything is ended: once the sessions are closed and the database with them, a window that then refuses to go is a window over nothing.
  const unsaved = discardAll ? 0 : [...unsavedByWindow.values()].reduce((sum, count) => sum + count, 0);
  if (unsaved) {
    event.preventDefault();
    settleUnsaved([...windows.entries()], 'app').then((confirmed) => {
      if (!confirmed) { relaunchRequested = false; updates?.quitCancelled(); return; }
      discardAll = true;
      setImmediate(() => app.quit());
    }).catch(quitFailed);
    return;
  }
  if (!quitConfirmed) {
    const running = runningIn();
    // A Spring Boot application is running work too: quitting stops it.
    running.spring = springRuns.liveCount;
    if (running.total || running.spring) {
      event.preventDefault();
      confirmClosing(BrowserWindow.getFocusedWindow(), running, relaunchRequested ? 'restart' : 'app').then((confirmed) => {
        if (!confirmed) {
          relaunchRequested = false;
          // An install asked for this quit and the quit was refused, so the
          // install is not happening. The script waiting outside works that out
          // for itself and leaves; the panel has to be told.
          updates?.quitCancelled();
          // The edits were agreed to be lost for a quit that is not happening.
          discardAll = false;
          return;
        }
        quitConfirmed = true;
        // Quitting again from inside a cancelled quit is ignored; letting the
        // current sequence unwind first makes the second one take.
        setImmediate(() => app.quit());
      }).catch(quitFailed);
      return;
    }
  }

  /*
   * The applications first, and the rest of the quit only once they are gone.
   * Done here, with the database still open and the windows still up, rather
   * than from `will-quit`: a quit cancelled there and started again would run
   * this handler a second time against a database already closed.
   */
  if (!springStopped && springRuns.liveCount) {
    event.preventDefault();
    springRuns.stopAll().then(() => {
      springStopped = true;
      setImmediate(() => app.quit());
    }).catch(quitFailed);
    return;
  }
  // The company server hears that this device is closing, so it shows as away now; a second and a half at most.
  if (!orgToldBye && orgService?.token()) {
    event.preventDefault();
    orgToldBye = true;
    orgService.goodbye().finally(() => setImmediate(() => app.quit()));
    return;
  }
  // A quit that is already under way: nothing here is done twice.
  if (isQuitting) return;

  isQuitting = true;
  // Asked for from the menu: the new copy starts once this one has exited.
  if (relaunchRequested) app.relaunch();
  // Re-assert every window still on screen as open. Relying on the close handler
  // to skip itself is one flag away from losing a window on the next launch, and
  // a window that does not come back takes its whole layout with it.
  for (const [id, win] of windows) {
    if (win.isDestroyed()) continue;
    const stored = db?.loadWorkspace(id);
    db?.saveWorkspace(id, {
      layout: stored?.layout ?? null,
      settings: stored?.settings ?? {},
      activeLeaf: stored?.activeLeaf ?? null,
      groups: stored?.groups ?? [],
      minimized: stored?.minimized ?? [],
      bounds: win.getBounds(),
    });
  }

  // One last copy of every conversation before the processes go away.
  context?.snapshotAll();
  context?.stop();
  for (const sessionId of liveSessions) db?.endSession(sessionId, null);
  clearInterval(adoptionSweep);
  cwdWatcher?.stop();
  ptys?.killAll();
});
