'use strict';

/*
 * A merge that went through and turned its target red: the way on.
 *
 * The engine watches the target's build of the merge commit for a while after
 * a merge (ReviewEngine.readAfterMerge) and says it once when it goes red.
 * From the merged pull request, two ways forward, each two buttons like a fix
 * in another repository (CrossFix, whose branch naming and check this reuses):
 *
 *   fix    — a new branch from the target, in a separate copy; Claude given
 *            the failed checks and the end of their logs, the change
 *            committed, the repository's check run. The diff is shown.
 *   revert — a new branch from the target with the merge taken back
 *            (`git revert -m 1` of the merge commit, or of the squashed
 *            commit), checked the same way.
 *
 * Then publish: the branch pushed as a new one — never forced, never the
 * target itself — and a pull request opened into the target, which is then
 * reviewed and merged like any other. Nothing here writes to the target.
 */

const fs = require('node:fs');
const path = require('node:path');
const rules = require('./review-rules');
const { describeEvent } = require('./review-engine');
const { CROSSFIX_SCHEMA } = require('./review-crossfix');
const { forgeRemoteOf } = require('./review-fix');
const { openPrFrom, unpushBranch, removeScratch } = require('./review-git');

const RUN_TIMEOUT = 30 * 60 * 1000;
const KINDS = ['fix', 'revert'];

class AfterMerge {
  constructor({ store, git, claude, engine, forge, crossfix, scratch, language = () => 'español' }) {
    this.store = store;
    this.git = git;
    this.claude = claude;
    this.engine = engine;
    this.forge = forge;
    // Its check: the same new-branch-and-PR shape.
    this.crossfix = crossfix;
    this.scratch = scratch;
    this.language = language;
    /** Publishes in flight: two presses must not push twice and open two pull requests. */
    this.publishing = new Set();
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
    return `aftermerge:${repoId}:${Number(prId)}`;
  }

  /** Where the way on stands for one merged pull request; a PREPARING with nothing running is one the app quit under. */
  state(repoId, prId) {
    try {
      const raw = this.store.pref(this.key(repoId, prId));
      if (!raw) return null;
      const job = JSON.parse(raw);
      const busy = this.engine.activity.has(this.key(repoId, prId));
      const publishing = this.publishing.has(this.key(repoId, prId));
      if (job.state === 'PREPARING' && !busy) return { ...job, state: 'FAILED', error: 'Interrupted: the app closed while it was being prepared. Prepare it again.', busy, publishing };
      return { ...job, busy, publishing };
    } catch {
      return null;
    }
  }

  save(repoId, prId, job) {
    this.store.setPref(this.key(repoId, prId), job ? JSON.stringify({ ...job, at: new Date().toISOString() }) : null);
    this.engine.changed(repoId, prId);
  }

  context(repoId, prId) {
    const repo = this.engine.requireRepo(repoId);
    const pr = this.engine.prOrThrow(repoId, prId);
    // The old copy of a moved repository shares the clone with the live one: a fix or revert from it would build on the forge it left.
    this.engine.notLeftBehind?.(repo, 'fixing or reverting a merge');
    if (pr.state !== 'MERGED') throw new Error(`#${prId} is not merged: there is nothing after its merge to fix or revert.`);
    const watch = pr.afterMerge;
    if (!watch?.mergeCommit || !watch.targetBranch) throw new Error(`The merge commit of #${prId} is not known yet. Check the build again first.`);
    this.engine.requireClone(repo);
    return { repo, pr, watch };
  }

  async prepare(repoId, prId, { kind, note = '' } = {}) {
    if (!KINDS.includes(kind)) throw new Error('Either fix the build or revert the merge.');
    const { repo, pr, watch } = this.context(repoId, prId);
    const key = this.key(repoId, prId);
    const activity = this.engine.activity;
    if (activity.has(key)) throw new Error('It is already being prepared.');
    if (this.publishing.has(key)) throw new Error('It is being pushed right now.');
    const before = this.state(repoId, prId);
    if (before?.state === 'OPENED') throw new Error(`It is open already as #${before.prId}${before.url ? ` (${before.url})` : ''}. Discard this record first to prepare another.`);
    if (kind === 'fix') {
      if (repo.fixMode === 'OFF') throw new Error(`Fixes are switched off for ${repo.name}. Turn them on in its settings, or revert the merge instead.`);
      if (watch.state !== 'RED') throw new Error(`The build of ${watch.targetBranch} is not red after #${prId}: there is nothing to fix.`);
    }
    const base = watch.targetBranch;
    const dir = path.join(this.scratch, `aftermerge-${rules.slug(repo.name)}-${Number(prId)}`);
    activity.start(key, { kind: 'aftermerge', repoId, prId: pr.id, repoName: repo.name, title: `${kind === 'fix' ? 'Fix the build of' : 'Revert #' + pr.id + ' on'} ${base}`.slice(0, 120) });
    // The copy's place kept from the start: one the app quit under is still removed by Discard.
    this.save(repoId, prId, { state: 'PREPARING', kind, base, dir, note: String(note ?? '').trim() || null });
    const log = (text) => activity.line(key, text);
    try {
      // The failure read first: a build gone green meanwhile is nothing to fix, and no copy is made for it.
      const failure = kind === 'fix' ? await this.engine.targetBuildFailure(repoId, prId) : null;
      // The live forge's target: a clone moved to Forgejo may keep the old (Bitbucket) remote as origin, an archive whose target is not this one.
      const { name: remote } = await forgeRemoteOf(this.git, repo);
      log(`Starting from ${base}${remote !== 'origin' ? ` (remote ${remote})` : ''}…`);
      const got = await this.engine.inClone(repo.localPath, () => this.git.fetchFrom(repo.localPath, remote, base));
      if (!got.ok) throw new Error(`Could not read ${base}: ${String(got.output ?? '').slice(0, 300)}`);
      removeScratch(dir, this.guard());
      const cloned = await this.git.cloneLocal(repo.localPath, dir);
      if (!cloned.ok) throw new Error(`Could not copy ${repo.name}: ${String(cloned.output ?? '').slice(0, 300)}`);
      const upstream = `refs/remotes/upstream/${base}`;
      const fetched = await this.git.run(dir, ['fetch', 'origin', `+refs/remotes/${remote}/${base}:${upstream}`]);
      if (!fetched.ok) throw new Error(`Could not read ${base}: ${fetched.output.slice(0, 300)}`);
      const sha = watch.mergeCommit;
      if (!(await this.git.run(dir, ['merge-base', '--is-ancestor', sha, upstream])).ok) {
        throw new Error(`${sha.slice(0, 7)} is not on ${base} as this clone sees it${kind === 'revert' ? ': there is nothing there to revert' : ''}. Fetch the repository, then try again.`);
      }
      const branch = await this.freeBranch(repo, remote, kind === 'revert' ? `revert-pr-${pr.id}` : `fix-${base}-build-after-${pr.id}`);
      if (branch === base) throw new Error(`${branch} is the target itself: nothing is ever pushed there from here.`);
      const made = await this.git.run(dir, ['checkout', '-q', '-b', branch, upstream]);
      if (!made.ok) throw new Error(`Could not start ${branch}: ${made.output.slice(0, 300)}`);
      const start = await this.git.head(dir);
      const names = (watch.failed ?? []).map((one) => one.name).slice(0, 5).join(', ');
      let title;
      let summary = '';
      let alternatives = null;
      let later = null;
      if (kind === 'revert') {
        title = `Revert #${pr.id}: ${String(pr.title ?? '').replace(/\s+/g, ' ').trim()}`.slice(0, 120);
        later = await this.revert(dir, sha, watch, pr, upstream);
        summary = `Takes #${pr.id} back out of ${base}: ${base} went red after it (${sha.slice(0, 7)}${names ? `: ${names}` : ''}).`;
        const message = `${title}\n\n${summary}\nThis reverts commit ${sha}.`;
        await this.git.commitAll(dir, message);
      } else {
        const asked = rules.fixDepth(null, this.store.pref(`fix-depth:${repo.id}`));
        const result = await this.claude.run({
          kind: 'fix',
          cwd: dir,
          prompt: targetFixPrompt({ repo, pr, base, branch, failure, language: this.language(), note, depth: asked }),
          model: asked === 'FIX' ? (repo.defaultModel || rules.FIX_DEPTHS.FIX.model) : rules.FIX_DEPTHS[asked].model,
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
          throw new Error(`Nothing was changed: ${String(outcome.reason || outcome.summary || 'no reason given').slice(0, 1500)} Revert the merge instead if ${base} has to be green now.`);
        }
        title = String(outcome.title || `Make the build of ${base} pass after #${pr.id}`).replace(/\s+/g, ' ').trim().slice(0, 120);
        summary = String(outcome.summary ?? '').slice(0, 2000);
        alternatives = String(outcome.alternatives ?? '').slice(0, 2000) || null;
        await this.git.commitAll(dir, `${title}\n\n${base} went red after #${pr.id} (${sha.slice(0, 7)})${names ? `: ${names}` : ''}.`);
      }
      const commit = await this.git.head(dir);
      log(`Committed ${commit.slice(0, 7)} on ${branch} in the copy.`);
      const check = await this.crossfix.check(repo, dir, log, key);
      const stat = (await this.git.run(dir, ['diff', '--stat', start, commit])).stdout.trim().slice(0, 4000);
      const diff = (await this.git.run(dir, ['diff', start, commit])).stdout.slice(0, 200000);
      this.save(repoId, prId, { state: 'PREPARED', kind, base, branch, sha: commit, mergeCommit: sha, check, stat, diff, title, summary, alternatives, later, note: String(note ?? '').trim() || null, dir });
      return this.state(repoId, prId);
    } catch (error) {
      removeScratch(dir, this.guard());
      this.save(repoId, prId, { state: 'FAILED', kind, base, error: String(error?.message ?? error).slice(0, 1800) });
      throw error;
    } finally {
      activity.end(key);
      this.engine.changed(repoId, prId);
    }
  }

  /**
   * The merge taken back in the copy, not committed yet. A merge commit is
   * reverted against its first parent (what the target was); a squash is one
   * commit of its own. A pull request that went in as its own commits
   * (rebased, fast-forwarded) has no one commit that is all of it: reverting
   * the last would take back only part, so that is refused — and so is a
   * "merge commit" that is the pull request's own head (its branch had the
   * target merged into it and was fast-forwarded): `-m 1` of that would take
   * back the target's changes, not the pull request's.
   *
   * Returns what went into the target after it on the same files: later work
   * may build on what is taken back, and the revert's reviewer has to know.
   */
  async revert(dir, sha, watch, pr, upstream) {
    const parents = await this.git.parentsOf(dir, sha);
    // Bitbucket gives short hashes: the same commit when one starts with the other.
    const same = (a, b) => Boolean(a && b) && (String(a).startsWith(String(b)) || String(b).startsWith(String(a)));
    const ownHead = same(sha, pr.headSha) || (parents.length === 2 && same(parents[0], pr.headSha));
    let args = null;
    if (!ownHead && parents.length === 2) args = ['revert', '--no-commit', '-m', '1', sha];
    else if (!ownHead && parents.length === 1 && watch.strategy === 'SQUASH') args = ['revert', '--no-commit', sha];
    if (!args) {
      throw new Error(`#${pr.id} went into ${watch.targetBranch} as its own commits${watch.strategy || ownHead ? '' : ' (or it is not known how it was merged)'}, not as one merge commit: there is no single commit to revert from here. Revert it on the forge, or by hand.`);
    }
    const done = await this.git.run(dir, args);
    if (!done.ok) {
      await this.git.run(dir, ['revert', '--abort']);
      throw new Error(`Reverting ${sha.slice(0, 7)} conflicts with what ${watch.targetBranch} got since: revert it by hand. ${done.output.slice(0, 300)}`);
    }
    if (!(await this.git.isDirty(dir))) throw new Error(`Reverting ${sha.slice(0, 7)} changes nothing: ${watch.targetBranch} no longer has what #${pr.id} brought.`);
    const files = (await this.git.run(dir, ['diff', '--name-only', parents[0], sha])).stdout.split('\n').filter(Boolean).slice(0, 500);
    if (!files.length) return null;
    const since = await this.git.run(dir, ['log', '--no-merges', '--format=%h %s', `${sha}..${upstream}`, '--', ...files]);
    const commits = since.ok ? since.stdout.split('\n').filter(Boolean) : [];
    if (!commits.length) return null;
    return { count: commits.length, commits: commits.slice(0, 5).map((line) => ({ sha: line.slice(0, line.indexOf(' ')), subject: line.slice(line.indexOf(' ') + 1, 200) })) };
  }

  /** The first name like `wanted` the live forge does not have. A remote that cannot be asked is said, not taken for "free". */
  async freeBranch(repo, remote, wanted) {
    const name = wanted.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/-+/g, '-');
    for (let n = 1; n < 20; n += 1) {
      const candidate = n === 1 ? name : `${name}-${n}`;
      const asked = await this.git.run(repo.localPath, ['ls-remote', '--exit-code', '--heads', remote, `refs/heads/${candidate}`]);
      if (asked.code === 2) return candidate;
      if (!asked.ok) throw new Error(`Could not ask ${remote} which branch names are taken: ${String(asked.output ?? '').slice(0, 300)}`);
    }
    throw new Error(`Every name like ${name} is taken in ${repo.name}.`);
  }

  /** The prepared branch pushed — new, never forced, never the target — and a pull request opened into the target. */
  async publish(repoId, prId) {
    const key = this.key(repoId, prId);
    if (this.publishing.has(key)) throw new Error('It is being pushed already.');
    this.publishing.add(key);
    try {
      return await this.publishNow(repoId, prId);
    } finally {
      this.publishing.delete(key);
    }
  }

  async publishNow(repoId, prId) {
    const { repo, pr, watch } = this.context(repoId, prId);
    const job = this.state(repoId, prId);
    if (!job || job.state !== 'PREPARED') throw new Error('There is nothing prepared to publish.');
    if (job.busy) throw new Error('Still working on it. Wait for the run to finish.');
    if (!this.git.isRepo(job.dir)) throw new Error('The copy with the change is gone. Prepare it again.');
    // To the live forge, as the clone pushes there: never to an old remote it still has.
    const { name: remoteName, url: remote } = await forgeRemoteOf(this.git, repo);
    // Ours already, from a publish whose pull request failed to open: kept, and the request tried again. Anybody else's: the next free name.
    const there = await this.git.run(repo.localPath, ['ls-remote', '--heads', remoteName, `refs/heads/${job.branch}`]);
    const ours = there.ok && there.stdout.split(/\s+/)[0] === job.sha;
    const branch = ours ? job.branch : await this.freeBranch(repo, remoteName, job.branch);
    if (branch === job.base || branch === watch.targetBranch) throw new Error(`${branch} is the target itself: nothing is ever pushed there from here.`);
    if (branch !== job.branch) this.save(repoId, prId, { ...job, branch, busy: undefined, publishing: undefined });
    const pushed = await this.git.pushToRemote(job.dir, remote, branch, job.sha);
    if (!pushed.ok) throw new Error(`Could not push ${branch}: ${pushed.output.slice(-300)}`);
    // Kept before the pull request is asked for: if that fails, Discard knows there is a branch of ours to take back off the forge.
    this.save(repoId, prId, { ...job, branch, busy: undefined, publishing: undefined, pushed: { branch, sha: job.sha } });
    const failed = (watch.failed ?? []).map((one) => `- ${one.name}${one.url ? ` — ${one.url}` : ''}`);
    const description = [
      job.kind === 'revert'
        ? `Reverts #${pr.id} (${pr.title}): ${job.base} went red after it went in.`
        : `${job.summary || job.title}`,
      '',
      `The build of ${job.base} after #${pr.id} (${String(job.mergeCommit).slice(0, 7)}) failed:`,
      ...(failed.length ? failed : ['- (no check named)']),
      ...(pr.url ? ['', pr.url] : []),
      ...laterLines(job.later, job.base),
      ...(job.kind === 'revert' ? ['', 'Once this is in, the change can come back in a new pull request that builds.'] : []),
    ].join('\n').trim();
    const client = this.forge.of(repo);
    let opened;
    try {
      opened = await client.createPr({ title: job.title, description, source: branch, destination: job.base });
    } catch (error) {
      /*
       * Opened already: the request went through and its answer was lost (it
       * is not retried), or somebody opened it by hand from the pushed branch.
       * Forgejo then refuses another (409) — and Publish again would refuse
       * forever. The open one from this branch into the target is taken.
       */
      opened = await this.openFrom(client, branch, job.base);
      if (!opened) {
        this.save(repoId, prId, { ...job, branch, busy: undefined, publishing: undefined, pushed: { branch, sha: job.sha }, error: `${branch} is pushed, but the pull request did not open: ${String(error?.message ?? error).slice(0, 600)} Push and open it again to retry, or Discard to take ${branch} back off the forge.` });
        throw new Error(`${branch} is pushed, but the pull request did not open: ${String(error?.message ?? error).slice(0, 600)}`);
      }
    }
    const done = { ...job, branch, state: 'OPENED', prId: opened.id, url: opened.url, diff: undefined, dir: undefined, error: undefined, pushed: undefined };
    delete done.busy;
    delete done.publishing;
    this.save(repoId, prId, done);
    removeScratch(job.dir, this.guard());
    // So it shows on the board, to be reviewed and merged like any other.
    this.engine.refreshPrs(repoId, { force: true }).catch(() => null);
    return { ok: true, prId: opened.id, url: opened.url, branch, kind: job.kind };
  }

  /** The open pull request from `branch` into `base`, as `{ id, url }`, or null (none, or the forge cannot say). */
  async openFrom(client, branch, base, options = {}) {
    // Shared with a fix in another repository (review-crossfix), which has the same push-then-ask gap.
    return openPrFrom(client, branch, base, options);
  }

  /**
   * Throws the prepared change away. A branch this pushed whose pull request
   * never opened is taken back off the forge too — only while it is still
   * exactly what was pushed (a lease on that commit), never the target, and
   * not when a pull request was opened from it meanwhile (that one is kept,
   * as opened). Whatever could not be taken back is said in `left`.
   */
  async discard(repoId, prId) {
    const job = this.state(repoId, prId);
    if (job?.busy) throw new Error('Still working on it. Cancel the run first.');
    if (job?.publishing) throw new Error('It is being pushed right now. Wait for it to finish.');
    let left = null;
    if (job?.pushed && job.state !== 'OPENED') {
      const repo = this.engine.requireRepo(repoId);
      const { branch, sha } = job.pushed;
      // Asked strictly: a pull request open from the branch, unseen because the forge did not answer, would be closed by deleting it.
      const opened = await this.openFrom(this.forge.of(repo), branch, job.base, { strict: true }).catch((error) => ({ unknown: String(error?.message ?? error) }));
      if (opened?.unknown) {
        left = { branch, message: `${branch} stays on the forge: ${opened.unknown} Delete it there if no pull request is open from it.` };
      } else if (opened) {
        if (job.dir) removeScratch(job.dir, this.guard());
        const done = { ...job, branch, state: 'OPENED', prId: opened.id, url: opened.url, diff: undefined, dir: undefined, error: undefined, pushed: undefined };
        delete done.busy;
        delete done.publishing;
        this.save(repoId, prId, done);
        return { ok: true, kept: true, prId: opened.id, url: opened.url, message: `A pull request is open from ${branch} already (#${opened.id}): kept, not discarded.` };
      } else left = await this.unpush(repo, prId, job, branch, sha);
    }
    if (job?.dir) removeScratch(job.dir, this.guard());
    this.save(repoId, prId, null);
    return left ? { ok: true, left: left.branch, message: left.message } : { ok: true };
  }

  /** Deletes `branch` on the live forge if it is still `sha`. Null when it is gone; `{ branch, message }` when it stays there. */
  async unpush(repo, prId, job, branch, sha) {
    const target = this.store.pr(repo.id, prId)?.afterMerge?.targetBranch;
    return unpushBranch(this.git, repo, { branch, sha, keep: [job.base, target] });
  }
}

/** Later commits on the same files as a reverted pull request, for its reviewer: they may build on what goes. */
function laterLines(later, base) {
  if (!later?.count) return [];
  return ['', `Careful: ${later.count} later commit${later.count === 1 ? '' : 's'} on ${base} touch${later.count === 1 ? 'es' : ''} the same files and may build on what this takes back:`, ...later.commits.map((one) => `- ${one.sha} ${one.subject}`), ...(later.count > later.commits.length ? [`- and ${later.count - later.commits.length} more`] : [])];
}

/** The target's red build, asked of Claude on a new branch from the target. */
function targetFixPrompt({ repo, pr, base, branch, failure, language, note = '', depth = 'FIX' }) {
  const failed = failure?.failed ?? [];
  return [
    `El build de ${base} en ${repo.name} quedó en rojo después de mergear el PR #${pr.id} (${pr.title}), en ${String(failure?.headSha ?? '').slice(0, 7)}.`,
    `Estás parado en una rama nueva, ${branch}, que sale de ${base}, en una copia aparte. Lo que hagas se abre como un PR nuevo hacia ${base}; nada va directo a ${base}.`,
    '',
    'LO QUE FALLÓ',
    ...failed.map((one) => `- ${one.name}${one.url ? ` — ${one.url}` : ''}${one.log ? '' : ' (el log no se puede leer desde acá: sólo el link)'}`),
    ...((failure?.more ?? 0) > 0 ? [`- y ${failure.more} más`] : []),
    ...failed.filter((one) => one.log).flatMap((one) => ['', `Final del log de ${one.name}:`, '```text', one.log, '```']),
    '',
    ...(rules.FIX_DEPTHS[depth] ?? rules.FIX_DEPTHS.FIX).instructions,
    '',
    ...(String(note ?? '').trim() ? ['LO QUE TE PIDIERON ESTA VEZ (manda sobre todo lo anterior)', String(note).trim().slice(0, 4000), ''] : []),
    'QUÉ TENÉS QUE HACER',
    `1. Encontrá por qué falla ${base} ahora (casi seguro, algo que trajo #${pr.id} junto con lo que ya había en ${base}) y arreglalo en el código o en la configuración del build.`,
    '2. Corré localmente lo que lo reproduce, cuando puedas.',
    '3. Lo mínimo para que vuelva a pasar: nada de reformatear ni de cambios de paso.',
    `4. Si el fallo no tiene nada que ver con el código (un test inestable, la máquina del CI), no cambies nada y decilo en \`reason\`, con lo que lo indica.`,
    '- No hagas commit ni push: de eso se encarga la herramienta.',
    '',
    'RESPUESTA',
    `El JSON del esquema: \`title\` (una línea, el título del commit y del PR, en ${language}), \`summary\``,
    `(qué cambiaste y por qué, dos a seis líneas en ${language}), \`files\`, \`alternatives\`, y \`reason\` sólo si no cambiaste nada.`,
  ].join('\n');
}

module.exports = { AfterMerge, targetFixPrompt };
