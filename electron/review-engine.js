'use strict';

const rules = require('./review-rules');
const prompts = require('./review-prompts');
const { forgeName } = require('./review-forge');
const { liveForgeRemote } = require('./review-git');

/**
 * Code Reviewer: the reviewer itself — loading PRs, running reviews, publishing.
 *
 * Everything outside is handed in (store, forge, git, claude runner, a notifier
 * and an event sink), which is what lets the tests drive a whole review with a
 * fake CLI and a fake forge.
 *
 * The invariants it keeps, from the app it clones:
 *
 * - **Nothing is published on its own.** A review is a draft until a person
 *   publishes it. The one exception here is reply mode AUTO, which is opt-in per
 *   repository and warned about where it is chosen.
 * - **A review is read-only.** `dontAsk` with a whitelist of reading tools and
 *   read-only git; Edit, Write, WebFetch and WebSearch denied.
 * - **A review that used no tool did not read the diff.** The model sometimes
 *   answers "I cannot access the diff" without having tried, with no permission
 *   denial to show for it. That run is failed, not finished — otherwise an
 *   apology is saved as a publishable review.
 */

const PR_TTL = 60 * 1000;
/** The after-list round runs at least this often even when no open pull request moved (see branchesMoved). */
const BRANCH_ROUND_MS = 10 * 60 * 1000;

/** How long an answer about merging is trusted while nothing about the PR has changed: the target branch moves on its own. */
const CONFLICTS_TTL = 10 * 60 * 1000;

/** Never asked, asked before the newest commits, or asked long enough ago that the target may have moved. */
function conflictsWantChecking(pr, at = Date.now()) {
  if (!pr) return false;
  if (!pr.conflictsAt) return true;
  const checked = Date.parse(pr.conflictsAt);
  if (!Number.isFinite(checked)) return true;
  if (pr.updatedOn && Date.parse(pr.updatedOn) > checked) return true;
  // The forge names a head the answer was not worked out for: somebody pushed (updatedOn can lag, or not move on a force-push).
  if (conflictsHeadMoved(pr)) return true;
  if (forgeChangedSince(pr, checked)) return true;
  return at - checked > CONFLICTS_TTL;
}

/**
 * The forge changed its answer about merging after ours was worked out, on
 * the same head, and now says the opposite. That is the target moving: the
 * head did not change and Forgejo does not touch `updated_at`, so the sweep
 * waited out the ten minutes while Forgejo already said "cannot merge" — and
 * "Conflicts now" came that late. Asked once per change: the forge's answer
 * is stored with the moment it changed (keepForgeMerge), and our next answer
 * is newer than that.
 */
function forgeChangedSince(pr, checked) {
  const kept = pr?.forgeMergeKept;
  const ours = Array.isArray(pr?.conflicts) ? pr.conflicts : null;
  if (!kept?.said || !kept.at || ours === null) return false;
  const head = String(pr.headSha ?? '');
  const then = String(kept.headSha ?? '');
  if (head && then && !head.startsWith(then) && !then.startsWith(head)) return false;
  if (!(Date.parse(kept.at) > checked)) return false;
  return (kept.said !== 'clean') !== (ours.length > 0);
}

/** Whether the branch's head, as the forge last said, is past the commit the merge answer was worked out for. Short hashes allowed. */
function conflictsHeadMoved(pr) {
  const now = String(pr?.headSha ?? '');
  const then = String(pr?.conflictsShas?.source ?? '');
  return Boolean(now && then) && !now.startsWith(then) && !then.startsWith(now);
}

/** How long a finished build's answer is trusted on the same head: a re-run, or a check that reports late, changes it. */
const CHECKS_TTL = 10 * 60 * 1000;
/** How soon a running build is asked about again. */
const CHECKS_PENDING_TTL = 60 * 1000;
/** How many builds one refresh of the list reads, at most: one call each (two on GitHub), and the rest wait for the next. */
const CHECKS_PER_SWEEP = 8;
/** How long after "Re-run" a build that still reads red is asked about again (each minute): the CI takes a moment to say it started. */
const RERUN_WATCH = 5 * 60 * 1000;
/** When the forge disagrees with our merge answer, opening the pull request asks again unless ours is this fresh. */
const FORGE_DISAGREE_RECHECK = 60 * 1000;
/**
 * How many pairs of open pull requests one sweep asks "would these two
 * conflict once one of them merges" — two `merge-tree` and a `commit-tree`
 * each, in the clone, no network. Answers are kept per commit triple, so a
 * board where nothing moved asks nothing; the rest wait for the next sweep.
 */
const PREDICT_PAIRS = 12;
/** How long what a target branch requires (approvals, checks, who may merge) is trusted: it is configuration, and rarely moves. */
const MERGE_RULES_TTL = 10 * 60 * 1000;
/** How many pull requests one refresh reads the stances of, at most (one or two calls each), and how soon one is asked again. */
const STANCES_PER_SWEEP = 4;
const STANCES_TTL = 10 * 60 * 1000;
/** How old the stances of a pull request nothing holds may get: a forge may not move `updatedOn` for a review. */
const STANCES_QUIET_TTL = 30 * 60 * 1000;
/** How soon "can it merge?" asked from outside the panel (Teams) reads the pull request again rather than answering from what is kept. */
const MERGE_FACTS_TTL = 60 * 1000;
/** How much of the failed builds' logs "Fix the build" hands the workshop, in all and per check: a task holds 8000 characters. */
const BUILD_LOG_BUDGET = 5500;
const BUILD_LOG_EACH = 3000;
/**
 * After a merge, the target's build of the merge commit: first asked a minute
 * after, then every few minutes, a bounded number of times and for a bounded
 * while — a CI that never reports, or reports late, is not watched for ever.
 */
const AFTER_MERGE_FIRST = 60 * 1000;
const AFTER_MERGE_GAP = 4 * 60 * 1000;
const AFTER_MERGE_READS = 10;
const AFTER_MERGE_WINDOW = 90 * 60 * 1000;
/** A pull request opened here and found merged elsewhere is watched after its merge only when it closed this recently: an old merge's target is long past it. */
const SEEN_MERGED_RECENT = 6 * 60 * 60 * 1000;

/**
 * Whether the target's build after a merge is worth asking about now: still
 * watched (running, not reported yet, or red — a re-run may turn it green),
 * within its reads and its time, and not asked a moment ago.
 */
function afterMergeWants(watch, at = Date.now()) {
  if (!watch || watch.done || !['WATCHING', 'RED'].includes(watch.state)) return false;
  const since = at - (Date.parse(watch.mergedAt ?? '') || 0);
  if ((watch.reads ?? 0) >= AFTER_MERGE_READS || since > AFTER_MERGE_WINDOW) return false;
  if (!watch.readAt) return since >= AFTER_MERGE_FIRST;
  return at - (Date.parse(watch.readAt) || 0) >= AFTER_MERGE_GAP;
}

/**
 * Whether the build of an open pull request is worth asking about now: never
 * read, read for an older head, still running a minute ago, or finished long
 * enough ago that a re-run may have changed it. Ranked, so the sweep reads
 * the ones that know least first: 3 never read or another head, 2 running,
 * 1 old, 0 no.
 */
function checksWantReading(pr, at = Date.now()) {
  if (!pr || pr.state !== 'OPEN' || !pr.headSha) return 0;
  const build = pr.checks;
  if (!build || build.headSha !== pr.headSha) return 3;
  const age = at - Date.parse(build.at ?? '');
  if (!Number.isFinite(age)) return 3;
  if (build.state === 'PENDING') return age > CHECKS_PENDING_TTL ? 2 : 0;
  // Asked to run again from here: watched like a running one until it says so, or for a few minutes.
  const rerun = Date.parse(build.rerunAt ?? '');
  if (build.state === 'FAILED' && Number.isFinite(rerun) && at - rerun < RERUN_WATCH) return age > CHECKS_PENDING_TTL ? 2 : 0;
  return age > CHECKS_TTL ? 1 : 0;
}

/**
 * Whether the stored stances of a pull request still say how it stands: read
 * against the last change the forge shows for it now, and for its head. A
 * review, an approval or a push moves the forge's `updatedOn`; until the
 * stances are read again they are not judged on the board — an approval
 * given since would make "approvals missing" a lie.
 */
function stancesCurrent(pr) {
  const basis = pr?.stancesBasis;
  if (!basis?.updatedOn || !pr.updatedOn || !pr.headSha) return false;
  return basis.updatedOn === pr.updatedOn && basis.headSha === pr.headSha;
}

/** Whether a target's rules make people's stances part of whether it merges. */
function stancesMatter(rules) {
  return Boolean(rules && (rules.requiredApprovals > 0 || rules.blockOnChangesRequested || rules.blockOnReviewRequests));
}

const REPLY_SLOTS = 3;
/*
 * How many reviews may be reading at once.
 *
 * Several, because waiting for one pull request before looking at the next is
 * the slowest possible way to get through a morning's queue and there is
 * nothing about a review that needs the others to be finished. Not unbounded,
 * because each one is a `claude -p` of its own: ten at once is ten processes,
 * ten accounts' worth of usage, and a laptop that stops being usable for the
 * work the reviews are about. Anything past this waits its turn rather than
 * being refused.
 */
const REVIEW_SLOTS = 4;

/** Work in progress, by key, told to every panel as it changes. */
class Activity {
  constructor(emit) {
    this.emit = emit;
    this.runs = new Map();
  }

  start(key, info) {
    const run = { key, lines: [], startedAt: Date.now(), ...info };
    this.runs.set(key, run);
    this.emit({ type: 'activity', run: this.view(run) });
    return run;
  }

  line(key, text) {
    const run = this.runs.get(key);
    if (!run || !text) return;
    run.lines.push(String(text));
    if (run.lines.length > 200) run.lines.splice(0, run.lines.length - 200);
    this.emit({ type: 'activity', run: this.view(run) });
  }

  patch(key, fields) {
    const run = this.runs.get(key);
    if (!run) return;
    Object.assign(run, fields);
    // Cancelled before its process existed: the process is stopped the moment it does.
    if (fields.handle && run.cancelled) fields.handle.cancel();
    this.emit({ type: 'activity', run: this.view(run) });
  }

  /**
   * Stop a run, whatever it is doing. A process that exists is killed; a run
   * still fetching, planning or waiting for the workshop is marked, and its
   * process is killed as it starts (and a fix still queued does not start).
   * False when nothing by that key is running, so a stale Cancel is not
   * remembered and turned on the next run of the same PR.
   */
  cancel(key) {
    const run = this.runs.get(key);
    if (!run) return false;
    run.cancelled = true;
    run.lines.push('Cancelling…');
    run.handle?.cancel();
    this.emit({ type: 'activity', run: this.view(run) });
    return true;
  }

  cancelled(key) {
    return Boolean(this.runs.get(key)?.cancelled);
  }

  end(key) {
    const run = this.runs.get(key);
    if (!run) return;
    this.runs.delete(key);
    this.emit({ type: 'activity', run: { ...this.view(run), done: true } });
  }

  has(key) {
    return this.runs.has(key);
  }

  view(run) {
    const { handle, ...rest } = run;
    return { ...rest, lines: run.lines.slice(-60) };
  }

  list() {
    return [...this.runs.values()].map((run) => this.view(run));
  }
}

function describeEvent(event) {
  switch (event.kind) {
    case 'started':
      return `Session ${String(event.sessionId ?? '').slice(0, 8)} · model ${event.model}`;
    case 'thinking':
      return event.text;
    case 'tool':
      return event.detail ? `· ${event.tool}: ${event.detail}` : `· ${event.tool}`;
    case 'account':
      return `Account out of room (${event.from}) · continuing on ${event.to}`;
    case 'limit':
      return event.status === 'allowed' ? null : `Limit ${event.type ?? ''}: ${event.status} (${Math.round(event.utilization * 100)}%)`;
    default:
      return null;
  }
}

class Semaphore {
  constructor(size) {
    this.size = size;
    this.active = 0;
    this.queue = [];
  }

  async use(fn) {
    if (this.active >= this.size) await new Promise((resolve) => this.queue.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

class ReviewEngine {
  /**
   * Run `fn` with nobody else touching this clone's refs.
   *
   * A chain per directory rather than a lock object: each caller waits on the
   * one before it and leaves its own promise behind for the next. A failure is
   * swallowed *for the purpose of the queue only* — the caller still sees it —
   * because a fetch that threw must not leave everyone behind it waiting for a
   * promise that will never settle.
   */
  inClone(dir, fn) {
    const before = this.fetching.get(dir) ?? Promise.resolve();
    const mine = before.catch(() => {}).then(fn);
    this.fetching.set(
      dir,
      mine.catch(() => {}),
    );
    return mine;
  }

  constructor({ store, forge, git, claude, notify = () => {}, emit = () => {}, jenkins = null }) {
    this.store = store;
    /**
     * The app's own Jenkins extension, when there is one: `{ servers(), call(verb, args) }`.
     * A failed check whose link is on a Jenkins set up there is read and re-run
     * through it, with the credentials it already keeps — none are asked for here.
     */
    this.jenkins = jenkins;
    this.forge = forge;
    this.git = git;
    this.claude = claude;
    this.notify = notify;
    this.emit = emit;
    this.activity = new Activity(emit);
    this.replySlots = new Semaphore(REPLY_SLOTS);
    this.reviewSlots = new Semaphore(REVIEW_SLOTS);
    /*
     * One fetch at a time per clone.
     *
     * Reviews of the same repository share its working copy, and everything a
     * review does in there is read-only — a diff, a numstat, a log, all by sha —
     * except the fetch, which writes refs. Two of those at once in one
     * repository is how you get "cannot lock ref", and the review that loses
     * fails for a reason that has nothing to do with the code it was reading.
     */
    this.fetching = new Map();
    /** One conflict sweep per repository at a time; a second ask joins the first. */
    this.conflictSweeps = new Map();
    /** Repositories asked for a sweep while one ran: that one may have read the branches before what prompted the ask, so another follows it. */
    this.conflictSweepAgain = new Set();
    /**
     * Pull requests whose branches could not be fetched, per `repo:pr`: `{at, updatedOn}`.
     * The sweep leaves them alone for a while (see conflictMissFresh). In memory: a restart tries again.
     */
    this.conflictMisses = new Map();
    /** One build sweep per repository at a time. */
    this.checkSweeps = new Map();
    /** One read of a target's build after a merge at a time, per `repo:pr`: a second ask joins it, so a red is never said twice. */
    this.afterMergeReads = new Map();
    /**
     * Conflicts foreseen between open pull requests of one target, per
     * repository: prId → `[{ prId, files }]` — the other pull request, and the
     * files the second of the two to merge will conflict on. Worked out by
     * each sweep from the pairs below (see predictConflicts).
     */
    this.predicted = new Map();
    /** Per repository, what the pairs and each branch's changed files were, by commits: `key → files`. Replaced each sweep; the pairs are kept in the database too. */
    this.predictKept = new Map();
    /** A pull request that started conflicting, told once per head and file list (`repo:pr` → signature). */
    this.conflictsTold = new Map();
    /** What each target branch requires, per repository and branch: `{at, rules, reading}`. In memory: it is configuration, read again after a restart. */
    this.mergeRulesKept = new Map();
    /** What the forge said about one pull request that is not kept in the database (GitHub's `mergeable_state`), per head. */
    this.prHints = new Map();
    /** Whether the forge said the branch is behind its target, per pull request and head (keepBehind). */
    this.behindHints = new Map();
    /** The forge's own answer to "does it merge" (GitHub `mergeable_state`, Forgejo `mergeable`), per `repoId#prId`: `{headSha, said, at}`. In memory. */
    this.forgeMerge = new Map();
    /**
     * When each pull request's auto-merge was last asked about, when the
     * stance sweep last asked for its stances (read or failed), and when
     * "can it merge?" from outside the panel last read it (`repoId#prId` → ms).
     */
    this.autoMergeReadAt = new Map();
    this.stancesAskedAt = new Map();
    this.mergeFactsReadAt = new Map();
    /** When the stances were last read or one was given from here: a refusal about approvals made before that is asked again. */
    this.stancesSeenAt = new Map();
    /** Reviews claimed from the moment `review()` starts, not from when the CLI exists: fetch and planning take a minute under rate limiting. */
    this.inFlight = new Set();
    /** A cancel pressed before the process existed, applied when it does. */
    /** Hooked by the fix engine: what follows a finished review, from wherever the review was started. */
    this.onFinished = null;
  }

  language() {
    return this.store.pref('review.language', 'español') || 'español';
  }

  changed(repoId, prId) {
    this.emit({ type: 'changed', repoId, prId: prId ?? null });
  }

  key(kind, repoId, prId) {
    return `${kind}:${repoId}:${prId}`;
  }

  requireRepo(repoId) {
    const repo = this.store.repo(repoId);
    if (!repo) throw new Error('That repository is not configured any more.');
    return repo;
  }

  requireClone(repo) {
    if (!this.git.isRepo(repo.localPath)) {
      throw new Error(`[${repo.name} · ${repo.owner}/${repo.slug}] "${repo.localPath}" is not a git working copy.`);
    }
  }

  // --- pull requests -----------------------------------------------------------

  /**
   * The open PRs, from the forge unless they were read in the last minute. A
   * PR seen for the first time is news — except on a repository's first sweep,
   * when every PR is "new" and a notification per PR would be noise.
   */
  async refreshPrs(repoId, { force = false, notifyNew = false } = {}) {
    const repo = this.requireRepo(repoId);
    // Left on a forge it moved from: what it had there is kept as it was, not read again (nor its builds swept).
    if (this.leftBehind(repo)) return { prs: this.store.prs(repoId, { states: ['OPEN'] }), cached: true, leftBehind: true };
    const meta = this.store.prMeta(repoId);
    const fresh = meta?.fetched_at && Date.now() - Date.parse(meta.fetched_at) < PR_TTL;
    if (fresh && !force) return { prs: this.store.prs(repoId, { states: ['OPEN'] }), cached: true };
    const firstSweep = !meta?.fetched_at;
    const cachedRows = this.store.prs(repoId, { states: ['OPEN'] });
    const needBody = cachedRows.some((pr) => !pr.createdOn);
    let result;
    const forge = this.forge.of(repo);
    try {
      result = await forge.listOpen({ etag: needBody ? null : meta?.etag });
    } catch (error) {
      // Failed against a forge it has since left: not this repository's error any more.
      if (this.store.repo(repoId)?.provider !== repo.provider) throw error;
      let said = String(error?.message ?? error);
      // A 404 is a missing repository, a token that cannot see it, or pull requests turned off: the forge is asked which, so the list can say it.
      if (Number(error?.status) === 404 && typeof forge.notFoundReason === 'function') {
        const why = await forge.notFoundReason().catch(() => null);
        if (why) said += `\nWhy: ${why}`;
      }
      this.store.setReadError(repoId, said);
      this.changed(repoId);
      throw error;
    }
    // Moved to another forge while this was being read: what came back is the old forge's, and is not written under the new one.
    if (this.store.repo(repoId)?.provider !== repo.provider) return { prs: this.store.prs(repoId, { states: ['OPEN'] }), cached: true };
    this.store.setReadError(repoId, null);
    const stamp = new Date().toISOString();
    if (result.notModified) {
      this.store.setPrMeta(repoId, { fetchedAt: stamp });
      // The list is the same; the target branch may not be. Whether each one still lands is asked again.
      this.sweepBranches(repoId);
      // And a build that was running may have finished: the list does not say.
      this.sweepChecks(repoId).catch(() => {});
      return { prs: cachedRows, cached: false, notModified: true };
    }
    const fresh_ = [];
    for (const pr of result.prs) {
      if (this.store.upsertPr(repoId, pr)) fresh_.push(pr);
      this.keepForgeMerge(repoId, pr);
      this.keepBehind(repoId, pr);
    }
    // A target that moved since the answers about merging into it: asked again by the sweep below, not after the ten minutes.
    this.seeTargetTips(repoId, result.prs);
    // Forgejo was asked from here to merge these when the build passed, and they left the list: read, so a merge it did is followed like one from here.
    const autoGone = cachedRows.filter((pr) => pr.autoMerge && !result.prs.some((one) => one.id === pr.id));
    const gone = this.store.reconcileOpen(repoId, result.prs.map((pr) => pr.id));
    this.store.setPrMeta(repoId, { etag: result.etag ?? null, fetchedAt: stamp });
    /*
     * How the ones that left the list ended. Closed is only known to be not
     * open: "declined" was a guess that stayed — a pull request merged on the
     * forge read as declined here until somebody pressed Search history. One
     * page of the recently closed says merged or declined, for these and for
     * any guessed before; asked when some left, and once per repository after
     * the app starts, which mends the ones guessed by an older build.
     */
    this.closedChecked ??= new Set();
    if ((Array.isArray(gone) && gone.length) || !this.closedChecked.has(repoId)) {
      this.closedChecked.add(repoId);
      this.searchHistory(repoId, { pages: 1 }).catch(() => {});
    }
    for (const pr of autoGone) this.seeAutoMerged(repo, pr).catch(() => {});
    if (notifyNew && !firstSweep) {
      for (const pr of fresh_) this.notify(`New PR · ${repo.name} #${pr.id}`, `${pr.title} — ${pr.author}`);
    }
    this.changed(repoId);
    this.sweepBranches(repoId);
    this.sweepChecks(repoId).catch(() => {});
    return { prs: this.store.prs(repoId, { states: ['OPEN'] }), cached: false, fresh: fresh_ };
  }

  /**
   * What is asked of the branches every time the list is read: whether each
   * pull request lands, and then whatever else wants the branches that sweep
   * just fetched — the migration numbers, today. After it rather than beside
   * it, so the second reader sees the fetch and not the moment before it.
   */
  sweepBranches(repoId) {
    this.checkRepoConflicts(repoId)
      .catch(() => {})
      .then(() => this.predictConflicts(repoId))
      .catch(() => {})
      .then(() => this.onBranches?.(repoId))
      .catch(() => {});
  }

  /**
   * Whether the open pull requests are anything other than what the last
   * sweep saw, or that sweep is old enough to be asked again anyway.
   *
   * The list is read every minute per repository, and a list that came back
   * the same still ran the whole after-list round — the cross-repository
   * sweep, the workshops' watch, the migration check — each of them git over
   * every open branch, to find what it found a minute ago. What they look at
   * moves only when a pull request opens, closes, gets a new head, or its
   * target moves under it — which the conflict check just before this has
   * stamped on it. Anything else is caught by the round every ten minutes.
   */
  branchesMoved(repoId) {
    this.branchSigs ??= new Map();
    const sig = JSON.stringify(
      this.store.prs(repoId, { states: ['OPEN'] })
        // The target commit the conflict check last merged against, and what it found: a target that moved shows here.
        .map((pr) => [pr.id, pr.headSha ?? null, pr.targetBranch ?? null, pr.sourceBranch ?? null, pr.conflictsShas?.target ?? null, Array.isArray(pr.conflicts) ? pr.conflicts.join('\0') : null])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    );
    const last = this.branchSigs.get(repoId);
    if (last && last.sig === sig && Date.now() - last.at < BRANCH_ROUND_MS) return false;
    this.branchSigs.set(repoId, { sig, at: Date.now() });
    return true;
  }

  /**
   * Whether each open pull request of a repository would land, refreshed with
   * the list rather than with a review.
   *
   * It used to be asked only when a review ran, so a pull request nobody had
   * reviewed said nothing about it, and one reviewed on Monday still showed
   * Monday's answer after Thursday's commits. The list is what people look at,
   * so the answer is kept as fresh as the list: one fetch of every branch the
   * open pull requests name, then one `merge-tree` per pull request — the
   * fetch is the only part that costs anything, and it is paid once.
   *
   * Not awaited by the refresh that starts it. The list comes back at once and
   * the answers arrive through the change event as they are known.
   */
  checkRepoConflicts(repoId) {
    const running = this.conflictSweeps.get(repoId);
    if (running) {
      (this.conflictSweepAgain ??= new Set()).add(repoId);
      return running;
    }
    const sweep = (async () => {
      const repo = this.requireRepo(repoId);
      if (!repo.localPath) return;
      const prs = this.store.prs(repoId, { states: ['OPEN'] });
      // A fork's branch is `owner:branch` and the forge's remote does not have it; it is left as "not checked".
      const ours = prs.filter((pr) => pr.targetBranch && pr.sourceBranch && !/^[-+]|:/.test(pr.sourceBranch) && !/^[-+]|:/.test(pr.targetBranch));
      /*
       * Only the ones whose answer has gone stale or whose branch has moved.
       *
       * This swept every open pull request every time the list was refreshed,
       * ignoring the ten-minute freshness rule that exists a few lines above for
       * exactly this — and the expensive half is a real `git fetch` of every
       * branch they name, against the remote. That was tolerable while the list
       * was refreshed every ten minutes. It stopped being tolerable the moment
       * the list started being refreshed every two, which turned it into a fetch
       * of fourteen clones every two minutes for answers that had not changed.
       */
      const wanting = ours.filter((pr) => conflictsWantChecking(pr) && !this.conflictMissFresh(repoId, pr));
      if (!wanting.length) return;
      const branches = [...new Set(wanting.flatMap((pr) => [pr.targetBranch, pr.sourceBranch]))];
      if (!branches.length) return;
      const askedAt = Date.now();
      // The pull requests that started conflicting in this sweep, said together at its end (see tellNewConflicts).
      const notes = [];
      const got = await this.inClone(repo.localPath, () => this.fetchLive(repo, ...branches));
      if (!got.ok) {
        // One branch gone on the remote fails the whole fetch; the rest are asked about one at a time.
        for (const pr of wanting) await this.checkConflicts(repoId, pr.id, { fetch: true, notes }).catch(() => {});
        this.tellNewConflicts(repo, notes);
        return;
      }
      // Said even when one answer throws half way: a note taken is marked as told, and would never be said otherwise.
      try {
        for (const pr of wanting) {
          const { paths, shas } = await this.conflictsOf(repo, pr);
          /*
           * "Could not tell" is not stamped as an answer here either (see
           * checkConflicts): written, it wiped the last real answer and passed
           * for a fresh "unknown" for ten minutes. Left alone for the same while,
           * like a branch that could not be fetched.
           */
          if (paths === null) {
            this.conflictMisses.set(`${repoId}:${pr.id}`, { at: Date.now(), updatedOn: pr.updatedOn ?? null });
            continue;
          }
          this.store.setConflicts(repoId, pr.id, paths, { shas, askedAt });
          this.noteNewConflicts(repo, pr, paths, shas, notes);
        }
      } finally {
        this.tellNewConflicts(repo, notes);
      }
      this.changed(repoId);
    })();
    this.conflictSweeps.set(
      repoId,
      sweep.finally(() => {
        this.conflictSweeps.delete(repoId);
        // Asked again while this ran (a merge into a target, a refresh): the answers it could not stamp are asked once more.
        if (this.conflictSweepAgain?.delete(repoId)) this.checkRepoConflicts(repoId).catch(() => {});
      }),
    );
    return sweep;
  }

  /**
   * The builds of the open pull requests, kept as fresh as the list.
   *
   * Read only on the PR screen and at the merge, the board's "build failed"
   * was whatever it was when somebody last opened the pull request — a build
   * that went red after a push said nothing until then. Asking every open pull
   * request on every refresh would be a call per row every two minutes, so
   * only the ones whose answer is missing or can have changed are asked (see
   * `checksWantReading`), the least known first, a few per refresh; the rest
   * come with the next one. Not awaited by the refresh that starts it.
   */
  sweepChecks(repoId) {
    const running = this.checkSweeps.get(repoId);
    if (running) return running;
    const sweep = (async () => {
      const repo = this.requireRepo(repoId);
      if (this.leftBehind(repo)) return;
      const at = Date.now();
      const wanting = typeof this.forge.of(repo).checks !== 'function' ? [] : this.store.prs(repoId, { states: ['OPEN'] })
        .map((pr) => ({ pr, rank: checksWantReading(pr, at) }))
        .filter((one) => one.rank > 0)
        .sort((a, b) => b.rank - a.rank)
        .slice(0, CHECKS_PER_SWEEP);
      for (const { pr } of wanting) {
        // Moved to another forge meanwhile: the old forge's builds are not this repository's.
        if (this.movedSince(repo)) return;
        await this.readChecks(repoId, pr.id).catch(() => {});
      }
      // The merges Forgejo was asked to do by itself: still promised, or taken back meanwhile. Few, and each at most every ten minutes.
      for (const pr of this.store.prs(repoId, { states: ['OPEN'] }).filter((one) => one.autoMerge)) {
        if (this.movedSince(repo)) return;
        if (at - (this.autoMergeReadAt.get(`${repoId}#${pr.id}`) ?? 0) < CHECKS_TTL) continue;
        await this.reconcileAutoMerge(repoId, pr.id).catch(() => {});
      }
      await this.sweepStances(repo, at);
      // The targets of what merged lately: whether the merge left them green.
      await this.sweepAfterMerge(repo, at);
    })();
    this.checkSweeps.set(repoId, sweep.finally(() => this.checkSweeps.delete(repoId)));
    return sweep;
  }

  /**
   * The stances the board judges approvals on, kept current where it
   * matters: what each open pull request's target requires is read (once per
   * branch, cached), and only pull requests into a branch where stances hold
   * the merge are asked — first the ones whose stances no longer match what
   * the forge shows (a review or push since), then the ones held on approvals
   * whose read is old (a forge that does not move `updatedOn` for an
   * approval). A few per refresh, each at most every ten minutes.
   */
  async sweepStances(repo, at = Date.now()) {
    const open = this.store.prs(repo.id, { states: ['OPEN'] });
    for (const branch of new Set(open.map((pr) => pr.targetBranch).filter(Boolean))) {
      if (this.movedSince(repo)) return;
      await this.readMergeRules(repo.id, branch).catch(() => null);
    }
    const wanting = open
      .filter((pr) => stancesMatter(this.mergeRulesOf(repo.id, pr.targetBranch)))
      .filter((pr) => at - (this.stancesAskedAt.get(`${repo.id}#${pr.id}`) ?? 0) >= STANCES_TTL)
      .map((pr) => {
        if (!stancesCurrent(pr)) return { pr, rank: 2 };
        const age = at - (Date.parse(pr.stancesBasis.at ?? '') || 0);
        const held = ['approvals', 'changes-requested'].includes(this.mergeHold(repo.id, pr.id, { withApprovals: 'current' })?.reason);
        if (held && age >= STANCES_TTL) return { pr, rank: 1 };
        /*
         * Not held: a forge whose `updatedOn` does not move for a review
         * (Bitbucket for an approval, and GitHub/Forgejo are not documented
         * to) would leave an approval taken back or a change request given
         * unseen — "✓ 2/2" and no hold — for as long as nothing else changes.
         * Read again too, after the others and seldom.
         */
        if (age >= STANCES_QUIET_TTL) return { pr, rank: 0.5 };
        return { pr, rank: 0 };
      })
      .filter((one) => one.rank > 0)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, STANCES_PER_SWEEP);
    for (const { pr } of wanting) {
      if (this.movedSince(repo)) return;
      await this.readStances(repo.id, pr.id).catch(() => null);
    }
  }

  /** One pull request read again for its stances (and whatever else the forge says of it), without its comments, build or conflicts. */
  async readStances(repoId, prId) {
    const repo = this.requireRepo(repoId);
    this.stancesAskedAt.set(`${repoId}#${prId}`, Date.now());
    const pr = await this.forge.of(repo).get(prId);
    if (!pr || this.movedSince(repo)) return null;
    this.store.upsertPr(repoId, pr);
    this.keepPrRead(repoId, pr);
    this.changed(repoId, prId);
    return this.store.pr(repoId, prId);
  }

  /**
   * What one read of a pull request says beyond the row itself, kept: its
   * stances (with what they were read against), the forge's word on whether
   * it merges and whether it is behind, GitHub's `mergeable_state`.
   */
  keepPrRead(repoId, pr) {
    this.keepStances(repoId, pr);
    this.keepForgeMerge(repoId, pr);
    this.keepBehind(repoId, pr);
    if (pr.mergeableState !== undefined) this.prHints.set(`${repoId}#${pr.id}`, { headSha: pr.headSha, mergeableState: pr.mergeableState });
  }

  /**
   * The stances just read, stored with what they were read against (see
   * `stancesCurrent`) and Forgejo's notes on them — kept with the pull
   * request, so a restart still knows them. A read that could not get the
   * stances changes nothing: unknown is not "nobody".
   */
  keepStances(repoId, pr) {
    if (!pr || pr.stancesUnknown) return;
    this.store.syncApprovals(repoId, pr.id, pr);
    const notes = pr.approvalNotes && typeof pr.approvalNotes === 'object' ? pr.approvalNotes : null;
    this.store.setStancesBasis?.(repoId, pr.id, {
      updatedOn: pr.updatedOn ?? null,
      headSha: pr.headSha ?? '',
      at: new Date().toISOString(),
      notes: notes ? { unofficial: notes.unofficial ?? [], stale: notes.stale ?? [], requested: notes.requested ?? [] } : null,
    });
    this.seeStances(repoId, pr.id);
  }

  /**
   * "Can it merge?" asked from outside the panel (Teams): the pull request,
   * its build and its target's rules read again first, at most once a minute
   * — the answer is somebody's next step, and the board's may be ten minutes
   * old. A read that fails leaves what is kept.
   */
  async readMergeFacts(repoId, prId) {
    const key = `${repoId}#${prId}`;
    if (this.leftBehind(repoId)) return;
    if (Date.now() - (this.mergeFactsReadAt.get(key) ?? 0) < MERGE_FACTS_TTL) return;
    this.mergeFactsReadAt.set(key, Date.now());
    const pr = await this.readStances(repoId, prId).catch(() => null);
    if (!pr || pr.state !== 'OPEN') return;
    await Promise.all([this.readChecks(repoId, prId).catch(() => null), this.readMergeRules(repoId, pr.targetBranch).catch(() => null)]);
  }

  /**
   * What the target branch requires before anything merges into it, as the
   * forge says it (null when it will not say). Kept ten minutes per branch, and
   * one read at a time: every pull request into `main` asks the same question.
   */
  async readMergeRules(repoId, branch) {
    const repo = this.requireRepo(repoId);
    const client = this.forge.of(repo);
    if (!branch || typeof client.mergeRules !== 'function' || this.leftBehind(repo)) return null;
    const key = `${repoId}\u0000${repo.provider}\u0000${branch}`;
    const kept = this.rulesKept(repo, branch);
    if (kept?.reading) return kept.reading;
    if (kept && Date.now() - kept.at < MERGE_RULES_TTL) return kept.rules;
    const reading = client.mergeRules(branch).catch(() => null).then((found) => {
      // Moved meanwhile: the old forge's rules are not written under the new one.
      if (this.movedSince(repo)) return found;
      const before = JSON.stringify(kept?.rules ?? null);
      this.mergeRulesKept.set(key, { at: Date.now(), rules: found });
      // Kept with the repository too: after a restart the board still knows what each target requires.
      if (typeof this.store.setMergeRulesKept === 'function') {
        const stored = this.store.mergeRulesKept(repoId);
        stored[`${repo.provider}\u0000${branch}`] = { at: Date.now(), rules: found };
        this.store.setMergeRulesKept(repoId, stored);
      }
      if (JSON.stringify(found) !== before) this.changed(repoId);
      return found;
    });
    this.mergeRulesKept.set(key, { ...(kept ?? { at: 0, rules: null }), reading });
    return reading;
  }

  /** Keeps what the forge said about whether a pull request merges, for its head. A forge that said nothing (a GitHub list, GitHub still computing) leaves the last answer. */
  keepForgeMerge(repoId, pr) {
    if (!pr || !pr.forgeMergeable) return;
    const said = { headSha: pr.headSha ?? '', said: pr.forgeMergeable, at: new Date().toISOString() };
    this.forgeMerge.set(`${repoId}#${pr.id}`, said);
    // Kept with the pull request too, so a restart still knows it (only what changed is written: a list refresh would rewrite every row).
    const before = this.store.pr?.(repoId, pr.id)?.forgeMergeKept;
    if (before?.said !== said.said || before?.headSha !== said.headSha) this.store.setForgeMerge?.(repoId, pr.id, said);
  }

  /**
   * Whether the target moved on without the branch, as the forge said it
   * last (Forgejo: on every list; GitHub: only when the branch's protection
   * wants it up to date, on the single read). In memory, per head.
   */
  keepBehind(repoId, pr) {
    if (!pr || pr.behindTarget === undefined) return;
    const key = `${repoId}#${pr.id}`;
    if (pr.behindTarget === null) this.behindHints.delete(key);
    else this.behindHints.set(key, { headSha: pr.headSha ?? '', behind: Boolean(pr.behindTarget), at: Date.now() });
  }

  /**
   * The target's tip as the list just read gives it (`targetSha`: Bitbucket's
   * destination commit, GitHub's and Forgejo's base.sha), against the target
   * the stored merge answer was worked out on (conflictsShas.target). Apart,
   * the target moved — a direct push, or a merge this list never showed — and
   * every answer into it is asked again on this sweep (staleConflictsInto),
   * not after the ten minutes. That mattered on Bitbucket, which has no "does
   * it merge" of its own to disagree with ours (forgeChangedSince).
   *
   * Once per tip and pull request: the forge's tip can lag the one fetched
   * (Bitbucket refreshes it lazily), and an old tip kept apart from ours would
   * otherwise send the sweep to fetch on every read. Returns the targets.
   */
  seeTargetTips(repoId, prs) {
    const seen = (this.targetTips ??= new Map());
    const stored = new Map(this.store.prs(repoId, { states: ['OPEN'] }).map((one) => [one.id, one]));
    const moved = new Set();
    for (const pr of prs ?? []) {
      const tip = String(pr?.targetSha ?? '');
      if (!tip || !pr.targetBranch || (pr.state && pr.state !== 'OPEN')) continue;
      const key = `${repoId}#${pr.id}`;
      const then = String(stored.get(pr.id)?.conflictsShas?.target ?? '');
      const same = !then || then.startsWith(tip) || tip.startsWith(then);
      if (same || !stored.get(pr.id)?.conflictsAt || seen.get(key) === tip) {
        seen.set(key, tip);
        continue;
      }
      seen.set(key, tip);
      moved.add(pr.targetBranch);
    }
    for (const target of moved) this.store.staleConflictsInto(repoId, target);
    return [...moved];
  }

  /**
   * "Update the branch": whether to offer it, and how. `{ behind, required,
   * how }` — `behind` as the forge last said it for this head (or a refusal /
   * hold that said so), `required` when the merge is held on it, `how` the
   * way it can be done from here: 'forge' (GitHub, Forgejo: the forge merges
   * or rebases it), 'clone' (Bitbucket: merged in a separate copy and pushed,
   * when it merges cleanly), or null when it cannot (no clone, a fork's branch).
   */
  branchUpdate(repoId, prId, { hold = null, refusal = null } = {}) {
    const repo = this.store.repo(repoId);
    const pr = this.store.pr(repoId, prId);
    if (!repo || !pr || pr.state !== 'OPEN' || !pr.headSha) return null;
    const hint = this.behindHints.get(`${repoId}#${prId}`);
    const clone = this.behindOf(repoId, prId, pr);
    // The forge's word for this head first; the clone's count (any forge) when the forge said nothing.
    const said = hint && hint.headSha === pr.headSha ? hint.behind : clone ? clone.count > 0 : null;
    const required = [hold, refusal].some((one) => one?.reason === 'behind');
    if (!required && !said) return null;
    const viaForge = typeof this.forge.of(repo)?.updateBranch === 'function';
    const viaClone = Boolean(repo.localPath && !/:/.test(String(pr.sourceBranch ?? '')) && !repo.movedTo);
    const how = viaForge ? 'forge' : viaClone ? 'clone' : null;
    // Rebase: the forge's own on Forgejo; anywhere else, from the clone (a copy, pushed with a lease on the head).
    const rebases = this.forgeRebases(repoId) || viaClone;
    return { behind: true, required, how, styles: rebases ? ['merge', 'rebase'] : ['merge'], count: clone?.count > 0 ? clone.count : null };
  }

  /**
   * "Update the branch" offered always, behind or not: the ways this pull
   * request's branch can take its target in from here — `{ how, styles }` —
   * or null when none (a fork's branch, no clone, a forge that cannot).
   */
  branchRefresh(repoId, prId) {
    const repo = this.store.repo(repoId);
    const pr = this.store.pr(repoId, prId);
    if (!repo || !pr || pr.state !== 'OPEN' || repo.movedTo) return null;
    const viaForge = typeof this.forge.of(repo)?.updateBranch === 'function';
    const viaClone = Boolean(repo.localPath && !/:/.test(String(pr.sourceBranch ?? '')));
    const how = viaForge ? 'forge' : viaClone ? 'clone' : null;
    if (!how) return null;
    return { how, styles: this.forgeRebases(repoId) || viaClone ? ['merge', 'rebase'] : ['merge'] };
  }

  /** Whether the forge itself rebases a branch on its target (Forgejo); elsewhere the clone does it. */
  forgeRebases(repoId) {
    return this.store.repo(repoId)?.provider === 'FORGEJO';
  }

  /** The branch was just brought up to date (or found so) on `headSha`: not offered again until a new head says otherwise. */
  notBehind(repoId, prId, headSha) {
    this.behindHints.set(`${repoId}#${prId}`, { headSha: String(headSha ?? ''), behind: false, at: Date.now() });
  }

  /**
   * After "Update the branch" went through, by the forge or in a copy: a
   * "behind" refusal is answered, and anything else the merge said is about
   * a head the branch no longer has. Done for both ways — the copy's way
   * left a Bitbucket "behind" refusal standing (and "Update the branch"
   * offered) until the new head was read.
   */
  branchUpdated(repoId, prId, headSha) {
    this.notBehind(repoId, prId, headSha);
    this.prHints.delete(`${repoId}#${prId}`);
    if (this.store.pr(repoId, prId)?.mergeRefusal) this.store.setMergeRefusal(repoId, prId, null);
  }

  /**
   * How many commits the target has that the branch has not, as the clone
   * counted them at the last conflict check: `{ count, target, at }`, or null
   * when not counted, or counted for another head (a push since makes it
   * old news). Every forge, board rows included — the forge's own "behind"
   * is GitHub-only-when-required and never Bitbucket.
   */
  behindOf(repoId, prId, pr = this.store.pr(repoId, prId)) {
    const shas = pr?.conflictsShas;
    if (!pr || pr.state !== 'OPEN' || !shas || !Number.isInteger(shas.behind)) return null;
    const head = String(pr.headSha ?? '');
    const then = String(shas.source ?? '');
    if (!head || !then || !(head.startsWith(then) || then.startsWith(head))) return null;
    return { count: shas.behind, target: pr.targetBranch ?? null, at: pr.conflictsAt ?? null, sync: shas.sync ?? null };
  }

  /**
   * Bring the target into the pull request's branch through the forge
   * (GitHub, Forgejo), so a branch that only needs to be up to date can
   * merge. The head is asked first: a push meanwhile is what is updated
   * (and GitHub is told which head, so one in between is refused). Known
   * conflicts stop it before the forge is asked; a conflict the forge stops
   * at comes back as a refusal `conflicts`, for the conflict flow to take
   * over. A forge without it (Bitbucket) throws `noForgeUpdate`: the service
   * does it in a copy instead.
   */
  async updateBranch(repoId, prId, { style = 'merge' } = {}) {
    const repo = this.requireRepo(repoId);
    let pr = this.prOrThrow(repoId, prId);
    const client = this.forge.of(repo);
    this.notLeftBehind(repo, 'updating a branch');
    if (!['merge', 'rebase'].includes(style)) throw new Error(`Not a way to update a branch: ${String(style).slice(0, 20)}.`);
    const now = await client.get(prId).catch(() => null);
    if (now && !this.movedSince(repo)) {
      this.store.upsertPr(repoId, now);
      this.keepBehind(repoId, now);
      pr = this.store.pr(repoId, prId) ?? { ...pr, ...now };
    }
    if (pr.state && pr.state !== 'OPEN') throw new Error(`PR #${prId} is ${String(pr.state).toLowerCase()}: there is no branch to update.`);
    // Only a fresh answer stops it here; an old one is left to the forge, which says so itself if they still conflict.
    const conflicting = conflictsWantChecking(pr) ? 0 : rules.conflictCount(pr);
    if (conflicting > 0) {
      throw Object.assign(new Error(`${pr.targetBranch} does not go into ${pr.sourceBranch} cleanly (${conflicting} file${conflicting === 1 ? '' : 's'} in conflict): resolve the conflicts first — that brings ${pr.targetBranch} in too.`), { refusal: { reason: 'conflicts', message: `${pr.targetBranch} does not go into the branch cleanly. Resolve the conflicts: that updates the branch too.`, headSha: pr.headSha } });
    }
    if (typeof client.updateBranch !== 'function') throw Object.assign(new Error(`${forgeName(repo.provider)} cannot update a branch through its API.`), { noForgeUpdate: true });
    try {
      await client.updateBranch(prId, { headSha: pr.headSha, style });
    } catch (error) {
      const reason = error?.reason ?? 'unknown';
      if (reason === 'up-to-date') {
        // Said "not behind" for this head rather than forgotten: the clone's count of an older fetch would offer it again.
        this.notBehind(repoId, prId, pr.headSha);
        this.changed(repoId, prId);
        return { ok: true, upToDate: true, headSha: pr.headSha };
      }
      if (reason === 'conflicts') {
        // The forge stopped at a conflict the copy here had not seen: asked again, so the conflict card has the files.
        this.checkConflicts(repoId, prId, { fetch: true }).catch(() => {});
      }
      if (reason === 'head-moved') this.loadPr(repoId, prId).catch(() => {});
      throw Object.assign(new Error(String(error?.message ?? error)), { refusal: { reason, message: String(error?.message ?? error), headSha: pr.headSha, update: true } });
    }
    // Not behind any more on the head it was asked for (GitHub's new head comes a moment later; a new head drops this).
    this.branchUpdated(repoId, prId, pr.headSha);
    // The new head, when the forge already has it (GitHub does it in the background: the next refresh brings it).
    const after = await client.get(prId).catch(() => null);
    if (after && !this.movedSince(repo)) this.store.upsertPr(repoId, after);
    const head = after?.headSha ?? pr.headSha;
    if (head !== pr.headSha) {
      this.checkConflicts(repoId, prId, { fetch: true }).catch(() => {});
      this.readChecks(repoId, prId).catch(() => {});
    }
    this.changed(repoId, prId);
    return { ok: true, style, headSha: head, moved: head !== pr.headSha, pending: head === pr.headSha };
  }

  /**
   * The forge's answer for the head the pull request has now, and how it sits
   * beside ours (rules.conflictsDisagreement): `{ said, at, forge, disagreement }`
   * or null when the forge has not said, or said it about other commits.
   */
  forgeMergeOf(repoId, prId) {
    const repo = this.store.repo(repoId);
    const pr = this.store.pr(repoId, prId);
    const kept = this.forgeMerge.get(`${repoId}#${prId}`) ?? pr?.forgeMergeKept ?? null;
    if (!kept || !repo || !pr) return null;
    const head = String(pr.headSha ?? '');
    if (head && kept.headSha && !head.startsWith(kept.headSha) && !kept.headSha.startsWith(head)) return null;
    const forge = forgeName(repo.provider);
    return { said: kept.said, at: kept.at, forge, disagreement: rules.conflictsDisagreement({ pr, forge: kept, forgeName: forge }) };
  }

  /** The requirements last read for a branch, without asking: what the board and the PR screen draw with. */
  mergeRulesOf(repoId, branch) {
    const repo = this.store.repo(repoId);
    return repo ? this.rulesKept(repo, branch)?.rules ?? null : null;
  }

  /** A target's rules as kept: in memory, else as stored before a restart (then kept in memory with the age they had). */
  rulesKept(repo, branch) {
    const key = `${repo.id}\u0000${repo.provider}\u0000${branch}`;
    let kept = this.mergeRulesKept.get(key);
    if (!kept && typeof this.store.mergeRulesKept === 'function') {
      const stored = this.store.mergeRulesKept(repo.id)[`${repo.provider}\u0000${branch}`];
      if (stored && Number.isFinite(stored.at)) {
        kept = { at: stored.at, rules: stored.rules ?? null };
        this.mergeRulesKept.set(key, kept);
      }
    }
    return kept ?? null;
  }

  /**
   * What the forge will hold this pull request on when Merge is pressed, as
   * far as is known now: its build, what its target requires, its stances.
   * Nothing is asked of the forge here; `loadPr` and the sweeps keep it fed.
   */
  mergeHold(repoId, prId, { withApprovals = 'current' } = {}) {
    const repo = this.store.repo(repoId);
    const pr = this.store.pr(repoId, prId);
    if (!repo || !pr) return null;
    const hint = this.prHints.get(`${repoId}#${prId}`);
    /*
     * The stances only while they still match what the forge shows of the
     * pull request (`'current'`, everywhere: the PR screen, which has just
     * read them, the board, Teams, telling the author) — or as stored, when
     * asked for (`true`).
     */
    const weigh = withApprovals === 'current' ? stancesCurrent(pr) : Boolean(withApprovals);
    const notes = weigh && pr.stancesBasis?.headSha === pr.headSha ? pr.stancesBasis.notes ?? null : null;
    /*
     * Behind as the forge said it for this head, else as the clone counted
     * it: with a target that wants branches up to date (Forgejo's "block on
     * outdated branch", GitHub's strict checks) that holds the merge before
     * the click, not only after the refusal.
     */
    const said = this.behindHints.get(`${repoId}#${prId}`);
    const behind = said && said.headSha === pr.headSha ? said.behind : (this.behindOf(repoId, prId, pr)?.count ?? 0) > 0;
    return rules.mergeHold({
      pr,
      rules: this.mergeRulesOf(repoId, pr.targetBranch),
      approvals: weigh ? this.store.approvals(repoId, prId) : null,
      approvalNotes: notes,
      mergeableState: hint && hint.headSha === pr.headSha ? hint.mergeableState : null,
      behind,
      forge: forgeName(repo.provider),
    });
  }

  /**
   * Approvals the forge will count against the approvals its target
   * requires, for the board: `{ have, need, at }`, or null when either is
   * not known — or the stances no longer match what the forge shows of the
   * pull request (`stancesCurrent`): an approval given since would make the
   * count a lie. Counted the way the hold counts them (rules.countedApprovals).
   */
  approvalCount(repoId, prId) {
    const pr = this.store.pr(repoId, prId);
    if (!pr || pr.state !== 'OPEN' || !stancesCurrent(pr)) return null;
    const rulesNow = this.mergeRulesOf(repoId, pr.targetBranch);
    const need = rulesNow?.requiredApprovals ?? 0;
    if (!need) return null;
    const notes = pr.stancesBasis.headSha === pr.headSha ? pr.stancesBasis.notes ?? null : null;
    const have = rules.countedApprovals({ approvals: this.store.approvals(repoId, prId), approvalNotes: notes, rules: rulesNow }).counted.length;
    return { have, need, at: pr.stancesBasis.at ?? pr.stancesSeenAt ?? null };
  }

  /**
   * The stances as stored, with when they were last known to be current and
   * how many approvals the target needs — what `rules.refusalStands` weighs
   * an "approvals missing" or "changes requested" refusal against. Null
   * when they were never read.
   */
  stancesNow(repoId, prId, pr = this.store.pr(repoId, prId)) {
    // Kept with the pull request too: a refusal about approvals that stances read before a restart answered is not said again after it.
    const seen = this.stancesSeenAt.get(`${repoId}#${prId}`) ?? (Date.parse(pr?.stancesSeenAt ?? '') || null);
    if (!pr || !seen || typeof this.store.approvals !== 'function') return null;
    const list = this.store.approvals(repoId, prId) ?? [];
    return {
      at: new Date(seen).toISOString(),
      approved: list.filter((one) => one.state === 'APPROVED').length,
      changes: list.filter((one) => one.state === 'CHANGES_REQUESTED').length,
      need: this.mergeRulesOf(repoId, pr.targetBranch)?.requiredApprovals ?? 0,
    };
  }

  /** The stances of a pull request are as the store has them, as of now: read from the forge, or one given from here. */
  seeStances(repoId, prId) {
    const at = Date.now();
    this.stancesSeenAt.set(`${repoId}#${prId}`, at);
    this.store.setStancesSeen?.(repoId, prId, new Date(at).toISOString());
  }

  /**
   * Whether a pull request's branches failed to fetch recently enough that
   * the sweep should not try again yet.
   *
   * A source branch deleted on the remote while its pull request stays open
   * fails the sweep's one fetch every time, and the sweep then fetched each
   * pull request alone — every list refresh, every two minutes, for an answer
   * that could not come. Left alone for the freshness period unless the pull
   * request itself changes; "check again" always asks.
   */
  conflictMissFresh(repoId, pr, at = Date.now()) {
    const miss = this.conflictMisses.get(`${repoId}:${pr.id}`);
    if (!miss) return false;
    if ((pr.updatedOn ?? null) !== miss.updatedOn || at - miss.at > CONFLICTS_TTL) {
      this.conflictMisses.delete(`${repoId}:${pr.id}`);
      return false;
    }
    return true;
  }

  /** Whether a repository read before an await is now on another forge (or gone): what was read is not to be written. */
  movedSince(repo) {
    return this.store.repo(repo.id)?.provider !== repo.provider;
  }

  /**
   * A repository kept for what it had on a forge it left (`movedTo`, hidden):
   * its pull requests are worked on where it moved. Nothing about merging is
   * asked of the old forge or done there — no build, rules or merge facts
   * read, no merge, update, re-run, watch or auto-merge — and its list is not
   * read again (that would open again what was marked moved, merge button and all).
   */
  leftBehind(repoOrId) {
    const id = typeof repoOrId === 'object' ? repoOrId?.id : repoOrId;
    return Boolean(this.store.repo(id)?.movedTo);
  }

  /** Throws, saying where it is done now, when `repo` is one left behind (see `leftBehind`). */
  notLeftBehind(repo, what) {
    if (!this.leftBehind(repo)) return;
    const live = this.store.repo(this.store.repo(repo.id)?.movedTo);
    throw new Error(`${repo.name} is what was left on ${forgeName(repo.provider)} when the repository moved${live ? ` (now ${live.name})` : ''}: ${what} is done there, not on the old copy.`);
  }

  /** Merged and declined PRs are history: fetched only when asked for, three pages. */
  async searchHistory(repoId, { pages = 3 } = {}) {
    const repo = this.requireRepo(repoId);
    const found = await this.forge.of(repo).search(['MERGED', 'DECLINED'], pages);
    // Moved to another forge while these were read: they are the old forge's pull requests.
    if (this.movedSince(repo)) return 0;
    for (const pr of found) this.store.upsertPr(repoId, pr);
    this.changed(repoId);
    return found.length;
  }

  /** One PR, fresh from the forge: its state, its stances, its thread. */
  async loadPr(repoId, prId) {
    const repo = this.requireRepo(repoId);
    const pr = await this.forge.of(repo).get(prId);
    if (!pr) throw new Error(`PR #${prId} was not found.`);
    if (this.movedSince(repo)) throw new Error(`${repo.name} moved to another forge while PR #${prId} was being read. Open it again.`);
    const before = this.store.pr(repoId, prId);
    if (this.leftBehind(repo)) {
      /*
       * Left on the forge the repository moved from: its thread is read like
       * any history, but what was open there stays "moved" (the old forge still
       * calls it open), and nothing about merging it is read or started.
       */
      this.store.upsertPr(repoId, before?.state === 'MOVED' && pr.state === 'OPEN' ? { ...pr, state: 'MOVED' } : pr);
      try {
        await this.syncComments(repo, prId);
      } catch (error) {
        this.changed(repoId, prId);
        return { pr: this.store.pr(repoId, prId), commentsError: String(error?.message ?? error) };
      }
      this.changed(repoId, prId);
      return { pr: this.store.pr(repoId, prId) };
    }
    this.store.upsertPr(repoId, pr);
    /*
     * Seen merged elsewhere while it was open here, or lately gone from the
     * list (which says only "gone"): its target's build is watched as for a
     * merge from here. Not a merge of long ago opened from the history.
     */
    const lately = before && before.state !== 'MERGED' && (before.state === 'OPEN' || Date.now() - (Date.parse(before.closedAt ?? '') || 0) < SEEN_MERGED_RECENT);
    if (pr.state === 'MERGED' && lately) this.watchAfterMerge(repoId, prId, { targetBranch: pr.targetBranch, mergeCommit: pr.mergeCommit ?? null, by: 'seen' });
    this.keepPrRead(repoId, pr);
    /*
     * Asked again when the answer is old — or when the forge says otherwise
     * and ours was not just worked out: one of the two is behind, and a fresh
     * fetch is how to tell which.
     */
    const kept = this.store.pr(repoId, prId);
    const disagrees = ['forge-conflicts', 'forge-clean'].includes(this.forgeMergeOf(repoId, prId)?.disagreement?.kind)
      && Date.now() - (Date.parse(kept?.conflictsAt ?? '') || 0) > FORGE_DISAGREE_RECHECK;
    if (conflictsWantChecking(kept) || disagrees) this.checkConflicts(repoId, prId, { fetch: true }).catch(() => {});
    // The build, read alongside and not waited for: the board's "build failed" comes from here.
    this.readChecks(repoId, prId).catch(() => {});
    // And what its target requires, so a missing approval is said before the click and not learned from the refusal.
    this.readMergeRules(repoId, pr.targetBranch).catch(() => {});
    // A merge Forgejo was asked to do by itself may have been taken back there (by a person, or by Forgejo).
    if (this.store.pr(repoId, prId)?.autoMerge) this.reconcileAutoMerge(repoId, prId).catch(() => {});
    try {
      await this.syncComments(repo, prId);
    } catch (error) {
      this.changed(repoId, prId);
      return { pr: this.store.pr(repoId, prId), commentsError: String(error?.message ?? error) };
    }
    this.changed(repoId, prId);
    return { pr: this.store.pr(repoId, prId) };
  }

  prOrThrow(repoId, prId) {
    const pr = this.store.pr(repoId, prId);
    if (!pr) throw new Error(`PR #${prId} is not loaded yet.`);
    return pr;
  }

  /**
   * The stored copy of the thread, and who in it is us. Every road we publish
   * by is counted — the general comment, inline findings, notes, our replies,
   * and a fix's notice — or our own words come back as someone else's and the
   * app opens a draft to answer itself.
   */
  /**
   * Findings that are already on the PR, found in the stored thread and marked
   * published with the comment they are. Returns the comment ids it took as
   * ours, so replies to them are seen as replies to us.
   */
  reconcilePublished(repo, prId) {
    const thread = this.store.comments(repo.id, prId);
    const taken = new Set(this.store.findingsForPr(repo.id, prId).map((finding) => finding.publishedId).filter(Boolean));
    const adopted = [];
    for (const finding of this.store.findingsForPr(repo.id, prId)) {
      if (finding.publishedId || finding.dismissedAt || finding.askedBy) continue;
      const comment = rules.matchPublished(finding, thread.filter((entry) => !taken.has(entry.commentId)));
      if (!comment) continue;
      const url = repo.provider === 'BITBUCKET' ? `https://bitbucket.org/${repo.owner}/${repo.slug}/pull-requests/${prId}#comment-${comment.commentId}`
        : repo.provider === 'FORGEJO' && repo.baseUrl ? `${repo.baseUrl}/${repo.owner}/${repo.slug}/pulls/${prId}#issuecomment-${String(comment.commentId).replace(/^\w+-/, '')}` : null;
      this.store.markFindingPublished(finding.id, comment.commentId, url);
      this.store.markCommentOurs(repo.id, prId, comment.commentId);
      this.store.markPublishedIfComplete(finding.reviewId, url);
      taken.add(comment.commentId);
      adopted.push(comment.commentId);
    }
    if (adopted.length) this.changed(repo.id, prId);
    return adopted;
  }

  async syncComments(repo, prId) {
    const fetched = await this.forge.of(repo).comments(prId);
    // The repository moved to another forge while these were read: they are the old pull request's, not this one's.
    if (this.store.repo(repo.id)?.provider !== repo.provider) return { registered: 0, moved: true };
    const ours = this.store.ourCommentIds(repo.id, prId);
    this.store.syncComments(repo.id, prId, fetched, ours);
    this.store.dismissRepliesTo(repo.id, prId, this.store.fixReplyIds(repo.id, prId));
    const adopted = this.reconcilePublished(repo, prId);
    for (const id of adopted) ours.add(id);
    const thread = this.store.comments(repo.id, prId);
    let registered = 0;
    for (const entry of rules.repliesToUs(thread, ours, { flat: repo.provider === 'FORGEJO' })) {
      if (this.store.registerReply(repo.id, prId, entry)) registered++;
    }
    if (registered > 0) this.notify(`They replied · ${repo.name} #${prId}`, `${registered} new reply(ies) to our comments.`);
    return { count: fetched.length, registered };
  }

  // --- review ------------------------------------------------------------------------

  isReviewing(repoId, prId) {
    return this.inFlight.has(`${repoId}:${prId}`);
  }

  cancel(repoId, prId, kind = 'review') {
    return this.activity.cancel(this.key(kind, repoId, prId)) ? { ok: true } : { ok: false, error: 'Nothing of that kind is running for this PR.' };
  }

  /**
   * The commit the clone has for the PR's branch after a fetch, in the forge's
   * own spelling (Bitbucket gives twelve characters, GitHub forty) so it compares
   * with the PR row. The row can be older than the fetch — the author pushed
   * after the list was read — and what was read is what gets recorded.
   */
  async fetchedHead(repo, pr, remote = null) {
    remote ??= await this.remoteName(repo);
    const tip = remote ? await this.git.revParse(repo.localPath, `${remote}/${pr.sourceBranch}`) : null;
    if (!tip) return pr.headSha;
    return pr.headSha ? tip.slice(0, Math.max(pr.headSha.length, 7)) : tip;
  }

  /**
   * The commit an inline comment is placed against: the one its finding was
   * written from, while that commit is still part of the branch — its line
   * numbers are that commit's. After a force-push it is not, and GitHub refuses
   * a commit outside the PR, so the PR's head is used instead.
   */
  async anchorCommit(repo, pr, reviewed) {
    if (!reviewed || reviewed === pr.headSha) return pr.headSha;
    const remote = await this.remoteName(repo);
    return remote && (await this.git.isAncestor(repo.localPath, reviewed, `${remote}/${pr.sourceBranch}`)) ? reviewed : pr.headSha;
  }

  /**
   * The clone's remote for the repository's forge (see review-git pickRemote), which
   * every fetch here and every `<remote>/<branch>` ref reads. A clone moved to
   * Forgejo often keeps the archived Bitbucket remote as `origin`: reading
   * origin there reviewed, diffed and checked for conflicts the branches as
   * they were on the day of the move. Throws, saying which remote to add,
   * when the clone has none on the forge. A git with no `remotes` (a stub) is origin.
   */
  remoteOf(repo) {
    if (typeof this.git.remotes !== 'function') return Promise.resolve({ name: 'origin', url: null });
    return liveForgeRemote(this.git, repo);
  }

  /** remoteOf's name, or null when the clone has no remote on the forge: what is read then says "could not tell". */
  async remoteName(repo) {
    return (await this.remoteOf(repo).catch(() => null))?.name ?? null;
  }

  /**
   * The named branches, fetched from the forge's remote: git's answer plus
   * `remote`, the name the refs are under now. Never throws for a clone with
   * no remote on the forge: `ok: false` with the remote to add, as a fetch
   * that failed reads.
   */
  async fetchLive(repo, ...branches) {
    let remote;
    try {
      remote = (await this.remoteOf(repo)).name;
    } catch (caught) {
      return { ok: false, stdout: '', output: String(caught?.message ?? caught), code: 1, remote: null };
    }
    const got = remote === 'origin' || typeof this.git.fetchFrom !== 'function'
      ? await this.git.fetch(repo.localPath, ...branches)
      : await this.git.fetchFrom(repo.localPath, remote, ...branches);
    return { ...got, remote };
  }

  /** A fetch that failed, as an error that says where and why. */
  fetchError(repo, fetched) {
    return new Error(`git fetch failed in ${repo.localPath}: ${fetched.output.slice(0, 400)}${rules.fetchAdvice(fetched.output, repo)}`);
  }

  /**
   * One review. `depth`/`kind` null mean automatic, planned from the diff.
   * Returns `{ok, review}` or `{ok:false, error}`; it never throws for a failure
   * it can describe, and a failure after the review row exists is written on it.
   */
  async review(repoId, prId, { depth, kind, model, auto = false, forceFull = false } = {}) {
    const claim = `${repoId}:${prId}`;
    if (this.inFlight.has(claim)) return { ok: false, error: `A review of PR #${prId} is already running.` };
    this.inFlight.add(claim);
    const key = this.key('review', repoId, prId);
    let reviewId = null;
    try {
      const repo = this.requireRepo(repoId);
      this.requireClone(repo);
      const pr = this.prOrThrow(repoId, prId);
      depth = depth === undefined ? repo.defaultDepth : depth || null;
      kind = kind === undefined ? repo.projectKind : kind || null;
      model = model === undefined ? repo.defaultModel : model || '';
      this.activity.start(key, { kind: 'review', repoId, prId, repoName: repo.name, title: pr.title, auto });
      this.activity.line(key, 'Updating the local clone…');

      const fetched = await this.inClone(repo.localPath, () => this.fetchLive(repo, pr.targetBranch, pr.sourceBranch));
      if (!fetched.ok) {
        const message = `[${repo.name} · ${repo.owner}/${repo.slug}] git fetch failed in ${repo.localPath}\n\n${fetched.output.slice(0, 600)}${rules.fetchAdvice(fetched.output, repo)}`;
        reviewId = this.store.startReview({ repoId, prId, prTitle: pr.title, headSha: pr.headSha, depth: depth ?? 'INTERMEDIATE', kind: kind ?? 'GENERIC', model: '', auto, prAuthor: pr.author });
        this.store.failReview(reviewId, message);
        return { ok: false, error: message };
      }
      if (this.activity.cancelled(key)) {
        // Written down as cancelled, as a cancel later on is: without a row the next sweep would start it again.
        reviewId = this.store.startReview({ repoId, prId, prTitle: pr.title, headSha: pr.headSha, depth: depth ?? 'INTERMEDIATE', kind: kind ?? 'GENERIC', model: '', auto, prAuthor: pr.author });
        this.store.failReview(reviewId, 'Review cancelled.', 'CANCELLED');
        return { ok: false, error: 'Cancelled.' };
      }
      /*
       * Both sides of the merge are on the disk as of a second ago, so this is
       * the cheapest it will ever be to ask — and a review of a branch that
       * cannot land is worth knowing about before reading a word of it. It
       * must not be able to stop the review: not knowing whether it merges is
       * a worse reason to fail than any finding.
       */
      await this.checkConflicts(repoId, prId).catch(() => {});
      const remote = fetched.remote;
      const headSha = await this.fetchedHead(repo, pr, remote);

      const decision = await rules.decideScope({
        previous: this.store.latestDone(repoId, prId),
        headSha,
        forceFull,
        isAncestor: (a, b) => this.git.isAncestor(repo.localPath, a, b),
      });
      const incremental = decision.scope === 'INCREMENTAL' ? decision : null;
      const range = `${remote}/${pr.targetBranch}...${remote}/${pr.sourceBranch}`;
      const planRange = incremental ? `${incremental.sinceSha}..${remote}/${pr.sourceBranch}` : range;
      const profile = rules.plan(await this.git.numstat(repo.localPath, planRange), depth, kind);
      const resolvedModel = model || rules.DEPTHS[profile.depth].model;
      this.activity.patch(key, { depth: profile.depth, model: resolvedModel });
      this.activity.line(key, `${profile.reason} · model ${resolvedModel}`);

      const previous = incremental ? this.store.findingsForReview(incremental.previousReviewId).filter(rules.openForCarry) : [];
      if (incremental) {
        this.activity.line(key, `Only what is new since ${incremental.sinceSha.slice(0, 7)}${previous.length ? `, carrying ${previous.length} open finding(s).` : '.'}`);
      }

      reviewId = this.store.startReview({
        repoId,
        prId,
        prTitle: pr.title,
        headSha,
        depth: profile.depth,
        kind: profile.kind,
        model: resolvedModel,
        auto,
        previousReviewId: incremental?.previousReviewId,
        sinceSha: incremental?.sinceSha,
        prAuthor: pr.author,
        planReason: profile.reason,
      });
      this.changed(repoId, prId);

      this.activity.line(key, 'Reading the PR thread…');
      try {
        await this.syncComments(repo, prId);
      } catch (error) {
        this.activity.line(key, `Could not read the thread (${String(error?.message ?? error).slice(0, 80)}); continuing without it.`);
      }
      const existing = this.store.comments(repoId, prId).filter((comment) => !comment.deleted);
      if (existing.length) this.activity.line(key, `${existing.length} earlier comment(s): they will not be repeated.`);

      const language = this.language();
      const guidelines = this.store.guidelinesForReview(repoId);
      const prompt = incremental
        // The commit that was fetched, not the one the PR row last saw: the range the model is given is what gets recorded.
        ? prompts.incrementalPrompt({ pr: { ...pr, headSha }, language, depth: profile.depth, kind: profile.kind, sinceSha: incremental.sinceSha, carried: previous, existing, guidelines, remote })
        : prompts.reviewPrompt({ pr: { ...pr, headSha }, language, depth: profile.depth, kind: profile.kind, existing, guidelines, remote });

      /*
       * The reading itself is what is rationed, and only this part of it.
       * Everything before — the fetch, the plan, the existing findings — is
       * cheap and can happen while other reviews are still thinking, so the
       * queue is for the process and not for the pull request.
       */
      if (this.reviewSlots.active >= this.reviewSlots.size) {
        this.activity.line(key, 'Waiting for a free slot…');
      }
      const result = await this.reviewSlots.use(() =>
        this.claude.run({
          kind: 'review',
          cwd: repo.localPath,
          prompt,
          model: resolvedModel,
          allowedTools: rules.DEPTHS[profile.depth].tools,
          disallowedTools: rules.REVIEW_DENIED,
          schema: incremental ? prompts.INCREMENTAL_SCHEMA : prompts.SCHEMA,
          register: (handle) => this.activity.patch(key, { handle }),
          onEvent: (event) => this.activity.line(key, describeEvent(event)),
        }),
      );

      if (!result.ok) {
        const cancelled = result.cancelled;
        const message = cancelled ? 'Review cancelled.' : (result.stderr || 'Claude Code finished without returning a review.').slice(0, 1500);
        this.store.failReview(reviewId, message, cancelled ? 'CANCELLED' : 'FAILED');
        return { ok: false, error: message, cancelled };
      }
      // Every git command refused: it read nothing of the branch, whatever it says.
      const refused = rules.gitRefused(result);
      if (refused) {
        this.store.failReview(reviewId, refused);
        return { ok: false, error: refused };
      }
      // No tool at all: it did not open the diff, so what it said is not about this PR.
      if (result.toolUses === 0) {
        const message =
          'The model answered without opening the diff or reading a single file, so the review does not describe this PR. ' +
          'Retry, and if it happens again raise the depth: the higher levels use a more capable model.\n\nIt returned:\n' +
          String(result.text).slice(0, 500);
        this.store.failReview(reviewId, message);
        return { ok: false, error: message };
      }
      const denials = [...new Set(result.denials)];
      if (denials.length) this.activity.line(key, `WARNING: ${denials.length} tool(s) were denied: ${denials.join(', ')}`);

      const payload = result.structured ?? result.text;
      const parsed = rules.parseFindings(payload);
      // Carrying happens *after* the new findings are saved: saving deletes by review id first.
      this.store.replaceFindings(reviewId, repoId, prId, parsed.findings);
      let carry = null;
      if (incremental) {
        carry = { stillOpen: 0, fixed: 0, obsolete: 0 };
        const ids = new Set(previous.map((finding) => finding.id));
        for (const step of rules.carryPlan(previous, rules.parseCarried(payload, ids))) {
          if (step.verdict === 'STILL_OPEN') {
            this.store.carryForward(step.finding.id, reviewId, step.line);
            carry.stillOpen++;
          } else if (step.verdict === 'FIXED') {
            this.store.setResolution(step.finding.id, 'RESOLVED', step.evidence, 'VERIFY', step.commit);
            carry.fixed++;
          } else {
            this.store.setResolution(step.finding.id, 'RESOLVED', step.evidence, 'VERIFY', step.commit);
            this.store.closeFinding(step.finding.id, true);
            carry.obsolete++;
          }
        }
        this.activity.line(key, `Earlier findings: ${carry.stillOpen} still open, ${carry.fixed} fixed, ${carry.obsolete} no longer apply.`);
      }
      // Whatever is still open on the pull request from any earlier review — above all after a full review of rewritten history.
      const adopted = this.store.adoptLiveFindings(repoId, prId, reviewId);
      if (adopted) this.activity.line(key, `${adopted} earlier published comment(s) are still open; kept with this review.`);

      const spanish = rules.isSpanish(language);
      let body = rules.renderMarkdown(parsed.summary, parsed.findings, language);
      if (carry) {
        // An incremental review that says "found 2" while carrying 5 open undersells what is left.
        body += spanish ? `\n\n_Revisé sólo los commits nuevos desde \`${incremental.sinceSha.slice(0, 7)}\`.` : `\n\n_Reviewed only the new commits since \`${incremental.sinceSha.slice(0, 7)}\`.`;
        if (carry.stillOpen) body += spanish ? ` Quedan ${carry.stillOpen} observación(es) anterior(es) sin resolver.` : ` ${carry.stillOpen} earlier remark(s) are still open.`;
        if (carry.fixed) body += spanish ? ` ${carry.fixed} de la review anterior quedaron corregidas.` : ` ${carry.fixed} from the previous review were fixed.`;
        if (carry.obsolete) body += spanish ? ` ${carry.obsolete} dejaron de aplicar.` : ` ${carry.obsolete} no longer apply.`;
        body += '_';
      }
      if (denials.length) {
        body += spanish
          ? `\n\n> ⚠️ Esta review corrió con ${denials.length} herramienta(s) denegada(s) (${denials.join(', ')}), así que puede estar incompleta.`
          : `\n\n> ⚠️ This review ran with ${denials.length} tool(s) denied (${denials.join(', ')}), so it may be incomplete.`;
      }
      this.store.finishReview(reviewId, {
        body,
        sessionId: result.sessionId,
        costUsd: result.costUsd,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        cacheRead: result.cacheRead,
        cacheWrite: result.cacheWrite,
        deniedTools: denials.join('; ').slice(0, 1000),
        accountName: result.accountName,
      });
      const saved = this.store.review(reviewId);
      // Nothing that follows can turn a good review into an error: it is already saved.
      try {
        this.onFinished?.(repo, pr, saved);
      } catch {
        /* the review stands */
      }
      return { ok: true, review: saved };
    } catch (error) {
      const message = String(error?.message ?? error);
      if (reviewId) {
        try {
          this.store.failReview(reviewId, message);
        } catch {
          /* nothing more to do */
        }
      }
      return { ok: false, error: message };
    } finally {
      this.inFlight.delete(claim);
      this.activity.end(key);
      this.changed(repoId, prId);
    }
  }

  // --- verification and final pass ------------------------------------------------

  /**
   * Whether what we pointed out was fixed. Only what still waits for a verdict
   * is judged: a finding already closed — fixed by the app, dismissed, verified
   * before — would be asked about against a remote that does not have the fix
   * yet, and "unresolved" would overwrite a verdict that stood.
   */
  async verify(repoId, prId) {
    const repo = this.requireRepo(repoId);
    this.requireClone(repo);
    const pr = this.prOrThrow(repoId, prId);
    const review = this.store.latestDone(repoId, prId);
    if (!review) throw new Error('There is no finished review to verify.');
    const pending = this.store.findingsForReview(review.id).filter(rules.needsVerdict);
    if (!pending.length) throw new Error('Nothing left to verify: the published comments already have a verdict or are closed.');
    const key = this.key('verify', repoId, prId);
    if (this.activity.has(key)) throw new Error('A verification of this PR is already running.');
    this.activity.start(key, { kind: 'verify', repoId, prId, repoName: repo.name, title: pr.title });
    try {
      const fetched = await this.inClone(repo.localPath, () => this.fetchLive(repo, pr.targetBranch, pr.sourceBranch));
      // A verdict on refs that could not be brought up to date would be stamped on commits it never saw.
      if (!fetched.ok) throw this.fetchError(repo, fetched);
      const { remote } = fetched;
      const headSha = await this.fetchedHead(repo, pr, remote);
      const range = review.headSha && review.headSha !== headSha ? `${review.headSha}..${remote}/${pr.sourceBranch}` : `${remote}/${pr.targetBranch}...${remote}/${pr.sourceBranch}`;
      const { items, thread } = prompts.resolutionItems(pending, this.store.comments(repoId, prId));
      const result = await this.claude.run({
        kind: 'verify',
        cwd: repo.localPath,
        prompt: prompts.resolutionPrompt({ language: this.language(), prTitle: pr.title, range, items, thread }),
        model: repo.defaultModel || rules.DEPTHS.INTERMEDIATE.model,
        allowedTools: rules.DEPTHS.HEAVY.tools,
        disallowedTools: rules.REVIEW_DENIED,
        schema: prompts.RESOLUTION_SCHEMA,
        register: (handle) => this.activity.patch(key, { handle }),
        onEvent: (event) => this.activity.line(key, describeEvent(event)),
      });
      if (!result.ok) throw new Error(result.stderr || 'Claude Code returned no verdict.');
      // Believing a verdict that never looked at the diff would enable a merge.
      if (result.toolUses === 0) throw new Error('The model did not open the diff, so its verdict does not rest on the code.');
      if (rules.gitRefused(result)) throw new Error(rules.gitRefused(result));
      const parsed = rules.parseResolution(result.structured ?? result.text, new Set(pending.map((finding) => finding.id)));
      for (const item of parsed.items) this.store.setResolution(item.id, item.resolution, item.evidence, 'VERIFY', item.commit);
      let text = parsed.summary;
      const missing = pending.length - parsed.items.length;
      if (missing > 0) text += `\n\n⚠️ ${missing} remark(s) were left without a verdict: they stay unverified.`;
      this.store.setResolutionSummary(review.id, text, headSha);
      return { ok: true, summary: text, mergeable: parsed.mergeable };
    } finally {
      this.activity.end(key);
      this.changed(repoId, prId);
    }
  }

  /**
   * One finding, asked again of the branch as it is now.
   *
   * The whole review is the wrong tool for "the author already fixed this
   * one": it re-reads everything, costs a full review, and can still carry the
   * old finding forward. This reads the one finding against the current refs.
   * Fixed or no longer applying: a draft is dismissed (it must not go out) and
   * a published one is resolved; still true: it stays, with the reason why.
   */
  async recheckFinding(findingId) {
    const finding = this.store.finding(findingId);
    if (!finding) throw new Error('That finding is gone.');
    const repo = this.requireRepo(finding.repoId);
    this.requireClone(repo);
    const pr = this.prOrThrow(finding.repoId, finding.prId);
    const key = `recheck:${findingId}`;
    if (this.activity.has(key)) throw new Error('That finding is already being checked again.');
    this.activity.start(key, { kind: 'recheck', repoId: repo.id, prId: pr.id, repoName: repo.name, title: finding.title, findingId });
    this.changed(repo.id, pr.id);
    try {
      const fetched = await this.inClone(repo.localPath, () => this.fetchLive(repo, pr.targetBranch, pr.sourceBranch));
      if (!fetched.ok) throw this.fetchError(repo, fetched);
      const headSha = await this.fetchedHead(repo, pr, fetched.remote);
      const reviewed = this.store.review(finding.reviewId);
      const thread = finding.publishedId
        ? this.store.comments(repo.id, pr.id)
          .filter((comment) => !comment.deleted && (comment.parentId === finding.publishedId || comment.commentId === finding.publishedId))
          .sort((a, b) => String(a.createdOn).localeCompare(String(b.createdOn)))
          .map((comment) => ({ author: comment.author, body: comment.body, ours: comment.ours }))
        : [];
      const result = await this.claude.run({
        kind: 'recheck',
        cwd: repo.localPath,
        prompt: prompts.recheckPrompt({ finding, prTitle: pr.title, remote: fetched.remote, source: pr.sourceBranch, target: pr.targetBranch, reviewedAt: reviewed?.headSha ?? null, language: this.language(), thread }),
        model: repo.defaultModel || rules.DEPTHS.INTERMEDIATE.model,
        allowedTools: rules.DEPTHS.HEAVY.tools,
        disallowedTools: rules.REVIEW_DENIED,
        schema: prompts.RECHECK_SCHEMA,
        register: (handle) => this.activity.patch(key, { handle }),
        onEvent: (event) => this.activity.line(key, describeEvent(event)),
      });
      if (!result.ok) throw new Error(result.stderr || 'Claude Code returned no verdict.');
      // A verdict that never opened the code would dismiss a finding on a guess.
      if (result.toolUses === 0) throw new Error('The model did not open the code, so its verdict does not rest on it.');
      if (rules.gitRefused(result)) throw new Error(rules.gitRefused(result));
      const outcome = rules.parseRecheck(result.structured ?? result.text);
      const at = String(headSha ?? '').slice(0, 7);
      const note = `Checked again on ${at}: ${outcome.evidence}`;
      if (outcome.verdict === 'STILL') {
        // Published: an answer to "is it fixed?". A draft has not been asked that yet, so it only carries the note.
        this.store.setResolution(finding.id, finding.publishedId ? 'UNRESOLVED' : null, note, 'RECHECK');
      } else {
        this.store.setResolution(finding.id, outcome.verdict === 'FIXED' ? 'RESOLVED' : 'WONT_FIX', note, 'RECHECK', outcome.commit);
        if (!finding.publishedId) this.store.dismissFinding(finding.id, true);
      }
      return { ok: true, verdict: outcome.verdict, evidence: outcome.evidence, head: at };
    } finally {
      this.activity.end(key);
      this.changed(repo.id, pr.id);
    }
  }

  /** The last look before merging: is there anything here that must not go in? */
  async finalPass(repoId, prId) {
    const repo = this.requireRepo(repoId);
    this.requireClone(repo);
    const pr = this.prOrThrow(repoId, prId);
    const review = this.store.latestDone(repoId, prId);
    if (!review) throw new Error('Run a review before the final pass.');
    const key = this.key('final', repoId, prId);
    if (this.activity.has(key)) throw new Error('A final pass of this PR is already running.');
    this.activity.start(key, { kind: 'final', repoId, prId, repoName: repo.name, title: pr.title });
    try {
      const fetched = await this.inClone(repo.localPath, () => this.fetchLive(repo, pr.targetBranch, pr.sourceBranch));
      if (!fetched.ok) throw this.fetchError(repo, fetched);
      const { remote } = fetched;
      const headSha = await this.fetchedHead(repo, pr, remote);
      const range = `${remote}/${pr.targetBranch}...${remote}/${pr.sourceBranch}`;
      const discussedList = this.store
        .findingsForReview(review.id)
        .filter((finding) => finding.publishedId)
        .map((finding) => `- [${finding.filePath}${finding.lineNo ? `:${finding.lineNo}` : ''}] ${finding.title}`)
        .join('\n');
      const discussed = `${discussedList ? `LO QUE YA SE DISCUTIO EN ESTE PR (no lo repitas)\n${discussedList}` : ''}\n\n${prompts.guidelinesSection(this.store.guidelinesForReview(repoId))}`;
      const result = await this.claude.run({
        kind: 'final-pass',
        cwd: repo.localPath,
        prompt: prompts.finalPassPrompt({ language: this.language(), prTitle: pr.title, range, discussed }),
        model: repo.defaultModel || rules.DEPTHS.HEAVY.model,
        allowedTools: rules.DEPTHS.HEAVY.tools,
        disallowedTools: rules.REVIEW_DENIED,
        schema: prompts.FINAL_PASS_SCHEMA,
        register: (handle) => this.activity.patch(key, { handle }),
        onEvent: (event) => this.activity.line(key, describeEvent(event)),
      });
      if (!result.ok) throw new Error(result.stderr || 'Claude Code returned no verdict.');
      if (result.toolUses === 0) throw new Error('The model did not open the diff: a final pass that did not look at the code cannot decide anything.');
      if (rules.gitRefused(result)) throw new Error(rules.gitRefused(result));
      const parsed = rules.parseFinalPass(result.structured ?? result.text);
      const text = rules.finalPassText(parsed);
      this.store.setFinalPass(review.id, headSha, text, parsed.blockers.length);
      return { ok: true, summary: text, blockers: parsed.blockers.length, mergeable: parsed.mergeable };
    } finally {
      this.activity.end(key);
      this.changed(repoId, prId);
    }
  }

  // --- replies -----------------------------------------------------------------------

  /** Drafts the answer to one reply. Publishes nothing. At most three run at once; the rest queue. */
  draftReply(replyId) {
    return this.once(`draft:${replyId}`, () => this.draftReplyNow(replyId));
  }

  async draftReplyNow(replyId) {
    const draft = this.store.reply(replyId);
    if (!draft) throw new Error('That reply is gone.');
    const key = this.key('reply', draft.repoId, `${draft.prId}:${replyId}`);
    return this.replySlots.use(async () => {
      const repo = this.requireRepo(draft.repoId);
      const pr = this.prOrThrow(draft.repoId, draft.prId);
      /*
       * `replyId` is on the run because the panel needs to know *which* answer
       * is being drafted, and the only thing it had to go on was the title —
       * "Reply to Braian Chavez" — matched by substring. Two threads with the
       * same person on one pull request are the same title, so drafting one
       * showed both as drafting and took both buttons away. A thread is a thing
       * with an id; say the id.
       */
      this.activity.start(key, {
        kind: 'reply',
        repoId: repo.id,
        prId: pr.id,
        replyId,
        repoName: repo.name,
        title: `Reply to ${draft.theirAuthor}`,
      });
      try {
        this.requireClone(repo);
        // A reply is text and is written even when the fetch failed; read from the forge's remote when there is one.
        const remote = (await this.inClone(repo.localPath, () => this.fetchLive(repo, pr.targetBranch, pr.sourceBranch))).remote ?? 'origin';
        const result = await this.claude.run({
          kind: 'reply',
          cwd: repo.localPath,
          prompt: prompts.replyPrompt({
            language: this.language(),
            prTitle: pr.title,
            range: `${remote}/${pr.targetBranch}...${remote}/${pr.sourceBranch}`,
            ourComment: draft.ourBody,
            theirAuthor: draft.theirAuthor,
            theirBody: draft.theirBody,
            filePath: draft.filePath,
            lineNo: draft.lineNo,
          }),
          // Intermediate: it has to be able to open the file to check what they say.
          model: repo.defaultModel || rules.DEPTHS.INTERMEDIATE.model,
          allowedTools: rules.DEPTHS.INTERMEDIATE.tools,
          disallowedTools: rules.REVIEW_DENIED,
          register: (handle) => this.activity.patch(key, { handle }),
          onEvent: (event) => this.activity.line(key, describeEvent(event)),
        });
        if (!result.ok || !result.text.trim()) throw new Error(result.stderr || 'Claude Code returned no answer.');
        this.store.saveReplyDraft(replyId, result.text.trim(), result.costUsd);
        return { ok: true, body: result.text.trim() };
      } catch (error) {
        this.store.failReply(replyId, String(error?.message ?? error));
        throw error;
      } finally {
        this.activity.end(key);
        this.changed(draft.repoId, draft.prId);
      }
    });
  }

  /** The answer hangs from the comment it answers. */
  publishReply(replyId, body) {
    return this.once(`reply:${replyId}`, () => this.publishReplyNow(replyId, body));
  }

  async publishReplyNow(replyId, body) {
    const draft = this.store.reply(replyId);
    if (!draft) throw new Error('That reply is gone.');
    const text = String(body ?? draft.body ?? '').trim();
    if (!text) throw new Error('The answer is empty.');
    const repo = this.requireRepo(draft.repoId);
    this.store.saveReplyDraft(replyId, text);
    const posted = await this.forge.of(repo).reply(draft.prId, draft.theirCommentId, text);
    this.store.markReplyPublished(replyId, posted.id, posted.url);
    await this.syncQuietly(repo, draft.prId);
    return { ok: true, url: posted.url };
  }

  /** A reminder hung from our own comment. A template the person edits; never sent on its own. */
  async followUp(findingId, body) {
    const finding = this.store.finding(findingId);
    if (!finding?.publishedId) throw new Error('That comment is not published yet, so there is no thread to remind in.');
    const repo = this.requireRepo(finding.repoId);
    const posted = await this.forge.of(repo).reply(finding.prId, finding.publishedId, String(body ?? '').trim() || rules.followUpText(finding, this.language()));
    this.store.markFollowedUp(findingId);
    await this.syncQuietly(repo, finding.prId);
    return { ok: true, url: posted.url };
  }

  async syncQuietly(repo, prId) {
    try {
      await this.syncComments(repo, prId);
    } catch {
      /* what was published stands; the copy of the thread catches up next time */
    }
    this.changed(repo.id, prId);
  }

  // --- publishing ----------------------------------------------------------------------

  /** The general comment. The publication stores the exact text sent, not what the draft says later. */
  /**
   * A comment on the pull request, in your own words.
   *
   * Not a review and not a finding: nothing is recorded against it, nothing is
   * verified later, and it does not move the readiness. It is you saying
   * something in the place the discussion lives.
   */
  async comment(repoId, prId, text) {
    const repo = this.requireRepo(repoId);
    const body = String(text ?? '').trim();
    if (!body) throw new Error('The comment is empty.');
    try {
      const posted = await this.forge.of(repo).comment(prId, body);
      return { ok: true, url: posted?.url ?? null };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  async publishReview(reviewId, body) {
    const review = this.store.review(reviewId);
    if (!review) throw new Error('That review is gone.');
    const repo = this.requireRepo(review.repoId);
    const text = String(body ?? review.body ?? '').trim();
    if (!text) throw new Error('The comment is empty.');
    this.store.saveReviewBody(reviewId, text);
    const posted = await this.forge.of(repo).comment(review.prId, text);
    this.store.recordPublication(reviewId, repo.id, review.prId, posted.id, posted.url, text);
    this.store.markReviewPublished(reviewId, posted.url);
    await this.syncQuietly(repo, review.prId);
    return { ok: true, url: posted.url };
  }

  /** One finding as an inline comment. A failure is kept on the finding, not in a toast that goes away. */
  /**
   * One at a time per thing posted. Publish on a card while Publish all runs,
   * or a draft asked for twice, would otherwise both reach the forge before
   * either is stored: the second caller waits for the first and gets its answer.
   */
  once(key, work) {
    this.posting ??= new Map();
    const running = this.posting.get(key);
    if (running) return running;
    const promise = Promise.resolve().then(work).finally(() => this.posting.delete(key));
    this.posting.set(key, promise);
    return promise;
  }

  publishFinding(findingId) {
    return this.once(`finding:${findingId}`, () => this.publishFindingNow(findingId));
  }

  async publishFindingNow(findingId) {
    const finding = this.store.finding(findingId);
    if (!finding) throw new Error('That finding is gone.');
    if (finding.publishedId) return { ok: true, url: finding.publishedUrl };
    const repo = this.requireRepo(finding.repoId);
    const pr = this.prOrThrow(finding.repoId, finding.prId);
    // Already on the PR under another road? Then it is published, and posting it again would say it twice.
    this.reconcilePublished(repo, finding.prId);
    const again = this.store.finding(findingId);
    if (again.publishedId) return { ok: true, url: again.publishedUrl, alreadyThere: true };
    try {
      const posted = await this.forge.of(repo).inline(finding.prId, rules.findingComment(finding, this.language()), finding.filePath, finding.lineNo, await this.anchorCommit(repo, pr, this.store.review(finding.reviewId)?.headSha));
      this.store.markFindingPublished(findingId, posted.id, posted.url);
      this.store.markPublishedIfComplete(finding.reviewId, posted.url);
      // Whoever listens (the channel announcement) hears it; a listener's failure is not the publish's.
      try {
        this.onPublished?.(repo.id, finding.prId, findingId);
      } catch {
        /* not the publish's problem */
      }
      await this.syncQuietly(repo, finding.prId);
      return { ok: true, url: posted.url };
    } catch (error) {
      this.store.failFindingPublish(findingId, String(error?.message ?? error));
      this.changed(repo.id, finding.prId);
      throw error;
    }
  }

  /** Every finding still waiting, then every note. One failing does not stop the rest. */
  async publishAll(repoId, prId, { notes: withNotes = true } = {}) {
    // The thread as it is now first: what was published elsewhere since it was last read is not published again.
    try {
      await this.syncComments(this.requireRepo(repoId), prId);
    } catch {
      /* publishing does not wait on reading; each finding still checks what is stored */
    }
    const review = this.store.latestDone(repoId, prId);
    const findings = review ? this.store.findingsForReview(review.id).filter((finding) => !rules.settled(finding)) : [];
    // A note is something a person wrote and chose not to say yet; only a person publishes one.
    const notes = withNotes ? this.store.notes(repoId, prId).filter((note) => !note.publishedId) : [];
    let published = 0;
    const errors = [];
    for (const finding of findings) {
      try {
        await this.publishFinding(finding.id);
        published++;
      } catch (error) {
        errors.push(`${finding.title}: ${String(error?.message ?? error).slice(0, 200)}`);
      }
    }
    for (const note of notes) {
      try {
        await this.publishNote(note.id);
        published++;
      } catch (error) {
        errors.push(`note on ${note.filePath}: ${String(error?.message ?? error).slice(0, 200)}`);
      }
    }
    return { ok: errors.length === 0, published, errors };
  }

  publishNote(noteId) {
    return this.once(`note:${noteId}`, () => this.publishNoteNow(noteId));
  }

  async publishNoteNow(noteId) {
    const note = this.store.note(noteId);
    if (!note) throw new Error('That note is gone.');
    if (note.publishedId) return { ok: true, url: note.publishedUrl };
    const repo = this.requireRepo(note.repoId);
    const pr = this.prOrThrow(note.repoId, note.prId);
    const posted = await this.forge.of(repo).inline(note.prId, note.body, note.filePath, note.lineNo, pr.headSha);
    this.store.markNotePublished(noteId, posted.id, posted.url);
    await this.syncQuietly(repo, note.prId);
    return { ok: true, url: posted.url };
  }

  // --- stances, decline, merge ------------------------------------------------------------

  async stance(repoId, prId, action) {
    const repo = this.requireRepo(repoId);
    const forge = this.forge.of(repo);
    const me = this.store.pref('me.author', '') || 'us';
    if (action === 'approve') {
      await forge.approve(prId);
      this.store.recordStance(repoId, prId, me, 'APPROVED');
    } else if (action === 'requestChanges') {
      await forge.requestChanges(prId);
      this.store.recordStance(repoId, prId, me, 'CHANGES_REQUESTED');
    } else if (action === 'unapprove') {
      await forge.unapprove(prId);
      this.store.clearOurStance(repoId, prId);
    } else if (action === 'undoRequestChanges') {
      await forge.undoRequestChanges(prId);
      this.store.clearOurStance(repoId, prId);
    } else {
      throw new Error(`Unknown stance: ${action}`);
    }
    this.seeStances(repoId, prId);
    this.changed(repoId, prId);
    return { ok: true };
  }

  async decline(repoId, prId, reason) {
    if (!String(reason ?? '').trim()) throw new Error('Declining needs a reason: it is posted as a comment first.');
    const repo = this.requireRepo(repoId);
    await this.forge.of(repo).decline(prId, reason);
    const pr = this.store.pr(repoId, prId);
    if (pr) this.store.upsertPr(repoId, { ...pr, state: 'DECLINED' });
    this.changed(repoId, prId);
    return { ok: true };
  }

  /**
   * Whether this branch would land on its target, written down where it is shown.
   *
   * Asked of the clone, not of the provider: GitHub answers `mergeable: null`
   * while it works it out in the background and Bitbucket does not answer at
   * all, whereas the clone has both sides already the moment a review has
   * fetched them. `merge-tree` performs the merge in the object database and
   * writes nothing to the working tree, so a clone somebody is using is not
   * disturbed by being asked.
   *
   * Refs rather than branch names, because the local branches may be anywhere:
   * what was just fetched is what `<remote>/` points at — the forge's remote
   * (remoteOf), which in a clone moved to Forgejo is often not `origin`.
   */
  async checkConflicts(repoId, prId, { fetch = false, notes = null } = {}) {
    const repo = this.requireRepo(repoId);
    const pr = this.prOrThrow(repoId, prId);
    if (!repo.localPath) return null;
    const askedAt = Date.now();
    if (fetch) {
      const got = await this.inClone(repo.localPath, () => this.fetchLive(repo, pr.targetBranch, pr.sourceBranch));
      if (!got.ok) {
        this.conflictMisses.set(`${repoId}:${prId}`, { at: Date.now(), updatedOn: pr.updatedOn ?? null });
        return null;
      }
      this.conflictMisses.delete(`${repoId}:${prId}`);
    }
    const { paths, shas } = await this.conflictsOf(repo, pr);
    /*
     * "Could not tell" is not an answer, so it does not get stamped as one.
     *
     * `null` means nobody was able to work it out — a git too old for
     * `--write-tree`, a ref missing for a moment after a rename. Writing the
     * time alongside it made the freshness check treat the non-answer as
     * current and refuse to ask again for ten minutes, so a transient failure
     * became ten minutes of not knowing.
     */
    if (paths === null) return null;
    this.store.setConflicts(repoId, prId, paths, { shas, askedAt });
    this.noteNewConflicts(repo, pr, paths, shas, notes);
    this.changed(repoId, prId);
    return paths;
  }

  /**
   * A pull request that merged cleanly and now does not: said once, with the
   * files and the one thing to do, and a click that opens it.
   *
   * The board turned the chip red and that was all — nobody looks at the
   * board the moment develop moves, and the author found out at the merge.
   * Only a change from a known clean answer is news: a first answer, or one
   * after "could not tell", is the board's to show. Said once per head and
   * file list, whichever of the two checks got there first; a clean answer
   * resets it, so conflicting again later is said again.
   */
  noteNewConflicts(repo, before, paths, shas, notes = null) {
    const key = `${repo.id}:${before.id}`;
    if (!Array.isArray(paths)) return;
    this.conflictsTold ??= new Map();
    if (!paths.length) {
      this.conflictsTold.delete(key);
      return;
    }
    if (before.state !== 'OPEN' || !Array.isArray(before.conflicts) || before.conflicts.length) return;
    const said = `${shas?.source ?? ''}\0${[...paths].sort().join('\0')}`;
    if (this.conflictsTold.get(key) === said) return;
    this.conflictsTold.set(key, said);
    const target = before.targetBranch || 'the target';
    const then = String(before.conflictsShas?.source ?? '');
    const branchMoved = Boolean(then && shas?.source && !String(shas.source).startsWith(then) && !then.startsWith(String(shas.source)));
    // A pull request foreseen to conflict with this one, merged (or closed) since: the likeliest reason, named.
    const landed = (this.predicted?.get(repo.id)?.get(Number(before.id)) ?? [])
      .find((one) => this.store.pr(repo.id, one.prId)?.state !== 'OPEN' && one.files.some((file) => paths.includes(file)));
    const why = branchMoved ? `New commits on ${before.sourceBranch}` : landed ? `#${landed.prId} went into ${target}` : `${target} moved`;
    const names = paths.slice(0, 5).join(', ') + (paths.length > 5 ? ` and ${paths.length - 5} more` : '');
    const note = {
      prId: Number(before.id),
      files: paths.length,
      target,
      why,
      title: `Conflicts now · ${repo.name} #${before.id}`,
      body: `${why}: ${paths.length} file${paths.length === 1 ? '' : 's'} no longer merge${paths.length === 1 ? 's' : ''} into ${target} — ${names}. Open it and press "Resolve the conflicts…".`,
      place: { view: 'pr', repoId: repo.id, prId: Number(before.id), focus: 'conflicts' },
    };
    // Part of a sweep: said with the others at its end.
    if (Array.isArray(notes)) notes.push(note);
    else this.notify(note.title, note.body, note.place);
  }

  /**
   * The pull requests one sweep found newly conflicting, said as one.
   *
   * After the app was closed over a release, the first sweep found a dozen
   * pull requests conflicting with the develop that moved meanwhile, and said
   * so a dozen times. One is said as before (and opens that PR's conflict
   * card); more are one notification naming them, opening the repository's
   * list where every one shows its chip.
   */
  tellNewConflicts(repo, notes) {
    if (!Array.isArray(notes) || !notes.length) return;
    if (notes.length === 1) {
      this.notify(notes[0].title, notes[0].body, notes[0].place);
      return;
    }
    // One cause named only when it is every one's cause; mixed causes are each PR's to show.
    const whys = new Set(notes.map((note) => note.why));
    const why = whys.size === 1 ? `${[...whys][0]}: ` : '';
    const listed = notes.slice(0, 6).map((note) => `#${note.prId} (${note.files} file${note.files === 1 ? '' : 's'})`).join(', ');
    const more = notes.length > 6 ? ` and ${notes.length - 6} more` : '';
    this.notify(
      `Conflicts now · ${repo.name}: ${notes.length} pull requests`,
      `${why}${listed}${more} no longer merge. Open each and press "Resolve the conflicts…".`,
      { view: 'prs', repoId: repo.id },
    );
  }

  /**
   * Conflicts between open pull requests of the same target, before either
   * merges: "will conflict with #X once that merges".
   *
   * Two branches that each merge cleanly into develop can still change the
   * same lines, and the second to merge finds out at its merge — the board
   * said "✓ merges" of both. Asked in the clone, no Claude and no network:
   * only pairs whose changed files overlap (one `diff --name-only` per
   * branch), at most PREDICT_PAIRS new pairs a sweep, each by merging the
   * first into the target as a commit nobody points at and then the second
   * onto that. Only conflicts the second does not already have with the
   * target are counted. Kept per commit triple, so nothing moved is nothing
   * asked; a pull request that merged drops out at the next sweep (its
   * partner's own answer then says the rest), and until then
   * `predictedOf` says it landed.
   */
  predictConflicts(repoId) {
    /*
     * One at a time per repository. Two list reads close together each chained
     * one after their sweep, and both read the same cache and asked the same
     * pairs — twice the merge-trees, twice the budget. A second ask joins the
     * first and is run once more after it, when the answers it read may be new.
     */
    this.predicting ??= new Map();
    const running = this.predicting.get(repoId);
    if (running) {
      (this.predictAgain ??= new Set()).add(repoId);
      return running;
    }
    const run = this.foresee(repoId).finally(() => {
      this.predicting.delete(repoId);
      if (this.predictAgain?.delete(repoId)) this.predictConflicts(repoId).catch(() => {});
    });
    this.predicting.set(repoId, run);
    return run;
  }

  async foresee(repoId) {
    const repo = this.requireRepo(repoId);
    if (!repo.localPath || !this.git.conflictsAfter || !this.git.branchFiles) return;
    this.predicted ??= new Map();
    this.predictKept ??= new Map();
    const open = this.store.prs(repoId, { states: ['OPEN'] })
      .filter((pr) => pr.targetBranch && pr.conflictsShas?.target && pr.conflictsShas?.source && Array.isArray(pr.conflicts) && !conflictsHeadMoved(pr));
    const byTarget = new Map();
    for (const pr of open) {
      // Only answers about the same target commit can be put side by side; the rest wait for their own answer to be renewed.
      const group = `${pr.targetBranch}\0${pr.conflictsShas.target}`;
      byTarget.set(group, [...(byTarget.get(group) ?? []), pr]);
    }
    // After a restart the pairs worked out before it are read back: nothing moved is nothing asked, across restarts too.
    if (!this.predictKept.has(repoId)) this.predictKept.set(repoId, new Map(Object.entries(this.store.foreseenKept?.(repoId) ?? {})));
    const kept = this.predictKept.get(repoId);
    const keep = new Map();
    const found = new Map();
    let budget = PREDICT_PAIRS;
    const add = (prId, other, files) => found.set(prId, [...(found.get(prId) ?? []), { prId: other, files }]);
    /*
     * An order nobody stated: a branch cut from another open pull request's
     * branch carries its commits, so that one has to go in first — merged the
     * other way round, the second would bring the first in unreviewed as part
     * of itself. `after`: prId → the pull requests it has to follow, and why.
     */
    const after = new Map();
    const follow = (prId, first, why) => after.set(prId, [...(after.get(prId) ?? []), { prId: first, why }]);
    for (const prs of byTarget.values()) {
      if (prs.length < 2) continue;
      const target = prs[0].conflictsShas.target;
      // Each branch's changed files, read only for a pair not already known: after a restart, none.
      const changedOf = async (pr) => {
        const key = `files\0${target}\0${pr.conflictsShas.source}`;
        if (!keep.has(key)) keep.set(key, kept.has(key) ? kept.get(key) : await Promise.resolve(this.git.branchFiles(repo.localPath, target, pr.conflictsShas.source)).catch(() => null));
        return keep.get(key);
      };
      // Built on another one: its head is inside this branch, and not yet in the target.
      if (this.git.isAncestor) {
        for (const a of prs) {
          for (const b of prs) {
            if (a === b || a.conflictsShas.source === b.conflictsShas.source) continue;
            const key = `stack\0${target}\0${a.conflictsShas.source}\0${b.conflictsShas.source}`;
            let stacked = kept.has(key) ? kept.get(key) : null;
            if (stacked === null) stacked = Boolean(await Promise.resolve(this.git.isAncestor(repo.localPath, a.conflictsShas.source, b.conflictsShas.source)).catch(() => false));
            keep.set(key, stacked);
            if (stacked) follow(b.id, a.id, 'built');
          }
        }
      }
      for (let i = 0; i < prs.length; i++) {
        for (let j = i + 1; j < prs.length; j++) {
          let [first, second] = [prs[i], prs[j]];
          // The one that merges cleanly goes first; neither does → each has its own conflicts to resolve first, nothing to foresee.
          if (first.conflicts.length) [first, second] = [second, first];
          if (first.conflicts.length) continue;
          const key = `pair\0${target}\0${first.conflictsShas.source}\0${second.conflictsShas.source}`;
          let files;
          if (kept.has(key)) files = kept.get(key);
          else {
            const a = await changedOf(first);
            const b = await changedOf(second);
            if (!Array.isArray(a) || !Array.isArray(b)) continue;
            const theirs = new Set(b);
            // No file in common: nothing to merge-tree, and known clean.
            if (!a.some((file) => theirs.has(file))) files = [];
            else if (budget > 0) {
              budget--;
              files = await Promise.resolve(this.git.conflictsAfter(repo.localPath, target, first.conflictsShas.source, second.conflictsShas.source)).catch(() => null);
            } else continue;
          }
          keep.set(key, files);
          if (!Array.isArray(files)) continue;
          const fresh = files.filter((file) => !second.conflicts.includes(file));
          if (!fresh.length) continue;
          add(first.id, second.id, fresh);
          add(second.id, first.id, fresh);
          // Two that touch the same lines: the older first, so the newer one is the one rebased onto it — unless one is built on the other, which says it already.
          const [older, newer] = first.id < second.id ? [first, second] : [second, first];
          if (!(after.get(older.id) ?? []).some((one) => one.prId === newer.id)) follow(newer.id, older.id, 'clash');
        }
      }
    }
    // A pull request that just closed or moved on drops out of every group with the sweep that sees it: its pairs are not kept.
    this.predictKept.set(repoId, keep);
    const pairs = Object.fromEntries([...keep].filter(([key]) => key.startsWith('pair\0')));
    if (JSON.stringify(pairs) !== JSON.stringify(Object.fromEntries([...kept].filter(([key]) => key.startsWith('pair\0'))))) {
      try {
        this.store.setForeseenKept?.(repoId, pairs);
      } catch {
        /* kept in memory all the same; a restart works them out again */
      }
    }
    const before = JSON.stringify([...(this.predicted.get(repoId) ?? new Map())]) + JSON.stringify([...(this.ordered?.get(repoId) ?? new Map())]);
    this.predicted.set(repoId, found);
    this.ordered ??= new Map();
    this.ordered.set(repoId, after);
    if (JSON.stringify([...found]) + JSON.stringify([...after]) !== before) this.changed(repoId);
  }

  /**
   * The open pull requests this one is foreseen to conflict with, for the PR
   * screen and the board: `[{ prId, title, files, landed }]`. `landed` is one
   * that has merged (or closed) since it was foreseen: its target moved, this
   * one's own answer is being asked again, and the files are the likeliest.
   */
  /**
   * The open pull requests this one should merge after, found rather than
   * declared: `[{ prId, title, why }]` — `built` when its branch was cut from
   * that one's, `clash` when both change the same lines and that one is older.
   * Only those still open: one that went in is no longer an order to follow.
   */
  orderOf(repoId, prId) {
    const list = this.ordered?.get(repoId)?.get(Number(prId)) ?? [];
    const seen = new Set();
    return list
      .filter((one) => (seen.has(one.prId) ? false : seen.add(one.prId)))
      .map((one) => ({ one, other: this.store.pr(repoId, one.prId) }))
      .filter(({ other }) => other && other.state === 'OPEN')
      .map(({ one, other }) => ({ prId: one.prId, title: other.title ?? '', why: one.why }));
  }

  predictedOf(repoId, prId) {
    const list = this.predicted?.get(repoId)?.get(Number(prId)) ?? [];
    return list.map((one) => {
      const other = this.store.pr(repoId, one.prId);
      return { prId: one.prId, title: other?.title ?? '', author: other?.author ?? null, files: one.files, landed: Boolean(other && other.state !== 'OPEN') };
    });
  }

  /**
   * `merge-tree` of the fetched target and branch, asked of the two commits
   * the refs name right now and answered with them: an answer only holds for
   * those two, and recording them is what lets it be dropped once either moves.
   */
  async conflictsOf(repo, pr) {
    // No remote on the forge: nothing read here would be the pull request's, so "could not tell".
    const remote = await this.remoteName(repo);
    if (!remote) return { paths: null, shas: null };
    const targetRef = `${remote}/${pr.targetBranch}`;
    const sourceRef = `${remote}/${pr.sourceBranch}`;
    const target = (await this.git.revParse?.(repo.localPath, targetRef)) || null;
    const source = (await this.git.revParse?.(repo.localPath, sourceRef)) || null;
    const paths = await this.git.conflicts(repo.localPath, target ?? targetRef, source ?? sourceRef);
    if (!target || !source) return { paths, shas: null };
    /*
     * How far behind the target the branch is, from the same two commits:
     * GitHub says "behind" only when the branch must be up to date, Bitbucket
     * never, so the clone that already has both is asked — no extra fetch.
     * Kept with the two shas it is about, so it goes stale with them.
     */
    const behind = paths === null ? null : await Promise.resolve().then(() => this.git.behindCount?.(repo.localPath, source, target)).catch(() => null);
    // And how it last took the target in — merged, rebased, or not since it was cut — so each pull request can say so.
    const sync = paths === null ? null : await Promise.resolve().then(() => this.git.syncState?.(repo.localPath, source, target)).catch(() => null);
    return { paths, shas: { target, source, ...(Number.isInteger(behind) ? { behind } : {}), ...(sync ? { sync } : {}) } };
  }

  /**
   * Why the last merge from here was refused, while it still says something
   * true: the same head, and nothing read since says otherwise (a build gone
   * green, conflicts gone — see `rules.refusalStands`). One that does not is
   * cleared, so the merge card and the board row stop saying it.
   */
  mergeRefusal(repoId, prId) {
    const pr = this.store.pr(repoId, prId);
    const refusal = pr?.mergeRefusal;
    if (!refusal) return null;
    const reviewed = refusal.reason === 'head-moved' ? this.store.latestDone?.(repoId, prId) ?? null : null;
    if (!rules.refusalStands(pr, refusal, Date.now(), { stances: this.stancesNow(repoId, prId, pr), reviewed })) {
      this.store.setMergeRefusal(repoId, prId, null);
      return null;
    }
    return refusal;
  }

  /**
   * A merge that did not happen, said so that something can be done about it:
   * the reason (one the panel has a next step for), the sentence, and the head
   * it was about. Stored with the pull request, so the merge card, the board
   * row and a restart of the app all still say it.
   */
  refuse(repoId, prId, reason, message, extra = {}) {
    const pr = this.store.pr(repoId, prId);
    const counted = this.stancesNow(repoId, prId, pr);
    // The stances as they were, so a later approval (or a request withdrawn) is seen to have changed them.
    const stances = ['approvals', 'changes-requested'].includes(reason) && counted ? { approved: counted.approved, changes: counted.changes } : undefined;
    const refusal = { reason, message, headSha: pr?.headSha ?? null, at: new Date().toISOString(), ...(stances ? { stances } : {}), ...extra };
    this.store.setMergeRefusal(repoId, prId, refusal);
    this.changed(repoId, prId);
    return Object.assign(new Error(message), { refusal });
  }

  /**
   * The build of the pull request's head, asked of the forge and kept, so the
   * board can say "build failed" before anybody presses Merge. `null` when the
   * forge cannot say (no checks API, a network failure): not knowing is not
   * failing, and an earlier answer is left as it was.
   */
  async readChecks(repoId, prId) {
    const repo = this.requireRepo(repoId);
    const client = this.forge.of(repo);
    const pr = this.store.pr(repoId, prId);
    if (!pr?.headSha || typeof client.checks !== 'function' || this.leftBehind(repo)) return null;
    const summary = await client.checks(pr.headSha).catch(() => null);
    if (!summary) return null;
    return this.keepChecks(repoId, prId, pr.headSha, summary);
  }

  keepChecks(repoId, prId, headSha, summary) {
    // A GitHub Actions job keeps its id: it is what "Re-run" asks GitHub to run again.
    const slim = (items) => (items ?? []).slice(0, 20).map((one) => ({ name: one.name, url: one.url ?? '', ...(one.jobId ? { jobId: String(one.jobId) } : {}) }));
    const checks = {
      state: summary.state,
      headSha,
      at: new Date().toISOString(),
      failed: slim(summary.failed),
      pending: slim(summary.pending),
      count: summary.checks?.length ?? 0,
      // Every name that reported, so a required check that never did can be told apart from one that passed.
      names: [...new Set((summary.checks ?? []).map((one) => one.name))].slice(0, 50),
    };
    // Passed with a warning (Forgejo): a protected target's required-checks gate does not take it (rules.mergeHold).
    if (summary.warned?.length) checks.warned = slim(summary.warned);
    const before = this.store.pr(repoId, prId)?.checks;
    // A re-run asked for a moment ago, of this head, that the CI has not picked up yet: still being waited for.
    if (summary.state === 'FAILED' && before?.rerunAt && before.headSha === headSha && Date.now() - Date.parse(before.rerunAt) < RERUN_WATCH) checks.rerunAt = before.rerunAt;
    this.store.setChecks(repoId, prId, checks);
    if (before?.state !== checks.state || before?.headSha !== headSha) this.changed(repoId, prId);
    return checks;
  }

  /**
   * The build of a pull request's head as it is now, red — for "Fix the
   * build" and "Re-run": the head asked of the forge first (a push since makes
   * the old build beside the point), its checks read fresh and kept. Throws,
   * saying so, when the build is not red (`what` is what there is then nothing of).
   */
  async freshFailedBuild(repoId, prId, what = 'to fix') {
    const repo = this.requireRepo(repoId);
    let pr = this.prOrThrow(repoId, prId);
    const client = this.forge.of(repo);
    const name = forgeName(repo.provider);
    this.notLeftBehind(repo, `the build ${what}`);
    if (typeof client.checks !== 'function') throw new Error(`The build of ${repo.name} cannot be read from ${name}.`);
    const now = await client.get(prId).catch(() => null);
    if (now && !this.movedSince(repo)) {
      if (now.headSha && now.headSha !== pr.headSha) this.store.upsertPr(repoId, { ...pr, ...now });
      pr = { ...pr, ...now };
    }
    if (pr.state && pr.state !== 'OPEN') throw new Error(`PR #${prId} is ${String(pr.state).toLowerCase()}: there is no build ${what} for it.`);
    if (!pr.headSha) throw new Error(`PR #${prId} has no head commit to read the build of. Refresh it.`);
    const summary = await client.checks(pr.headSha);
    this.keepChecks(repoId, prId, pr.headSha, summary);
    const short = pr.headSha.slice(0, 7);
    if (summary.state === 'SUCCESS') throw new Error(`The build passes on ${short} now: there is nothing ${what}.`);
    if (summary.state === 'PENDING') throw new Error(`The build is still running on ${short}: wait for it to finish${what === 'to fix' ? ', then fix what fails' : ''}.`);
    if (summary.state !== 'FAILED') throw new Error(`No build reported on ${short}: there is nothing ${what} from here.`);
    return { repo, client, pr, summary };
  }

  /** The Jenkins build a check links to, on a Jenkins the app's Jenkins extension has set up — or null. */
  jenkinsBuildOf(check) {
    if (!this.jenkins || !check?.url) return null;
    let servers;
    try {
      servers = this.jenkins.servers() ?? [];
    } catch {
      return null;
    }
    return rules.jenkinsBuildOf(check.url, servers);
  }

  /** Whether "Re-run" can do something for this failed check: a GitHub Actions job, or a build on a known Jenkins. */
  canRerun(repo, check) {
    if (check?.jobId && repo?.provider === 'GITHUB') return true;
    return Boolean(this.jenkinsBuildOf(check));
  }

  /**
   * What failed in the build of a pull request's head, for "Fix the build":
   * the end of each failed check's log where it can be read cheaply — GitHub
   * and Forgejo Actions jobs, Bitbucket Pipelines, and a Jenkins the app's
   * Jenkins extension knows (its own brief of the build: the failing step and
   * the end of the console). Anything else comes with its link only.
   */
  async buildFailure(repoId, prId) {
    const { client, pr, summary } = await this.freshFailedBuild(repoId, prId, 'to fix');
    const failed = await this.failureLogs(client, summary.failed);
    return { headSha: pr.headSha, sourceBranch: pr.sourceBranch, targetBranch: pr.targetBranch, failed, more: summary.failed.length - failed.length };
  }

  /** The first failed checks with the end of each log where it can be read cheaply, within the budget a task holds. */
  async failureLogs(client, failedChecks) {
    const shown = failedChecks.slice(0, 6);
    let budget = BUILD_LOG_BUDGET;
    let read = 0;
    const failed = [];
    for (const one of shown) {
      let log = '';
      if (read < 3 && budget > 400) {
        let text = typeof client.checkLog === 'function' ? await client.checkLog(one).catch(() => null) : null;
        if (!text) text = await this.jenkinsLog(one);
        if (text) {
          log = rules.logTail(text, Math.min(BUILD_LOG_EACH, budget));
          budget -= log.length;
          read++;
        }
      }
      failed.push({ name: one.name, url: one.url ?? '', log });
    }
    return failed;
  }

  /** A failed check's console, read through the Jenkins extension when its link is on a Jenkins set up there. Null otherwise, or when it cannot be read. */
  async jenkinsLog(check) {
    const build = this.jenkinsBuildOf(check);
    if (!build) return null;
    // Asked inside the promise: a call that throws at once is a log not read, not a "Fix the build" that fails.
    const answer = await Promise.resolve().then(() => this.jenkins.call('brief', build)).catch(() => null);
    return answer?.ok && answer.text ? String(answer.text) : null;
  }

  /**
   * Run the failed checks of a pull request's head again, where that can be
   * asked from here: a GitHub Actions job (GitHub re-runs it), a build on a
   * Jenkins the Jenkins extension knows (rebuilt with the parameters it ran
   * with). Forgejo has no API for it and Bitbucket Pipelines only re-runs
   * from its page: those come back as links. Throws when nothing could be
   * re-run, saying why for each. The build is then watched for a few minutes
   * until it says it started.
   */
  async rerunBuild(repoId, prId) {
    const { repo, client, pr, summary } = await this.freshFailedBuild(repoId, prId, 'to re-run');
    const rerun = [];
    const refused = [];
    const linkOnly = [];
    for (const one of summary.failed.slice(0, 10)) {
      const jenkins = this.jenkinsBuildOf(one);
      try {
        if (one.jobId && repo.provider === 'GITHUB' && typeof client.rerunCheck === 'function') {
          await client.rerunCheck(one);
          rerun.push({ name: one.name, via: 'github' });
        } else if (jenkins) {
          // Followed like any launch from the Jenkins panel: a notification says how it ended.
          const answer = await this.jenkins.call('rebuild', jenkins);
          // Refused without a reason is still refused: nothing was queued.
          if (!answer || answer.ok === false) throw new Error(answer?.error || 'Jenkins did not start it.');
          rerun.push({ name: one.name, via: 'jenkins', unset: answer?.unset ?? [] });
        } else {
          linkOnly.push({ name: one.name, url: one.url ?? '' });
        }
      } catch (error) {
        refused.push({ name: one.name, url: one.url ?? '', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
      }
    }
    if (!rerun.length) {
      const said = [
        ...refused.map((one) => `${one.name}: ${one.error}`),
        ...linkOnly.map((one) => `${one.name} runs outside what this app can re-run — re-run it from its page${one.url ? ` (${one.url})` : ''}.`),
      ];
      throw new Error(`Nothing was re-run. ${said.join(' ')}`.trim());
    }
    const kept = this.store.pr(repoId, prId)?.checks;
    if (kept?.headSha === pr.headSha) {
      this.store.setChecks(repoId, prId, { ...kept, rerunAt: new Date().toISOString() });
      this.changed(repoId, prId);
    }
    return { headSha: pr.headSha, rerun, refused, linkOnly };
  }

  /**
   * "Hubo problemas" after the merge too: one that went through and turned
   * its target red. The target's build of the merge commit is read a few
   * times after (sweepAfterMerge); kept with the pull request so a restart
   * goes on watching, and once per merge — a second sighting of the same
   * merge does not start over.
   */
  watchAfterMerge(repoId, prId, { targetBranch, mergeCommit = null, by = 'here', strategy = null } = {}) {
    const repo = this.store.repo(repoId);
    if (!repo || repo.movedTo || typeof this.forge.of(repo).checks !== 'function') return null;
    const kept = this.store.pr(repoId, prId)?.afterMerge;
    if (kept) return kept;
    const watch = {
      targetBranch: targetBranch ?? null,
      mergeCommit: /^[0-9a-f]{7,40}$/.test(String(mergeCommit ?? '')) ? String(mergeCommit) : null,
      mergedAt: new Date().toISOString(),
      by,
      strategy,
      reads: 0,
      readAt: null,
      state: 'WATCHING',
      failed: [],
      notifiedAt: null,
    };
    this.store.setAfterMerge(repoId, prId, watch);
    return watch;
  }

  /** The watched targets of one repository whose build is due a read: a few calls each, only for what merged lately. */
  async sweepAfterMerge(repo, at = Date.now()) {
    for (const pr of this.store.afterMergeWatched(repo.id)) {
      if (this.movedSince(repo)) return;
      if (!afterMergeWants(pr.afterMerge, at)) continue;
      await this.readAfterMerge(repo.id, pr.id).catch(() => null);
    }
  }

  /**
   * The target's build of a merge commit, read once: green ends the watch, red
   * is said once (a notification) unless the target was already red the same
   * way before the merge, running or not reported yet waits for the next read.
   * `force` is "Check again": read now, whatever the clock says.
   */
  readAfterMerge(repoId, prId, { force = false } = {}) {
    // "Check again" during a sweep's read joins it.
    const key = `${repoId}:${Number(prId)}`;
    const running = this.afterMergeReads.get(key);
    if (running) return running;
    const read = this.readAfterMergeNow(repoId, prId, { force }).finally(() => this.afterMergeReads.delete(key));
    this.afterMergeReads.set(key, read);
    return read;
  }

  async readAfterMergeNow(repoId, prId, { force = false } = {}) {
    const repo = this.requireRepo(repoId);
    const client = this.forge.of(repo);
    const pr = this.store.pr(repoId, prId);
    const watch = pr?.afterMerge;
    if (!watch) throw new Error(`Nothing is watched after the merge of #${prId}.`);
    this.notLeftBehind(repo, 'watching the target after a merge');
    if (!force && !afterMergeWants(watch, Date.now())) return watch;
    if (typeof client.checks !== 'function') throw new Error(`The build of ${repo.name} cannot be read from ${forgeName(repo.provider)}.`);
    let sha = watch.mergeCommit;
    if (!sha) {
      const now = await client.get(prId).catch(() => null);
      sha = /^[0-9a-f]{7,40}$/.test(String(now?.mergeCommit ?? '')) ? now.mergeCommit : null;
    }
    const next = { ...watch, mergeCommit: sha, reads: (watch.reads ?? 0) + 1, readAt: new Date().toISOString() };
    const summary = sha ? await client.checks(sha).catch(() => null) : null;
    if (summary) {
      next.state = summary.state === 'SUCCESS' ? 'GREEN' : summary.state === 'FAILED' ? 'RED' : 'WATCHING';
      next.reported = summary.state !== 'NONE';
      next.failed = (summary.failed ?? []).slice(0, 10).map((one) => ({ name: one.name, url: one.url ?? '', ...(one.jobId ? { jobId: String(one.jobId) } : {}) }));
      next.pending = (summary.pending ?? []).length;
    }
    if (next.state === 'RED' && !watch.notifiedAt && !watch.alreadyRed) {
      const before = await this.targetRedBefore(repo, next, summary.failed ?? []).catch(() => null);
      if (before?.pending && next.reads < AFTER_MERGE_READS) {
        // The commit it merged onto is still building: who broke it is not known yet, so nothing is said until it is.
      } else if (before && !before.pending) next.alreadyRed = before;
      else {
        const names = next.failed.map((one) => one.name).slice(0, 3).join(', ') || 'The build';
        this.notify(`${next.targetBranch ?? 'The target'} went red after #${prId} · ${repo.name}`, `${names} failed on ${sha.slice(0, 7)}, after "${String(pr.title ?? '').slice(0, 80)}" went in. Fix it on a new branch or revert the merge, from the pull request.`);
        next.notifiedAt = new Date().toISOString();
      }
    }
    const since = Date.now() - (Date.parse(next.mergedAt ?? '') || 0);
    if (next.reads >= AFTER_MERGE_READS || since > AFTER_MERGE_WINDOW) {
      // Out of reads: a build still running or never reported is said as not known; a red one stays said.
      if (next.state === 'WATCHING') next.state = 'UNKNOWN';
      else next.done = true;
    }
    if (this.store.pr(repoId, prId)?.afterMerge?.mergedAt !== watch.mergedAt) return this.store.pr(repoId, prId)?.afterMerge ?? null;
    this.store.setAfterMerge(repoId, prId, next);
    this.changed(repoId, prId);
    return next;
  }

  /**
   * Whether the target was red before this merge, the same way: the merge
   * commit's first parent is what the target was, and its build failing on
   * every check that fails now means this merge did not break it. `{pending}`
   * while that build is still running (the previous merge's, often): blaming
   * this one then could be wrong. Null when it was not red, or cannot be told
   * (no clone, the commit not fetched).
   */
  async targetRedBefore(repo, watch, failed) {
    if (!watch.mergeCommit || !this.git.isRepo(repo.localPath)) return null;
    if (watch.targetBranch) {
      // From the live forge: a clone moved to Forgejo may keep its old remote as origin, which never has this merge.
      await this.inClone(repo.localPath, () => this.fetchLive(repo, watch.targetBranch)).catch(() => null);
    }
    const parent = (await this.git.parentsOf(repo.localPath, watch.mergeCommit))[0];
    if (!parent) return null;
    const before = await this.forge.of(repo).checks(parent).catch(() => null);
    if (before?.state === 'PENDING') return { pending: true, sha: parent };
    if (before?.state !== 'FAILED') return null;
    const was = new Set((before.failed ?? []).map((one) => one.name));
    return failed.length && failed.every((one) => was.has(one.name)) ? { sha: parent, names: [...was].slice(0, 10) } : null;
  }

  /**
   * What failed in the target's build after a merge, for fixing it on a new
   * branch: the same log reading as "Fix the build" of a pull request.
   */
  async targetBuildFailure(repoId, prId) {
    const repo = this.requireRepo(repoId);
    const client = this.forge.of(repo);
    this.notLeftBehind(repo, 'fixing the target\'s build');
    const watch = this.store.pr(repoId, prId)?.afterMerge;
    if (!watch?.mergeCommit) throw new Error(`The merge commit of #${prId} is not known: there is no target build to fix.`);
    const summary = await client.checks(watch.mergeCommit);
    if (summary.state !== 'FAILED') throw new Error(`The build of ${watch.targetBranch} on ${watch.mergeCommit.slice(0, 7)} is not red ${summary.state === 'SUCCESS' ? 'any more' : 'now'}: there is nothing to fix.`);
    const failed = await this.failureLogs(client, summary.failed);
    return { headSha: watch.mergeCommit, targetBranch: watch.targetBranch, failed, more: summary.failed.length - failed.length };
  }

  /** Recorded as merged, whoever merged it: everything that follows a merge from here follows. */
  mergedNow(repoId, prId, pr, { by = 'here', strategy = null, mergeCommit = null } = {}) {
    this.store.setMergeRefusal(repoId, prId, null);
    this.store.setAutoMerge?.(repoId, prId, null);
    this.store.upsertPr(repoId, { ...pr, state: 'MERGED' });
    this.watchAfterMerge(repoId, prId, { targetBranch: pr.targetBranch, mergeCommit: mergeCommit ?? pr.mergeCommit ?? null, by, strategy });
    // Its target has just moved: every other pull request into it asks again whether it still lands.
    this.store.staleConflictsInto(repoId, pr.targetBranch, prId);
    this.sweepBranches(repoId);
    this.changed(repoId, prId);
  }

  /**
   * Merge, or say why not and what to do about it.
   *
   * The forge is asked how the pull request stands first, because the board
   * can be minutes old: merged or closed meanwhile, or new commits the review
   * never saw — merging those is merging code nobody looked at, so the head
   * that was loaded is what is merged (GitHub and Forgejo refuse any other).
   * A red or unfinished build stops it too, unless the person says to go on
   * (`ignoreChecks`): the forge only enforces that where the branch is
   * protected. And a merge that failed is asked about once more, because a
   * timeout does not mean it did not happen.
   *
   * `whenChecksPass` (Forgejo) does not wait here for a running build: the
   * forge is asked to merge it itself once the build is green, and the
   * answer is `{ scheduled: true }` — or a plain merge, when it already was.
   *
   * `headSha` is the head the person had in front of them when they opened
   * the merge card (the panel sends it). The board's head is not enough: a
   * background refresh between looking and pressing replaces it with the new
   * one, and the check above then compares new with new. Only that head is
   * merged — refused here when the pull request is anywhere else, and passed
   * to GitHub and Forgejo, which refuse any other themselves. Bitbucket takes
   * no expected head, so for it the forge must say where the branch is now:
   * a merge it could not confirm is not done.
   */
  async merge(repoId, prId, { message, closeSourceBranch = true, strategy = 'MERGE_COMMIT', ignoreChecks = false, whenChecksPass = false, headSha: seen = null } = {}) {
    const repo = this.requireRepo(repoId);
    let pr = this.prOrThrow(repoId, prId);
    const client = this.forge.of(repo);
    const name = forgeName(repo.provider);
    this.notLeftBehind(repo, 'merging');
    if (whenChecksPass && repo.provider !== 'FORGEJO') throw new Error(`${name} cannot be asked from here to merge when the build passes: only Forgejo can. Wait for the build, then merge.`);
    /*
     * The one merge this refuses: the one that would put a migration number
     * on its target twice. "Merge anyway" is for a gate that is about this
     * review's opinion; this is about the deploy, and the answer is asked of
     * the branches as they are now, not as the board last saw them.
     */
    const stop = await this.beforeMerge?.(repo, pr);
    if (stop) throw this.refuse(repoId, prId, 'migrations', stop);
    const looked = /^[0-9a-f]{7,64}$/i.test(String(seen ?? '')) ? String(seen) : null;
    // The same commit, however short either is written.
    const sameSha = (a, b) => String(a).toLowerCase().startsWith(String(b).toLowerCase()) || String(b).toLowerCase().startsWith(String(a).toLowerCase());
    const newer = (to) => this.refuse(repoId, prId, 'head-moved', `New commits arrived on ${pr.sourceBranch} since you looked (${looked.slice(0, 7)} → ${String(to).slice(0, 7)}), so nothing was merged. Review them first, then merge.`);
    if (looked && pr.headSha && !sameSha(pr.headSha, looked)) throw newer(pr.headSha);
    const now = await client.get(prId).catch(() => null);
    if (now?.state === 'MERGED') {
      this.mergedNow(repoId, prId, { ...pr, ...now }, { by: 'seen' });
      return { ok: true, alreadyMerged: true, result: now.url ?? '' };
    }
    if (!now && repo.provider === 'BITBUCKET') throw this.refuse(repoId, prId, 'network', 'Bitbucket did not say which commit the branch is at now, and it cannot be told to merge only the one you looked at, so nothing was merged. Try again in a moment.');
    if (now?.state === 'DECLINED') {
      this.store.upsertPr(repoId, { ...pr, ...now });
      throw this.refuse(repoId, prId, 'closed', `It was closed on ${name} meanwhile: there is nothing open to merge. Reopen it there if it should go in.`);
    }
    if (now?.headSha && pr.headSha && now.headSha !== pr.headSha) {
      const was = pr.headSha;
      this.store.upsertPr(repoId, { ...pr, ...now });
      this.keepStances(repoId, { ...now, id: prId });
      if (looked) throw newer(now.headSha);
      throw this.refuse(repoId, prId, 'head-moved', `${pr.sourceBranch} got new commits since it was loaded (${was.slice(0, 7)} → ${now.headSha.slice(0, 7)}), so nothing was merged. Look at what came in, then merge.`);
    }
    if (now) pr = { ...pr, ...now };
    if (looked && pr.headSha && !sameSha(pr.headSha, looked)) throw newer(pr.headSha);
    // Asked again now, of the branches as they are: the forge would refuse, and later and less clearly.
    const conflicting = await this.checkConflicts(repoId, prId, { fetch: true }).catch(() => null);
    if (conflicting?.length) throw this.refuse(repoId, prId, 'conflicts', `${conflicting.length} file(s) conflict with ${pr.targetBranch}. Resolve them before merging.`);
    /*
     * Read even past "merge anyway", so the board keeps showing the build as
     * it is. Not knowing is not failing: a build server that does not answer
     * does not hold the merge.
     */
    const checks = typeof client.checks === 'function' ? await client.checks(pr.headSha).catch(() => null) : null;
    if (checks) this.keepChecks(repoId, prId, pr.headSha, checks);
    if (!ignoreChecks && checks) {
      const list = (items) => items.slice(0, 5).map((one) => one.name).join(', ') + (items.length > 5 ? ` and ${items.length - 5} more` : '');
      if (checks?.state === 'FAILED') {
        throw this.refuse(repoId, prId, 'checks-failed', `The build failed on ${pr.headSha.slice(0, 7)}: ${list(checks.failed)}. Look at it, or tell the author; merge anyway only if it is known to be unrelated.`, { checks: checks.failed });
      }
      if (checks?.state === 'PENDING' && !whenChecksPass) {
        throw this.refuse(repoId, prId, 'checks-pending', `The build has not finished on ${pr.headSha.slice(0, 7)}: ${list(checks.pending)} still running. Wait for it, or merge anyway.`, { checks: checks.pending });
      }
    }
    const text = String(message ?? '').trim() || `Merged in ${pr.sourceBranch} (pull request #${prId})\n\n${pr.title}`;
    let result;
    try {
      result = await client.merge(prId, { message: text, closeSourceBranch, strategy, headSha: pr.headSha, ...(whenChecksPass ? { whenChecksPass: true } : {}) });
    } catch (error) {
      const after = await client.get(prId).catch(() => null);
      if (after?.state === 'MERGED') {
        this.store.setPref('merge.strategy', strategy);
        this.mergedNow(repoId, prId, { ...pr, ...after }, { strategy });
        return { ok: true, result: after.url ?? '' };
      }
      if (after) this.store.upsertPr(repoId, { ...pr, ...after });
      throw this.refuse(repoId, prId, error.reason ?? 'unknown', String(error?.message ?? error));
    }
    this.store.setPref('merge.strategy', strategy);
    if (whenChecksPass && result && typeof result === 'object') {
      if (result.scheduled) {
        // Promised, not done: kept with the pull request so the board and the screen say it, and it can be taken back.
        this.store.setMergeRefusal(repoId, prId, null);
        this.store.setAutoMerge(repoId, prId, { headSha: pr.headSha, at: new Date().toISOString(), strategy });
        this.changed(repoId, prId);
        return { ok: true, scheduled: true, result: result.url ?? '' };
      }
      result = result.url ?? '';
    }
    // GitHub answers with the merge commit itself; the others are asked for it when the target's build is first read.
    this.mergedNow(repoId, prId, pr, { strategy, mergeCommit: /^[0-9a-f]{12,40}$/.test(String(result ?? '')) ? String(result) : null });
    return { ok: true, result };
  }

  /**
   * Whether the merge Forgejo was asked to do by itself still stands there.
   * Somebody can cancel it on the web, and Forgejo takes it back itself on
   * some events; the board kept saying "Auto-merge" and the PR screen
   * "Merges by itself" for a merge nobody was going to do. Cleared when the
   * forge's timeline says it was taken back; left as it is when it cannot say.
   */
  async reconcileAutoMerge(repoId, prId) {
    const repo = this.requireRepo(repoId);
    const pr = this.store.pr(repoId, prId);
    this.autoMergeReadAt.set(`${repoId}#${prId}`, Date.now());
    if (!pr?.autoMerge || this.leftBehind(repo)) return null;
    const client = this.forge.of(repo);
    if (typeof client.autoMergeScheduled !== 'function') return null;
    const still = await client.autoMergeScheduled(prId, pr.autoMerge.at);
    if (still !== false || this.movedSince(repo)) return still;
    // Scheduled again from here while this was read: that newer promise stands.
    if (this.store.pr(repoId, prId)?.autoMerge?.at !== pr.autoMerge.at) return true;
    this.store.setAutoMerge(repoId, prId, null);
    this.changed(repoId, prId);
    return false;
  }

  /** A pull request Forgejo was to merge by itself, gone from the open list: merged (its target then watched), or closed. */
  async seeAutoMerged(repo, pr) {
    const now = await this.forge.of(repo).get(pr.id);
    if (!now || this.movedSince(repo)) return null;
    if (now.state === 'MERGED') this.mergedNow(repo.id, pr.id, { ...pr, ...now }, { by: 'auto', strategy: pr.autoMerge?.strategy ?? null });
    else this.store.upsertPr(repo.id, { ...pr, ...now });
    return now.state;
  }

  /** Takes back a merge Forgejo was asked to do when the build passes. */
  async cancelAutoMerge(repoId, prId) {
    const repo = this.requireRepo(repoId);
    this.prOrThrow(repoId, prId);
    const client = this.forge.of(repo);
    if (typeof client.cancelAutoMerge !== 'function') throw new Error(`${forgeName(repo.provider)} has no merge scheduled from here to take back.`);
    await client.cancelAutoMerge(prId);
    this.store.setAutoMerge(repoId, prId, null);
    this.changed(repoId, prId);
    return { ok: true };
  }
}

module.exports = { ReviewEngine, Activity, Semaphore, describeEvent, PR_TTL, conflictsWantChecking, checksWantReading, afterMergeWants, AFTER_MERGE_READS };
