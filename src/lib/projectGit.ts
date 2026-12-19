import { create } from 'zustand';
import { useStore } from '../state/store';
import { tellFolder } from './folderNotice';

/*
 * Git across a whole project, as IntelliJ does it: a build pom that lists its
 * modules beside it — each a checkout of its own — is one project, and its
 * branch widget shows every repository with its branch, the branches they all
 * have, and Update, Fetch and Push for all of them at once.
 */

export interface ProjectRepo {
  root: string;
  name: string;
}

interface ProjectGit {
  /** By project root: the repositories its build names, each once, by name. */
  repos: Record<string, ProjectRepo[]>;
  /** What is running across the project, said in the widget. */
  busy: Record<string, string | null>;
}

export const useProjectGit = create<ProjectGit>(() => ({ repos: {}, busy: {} }));

const loading = new Set<string>();

/** Find the project's repositories, once, and read each one's state. */
export async function loadProjectRepos(root: string, force = false) {
  if (!root || loading.has(root) || (!force && useProjectGit.getState().repos[root])) return;
  loading.add(root);
  try {
    const answer = (await window.api.git.call('projectRepos', root, {})) as { ok: boolean; repos?: ProjectRepo[] };
    const repos = answer.ok ? (answer.repos ?? []) : [];
    useProjectGit.setState((s) => ({ repos: { ...s.repos, [root]: repos } }));
    await eachLimited(repos, 4, (repo) => useStore.getState().refreshRepo(repo.root, 'all'));
  } finally {
    loading.delete(root);
  }
}

async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<unknown>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item).catch(() => null);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** A colour per repository, the same every time: IntelliJ's squares beside each name. */
const SWATCHES = ['#b55d6b', '#4f9a5c', '#5a5fc7', '#a8743d', '#9a4fa0', '#a3884a', '#7a5ac0', '#3e8f8a', '#c0703a', '#5d82c4', '#8a9a3e', '#c45d9a'];
export function repoColour(name: string) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return SWATCHES[h % SWATCHES.length];
}

/** The branches every repository has: local by name, remote by `origin/name`. */
export function commonBranches(roots: string[]) {
  const repos = roots.map((root) => useStore.getState().repos[root]).filter(Boolean);
  if (!repos.length || repos.length < roots.length) return { local: [] as string[], remote: [] as string[] };
  const meet = (lists: string[][]) => lists.reduce((acc, list) => acc.filter((name) => list.includes(name)));
  return {
    local: meet(repos.map((repo) => repo.local.map((branch) => branch.name))).sort(),
    remote: meet(repos.map((repo) => repo.remote.map((branch) => branch.name))).sort(),
  };
}

type Verb = 'pull' | 'fetch' | 'push' | 'checkout' | 'merge' | 'rebase' | 'createBranch';

/**
 * One verb in every repository, four at a time, and one sentence for the lot
 * at the foot of the folder: "184 files updated in 21 commits", or which
 * repositories it failed in.
 */
export async function runInAll(panelId: string, root: string, verb: Verb, label: string, arg?: string) {
  const repos = useProjectGit.getState().repos[root] ?? [];
  if (!repos.length) return;
  useProjectGit.setState((s) => ({ busy: { ...s.busy, [root]: label } }));
  const failed: string[] = [];
  let files = 0;
  let commits = 0;
  let pushed = 0;
  try {
    await eachLimited(repos, 4, async (repo) => {
      const state = useStore.getState().repos[repo.root];
      const plan = argsFor(verb, state, arg);
      if (!plan) return;
      const result = (await useStore.getState().gitDo(repo.root, plan.name, plan.args, `${label} ${repo.name}`)) as {
        ok: boolean;
        changed?: { total: number; commits: number };
      };
      if (!result.ok) failed.push(repo.name);
      else if (result.changed) {
        files += result.changed.total;
        commits += result.changed.commits;
      } else if (verb === 'push') pushed += 1;
    });
  } finally {
    useProjectGit.setState((s) => ({ busy: { ...s.busy, [root]: null } }));
  }
  const tail = failed.length ? ` — failed in ${failed.join(', ')}; its Git panel says why` : '';
  const head =
    verb === 'pull'
      ? files || commits
        ? `${files} file${files === 1 ? '' : 's'} updated in ${commits} commit${commits === 1 ? '' : 's'}`
        : 'All files are up-to-date'
      : verb === 'push'
        ? pushed ? `Pushed ${pushed} repositor${pushed === 1 ? 'y' : 'ies'}` : 'Nothing to push'
        : verb === 'fetch'
          ? `Fetched ${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'}`
          : `${label} in ${repos.length - failed.length} of ${repos.length} repositories`;
  tellFolder(panelId, head + tail, !failed.length);
}

/** What one repository is asked for the verb: nothing when it has nothing to do. */
function argsFor(verb: Verb, state: ReturnType<typeof useStore.getState>['repos'][string] | undefined, arg?: string): { name: string; args: unknown } | null {
  switch (verb) {
    case 'pull':
      return state?.upstream ? { name: 'pull', args: {} } : null;
    case 'fetch':
      return { name: 'fetch', args: {} };
    case 'push':
      if (!state?.branch || state.detached) return null;
      if (state.upstream && !state.ahead) return null;
      return { name: 'push', args: state.upstream ? {} : { setUpstream: state.branch } };
    case 'checkout': {
      if (!arg) return null;
      // A remote branch: the local one when it is there already, a tracking one made otherwise.
      const local = arg.includes('/') && state?.remote.some((branch) => branch.name === arg) ? arg.replace(/^[^/]+\//, '') : arg;
      if (state?.current === local) return null;
      if (local !== arg && !state?.local.some((branch) => branch.name === local)) return { name: 'trackRemote', args: { remote: arg, local } };
      return { name: 'checkout', args: { ref: local } };
    }
    case 'merge':
    case 'rebase':
      return arg && state?.current !== arg ? { name: verb, args: { ref: arg } } : null;
    case 'createBranch':
      return arg ? { name: 'createBranch', args: { name: arg } } : null;
  }
}

/*
 * The incoming arrows need to know what is upstream, and only a fetch says
 * so. Every project open in a Files panel is fetched quietly — never asking
 * for a password, two repositories at a time — when it opens, every few
 * minutes after (Settings → Project tree), and when the window comes back
 * after a while away. Then each repository's status is read again.
 */
const watching = new Map<string, number>();
const lastFetched = new Map<string, number>();
const fetching = new Set<string>();
let ticker: number | null = null;
let focusHooked = false;

function everyMs() {
  const minutes = useStore.getState().settings.gitAutoFetchMinutes ?? 5;
  return minutes > 0 ? minutes * 60_000 : 0;
}

/** Fetch the project's repositories now, unless that was done a moment ago or something else is running there. */
export async function fetchIncoming(root: string, force = false) {
  const every = everyMs();
  if (!force && !every) return;
  if (fetching.has(root) || useProjectGit.getState().busy[root]) return;
  if (!force && Date.now() - (lastFetched.get(root) ?? 0) < Math.min(every, 120_000)) return;
  fetching.add(root);
  lastFetched.set(root, Date.now());
  try {
    await loadProjectRepos(root);
    const repos = useProjectGit.getState().repos[root] ?? [];
    await eachLimited(repos, 2, async (repo) => {
      const state = useStore.getState().repos[repo.root];
      // No upstream, nothing to compare with; a repository mid-operation is left alone.
      if (state && (!state.upstream || state.busy)) return;
      const answer = (await window.api.git.call('fetchQuietly', repo.root, {})) as { ok: boolean };
      if (answer.ok) await useStore.getState().refreshRepo(repo.root, 'status');
    });
  } finally {
    fetching.delete(root);
  }
}

function tick() {
  const every = everyMs();
  if (!every) return;
  for (const root of watching.keys()) if (Date.now() - (lastFetched.get(root) ?? 0) >= every) void fetchIncoming(root);
}

/** Keep a project's incoming commits current while something shows them; the function returned stops it. */
export function watchIncoming(root: string): () => void {
  watching.set(root, (watching.get(root) ?? 0) + 1);
  if (ticker === null) ticker = window.setInterval(tick, 30_000);
  if (!focusHooked) {
    focusHooked = true;
    window.addEventListener('focus', () => {
      for (const root of watching.keys()) void fetchIncoming(root);
    });
  }
  // A moment after opening, so the first reading of the project comes first.
  const first = window.setTimeout(() => void fetchIncoming(root), 4000);
  return () => {
    window.clearTimeout(first);
    const left = (watching.get(root) ?? 1) - 1;
    if (left > 0) watching.set(root, left);
    else watching.delete(root);
    if (!watching.size && ticker !== null) {
      window.clearInterval(ticker);
      ticker = null;
    }
  };
}
