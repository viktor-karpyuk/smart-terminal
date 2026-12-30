'use strict';

const fs = require('node:fs');
const path = require('node:path');
const rules = require('./review-rules');
const prompts = require('./review-prompts');
const { describeEvent } = require('./review-engine');
const { busSection, TOOL_NAMES } = require('./review-bus');

/** How long a repository's own check may take before it is called a timeout rather than an answer. */
const CHECK_TIMEOUT = 15 * 60 * 1000;

/**
 * What automatic mode may do to one pull request by itself: how many fixes it
 * starts after one review, and how many dollars its fixes may cost there in
 * all (0: no cap). Both are settings; these are what nobody set means.
 */
const AUTO_FIX_MAX_PER_REVIEW = 10;
const AUTO_FIX_BUDGET_USD = 5;
/** How many automatic attempts one finding gets, whatever happened to them. */
const AUTO_FIX_PER_FINDING = 2;
/** How soon a look at a PR's branch that could not reach the forge's head is tried again. */
const WATCH_RETRY_MS = 15 * 60 * 1000;

// Which remote of the clone is the PR's forge: one helper for the fix flow, the reviews and the rest (see review-git pickRemote).
const { pickRemote, forgeRemoteOf, liveForgeRemote, refuseToDelete, removeScratch } = require('./review-git');

/** Paths a test run or a build writes and nobody means to commit. */
const STRAY_DIRS = new Set(['coverage', '.nyc_output', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.gradle', 'test-results', 'playwright-report', 'htmlcov', '.next', '.turbo', '.cache', '.parcel-cache']);
/** Build folders by names code also uses (`src/main/java/…/build/`): only at the top, or one folder down in a monorepo. */
const BUILD_DIRS = new Set(['target', 'dist', 'build', 'out']);
const STRAY_NAMES = /(^\.DS_Store$|^Thumbs\.db$|\.(orig|rej|bak|swp|log|pyc|class)$|~$)/;
/** A lockfile and the manifest it follows: changed without it, the lockfile is an install's churn. */
const LOCKFILES = {
  'package-lock.json': 'package.json', 'npm-shrinkwrap.json': 'package.json', 'yarn.lock': 'package.json', 'pnpm-lock.yaml': 'package.json', 'bun.lockb': 'package.json',
  'Gemfile.lock': 'Gemfile', 'poetry.lock': 'pyproject.toml', 'uv.lock': 'pyproject.toml', 'Pipfile.lock': 'Pipfile', 'Cargo.lock': 'Cargo.toml', 'composer.lock': 'composer.json', 'go.sum': 'go.mod',
};

/**
 * Of what a fix run left changed, what does not go into its commit.
 *
 * A fix is told to run the check before it says done, and a test run or a
 * build writes: coverage, reports, a lockfile an install rewrote, `.orig`
 * files a merge tool left, a build output nobody commits. `add -A` took all of
 * it into the fix — a commit the author has to clean up, on their pull
 * request. But a file the model forgot to name is far likelier a part of the
 * fix than junk, and a change dropped from a fix is a fix that fails its
 * check, or one the author never sees: when in doubt, kept. Kept always:
 * - what the model named among the files it changed (a path, a folder, a bare
 *   file name), and what the finding itself names (`asked`: its text);
 * - test snapshots: a test runner rewrites a stored one only when told to
 *   (`-u`), and a new one belongs to the test the fix wrote — returned in
 *   `doubts` instead, for the log to point at;
 * - a lockfile when a manifest it follows changed in its folder or below (a
 *   workspace's package.json moves the root lockfile);
 * - a tracked file the .gitignore matches, unless it also sits in a build or
 *   test output folder or reads as one (`.map`, `.min.js`, a log): a
 *   force-added `.env.example` is a real file;
 * - a new file in a `build`/`dist`/`out`/`target` folder the repository
 *   already keeps files in (`trackedDirs`: `scripts/build/` is source).
 * Set aside: the rest of those kinds. Returns `[{ path, why }]`, with
 * `.doubts` (`[{ path, why }]`) for what was kept on the benefit of the doubt.
 */
function strayFiles(changed, said = [], { ignored = [], dir = '', asked = '', trackedDirs = [] } = {}) {
  const root = String(dir ?? '').replace(/\/+$/, '');
  const clean = (one) => {
    let text = String(one ?? '').trim().replace(/\\/g, '/');
    if (root && text.startsWith(`${root}/`)) text = text.slice(root.length + 1);
    return text.replace(/^\.\//, '').replace(/\/+$/, '');
  };
  const named = (said ?? []).map(clean).filter(Boolean);
  const text = String(asked ?? '').toLowerCase();
  const isNamed = (file) => named.some((one) => file === one || file.startsWith(`${one}/`) || (!one.includes('/') && file.endsWith(`/${one}`)));
  // The finding says the file (a whole path, or a file name specific enough to be one: "package-lock.json", "app.test.js.snap").
  const isAsked = (file, base) => Boolean(text) && (text.includes(file.toLowerCase()) || (base.includes('.') && base.length >= 6 && text.includes(base.toLowerCase())));
  const paths = [...new Set((changed ?? []).map((one) => one.path))];
  const ignoredSet = new Set((ignored ?? []).map(clean));
  const keptDirs = new Set((trackedDirs ?? []).map(clean));
  const inOutputDir = (parts) => parts.slice(0, -1).some((part, index) => STRAY_DIRS.has(part) || (BUILD_DIRS.has(part) && index <= 1 && parts[0] !== 'src' && !keptDirs.has(parts.slice(0, index + 1).join('/'))));
  const out = [];
  const doubts = [];
  for (const file of changed ?? []) {
    const at = file.path;
    const parts = at.split('/');
    const base = parts[parts.length - 1];
    const folder = parts.slice(0, -1).join('/');
    if (file.deleted || isNamed(at) || isAsked(at, base)) continue;
    let why = null;
    if (parts.includes('__snapshots__') || /\.snap$/.test(base)) {
      doubts.push({ path: at, why: file.tracked ? 'a stored test snapshot rewritten (only `-u` does that)' : 'a new test snapshot' });
    } else if (LOCKFILES[base]) {
      const manifest = LOCKFILES[base];
      const follows = paths.some((one) => (folder ? one.startsWith(`${folder}/`) : true) && one.split('/').pop() === manifest);
      if (!follows) why = `a lockfile an install rewrote (no ${manifest} changed beside or under it)`;
    } else if (file.tracked && ignoredSet.has(at)) {
      if (inOutputDir(parts) || STRAY_NAMES.test(base) || /\.(map|min\.js|min\.css)$/.test(base)) why = 'tracked, but the repository ignores it (a build output)';
      else doubts.push({ path: at, why: 'tracked although the .gitignore matches it' });
    } else if (!file.tracked && (STRAY_NAMES.test(base) || inOutputDir(parts))) {
      why = 'written by a test run or a build';
    }
    if (why) out.push({ path: at, why });
  }
  // Beside the list, not in it: callers that only want what goes keep reading an array.
  Object.defineProperty(out, 'doubts', { value: doubts, enumerable: false });
  return out;
}

/**
 * strayFiles over a workshop as git sees it: what changed, which tracked files
 * the .gitignore matches, which output-named folders the repository keeps files
 * in. `asked` is the finding's text.
 */
async function strayFilesIn(git, dir, said, asked = '') {
  const changed = await git.changedFiles(dir);
  const ignored = changed.some((one) => one.tracked) ? await git.trackedIgnored(dir) : [];
  // Output-named folders (top, or one down) holding a new file: does HEAD keep files there? One ls-tree for all of them.
  const folders = new Set();
  for (const one of changed) {
    if (one.tracked) continue;
    const parts = one.path.split('/');
    parts.slice(0, Math.min(2, parts.length - 1)).forEach((part, index) => { if (BUILD_DIRS.has(part)) folders.add(parts.slice(0, index + 1).join('/')); });
  }
  let trackedDirs = [];
  if (folders.size && typeof git.run === 'function') {
    const res = await git.run(dir, ['ls-tree', '-d', '--name-only', 'HEAD', '--', ...[...folders].map((one) => `:(literal)${one}`)]);
    trackedDirs = res?.ok ? String(res.stdout).split('\n').map((one) => one.trim()).filter(Boolean) : [...folders];
  }
  return strayFiles(changed, Array.isArray(said) ? said : [], { ignored, dir, asked, trackedDirs });
}

/**
 * The files a run left that are not its change (see strayFiles), moved to the
 * git stash of `dir` (`place`: "the workshop", "the copy") so they stay
 * readable, and what was kept on the benefit of the doubt said. Resolves with
 * what was set aside; when git cannot do it, nothing is, and the commit takes
 * the tree as before. Shared by a fix and a fix in another repository.
 */
async function setStraysAside(git, dir, { said, asked = '', label, place = 'the workshop', log = () => {} }) {
  const stray = await strayFilesIn(git, dir, said, asked);
  const listed = (list) => `${list.slice(0, 8).map((one) => `${one.path} (${one.why})`).join(', ')}${list.length > 8 ? ` and ${list.length - 8} more` : ''}`;
  // Kept on the benefit of the doubt, but said: the person reading the commit knows what to look at.
  if (stray.doubts?.length) log(`Kept in the commit though it did not name ${stray.doubts.length === 1 ? 'it' : 'them'}: ${listed(stray.doubts)}. Check ${stray.doubts.length === 1 ? 'it is' : 'they are'} meant.`);
  if (!stray.length) return [];
  try {
    await git.setAsidePaths(dir, stray.map((one) => one.path), label);
  } catch (error) {
    log(`Could not keep ${stray.length} file(s) its test run or build wrote out of the commit: ${String(error?.message ?? error).slice(0, 200)}`);
    return [];
  }
  // FixEngine.lastAttempt reads this line back (up to ". If one belongs"): a retry is told what was left out.
  log(`Not committed, set aside in ${place}'s git stash (\`git stash list\`): ${listed(stray)}. If one belongs to the fix, \`git stash pop\` in ${place} brings it back.`);
  return stray;
}

/** The workshop's record of the PR's branch as the forge has it (catchUp, watchPr, a push, fixesOnTarget). */
function headRef(branch) {
  return `refs/remotes/pr-head/${branch}`;
}

/** Which fixes, at which commits, handed back or not: what a look at the branch answered for. */
function watchSig(fixes) {
  return fixes.map((fix) => `${fix.id}:${fix.sha}:${fix.returnedAt ? 1 : 0}`).join(',');
}

/**
 * Where one PR's fixes stand, as the loose ends the board's "Fixes" list
 * names: most urgent first, each with the one step that moves it (`step`:
 * refix-lost, replay, workshop, commits; `label` the words on it).
 * Pure: `fixes` newest first as the store gives them, `watch` what watchPr
 * last saw (or null), `findingOpen(id)` whether a finding is still open.
 * Empty when nothing is left to do — every fix merged with its PR, taken
 * out, settled, or pushed to a PR still open (that is the PR's business now,
 * not a loose end; a force-push taking it off is what is said, as lost).
 */
function fixStanding({ pr, fixes, watch = null, findingOpen = () => true, running = false }) {
  const open = !pr?.state || pr.state === 'OPEN';
  const branch = pr.sourceBranch;
  // Counted words: "1 fix is" / "2 fixes are", and the pronoun and finding(s) that go with them.
  const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const them = (list) => (list.length === 1 ? 'it' : 'them');
  const reopened = (list) => `the finding${list.length === 1 ? ' is' : 's are'} open again`;
  // One fix and a free workshop: its own button. Several, or a fix running: the workshop, to choose there.
  const step = (list, label, many) => (list.length === 1 && !running ? { step: 'refix-lost', label, fixId: list[0].id } : { step: 'workshop', label: many });
  const items = [];
  const add = (list, item) => { if (list.length) items.push({ loud: false, fixId: null, count: list.length, ...item }); };
  // A finding written again since is that attempt's business, not this one's.
  const laterFor = (fix) => fixes.some((one) => one.findingId === fix.findingId && one.createdAt > fix.createdAt && ['RUNNING', 'COMMITTED'].includes(one.state) && !one.droppedAt);
  const waiting = fixes.filter((fix) => fix.state === 'COMMITTED' && !fix.returnedAt && !fix.droppedAt);
  // The newest attempt per finding (fixes come newest first): what the finding's state is about.
  const latest = [...new Map(fixes.slice().reverse().map((fix) => [fix.findingId, fix])).values()];

  const lost = open ? fixes.filter((fix) => fix.state === 'LOST' && findingOpen(fix.findingId) && !laterFor(fix)) : [];
  add(lost, {
    kind: 'lost', order: 0, loud: true, title: 'Taken off by a force-push',
    message: `${n(lost.length, 'pushed fix is', 'pushed fixes are')} no longer on ${branch}: the author rewrote it without ${them(lost)}, and ${reopened(lost)}.`,
    ...step(lost, 'Fix again', 'Fix them again…'),
  });
  if (!open) {
    const state = String(pr.state).toLowerCase();
    add(waiting, {
      kind: 'closed', order: 1, loud: true, title: `PR ${state}, fixes left`,
      message: `${n(waiting.length, 'fix is', 'fixes are')} still in the workshop of a pull request that is ${state}: its branch takes them nowhere.`,
      step: 'workshop', label: 'Put them on a new branch…',
    });
    return items;
  }
  add(watch?.moved ? waiting : [], {
    kind: 'replay', order: 2, loud: watch?.rewritten > 0, title: watch?.rewritten ? 'Rewritten under the fixes' : 'Moved under the fixes',
    message: `${watch?.rewritten ? `The author force-pushed ${branch}` : `${branch} moved`} after ${n(waiting.length, 'fix was', 'fixes were')} written: they stand on code the pull request no longer has${watch?.rewritten ? '' : ' as it is'}, and are put on the new code before they go.`,
    ...(running ? { step: 'workshop', label: 'Open the workshop…' } : { step: 'replay', label: 'Put them on the new code' }),
  });
  // Taken out because it no longer applied on the new code (a replay, a hand-back, the catch-up before a fix): not written again until someone says so.
  const stuck = latest.filter((fix) => fix.state === 'DROPPED' && fix.stuckAt && findingOpen(fix.findingId));
  add(stuck, {
    kind: 'stuck', order: 2, title: 'No longer applies',
    message: `${n(stuck.length, 'fix', 'fixes')} did not fit ${branch} after it moved and ${stuck.length === 1 ? 'was' : 'were'} taken out; ${reopened(stuck)}. Writing ${them(stuck)} again on the new code is a new run.`,
    ...step(stuck, 'Write it again', 'Write them again…'),
  });
  const failed = waiting.filter((fix) => ['FAILED', 'TIMEOUT'].includes(fix.check?.state));
  add(failed, {
    kind: 'check', order: 3, loud: true, title: 'Check failed',
    message: `The repository's check failed on ${n(failed.length, 'fix', 'fixes')} waiting to be handed back.`,
    step: 'workshop', label: 'Fix again for the check…',
  });
  // A run cut off (the app closed under it) or failed — a cancel was meant — on a finding still open and not written again since; or a check cut off.
  const broken = latest.filter((fix) => fix.state === 'FAILED' && !/^Cancelled/.test(String(fix.error ?? '')) && findingOpen(fix.findingId));
  const cut = waiting.filter((fix) => fix.check?.state === 'INTERRUPTED');
  const closedUnder = broken.filter((fix) => /closed while this fix was running/.test(String(fix.error ?? ''))).length;
  add([...broken, ...cut], {
    kind: 'interrupted', order: 4, title: closedUnder || cut.length ? 'Interrupted' : 'Fix did not finish',
    message: [
      broken.length ? `${n(broken.length, 'fix', 'fixes')} did not finish${closedUnder ? ` (${closedUnder} cut off when Smart Terminal closed)` : ''}; the finding${broken.length === 1 ? ' is' : 's are'} still open.` : '',
      cut.length ? `The check of ${n(cut.length, 'fix', 'fixes')} was cut off and never answered.` : '',
    ].filter(Boolean).join(' '),
    step: 'workshop', label: broken.length ? 'Fix again…' : 'Run the check…',
  });
  add(waiting, {
    kind: 'waiting', order: 5, title: 'Waiting to be handed back',
    message: `${n(waiting.length, 'fix is', 'fixes are')} in the workshop and not on the pull request yet.`,
    step: 'workshop', label: 'Hand back…',
  });
  // Handed back fixes are not guessed at without a look at the branch.
  const unpushed = fixes.filter((fix) => fix.state === 'COMMITTED' && fix.returnedAt && !fix.droppedAt && watch?.unpushed?.includes(fix.id));
  add(unpushed, {
    kind: 'unpushed', order: 6, title: 'In your clone, not pushed',
    message: `${n(unpushed.length, 'fix was', 'fixes were')} handed back to your clone, and ${branch} on the forge has not got ${them(unpushed)}.`,
    step: 'commits', label: 'Push from your clone…',
  });
  return items;
}

/**
 * Code Reviewer: fixing a finding, in a workshop, never in anybody's clone.
 *
 * The same model with the opposite brief: the review looks and touches nothing;
 * this touches one thing.
 *
 * The flow of one fix (fix → fixNow): the workshop is prepared on the PR's
 * branch, anything a run the app knows of left in it is set aside (leftovers),
 * the fixes still waiting are put on the PR's newest tip (catchUp), Claude
 * runs, what it changed is committed — without what its test run or build
 * wrote (setStraysAside) — the repository's check runs on the commit, the
 * finding is closed and its thread answered. From there a fix waits in the
 * workshop until someone hands it back (giveBack: into the clone, and with
 * `push` on to the PR's branch on the forge, or `toBranch` onto a new branch
 * when the PR was merged or declined meanwhile), takes it out (dropFix,
 * refixAfterCheck), or discards the workshop with it (discard).
 *
 * The invariants it keeps:
 *
 * - **It writes only in the workshop** — `<data>/code-review/fixes/<repo>-pr<n>`,
 *   a `git clone --local` of the person's clone — and `git push` is denied to it.
 *   The commit reaches the person's clone only when someone hands it back, and
 *   the forge only when someone asks for the push — to the PR's live forge
 *   (remoteOf), never to an archived remote or the forge a repository left.
 * - **One thing moves a workshop at a time.** Fixes of one PR run in turn in
 *   its queue (serial); a hand-back, a replay, a take-out or a set-aside is
 *   refused while a fix runs and waits in the same queue (exclusive). Different
 *   PRs run side by side.
 * - **The tool commits, not the model**, and only when `git status` shows a
 *   change: the working tree is the truth about whether anything was fixed. A
 *   run that said it did not fix, failed or was cancelled commits nothing; what
 *   it left is set aside in the workshop's git stash, never deleted — and a
 *   change no run made (typed in the workshop) refuses the next fix until
 *   the person sets it aside, commits it or discards the workshop.
 * - **A written fix closes its finding and says so in its thread** — closed,
 *   or automatic mode would write the same change twice; said, because whoever
 *   received the comment has no other way of knowing. The first answer says the
 *   commit is not on the branch yet; when a look at the branch later finds it
 *   there, the thread is told once more, once (sayLanded); when a force-push
 *   takes a pushed fix off, the thread is told it is not fixed after all
 *   (correctLost). A failed answer is kept on the fix to retry (retryReply);
 *   the commit is never touched for it.
 * - **Someone else's comment is fixed the same way but not passed off as ours**:
 *   adopted as a finding with `asked_by`, its reply landing in *their* thread.
 * - **What a commit settled is open again when the commit goes** — taken out,
 *   no longer applying (stuck), taken off by a force-push (LOST), discarded
 *   with its workshop: its finding and the ones it also settled (reopenFor).
 *   A commit put back under a new id carries its rows and notes along (rehome).
 * - **The branch is watched without a run** (watch → watchPr, on every read of
 *   the list): a push under fixes still waiting flags them as moved, a
 *   force-push that took pushed fixes off marks them LOST, handed-back fixes
 *   not yet on the PR are named — for the board's "Fixes" list (fixStanding).
 *   Nothing of the workshop's branch is moved by a look.
 * - **A Claude run is spent only when asked for**: by a person, on a finding
 *   (Fix, Fix all, Fix again for the check, Write it again — refixLost), or
 *   by automatic mode after a review, within its limits (autoFix, and
 *   resumeAutomatic after a restart, counted in the same limits). Never as a
 *   side effect of moving the workshop — a hand-back, "Put them on the new
 *   code" (replay), the catch-up before another fix, a look at the branch
 *   (watch). A fix that no longer applies there is taken out, its finding
 *   opened again and named (`stuck`, with "Write it again" on its row and on
 *   the board).
 */

class FixEngine {
  constructor({ store, forge, git, claude, engine, root, legacyRoots = [], notify = () => {}, emit = () => {}, bus = null, busServer = () => null }) {
    this.store = store;
    this.forge = forge;
    this.git = git;
    this.claude = claude;
    this.engine = engine;
    this.root = root;
    /** AI Code Reviewer's workshop folder(s): where an imported fix's workspace may be, and be deleted. */
    this.legacyRoots = legacyRoots.filter(Boolean);
    this.notify = notify;
    this.emit = emit;
    this.bus = bus;
    this.busServer = busServer;
    /** One queue per PR: fixes of one PR share a workshop and run in turn; different PRs run side by side. */
    this.queues = new Map();
    /**
     * What else is moving a PR's workshop right now — handing back, taking a
     * fix out, setting changes aside — by PR. These are not runs (no activity,
     * no Cancel), but they rewrite the same branch a fix writes on.
     */
    this.holding = new Map();
    /**
     * What the last look at each PR's branch found under its workshop, per
     * `repoId#prId`: `{head, sig, at, tip, moved, rewritten, onPr, unpushed}`
     * (null: looked, nothing to say). Asked when the list is read (watch), so
     * a push or force-push under fixes is said on the board at once, not at
     * the next fix. Kept in the prefs too (recall), so a restart neither
     * forgets it nor asks git again.
     */
    this.watched = new Map();
    /** Looks that could not reach the forge's head, per PR: `{head, sig, at}`, so they are not asked on every read. */
    this.missed = new Map();
    /** The look at each repository's PRs under way, by repository: one at a time. */
    this.watching = new Map();
    /** Automatic fixing the app closed under, read at start (store.orphanedAutomatic) for resumeAutomatic. */
    this.interrupted = [];
  }

  /**
   * The workshop of a PR. A fix imported from AI Code Reviewer still lives in
   * that app's workshop, and its commit is only there: while such a workshop
   * exists it is the one used, or handing those fixes back would find nothing.
   */
  dirFor(repo, prId) {
    const inherited = this.store.fixesForPr(repo.id, prId).find((fix) => fix.workspace && !fix.workspace.startsWith(this.root + path.sep) && fs.existsSync(fix.workspace) && !this.notAWorkshop(fix.workspace));
    return inherited ? inherited.workspace : path.join(this.root, `${rules.workshopName(repo)}-pr${prId}`);
  }

  /**
   * Why `dir` is not a workshop this engine may work in and delete, or null.
   * An imported workspace is taken from the older app's database as it was: one
   * that is not inside its workshop folder — or is (or holds) a repository's
   * own checkout — would have fixes reset and discards delete the person's
   * clone. Such a one is not used (dirFor) and never deleted (discard).
   */
  notAWorkshop(dir) {
    return refuseToDelete(dir, { roots: [this.root, ...this.legacyRoots], repos: this.store.repos() });
  }

  /** The repository and the workshop of a PR, which must exist: what every operation on a workshop starts from. */
  workshopOf(repoId, prId) {
    const repo = this.engine.requireRepo(repoId);
    const dir = this.dirFor(repo, prId);
    if (!this.git.isRepo(dir)) throw new Error(`There is no workshop for PR #${prId}.`);
    return { repo, dir };
  }

  /** Fixes taken out because they no longer applied, as a hand-back or a replay names them. */
  stuckSaid(stuck) {
    return (stuck ?? []).map((fix) => ({ id: fix.id, findingId: fix.findingId, sha: fix.sha, title: String(this.store.finding(fix.findingId)?.title ?? '').slice(0, 120), summary: String(fix.summary ?? '').split('\n')[0].slice(0, 160) }));
  }

  /** A run's log: kept in `lines` for its row, and shown live under its activity. */
  logger(key, lines) {
    return (text) => {
      if (text == null || text === '') return;
      lines.push(String(text));
      this.engine.activity.line(key, text);
    };
  }

  isFixing(findingId) {
    return this.engine.activity.has(`fix:${findingId}`);
  }

  running() {
    return this.engine.activity.list().filter((run) => run.kind === 'fix');
  }

  /**
   * Why the workshop of a PR cannot be moved right now, or null: a fix (or a
   * check) running or waiting in it, or another of these operations.
   */
  busyWith(repoId, prId) {
    if (this.running().some((run) => run.repoId === repoId && String(run.prId) === String(prId))) {
      return 'A fix is being written in the workshop right now. Wait for it to finish, or cancel it first.';
    }
    const other = this.holding.get(`${repoId}#${prId}`);
    return other ? `The workshop is busy ${other}. Try again when it is done.` : null;
  }

  /**
   * An operation that moves the workshop's branch, refused while anything else
   * moves it, and run in the PR's queue. Checked only at the start, it used to
   * leave a window: a hand-back still fetching and replaying while a fix pressed
   * meanwhile prepared and replayed the same workshop beside it — two `reset
   * --hard` on one branch. In the queue, a fix pressed meanwhile waits its turn.
   */
  exclusive(repoId, prId, what, fn) {
    const busy = this.busyWith(repoId, prId);
    if (busy) return Promise.reject(new Error(busy));
    const key = `${repoId}#${prId}`;
    this.holding.set(key, what);
    return this.serial(key, fn).finally(() => {
      if (this.holding.get(key) === what) this.holding.delete(key);
    });
  }

  serial(key, fn) {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.queues.set(key, next);
    return next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    });
  }

  /** Fix one finding. Resolves with the fix row; a failure is written on the row and thrown. */
  async fix(findingId, { note = '', depth = null, prompt = null, automatic = false } = {}) {
    const finding = this.store.finding(findingId);
    if (!finding) throw new Error('That finding is gone.');
    const repo = this.engine.requireRepo(finding.repoId);
    if (repo.fixMode === 'OFF') throw new Error(`Fixes are switched off for ${repo.name}.`);
    // The copy a move to another forge left: its workshop would read and answer the archive, not the live pull request.
    this.engine.notLeftBehind?.(repo, 'fixing');
    if (this.isFixing(findingId)) throw new Error('That finding is already being fixed.');
    this.engine.requireClone(repo);
    const pr = this.engine.prOrThrow(finding.repoId, finding.prId);
    const key = `fix:${findingId}`;
    const activity = this.engine.activity;
    activity.start(key, { kind: 'fix', repoId: repo.id, prId: pr.id, repoName: repo.name, title: finding.title, findingId });
    activity.line(key, 'Waiting for the workshop…');
    this.engine.changed(repo.id, pr.id);
    try {
      return await this.serial(`${repo.id}#${pr.id}`, () => this.fixNow(repo, pr, finding, key, note, { depth, prompt, automatic }));
    } finally {
      activity.end(key);
      this.engine.changed(repo.id, pr.id);
    }
  }

  /**
   * This side of a finding written again once the other repository's half
   * exists. A fix that changed what it could here and named the rest as
   * needed elsewhere committed — and so closed its finding — and a closed
   * finding is not fixed again: "fix this side now" after the other pull
   * request merged answered "already closed". It is opened for this run and,
   * when the run commits nothing (or fails), closed again as it was: the
   * earlier commit still stands.
   */
  async fixAgain(findingId, { note = '', depth = null } = {}) {
    const finding = this.store.finding(findingId);
    if (!finding) throw new Error('That finding is gone.');
    if (finding.dismissedAt) throw new Error('That finding is dismissed.');
    if (finding.resolution === 'WONT_FIX') throw new Error('That finding was settled as not to be fixed. Unsettle it first.');
    if (this.isFixing(findingId)) throw new Error('That finding is already being fixed.');
    const was = rules.closed(finding) || finding.resolution === 'RESOLVED'
      ? { resolution: finding.resolution, note: finding.resolutionNote, by: finding.resolutionBy, commit: finding.resolutionCommit, closed: Boolean(finding.closedAt) }
      : null;
    if (was) {
      this.store.setResolution(findingId, null, null, null);
      this.store.closeFinding(findingId, false);
    }
    const restore = () => {
      if (!was) return;
      const now = this.store.finding(findingId);
      if (!now || rules.closed(now) || now.resolution) return;
      this.store.setResolution(findingId, was.resolution, was.note, was.by ?? undefined, was.commit);
      if (was.closed) this.store.closeFinding(findingId, true);
    };
    try {
      const row = await this.fix(findingId, { note, depth });
      if (!row?.sha) restore();
      return row;
    } catch (error) {
      restore();
      throw error;
    } finally {
      this.engine.changed(finding.repoId, finding.prId);
    }
  }

  /** How deep fixes of this repository go when nobody says: a preference, FIX until set. */
  defaultDepth(repoId) {
    return rules.fixDepth(null, this.store.pref(`fix-depth:${repoId}`));
  }

  setDefaultDepth(repoId, depth) {
    this.store.setPref(`fix-depth:${repoId}`, depth ? rules.fixDepth(depth) : null);
  }

  /** What the person wants every fix of this PR to keep in mind. */
  brief(repoId, prId) {
    return this.store.pref(`workshop-brief:${repoId}#${prId}`, '') ?? '';
  }

  setBrief(repoId, prId, text) {
    const value = String(text ?? '').trim().slice(0, 4000);
    this.store.setPref(`workshop-brief:${repoId}#${prId}`, value || null);
  }

  presets() {
    return rules.fixPresets(this.store.pref('fix-presets'));
  }

  setPresets(list) {
    this.store.setPref('fix-presets', list == null ? null : JSON.stringify(rules.fixPresets(JSON.stringify(list))));
    return this.presets();
  }

  /** The other findings still open on this PR, which may share this one's cause. */
  openSiblings(repoId, prId, findingId) {
    return this.store.findingsForPr(repoId, prId)
      .filter((one) => one.id !== findingId && !one.dismissedAt && !rules.closed(one) && one.resolution !== 'RESOLVED');
  }

  /** The prompt a fix would be given, built the one way whether it is shown first or sent straight away. */
  promptFor(repo, pr, finding, { note = '', depth = 'FIX', head = null, bus = '', exceptFixId = null } = {}) {
    return prompts.fixPrompt({
      finding,
      prTitle: pr.title,
      branch: pr.sourceBranch,
      language: this.engine.language(),
      guidelines: prompts.guidelinesSection(this.store.guidelinesForReview(repo.id)),
      bus,
      thread: this.threadFor(repo.id, pr.id, finding),
      note,
      previous: this.lastAttempt(finding.id, exceptFixId),
      // The others it could name when the fix needs a change somewhere else.
      otherRepos: this.store.repos({ withHidden: true }).filter((one) => one.id !== repo.id).map((one) => one.name),
      depth,
      brief: this.brief(repo.id, pr.id),
      others: this.openSiblings(repo.id, pr.id, finding.id),
      head,
      // The fix runs it itself before it says it is done; the tool runs it again on the commit.
      checkCommand: repo.checkCommand ?? '',
    });
  }

  /**
   * The prompt shown before it is sent, so it can be read and changed. What is
   * sent then is exactly what was approved, plus the coordination section the
   * run adds for itself (it names a token that exists only while it runs).
   */
  previewFix(findingId, { note = '', depth = null } = {}) {
    const finding = this.store.finding(findingId);
    if (!finding) throw new Error('That finding is gone.');
    const repo = this.engine.requireRepo(finding.repoId);
    const pr = this.engine.prOrThrow(finding.repoId, finding.prId);
    const asked = rules.fixDepth(depth, this.defaultDepth(repo.id));
    return { prompt: this.promptFor(repo, pr, finding, { note, depth: asked, head: pr.headSha }), depth: asked, model: this.modelFor(repo, asked) };
  }

  modelFor(repo, depth) {
    return depth === 'FIX' ? (repo.defaultModel || rules.FIX_DEPTHS.FIX.model) : rules.FIX_DEPTHS[depth].model;
  }

  /** Something seen by hand, made a task and — when asked — fixed straight away. */
  addTask(repoId, prId, { text, title = '', filePath = '', lineNo = null }) {
    this.engine.requireRepo(repoId);
    this.engine.prOrThrow(repoId, prId);
    const finding = this.store.addTask(repoId, prId, { title, body: text, filePath, lineNo });
    this.engine.changed(repoId, prId);
    return finding;
  }

  async fixNow(repo, pr, queued, key, note = '', { depth = null, prompt = null, automatic = false } = {}) {
    const activity = this.engine.activity;
    const lines = [];
    const log = this.logger(key, lines);
    // Read again now that it is this fix's turn: another run may have closed it while this one waited.
    if (activity.cancelled(key)) throw new Error('Cancelled before it started.');
    const finding = this.store.finding(queued.id) ?? queued;
    if (rules.closed(finding)) {
      log('Already closed while it waited: nothing to fix.');
      return null;
    }
    const dir = this.dirFor(repo, pr.id);
    await this.git.prepareWorkshop({
      origin: repo.localPath,
      remote: (await this.remoteOf(repo)).name,
      dir,
      branch: pr.sourceBranch,
      hasPendingReturn: async () => this.store.pendingReturn(repo.id, pr.id).length > 0,
      log,
      onRewritten: ({ gone, tipRef }) => this.lostToRewrite(repo, pr, dir, gone, tipRef, log),
    });
    /*
     * Changes nobody committed belong to no finding: fixing on top of them would
     * hand them to this one. When the last thing that wrote here was an attempt
     * that failed — the app quit under it, or setting its edits aside failed —
     * they are that attempt's, and they are set aside, not deleted. Anything else
     * (typed in the workshop's terminal) is the person's, and is asked about.
     */
    if (!(await this.leftovers(repo.id, pr.id, dir, log))) {
      throw new Error('The workshop has uncommitted changes that no fix made. Set them aside (they are kept in the workshop\'s git stash), commit them there, or discard the workshop before fixing again.');
    }
    /*
     * On the newest code, always. A fix written on the tip the workshop had
     * when the last one ran is written against code the author has since
     * changed — it says "that commit is not in this copy", or it collides with
     * the author's own work when it is handed back. So the fixes waiting are
     * replayed on the PR's tip first; any that no longer fit come out, to be
     * written again when someone asks.
     */
    await this.catchUp(repo, pr, dir, log, { onlyOurs: true });
    const asked = rules.fixDepth(depth, this.defaultDepth(repo.id));
    const head = await this.git.head(dir);
    const attached = this.attach({ repo, pr, dir, label: `Fix #${pr.id}: ${finding.title}`.slice(0, 80) });
    const edited = String(prompt ?? '').trim();
    const sent = (edited || this.promptFor(repo, pr, finding, { note, depth: asked, head }))
      + (attached?.section ? `\n\n${attached.section}` : '');
    const fixId = this.store.startFix({ findingId: finding.id, reviewId: finding.reviewId, repoId: repo.id, prId: pr.id, branch: pr.sourceBranch, workspace: dir, note: String(note ?? '').trim() || (edited ? '(prompt edited by hand)' : null), depth: asked, prompt: sent, automatic });
    log(`Depth: ${rules.FIX_DEPTHS[asked].label}${edited ? ', with the prompt as you edited it' : ''}.`);
    activity.patch(key, { depth: asked, model: this.modelFor(repo, asked) });
    try {
      const before = await this.git.head(dir);
      const result = await this.claude.run({
        kind: 'fix',
        cwd: dir,
        prompt: sent,
        model: this.modelFor(repo, asked),
        mcpConfig: attached?.config,
        allowedTools: attached ? [...rules.FIX_TOOLS, ...attached.tools] : rules.FIX_TOOLS,
        disallowedTools: rules.FIX_DENIED,
        schema: prompts.FIX_SCHEMA,
        timeout: rules.FIX_DEPTHS[asked].timeout,
        register: (handle) => activity.patch(key, { handle }),
        onEvent: (event) => log(describeEvent(event)),
      });
      if (!result.ok) {
        const message = (result.cancelled ? 'Cancelled.' : result.stderr || 'The fix finished without a result.').slice(0, 500);
        this.store.fixFailed(fixId, message, result.sessionId, result.costUsd);
        throw new Error(message);
      }
      const outcome = rules.parseFix(result.structured ?? result.text);
      if (outcome.elsewhere.length) {
        this.store.setFixElsewhere(fixId, outcome.elsewhere);
        log(`Needs a change in ${outcome.elsewhere.map((item) => item.repo).join(', ')}.`);
      }
      // Only findings that are really open on this PR, whatever ids it wrote.
      const siblings = new Map(this.openSiblings(repo.id, pr.id, finding.id).map((one) => [one.id, one]));
      const alsoResolves = outcome.alsoResolves.filter((id) => siblings.has(id));
      this.store.setFixChoices(fixId, { options: outcome.options, alternatives: outcome.alternatives, alsoResolves });
      let dirty = await this.git.isDirty(dir);
      /*
       * It said, in so many words, that it did not fix it — already settled, a
       * decision that is not its, a change needed elsewhere first — and left
       * files changed anyway: a half-done edit, or what its test run wrote.
       * Committing that closed the finding as fixed by a commit that by its own
       * account fixes nothing. Set aside instead (still readable), and the
       * attempt is what it said it was: nothing changed.
       */
      if (dirty && outcome.declined) {
        if (await this.git.setAside(dir, `Left by fix ${fixId}, which said it did not fix the finding`)) {
          log('It said it did not fix it, but left files changed: those are set aside in the workshop\'s git stash (`git stash list`), not committed.');
        }
        dirty = await this.git.isDirty(dir);
      }
      // What its own test run or build wrote is not the fix: set aside before the commit, not committed with it.
      const strays = dirty ? await setStraysAside(this.git, dir, { said: outcome.files, asked: [finding.filePath, finding.title, finding.body, finding.suggestion].filter(Boolean).join('\n'), label: `Left by fix ${fixId}'s test run or build, not part of the fix`, log }) : [];
      if (strays.length) dirty = await this.git.isDirty(dir);
      const sha = dirty ? await this.git.commitAll(dir, rules.fixCommitMessage(finding, outcome.summary)) : null;
      const after = await this.git.head(dir);
      // A commit the model made anyway, despite the denial, is still this finding's.
      const commit = sha ?? (after && after !== before ? after : null);
      if (commit) {
        this.store.fixCommitted(fixId, commit, outcome.summary, result.sessionId, result.costUsd);
        this.store.setResolution(finding.id, 'RESOLVED', rules.fixResolutionNote(commit, outcome.summary));
        this.store.closeFinding(finding.id, true);
        for (const id of alsoResolves) {
          this.store.setResolution(id, 'RESOLVED', rules.fixResolutionNote(commit, `Resuelto junto con "${finding.title}": ${outcome.summary}`));
          this.store.closeFinding(id, true);
          log(`Also settles: ${siblings.get(id).title.slice(0, 100)}`);
        }
        log(`Committed ${commit.slice(0, 7)} in the workshop.`);
        await this.check({ repo, dir, fixId, log, key });
        await this.recordTouch({ repo, pr, dir, commit, before, label: `Fix #${pr.id}: ${finding.title}`.slice(0, 80), log });
        // A task typed into the workshop was never said on the pull request, so nothing is answered there.
        if (finding.askedBy !== 'you') {
          await this.answer(repo, pr, finding, fixId, commit, outcome.summary)
            .then(() => log('Answered in the finding\'s thread.'), (error) => log(`Could not answer in the thread: ${String(error?.message ?? error).slice(0, 160)}`));
        }
        this.notify(`Fix ready in ${repo.name}`, `${finding.title.slice(0, 80)} — commit ${commit.slice(0, 7)} in the workshop.`);
      } else {
        // "Fixed" with no file changed is not a fix: said as that, not as the summary of a change that is not there.
        const said = outcome.fixed && !outcome.reason && strays.length
          ? `It said it fixed it, but the only files left changed were written by its test run or build (${strays.slice(0, 5).map((one) => one.path).join(', ')}): set aside, nothing committed.`
          : outcome.fixed && !outcome.reason
          ? `It said it fixed it, but no file changed${outcome.summary ? `: ${outcome.summary}` : '.'}`
          : outcome.reason || outcome.summary || 'It finished without changing any file and without saying why.';
        this.store.fixNothing(fixId, said, result.sessionId, result.costUsd);
        if (outcome.options.length) log(`It left the choice to you: ${outcome.options.length} way(s) to do it.`);
      }
      this.store.setFixLog(fixId, lines);
      return this.store.fix(fixId);
    } catch (error) {
      const row = this.store.fix(fixId);
      if (row?.state === 'RUNNING') this.store.fixFailed(fixId, String(error?.message ?? error));
      /*
       * A run that was cancelled, timed out or failed to commit leaves its edits
       * in the tree, and the next fix would refuse to start on top of them — the
       * person stuck with a terminal as the only way on. The tree was clean when
       * it started, so what is there is this attempt's: set aside, still readable.
       */
      try {
        if (await this.git.setAside(dir, `Left by the failed fix ${fixId}`)) {
          log('What it had written is set aside in the workshop\'s git stash (`git stash list`), so the next fix starts clean.');
          const failed = this.store.fix(fixId);
          if (failed?.state === 'FAILED') this.store.fixFailed(fixId, `${failed.error ?? ''}\nWhat it had written is kept in the workshop's git stash.`.trim());
        }
      } catch (aside) {
        log(String(aside?.message ?? aside));
      }
      throw error;
    } finally {
      this.store.setFixLog(fixId, lines);
      // Leaving releases its claims: a fix that is over holds nothing up.
      if (attached) this.bus.close(attached.token);
    }
  }

  /**
   * The clone's remote for the PR's forge (see pickRemote); throws when it has
   * none. For the copy a move to another forge left behind (`movedTo`), the
   * forge it moved to: the two share the clone, the archive is history, and a
   * hand-back onto a new branch (or a push of the clone) from a PR left there
   * used to go to the old forge.
   */
  remoteOf(repo) {
    const live = repo.movedTo ? this.store.repo(repo.movedTo) : null;
    return liveForgeRemote(this.git, live ?? repo);
  }

  /**
   * Uncommitted changes in the workshop that are known to be an interrupted
   * run's, set aside so the next one can start. Resolves true when the tree is
   * clean (or now is), false when what is there is nobody's the app knows of.
   *
   * Two runs leave such things: a fix that failed or was cut off by the app
   * quitting (its row FAILED), and a check cut off by the app quitting — its
   * fix COMMITTED, its check INTERRUPTED, on the commit the workshop stands on.
   * The second used to refuse every later fix as "changes no fix made", with
   * a report or a lockfile the check wrote as the only change in sight.
   * Set aside rather than deleted: still readable with `git stash list`.
   */
  async leftovers(repoId, prId, dir, log = () => {}) {
    if (!(await this.git.isDirty(dir))) return true;
    const fixes = this.store.fixesForPr(repoId, prId);
    const last = fixes[0];
    if (last?.state === 'FAILED') {
      await this.git.setAside(dir, `Left by the failed fix ${last.id}`);
      log('The last attempt here failed and left uncommitted changes: set aside in the workshop\'s git stash (`git stash list`).');
      return true;
    }
    const head = await this.git.head(dir);
    const cut = fixes.find((fix) => fix.check?.state === 'INTERRUPTED' && fix.sha && fix.sha === head && !fix.droppedAt);
    if (cut) {
      await this.git.setAside(dir, `Left by the interrupted check of ${String(cut.sha).slice(0, 7)}`);
      log(`The check of ${String(cut.sha).slice(0, 7)} was cut off when Smart Terminal closed and left files behind: set aside in the workshop's git stash (\`git stash list\`). Run that check again from its row.`);
      return true;
    }
    return false;
  }

  /**
   * The fixes waiting in the workshop, replayed on the PR's newest tip.
   *
   * Each on its own: one that the tip has already is counted as delivered, one
   * that no longer applies is taken out — its finding open again — and returned
   * as `stuck` (never written again from here: see the class's last rule), and
   * the rest go on. `onlyOurs` is for the moment before a fix:
   * a workshop also holding commits already handed back to the clone is left
   * where it is, because rewriting those would part it from the clone.
   */
  async catchUp(repo, pr, dir, log = () => {}, { onlyOurs = false } = {}) {
    const none = { stuck: [], already: [], tip: null };
    const branch = pr.sourceBranch;
    const read = await this.readTip(dir, (await this.remoteOf(repo)).name, branch);
    if (!read) return none;
    const { tipRef, tip, head } = read;
    if (!tip || !head) return { ...none, tip };
    /*
     * The tip being under the workshop's head is not "nothing moved": the
     * author may have taken commits off the branch (reset back, force-push),
     * and the workshop still carries them under the fixes — handing back then
     * fast-forwarded them onto the PR again. Asked of the reflog first.
     */
    const under = await this.git.rewrittenUnder(dir, tipRef, branch);
    // Fixes already pushed that the rewrite took off the pull request: said, and their findings open again.
    const lost = under.gone.length ? await this.lostToRewrite(repo, pr, dir, under.gone, tipRef, log) : [];
    const pending = this.store.pendingReturn(repo.id, pr.id);
    if (!pending.length) return { ...none, tip, lost };
    if (!under.gone.length && (await this.git.isAncestor(dir, tip, head))) return { ...none, tip };
    const bySha = new Map(pending.map((fix) => [fix.sha, fix]));
    /*
     * The author rewrote the branch (rebase, amend, force-push) under fixes
     * still waiting. `tip..head` then also lists the author's old commits,
     * which were replayed as if they were the workshop's: a commit the author
     * dropped came back, one they amended stopped everything as "not a fix
     * waiting in the workshop", and before a fix the workshop was left on the
     * old history. What lies under the fork point is the author's and stays
     * as they rewrote it; only what the workshop added goes on top.
     */
    const { fork, gone } = under;
    if (gone.length) {
      log(`The author rewrote ${branch} (force-push): ${gone.length} commit(s) of its old history are not on it any more and are left out; only the workshop's own go on top.`);
    }
    const rewritten = gone.length ? { gone: gone.length, fork } : null;
    if (onlyOurs) {
      const ours = (await this.git.ownCommits(dir, tip, head, fork)) ?? [];
      if (ours.some((sha) => !bySha.has(sha))) {
        log('The PR moved, and the workshop also holds commits already handed back to your clone: leaving it where it is. Push those first.');
        return { ...none, tip, rewritten, lost };
      }
    }
    log(`The PR moved to ${tip.slice(0, 7)}: putting the ${pending.length} fix(es) waiting on top of it.`);
    const replay = await this.git.replayOnto(dir, branch, tipRef, { droppable: (sha) => bySha.has(sha), since: fork });
    if (!replay.ok) {
      throw new Error(replay.conflict
        ? `${branch} moved, and commit ${replay.conflict.slice(0, 7)} — which is not a fix waiting in the workshop — does not apply on top of it. Nothing was changed.`
        : replay.output.slice(0, 300));
    }
    /*
     * Fixes handed to the clone but not pushed are the workshop's own commits
     * too, and go on top with the waiting ones: their rows follow as well, or
     * the pushed commit is one no row names (and a later force-push taking it
     * off is never seen as a loss).
     */
    const known = new Map(this.store.fixesForPr(repo.id, pr.id)
      .filter((fix) => fix.state === 'COMMITTED' && fix.sha && !fix.droppedAt && !fix.lostAt)
      .map((fix) => [fix.sha, fix]));
    for (const [old, next] of replay.moved) {
      const fix = known.get(old);
      if (fix && next !== old) this.rehome(fix, next, `on ${branch} before it moved to ${tip.slice(0, 7)}`);
    }
    const already = replay.already.map((sha) => bySha.get(sha)).filter(Boolean);
    if (already.length) {
      this.store.markReturned(already.map((fix) => fix.id));
      log(`${already.length} already in the branch, so not replayed: ${already.map((fix) => fix.sha.slice(0, 7)).join(', ')}.`);
    }
    const stuck = [];
    for (const { sha, output } of replay.stuck) {
      const fix = bySha.get(sha);
      if (!fix) continue;
      this.store.fixStuck(fix.id, `It no longer applies on ${branch} at ${tip.slice(0, 7)}: ${String(output).split('\n').filter((line) => /CONFLICT|error/i.test(line)).slice(0, 3).join(' ') || 'git could not put it on top.'}`);
      this.reopenFor(fix);
      stuck.push(fix);
    }
    if (stuck.length) log(`${stuck.length} no longer apply on the new code and were taken out, their findings open again: ${stuck.map((fix) => fix.sha.slice(0, 7)).join(', ')}. "Write it again" on each row rewrites one.`);
    this.engine.changed(repo.id, pr.id);
    return { stuck, already, tip, rewritten, lost };
  }

  /**
   * The PR's branch as the clone last fetched it from the forge (`remote`),
   * copied into the workshop's `pr-head` ref — whose reflog is how a later
   * rewrite is told from the workshop's own commits — beside the workshop's
   * own head of the branch. Null when the clone has no such branch to give.
   */
  async readTip(dir, remote, branch) {
    const tipRef = headRef(branch);
    if (!(await this.git.run(dir, ['fetch', 'origin', `+refs/remotes/${remote}/${branch}:${tipRef}`])).ok) return null;
    return { tipRef, tip: await this.git.revParse(dir, tipRef), head: await this.git.branchHead(dir, branch) };
  }

  /**
   * Fixes already pushed to the pull request that the author's force-push took
   * off its branch. They used to be named in the run's log and nothing else:
   * still "handed back", their findings still closed on a commit the pull
   * request no longer has, and whoever read the thread told it was fixed.
   * A rewrite that kept the change (rebased, squashed) is not a loss and is
   * left alone. Each lost one is marked, its findings opened again, and the
   * person told once — with "Fix again" on its row as the way on.
   */
  async lostToRewrite(repo, pr, dir, gone, tipRef, log = () => {}) {
    const goneSet = new Set(gone ?? []);
    const candidates = this.store.fixesForPr(repo.id, pr.id)
      .filter((fix) => fix.state === 'COMMITTED' && fix.sha && fix.returnedAt && !fix.droppedAt && !fix.lostAt && goneSet.has(fix.sha));
    const lost = [];
    for (const fix of candidates) {
      if (await this.git.changeKept(dir, tipRef, fix.sha)) continue;
      this.store.fixLost(fix.id, `Pushed as ${fix.sha.slice(0, 7)}, then taken off ${pr.sourceBranch} by a force-push: the pull request no longer has it.`);
      this.reopenFor(fix);
      lost.push(fix);
    }
    if (!lost.length) return lost;
    const titles = lost.map((fix) => this.store.finding(fix.findingId)?.title).filter(Boolean);
    log(`A force-push on ${pr.sourceBranch} took off ${lost.length} fix(es) already pushed: ${lost.map((fix) => fix.sha.slice(0, 7)).join(', ')}. Their findings are open again; "Fix again" on each row writes them on the new code.`);
    this.notify(`Fixes taken off PR #${pr.id} in ${repo.name}`, `A force-push on ${pr.sourceBranch} removed ${lost.length} pushed fix(es)${titles.length ? `: ${titles.slice(0, 3).map((title) => String(title).slice(0, 60)).join('; ')}` : ''}. Their findings are open again.`);
    // The thread that was told "fixed" is told it is not, under the same answer.
    for (const fix of lost) {
      const told = await this.correctLost(repo, pr, this.store.fix(fix.id));
      if (told === false) log(`Could not say in the thread of "${String(this.store.finding(fix.findingId)?.title ?? 'a finding').slice(0, 80)}" that its fix is gone: ${String(this.store.fix(fix.id)?.correctionError ?? '').slice(0, 160)}`);
    }
    this.engine.changed(repo.id, pr.id);
    return lost;
  }

  /**
   * Under the thread's "fixed in abc1234", that abc1234 is gone. Only when the
   * thread was told (a reply was posted) and not already corrected; through the
   * same reply path as the first answer — under the finding's comment, or under
   * the standalone notice when the finding was never published. Resolves true
   * when said, false when it could not be (kept on the row, to retry), null when
   * there was nothing to correct.
   */
  async correctLost(repo, pr, fix) {
    if (!fix || fix.state !== 'LOST' || !fix.replyId || fix.correctionId) return null;
    const finding = this.store.finding(fix.findingId);
    const parent = finding?.publishedId || fix.replyId;
    try {
      const posted = await this.forge.of(repo).reply(pr.id, parent, rules.fixLostReply(finding ?? {}, fix.sha, pr.sourceBranch, this.engine.language()));
      this.store.fixCorrected(fix.id, posted?.id ?? 'posted');
      return true;
    } catch (error) {
      this.store.fixCorrectionFailed(fix.id, String(error?.message ?? error));
      return false;
    }
  }

  /**
   * The first answer said "not on the branch yet"; a look at the branch now
   * finds the fix there (pushed from the workshop, from the clone, or rebased
   * in by hand). Said once per fix, under the same thread, through the same
   * reply path as correctLost — only for a thread that was told, never for one
   * told it is gone. The claim is taken before posting, so two looks at once
   * do not say it twice; a failed post gives it back for the next look.
   * Resolves the number said.
   */
  async sayLanded(repo, pr, fixes, tip) {
    let said = 0;
    for (const fix of fixes) {
      if (fix.state !== 'COMMITTED' || !fix.replyId || fix.landedId || fix.lostAt || fix.correctionId) continue;
      if (!this.store.claimLanded(fix.id)) continue;
      const finding = this.store.finding(fix.findingId);
      try {
        const posted = await this.forge.of(repo).reply(pr.id, finding?.publishedId || fix.replyId, rules.fixLandedReply(fix.sha, pr.sourceBranch, tip, this.engine.language()));
        this.store.fixLanded(fix.id, posted?.id ?? 'posted');
        said += 1;
      } catch {
        this.store.fixLanded(fix.id, null);
      }
    }
    return said;
  }

  /**
   * A fix a force-push took off the pull request — or one taken out because
   * it no longer applied after the branch moved — written again on the code
   * as it is now, when the person asks. Told what it did and why it is gone,
   * which may mean nothing is needed any more: it looks first, and says so
   * with fixed=false.
   */
  async refixLost(fixId) {
    const fix = this.store.fix(fixId);
    if (!fix) throw new Error('That fix is gone.');
    const stuck = fix.state === 'DROPPED' && fix.stuckAt;
    if (fix.state !== 'LOST' && !stuck) throw new Error('That fix was not taken off the pull request.');
    const later = this.store.fixesForFinding(fix.findingId).find((one) => one.createdAt > fix.createdAt && ['RUNNING', 'COMMITTED'].includes(one.state));
    if (later) throw new Error('That finding was already written again since: look at the newer fix.');
    return this.fix(fix.findingId, { note: this.redoNote(fix), depth: fix.depth });
  }

  /**
   * What a fix written again is told: what its last attempt did and why that
   * one is gone, so it starts from there and not from scratch. Three reasons,
   * one note: a force-push took it off (LOST), the branch moved and it no
   * longer applied (stuck) — look at the code as it is first — or the
   * repository's check said no (`checkCommand` given, from refixAfterCheck).
   */
  redoNote(fix, { checkCommand = null } = {}) {
    const sha = String(fix.sha).slice(0, 10);
    const seen = `(commit ${sha}, que podés ver con \`git show ${sha}\`)`;
    const why = checkCommand !== null ? 'check' : fix.state === 'LOST' ? 'lost' : 'stuck';
    const output = why === 'check' ? String(fix.check.output ?? '').trim() : '';
    return [
      {
        lost: `Tu arreglo anterior ${seen} ya estaba en la rama, y el autor la reescribió (force-push) sin él.`,
        stuck: `La rama avanzó desde que escribiste el arreglo anterior ${seen}, y ya no aplica encima.`,
        check: `Tu arreglo anterior ${seen} ${fix.check?.state === 'TIMEOUT' ? 'hizo que el check del repositorio no terminara a tiempo' : 'no pasó el check del repositorio'}${checkCommand ? ` (\`${String(checkCommand).slice(0, 200)}\`)` : ''}. Ya lo saqué del taller.`,
      }[why],
      fix.summary ? `Lo que hacía: ${String(fix.summary).slice(0, 800)}` : '',
      why === 'check' ? (output ? `Lo que dijo el check (el final):\n\`\`\`text\n${output.slice(-2500)}\n\`\`\`` : 'El check no dijo nada.') : '',
      {
        lost: 'Puede haber sido a propósito, o porque lo resolvió de otra forma: mirá primero el código como está ahora. Si ya está resuelto, decilo con fixed=false; si no, volvé a arreglarlo sobre el código actual.',
        stuck: 'Rehacelo sobre el código actual. Mirá primero qué cambió en la rama: si lo nuevo ya lo resuelve, decilo con fixed=false.',
        check: 'Volvé a arreglar el hallazgo de forma que el check pase. Si el fallo no tiene que ver con tu cambio, decilo en el resumen.',
      }[why],
      fix.note ? `Lo que se había pedido entonces: ${String(fix.note).slice(0, 800)}` : '',
    ].filter(Boolean).join('\n\n');
  }

  /** What was said under this finding's comment, oldest first: the author's own words. */
  threadFor(repoId, prId, finding) {
    if (!finding.publishedId) return [];
    return this.store.comments(repoId, prId)
      .filter((comment) => !comment.deleted && (comment.parentId === finding.publishedId || comment.commentId === finding.publishedId))
      .sort((a, b) => String(a.createdOn).localeCompare(String(b.createdOn)))
      .map((comment) => ({ author: comment.author, body: comment.body, ours: comment.ours }));
  }

  /**
   * The last attempt on this finding and how it ended (taken out, turned down
   * by the check, changed nothing, cut off), so a retry is told what not to
   * repeat — `prompts.previousAttemptLines` says it. A run still going is not
   * an attempt to learn from.
   */
  lastAttempt(findingId, exceptFixId) {
    const previous = this.store.fixesForFinding(findingId).filter((fix) => fix.id !== exceptFixId && fix.state !== 'RUNNING');
    const last = previous[0];
    if (!last) return null;
    const { state, sha, summary, error, note, check, droppedAt, stuckAt, lostAt } = last;
    // What setStraysAside kept out of its commit, as its log said it: a check that failed for want of one of those is told why.
    const aside = (last.log ?? []).map((line) => /^Not committed, set aside in the workshop's git stash \(`git stash list`\): (.*?)\. If one belongs/.exec(String(line))?.[1]).find(Boolean) ?? null;
    return { state, sha, summary, error, note, check, droppedAt, stuckAt, lostAt, setAside: aside, attempts: previous.length };
  }

  /**
   * Whether the repository still builds, asked of the repository itself.
   *
   * A fix commits whatever changed the moment `git status` is dirty — which is
   * the right rule for "did anything happen" and no rule at all for "is it any
   * good". The command is the project's own (`npm test`, `mvn -q test`), run in
   * the workshop on the commit that was just made, and its answer is written on
   * the fix so nobody hands back a red build without being told.
   *
   * Nothing configured means nothing ran, which is recorded as nothing ran: a
   * check that did not happen must never read as one that passed.
   */
  async check({ repo, dir, fixId, log, key = null }) {
    const command = String(repo.checkCommand ?? '').trim();
    if (!command) return null;
    log(`Checking: ${command}`);
    const started = Date.now();
    /*
     * Stoppable from the run's Cancel, like the fix before it: a check can take
     * fifteen minutes, and until now Cancel did nothing while it ran. Stopped,
     * it is written down as CANCELLED — not passed, not failed — and can be
     * run again from the fix's row.
     */
    const register = key ? (handle) => this.engine.activity.patch(key, { handle }) : null;
    // Written down before it starts: should the app go away meanwhile, what it leaves in the tree is known to be the check's.
    this.store.fixChecked(fixId, { state: 'RUNNING', output: '', seconds: null });
    const result = await this.git.shell(dir, command, { timeout: CHECK_TIMEOUT, register })
      .catch((error) => ({ ok: false, output: `The check could not be run: ${String(error?.message ?? error)}` }));
    const seconds = (Date.now() - started) / 1000;
    const state = result.cancelled ? 'CANCELLED' : result.timedOut ? 'TIMEOUT' : result.ok ? 'PASSED' : 'FAILED';
    this.store.fixChecked(fixId, { state, output: result.output, seconds });
    log(state === 'PASSED' ? `Check passed in ${Math.round(seconds)}s.` : state === 'CANCELLED' ? `Check cancelled after ${Math.round(seconds)}s; run it again from the fix's row.` : `Check ${state.toLowerCase()} after ${Math.round(seconds)}s.`);
    /*
     * What the check wrote — a report, a regenerated lockfile, build output the
     * repository does not ignore — is not part of the fix, and left in the tree
     * it made the next fix refuse to start ("uncommitted changes").
     */
    if (await this.git.isDirty(dir)) {
      log(await this.git.restoreClean(dir)
        ? 'The check left files behind in the workshop; cleaned, so the next fix starts from the commit.'
        : 'The check left files behind in the workshop, and git could not clean them.');
    }
    return state;
  }

  /**
   * Take one fix back out of the workshop.
   *
   * The commit goes (dropped if it is the tip; removed from under the fixes
   * above it, which are put back on top under new ids — `rehome` — when it is
   * not) and the finding comes back: it was marked resolved and closed
   * *because* of that commit, and with the commit gone that is no longer true.
   * What stays is the row and the answer already posted in the thread — the
   * thread was told the commit existed, and the honest correction to that is a
   * word from a person, not a quiet edit.
   */
  async dropFix(fixId) {
    const fix = this.store.fix(fixId);
    if (!fix) throw new Error('That fix is gone.');
    if (fix.state !== 'COMMITTED' || !fix.sha) throw new Error('That attempt left no commit to take out.');
    if (fix.returnedAt) throw new Error('That fix is already in your clone; undo it there.');
    const { dir } = this.workshopOf(fix.repoId, fix.prId);
    // Not under a fix writing in the workshop (its commit would be the one reset away), nor beside a hand-back.
    return this.exclusive(fix.repoId, fix.prId, 'taking a fix out', async () => {
      const now = this.store.fix(fixId);
      if (!now || now.droppedAt || now.returnedAt || now.sha !== fix.sha) throw new Error('That fix changed while it waited: look at it again.');
      await this.leftovers(fix.repoId, fix.prId, dir).catch(() => false);
      const result = await this.git.dropCommit(dir, fix.branch, fix.sha);
      if (!result.ok) {
        const later = result.conflict ? this.store.pendingReturn(fix.repoId, fix.prId).find((one) => one.sha === result.conflict) : null;
        if (later) {
          const title = this.store.finding(later.findingId)?.title ?? 'a later fix';
          throw new Error(`The fix written after it ("${String(title).slice(0, 100)}", ${later.sha.slice(0, 7)}) builds on its change and does not apply without it. Take that one out first, then this one. Nothing was changed.`);
        }
        throw new Error(result.output.slice(0, 300) || 'git could not take that commit out.');
      }
      this.store.dropFix(fixId);
      this.reopenFor(fix);
      /*
       * The fixes above it were put back on top under new ids. Their check
       * answered for a tree that held the commit just taken out, so that
       * answer is kept, marked as for other code, and the check can be run
       * again on the newest.
       */
      const above = new Map(this.store.pendingReturn(fix.repoId, fix.prId).map((one) => [one.sha, one]));
      for (const [old, next] of result.moved ?? []) {
        const one = above.get(old);
        if (one) this.rehome(one, next, `with ${String(fix.sha).slice(0, 7)} under it, which was taken out since`);
      }
      this.engine.changed(fix.repoId, fix.prId);
      return { ok: true, how: result.how, moved: result.moved ? result.moved.size : 0 };
    });
  }

  /**
   * A fix whose commit failed the repository's check, taken out and written
   * again with what the check said. Until now a red fix left two roads: hand
   * back a red build, or take it out and retype the failure into a note.
   */
  async refixAfterCheck(fixId) {
    const fix = this.store.fix(fixId);
    if (!fix) throw new Error('That fix is gone.');
    // Only an answer of "no" (FAILED, TIMEOUT) about this very commit is something to fix for.
    const notFailed = {
      PASSED: 'That fix did not fail its check.',
      CANCELLED: 'Its check was cancelled, not failed: run the check again first.',
      INTERRUPTED: 'Its check was cut off when Smart Terminal closed, not failed: run the check again first.',
      RUNNING: 'Its check is still running.',
      OUTDATED: 'Its check answered for code that has changed since: run the check again first.',
    }[fix.check?.state ?? 'PASSED'];
    if (notFailed) throw new Error(notFailed);
    const repo = this.engine.requireRepo(fix.repoId);
    await this.dropFix(fixId);
    return this.fix(fix.findingId, { note: this.redoNote(fix, { checkCommand: String(repo.checkCommand ?? '') }), depth: fix.depth });
  }

  /**
   * The repository's check run again on a fix, from its row: after a cancel, a
   * timeout, a flaky failure, or a check command changed in the settings. Until
   * now the only answer a fix ever got was the one from the moment it was
   * written.
   *
   * Only on the workshop's newest commit: the check runs on the tree, and with
   * a later fix on top of this one it would be judging both — written on the
   * wrong row. In the PR's queue, so no fix writes in the workshop while it
   * runs, and under a key of its own so its Cancel stops it.
   */
  async recheck(fixId) {
    const fix = this.store.fix(fixId);
    if (!fix) throw new Error('That fix is gone.');
    if (fix.state !== 'COMMITTED' || !fix.sha || fix.droppedAt) throw new Error('That attempt left no commit to check.');
    const repo = this.engine.requireRepo(fix.repoId);
    if (!String(repo.checkCommand ?? '').trim()) throw new Error(`No check command is set for ${repo.name}. Set one in the repository's settings.`);
    const pr = this.engine.prOrThrow(fix.repoId, fix.prId);
    const { dir } = this.workshopOf(fix.repoId, fix.prId);
    const key = `check:${fix.id}`;
    const activity = this.engine.activity;
    if (activity.has(key)) throw new Error('That check is already running.');
    activity.start(key, { kind: 'fix', repoId: repo.id, prId: pr.id, repoName: repo.name, title: `Check of ${String(fix.sha).slice(0, 7)}`, check: true });
    activity.line(key, 'Waiting for the workshop…');
    this.engine.changed(repo.id, pr.id);
    const log = this.logger(key, []);
    try {
      return await this.serial(`${repo.id}#${pr.id}`, async () => {
        if (activity.cancelled(key)) throw new Error('Cancelled before it started.');
        const head = await this.git.head(dir);
        if (head !== fix.sha) {
          const later = this.store.pendingReturn(repo.id, pr.id).find((one) => one.sha === head);
          throw new Error(later
            ? `The check runs on the workshop's newest commit, and that is ${head.slice(0, 7)} — a later fix. Run it on that one: it checks both.`
            : `${String(fix.sha).slice(0, 7)} is no longer the workshop's newest commit (it is at ${String(head ?? '?').slice(0, 7)}), so the check would not be judging this fix.`);
        }
        if (!(await this.leftovers(repo.id, pr.id, dir, log))) throw new Error('The workshop has uncommitted changes that no fix made: the check would judge those too. Set them aside first.');
        const state = await this.check({ repo, dir, fixId: fix.id, log, key });
        return { ok: true, state, fix: this.store.fix(fix.id) };
      });
    } finally {
      activity.end(key);
      this.engine.changed(repo.id, pr.id);
    }
  }

  /**
   * A waiting fix whose commit was put back under a new id — replayed on the
   * author's newer tip, or above a fix taken out from under it. The row
   * follows the commit, and so does what was written from it: the findings it
   * settled say "fixed in <sha>", and that sha is no longer in the workshop.
   * Its check answered for a tree that is not this one any more, so the answer
   * is kept, marked as for other code (`why`), to be run again.
   */
  rehome(fix, next, why) {
    if (!fix || !next || next === fix.sha) return;
    this.store.moveFix(fix.id, next);
    const old = String(fix.sha ?? '').slice(0, 7);
    for (const id of [fix.findingId, ...(fix.alsoResolves ?? [])]) {
      const finding = this.store.finding(id);
      if (!old || finding?.resolution !== 'RESOLVED' || !String(finding.resolutionNote ?? '').includes(old)) continue;
      this.store.setResolution(id, 'RESOLVED', String(finding.resolutionNote).split(old).join(next.slice(0, 7)), finding.resolutionBy ?? 'VERIFY', finding.resolutionCommit === String(fix.sha).toLowerCase() ? next : finding.resolutionCommit);
    }
    if (why && fix.check && !['RUNNING', 'OUTDATED'].includes(fix.check.state)) {
      this.store.fixChecked(fix.id, { state: 'OUTDATED', output: `It ${fix.check.state === 'PASSED' ? 'passed' : `answered ${String(fix.check.state).toLowerCase()}`} ${why}. Run the check again.\n\n${fix.check.output ?? ''}`, seconds: fix.check.seconds });
    }
  }

  /**
   * A fix's commit is gone — taken out, no longer applying, discarded with its
   * workshop — so what it settled is open again: its own finding, and the others
   * it said its change settled too, which were closed on the same commit's word.
   */
  reopenFor(fix) {
    for (const id of [fix.findingId, ...(fix.alsoResolves ?? [])]) {
      const finding = this.store.finding(id);
      if (!finding || finding.dismissedAt) continue;
      if (id !== fix.findingId && finding.resolution !== 'RESOLVED') continue;
      this.store.setResolution(finding.id, null, null, null);
      this.store.closeFinding(finding.id, false);
    }
  }

  /**
   * Put this run on the bus: a token of the app's making, an MCP config naming
   * the bus server with that token in its environment, the tools allowed by
   * name, and the prompt section — with whatever was already left for this PR
   * folded in and marked read, so it is not read twice. Without the socket (the
   * app has not opened it, or this is a test) the fix runs alone, as before.
   */
  attach({ repo, pr, dir, label }) {
    const server = this.bus ? this.busServer() : null;
    if (!server) return null;
    const token = this.bus.openFix({ repoId: repo.id, prId: pr.id, label, branch: pr.sourceBranch, workDir: dir });
    const member = this.bus.member(token);
    const pending = this.bus.inbox(member);
    if (pending.length) this.bus.markRead(member, pending[pending.length - 1]);
    const config = {
      mcpServers: {
        'code-review': { command: server.command, args: [server.script], env: { ELECTRON_RUN_AS_NODE: '1', SMART_TERMINAL_BRIDGE: server.socketPath, SMART_TERMINAL_BUS_TOKEN: token } },
      },
    };
    return { token, config, tools: TOOL_NAMES.map((name) => `mcp__code-review__${name}`), section: busSection(pending) };
  }

  /**
   * What a committed fix changed, remembered against its PR's branch — and if
   * another open PR's branch changes the same files, everyone writing in the
   * repository is told now, not at the merge.
   */
  async recordTouch({ repo, pr, dir, commit, before, label, log }) {
    if (!this.bus) return;
    const range = before && before !== commit ? `${before}..${commit}` : `${commit}~1..${commit}`;
    const changed = await this.git.run(dir, ['diff', '--name-only', range]);
    const files = changed.ok ? changed.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
    if (!files.length) return;
    this.bus.touch({ repoId: repo.id, prId: pr.id, branch: pr.sourceBranch, label, paths: files });
    const { hits } = await this.bus.whoTouched({ repoId: repo.id, prId: pr.id }, files);
    if (!hits.length) return;
    const lines = hits.map((hit) => `${hit.branch ?? 'another branch'}${hit.prId ? ` (PR #${hit.prId})` : ''}: ${hit.paths.join(', ')}`);
    this.bus.post({
      scopeName: 'REPO',
      from: { repoId: repo.id, prId: pr.id, token: null, label: 'the tool' },
      kind: 'warning',
      subject: `${files.length} file(s) changed by a fix on ${pr.sourceBranch}`,
      body: `A fix for PR #${pr.id} (${pr.sourceBranch}) changed files that other open branches also change — they will meet at the merge:\n${lines.join('\n')}`,
    });
    log(`Other branches change the same files: ${lines.join('; ')}`);
  }

  /**
   * The fix said in its finding's thread: under the finding's comment, or as
   * a comment of its own on the line when the finding was never published.
   * Written on the row either way; thrown when it could not be said.
   */
  async answer(repo, pr, finding, fixId, sha, summary) {
    const language = this.engine.language();
    const forge = this.forge.of(repo);
    try {
      const posted = finding.publishedId
        ? await forge.reply(pr.id, finding.publishedId, rules.fixReply(finding, summary, sha, language))
        : await forge.inline(pr.id, rules.fixReplyStandalone(finding, summary, sha, language), finding.filePath, finding.lineNo, pr.headSha);
      this.store.fixReplied(fixId, posted.id, posted.url);
      return posted;
    } catch (error) {
      this.store.fixReplyFailed(fixId, String(error?.message ?? error));
      throw error;
    }
  }

  /** The thread answer that failed, said again — for a LOST fix, the correction that failed. */
  async retryReply(fixId) {
    const fix = this.store.fix(fixId);
    const lost = fix?.state === 'LOST';
    if (lost && !fix.replyId) throw new Error('The thread was never told about that fix, so there is nothing to correct.');
    if (lost && fix.correctionId) throw new Error('The thread was already told that fix is gone.');
    if (!lost && (!fix || fix.state !== 'COMMITTED' || !fix.sha)) throw new Error('That attempt left no commit, so there is no fix to announce.');
    if (!lost && fix.replyId) throw new Error('That finding was already answered.');
    const repo = this.engine.requireRepo(fix.repoId);
    const pr = this.engine.prOrThrow(fix.repoId, fix.prId);
    try {
      if (lost) {
        if (!(await this.correctLost(repo, pr, fix))) throw new Error(this.store.fix(fix.id)?.correctionError || 'The thread could not be told.');
        return { ok: true };
      }
      const posted = await this.answer(repo, pr, this.store.finding(fix.findingId), fix.id, fix.sha, fix.summary);
      return { ok: true, url: posted.url };
    } finally {
      this.engine.changed(fix.repoId, fix.prId);
    }
  }

  /**
   * In turn, not side by side: they share one workshop.
   *
   * A refusal of the workshop itself — uncommitted changes, fixes switched
   * off, the PR gone — refuses every finding after it the same way, so the
   * first one stops the rest (`stopped`) instead of ten identical errors.
   * Told apart from a fix that ran and failed by whether it got a row.
   * `before(findingId)` may answer a reason not to go on (automatic mode's limits).
   */
  async fixAll(findingIds, { automatic = false, before = null, note = '' } = {}) {
    let committed = 0;
    let tried = 0;
    const errors = [];
    const done = [];
    let stopped = null;
    for (const [index, findingId] of findingIds.entries()) {
      const halt = before ? before(findingId) : null;
      if (halt) {
        stopped = { reason: halt, left: findingIds.slice(index) };
        break;
      }
      const rows = this.store.fixesForFinding(findingId).length;
      try {
        const row = await this.fix(findingId, { automatic, ...(note ? { note } : {}) });
        if (row) tried++;
        if (row?.sha) committed++;
        done.push(findingId);
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 300);
        if (this.store.fixesForFinding(findingId).length === rows && !/already (being fixed|closed)|finding is gone|dismissed/i.test(message)) {
          stopped = { reason: message, left: findingIds.slice(index) };
          break;
        }
        tried++;
        done.push(findingId);
        errors.push(message.slice(0, 200));
      }
    }
    return { committed, tried, errors, stopped, done };
  }

  /**
   * Why automatic mode leaves a finding alone, or null. It fixes each finding
   * once more at most, and never one whose last attempt says another try by
   * itself would be the same money for the same answer: it changed nothing,
   * it failed, the person cancelled it or took its commit out, or the
   * author's force-push dropped it. Every review used to try all of these
   * again — a carried finding the model could not fix was paid for at every
   * push of the author's, for as long as the pull request lived.
   */
  autoSkip(finding, fixes = null) {
    if (this.isFixing(finding.id)) return 'already being fixed';
    const attempts = this.store.fixesForFinding(finding.id);
    const last = attempts[0];
    if (attempts.filter((fix) => fix.automatic).length >= AUTO_FIX_PER_FINDING) return `fixed automatically ${AUTO_FIX_PER_FINDING} times already`;
    if (!last) {
      // Found again by a full review while its fix waits in the workshop (or after it was handed back): the same change twice.
      const cover = this.coveringFix(finding, fixes);
      if (!cover) return null;
      return cover.waiting
        ? `a fix waiting in the workshop (${String(cover.sha).slice(0, 7)}, for "${String(cover.title).slice(0, 80)}") looks like the same thing; the review read the branch without it`
        : `it looks like "${String(cover.title).slice(0, 80)}", fixed as ${String(cover.sha).slice(0, 7)} and handed back, and the review still finds it`;
    }
    if (last.state === 'NOTHING') return `the last attempt changed nothing${last.summary ? `: ${String(last.summary).split('\n')[0].slice(0, 140)}` : ''}`;
    if (last.state === 'FAILED') {
      if (/^Smart Terminal closed while this fix was running/.test(String(last.error ?? ''))) return null;
      return /^Cancel/.test(String(last.error ?? '')) ? 'its last attempt was cancelled' : `its last attempt failed: ${String(last.error ?? '').split('\n')[0].slice(0, 140)}`;
    }
    if (last.state === 'LOST') return 'the author\'s force-push took its fix off the branch — maybe on purpose';
    // Taken out because the branch moved under it (stuck) is not a verdict on the fix: automatic mode may write it again, within its limits.
    if (last.state === 'DROPPED' && !last.stuckAt) return 'its fix was taken out of the workshop';
    // Fixed, handed back, and a review still finds it: another automatic try is how fix → review → fix goes round.
    if (last.state === 'COMMITTED') return `it was fixed as ${String(last.sha ?? '').slice(0, 7)} and is still found`;
    return null;
  }

  /**
   * A committed fix on this pull request, written for another finding about the
   * same thing (`rules.sameConcern`), or null. A full review reads the PR's
   * branch, which has none of the fixes still waiting in the workshop, and
   * finds their findings again under new ids: fixing those again paid a run to
   * write the same change twice (or to answer "already done"). `waiting` says
   * whether that fix is still in the workshop or was handed back already.
   */
  coveringFix(finding, fixes = null) {
    if (!finding?.filePath) return null;
    const all = fixes ?? this.store.fixesForPr(finding.repoId, finding.prId);
    const findings = new Map();
    const read = (id) => {
      if (!findings.has(id)) findings.set(id, this.store.finding(id));
      return findings.get(id);
    };
    for (const fix of all) {
      if (fix.state !== 'COMMITTED' || !fix.sha || fix.droppedAt || fix.lostAt) continue;
      const ids = [fix.findingId, ...(fix.alsoResolves ?? [])];
      if (ids.includes(finding.id)) continue;
      const match = ids.map(read).find((other) => other && other.reviewId !== finding.reviewId && rules.sameConcern(other, finding));
      if (match) return { fixId: fix.id, sha: fix.sha, title: match.title, waiting: !fix.returnedAt };
    }
    return null;
  }

  /** What automatic fixing last did on a pull request, as the Workshop shows it; null when it never ran or was put away. */
  autoReport(repoId, prId) {
    try {
      const value = JSON.parse(this.store.pref(`auto-fix:${repoId}#${prId}`, '') || 'null');
      return value && typeof value === 'object' && !value.cleared ? value : null;
    } catch {
      return null;
    }
  }

  clearAutoReport(repoId, prId) {
    const now = this.autoReport(repoId, prId);
    if (now) this.store.setPref(`auto-fix:${repoId}#${prId}`, JSON.stringify({ ...now, cleared: true }));
  }

  /**
   * After a finished review, when the repository asked for it: the open
   * findings of that review, within limits — once per finding (`autoSkip`),
   * at most so many after one review, and no further once its fixes on this
   * pull request have cost the budget. What it did, what it left and why it
   * stopped are kept for the Workshop to show, and a stop is notified: a
   * mode that gives up in silence reads as one that found nothing to do.
   */
  async autoFix(repo, pr, review) {
    if (repo.fixMode !== 'AUTO') return 0;
    // Moved while the review ran: the old copy is not fixed (fix refuses it too).
    if (this.engine.leftBehind?.(repo)) return 0;
    const open = this.store.findingsForReview(review.id)
      .filter((finding) => !rules.closed(finding) && !finding.dismissedAt && finding.resolution !== 'RESOLVED' && finding.resolution !== 'WONT_FIX');
    if (!open.length) return 0;
    const maxRun = Math.max(1, Number(this.store.pref('fix.auto.max.per.review', '')) || AUTO_FIX_MAX_PER_REVIEW);
    const budgetPref = this.store.pref('fix.auto.budget.usd', '');
    const budget = budgetPref === '' || budgetPref == null ? AUTO_FIX_BUDGET_USD : Math.max(0, Number(budgetPref) || 0);
    const skipped = [];
    const eligible = [];
    const fixes = this.store.fixesForPr(repo.id, pr.id);
    for (const finding of open) {
      const why = this.autoSkip(finding, fixes);
      if (why) skipped.push({ id: finding.id, title: finding.title, why });
      else eligible.push(finding);
    }
    // Per review, not per call: a resume after a restart (resumeAutomatic) counts what this review already started.
    let started = fixes.filter((fix) => fix.automatic && fix.reviewId === review.id).length;
    const before = () => {
      if (started >= maxRun) return `it starts at most ${maxRun} fix(es) after one review`;
      const spent = this.store.automaticFixSpend(repo.id, pr.id);
      if (budget > 0 && spent.usd >= budget) return `its fixes on this pull request have cost $${spent.usd.toFixed(2)}, and the limit is $${budget.toFixed(2)}`;
      started++;
      return null;
    };
    const result = eligible.length ? await this.fixAll(eligible.map((finding) => finding.id), { automatic: true, before }) : { committed: 0, tried: 0, errors: [], stopped: null, done: [] };
    const byId = new Map(open.map((finding) => [finding.id, finding]));
    const left = (result.stopped?.left ?? []).map((id) => ({ id, title: byId.get(id)?.title ?? '', why: 'not reached' }));
    const report = {
      at: new Date().toISOString(),
      reviewId: review.id,
      head: review.headSha ?? pr.headSha ?? null,
      open: open.length,
      tried: result.tried,
      committed: result.committed,
      failed: result.errors.length,
      skipped,
      stopped: result.stopped ? { reason: result.stopped.reason, left } : null,
      spent: this.store.automaticFixSpend(repo.id, pr.id).usd,
      budget,
    };
    this.store.setPref(`auto-fix:${repo.id}#${pr.id}`, JSON.stringify(report));
    if (result.committed > 0) this.notify(`Automatic fixes in ${repo.name}`, `${result.committed} of ${open.length} finding(s) of PR #${pr.id} are committed in the workshop.`);
    // Left alone because of their history is said in the Workshop only: at every review it would be the same notification.
    if (result.stopped) {
      this.notify(`Automatic fixes stopped on PR #${pr.id}`, `${repo.name}: ${result.stopped.reason}. ${left.length} finding(s) were not tried; the Workshop lists them, to fix by hand.`);
    }
    this.engine.changed(repo.id, pr.id);
    return result.committed;
  }

  /**
   * Automatic fixing the app closed under (`interrupted`, read at start before
   * those rows were failed): the rest of that review's findings were never
   * tried, and nothing would take them up until the author pushed again and a
   * new review ran. Taken up once, by autoFix itself — so its limits hold
   * (per finding, per review counting what was started, the PR's budget) and
   * it only commits in the workshop. Only while that review is still the
   * pull request's latest, at the same head, the repository still on AUTO
   * and not moved. Resolves how many pull requests were taken up.
   */
  async resumeAutomatic() {
    const pending = this.interrupted ?? [];
    this.interrupted = [];
    let resumed = 0;
    for (const { repoId, prId, reviewId } of pending) {
      const repo = this.store.repo(repoId);
      const pr = repo ? this.store.pr(repoId, prId) : null;
      const review = this.store.review(reviewId);
      if (!repo || repo.fixMode !== 'AUTO' || repo.movedTo || !pr || pr.state !== 'OPEN' || !review) continue;
      if (this.store.latestDone(repoId, prId)?.id !== review.id || (review.headSha && pr.headSha && review.headSha !== pr.headSha)) continue;
      try {
        await this.autoFix(repo, pr, review);
        resumed += 1;
      } catch {
        /* said on its fixes and in the Workshop's report */
      }
    }
    return resumed;
  }

  /**
   * The workshop's fixes into the person's clone, on the same branch, and on to
   * origin with `push` (up to `upToFixId`, or all; or onto a new branch with
   * `toBranch`). Replayed on the PR's newest tip first. When the clone cannot
   * take them — the branch checked out there, or not under the fixes — `push`
   * sends them from the workshop straight to origin; without it the message
   * says why and names that way.
   */
  async giveBack(repoId, prId, { upToFixId = null, push = false, toBranch = null } = {}) {
    const { repo, dir } = this.workshopOf(repoId, prId);
    const pr = this.engine.prOrThrow(repoId, prId);
    // Replaying moves the workshop's branch: not under a fix that is writing in it, and no fix starts in it until this is done.
    return this.exclusive(repoId, prId, 'handing fixes back', () => this.giveBackNow(repo, pr, dir, { upToFixId, push, toBranch }));
  }

  async giveBackNow(repo, pr, dir, { upToFixId = null, push = false, toBranch = null } = {}) {
    const repoId = repo.id;
    const prId = pr.id;
    const waiting = this.store.pendingReturn(repoId, prId);
    if (!waiting.length) throw new Error('There are no fixes to hand back.');
    // What an interrupted run left in the tree would stop the replay; set aside when it is known to be that.
    await this.leftovers(repoId, prId, dir).catch(() => false);
    // The PR's live forge among the clone's remotes — never an archived one that sorts or stands first.
    const remote = await this.remoteOf(repo);
    if (toBranch) return this.giveBackAsBranch(repo, pr, dir, waiting, toBranch, { push, remote });
    const branch = pr.sourceBranch;
    /*
     * A PR merged or declined while its fixes waited. Pushing to its branch
     * either lands commits on a branch nobody will merge again, or — the branch
     * deleted at the merge, as it usually is — quietly creates it again outside
     * any pull request. Neither is "the fix is on the PR", so it is refused and
     * the way on is named: the fixes on a new branch, for a pull request of
     * their own.
     */
    if (push) await this.refusePushToClosed(repo, pr, remote);
    const order = waiting.map((fix) => fix.id);
    const limit = upToFixId ? order.indexOf(upToFixId) : order.length - 1;
    if (upToFixId && limit < 0) throw new Error('That fix is not waiting to be handed back.');
    /*
     * The branch may have moved since the fixes were written — the author
     * pushed. Handed back as they are, they would be refused as behind; so
     * they are replayed on the newest tip first, read from origin through the
     * clone, the same way the workshop is prepared.
     *
     * One at a time and not as a block: a fix that no longer applies is taken
     * out (named, to be written again when asked), a fix the branch already
     * has is counted as there, and the rest go. One bad commit used to hold
     * back every good one.
     */
    await this.git.fetchFrom(repo.localPath, remote.name, branch);
    const caught = await this.catchUp(repo, pr, dir);
    const summary = { stuck: this.stuckSaid(caught.stuck), already: caught.already.length, rewritten: caught.rewritten?.gone ?? 0 };
    const pending = this.store.pendingReturn(repoId, prId);
    /*
     * Up to one commit, not a pick of any three.
     *
     * Handing back pushes a branch, so what arrives is everything up to the
     * commit chosen — offering to leave an earlier one behind would be a
     * promise git cannot keep. The refspec is that commit rather than the
     * branch tip; the rest stay in the workshop and are handed back next time.
     * Chosen by where they stood before the replay, so a chosen fix that had
     * to be taken out still sends the ones under it.
     */
    const chosen = pending.filter((fix) => order.indexOf(fix.id) <= limit);
    if (!chosen.length) {
      this.engine.changed(repoId, prId);
      return { ok: true, count: 0, left: pending.length, branch, pushed: null, ...summary };
    }
    const partial = chosen.length < pending.length;
    const cutSha = chosen[chosen.length - 1].sha;
    const pushed = partial
      ? await this.git.pushRefToLocal(dir, repo.localPath, cutSha, branch)
      : await this.git.pushToLocal(dir, repo.localPath, branch);
    const want = partial ? cutSha : await this.git.branchHead(dir, branch);
    const same = want && want === (await this.git.branchHead(repo.localPath, branch));
    /*
     * Git will not move a branch that is checked out — in the clone itself or
     * in any worktree of it — and that is how people work: on the PR's branch.
     */
    const checkedOut = !pushed.ok && !same && /checked out|refusing to update/i.test(pushed.output);
    /*
     * Nor one the fixes are not on top of: after the author rewrote the branch
     * the clone's copy is still the old history (or it holds commits of the
     * person's own), and git refuses it as non-fast-forward. That is the
     * person's branch to settle; the fixes, already on the forge's tip, can go
     * to origin all the same.
     */
    const behind = !pushed.ok && !same && !checkedOut && /non-fast-forward|\[rejected\]|fetch first/i.test(pushed.output);
    const inUse = checkedOut || behind;
    if (!pushed.ok && !same && !(inUse && push)) {
      throw new Error(checkedOut
        ? `Your clone has "${branch}" checked out, so git will not update it. "Push to the PR" sends the fixes straight to origin instead; then pull in your clone.`
        : behind
          ? `Your clone's "${branch}" is not under the fixes${caught.rewritten ? ' — the author rewrote the branch (force-push) and your clone still has the old one' : ' — it holds commits the pull request has not got'} — so git will not move it. "Push to the PR" sends the fixes straight to origin instead; then bring your clone's branch up to date.`
          : pushed.output.slice(0, 300));
    }
    /*
     * And on to origin, when asked: what the person wants from the button is the
     * fix on the PR. Normally the clone's branch goes, never forced. When the
     * clone could not take the fixes, they go from the workshop straight to the
     * clone's origin URL — the clone is left as it is, and pulling brings them.
     * A refused push leaves what was handed back handed back, and says why.
     */
    let toOrigin = null;
    if (inUse) {
      const res = await this.git.pushToRemote(dir, remote.url, branch, partial ? cutSha : null);
      if (!res.ok) throw new Error(`${checkedOut ? `Your clone has "${branch}" checked out` : `Your clone's "${branch}" is not under the fixes`}, and pushing from the workshop to origin was refused too: ${res.output.slice(-300)}`);
      toOrigin = { ok: true, direct: true, ...(behind ? { cloneBehind: true } : {}) };
    }
    // In the clone or on origin, the workshop no longer holds the only copy.
    this.store.markReturned(chosen.map((fix) => fix.id));
    if (push && !inUse) {
      const res = await this.git.pushBranch(repo.localPath, branch, remote.name);
      toOrigin = res.ok ? { ok: true } : { ok: false, output: res.output.slice(-300) };
    }
    /*
     * The forge has these commits now: written in the workshop's record of the
     * forge's branch, so a force-push that later takes them off is seen as
     * taking them off (the commits under the fork point) rather than as the
     * workshop holding commits of its own the branch has not got.
     */
    if (toOrigin?.ok && want) await this.git.run(dir, ['update-ref', '-m', 'pushed from the workshop', headRef(branch), want]);
    this.engine.changed(repoId, prId);
    return { ok: true, count: chosen.length, left: pending.length - chosen.length, branch, remote: remote.name, pushed: toOrigin, ...summary };
  }

  /**
   * The waiting fixes on a new branch of their own — the way on when the PR they
   * were written for was merged or declined meanwhile. The branch is the
   * workshop's as it stands (the PR's code with the fixes on top), created in
   * the person's clone and, when asked, on origin; never over an existing
   * branch, so nobody's work is moved. From there it is an ordinary branch to
   * open a pull request for.
   */
  async giveBackAsBranch(repo, pr, dir, waiting, toBranch, { push = false, remote = null } = {}) {
    const forge = remote ?? (await this.remoteOf(repo));
    const name = String(toBranch ?? '').trim();
    if (!name || name.startsWith('-') || name.includes(':') || !(await this.git.run(dir, ['check-ref-format', '--branch', name])).ok) {
      throw new Error(`"${name.slice(0, 80)}" is not a branch name git accepts.`);
    }
    if (name === pr.sourceBranch) throw new Error(`That is the PR's own branch. Pick a new name.`);
    if (await this.git.branchHead(repo.localPath, name)) throw new Error(`Your clone already has a branch "${name}". Pick another name: an existing branch is never moved from here.`);
    if (push && (await this.git.run(repo.localPath, ['ls-remote', '--exit-code', '--heads', forge.name, name])).ok) {
      throw new Error(`${forge.name} already has a branch "${name}". Pick another name.`);
    }
    const head = await this.git.branchHead(dir, pr.sourceBranch);
    if (!head) throw new Error('The workshop has no branch to take the fixes from.');
    /*
     * A merged PR's code is in its target already — as the same commits, or,
     * after a squash, as one new commit. A branch made from the PR's code then
     * carries the PR's original commits too, and its pull request shows them
     * all again (and, after a squash, conflicts with the squash). So for a
     * merged PR only what the workshop added goes, put on the target as it is
     * now; when that cannot be done cleanly the branch is the PR's code with
     * the fixes, as before, and the answer says which.
     */
    const onTarget = pr.state === 'MERGED' ? await this.fixesOnTarget(repo, pr, dir, head, forge.name) : null;
    const tip = onTarget?.sha ?? head;
    const made = await this.git.pushRefToLocal(dir, repo.localPath, tip, name);
    if (!made.ok) throw new Error(`Could not create "${name}" in your clone: ${made.output.slice(-300)}`);
    this.store.markReturned(waiting.map((fix) => fix.id));
    let pushed = null;
    if (push) {
      const res = await this.git.pushBranch(repo.localPath, name, forge.name);
      pushed = res.ok ? { ok: true } : { ok: false, output: res.output.slice(-300) };
    }
    this.engine.changed(repo.id, pr.id);
    return { ok: true, count: waiting.length, left: 0, branch: name, remote: forge.name, newBranch: true, base: pr.targetBranch, from: onTarget?.sha ? 'target' : 'pr', fromNote: onTarget?.why ?? null, pushed, stuck: [], already: 0 };
  }

  /**
   * The workshop's own commits — those above the head the PR was merged with —
   * picked onto the target branch as origin has it, in a detached HEAD so the
   * workshop's branch is not moved. Returns the new tip, or why it could not.
   */
  async fixesOnTarget(repo, pr, dir, head, remote = 'origin') {
    const target = pr.targetBranch;
    if (!target) return { sha: null, why: 'The PR names no target branch.' };
    if (await this.git.isDirty(dir)) return { sha: null, why: 'The workshop has uncommitted changes.' };
    await this.git.fetchFrom(repo.localPath, remote, target);
    const targetRef = `refs/remotes/pr-target/${target}`;
    if (!(await this.git.run(dir, ['fetch', 'origin', `+refs/remotes/${remote}/${target}:${targetRef}`])).ok) return { sha: null, why: `Could not read ${target}.` };
    // What was merged: the PR's head as the forge said, or the last tip the workshop read.
    let merged = null;
    for (const candidate of [pr.headSha, headRef(pr.sourceBranch)]) {
      const sha = candidate ? await this.git.revParse(dir, candidate) : null;
      if (sha && (await this.git.isAncestor(dir, sha, head))) { merged = sha; break; }
    }
    /*
     * The author pushed again after the workshop last read the branch (the
     * merged head is not under the fixes), or rewrote it: where the workshop
     * left the forge's branch — the fork point of its reflog — is still the
     * line between theirs and ours. Without it every such PR fell back to a
     * branch carrying the PR's commits again.
     */
    if (!merged) merged = await this.git.forkPoint(dir, headRef(pr.sourceBranch), pr.sourceBranch);
    if (!merged) return { sha: null, why: 'The workshop does not know which commit was merged.' };
    const own = (await this.git.ownCommits(dir, merged, head)) ?? [];
    if (!own.length) return { sha: null, why: 'The workshop has nothing above what was merged.' };
    for (const sha of own) {
      if ((await this.git.parentsOf(dir, sha)).length > 1) return { sha: null, why: `${sha.slice(0, 7)} is a merge.` };
    }
    const branch = await this.git.currentBranch(dir);
    if (!(await this.git.run(dir, ['checkout', '-q', '--detach', targetRef])).ok) return { sha: null, why: `Could not start from ${target}.` };
    try {
      for (const sha of own) {
        const picked = await this.git.run(dir, ['cherry-pick', '--allow-empty', '--keep-redundant-commits', sha]);
        if (!picked.ok) {
          await this.git.run(dir, ['cherry-pick', '--abort']);
          return { sha: null, why: `${sha.slice(0, 7)} does not apply on ${target} as it is now.` };
        }
        // Changing nothing there: the target is not the code the fix was written on (or has it already) — not a branch worth opening.
        if ((await this.git.treeOf(dir, 'HEAD')) === (await this.git.treeOf(dir, 'HEAD^')) && (await this.git.treeOf(dir, sha)) !== (await this.git.treeOf(dir, `${sha}^`))) {
          return { sha: null, why: `${sha.slice(0, 7)} changes nothing on ${target}.` };
        }
      }
      return { sha: await this.git.head(dir), why: null };
    } finally {
      await this.git.run(dir, ['reset', '-q', '--hard']);
      await this.git.run(dir, ['checkout', '-q', branch || pr.sourceBranch]);
    }
  }

  /**
   * The workshop deleted. Refuses while fixes are waiting to be handed back —
   * the workshop holds the only copy of them — unless `force`, which drops them
   * with it; refuses either way while anything runs or moves in it.
   */
  /**
   * Fixes left in the workshop of a pull request that merged or closed
   * without them, which its target already has: every file such a fix
   * writes is on the target with the very same content — under the same
   * path, or under another for a rename (the plan renumbering a migration at
   * its turn did the same move) — and every file it takes away is gone from
   * it. Handing those back on a new branch would add the change twice (a
   * migration under two numbers), so they are dropped, without reopening
   * their findings: the target settles them. The workshop goes once nothing
   * is left in it. A fix that does anything the target lacks stays, for a
   * person to put on a new branch or discard.
   */
  async dropSettledLeftovers(repoId, prId) {
    const repo = this.engine.requireRepo(repoId);
    const pr = this.store.pr(repoId, prId);
    if (!pr || pr.state === 'OPEN' || !pr.targetBranch) return { dropped: [], kept: 0 };
    const pending = this.store.pendingReturn(repoId, prId).filter((fix) => fix.sha);
    if (!pending.length || this.busyWith(repoId, prId)) return { dropped: [], kept: pending.length };
    const dir = this.dirFor(repo, prId);
    if (!fs.existsSync(dir) || !this.git.isRepo(dir)) return { dropped: [], kept: pending.length };
    const fetched = await this.engine.inClone(repo.localPath, () => this.engine.fetchLive(repo, pr.targetBranch)).catch(() => null);
    if (!fetched?.ok) return { dropped: [], kept: pending.length };
    const listed = await this.git.run(repo.localPath, ['ls-tree', '-r', '-z', `${fetched.remote}/${pr.targetBranch}`]);
    if (!listed.ok) return { dropped: [], kept: pending.length };
    const onTarget = new Map();
    const blobs = new Set();
    for (const entry of listed.stdout.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const blob = entry.slice(0, tab).split(' ')[2];
      onTarget.set(entry.slice(tab + 1), blob);
      blobs.add(blob);
    }
    const dropped = [];
    for (const fix of pending) {
      const raw = await this.git.run(dir, ['diff-tree', '-r', '-M', '-z', '--no-commit-id', '--raw', `${fix.sha}^`, fix.sha]);
      if (!raw.ok) continue;
      const parts = raw.stdout.split('\0');
      if (parts[parts.length - 1] === '') parts.pop();
      let settled = parts.length > 0;
      for (let i = 0; i < parts.length && settled;) {
        const meta = parts[i++].replace(/^:/, '').split(' ');
        const status = meta[4]?.[0];
        const blob = meta[3];
        const first = parts[i++];
        const second = status === 'R' || status === 'C' ? parts[i++] : null;
        if (status === 'D') settled = !onTarget.has(first);
        else if (status === 'R') settled = blobs.has(blob) && !onTarget.has(first);
        else if (status === 'C') settled = blobs.has(blob);
        else settled = onTarget.get(first) === blob;
        if (second == null && (status === 'R' || status === 'C')) settled = false;
      }
      if (!settled) continue;
      this.store.dropFix(fix.id);
      dropped.push(fix);
    }
    const kept = pending.length - dropped.length;
    if (dropped.length && !kept) await this.discard(repoId, prId).catch(() => null);
    if (dropped.length) this.engine.changed(repoId, prId);
    return { dropped, kept };
  }

  async discard(repoId, prId, { force = false } = {}) {
    const repo = this.engine.requireRepo(repoId);
    const dir = this.dirFor(repo, prId);
    if (!fs.existsSync(dir)) return { ok: true };
    /*
     * A fix running in there is using this directory as its working tree, and
     * `force` is about the fixes waiting to be handed back, not about pulling
     * the floor out from under a run in progress. Deleting it mid-run killed
     * the run, failed the fix, and threw away work already written to disk —
     * so this one is refused either way.
     */
    const busy = this.busyWith(repoId, prId);
    if (busy) throw new Error(busy);
    const pending = this.store.pendingReturn(repoId, prId);
    if (!force && pending.length) {
      throw new Error(`${pending.length} fix(es) have not been handed back. Hand them back before discarding, or discard them with the workshop.`);
    }
    /*
     * What was set aside in the workshop's stash — a failed attempt's edits, or
     * changes typed in its terminal and moved out of the way with "Set the
     * changes aside" — was promised to be kept, and deleting the workshop
     * deleted it. Written out as patches first, next to the workshops.
     */
    let keptAside = [];
    if (this.git.isRepo(dir)) {
      const dest = path.join(path.dirname(this.root), 'set-aside', `${path.basename(dir)}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      keptAside = await this.git.exportStash(dir, dest).catch(() => []);
    }
    // Asked again: writing the patches out took a while, and a fix may have been pressed meanwhile.
    const busyNow = this.busyWith(repoId, prId);
    if (busyNow) throw new Error(busyNow);
    removeScratch(dir, { roots: [this.root, ...this.legacyRoots], repos: this.store.repos() });
    /*
     * Discarded with fixes in it, those fixes are gone with their commits — the
     * same as taking each one out. Left as they were, they still counted as
     * waiting to be handed back (from a workshop that no longer exists), and
     * their findings stayed resolved by commits nobody has.
     */
    for (const fix of pending) {
      this.store.dropFix(fix.id);
      this.reopenFor(fix);
    }
    this.engine.changed(repoId, prId);
    return { ok: true, dropped: pending.length, ...(keptAside.length ? { keptAside: path.dirname(keptAside[0]), keptAsideCount: keptAside.length } : {}) };
  }

  /**
   * The workshop's uncommitted changes moved out of the way so fixes can run
   * again: into its git stash, where they can still be read or popped — the
   * answer to "the workshop has uncommitted changes" that needs no terminal.
   */
  async setAside(repoId, prId) {
    const { dir } = this.workshopOf(repoId, prId);
    return this.exclusive(repoId, prId, 'setting changes aside', async () => {
      const moved = await this.git.setAside(dir, 'Set aside from the Code Reviewer');
      this.engine.changed(repoId, prId);
      return { ok: true, setAside: moved };
    });
  }

  /**
   * Refuses a push to the pull request's branch once the pull request is
   * merged or declined, or its branch is gone from the forge: either lands
   * commits on a branch nobody will merge again, or — the branch deleted at
   * the merge, as it usually is — quietly creates it again outside any pull
   * request. The way on is named: the fixes on a new branch of their own.
   */
  async refusePushToClosed(repo, pr, remote) {
    const branch = pr.sourceBranch;
    const closed = pr.state && pr.state !== 'OPEN' ? pr.state.toLowerCase() : null;
    const gone = !closed && (await this.git.run(repo.localPath, ['ls-remote', '--exit-code', '--heads', remote.name, branch])).code === 2;
    if (gone) await this.engine.loadPr(repo.id, pr.id).catch(() => null);
    if (!closed && !gone) return;
    const now = this.store.pr(repo.id, pr.id)?.state;
    const said = closed || (now && now !== 'OPEN' ? now.toLowerCase() : null);
    throw new Error(`${said ? `PR #${pr.id} was ${said}` : `${remote.name} no longer has "${branch}"`}${said && gone ? ` and "${branch}" is gone from ${remote.name}` : ''}, so the fixes cannot go to it: pushing would ${gone ? 'create the branch again outside any pull request' : 'put them on a branch nobody will merge'}. Put them on a new branch instead and open a pull request for it.`);
  }

  /** The person's clone to origin, never forced: if the remote moved, git refuses, and that is right. Never to a closed pull request's branch. */
  async push(repoId, prId) {
    const repo = this.engine.requireRepo(repoId);
    const pr = this.engine.prOrThrow(repoId, prId);
    const remote = await this.remoteOf(repo);
    await this.refusePushToClosed(repo, pr, remote);
    const result = await this.git.pushBranch(repo.localPath, pr.sourceBranch, remote.name);
    this.engine.changed(repoId, prId);
    if (!result.ok) throw new Error(result.output.slice(-240) || 'git push failed.');
    return { ok: true, output: result.output.slice(-240) };
  }

  /**
   * Every open PR of a repository with fixes in its workshop, looked at after
   * the list was read: see watchPr. Not awaited by the read (sweepBranches
   * starts it after the conflict sweep, whose fetch it reuses); one PR after
   * another, never failing the read; one sweep per repository at a time — a
   * read while one runs is answered by that one.
   */
  watch(repoId) {
    const running = this.watching.get(repoId);
    if (running) return running;
    const sweep = this.watchAll(repoId).finally(() => this.watching.delete(repoId));
    this.watching.set(repoId, sweep);
    return sweep;
  }

  async watchAll(repoId) {
    const repo = this.store.repo(repoId);
    if (!repo?.localPath || repo.movedTo) return [];
    const open = this.store.prs(repoId, { states: ['OPEN'] });
    const holding = this.store.prsWithFixes(repoId);
    const looked = open.filter((pr) => holding.has(Number(pr.id)));
    // What was kept about PRs that no longer hold a fix (closed, every fix taken out) goes with them.
    this.store.dropPrefsExcept(`fix-watch:${repoId}#`, looked.map((pr) => `fix-watch:${repoId}#${pr.id}`));
    for (const key of [...this.watched.keys()]) if (key.startsWith(`${repoId}#`) && !looked.some((pr) => key === `${repoId}#${pr.id}`)) this.watched.delete(key);
    const out = [];
    for (const pr of looked) {
      const seen = await this.watchPr(repo, pr).catch(() => null);
      if (seen) out.push({ prId: pr.id, ...seen });
    }
    return out;
  }

  /**
   * Whether the PR's branch moved under its workshop, asked without a run.
   *
   * A force-push that took pushed fixes off the branch, or a push under fixes
   * still waiting, was only found when the workshop was next used — a fix or a
   * hand-back days later — and until then the board said nothing and the
   * thread still read "fixed". Here, when the list shows a new head: the tip
   * fetched into the workshop's `pr-head` ref (as catchUp does), pushed fixes
   * it lost marked LOST and said at once (lostToRewrite), waiting ones flagged
   * as needing to go on the new code, and handed-back ones not yet on the PR
   * named. Nothing of the workshop's branch is moved.
   *
   * What it costs, since it runs on every read of every list: nothing at all
   * while the PR's head and its fixes are what the last look answered for
   * (kept across restarts, see recall); no network unless the clone's copy of
   * the branch is behind the forge's head; and nothing while anything is
   * queued or running in the workshop — that run catches up itself, and the
   * look is not put in the PR's queue to wait behind it.
   */
  async watchPr(repo, pr) {
    const key = `${repo.id}#${pr.id}`;
    const fixes = this.liveFixes(repo.id, pr.id);
    if (!fixes.length || pr.state !== 'OPEN' || !pr.sourceBranch || /^[-+]|:/.test(pr.sourceBranch)) {
      this.forget(repo.id, pr.id);
      return null;
    }
    const dir = this.dirFor(repo, pr.id);
    if (!this.git.isRepo(dir)) return null;
    const sig = watchSig(fixes);
    const headNow = pr.headSha ?? null;
    const before = this.recall(repo.id, pr.id);
    // A look that could not reach the forge's head (a fetch refused, a fork's branch) is asked again, but not on every read.
    const missed = this.missed.get(key);
    const retry = Boolean(missed) && missed.head === headNow && Date.now() - missed.at >= WATCH_RETRY_MS;
    if (!retry && before && before.head === headNow && before.sig === sig) return before;
    if (!retry && missed && missed.head === headNow && missed.sig === sig) return before;
    if (this.busyWith(repo.id, pr.id) || this.queues.has(key)) return before;
    const miss = () => {
      this.missed.set(key, { head: headNow, sig, at: Date.now() });
      return before;
    };
    return this.serial(key, async () => {
      const branch = pr.sourceBranch;
      // The clone's copy of the branch is what the workshop reads; brought to the forge's head first when it is behind.
      // Bitbucket names heads by a short hash: the same commit when either starts with the other.
      const same = (a, b) => Boolean(a && b) && (String(a).startsWith(b) || String(b).startsWith(a));
      const remote = (await this.remoteOf(repo).catch(() => null))?.name;
      if (!remote) return miss();
      let cloneTip = await this.git.revParse(repo.localPath, `refs/remotes/${remote}/${branch}`);
      if (headNow && !same(cloneTip, headNow)) {
        await this.engine.inClone(repo.localPath, () => this.git.fetchFrom(repo.localPath, remote, branch)).catch(() => null);
        cloneTip = await this.git.revParse(repo.localPath, `refs/remotes/${remote}/${branch}`);
      }
      const read = await this.readTip(dir, remote, branch);
      if (!read?.tip || !read.head) return miss();
      const { tipRef, tip, head } = read;
      const under = await this.git.rewrittenUnder(dir, tipRef, branch);
      const lost = under.gone.length ? await this.lostToRewrite(repo, pr, dir, under.gone, tipRef) : [];
      const live = this.liveFixes(repo.id, pr.id);
      const waiting = live.filter((fix) => !fix.returnedAt);
      /*
       * Handed back: on the PR, or still only in the clone. Once on the PR a
       * fix stays there unless a force-push takes it off — and that is lost,
       * asked above — so only the ones not seen there yet are asked again.
       */
      const onPr = [];
      const unpushed = [];
      for (const fix of live.filter((one) => one.returnedAt)) {
        const there = (before?.onPr?.includes(fix.id) && !under.gone.includes(fix.sha))
          || (await this.git.isAncestor(dir, fix.sha, tip)) || (await this.git.changeKept(dir, tipRef, fix.sha));
        (there ? onPr : unpushed).push(fix.id);
      }
      /*
       * The waiting fixes stand on old code when the tip has something the
       * workshop's branch has not (a push, a rewrite) — or when the author
       * took commits off (reset back, force-push): the tip is then under the
       * workshop's head, and handing back would put the dropped commits on
       * the PR again.
       */
      const moved = waiting.length > 0 && (under.gone.length > 0 || !(await this.git.isAncestor(dir, tip, head)));
      const seen = {
        head: headNow,
        sig: watchSig(live),
        at: new Date().toISOString(),
        tip,
        moved,
        rewritten: moved ? under.gone.length : 0,
        onPr,
        unpushed,
      };
      this.remember(repo.id, pr.id, seen);
      // Said once per new tip: the fixes waiting stand on code the PR no longer has, and a force-push is not seen in a list.
      if (moved && under.gone.length && !(before?.moved && before.tip === tip)) {
        this.notify(`PR #${pr.id} in ${repo.name} was rewritten under its fixes`, `A force-push on ${branch} went under ${waiting.length} fix(es) waiting in the workshop. Put them on the new code from the Fixes list or the workshop before they go.`);
      }
      const landed = await this.sayLanded(repo, pr, live.filter((fix) => onPr.includes(fix.id)), tip);
      /*
       * Asked again in a while, though head and fixes are what this look
       * answered for: when it answered for an older tip than the forge's, or
       * when a "now on the branch" it owes the thread could not be posted —
       * that used to wait for the author's next push.
       */
      const owed = this.liveFixes(repo.id, pr.id).some((fix) => onPr.includes(fix.id) && fix.replyId && !fix.landedId && !fix.correctionId);
      if ((headNow && !same(cloneTip, headNow)) || owed) this.missed.set(key, { head: headNow, sig: seen.sig, at: Date.now() });
      else this.missed.delete(key);
      if (!before || before.moved !== seen.moved || before.tip !== seen.tip || before.sig !== seen.sig || String(before.unpushed) !== String(seen.unpushed) || lost.length || landed) this.engine.changed(repo.id, pr.id);
      return seen;
    });
  }

  /** The fixes whose commits a look at the branch answers for: committed, not taken out (waiting or handed back). */
  liveFixes(repoId, prId) {
    return this.store.fixesForPr(repoId, prId).filter((fix) => fix.state === 'COMMITTED' && fix.sha && !fix.droppedAt);
  }

  /**
   * What the last look at a PR's branch found, from memory or, after a
   * restart, from where it was kept: a "moved under the fixes" seen yesterday
   * is still true this morning, and is not asked of git again until the head
   * or the fixes change.
   */
  recall(repoId, prId) {
    const key = `${repoId}#${prId}`;
    if (!this.watched.has(key)) {
      let kept = null;
      try {
        kept = JSON.parse(this.store.pref(`fix-watch:${key}`, '') || 'null');
      } catch {
        kept = null;
      }
      this.watched.set(key, kept);
    }
    return this.watched.get(key);
  }

  remember(repoId, prId, seen) {
    this.watched.set(`${repoId}#${prId}`, seen);
    this.store.setPref(`fix-watch:${repoId}#${prId}`, JSON.stringify(seen));
  }

  forget(repoId, prId) {
    const key = `${repoId}#${prId}`;
    if (this.watched.get(key) === null) return;
    this.watched.set(key, null);
    this.store.setPref(`fix-watch:${key}`, null);
  }

  /**
   * The waiting fixes put on the PR's newest tip now, without handing them
   * back: what a hand-back does first, as a step of its own, so "the PR moved
   * under the fixes" has a way on that pushes nothing and costs nothing. A fix
   * that no longer applies is taken out and its finding opened again — and
   * left there: writing it again is a run, started only when someone presses
   * "Write it again" (refixLost) or Fix on the finding.
   */
  async replay(repoId, prId) {
    const { repo, dir } = this.workshopOf(repoId, prId);
    const pr = this.engine.prOrThrow(repoId, prId);
    if (pr.state && pr.state !== 'OPEN') throw new Error(`PR #${prId} is ${String(pr.state).toLowerCase()}: its branch is no place for the fixes. Put them on a new branch instead.`);
    return this.exclusive(repoId, prId, 'putting the fixes on the new code', async () => {
      const waiting = this.store.pendingReturn(repoId, prId);
      if (!waiting.length) throw new Error('There are no fixes waiting in the workshop.');
      await this.leftovers(repoId, prId, dir).catch(() => false);
      const { name: remote } = await this.remoteOf(repo);
      await this.engine.inClone(repo.localPath, () => this.git.fetchFrom(repo.localPath, remote, pr.sourceBranch)).catch(() => null);
      const lines = [];
      const caught = await this.catchUp(repo, pr, dir, (line) => lines.push(line));
      // Asked again at the next read, on the branch as it is now.
      this.forget(repoId, prId);
      this.engine.changed(repoId, prId);
      return {
        ok: true,
        tip: caught.tip ?? null,
        waiting: this.store.pendingReturn(repoId, prId).length,
        stuck: this.stuckSaid(caught.stuck),
        already: caught.already.length,
        rewritten: caught.rewritten?.gone ?? 0,
        lost: caught.lost?.length ?? 0,
        log: lines,
      };
    });
  }

  /**
   * What watchPr last saw, while it still describes the workshop: a fix
   * committed, handed back or taken out since makes it an answer about other
   * fixes, and it is not shown until the next read asks again.
   */
  seen(repoId, prId) {
    const seen = this.recall(repoId, prId);
    if (!seen) return null;
    return seen.sig === watchSig(this.liveFixes(repoId, prId)) ? seen : null;
  }

  /** Where this PR's fixes stand, for the board: see fixStanding. */
  standing(repoId, pr, fixes = null) {
    return fixStanding({
      pr,
      fixes: fixes ?? this.store.fixesForPr(repoId, pr.id),
      watch: this.seen(repoId, pr.id),
      findingOpen: (findingId) => {
        const finding = this.store.finding(findingId);
        return Boolean(finding) && !rules.closed(finding) && !finding.dismissedAt;
      },
      running: this.running().some((run) => run.repoId === repoId && String(run.prId) === String(pr.id)),
    });
  }

  workshopState(repo, prId) {
    const dir = this.dirFor(repo, prId);
    const seen = this.seen(repo.id, prId);
    return {
      dir,
      exists: fs.existsSync(dir),
      pendingReturn: this.store.pendingReturn(repo.id, prId).length,
      // The PR's branch moved under the fixes waiting (seen when the list was read): they are on old code until replayed.
      moved: seen?.moved ? { tip: seen.tip, rewritten: seen.rewritten, at: seen.at } : null,
      // Handed back to the clone and not on the PR: pushing the clone is what is left.
      unpushed: seen?.unpushed?.length ?? 0,
      brief: this.brief(repo.id, prId),
      depth: this.defaultDepth(repo.id),
      depths: Object.entries(rules.FIX_DEPTHS).map(([key, depth]) => ({ key, label: depth.label, blurb: depth.blurb, model: this.modelFor(repo, key) })),
      presets: this.presets(),
      // What automatic fixing did after the last review, and what it left: only when it left something.
      auto: (() => {
        const report = this.autoReport(repo.id, prId);
        return report && (report.stopped || report.skipped?.length || report.failed) ? report : null;
      })(),
    };
  }
}

module.exports = { FixEngine, fixStanding, pickRemote, forgeRemoteOf, strayFiles, strayFilesIn, setStraysAside, CHECK_TIMEOUT, AUTO_FIX_MAX_PER_REVIEW, AUTO_FIX_BUDGET_USD };
