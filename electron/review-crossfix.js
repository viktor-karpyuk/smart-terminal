'use strict';

/*
 * A fix that needs another repository, made there and offered as a pull
 * request of its own.
 *
 * The fix of a front-end finding said, in so many words, "the backend has to
 * return cashSessionOpenedAt first" — and stopped, because that is another
 * repository. When that repository is one the reviewer also has, stopping is
 * the wrong answer. Two steps, each a button:
 *
 *   prepare — a new branch in a separate copy of the other repository, from
 *             the branch the original pull request targets (or its default),
 *             the change made by Claude, committed, the check run. Nothing
 *             leaves the copy; the diff is shown.
 *   publish — the branch pushed (a new one, never forced) and a pull request
 *             opened for it. The front-end fix can then run again, told where
 *             the other half is.
 */

const fs = require('node:fs');
const path = require('node:path');
const rules = require('./review-rules');
const { describeEvent } = require('./review-engine');
// The same allowance as a fix's check in the workshop (the same repositories' checks), and the same rule for what its test run wrote.
const { CHECK_TIMEOUT, setStraysAside } = require('./review-fix');
// The live forge's remote; a pushed branch whose pull request did not open: found open after all, or taken back off (shared with the revert after a merge).
const { forgeRemoteOf, openPrFrom, unpushBranch, removeScratch } = require('./review-git');

const RUN_TIMEOUT = 30 * 60 * 1000;

class CrossFix {
  constructor({ store, git, claude, engine, forge, scratch, language = () => 'español', notify = () => {} }) {
    this.notify = notify;
    this.store = store;
    this.git = git;
    this.claude = claude;
    this.engine = engine;
    this.forge = forge;
    this.scratch = scratch;
    this.language = language;
    /** Publishes in flight, by key: two presses must not push twice and open two pull requests. */
    this.publishing = new Set();
    /** Pull requests being read by a sweep: two refreshes at once must not say one merge twice. */
    this.sweeping = new Set();
  }

  /**
   * What a copy of this module may be deleted under: its scratch folder, and
   * never a repository's checkout or a folder holding one (review-git
   * refuseToDelete) — `job.dir` is read back from the database.
   */
  guard() {
    return { roots: [this.scratch], repos: this.store.repos?.() ?? [] };
  }

  key(fixId, index) {
    return `crossfix:${fixId}:${Number(index)}`;
  }

  /**
   * Where one change elsewhere stands. A PREPARING with nothing running is a
   * run the app quit under: said as interrupted, with the way on — left as it
   * was, it read as "being made" with no run to follow and no button.
   */
  state(fixId, index) {
    try {
      const raw = this.store.pref(this.key(fixId, index));
      if (!raw) return null;
      const job = JSON.parse(raw);
      const busy = this.engine.activity.has(this.key(fixId, index));
      const publishing = this.publishing.has(this.key(fixId, index));
      if (job.state === 'PREPARING' && !busy) {
        return { ...job, state: 'FAILED', error: 'Interrupted: the app closed while the change was being made. Prepare it again.', busy, publishing };
      }
      if (job.state === 'OPENED') return { ...job, remote: this.remote(job), busy, publishing };
      return { ...job, busy, publishing };
    } catch {
      return null;
    }
  }

  /**
   * How the opened pull request stands, as the app last read it: it opened
   * and was then forgotten — merged, declined, nobody here knew, and "fix
   * this side" went on saying "not merged yet". `checked` is when it was read.
   */
  remote(job) {
    const targetId = job.targetId ?? this.targetFor(job.target)?.id;
    const row = targetId != null && job.prId != null ? this.store.pr(targetId, job.prId) : null;
    if (!row) return { state: job.seen ?? 'UNKNOWN', checkedAt: job.checkedAt ?? null };
    /*
     * Gone from the open list reads as DECLINED in the table — the list cannot
     * tell a merge from a decline — so a closed one is said as closed until
     * the pull request itself was read (`seen`, from track).
     */
    const state = row.state === 'OPEN' ? 'OPEN' : job.seen && job.seen !== 'OPEN' ? job.seen : 'CLOSED';
    return { state, title: row.title ?? null, checkedAt: job.checkedAt ?? null };
  }

  /** The opened pull request read again from its forge: merged, declined or still open. */
  async track(fixId, index) {
    const job = this.state(fixId, index);
    if (!job || job.state !== 'OPENED') throw new Error('No pull request was opened for that change.');
    const target = this.targetFor(job.target);
    if (!target) throw new Error(`"${job.target}" is not one of the repositories configured here any more.`);
    const fix = this.store.fix(fixId);
    const read = await this.engine.loadPr(target.id, job.prId);
    this.save(fixId, index, { ...stored(job), targetId: target.id, seen: read?.pr?.state ?? null, checkedAt: new Date().toISOString() }, fix?.repoId, fix?.prId);
    return this.state(fixId, index);
  }

  /**
   * After a repository's list is read: the pull requests opened here for
   * another repository's fix that have just left that list are read once, and
   * a merge (or a decline) is said through the app's notification — until now
   * it was learned only by pressing "Check it", so the fix this side waited on
   * nobody. Each is said once: what was read is kept as `seen`.
   */
  async sweep(repoId) {
    const said = [];
    for (const [k, raw] of Object.entries(this.store.prefs())) {
      const m = /^crossfix:(.+):(\d+)$/.exec(k);
      if (!m) continue;
      let job;
      try { job = JSON.parse(raw); } catch { continue; }
      if (job?.state !== 'OPENED' || job.prId == null || (job.seen && job.seen !== 'OPEN')) continue;
      const target = this.targetFor(job.target);
      if (!target || target.id !== repoId) continue;
      const row = this.store.pr(target.id, job.prId);
      if (!row || row.state === 'OPEN') continue;
      const [, fixId, index] = m;
      if (this.sweeping.has(k)) continue;
      this.sweeping.add(k);
      let now;
      try {
        // Read again: another sweep may have said it since this one listed the jobs.
        const fresh = JSON.parse(this.store.pref(k) ?? 'null');
        if (fresh?.state !== 'OPENED' || (fresh.seen && fresh.seen !== 'OPEN')) continue;
        now = (await this.track(fixId, Number(index)))?.remote?.state;
      } catch {
        continue;
      } finally {
        this.sweeping.delete(k);
      }
      if (now !== 'MERGED' && now !== 'DECLINED') continue;
      const fix = this.store.fix(fixId);
      const finding = fix ? this.store.finding(fix.findingId) : null;
      const source = fix ? this.store.repo(fix.repoId) : null;
      const what = `${source?.name ?? 'the other repository'}${fix ? ` #${fix.prId}` : ''}${finding ? ` ("${String(finding.title).slice(0, 80)}")` : ''}`;
      this.notify(
        now === 'MERGED' ? `Merged · ${target.name} #${job.prId}` : `Declined · ${target.name} #${job.prId}`,
        now === 'MERGED' ? `The change ${what} was waiting for is in. Fix that side now.` : `The change ${what} needed was declined. Prepare it again from the finding.`,
      );
      said.push({ fixId, index: Number(index), state: now });
    }
    return said;
  }

  /**
   * The note and finding for fixing this side once the other half exists: the
   * pull request opened there, and whether it is merged. Built here, from what
   * is recorded, rather than typed by the panel.
   */
  front(fixId, index) {
    const fix = this.store.fix(fixId);
    if (!fix) throw new Error('That fix is gone.');
    const item = (fix.elsewhere ?? [])[Number(index)];
    if (!item) throw new Error('That fix did not ask for a change elsewhere.');
    const job = this.state(fixId, index);
    if (job?.state !== 'OPENED') throw new Error(`No pull request was opened in ${item.repo} for that change yet.`);
    const merged = job.remote?.state === 'MERGED';
    if (job.remote?.state === 'DECLINED') throw new Error(`#${job.prId} in ${item.repo} was declined: prepare it again first.`);
    const note = `La parte de ${item.repo} ya está hecha en el PR #${job.prId} (rama ${job.branch}${merged ? `, ya mergeada en ${job.base || 'su rama base'}` : ', todavía sin mergear'}): ${String(item.change).slice(0, 1200)}\nHacé ahora la parte de este repositorio, contando con eso.`;
    return { findingId: fix.findingId, note, depth: fix.depth ?? null, merged };
  }

  save(fixId, index, job, repoId, prId) {
    this.store.setPref(this.key(fixId, index), job ? JSON.stringify({ ...job, at: new Date().toISOString() }) : null);
    this.engine.changed(repoId, prId);
  }

  /** The repository a fix named, by its name as configured here (or its slug). */
  targetFor(name) {
    const wanted = String(name ?? '').trim().toLowerCase();
    const named = this.store.repos({ withHidden: true }).filter((repo) => repo.name.toLowerCase() === wanted || String(repo.slug ?? '').toLowerCase() === wanted);
    // A repository that moved forge keeps its old row (archived, same name or slug): the live one is meant, not the archive.
    const live = named.find((repo) => !repo.movedTo);
    if (live) return live;
    const moved = named[0]?.movedTo ? this.store.repo(named[0].movedTo) : null;
    return moved ?? named[0] ?? null;
  }

  context(fixId, index) {
    const fix = this.store.fix(fixId);
    if (!fix) throw new Error('That fix is gone.');
    const item = (fix.elsewhere ?? [])[Number(index)];
    if (!item) throw new Error('That fix did not ask for a change elsewhere.');
    const finding = this.store.finding(fix.findingId);
    const source = this.engine.requireRepo(fix.repoId);
    const pr = this.engine.prOrThrow(fix.repoId, fix.prId);
    const target = this.targetFor(item.repo);
    if (!target) throw new Error(`"${item.repo}" is not one of the repositories configured here. Add it on the Repositories page first.`);
    if (target.id === source.id) throw new Error('That is this same repository: the fix can be made here.');
    this.engine.requireClone(target);
    return { fix, item, finding, source, pr, target };
  }

  /** The branch the change starts from: the one the original pull request targets, when the other repository has it. */
  async baseFor(target, wanted, remote = 'origin') {
    const has = async (branch) => Boolean(branch) && (await this.git.run(target.localPath, ['ls-remote', '--exit-code', '--heads', remote, branch])).ok;
    if (await has(wanted)) return wanted;
    const head = await this.git.run(target.localPath, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]);
    const fallback = head.ok && head.stdout.trim().startsWith(`${remote}/`) ? head.stdout.trim().slice(remote.length + 1) : '';
    for (const branch of [fallback, 'develop', 'main', 'master']) if (await has(branch)) return branch;
    throw new Error(`Could not find a branch to start from in ${target.name}.`);
  }

  async prepare(fixId, index, { note = '', depth = null } = {}) {
    const { item, finding, source, pr, target } = this.context(fixId, index);
    const key = this.key(fixId, index);
    const activity = this.engine.activity;
    if (activity.has(key)) throw new Error('That change is already being made.');
    if (this.publishing.has(key)) throw new Error('That change is being pushed right now.');
    // An opened pull request is not thrown away by preparing again: it would lose the only record of it here.
    const before = this.state(fixId, index);
    if (before?.state === 'OPENED') {
      const now = before.remote?.state;
      if (now === 'MERGED') throw new Error(`It is merged already as #${before.prId} in ${target.name}. Fix this side with it.`);
      if (now === 'CLOSED') throw new Error(`#${before.prId} in ${target.name} was closed. Check how first: merged, it needs nothing more; declined, it can be prepared again.`);
      // Declined: the record stays in what the next attempt is told, and a new one can be made.
      if (now !== 'DECLINED') throw new Error(`It is already open as #${before.prId} in ${target.name}${before.url ? ` (${before.url})` : ''}. Change it there.`);
    }
    // Pushed, its pull request not open: a new attempt would forget that branch on the forge. Opened or taken back first.
    if (before?.pushed?.branch && before.state === 'PREPARED') {
      throw new Error(`${before.pushed.branch} is pushed to ${target.name} already and its pull request did not open. Push and open it again, or Discard it (that takes the branch back off the forge) before preparing it again.`);
    }
    /*
     * What the last attempt did and what was wrong with it — its check's
     * output, or the pull request it opened being declined. Preparing again
     * used to start blind: "prepare it differently" after a red check had to
     * have the failure retyped into the note.
     */
    const previous = attemptBefore(before);
    // Kept on the job until a new attempt is prepared: a cancelled or failed retry must not forget the declined PR or the red check before it.
    const carried = previous ? { attempt: previous } : {};
    activity.start(key, { kind: 'crossfix', repoId: source.id, prId: pr.id, repoName: source.name, title: `${target.name}: ${finding?.title ?? ''}`.slice(0, 120) });
    const asked = rules.fixDepth(depth, this.store.pref(`fix-depth:${target.id}`));
    this.save(fixId, index, { state: 'PREPARING', target: target.name, note: String(note ?? '').trim() || null, depth: asked, ...carried }, source.id, pr.id);
    const log = (text) => activity.line(key, text);
    const dir = path.join(this.scratch, `crossfix-${rules.slug(target.name)}-${String(fixId).slice(0, 8)}-${Number(index)}`);
    try {
      // The other repository's live forge: a clone that still has its old (Bitbucket) remote is not read from it.
      const { name: remote } = await forgeRemoteOf(this.git, target);
      const base = await this.baseFor(target, pr.targetBranch, remote);
      log(`Starting from ${target.name} ${base}${remote !== 'origin' ? ` (remote ${remote})` : ''}…`);
      const got = await this.engine.inClone(target.localPath, () => this.git.fetchFrom(target.localPath, remote, base));
      if (!got.ok) throw new Error(`Could not read ${base} of ${target.name}: ${String(got.output ?? '').slice(0, 300)}`);
      removeScratch(dir, this.guard());
      const cloned = await this.git.cloneLocal(target.localPath, dir);
      if (!cloned.ok) throw new Error(`Could not copy ${target.name}: ${String(cloned.output ?? '').slice(0, 300)}`);
      const upstream = `refs/remotes/upstream/${base}`;
      const fetched = await this.git.run(dir, ['fetch', 'origin', `+refs/remotes/${remote}/${base}:${upstream}`]);
      if (!fetched.ok) throw new Error(`Could not read ${base}: ${fetched.output.slice(0, 300)}`);
      const branch = await this.freeBranch(target, `${pr.sourceBranch}-for-${rules.slug(source.name)}`, remote);
      const made = await this.git.run(dir, ['checkout', '-q', '-b', branch, upstream]);
      if (!made.ok) throw new Error(`Could not start ${branch}: ${made.output.slice(0, 300)}`);
      const start = await this.git.head(dir);

      const result = await this.claude.run({
        kind: 'fix',
        cwd: dir,
        prompt: crossFixPrompt({ item, finding, source, pr, target, base, branch, language: this.language(), note, depth: asked, previous }),
        model: asked === 'FIX' ? (target.defaultModel || rules.FIX_DEPTHS.FIX.model) : rules.FIX_DEPTHS[asked].model,
        allowedTools: rules.FIX_TOOLS,
        disallowedTools: rules.FIX_DENIED,
        schema: CROSSFIX_SCHEMA,
        timeout: Math.max(RUN_TIMEOUT, rules.FIX_DEPTHS[asked].timeout),
        register: (handle) => activity.patch(key, { handle }),
        onEvent: (event) => log(describeEvent(event)),
      });
      if (!result.ok) throw new Error(result.cancelled ? 'Cancelled.' : (result.stderr || 'It finished without a result.').slice(0, 500));
      const outcome = result.structured && typeof result.structured === 'object' ? result.structured : {};
      if (!(await this.git.isDirty(dir))) {
        // Not a failure to hide: the ways it offered are what the person picks from to run it again.
        const options = rules.parseFix(outcome).options;
        const error = new Error(`Nothing was changed in ${target.name}: ${String(outcome.reason || outcome.summary || 'no reason given').slice(0, 1500)}`);
        error.options = options;
        throw error;
      }
      // What its test run or build wrote is not the change: set aside (still in the copy's stash) before the commit.
      const stray = await setStraysAside(this.git, dir, { said: outcome.files, asked: String(item.change ?? ''), label: 'Left by its test run or build, not part of the change', place: 'the copy', log });
      if (stray.length && !(await this.git.isDirty(dir))) {
        const error = new Error(`Nothing was changed in ${target.name}: the only files left changed were written by its test run or build (${stray.slice(0, 5).map((one) => one.path).join(', ')}).`);
        error.options = rules.parseFix(outcome).options;
        throw error;
      }
      const title = String(outcome.title || `${item.change.split('\n')[0]}`).replace(/\s+/g, ' ').trim().slice(0, 120);
      const sha = await this.git.commitAll(dir, `${title}\n\nFor ${source.name} #${pr.id} (${pr.sourceBranch}).`);
      log(`Committed ${sha.slice(0, 7)} on ${branch} in the copy.`);
      const check = await this.check(target, dir, log, key);
      const stat = (await this.git.run(dir, ['diff', '--stat', start, sha])).stdout.trim().slice(0, 4000);
      const diff = (await this.git.run(dir, ['diff', start, sha])).stdout.slice(0, 200000);
      const job = { state: 'PREPARED', target: target.name, targetId: target.id, base, branch, sha, check, stat, diff, title, summary: String(outcome.summary ?? '').slice(0, 2000), alternatives: String(outcome.alternatives ?? '').slice(0, 2000) || null, note: String(note ?? '').trim() || null, depth: asked, dir };
      this.save(fixId, index, job, source.id, pr.id);
      return this.state(fixId, index);
    } catch (error) {
      // Nothing in the copy is worth keeping: a failed run is prepared again from scratch, and the copy is a whole clone.
      removeScratch(dir, this.guard());
      this.save(fixId, index, { state: 'FAILED', target: target.name, error: String(error?.message ?? error).slice(0, 1800), options: error?.options ?? [], note: String(note ?? '').trim() || null, depth: asked, ...carried }, source.id, pr.id);
      throw error;
    } finally {
      activity.end(key);
      this.engine.changed(source.id, pr.id);
    }
  }

  /** A branch name nobody has on the remote yet: the plain one, or the plain one numbered. */
  async freeBranch(target, wanted, remote = 'origin') {
    const name = wanted.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/-+/g, '-');
    for (let n = 1; n < 20; n += 1) {
      const candidate = n === 1 ? name : `${name}-${n}`;
      const taken = (await this.git.run(target.localPath, ['ls-remote', '--exit-code', '--heads', remote, candidate])).ok;
      if (!taken) return candidate;
    }
    throw new Error(`Every name like ${name} is taken in ${target.name}.`);
  }

  async check(repo, dir, log, key = null) {
    const command = String(repo.checkCommand ?? '').trim();
    if (!command) return null;
    log(`Checking: ${command}`);
    const started = Date.now();
    // The run's Cancel stops the check too; the change stays prepared, its check said as cancelled.
    const register = key ? (handle) => this.engine.activity.patch(key, { handle }) : null;
    const result = await this.git.shell(dir, command, { timeout: CHECK_TIMEOUT, register });
    const seconds = Math.round((Date.now() - started) / 1000);
    const state = result.cancelled ? 'CANCELLED' : result.timedOut ? 'TIMEOUT' : result.ok ? 'PASSED' : 'FAILED';
    log(state === 'PASSED' ? `Check passed in ${seconds}s.` : `Check ${state.toLowerCase()} after ${seconds}s.`);
    return { state, seconds, output: String(result.output ?? '').slice(-4000) };
  }

  /** The prepared branch pushed — new, never forced — and a pull request opened for it. */
  async publish(fixId, index) {
    const key = this.key(fixId, index);
    if (this.publishing.has(key)) throw new Error('It is being pushed already.');
    this.publishing.add(key);
    try {
      return await this.publishNow(fixId, index);
    } finally {
      this.publishing.delete(key);
    }
  }

  async publishNow(fixId, index) {
    const { finding, source, pr, target } = this.context(fixId, index);
    const job = this.state(fixId, index);
    if (!job || job.state !== 'PREPARED') throw new Error('There is no prepared change to publish.');
    if (job.busy) throw new Error('Still working on it. Wait for the run to finish.');
    const client = this.forge.of(target);
    /*
     * Pushed before and the pull request did not open (or its answer was
     * lost): one may be open from that branch after all — by the lost answer,
     * or by hand. That one is taken; asking again would be refused (Forgejo:
     * 409) and Push would fail forever.
     */
    if (job.pushed?.branch) {
      const found = await openPrFrom(client, job.pushed.branch, job.base);
      if (found) return this.opened(fixId, index, job, job.pushed.branch, found, { source, pr, target });
    }
    if (!this.git.isRepo(job.dir)) throw new Error('The copy with the change is gone. Prepare it again.');
    // To the other repository's live forge, as its clone pushes there: never to an old remote it still has.
    const { name: remoteName, url: remote } = await forgeRemoteOf(this.git, target);
    /*
     * The name was free when the change was prepared; somebody may have pushed
     * a branch by that name since. Pushed anyway it would land on theirs — or,
     * theirs being an ancestor, move it. So the name is looked at again, and the
     * change goes on the next free one, the job saying which.
     */
    // Ours already, from a publish whose pull request failed to open: kept, and the request tried again.
    const there = await this.git.run(target.localPath, ['ls-remote', '--heads', remoteName, `refs/heads/${job.branch}`]);
    const ours = there.ok && there.stdout.split(/\s+/)[0] === job.sha;
    const free = ours ? job.branch : await this.freeBranch(target, job.branch, remoteName);
    if (free !== job.branch) {
      job.branch = free;
      this.save(fixId, index, stored(job), source.id, pr.id);
    }
    const pushed = await this.git.run(job.dir, ['push', remote, `${job.sha}:refs/heads/${job.branch}`]);
    if (!pushed.ok) throw new Error(`Could not push ${job.branch}: ${pushed.output.slice(-300)}`);
    // Kept before the pull request is asked for: if that fails, a retry looks for it first and Discard knows there is a branch of ours on the forge.
    const kept = { ...stored(job), error: undefined };
    this.save(fixId, index, { ...kept, pushed: { branch: job.branch, sha: job.sha } }, source.id, pr.id);
    const description = [
      `${job.summary || job.title}`,
      '',
      `Needed by ${source.name} #${pr.id} — ${pr.title}${pr.url ? `\n${pr.url}` : ''}`,
      finding ? `\nFor the finding: ${finding.title}` : '',
    ].join('\n').trim();
    let opened;
    try {
      opened = await client.createPr({ title: job.title, description, source: job.branch, destination: job.base });
    } catch (error) {
      opened = await openPrFrom(client, job.branch, job.base);
      if (!opened) {
        const why = String(error?.message ?? error).slice(0, 600);
        this.save(fixId, index, { ...kept, pushed: { branch: job.branch, sha: job.sha }, error: `${job.branch} is pushed to ${target.name}, but the pull request did not open: ${why} Push and open it again to retry, or Discard to take ${job.branch} back off the forge.` }, source.id, pr.id);
        throw new Error(`${job.branch} is pushed to ${target.name}, but the pull request did not open: ${why}`);
      }
    }
    return this.opened(fixId, index, job, job.branch, opened, { source, pr, target });
  }

  /** The pull request is open (opened now, or found open from the pushed branch): the job says so, its copy goes. */
  opened(fixId, index, job, branch, opened, { source, pr, target }) {
    const done = { ...stored(job), error: undefined, pushed: undefined, branch, state: 'OPENED', prId: opened.id, url: opened.url ?? null, diff: undefined, dir: undefined };
    this.save(fixId, index, done, source.id, pr.id);
    if (job.dir) removeScratch(job.dir, this.guard());
    // So it shows on the dashboard and can be reviewed like any other.
    this.engine.refreshPrs(target.id, { force: true }).catch(() => null);
    return { ok: true, prId: opened.id, url: opened.url ?? null, repo: target.name, branch };
  }

  /**
   * Throws the prepared change away. A branch this pushed whose pull request
   * never opened is taken back off the other repository's forge too — only
   * while it is exactly what was pushed, never its base — and not when a pull
   * request is open from it after all (kept, as opened). What stays is said.
   */
  async discard(fixId, index) {
    const job = this.state(fixId, index);
    if (job?.busy) throw new Error('Still working on it. Cancel the run first.');
    if (job?.publishing) throw new Error('It is being pushed right now. Wait for it to finish.');
    const fix = this.store.fix(fixId);
    let left = null;
    if (job?.pushed?.branch && job.state !== 'OPENED') {
      const target = this.targetFor(job.target);
      if (!target) {
        left = { branch: job.pushed.branch, message: `${job.pushed.branch} stays on ${job.target}'s forge: that repository is not configured here any more. Delete it there if nobody needs it.` };
      } else {
        // Asked strictly: a pull request open from the branch, unseen because the forge did not answer, would be closed by deleting it.
        const found = await openPrFrom(this.forge.of(target), job.pushed.branch, job.base, { strict: true }).catch((error) => ({ unknown: String(error?.message ?? error) }));
        if (found?.unknown) {
          left = { branch: job.pushed.branch, message: `${job.pushed.branch} stays on ${target.name}'s forge: ${found.unknown} Delete it there if no pull request is open from it.` };
        } else if (found) {
          this.opened(fixId, index, job, job.pushed.branch, found, { source: { id: fix?.repoId }, pr: { id: fix?.prId }, target });
          return { ok: true, kept: true, prId: found.id, url: found.url ?? null, message: `A pull request is open from ${job.pushed.branch} in ${target.name} already (#${found.id}): kept, not discarded.` };
        } else left = await unpushBranch(this.git, target, { branch: job.pushed.branch, sha: job.pushed.sha, keep: [job.base] });
      }
    }
    if (job?.dir) removeScratch(job.dir, this.guard());
    this.save(fixId, index, null, fix?.repoId, fix?.prId);
    return left ? { ok: true, left: left.branch, message: left.message } : { ok: true };
  }
}

/** A job as it is kept: without what `state` adds from the run and the forge (busy, publishing, remote). */
function stored(job) {
  const { busy, publishing, remote, ...kept } = job;
  return kept;
}

const CROSSFIX_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    summary: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string' },
    alternatives: { type: 'string' },
    options: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, plan: { type: 'string' } }, required: ['title', 'plan'] } },
  },
  required: ['title', 'summary'],
};

/** The last attempt, as the next one is told it: what it changed and why it is being done again. */
function attemptBefore(job) {
  if (!job) return null;
  // A retry that failed or was interrupted: what the attempt before it was, still.
  if ((job.state === 'FAILED' || job.state === 'PREPARING') && job.attempt) return job.attempt;
  if (job.state === 'PREPARED') {
    const check = job.check && ['FAILED', 'TIMEOUT'].includes(job.check.state) ? job.check : null;
    return {
      summary: job.summary || job.title || null,
      stat: job.stat || null,
      check: check ? { state: check.state, output: String(check.output ?? '').slice(-2500) } : null,
      declined: null,
    };
  }
  if (job.state === 'OPENED' && job.remote?.state === 'DECLINED') {
    return { summary: job.summary || job.title || null, stat: job.stat || null, check: null, declined: { prId: job.prId, url: job.url ?? null } };
  }
  return null;
}

function previousSection(previous) {
  if (!previous || (!previous.summary && !previous.check && !previous.declined)) return [];
  return [
    'EL INTENTO ANTERIOR (empezás de cero desde la rama base; no está en esta copia)',
    ...(previous.summary ? [`- Lo que hizo: ${String(previous.summary).slice(0, 1200)}`] : []),
    ...(previous.stat ? ['- Lo que tocó:', '```text', String(previous.stat).slice(0, 1500), '```'] : []),
    ...(previous.check ? [
      `- ${previous.check.state === 'TIMEOUT' ? 'El check del repositorio no terminó a tiempo' : 'No pasó el check del repositorio'}. Lo que dijo (el final):`,
      '```text', previous.check.output || '(nada)', '```',
      '  Hacelo de forma que el check pase. Si el fallo no tiene que ver con el cambio, decilo en `summary`.',
    ] : []),
    ...(previous.declined ? [`- Se abrió como PR #${previous.declined.prId}${previous.declined.url ? ` (${previous.declined.url})` : ''} y lo rechazaron. No repitas lo mismo sin más: si el pedido de abajo dice por qué, hacé caso a eso.`] : []),
    '',
  ];
}

/** The other half of a fix, asked of the other repository. */
function crossFixPrompt({ item, finding, source, pr, target, base, branch, language, note = '', depth = 'FIX', previous = null }) {
  return [
    `Hay que hacer un cambio en ${target.name} para que otro repositorio, ${source.name}, pueda arreglar un problema.`,
    `Estás parado en una rama nueva, ${branch}, que sale de ${base}, en una copia aparte de ${target.name}.`,
    '',
    'POR QUÉ',
    `- PR de ${source.name}: #${pr.id} ${pr.title} (rama ${pr.sourceBranch})`,
    ...(finding ? [`- El hallazgo: ${finding.title}`, `  ${String(finding.body ?? '').replace(/\s+/g, ' ').slice(0, 1500)}`] : []),
    '',
    `LO QUE HACE FALTA EN ${target.name}`,
    item.change,
    '',
    ...(rules.FIX_DEPTHS[depth] ?? rules.FIX_DEPTHS.FIX).instructions,
    '',
    ...previousSection(previous),
    ...(String(note ?? '').trim() ? ['LO QUE TE PIDIERON ESTA VEZ (manda sobre todo lo anterior)', String(note).trim().slice(0, 4000), ''] : []),
    'QUÉ TENÉS QUE HACER',
    '1. Encontrá dónde vive eso en este repositorio y hacé el cambio que lo resuelva de verdad.',
    '2. Seguí cómo está hecho lo de alrededor: mismos nombres, mismas capas, mismo estilo.',
    '3. Si hay tests de lo que tocás, agregá o ajustá los que cubren el cambio.',
    '4. Esto es una rama nueva que nadie mergea sin revisarla: se ve el diff antes de subir nada y',
    '   se abre como PR aparte. Así que DECIDÍ. Si el pedido deja abierta una elección (un nombre,',
    '   un formato, un prefijo), tomá la que mejor encaje con las convenciones del repositorio y con',
    '   lo que propone el pedido, hacela, y explicá en `summary` qué elegiste y por qué, y en',
    '   `alternatives` qué otras opciones había. Quien revisa puede pedir otra antes de abrir el PR.',
    '',
    'LÍMITES',
    '- Nada que no haga falta para esto. No reformatees ni renombres fuera del cambio.',
    '- Dependencias nuevas sólo si son imprescindibles, y decilo.',
    '- No hagas commit ni push: de eso se encarga la herramienta.',
    '- Sólo si el cambio sería destructivo o irreversible (borrar datos, romper un contrato público',
    '  que otros sistemas usan), no toques nada: explicalo en `reason` y proponé en `options` de 2 a',
    '  4 caminos concretos, cada uno con `title` y un `plan` que alcance para ejecutarlo sin preguntar.',
    '',
    'RESPUESTA',
    `El JSON del esquema: \`title\` (una línea, el título del commit y del PR, en ${language}), \`summary\``,
    `(qué cambiaste, qué decidiste y por qué, dos a seis líneas en ${language}), \`files\` (todos los que cambiaste a propósito:`,
    'lo que dejó una corrida de tests o un build — coverage, reportes, lockfiles, snapshots — y no esté ahí se aparta), `alternatives`,',
    'y `reason` + `options` sólo si no cambiaste nada.',
  ].join('\n');
}

module.exports = { CrossFix, crossFixPrompt, CROSSFIX_SCHEMA };
