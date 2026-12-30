import { watchPlanResolvers } from './lib/planResolve';
import { watchRemoteWork } from './lib/remoteWork';
import { PanelWindow } from './components/PanelWindow';
import { useShallow } from 'zustand/react/shallow';
import { useEffect } from 'react';
import { QuickOpen } from './components/QuickOpen';
import { PushDialog } from './components/PushDialog';
import { isTab, tabFor, type HousekeepingTab } from './lib/housekeeping';
import { CiToasts } from './components/CiNotices';
import { startDrag } from './lib/resize';
import { moveBackToWorkbench, openInIdeWindow, reapplyTerminalSizes, terminalLook, useStore } from './state/store';
import { applyLook } from './lib/looks';
import { allThemes, applyCodeStyle, codeStyleSheet, themeInForce } from './lib/languages/codeStyle';
import { setLanguageRules } from './lib/languages/host';
import { BackgroundTasks } from './components/BackgroundTasks';
import { SearchEverywhere } from './components/SearchEverywhere';
import { ClassDiagram } from './components/ClassDiagram';
import { DiffDialog } from './components/DiffDialog';
import { listenToDebugger } from './lib/debug';
import { ProjectStructureDialog } from './components/ProjectStructureDialog';
import { openProjectStructure } from './lib/projectStructure';
import { frontFilesPanel } from './lib/fileActions';
import { asFilePanel as asFiles } from './state/store';
import { goToDeclarationInFocusedEditor } from './lib/languages/editorSupport';
import { findLeaf } from './state/layout';
import { IdeWindow } from './components/IdeWindow';
import { GIT_TAB } from './state/types';
import { applyAppearance, copySelection, focusedTerminalId, getTerminal, selectAllIn } from './terminals/registry';
import { LayoutView } from './components/LayoutView';
import { Pane } from './components/Pane';
import { Sidebar, SIDEBAR_MIN } from './components/Sidebar';
import { TitleBar } from './components/TitleBar';
import { ProfileEditor } from './components/ProfileEditor';
import { SessionContextMenu } from './components/SessionContextMenu';
import { TerminalMenu, TerminalNotice, TerminalPasteGuard } from './components/TerminalMenu';
import { UsagePanel } from './components/UsagePanel';
import { AppearancePanel, openSettingsOn } from './components/AppearancePanel';
import { UpdatePanel } from './components/UpdatePanel';
import { HistoryPanel } from './components/HistoryPanel';
import { GroupsPalette } from './components/GroupsPalette';
import { CloseConfirm } from './components/CloseConfirm';
import { NameSession } from './components/NameSession';
import { MinimizedDock } from './components/MinimizedDock';
import { startAutoSave } from './lib/autoSave';

export function App() {
  const ready = useStore((s) => s.ready);
  const layout = useStore((s) => s.layout);
  // Only the settings this component reads: any other one changing (a sidebar
  // list's height while it is dragged) re-rendered the whole window.
  const settings = useStore(
    useShallow((s) => ({
      fontSize: s.settings.fontSize,
      editorFontSize: s.settings.editorFontSize,
      sidebarVisible: s.settings.sidebarVisible,
      sidebarWidth: s.settings.sidebarWidth,
      sidebarShowSessions: s.settings.sidebarShowSessions,
      sidebarShowMonitor: s.settings.sidebarShowMonitor,
      sidebarShowFolders: s.settings.sidebarShowFolders,
      sidebarPanelOpen: s.settings.sidebarPanelOpen,
      languagesOff: s.settings.languagesOff,
      codeStyle: s.settings.codeStyle,
      tree: s.settings.tree,
      corners: s.settings.corners,
      uiScale: s.settings.uiScale,
      accent: s.settings.accent,
      lightTheme: s.settings.lightTheme,
      darkTheme: s.settings.darkTheme,
      theme: s.settings.theme,
    })),
  );
  const zoomedLeafId = useStore((s) => s.zoomedLeafId);
  const profileEditorOpen = useStore((s) => s.profileEditorOpen);
  const usagePanelOpen = useStore((s) => s.usagePanelOpen);
  const historyOpen = useStore((s) => s.historyOpen);
  const groupsOpen = useStore((s) => s.groupsOpen);
  const appearanceOpen = useStore((s) => s.appearanceOpen);
  const updatePanelOpen = useStore((s) => s.updatePanelOpen);

  // Breakpoints reach the debugger, and a stop opens the Debug window.
  useEffect(() => listenToDebugger(), []);
  // Edited files written on their own, as Settings → Code → Saving says.
  useEffect(() => startAutoSave(), []);
  // ⌘; — Project Structure of the folder in front, as in IntelliJ.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== ';') return;
      const id = frontFilesPanel();
      const root = id ? asFiles(useStore.getState().panels[id])?.root : null;
      if (!root) return;
      event.preventDefault();
      openProjectStructure(root);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    useStore.getState().init();
  }, []);

  useEffect(() => window.api.onMenuAction(({ id }) => handleMenuAction(id)), []);
  // Signed in to the company's server on a machine that has a setup waiting there: straight to where it is brought down.
  useEffect(() => window.api.setup.onOffer(() => openSettingsOn('transfer')), []);
  // The health job: its status for the sidebar's dot, and a clicked notification opens the panel.
  useEffect(
    () =>
      window.api.housekeeping.onHealth(({ status, vitals }) => {
        useStore.getState().setHousekeepingStatus(status);
        if (vitals) useStore.getState().setHousekeepingVitals(vitals);
      }),
    [],
  );
  // Remote: the dot on its launcher, and the bar on a session a phone has sized.
  useEffect(() => {
    void useStore.getState().refreshRemoteStatus();
    return window.api.remote.onEvent(() => void useStore.getState().refreshRemoteStatus());
  }, []);
  useEffect(() => window.api.housekeeping.onOpen(({ metric, tab }) => useStore.getState().openHousekeeping(isTab(tab) ? tab : tabFor(metric))), []);
  useEffect(() => {
    window.api.housekeeping
      .health()
      .then((health) => {
        if (!health) return;
        useStore.getState().setHousekeepingStatus(health.status);
        useStore.getState().setHousekeepingVitals(health.vitals ?? null);
      })
      .catch(() => {});
  }, []);

  // What CI says arrives here as well as from the system, which may refuse it: kept, shown, and counted on the dock.
  useEffect(
    () => window.api.jenkins.onNotice((notice) => useStore.getState().pushCiNotice(notice)),
    [],
  );
  useEffect(() => window.api.jenkins.onNoticeBlocked(() => useStore.getState().setOsNotificationsBlocked(true)), []);
  const ciUnread = useStore((s) => s.ciNotices.filter((one) => !one.read).length);
  useEffect(() => {
    void window.api.system.setBadge(ciUnread);
  }, [ciUnread]);

  // A Jenkins notification was clicked: the window is already in front, this shows what it was about.
  useEffect(() => window.api.jenkins.onOpen((place) => useStore.getState().openJenkinsAt(place)), []);
  // A Code Reviewer notification was clicked (a pull request that started conflicting): its pull request, opened.
  useEffect(() => window.api.review.onOpen((place) => useStore.getState().openReviewerAt(place)), []);
  // The review plan's sessions that take a stuck pull request to the end: opened and closed for it.
  useEffect(() => watchPlanResolvers(), []);
  // Work another of the person's computers sent here, or a session it handed over: opened by the first window to take it.
  useEffect(() => watchRemoteWork(), []);

  // The platform on the root, for the few rules that differ — the title bar
  // only leaves room for traffic lights where there are traffic lights.
  useEffect(() => {
    document.documentElement.dataset.platform = window.api.platform;
  }, []);

  // Stamp the look on the root so every token follows it, and keep following
  // the OS while the setting says `system`.
  useEffect(() => {
    const apply = () => {
      applyLook(useStore.getState().settings);
      // "Follow the interface" follows the theme, which the OS may just have changed.
      applyAppearance(terminalLook(useStore.getState().settings));
      // That set every terminal to the global size; the groups and tabs with their own get theirs back.
      reapplyTerminalSizes();
    };
    applyLook(useStore.getState().settings);
    if (settings.theme !== 'system') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [
    settings.theme,
    settings.darkTheme,
    settings.lightTheme,
    settings.accent,
    settings.uiScale,
    settings.corners,
    settings.tree,
  ]);

  /*
   * The editors' size, on the root where every editor can see it.
   *
   * A CSS variable rather than a prop threaded down: an editor is a CodeMirror
   * instance with a stylesheet of its own, and the variable is what that
   * stylesheet already asks for — it had simply never been answered.
   */
  useEffect(() => {
    document.documentElement.style.setProperty('--editor-size', `${settings.editorFontSize}px`);
  }, [settings.editorFontSize]);

  /*
   * How code looks: one stylesheet for every editor, rebuilt when the theme,
   * its colours or the typography change, and when the window goes light or dark.
   */
  const codeStyle = settings.codeStyle;
  const contributedThemes = useStore((s) => s.extensions.workbench?.codeThemes);
  const languagesOff = settings.languagesOff;
  useEffect(() => {
    const apply = () => {
      const themes = allThemes(contributedThemes ?? [], codeStyle.custom);
      const dark = document.documentElement.dataset.theme !== 'light';
      applyCodeStyle(codeStyleSheet(themeInForce(codeStyle, themes, dark), codeStyle));
    };
    apply();
    // The window's theme is stamped on the root a moment after this runs.
    const observer = new MutationObserver(apply);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [codeStyle, contributedThemes]);
  useEffect(() => {
    setLanguageRules(useStore.getState().extensions.languages ?? [], languagesOff);
  }, [languagesOff]);

  const zoomedLeaf = zoomedLeafId ? findLeaf(layout, zoomedLeafId) : null;

  // An extension's view on its own, on another screen.
  if (window.api.windowKind === 'panel') {
    return (
      <div className="app is-panel-window">
        <PanelWindow />
        <CiToasts />
        <TerminalNotice />
        {appearanceOpen && <AppearancePanel />}
        <CloseConfirm />
      </div>
    );
  }

  // A project in a window of its own: the IDE, and none of the workbench around it.
  if (window.api.windowKind === 'ide') {
    return (
      <div className="app is-ide">
        <IdeWindow />
        <CiToasts />
        <BackgroundTasks />
        <SearchEverywhere />
        <ClassDiagram />
        <DiffDialog />
        <ProjectStructureDialog />
        <SessionContextMenu />
        <TerminalMenu />
        <TerminalNotice />
        <TerminalPasteGuard />
        {appearanceOpen && <AppearancePanel />}
        {updatePanelOpen && <UpdatePanel />}
        <CloseConfirm />
        <PushDialog />
      </div>
    );
  }

  return (
    <div className="app">
      <TitleBar />
      <CiToasts />
      <BackgroundTasks />
      <SearchEverywhere />
      <ClassDiagram />
      <DiffDialog />
      <ProjectStructureDialog />
      <div className="workbench">
        {settings.sidebarVisible && (
          <>
            <Sidebar />
            {/* The handle drags the lists' width, so it is there only while they are. */}
            {settings.sidebarPanelOpen && (settings.sidebarShowSessions || settings.sidebarShowFolders || settings.sidebarShowMonitor) && <SidebarResizer />}
          </>
        )}
        <main className="grid">
          {ready ? (
            zoomedLeaf ? <Pane leaf={zoomedLeaf} /> : <LayoutView node={layout} />
          ) : (
            <div className="boot">Starting…</div>
          )}
        </main>
      </div>
      {/* Below the workbench, so what was set aside is out of the way of the work
          but never out of sight. */}
      <MinimizedDock />
      <SessionContextMenu />
      <TerminalMenu />
      <TerminalNotice />
      <TerminalPasteGuard />
      {profileEditorOpen && <ProfileEditor />}
      {usagePanelOpen && <UsagePanel />}
      {historyOpen && <HistoryPanel />}
      {groupsOpen && <GroupsPalette />}
      {appearanceOpen && <AppearancePanel />}
      {updatePanelOpen && <UpdatePanel />}
      <CloseConfirm />
      <PushDialog />
      <QuickOpen onAction={handleMenuAction} />
      <NameSession />
    </div>
  );
}

/** Narrower than this and the lists are unreadable, so it hides instead. */
const HIDE_BELOW = 132;
/** The floor lives with the sidebar, which is what has to fit inside it. */
const MIN_WIDTH = SIDEBAR_MIN;

function SidebarResizer() {
  const updateSettings = useStore((s) => s.updateSettings);
  return (
    <div
      className="sidebar-resizer"
      onDoubleClick={() => updateSettings({ sidebarPanelOpen: false })}
      onPointerDown={(event) => {
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = useStore.getState().settings.sidebarWidth;

        let stop = () => {};
        const onMove = (move: PointerEvent) => {
          const wanted = startWidth + move.clientX - startX;
          /*
           * Dragged in past the point where the sidebar can say anything useful,
           * it goes away rather than being squeezed into a column of half-words.
           * The width it had is kept, so bringing it back with ⌘B gives back the
           * sidebar you were using and not a stub.
           */
          if (wanted < HIDE_BELOW) {
            // Collapsed to its strip of icons, not hidden: the arrow brings it back.
            updateSettings({ sidebarPanelOpen: false });
            stop();
            return;
          }
          updateSettings({ sidebarWidth: Math.min(520, Math.max(MIN_WIDTH, wanted)) });
        };
        stop = startDrag(onMove);
      }}
    />
  );
}

/**
 * Whether the keyboard is inside a file editor.
 *
 * Asked of the document rather than tracked in the store: CodeMirror owns its
 * own focus and the answer has to be true at the instant the key was pressed,
 * not at whatever moment the store last heard about it.
 */
function inEditor(): boolean {
  return Boolean(document.activeElement?.closest?.('.cm-editor'));
}

function activeSessionId(): string | null {
  const state = useStore.getState();
  return findLeaf(state.layout, state.activeLeafId)?.active ?? null;
}

export function handleMenuAction(id: string) {
  const store = useStore.getState();
  // A session picked by name from the Groups menu.
  if (id.startsWith('go-session:')) {
    store.goToSession(id.slice('go-session:'.length));
    return;
  }
  const sessionId = activeSessionId();
  /*
   * Anything aimed at a terminal goes to the one with the keyboard in it.
   *
   * The active tab is the right answer for everything else, and the wrong one
   * for this: a folder's terminal lives inside a panel, so the active tab there
   * is the panel. Asking which terminal has focus is the same answer as the
   * active tab in every other case, and the only correct one in this one.
   */
  const terminalId = focusedTerminalId() ?? sessionId;

  switch (id) {
    case 'new-claude':
      store.newSession({ kind: 'claude', ask: true });
      break;
    case 'new-shell':
      store.newSession({ kind: 'shell', ask: true });
      break;
    case 'duplicate':
      if (sessionId) store.duplicateSession(sessionId);
      break;
    case 'close':
      if (sessionId) store.requestClose(sessionId);
      break;
    case 'run-claude':
      if (sessionId) store.runClaudeIn(sessionId);
      break;
    case 'history':
      store.setHistoryOpen(true);
      break;
    case 'housekeeping':
      store.openHousekeeping();
      break;
    case 'housekeeping:sessions':
    case 'housekeeping:worktrees':
    case 'housekeeping:app':
    case 'housekeeping:health':
    case 'housekeeping:log':
      store.openHousekeeping(id.slice('housekeeping:'.length) as HousekeepingTab);
      break;
    case 'housekeeping:worktree-here': {
      const ptyId = sessionId ? store.sessions[sessionId]?.ptyId : null;
      void window.api.housekeeping.checkSessionWorktree(ptyId ?? null).catch(() => {});
      break;
    }
    case 'housekeeping:weigh':
      store.openHousekeeping('health');
      void window.api.housekeeping.measureNow().catch(() => {});
      break;
    case 'housekeeping:check':
      store.openHousekeeping('health');
      void window.api.housekeeping.health(true).catch(() => {});
      break;
    case 'updates':
      store.setUpdatePanelOpen(true);
      break;
    case 'restart':
      if (sessionId) store.restartSession(sessionId);
      break;
    case 'rename':
      store.setRenamingSessionId(sessionId);
      break;
    case 'split-right':
      store.splitActive('row');
      break;
    case 'split-down':
      store.splitActive('column');
      break;
    case 'focus-left':
      store.focusDirection('left');
      break;
    case 'focus-right':
      store.focusDirection('right');
      break;
    case 'focus-up':
      store.focusDirection('up');
      break;
    case 'focus-down':
      store.focusDirection('down');
      break;
    case 'groups':
      store.setGroupsOpen(!store.groupsOpen);
      break;
    case 'reopen-closed':
      void store.reopenClosed();
      break;
    case 'next-tab':
      store.cycleTab(1);
      break;
    case 'tab-1': case 'tab-2': case 'tab-3': case 'tab-4': case 'tab-5': case 'tab-6': case 'tab-7': case 'tab-8': case 'tab-9':
      store.goToTab(Number(id.slice(4)));
      break;
    case 'prev-tab':
      store.cycleTab(-1);
      break;
    case 'close-pane':
      store.closePane(store.activeLeafId);
      break;
    case 'even-splits':
      store.evenSplits();
      break;
    case 'toggle-zoom':
      store.toggleZoom();
      break;
    case 'open-ide': {
      if (window.api.windowKind !== 'main') {
        void moveBackToWorkbench();
        break;
      }
      const leaf = findLeaf(store.layout, store.activeLeafId);
      const front = leaf?.active ? store.panels[leaf.active] : null;
      if (front?.kind === 'files') void openInIdeWindow(front.id);
      break;
    }
    case 'minimize-pane':
      store.minimizeSection(store.activeLeafId);
      break;
    case 'restore-last': {
      // Last in, first out: undoing a minimize you just made is what this is for,
      // and a whole section set aside is the more likely thing to want back.
      const section = store.minimizedSections[store.minimizedSections.length - 1];
      const tab = store.minimized[store.minimized.length - 1];
      if (section && (!tab || section.at >= 0)) {
        store.restoreSection(section.id);
        break;
      }
      if (tab?.groupId) store.restoreMinimizedGroup(tab.groupId);
      else if (tab) store.restoreMinimized(tab.sessionId);
      break;
    }
    case 'toggle-sidebar':
      // ⌘B in a code editor is Go to Declaration, as in IntelliJ; anywhere else it is the sidebar.
      if (goToDeclarationInFocusedEditor()) break;
      store.updateSettings({ sidebarVisible: !store.settings.sidebarVisible });
      break;
    case 'find':
      store.setFindOpenFor(sessionId);
      break;
    case 'clear':
      if (terminalId) getTerminal(terminalId)?.term.clear();
      break;
    case 'save': {
      /*
       * The file in front in the panel in front, wherever the keyboard is —
       * the tree, the tab strip, the terminal underneath, the editor itself.
       * A save that depended on the focus being in the editor was a save that
       * silently did nothing after a click somewhere else.
       */
      const panel = sessionId ? store.panels[sessionId] : null;
      if (panel?.kind === 'files' && panel.active && panel.active !== GIT_TAB) void store.saveBuffer(panel.active);
      break;
    }
    case 'copy': {
      // A panel an extension brought has the focus: it is asked for its
      // selection, since the app cannot see into a frame of another origin.
      const focused = document.activeElement;
      if (focused instanceof HTMLIFrameElement && focused.classList.contains('extension-frame')) {
        focused.contentWindow?.postMessage({ type: 'copy' }, '*');
        break;
      }
      copySelection(terminalId);
      break;
    }
    case 'select-all':
      selectAllIn(terminalId);
      break;
    /*
     * Bigger and smaller act on whatever the keyboard is in.
     *
     * ⌘+ used to mean the terminals, wherever you pressed it — so somebody
     * reading a file pressed it, watched the terminals behind them grow, and
     * gave up. Both sizes are settings, so either way the change is kept and
     * comes back after a restart.
     */
    case 'font-bigger':
      if (inEditor()) store.updateSettings({ editorFontSize: Math.min(28, store.settings.editorFontSize + 1) });
      else store.updateSettings({ fontSize: Math.min(24, store.settings.fontSize + 1) });
      break;
    case 'font-smaller':
      if (inEditor()) store.updateSettings({ editorFontSize: Math.max(8, store.settings.editorFontSize - 1) });
      else store.updateSettings({ fontSize: Math.max(8, store.settings.fontSize - 1) });
      break;
    case 'font-reset':
      if (inEditor()) store.updateSettings({ editorFontSize: 12.5 });
      else store.updateSettings({ fontSize: 13 });
      break;
    case 'profiles':
      store.setProfileEditorOpen(true);
      break;
    case 'usage':
      store.setUsagePanelOpen(true);
      break;
    case 'appearance':
      store.setAppearanceOpen(true);
      break;
  }
}
