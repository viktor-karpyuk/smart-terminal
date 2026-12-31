import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { dockOwner, undockTool } from '../lib/toolDock';
import { claudeForPanel, streamsFor, whereEachPanelWas } from '../lib/panelHolds';
import { attachFrame, dropFrame, parkFrame } from '../lib/frameKeeper';
import { JENKINS_VIEW, REVIEWER_VIEW, asFilePanel, useStore } from '../state/store';
import { leafOfTab, parentOf } from '../state/layout';
import type { ExtensionPanelView } from '../global';
import { JenkinsNav, ReviewerNav } from './Sidebar';
import { startDrag } from '../lib/resize';
import { TerminalSlot } from './TerminalSlot';
import { focusTerminal } from '../terminals/registry';
import {
  buildCommand,
  execCommand,
  needsConsent,
  consentAction,
  permitted,
  permissionFor,
  PERMISSIONS,
  normalisePath,
  panelDocument,
  readTheme,
  route,
  shortContext,
  springShellSetup,
  jdbCommand,
  terminalSetup,
  shellQuote,
  addClusterCommand,
  type NewCluster,
} from '../lib/extensionHost';
import { ClusterMenu } from './ClusterMenu';

/**
 * A panel an extension brought, and the only door between it and the app.
 *
 * Everything the frame is allowed to do passes through the handler below. It is
 * a short function on purpose: a bridge with branches in it is a bridge whose
 * behaviour nobody can hold in their head, and this one is the whole of the
 * app's exposure to code it did not write.
 *
 * Messages are matched by `event.source`, not by origin. A sandboxed frame has
 * no origin to check — `event.origin` is the string "null" for every one of
 * them, including any other page that manages to post at us — so identity of
 * the window object is the only check worth making, and it is exact.
 */
/** The most one "yes" to a batch covers, whatever number the panel says it is. */
const BATCH_MAX = 500;

/*
 * Letting a panel out of sight go.
 *
 * Every extension's panel is a frame, and every frame a renderer process of
 * its own — 90 to 170 MB each, a dozen of them with a few folders open, all
 * kept alive behind other tabs. One that has been out of sight for a while
 * (Settings → Resources, five minutes by default) is unmounted; looked at
 * again, it is drawn from the place it remembered, as after a restart. Not
 * Databases: a query tab holds a connection of its own, and a transaction in
 * it would be rolled back by going.
 */
const NEVER_HIBERNATE = new Set(['databases']);
function useHibernation(showing: boolean, from: string | null) {
  const minutes = useStore((s) => s.settings.hibernateMinutes ?? 5);
  const [asleep, setAsleep] = useState(false);
  useEffect(() => {
    if (showing) {
      setAsleep(false);
      return;
    }
    if (!minutes || minutes <= 0 || (from && NEVER_HIBERNATE.has(from))) return;
    const timer = window.setTimeout(() => setAsleep(true), minutes * 60_000);
    return () => window.clearTimeout(timer);
  }, [showing, minutes, from]);
  return asleep && !showing;
}

export function ExtensionView({ panelId, showing = true }: { panelId: string; showing?: boolean }) {
  const panel = useStore((s) => {
    const found = s.panels[panelId];
    return found?.kind === 'extension' ? found : null;
  });
  const view = useStore((s) =>
    panel ? (s.extensions.panels.find((candidate) => candidate.id === panel.viewId) ?? null) : null,
  );
  const root = panel?.root ?? null;
  const theme = useAppliedTheme();
  const asleep = useHibernation(showing, view?.from ?? null);
  // Asleep: the kept frame — parked by its unmount, still running — is let go for real, and its process with it.
  useEffect(() => {
    if (asleep) dropFrame(panelId);
  }, [asleep, panelId]);

  if (!panel) return null;

  if (!view) {
    return (
      <div className="extension-view is-empty">
        <p>
          The extension that draws this is not installed any more. Install it again from Extensions,
          or close this tab.
        </p>
      </div>
    );
  }
  if (view.error || !view.source) {
    return (
      <div className="extension-view is-empty">
        <p>
          <strong>{view.title}</strong> could not be loaded: {view.error ?? 'it brought no document.'}
        </p>
      </div>
    );
  }
  if (view.needs === 'kubernetes') {
    // Nothing to check: a cluster is not a folder, and this panel is as valid
    // opened from nowhere as from anywhere.
  } else if ((view.needs === 'repository' || view.needs === 'folder') && !root) {
    return (
      <div className="extension-view is-empty">
        <p>
          <strong>{view.title}</strong> needs a {view.needs === 'folder' ? 'folder' : 'repository'}. Open a
          folder in a Files tab and start it from there.
        </p>
      </div>
    );
  } else if (view.needs === 'build' && !root) {
    return (
      <div className="extension-view is-empty">
        <p>
          <strong>{view.title}</strong> needs a Maven or Gradle project. Open one in a Files tab and
          start it from there.
        </p>
      </div>
    );
  }

  // Keyed on the theme so a light/dark switch rebuilds the document rather than
  // trying to repaint a frame from the outside, which is not something the app
  // is allowed to reach into and do. The theme as applied to the page, not the
  // setting: the setting changes a render before the page's palette does, so a
  // document rebuilt on it read the old colours — and on "system" the OS can
  // switch with no setting changing at all.
  /*
   * And on the cluster, for a cluster's panel. Everything in the document is
   * about one cluster — its tables, its kept edits, the uids they are kept by —
   * so a tab pointed at another one starts a new document rather than trying to
   * talk the old one out of what it knows.
   */
  // Out of sight long enough: no frame, no process — drawn again from where it was when it is looked at.
  if (asleep) return <div className="extension-view is-asleep" hidden={!showing} />;
  const onCluster = view.needs === 'kubernetes' ? `:${adoptedCluster.get(panelId) === root ? '' : (root ?? '')}` : '';
  return (
    <Frame
      key={`${view.from}:${view.id}:${theme}${onCluster}`}
      frameKey={`${view.from}:${view.id}:${theme}${onCluster}`}
      panelId={panelId}
      view={view}
      root={root}
      showing={showing}
    />
  );
}

/**
 * Where each panel was, kept outside the component that keeps being rebuilt.
 *
 * The frame is destroyed and made again whenever the pane it lives in changes
 * shape: a terminal opening underneath it, that terminal closing, the theme
 * changing. React is right to do that — it is a different position in a
 * different tree — but a new frame is a new document, and a new document starts
 * wherever the panel starts. So asking Claude about a pod threw away the table
 * the pod was found in, and closing the session threw it away again.
 *
 * A panel says where it is; this holds it for the next frame with the same id.
 * Module scope on purpose: it has to outlive the component, and it is a handful
 * of small objects that go when the window does. The app never reads what is in
 * one — it hands it straight back to the panel that wrote it.
 */

/** The appearance stamped on the root, followed as it changes. */
function useAppliedTheme(): string {
  // The theme, the accent, the text size and the corners all live in `data-look`,
  // so a panel rebuilds for any of them and not only for light against dark.
  const read = () =>
    `${document.documentElement.dataset.theme ?? ''} ${document.documentElement.dataset.look ?? ''}`;
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-look'],
    });
    setTheme(read());
    return () => observer.disconnect();
  }, []);
  return theme;
}

/**
 * The Claude session a cluster panel talks to, one per panel.
 *
 * Ask Claude used to open a tab per question, which is the wrong shape for the
 * way anybody actually debugs a cluster: you look at a pod, then at the service
 * in front of it, then at the deployment behind it, and by the fourth question
 * you have four sessions that each know one thing and a conversation you cannot
 * have. One session per cluster tab knows all four, and can be asked what they
 * have in common.
 *
 * Kept here, beside the panel's place, and for the same reason: it has to
 * survive the frame being rebuilt. Whether it is still alive is asked of the
 * store rather than assumed — the person may have closed it, and a session id
 * that no longer exists is not a session to hand a briefing to.
 */

/** Cluster tabs opened on no cluster, and the one each found for itself: the frame is the same frame. */
const adoptedCluster = new Map<string, string>();

/** The document each kept frame was last given, so a frame that moved is not given it again. */
const loadedDoc = new WeakMap<HTMLIFrameElement, string>();

function Frame({
  frameKey,
  panelId,
  view,
  root,
  showing,
}: {
  frameKey: string;
  panelId: string;
  view: ExtensionPanelView;
  root: string | null;
  showing: boolean;
}) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const slot = useRef<HTMLDivElement>(null);
  /*
   * The frame is not a React child: it is made once per panel and moved from
   * pane to pane, so a pane changing shape does not reload it. See frameKeeper.
   */
  const [attached, setAttached] = useState<HTMLIFrameElement | null>(null);
  useLayoutEffect(() => {
    if (!slot.current) return;
    const { frame: mine } = attachFrame(panelId, frameKey, slot.current, () => {
      const made = document.createElement('iframe');
      made.className = 'extension-frame';
      made.title = view.title;
      // Scripts, and nothing else. Without `allow-same-origin` the document
      // is in an origin of its own, which is what makes everything below the
      // only way it can reach the app.
      made.setAttribute('sandbox', 'allow-scripts');
      return made;
    });
    frame.current = mine;
    setAttached(mine);
    return () => {
      // Nobody is looking while it waits for its next pane.
      mine.contentWindow?.postMessage({ type: 'showing', payload: { showing: false } }, '*');
      parkFrame(panelId, mine);
    };
    // The title is read once, when the frame is made.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId, frameKey]);
  const revealFile = useStore((s) => s.revealFile);
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null);
  const [clusterMenu, setClusterMenu] = useState<{ name: string; x: number; y: number } | null>(null);

  /*
   * A notice floats over the panel and does not push it.
   *
   * It used to be a row above the frame, so "Copied labels." moved every row of
   * a table thirty pixels down and left it there until somebody dismissed it —
   * a confirmation that costs a click and loses your place is worse than no
   * confirmation. Good news goes on its own after a few seconds; bad news stays,
   * because an error you did not read is an error that did not happen as far as
   * you know.
   */
  useEffect(() => {
    if (!notice || notice.bad) return;
    const going = setTimeout(() => setNotice(null), 3200);
    return () => clearTimeout(going);
  }, [notice]);
  /*
   * The question asked before something is taken away, and the answer that is
   * waiting on it. Drawn by the app rather than by `window.confirm`, and not
   * only for the look of it: a native dialog is auto-accepted when anything is
   * driving the app — a debugger, a test harness — which for "delete this in
   * production?" is the one behaviour that must never happen quietly.
   */
  const [asking, setAsking] = useState<{ question: string; answer: (yes: boolean) => void } | null>(null);
  const doc = useMemo(() => panelDocument(view.source ?? '', readTheme()), [view.source]);
  /*
   * The document is staged before the frame exists, and the frame is given a
   * URL rather than the document itself.
   *
   * `srcDoc` inherits the app's Content-Security-Policy, and the packaged app
   * has a strict one — so every panel's script was blocked and every panel drew
   * its static HTML and nothing else. Development has no CSP, which is exactly
   * why this survived so long unnoticed. Served over its own scheme a panel is
   * its own document with its own policy, and the sandbox that isolates it is
   * unchanged.
   */
  useEffect(() => {
    if (!attached || loadedDoc.get(attached) === doc) return;
    let alive = true;
    void window.api.extensions.stagePanel(panelId, doc).then((staged) => {
      /*
       * A new address for a new document, so the frame really reloads.
       *
       * The staged URL is built from the panel id alone, so an extension whose
       * document changed handed `setSource` the identical string: React saw no
       * change to `src` and the frame went on running the old document — an
       * updated extension that looked installed and behaved like the one
       * before it. Only the host is read on the other side, so the query
       * changes nothing about what is served.
       */
      if (!alive || !staged.url) return;
      loadedDoc.set(attached, doc);
      attached.src = `${staged.url}?v=${Date.now()}`;
    });
    return () => {
      alive = false;
      // Deliberately not unstaged here: the next document stages over this one
      // under the same id, and clearing first left a gap in which a reload got
      // "no such panel". The panel closing is what unstages it — in
      // `forgetPanel`, not here: this unmounting is usually only a move.
    };
  }, [panelId, doc, attached]);
  /*
   * The long-running things this panel started — a followed log, a held-open
   * port. Kept per frame rather than globally, which is what stops one panel
   * from stopping another's: an id it never received is an id it cannot name.
   */
  /*
   * Kept beside the panel rather than inside the frame.
   *
   * Opening a terminal under a panel splits its pane, which replaces a leaf with
   * a split — so React unmounts this frame and mounts another. Held in here,
   * everything the panel had started was torn down by the app's own act of
   * doing what was asked: clicking Shell on a pod closed the port-forward you
   * had just set up and stopped the log you were following.
   */
  const streams = useRef(streamsFor(panelId));
  /** Batches somebody said yes to: how many more calls of that verb and kind the yes still covers. */
  const approvedBatches = useRef(new Map<string, { verb: string; kind: string; where: string; left: number }>());
  /*
   * Questions wait their turn rather than overwrite one another: one promise
   * chain per frame, each link putting its question up and clearing the dialog
   * before the next asks.
   */
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const askInTurn = useCallback((question: string) => {
    const next = queue.current
      .catch(() => {})
      .then(
        () =>
          new Promise<boolean>((answer) => {
            setAsking({ question, answer: (yes: boolean) => { setAsking(null); answer(yes); } });
          }),
      );
    queue.current = next;
    return next;
  }, []);

  /** Anything the app pushes at the panel. Safe when the frame is not up yet. */
  const tell = (type: string, payload: unknown) => {
    frame.current?.contentWindow?.postMessage({ type, payload }, '*');
  };

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      // Identity, not origin: see the note at the top of the file.
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const message = event.data;
      if (!message || typeof message !== 'object') return;

      if (message.type === 'ready') {
        // `root` is what the panel was opened *on*, and what that is depends on
        // what the panel needs: a repository, or a cluster. Both are named, so
        // a panel never has to guess which one it is being handed.
        tell('context', {
          root: view.needs === 'kubernetes' ? null : root,
          context: view.needs === 'kubernetes' ? root : null,
          panelId,
          title: view.title,
          // Where it was before the last time this frame was thrown away.
          resume: whereEachPanelWas.get(panelId) ?? null,
          /*
           * Whether it is in front, in the answer to `ready` rather than only
           * as its own message. A panel mounted behind another tab is told it
           * is hidden before it has a listener to hear that with, and a panel
           * that missed the message would go on believing it was being looked
           * at — and go on asking a cluster about it.
           */
          showing: showingRef.current,
          navInSidebar: navInSidebarRef.current,
        });
        tell('docked', { docked: dockedRef.current });
        return;
      }

      if (message.type === 'event') {
        if (message.name === 'openFile' && typeof message.payload?.path === 'string' && root) {
          // The panel says which file; the app says where it opens. A panel that
          // could choose the tab could also take over the one you were reading.
          // And only a file of the thing it was opened on: a panel is about a
          // repository or a project, not about the disk.
          const wanted = normalisePath(message.payload.path);
          if (wanted === root || wanted.startsWith(`${root}/`)) revealFile(root, wanted);
        } else if (message.name === 'dock' && view.from === 'spring-boot') {
          const owner = dockOwner(panelId);
          if (owner && message.payload?.action === 'out') undockTool(owner, panelId);
          else if (owner && message.payload?.action === 'hide') useStore.getState().patchPanel(owner, { dockShown: null });
        } else if (message.name === 'openDebugger' && view.from === 'spring-boot') {
          // The Debug window, as a tab beside this panel: part of Services, and movable out of it.
          // This folder's Debug window, the one its stripe opens too.
          const owner = Object.values(useStore.getState().panels).find((one) => one.kind === 'files' && (one as { root?: string }).root === root);
          void import('../lib/debug').then((m) => m.showDebugPanel(owner?.id ?? null));
        } else if (message.name === 'openLocal' && view.from === 'spring-boot') {
          // A running service in the browser: only ever http(s)://localhost:<port><path> —
          // the panel names a port and a path, never an address.
          const port = Number(message.payload?.port);
          const path = String(message.payload?.path ?? '/');
          const scheme = message.payload?.scheme === 'https' ? 'https' : 'http';
          if (Number.isInteger(port) && port > 0 && port < 65536 && /^\/[\w\-./~%{}*]*$/.test(path)) {
            window.api.system.openExternal(`${scheme}://localhost:${port}${path.replace(/\{[^}]*\}|\*+/g, '')}`);
          }
        } else if (message.name === 'notify' && typeof message.payload?.text === 'string') {
          setNotice({ text: message.payload.text, bad: message.payload.kind === 'bad' });
        } else if (message.name === 'save' && typeof message.payload?.text === 'string') {
          // The dialog is the consent: a panel says what and suggests a name,
          // and a person says where — or does not.
          void window.api.system
            .saveText(String(message.payload.name ?? 'output.txt'), message.payload.text)
            .then((done) => {
              if (done.ok) setNotice({ text: `Saved to ${done.path}`, bad: false });
              else if (done.error) setNotice({ text: done.error, bad: true });
            });
        } else if (message.name === 'openBeside') {
          // Where the copy starts is the panel's business and opaque here, as
          // with `remember`; where it goes is the app's, and only these two.
          // A tab of its own is the third place, and only a shipped panel names it: a tab's name is what a
          // person reads to know what they are about to type into.
          const side = message.payload?.side === 'bottom' ? 'bottom' : message.payload?.side === 'tab' ? 'tab' : 'right';
          const title = view.trusted && typeof message.payload?.title === 'string' ? message.payload.title.trim().slice(0, 60) : '';
          useStore.getState().openExtensionBeside(panelId, message.payload?.resume ?? null, side, title || undefined);
        } else if (message.name === 'title' && view.trusted && typeof message.payload?.text === 'string') {
          const title = message.payload.text.trim().slice(0, 60);
          if (title) useStore.getState().titleExtension(panelId, title);
        } else if (message.name === 'openClusterAt' && view.trusted && typeof message.payload?.context === 'string') {
          // Services' Kubernetes node: one cluster's own tab, at the kind of resource picked there.
          const kind = typeof message.payload.kind === 'string' && /^[a-z]{2,40}$/.test(message.payload.kind) ? message.payload.kind : null;
          useStore.getState().openClusterAt(message.payload.context, kind);
        } else if (message.name === 'openCluster' && view.needs === 'kubernetes' && typeof message.payload?.context === 'string') {
          // Another cluster: in this tab, or in one of its own. Which clusters
          // there are is kubeconfig's to say, and a name it does not have opens
          // a tab that says so.
          const store = useStore.getState();
          if (message.payload.newTab) store.openCluster(message.payload.context);
          else store.retargetCluster(panelId, message.payload.context);
        } else if (message.name === 'clustersCheck' && view.needs === 'kubernetes') {
          // The panel looked again; the count on the app's own button is the app's to refresh.
          const store = useStore.getState();
          void store.loadClusters().then(() => store.probeClusters(true));
        } else if (message.name === 'adoptedCluster' && view.needs === 'kubernetes' && typeof message.payload?.context === 'string' && !root) {
          // Opened on no cluster in particular, it chose kubeconfig's own. Known
          // by that name from here on — without rebuilding the frame that just said so.
          adoptedCluster.set(panelId, message.payload.context);
          useStore.getState().nameCluster(panelId, message.payload.context);
        } else if (message.name === 'clusterMenu' && view.needs === 'kubernetes' && typeof message.payload?.context === 'string') {
          // The things done to kubeconfig rather than to a cluster are the
          // app's, with the app's own question before the one that removes.
          const box = frame.current.getBoundingClientRect();
          setClusterMenu({
            name: message.payload.context,
            x: box.left + (Number(message.payload.x) || 0),
            y: box.top + (Number(message.payload.y) || 0),
          });
        } else if (message.name === 'remember') {
          // Opaque: whatever the panel says it needs to come back, handed back
          // to that same panel and read by nothing else.
          whereEachPanelWas.set(panelId, message.payload ?? null);
          // And on the panel itself, which is saved with the workspace: a restart is not the end of it.
          useStore.getState().rememberPanel(panelId, message.payload ?? null);
        } else if (message.name === 'copy' && typeof message.payload?.text === 'string') {
          // A frame in an origin of its own has no clipboard to write to, so it
          // asks. Text only: what goes on the clipboard is a string the person
          // will paste somewhere, not a payload of the panel's choosing.
          // And only from the panel being used: one that is hidden, or behind another, has nobody pressing Copy in it,
          // and what it would put on the clipboard is what gets pasted into a terminal next.
          if (document.hasFocus() && document.activeElement === frame.current) void navigator.clipboard.writeText(message.payload.text.slice(0, 2_000_000));
        }
        return;
      }

      if (message.type !== 'call') return;
      const reply = (ok: boolean, data: unknown, error?: string) =>
        frame.current?.contentWindow?.postMessage({ type: 'reply', id: message.id, ok, data, error }, '*');

      const name = String(message.name ?? '');
      const channel = route(name);
      if (!channel) {
        // Named, rather than a generic refusal: an extension asking for
        // something that does not exist is a bug its author has to be able to
        // see, and "no" with no noun in it tells nobody anything.
        reply(false, null, `"${name}" is not something an extension may ask the app to do`);
        return;
      }

      // A downloaded extension may only do what it asked for when it was installed.
      if (!permitted(view, name)) {
        const needed = permissionFor(name);
        const what = needed ? (PERMISSIONS[needed] ?? needed) : name;
        reply(false, null, `${view.from} did not ask for permission to ${what.charAt(0).toLowerCase()}${what.slice(1)}`);
        return;
      }

      let args = (message.args ?? {}) as Record<string, unknown>;
      if (name.startsWith('db.') && typeof args.id === 'string') {
        /*
         * What a question says about a connection — what it is called, whether
         * it is production, which engine reads the SQL — is the app's to say.
         * A panel that left out `production: true`, or named the wrong engine
         * so a `#` hid a DROP, would otherwise decide what nobody is asked.
         */
        try {
          const facts = (await window.api.rdb.call('overview', {})) as { connections?: Array<{ id: string; name: string; production: boolean; engine: string }> };
          const known = facts?.connections?.find((one) => one.id === args.id);
          if (known) args = { ...args, connectionName: known.name, production: known.production === true, engine: known.engine };
        } catch {
          // The call itself will say what is wrong.
        }
      }
      const question = needsConsent(name, args);
      /*
       * A batch is asked about once. The panel names the batch; the first call
       * of it carries the question for all of them, and the rest of the same
       * batch are let through for a minute — not for ever, and never for a
       * batch nobody said yes to.
       */
      // Not for Jenkins: its `kind` is always empty, so one "yes" to stopping a build would cover any number of other stops, approvals or runs. A batch there is one verb (`runMany`) that asks once, listing every job.
      const batch = typeof args.batch === 'string' && !name.startsWith('jenkins.') ? args.batch : '';
      const covered = batch ? approvedBatches.current.get(batch) : undefined;
      // Only the rest of what was asked about: the same verb, the same kind, and no more of them than were counted.
      // And in the same cluster: a yes to deleting pods in one is not a yes to deleting them in another.
      const where = String(args.context ?? '');
      if (question && covered && covered.verb === name && covered.kind === String(args.kind ?? '') && covered.where === where && covered.left > 0) {
        covered.left -= 1;
      } else if (question) {
        /*
         * Asked one at a time, because there is one dialog.
         *
         * A second question arriving while the first was up replaced its
         * resolver, so the first `await` never settled: its reply was never
         * sent and the panel spun on it for ever. Selecting three pods and
         * pressing Delete deleted one and left two spinners turning.
         */
        const yes = await askInTurn(question);
        if (!yes) {
          reply(false, null, 'the person said no');
          return;
        }
        if (batch && Number(args.count) > 1) {
          // The count is the panel's own word, so it has a ceiling: no one question covers more than this.
          approvedBatches.current.set(batch, { verb: name, kind: String(args.kind ?? ''), where, left: Math.min(Number(args.count), BATCH_MAX) - 1 });
          setTimeout(() => approvedBatches.current.delete(batch), 60_000);
        }
      }

      try {
        if (channel === 'git') {
          if (!root) return reply(false, null, 'this panel has no repository');
          return reply(true, await window.api.git.call(name, root, args), undefined);
        }
        if (channel === 'kube') {
          return reply(true, await window.api.kube.call(name.slice(5), args), undefined);
        }
        if (channel === 'helm') {
          return reply(true, await window.api.helm.call(name.slice(5), args), undefined);
        }
        if (channel === 'spring') {
          // The folder is this frame's, whatever the panel wrote: it is what
          // the other side scopes every answer to.
          if (!root) return reply(false, null, 'this panel has no folder');
          return reply(true, await window.api.spring.call(name.slice(7), { ...args, root }), undefined);
        }
        if (channel === 'build') {
          if (!root) return reply(false, null, 'this panel has no project');
          // The root is the panel's, whatever the panel says: a build reader
          // pointed at a folder of the panel's choosing would read any folder —
          // and `root`, which asks about a folder, is asked about this one.
          const verb = name.slice(6);
          const scoped = verb === 'root' ? { dir: root } : { ...args, root };
          return reply(true, await window.api.build.call(verb, scoped), undefined);
        }
        if (channel === 'review') {
          // Not scoped to a folder: the reviewer's subjects are repositories it
          // was configured with, named by id, and resolved on the other side.
          return reply(true, await window.api.review.call(name.slice(7), args), undefined);
        }
        if (channel === 'org') {
          return reply(true, await window.api.org.call(name.slice(4), args), undefined);
        }
        if (channel === 'teams') {
          // Nothing of a folder's here either: the subjects are people, and the
          // credentials never leave the main process.
          return reply(true, await window.api.teams.call(name.slice(6), args), undefined);
        }
        if (channel === 'remote') {
          // The phone's server: a port, a code and the phones it knows. Nothing of a folder's.
          return reply(true, await window.api.remote.call(name.slice(7), args), undefined);
        }
        if (channel === 'jenkins') {
          // Servers and their tokens are the main process's: nothing here names an address or holds a credential.
          return reply(true, await window.api.jenkins.call(name.slice(8), args), undefined);
        }
        if (channel === 'kubrik') {
          return reply(true, await window.api.kubrik.call(name.slice(7), args), undefined);
        }
        if (channel === 'tasks') {
          return reply(true, await window.api.taskBoard.call(name.slice(6), args), undefined);
        }
        if (channel === 'timelogbook') {
          // The address and the key are the main process's: the panel only names verbs and tools.
          return reply(true, await window.api.timelogbook.call(name.slice(12), args), undefined);
        }
        if (channel === 'db') {
          // Connections and their passwords are the main process's: a panel names one by id and is answered with rows.
          return reply(true, await window.api.rdb.call(name.slice(3), args), undefined);
        }
        if (channel === 'js') {
          // The folder is this frame's: the other side scopes every answer, and every application, to it.
          if (!root) return reply(false, null, 'this panel has no folder');
          return reply(true, await window.api.js.call(name.slice(3), { ...args, root }), undefined);
        }
        if (channel === 'docker') {
          // Ids and names are checked on the other side before docker is handed them.
          return reply(true, await window.api.docker.call(name.slice(7), args), undefined);
        }
        if (channel === 'computers') {
          // The person's other computers: keys and links stay on the other side.
          return reply(true, await window.api.computers.call(name.slice(10), args), undefined);
        }
        if (channel === 'rc') {
          // A computer is named by id; its address, its password and the socket are on the other side.
          // The tag is this panel's, whatever the panel wrote: it is how the pipe the app answers with finds its way back here.
          return reply(true, await window.api.rc.call(name.slice(3), { ...args, tag: panelId }), undefined);
        }
        if (channel === 'pf') {
          // A forward is named by id; the kubectl line is written on the other side.
          return reply(true, await window.api.pf.call(name.slice(3), args), undefined);
        }
        if (channel === 'kube-stream') {
          return reply(true, await stream(name.slice(5), args), undefined);
        }
        if (name.startsWith('spring.')) return reply(true, await springAction(name.slice(7), args), undefined);
        if (name.startsWith('review.')) return reply(true, await reviewAction(name.slice(7), args), undefined);
        return reply(true, await appAction(name, args), undefined);
      } catch (error) {
        reply(false, null, String((error as Error)?.message ?? error));
      }
    };

    /**
     * Starting and stopping the things that keep talking.
     *
     * An id is handed out rather than taken: the panel gets back a name for the
     * stream it just started and can stop that one. It cannot stop a stream it
     * was never given, and closing the tab stops all of them whether it asks or
     * not.
     */
    async function stream(verb: string, args: Record<string, unknown>) {
      if (verb === 'stopFollow' || verb === 'stopForward' || verb === 'stopWatch') {
        const id = String(args.id ?? '');
        if (!streams.current.has(id)) return { ok: false, error: 'that is not a stream this panel started' };
        streams.current.delete(id);
        return window.api.kube.stopStream(id);
      }
      // A panel only ever reads or opens forwards it started itself.
      if (verb === 'forwards') {
        return window.api.kube.forwards([...streams.current]);
      }
      if (verb === 'openForward') {
        const id = String(args.id ?? '');
        if (!streams.current.has(id)) return { ok: false, error: 'that is not a forward this panel started' };
        return window.api.kube.openForward(id);
      }
      const id = crypto.randomUUID();
      streams.current.add(id);
      const op =
        verb === 'forward' ? 'portForward' : verb === 'watch' ? 'watch' : verb === 'drain' ? 'drain' : 'logs';
      const started = await window.api.kube.stream(id, op, args);
      if (!started.ok) streams.current.delete(id);
      return { ...started, id };
    }

    /**
     * The two that open something in the app instead of answering a question.
     *
     * Both build what they run from named parts. The panel says which pod, and
     * which cluster it is looking at; it never says what to type or what to
     * ask, because a tab it could dictate the contents of would be a tab it
     * controls rather than one it opened.
     */
    /**
     * The same two doors, for a Spring Boot application.
     *
     * `shell` opens a terminal standing in the application's folder with its
     * JDK first on the PATH; `ask` hands a Claude session the app's own account
     * of a run — how it was started, where it stands, and the part of the
     * console that says why. The panel names the application or the run. It
     * does not write the command, and it does not write the briefing.
     */
    async function springAction(verb: string, args: Record<string, unknown>) {
      const store = useStore.getState();
      const inside = (dir: string) => Boolean(root) && (dir === root || dir.startsWith(`${root}/`));
      /*
       * A JDK the machine actually has. The panel names one; the list it is
       * checked against is the app's own, because what goes here ends up first
       * on the PATH of a real shell.
       */
      const knownJdk = async (home: unknown): Promise<string | undefined> => {
        if (!home) return undefined;
        const listed = await window.api.spring.call('jdks');
        const jdks = (listed.jdks as Array<{ home: string }> | undefined) ?? [];
        return jdks.some((jdk) => jdk.home === String(home)) ? String(home) : undefined;
      };
      if (verb === 'shell') {
        const dir = String(args.dir ?? '');
        if (!inside(dir)) return { ok: false, error: 'that folder is not under this panel’s root' };
        const line = springShellSetup({ dir, javaHome: await knownJdk(args.javaHome) });
        const title = `sh ${String(args.name ?? dir.split('/').pop() ?? '')}`.slice(0, 28);
        const sessionId = await store.openShellNear(panelId, title, line, below(panelId));
        if (!sessionId) return { ok: false, error: 'the app could not open a terminal' };
        return { ok: true, sessionId, command: line };
      }
      if (verb === 'debugger') {
        const dir = String(args.dir ?? '');
        if (!inside(dir)) return { ok: false, error: 'that folder is not under this panel’s root' };
        const line = jdbCommand({ dir, port: Number(args.port), javaHome: await knownJdk(args.javaHome) });
        const title = `jdb ${String(args.name ?? '')}`.slice(0, 28);
        const sessionId = await store.openShellNear(panelId, title, line, below(panelId));
        if (!sessionId) return { ok: false, error: 'the app could not open a terminal' };
        return { ok: true, sessionId, command: line };
      }
      // The briefing is the app's words about the run; the panel names the run and nothing else.
      // `focus` is a line of the console the person pointed at: it locates the problem in the app's own copy.
      const brief = await window.api.spring.call('brief', { id: String(args.id ?? ''), root, focus: typeof args.focus === 'string' ? args.focus.slice(0, 600) : undefined });
      if (!brief.ok) return brief;
      const sessionId = await claudeFor(panelId);
      if (!sessionId) return { ok: false, error: 'the app could not open a session' };
      store.focusSession(sessionId);
      const handed = await window.api.analysis.handOver(sessionId, String(brief.text ?? ''));
      return { ok: true, sessionId, delivered: handed.delivered ?? false };
    }

    /**
     * The two doors, for a pull request.
     *
     * `shell` opens a terminal in the repository's clone, or in the workshop
     * where its fixes are written; the panel names the PR and which of the two,
     * and the folder comes from what the reviewer has stored. `ask` hands a
     * Claude session the reviewer's own account of the PR or of one finding.
     */
    async function reviewAction(verb: string, args: Record<string, unknown>) {
      const store = useStore.getState();
      const ids = { repoId: String(args.repoId ?? ''), prId: args.prId ? Number(args.prId) : undefined };
      // Which pull request the panel is on — or none, which has no folder to look up and must still be heard.
      if (verb === 'terminalAt') {
        const at = ids.repoId && ids.prId ? `${ids.repoId}#${ids.prId}` : null;
        store.panelSessionAt(panelId, at);
        const panel = useStore.getState().panels[panelId];
        const held = at && panel?.kind === 'extension' ? panel.term?.byKey[at] : undefined;
        return { ok: true, has: Boolean(held), open: Boolean(held?.open) };
      }
      const paths = await window.api.review.call('paths', ids);
      if (!paths.ok) return paths;
      if (verb === 'shell') {
        const dir = String((args.where === 'workshop' ? paths.workshop : paths.clone) ?? '');
        if (!dir) return { ok: false, error: 'there is no folder for that' };
        const title = `${args.where === 'workshop' ? 'fix' : 'sh'} ${ids.prId ? `#${ids.prId}` : dir.split('/').pop()}`.slice(0, 28);
        const sessionId = await store.openShellNear(panelId, title, `cd ${shellQuote(dir, 'The folder')}`, below(panelId));
        if (!sessionId) return { ok: false, error: 'the app could not open a terminal' };
        return { ok: true, sessionId };
      }
      /*
       * The pull request's own terminal, inside the panel.
       *
       * A Claude session standing in the clone, one per pull request, drawn in
       * a strip at the bottom of the reviewer rather than in a pane of its own:
       * it is asked about the PR being read, so it stays with that PR — shown
       * when the PR is in front, out of the way when another is.
       */
      const key = ids.prId ? `${ids.repoId}#${ids.prId}` : null;
      const termOf = () => {
        const panel = useStore.getState().panels[panelId];
        const term = panel?.kind === 'extension' ? panel.term : undefined;
        const held = key ? term?.byKey[key] : undefined;
        return { has: Boolean(held), open: Boolean(held?.open) };
      };
      /** The PR's session, made and told where it stands the first time. */
      const consult = async (): Promise<string | null> => {
        if (!key) return null;
        const made = await store.openPanelSession(panelId, key, {
          cwd: String(paths.clone ?? ''),
          title: `PR #${ids.prId}`,
          profileId: signedInProfile(),
        });
        if (!made) return null;
        if (made.fresh) {
          const brief = await window.api.review.call('brief', { ...ids, about: 'consult' });
          if (brief.ok) await window.api.analysis.handOver(made.sessionId, String(brief.text ?? ''));
        }
        return made.sessionId;
      };
      if (verb === 'terminal') {
        if (!key) return { ok: false, error: 'a terminal here belongs to a pull request' };
        store.panelSessionAt(panelId, key);
        const now = termOf();
        // Asked for by name, or the other way from how it is.
        const want = typeof args.open === 'boolean' ? args.open : !now.open;
        if (!want) {
          store.showPanelSession(panelId, key, false);
          return { ok: true, ...termOf() };
        }
        const sessionId = await consult();
        if (!sessionId) return { ok: false, error: 'the app could not open a session' };
        requestAnimationFrame(() => focusTerminal(sessionId));
        return { ok: true, sessionId, ...termOf() };
      }
      // Something that failed in the workshop is worked on there; the reviewer, not the panel, writes what it says.
      const failure = args.failure && typeof args.failure === 'object' ? (args.failure as Record<string, unknown>) : null;
      // `about` names what the session is briefed on; only the app's own words go in, the panel names the subject and a note.
      const about = args.about === 'migrations' ? 'migrations' : undefined;
      const brief = await window.api.review.call('brief', {
        ...ids,
        findingId: args.findingId ? String(args.findingId) : undefined,
        failure: failure ? { action: String(failure.action ?? '').slice(0, 200), error: String(failure.error ?? '').slice(0, 4000) } : undefined,
        about,
        note: about && typeof args.note === 'string' ? args.note.slice(0, 2000) : undefined,
      });
      if (!brief.ok) return brief;
      if (key && !failure && !about) {
        // A question about the PR or one of its findings goes to the PR's own session, where the earlier ones were asked.
        const sessionId = await consult();
        if (!sessionId) return { ok: false, error: 'the app could not open a session' };
        store.panelSessionAt(panelId, key);
        requestAnimationFrame(() => focusTerminal(sessionId));
        // The PR alone was already said when the session was made; a finding is new to it.
        if (!args.findingId) return { ok: true, sessionId, delivered: true };
        const handed = await window.api.analysis.handOver(sessionId, String(brief.text ?? ''));
        return { ok: true, sessionId, delivered: handed.delivered ?? false };
      }
      const inWorkshop = Boolean(failure) && Boolean(paths.workshop);
      const sessionId = await claudeFor(panelId, {
        cwd: String((inWorkshop ? paths.workshop : paths.clone) ?? ''),
        title: inWorkshop ? `fix push #${ids.prId ?? ''}` : about ? `migrations${ids.prId ? ` #${ids.prId}` : ''}` : `ask PR #${ids.prId ?? ''}`,
      });
      if (!sessionId) return { ok: false, error: 'the app could not open a session' };
      store.focusSession(sessionId);
      const handed = await window.api.analysis.handOver(sessionId, String(brief.text ?? ''));
      return { ok: true, sessionId, delivered: handed.delivered ?? false };
    }

    async function appAction(name: string, args: Record<string, unknown>) {
      /*
       * Deliver a message, through whatever this app has that can.
       *
       * The extension is named by the app, from the panel it is being asked
       * from — never from the message. An extension that could say which
       * extension it was could spend another one's ceiling and wear its name
       * in somebody's outbox.
       */
      if (name === 'deliver') {
        return window.api.teams.call('deliverFor', { appId: view.from, appName: view.title ?? view.from, message: args });
      }
      // `kube.shell`, `build.run`: the part after the subsystem is the verb.
      const verb = name.slice(name.indexOf('.') + 1);
      const where = {
        context: args.context ? String(args.context) : undefined,
        namespace: args.namespace ? String(args.namespace) : undefined,
      };
      const store = useStore.getState();

      /*
       * A build goal, in a real terminal under the panel.
       *
       * The project root is the panel's, not the message's — the panel was
       * opened on it, and running `mvn deploy` in some other directory is not
       * a thing a panel gets to ask for. Everything else it names — goals,
       * profiles, the module — goes through `buildCommand`, which refuses a
       * word a shell would read as anything but a word.
       */
      // A terminal standing in one application's folder: the folder must be under the panel's.
      if (name === 'js.shell') {
        const dir = String(args.dir ?? '');
        if (!root || !(dir === root || dir.startsWith(`${root}/`))) return { ok: false, error: 'that folder is not under this panel' };
        const sessionId = await store.openShellNear(panelId, String(args.name ?? dir.split('/').pop() ?? 'shell').slice(0, 40), '', { ...below(panelId), cwd: dir });
        return sessionId ? { ok: true, sessionId } : { ok: false, error: 'the app could not open a terminal' };
      }
      // A shell in a container: the line is the app's (`docker exec -it <id> …`), the panel only names the container.
      if (name === 'docker.shell') {
        const answer = (await window.api.docker.call('shellCommand', { id: String(args.id ?? '') })) as { ok?: boolean; command?: string; error?: string };
        if (!answer.ok || !answer.command) return { ok: false, error: answer.error ?? 'No shell for that container.' };
        const title = args.name ? `${String(args.name).slice(0, 40)} (container)` : 'container';
        const sessionId = await store.openShellNear(panelId, title, answer.command, below(panelId));
        return sessionId ? { ok: true, sessionId } : { ok: false, error: 'the app could not open a terminal' };
      }
      if (name === 'build.run') {
        if (!root) return { ok: false, error: 'this panel has no project' };
        const node = args.tool === 'ng' || args.tool === 'script';
        const run = node
          ? buildCommand({
              tool: args.tool as 'ng' | 'script',
              root,
              dir: args.dir ? String(args.dir) : undefined,
              packageManager: (['npm', 'pnpm', 'yarn', 'bun'].includes(String(args.packageManager)) ? String(args.packageManager) : 'npm') as 'npm',
              nx: Boolean(args.nx),
              project: args.project ? String(args.project) : undefined,
              target: args.target ? String(args.target) : undefined,
              configuration: args.configuration ? String(args.configuration) : undefined,
              script: args.script ? String(args.script) : undefined,
              goals: [],
              extra: Array.isArray(args.extra) ? args.extra.map(String) : [],
            })
          : buildCommand({
          tool: args.tool === 'gradle' ? 'gradle' : 'maven',
          root,
          wrapper: Boolean(args.wrapper),
          dir: args.dir ? String(args.dir) : undefined,
          goals: Array.isArray(args.goals) ? args.goals.map(String) : [],
          profiles: Array.isArray(args.profiles) ? args.profiles.map(String) : [],
          skipTests: Boolean(args.skipTests),
          offline: Boolean(args.offline),
          extra: Array.isArray(args.extra) ? args.extra.map(String) : [],
        });
        /*
         * The shell from the last run, when it is sitting at a prompt in the
         * same directory: a build is the same thing run again, and IntelliJ
         * reuses its Run tab for the same reason. Twenty runs in a day should
         * not be twenty tabs of finished output. A shell still running
         * something — the last build, a `spring-boot:run` — is left alone and
         * a new one opens beside it.
         */
        const idle = idleShellUnder(panelId, run.cwd);
        if (idle) {
          store.runCommandIn(idle, run.command);
          return { ok: true, sessionId: idle, command: run.command, cwd: run.cwd, reused: true };
        }
        const sessionId = await store.openShellNear(panelId, run.title, run.command, { ...below(panelId), cwd: run.cwd });
        if (!sessionId) return { ok: false, error: 'the app could not open a terminal' };
        return { ok: true, sessionId, command: run.command, cwd: run.cwd };
      }

      if (name === 'kube.addCluster') {
        let line: string;
        try {
          line = addClusterCommand(args as NewCluster);
        } catch (error) {
          return { ok: false, error: String((error as Error)?.message ?? error) };
        }
        const sessionId = await store.openShellNear(panelId, `add ${String(args.name ?? 'cluster')}`.slice(0, 28), line, below(panelId));
        if (!sessionId) return { ok: false, error: 'the app could not open a terminal' };
        return { ok: true, sessionId, command: line };
      }

      if (verb === 'shell' || verb === 'terminal') {
        const line =
          verb === 'shell'
            ? execCommand({
                ...where,
                pod: String(args.pod ?? ''),
                container: args.container ? String(args.container) : undefined,
              })
            : terminalSetup(where);
        const title =
          verb === 'shell' ? `sh ${String(args.pod ?? '')}`.slice(0, 28) : `k ${where.namespace ?? 'cluster'}`;
        const sessionId = await store.openShellNear(panelId, title, line, below(panelId));
        if (!sessionId) return { ok: false, error: 'the app could not open a terminal' };
        return { ok: true, sessionId, command: line };
      }

      // A build that failed: the app reads the build, what changed and the end of the console, and hands it over.
      if (name === 'jenkins.ask') {
        const found = await window.api.jenkins.call('brief', { server: args.server, path: args.path, number: args.number });
        if (found.ok === false) return found;
        const sessionId = await claudeFor(panelId, { title: `ask ${String(found.title ?? 'build')}` });
        if (!sessionId) return { ok: false, error: 'the app could not open a session' };
        store.focusSession(sessionId);
        const handed = await window.api.analysis.handOver(sessionId, String(found.text ?? ''));
        return { ok: true, sessionId, delivered: handed.delivered ?? false };
      }

      // A Timelogbook task: the app reads it from Timelogbook and hands it over.
      /*
       * A task begun from the board. The main process puts the task on the person
       * and in its working column, and makes its branch and worktree; the session
       * opens there, is handed the task, and is linked to it so the board can show
       * it and the task's time is counted. A task already being worked on brings
       * its session to the front instead.
       */
      if (name === 'tasks.start') {
        const begun = await window.api.taskBoard.call('begin', { key: args.key });
        if (begun.ok === false || begun.needsRepo) return begun;
        if (begun.already && typeof begun.sessionId === 'string' && store.sessions[begun.sessionId]) {
          store.focusSession(begun.sessionId);
          return { ok: true, sessionId: begun.sessionId, already: true };
        }
        const sessionId = await claudeFor(panelId, { cwd: String(begun.cwd ?? ''), title: String(begun.title ?? args.key ?? 'task'), fresh: true });
        if (!sessionId) return { ok: false, error: 'the app could not open a session' };
        await window.api.taskBoard.call('link', { key: args.key, sessionId });
        store.focusSession(sessionId);
        const handed = await window.api.analysis.handOver(sessionId, String(begun.brief ?? ''));
        return { ok: true, sessionId, delivered: handed.delivered ?? false, notes: begun.notes ?? [] };
      }
      // More for a task's session, from the task: delivered as the person's own words at its prompt.
      if (name === 'tasks.tell') {
        const id = String(args.sessionId ?? '');
        if (!store.sessions[id]) return { ok: false, error: 'That session is closed.' };
        const handed = await window.api.analysis.handOver(id, String(args.text ?? ''));
        return { ok: true, delivered: handed.delivered ?? false };
      }
      if (name === 'tasks.openSession') {
        const id = String(args.sessionId ?? '');
        if (!store.sessions[id]) return { ok: false, error: 'That session is closed.' };
        store.focusSession(id);
        return { ok: true };
      }

      if (name === 'timelogbook.ask') {
        const found = await window.api.timelogbook.call('brief', { key: args.key, title: args.title });
        if (found.ok === false) return found;
        // A session per task: two tasks are two pieces of work, not one conversation.
        const sessionId = await claudeFor(panelId, { title: String(found.title ?? 'task'), fresh: true });
        if (!sessionId) return { ok: false, error: 'the app could not open a session' };
        store.focusSession(sessionId);
        const handed = await window.api.analysis.handOver(sessionId, String(found.text ?? ''));
        return { ok: true, sessionId, delivered: handed.delivered ?? false };
      }

      /*
       * A change to the infrastructure, asked for from the map.
       *
       * The panel names the operation and the pool; the app reads the cluster
       * again and writes the brief — what runs on those machines, what is
       * fragile about moving it, and the order to do it in. It goes to this
       * panel's session, which does the work a step at a time with the person
       * agreeing to each: nothing here changes a cluster by itself.
       */
      if (name === 'kube.askPlan') {
        const planned = await window.api.kube.call('plan', { ...args, context: where.context });
        if (planned.ok === false) return planned;
        const sessionId = await claudeFor(panelId);
        if (!sessionId) return { ok: false, error: 'the app could not open a session' };
        store.focusSession(sessionId);
        const handed = await window.api.analysis.handOver(sessionId, String(planned.text ?? ''));
        return { ok: true, sessionId, delivered: handed.delivered ?? false };
      }

      // The database's own client in a real terminal. The main process writes the command line; the panel names a connection.
      if (name === 'db.shell') {
        const found = await window.api.rdb.call('shellCommand', { id: args.id, database: args.database });
        if (found.ok === false) return found;
        const sessionId = await store.openShellNear(panelId, String(found.title ?? 'database').slice(0, 28), String(found.command ?? ''), below(panelId));
        if (!sessionId) return { ok: false, error: 'the app could not open a terminal' };
        return { ok: true, sessionId };
      }

      // A cloud sign-in that ran out. The main process reads kubeconfig and writes the line; the panel names a forward.
      if (name === 'pf.signIn') {
        const found = await window.api.pf.call('signInCommand', { id: args.id });
        if (found.ok === false) return found;
        const sessionId = await store.openShellNear(panelId, String(found.title ?? 'sign in').slice(0, 28), String(found.command ?? ''), below(panelId));
        if (!sessionId) return { ok: false, error: 'the app could not open a terminal' };
        return { ok: true, sessionId };
      }

      // A table, or the statement that just failed: the app reads the definition or remembers the failure, and writes the words.
      if (name === 'db.ask') {
        const found = await window.api.rdb.call('brief', {
          id: args.id,
          database: args.database,
          schema: args.schema,
          name: args.name,
          failed: args.failed === true,
          // A slow statement: the plan last asked for, or one the server keeps counters for, named by its id. Never its text.
          explained: args.explained === true,
          qid: typeof args.qid === 'string' ? args.qid : undefined,
        });
        if (found.ok === false) return found;
        const sessionId = await claudeFor(panelId, { title: `ask ${String(found.title ?? 'database')}`.slice(0, 28) });
        if (!sessionId) return { ok: false, error: 'the app could not open a session' };
        store.focusSession(sessionId);
        const handed = await window.api.analysis.handOver(sessionId, String(found.text ?? ''));
        return { ok: true, sessionId, delivered: handed.delivered ?? false };
      }

      // Ask Claude. The evidence is gathered by the app, in the app's words.
      const brief = await window.api.kube.call('brief', {
        ...where,
        kind: String(args.kind ?? ''),
        name: String(args.name ?? ''),
        container: args.container ? String(args.container) : undefined,
        question: args.question ? String(args.question) : undefined,
        // Whether the person is looking at the log of the run that died. It is
        // usually the one with the answer in it.
        previous: Boolean(args.previous),
      });
      if (!brief.ok) return brief;
      /*
       * The session this panel already has, if it still has one. A briefing goes
       * into the conversation that already holds the other three objects rather
       * than starting a fourth that knows one thing.
       */
      const sessionId = await claudeFor(panelId);
      if (!sessionId) return { ok: false, error: 'the app could not open a session' };
      store.focusSession(sessionId);
      // It rides the same queue as a handover, so it lands the moment Claude is
      // up and waiting rather than into a terminal that is still starting.
      const handed = await window.api.analysis.handOver(sessionId, String(brief.text ?? ''));
      return { ok: true, sessionId, delivered: handed.delivered ?? false };
    }

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [panelId, root, view.title, revealFile]);

  /**
   * The Claude session for this panel: the one it has, or a new one.
   *
   * Asked of the store every time rather than trusted, because the person can
   * close it — and then the next question opens another, which is the right
   * answer to having closed one.
   */
  async function claudeFor(id: string, options: { cwd?: string; title?: string; fresh?: boolean } = {}): Promise<string | null> {
    const store = useStore.getState();
    const held = claudeForPanel.get(id);
    if (held && store.sessions[held] && !options.fresh) return held;

    const sessionId = await store.newSession({
      kind: 'claude',
      // A reviewer's session stands in the clone of the PR it was asked about.
      ...(options.cwd ? { cwd: options.cwd } : {}),
      // Named after the cluster, not after the panel: "ask Kubernetes" says
      // nothing on a machine with four clusters in kubeconfig.
      title: (
        options.title ??
        `ask ${view.needs === 'kubernetes' ? shortContext(String(root ?? '')) || 'cluster' : String(root ?? '').split('/').pop() || 'folder'}`
      ).slice(0, 28),
      /*
       * An account that is actually signed in.
       *
       * The default one usually is, and when it is not, a session opens onto a
       * sign-in prompt and the brief sits in a queue behind it — which looks
       * like the button not working. Any signed-in account can answer a
       * question about a cluster.
       */
      profileId: signedInProfile(),
      ...below(id),
    });
    if (!sessionId) return null;
    claudeForPanel.set(id, sessionId);
    return sessionId;
  }

  /**
   * An account that can actually answer: the usual one if it is signed in,
   * otherwise whichever is.
   */
  function signedInProfile(): string | undefined {
    const { profiles, settings, authByProfile } = useStore.getState();
    const usual = profiles.find((profile) => profile.id === settings.defaultProfileId) ?? profiles[0];
    if (usual && authByProfile[usual.id]?.loggedIn !== false) return usual.id;
    return profiles.find((profile) => authByProfile[profile.id]?.loggedIn)?.id ?? usual?.id;
  }

  /**
   * A shell of this panel's own, under it, at a prompt, in the directory the
   * run wants — or nothing.
   *
   * Only the strip directly below, and only shells this panel opened (their
   * title is the build's): a terminal somebody else put there is theirs.
   */
  function idleShellUnder(id: string, cwd: string): string | null {
    const { layout, sessions } = useStore.getState();
    const mine = leafOfTab(layout, id);
    if (!mine) return null;
    const parent = parentOf(layout, mine.id);
    if (parent?.direction !== 'column') return null;
    const at = parent.children.findIndex((child) => child.id === mine.id);
    const under = parent.children[at + 1];
    if (!under || under.type !== 'leaf') return null;
    for (const tabId of [...under.tabs].reverse()) {
      const session = sessions[tabId];
      if (!session || session.kind !== 'shell' || session.foreground) continue;
      if (session.cwd !== cwd) continue;
      if (!/^(mvn|gradle) /.test(session.customTitle ?? '')) continue;
      return tabId;
    }
    return null;
  }

  /**
   * Below the panel, in a strip that is reused.
   *
   * A terminal cannot live *inside* the panel: the frame has no pty and no way
   * to reach one, and a shell drawn in HTML is a toy. What it can have is a real
   * one directly underneath — a pane split off the panel's own, which is the
   * bottom of the Kubernetes area in every sense that matters, and is a real
   * terminal with a real TTY.
   *
   * Read out of the layout rather than remembered. A remembered pane id is a
   * thing that can go stale — the pane is closed, or the window is restored, or
   * the panel is dragged somewhere else — and a stale one sends a terminal into
   * a pane that no longer exists, which is how one ends up running with nowhere
   * to be seen. The pane directly below is a fact about the layout, and asking
   * the layout cannot be out of date.
   */
  function below(id: string) {
    const { layout } = useStore.getState();
    const mine = leafOfTab(layout, id);
    if (!mine) return {};

    const parent = parentOf(layout, mine.id);
    if (parent?.direction === 'column') {
      const at = parent.children.findIndex((child) => child.id === mine.id);
      const under = parent.children[at + 1];
      // Only a plain pane: a split below is somebody else's arrangement.
      if (under && under.type === 'leaf') return { leafId: under.id, side: 'center' as const };
    }
    return { leafId: mine.id, side: 'bottom' as const };
  }

  /*
   * A followed log, arriving. Only this panel's own streams are passed on: the
   * channel is shared by every panel in the window, and a log meant for one of
   * them is not news to the others.
   */
  useEffect(() => {
    const held = streams.current;
    const stop = window.api.kube.onStream((payload) => {
      if (!held.has(payload.id)) return;
      if (payload.done) held.delete(payload.id);
      tell('stream', payload);
    });
    // Only the listener goes with the frame. What the panel started outlives a
    // rebuild and is stopped by `forgetPanel` when the panel itself closes.
    return stop;
  }, []);

  /*
   * What a Spring Boot application printed, and where each run stands.
   *
   * Every frame is told, because the runs are the app's rather than any
   * panel's: the panel that started one may have been closed and another
   * opened on the same folder. A panel keeps the runs it knows and ignores
   * the rest; a panel that is not about Spring has no listener for the type.
   */
  useEffect(() => {
    // Only a panel that asked. A build prints a line per write, and every
    // frame in every window hearing each one is the wrong shape for a channel.
    if (!view.listens?.includes('spring') || !root) return;
    // Its own folder's runs; another folder's are another panel's news — the
    // console as much as the state, because a console is where secrets are printed.
    const mine = (payload: { root?: string | null; dir?: unknown }) =>
      payload.root === root || (typeof payload.dir === 'string' && (payload.dir === root || payload.dir.startsWith(`${root}/`)));
    const stopOutput = window.api.spring.onOutput((payload) => {
      if (mine(payload)) tell('spring', { kind: 'output', ...payload });
    });
    const stopState = window.api.spring.onState((run) => {
      if (mine(run)) tell('spring', { kind: 'state', run });
    });
    return () => {
      stopOutput();
      stopState();
    };
  }, [view.listens, root]);

  // JavaScript runs: what they print and where they stand, to a panel that asked and only for its own folder.
  useEffect(() => {
    if (!view.listens?.includes('js') || !root) return;
    const mine = (dir: unknown) => typeof dir === 'string' && (dir === root || dir.startsWith(`${root}/`) || root.startsWith(`${dir}/`));
    const stopOutput = window.api.js.onOutput((payload) => {
      if (mine(payload.dir)) tell('js', { kind: 'output', ...payload });
    });
    const stopState = window.api.js.onState((run) => {
      if (run.gone || mine(run.dir)) tell('js', { kind: 'state', run });
    });
    return () => {
      stopOutput();
      stopState();
    };
  }, [view.listens, root]);

  /*
   * The reviewer's news: work in progress, and "something about this PR changed".
   * Every panel that asked hears all of it — a review belongs to the app, not
   * to the tab that started it, and the dashboard shows every PR at once.
   */
  useEffect(() => {
    if (!view.listens?.includes('review')) return;
    return window.api.review.onEvent((payload) => tell('review', payload));
  }, [view.listens]);

  // The same, for a panel that delivers messages: something changed in its own
  // world — a message sent, one waiting for an answer, a setting saved.
  useEffect(() => {
    if (!view.listens?.includes('teams')) return;
    return window.api.teams.onEvent((payload) => tell('teams', payload));
  }, [view.listens]);

  // Timelogbook: the connection changed (connected, disconnected, Claude let in or out).
  useEffect(() => {
    if (!view.listens?.includes('timelogbook')) return;
    return window.api.timelogbook.onEvent((payload) => tell('timelogbook', payload));
  }, [view.listens]);

  // Tasks: a task started, linked, or moved after its pull request.
  useEffect(() => {
    if (!view.listens?.includes('tasks')) return;
    return window.api.taskBoard.onEvent((payload) => tell('tasks', payload));
  }, [view.listens]);

  // Kubrik OS, the same.
  useEffect(() => {
    if (!view.listens?.includes('kubrik')) return;
    return window.api.kubrik.onEvent((payload) => tell('kubrik', payload));
  }, [view.listens]);

  // Jenkins has no push channel, so the app makes one: a build began or ended, a
  // followed console grew, the server stopped answering. The panel reads again.
  useEffect(() => {
    if (!view.listens?.includes('jenkins')) return;
    return window.api.jenkins.onEvent((payload) => tell('jenkins', payload));
  }, [view.listens]);

  // Computers: one came or went, paired, or took control; the panel shows the new state.
  useEffect(() => {
    if (!view.listens?.includes('computers')) return;
    return window.api.computers.onChanged((payload) => tell('computers', payload));
  }, [view.listens]);

  // Remote: a phone paired, opened or closed something; the panel reads again.
  useEffect(() => {
    if (!view.listens?.includes('remote')) return;
    return window.api.remote.onEvent((payload) => tell('remote', payload));
  }, [view.listens]);

  // Saved forwards are the app's, not a panel's: one that came up, dropped or was changed in another window is news here too.
  useEffect(() => {
    if (!view.listens?.includes('pf')) return;
    return window.api.pf.onEvent((payload) => tell('pf', payload));
  }, [view.listens]);

  // Where each Remote Control connection stands, and what was copied on the other computer.
  useEffect(() => {
    if (!view.listens?.includes('rc')) return;
    return window.api.rc.onEvent((payload) => tell('rc', payload));
  }, [view.listens]);

  /*
   * A screen's pictures do not come through here. The app answers `rc.connect`
   * with a pipe straight from the process that holds the connection; it
   * arrives in this window labelled with the panel it is for, and is handed
   * on untouched. From then on megabytes a second pass between that process
   * and the panel's own, and this window's thread — the one every tab and
   * terminal in it shares — carries none of them.
   */
  useEffect(() => {
    if (!view.listens?.includes('rc')) return;
    const onPort = (event: MessageEvent) => {
      if (event.source !== window) return;
      const data = event.data as { smartTerminalPort?: string; tag?: string; id?: string } | null;
      if (!data || data.smartTerminalPort !== 'rc' || data.tag !== panelId || !event.ports.length) return;
      frame.current?.contentWindow?.postMessage({ type: 'rc-port', payload: { id: data.id } }, '*', [...event.ports]);
    };
    window.addEventListener('message', onPort);
    return () => window.removeEventListener('message', onPort);
  }, [view.listens, panelId]);

  // The working tree moved: the panel is told, and decides for itself what of
  // its picture is now wrong. The app does not guess on its behalf.
  useEffect(() => {
    // Only for a panel whose subject is a folder. A cluster's `root` is a
    // context name, and watching the filesystem for one would be listening for
    // a folder that does not exist.
    if (!root || view.needs === 'kubernetes') return;
    const stop = window.api.files.onTreeChanged((change) => {
      if (change.root === root) tell('changed', { kind: change.kind });
    });
    return stop;
  }, [root, view.needs]);

  /*
   * Told, rather than left to work it out. A frame cannot see that the tab in
   * front of it changed — `document.hidden` is about the window — so a panel
   * that was not told would keep polling a cluster nobody is looking at.
   */
  /*
   * A cluster tab used to arrive with a Claude session already open under it,
   * so it would be there the moment something went wrong. It was mostly a
   * session nobody asked for, taking half the tab and stopping on a trust
   * prompt. It opens on Ask Claude now, and not before — `claudeFor` makes one
   * the first time it is wanted.
   */
  const showingRef = useRef(showing);
  useEffect(() => {
    showingRef.current = showing;
    tell('showing', { showing });
  }, [showing]);

  /*
   * Docked alone in its folder's strip, the window carries the strip's two
   * controls — out into the workbench, hide — in its own toolbar, and the
   * strip draws no line of tabs over it.
   */
  const dockedAlone = useStore((s) => {
    const owner = dockOwner(panelId, s);
    return Boolean(owner && (asFilePanel(s.panels[owner])?.dockTools ?? []).filter((id) => s.panels[id]).length === 1);
  });
  const dockedRef = useRef(dockedAlone);
  useEffect(() => {
    dockedRef.current = dockedAlone;
    tell('docked', { docked: dockedAlone });
  }, [dockedAlone]);

  /*
   * The Code Reviewer's and Jenkins' menus are drawn by the app, down the
   * panel's own left edge, so the panel can leave its row of the same links
   * out. Folded away, the panel puts them back, or there would be no way around.
   */
  const hasNav = view.id === REVIEWER_VIEW || view.id === JENKINS_VIEW;
  const navHidden = useStore((s) => Boolean(s.settings.extensionNavHidden?.[view.id]));
  const navWidth = useStore((s) => s.settings.extensionNavWidth?.[view.id] ?? 260);
  const navInSidebar = hasNav && !navHidden;
  const navInSidebarRef = useRef(navInSidebar);
  useEffect(() => {
    navInSidebarRef.current = navInSidebar;
    tell('chrome', { navInSidebar });
  }, [navInSidebar]);

  // Somewhere in the sidebar asked for this panel to show a place of its own.
  const nav = useStore((s) => (s.extensionNav?.panelId === panelId ? s.extensionNav : null));
  useEffect(() => {
    if (nav) tell('navigate', nav.place);
  }, [nav?.seq]);

  const setNavHidden = (hidden: boolean) => {
    const { settings, updateSettings } = useStore.getState();
    updateSettings({ extensionNavHidden: { ...(settings.extensionNavHidden ?? {}), [view.id]: hidden } });
  };

  // The session of whatever the panel is showing, when it has one and its strip is open.
  const term = useStore((s) => {
    const panel = s.panels[panelId];
    return panel?.kind === 'extension' ? panel.term : undefined;
  });
  const termHeight = useStore((s) => {
    const panel = s.panels[panelId];
    return (panel?.kind === 'extension' ? panel.termHeight : undefined) ?? 300;
  });
  const termHeld = term?.at ? term.byKey[term.at] : undefined;
  // The panel draws the button; it is told whenever what the button says changed.
  useEffect(() => {
    tell('terminal', { key: term?.at ?? null, has: Boolean(termHeld), open: Boolean(termHeld?.open) });
  }, [term?.at, termHeld?.sessionId, termHeld?.open]);

  return (
    <div className={`extension-view${hasNav ? ' has-nav' : ''}`} hidden={!showing}>
      {hasNav && navHidden && (
        <button
          className="extnav-rail"
          title="Show the navigator"
          aria-label="Show the navigator"
          onClick={() => setNavHidden(false)}
        >
          <NavGlyph />
        </button>
      )}
      {hasNav && !navHidden && (
        <aside className="extnav" style={{ width: navWidth }}>
          <button
            className="extnav-hide"
            title="Hide the navigator"
            aria-label="Hide the navigator"
            onClick={() => setNavHidden(true)}
          >
            <NavGlyph />
          </button>
          {view.id === JENKINS_VIEW ? <JenkinsNav /> : <ReviewerNav />}
          <div
            className="extnav-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize the navigator"
            onDoubleClick={() => {
              const { settings, updateSettings } = useStore.getState();
              const widths = { ...(settings.extensionNavWidth ?? {}) };
              delete widths[view.id];
              updateSettings({ extensionNavWidth: widths });
            }}
            onPointerDown={(event) => {
              event.preventDefault();
              const startX = event.clientX;
              const start = navWidth;
              startDrag((move) => {
                const next = Math.round(Math.min(520, Math.max(180, start + move.clientX - startX)));
                const { settings, updateSettings } = useStore.getState();
                updateSettings({ extensionNavWidth: { ...(settings.extensionNavWidth ?? {}), [view.id]: next } });
              });
            }}
          />
        </aside>
      )}
      {asking && (
        <div className="modal-backdrop" onMouseDown={() => asking.answer(false)}>
          <div className="confirm" onMouseDown={(event) => event.stopPropagation()}>
            <h3>{view.title}</h3>
            {asking.question.split('\n\n').map((line, at) =>
              at === 0 ? <p key={at} style={{ color: 'var(--text)' }}>{line}</p> : <p key={at}>{line}</p>,
            )}
            <div className="confirm-actions">
              <button className="ghost-btn" onClick={() => asking.answer(false)} autoFocus>
                Cancel
              </button>
              <button className="danger-btn" onClick={() => asking.answer(true)}>
                {consentAction(asking.question)}
              </button>
            </div>
          </div>
        </div>
      )}
      {clusterMenu && (
        <ClusterMenu
          name={clusterMenu.name}
          x={clusterMenu.x}
          y={clusterMenu.y}
          onClose={() => {
            setClusterMenu(null);
            // Whatever was chosen may have changed the list the panel is showing.
            window.setTimeout(() => tell('clusters', {}), 600);
          }}
        />
      )}
      {notice && (
        <div className={`git-notice is-floating ${notice.bad ? 'is-bad' : 'is-ok'}`}>
          <span className="file-bar-dot" />
          <span className="file-bar-text">{notice.text}</span>
          <button className="link-btn" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}
      <div className="extension-main">
        <div className="extension-frame-slot" ref={slot} />
        {term?.at && termHeld?.open && (
          <PanelTerminal panelId={panelId} subject={term.at} sessionId={termHeld.sessionId} title={termHeld.title} height={termHeight} />
        )}
      </div>
    </div>
  );
}

/**
 * A panel's own terminal, in a strip along its bottom.
 *
 * A real session in a real terminal — the registry's, the same one a tab
 * shows — placed by the app under the frame. The frame still has no pty and no
 * way to reach one: it asked for the strip by naming a pull request, and what
 * runs in it and what it is told were the app's to decide.
 */
function PanelTerminal({ panelId, subject, sessionId, title, height }: { panelId: string; subject: string; sessionId: string; title: string; height: number }) {
  const status = useStore((s) => s.sessions[sessionId]?.status);
  const busy = useStore((s) => Boolean(s.sessions[sessionId]?.busy));
  return (
    <>
      <div
        className="files-terminal-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize the terminal"
        onPointerDown={(event) => {
          event.preventDefault();
          const startY = event.clientY;
          startDrag((move) => {
            const room = (event.currentTarget.parentElement?.clientHeight ?? 800) - 120;
            useStore.getState().setPanelSessionHeight(panelId, Math.min(Math.max(140, room), Math.max(140, height + startY - move.clientY)));
          });
        }}
      />
      <div className="files-terminal panel-terminal" style={{ height }}>
        <header className="files-terminal-head">
          <span className={`panel-terminal-dot${busy ? ' is-busy' : ''}${status === 'running' ? '' : ' is-off'}`} />
          <span className="files-terminal-name">Claude · {title}{status === 'paused' ? ' · paused' : status === 'exited' ? ' · ended' : ''}</span>
          {status === 'paused' && (
            <button className="files-terminal-copy" title="Pick it up on the same conversation" onClick={() => void useStore.getState().resumeSession(sessionId)}>
              Resume
            </button>
          )}
          {status === 'exited' && (
            <button className="files-terminal-copy" title="Start it again on the same conversation" onClick={() => void useStore.getState().restartSession(sessionId)}>
              Restart
            </button>
          )}
          <button
            className="files-terminal-copy"
            title="Move it to a tab of its own"
            onClick={() => useStore.getState().popPanelSession(panelId, subject)}
          >
            Open as a tab
          </button>
          <button
            className="files-terminal-copy"
            title="Hide it; the session keeps running"
            onClick={() => useStore.getState().showPanelSession(panelId, subject, false)}
          >
            Hide
          </button>
          <button
            className="tab-close"
            title="End this session"
            aria-label="End this session"
            onClick={() => useStore.getState().closePanelSession(panelId, subject)}
          >
            ×
          </button>
        </header>
        <TerminalSlot key={sessionId} sessionId={sessionId} />
      </div>
    </>
  );
}

/** A panel with a column down its side: the navigator's own toggle. */
function NavGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
      <path d="M6 2.75v10.5" />
    </svg>
  );
}
