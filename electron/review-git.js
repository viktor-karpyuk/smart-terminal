'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { parseNumstat, parseLog } = require('./review-rules');
const { remoteIsRepo, parseHostRemote, forgeName } = require('./review-forge');
const { removeLater } = require('./remove-later');

/**
 * Code Reviewer: the git a reviewer needs, which is not the git a Files tab needs.
 *
 * `electron/git.js` is about a working tree someone is editing. This is about
 * ranges between remote branches, a merge base, the commits a PR brings, and the
 * workshop — a `git clone --local` beside the person's clone where fixes are
 * written, so nothing a model writes ever lands in anyone's working copy.
 *
 * Every call is argv, never a shell string, and git is told it has no terminal:
 * a credential prompt with nobody to answer it would hang a review forever. SSH
 * gets BatchMode for the same reason, unless the repository set its own command.
 */

const TIMEOUT = 120000;
const LOG_FORMAT = '%H%x1f%an%x1f%ad%x1f%s%x1f%b%x1f%cd%x1e';

/**
 * A commit as the panel names it: hex and nothing else. It reaches `git show`
 * where an option would be read as one, and `--output=<file>` writes.
 */
function commitId(sha) {
  const value = String(sha ?? '');
  if (!/^[0-9a-f]{4,64}$/i.test(value)) throw new Error(`Not a commit: ${value.slice(0, 60)}`);
  return value;
}

/**
 * A push of a branch to the branch of the same name, spelled out in full. A bare
 * name is a refspec, and a branch called `+main` — a legal name — would be a
 * forced push of `main`.
 */
function headRefspec(branch) {
  const name = String(branch ?? '');
  if (!name || name.startsWith('-') || name.includes(':')) throw new Error(`Not a branch that can be pushed: ${name.slice(0, 60)}`);
  return `refs/heads/${name}:refs/heads/${name}`;
}

/** A name as people write it either way: "Tomás Rivero" and "tomas rivero" are one person. */
function personKey(name) {
  return String(name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/*
 * Fetches into one clone, one at a time.
 *
 * A sweep reading the branches, a conflict check and "Update the branch" each
 * fetch, and two of them at once in the same clone race on the same
 * remote-tracking ref: the second fails with "cannot lock ref … is at X but
 * expected Y", and what failed was the person's update. Queued per folder,
 * the second simply waits for the first.
 */
const fetchTails = new Map();
function fetchInTurn(dir, work) {
  const key = String(dir ?? '');
  const before = fetchTails.get(key) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(work);
  const tail = mine.catch(() => {});
  fetchTails.set(key, tail);
  tail.then(() => { if (fetchTails.get(key) === tail) fetchTails.delete(key); });
  return mine;
}

class ReviewGit {
  constructor({ resolvePath } = {}) {
    this.resolvePath = resolvePath ?? (async () => process.env.PATH ?? '');
  }

  async run(dir, args, { timeout = TIMEOUT } = {}) {
    const env = { ...process.env, PATH: await this.resolvePath(), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' };
    if (!process.env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new';
    return new Promise((resolve) => {
      execFile('git', ['-c', 'core.quotePath=false', ...args], { cwd: dir, env, timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        const output = `${stdout ?? ''}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`.trim();
        resolve({ ok: !error, stdout: String(stdout ?? ''), output, code: error?.code ?? 0 });
      });
    });
  }

  isRepo(dir) {
    try {
      return Boolean(dir) && fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, '.git'));
    } catch {
      return false;
    }
  }

  /**
   * The named branches from origin. A name git would read as something else is
   * not passed at all: `a:b` is a refspec that writes `b` (and is how a fork's
   * branch is named), `+a` forces, `-a` is an option.
   */
  async fetch(dir, ...branches) {
    const names = branches.filter(Boolean);
    const odd = names.find((name) => /^[-+]|:/.test(name));
    if (odd) {
      const output = odd.includes(':')
        ? `${odd} is a branch of a fork: origin does not have it, and reviewing a fork's pull request is not supported.`
        : `${odd} is not a branch name git can be given safely.`;
      return { ok: false, stdout: '', output, code: 1 };
    }
    return this.fetchFrom(dir, 'origin', ...names);
  }

  /**
   * The same, from a remote named by the caller: a clone moved to another forge
   * often keeps the old one as `origin` (or beside it), and what is fetched has
   * to be the pull request's live forge, not an archive of it.
   */
  async fetchFrom(dir, remote, ...branches) {
    const names = branches.filter(Boolean);
    const odd = names.find((name) => /^[-+]|:/.test(name));
    if (odd || !remote || String(remote).startsWith('-')) {
      const output = odd?.includes(':')
        ? `${odd} is a branch of a fork: ${remote} does not have it, and reviewing a fork's pull request is not supported.`
        : `${odd ?? remote} is not a name git can be given safely.`;
      return { ok: false, stdout: '', output, code: 1 };
    }
    return fetchInTurn(dir, async () => {
      const first = await this.run(dir, ['fetch', remote, ...names]);
      // Another git updating the same ref at that moment (a terminal, an IDE): once more, when it is done.
      if (first.ok || !/cannot lock ref|unable to update local ref|\.lock': File exists/i.test(first.output)) return first;
      await new Promise((r) => setTimeout(r, 400));
      return this.run(dir, ['fetch', remote, ...names]);
    });
  }

  /**
   * The workshop's own commits replayed on top of the PR's newest tip, when the
   * branch moved after the fixes were written — what keeps "refused: the tip of
   * your branch is behind" from being the answer to handing them back.
   *
   * Only the workshop's own commits, walked by first parent. It used to list
   * `tip..head` with `--no-merges`, which for a fix that was a merge listed
   * every commit that merge brought in — commits of develop, of other people's
   * PRs — and cherry-picked them one by one, so the hand-back failed on a
   * commit that was never a fix. A merge is now replayed as a merge of the
   * same parents, and is simply not needed when the tip already has them.
   *
   * One commit at a time, and one commit's trouble is that commit's:
   * - `already`: the tip has the change already (the merge's parents, or a
   *   pick that leaves nothing to commit). It is not replayed.
   * - `stuck`: it does not apply on the new tip. Left out, kept reachable under
   *   `refs/workshop/stuck/<sha>` so it can still be read, and the rest go on.
   * A commit `droppable` refuses — one that is not a fix waiting in the
   * workshop — stops everything and puts the branch back where it was, as
   * before: nothing that is not ours to redo is ever left out.
   */
  async replayOnto(dir, branch, tipRef, { droppable = () => true, since = null } = {}) {
    const tip = await this.revParse(dir, tipRef);
    const head = await this.branchHead(dir, branch);
    const none = { ok: true, moved: new Map(), already: [], stuck: [] };
    // Under the head and nothing taken off it: nothing to replay. Taken off (`since` not on the tip), what is above `since` goes on the tip.
    if (!tip || !head || ((await this.isAncestor(dir, tip, head)) && !(since && !(await this.isAncestor(dir, since, tip))))) return none;
    if (await this.isDirty(dir)) return { ok: false, output: 'The workshop has uncommitted changes; commit or discard them first.' };
    if ((await this.currentBranch(dir)) !== branch) return { ok: false, output: `The workshop is not on "${branch}".` };
    // `since`: where the workshop left the branch as the forge had it — what lies under it was the author's, and is theirs to rewrite.
    const ours = await this.ownCommits(dir, tip, head, since);
    if (!ours) return { ok: false, output: 'git could not list the workshop\'s commits.' };
    const reset = await this.run(dir, ['reset', '--hard', tip]);
    if (!reset.ok) return { ok: false, output: reset.output };
    const moved = new Map();
    const already = [];
    const stuck = [];
    const rollback = async (sha, output) => {
      await this.run(dir, ['reset', '--hard', head]);
      return { ok: false, conflict: sha, output };
    };
    for (const sha of ours) {
      const parents = await this.parentsOf(dir, sha);
      if (parents.length > 1) {
        const others = parents.slice(1);
        let present = true;
        for (const parent of others) if (!(await this.isAncestor(dir, parent, 'HEAD'))) present = false;
        if (present) { already.push(sha); continue; }
        const message = (await this.run(dir, ['log', '-1', '--format=%B', sha])).stdout.trim() || `Merge ${others.join(' ')}`;
        const merged = await this.run(dir, ['merge', '--no-ff', '--no-edit', '-m', message, ...others]);
        if (merged.ok) { moved.set(sha, await this.head(dir)); continue; }
        await this.run(dir, ['merge', '--abort']);
        await this.run(dir, ['reset', '--hard', 'HEAD']);
        if (!droppable(sha)) return rollback(sha, merged.output);
        await this.run(dir, ['update-ref', `refs/workshop/stuck/${sha}`, sha]);
        stuck.push({ sha, output: merged.output.slice(0, 600) });
        continue;
      }
      const before = await this.head(dir);
      const picked = await this.run(dir, ['cherry-pick', '--allow-empty', '--keep-redundant-commits', sha]);
      if (!picked.ok) {
        await this.run(dir, ['cherry-pick', '--abort']);
        await this.run(dir, ['reset', '--hard', before]);
        if (!droppable(sha)) return rollback(sha, picked.output);
        await this.run(dir, ['update-ref', `refs/workshop/stuck/${sha}`, sha]);
        stuck.push({ sha, output: picked.output.slice(0, 600) });
        continue;
      }
      // Applied, and changed nothing: the tip had it already.
      const after = await this.head(dir);
      const wasEmpty = (await this.treeOf(dir, sha)) === (await this.treeOf(dir, `${sha}^`));
      if (!wasEmpty && (await this.treeOf(dir, after)) === (await this.treeOf(dir, before))) {
        await this.run(dir, ['reset', '--hard', before]);
        already.push(sha);
        continue;
      }
      moved.set(sha, after);
    }
    return { ok: true, moved, already, stuck };
  }

  /** The workshop's own commits on top of `tip`, oldest first — by first parent, so a merge is one of them and what it brought in is not. */
  async ownCommits(dir, tip, head, since = null) {
    const listed = await this.run(dir, ['rev-list', '--reverse', '--first-parent', `${tip}..${head}`, ...(since ? [`^${since}`] : [])]);
    return listed.ok ? listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : null;
  }

  /**
   * Where `branch` left `ref` as `ref` has been over time (its reflog) — the
   * newest commit the branch had from the forge. After the author rewrote the
   * branch (rebase, amend, force-push) the commits under it are the author's
   * old ones, not the workshop's; above it is what the workshop added. Null
   * when git cannot say (no reflog, as in a workshop older than this).
   */
  async forkPoint(dir, ref, branch) {
    const res = await this.run(dir, ['merge-base', '--fork-point', ref, branch]);
    return res.ok ? res.stdout.trim() || null : null;
  }

  /**
   * Whether the branch was rewritten under the workshop: the commits it had
   * from the forge (up to the fork point) that the forge's tip no longer has.
   * Empty when the branch only moved forward.
   */
  async rewrittenUnder(dir, tipRef, branch) {
    const tip = await this.revParse(dir, tipRef);
    const fork = await this.forkPoint(dir, tipRef, branch);
    if (!tip || !fork || (await this.isAncestor(dir, fork, tip))) return { fork: null, gone: [] };
    const gone = (await this.ownCommits(dir, tip, fork)) ?? [];
    return gone.length ? { fork, gone } : { fork: null, gone: [] };
  }

  /**
   * Whether what commit `sha` changed is still in `ref`, under whatever ids:
   * the same patch (the author rebased it), or the lines it wrote all there
   * (the author squashed it into a commit of theirs). Asked before a fix a
   * force-push took off the branch is called lost — a rewrite that kept it is
   * not news. Lines of three characters or fewer (`}`, blank) prove nothing
   * and are not counted; a commit with nothing else to go on counts as kept.
   */
  async changeKept(dir, ref, sha) {
    const cherry = await this.run(dir, ['cherry', ref, sha, `${sha}^`]);
    if (cherry.ok && /^-\s/m.test(cherry.stdout)) return true;
    const diff = await this.run(dir, ['diff', '-U0', '--no-color', `${sha}^`, sha]);
    if (!diff.ok) return true;
    const files = new Map();
    let file = null;
    for (const line of diff.stdout.split('\n')) {
      if (line.startsWith('+++ ')) {
        file = line === '+++ /dev/null' ? null : line.replace(/^\+\+\+ b\//, '');
        if (file && !files.has(file)) files.set(file, []);
      } else if (file && line.startsWith('+') && !line.startsWith('+++') && line.slice(1).trim().length > 3) {
        files.get(file).push(line.slice(1).trim());
      }
    }
    for (const [name, added] of files) {
      if (!added.length) continue;
      const shown = await this.run(dir, ['show', `${ref}:${name}`]);
      if (!shown.ok) return false;
      const there = new Set(shown.stdout.split('\n').map((line) => line.trim()));
      if (added.some((line) => !there.has(line))) return false;
    }
    return true;
  }

  async parentsOf(dir, sha) {
    const res = await this.run(dir, ['rev-list', '--parents', '-n', '1', sha]);
    return res.ok ? res.stdout.trim().split(/\s+/).slice(1) : [];
  }

  async treeOf(dir, rev) {
    return this.revParse(dir, `${rev}^{tree}`);
  }

  async remoteUrl(dir) {
    const res = await this.run(dir, ['remote', 'get-url', 'origin']);
    return res.ok ? res.stdout.trim() : null;
  }

  /**
   * Every remote of a clone with its URL as written in its config — not as
   * `insteadOf` rewrites it, so the address says which forge it is on. In the
   * order the config has them.
   */
  async remotes(dir) {
    const res = await this.run(dir, ['config', '--get-regexp', '^remote\\..*\\.url$']);
    if (!res.ok) return [];
    const out = [];
    for (const line of res.stdout.split('\n')) {
      const match = /^remote\.(.+)\.url\s+(.*)$/.exec(line.trim());
      if (match && !out.some((one) => one.name === match[1])) out.push({ name: match[1], url: match[2].trim() });
    }
    // And as git will use it (`insteadOf` applied): an alias written in the config can expand to the forge's address.
    for (const one of out) {
      if (String(one.name).startsWith('-')) continue;
      const got = await this.run(dir, ['remote', 'get-url', one.name]);
      const expanded = got.ok ? got.stdout.trim() : '';
      if (expanded && expanded !== one.url) one.expanded = expanded;
    }
    return out;
  }

  /** Where a push to that remote really goes: its push URL, with the clone's own rewrites applied. */
  async pushUrl(dir, remote) {
    if (!remote || String(remote).startsWith('-')) return null;
    const res = await this.run(dir, ['remote', 'get-url', '--push', remote]);
    return res.ok ? res.stdout.trim() || null : null;
  }

  async isAncestor(dir, ancestor, descendant) {
    if (!ancestor || !descendant) return false;
    return (await this.run(dir, ['merge-base', '--is-ancestor', ancestor, descendant])).ok;
  }

  /**
   * Whether this branch would land on its target, and what stands in the way.
   *
   * `merge-tree --write-tree` performs the merge in the object database and
   * writes nothing to the working tree, so this can be asked of a clone that
   * somebody is using without disturbing them — no checkout, no index, no
   * stash. It answers with the tree when the merge is clean and a non-zero code
   * plus the conflicted paths when it is not.
   *
   * Asked of the fetched refs rather than of the provider, on purpose. GitHub
   * answers `mergeable: null` while it works the same thing out in the
   * background, and Bitbucket does not answer at all — while the clone has both
   * sides of the merge already, because a review has just fetched them.
   *
   * `null` for "could not tell", which is a different answer from "no
   * conflicts" and must never be shown as one: a git too old for
   * `--write-tree` (it arrived in 2.38) or a ref that is not there says nothing
   * rather than says clean.
   */
  async conflicts(dir, target, source) {
    if (!target || !source) return null;
    // `-z` and the messages kept: a name with a quote or a tab comes out as it is, and see below for why the messages.
    const res = await this.run(dir, ['merge-tree', '--write-tree', '--name-only', '-z', target, source]);
    if (res.ok) return [];

    /*
     * The exit code alone cannot be trusted here, and finding that out was the
     * point of testing it: a branch that does not exist exits 1 as well, with
     * `merge-tree: no-such-branch - not something we can merge` on stdout — so
     * reading the code and parsing what follows reports a missing ref as a
     * clean merge, which is the one answer this must never invent.
     *
     * What separates them is the first line. A merge that ran writes the tree
     * it produced, forty hex characters, and lists the conflicted paths under
     * it until a blank line. A merge that never ran writes a sentence.
     */
    const fields = res.stdout.split('\0');
    if (!/^[0-9a-f]{40,64}$/.test(fields[0]?.trim() ?? '')) return null;

    const paths = [];
    let at = 1;
    for (; at < fields.length && fields[at] !== ''; at++) paths.push(fields[at]);
    if (paths.length) return paths;
    /*
     * A conflict that leaves no file in conflict: a directory one branch split
     * in two while the other added to it ("directory rename split"). git exits
     * 1 and lists no file, and reading the empty list said "merges cleanly" of
     * a branch the forge refuses. The messages name the paths instead:
     * `<count> NUL <path>… NUL <type> NUL <message> NUL`, conflicts typed
     * `CONFLICT…`, the rest ("Auto-merging") only informative.
     */
    for (at += 1; at < fields.length;) {
      const count = Number(fields[at]);
      if (!Number.isInteger(count) || count < 0) break;
      const named = fields.slice(at + 1, at + 1 + count);
      const type = fields[at + 1 + count] ?? '';
      at += count + 3;
      if (/^CONFLICT/.test(type)) for (const one of named) if (one && !paths.includes(one)) paths.push(one);
    }
    // Still nothing to point at: git said it conflicts, so it is not shown as clean.
    return paths.length ? paths : null;
  }

  /**
   * The files a branch changes against its target, from where they forked
   * (`target...source`): what it would bring. Null when git could not tell.
   */
  async branchFiles(dir, target, source) {
    if (!target || !source) return null;
    const res = await this.run(dir, ['diff', '--name-only', '-z', '--no-renames', `${target}...${source}`]);
    return res.ok ? res.stdout.split('\0').filter(Boolean) : null;
  }

  /**
   * The files `second` would conflict on once `first` is merged into
   * `target`: `first` merged into `target` as a commit nobody points at (two
   * parents, so the merge base of the next merge is the real one), then
   * `second` onto that — the same question as `conflicts`, asked of the
   * target as it will be. Writes only unreferenced objects, which git's own
   * gc removes. `[]` clean, null when it could not tell — `first` not merging
   * cleanly into `target` included: then there is nothing to foresee yet.
   */
  async conflictsAfter(dir, target, first, second) {
    if (!target || !first || !second) return null;
    const merged = await this.run(dir, ['merge-tree', '--write-tree', target, first]);
    const tree = merged.ok ? merged.stdout.split('\n')[0].trim() : '';
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return null;
    // A fixed identity: the commit is never shown, kept, or pushed, and git refuses to write one without a name.
    const made = await this.run(dir, ['-c', 'user.name=Smart Terminal', '-c', 'user.email=noreply@smart-terminal.local', 'commit-tree', tree, '-p', target, '-p', first, '-m', 'foreseen merge']);
    const commit = made.ok ? made.stdout.trim() : '';
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return null;
    return this.conflicts(dir, commit, second);
  }

  /**
   * How many commits `target` has that `source` has not: how far the branch
   * is behind its target. Asked of two commits already in the clone (the
   * conflict sweep has just fetched them), so it costs no network. Null when
   * git could not tell, which is not "up to date".
   */
  async behindCount(dir, source, target) {
    if (!source || !target) return null;
    const res = await this.run(dir, ['rev-list', '--count', `${source}..${target}`]);
    const count = res.ok ? Number(res.stdout.trim()) : NaN;
    return Number.isInteger(count) && count >= 0 ? count : null;
  }

  /**
   * How the branch last took in its target: `{ how, sha, at }`.
   *
   * - `merged`: a merge commit on the branch's own line whose other parent is
   *   the target's — someone merged the target in (sha and when).
   * - `rebased`: no such merge, and the branch's commits were rewritten after
   *   they were written (committed later than authored): replayed on the target.
   * - `branched`: neither; the branch sits where it was cut from the target.
   *
   * Read from two commits already in the clone, so it costs no network. Null
   * when git could not tell.
   */
  async syncState(dir, source, target) {
    if (!source || !target) return null;
    const merges = await this.run(dir, ['rev-list', '--first-parent', '--merges', '--format=%H %P %ct', `${target}..${source}`]);
    if (!merges.ok) return null;
    for (const line of merges.stdout.split('\n')) {
      const parts = line.trim().split(/\s+/);
      // `rev-list --format` prints a "commit <sha>" line before each one.
      if (parts.length < 4 || parts[0] === 'commit') continue;
      const [sha, , ...rest] = parts;
      const at = Number(rest.pop()) * 1000;
      for (const other of rest) {
        if ((await this.run(dir, ['merge-base', '--is-ancestor', other, target])).ok) return { how: 'merged', sha, at: Number.isFinite(at) ? at : null };
      }
    }
    const dates = await this.run(dir, ['log', '--format=%at %ct', `${target}..${source}`]);
    if (!dates.ok) return null;
    let rebasedAt = 0;
    for (const line of dates.stdout.split('\n')) {
      const [authored, committed] = line.trim().split(/\s+/).map(Number);
      // A minute's slack: amending or committing a moment later is not a rebase.
      if (Number.isFinite(authored) && Number.isFinite(committed) && committed - authored > 60) rebasedAt = Math.max(rebasedAt, committed * 1000);
    }
    return rebasedAt ? { how: 'rebased', sha: null, at: rebasedAt } : { how: 'branched', sha: null, at: null };
  }

  async numstat(dir, range) {
    const res = await this.run(dir, ['diff', '--numstat', range]);
    return res.ok ? parseNumstat(res.stdout) : [];
  }

  /** What happened to each file in a range: A added, M modified, D deleted, R renamed (to its new path). */
  async nameStatus(dir, range) {
    const res = await this.run(dir, ['diff', '--name-status', '-M', range]);
    const out = {};
    if (!res.ok) return out;
    for (const line of res.stdout.split('\n')) {
      const parts = line.split('\t');
      if (parts.length < 2) continue;
      const letter = parts[0][0];
      out[parts[parts.length - 1]] = { status: letter, from: letter === 'R' || letter === 'C' ? parts[1] : null };
    }
    return out;
  }

  /** A file as it is at a ref, as lines. Null when the file is not there. */
  async fileAt(dir, ref, file) {
    const res = await this.run(dir, ['show', `${ref}:${file}`]);
    if (!res.ok) return null;
    const lines = res.stdout.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  async diffFile(dir, range, file) {
    return (await this.run(dir, ['diff', '--unified=5', range, '--', file])).stdout;
  }

  /**
   * Whether `sha` is the branch's own tip, which is what decides how a fix can
   * be taken back out: the tip can simply be dropped, anything under it has to
   * be reverted, because rewriting a commit somebody may already have pulled is
   * how a workshop starts lying about what is in it.
   */
  async isTip(dir, branch, sha) {
    const head = await this.branchHead(dir, branch);
    return Boolean(head && sha && head === sha);
  }

  /**
   * Take one commit back out of the workshop.
   *
   * The tip is dropped outright. An older one is reverted, which leaves both
   * commits in the branch and is the honest thing: the history that was there
   * stays there, and what handing back delivers is the sum of the two, which is
   * nothing. Refuses on a dirty tree rather than sweeping somebody's edits away.
   */
  async dropCommit(dir, branch, sha) {
    if (await this.isDirty(dir)) return { ok: false, how: null, output: 'The workshop has uncommitted changes; commit or discard them first.' };
    /*
     * Reset moves whatever HEAD is on, and the check above it asks about a named
     * branch. Nothing guarantees the workshop is on that branch: a pull request
     * retargeted to another source branch leaves the workshop checked out
     * somewhere else, and dropping an older fix then discarded the newest
     * commits of the branch it happened to be on — including fixes not handed
     * back. Asked about the branch, so acted on the branch.
     */
    const on = await this.currentBranch(dir);
    if (on !== branch) {
      return { ok: false, how: null, output: `The workshop is on "${on ?? '?'}", not "${branch}". Discard it and start again if you want to drop this fix.` };
    }
    if (await this.isTip(dir, branch, sha)) {
      const res = await this.run(dir, ['reset', '--hard', `${sha}^`]);
      return { ok: res.ok, how: 'reset', output: res.output };
    }
    return this.removeCommit(dir, branch, sha);
  }

  /**
   * One commit out of the middle of the workshop's branch, the ones above it
   * put back on top. It used to be reverted instead: a revert commit no fix
   * row knew of, sitting on top — so the newest fix was no longer the tip and
   * its check could not be run again, and the revert went to the pull request
   * with the next hand-back as an unexplained "Revert …" beside the commit it
   * undoes. Nothing above it has left the workshop (only a prefix is ever
   * handed back), so rewriting them is the workshop's own business.
   *
   * A commit above that builds on the one taken out does not apply without
   * it: everything is put back as it was and `conflict` names that commit.
   * Resolves `{ ok, how: 'rebase', moved: Map<old, new> }`.
   */
  async removeCommit(dir, branch, sha) {
    const head = await this.branchHead(dir, branch);
    const above = await this.run(dir, ['rev-list', '--reverse', '--first-parent', `${sha}..${head}`]);
    if (!head || !above.ok) return { ok: false, how: null, output: 'git could not list the commits above it.' };
    const commits = above.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    for (const one of commits) {
      if ((await this.parentsOf(dir, one)).length > 1) return { ok: false, how: null, conflict: one, output: `A merge (${one.slice(0, 7)}) sits above it in the workshop, and a merge cannot be put back on top by itself.` };
    }
    const reset = await this.run(dir, ['reset', '--hard', `${sha}^`]);
    if (!reset.ok) return { ok: false, how: null, output: reset.output };
    const moved = new Map();
    for (const one of commits) {
      const picked = await this.run(dir, ['cherry-pick', '--allow-empty', '--keep-redundant-commits', one]);
      if (!picked.ok) {
        await this.run(dir, ['cherry-pick', '--abort']);
        await this.run(dir, ['reset', '--hard', head]);
        return { ok: false, how: null, conflict: one, output: picked.output };
      }
      moved.set(one, await this.head(dir));
    }
    return { ok: true, how: 'rebase', moved, output: '' };
  }

  /**
   * Everything one commit changed, as files with their patches.
   *
   * Not to be confused with `commitDiff`, which is one file of a commit as raw
   * text: that one answers "show me this file", this one answers "show me this
   * commit", and they are different enough to be worth different names.
   */
  async commitFileDiffs(dir, sha) {
    return this.rangeDiff(dir, `${sha}^`, sha);
  }

  /**
   * The diff between two refs, with a patch per file.
   *
   * One call per file rather than one big patch, because that is the shape the
   * panel already renders — and a fix touching forty files would otherwise be
   * one string nobody can fold.
   */
  async rangeDiff(dir, from, to) {
    const range = `${from}..${to}`;
    const stats = await this.numstat(dir, range);
    const status = await this.nameStatus(dir, range);
    const files = [];
    for (const stat of stats) {
      files.push({
        path: stat.path,
        added: stat.added,
        deleted: stat.deleted,
        status: status[stat.path]?.status ?? 'M',
        from: status[stat.path]?.from ?? null,
        patch: await this.diffFile(dir, range, stat.path),
      });
    }
    return files;
  }

  /**
   * Who has committed here and with which email, newest first: name → email.
   * What the forge does not say — Bitbucket gives a display name — and the
   * history does.
   */
  async authorEmails(dir) {
    const res = await this.run(dir, ['log', '--all', '-n', '5000', '--format=%an%x09%ae']);
    const map = new Map();
    if (!res.ok) return map;
    for (const line of res.stdout.split('\n')) {
      const [name, email] = line.split('\t');
      if (!name || !email || !email.includes('@') || /noreply/i.test(email)) continue;
      const key = personKey(name);
      if (key && !map.has(key)) map.set(key, email.trim());
    }
    return map;
  }

  async logRange(dir, range) {
    const res = await this.run(dir, ['log', '--date=iso-strict', `--format=${LOG_FORMAT}`, range]);
    return res.ok ? parseLog(res.stdout) : [];
  }

  /** The commits a PR brings, as `remote` (the forge's remote of the clone) has its branches. */
  commits(dir, target, source, remote = 'origin') {
    return this.logRange(dir, `${remote}/${target}..${remote}/${source}`);
  }

  /** Commits in the clone that the forge's remote does not have yet: what the push button would send. */
  async localAhead(dir, branch, remote = 'origin') {
    if (!(await this.run(dir, ['rev-parse', '--verify', `refs/heads/${branch}`])).ok) return [];
    return this.logRange(dir, `${remote}/${branch}..${branch}`);
  }

  async commitFiles(dir, sha) {
    const res = await this.run(dir, ['show', '--numstat', '--format=', commitId(sha)]);
    return res.ok ? parseNumstat(res.stdout) : [];
  }

  async commitDiff(dir, sha, file) {
    return (await this.run(dir, ['show', '--unified=5', '--format=', commitId(sha), '--', file])).stdout;
  }

  async currentBranch(dir) {
    const res = await this.run(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const name = res.ok ? res.stdout.trim() : '';
    return name && name !== 'HEAD' ? name : null;
  }

  async head(dir) {
    const res = await this.run(dir, ['rev-parse', 'HEAD']);
    return res.ok ? res.stdout.trim() : null;
  }

  async branchHead(dir, branch) {
    const res = await this.run(dir, ['rev-parse', `refs/heads/${branch}`]);
    return res.ok ? res.stdout.trim() : null;
  }

  async revParse(dir, ref) {
    const res = await this.run(dir, ['rev-parse', '--verify', ref]);
    return res.ok ? res.stdout.trim() : null;
  }

  async hasRef(dir, ref) {
    return (await this.run(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok;
  }

  /**
   * Whether everything in `older` is already in `newer`.
   *
   * What "the branch moved on" really means. A workshop whose head is an
   * ancestor of the tip has nothing the tip does not, so putting it at the tip
   * loses nothing; a workshop that is not an ancestor is carrying work — a fix
   * handed back into the clone but not pushed to the forge is exactly that, and
   * it is invisible in the forge's tip by definition.
   */
  async isAncestor(dir, older, newer) {
    return (await this.run(dir, ['merge-base', '--is-ancestor', older, newer])).ok;
  }

  async isDirty(dir) {
    return Boolean((await this.run(dir, ['status', '--porcelain'])).stdout.trim());
  }

  /**
   * Uncommitted changes moved out of the way, not thrown away: a stash with the
   * untracked files in it, so the tree is clean for the next fix and what was
   * there can still be read (`git stash list`, `git stash show -p`) or brought
   * back (`git stash pop`). Resolves with whether anything was set aside.
   */
  async setAside(dir, message) {
    if (!(await this.isDirty(dir))) return false;
    const res = await this.run(dir, ['stash', 'push', '--include-untracked', '-m', String(message ?? 'set aside').slice(0, 200)]);
    if (!res.ok || (await this.isDirty(dir))) throw new Error(`git could not set the uncommitted changes aside: ${res.output.slice(0, 300)}`);
    return true;
  }

  /**
   * What is changed in the tree, one entry per path: `tracked` false for a file
   * git does not know yet. Every untracked file is listed (not only its folder),
   * so a stray report under a new folder is one path among the fix's own.
   */
  async changedFiles(dir) {
    const res = await this.run(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (!res.ok) return [];
    const parts = res.stdout.split('\0');
    const out = [];
    for (let i = 0; i < parts.length; i += 1) {
      const entry = parts[i];
      if (entry.length < 4) continue;
      const code = entry.slice(0, 2);
      out.push({ path: entry.slice(3), tracked: code !== '??', deleted: code.includes('D') });
      // A rename or copy is followed by the path it came from.
      if (/[RC]/.test(code)) i += 1;
    }
    return out;
  }

  /** Tracked files the repository's .gitignore says should not be: a build output committed once and rewritten by every build. */
  async trackedIgnored(dir) {
    const res = await this.run(dir, ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard']);
    return res.ok ? res.stdout.split('\0').filter(Boolean) : [];
  }

  /**
   * Only these paths set aside — stashed with their untracked ones, the rest of
   * the tree left as it is. Each path taken literally (a `[` or `*` in a file
   * name is not a pattern). Resolves with whether they are out of the tree.
   */
  async setAsidePaths(dir, paths, message) {
    const list = [...new Set((paths ?? []).map(String).filter(Boolean))];
    if (!list.length) return false;
    const res = await this.run(dir, ['stash', 'push', '--include-untracked', '-m', String(message ?? 'set aside').slice(0, 200), '--', ...list.map((one) => `:(literal)${one}`)]);
    if (!res.ok) throw new Error(`git could not set those files aside: ${res.output.slice(0, 300)}`);
    const left = new Set((await this.changedFiles(dir)).map((one) => one.path));
    return list.every((one) => !left.has(one));
  }

  /**
   * Every entry of the workshop's stash written out as a patch under `dest` —
   * before the workshop is deleted, so what was set aside there (a failed
   * attempt's edits, or the person's own typed in its terminal) does not go
   * with it. With the untracked files when this git can show them. Resolves
   * with the files written.
   */
  async exportStash(dir, dest) {
    const list = await this.run(dir, ['stash', 'list', '--format=%gd%x09%gs']);
    const entries = list.ok ? list.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
    const written = [];
    for (const [index, line] of entries.entries()) {
      const [ref, subject = ''] = line.split('\t');
      let shown = await this.run(dir, ['stash', 'show', '-p', '--include-untracked', ref]);
      if (!shown.ok) shown = await this.run(dir, ['stash', 'show', '-p', ref]);
      if (!shown.ok || !shown.stdout.trim()) continue;
      fs.mkdirSync(dest, { recursive: true });
      const file = path.join(dest, `set-aside-${index + 1}.patch`);
      fs.writeFileSync(file, `# ${subject}\n${shown.stdout}`);
      written.push(file);
    }
    return written;
  }

  /**
   * The tree back to its last commit, ignored files left alone. For what a
   * repository's own check wrote while it ran — reports, generated sources —
   * which belongs to no fix and would otherwise stop the next one.
   */
  async restoreClean(dir) {
    const reset = await this.run(dir, ['reset', '--hard', 'HEAD']);
    const clean = await this.run(dir, ['clean', '-fd']);
    return reset.ok && clean.ok && !(await this.isDirty(dir));
  }

  cloneLocal(origin, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    return this.run(path.dirname(dest), ['clone', '--local', origin, dest]);
  }

  /** Never `--force`: if the remote moved, git refuses, and that is the right answer. */
  pushBranch(dir, branch, remote = 'origin') {
    if (!remote || String(remote).startsWith('-')) throw new Error('The clone has no remote to push to.');
    return this.run(dir, ['push', remote, headRefspec(branch)]);
  }

  pushToLocal(workshop, dest, branch) {
    return this.run(workshop, ['push', dest, headRefspec(branch)]);
  }

  /**
   * The workshop's branch, or one commit of it, straight to the forge — to the
   * URL the person's clone pushes to, so with the same credentials. Never forced.
   */
  pushToRemote(workshop, url, branch, sha = null) {
    const name = String(branch ?? '');
    if (!name || name.startsWith('-') || name.includes(':')) throw new Error(`Not a branch that can be pushed: ${name.slice(0, 60)}`);
    if (sha && !/^[0-9a-f]{7,40}$/.test(String(sha))) throw new Error('Not a commit that can be pushed.');
    if (!url || String(url).startsWith('-')) throw new Error('The clone has no origin to push to.');
    return this.run(workshop, ['push', url, sha ? `${sha}:refs/heads/${name}` : headRefspec(name)]);
  }

  /** One commit of the workshop's branch, rather than its tip: what a partial hand-back delivers. */
  pushRefToLocal(workshop, dest, sha, branch) {
    const name = String(branch ?? '');
    if (!name || name.startsWith('-') || name.includes(':')) throw new Error(`Not a branch that can be pushed: ${name.slice(0, 60)}`);
    if (!/^[0-9a-f]{7,40}$/.test(String(sha ?? ''))) throw new Error('Not a commit that can be pushed.');
    return this.run(workshop, ['push', dest, `${sha}:refs/heads/${name}`]);
  }

  /**
   * A command the repository named, run in the workshop.
   *
   * Through a shell, because what people write is `npm test && npm run build`,
   * and through a login shell's PATH, because the tools are on it. It is the
   * project's own command and runs with the app's reach — the same reach the
   * fix already has — so it is taken from the repository's settings and never
   * from anything a model or a pull request said.
   *
   * In a process group of its own, and stopped as a group. `npm test` is a
   * shell running npm running node: killing only the shell (what execFile's
   * timeout did) left the test run going, holding the output pipe open, so a
   * "timeout" still waited for the whole run. `register` hands out a handle
   * whose `cancel()` stops it the same way — the activity's Cancel button.
   */
  async shell(dir, command, { timeout = 15 * 60 * 1000, register = null } = {}) {
    const env = { ...process.env, PATH: await this.resolvePath(), CI: '1', GIT_TERMINAL_PROMPT: '0' };
    return new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-lc', command], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const limit = 8 * 1024 * 1024;
      let stdout = '';
      let stderr = '';
      let stopped = null;
      let settled = false;
      const stop = (why) => {
        // Once it is over its group id may be anybody's: a late Cancel signals nothing.
        if (stopped || settled) return;
        stopped = why;
        try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
        // Whatever ignores SIGTERM is not left running in the workshop.
        setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref?.();
      };
      const timer = setTimeout(() => stop('timeout'), timeout);
      timer.unref?.();
      child.stdout.on('data', (chunk) => { if (stdout.length < limit) stdout += chunk; });
      child.stderr.on('data', (chunk) => { if (stderr.length < limit) stderr += chunk; });
      register?.({ cancel: () => stop('cancel') });
      const done = (code, error = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const output = `${stdout}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}${error ? `${stdout || stderr ? '\n' : ''}${error.message}` : ''}`.trim();
        resolve({ ok: !stopped && !error && code === 0, output, timedOut: stopped === 'timeout', cancelled: stopped === 'cancel', code: code ?? 1 });
      };
      child.on('error', (error) => done(1, error));
      child.on('close', (code) => done(code));
    });
  }

  /**
   * Everything in the tree, as one commit. A commit that fails throws with what
   * git said: returning nothing would read as "nothing changed", and the edits
   * left behind would be committed under the next finding.
   */
  async commitAll(dir, message) {
    const added = await this.run(dir, ['add', '-A']);
    if (!added.ok) throw new Error(`git add failed: ${added.output.slice(0, 400)}`);
    const res = await this.run(dir, ['commit', '-m', message]);
    if (!res.ok) throw new Error(`git commit failed: ${res.output.slice(0, 400)}`);
    return this.head(dir);
  }

  /**
   * The workshop for a PR's fixes, on the PR's branch, at the PR's tip.
   *
   * The tip is fetched from the person's clone as `pr-head/<branch>` rather than
   * trusted from the workshop's own origin, because that origin *is* the clone,
   * and the clone's local branch may be behind the remote. If the PR moved and
   * the workshop has nothing of its own, it follows; if it has fixes not handed
   * back yet, those are kept and the fix is written on top of them.
   */
  async prepareWorkshop({ origin, dir, branch, hasPendingReturn, log = () => {}, onRewritten = null, remote = 'origin' }) {
    // `remote` is the clone's remote for the PR's forge; the workshop's own `origin` is the clone.
    await this.fetchFrom(origin, remote, branch);
    if (!this.isRepo(dir)) {
      log('Cloning into the workshop…');
      const cloned = await this.cloneLocal(origin, dir);
      if (!cloned.ok) throw new Error(`Could not clone into the workshop: ${cloned.output.slice(0, 300)}`);
    }
    const tipRef = `refs/remotes/pr-head/${branch}`;
    const fetched = (await this.run(dir, ['fetch', 'origin', `+refs/remotes/${remote}/${branch}:${tipRef}`])).ok;
    let base = fetched && (await this.revParse(dir, tipRef)) ? tipRef : branch;
    if (base === branch && !(await this.revParse(dir, branch)) && !(await this.revParse(dir, `origin/${branch}`))) {
      /*
       * The clone knows the branch only as a remote-tracking ref, so ask for
       * that ref by name.
       *
       * This used to run `git branch` in the person's own clone to give the
       * workshop something to see — leaving branches in their repository that
       * they never made, while both this file's own header and the repository
       * form promise that a review never writes to their working copy. Fetching
       * the ref straight into the workshop needs nothing of theirs to change.
       */
      const pulled = await this.run(dir, ['fetch', 'origin', `+refs/heads/${branch}:${tipRef}`]);
      if (pulled.ok && (await this.revParse(dir, tipRef))) base = tipRef;
    }
    const exists = Boolean(await this.revParse(dir, `refs/heads/${branch}`));
    if (!exists) {
      const res = await this.run(dir, ['checkout', '-b', branch, base]);
      const now = await this.currentBranch(dir);
      if (now !== branch) throw new Error(`The workshop could not switch to "${branch}" (it is on "${now ?? '?'}"). git said: ${res.output.slice(0, 300)}`);
      return dir;
    }
    if ((await this.currentBranch(dir)) !== branch) await this.run(dir, ['checkout', branch]);
    if (!fetched) return dir;
    const here = await this.branchHead(dir, branch);
    const tip = await this.revParse(dir, tipRef);
    if (!tip || tip === here) return dir;
    if (await hasPendingReturn()) {
      log('The PR moved, but the workshop has fixes not handed back yet: fixing on top of those. Hand them back and discard the workshop to start from the new tip.');
    } else if (await this.isDirty(dir)) {
      log('The workshop has uncommitted changes; not moving it.');
    } else if (!(await this.isAncestor(dir, here, tip)) && (await this.rewrittenUnder(dir, tipRef, branch)).gone.length) {
      /*
       * Not ahead: the author rewrote the branch (rebase, amend, force-push)
       * and the workshop still stands on the old history. With nothing of its
       * own above what the forge had, it follows the new tip — left there, the
       * next fix was written against code the PR no longer has.
       */
      const { fork, gone } = await this.rewrittenUnder(dir, tipRef, branch);
      // Before the workshop leaves the old history: what of it was pushed and is gone is only knowable from here.
      if (onRewritten) await onRewritten({ gone, tipRef });
      const own = (await this.ownCommits(dir, tip, here, fork)) ?? [];
      if (own.length) {
        log(`The author rewrote "${branch}", and the workshop holds ${own.length} commit(s) of its own (fixes handed back) that the new "${branch}" has not got: leaving it where it is. Once they are on the new "${branch}" (rebased in your clone and pushed), discard the workshop to start from there.`);
      } else {
        log(`The author rewrote "${branch}" (force-push): putting the workshop at ${tip.slice(0, 7)}.`);
        await this.run(dir, ['checkout', '-B', branch, tipRef]);
      }
    } else if (!(await this.isAncestor(dir, here, tip))) {
      /*
       * The workshop is not behind the tip, it is carrying something the tip
       * has not got.
       *
       * Handing a fix back and pushing it are two buttons on purpose, so the
       * ordinary way to work is several fixes handed back and one push at the
       * end. In between, those commits are in the clone and not on the forge —
       * so the forge's tip differs from the workshop's head while the workshop
       * is *ahead*. Read as "the PR moved", this reset the workshop to before
       * the fixes, wrote the next fix against code that did not contain them,
       * and the hand-back after that was refused as a non-fast-forward with
       * nothing left to do but discard the workshop.
       */
      log('The workshop is ahead of the pull request: it holds fixes the forge has not got yet. Leaving it where it is.');
    } else {
      log(`The PR moved: putting the workshop at ${tip.slice(0, 7)}.`);
      await this.run(dir, ['checkout', '-B', branch, tipRef]);
    }
    return dir;
  }
}

/*
 * Which remote of a person's clone is the pull request's forge — the one
 * helper every reader and pusher asks: a review's diff, the conflict check and
 * sweep, the conflict copy, the fix workshop, migration renumbering, a branch
 * after a merge. A repository moved from Bitbucket to Forgejo keeps its
 * clones, and those keep the old remote, often as `origin`: read there, a
 * review reads the branches as they were on the day of the move, and a push
 * lands in an archive nobody reads.
 */

/**
 * The remote out of `remotes` (`{ name, url, expanded? }`: as written in the
 * config, and as `insteadOf` expands it) that is `repo` on its forge, with
 * `known`: whether its address proves it.
 *
 * 1. one whose address is this repository on its forge (`remoteIsRepo`),
 *    origin first when several are — known;
 * 2. one ending in owner/slug that does not name another forge (an SSH alias
 *    of the Forgejo host: its host is not the server's), origin first, else
 *    the only one — known;
 * 3. `origin`, or the one remote left, when it is not plainly on another
 *    forge — not known (a local path, an alias that names nothing).
 * Never a remote on another forge: null when nothing else is there.
 */
function pickRemote(remotes, repo) {
  const list = (remotes ?? []).filter((one) => one?.name && one?.url && !String(one.name).startsWith('-'));
  if (!repo) {
    const origin = list.find((one) => one.name === 'origin');
    return origin ? { ...origin, known: false } : null;
  }
  const originFirst = (a, b) => Number(b.name === 'origin') - Number(a.name === 'origin');
  const addresses = (one) => [one.url, one.expanded].filter(Boolean);
  const theirs = list.filter((one) => addresses(one).some((url) => remoteIsRepo(repo, url))).sort(originFirst);
  if (theirs.length) return { ...theirs[0], known: true };
  const others = { GITHUB: /bitbucket/i, BITBUCKET: /github/i, FORGEJO: /github|bitbucket/i }[repo.provider] ?? null;
  const elsewhere = (url) => Boolean(others) && others.test(parseHostRemote(url)?.host ?? '');
  const left = list.filter((one) => !addresses(one).some(elsewhere));
  if (repo.owner && repo.slug) {
    const tail = `${repo.owner}/${repo.slug}`.toLowerCase();
    const named = left.filter((one) => addresses(one).some((url) => String(url).toLowerCase().replace(/\.git\/?$/, '').replace(/\/+$/, '').replace(/^.*[:/]([^:/]+\/[^:/]+)$/, '$1') === tail)).sort(originFirst);
    if (named.length && (named[0].name === 'origin' || named.length === 1)) return { ...named[0], known: true };
  }
  const origin = left.find((one) => one.name === 'origin');
  if (origin) return { ...origin, known: false };
  return left.length === 1 ? { ...left[0], known: false } : null;
}

/**
 * The clone's forge remote, `{ name, url, known }` with the URL a push to it
 * really goes to — or an error that names what the clone has and how to add
 * the right one.
 */
async function forgeRemoteOf(git, repo) {
  const remotes = await git.remotes(repo.localPath);
  const picked = pickRemote(remotes, repo);
  if (!picked) {
    const has = remotes.length ? remotes.map((one) => `${one.name} → ${one.url}`).join(', ') : 'no remote at all: no origin';
    const where = repo.provider === 'FORGEJO' && repo.baseUrl ? `${String(repo.baseUrl).replace(/\/+$/, '')}/${repo.owner}/${repo.slug}.git` : `<the URL of ${repo.owner}/${repo.slug} on ${forgeName(repo.provider)}>`;
    throw new Error(`${repo.name}'s clone has no remote on ${forgeName(repo.provider)} for ${repo.owner}/${repo.slug} (it has ${has}), so nothing can be read from or pushed to the pull request. Add one: git -C ${repo.localPath} remote add ${String(repo.provider ?? 'forge').toLowerCase()} ${where}`);
  }
  return { name: picked.name, url: (await git.pushUrl(repo.localPath, picked.name)) ?? picked.expanded ?? picked.url, known: picked.known };
}

/**
 * pickRemote over a clone read through a bare `run(dir, args)`: `{ name, url,
 * known, remotes }` (url as git uses it), or null.
 */
async function liveRemote(run, dir, repo) {
  const listed = await run(dir, ['remote']);
  const names = String(listed?.stdout ?? '').split('\n').map((one) => one.trim()).filter(Boolean);
  const remotes = [];
  for (const name of names) {
    if (name.startsWith('-')) continue;
    const raw = String((await run(dir, ['config', '--get', `remote.${name}.url`]))?.stdout ?? '').trim();
    const got = await run(dir, ['remote', 'get-url', name]);
    const expanded = got?.ok ? String(got.stdout ?? '').trim() : '';
    if (raw || expanded) remotes.push({ name, url: raw || expanded, ...(expanded && expanded !== raw ? { expanded } : {}) });
  }
  const picked = pickRemote(remotes, repo);
  return picked ? { name: picked.name, url: picked.expanded ?? picked.url, known: picked.known, remotes } : null;
}

/**
 * The file a clone's remotes are written in, as size+mtime: a remote added,
 * renamed or re-pointed changes it. Null when it cannot be found (then nothing
 * is remembered and the remotes are read every time).
 */
function configStamp(localPath) {
  try {
    let gitDir = path.join(localPath, '.git');
    if (fs.statSync(gitDir).isFile()) {
      // A worktree: `.git` names its own folder, whose `commondir` holds the shared config.
      const named = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (!named) return null;
      gitDir = path.resolve(localPath, named[1].trim());
      const common = path.join(gitDir, 'commondir');
      if (fs.existsSync(common)) gitDir = path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim());
    }
    const config = fs.statSync(path.join(gitDir, 'config'));
    return `${config.size}:${config.mtimeMs}`;
  } catch {
    return null;
  }
}

/** repo id → { key, git, value }: the remote picked, and what it was picked from. */
const pickedRemotes = new Map();

const remoteKey = (repo, stamp) => JSON.stringify([repo.provider, repo.baseUrl ?? null, repo.owner, repo.slug, repo.localPath, stamp]);

/**
 * forgeRemoteOf, remembered per repository: every list refresh sweeps the
 * conflicts of every open pull request, and each review, diff and file view
 * reads refs, so the choice is asked often and changes seldom. Asked again
 * when what it rests on changes — the repository's forge, server, owner, slug
 * or clone (a move to Forgejo, an edit), or the clone's config (a remote
 * added, renamed or re-pointed) — and after forgetForgeRemote. A clone with no
 * remote to pick is not remembered: the person is told to add one, and the
 * next ask sees it at once.
 */
async function liveForgeRemote(git, repo) {
  const stamp = configStamp(repo.localPath);
  const key = remoteKey(repo, stamp);
  const known = repo.id != null ? pickedRemotes.get(repo.id) : null;
  if (stamp && known && known.key === key && known.git === git) return known.value;
  const value = await forgeRemoteOf(git, repo);
  if (stamp && repo.id != null) pickedRemotes.set(repo.id, { key, git, value });
  return value;
}

/**
 * What liveForgeRemote picked last for this repository, while it still holds —
 * without asking git, for text written synchronously (a brief). Null when
 * nothing is remembered or what it rests on changed.
 */
function knownForgeRemote(repo) {
  const known = repo?.id != null ? pickedRemotes.get(repo.id) : null;
  const stamp = known ? configStamp(repo.localPath) : null;
  return stamp && known.key === remoteKey(repo, stamp) ? known.value : null;
}

/**
 * Which remote of a clone being added is its live forge — the one "Read
 * remote" proposes. A repository moved from Bitbucket to Forgejo keeps
 * Bitbucket as `origin` in clone after clone, with the Forgejo one added
 * beside it: proposing origin set the repository up on the archive.
 *
 * `remotes`: `{ remote, url, provider?, owner?, slug?, newest }` (newest: when
 * its newest fetched commit was written, 0 unknown), origin first. `repos`:
 * the repositories already set up; one left behind by a move (`movedTo`) is an
 * archive, and a remote on it is never proposed. Then a Forgejo remote over an
 * origin on another forge when it is at least as fresh (the move goes that
 * way, never back); else origin; else the freshest recognised one. Pure.
 * Returns `{ pick, why, archives }` (`why` only when the pick is not origin).
 */
function liveRemoteOfClone(remotes, repos = []) {
  const list = remotes ?? [];
  const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  const archives = list.filter((one) => one.provider && (repos ?? []).some((repo) => repo.movedTo && repo.provider === one.provider && same(repo.owner, one.owner) && same(repo.slug, one.slug))).map((one) => one.remote);
  const live = list.filter((one) => one.provider && !archives.includes(one.remote));
  const origin = list.find((one) => one.remote === 'origin');
  const freshest = [...live].sort((a, b) => (b.newest || 0) - (a.newest || 0))[0] ?? null;
  const said = (pick, why) => ({ pick, why: pick && pick.remote !== 'origin' ? why : null, archives });
  if (origin && archives.includes('origin')) {
    return said(freshest, `origin is ${origin.owner}/${origin.slug} on ${forgeName(origin.provider)}, which this app already knows moved; ${freshest?.remote} is where it lives now.`);
  }
  const forgejo = live.filter((one) => one.provider === 'FORGEJO' && one.remote !== 'origin').sort((a, b) => (b.newest || 0) - (a.newest || 0))[0];
  if (forgejo && origin?.provider && origin.provider !== 'FORGEJO' && (forgejo.newest || 0) >= (origin.newest || 0)) {
    return said(forgejo, `origin is on ${forgeName(origin.provider)}, but ${forgejo.remote} is on a Forgejo and has commits at least as new: a repository moved to Forgejo keeps its old forge as origin.`);
  }
  if (origin?.provider) return said(origin, null);
  return said(freshest, origin ? `origin (${origin.url}) is not on GitHub, Bitbucket or a Forgejo.` : 'the clone has no origin.');
}

/*
 * A branch the app pushed so a pull request could be opened from it — a
 * revert after a merge, a fix in another repository. The push and the request
 * are two calls: the second can fail (or its answer be lost) after the first
 * went through. Whoever pushes keeps `{ branch, sha }` before asking, and these
 * two settle what is left: the request found open after all, or the branch
 * taken back off the forge only while it is exactly what was pushed.
 */

/**
 * The open pull request from `branch` into `base`, as `{ id, url }`, or null
 * (none, or the forge cannot say). With `strict`, "cannot say" throws instead:
 * a Discard deletes the branch when nothing is open from it, and deleting the
 * source branch of a pull request that is open after all (its answer lost, the
 * API refusing the token for a moment while git still pushes) closes it.
 */
async function openPrFrom(client, branch, base, { strict = false } = {}) {
  const unknown = (why) => {
    if (strict) throw new Error(`the forge could not say whether a pull request is open from it${why ? ` (${String(why).slice(0, 200)})` : ''}.`);
    return null;
  };
  // Forgejo can be asked for exactly that pair: no pull request at all from it is the answer; a closed one, or no answer, is the list's to settle.
  if (typeof client?.forBaseHead === 'function') {
    const one = await client.forBaseHead(base, branch).catch(() => undefined);
    if (one === null) return null;
    if (one?.state === 'OPEN') return { id: one.id, url: one.url ?? null };
  }
  if (typeof client?.forBranch !== 'function') return unknown();
  let listed;
  try {
    listed = await client.forBranch(branch, { fresh: true });
  } catch (error) {
    return unknown(error?.message ?? error);
  }
  const found = (listed ?? []).find((one) => one.state === 'OPEN' && (!base || one.targetBranch === base));
  return found ? { id: found.id, url: found.url ?? null } : null;
}

/**
 * Deletes `branch` on the repository's live forge if it is still `sha` — a
 * lease on that commit, so anything pushed onto it since stays. Never one of
 * `keep` (the target, the base). Null when it is gone (or was never there);
 * `{ branch, message }` when it stays, saying why.
 */
async function unpushBranch(git, repo, { branch, sha, keep = [] }) {
  const stays = (why) => ({ branch, message: `${branch} stays on the forge: ${why} Delete it there if nobody needs it.` });
  if (!branch || keep.filter(Boolean).includes(branch) || !/^[0-9a-f]{7,40}$/.test(String(sha ?? ''))) return stays('it is not one this pushed.');
  let remote;
  try {
    remote = await forgeRemoteOf(git, repo);
  } catch (error) {
    return stays(String(error?.message ?? error).slice(0, 200));
  }
  const there = await git.run(repo.localPath, ['ls-remote', '--heads', remote.name, `refs/heads/${branch}`]);
  if (!there.ok) return stays(`the forge could not be asked (${String(there.output ?? '').slice(0, 200)}).`);
  const tip = there.stdout.split(/\s+/)[0] || '';
  if (!tip) return null;
  if (tip !== sha) return stays(`it has commits this did not push (${tip.slice(0, 7)}).`);
  const gone = await git.run(repo.localPath, ['push', remote.url, `--force-with-lease=refs/heads/${branch}:${sha}`, `:refs/heads/${branch}`]);
  return gone.ok ? null : stays(`the forge refused to delete it (${String(gone.output ?? '').slice(-200)}).`);
}

/** Drops what liveForgeRemote remembers: one repository's, or every one's. */
function forgetForgeRemote(repoId = null) {
  if (repoId == null) pickedRemotes.clear();
  else pickedRemotes.delete(repoId);
}

/** A path as the disk has it (`/tmp` is `/private/tmp` on a Mac), or as written when it does not exist. */
function realPath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    // Not there (yet): its nearest existing parent resolved, the rest as written.
    const parent = path.dirname(path.resolve(p));
    return parent === path.resolve(p) ? path.resolve(p) : path.join(realPath(parent), path.basename(p));
  }
}

/** `inner` strictly below `outer`. */
function isBelow(inner, outer) {
  const rel = path.relative(outer, inner);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Why `dir` may not be deleted, or null when it may. Every directory the review
 * modules delete is a copy they made — a workshop, a scratch clone — and the
 * paths come from the database too (a fix's `workspace`, imported from AI Code
 * Reviewer as it was there). A wrong one there must not cost the person their
 * clone: only a path strictly inside one of `roots` (the workshop and scratch
 * folders of this app or the older one) is deleted, and never one that is a
 * repository's own checkout or holds one.
 */
function refuseToDelete(dir, { roots = [], repos = [] } = {}) {
  if (!dir || typeof dir !== 'string') return 'No folder was given to delete.';
  const at = realPath(dir);
  const inside = roots.filter(Boolean).some((root) => isBelow(at, realPath(root)));
  if (!inside) return `${dir} is not inside a workshop or scratch folder of the Code Reviewer, so it was not deleted.`;
  for (const repo of repos) {
    const local = repo?.localPath ? realPath(repo.localPath) : null;
    if (!local) continue;
    if (local === at) return `${dir} is the checkout of ${repo.name ?? 'a repository'}, so it was not deleted.`;
    if (isBelow(local, at)) return `${dir} holds the checkout of ${repo.name ?? 'a repository'}, so it was not deleted.`;
  }
  return null;
}

/**
 * Deletes a workshop or scratch copy — only one `refuseToDelete` lets through; otherwise throws saying why.
 * Gone from its place at once; its files are deleted in the background (see remove-later.js), since
 * deleting a whole clone here held the main process, and every window, for seconds.
 */
function removeScratch(dir, guard) {
  if (!dir || !fs.existsSync(dir)) return;
  const why = refuseToDelete(dir, guard);
  if (why) throw new Error(why);
  const at = realPath(dir);
  const root = (guard?.roots ?? []).filter(Boolean).find((one) => isBelow(at, realPath(one)));
  removeLater(dir, root);
}

module.exports = { refuseToDelete, removeScratch, personKey, ReviewGit, LOG_FORMAT, commitId, headRefspec, pickRemote, forgeRemoteOf, liveRemote, liveForgeRemote, knownForgeRemote, forgetForgeRemote, configStamp, liveRemoteOfClone, openPrFrom, unpushBranch };
