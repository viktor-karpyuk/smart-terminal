'use strict';

/**
 * Talking to Kubernetes.
 *
 * Through `kubectl`, always as `execFile('kubectl', [...args])` with the
 * arguments as an array and never a shell string. That matters more here than
 * it does for git: the names come from a cluster, and a cluster is a place other
 * people put things. Nothing below is ever concatenated into a command line, and
 * every name that arrives from outside is checked for a leading dash before it
 * is passed — a resource called `--all-namespaces` is a legal name and would
 * otherwise stop being a name and start being a flag.
 *
 * Two decisions are worth stating rather than discovering.
 *
 * **The context is never switched.** Every call carries `--context`, and
 * `kubectl config use-context` is not offered at all. Clicking a cluster in a
 * panel must not change what the person's own shell does in another window an
 * hour later; the panel looks at a cluster, it does not move the machine to it.
 *
 * **The rows are shaped here, not in the panel.** A namespace of five hundred
 * pods is several megabytes of JSON, and sending all of it across for a table
 * with six columns in it is a waste that shows up as a stutter. What crosses is
 * the table. The whole object is still one call away, for the one object being
 * looked at.
 */

const { execFile, spawn } = require('node:child_process');
const { resolvedPath } = require('./cli-env');
const { graphFrom, planFrom } = require('./kube-map');
const { editableYaml, eventsAbout } = require('./kube-edit');

/** Long enough for a slow API server, short enough that a panel is never stuck. */
const TIMEOUT = 30000;
/** How long kubectl itself waits before giving up on the API server. */
const REQUEST_TIMEOUT = '20s';

/**
 * A name that cannot be mistaken for a flag.
 *
 * Kubernetes names are lowercase DNS labels, namespaces likewise, and contexts
 * are whatever kubeconfig says — an EKS context is an ARN, full of slashes and
 * colons. So this is not a spelling rule; it is the one check that matters:
 * nothing that starts with a dash, and nothing empty.
 */
function safeArg(value, what) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`${what} is missing`);
  if (text.startsWith('-')) throw new Error(`${what} cannot start with "-"`);
  return text;
}

/**
 * Is this a name a cluster could actually have?
 *
 * `safeArg` is the right check for `execFile`, where a slash is harmless — an
 * EKS context is an ARN and is full of them. It is the wrong check for a path
 * built by interpolation, where a slash is a way out: a namespace of
 * `x/services/y:1/proxy/../../../api/v1/...` turns one fixed URL into any GET
 * at all against the API server. Kubernetes names are DNS labels, so requiring
 * one costs nothing and closes it.
 */
function isDnsName(value) {
  return /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/i.test(String(value ?? '').trim());
}

/**
 * The flags that go *before* the subcommand, and the one that cannot.
 *
 * `--context` and `--namespace` belong to kubectl itself, so they lead. But
 * `--all-namespaces` belongs to `get`, `describe` and `top` individually, and
 * putting it in front produces "flags cannot be placed before plugin name" —
 * kubectl reads an unknown leading flag as an attempt to run a plugin. The
 * split is not tidiness; it is the difference between working and not.
 */
function scope({ context, namespace, allNamespaces, forever } = {}) {
  /*
   * `forever` is for the two commands that are *meant* to go on: a followed log
   * and a held-open port. A request timeout on those is not a safety net, it is
   * a countdown — kubectl closes the connection when it expires, so a log
   * stopped after twenty seconds and a forwarded port went dead at the same
   * moment, both silently and both looking like the cluster's doing.
   */
  const args = forever ? [] : ['--request-timeout', REQUEST_TIMEOUT];
  if (context) args.push('--context', safeArg(context, 'the context'));
  if (!allNamespaces && namespace) args.push('--namespace', safeArg(namespace, 'the namespace'));
  return args;
}

/** The flag that has to come after the subcommand it belongs to. */
function everywhere({ allNamespaces } = {}) {
  return allNamespaces ? ['--all-namespaces'] : [];
}

let cachedEnv = null;
/**
 * The environment kubectl runs in.
 *
 * Its PATH is the app's plus whatever an interactive login shell would add:
 * started from Finder the app inherits launchd's bare PATH, and `kubectl` lives
 * in `/opt/homebrew/bin` or wherever a version manager put it. The same problem
 * the `claude` CLI had, and the same answer — except that here it bites twice,
 * because an EKS or GKE context runs an *auth plugin* (`aws`, `gke-gcloud-auth-plugin`)
 * that kubectl looks up on PATH itself. Without this the cluster does not fail
 * to be found; it fails to be authenticated to, which reads as a permissions
 * problem and is not one.
 */
async function environment() {
  // One lookup, however many callers arrive while it is happening — the same
  // reason `resolvedPath` dedupes: a burst of calls must not become a burst of
  // login shells.
  if (!cachedEnv) cachedEnv = resolvedPath().then((PATH) => ({ ...process.env, PATH }));
  return cachedEnv;
}

function forgetEnvironment() {
  cachedEnv = null;
  offThread.close();
}

/** Take an environment worked out elsewhere — by the main process, for its worker. */
function useEnvironment(env) {
  if (env && typeof env.PATH === 'string') cachedEnv = Promise.resolve({ ...process.env, PATH: env.PATH });
}

/*
 * The reads whose answers are big: every pod, every event, the overview and the
 * map of a whole cluster. kubectl's JSON for those is tens of megabytes on a
 * large cluster, and parsing it and making rows of it held the main thread —
 * and every window with it — for hundreds of milliseconds each refresh. They
 * run in a worker thread (kube-worker.js); none of them keeps an answer
 * between calls, so nothing here and there can disagree.
 */
const OFFLOADED = new Set(['list', 'events', 'summary', 'topology']);
const OFF_THREAD_MS = 120_000;
const OFF_THREAD_IDLE_MS = 5 * 60_000;

function kubeWorkerPath(dir, sep = require('node:path').sep) {
  return require('node:path').join(dir, 'kube-worker.js').replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
}

const offThread = {
  worker: null,
  off: false,
  asking: new Map(),
  nextId: 0,
  restTimer: null,

  ask(name, args, env) {
    return new Promise((resolve, reject) => {
      let worker = this.worker;
      if (!worker) {
        try {
          const { Worker } = require('node:worker_threads');
          worker = new Worker(kubeWorkerPath(__dirname));
        } catch (error) {
          reject(Object.assign(new Error(String(error?.message ?? error)), { fatal: true, unavailable: true }));
          return;
        }
        worker.on('message', ({ id, value, error }) => {
          const entry = this.asking.get(id);
          if (!entry) return;
          this.asking.delete(id);
          clearTimeout(entry.timer);
          if (error) entry.reject(new Error(error)); else entry.resolve(value);
          this.rest();
        });
        const lost = (error, fatal) => {
          if (this.worker !== worker) return;
          this.worker = null;
          for (const [id, entry] of this.asking) {
            clearTimeout(entry.timer);
            entry.reject(Object.assign(new Error(String(error?.message ?? 'The Kubernetes thread stopped')), { fatal }));
            this.asking.delete(id);
          }
        };
        worker.on('error', (error) => lost(error, true));
        worker.on('exit', () => lost(new Error('The Kubernetes thread stopped'), false));
        this.worker = worker;
      }
      clearTimeout(this.restTimer);
      this.nextId += 1;
      const id = this.nextId;
      const timer = setTimeout(() => {
        if (!this.asking.delete(id)) return;
        reject(new Error(`kubectl did not answer within ${OFF_THREAD_MS / 1000} seconds.`));
      }, OFF_THREAD_MS);
      timer.unref?.();
      this.asking.set(id, { resolve, reject, timer });
      // Held open while it has work; idle, it must not keep the app from quitting.
      worker.ref();
      try {
        worker.postMessage({ id, name, args, env });
      } catch (error) {
        this.asking.delete(id);
        clearTimeout(timer);
        reject(Object.assign(error, { fatal: true }));
      }
    });
  },

  rest() {
    clearTimeout(this.restTimer);
    if (this.asking.size) return;
    this.worker?.unref();
    this.restTimer = setTimeout(() => this.close(), OFF_THREAD_IDLE_MS);
    this.restTimer.unref?.();
  },

  close() {
    clearTimeout(this.restTimer);
    const worker = this.worker;
    this.worker = null;
    for (const [id, entry] of this.asking) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error('The Kubernetes thread was stopped'), { fatal: true }));
      this.asking.delete(id);
    }
    if (worker) void worker.terminate().catch(() => {});
  },
};

/**
 * One of the big reads, answered in the worker thread; here instead when no
 * thread can be had. Same arguments, same answer as calling it directly.
 */
async function offload(name, args = {}) {
  if (!OFFLOADED.has(name)) throw new Error(`${String(name)} is not a read that runs off the main thread`);
  if (offThread.off) return module.exports[name](args);
  /*
   * A thread that died on a read — out of memory on a huge cluster's JSON — is
   * tried once more with a fresh one, and then the read fails. Doing it here
   * instead would be that same read on the thread every terminal draws from,
   * exactly when it is too big. Only a thread that cannot be started at all —
   * a build without the worker file — means doing the reads here from then on.
   */
  for (let attempt = 0; ; attempt += 1) {
    try {
      const env = await environment();
      return await offThread.ask(name, args, { PATH: env.PATH });
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!error?.fatal) return { ok: false, error: message };
      if (error.unavailable) {
        offThread.off = true;
        return module.exports[name](args);
      }
      if (attempt >= 1) return { ok: false, error: `The Kubernetes thread stopped while reading: ${message}` };
    }
  }
}

async function run(args, { timeout = TIMEOUT, stdin = null } = {}) {
  const env = await environment();
  return new Promise((resolve) => {
    const child = execFile(
      'kubectl',
      args,
      { timeout, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, stdout, stderr });
        resolve({
          ok: false,
          stdout: stdout || '',
          // kubectl's own words. Ours would be a worse version of "error: You
          // must be logged in to the server (Unauthorized)".
          error: cleanError(stderr, error),
          code: typeof error.code === 'number' ? error.code : null,
        });
      },
    );
    if (stdin != null) {
      // kubectl gone before it read its input — missing, or refused at once — is an
      // EPIPE on this pipe; unheard, that error takes the whole app down. Its own
      // exit says what went wrong.
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }
  });
}

/**
 * What went wrong, said once.
 *
 * kubectl prefixes with "error: " and sometimes says the same thing twice; and
 * when the binary is simply not installed the message is about spawning a file,
 * which tells nobody what to do about it.
 */
/** A klog line: severity, timestamp, thread, file, and then the actual words. */
const KLOG = /^[EWIF]\d{4}\s[\d:.]+\s+\d+\s+\S+\]\s*/;

function cleanError(stderr, error) {
  /*
   * kubectl's client libraries log their retries to stderr in klog's format,
   * so a cluster nobody can reach answers with four lines of
   * `E0907 12:14:29.532977 37753 memcache.go:265] "Unhandled Error"…` before it
   * gets to the sentence a person can act on. The sentence is what is kept.
   */
  const lines = String(stderr || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const plain = lines.filter((line) => !KLOG.test(line));
  const text = (plain.length ? plain : lines.map((line) => line.replace(KLOG, ''))).join('\n').trim();
  if (!text) {
    if (error?.code === 'ENOENT') {
      return 'kubectl is not installed, or not on the PATH this app can see.';
    }
    if (error?.killed) return `kubectl did not answer within ${TIMEOUT / 1000} seconds.`;
    return String(error?.message ?? 'kubectl failed');
  }
  return text.replace(/^error:\s*/i, '').trim();
}

/**
 * An API server error, cut down to the part a person can act on.
 *
 * kubectl echoes the entire patch it tried to send — four kilobytes of JSON for
 * a one-word mistake — and puts the actual reason at the very end. Nobody reads
 * to the end of that, so the reason is lifted out and the middle is dropped.
 *
 * The rule is deliberately dumb: what comes after the last colon in a very long
 * line is the reason, because that is how these are constructed. When something
 * names an unknown field, that is said first, because it is always the answer.
 */
function shortenApiError(text) {
  const raw = String(text || '').trim();
  if (raw.length < 400) return raw;

  const unknown = [...raw.matchAll(/unknown field "([^"]+)"/g)].map((match) => match[1]);
  if (unknown.length) {
    return `Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. The cluster rejected the whole thing.`;
  }

  const lines = raw.split('\n').filter(Boolean);
  const shortened = lines.map((line) => {
    if (line.length < 400) return line;
    const tail = line.slice(-260);
    // From the last full stop or colon in the tail, so it starts on a sentence.
    const cut = Math.max(tail.lastIndexOf(': '), tail.lastIndexOf('. '));
    return `…${cut > 0 ? tail.slice(cut + 2) : tail}`;
  });
  return shortened.join('\n');
}

async function runJson(args, options) {
  const result = await run(args, options);
  if (!result.ok) return result;
  try {
    return { ok: true, data: JSON.parse(result.stdout) };
  } catch (error) {
    return { ok: false, error: `kubectl answered with something that is not JSON — ${String(error?.message ?? error)}` };
  }
}

/* --------------------------------------------------------------------------
 * Shaping: the pure half. Everything below this line is a function of its
 * arguments, which is why it can be tested without a cluster.
 * ------------------------------------------------------------------------ */

/** How old, the way every Kubernetes tool says it: one or two units, largest first. */
function age(timestamp, now = Date.now()) {
  if (!timestamp) return '';
  const then = Date.parse(timestamp);
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours < 10 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 10) return `${days}d${hours % 24}h`;
  if (days < 365) return `${days}d`;
  const years = Math.floor(days / 365);
  return `${years}y${days % 365}d`;
}

/**
 * What a pod is actually doing.
 *
 * `status.phase` is famously not the answer: a pod stuck pulling an image, one
 * in CrashLoopBackOff and one happily serving traffic are all `Running`, and a
 * pod being deleted stays `Running` until the moment it is gone. This follows
 * what `kubectl get pods` itself does — init containers first, then the
 * containers from last to first, with the deletion timestamp beating everything.
 */
function podStatus(item) {
  const status = item.status ?? {};
  if (item.metadata?.deletionTimestamp) return 'Terminating';

  let reason = status.reason || status.phase || 'Unknown';

  const inits = status.initContainerStatuses ?? [];
  for (let i = 0; i < inits.length; i += 1) {
    const state = inits[i]?.state ?? {};
    if (state.terminated?.exitCode === 0) continue;
    if (state.terminated) {
      return state.terminated.reason
        ? `Init:${state.terminated.reason}`
        : `Init:ExitCode:${state.terminated.exitCode ?? '?'}`;
    }
    if (state.waiting?.reason && state.waiting.reason !== 'PodInitializing') {
      return `Init:${state.waiting.reason}`;
    }
    return `Init:${i}/${inits.length}`;
  }

  const containers = status.containerStatuses ?? [];
  let running = false;
  // Backwards, as kubectl does: the last container to have something to say
  // about itself is the one that gets to say it.
  for (let i = containers.length - 1; i >= 0; i -= 1) {
    const container = containers[i] ?? {};
    const state = container.state ?? {};
    if (state.waiting?.reason) reason = state.waiting.reason;
    else if (state.terminated?.reason) reason = state.terminated.reason;
    else if (state.terminated) {
      reason = state.terminated.signal
        ? `Signal:${state.terminated.signal}`
        : `ExitCode:${state.terminated.exitCode ?? '?'}`;
    } else if (state.running && container.ready) running = true;
  }
  if (reason === 'Completed' && running) return 'Running';
  return reason;
}

/** Words that mean trouble, wherever they turn up. Everything else is fine or in progress. */
const BAD = [
  'CrashLoopBackOff',
  'ImagePullBackOff',
  'ErrImagePull',
  'ErrImageNeverPull',
  'CreateContainerConfigError',
  'CreateContainerError',
  'InvalidImageName',
  'Error',
  'Failed',
  'Evicted',
  'OOMKilled',
  'NodeLost',
  'Unschedulable',
  'DeadlineExceeded',
  'BackOff',
  'Unhealthy',
  'FailedScheduling',
  'FailedMount',
  'NotReady',
  'Lost',
];
const WAITING = [
  'Pending',
  'ContainerCreating',
  'PodInitializing',
  'Terminating',
  'Init:',
  'Progressing',
  'Provisioning',
  'Updating',
  'Released',
];

/**
 * Three colours, and no more.
 *
 * Because the only question a wall of rows has to answer at a glance is which
 * of them wants attention. A finer scale would be honest about Kubernetes and
 * useless as a signal.
 */
function health(text) {
  const value = String(text ?? '');
  if (!value) return 'idle';
  if (BAD.some((word) => value.includes(word))) return 'bad';
  if (WAITING.some((word) => value.includes(word))) return 'warn';
  return 'ok';
}

function ready(done, total) {
  return `${done}/${total}`;
}

/** The one thing every row has, whatever it is. */
function base(item, now) {
  return {
    uid: item.metadata?.uid ?? `${item.metadata?.namespace ?? ''}/${item.metadata?.name ?? ''}`,
    name: item.metadata?.name ?? '',
    namespace: item.metadata?.namespace ?? '',
    age: age(item.metadata?.creationTimestamp, now),
    createdAt: item.metadata?.creationTimestamp ?? null,
    labels: item.metadata?.labels ?? {},
    /*
     * Who made this, by uid. Names are not enough to go on: a CronJob's jobs are
     * named after it with a timestamp glued on, and so is a job somebody made by
     * hand from the same cron job, and so — in a namespace that has both `backup`
     * and `backup-nightly` — is a job belonging to neither. The uid is the only
     * answer that is never nearly right.
     */
    owner: (item.metadata?.ownerReferences ?? []).find((ref) => ref.controller)?.uid ??
      item.metadata?.ownerReferences?.[0]?.uid ?? '',
  };
}

/**
 * The TCP ports a set of containers declares, with their names.
 *
 * UDP is left out on purpose: `kubectl port-forward` only carries TCP, and a
 * port offered in the list that cannot work is worse than one not offered.
 * The same number declared by two containers is one port.
 */
function portsOf(containers) {
  const seen = new Set();
  const out = [];
  for (const container of containers ?? []) {
    for (const port of container.ports ?? []) {
      if (!port.containerPort || (port.protocol ?? 'TCP') !== 'TCP' || seen.has(port.containerPort)) continue;
      seen.add(port.containerPort);
      out.push({ port: port.containerPort, name: port.name ?? '', container: container.name ?? '' });
    }
  }
  return out;
}

function podRow(item, now) {
  const containers = item.status?.containerStatuses ?? [];
  const wanted = item.spec?.containers?.length ?? containers.length;
  const status = podStatus(item);
  const restarts = containers.reduce((sum, container) => sum + (container.restartCount ?? 0), 0);
  const lastRestart = containers
    .map((container) => container.lastState?.terminated?.finishedAt)
    .filter(Boolean)
    .sort()
    .pop();
  return {
    ...base(item, now),
    status,
    health: health(status),
    ready: ready(containers.filter((container) => container.ready).length, wanted),
    restarts,
    restartNote: restarts > 0 && lastRestart ? `${age(lastRestart, now)} ago` : '',
    node: item.spec?.nodeName ?? '',
    ip: item.status?.podIP ?? '',
    /*
     * The image travels with the name because "which of these three containers
     * is running the tag I just pushed" is a question the drawer should not have
     * to ask the cluster a second time to answer.
     */
    containers: [
      ...(item.spec?.initContainers ?? []).map((container) => ({
        name: container.name, init: true, image: container.image ?? '',
      })),
      ...(item.spec?.containers ?? []).map((container) => ({
        name: container.name, init: false, image: container.image ?? '',
      })),
    ],
    // What could be forwarded to. Declared ports only: a container listening on
    // something it never declared is invisible from out here, and guessing
    // would offer a button that cannot work.
    forwardable: (item.spec?.containers ?? []).flatMap((container) =>
      (container.ports ?? []).map((port) => port.containerPort).filter(Boolean),
    ),
    /*
     * What a forward can be pointed at, and the ports it knows the names of.
     * Offered even with none declared: a container listening on something it
     * never declared is common, and the person usually knows the number.
     */
    forwardKind: 'pod',
    forwardPorts: portsOf(item.spec?.containers),
    controlledBy: (item.metadata?.ownerReferences ?? [])[0]?.kind ?? '',
  };
}

/**
 * The label selector a workload picks its own pods with.
 *
 * "Which pods is this Deployment actually running" is the first question anybody
 * asks of a workload and the one thing a table of workloads cannot answer, so
 * the selector travels on the row and the panel lists pods with it — the same
 * `get pods --selector` a person would type.
 *
 * `matchExpressions` is deliberately not translated. A selector that is only
 * half of the real one would quietly list pods this workload does not own, and
 * a missing tab is better than a wrong list.
 */
function selectorOf(item) {
  const selector = item.spec?.selector;
  if (!selector) return '';
  if (Array.isArray(selector.matchExpressions) && selector.matchExpressions.length) return '';
  const labels = selector.matchLabels ?? selector;
  const parts = Object.keys(labels ?? {})
    .filter((key) => typeof labels[key] === 'string')
    .map((key) => `${key}=${labels[key]}`);
  return parts.join(',');
}

function deploymentRow(item, now) {
  const status = item.status ?? {};
  const wanted = item.spec?.replicas ?? 0;
  const available = status.availableReplicas ?? 0;
  const text = wanted === 0 ? 'Scaled to zero' : available >= wanted ? 'Available' : 'Progressing';
  return {
    ...base(item, now),
    status: text,
    health: wanted === 0 ? 'idle' : health(text),
    ready: ready(status.readyReplicas ?? 0, wanted),
    upToDate: status.updatedReplicas ?? 0,
    available,
    replicas: wanted,
    scalable: true,
    restartable: true,
    /** It has a pod template, so its image, limits and variables can be edited. */
    configurable: true,
    /** Deployments alone can be held mid-rollout, and told to go back. */
    pausable: true,
    revisioned: true,
    selector: selectorOf(item),
    paused: item.spec?.paused === true,
    // kubectl picks one of its pods and forwards to that; the ports are the template's.
    forwardKind: 'deployment',
    forwardPorts: portsOf(item.spec?.template?.spec?.containers),
  };
}

/**
 * A ReplicaSet is drawn like a Deployment and cannot be operated like one.
 *
 * It was sharing `deploymentRow` outright, which handed every ReplicaSet a
 * Pause button, a Restart button and a Rollout tab. None of the three can work:
 * `rollout pause` only knows Deployments, `rollout restart` refuses a ReplicaSet
 * by name, and a ReplicaSet's revisions belong to the Deployment above it — the
 * tab looked for ControllerRevisions owned by the ReplicaSet, of which there are
 * never any, so it was always empty.
 *
 * Scaling and editing are worse than that, because they *work*: the Deployment's
 * controller puts both back within a second, so the panel appears to do
 * something and then quietly undoes it. So they are offered only for a
 * ReplicaSet nothing owns — which is a real thing, and the only case where
 * operating one means anything.
 */
function replicaSetRow(item, now) {
  const row = deploymentRow(item, now);
  const managed = Boolean(row.owner);
  // A ReplicaSet's status has no `updatedReplicas`; inherited from the Deployment
  // shaper it was a permanent "Up to date: 0" about a set that is perfectly fine.
  delete row.upToDate;
  return {
    ...row,
    scalable: !managed,
    configurable: !managed,
    restartable: false,
    pausable: false,
    revisioned: false,
    forwardKind: 'replicaset',
    /** Which Deployment this belongs to, since that is the thing to operate. */
    controlledBy: (item.metadata?.ownerReferences ?? [])[0]?.kind ?? '',
  };
}

function statefulSetRow(item, now) {
  const status = item.status ?? {};
  const wanted = item.spec?.replicas ?? 0;
  const readyCount = status.readyReplicas ?? 0;
  const text = wanted === 0 ? 'Scaled to zero' : readyCount >= wanted ? 'Available' : 'Progressing';
  return {
    ...base(item, now),
    status: text,
    health: wanted === 0 ? 'idle' : health(text),
    ready: ready(readyCount, wanted),
    replicas: wanted,
    scalable: true,
    restartable: true,
    configurable: true,
    revisioned: true,
    selector: selectorOf(item),
    forwardKind: 'statefulset',
    forwardPorts: portsOf(item.spec?.template?.spec?.containers),
  };
}

function daemonSetRow(item, now) {
  const status = item.status ?? {};
  const wanted = status.desiredNumberScheduled ?? 0;
  const readyCount = status.numberReady ?? 0;
  const text = readyCount >= wanted ? 'Available' : 'Progressing';
  return {
    ...base(item, now),
    status: text,
    health: health(text),
    ready: ready(readyCount, wanted),
    upToDate: status.updatedNumberScheduled ?? 0,
    available: status.numberAvailable ?? 0,
    replicas: wanted,
    restartable: true,
    configurable: true,
    revisioned: true,
    selector: selectorOf(item),
    misscheduled: status.numberMisscheduled ?? 0,
    forwardKind: 'daemonset',
    forwardPorts: portsOf(item.spec?.template?.spec?.containers),
  };
}

function jobRow(item, now) {
  const status = item.status ?? {};
  const wanted = item.spec?.completions ?? 1;
  const succeeded = status.succeeded ?? 0;
  const failed = status.failed ?? 0;
  const text = failed > 0 ? 'Failed' : succeeded >= wanted ? 'Complete' : 'Running';
  return {
    ...base(item, now),
    status: text,
    health: health(text),
    ready: ready(succeeded, wanted),
    duration:
      status.completionTime && status.startTime
        ? age(status.startTime, Date.parse(status.completionTime))
        : status.startTime
          ? age(status.startTime, now)
          : '',
    /*
     * A Job's pods carry `job-name`, put there by the controller, so they can be
     * listed even though a Job's own selector is a generated `controller-uid`
     * that says nothing to a reader.
     */
    selector: `job-name=${item.metadata?.name ?? ''}`,
    failedCount: failed,
    suspendable: true,
    suspended: item.spec?.suspend === true,
  };
}

function cronJobRow(item, now) {
  const suspended = item.spec?.suspend === true;
  return {
    ...base(item, now),
    status: suspended ? 'Suspended' : 'Scheduled',
    health: suspended ? 'idle' : 'ok',
    schedule: item.spec?.schedule ?? '',
    active: (item.status?.active ?? []).length,
    lastRun: item.status?.lastScheduleTime ? age(item.status.lastScheduleTime, now) : '',
    /** Its template is one level deeper, but it is a pod template like any other. */
    configurable: true,
    /** The jobs it has made carry it as their owner, which is how they are found. */
    ownsJobs: true,
    triggerable: true,
    suspendable: true,
    suspended,
  };
}

function serviceRow(item, now) {
  const spec = item.spec ?? {};
  const ingress = item.status?.loadBalancer?.ingress ?? [];
  const external = ingress
    .map((entry) => entry.hostname || entry.ip)
    .filter(Boolean)
    .join(', ');
  const pending = spec.type === 'LoadBalancer' && !external;
  return {
    ...base(item, now),
    status: pending ? 'Pending' : spec.type ?? 'ClusterIP',
    health: pending ? 'warn' : 'ok',
    type: spec.type ?? 'ClusterIP',
    clusterIP: spec.clusterIP ?? '',
    external: external || (spec.externalIPs ?? []).join(', '),
    ports: (spec.ports ?? [])
      .map((port) => `${port.port}${port.nodePort ? `:${port.nodePort}` : ''}/${port.protocol ?? 'TCP'}`)
      .join(' '),
    selector: spec.selector ?? {},
    forwardable: (spec.ports ?? []).map((port) => port.port),
    forwardKind: 'service',
    // A service port is what the forward asks for; kubectl finds the pod and its target port.
    forwardPorts: (spec.ports ?? [])
      .filter((port) => (port.protocol ?? 'TCP') === 'TCP' && port.port)
      .map((port) => ({ port: port.port, name: port.name ?? '' })),
  };
}

function ingressRow(item, now) {
  const rules = item.spec?.rules ?? [];
  const hosts = rules.map((rule) => rule.host).filter(Boolean);
  const address = (item.status?.loadBalancer?.ingress ?? [])
    .map((entry) => entry.hostname || entry.ip)
    .filter(Boolean)
    .join(', ');
  return {
    ...base(item, now),
    status: address ? 'Ready' : 'Pending',
    health: address ? 'ok' : 'warn',
    hosts: hosts.join(', ') || '*',
    address,
    class: item.spec?.ingressClassName ?? '',
  };
}

/**
 * The pool a node was made from, by whichever name its maker gave it: an EKS
 * managed node group, eksctl, Karpenter, GKE, AKS, kops. First one found wins;
 * a hand-joined node has none.
 */
const NODE_GROUP_LABELS = [
  'eks.amazonaws.com/nodegroup',
  'alpha.eksctl.io/nodegroup-name',
  'karpenter.sh/nodepool',
  'karpenter.sh/provisioner-name',
  'cloud.google.com/gke-nodepool',
  'kubernetes.azure.com/agentpool',
  'agentpool',
  'kops.k8s.io/instancegroup',
  'doks.digitalocean.com/node-pool',
  'node-pool',
  'nodegroup',
];

/** What makes that pool's nodes, said the way a person would: it decides where a change to it has to be made. */
const NODE_GROUP_KINDS = {
  'eks.amazonaws.com/nodegroup': 'EKS managed node group',
  'alpha.eksctl.io/nodegroup-name': 'eksctl node group',
  'karpenter.sh/nodepool': 'karpenter',
  'karpenter.sh/provisioner-name': 'karpenter',
  'cloud.google.com/gke-nodepool': 'GKE node pool',
  'kubernetes.azure.com/agentpool': 'AKS agent pool',
  agentpool: 'AKS agent pool',
  'kops.k8s.io/instancegroup': 'kops instance group',
  'doks.digitalocean.com/node-pool': 'DigitalOcean node pool',
};

function nodeGroupKindOf(labels) {
  for (const key of NODE_GROUP_LABELS) if (labels[key]) return NODE_GROUP_KINDS[key] ?? '';
  return '';
}

function nodeGroupOf(labels) {
  for (const key of NODE_GROUP_LABELS) if (labels[key]) return labels[key];
  return '';
}

function nodeRow(item, now) {
  const conditions = item.status?.conditions ?? [];
  const readyCondition = conditions.find((condition) => condition.type === 'Ready');
  const complaints = conditions
    .filter((condition) => condition.type !== 'Ready' && condition.status === 'True')
    .map((condition) => condition.type);
  const isReady = readyCondition?.status === 'True';
  const unschedulable = item.spec?.unschedulable === true;
  const status = !isReady ? 'NotReady' : unschedulable ? 'Ready,SchedulingDisabled' : 'Ready';
  return {
    ...base(item, now),
    status,
    health: !isReady ? 'bad' : complaints.length || unschedulable ? 'warn' : 'ok',
    roles:
      Object.keys(item.metadata?.labels ?? {})
        .filter((key) => key.startsWith('node-role.kubernetes.io/'))
        .map((key) => key.slice('node-role.kubernetes.io/'.length))
        .filter(Boolean)
        .join(',') || '<none>',
    version: item.status?.nodeInfo?.kubeletVersion ?? '',
    instance: item.metadata?.labels?.['node.kubernetes.io/instance-type'] ?? '',
    zone: item.metadata?.labels?.['topology.kubernetes.io/zone'] ?? '',
    nodegroup: nodeGroupOf(item.metadata?.labels ?? {}),
    /*
     * Capacity, named as capacity.
     *
     * `kubectl top` is folded onto every node row afterwards, and it writes what
     * the node is *using* to `cpu` and `memory` — so a plain `cpu` here was the
     * node's eight cores until the measurement landed and its 240 millicores
     * after, under the same word, in the same place. Two different quantities
     * cannot share a name.
     */
    cpuCapacity: item.status?.capacity?.cpu ?? '',
    memoryCapacity: item.status?.capacity?.memory ?? '',
    podCapacity: item.status?.capacity?.pods ?? '',
    warnings: complaints,
    schedulable: !unschedulable,
  };
}

function pvcRow(item, now) {
  const phase = item.status?.phase ?? 'Pending';
  return {
    ...base(item, now),
    status: phase,
    health: health(phase === 'Bound' ? 'Bound' : phase),
    capacity: item.status?.capacity?.storage ?? item.spec?.resources?.requests?.storage ?? '',
    class: item.spec?.storageClassName ?? '',
    volume: item.spec?.volumeName ?? '',
    modes: (item.spec?.accessModes ?? []).join(','),
  };
}

function namespaceRow(item, now) {
  const phase = item.status?.phase ?? '';
  return {
    ...base(item, now),
    status: phase,
    health: phase === 'Active' ? 'ok' : 'warn',
  };
}

function eventRow(item, now) {
  const type = item.type ?? 'Normal';
  const at = item.series?.lastObservedTime || item.lastTimestamp || item.eventTime || item.firstTimestamp || item.metadata?.creationTimestamp;
  return {
    ...base(item, now),
    status: item.reason ?? '',
    health: type === 'Warning' ? 'bad' : 'ok',
    type,
    message: (item.message ?? '').trim(),
    object: `${item.involvedObject?.kind ?? ''}/${item.involvedObject?.name ?? ''}`,
    objectKind: item.involvedObject?.kind ?? '',
    objectName: item.involvedObject?.name ?? '',
    count: item.count ?? item.series?.count ?? 1,
    at: at ?? null,
    firstAt: item.firstTimestamp || item.eventTime || null,
    from: item.source?.component || item.reportingComponent || '',
    age: age(at, now),
  };
}

function configRow(item, now) {
  const keys = Object.keys(item.data ?? {}).length + Object.keys(item.binaryData ?? {}).length;
  return {
    ...base(item, now),
    status: '',
    health: 'idle',
    keys,
    type: item.type ?? '',
  };
}

/**
 * A row for something the app has never heard of.
 *
 * Which is most of a real cluster: cert-manager, Argo, Karpenter and every
 * operator anybody installed all bring their own kinds. A custom resource gets
 * its name, its age, and whatever its `Ready` condition says — which is the
 * convention nearly all of them follow, and is worth reading even when the app
 * cannot know what the thing is.
 */
function genericRow(item, now) {
  const conditions = item.status?.conditions ?? [];
  const readyCondition = conditions.find((condition) => condition.type === 'Ready' || condition.type === 'Available');
  const status = readyCondition
    ? readyCondition.status === 'True'
      ? readyCondition.type
      : readyCondition.reason || `Not${readyCondition.type}`
    : (item.status?.phase ?? item.status?.state ?? '');
  return {
    ...base(item, now),
    status,
    health: readyCondition ? (readyCondition.status === 'True' ? 'ok' : 'bad') : health(status),
    message: readyCondition?.message ?? '',
  };
}

/**
 * Which shaper draws which kind, and what its columns are called.
 *
 * Keyed by the kind kubernetes itself reports, so a CRD that happens to be
 * called `Deployment` in another group is not accidentally drawn as one — the
 * table is chosen by what was asked for, not by what came back.
 */
const SHAPES = {
  Pod: { row: podRow, columns: ['name', 'namespace', 'ready', 'status', 'restarts', 'node', 'age'] },
  Deployment: { row: deploymentRow, columns: ['name', 'namespace', 'ready', 'upToDate', 'available', 'status', 'age'] },
  StatefulSet: { row: statefulSetRow, columns: ['name', 'namespace', 'ready', 'status', 'age'] },
  DaemonSet: { row: daemonSetRow, columns: ['name', 'namespace', 'ready', 'upToDate', 'available', 'status', 'age'] },
  ReplicaSet: { row: replicaSetRow, columns: ['name', 'namespace', 'ready', 'status', 'age'] },
  Job: { row: jobRow, columns: ['name', 'namespace', 'ready', 'status', 'duration', 'age'] },
  CronJob: { row: cronJobRow, columns: ['name', 'namespace', 'schedule', 'active', 'lastRun', 'status', 'age'] },
  Service: { row: serviceRow, columns: ['name', 'namespace', 'type', 'clusterIP', 'external', 'ports', 'age'] },
  Ingress: { row: ingressRow, columns: ['name', 'namespace', 'class', 'hosts', 'address', 'age'] },
  Node: { row: nodeRow, columns: ['name', 'status', 'nodegroup', 'roles', 'version', 'instance', 'zone', 'age'] },
  PersistentVolumeClaim: { row: pvcRow, columns: ['name', 'namespace', 'status', 'capacity', 'class', 'age'] },
  PersistentVolume: { row: pvcRow, columns: ['name', 'status', 'capacity', 'class', 'age'] },
  Namespace: { row: namespaceRow, columns: ['name', 'status', 'age'] },
  Event: { row: eventRow, columns: ['type', 'status', 'object', 'message', 'count', 'age'] },
  ConfigMap: { row: configRow, columns: ['name', 'namespace', 'keys', 'age'] },
  Secret: { row: configRow, columns: ['name', 'namespace', 'type', 'keys', 'age'] },
};

function shapeFor(kind) {
  return SHAPES[kind] ?? { row: genericRow, columns: ['name', 'namespace', 'status', 'age'] };
}

/** A list from kubectl, as a table. */
function table(kind, payload, now = Date.now()) {
  const shape = shapeFor(kind);
  const items = payload?.items ?? (payload?.kind && payload.kind !== 'List' ? [payload] : []);
  return {
    kind,
    columns: shape.columns,
    rows: items.map((item) => ({ kind: item.kind ?? kind, ...shape.row(item, now) })),
  };
}

/**
 * Which kind a list is a list of.
 *
 * Not `data.kind`: a plain `kubectl get pods -o json` answers `List`, not
 * `PodList`, and the resource name that was asked for is plural and lowercase.
 * The items know what they are, and they are the only ones that do.
 */
function kindOf(payload) {
  const first = payload?.items?.[0]?.kind;
  if (first) return first;
  const declared = String(payload?.kind ?? '');
  if (declared && declared !== 'List' && declared.endsWith('List')) return declared.slice(0, -4);
  return declared && declared !== 'List' ? declared : null;
}

/**
 * The groups that ship with Kubernetes.
 *
 * Everything else is somebody's operator, and belongs under Custom Resources
 * rather than mixed into the navigation. Group names are not a reliable guide
 * on their own — `apps` and `batch` have no dot in them and are as core as it
 * gets, while `cert-manager.io` has one and is not — so the core ones are
 * listed rather than guessed at.
 */
const CORE_GROUPS = new Set([
  '',
  'apps',
  'batch',
  'extensions',
  'policy',
  'autoscaling',
  'apiregistration.k8s.io',
]);

function isCore(group) {
  return CORE_GROUPS.has(group) || group.endsWith('.k8s.io') || group === 'k8s.io';
}

/**
 * What this cluster can hold.
 *
 * `kubectl api-resources` has no JSON form, so its columns are read by where
 * the header puts them rather than by splitting on spaces — CATEGORIES and
 * SHORTNAMES are routinely empty, and a positional split gets every later
 * column wrong the moment one is. Reading by column offset is the only way that
 * survives a CRD with no short name.
 */
function apiResources(text) {
  const lines = String(text || '').split('\n').filter((line) => line.trim());
  if (!lines.length) return [];
  const header = lines[0];
  const names = ['NAME', 'SHORTNAMES', 'APIVERSION', 'NAMESPACED', 'KIND', 'VERBS', 'CATEGORIES'];
  const starts = names.map((name) => header.indexOf(name)).filter((at) => at >= 0);
  const found = names.filter((name) => header.indexOf(name) >= 0);

  const out = [];
  for (const line of lines.slice(1)) {
    const cell = (which) => {
      const at = found.indexOf(which);
      if (at < 0) return '';
      const from = starts[at];
      const to = at + 1 < starts.length ? starts[at + 1] : line.length;
      return line.slice(from, to).trim();
    };
    const name = cell('NAME');
    const kind = cell('KIND');
    if (!name || !kind) continue;
    const version = cell('APIVERSION');
    const group = version.includes('/') ? version.split('/')[0] : '';
    out.push({
      name,
      kind,
      apiVersion: cell('APIVERSION'),
      namespaced: cell('NAMESPACED') === 'true',
      short: cell('SHORTNAMES').split(',').filter(Boolean),
      group,
      builtIn: isCore(group),
    });
  }
  return out;
}

/**
 * What removing a context takes with it.
 *
 * A context names a cluster and a user, and both are separate entries that
 * other contexts may also name — an EKS account with four clusters shares
 * neither, but a cluster you have an admin and a read-only login for shares the
 * cluster between two contexts. Deleting the entry somebody else is still
 * pointing at leaves a context that cannot connect and says something baffling
 * about a cluster that "does not exist"; leaving an orphan behind is untidy but
 * harmless. So: take what nothing else refers to, and only that.
 */
function whatToRemove(config, name) {
  const contexts = config?.contexts ?? [];
  const found = contexts.find((entry) => entry.name === name);
  if (!found) return null;
  const cluster = found.context?.cluster ?? null;
  const user = found.context?.user ?? null;
  const others = contexts.filter((entry) => entry.name !== name);
  return {
    context: name,
    cluster: cluster && !others.some((entry) => entry.context?.cluster === cluster) ? cluster : null,
    user: user && !others.some((entry) => entry.context?.user === user) ? user : null,
    // What is left pointing at the same things, so the person can be told why
    // only part of it went.
    keptFor: others
      .filter((entry) => entry.context?.cluster === cluster || entry.context?.user === user)
      .map((entry) => entry.name),
  };
}

/** The contexts in kubeconfig, and which one kubectl would use. Reads a file; touches no cluster. */
function contextsFrom(config) {
  const contexts = (config?.contexts ?? []).map((entry) => ({
    name: entry.name,
    cluster: entry.context?.cluster ?? '',
    user: entry.context?.user ?? '',
    namespace: entry.context?.namespace ?? 'default',
  }));
  return { contexts, current: config?.['current-context'] ?? null };
}

/**
 * Prometheus, through the API server rather than around it.
 *
 * `kubectl get --raw` on the service proxy path, which is how Lens does it and
 * is the only way that needs nothing new: no port-forward to keep alive, no
 * second set of credentials, no ingress that may not exist. The same token that
 * reads pods reads this, and it works from wherever kubectl works — including
 * a cluster whose Prometheus is not exposed outside at all.
 */
async function promQuery({ service, port = 9090, namespace, query, minutes = 60, step, context }) {
  // These go into a URL rather than into an argument array, so: a DNS label,
  // a DNS label, and a number.
  const at = String(namespace ?? '').trim();
  const name = String(service ?? '').trim();
  const onPort = Number(port);
  if (!isDnsName(at)) return { ok: false, error: `Not a namespace a cluster could have: ${at}` };
  if (!isDnsName(name)) return { ok: false, error: `Not a service a cluster could have: ${name}` };
  if (!Number.isInteger(onPort) || onPort < 1 || onPort > 65535) return { ok: false, error: `Not a port: ${port}` };
  const end = Math.floor(Date.now() / 1000);
  const start = end - Math.max(60, Number(minutes) || 60) * 60;
  /*
   * About a hundred and twenty points, whatever the range.
   *
   * A fixed step gives an hour a fine line and a day a coarse one, and the day
   * is the range where a spike matters most — it is the one you look at
   * *because* something happened and you do not know when. Prometheus is asked
   * for the same resolution either way.
   */
  const seconds = Number(step) || Math.max(15, Math.round((end - start) / 120));

  const search = new URLSearchParams({
    query: String(query ?? ''),
    start: String(start),
    end: String(end),
    step: String(seconds),
  });
  const path = `/api/v1/namespaces/${at}/services/${name}:${onPort}/proxy/api/v1/query_range?${search}`;

  const result = await run([...scope({ context }), 'get', '--raw', path], { timeout: 20000 });
  if (!result.ok) return result;
  try {
    return { ok: true, ...seriesFrom(JSON.parse(result.stdout)) };
  } catch (error) {
    return { ok: false, error: `Prometheus answered with something unreadable — ${String(error?.message ?? error)}` };
  }
}

/**
 * One number per series, now.
 *
 * A range is for a shape; this is for a gauge. Disk is the case that needs it:
 * nobody wants a line of how full a node has been, they want to know how full
 * it is, and asking for a range and throwing away all but the last point is a
 * hundred and twenty values fetched to use one.
 */
async function promNow({ service, port = 9090, namespace, query, context }) {
  const at = String(namespace ?? '').trim();
  const name = String(service ?? '').trim();
  const onPort = Number(port);
  if (!isDnsName(at) || !isDnsName(name)) return { ok: false, error: 'Not a place a cluster could have.' };
  if (!Number.isInteger(onPort)) return { ok: false, error: `Not a port: ${port}` };

  const search = new URLSearchParams({ query: String(query ?? '') });
  const path = `/api/v1/namespaces/${at}/services/${name}:${onPort}/proxy/api/v1/query?${search}`;
  const result = await run([...scope({ context }), 'get', '--raw', path], { timeout: 20000 });
  if (!result.ok) return result;
  try {
    const answer = JSON.parse(result.stdout);
    return {
      ok: true,
      values: (answer?.data?.result ?? []).map((entry) => ({
        labels: entry.metric ?? {},
        value: Number(entry.value?.[1]),
      })),
    };
  } catch (error) {
    return { ok: false, error: `Prometheus answered with something unreadable — ${String(error?.message ?? error)}` };
  }
}

/**
 * A range answer, as points a line can be drawn from.
 *
 * Prometheus sends every value as a string, and gaps as missing samples rather
 * than as nulls — so a series that stopped for five minutes has fewer points
 * than its neighbour, and anything that assumes they line up draws a lie.
 */
function seriesFrom(answer) {
  const result = answer?.data?.result ?? [];
  const series = result.map((entry) => ({
    name:
      entry.metric?.pod ??
      entry.metric?.node ??
      entry.metric?.instance ??
      entry.metric?.__name__ ??
      '',
    points: (entry.values ?? [])
      .map(([at, value]) => [Number(at) * 1000, Number(value)])
      .filter(([, value]) => Number.isFinite(value)),
  }));
  return { series, empty: series.every((one) => !one.points.length) };
}

/**
 * Where this cluster keeps its Prometheus, if it keeps one.
 *
 * Found rather than configured, because on a cluster with kube-prometheus-stack
 * installed it is always in the same shape — a service on 9090 with prometheus
 * in its name — and asking somebody to type that in is asking them to look it
 * up. A cluster without one gets no charts and no apology.
 */
function findPrometheus(services) {
  const items = services?.items ?? [];
  const candidates = items
    .filter((item) => (item.spec?.ports ?? []).some((port) => port.port === 9090))
    .map((item) => ({
      name: item.metadata?.name ?? '',
      namespace: item.metadata?.namespace ?? '',
    }))
    .filter((item) => /prometheus|thanos-query|mimir/i.test(item.name));

  // The operated one is the StatefulSet's headless service; the plain one is
  // what everything else talks to, so it is the better guess.
  const plain = candidates.find((item) => !/operated|headless/i.test(item.name));
  return plain ?? candidates[0] ?? null;
}

/**
 * `kubectl top`, as a lookup rather than a table.
 *
 * Merged into rows the panel already has, so metrics never decide whether a row
 * exists: a cluster without metrics-server shows the same table, minus two
 * columns, instead of showing nothing.
 */
function metrics(text) {
  const lines = String(text || '').split('\n').filter((line) => line.trim());
  const out = {};
  if (lines.length < 2) return out;

  /*
   * Read by heading, not by position. `kubectl top nodes` is
   * NAME CPU(cores) CPU% MEMORY(bytes) MEMORY% and `kubectl top pods` is
   * NAME CPU(cores) MEMORY(bytes) — so the second-and-third-column rule that
   * works for pods reports a node's *CPU percentage* as its memory, which is a
   * number that looks entirely plausible and is wrong.
   */
  const heads = lines[0].trim().split(/\s+/);
  const byNamespace = heads[0] === 'NAMESPACE';
  const nameAt = byNamespace ? 1 : 0;
  const cpuAt = heads.findIndex((head) => head.startsWith('CPU(') || head === 'CPU');
  const memoryAt = heads.findIndex((head) => head.startsWith('MEMORY(') || head === 'MEMORY');

  for (const line of lines.slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length <= nameAt) continue;
    const namespace = byNamespace ? parts[0] : '';
    out[`${namespace}/${parts[nameAt]}`] = {
      cpu: cpuAt >= 0 ? (parts[cpuAt] ?? '') : '',
      memory: memoryAt >= 0 ? (parts[memoryAt] ?? '') : '',
    };
  }
  return out;
}

/**
 * A Kubernetes quantity, as a number.
 *
 * CPU is written in cores or in thousandths of one — `2`, `500m` — and memory
 * in bytes with a binary or decimal suffix, which are not the same thing:
 * `1Ki` is 1024 and `1k` is 1000, and a cluster's manifests use both. Returned
 * in the smallest sensible unit for its kind — millicores, and bytes — so that
 * adding two of them is just addition.
 */
function quantity(value) {
  const text = String(value ?? '').trim();
  if (!text) return 0;
  const match = /^(-?[\d.]+)([a-zA-Z]*)$/.exec(text);
  if (!match) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return 0;
  const suffix = match[2];

  const scale = {
    '': 1,
    m: 0.001,
    k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15,
    Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5,
    n: 1e-9, u: 1e-6,
  };
  return amount * (scale[suffix] ?? 1);
}

/** CPU as millicores, which is how Kubernetes itself counts it. */
function millicores(value) {
  return Math.round(quantity(value) * 1000);
}

/**
 * What the cluster has, what has been promised, and what is actually in use.
 *
 * Three different numbers that get conflated constantly, and the gap between
 * them is the whole story. *Allocatable* is what the nodes will give out.
 * *Requested* is what the scheduler has already promised to pods, and it is
 * what decides whether the next pod fits — not usage. *Used* is what is being
 * consumed right now, and a cluster with 90% requested and 12% used is one
 * where somebody wrote the requests without measuring.
 */
/**
 * What one pod actually holds, by the rule the scheduler uses.
 *
 * Not the sum of its containers. Kubernetes reserves
 * `max(sum of the regular containers, the largest init container)` — an init
 * container runs before the others and its room is given back, so a migration
 * step asking for two cores reserves two cores even though the app it starts
 * asks for a tenth of one.
 *
 * And since 1.28 an init container with `restartPolicy: Always` is a *sidecar*:
 * it runs for the whole life of the pod, so its request is held for the whole
 * life of the pod and adds to both sides. That is Istio, Vault, Linkerd, Dapr
 * and every log shipper — on a cluster using them, adding up only
 * `spec.containers` leaves out a fixed share of everything that is promised.
 *
 * Pure, so this is tested against shapes rather than believed.
 */
function podRequests(pod, field = 'requests') {
  const of = (container) => (container.resources ?? {})[field] ?? {};
  let cpu = 0;
  let memory = 0;
  let disk = 0;
  for (const container of pod.spec?.containers ?? []) {
    cpu += millicores(of(container).cpu);
    memory += quantity(of(container).memory);
    disk += quantity(of(container)['ephemeral-storage']);
  }
  let sidecarCpu = 0;
  let sidecarMemory = 0;
  let sidecarDisk = 0;
  let initCpu = 0;
  let initMemory = 0;
  let initDisk = 0;
  for (const container of pod.spec?.initContainers ?? []) {
    const want = of(container);
    if (container.restartPolicy === 'Always') {
      sidecarCpu += millicores(want.cpu);
      sidecarMemory += quantity(want.memory);
      sidecarDisk += quantity(want['ephemeral-storage']);
    } else {
      initCpu = Math.max(initCpu, millicores(want.cpu));
      initMemory = Math.max(initMemory, quantity(want.memory));
      initDisk = Math.max(initDisk, quantity(want['ephemeral-storage']));
    }
  }
  return {
    cpu: Math.max(cpu, initCpu) + sidecarCpu,
    memory: Math.max(memory, initMemory) + sidecarMemory,
    disk: Math.max(disk, initDisk) + sidecarDisk,
  };
}

/**
 * Whether this pod is holding any of the cluster's room.
 *
 * Bound to a node and not finished. A pod that is Pending because nothing will
 * schedule it has been promised nothing — counting it against allocatable says
 * the cluster is fuller than it is, which is the opposite of the truth: it is
 * exactly the room that pod could not find.
 */
function holdsRoom(pod) {
  const phase = pod.status?.phase;
  if (phase === 'Succeeded' || phase === 'Failed') return false;
  return Boolean(pod.spec?.nodeName);
}

function capacityFrom(nodes, pods, usage = {}) {
  const totals = {
    cpu: { allocatable: 0, requested: 0, limit: 0, used: 0 },
    memory: { allocatable: 0, requested: 0, limit: 0, used: 0 },
    // Disk on the nodes themselves. What a volume claims is a different pool
    // entirely — an EBS disk is not the node's — so it is counted separately.
    disk: { allocatable: 0, requested: 0, limit: 0, used: 0 },
  };

  for (const node of nodes) {
    const room = node.status?.allocatable ?? node.status?.capacity ?? {};
    totals.cpu.allocatable += millicores(room.cpu);
    totals.memory.allocatable += quantity(room.memory);
    totals.disk.allocatable += quantity(room['ephemeral-storage']);
  }

  for (const pod of pods) {
    if (!holdsRoom(pod)) continue;
    const wants = podRequests(pod, 'requests');
    const ceiling = podRequests(pod, 'limits');
    totals.cpu.requested += wants.cpu;
    totals.memory.requested += wants.memory;
    totals.disk.requested += wants.disk;
    totals.cpu.limit += ceiling.cpu;
    totals.memory.limit += ceiling.memory;
    totals.disk.limit += ceiling.disk;
  }

  for (const key of Object.keys(usage)) {
    totals.cpu.used += millicores(usage[key].cpu);
    totals.memory.used += quantity(usage[key].memory);
  }
  return totals;
}

/**
 * Where the cluster's room is going, by namespace.
 *
 * Sorted by what they have been promised rather than by what they are using:
 * the namespace holding a third of the cluster's CPU without touching it is the
 * one worth finding, and by usage it looks like the quietest thing there.
 */
function byNamespace(pods, limit = 8) {
  const seen = new Map();
  for (const pod of pods) {
    if (!holdsRoom(pod)) continue;
    const at = pod.metadata?.namespace ?? '';
    const row = seen.get(at) ?? { namespace: at, pods: 0, cpu: 0, memory: 0 };
    row.pods += 1;
    // The same rule as the gauge above it, or the parts would not add up to the
    // whole and the two would quietly disagree.
    const wants = podRequests(pod, 'requests');
    row.cpu += wants.cpu;
    row.memory += wants.memory;
    seen.set(at, row);
  }
  return [...seen.values()].sort((a, b) => b.cpu - a.cpu || b.pods - a.pods).slice(0, limit);
}

/**
 * The warnings, gathered by what they are rather than listed as they came.
 *
 * Forty lines of `FailedScheduling` are one problem, and a list shows them as
 * forty. Grouping says how many kinds of thing are wrong, which is the number
 * somebody actually wants.
 */
function warningsByReason(events, limit = 8) {
  const seen = new Map();
  for (const event of events) {
    const key = event.status || 'Unknown';
    const row = seen.get(key) ?? { reason: key, count: 0, newest: '', example: '' };
    row.count += event.count || 1;
    if (!row.newest) {
      row.newest = event.age;
      row.example = event.message;
    }
    seen.set(key, row);
  }
  return [...seen.values()].sort((a, b) => b.count - a.count).slice(0, limit);
}

/**
 * The one-line health of a cluster, from the rows already fetched.
 *
 * Deliberately computed rather than asked for: `kubectl cluster-info` says the
 * control plane is up, which is not the question anybody opens a dashboard to
 * ask. What they want to know is whether anything is on fire.
 */
/**
 * A pod that has finished is not a pod that is running.
 *
 * `podStatus` reports a completed pod as `Completed`, which is not in the list
 * of words that mean trouble and not in the list that mean waiting — so it came
 * out green, and the card counted it among the running. A cluster with four
 * finished job pods on it therefore read "170 / 171 pods running" when a hundred
 * and sixty-six were running, four had finished and one was pending: three
 * different things said as one number, and the wrong one.
 *
 * They are left out of both halves rather than moved to one of them. A job pod
 * that did its work and exited is not something the cluster is failing to run,
 * and putting it in the denominator makes a healthy cluster look short.
 */
const FINISHED = new Set(['Completed', 'Succeeded']);

function overview({ nodes = [], pods = [], events = [] } = {}) {
  const done = pods.filter((pod) => FINISHED.has(pod.status));
  const live = pods.filter((pod) => !FINISHED.has(pod.status));
  const badPods = live.filter((pod) => pod.health === 'bad');
  const badNodes = nodes.filter((node) => node.health !== 'ok');
  const warnings = events.filter((event) => event.type === 'Warning');
  return {
    nodes: nodes.length,
    nodesUnhealthy: badNodes.length,
    pods: live.length,
    podsRunning: live.filter((pod) => pod.health === 'ok').length,
    /** Said separately, because they are neither running nor a problem. */
    podsDone: done.length,
    podsFailing: badPods.length,
    restarts: live.reduce((sum, pod) => sum + (pod.restarts ?? 0), 0),
    warnings: warnings.length,
    trouble: [
      ...badNodes.map((node) => ({ kind: 'Node', name: node.name, namespace: '', status: node.status })),
      ...badPods.map((pod) => ({ kind: 'Pod', name: pod.name, namespace: pod.namespace, status: pod.status })),
    ].slice(0, 50),
  };
}

/* --------------------------------------------------------------------------
 * The verbs. Reading first, then the ones that change something.
 * ------------------------------------------------------------------------ */

/**
 * Answers worth not asking for twice.
 *
 * Every call here is a whole `kubectl` process: spawn, TLS handshake, and — on a
 * managed cluster — an exec credential plugin before a single byte of the answer
 * comes back. Measured on a fifteen-node EKS cluster, `api-resources` takes 1.2
 * seconds, and takes exactly 1.2 seconds again immediately afterwards, for a
 * list of kinds that changes when somebody installs a CRD.
 *
 * Two separate savings, and the second is the one that is always safe:
 *
 * A short *time to live* for answers that do not really change. Only reads, only
 * ones where being a few seconds behind cannot mislead — never a list of pods,
 * whose whole job is to be current.
 *
 * And *sharing what is already in the air*, which is not caching at all: two
 * cluster tabs opening at once, or a panel asking for the same thing twice while
 * the first ask is still running, wait on one process instead of starting a
 * second. That is correct for any read, whatever its age, because both callers
 * would have been given the same answer anyway.
 *
 * Anything that changes the cluster empties the lot. A nav built from a stale
 * kind list after a CRD was applied is exactly the sort of wrong that takes an
 * afternoon to notice.
 */
const answers = new Map();
const inFlight = new Map();

function memo(key, ttl, work) {
  const held = answers.get(key);
  if (held && Date.now() - held.at < ttl) return Promise.resolve(held.value);

  const already = inFlight.get(key);
  if (already) return already;

  const wait = work()
    .then((value) => {
      // A failure is not an answer. Caching one turns a blip into a minute of
      // an empty panel that no amount of clicking refresh will fix.
      if (value && value.ok && ttl > 0) answers.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => inFlight.delete(key));

  inFlight.set(key, wait);
  return wait;
}

/** Forget everything remembered — after anything that changes a cluster. */
function forgetAnswers() {
  answers.clear();
}

async function contexts({ fresh } = {}) {
  // Asked to look again: kubeconfig is edited by other tools, and by a terminal this app just opened.
  if (fresh) answers.delete('contexts');
  return memo('contexts', 15000, wholeContexts);
}

async function wholeContexts() {
  // `config view` reads kubeconfig only — no cluster is contacted, so this
  // answers instantly even when every cluster in the file is unreachable.
  const result = await runJson(['config', 'view', '-o', 'json'], { timeout: 8000 });
  if (!result.ok) return result;
  return { ok: true, ...contextsFrom(result.data) };
}

/**
 * Is this cluster answering?
 *
 * Its own verb rather than a `list` with a shorter clock, because it is asked
 * about every context in kubeconfig and most people have one or two they cannot
 * reach from where they are sitting — a VPN they are not on, an account they
 * are not logged into. Waiting the full thirty seconds on each of those to draw
 * a red dot would make the panel useless for the clusters that *are* up.
 */
async function reachable({ context } = {}) {
  /*
   * Twelve seconds, not six.
   *
   * A managed cluster runs an auth plugin before it says anything at all —
   * `aws eks get-token`, `gke-gcloud-auth-plugin` — and that alone is a couple
   * of seconds on a good day and more when several are asked at once. At six
   * this reported healthy production clusters as down, which is the worst thing
   * a status dot can do: a wrong red is not a small error, it is a lie told
   * confidently.
   */
  const result = await run([...scope({ context }).slice(2), '--request-timeout', '12s', 'get', 'namespaces', '-o', 'name'], {
    timeout: 20000,
  });
  if (result.ok) return { ok: true, up: true, slow: false, namespaces: result.stdout.split('\n').filter(Boolean).length };

  /*
   * And when it still does not answer, say *that* rather than "down".
   *
   * A cluster that refused the connection, or whose credentials are stale, has
   * told us something. One that simply did not answer in time has told us
   * nothing — it may be busy, or behind a VPN that drops packets rather than
   * refusing them — and reporting a guess as a fact is how a dashboard stops
   * being believed.
   */
  const slow = /deadline exceeded|Client\.Timeout|did not answer within|i\/o timeout/i.test(result.error ?? '');
  return { ok: true, up: false, slow, error: result.error };
}

/** Five minutes. A kind appears when a CRD is installed, and not otherwise. */
const RESOURCES_TTL = 5 * 60 * 1000;

async function resources(args) {
  const { fresh, ...rest } = args ?? {};
  if (fresh) forgetAnswers();
  return memo(`resources:${rest.context ?? ''}`, RESOURCES_TTL, async () => {
    const result = await run([...scope(rest), 'api-resources', '--verbs=list', '-o', 'wide'], { timeout: 20000 });
    if (!result.ok) return result;
    return { ok: true, resources: apiResources(result.stdout) };
  });
}

/**
 * A table of one kind of thing.
 *
 * `kind` here is what kubectl calls a resource name — `pods`, `deployments`,
 * or the full `widgets.example.com` for a custom one, which is the spelling
 * that cannot collide with anything.
 */
async function list({ kind, as, selector, fieldSelector, limit, ...rest }) {
  const args = [...scope(rest), 'get', safeArg(kind, 'the resource kind'), ...everywhere(rest)];
  if (selector) args.push('--selector', safeArg(selector, 'the label selector'));
  if (fieldSelector) args.push('--field-selector', safeArg(fieldSelector, 'the field selector'));
  if (limit) args.push(`--chunk-size=${Number(limit) || 500}`);
  args.push('-o', 'json');
  const result = await runJson(args);
  if (!result.ok) return result;
  return { ok: true, ...table(as || kindOf(result.data) || kind, result.data) };
}

/** One object, whole, as YAML — which is what people actually read. */
async function manifest({ kind, name, ...rest }) {
  const result = await run([
    ...scope(rest),
    'get',
    safeArg(kind, 'the resource kind'),
    safeArg(name, 'the name'),
    '-o',
    'yaml',
  ]);
  // The same object twice: as the cluster prints it, for reading, and as somebody would write it, for editing.
  return result.ok ? { ok: true, yaml: result.stdout, editable: editableYaml(result.stdout) } : result;
}

/**
 * One object, whole, as data.
 *
 * The manifest above is for reading; this is for changing. A form that offers
 * an image, a limit and an environment variable has to know what they are now,
 * and parsing YAML in a panel to find out would be writing a YAML parser — so
 * the object comes back as JSON and the form reads fields off it.
 */
async function object({ kind, name, ...rest }) {
  const result = await runJson([
    ...scope(rest),
    'get',
    safeArg(kind, 'the resource kind'),
    safeArg(name, 'the name'),
    '-o',
    'json',
  ]);
  return result.ok ? { ok: true, object: result.data } : result;
}

async function describe({ kind, name, ...rest }) {
  const result = await run([
    ...scope(rest),
    'describe',
    safeArg(kind, 'the resource kind'),
    safeArg(name, 'the name'),
  ]);
  return result.ok ? { ok: true, text: result.stdout } : result;
}

async function logs({ pod, container, tail = 500, previous = false, timestamps = false, ...rest }) {
  const args = [...scope(rest), 'logs', safeArg(pod, 'the pod'), `--tail=${Number(tail) || 500}`];
  if (container) args.push('-c', safeArg(container, 'the container'));
  if (previous) args.push('--previous');
  if (timestamps) args.push('--timestamps');
  const result = await run(args);
  // A pod that has never run has no previous log, and that is not a failure
  // worth a red box — it is an answer.
  return result.ok ? { ok: true, text: result.stdout } : result;
}

/**
 * What the cluster has been saying.
 *
 * About one object when asked, about the namespace otherwise. Sorted by the API
 * server rather than here, because it knows the true order of events whose
 * timestamps tie.
 */
async function events({ kind, name, related = false, ...rest }) {
  const args = [...scope(rest), 'get', 'events', ...everywhere(rest), '--sort-by=.lastTimestamp'];
  const about = kind && name ? { kind: safeArg(kind, 'the kind'), name: safeArg(name, 'the name') } : null;
  // With what it made asked for too, the whole namespace is read and sorted through here:
  // a field selector can name one object, not "this one and the pods named after it".
  if (about && !related) {
    args.push('--field-selector', `involvedObject.kind=${about.kind},involvedObject.name=${about.name}`);
  }
  args.push('-o', 'json');
  const result = await runJson(args);
  if (!result.ok) return result;
  const shaped = table('Event', result.data);
  if (about && related) shaped.rows = eventsAbout(shaped.rows, about.kind, about.name);
  // Newest first: a log reads downwards, a dashboard reads from the top.
  shaped.rows.reverse();
  return { ok: true, ...shaped };
}

async function top({ what = 'pods', ...rest }) {
  const which = what === 'nodes' ? 'nodes' : 'pods';
  const result = await run([...scope(rest), 'top', which, ...everywhere(rest)], { timeout: 20000 });
  if (!result.ok) {
    return {
      ok: true,
      metrics: {},
      // Not an error to show: most clusters without metrics-server are working
      // perfectly well, and the two columns simply do not appear.
      missing: /metrics|not found|ServiceUnavailable/i.test(result.error ?? '') ? result.error : null,
    };
  }
  return { ok: true, metrics: metrics(result.stdout), missing: null };
}

/**
 * Everything the first screen needs, in one round trip rather than six.
 *
 * The raw objects are kept alongside the rows for exactly as long as it takes
 * to add them up: capacity and the per-namespace split need what is inside a
 * pod's spec, which a row deliberately throws away. What crosses to the panel
 * is still only the totals.
 */
async function summary({ context } = {}) {
  // Shared while it is running, never kept: an overview that is even ten
  // seconds old is an overview that is lying about what is broken.
  return memo(`summary:${context ?? ''}`, 0, () => wholeSummary({ context }));
}

async function wholeSummary({ context } = {}) {
  const [nodes, pods, warnings, usage, podUsage, workloads, claims] = await Promise.all([
    listRaw({ kind: 'nodes', context }),
    listRaw({ kind: 'pods', context, allNamespaces: true }),
    events({ context, allNamespaces: true }),
    top({ what: 'nodes', context }),
    top({ what: 'pods', context, allNamespaces: true }),
    // One call for all three kinds: what is not fully available is one question.
    listRaw({ kind: 'deployments,statefulsets,daemonsets', context, allNamespaces: true }),
    listRaw({ kind: 'persistentvolumeclaims', context, allNamespaces: true }),
  ]);
  if (!nodes.ok && !pods.ok) return nodes.ok ? pods : nodes;

  const nodeItems = nodes.data?.items ?? [];
  const podItems = pods.data?.items ?? [];
  const now = Date.now();
  const nodeRows = table('Node', nodes.data, now).rows;
  const podRows = table('Pod', pods.data, now).rows;
  const warningRows = (warnings.rows ?? []).filter((row) => row.type === 'Warning');

  return {
    ok: true,
    ...overview({ nodes: nodeRows, pods: podRows, events: warningRows }),
    capacity: capacityFrom(nodeItems, podItems, usage.metrics ?? {}),
    // Whether usage was measured at all: without metrics-server it is unknown, which is not zero.
    metrics: Object.keys(usage.metrics ?? {}).length > 0,
    busiest: busiestPods(podUsage.metrics ?? {}),
    workloads: workloadHealth(workloads.data?.items ?? []),
    pressure: nodePressure(nodeItems),
    volumes: volumeTotals(claims.data?.items ?? []),
    namespaces: byNamespace(podItems),
    reasons: warningsByReason(warningRows),
    nodeUsage: nodeUsage(nodeItems, usage.metrics ?? {}, now),
    recent: warningRows.slice(0, 25),
    nodeRows,
  };
}

/**
 * The cluster as a graph, for the map.
 *
 * Asked in groups rather than in one call, and each group allowed to fail by
 * itself: somebody who may read pods but not volumes still gets a map, with
 * the storage missing and a line saying so, rather than no map and an error
 * about a kind they never asked for. Shared while it is in the air and never
 * kept, for the same reason the overview is not.
 */
const MAP_GROUPS = [
  { key: 'nodes', kind: 'nodes', cluster: true, what: 'nodes' },
  { key: 'pods', kind: 'pods', what: 'pods' },
  { key: 'workloads', kind: 'deployments,statefulsets,daemonsets,replicasets,jobs,cronjobs', what: 'workloads' },
  { key: 'network', kind: 'services,ingresses,networkpolicies,poddisruptionbudgets,horizontalpodautoscalers', what: 'services, ingresses, policies and autoscalers' },
  // Only what went wrong: a card that says "3 warnings" is a reason to open it, and nothing else about events belongs on a map.
  { key: 'warnings', kind: 'events', fieldSelector: 'type=Warning', what: 'warning events' },
  { key: 'claims', kind: 'persistentvolumeclaims', what: 'volume claims' },
  { key: 'storage', kind: 'persistentvolumes,storageclasses,csidrivers,volumeattachments', cluster: true, what: 'volumes and storage classes' },
];

async function topology({ context, namespace } = {}) {
  return memo(`topology:${context ?? ''}:${namespace ?? ''}`, 0, async () => {
    const where = namespace ? { context, namespace } : { context, allNamespaces: true };
    const [answers, nodeUsage, podUsage] = await Promise.all([
      Promise.all(MAP_GROUPS.map((group) =>
        listRaw({ kind: group.kind, fieldSelector: group.fieldSelector, ...(group.cluster ? { context } : where) })
          .catch((error) => ({ ok: false, error: String(error?.message ?? error) })))),
      top({ what: 'nodes', context }),
      top({ what: 'pods', ...where }),
    ]);

    const items = {};
    const missing = [];
    MAP_GROUPS.forEach((group, at) => {
      const answer = answers[at];
      items[group.key] = answer.ok ? answer.data?.items ?? [] : [];
      if (!answer.ok) missing.push({ what: group.what, error: answer.error ?? 'it did not say why' });
    });
    // Without pods and without nodes there is nothing to draw, and the reason is the answer.
    if (!answers[0].ok && !answers[1].ok) return answers[1];

    const ofKind = (list, kind) => list.filter((item) => item.kind === kind);
    const graph = graphFrom({
      nodes: items.nodes,
      pods: items.pods,
      workloads: items.workloads,
      services: ofKind(items.network, 'Service'),
      ingresses: ofKind(items.network, 'Ingress'),
      policies: ofKind(items.network, 'NetworkPolicy'),
      pdbs: ofKind(items.network, 'PodDisruptionBudget'),
      hpas: ofKind(items.network, 'HorizontalPodAutoscaler'),
      warnings: items.warnings,
      claims: items.claims,
      volumes: ofKind(items.storage, 'PersistentVolume'),
      classes: ofKind(items.storage, 'StorageClass'),
      drivers: ofKind(items.storage, 'CSIDriver'),
      attachments: ofKind(items.storage, 'VolumeAttachment'),
      usage: { nodes: nodeUsage.metrics ?? {}, pods: podUsage.metrics ?? {} },
      scoped: Boolean(namespace),
    }, { podStatus, health, quantity, millicores, podRequests, holdsRoom, nodeGroupOf, nodeGroupKindOf });
    return { ok: true, ...graph, missing };
  });
}

/**
 * An infrastructure change, as a brief for Claude.
 *
 * The whole cluster is read again for it, whatever namespace the panel was
 * looking at: what runs on a pool is every namespace's business, and a brief
 * that left out the database in another namespace would be a plan to break it.
 */
async function plan({ context, ...request } = {}) {
  // The whole cluster, so on the Kubernetes thread like the map itself.
  const graph = await offload('topology', { context });
  if (!graph.ok) return graph;
  return planFrom(graph, request, context ?? '');
}

/**
 * Whether this account may change or delete a kind of thing, asked before the click.
 *
 * `kubectl auth can-i` is the cluster's own answer. It exits 1 for "no", which
 * is an answer and not a failure; anything else — no connection, an API that
 * does not do access reviews — is "not known", and what is not known is not
 * held against the button.
 */
async function can({ kind, context, namespace } = {}) {
  const what = safeArg(String(kind ?? '').toLowerCase(), 'the resource kind');
  return memo(`can:${context ?? ''}:${namespace ?? ''}:${what}`, 5 * 60 * 1000, async () => {
    const ask = async (verb) => {
      const result = await run([...scope({ context, namespace }), 'auth', 'can-i', verb, what], { timeout: 8000 });
      const said = String(result.stdout || '').trim().split('\n')[0];
      // "no - no RBAC policy matched" is a no with its reason after it.
      if (/^yes\b/.test(said)) return true;
      if (/^no\b/.test(said)) return false;
      return null;
    };
    const [patch, remove] = await Promise.all([ask('patch'), ask('delete')]);
    return { ok: true, patch, delete: remove };
  });
}

/**
 * Cordon or uncordon several nodes — a pool — as one act.
 *
 * One after another and not all at once: the answer says which of them it
 * reached, so a pool left half cordoned by a dropped connection reads as that.
 */
async function cordonMany({ names, on = true, ...rest } = {}) {
  const wanted = Array.isArray(names) ? names.slice(0, 500) : [];
  if (!wanted.length) return { ok: false, error: 'No nodes were named.' };
  const done = [];
  for (const name of wanted) {
    const result = await cordon({ name, on, ...rest });
    if (!result.ok) return { ok: false, error: `${done.length} of ${wanted.length} done, then ${String(name)}: ${result.error}`, done };
    done.push(String(name));
  }
  forgetAnswers();
  return { ok: true, done };
}

/**
 * What the persistent volumes add up to.
 *
 * Nothing to do with the disk on the nodes: a claim is fulfilled by a volume
 * the cloud attaches, and adding the two together would produce a number that
 * describes nothing. Kept apart, and counted — including the ones that are
 * still waiting, because a Pending claim is a pod that will never start.
 */
function volumeTotals(claims) {
  let claimed = 0;
  let bound = 0;
  let pending = 0;
  for (const claim of claims) {
    claimed += quantity(claim.status?.capacity?.storage ?? claim.spec?.resources?.requests?.storage);
    if (claim.status?.phase === 'Bound') bound += 1;
    else pending += 1;
  }
  return { count: claims.length, claimed, bound, pending };
}

/**
 * The pods actually burning the cluster's CPU and memory right now.
 *
 * Not what they asked for — what they are using. Requests tell you what the
 * scheduler believes; this tells you where the cluster's afternoon went, and
 * the two are routinely nowhere near each other.
 */
function busiestPods(usage, limit = 6) {
  const rows = Object.keys(usage).map((key) => {
    const cut = key.indexOf('/');
    return {
      namespace: key.slice(0, cut),
      name: key.slice(cut + 1),
      cpu: millicores(usage[key].cpu),
      memory: quantity(usage[key].memory),
    };
  });
  return {
    cpu: [...rows].sort((a, b) => b.cpu - a.cpu).slice(0, limit),
    memory: [...rows].sort((a, b) => b.memory - a.memory).slice(0, limit),
  };
}

/**
 * Which workloads are not what they are supposed to be.
 *
 * A pod count says how many are running; it does not say that a Deployment
 * asked for five and has three, which is the thing somebody is paged about. A
 * DaemonSet counts differently from the other two — it wants one per node, not
 * a number — so it is asked its own question.
 */
function workloadHealth(items) {
  const short = [];
  let total = 0;
  for (const item of items) {
    const kind = item.kind ?? '';
    total += 1;
    const status = item.status ?? {};
    let wanted;
    let ready;
    if (kind === 'DaemonSet') {
      wanted = status.desiredNumberScheduled ?? 0;
      ready = status.numberReady ?? 0;
    } else {
      wanted = item.spec?.replicas ?? 0;
      ready = status.readyReplicas ?? 0;
    }
    // Scaled to zero on purpose is not a fault.
    if (wanted === 0 || ready >= wanted) continue;
    short.push({
      kind,
      name: item.metadata?.name ?? '',
      namespace: item.metadata?.namespace ?? '',
      ready,
      wanted,
    });
  }
  short.sort((a, b) => a.ready / (a.wanted || 1) - b.ready / (b.wanted || 1));
  return { total, short: short.slice(0, 10), shortCount: short.length };
}

/**
 * What the nodes are complaining about besides being ready.
 *
 * `Ready` is the condition everybody looks at and the last one to turn: disk
 * and memory pressure show up first, and a node under them is already
 * refusing pods and evicting things while still reporting itself ready.
 */
function nodePressure(nodes) {
  const found = [];
  for (const node of nodes) {
    for (const condition of node.status?.conditions ?? []) {
      if (condition.type === 'Ready' || condition.status !== 'True') continue;
      found.push({
        node: node.metadata?.name ?? '',
        condition: condition.type,
        message: condition.message ?? '',
      });
    }
  }
  return found;
}

/** A list as the API server sent it, for the sums that need what is inside. */
async function listRaw({ kind, fieldSelector, ...rest }) {
  const args = [...scope(rest), 'get', safeArg(kind, 'the resource kind'), ...everywhere(rest), '-o', 'json'];
  if (fieldSelector) args.push('--field-selector', safeArg(fieldSelector, 'the field selector'));
  return runJson(args);
}

/**
 * Each node, with what it is holding against what it can hold.
 *
 * Per node rather than only in total, because a cluster at 60% with one node at
 * 97% is not a cluster at 60% — it is a cluster with one node about to start
 * evicting things, and the average hides exactly that.
 */
function nodeUsage(nodes, usage, now = Date.now()) {
  return nodes
    .map((node) => {
      const name = node.metadata?.name ?? '';
      const room = node.status?.allocatable ?? node.status?.capacity ?? {};
      const measured = usage[`/${name}`] ?? usage[name] ?? {};
      const conditions = node.status?.conditions ?? [];
      const internal = (node.status?.addresses ?? []).find((one) => one.type === 'InternalIP');
      return {
        name,
        // What node-exporter labels its series with, so disk can be matched to
        // a node without a second lookup on the other side.
        ip: internal?.address ?? '',
        cpu: millicores(measured.cpu),
        cpuAllocatable: millicores(room.cpu),
        memory: quantity(measured.memory),
        memoryAllocatable: quantity(room.memory),
        ready: conditions.find((one) => one.type === 'Ready')?.status === 'True',
        schedulable: node.spec?.unschedulable !== true,
        age: age(node.metadata?.creationTimestamp, now),
      };
    })
    .sort((a, b) => b.cpu / (b.cpuAllocatable || 1) - a.cpu / (a.cpuAllocatable || 1));
}

/**
 * Everything worth knowing about one object, as text for Claude.
 *
 * Composed here rather than in the panel, and that is a deliberate line. The
 * panel says *which* object; the app decides what evidence is gathered and how
 * it is worded. So an extension cannot put words of its own into a session that
 * might then act on them — the most it can do is point at a thing in a cluster
 * it could already read.
 *
 * What goes in is what a person would actually go and get: the description with
 * its conditions and its recent events, the warnings the cluster raised about
 * it, and — for a pod — the tail of the log, including the log of the container
 * that died, which is the one that usually says why.
 */
async function brief({ kind, name, namespace, context, container, question, previous = false }) {
  const kindName = safeArg(kind, 'the resource kind');
  const objectName = safeArg(name, 'the name');
  const isPod = /^pods?$/i.test(kindName) || kindName === 'Pod';

  const [described, seen, log, crashed] = await Promise.all([
    describe({ kind: kindName, name: objectName, namespace, context }),
    events({ kind: isPod ? 'Pod' : undefined, name: isPod ? objectName : undefined, namespace, context }),
    isPod ? logs({ pod: objectName, container, tail: 120, namespace, context }) : Promise.resolve(null),
    isPod
      ? logs({ pod: objectName, container, tail: 60, previous: true, namespace, context })
      : Promise.resolve(null),
  ]);

  const where = [context ? `context ${context}` : null, namespace ? `namespace ${namespace}` : null]
    .filter(Boolean)
    .join(', ');

  const parts = [
    `I am looking at a Kubernetes ${kindName} called ${objectName}${where ? ` in ${where}` : ''}.`,
    question?.trim() ? question.trim() : 'Tell me what is wrong with it and what to do about it.',
    '',
    'Everything below was gathered by Smart Terminal just now with kubectl. You can run more',
    'read-only kubectl yourself if you need it — always pass',
    context ? `--context '${context}'` : 'the right --context',
    'and do not change anything without asking me first.',
  ];

  if (described?.ok && described.text) {
    parts.push('', `## kubectl describe ${kindName} ${objectName}`, '```', described.text.trim(), '```');
  }

  const warnings = (seen?.rows ?? []).filter((row) => row.type === 'Warning');
  const shownEvents = (warnings.length ? warnings : (seen?.rows ?? [])).slice(0, 25);
  if (shownEvents.length) {
    /*
     * Whose events these are, said rather than implied.
     *
     * For a pod they are the pod's, asked for by name. For anything else they
     * are the whole namespace's — a Deployment says almost nothing about itself
     * and what went wrong is on its ReplicaSet or its pods, so the namespace is
     * the useful answer. It is not the one the heading claimed: under "I am
     * looking at a Deployment called X", a bare "## Events" reads as X's, and
     * what was being handed over was a namespace's worth of somebody else's.
     */
    const about = isPod
      ? objectName
      : `${namespace ? `namespace ${namespace}` : 'the cluster'} — not only ${objectName}`;
    parts.push(
      '',
      `## Events${warnings.length ? ' (warnings)' : ''} in ${about}`,
      '```',
      ...shownEvents.map((row) => `${row.age.padStart(6)}  ${row.type}  ${row.status}  ${row.message}`),
      '```',
    );
  }

  /*
   * The log of the run that died goes first when there is one, and says so.
   *
   * A container that has restarted is showing a log that has been running for
   * ten seconds and knows nothing; the one before it is where the reason is.
   * When the person was already looking at that one — they pressed Previous —
   * it is what they are asking about, and it is said in those words.
   */
  if (crashed?.ok && crashed.text?.trim()) {
    parts.push(
      '',
      previous
        ? '## The log I am looking at — the previous container, the one that stopped'
        : '## Log of the previous container — the one that stopped',
      '```',
      crashed.text.trim(),
      '```',
    );
  }
  if (log?.ok && log.text?.trim()) {
    parts.push('', `## Log${previous ? ' of the container running now' : ', last 120 lines'}`, '```', log.text.trim(), '```');
  } else if (isPod && log && !log.ok) {
    parts.push('', `The log could not be read: ${log.error}`);
  }

  return { ok: true, text: parts.join('\n'), gathered: {
    describe: Boolean(described?.ok),
    events: shownEvents.length,
    log: Boolean(log?.ok && log.text?.trim()),
    previousLog: Boolean(crashed?.ok && crashed.text?.trim()),
  } };
}

/** Look for a Prometheus in this cluster. Reads services and nothing else. */
async function prometheus({ context } = {}) {
  const result = await runJson([...scope({ context }), 'get', 'services', '--all-namespaces', '-o', 'json'], {
    timeout: 20000,
  });
  if (!result.ok) return { ok: true, found: null };
  return { ok: true, found: findPrometheus(result.data) };
}

/* ---- the ones that change something ---- */

async function remove({ kind, name, ...rest }) {
  const result = await run([
    ...scope(rest),
    'delete',
    safeArg(kind, 'the resource kind'),
    safeArg(name, 'the name'),
    '--wait=false',
  ]);
  // Deleting a CRD takes its kinds with it, so the kept list is no longer true.
  if (result.ok) forgetAnswers();
  return result.ok ? { ok: true, text: result.stdout.trim() } : result;
}

async function scale({ kind, name, replicas, ...rest }) {
  const count = Number(replicas);
  if (!Number.isInteger(count) || count < 0) return { ok: false, error: 'A replica count is a whole number, zero or more.' };
  const result = await run([
    ...scope(rest),
    'scale',
    safeArg(kind, 'the resource kind'),
    safeArg(name, 'the name'),
    `--replicas=${count}`,
  ]);
  return result.ok ? { ok: true, text: result.stdout.trim() } : result;
}

async function restart({ kind, name, ...rest }) {
  const result = await run([
    ...scope(rest),
    'rollout',
    'restart',
    safeArg(kind, 'the resource kind'),
    safeArg(name, 'the name'),
  ]);
  return result.ok ? { ok: true, text: result.stdout.trim() } : result;
}

/**
 * Apply an edited manifest, through stdin so nothing is ever written to disk.
 *
 * `dryRun` sends it to the API server to be validated and thrown away, which is
 * the whole difference between finding out about a bad indent and finding out
 * about an outage. The panel does that first, every time, and only applies for
 * real once the server has said the thing is legal.
 */
async function apply({ yaml, dryRun = false, replace = false, ...rest }) {
  const body = String(yaml ?? '');
  if (!body.trim()) return { ok: false, error: 'There is nothing to apply.' };
  /*
   * `apply` removes only what an earlier apply put there: it reads what was
   * last applied off the object, and an object made by Helm or by hand has no
   * such record, so a line deleted from its manifest stays in the cluster and
   * the command still says "configured". `replace` sends the object whole and
   * what is not in the text goes. The panel asks for it by name, after an
   * apply that left something behind — never by itself.
   */
  const args = [...scope(rest), replace ? 'replace' : 'apply', '-f', '-'];
  if (dryRun) args.push('--dry-run=server');
  const result = await run(args, { stdin: body });
  /*
   * An apply can install a CRD, which adds kinds — and the kind list is the one
   * thing here that is kept. A nav built from a stale list after a CRD landed is
   * exactly the sort of wrong that costs an afternoon. A dry run changed
   * nothing, so it forgets nothing.
   */
  if (result.ok && !dryRun) forgetAnswers();
  if (result.ok) return { ok: true, text: result.stdout.trim(), dryRun };
  return { ...result, error: shortenApiError(result.error) };
}

/**
 * Change some fields of a workload, and only those fields.
 *
 * Not `apply`. Applying means sending the whole object, which makes every field
 * in it a field you are asserting — including the ones a controller, a webhook
 * or another person set between the read and the write, which then go back to
 * whatever they were when the panel last read them. A patch says "this image,
 * this limit, this variable" and leaves the rest of the object alone, which is
 * what changing a setting should mean.
 *
 * Strategic merge, because it is the one that knows a list of containers is
 * keyed by name: `[{name: "api", image: "…"}]` changes that container's image
 * and does not delete the other three. It is also why removing an environment
 * variable is spelled `{name: "FOO", $patch: "delete"}` — the panel builds
 * that; this only carries it.
 */
async function configure({ kind, name, patch, dryRun = false, ...rest }) {
  const body = patch && typeof patch === 'object' ? patch : null;
  if (!body || !Object.keys(body).length) return { ok: false, error: 'There is nothing to change.' };
  const args = [
    ...scope(rest),
    'patch',
    safeArg(kind, 'the resource kind'),
    safeArg(name, 'the name'),
    '--type=strategic',
    '--patch',
    JSON.stringify(body),
  ];
  if (dryRun) args.push('--dry-run=server');
  const result = await run(args);
  if (result.ok) return { ok: true, text: result.stdout.trim(), dryRun };
  return { ...result, error: shortenApiError(result.error) };
}

/**
 * Take a cluster out of kubeconfig.
 *
 * The one thing in this file that edits a file of the person's rather than
 * talking to a cluster, and the only one whose damage is on their machine. It
 * is done through `kubectl config` rather than by writing YAML, so whatever
 * kubeconfig kubectl is actually using — including one assembled from several
 * files by `KUBECONFIG` — is the one that changes.
 */
async function removeContext({ name }) {
  const wanted = safeArg(name, 'the context');
  const config = await runJson(['config', 'view', '-o', 'json'], { timeout: 8000 });
  if (!config.ok) return config;

  const plan = whatToRemove(config.data, wanted);
  if (!plan) return { ok: false, error: `There is no context called ${wanted}.` };

  const done = [];
  const context = await run(['config', 'delete-context', plan.context], { timeout: 8000 });
  if (!context.ok) return context;
  // kubeconfig has changed under the kept list of contexts.
  forgetAnswers();
  done.push(`context ${plan.context}`);

  // The cluster and the user only if nothing else is pointing at them. A
  // failure here is worth reporting and not worth undoing the rest for: the
  // context is already gone, which is what was asked.
  if (plan.cluster) {
    const result = await run(['config', 'delete-cluster', plan.cluster], { timeout: 8000 });
    if (result.ok) done.push(`cluster ${plan.cluster}`);
  }
  if (plan.user) {
    const result = await run(['config', 'delete-user', plan.user], { timeout: 8000 });
    if (result.ok) done.push(`user ${plan.user}`);
  }
  return { ok: true, removed: done, kept: plan.keptFor, text: `Removed ${done.join(', ')}.` };
}

/**
 * Make a context the one a plain `kubectl` uses.
 *
 * The only place this app ever runs `use-context`, and it takes an explicit
 * menu item to get here. Everything else carries `--context`, so that looking
 * at a cluster cannot quietly change what the person's own shell does — but
 * *asking* for that to change is a perfectly reasonable thing to want, and
 * refusing to do it would only mean typing it somewhere else.
 */
async function useContext({ name }) {
  const result = await run(['config', 'use-context', safeArg(name, 'the context')], { timeout: 8000 });
  // Which context is the default is part of what was read and kept.
  if (result.ok) forgetAnswers();
  return result.ok ? { ok: true, text: result.stdout.trim() } : result;
}

/**
 * The arguments for draining a node.
 *
 * A stream, not a call, and that is the whole reason it is safe to offer: a
 * drain evicts every pod on a node one at a time and waits for each, and it
 * stops dead against a PodDisruptionBudget that will not let the last replica
 * go. Watching that happen is the difference between a drain and a mystery, so
 * this goes to the same dock the logs do.
 *
 * `--ignore-daemonsets` because a DaemonSet pod comes straight back and without
 * it the drain refuses to start at all. Local data is *not* deleted by default:
 * `--delete-emptydir-data` is asked for explicitly, because that flag is how
 * you throw away something nobody meant to lose.
 */
function drainArgs({ name, force = false, emptyDir = false, ...rest }) {
  const args = [
    ...scope({ ...rest, forever: true }),
    'drain',
    safeArg(name, 'the node'),
    '--ignore-daemonsets',
    '--timeout=300s',
  ];
  if (emptyDir) args.push('--delete-emptydir-data');
  // Pods no controller owns are not coming back anywhere. Off unless asked for.
  if (force) args.push('--force');
  return args;
}

async function cordon({ name, on = true, ...rest }) {
  const result = await run([...scope(rest), on ? 'cordon' : 'uncordon', safeArg(name, 'the node')]);
  return result.ok ? { ok: true, text: result.stdout.trim() } : result;
}

/* --------------------------------------------------------------------------
 * The long-running ones.
 *
 * Following a log and forwarding a port are the same shape — a process that
 * keeps talking until it is told to stop — so they are one mechanism. Every one
 * is owned by the window that asked for it and dies with it; a port-forward
 * that outlives the panel that opened it is a hole nobody can see.
 * ------------------------------------------------------------------------ */

class Streams {
  #live = new Map();

  async start(id, args, { onData, onEnd }) {
    this.stop(id);
    const env = await environment();
    const child = spawn('kubectl', args, { env, windowsHide: true });
    this.#live.set(id, child);

    const send = (text, stream) => {
      if (this.#live.get(id) !== child) return;
      onData({ id, text: String(text), stream });
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => send(chunk, 'out'));
    child.stderr.on('data', (chunk) => send(chunk, 'err'));
    child.on('error', (error) => {
      send(`${cleanError('', error)}\n`, 'err');
    });
    child.on('close', (code) => {
      if (this.#live.get(id) === child) this.#live.delete(id);
      onEnd({ id, code });
    });
    return { ok: true, id };
  }

  stop(id) {
    const child = this.#live.get(id);
    if (!child) return false;
    this.#live.delete(id);
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    return true;
  }

  stopAll() {
    for (const id of [...this.#live.keys()]) this.stop(id);
  }

  get size() {
    return this.#live.size;
  }
}

/** The arguments for following a log. Built here so they can be checked without spawning anything. */
function followArgs({ pod, container, tail = 200, timestamps = false, ...rest }) {
  const args = [
    ...scope({ ...rest, forever: true }),
    'logs',
    safeArg(pod, 'the pod'),
    '--follow',
    `--tail=${Number(tail) || 200}`,
  ];
  if (container) args.push('-c', safeArg(container, 'the container'));
  if (timestamps) args.push('--timestamps');
  return args;
}

/**
 * The arguments for watching a kind.
 *
 * `--watch-only`, so it streams changes and does not re-send the world. The
 * first picture comes from an ordinary `get`, which is fast and finite, and
 * this takes over from there. Anything that happens in the second between the
 * two is caught by the slow resync the panel keeps running — a smaller and much
 * rarer cost than sending four megabytes twice on every open.
 *
 * `--output-watch-events` is what makes this usable at all: without it kubectl
 * prints the object and leaves you guessing whether it was added or changed,
 * and says nothing whatsoever about a deletion.
 */
function watchArgs({ kind, ...rest }) {
  return [
    ...scope({ ...rest, forever: true }),
    'get',
    safeArg(kind, 'the resource kind'),
    ...everywhere(rest),
    '--watch-only',
    '--output-watch-events',
    '-o',
    'json',
  ];
}

/**
 * Whole lines out of what has arrived, keeping the half-line for next time.
 *
 * `--output-watch-events -o json` writes one compact object per line, which is
 * the one thing that makes this cheap — but a pod's JSON is seventeen kilobytes
 * and arrives in several pieces, so the tail almost never lands on a boundary.
 */
function wholeLines(buffer) {
  const parts = String(buffer ?? '').split('\n');
  const rest = parts.pop() ?? '';
  return { lines: parts.filter((line) => line.trim()), rest };
}

/**
 * A watch event, as the row a table draws.
 *
 * Shaped here for the same reason lists are: what crosses to the panel is a
 * row, not the seventeen kilobytes the API server had to say about a pod whose
 * restart count went up by one.
 */
function watchRow(kind, line, now = Date.now()) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return null; // a line that is not JSON is not an event; there is nothing to do with it
  }
  const object = event?.object;
  if (!object || !event.type) return null;
  // A watch can report an error — most often "too old resource version", which
  // means the connection is stale and everything has to be read again.
  if (event.type === 'ERROR') return { type: 'ERROR', error: object.message ?? 'the watch failed' };
  const shape = shapeFor(kind);
  return { type: event.type, row: { kind: object.kind ?? kind, ...shape.row(object, now) } };
}

/**
 * What a forward can be aimed at. kubectl resolves every one of these but a pod
 * to one of the pods it selects, which is also why only those survive the pod
 * being replaced: asked again, they find the new one.
 */
const FORWARD_KINDS = new Set(['pod', 'service', 'deployment', 'statefulset', 'replicaset', 'daemonset']);

/** The arguments for a port-forward. `local` may be 0, which lets the OS choose. */
function forwardArgs({ kind = 'pod', name, local, remote, ...rest }) {
  const localPort = Number(local);
  const remotePort = Number(remote);
  const target = String(kind || 'pod').toLowerCase();
  if (!FORWARD_KINDS.has(target)) throw new Error(`A ${kind} cannot be forwarded to.`);
  if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535) throw new Error('A port to forward to is required.');
  if (!Number.isInteger(localPort) || localPort < 0 || localPort > 65535) throw new Error('A local port is required, or 0 to be given one.');
  return [
    ...scope({ ...rest, forever: true }),
    'port-forward',
    `${target}/${safeArg(name, 'the name')}`,
    `${localPort}:${remotePort}`,
  ];
}

/**
 * What went wrong with a forward, from what kubectl said, in four words.
 *
 * - `taken`: the local port is somebody else's. Trying again cannot help.
 * - `gone`: what it pointed at does not exist. For a pod that is final — its
 *   replacement has another name.
 * - `dropped`: the connection went. The usual end of a forward that worked:
 *   the pod was restarted, the laptop slept, the VPN blinked.
 * - `refused`: one connection through it found nothing listening. The forward
 *   itself is still up; the application is not.
 */
function forwardTrouble(text) {
  const said = String(text || '');
  if (/address already in use|unable to listen on (any of the requested )?ports?/i.test(said)) return 'taken';
  if (/\bnot ?found\b|does not exist|no pods? (?:found|available)|unable to find|pod is not running|no such/i.test(said)) return 'gone';
  if (/connection refused/i.test(said)) return 'refused';
  if (/lost connection|connection reset|broken pipe|EOF|error copying|timed? ?out|unable to connect|dial tcp|TLS handshake|network is unreachable/i.test(said)) return 'dropped';
  return null;
}

/** How long to wait before the next attempt, after `failures` in a row. */
function forwardBackoff(failures) {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1));
}

/**
 * The forwards themselves, kept where they outlive a panel's frame.
 *
 * They used to be a process each and nothing more: the panel held the only
 * record of which were running, and the panel's frame is rebuilt on ordinary
 * layout changes — so after opening a terminal underneath, the ports were still
 * open and the strip that showed them was empty. A forward is now a record here,
 * and the panel asks for its own when it comes back.
 *
 * And a forward that worked is kept working. When the connection drops — the
 * pod was replaced, the laptop slept — it is started again on the **same local
 * port**, so whatever was pointed at it keeps working: the browser tab, the
 * database client, the other service's configuration. A pod by name cannot be
 * followed to its replacement and says so; a service or a workload can, because
 * kubectl picks one of its pods afresh. It gives up after a run of attempts
 * that never came up, and says why.
 */
const FORWARD_ATTEMPTS = 6;

class Forwards {
  #live = new Map();

  constructor({ spawnProcess = spawn, env = environment, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now } = {}) {
    this.spawnProcess = spawnProcess;
    this.env = env;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
  }

  /** Start one. Throws on a request that could never work, before anything runs. */
  async start(id, spec, { onChange = () => {}, onEnd = () => {} } = {}) {
    this.stop(id);
    forwardArgs(spec); // refused here, not in a process that dies a second later
    const record = {
      id,
      context: spec.context ?? '',
      namespace: spec.namespace ?? '',
      kind: String(spec.kind || 'pod').toLowerCase(),
      name: String(spec.name ?? ''),
      remote: Number(spec.remote),
      asked: Number(spec.local) || 0,
      port: null,
      state: 'starting',
      error: null,
      warning: null,
      attempts: 0,
      failures: 0,
      startedAt: new Date(this.now()).toISOString(),
      upAt: null,
    };
    const entry = { record, child: null, timer: null, stopped: false, onChange, onEnd, said: '' };
    this.#live.set(id, entry);
    await this.#run(entry);
    return { ok: true, id, forward: { ...record } };
  }

  async #run(entry) {
    const { record } = entry;
    if (entry.stopped) return;
    record.attempts += 1;
    entry.said = '';
    // Once it has had a port, it asks for that one again: whatever points at it keeps working.
    const local = record.port ?? record.asked;
    const args = forwardArgs({ context: record.context, namespace: record.namespace, kind: record.kind, name: record.name, remote: record.remote, local });
    let child;
    try {
      child = this.spawnProcess('kubectl', args, { env: await this.env(), windowsHide: true });
    } catch (error) {
      return this.#give(entry, cleanError('', error));
    }
    entry.child = child;
    const hear = (chunk, stream) => {
      if (entry.child !== child) return;
      const text = String(chunk);
      const port = forwardedPort(text);
      // kubectl says it twice, for IPv4 and IPv6; the second is not news.
      if (port && record.state === 'up' && record.port === port) return;
      if (port) {
        record.port = port;
        record.state = 'up';
        record.error = null;
        // A fresh connection has not been refused by anything yet: a warning from before it is history.
        record.warning = null;
        record.failures = 0;
        record.upAt = new Date(this.now()).toISOString();
        return entry.onChange({ ...record });
      }
      if (stream !== 'err' || !text.trim()) return;
      entry.said = `${entry.said}${text}`.slice(-2000);
      // One connection finding nothing listening is news, not an ending.
      if (forwardTrouble(text) === 'refused') {
        record.warning = `Nothing answered on ${record.remote} inside — is the application listening on it?`;
        entry.onChange({ ...record });
      }
    };
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => hear(chunk, 'out'));
    child.stderr?.on('data', (chunk) => hear(chunk, 'err'));
    child.on('error', (error) => { entry.said = `${entry.said}${cleanError('', error)}\n`; });
    child.on('close', () => {
      if (entry.child !== child) return;
      entry.child = null;
      if (entry.stopped) return;
      this.#afterExit(entry);
    });
  }

  #afterExit(entry) {
    const { record } = entry;
    const said = entry.said.trim().split('\n').filter(Boolean).pop() ?? '';
    const trouble = forwardTrouble(entry.said);
    const wasUp = record.state === 'up';
    if (trouble === 'taken') {
      return this.#give(entry, `Port ${record.port ?? record.asked} on this machine is already in use. Forward again and let it choose one.`);
    }
    if (trouble === 'gone' && record.kind === 'pod') {
      return this.#give(entry, `${record.name} is gone. A pod that was replaced has a new name — forward the new one, or its deployment or service, which follow it.`);
    }
    record.failures = wasUp ? 1 : record.failures + 1;
    if (record.failures >= FORWARD_ATTEMPTS) {
      return this.#give(entry, `Gave up after ${record.failures} attempts${said ? `: ${said}` : ''}.`);
    }
    record.state = 'reconnecting';
    record.error = said || 'The connection dropped.';
    entry.onChange({ ...record });
    entry.timer = this.setTimer(() => {
      entry.timer = null;
      void this.#run(entry);
    }, forwardBackoff(record.failures));
    entry.timer?.unref?.();
  }

  #give(entry, why) {
    const { record } = entry;
    record.state = 'failed';
    record.error = why;
    this.#live.delete(record.id);
    entry.onChange({ ...record });
    entry.onEnd({ id: record.id, forward: { ...record } });
  }

  stop(id) {
    const entry = this.#live.get(id);
    if (!entry) return false;
    entry.stopped = true;
    this.#live.delete(id);
    if (entry.timer) this.clearTimer(entry.timer);
    try {
      entry.child?.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    return true;
  }

  stopAll() {
    for (const id of [...this.#live.keys()]) this.stop(id);
  }

  /** The records for these ids — the ones a panel owns — as they stand. */
  list(ids) {
    return (ids ?? []).map((id) => this.#live.get(String(id))?.record).filter(Boolean).map((record) => ({ ...record }));
  }

  get(id) {
    const record = this.#live.get(String(id))?.record;
    return record ? { ...record } : null;
  }

  get size() {
    return this.#live.size;
  }
}

/** The port a forward actually got, from the line kubectl prints when it starts. */
function forwardedPort(text) {
  const match = /Forwarding from (?:127\.0\.0\.1|\[::1\]):(\d+)/.exec(String(text || ''));
  return match ? Number(match[1]) : null;
}


/**
 * What a workload has been, revision by revision.
 *
 * `kubectl rollout history` prints a table with a CHANGE-CAUSE column that is
 * almost always `<none>` — it is only filled in when somebody remembered to
 * annotate the apply — so it answers "how many revisions" and nothing else. The
 * objects behind those revisions say much more, and they are ordinary objects:
 * a Deployment's revisions are its ReplicaSets, and a StatefulSet's or
 * DaemonSet's are ControllerRevisions. Both carry the revision number in an
 * annotation and the pod template the revision ran, so each row can say what
 * changed — which images that revision ran — rather than just that it existed.
 *
 * Ownership is checked by uid, not by name: two Deployments in a namespace can
 * own ReplicaSets whose names differ only in a hash suffix, and a history that
 * mixes them in is worse than no history.
 */
async function history({ kind, name, ...rest }) {
  const of = String(kind || '').toLowerCase();
  const owner = await runJson([...scope(rest), 'get', safeArg(kind, 'the resource kind'), safeArg(name, 'the name'), '-o', 'json']);
  if (!owner.ok) return owner;
  const uid = owner.data?.metadata?.uid;
  const current = Number(owner.data?.metadata?.annotations?.['deployment.kubernetes.io/revision'] ?? 0);

  const childKind = of === 'deployment' || of === 'deployments' ? 'replicasets' : 'controllerrevisions';
  const children = await runJson([...scope(rest), 'get', childKind, '-o', 'json']);
  if (!children.ok) return children;

  const rows = (children.data?.items ?? [])
    .filter((item) => (item.metadata?.ownerReferences ?? []).some((ref) => ref.uid === uid))
    .map((item) => {
      const annotations = item.metadata?.annotations ?? {};
      const revision = Number(
        annotations['deployment.kubernetes.io/revision'] ?? item.revision ?? 0,
      );
      const template = item.spec?.template ?? item.data?.spec?.template ?? {};
      const containers = [...(template.spec?.containers ?? []), ...(template.spec?.initContainers ?? [])];
      return {
        revision,
        name: item.metadata?.name ?? '',
        age: age(item.metadata?.creationTimestamp, Date.now()),
        createdAt: item.metadata?.creationTimestamp ?? null,
        images: containers.map((container) => container.image).filter(Boolean),
        replicas: item.spec?.replicas ?? null,
        cause: annotations['kubernetes.io/change-cause'] ?? '',
        // What it would run, to be held against what runs now before anybody goes back to it.
        spec: JSON.stringify(template.spec ?? {}, null, 2),
      };
    })
    .sort((a, b) => b.revision - a.revision);

  /*
   * A ControllerRevision has no revision annotation to compare against, so the
   * newest one is the current one. A Deployment says which explicitly.
   */
  const now = current || (rows[0]?.revision ?? 0);
  return { ok: true, current: now, rows: rows.map((row) => ({ ...row, current: row.revision === now })) };
}

/** Put a workload back to a revision it used to be. */
async function rollback({ kind, name, revision, ...rest }) {
  const args = [...scope(rest), 'rollout', 'undo', safeArg(kind, 'the resource kind'), safeArg(name, 'the name')];
  if (revision != null && revision !== '') {
    const to = Number(revision);
    if (!Number.isInteger(to) || to < 1) return { ok: false, error: 'A revision is a whole number.' };
    args.push(`--to-revision=${to}`);
  }
  const result = await run(args);
  return result.ok ? { ok: true, text: result.stdout.trim() } : result;
}

/**
 * Hold a rollout, or let it carry on.
 *
 * Worth having as a button rather than as advice: a Deployment that is halfway
 * through replacing its pods with a bad image is stopped by this and by nothing
 * else, and the alternative — scaling to zero — takes down the half that still
 * works.
 */
async function pause({ name, on = true, ...rest }) {
  const result = await run([
    ...scope(rest),
    'rollout',
    on ? 'pause' : 'resume',
    'deployment',
    safeArg(name, 'the name'),
  ]);
  return result.ok ? { ok: true, text: result.stdout.trim() } : result;
}

/** Stop a CronJob firing, or a Job running, without deleting it. */
async function suspend({ kind, name, on = true, ...rest }) {
  const result = await run([
    ...scope(rest),
    'patch',
    safeArg(kind, 'the resource kind'),
    safeArg(name, 'the name'),
    '--type=merge',
    '-p',
    JSON.stringify({ spec: { suspend: on !== false } }),
  ]);
  return result.ok ? { ok: true, text: result.stdout.trim() } : result;
}

/**
 * Run a CronJob now, without waiting for its schedule.
 *
 * The job it creates is named after the cron job and the minute it was asked
 * for, which is both unique enough and readable afterwards — an operator
 * looking at a list of jobs a week later can tell which one somebody started by
 * hand. A Kubernetes name is 63 characters, so the stem is trimmed to leave
 * room for the suffix rather than letting the API server refuse it.
 */
async function trigger({ name, ...rest }) {
  const from = safeArg(name, 'the name');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(2, 13).toLowerCase();
  const created = `${from.slice(0, 44)}-${stamp}`;
  const result = await run([...scope(rest), 'create', 'job', created, `--from=cronjob/${from}`]);
  return result.ok ? { ok: true, text: result.stdout.trim(), name: created } : result;
}

module.exports = {
  // reading
  contexts,
  reachable,
  resources,
  list,
  manifest,
  object,
  describe,
  logs,
  events,
  top,
  summary,
  topology,
  can,
  graphFrom,
  plan,
  planFrom,
  nodeGroupKindOf,
  brief,
  promQuery,
  promNow,
  prometheus,
  // changing
  remove,
  scale,
  restart,
  apply,
  configure,
  cordon,
  cordonMany,
  history,
  rollback,
  pause,
  suspend,
  trigger,
  removeContext,
  useContext,
  // long-running
  Streams,
  followArgs,
  drainArgs,
  watchArgs,
  wholeLines,
  watchRow,
  forwardArgs,
  forwardedPort,
  forwardTrouble,
  forwardBackoff,
  portsOf,
  FORWARD_KINDS,
  Forwards,
  // pure, and tested as such
  age,
  podStatus,
  health,
  table,
  shapeFor,
  apiResources,
  kindOf,
  isCore,
  contextsFrom,
  whatToRemove,
  selectorOf,
  metrics,
  overview,
  quantity,
  millicores,
  nodeUsage,
  capacityFrom,
  busiestPods,
  workloadHealth,
  nodePressure,
  volumeTotals,
  byNamespace,
  podRequests,
  holdsRoom,
  warningsByReason,
  seriesFrom,
  findPrometheus,
  safeArg,
  isDnsName,
  scope,
  everywhere,
  cleanError,
  shortenApiError,
  forgetEnvironment,
  useEnvironment,
  offload,
  OFFLOADED,
  kubeWorkerPath,
  forgetAnswers,
  memo,
};
