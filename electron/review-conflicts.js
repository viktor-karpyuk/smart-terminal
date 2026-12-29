'use strict';

/*
 * A pull request's merge conflicts, resolved from the reviewer in a separate
 * copy of the repository, each step a decision somebody makes:
 *
 *   analyze  — the target merged into the branch in the copy and undone at
 *              once; the model reads the three sides, the history, the PR's
 *              description and the review's open findings, and proposes per
 *              file (PROPOSED; CLEAN when it merges now). Nothing is written.
 *   resolve  — once the proposal has been read: the merge again on the same
 *              two commits, sides the proposal chose taken by the tool, the
 *              rest carried out by the model; no marker may be left and JSON/JS
 *              must still parse (one repair run at most), then the merge is
 *              committed in the copy and the repository's check runs
 *              (RESOLVED). From a RESOLVED whose check failed it runs again,
 *              told what the check said.
 *   review   — each file beside both sides before anything leaves (reviewFiles):
 *              one file sent back with a note (redoFile, the merge amended),
 *              the check run again alone (recheck).
 *   push     — the commit to the pull request's branch on its own forge's
 *              remote, never forced (PUSHED). Refused because the branch moved:
 *              FAILED, the copy dropped, and whether it still conflicts asked
 *              at once (engine.checkConflicts) — as after every push.
 *
 * Beside them: renumber — a migration number another branch or the target
 * also has, given up and committed in the copy (on top of a resolved merge
 * when there is one, so both go in one push); updateBranch — the target
 * merged in and pushed only when it goes in clean (Bitbucket has no API for
 * it); sweep — after each list read, jobs nothing can come of any more
 * (closed PR, conflicts gone) removed with their copies.
 *
 * A step cut off by a quit is told apart when read (state): the job falls
 * back to what it was before, with the reason. The copy is its own
 * directory, not the fix workshop: fixes waiting to be handed back live
 * there, and a merge in progress on top of them would hand them back
 * half-merged. What is read the same way here and in the Git panel's
 * resolver (git-conflicts.js) lives in conflict-merge.js.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rules = require('./review-rules');
const prompts = require('./review-prompts');
const { describeEvent } = require('./review-engine');
const { hasConflictMarkers } = require('./git');
const { remoteIsRepo, forgeName } = require('./review-forge');
// The one answer to "which remote is the pull request's forge", shared with the reviews and the fixes.
const { liveRemote, liveForgeRemote, removeScratch } = require('./review-git');
const { foldersOf, migrationNumber, renamedTo, renumberMessage, renumberComment, appliedNote } = require('./review-migrations');
const shared = require('./conflict-merge');
const { RESOLVE_DENIED, logOf, outcomeOf, chosenSides, settleSides, reviewFiles, unmergedOf, sideFromCommit, changedSince, identityArgs, decisionsOf, sideOf, markRenames, redoGroup, redoSide, fileStamp, syntaxBroken, parsePlan } = shared;

/** Long enough for a large merge and its check; short enough that a hung run is noticed. */
const RUN_TIMEOUT = 30 * 60 * 1000;
const CHECK_TIMEOUT = 15 * 60 * 1000;
/** The one run that fixes a resolution's syntax: a comma or a brace, not a second resolution. */
const SYNTAX_FIX_TIMEOUT = 10 * 60 * 1000;

/** The pull request's branch and target, as the copy reads them from the forge's remote. */
const headRefOf = (pr) => `refs/remotes/pr-head/${pr.sourceBranch}`;
const targetRefOf = (pr) => `refs/remotes/pr-target/${pr.targetBranch}`;

class ConflictResolver {
  constructor({ store, git, claude, engine, forge = null, scratch, language = () => 'español', migrations = null }) {
    this.store = store;
    /** The migration numbers' watch (MigrationWatch): plans a renumbering, reserves the numbers it hands out. */
    this.migrations = migrations;
    this.git = git;
    this.claude = claude;
    this.engine = engine;
    this.forge = forge;
    this.scratch = scratch;
    this.language = language;
  }

  /**
   * What a copy of this module may be deleted under: its scratch folder, and
   * never a repository's checkout or a folder holding one (review-git
   * refuseToDelete) — `job.dir` is read back from the database.
   */
  guard() {
    return { roots: [this.scratch], repos: this.store.repos?.() ?? [] };
  }

  key(repoId, prId) {
    return `conflicts:${repoId}#${Number(prId)}`;
  }

  /** Where this pull request's merge is worked out. Kept between the steps, removed by discard. */
  dirFor(repo, prId) {
    return path.join(this.scratch, `conflicts-${rules.workshopName(repo)}-pr${Number(prId)}`);
  }

  /** What has been done so far for this pull request, or null. */
  state(repoId, prId) {
    const raw = this.store.pref(this.key(repoId, prId));
    if (!raw) return null;
    let job;
    try {
      job = JSON.parse(raw);
    } catch {
      return null;
    }
    const busy = this.engine.activity.has(this.key(repoId, prId));
    /*
     * A step that says it is running while nothing runs was cut off: the app
     * quit or crashed in the middle. Left as it was, an orphaned RESOLVING was
     * drawn as a finished resolution with a push button that could only fail,
     * and an orphaned ANALYZING said nothing about why there was no proposal.
     * The proposal survives an interrupted resolution, so that goes back to it.
     */
    if (!busy && job.state === 'ANALYZING') {
      job = { state: 'FAILED', step: 'analyze', error: 'The analysis was interrupted (the app stopped while it ran). Analyze again.' };
    } else if (!busy && job.state === 'RESOLVING') {
      job = { ...proposalOf(job), state: job.plan ? 'PROPOSED' : 'FAILED', error: 'The resolution was interrupted (the app stopped while it ran); nothing was pushed. Resolve again.' };
    }
    // A redo of one file cut off the same way: the resolution it started from is still the one committed in the copy.
    if (!busy && job.redoing) {
      job = { ...job, redoing: undefined, error: `Redoing ${job.redoing} was interrupted (the app stopped while it ran); the resolution is as it was before.` };
    }
    if (!busy && job.checking) {
      job = { ...job, checking: undefined, error: 'The check was interrupted (the app stopped while it ran). Run it again.' };
    }
    // A renumbering cut off the same way committed nothing that was kept: what was there before it is (a resolution, or nothing).
    if (!busy && job.renumbering) {
      const error = 'Renumbering the migrations was interrupted (the app stopped while it ran); nothing was pushed. Renumber again.';
      job = job.state === 'RENUMBERING' ? { state: 'FAILED', step: 'renumber', error } : { ...job, renumbering: undefined, error };
    }
    // A push cut off the same way may or may not have reached the server; pushing the same commit again is safe either way.
    if (!busy && job.pushing) {
      job = { ...job, pushing: undefined, error: 'The push was interrupted (the app stopped while it ran), so whether it reached the branch is not known. Push again: if it did, git just says so.' };
    }
    /*
     * Whether the branch has commits the analysis did not see, as far as the
     * forge last said. Only a hint — the forge's head can lag a push — but it
     * is the difference between "Resolve" failing after a long wait and the
     * card saying up front that the proposal is about an older branch.
     */
    let moved = false;
    let behind;
    if (job.head && (job.state === 'PROPOSED' || job.state === 'RESOLVED')) {
      const now = String(this.store.pr?.(repoId, prId)?.headSha ?? '');
      moved = Boolean(now) && !job.head.startsWith(now) && !now.startsWith(job.head);
      /*
       * Moved means "has commits this was not worked on", not "differs": a
       * forge head that is an ancestor of the analysed one (its list lagging
       * the fetch, or the author force-pushing back) still takes this merge as
       * a fast-forward. Push stays up then, with a word that it would put the
       * newer commits back (`behind`).
       */
      if (moved && this.isAncestor(repoId, prId, now, job.head)) {
        moved = false;
        behind = now;
      }
    }
    return { ...job, busy, moved, ...(behind ? { behind } : {}) };
  }

  /**
   * Whether `older` is an ancestor of `newer` in this pull request's copy.
   * Synchronous (state() is), remembered per pair: asked only when the forge's
   * head differs from the analysed one. A commit the copy never fetched is
   * not an ancestor — it is new work.
   */
  isAncestor(repoId, prId, older, newer) {
    let repo = null;
    try {
      repo = this.engine.requireRepo(repoId);
    } catch {
      return false;
    }
    const dir = this.dirFor(repo, prId);
    const memoKey = `${dir}|${older}|${newer}`;
    this.ancestry ??= new Map();
    if (this.ancestry.has(memoKey)) return this.ancestry.get(memoKey);
    let answer = false;
    if (fs.existsSync(dir)) {
      const ran = spawnSync('git', ['merge-base', '--is-ancestor', `${older}^{commit}`, newer], { cwd: dir, stdio: 'ignore', timeout: 10000 });
      answer = ran.status === 0;
    }
    if (this.ancestry.size > 200) this.ancestry.clear();
    this.ancestry.set(memoKey, answer);
    return answer;
  }

  save(repoId, prId, job) {
    this.store.setPref(this.key(repoId, prId), job ? JSON.stringify({ ...job, at: new Date().toISOString() }) : null);
    this.engine.changed(repoId, prId);
  }

  /**
   * What this can work on at all, said before anything runs: a repository left
   * behind by a move to another forge, or a branch that lives in a fork, used
   * to end in a git error about refspecs half way through — or, for a moved
   * one, a push to whatever origin now is.
   */
  workable(repo, pr) {
    if (repo.movedTo) throw new Error(`${repo.name} moved to another forge; its pull requests are worked on there now. Open #${pr.id} in the moved repository.`);
    if (/:/.test(String(pr.sourceBranch ?? ''))) {
      const owner = String(pr.sourceBranch).replace(/:[^:]*$/, '');
      throw new Error(`#${pr.id}'s branch lives in a fork (${owner}), which this clone cannot push to. Tell the author instead: the merge is theirs to do.`);
    }
  }

  /**
   * The remote of the clone the pull request lives on (review-git pickRemote), with
   * the same refusal as before when it can only be another repository.
   */
  async remoteOf(repo, pr) {
    // Remembered per repository (see review-git liveForgeRemote); a clone with only another forge's remote is told which to add.
    const live = typeof this.git.remotes === 'function'
      ? await liveForgeRemote(this.git, repo)
      : await liveRemote(this.run, repo.localPath, repo);
    if (!live) throw new Error('The clone has no origin to push to.');
    /*
     * No remote is positively this repository (an SSH alias, a server the
     * address does not name): the clone's origin, as always. If origin is
     * another repository the reviewer knows — the clone was pointed at
     * Forgejo and the repository moved there — the pull request is not on it.
     */
    if (!live.known) {
      const other = (this.store.repos?.() ?? []).find((one) => one.id !== repo.id && !one.movedTo && remoteIsRepo(one, live.url));
      if (other) throw new Error(`The clone's ${live.name} is ${other.name} on ${forgeName(other.provider)}, not where #${pr.id} lives; nothing was pushed. Work on the conflicts from ${other.name}.`);
    }
    return live;
  }

  /** The copy, on the branch as the remote has it, with the target fetched beside it. */
  async prepare(repo, pr, log) {
    this.workable(repo, pr);
    /*
     * Read from the remote the pull request lives on. A clone with `origin`
     * on Bitbucket and a `forgejo` remote beside it (or the other way round)
     * used to be read from origin whatever the pull request's forge was: the
     * merge was worked out on the other server's copy of the branch, and the
     * push then went there too.
     */
    const live = await this.remoteOf(repo, pr);
    if (live.name !== 'origin') return this.prepareFrom(repo, pr, live, log);
    const fetched = await this.engine.inClone(repo.localPath, () => this.git.fetch(repo.localPath, pr.targetBranch, pr.sourceBranch));
    // Not read is not "as it was last time": a merge worked out on old refs is refused at the push, after the whole run.
    if (fetched && fetched.ok === false) throw new Error(`Could not fetch ${pr.sourceBranch} and ${pr.targetBranch} from origin: ${String(fetched.output ?? '').trim().slice(-300) || 'git fetch failed'}`);
    const dir = this.dirFor(repo, pr.id);
    // Whatever an earlier run left half-done goes first: a merge in progress is not something to build on.
    if (this.git.isRepo(dir)) await this.git.run(dir, ['merge', '--abort']);
    await this.git.prepareWorkshop({ origin: repo.localPath, dir, branch: pr.sourceBranch, hasPendingReturn: async () => false, log });
    const targetRef = targetRefOf(pr);
    const got = await this.git.run(dir, ['fetch', 'origin', `+refs/remotes/origin/${pr.targetBranch}:${targetRef}`]);
    if (!got.ok) throw new Error(`Could not read ${pr.targetBranch}: ${got.output.slice(0, 300)}`);
    // The copy follows the remote branch exactly: anything left from an earlier attempt is not the pull request.
    const tip = await this.git.revParse(dir, headRefOf(pr));
    if (tip) await this.git.run(dir, ['reset', '--hard', tip]);
    return this.prepared(dir, pr, live);
  }

  /** The copy as prepared: cleaned, and the two commits (and their base) everything after is about. */
  async prepared(dir, pr, live) {
    await this.git.run(dir, ['clean', '-fd']);
    const targetRef = targetRefOf(pr);
    const head = await this.git.head(dir);
    const target = await this.git.revParse(dir, targetRef);
    if (!head || !target) throw new Error('The branch or its target could not be read.');
    const base = (await this.git.run(dir, ['merge-base', head, target])).stdout.trim();
    return { dir, head, target, targetRef, base, remote: live.name };
  }

  /** The copy still has the commit a step left there: false when it was removed, or rebuilt since. */
  async hasCommit(dir, sha) {
    return this.git.isRepo(dir) && Boolean(await this.git.revParse(dir, `${sha}^{commit}`));
  }

  /** One step at a time per pull request: a second, started while one runs, would reset the copy under it. */
  idle(key) {
    if (this.engine.activity.has(key)) throw new Error('The conflicts of this pull request are already being worked on.');
  }

  /**
   * The copy no longer has the commit the card shows (removed, or rebuilt by
   * a step that failed after): saved as the step that can make it again, and
   * the error to throw. A merge goes back to its proposal ("Resolve again"); a
   * renumbering alone to a failed renumbering ("Renumber again") — before,
   * it became a PROPOSED with no plan, which the card did not draw at all.
   * The numbers a lost renumbering reserved are given back either way.
   */
  lost(repo, repoId, prId, job, why = null) {
    if (job?.renumbered?.renames) this.migrations?.release?.(repo, Number(prId), job.renumbered.renames);
    const alone = job?.kind === 'renumber';
    const said = `The copy with the ${alone ? 'renumbering' : 'merge'} is gone; nothing was pushed. ${alone ? 'Renumber' : 'Resolve'} again.`;
    const error = why ? `${why} ${said}` : said;
    this.save(repoId, prId, alone ? { state: 'FAILED', step: 'renumber', error } : { ...proposalOf(job), error });
    return new Error(error);
  }

  /**
   * The same copy, read from a remote that is not origin: both branches
   * fetched from it into the clone, and the copy put on what that remote has.
   * Not through the workshop's preparation, which reads origin's refs and
   * would put the other server's branch under the merge.
   */
  async prepareFrom(repo, pr, live, log) {
    const names = [pr.targetBranch, pr.sourceBranch];
    const odd = names.find((name) => !name || /^[-+]|:/.test(name));
    if (odd !== undefined) throw new Error(`${odd || 'An empty name'} is not a branch name git can be given safely.`);
    const fetched = await this.engine.inClone(repo.localPath, () => this.git.run(repo.localPath, ['fetch', live.name, ...names]));
    if (fetched && fetched.ok === false) throw new Error(`Could not fetch ${pr.sourceBranch} and ${pr.targetBranch} from ${live.name}: ${String(fetched.output ?? '').trim().slice(-300) || 'git fetch failed'}`);
    const dir = this.dirFor(repo, pr.id);
    if (this.git.isRepo(dir)) await this.git.run(dir, ['merge', '--abort']);
    else {
      log('Cloning into a separate copy…');
      const cloned = await this.git.cloneLocal(repo.localPath, dir);
      if (!cloned.ok) throw new Error(`Could not make the copy: ${String(cloned.output ?? '').slice(0, 300)}`);
    }
    const headRef = headRefOf(pr);
    for (const [name, ref] of [[pr.sourceBranch, headRef], [pr.targetBranch, targetRefOf(pr)]]) {
      const got = await this.git.run(dir, ['fetch', 'origin', `+refs/remotes/${live.name}/${name}:${ref}`]);
      if (!got.ok) throw new Error(`Could not read ${name} from ${live.name}: ${String(got.output ?? '').slice(0, 300)}`);
    }
    const checkout = await this.git.run(dir, ['checkout', '-q', '-f', '-B', pr.sourceBranch, headRef]);
    if (!checkout.ok) throw new Error(`The copy could not switch to ${pr.sourceBranch}: ${String(checkout.output ?? '').slice(0, 300)}`);
    return this.prepared(dir, pr, live);
  }

  /**
   * Start the merge and leave it in progress: the conflicted paths ([] if it
   * went in clean), each one's kind and stages, and git's own CONFLICT lines —
   * which say "modify/delete", "rename/delete", "submodule" in so many words.
   */
  async startMerge(dir, targetRef, target) {
    const merged = await this.git.run(dir, ['-c', 'user.name=Code Reviewer', '-c', 'user.email=code-reviewer@localhost', 'merge', '--no-commit', '--no-ff', targetRef]);
    const listed = await this.git.run(dir, ['diff', '--name-only', '-z', '--diff-filter=U']);
    const paths = [...new Set(listed.stdout.split('\0').filter(Boolean))];
    const said = merged.output.split('\n').filter((line) => /^CONFLICT \(/.test(line)).map((line) => line.slice(0, 300));
    /*
     * A conflict with no file in conflict ("directory rename split": one side
     * split a directory, the other added to it) has nothing here to resolve —
     * where the new files go is a decision about the layout. Said as that, not
     * as "git merge failed".
     */
    if (!merged.ok && !paths.length && said.length) {
      throw new Error(`git stops at a conflict no file shows, so there is nothing here to resolve: ${said.join(' ')} Move those files where they belong on the branch by hand, push, then check again.`);
    }
    if (!merged.ok && !paths.length) throw new Error(`git merge ${target.slice(0, 7)} failed: ${merged.output.slice(0, 300)}`);
    const kinds = paths.length ? markRenames(await unmergedOf(this.run, dir), said) : new Map();
    return { paths, kinds, said };
  }

  /**
   * The latest review's findings still open, for the analysis: a resolution
   * that brings back what the review asked to change undoes the review.
   */
  openFindings(repoId, prId) {
    try {
      const review = this.store.latestDone?.(repoId, prId);
      return review ? (this.store.findingsForReview?.(review.id) ?? []).filter(rules.openForCarry) : [];
    } catch {
      return [];
    }
  }

  /** git in a directory, as the shared helpers (conflict-merge.js) take it. */
  get run() {
    return (where, args) => this.git.run(where, args);
  }

  /** Step one: what happened, and a proposal. Writes nothing outside the copy, and leaves the copy clean. */
  async analyze(repoId, prId) {
    const repo = this.engine.requireRepo(repoId);
    this.engine.requireClone(repo);
    const pr = this.engine.prOrThrow(repoId, prId);
    const key = this.key(repoId, prId);
    const activity = this.engine.activity;
    this.idle(key);
    activity.start(key, { kind: 'conflicts', repoId, prId: pr.id, repoName: repo.name, title: `Conflicts of #${pr.id}` });
    this.save(repoId, prId, { state: 'ANALYZING' });
    const log = (text) => activity.line(key, text);
    const askedAt = Date.now();
    try {
      log(`Merging ${pr.targetBranch} into ${pr.sourceBranch} in a separate copy…`);
      const { dir, head, target, targetRef, base } = await this.prepare(repo, pr, log);
      const { paths, kinds: stages, said } = await this.startMerge(dir, targetRef, target);
      await this.git.run(dir, ['merge', '--abort']);
      if (!paths.length) {
        this.store.setConflicts(repoId, prId, [], { shas: { target, source: head }, askedAt });
        this.save(repoId, prId, { state: 'CLEAN', head, target });
        log('It merges cleanly now: nothing to resolve.');
        return this.state(repoId, prId);
      }
      this.store.setConflicts(repoId, prId, paths, { shas: { target, source: head }, askedAt });
      log(`${paths.length} file(s) in conflict. Reading what each side did…`);
      /*
       * Each file's own history, for as many as a prompt can use: past that a
       * merge with hundreds of conflicted files spent minutes on git log for
       * lines the prompt then left out.
       */
      const kinds = Object.fromEntries(paths.map((file) => [file, stages.get(file)?.kind ?? 'text']));
      // A rename/rename's names belong together, and stay together past the analysis: redoing one name alone lost or doubled the file.
      const renames = Object.fromEntries(paths.filter((file) => stages.get(file)?.kind === 'renamed').map((file) => [file, stages.get(file).rename]));
      const files = [];
      for (const [index, file] of paths.entries()) {
        const detailed = index < prompts.CONFLICT_FILES_DETAILED;
        files.push({
          path: file,
          kind: kinds[file],
          targetLog: detailed ? await logOf(this.run, dir, `${base}..${target}`, file) : [],
          branchLog: detailed ? await logOf(this.run, dir, `${base}..${head}`, file) : [],
        });
      }
      const targetLog = await logOf(this.run, dir, `${base}..${target}`);
      const branchLog = await logOf(this.run, dir, `${base}..${head}`);
      const result = await this.claude.run({
        kind: 'conflicts',
        cwd: dir,
        prompt: prompts.conflictAnalysisPrompt({ pr, target: targetRef, base, files, targetLog, branchLog, said, findings: this.openFindings(repoId, prId), checkCommand: repo.checkCommand, language: this.language() }),
        model: rules.DEPTHS.HEAVY.model,
        allowedTools: rules.DEPTHS.HEAVY.tools,
        disallowedTools: rules.REVIEW_DENIED,
        schema: prompts.CONFLICT_PLAN_SCHEMA,
        timeout: RUN_TIMEOUT,
        register: (handle) => activity.patch(key, { handle }),
        onEvent: (event) => log(describeEvent(event)),
      });
      if (result.cancelled || activity.cancelled(key)) throw new Error('Cancelled.');
      if (!result.ok) throw new Error((result.stderr || 'The analysis finished without an answer.').slice(0, 500));
      const plan = parsePlan(result.structured ?? result.text, paths);
      this.save(repoId, prId, { state: 'PROPOSED', head, target, base, targetBranch: pr.targetBranch, branch: pr.sourceBranch, paths, kinds, renames, plan, costUsd: result.costUsd ?? 0 });
      log('Proposal ready.');
      return this.state(repoId, prId);
    } catch (error) {
      this.save(repoId, prId, { state: 'FAILED', step: 'analyze', error: String(error?.message ?? error).slice(0, 800) });
      throw error;
    } finally {
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  /** Step two: carry the read proposal out, in the copy, and commit the merge there. */
  async resolve(repoId, prId, { note = '' } = {}) {
    const repo = this.engine.requireRepo(repoId);
    this.engine.requireClone(repo);
    const pr = this.engine.prOrThrow(repoId, prId);
    const current = this.state(repoId, prId);
    /*
     * From a proposal, or again from a resolution somebody did not want to
     * push — most often because the check failed. Before, a failed check left
     * two buttons, push the broken merge or discard the proposal and pay for
     * the analysis again; now the same proposal is carried out once more, told
     * what the check said.
     */
    if (!current || !['PROPOSED', 'RESOLVED'].includes(current.state) || !current.plan) throw new Error('There is no proposal to carry out. Analyze the conflicts first.');
    const job = proposalOf(current);
    // A cancelled check said nothing about the merge: only a real failure or timeout is passed on as something to fix.
    const failedCheck = current.state === 'RESOLVED' && current.check && ['FAILED', 'TIMEOUT'].includes(current.check.state) ? current.check : null;
    if (failedCheck) {
      const said = `The previous resolution of this proposal failed the repository's check (${failedCheck.state}, \`${String(repo.checkCommand ?? '').trim()}\`). Its output ended with:\n${String(failedCheck.output ?? '').slice(-2500)}\nResolve so that the check passes.`;
      note = [String(note ?? '').trim(), said].filter(Boolean).join('\n\n');
    }
    const key = this.key(repoId, prId);
    const activity = this.engine.activity;
    this.idle(key);
    activity.start(key, { kind: 'conflicts', repoId, prId: pr.id, repoName: repo.name, title: `Resolving #${pr.id}` });
    const log = (text) => activity.line(key, text);
    this.save(repoId, prId, { ...job, state: 'RESOLVING' });
    try {
      const { dir, head, target, targetRef } = await this.prepare(repo, pr, log);
      // The proposal was about two particular commits. If either side moved, it is about something else now.
      if (head !== job.head || target !== job.target) {
        const moved = head !== job.head ? pr.sourceBranch : pr.targetBranch;
        this.save(repoId, prId, { state: 'FAILED', step: 'resolve', error: `${moved} moved since the analysis, so the proposal may no longer fit. Analyze again.` });
        throw new Error(`${moved} moved since the analysis. Analyze again.`);
      }
      const { paths, kinds } = await this.startMerge(dir, targetRef, target);
      const { run } = this;
      /*
       * What has no markers to edit and a side chosen in the proposal — a
       * binary, a submodule, a file one side deleted — is settled by the tool,
       * exactly as that side has it. Before, a binary went in as whatever side
       * git left (ours) whatever the proposal said, and a submodule stopped the
       * commit with "does not have a commit checked out".
       */
      const approach = new Map((job.plan.files ?? []).map((file) => [file.path, file.approach]));
      // Who settled each file and how, for the review before the push: the tool by the proposal's side, or Claude.
      const how = new Map();
      const { settled } = await settleSides(run, dir, paths, kinds, (one) => sideOf(approach.get(one)), 'tool', how);
      if (settled.length) log(`Kept the side the proposal chose for ${settled.length} file(s) with nothing to merge line by line: ${settled.slice(0, 5).join(', ')}${settled.length > 5 ? '…' : ''}`);
      const open = paths.filter((file) => !settled.includes(file));
      if (!paths.length) log('It merged without conflicts this time.');
      else if (open.length) {
        log(`Resolving ${open.length} file(s) as proposed…`);
        const result = await this.claude.run({
          kind: 'conflicts',
          cwd: dir,
          prompt: prompts.conflictResolvePrompt({ pr, target: pr.targetBranch, files: open.map((one) => ({ path: one, kind: kinds.get(one)?.kind ?? 'text' })), plan: job.plan, note, checkCommand: repo.checkCommand, language: this.language() }),
          model: rules.DEPTHS.HEAVY.model,
          allowedTools: rules.FIX_TOOLS,
          disallowedTools: RESOLVE_DENIED,
          schema: prompts.CONFLICT_RESOLVE_SCHEMA,
          timeout: RUN_TIMEOUT,
          register: (handle) => activity.patch(key, { handle }),
          onEvent: (event) => log(describeEvent(event)),
        });
        if (result.cancelled || activity.cancelled(key)) throw new Error('Cancelled; nothing was committed.');
        if (!result.ok) throw new Error((result.stderr || 'The resolution finished without an answer.').slice(0, 500));
        const outcome = outcomeOf(result);
        if (outcome.resolved === false) throw new Error(`Not resolved: ${String(outcome.reason || outcome.summary || 'no reason given').slice(0, 600)}`);
        // A side for what cannot be merged line by line and the proposal left open, chosen now (most often from the note).
        const chosen = chosenSides(outcome, paths);
        const sideless = open.filter((one) => ['binary', 'submodule', 'renamed'].includes(kinds.get(one)?.kind));
        const { undecided } = await settleSides(run, dir, sideless, kinds, (one) => chosen.get(one), 'model', how);
        if (undecided.length) {
          const named = undecided.map((file) => {
            const info = kinds.get(file);
            return info.kind === 'renamed' ? `${info.rename.from} (renamed to ${info.rename.ours} on the branch and to ${info.rename.theirs} on ${pr.targetBranch})` : `${file} (${info.kind})`;
          });
          throw new Error(`${[...new Set(named)].join(', ')} cannot be merged line by line, and no side was chosen. Say in the note which side stays — the branch's or ${pr.targetBranch}'s — and resolve again. Nothing was committed.`);
        }
        // The model's word is not the check: every file that was in conflict is read for a marker, however large.
        const left = open.filter((file) => hasConflictMarkers(path.join(dir, file), { deep: true }));
        if (left.length) throw new Error(`Conflict markers are still in ${left.join(', ')}. Nothing was committed.`);
        /*
         * No markers is not "it works": a JSON or JavaScript file both sides
         * could parse and the resolution cannot is sent back once, with the
         * parser's words; still broken, nothing is committed. One run at most
         * per resolution — never a loop — on a smaller model with a shorter
         * leash (a comma, a brace), and kept on the job so the card says a
         * second run was paid for and which files to read closely.
         */
        let broken = await syntaxBroken(run, dir, open, [head, target]);
        if (broken.length) {
          log(`${broken.map((one) => one.path).join(', ')} no longer parse${broken.length === 1 ? 's' : ''} after the resolution. Asking Claude to fix ${broken.length === 1 ? 'it' : 'them'} (one more run)…`);
          // The rest of the resolution as it is: the fix is for the broken files only, and may not redo another file's decision.
          const others = open.filter((file) => !broken.some((one) => one.path === file));
          const untouched = new Map(others.map((file) => [file, fileStamp(path.join(dir, file))]));
          const repaired = await this.claude.run({
            kind: 'conflicts',
            cwd: dir,
            prompt: prompts.conflictSyntaxFixPrompt({ broken, language: this.language() }),
            model: rules.FIX_DEPTHS.FIX.model,
            allowedTools: rules.FIX_TOOLS,
            disallowedTools: RESOLVE_DENIED,
            schema: prompts.CONFLICT_RESOLVE_SCHEMA,
            timeout: SYNTAX_FIX_TIMEOUT,
            register: (handle) => activity.patch(key, { handle }),
            onEvent: (event) => log(describeEvent(event)),
          });
          if (repaired.cancelled || activity.cancelled(key)) throw new Error('Cancelled; nothing was committed.');
          const touched = others.filter((file) => fileStamp(path.join(dir, file)) !== untouched.get(file));
          if (touched.length) throw new Error(`Fixing the syntax also changed ${touched.join(', ')}, which parsed; nothing was committed. Resolve again.`);
          job.syntaxFixed = broken.map((one) => ({ path: one.path, error: one.error }));
          broken = await syntaxBroken(run, dir, open, [head, target]);
          const marked = open.filter((file) => hasConflictMarkers(path.join(dir, file), { deep: true }));
          if (marked.length) throw new Error(`Conflict markers are still in ${marked.join(', ')}. Nothing was committed.`);
          if (broken.length) {
            throw new Error(`${broken.map((one) => `${one.path} (${one.error})`).join('; ')} — no longer parse${broken.length === 1 ? 's' : ''} after the resolution, though both sides did. Nothing was committed; resolve again, saying in the note what to watch for.`);
          }
        }
        job.summary = String(outcome.summary ?? '').slice(0, 1500);
        const said = decisionsOf(outcome, paths);
        for (const file of open) how.set(file, { by: 'model', ...(how.get(file) ?? {}), did: said.get(file) ?? null });
      }
      // Cancel pressed while the copy was fetched or the tool took sides, with no Claude run to stop: stopped here, before the commit.
      if (activity.cancelled(key)) throw new Error('Cancelled; nothing was committed.');
      const added = await this.git.run(dir, ['add', '-A']);
      if (!added.ok) throw new Error(`git add failed: ${added.output.slice(0, 300)}`);
      // Nothing may still be unmerged in the index: a commit would be refused, or worse, record a side nobody chose.
      const still = await unmergedOf(run, dir);
      if (still.size) throw new Error(`Still unmerged after resolving: ${[...still.keys()].slice(0, 10).join(', ')}. Nothing was committed.`);
      const message = `Merge ${pr.targetBranch} into ${pr.sourceBranch}, resolving conflicts\n\n${job.summary || job.plan?.summary || ''}`.trim();
      const committed = await this.git.run(dir, [...(await identityArgs(run, dir)), 'commit', '--no-verify', '-m', message]);
      if (!committed.ok) throw new Error(`git commit failed: ${committed.output.slice(0, 300)}`);
      const sha = await this.git.head(dir);
      log(`Merge committed as ${sha.slice(0, 7)} in the copy.`);
      const check = await this.check(repo, dir, log, key);
      const stat = (await this.git.run(dir, ['diff', '--stat', `${head}`, sha])).stdout.trim().slice(0, 4000);
      const diff = (await this.git.run(dir, ['diff', `${head}`, sha])).stdout.slice(0, 200000);
      const files = await reviewFiles(this.run, dir, { head, target, sha, paths, kindOf: (file) => kinds.get(file)?.kind, how });
      this.save(repoId, prId, { ...job, state: 'RESOLVED', sha, check, stat, diff, files, note: String(note ?? '').trim() || null, error: null });
      return this.state(repoId, prId);
    } catch (error) {
      const now = this.state(repoId, prId);
      if (now?.state === 'RESOLVING') this.save(repoId, prId, { ...job, error: String(error?.message ?? error).slice(0, 800) });
      throw error;
    } finally {
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  /**
   * One file of a resolution sent back to Claude with a word, the rest kept as
   * they are. Before, "not right" about one file meant resolving everything
   * again — and getting the files that were right back different. The merge
   * commit in the copy is amended (its two parents stay), the check runs again,
   * and the card shows the file beside both sides once more.
   */
  async redoFile(repoId, prId, { path: file, note = '' } = {}) {
    const repo = this.engine.requireRepo(repoId);
    this.engine.requireClone(repo);
    const pr = this.engine.prOrThrow(repoId, prId);
    // A renumbering on top of the merge is put aside: the redo amends the merge under it. It is offered again after.
    const current = this.state(repoId, prId);
    const job = unrenumbered(current);
    if (!job || job.state !== 'RESOLVED' || !job.sha) throw new Error('There is no resolved merge to change. Resolve first.');
    if (!(job.paths ?? []).includes(file)) throw new Error(`${file} was not one of the files in conflict.`);
    note = String(note ?? '').trim();
    if (!note) throw new Error(`Say what is wrong with ${file}, so Claude knows what to do differently.`);
    const key = this.key(repoId, prId);
    const activity = this.engine.activity;
    this.idle(key);
    this.workable(repo, pr);
    const dir = this.dirFor(repo, prId);
    /*
     * The resolution is the commit job.sha, not whatever the copy has checked
     * out: a redo cut off after its amend, or with Claude's edits on disk, is
     * put back to it below. Only a copy without that commit is lost — before,
     * any other HEAD threw the resolution away.
     */
    if (!(await this.hasCommit(dir, current.sha))) throw this.lost(repo, repoId, prId, current);
    const { kind, rename, group } = redoGroup(job, file);
    if (!group) throw new Error(`${file} is one name of a file renamed differently on each side, and this resolution does not record the others. Resolve again, saying in the note which name stays.`);
    // The renumbering put aside gives its numbers back: renumbered again after, it takes them anew (before, it climbed past them).
    if (current.renumbered?.merge && current.renumbered.renames) this.migrations?.release?.(repo, pr.id, current.renumbered.renames);
    activity.start(key, { kind: 'conflicts', repoId, prId: pr.id, repoName: repo.name, title: `Redoing ${file} of #${pr.id}` });
    const log = (text) => activity.line(key, text);
    const base = { ...job, busy: undefined, moved: undefined };
    this.save(repoId, prId, { ...base, redoing: file, error: null });
    const { run } = this;
    const restore = async () => {
      await run(dir, ['reset', '-q', '--hard', job.sha]);
      await run(dir, ['clean', '-fdq']);
    };
    try {
      await restore();
      const entry = (job.files ?? []).find((one) => one.path === file) ?? {};
      const planned = (job.plan?.files ?? []).find((one) => one.path === file) ?? null;
      log(`Sending ${file} back to Claude: ${note.slice(0, 200)}`);
      const result = await this.claude.run({
        kind: 'conflicts',
        cwd: dir,
        prompt: prompts.conflictRedoFilePrompt({ pr, file, kind, head: job.head, target: job.target, base: job.base, planned, did: entry.did, note, language: this.language(), rename }),
        model: rules.DEPTHS.HEAVY.model,
        allowedTools: rules.FIX_TOOLS,
        disallowedTools: RESOLVE_DENIED,
        schema: prompts.CONFLICT_RESOLVE_SCHEMA,
        timeout: RUN_TIMEOUT,
        register: (handle) => activity.patch(key, { handle }),
        onEvent: (event) => log(describeEvent(event)),
      });
      if (result.cancelled || activity.cancelled(key)) throw new Error(`Cancelled; ${file} is as it was.`);
      if (!result.ok) throw new Error((result.stderr || 'Claude finished without an answer.').slice(0, 500));
      const outcome = outcomeOf(result);
      if (outcome.resolved === false) throw new Error(`${file} was left as it was: ${String(outcome.reason || outcome.summary || 'no reason given').slice(0, 600)}`);
      let side = null;
      if (kind !== 'text') {
        side = redoSide(outcome, group);
        if (!side) throw new Error(`${file} cannot be merged line by line and no side was chosen. Say in the note which side stays — the branch's or ${job.targetBranch ?? pr.targetBranch}'s.`);
        for (const name of group) await sideFromCommit(run, dir, name, side === 'OURS' ? job.head : job.target);
      }
      // The other files were not sent back: whatever Claude touched beyond this one goes back to the resolution as it was.
      const touched = await changedSince(run, dir);
      const others = touched.filter((one) => !group.includes(one));
      if (others.length) {
        for (const one of others) await sideFromCommit(run, dir, one, job.sha);
        log(`Put back ${others.length} other file(s) Claude changed: only ${file} was sent back.`);
      }
      if (kind === 'text' && fs.existsSync(path.join(dir, file)) && hasConflictMarkers(path.join(dir, file), { deep: true })) {
        throw new Error(`Conflict markers are in ${file} again. The resolution is as it was.`);
      }
      const unparsable = kind === 'text' ? await syntaxBroken(run, dir, [file], [job.head, job.target]) : [];
      if (unparsable.length) throw new Error(`${file} no longer parses after the redo (${unparsable[0].error}), though both sides did. The resolution is as it was.`);
      const changed = group.filter((one) => touched.includes(one));
      if (!changed.length) throw new Error(`Claude left ${file} as it was. The resolution is unchanged; say more precisely what should be different.`);
      // What the tool took from a side is staged already; only Claude's edits to a text file are added — `add` of a name the side removed is a pathspec error.
      if (kind === 'text') {
        const added = await run(dir, ['add', '-A', '--', file]);
        if (!added.ok) throw new Error(`git add failed: ${added.output.slice(0, 300)}`);
      }
      // Amended, not a commit on top: the push stays one merge commit with its two parents.
      const amended = await run(dir, [...(await identityArgs(run, dir)), 'commit', '--amend', '--no-edit', '--no-verify', '-q']);
      if (!amended.ok) throw new Error(`git commit failed: ${amended.output.slice(0, 300)}`);
      const sha = await this.git.head(dir);
      log(`${file} redone; the merge commit is ${sha.slice(0, 7)} now.`);
      const check = await this.check(repo, dir, log, key);
      const stat = (await run(dir, ['diff', '--stat', job.head, sha])).stdout.trim().slice(0, 4000);
      const diff = (await run(dir, ['diff', job.head, sha])).stdout.slice(0, 200000);
      const redid = { by: 'model', side, did: String(outcome.summary ?? '').slice(0, 600) || null, redone: note.slice(0, 600) };
      const how = new Map(group.filter((one) => (job.paths ?? []).includes(one)).map((one) => [one, redid]));
      const files = await reviewFiles(this.run, dir, { head: job.head, target: job.target, sha, paths: job.paths, kindOf: (one) => job.kinds?.[one], how, before: job.files ?? [] });
      this.save(repoId, prId, { ...base, redoing: undefined, sha, check, stat, diff, files, error: null });
      return this.state(repoId, prId);
    } catch (error) {
      await restore().catch(() => null);
      this.save(repoId, prId, { ...base, redoing: undefined, error: String(error?.message ?? error).slice(0, 800) });
      throw error;
    } finally {
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  /**
   * The repository's check on the merge commit in the copy. Stoppable from the
   * card's Cancel (`key` is the run's): it can take fifteen minutes, and Cancel
   * used to do nothing while it ran. Stopped, it is CANCELLED — not passed,
   * not failed — and can be run again from the card without resolving again.
   */
  async check(repo, dir, log, key = null) {
    const command = String(repo.checkCommand ?? '').trim();
    if (!command) return null;
    log(`Checking: ${command}`);
    const started = Date.now();
    const register = key ? (handle) => this.engine.activity.patch(key, { handle }) : null;
    const result = await this.git.shell(dir, command, { timeout: CHECK_TIMEOUT, register })
      .catch((error) => ({ ok: false, output: `The check could not be run: ${String(error?.message ?? error)}` }));
    const seconds = Math.round((Date.now() - started) / 1000);
    const state = result.cancelled ? 'CANCELLED' : result.timedOut ? 'TIMEOUT' : result.ok ? 'PASSED' : 'FAILED';
    log(state === 'PASSED' ? `Check passed in ${seconds}s.` : state === 'CANCELLED' ? `Check cancelled after ${seconds}s; run it again from the card.` : `Check ${state.toLowerCase()} after ${seconds}s.`);
    return { state, seconds, output: String(result.output ?? '').slice(-4000) };
  }

  /**
   * The check run again on the resolution as it is: after a cancel, a timeout
   * on a busy machine, or a fix to the repository's check command. Before, the
   * only way to a check result was resolving everything again.
   */
  async recheck(repoId, prId) {
    const repo = this.engine.requireRepo(repoId);
    const pr = this.engine.prOrThrow(repoId, prId);
    const job = this.state(repoId, prId);
    if (!job || job.state !== 'RESOLVED' || !job.sha) throw new Error('There is no resolved merge to check.');
    if (!String(repo.checkCommand ?? '').trim()) throw new Error(`${repo.name} has no check command. Set one in the repository's settings first.`);
    const key = this.key(repoId, prId);
    const activity = this.engine.activity;
    this.idle(key);
    const dir = this.dirFor(repo, prId);
    if (!(await this.hasCommit(dir, job.sha))) throw this.lost(repo, repoId, prId, job);
    activity.start(key, { kind: 'conflicts', repoId, prId: pr.id, repoName: repo.name, title: `Checking the resolution of #${pr.id}` });
    const log = (text) => activity.line(key, text);
    const base = { ...job, busy: undefined, moved: undefined };
    this.save(repoId, prId, { ...base, checking: true, error: null });
    try {
      // Exactly the commit the card shows, whatever an earlier check left on disk.
      await this.git.run(dir, ['reset', '-q', '--hard', job.sha]);
      await this.git.run(dir, ['clean', '-fdq']);
      const check = await this.check(repo, dir, log, key);
      this.save(repoId, prId, { ...base, checking: undefined, check, error: null });
      return this.state(repoId, prId);
    } catch (error) {
      this.save(repoId, prId, { ...base, checking: undefined, error: String(error?.message ?? error).slice(0, 800) });
      throw error;
    } finally {
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  /**
   * A migration number that clashes — on the target already, or in another
   * open pull request — renumbered as a step of this same flow: git merges
   * both files without a word, so there is nothing for the conflict
   * resolution to find, and the database refuses the second on the deploy.
   *
   * This pull request gives the number up (whoever else has it keeps it):
   * its migrations from the one that clashes onwards get the next numbers
   * nobody uses (the repository's own plan, `MigrationWatch.plan`), anything
   * in the branch naming the old file is updated, the folder is read again
   * for a number taken twice, it is committed in the copy, and the
   * repository's check runs. Then it is a resolution like any other: looked
   * at, pushed with Push (never forced), or discarded.
   *
   * On a resolution of the conflicts not pushed yet it goes on top of that
   * merge commit — which already has the target's migrations — and both go
   * out in one push. A pull request that still has conflicts and no
   * resolution is refused: resolving them starts from the branch again and
   * would leave the renumbering behind.
   */
  async renumber(repoId, prId, { overrides = {} } = {}) {
    const repo = this.engine.requireRepo(repoId);
    this.engine.requireClone(repo);
    const pr = this.engine.prOrThrow(repoId, prId);
    if (!this.migrations) throw new Error('Migration numbers are not watched here.');
    if (pr.state && pr.state !== 'OPEN') throw new Error(`#${pr.id} is ${String(pr.state).toLowerCase()}; there is nothing to renumber.`);
    const folders = foldersOf(repo);
    if (!folders.length) throw new Error(`${repo.name} does not name a migrations folder. Set one in the repository's settings first.`);
    this.workable(repo, pr);
    const key = this.key(repoId, prId);
    const activity = this.engine.activity;
    this.idle(key);
    const current = this.state(repoId, prId);
    const before = current ? { ...current, busy: undefined, moved: undefined } : null;
    // A resolution of the conflicts not pushed yet, as it was before any renumbering on it.
    const merge = current?.state === 'RESOLVED' && current.sha && current.kind !== 'renumber' ? unrenumbered(before) : null;
    if (!merge && ((Array.isArray(pr.conflicts) && pr.conflicts.length) || current?.state === 'PROPOSED')) {
      throw new Error(`#${pr.id} also has conflicts with ${pr.targetBranch}. Resolve them first: the migration is then renumbered on top of that merge, and both are pushed together.`);
    }
    activity.start(key, { kind: 'conflicts', repoId, prId: pr.id, repoName: repo.name, title: `Renumbering the migrations of #${pr.id}` });
    const log = (text) => activity.line(key, text);
    const { run } = this;
    this.save(repoId, prId, merge ? { ...before, renumbering: true, error: null } : { state: 'RENUMBERING', renumbering: true });
    try {
      let dir;
      let head;
      let target;
      let targetRef;
      if (merge) {
        dir = this.dirFor(repo, prId);
        if (!(await this.hasCommit(dir, merge.sha))) throw new Error('Nothing was renumbered.');
        await this.git.run(dir, ['reset', '-q', '--hard', merge.sha]);
        await this.git.run(dir, ['clean', '-fdq']);
        ({ head, target } = merge);
        targetRef = targetRefOf(pr);
        log(`Renumbering on top of merge commit ${merge.sha.slice(0, 7)}…`);
      } else {
        log(`Copying ${pr.sourceBranch} to renumber its migrations…`);
        ({ dir, head, target, targetRef } = await this.prepare(repo, pr, log));
      }
      const from = merge ? merge.sha : head;
      // The numbers of a renumbering not pushed yet are given back first: this one replaces it, and would otherwise climb past them.
      if (before?.state === 'RESOLVED' && before.renumbered?.renames) this.migrations.release?.(repo, pr.id, before.renumbered.renames);
      log('Reading every open branch for the numbers in use…');
      /*
       * Who keeps a number is the plan's to say, and it keeps the older pull
       * request's. Asked from this one, this one is the one that moves: its
       * number goes to whoever else has it (the target always keeps its own).
       */
      let plan = await this.migrations.plan(repoId, { overrides });
      const keep = {};
      for (const decision of plan.decisions) {
        if (decision.fixed || !decision.choices.includes(pr.id)) continue;
        const other = decision.choices.find((id) => id !== pr.id);
        if (other !== undefined) keep[decision.key] = other;
      }
      if (Object.keys(keep).length) plan = await this.migrations.plan(repoId, { keep, overrides, fetch: false });
      const step = plan.steps.find((one) => one.prId === pr.id);
      if (!step) {
        void Promise.resolve(this.migrations.check?.(repoId)).catch(() => null);
        throw new Error(plan.problems.length ? plan.problems.join(' ') : `No migration of #${pr.id} clashes now; there is nothing to renumber.`);
      }
      const references = [];
      const own = step.renames.flatMap((one) => [one.from, one.to]);
      const kept = [];
      for (const one of step.renames) {
        if (!fs.existsSync(path.join(dir, one.from))) throw new Error(`${one.from} is not on ${pr.sourceBranch} as it is now; nothing was committed. Check again, then renumber.`);
        if (fs.existsSync(path.join(dir, one.to))) throw new Error(`${one.to} already exists; nothing was committed.`);
        log(`${path.posix.basename(one.from)} → ${path.posix.basename(one.to)}`);
        const moved = await this.git.run(dir, ['mv', '--', one.from, one.to]);
        if (!moved.ok) throw new Error(`git mv ${one.from}: ${String(moved.output ?? '').slice(0, 200)}`);
        const named = await this.migrations.rewriteReferences(dir, path.posix.basename(one.from), path.posix.basename(one.to), { own, folders, kept });
        for (const file of named) if (file !== one.to && !references.includes(file)) references.push(file);
      }
      if (activity.cancelled(key)) throw new Error('Cancelled; nothing was committed.');
      // What the merge would leave: the copy's folders beside the target's. A new number taken twice is not committed.
      const twice = await numbersTakenTwice(run, dir, folders, targetRef, step.renames.map((one) => one.to));
      if (twice.length) throw new Error(`${twice.join('; ')}. Nothing was committed; check again, then renumber.`);
      const added = await this.git.run(dir, ['add', '-A']);
      if (!added.ok) throw new Error(`git add failed: ${String(added.output ?? '').slice(0, 300)}`);
      const committed = await this.git.run(dir, [...(await identityArgs(run, dir)), 'commit', '--no-verify', '-m', renumberMessage(step)]);
      if (!committed.ok) throw new Error(`git commit failed: ${String(committed.output ?? '').slice(0, 300)}`);
      const sha = await this.git.head(dir);
      log(`Renumbering committed as ${sha.slice(0, 7)} in the copy.`);
      const check = await this.check(repo, dir, log, key);
      const stat = (await this.git.run(dir, ['diff', '--stat', head, sha])).stdout.trim().slice(0, 4000);
      const diff = (await this.git.run(dir, ['diff', '-M', head, sha])).stdout.slice(0, 200000);
      const renumbered = {
        renames: step.renames, why: step.why, references, base: from, merge: Boolean(merge),
        // Other migrations that name the old file, left alone (their checksum), and what a database that ran the old name needs.
        ...(kept.length ? { kept } : {}), applied: appliedNote(step.renames),
        // The merge's own, to go back to when the renumbering is dropped (a file of the merge redone).
        ...(merge ? { check: merge.check ?? null, stat: merge.stat ?? null, diff: merge.diff ?? null } : {}),
      };
      const done = merge
        ? { ...merge, sha, check, stat, diff, renumbered, renumbering: undefined, error: null }
        : { state: 'RESOLVED', kind: 'renumber', head, target, targetBranch: pr.targetBranch, branch: pr.sourceBranch, paths: [], sha, check, stat, diff, renumbered, error: null };
      /*
       * Reserved now, not after the push: the card can wait an hour for
       * somebody to read it, and meanwhile the bus would hand the same free
       * number to a session writing a migration. Given back on Discard or
       * when renumbered again.
       */
      this.migrations.reserve?.(repo, step);
      this.save(repoId, prId, done);
      return this.state(repoId, prId);
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 800);
      /*
       * What was there before stays — the resolution, or the last renumbering
       * — with the reason on it, and its numbers reserved again. Only while
       * the copy still has it: renumbering a renumbering again rebuilds the
       * copy first, and a failure after that used to put back a card whose
       * Push could only say "the copy is gone".
       */
      if (before?.state === 'RESOLVED' && !(await this.hasCommit(this.dirFor(repo, prId), before.sha).catch(() => false))) {
        throw this.lost(repo, repoId, prId, before, message);
      }
      if (before?.state === 'RESOLVED' && before.renumbered?.renames) this.migrations.reserve?.(repo, { prId: pr.id, renames: before.renumbered.renames });
      if (merge) this.save(repoId, prId, { ...before, renumbering: undefined, error: message });
      else this.save(repoId, prId, before?.state === 'RESOLVED' ? { ...before, error: message } : { state: 'FAILED', step: 'renumber', error: message });
      throw error;
    } finally {
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  /**
   * This pull request's migrations renumbered to follow its target: the first
   * one right after the highest number the target has, the rest after it in
   * their order — down when it had jumped ahead, up when it was behind or took
   * a number twice. A number another open pull request uses is skipped, so the
   * merge is not held for a clash; that one is renumbered in its own turn.
   *
   * For a merge in order, as the autonomous plan does it: when this pull
   * request's turn comes, what merged before it is on the target, so numbers
   * taken from the target's highest always run after everything merged earlier
   * — whatever order the branches were written in. Committed in a copy,
   * checked, and left as a resolution to push, like `renumber`. Answers null
   * when they already follow the target.
   */
  async followTarget(repoId, prId) {
    const repo = this.engine.requireRepo(repoId);
    this.engine.requireClone(repo);
    const pr = this.engine.prOrThrow(repoId, prId);
    const folders = foldersOf(repo);
    if (!folders.length || !this.migrations) return null;
    if (Array.isArray(pr.conflicts) && pr.conflicts.length) throw new Error(`#${pr.id} has conflicts with ${pr.targetBranch}: they are resolved first.`);
    this.workable(repo, pr);
    const key = this.key(repoId, prId);
    const activity = this.engine.activity;
    this.idle(key);
    activity.start(key, { kind: 'conflicts', repoId, prId: pr.id, repoName: repo.name, title: `Migration numbers of #${pr.id} after ${pr.targetBranch}` });
    const log = (text) => activity.line(key, text);
    const { run } = this;
    const plainOf = (file) => {
      const number = migrationNumber(file);
      return number !== null && /^\d+$/.test(number) ? Number(number) : null;
    };
    try {
      log(`Copying ${pr.sourceBranch} to read its migrations…`);
      const { dir, head, target, targetRef } = await this.prepare(repo, pr, log);
      // Numbers other open pull requests use: skipped, so this merge does not clash with any of them.
      const others = new Set();
      for (const one of this.migrations.inventory?.(repoId)?.prs ?? []) {
        if (Number(one.prId) === Number(pr.id)) continue;
        for (const file of one.files ?? []) {
          const n = plainOf(file.path ?? file.file ?? file);
          if (n !== null) others.add(n);
        }
      }
      const renames = [];
      for (const folder of folders) {
        const onTarget = await this.git.run(dir, ['ls-tree', '-r', '--name-only', targetRef, '--', folder]);
        const added = await this.git.run(dir, ['diff', '--name-only', '--diff-filter=A', `${targetRef}...HEAD`, '--', folder]);
        if (!onTarget.ok || !added.ok) throw new Error(`Could not read the migrations of ${folder}.`);
        const highest = onTarget.stdout.split('\n').map((line) => plainOf(line.trim())).filter((n) => n !== null).reduce((most, n) => Math.max(most, n), 0);
        const mine = added.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
          .map((file) => ({ file, number: plainOf(file) })).filter((one) => one.number !== null)
          .sort((a, b) => a.number - b.number || a.file.localeCompare(b.file));
        let next = highest;
        const taken = new Set();
        for (const one of mine) {
          do next += 1; while (others.has(next) || taken.has(next));
          taken.add(next);
          if (one.number !== next) renames.push({ from: one.file, to: renamedTo(one.file, next), folder, was: one.number, now: next, highest });
        }
      }
      if (!renames.length) {
        log(`Its migrations already follow ${pr.targetBranch}.`);
        return null;
      }
      // Two steps, through names nobody uses: V0988 → V0987 and V0987 → V0986 in one pass would trip over each other.
      for (const [index, one] of renames.entries()) {
        const moved = await this.git.run(dir, ['mv', '--', one.from, `${one.from}.renumbering-${index}`]);
        if (!moved.ok) throw new Error(`git mv ${one.from}: ${String(moved.output ?? '').slice(0, 200)}`);
      }
      const own = renames.flatMap((one) => [one.from, one.to]);
      const kept = [];
      for (const [index, one] of renames.entries()) {
        if (fs.existsSync(path.join(dir, one.to))) throw new Error(`${one.to} already exists; nothing was committed.`);
        const moved = await this.git.run(dir, ['mv', '--', `${one.from}.renumbering-${index}`, one.to]);
        if (!moved.ok) throw new Error(`git mv to ${one.to}: ${String(moved.output ?? '').slice(0, 200)}`);
        log(`${path.posix.basename(one.from)} → ${path.posix.basename(one.to)}`);
        await this.migrations.rewriteReferences(dir, path.posix.basename(one.from), path.posix.basename(one.to), { own, folders, kept });
      }
      const twice = await numbersTakenTwice(run, dir, folders, targetRef, renames.map((one) => one.to));
      if (twice.length) throw new Error(`${twice.join('; ')}. Nothing was committed.`);
      const addedAll = await this.git.run(dir, ['add', '-A']);
      if (!addedAll.ok) throw new Error(`git add failed: ${String(addedAll.output ?? '').slice(0, 300)}`);
      const step = { prId: pr.id, title: pr.title ?? '', branch: pr.sourceBranch ?? '', target: pr.targetBranch ?? '', renames: renames.map((one) => ({ from: one.from, to: one.to })), why: [`to run after everything already on ${pr.targetBranch} (its highest is ${renames[0].highest})`] };
      const committed = await this.git.run(dir, [...(await identityArgs(run, dir)), 'commit', '--no-verify', '-m', renumberMessage(step)]);
      if (!committed.ok) throw new Error(`git commit failed: ${String(committed.output ?? '').slice(0, 300)}`);
      const sha = await this.git.head(dir);
      log(`Renumbered as ${sha.slice(0, 7)} in the copy.`);
      const check = await this.check(repo, dir, log, key);
      if (check && ['FAILED', 'TIMEOUT'].includes(check.state)) throw new Error(`The repository's check ${check.state === 'TIMEOUT' ? 'timed out' : 'failed'} after renumbering; nothing was pushed.`);
      const stat = (await this.git.run(dir, ['diff', '--stat', head, sha])).stdout.trim().slice(0, 4000);
      const diff = (await this.git.run(dir, ['diff', '-M', head, sha])).stdout.slice(0, 200000);
      this.migrations.reserve?.(repo, step);
      this.save(repoId, prId, { state: 'RESOLVED', kind: 'renumber', head, target, targetBranch: pr.targetBranch, branch: pr.sourceBranch, paths: [], sha, check, stat, diff, renumbered: { renames: step.renames, why: step.why, references: [], base: head, merge: false, ...(kept.length ? { kept } : {}), applied: appliedNote(step.renames) }, error: null });
      return { ...this.state(repoId, prId), renames };
    } finally {
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  /** Step three: the merge commit to the pull request's branch. Never forced. */
  async push(repoId, prId, { sha: seen = null } = {}) {
    const repo = this.engine.requireRepo(repoId);
    const pr = this.engine.prOrThrow(repoId, prId);
    const job = this.state(repoId, prId);
    if (!job || job.state !== 'RESOLVED' || !job.sha) throw new Error('There is no resolved merge to push.');
    const key = this.key(repoId, prId);
    this.idle(key);
    /*
     * The commit the person looked at, when the panel says which: a card drawn
     * before "Resolve again" or a redo finished elsewhere would otherwise push
     * a merge commit nobody read.
     */
    if (seen && !String(job.sha).startsWith(String(seen))) {
      throw new Error(`The resolution changed since you looked at it (it is ${String(job.sha).slice(0, 7)} now, not ${String(seen).slice(0, 7)}); nothing was pushed. Look at it again.`);
    }
    // A merged or declined pull request's branch is nobody's to add a merge commit to any more.
    if (pr.state && pr.state !== 'OPEN') throw new Error(`#${pr.id} is ${String(pr.state).toLowerCase()} now; nothing was pushed. Discard the resolution.`);
    this.workable(repo, pr);
    const dir = this.dirFor(repo, prId);
    if (!(await this.hasCommit(dir, job.sha))) throw this.lost(repo, repoId, prId, job);
    /*
     * Held as a run like the other steps: a push takes a while against a slow
     * server, and "Resolve again", "Analyze again" or Discard pressed meanwhile
     * reset or removed the copy under it — and then this saved PUSHED over
     * whatever they had started.
     */
    const activity = this.engine.activity;
    activity.start(key, { kind: 'conflicts', repoId, prId: pr.id, repoName: repo.name, title: `Pushing the resolution of #${pr.id}` });
    const resolved = { ...job, busy: undefined, moved: undefined, error: null };
    this.save(repoId, prId, { ...resolved, pushing: true });
    try {
      return await this.pushNow(repoId, prId, { repo, pr, job, dir, log: (text) => activity.line(key, text) });
    } catch (error) {
      // Whatever pushNow did not settle itself goes back to the resolution, ready to push again.
      if (JSON.parse(this.store.pref(key) ?? 'null')?.pushing) this.save(repoId, prId, { ...resolved, error: String(error?.message ?? error).slice(0, 800) });
      throw error;
    } finally {
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  async pushNow(repoId, prId, { repo, pr, job, dir, log }) {
    // Where the pull request lives, with the person's own git credentials: the same remote the copy was read from.
    const live = await this.remoteOf(repo, pr);
    const remote = live.url;
    log(`Pushing ${String(job.sha).slice(0, 7)} to ${pr.sourceBranch}${live.name === 'origin' ? '' : ` on ${live.name}`}…`);
    const pushed = await this.git.run(dir, ['push', remote, `${job.sha}:refs/heads/${pr.sourceBranch}`]);
    if (!pushed.ok) {
      /*
       * Refused because somebody pushed: this merge is of a branch that is not
       * there any more, and pushing it again can only be refused again. It used
       * to stay "resolved" with the same push button and no word on the card;
       * now the card says what happened and offers the analysis of the branch
       * as it is — and whether it still conflicts at all is asked at once,
       * since the push that beat this one may well have been the author's own
       * merge of the target.
       */
      // Only git's own refusals of a branch that moved. "[remote rejected]" is the server saying no — a hook, a branch permission — not a newer tip.
      if (/non-fast-forward|fetch first|stale info/i.test(pushed.output)) {
        // A renumbering alone is done again, not analyzed; its numbers, reserved for a commit that will never land, are given back.
        const alone = job.kind === 'renumber';
        const error = `${pr.sourceBranch} moved since it was read (somebody pushed); nothing was pushed. ${alone ? 'Renumber' : 'Analyze'} again on the branch as it is now.`;
        if (job.renumbered?.renames) this.migrations?.release?.(repo, pr.id, job.renumbered.renames);
        this.save(repoId, prId, { state: 'FAILED', step: alone ? 'renumber' : 'push', error, branch: pr.sourceBranch, targetBranch: pr.targetBranch });
        removeScratch(dir, this.guard());
        await this.engine.checkConflicts(repoId, prId, { fetch: true }).catch(() => null);
        throw new Error(error);
      }
      // Anything else — the network, a permission, a hook — may pass on a second try: the merge stays, with the reason on the card.
      // The server's own words ("remote: …") say why; the tail alone was mostly the remote's path.
      const error = `The push failed; the merge is still here to push again.${pushFailure(pushed.output, live.name)}`;
      this.save(repoId, prId, { ...job, busy: undefined, moved: undefined, error });
      throw new Error(error);
    }
    /*
     * PUSHED is saved before the thread is told: a quit while the comment is
     * on its way leaves a push nobody pushes again, so the author is told at
     * most once (before, "Push again" after such a quit posted it twice).
     */
    const pushedJob = { state: 'PUSHED', sha: job.sha, branch: pr.sourceBranch, targetBranch: pr.targetBranch, ...(job.kind ? { kind: job.kind } : {}), ...(job.renumbered ? { renumbered: { ...job.renumbered, commented: null } } : {}) };
    this.save(repoId, prId, pushedJob);
    if (job.renumbered) this.save(repoId, prId, { ...pushedJob, renumbered: await this.afterRenumber(repo, pr, job) });
    removeScratch(dir, this.guard());
    // What the branch is now, and whether it lands.
    await this.engine.checkConflicts(repoId, prId, { fetch: true }).catch(() => null);
    if (job.renumbered) await Promise.resolve(this.migrations?.check?.(repoId)).catch(() => null);
    return { ok: true, sha: job.sha };
  }

  /**
   * A renumbering that reached the branch: the pull request's thread told
   * (its numbers were reserved when it was committed), so the author is not
   * surprised by a commit on their branch, nor a shared database by a file it
   * already ran under another name. A thread that could not be written to is said.
   */
  async afterRenumber(repo, pr, job) {
    const step = { prId: pr.id, branch: pr.sourceBranch, renames: job.renumbered.renames ?? [], why: job.renumbered.why ?? [] };
    let commented = null;
    const forge = this.forge ?? this.migrations?.forge;
    if (forge) commented = await Promise.resolve().then(() => forge.of(repo).comment(pr.id, renumberComment(step, job.sha))).then(() => true, (error) => String(error?.message ?? error).slice(0, 300));
    return { ...job.renumbered, commented };
  }

  /**
   * "Update the branch" where the forge has no API for it (Bitbucket): the
   * target merged into the branch in the same separate copy, and pushed —
   * only when it goes in cleanly, so no decision is made for anybody. A
   * conflict stops it with nothing pushed and the conflicted files recorded,
   * and comes back as a refusal `conflicts` for the conflict flow to take
   * over. Refused while a resolution is in the copy: that is somebody's
   * work, and it brings the target in too.
   */
  async updateBranch(repoId, prId, { style = 'merge' } = {}) {
    const rebase = style === 'rebase';
    const repo = this.engine.requireRepo(repoId);
    this.engine.requireClone(repo);
    const pr = this.engine.prOrThrow(repoId, prId);
    if (pr.state && pr.state !== 'OPEN') throw new Error(`#${pr.id} is ${String(pr.state).toLowerCase()}: there is no branch to update.`);
    const key = this.key(repoId, prId);
    const activity = this.engine.activity;
    this.idle(key);
    const job = this.state(repoId, prId);
    if (job && job.state === 'RESOLVED' && job.kind === 'renumber') {
      throw Object.assign(new Error(`#${pr.id}'s migrations are renumbered here and not pushed yet; updating the branch first would leave that commit behind. Push or discard it first.`), { refusal: { reason: 'migrations', message: 'A renumbering of the migrations is waiting to be pushed: push it, or discard it, first.', headSha: pr.headSha, update: true } });
    }
    if (job && (job.state === 'PROPOSED' || job.state === 'RESOLVED')) {
      throw Object.assign(new Error(`A resolution of #${pr.id}'s conflicts is under way here; it brings ${pr.targetBranch} in too. Push or discard it first.`), { refusal: { reason: 'conflicts', message: 'A resolution of the conflicts is under way: push it, or discard it, first.', headSha: pr.headSha, update: true } });
    }
    this.workable(repo, pr);
    activity.start(key, { kind: 'conflicts', repoId, prId: pr.id, repoName: repo.name, title: `${rebase ? 'Rebasing' : 'Updating'} the branch of #${pr.id}` });
    const log = (text) => activity.line(key, text);
    const askedAt = Date.now();
    let dir = null;
    try {
      log(rebase ? `Rebasing ${pr.sourceBranch} on ${pr.targetBranch} in a separate copy…` : `Merging ${pr.targetBranch} into ${pr.sourceBranch} in a separate copy…`);
      const prepared = await this.prepare(repo, pr, log);
      dir = prepared.dir;
      const { head, target, targetRef, remote } = prepared;
      /*
       * Only the branch as the forge's remote has it is built on. When the
       * copy could not read that tip it stands on the clone's local branch,
       * which may hold the person's own commits not pushed yet: merged and
       * pushed from here, they would have gone out with the update, unasked.
       */
      const remoteTip = await this.git.revParse(dir, headRefOf(pr));
      if (!remoteTip || remoteTip !== head) {
        throw new Error(`${pr.sourceBranch} could not be read as it is on ${remote ?? 'origin'}; nothing was pushed. Refresh and try again.`);
      }
      if ((await this.git.run(dir, ['merge-base', '--is-ancestor', target, head])).ok) {
        log(`${pr.sourceBranch} already has everything ${pr.targetBranch} has.`);
        return { ok: true, upToDate: true, headSha: head };
      }
      if (rebase) return await this.rebaseInCopy({ repo, pr, dir, head, target, log });
      const { paths } = await this.startMerge(dir, targetRef, target);
      if (paths.length) {
        await this.git.run(dir, ['merge', '--abort']);
        const behind = await Promise.resolve().then(() => this.git.behindCount?.(dir, head, target)).catch(() => null);
        this.store.setConflicts(repoId, prId, paths, { shas: { target, source: head, ...(Number.isInteger(behind) ? { behind } : {}) }, askedAt });
        const message = `${pr.targetBranch} does not go into ${pr.sourceBranch} cleanly (${paths.length} file${paths.length === 1 ? '' : 's'} in conflict); nothing was pushed. Resolve the conflicts: that updates the branch too.`;
        log(message);
        throw Object.assign(new Error(message), { refusal: { reason: 'conflicts', message, headSha: pr.headSha, update: true } });
      }
      // The person's own name on the commit when git has one; the reviewer's otherwise, rather than a commit that fails.
      const committed = await this.git.run(dir, [...(await identityArgs(this.run, dir)), 'commit', '--no-edit', '-m', `Merge ${pr.targetBranch} into ${pr.sourceBranch}`]);
      if (!committed.ok) throw new Error(`The merge went in cleanly but could not be committed: ${String(committed.output ?? '').slice(-300)}`);
      const sha = (await this.git.head(dir)) ?? '';
      // What goes out is exactly the branch's tip and the target, joined: nothing else rides along.
      const parents = (await this.git.run(dir, ['rev-list', '--parents', '-n', '1', sha])).stdout?.trim().split(/\s+/) ?? [];
      if (!sha || parents.length !== 3 || parents[1] !== head || parents[2] !== target) {
        throw new Error(`The merge commit in the copy is not ${pr.sourceBranch} plus ${pr.targetBranch}; nothing was pushed.`);
      }
      // The remote the copy was read from, the pull request's own; not origin when origin is the other server.
      const live = await this.remoteOf(repo, pr);
      log(`Pushing ${sha.slice(0, 7)} to ${pr.sourceBranch}${live.name === 'origin' ? '' : ` on ${live.name}`}…`);
      const pushed = await this.git.run(dir, ['push', live.url, `${sha}:refs/heads/${pr.sourceBranch}`]);
      if (!pushed.ok) {
        if (/non-fast-forward|fetch first|stale info/i.test(pushed.output)) {
          // Whether the new commits still leave it behind (or conflicting) is asked at once: the push that beat this one may have been the author's own update.
          this.engine.checkConflicts(repoId, prId, { fetch: true }).catch(() => null);
          throw Object.assign(new Error(`${pr.sourceBranch} moved while it was being updated (somebody pushed); nothing was pushed. Refresh and update it again.`), { refusal: { reason: 'head-moved', message: 'The branch got new commits meanwhile, so it was not updated. Refresh and try again.', headSha: pr.headSha, update: true } });
        }
        throw new Error(`The push failed; nothing changed on ${pr.sourceBranch}.${pushFailure(pushed.output, live.name)}`);
      }
      log('Pushed.');
      return { ok: true, style: 'merge', headSha: sha, moved: true };
    } finally {
      // The copy is not kept: nothing in it is anybody's work.
      if (dir) removeScratch(dir, this.guard());
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  /**
   * "Rebase it" from the clone: the branch's commits replayed on the target in
   * the separate copy, and pushed over the branch — with a lease on the head
   * the copy was made from, so a push by anybody meanwhile is never thrown away.
   * A rebase that stops on a conflict is abandoned with nothing pushed: merging
   * (or resolving the conflicts) is the way on from there.
   */
  async rebaseInCopy({ repo, pr, dir, head, target, log }) {
    const replayed = await this.git.run(dir, [...(await identityArgs(this.run, dir)), 'rebase', target]);
    if (!replayed.ok) {
      await this.git.run(dir, ['rebase', '--abort']);
      const message = `${pr.sourceBranch} does not replay on ${pr.targetBranch} cleanly; nothing was pushed. Merge ${pr.targetBranch} in instead, or resolve the conflicts.`;
      log(message);
      throw Object.assign(new Error(message), { refusal: { reason: 'conflicts', message, headSha: pr.headSha, update: true } });
    }
    const sha = (await this.git.head(dir)) ?? '';
    if (!sha || sha === head || !(await this.git.run(dir, ['merge-base', '--is-ancestor', target, sha])).ok) {
      throw new Error(`The rebase in the copy did not end on ${pr.targetBranch}; nothing was pushed.`);
    }
    const live = await this.remoteOf(repo, pr);
    log(`Pushing ${sha.slice(0, 7)} over ${pr.sourceBranch}${live.name === 'origin' ? '' : ` on ${live.name}`} (only if it is still at ${head.slice(0, 7)})…`);
    const pushed = await this.git.run(dir, ['push', `--force-with-lease=refs/heads/${pr.sourceBranch}:${head}`, live.url, `${sha}:refs/heads/${pr.sourceBranch}`]);
    if (!pushed.ok) {
      if (/stale info|rejected|fetch first|non-fast-forward/i.test(pushed.output)) {
        Promise.resolve().then(() => this.engine.checkConflicts?.(repo.id, pr.id, { fetch: true })).catch(() => null);
        throw Object.assign(new Error(`${pr.sourceBranch} moved while it was being rebased (somebody pushed); nothing was pushed. Refresh and try again.`), { refusal: { reason: 'head-moved', message: 'The branch got new commits meanwhile, so it was not rebased. Refresh and try again.', headSha: pr.headSha, update: true } });
      }
      throw new Error(`The push failed; nothing changed on ${pr.sourceBranch}.${pushFailure(pushed.output, live.name)}`);
    }
    log('Pushed.');
    return { ok: true, style: 'rebase', headSha: sha, moved: true };
  }

  /**
   * Jobs nothing can come of any more, removed with their copies after each
   * read of a repository's list: a pull request merged or declined, and a
   * pushed, failed or proposed job whose conflicts are gone (the merge answer
   * read after it says it merges). Before, they stayed for good — a full copy
   * of the repository on disk per pull request ever analyzed, and an old
   * proposal or failure drawn again the next time the branch conflicted. A
   * resolution not pushed yet on an open pull request stays: it is the
   * person's to push or discard.
   */
  sweep(repoId) {
    const removed = [];
    const prefix = `conflicts:${repoId}#`;
    for (const k of Object.keys(this.store.prefs())) {
      if (!k.startsWith(prefix)) continue;
      const prId = Number(k.slice(prefix.length));
      if (!Number.isInteger(prId) || this.engine.activity.has(k)) continue;
      const job = this.state(repoId, prId);
      const why = finishedJob(job, this.store.pr?.(repoId, prId));
      if (!why) continue;
      const repo = this.store.repo?.(repoId);
      // A renumbering that never left the copy gives its numbers back, as Discard does: the pull request closed with them unused.
      if (repo && job?.state === 'RESOLVED' && job.renumbered?.renames) this.migrations?.release?.(repo, prId, job.renumbered.renames);
      // A copy the guard will not delete stays, with its job: a refresh is not the place to fail.
      if (repo) {
        try {
          removeScratch(this.dirFor(repo, prId), this.guard());
        } catch {
          continue;
        }
      }
      this.save(repoId, prId, null);
      removed.push({ prId, why });
    }
    return removed;
  }

  /** Throw the copy and the proposal away. */
  discard(repoId, prId) {
    if (this.engine.activity.has(this.key(repoId, prId))) throw new Error('Still working on it. Cancel the run first.');
    const repo = this.engine.requireRepo(repoId);
    const job = this.state(repoId, prId);
    // A renumbering that never left the copy gives its numbers back.
    if (job?.state === 'RESOLVED' && job.renumbered?.renames) this.migrations?.release?.(repo, Number(prId), job.renumbered.renames);
    removeScratch(this.dirFor(repo, prId), this.guard());
    this.save(repoId, prId, null);
    return { ok: true };
  }
}

/**
 * Why a push was refused, for the card: the server's own words ("remote: …";
 * the tail alone was mostly the remote's path), after a hint when it was the
 * sign-in — credentials are the person's own (helper, keychain, SSH key) and
 * git is never let ask for a password from here.
 */
function pushFailure(output, remote = 'origin') {
  const text = String(output ?? '');
  const said = text.split('\n').filter((line) => /^(remote:|\s*!|fatal:)/.test(line)).join('\n') || text;
  const auth = /authentication failed|could not read (username|password)|terminal prompts disabled|permission denied \(publickey|invalid username or password|access denied|returned error: 40[13]/i.test(text)
    ? ` git could not sign in to ${remote} with your credentials, and it cannot ask for a password from here: push once from a terminal in the clone (or set up a credential helper or SSH key), then push again.`
    : '';
  return `${auth} git said: ${said.slice(-600)}`;
}

/**
 * Why a stored job is over, or null while it may still be wanted: the pull
 * request is no longer open; or a pushed, failed or proposed job is older than
 * an answer that says the branch merges now (on the head that answer was
 * worked out for — a newer push asks again first).
 */
function finishedJob(job, pr) {
  if (!pr) return null;
  if (pr.state && pr.state !== 'OPEN') return 'closed';
  if (!job || !['PUSHED', 'FAILED', 'PROPOSED', 'CLEAN'].includes(job.state)) return null;
  if (!Array.isArray(pr.conflicts) || pr.conflicts.length || !pr.conflictsAt) return null;
  const now = String(pr.headSha ?? '');
  const then = String(pr.conflictsShas?.source ?? '');
  if (now && then && !now.startsWith(then) && !then.startsWith(now)) return null;
  const answered = Date.parse(pr.conflictsAt);
  const at = Date.parse(job.at ?? '');
  return Number.isFinite(answered) && Number.isFinite(at) && answered > at ? 'merges' : null;
}

/**
 * A job brought back to its proposal: what the analysis found, without what a
 * resolution or a failed step added on top. What a second resolution starts
 * from, and what an interrupted or failed one falls back to.
 */
function proposalOf(job) {
  const { head, target, base, targetBranch, branch, paths, kinds, renames, plan, costUsd } = job ?? {};
  return { state: 'PROPOSED', head, target, base, targetBranch, branch, paths, kinds, renames, plan, costUsd };
}

/**
 * A resolution as it was before migrations were renumbered on top of it: the
 * merge commit, its check and its diff. What a redo of one of its files
 * starts from — that amends the merge, and a renumbering on top of the old
 * one would be lost under it anyway, so it is done again after.
 */
function unrenumbered(job) {
  if (!job?.renumbered?.merge) return job;
  const { renumbered, ...rest } = job;
  return { ...rest, sha: renumbered.base, check: renumbered.check ?? null, stat: renumbered.stat ?? null, diff: renumbered.diff ?? null };
}

/**
 * Each of `numbers`' files whose number something else in the same folder
 * also claims — in the copy, or on the target (`targetRef`), which the
 * merge brings in. Said as sentences; [] when every new number is free.
 */
async function numbersTakenTwice(run, dir, folders, targetRef, files) {
  const out = [];
  for (const folder of folders) {
    const prefix = `${folder.replace(/\/+$/, '')}/`;
    const mine = files.filter((file) => file.startsWith(prefix));
    if (!mine.length) continue;
    const here = await run(dir, ['ls-files', '-z', '--', folder]);
    const there = await run(dir, ['ls-tree', '-r', '-z', '--name-only', targetRef, '--', folder]);
    const all = new Set([...String(here.stdout ?? '').split('\0'), ...String(there.stdout ?? '').split('\0')].filter((file) => file.startsWith(prefix)));
    for (const file of mine) {
      const number = migrationNumber(file);
      const same = [...all].filter((other) => other !== file && migrationNumber(other) === number);
      if (same.length) out.push(`${path.posix.basename(file)} would share number ${number} with ${same.map((one) => path.posix.basename(one)).join(', ')}`);
    }
  }
  return out;
}

// The shared helpers (conflict-merge.js) are passed on as before: the tests and older callers read them from here.
module.exports = { ...shared, ConflictResolver, finishedJob, liveRemote, unrenumbered, numbersTakenTwice };
