'use strict';

/*
 * A merge that stopped on conflicts in somebody's own working copy, fixed from
 * the Git panel.
 *
 *   analyze  — Claude reads the markers, the three sides and the history, and
 *              says what happened and what it proposes per file. Read only.
 *   resolve  — once the proposal has been read: Claude edits the files in
 *              conflict and nothing else; the tool refuses to stage anything
 *              while a marker is left, then stages what was resolved.
 *   review   — each resolved file beside both sides, who decided and what
 *              Claude said it did; one file can be sent back with a note
 *              (redoFile) and the others stay as they are. Read again when a
 *              resolved file is edited by hand since (fresh); files a redo
 *              created are listed apart, to remove or keep.
 *   conclude — the merge commit, with git's own message, when no file is left
 *              in conflict — hand edits to the merge's files included.
 *
 * The working copy is the person's, so nothing here commits on its own, pushes,
 * resets or aborts: what Claude may run is the fix's list minus all of that,
 * and the commit is a button. Jobs live in memory, one per repository root.
 * How the merge and the model's answers are read is shared with the pull
 * request's resolver (conflict-merge.js).
 */

const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');
const rules = require('./review-rules');
const prompts = require('./review-prompts');
const { describeEvent } = require('./review-engine');
// Read and judged exactly as the pull request's resolver does (review-conflicts.js): one module for both.
const shared = require('./conflict-merge');
const { logOf, outcomeOf, chosenSides, settleSides, parsePlan, unmergedOf, sideOf, markRenames, redoGroup, redoSide, reviewFiles, decisionsOf, sideFromCommit, syntaxBroken } = shared;

const RUN_TIMEOUT = 30 * 60 * 1000;
/**
 * The copy's list, and more: the working copy is the person's, so the tool
 * alone checks out and stages here — and nothing moves a branch of theirs
 * (`update-ref` is a reset by another name, `branch -f` too).
 */
const RESOLVE_DENIED = [...shared.RESOLVE_DENIED, 'Bash(git checkout*)', 'Bash(git switch*)', 'Bash(git restore*)', 'Bash(git add*)', 'Bash(git rm*)', 'Bash(git update-ref*)', 'Bash(git symbolic-ref*)', 'Bash(git branch -f*)', 'Bash(git branch -D*)', 'Bash(git branch -d*)', 'Bash(git branch -m*)', 'Bash(git branch -M*)', 'Bash(git tag*)'];

class LocalConflicts {
  /**
   * @param {object} options
   * @param {() => ({ run(options: object): Promise<object> } | null)} options.claude the runner, asked for when it is needed
   * @param {() => string} [options.language]
   */
  constructor({ claude, language = () => 'español' }) {
    this.claude = claude;
    this.language = language;
    /** One job per repository root: its step, its proposal, its progress. */
    this.jobs = new Map();
    this.handles = new Map();
  }

  job(root) {
    const job = this.jobs.get(root);
    if (!job) return null;
    // Read every second while a run goes: the per-file diffs (up to 400 KB) only once it is done.
    return job.busy ? { ...job, files: undefined, lines: job.lines.slice(-12) } : { ...job, lines: job.lines.slice(-12) };
  }

  set(root, patch) {
    const job = { ...(this.jobs.get(root) ?? { lines: [] }), ...patch };
    this.jobs.set(root, job);
    return job;
  }

  line(root, text) {
    const job = this.jobs.get(root);
    if (!job || !text) return;
    job.lines.push(String(text).slice(0, 300));
    if (job.lines.length > 60) job.lines.splice(0, job.lines.length - 60);
  }

  runner() {
    const claude = this.claude();
    if (!claude) throw new Error('Claude is not available: the Code Reviewer, which runs it, is not running.');
    return claude;
  }

  async state(root) {
    const status = await git.status(root);
    if (!status.ok) throw new Error(status.error || 'Could not read the repository.');
    if (!status.merge) throw new Error('No merge is in progress here.');
    return status;
  }

  /**
   * What git said when it stopped, asked again: the merge ran in somebody's
   * terminal, so its CONFLICT lines are gone. `merge-tree` redoes it in the
   * object database (nothing written to the working copy) and says them —
   * which is the only place a rename/rename's three names are tied together.
   * Nothing (a git before 2.38, an octopus) is no lines, not an error.
   */
  async saidOf(root) {
    const res = await git.run(root, ['merge-tree', '--write-tree', '--name-only', 'HEAD', 'MERGE_HEAD']);
    return String(res.stdout ?? '').split('\n').filter((line) => /^CONFLICT \(/.test(line)).map((line) => line.slice(0, 300));
  }

  /** The unmerged files with their stages and kind, a rename/rename's names marked as one file. */
  async stagesOf(root) {
    return markRenames(await unmergedOf(git.run, root), await this.saidOf(root));
  }

  /** What happened, and a proposal per file. Reads only. */
  async analyze(root) {
    if (this.jobs.get(root)?.busy) throw new Error('Already working on these conflicts.');
    const status = await this.state(root);
    const paths = status.merge.conflicted;
    if (!paths.length) throw new Error('No file is in conflict: the merge can be concluded.');
    this.jobs.set(root, { step: 'ANALYZING', busy: true, lines: [], paths });
    try {
      const base = (await git.run(root, ['merge-base', 'HEAD', 'MERGE_HEAD'])).stdout.trim();
      const incoming = status.merge.message.match(/^Merge (?:remote-tracking )?branch '([^']+)'/)?.[1] ?? status.merge.head.slice(0, 7);
      const stages = await this.stagesOf(root);
      const files = [];
      for (const file of paths) {
        const entry = status.files.find((one) => one.path === file);
        const rename = stages.get(file)?.kind === 'renamed' ? stages.get(file).rename : null;
        files.push({ path: file, kind: rename ? renamedWords(rename) : kindOf(entry?.unmerged ?? '', entry?.undecided), incomingLog: await logOf(git.run, root, `${base}..MERGE_HEAD`, file), branchLog: await logOf(git.run, root, `${base}..HEAD`, file) });
      }
      const result = await this.runner().run({
        kind: 'conflicts',
        cwd: root,
        prompt: prompts.localConflictAnalysisPrompt({
          branch: status.branch,
          incoming,
          message: status.merge.message,
          base,
          files,
          incomingLog: await logOf(git.run, root, `${base}..MERGE_HEAD`),
          branchLog: await logOf(git.run, root, `${base}..HEAD`),
          language: this.language(),
        }),
        model: rules.DEPTHS.HEAVY.model,
        allowedTools: rules.DEPTHS.HEAVY.tools,
        disallowedTools: rules.REVIEW_DENIED,
        schema: prompts.CONFLICT_PLAN_SCHEMA,
        timeout: RUN_TIMEOUT,
        register: (handle) => this.handles.set(root, handle),
        onEvent: (event) => this.line(root, describeEvent(event)),
      });
      if (result.cancelled) throw new Error('Cancelled.');
      if (!result.ok) throw new Error((result.stderr || 'The analysis finished without an answer.').slice(0, 500));
      const plan = parsePlan(result.structured ?? result.text, paths);
      return this.set(root, { step: 'PROPOSED', busy: false, plan, head: status.merge.head, branch: status.branch, incoming, error: null });
    } catch (error) {
      this.set(root, { step: 'FAILED', busy: false, error: String(error?.message ?? error).slice(0, 800) });
      throw error;
    } finally {
      this.handles.delete(root);
    }
  }

  /** Carry the read proposal out on the files in conflict, then stage them. Never commits. */
  async resolve(root, { note = '' } = {}) {
    const job = this.jobs.get(root);
    if (!job || job.step !== 'PROPOSED') throw new Error('There is no proposal to carry out. Fix the conflicts again.');
    if (job.busy) throw new Error('Already working on these conflicts.');
    const status = await this.state(root);
    if (status.merge.head !== job.head) throw new Error('This is a different merge from the one analyzed. Analyze again.');
    const paths = status.merge.conflicted;
    this.set(root, { step: 'RESOLVING', busy: true, error: null, lines: [] });
    // What was already changed before Claude starts, so what it changes besides the conflicts can be told from the person's own work.
    const before = fingerprints(root, status.files);
    try {
      /*
       * What has no markers to edit — a binary, a submodule, a file one side
       * deleted — and a side chosen in the proposal is settled by the tool,
       * exactly as that side has it. Claude could not do it (no checkout, no
       * add here), and a binary otherwise stayed whatever side git left.
       */
      const stages = await this.stagesOf(root);
      const approach = new Map((job.plan?.files ?? []).map((file) => [file.path, file.approach]));
      // Who settled each file and how, for the review before concluding: the tool by the proposal's side, or Claude.
      const how = new Map();
      // A file renamed differently on each side is one decision for all its names: per-name sides could keep it twice.
      const { settled } = await settleSides(git.run, root, paths, stages, (one) => sideOf(approach.get(one)), 'tool', how);
      const open = paths.filter((file) => !settled.includes(file));
      if (open.length) {
        const result = await this.runner().run({
          kind: 'conflicts',
          cwd: root,
          prompt: prompts.conflictResolvePrompt({
            pr: { id: '', title: '', sourceBranch: status.branch || 'HEAD' },
            target: job.incoming,
            files: open.map((one) => ({ path: one, kind: stages.get(one)?.kind ?? 'text' })),
            plan: job.plan,
            note,
            language: this.language(),
          }),
          model: rules.DEPTHS.HEAVY.model,
          allowedTools: rules.FIX_TOOLS,
          disallowedTools: RESOLVE_DENIED,
          schema: prompts.CONFLICT_RESOLVE_SCHEMA,
          timeout: RUN_TIMEOUT,
          register: (handle) => this.handles.set(root, handle),
          onEvent: (event) => this.line(root, describeEvent(event)),
        });
        if (result.cancelled) throw new Error('Cancelled. Files may be half edited: look at them before going on.');
        if (!result.ok) throw new Error((result.stderr || 'The resolution finished without an answer.').slice(0, 500));
        const outcome = outcomeOf(result);
        if (outcome.resolved === false) throw new Error(`Not resolved: ${String(outcome.reason || outcome.summary || 'no reason given').slice(0, 600)}`);
        job.summary = String(outcome.summary ?? '').slice(0, 1500);
        const chosen = chosenSides(outcome, paths);
        const sideless = open.filter((one) => ['binary', 'submodule', 'renamed'].includes(stages.get(one)?.kind));
        const picked = await settleSides(git.run, root, sideless, stages, (one) => chosen.get(one), 'model', how);
        settled.push(...picked.settled);
        const undecided = picked.undecided.map((file) => {
          const info = stages.get(file);
          return info.kind === 'renamed' ? `${info.rename.from} (renamed to ${info.rename.ours} on this branch and to ${info.rename.theirs} in ${job.incoming})` : file;
        });
        if (undecided.length) throw new Error(`${[...new Set(undecided)].join(', ')} cannot be merged line by line, and no side was chosen. Say in the note which side stays — this branch's or ${job.incoming}'s — and resolve again.`);
        const said = decisionsOf(outcome, paths);
        for (const file of open) how.set(file, { by: 'model', ...(how.get(file) ?? {}), did: said.get(file) ?? null });
      }
      // The model's word is not the check: every file that was in conflict is read for a marker, however large.
      const left = paths.filter((file) => !settled.includes(file) && git.hasConflictMarkers(path.join(root, file), { deep: true }));
      if (left.length) throw new Error(`Conflict markers are still in ${left.join(', ')}. Nothing was staged.`);
      // No markers is not "it parses": a JSON or JavaScript file both sides could parse and the resolution cannot is not staged.
      const broken = await syntaxBroken(git.run, root, paths.filter((file) => !settled.includes(file)), ['HEAD', 'MERGE_HEAD']);
      if (broken.length) throw new Error(`${broken.map((one) => `${one.path} (${one.error})`).join('; ')} — no longer parse${broken.length === 1 ? 's' : ''} after the resolution, though both sides did. Nothing was staged; the files are as Claude left them.`);
      /*
       * Staged: the files that were in conflict, and whatever else Claude had
       * to touch to make them work (an import, a type) — told apart from the
       * person's own changes by what each changed file looked like before it
       * started. Their work stays where they left it.
       */
      const after = await git.status(root);
      const touched = after.ok
        ? after.files.filter((file) => !file.untracked && !paths.includes(file.path) && fingerprint(root, file.path) !== before.get(file.path)).map((file) => file.path)
        : [];
      // What the tool settled is staged already; adding a submodule again would record whatever its checkout is at.
      const staged = await git.stage(root, [...paths.filter((file) => !settled.includes(file)), ...touched]);
      if (staged && staged.ok === false) throw new Error(`Could not stage the resolved files: ${String(staged.error ?? '').slice(0, 300)}`);
      const kinds = Object.fromEntries(paths.map((file) => [file, stages.get(file)?.kind ?? 'text']));
      // A rename/rename's names, kept for a redo: one name redone alone lost or doubled the file.
      const renames = Object.fromEntries(paths.filter((file) => stages.get(file)?.kind === 'renamed').map((file) => [file, stages.get(file).rename]));
      const files = await reviewFiles(git.run, root, { head: 'HEAD', target: 'MERGE_HEAD', sha: null, paths, kindOf: (file) => kinds[file], how });
      const stamps = Object.fromEntries(await stampsOf(root, paths));
      return this.set(root, { step: 'RESOLVED', busy: false, resolved: paths, touched, kinds, renames, files, stamps, created: [], summary: job.summary || job.plan?.summary || '' });
    } catch (error) {
      this.set(root, { step: 'PROPOSED', busy: false, error: String(error?.message ?? error).slice(0, 800) });
      throw error;
    } finally {
      this.handles.delete(root);
    }
  }

  /**
   * One resolved file back to Claude with what is wrong with it; the other
   * files stay as they are. Before, "not right" about one file meant aborting
   * the whole merge or fixing it by hand. The file is redone in place and
   * staged again (a side for what cannot be merged line by line, taken by the
   * tool); whatever else Claude changes is put back — the rest of the working
   * copy is the person's. Anything that goes wrong leaves the file, and its
   * staged version, exactly as they were.
   */
  async redoFile(root, { path: file, note = '' } = {}) {
    const job = this.jobs.get(root);
    if (!job || job.step !== 'RESOLVED') throw new Error('There is no resolution to change. Resolve first.');
    if (job.busy) throw new Error('Already working on these conflicts.');
    if (!(job.resolved ?? []).includes(file)) throw new Error(`${file} was not one of the files in conflict.`);
    note = String(note ?? '').trim();
    if (!note) throw new Error(`Say what is wrong with ${file}, so Claude knows what to do differently.`);
    const status = await this.state(root);
    if (status.merge.head !== job.head) throw new Error('This is a different merge from the one resolved. Analyze again.');
    const { kind, rename, group } = redoGroup(job, file);
    if (!group) throw new Error(`${file} is one name of a file renamed differently on each side, and its other names are not known here. Pick the side by hand.`);
    this.set(root, { busy: true, redoing: file, error: null, lines: [] });
    const saved = await snapshot(root, group);
    // The person's own changes, read before Claude starts so what it changes besides this file can be put back.
    const before = fingerprints(root, status.files);
    // Untracked files that were there already are the person's: only the ones that appear during the run are Claude's.
    const untrackedBefore = new Set(status.files.filter((one) => one.untracked).map((one) => one.path));
    const mine = keepContents(root, status.files.filter((one) => !one.untracked && !group.includes(one.path)));
    try {
      const base = (await git.run(root, ['merge-base', 'HEAD', 'MERGE_HEAD'])).stdout.trim();
      const entry = (job.files ?? []).find((one) => one.path === file) ?? {};
      const planned = (job.plan?.files ?? []).find((one) => one.path === file) ?? null;
      this.line(root, `Sending ${file} back to Claude: ${note.slice(0, 200)}`);
      const result = await this.runner().run({
        kind: 'conflicts',
        cwd: root,
        prompt: prompts.conflictRedoFilePrompt({ pr: { targetBranch: job.incoming, sourceBranch: job.branch || 'HEAD' }, file, kind, head: 'HEAD', target: 'MERGE_HEAD', base, planned, did: entry.did, note, language: this.language(), rename, local: true }),
        model: rules.DEPTHS.HEAVY.model,
        allowedTools: rules.FIX_TOOLS,
        disallowedTools: RESOLVE_DENIED,
        schema: prompts.CONFLICT_RESOLVE_SCHEMA,
        timeout: RUN_TIMEOUT,
        register: (handle) => this.handles.set(root, handle),
        onEvent: (event) => this.line(root, describeEvent(event)),
      });
      if (result.cancelled) throw new Error(`Cancelled; ${file} is as it was.`);
      if (!result.ok) throw new Error((result.stderr || 'Claude finished without an answer.').slice(0, 500));
      const outcome = outcomeOf(result);
      if (outcome.resolved === false) throw new Error(`${file} was left as it was: ${String(outcome.reason || outcome.summary || 'no reason given').slice(0, 600)}`);
      // Whatever Claude changed besides this file goes back as it was: the rest of the resolution was reviewed, the rest of the tree is the person's.
      const after = await git.status(root);
      const strays = [];
      const created = [];
      const putBack = [];
      for (const one of after.ok ? after.files : []) {
        if (group.includes(one.path) || one.untracked) {
          /*
           * New files Claude wrote are not removed on its say-so, nor kept
           * without a word: listed apart, for the person to remove with one
           * button or keep. Before, an untracked file of the person's own was
           * listed as "Claude changed it" (the snapshot left untracked out).
           */
          if (one.untracked && !group.includes(one.path) && !untrackedBefore.has(one.path)) created.push(one.path);
          continue;
        }
        if (fingerprint(root, one.path) === before.get(one.path)) continue;
        if (!before.has(one.path)) {
          // Clean before: the index has it as it was.
          await git.run(root, ['checkout', '--', one.path]);
          putBack.push(one.path);
        } else if (mine.has(one.path)) {
          writeBack(root, one.path, mine.get(one.path));
          putBack.push(one.path);
        } else strays.push(one.path);
      }
      if (putBack.length) this.line(root, `Put back ${putBack.length} other file(s) Claude changed: only ${file} was sent back.`);
      let side = null;
      if (kind !== 'text') {
        side = redoSide(outcome, group);
        if (!side) throw new Error(`${file} cannot be merged line by line and no side was chosen. Say in the note which side stays — this branch's or ${job.incoming}'s.`);
        for (const name of group) await sideFromCommit(git.run, root, name, side === 'OURS' ? 'HEAD' : 'MERGE_HEAD');
      } else {
        if (fs.existsSync(path.join(root, file)) && git.hasConflictMarkers(path.join(root, file), { deep: true })) throw new Error(`Conflict markers are in ${file} again. It is as it was.`);
        if (sameAsSaved(root, file, saved.get(file))) throw new Error(`Claude left ${file} as it was. Say more precisely what should be different.`);
        const staged = await git.stage(root, [file]);
        if (staged && staged.ok === false) throw new Error(`Could not stage ${file}: ${String(staged.error ?? '').slice(0, 300)}`);
      }
      const redid = { by: 'model', side, did: String(outcome.summary ?? '').slice(0, 600) || null, redone: note.slice(0, 600) };
      const how = new Map(group.filter((one) => (job.resolved ?? []).includes(one)).map((one) => [one, redid]));
      const files = await reviewFiles(git.run, root, { head: 'HEAD', target: 'MERGE_HEAD', sha: null, paths: job.resolved, kindOf: (one) => job.kinds?.[one], how, before: job.files ?? [] });
      // A hand edit of another resolved file, made before this redo, is still the person's: the review keeps saying so.
      for (const one of files) if (!group.includes(one.path) && (job.files ?? []).find((was) => was.path === one.path)?.edited) one.edited = true;
      this.line(root, `${file} redone and staged again.`);
      const stamps = Object.fromEntries(await stampsOf(root, job.resolved ?? []));
      const stillCreated = (job.created ?? []).filter((one) => fs.existsSync(path.join(root, one)) && !created.includes(one));
      return this.set(root, { busy: false, redoing: null, files, strays, created: [...stillCreated, ...created], stamps, error: null });
    } catch (error) {
      await restore(root, saved).catch(() => null);
      this.set(root, { busy: false, redoing: null, error: String(error?.message ?? error).slice(0, 800) });
      throw error;
    } finally {
      this.handles.delete(root);
    }
  }

  /**
   * The job, with the per-file review read again when a resolved file was
   * changed since — by hand, in an editor, staged or not.
   *
   * The review was worked out when the resolution (or a redo) finished, and
   * said so for ever: a file fixed by hand afterwards still showed Claude's
   * diff and "same as this branch", and Conclude then committed the staged
   * version without the edit. Each read compares a cheap stamp of each
   * resolved file (size and time on disk, the staged blob); only a change
   * pays for the diffs again, read from the disk, the file marked `edited`
   * (and `unstaged` / `markers` as they are).
   */
  async fresh(root) {
    const job = this.jobs.get(root);
    if (!job || job.busy || job.step !== 'RESOLVED' || !job.files?.length || !job.stamps) return this.job(root);
    const paths = job.resolved ?? [];
    const now = await stampsOf(root, paths);
    const changed = paths.filter((one) => now.get(one) !== job.stamps[one]);
    if (!changed.length) return this.job(root);
    const differ = await git.run(root, ['diff', '--name-only', '-z', '--', ...paths]);
    const unstaged = new Set(String(differ.stdout ?? '').split('\0').filter(Boolean));
    const files = await reviewFiles(git.run, root, { head: 'HEAD', target: 'MERGE_HEAD', paths, kindOf: (one) => job.kinds?.[one], how: new Map(), before: job.files, worktree: true });
    for (const one of files) {
      const was = job.files.find((file) => file.path === one.path) ?? {};
      one.edited = Boolean(was.edited) || changed.includes(one.path);
      one.unstaged = unstaged.has(one.path);
      const full = path.join(root, one.path);
      one.markers = one.unstaged && fs.existsSync(full) && git.hasConflictMarkers(full, { deep: true });
    }
    // A redo or a discard started while this read: its job wins.
    if (this.jobs.get(root) !== job) return this.job(root);
    this.set(root, { files, stamps: Object.fromEntries(now) });
    return this.job(root);
  }

  /**
   * The files Claude created during a redo, removed — the ones the person
   * picks of those listed, and only while they are still untracked: one added
   * since is somebody's decision to keep it.
   */
  async removeCreated(root, { paths = null } = {}) {
    const job = this.jobs.get(root);
    if (!job) throw new Error('There is nothing to tidy here.');
    if (job.busy) throw new Error('Still working on it. Wait for it, or cancel it first.');
    const listed = job.created ?? [];
    const wanted = Array.isArray(paths) ? listed.filter((one) => paths.includes(one)) : listed;
    const removed = [];
    for (const one of wanted) {
      const tracked = await git.run(root, ['ls-files', '--error-unmatch', '--', one]);
      if (tracked.ok) continue;
      const full = path.resolve(root, one);
      if (!full.startsWith(path.resolve(root) + path.sep)) continue;
      try {
        fs.rmSync(full, { force: true });
        removed.push(one);
      } catch {
        // Gone already, or not ours to remove: it stays listed below if it is still there.
      }
    }
    const left = listed.filter((one) => !wanted.includes(one) || (!removed.includes(one) && fs.existsSync(path.join(root, one))));
    this.set(root, { created: left });
    return this.job(root);
  }

  /** The files Claude created, kept: they stop being listed, and stay where they are. */
  keepCreated(root) {
    if (!this.jobs.get(root)) return null;
    this.set(root, { created: [] });
    return this.job(root);
  }

  cancel(root) {
    const handle = this.handles.get(root);
    if (!handle) return false;
    handle.cancel();
    return true;
  }

  discard(root) {
    if (this.jobs.get(root)?.busy) throw new Error('Still working on it. Cancel it first.');
    this.jobs.delete(root);
    return true;
  }

  /** The merge commit, with git's own message — only when no file is left in conflict. */
  async conclude(root) {
    // Not under a run that is still editing the files: the commit would take them half done.
    if (this.jobs.get(root)?.busy) throw new Error('Claude is still working on these conflicts. Wait for it, or cancel it first.');
    const status = await this.state(root);
    /*
     * A file of the merge edited by hand after it was staged is part of the
     * merge too: left out, the commit took the staged version and the edit
     * stayed behind as a change. Which files those are is asked of git, not of
     * the resolution here (in memory, gone after a restart, and blind to files
     * the person resolved and added themselves): staged against HEAD and
     * changed again on disk. git refuses to start a merge over local changes
     * to the files it touches, so none of those is anybody's unrelated work.
     */
    const list = async (args) => String((await git.run(root, ['diff', '--name-only', '-z', ...args])).stdout ?? '').split('\0').filter(Boolean);
    const staged = new Set(await list(['--cached', 'HEAD']));
    // Still unmerged (in conflict, or fixed and not added): said and staged below as they are.
    const unmerged = new Set((status.files ?? []).filter((one) => one.unmerged).map((one) => one.path));
    const edited = [...new Set(await list([]))].filter((one) => staged.has(one) && !unmerged.has(one));
    const marked = edited.filter((one) => fs.existsSync(path.join(root, one)) && git.hasConflictMarkers(path.join(root, one), { deep: true }));
    if (marked.length) throw new Error(`Conflict markers are in ${marked.join(', ')} again, edited since ${marked.length === 1 ? 'it was' : 'they were'} resolved. Fix ${marked.length === 1 ? 'it' : 'them'} first.`);
    if (status.merge.conflicted.length) throw new Error(`${status.merge.conflicted.length} file(s) still have conflicts: ${status.merge.conflicted.join(', ')}.`);
    // Only what belongs to the merge: those, and files fixed by hand and not added yet. Anything else changed stays out of the commit.
    const toStage = [...status.merge.settled, ...edited];
    if (toStage.length) {
      const added = await git.stage(root, toStage);
      if (added && added.ok === false) throw new Error(String(added.error ?? 'Could not stage the merge.'));
    }
    const done = await git.run(root, ['commit', '--no-edit']);
    if (!done.ok) throw new Error(done.error || done.stderr || 'git commit failed.');
    this.jobs.delete(root);
    return { ok: true };
  }
}

/** A conflict's kind in words, from git's two letters (us, them) — or what has no markers although both sides kept it. */
function kindOf(code, undecided = null) {
  if (undecided === 'submodule') return 'submódulo: cada lado apunta a otro commit, sólo queda uno (OURS o THEIRS)';
  if (undecided === 'binary') return 'binario: git no pudo combinarlo y dejó el lado de la rama; sólo queda uno (OURS o THEIRS)';
  return (
    { DU: 'esta rama lo borró, lo mergeado lo cambió', UD: 'esta rama lo cambió, lo mergeado lo borró', AU: 'lo agregó sólo esta rama', UA: 'lo agregó sólo lo mergeado', DD: 'los dos lo borraron', AA: 'los dos lo agregaron' }[code] ?? ''
  );
}

/** A rename/rename group in the analysis's words: one file, three names, one approach for all. */
function renamedWords(rename) {
  return `renombrado distinto en cada lado: ${rename.from} pasó a ${rename.ours} en esta rama y a ${rename.theirs} en lo mergeado. Es UN archivo con tres nombres: va el mismo approach en los tres (OURS deja ${rename.ours}, THEIRS deja ${rename.theirs})`;
}

/** What one file holds now, cheaply: its size and modification time, or 'gone'. */
function fingerprint(root, file) {
  try {
    const stat = fs.statSync(path.join(root, file));
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'gone';
  }
}

/**
 * A file's contents and its staged entry, to put both back if a redo goes
 * wrong: the resolution was staged, and a failed redo must leave it staged
 * exactly as before — contents, deletion, or submodule commit.
 */
async function snapshot(root, files) {
  const out = new Map();
  for (const file of files) {
    let bytes = null;
    try {
      const full = path.join(root, file);
      if (fs.lstatSync(full).isFile()) bytes = fs.readFileSync(full);
    } catch {
      // Not on disk: a side that removes it.
    }
    const listed = await git.run(root, ['ls-files', '-s', '-z', '--', file]);
    const entries = String(listed.stdout ?? '').split('\0').filter(Boolean).map((line) => line.match(/^(\d+) ([0-9a-f]+) (\d)\t(.*)$/)).filter(Boolean)
      .filter((m) => m[4] === file).map((m) => ({ mode: m[1], sha: m[2], stage: m[3] }));
    out.set(file, { bytes, entries });
  }
  return out;
}

async function restore(root, saved) {
  for (const [file, { bytes, entries }] of saved) {
    const full = path.join(root, file);
    if (bytes) writeBack(root, file, bytes);
    else {
      try {
        if (fs.lstatSync(full).isFile()) fs.rmSync(full, { force: true });
      } catch {
        // Already gone.
      }
    }
    const zero = entries.find((one) => one.stage === '0');
    if (zero) await git.run(root, ['update-index', '--add', '--cacheinfo', `${zero.mode},${zero.sha},${file}`]);
    else await git.run(root, ['update-index', '--force-remove', '--', file]);
  }
}

function writeBack(root, file, bytes) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
}

function sameAsSaved(root, file, saved) {
  try {
    const now = fs.readFileSync(path.join(root, file));
    return Boolean(saved?.bytes) && now.equals(saved.bytes);
  } catch {
    return !saved?.bytes;
  }
}

/** The person's changed files' contents, up to a few megabytes, so a redo can put back what Claude should not have touched. */
const KEEP_BUDGET = 8 * 1024 * 1024;
function keepContents(root, files) {
  const out = new Map();
  let budget = KEEP_BUDGET;
  for (const file of files) {
    try {
      const full = path.join(root, file.path);
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.size > budget) continue;
      out.set(file.path, fs.readFileSync(full));
      budget -= stat.size;
    } catch {
      // Deleted in the working copy: nothing to keep.
    }
  }
  return out;
}

/**
 * A cheap stamp per file: size and time on disk, and the staged entry. A
 * change in either is an edit since the review was worked out. One git call.
 */
async function stampsOf(root, paths) {
  const out = new Map(paths.map((one) => [one, `${fingerprint(root, one)}|`]));
  if (!paths.length) return out;
  const listed = await git.run(root, ['ls-files', '-s', '-z', '--', ...paths]);
  for (const line of String(listed.stdout ?? '').split('\0').filter(Boolean)) {
    const m = line.match(/^(\d+) ([0-9a-f]+) (\d)\t(.*)$/);
    if (m && out.has(m[4])) out.set(m[4], `${out.get(m[4])}${m[3]}:${m[2]} `);
  }
  return out;
}

function fingerprints(root, files) {
  return new Map(files.filter((file) => !file.untracked).map((file) => [file.path, fingerprint(root, file.path)]));
}

module.exports = { LocalConflicts, RESOLVE_DENIED };
