'use strict';
const { Menu, app, shell, BrowserWindow, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

/**
 * App menu. Accelerators live here rather than in the renderer so they fire
 * reliably even while xterm has keyboard focus.
 *
 * Laid out the way desktop apps are: the app itself first (settings, updates,
 * restart, quit — on every platform, not only macOS), then what you edit and
 * the sessions you work in, then how the window is arranged and looks, and
 * last the windows themselves and help.
 */
function buildMenu(send, newWindow, reopenWindow = () => {}, cleanWorktrees = () => {}, groups = [], ops = {}) {
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate({ send, newWindow, reopenWindow, cleanWorktrees, groups, ops })));
}

/** The menu as data, so it can be checked without a menu bar. */
function menuTemplate({ send, newWindow = () => {}, reopenWindow = () => {}, cleanWorktrees = () => {}, groups = [], ops = {}, platform = process.platform }) {
  const isMac = platform === 'darwin';
  const action = (id) => () => send('menu:action', { id });
  const call = (name) => () => ops[name]?.();
  const name = app?.name || 'Smart Terminal';

  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [
    {
      // The app itself. On macOS the system names it; elsewhere it is the first menu, where File would be.
      label: name,
      submenu: [
        ...(isMac ? [{ role: 'about' }] : []),
        // Where macOS has put it in every app since the App Store existed.
        { label: 'Check for Updates…', click: action('updates') },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+Shift+,', click: action('appearance') },
        { label: 'Accounts…', accelerator: 'CmdOrCtrl+,', click: action('profiles') },
        { label: 'Usage limits…', accelerator: 'CmdOrCtrl+U', click: action('usage') },
        { type: 'separator' },
        ...(isMac ? [{ role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }] : []),
        // Quit and open again, with the windows as they were; asks first when sessions are running.
        { label: `Restart ${name}`, click: call('restart') },
        { role: 'quit', label: `Quit ${name}`, accelerator: isMac ? 'Cmd+Q' : 'Ctrl+Q' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        // Copy is not a role: a terminal's selection is drawn, not part of the
        // document, so the system copy would find nothing to take.
        { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: action('copy') },
        // Paste stays a role so the text reaches the terminal as a real paste
        // event, which is what makes it arrive bracketed.
        { role: 'paste' },
        { type: 'separator' },
        { label: 'Select All', accelerator: 'CmdOrCtrl+A', click: action('select-all') },
        { type: 'separator' },
        /*
         * Save is the app's, not the editor's. The editor binds ⌘S too, but a
         * binding inside the editor only fires with the keyboard inside the
         * editor — and the person who just clicked the tree, the tab strip or
         * the terminal underneath and pressed ⌘S meant the file all the same.
         */
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: action('save') },
      ],
    },
    {
      label: 'Session',
      submenu: [
        { label: 'New Claude Session', accelerator: 'CmdOrCtrl+T', click: action('new-claude') },
        { label: 'New Shell', accelerator: 'CmdOrCtrl+Shift+T', click: action('new-shell') },
        { label: 'Duplicate Session', accelerator: 'CmdOrCtrl+Shift+K', click: action('duplicate') },
        { type: 'separator' },
        { label: 'Restart Session', accelerator: 'CmdOrCtrl+R', click: action('restart') },
        { label: 'Run Claude in This Tab', accelerator: 'CmdOrCtrl+Return', click: action('run-claude') },
        { label: 'Rename Session…', accelerator: 'CmdOrCtrl+E', click: action('rename') },
        { type: 'separator' },
        { label: 'Close Session', accelerator: 'CmdOrCtrl+W', click: action('close') },
        { label: 'Reopen Closed Session', accelerator: 'CmdOrCtrl+Alt+T', click: action('reopen-closed') },
        { type: 'separator' },
        { label: 'History…', accelerator: 'CmdOrCtrl+Y', click: action('history') },
      ],
    },
    {
      /*
       * Every group of the window in front, each opening onto the sessions
       * it holds. A menu bar cannot be typed into, so the first item is the
       * search — and on macOS, Help's own search finds these by name too.
       */
      label: 'Groups',
      submenu: [
        { label: 'Find a Group…', accelerator: 'CmdOrCtrl+Shift+G', click: action('groups') },
        { type: 'separator' },
        ...(groups.length
          ? groups.map((group) => ({
              label: `${group.name}${group.sessions.length ? `  (${group.sessions.length})` : ''}`,
              submenu: group.sessions.length
                ? group.sessions.map((session) => ({
                    label: session.name,
                    type: 'checkbox',
                    checked: Boolean(session.front),
                    click: action(`go-session:${session.id}`),
                  }))
                : [{ label: 'No sessions in it', enabled: false }],
            }))
          : [{ label: 'No groups yet', enabled: false }]),
      ],
    },
    {
      label: 'Layout',
      submenu: [
        { label: 'Split Right', accelerator: 'CmdOrCtrl+D', click: action('split-right') },
        { label: 'Split Down', accelerator: 'CmdOrCtrl+Shift+D', click: action('split-down') },
        { type: 'separator' },
        { label: 'Focus Left', accelerator: 'CmdOrCtrl+Alt+Left', click: action('focus-left') },
        { label: 'Focus Right', accelerator: 'CmdOrCtrl+Alt+Right', click: action('focus-right') },
        { label: 'Focus Up', accelerator: 'CmdOrCtrl+Alt+Up', click: action('focus-up') },
        { label: 'Focus Down', accelerator: 'CmdOrCtrl+Alt+Down', click: action('focus-down') },
        { type: 'separator' },
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: action('next-tab') },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: action('prev-tab') },
        // ⌘1…⌘8 for a tab by where it is, ⌘9 for the last, as in a browser. Alt elsewhere: Ctrl+digit is the shell's.
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
          label: n === 9 ? 'Last Tab' : `Tab ${n}`,
          accelerator: `${isMac ? 'Cmd' : 'Alt'}+${n}`,
          click: action(`tab-${n}`),
          visible: false,
        })),
        { type: 'separator' },
        { label: 'Close Pane', accelerator: 'CmdOrCtrl+Alt+W', click: action('close-pane') },
        { label: 'Even Out Splits', accelerator: 'CmdOrCtrl+Alt+0', click: action('even-splits') },
        { label: 'Maximize Pane', accelerator: 'CmdOrCtrl+Alt+Enter', click: action('toggle-zoom') },
        { label: 'Set Section Aside', accelerator: 'CmdOrCtrl+Alt+M', click: action('minimize-pane') },
        { label: 'Bring Back Last Set Aside', accelerator: 'CmdOrCtrl+Alt+Shift+M', click: action('restore-last') },
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: action('toggle-sidebar') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Find in Terminal', accelerator: 'CmdOrCtrl+F', click: action('find') },
        { label: 'Clear Terminal', accelerator: 'CmdOrCtrl+K', click: action('clear') },
        { type: 'separator' },
        { label: 'Bigger Text', accelerator: 'CmdOrCtrl+=', click: action('font-bigger') },
        // The same command under the shifted and numpad keys, since one label can
        // only advertise one of them but people press all three.
        { label: 'Bigger Text', accelerator: 'CmdOrCtrl+Plus', click: action('font-bigger'), visible: false },
        { label: 'Bigger Text', accelerator: 'CmdOrCtrl+numadd', click: action('font-bigger'), visible: false },
        { label: 'Smaller Text', accelerator: 'CmdOrCtrl+-', click: action('font-smaller') },
        { label: 'Smaller Text', accelerator: 'CmdOrCtrl+numsub', click: action('font-smaller'), visible: false },
        { label: 'Reset Text Size', accelerator: 'CmdOrCtrl+0', click: action('font-reset') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      /*
       * What is on disk and how the machine is doing, as a menu of its own:
       * it is about the whole machine, not about the session in front of you,
       * and each tab is a place somebody goes to on purpose.
       */
      label: 'Housekeeping',
      submenu: [
        { label: 'Open Housekeeping', accelerator: 'CmdOrCtrl+Shift+H', click: action('housekeeping') },
        { type: 'separator' },
        { label: 'Sessions', click: action('housekeeping:sessions') },
        { label: 'Worktrees', click: action('housekeeping:worktrees') },
        { label: 'App Files', click: action('housekeeping:app') },
        { label: 'Health', click: action('housekeeping:health') },
        { label: 'Log', click: action('housekeeping:log') },
        { type: 'separator' },
        // Asks before it removes anything: see offerWorktreeCleanup in main.js.
        { label: 'Clean Up Finished Worktrees…', click: () => cleanWorktrees() },
        // The session in front: is its worktree done, and may it go? Asked before closing, or any time.
        { label: "Check This Session's Worktree…", click: action('housekeeping:worktree-here') },
        { label: 'Weigh Everything Now', click: action('housekeeping:weigh') },
        { label: 'Check Health Now', click: action('housekeeping:check') },
      ],
    },
    {
      /*
       * The windows themselves: opening, arranging and closing them. `role:
       * 'window'` keeps what macOS adds to this menu on its own — the list of
       * open windows.
       */
      label: 'Window',
      role: 'window',
      submenu: [
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => newWindow() },
        // The folder in front, out into a window that is only the IDE; in an IDE window, back into the workbench.
        { label: 'Open in IDE Window', accelerator: 'CmdOrCtrl+Alt+E', click: action('open-ide') },
        // The browser shortcut, because it is the same act: the window you just
        // closed, back with everything that was in it.
        // Not ⇧⌘T: that is New Shell, and of two items with one key only one answers it.
        { label: 'Reopen Closed Window', accelerator: 'CmdOrCtrl+Alt+Shift+T', click: () => reopenWindow() },
        { type: 'separator' },
        { role: 'minimize' },
        ...(isMac ? [{ role: 'zoom' }] : []),
        // The page again, not the app: the sessions keep running and come back on screen.
        { label: 'Reload Window', click: call('reloadWindow') },
        { type: 'separator' },
        // ⌘W is Close Session, so the window is ⇧⌘W, as in an editor.
        { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', click: call('closeWindow') },
        { label: 'Close Other Windows', click: call('closeOtherWindows') },
        { label: 'Close All Windows', click: call('closeAllWindows') },
        ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : []),
      ],
    },
    {
      role: 'help',
      submenu: [
        {
          label: 'Claude Code Docs',
          click: () => shell.openExternal('https://docs.claude.com/en/docs/claude-code/overview'),
        },
        { type: 'separator' },
        {
          // For when something is wrong: what to look at, and what to hand over.
          label: 'Troubleshooting',
          submenu: [
            { role: 'toggleDevTools' },
            { label: 'Save Memory Snapshot…', click: () => saveMemorySnapshot() },
            { label: 'Record a Performance Profile (15 s)', click: () => recordProfile() },
          ],
        },
      ],
    },
  ];
  return template;
}

/*
 * What is using the memory, written down where the person can hand it over:
 * the heap of the window in front (a .heapsnapshot DevTools opens) and every
 * process of the app with its type, memory and CPU — without restarting
 * anything, so a slow app with eleven sessions open can be looked at as it is.
 */
async function saveMemorySnapshot() {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((one) => !one.isDestroyed());
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = app.getPath('downloads');
  const metricsFile = path.join(dir, `smart-terminal-${stamp}-processes.json`);
  const heapFile = path.join(dir, `smart-terminal-${stamp}.heapsnapshot`);
  try {
    const metrics = app.getAppMetrics().map((one) => ({
      pid: one.pid,
      type: one.type,
      name: one.name ?? null,
      serviceName: one.serviceName ?? null,
      memoryMB: Math.round((one.memory?.workingSetSize ?? 0) / 1024),
      peakMB: Math.round((one.memory?.peakWorkingSetSize ?? 0) / 1024),
      cpuPercent: Math.round((one.cpu?.percentCPUUsage ?? 0) * 10) / 10,
    }));
    const frames = win ? win.webContents.mainFrame.framesInSubtree.map((frame) => ({ pid: frame.osProcessId, url: String(frame.url).slice(0, 120), name: frame.name })) : [];
    const mem = process.memoryUsage();
    const mb = (bytes) => Math.round(bytes / 1048576);
    const main = { rssMB: mb(mem.rss), heapUsedMB: mb(mem.heapUsed), heapTotalMB: mb(mem.heapTotal), externalMB: mb(mem.external), arrayBuffersMB: mb(mem.arrayBuffers) };
    fs.writeFileSync(metricsFile, JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), windows: BrowserWindow.getAllWindows().length, main, processes: metrics, frames }, null, 2));
    if (win) await win.webContents.takeHeapSnapshot(heapFile);
    // And the main process's own heap — where the sessions, the databases and every service live.
    const mainFile = path.join(dir, `smart-terminal-${stamp}-main.heapsnapshot`);
    require('v8').writeHeapSnapshot(mainFile);
    shell.showItemInFolder(win ? heapFile : metricsFile);
    await dialog.showMessageBox(win ?? undefined, {
      type: 'info',
      message: 'Memory snapshot saved',
      detail: `In your Downloads:\n${path.basename(metricsFile)}\n${win ? path.basename(heapFile) + '\n' : ''}smart-terminal-${stamp}-main.heapsnapshot\n\nA .heapsnapshot opens in Chrome DevTools (Memory → Load).`,
    });
  } catch (error) {
    dialog.showErrorBox('The memory snapshot could not be saved', String(error?.message ?? error));
  }
}

/*
 * Where the time goes, as the app is: fifteen seconds of CPU in the main
 * process and every window, and each process's CPU and memory, written to
 * Downloads with a summary that says it function by function.
 */
let profiling = false;
async function recordProfile(seconds = 15) {
  if (profiling) return;
  profiling = true;
  const front = BrowserWindow.getFocusedWindow() ?? undefined;
  try {
    const { Notification } = require('electron');
    if (Notification.isSupported()) new Notification({ title: 'Recording a performance profile', body: `Use the app as you were for ${seconds} seconds.` }).show();
    const windows = BrowserWindow.getAllWindows()
      .filter((win) => !win.isDestroyed())
      .map((win) => ({ kind: 'window', title: win.getTitle(), win }));
    const { recordPerformanceProfile } = require('./perf-profile');
    const result = await recordPerformanceProfile({ app, windows, seconds, dir: app.getPath('downloads') });
    shell.showItemInFolder(path.join(result.dir, 'summary.txt'));
    await dialog.showMessageBox(front, {
      type: 'info',
      message: 'Performance profile saved',
      detail: `In your Downloads: ${path.basename(result.dir)}\n\nsummary.txt says where the time went. The .cpuprofile files open in Chrome DevTools (Performance → Load profile).`,
    });
  } catch (error) {
    dialog.showErrorBox('The performance profile could not be recorded', String(error?.message ?? error));
  } finally {
    profiling = false;
  }
}

module.exports = { buildMenu, menuTemplate, saveMemorySnapshot, recordProfile };
