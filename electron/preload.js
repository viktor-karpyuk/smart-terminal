'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/** Subscribe helper that returns an unsubscribe function. */
function on(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.off(channel, listener);
}

/** Which window this renderer is, passed in when the window was created. */
const windowId =
  process.argv.find((arg) => arg.startsWith('--smart-terminal-window='))?.split('=')[1] ?? 'main';

/** What this window is: the whole workbench, or one project in an IDE window of its own. */
const windowKind = (() => {
  const named = process.argv.find((arg) => arg.startsWith('--smart-terminal-window-kind='))?.split('=')[1];
  return named === 'ide' || named === 'panel' ? named : 'main';
})();

/**
 * A window of another of the person's computers (remote-client.js): every
 * call goes there, but the few that only make sense here (remote-wire.js).
 * The page is the app's own and never knows the difference, except for the
 * strip that says which computer it is and whether it is connected.
 */
const remoteMachine = process.argv.find((arg) => arg.startsWith('--smart-terminal-remote='))?.split('=').slice(1).join('=') ?? '';
if (remoteMachine) {
  const { HERE } = require('./remote-wire');
  const invokeHere = ipcRenderer.invoke.bind(ipcRenderer);
  const sendHere = ipcRenderer.send.bind(ipcRenderer);
  ipcRenderer.invoke = (channel, ...args) => (HERE.has(channel) ? invokeHere(channel, ...args) : invokeHere('remote-machine:invoke', channel, args));
  ipcRenderer.send = (channel, ...args) => (HERE.has(channel) ? sendHere(channel, ...args) : sendHere('remote-machine:send', channel, args));
  const label = decodeURIComponent(remoteMachine);
  window.addEventListener('DOMContentLoaded', () => {
    const strip = document.createElement('div');
    strip.setAttribute('role', 'status');
    strip.style.cssText = 'position:fixed;left:50%;bottom:30px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;'
      + 'font:500 11px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;letter-spacing:.02em;padding:5px 10px;border-radius:999px;'
      + 'background:rgba(76,141,255,.16);color:#9fc2ff;border:1px solid rgba(76,141,255,.35);backdrop-filter:blur(6px);';
    const show = (connected, reason) => {
      strip.textContent = connected ? `● ${label}` : `○ ${label} — reconnecting…`;
      strip.title = connected ? `This window is ${label}: everything in it runs there.` : String(reason || '');
      strip.style.background = connected ? 'rgba(76,141,255,.16)' : 'rgba(255,170,60,.16)';
      strip.style.color = connected ? '#9fc2ff' : '#ffc884';
      strip.style.borderColor = connected ? 'rgba(76,141,255,.35)' : 'rgba(255,170,60,.4)';
    };
    show(true);
    document.body.appendChild(strip);
    ipcRenderer.on('remote-machine:state', (_event, state) => show(Boolean(state?.connected), state?.reason));
  });
}

contextBridge.exposeInMainWorld('api', {
  // A window of another computer shows that computer's paths and keys.
  platform: process.argv.find((arg) => arg.startsWith('--smart-terminal-remote-platform='))?.split('=')[1] || process.platform,
  windowId,
  windowKind,
  /** The other computer this window is, or '' for this computer's own. */
  remoteMachine: remoteMachine ? decodeURIComponent(remoteMachine) : '',
  /** A project, out into an IDE window of its own; back into the workbench; and what one window hands the next. */
  ideWindow: {
    open: (payload) => ipcRenderer.invoke('window:open-ide', payload),
    giveBack: (payload) => ipcRenderer.invoke('window:return-ide', payload),
    take: () => ipcRenderer.invoke('window:take-handoff'),
    onHandoff: (handler) => on('window:handoff', handler),
    /** What a folder shows, told to its project's session. */
    showing: (sessionId, active, open) => ipcRenderer.send('ide:showing', { sessionId, active, open }),
  },
  newWindow: () => ipcRenderer.send('window:new'),
  /** Open the last window that was closed, with everything that was in it. */
  reopenWindow: () => ipcRenderer.send('window:reopen'),
  version: () => ipcRenderer.invoke('app:version'),

  /**
   * Which version is out there, and taking it.
   *
   * Every call answers with the whole state rather than with what it did, and
   * the same state arrives on `onState` whenever anything moves it — a download
   * has progress, and progress is not something a reply can carry.
   */
  updates: {
    state: () => ipcRenderer.invoke('updates:state'),
    check: (force = false) => ipcRenderer.invoke('updates:check', { force }),
    download: () => ipcRenderer.invoke('updates:download'),
    install: () => ipcRenderer.invoke('updates:install'),
    skip: () => ipcRenderer.invoke('updates:skip'),
    configure: (options) => ipcRenderer.invoke('updates:configure', options),
    cancel: () => ipcRenderer.send('updates:cancel'),
    openLog: () => ipcRenderer.send('updates:open-log'),
    onState: (handler) => on('updates:state', handler),
  },

  pty: {
    create: (options) => ipcRenderer.invoke('pty:create', options),
    write: (id, data) => ipcRenderer.send('pty:write', { id, data }),
    resize: (id, cols, rows) => ipcRenderer.send('pty:resize', { id, cols, rows }),
    flow: (id, paused) => ipcRenderer.send('pty:flow', { id, paused }),
    shown: (id, visible) => ipcRenderer.send('pty:shown', { id, visible }),
    /** A terminal's screen, kept for after a restart. */
    saveScrollback: (id, text) => ipcRenderer.send('scrollback:save', { id, text }),
    readScrollback: (id) => ipcRenderer.invoke('scrollback:read', id),
    forgetScrollback: (id) => ipcRenderer.send('scrollback:forget', id),
    clearScrollback: () => ipcRenderer.send('scrollback:clear'),
    kill: (id) => ipcRenderer.send('pty:kill', { id }),
    releaseOrphans: () => ipcRenderer.send('pty:release-orphans'),
    launchLine: (sessionId, profileId) =>
      ipcRenderer.invoke('pty:launch-line', { sessionId, profileId }),
    reassign: (sessionId, profileId) =>
      ipcRenderer.invoke('session:reassign', { sessionId, profileId }),
    onData: (handler) => on('pty:data', handler),
    onExit: (handler) => on('pty:exit', handler),
    onCwd: (handler) => on('pty:cwd', handler),
    onAdopted: (handler) => on('pty:adopted', handler),
    autopilot: (sessionId, on) => ipcRenderer.invoke('autopilot:set', { sessionId, on }),
    reportScreen: (sessionId, text) => ipcRenderer.send('autopilot:screen', { sessionId, text }),
    onAutopilot: (handler) => on('autopilot:state', handler),
  },

  /**
   * The setup file: everything it takes to make another computer yours,
   * sealed with a passphrase. The file itself never comes to the page — it
   * names a passphrase and ticks boxes, and gets names and counts back.
   */
  setup: {
    inventory: () => ipcRenderer.invoke('setup:inventory'),
    export: (options) => ipcRenderer.invoke('setup:export', options),
    pick: () => ipcRenderer.invoke('setup:pick'),
    unlock: (passphrase) => ipcRenderer.invoke('setup:unlock', { passphrase }),
    apply: (sections) => ipcRenderer.invoke('setup:apply', { sections }),
    forget: () => ipcRenderer.send('setup:forget'),
    /** The same file kept on the company's server: whether there is one, leaving it, bringing it, removing it. */
    server: () => ipcRenderer.invoke('setup:server'),
    keep: (options) => ipcRenderer.invoke('setup:keep', options),
    fetch: () => ipcRenderer.invoke('setup:fetch'),
    unkeep: () => ipcRenderer.invoke('setup:unkeep'),
    onOffer: (handler) => on('setup:offer', handler),
    onProgress: (handler) => on('setup:progress', handler),
  },

  profiles: {
    list: () => ipcRenderer.invoke('profiles:list'),
    save: (profile) => ipcRenderer.invoke('profiles:save', profile),
    remove: (id) => ipcRenderer.invoke('profiles:remove', id),
    discover: () => ipcRenderer.invoke('profiles:discover'),
    suggestConfigDirs: (name) => ipcRenderer.invoke('profiles:suggest-config-dirs', name),
    ensureConfigDir: (dir) => ipcRenderer.invoke('profiles:ensure-config-dir', dir),
  },

  auth: {
    status: (profile, force = false) => ipcRenderer.invoke('auth:status', { profile, force }),
  },

  usage: {
    read: (profileId, force = false) => ipcRenderer.invoke('usage:read', { profileId, force }),
  },

  session: {
    /** Interrupt it, write down where it was, and put it down. */
    pause: (sessionId, ptyId, { working = true } = {}) => ipcRenderer.invoke('session:pause', { sessionId, ptyId, working }),
  },

  analysis: {
    session: (sessionId, force = false) => ipcRenderer.invoke('analysis:session', { sessionId, force }),
    all: () => ipcRenderer.invoke('analysis:all'),
    live: () => ipcRenderer.invoke('analysis:live'),
    advice: (payload) => ipcRenderer.invoke('analysis:advice', payload),
    adviceHeld: (sessionId) => ipcRenderer.invoke('analysis:advice-held', sessionId),
    tell: (sessionId, text) => ipcRenderer.invoke('analysis:tell', { sessionId, text }),
    brief: (sessionId) => ipcRenderer.invoke('analysis:brief', sessionId),
    forget: (sessionId) => ipcRenderer.send('analysis:forget', sessionId),
    history: (sessionId) => ipcRenderer.invoke('analysis:history', sessionId),
    dbHealth: (deep = false) => ipcRenderer.invoke('db:health', { deep }),
    dbMaintain: (options) => ipcRenderer.invoke('db:maintain', options),
    dbTables: (fresh = false) => ipcRenderer.invoke('db:tables', { fresh }),
    dbRetentionPreview: (days) => ipcRenderer.invoke('db:retention-preview', { days }),
    dbTableRows: (query) => ipcRenderer.invoke('db:table-rows', query),
    dbTableValue: (query) => ipcRenderer.invoke('db:table-value', query),
    handOver: (sessionId, text) => ipcRenderer.invoke('analysis:hand-over', { sessionId, text }),
    onChanged: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('analysis:changed', handler);
      return () => ipcRenderer.removeListener('analysis:changed', handler);
    },
  },
  context: {
    info: (sessionId) => ipcRenderer.invoke('context:info', sessionId),
    save: (sessionId) => ipcRenderer.invoke('context:save', sessionId),
    handoff: (payload) => ipcRenderer.invoke('context:handoff', payload),
    forget: (sessionId) => ipcRenderer.send('context:forget', sessionId),
    release: (sessionId) => ipcRenderer.send('context:release', sessionId),
  },

  groups: {
    list: () => ipcRenderer.invoke('groups:list'),
    save: (groups) => ipcRenderer.send('groups:save', groups),
    forget: (groupId) => ipcRenderer.send('groups:forget', groupId),
    onChanged: (handler) => on('groups:changed', handler),
  },

  sessions: {
    roster: () => ipcRenderer.invoke('sessions:roster'),
    stop: (sessionId) => ipcRenderer.invoke('sessions:stop', sessionId),
    onStopped: (handler) => on('session:stopped', handler),
    onRoster: (handler) => on('sessions:roster', handler),
    focusWindow: (windowId) => ipcRenderer.send('window:focus', windowId),
  },

  history: {
    sessions: (options) => ipcRenderer.invoke('db:sessions', options),
    /** Just the transcript size of the sessions named. Asked for on a timer. */
    sessionSizes: (ids) => ipcRenderer.invoke('db:session-sizes', ids),
    session: (id) => ipcRenderer.invoke('db:session', id),
    handoffs: (limit) => ipcRenderer.invoke('db:handoffs', limit),
    carryOver: (sessionId, profileId) =>
      ipcRenderer.invoke('db:carry-over', { sessionId, profileId }),
    deleteSession: (sessionId) => ipcRenderer.invoke('db:delete-session', sessionId),
    clearHistory: (options) => ipcRenderer.invoke('db:clear-history', options),
    groups: (options) => ipcRenderer.invoke('db:groups', options),
    recentFolders: (limit) => ipcRenderer.invoke('db:recent-folders', limit),
    groupMembers: (groupId) => ipcRenderer.invoke('db:group-members', groupId),
    deleteGroup: (groupId) => ipcRenderer.invoke('db:delete-group', groupId),
    excerpts: (sessionId, query) => ipcRenderer.invoke('db:excerpts', { sessionId, query }),
    setStoreTranscript: (sessionId, enabled) =>
      ipcRenderer.invoke('db:store-transcript', { sessionId, enabled }),
    transcript: (sessionId, limit) => ipcRenderer.invoke('db:transcript', { sessionId, limit }),
    storage: () => ipcRenderer.invoke('db:storage'),
    setCommandOutput: (withCommands) => ipcRenderer.send('db:command-output', withCommands),
    setRecordDefault: (enabled) => ipcRenderer.send('db:record-default', enabled),
    setRetention: (days) => ipcRenderer.send('db:retention', days),
    forgetAllTranscripts: () => ipcRenderer.invoke('db:forget-all-transcripts'),
    rename: (sessionId, title) => ipcRenderer.send('db:rename', { sessionId, title }),
    setResumeCommand: (sessionId, on) => ipcRenderer.send('db:resume-command', { sessionId, on }),
    updateCwd: (sessionId, cwd) => ipcRenderer.send('db:cwd', { sessionId, cwd }),
    endSession: (sessionId, exitCode) => ipcRenderer.send('db:end-session', { sessionId, exitCode }),
    recordHandoff: (entry) => ipcRenderer.send('db:handoff', entry),
  },

  workspace: {
    load: () => ipcRenderer.invoke('workspace:load'),
    save: (state) => ipcRenderer.send('workspace:save', state),
  },

  files: {
    list: (dir) => ipcRenderer.invoke('files:list', dir),
    /** Files and folders whose name matches, under one root. Bounded; may come back cut short. */
    find: (root, query, options) => ipcRenderer.invoke('files:find', { root, query, ...options }),
    search: (root, options) => ipcRenderer.invoke('files:search', { root, ...options }),
    replace: (root, files, options) => ipcRenderer.invoke('files:replace', { root, files, ...options }),
    read: (file) => ipcRenderer.invoke('files:read', file),
    /** Which of these absolute paths are files. */
    which: (paths) => ipcRenderer.invoke('files:which', paths),
    // `expectedMtimeMs` is what the editor loaded; the main process refuses the
    // write if disk has moved on, unless `force` says to go over it anyway.
    write: (file, text, options) => ipcRenderer.invoke('files:write', { file, text, ...options }),
    watch: (file, mtimeMs) => ipcRenderer.send('files:watch', { file, mtimeMs }),
    unwatch: (file) => ipcRenderer.send('files:unwatch', { file }),
    onChanged: (handler) => on('files:changed', handler),
    /** The folder a panel is showing, so the tree notices what appears in it. */
    watchTree: (root) => ipcRenderer.send('files:watch-tree', root),
    unwatchTree: (root) => ipcRenderer.send('files:unwatch-tree', root),
    onTreeChanged: (handler) => on('tree:changed', handler),
    reveal: (file) => ipcRenderer.send('files:reveal', file),
    /** Changing the tree. Each answers `{ ok, path }` or `{ ok: false, error }`. */
    rename: (from, to) => ipcRenderer.invoke('files:rename', { from, to }),
    move: (from, dir) => ipcRenderer.invoke('files:move', { from, dir }),
    create: (dir, name, kind) => ipcRenderer.invoke('files:create', { dir, name, kind }),
    duplicate: (file) => ipcRenderer.invoke('files:duplicate', { file }),
    /** Files and folders onto the clipboard, the way Finder puts them there. */
    copy: (paths) => ipcRenderer.invoke('files:copy', { paths }),
    /** What files the clipboard holds now — copied here or in Finder. */
    clipboard: () => ipcRenderer.invoke('files:clipboard'),
    /** Copies of what the clipboard holds, into a folder. Taken names become "name copy". */
    paste: (dir) => ipcRenderer.invoke('files:paste', { dir }),
    /** To the Trash, never gone for good. */
    trash: (file) => ipcRenderer.invoke('files:trash', { file }),
  },

  /** Builds run in the background, with their progress. */
  tasks: {
    start: (args) => ipcRenderer.invoke('tasks:start', args),
    list: () => ipcRenderer.invoke('tasks:list'),
    output: (id) => ipcRenderer.invoke('tasks:output', id),
    cancel: (id) => ipcRenderer.invoke('tasks:cancel', id),
    dismiss: (id) => ipcRenderer.invoke('tasks:dismiss', id),
    onChanged: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('tasks:changed', handler);
      return () => ipcRenderer.removeListener('tasks:changed', handler);
    },
  },
  /** What language extensions need from the disk, asked for by the explorer on their behalf. */
  project: {
    get: (root) => ipcRenderer.invoke('project:get', { root }),
    set: (root, patch) => ipcRenderer.invoke('project:set', { root, patch }),
    modules: (root) => ipcRenderer.invoke('project:modules', { root }),
    sdks: () => ipcRenderer.invoke('project:sdks'),
    addSdk: (home, name) => ipcRenderer.invoke('project:addSdk', { home, name }),
    removeSdk: (home) => ipcRenderer.invoke('project:removeSdk', { home }),
    recents: () => ipcRenderer.invoke('project:recents'),
    remember: (file, name) => ipcRenderer.invoke('project:remember', { file, name }),
    forget: (file) => ipcRenderer.invoke('project:forget', { file }),
    pick: (startIn) => ipcRenderer.invoke('project:pick', { startIn }),
    buildFileIn: (dir) => ipcRenderer.invoke('project:buildFileIn', { dir }),
  },
  debug: {
    breakpoints: (list) => ipcRenderer.invoke('debug:breakpoints', { list }),
    command: (args) => ipcRenderer.invoke('debug:command', args),
    sessions: () => ipcRenderer.invoke('debug:sessions'),
    onEvent: (fn) => {
      const listener = (_e, payload) => fn(payload);
      ipcRenderer.on('debug:event', listener);
      return () => ipcRenderer.removeListener('debug:event', listener);
    },
  },
  lang: {
    heads: (items) => ipcRenderer.invoke('lang:heads', { items }),
    probe: (dirs, names, checks) => ipcRenderer.invoke('lang:probe', { dirs, names, checks }),
    walk: (root, options) => ipcRenderer.invoke('lang:walk', { root, ...(options ?? {}) }),
    locate: (root, tails) => ipcRenderer.invoke('lang:locate', { root, tails }),
    librarySource: (names, from) => ipcRenderer.invoke('lang:librarySource', { names, from }),
  },
  extensions: {
    list: () => ipcRenderer.invoke('extensions:list'),
    install: (id) => ipcRenderer.invoke('extensions:install', id),
    remove: (id) => ipcRenderer.invoke('extensions:remove', id),
    /** Put a panel's document where its own frame can fetch it. Null html removes it. */
    stagePanel: (id, html) => ipcRenderer.invoke('extensions:stage-panel', { id, html }),
    /** One picture, as a data URI, or null. Asked for when somebody looks. */
    picture: (id, file) => ipcRenderer.invoke('extensions:picture', { id, file }),
    enable: (id, on) => ipcRenderer.invoke('extensions:enable', { id, on }),
    catalog: (refresh) => ipcRenderer.invoke('extensions:catalog', { refresh: Boolean(refresh) }),
    inspect: (from) => ipcRenderer.invoke('extensions:inspect', from),
    commit: (token) => ipcRenderer.invoke('extensions:commit', token),
    discard: (token) => ipcRenderer.invoke('extensions:discard', token),
    uninstall: (id) => ipcRenderer.invoke('extensions:uninstall', id),
    onChanged: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('extensions:changed', handler);
      return () => ipcRenderer.removeListener('extensions:changed', handler);
    },
  },
  git: {
    watch: (root) => ipcRenderer.send('git:watch', root),
    unwatch: (root) => ipcRenderer.send('git:unwatch', root),
    onChanged: (fn) => {
      // The same signal the file tree listens to: one watcher on the folder,
      // two people interested in what it says.
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('tree:changed', handler);
      return () => ipcRenderer.removeListener('tree:changed', handler);
    },
    /** One call, named. The names are an allowlist on the other side. */
    call: (name, root, args) => ipcRenderer.invoke('git:call', { name, root, args }),
  },

  /**
   * Kubernetes. One named call, and two long-running things.
   *
   * A followed log and a forwarded port both keep talking, so both arrive as
   * events rather than as an answer. `stop` is not optional politeness: a
   * forward nobody stops is a port left open on the machine.
   */
  kube: {
    call: (name, args) => ipcRenderer.invoke('kube:call', { name, args }),
    stream: (id, op, args) => ipcRenderer.invoke('kube:stream', { id, op, args }),
    stopStream: (id) => ipcRenderer.invoke('kube:stream-stop', id),
    forwards: (ids) => ipcRenderer.invoke('kube:forwards', ids),
    openForward: (id) => ipcRenderer.invoke('kube:forward-open', id),
    onStream: (fn) => {
      const data = (_e, payload) => fn({ ...payload, done: false });
      const end = (_e, payload) => fn({ ...payload, done: true, text: '' });
      ipcRenderer.on('kube:stream-data', data);
      ipcRenderer.on('kube:stream-end', end);
      return () => {
        ipcRenderer.removeListener('kube:stream-data', data);
        ipcRenderer.removeListener('kube:stream-end', end);
      };
    },
  },

  /**
   * Spring Boot. One named call, and two things the app pushes: what a running
   * application printed, and where each run stands. Both go to every window;
   * a panel keeps what is under its own folder.
   */
  spring: {
    call: (name, args) => ipcRenderer.invoke('spring:call', { name, args }),
    onOutput: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('spring:output', handler);
      return () => ipcRenderer.removeListener('spring:output', handler);
    },
    onState: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('spring:state', handler);
      return () => ipcRenderer.removeListener('spring:state', handler);
    },
  },

  /**
   * Code Reviewer: one call for every verb, and one event stream — work in
   * progress, and "something about this PR changed, read it again".
   */
  /** Work on another of your computers: sent there, a session handed over, and how it went. */
  remoteWork: {
    call: (name, args) => ipcRenderer.invoke('remote-work:call', { name, args }),
    onEvent: (handler) => on('remote-work:event', handler),
  },

  review: {
    call: (name, args) => ipcRenderer.invoke('review:call', { name, args }),
    onEvent: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('review:event', handler);
      return () => ipcRenderer.removeListener('review:event', handler);
    },
    // A notification about a pull request was clicked: where it was about.
    onOpen: (fn) => {
      const handler = (_e, place) => fn(place);
      ipcRenderer.on('review:open', handler);
      return () => ipcRenderer.removeListener('review:open', handler);
    },
  },

  org: {
    call: (name, args) => ipcRenderer.invoke('org:call', { name, args }),
  },
  teams: {
    call: (name, args) => ipcRenderer.invoke('teams:call', { name, args }),
    onEvent: (handler) => on('teams:event', handler),
  },
  /** The person's other computers: pairing, and whether they may control this one. */
  computers: {
    call: (name, args) => ipcRenderer.invoke('computers:call', { name, args }),
    onChanged: (handler) => on('computers:changed', handler),
  },

  /** Remote: the phone's server, one door for its panel, and one event for "read it again". */
  remote: {
    call: (name, args) => ipcRenderer.invoke('remote:call', { name, args }),
    onEvent: (handler) => on('remote:event', handler),
  },

  /** Jenkins: one door, and one stream of "something changed, read it again". */
  /** Databases: every verb through one call. Connections and their passwords stay on the other side. */
  rdb: {
    call: (name, args) => ipcRenderer.invoke('rdb:call', { name, args }),
  },
  /** Port Forward: saved forwards, and one stream of "this one changed state". */
  docker: {
    call: (name, args) => ipcRenderer.invoke('docker:call', { name, args }),
  },
  /** JavaScript and TypeScript applications: one named call, and what their runs print and where they stand. */
  js: {
    call: (name, args) => ipcRenderer.invoke('js:call', { name, args }),
    onOutput: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('js:output', handler);
      return () => ipcRenderer.removeListener('js:output', handler);
    },
    onState: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('js:state', handler);
      return () => ipcRenderer.removeListener('js:state', handler);
    },
  },
  pf: {
    call: (name, args) => ipcRenderer.invoke('pf:call', { name, args }),
    onEvent: (handler) => on('pf:event', handler),
  },
  /** Remote Control: saved computers, and news of their connections. A screen's pictures do not come this way: see `rc:port` below. */
  rc: {
    call: (name, args) => ipcRenderer.invoke('rc:call', { name, args }),
    onEvent: (handler) => on('rc:event', handler),
  },
  jenkins: {
    call: (name, args) => ipcRenderer.invoke('jenkins:call', { name, args }),
    onEvent: (handler) => on('jenkins:event', handler),
    // A notification was clicked: show the place it was about.
    onOpen: (handler) => on('jenkins:open', handler),
    // Something worth saying, in the app: what a notification would have said.
    onNotice: (handler) => on('jenkins:notice', handler),
    // The system refused to show one: the app says why, once.
    onNoticeBlocked: (handler) => on('jenkins:notice-blocked', handler),
  },

  /** Timelogbook v4: one door, and one event for "the connection changed, read it again". */
  taskBoard: {
    call: (name, args) => ipcRenderer.invoke('tasks:call', { name, args }),
    onEvent: (handler) => on('tasks:event', handler),
  },
  timelogbook: {
    call: (name, args) => ipcRenderer.invoke('timelogbook:call', { name, args }),
    onEvent: (handler) => on('timelogbook:event', handler),
  },

  /** Kubrik OS: the same, for the ERP's MCP gateway. */
  kubrik: {
    call: (name, args) => ipcRenderer.invoke('kubrik:call', { name, args }),
    onEvent: (handler) => on('kubrik:event', handler),
  },

  /** Maven and Gradle: read by the main process, run by a terminal. */
  build: {
    call: (name, args) => ipcRenderer.invoke('build:call', { name, args }),
  },

  /** Helm: a different tool, a different door. */
  helm: {
    call: (name, args) => ipcRenderer.invoke('helm:call', { name, args }),
  },

  system: {
    pickDirectory: (startIn) => ipcRenderer.invoke('system:pick-directory', startIn),
    homedir: () => ipcRenderer.invoke('system:homedir'),
    paths: () => ipcRenderer.invoke('system:paths'),
    openExternal: (url) => ipcRenderer.send('system:open-external', url),
    /** How many files this window holds edited and unsaved, said whenever it changes: a quit asks about them before it ends anything. */
    unsaved: (count) => ipcRenderer.send('system:unsaved', count),
    /** A quit or a close asks this window to write what it can first; it answers how many files stay unsaved. */
    onSaveAll: (handler) => {
      const listener = async (_event, requestId) => {
        let left = 0;
        try {
          left = await handler();
        } catch {
          left = -1;
        }
        ipcRenderer.send('system:saved-all', requestId, left);
      };
      ipcRenderer.on('system:save-all', listener);
      return () => ipcRenderer.removeListener('system:save-all', listener);
    },
    /** This window's groups and the sessions in each, for the Groups menu. */
    groups: (list) => ipcRenderer.send('system:groups', list),
    /** Save some text to a file the person picks. The dialog is the consent. */
    saveText: (name, text) => ipcRenderer.invoke('system:save-text', { name, text }),
    // An image on the clipboard, written down so its path can be pasted.
    saveImage: (data, type) => ipcRenderer.invoke('system:save-image', { data, type }),
    // The dock's number (or the taskbar's): what is waiting on you.
    setBadge: (count) => ipcRenderer.invoke('app:set-badge', count),
  },

  /** What is on disk and can be given back: sessions, build caches, the Code Reviewer's clones, old installers. */
  /** A ceiling on what the sessions take of the machine. See electron/resource-governor.js. */
  resources: {
    limits: (limits) => ipcRenderer.invoke('resources:limits', limits),
    machine: () => ipcRenderer.invoke('resources:machine'),
    hold: (ptyIds) => ipcRenderer.send('resources:hold', ptyIds),
    onUsage: (handler) => on('resources:usage', handler),
  },
  housekeeping: {
    inventory: () => ipcRenderer.invoke('housekeeping:inventory'),
    measure: (paths, force = false) => ipcRenderer.invoke('housekeeping:measure', { paths, force }),
    free: (ids) => ipcRenderer.invoke('housekeeping:free', ids),
    deleteSessions: (ids) => ipcRenderer.invoke('housekeeping:delete-sessions', ids),
    forgetTranscripts: (ids) => ipcRenderer.invoke('housekeeping:forget-transcripts', ids),
    discardWorkshops: (ids) => ipcRenderer.invoke('housekeeping:discard-workshops', ids),
    removeWorktrees: (ids) => ipcRenderer.invoke('housekeeping:remove-worktrees', ids),
    repairWorktrees: (ids) => ipcRenderer.invoke('housekeeping:repair-worktrees', ids),
    closing: (path) => ipcRenderer.invoke('housekeeping:closing', path),
    refreshPrs: (ids) => ipcRenderer.invoke('housekeeping:refresh-prs', ids ?? null),
    onPrs: (handler) => on('housekeeping:prs', handler),
    /** The briefing a Claude session opened in a worktree is handed: branch, unmerged commits, uncommitted files, the ask. */
    refreshWorktree: (path) => ipcRenderer.invoke('housekeeping:refresh-worktree', path),
    onWorktree: (handler) => on('housekeeping:worktree', handler),
    inBase: (path) => ipcRenderer.invoke('housekeeping:in-base', path),
    markInBase: (input) => ipcRenderer.invoke('housekeeping:mark-in-base', input),
    prDraft: (path) => ipcRenderer.invoke('housekeeping:pr-draft', path),
    createPr: (input) => ipcRenderer.invoke('housekeeping:create-pr', input),
    worktreesBrief: (paths) => ipcRenderer.invoke('housekeeping:worktrees-brief', paths),
    worktreeBrief: (path) => ipcRenderer.invoke('housekeeping:worktree-brief', path),
    roots: () => ipcRenderer.invoke('housekeeping:roots'),
    addRoot: (folder) => ipcRenderer.invoke('housekeeping:add-root', folder),
    removeRoot: (folder) => ipcRenderer.invoke('housekeeping:remove-root', folder),
    log: (limit) => ipcRenderer.invoke('housekeeping:log', limit),
    // A size landed while measuring: the row can fill in.
    onSize: (handler) => on('housekeeping:size', handler),
    // An action or an inventory moved on: which item, how many of how many, how much so far.
    onProgress: (handler) => on('housekeeping:progress', handler),
    /** The health job: readings against lines, and where things are heading. */
    health: (fresh = false) => ipcRenderer.invoke('housekeeping:health', { fresh }),
    setThreshold: (metric, level, value) => ipcRenderer.invoke('housekeeping:set-threshold', { metric, level, value }),
    measureNow: () => ipcRenderer.invoke('housekeeping:measure-now'),
    /** The last inventory kept, for an instant open; `stale` says a fresh one is worth reading. */
    snapshot: () => ipcRenderer.invoke('housekeeping:snapshot'),
    /** Names or globs a build makes again, beyond the cache list; with a list, sets them. */
    regenerable: (list) => ipcRenderer.invoke('housekeeping:regenerable', list),
    /** What was given back and how things moved over the last days. */
    stats: (days) => ipcRenderer.invoke('housekeeping:stats', days),
    /** The panel's own plan, in order, with actions. */
    advice: () => ipcRenderer.invoke('housekeeping:advice'),
    /** One quick action by name, over the ids the plan named. */
    act: (id, ids) => ipcRenderer.invoke('housekeeping:act', { id, ids }),
    /** Removals as jobs: queued, one item at a time, stoppable, resumable after the app was closed. */
    jobs: () => ipcRenderer.invoke('housekeeping:jobs'),
    jobStart: (kind, ids, labels, title) => ipcRenderer.invoke('housekeeping:job-start', { kind, ids, labels, title }),
    jobPause: (id) => ipcRenderer.invoke('housekeeping:job-pause', id),
    jobResume: (id) => ipcRenderer.invoke('housekeeping:job-resume', id),
    jobCancel: (id) => ipcRenderer.invoke('housekeeping:job-cancel', id),
    jobDismiss: (id) => ipcRenderer.invoke('housekeeping:job-dismiss', id),
    onJob: (handler) => on('housekeeping:job', handler),
    /** Is the session's folder a finished worktree? The main process asks, and offers. */
    checkSessionWorktree: (ptyId) => ipcRenderer.invoke('housekeeping:check-session-worktree', ptyId),
    /** A small switch by name; with a value, sets it. */
    pref: (key, value) => ipcRenderer.invoke('housekeeping:pref', { key, value }),
    /** The briefing Ask Claude hands to a session: health, memory, processes, disk, worktrees. */
    brief: (question) => ipcRenderer.invoke('housekeeping:brief', { question }),
    onHealth: (handler) => on('housekeeping:health', handler),
    // A notification was clicked: show the panel.
    onOpen: (handler) => on('housekeeping:open', handler),
  },

  onMenuAction: (handler) => on('menu:action', handler),
});

/*
 * A pipe from a Remote Control panel straight to the process that holds the
 * connection. The main process makes it and sends one end here; a port cannot
 * be handed across as a value, so it is posted to the page, which gives it to
 * the panel it is labelled for. After that, pictures and keys go between the
 * panel and that process without this window's thread carrying any of them.
 */
ipcRenderer.on('rc:port', (event, info) => {
  window.postMessage({ smartTerminalPort: 'rc', tag: String(info?.tag ?? ''), id: String(info?.id ?? '') }, '*', event.ports);
});
