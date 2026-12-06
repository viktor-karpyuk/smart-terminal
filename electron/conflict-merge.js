'use strict';

/*
 * What both conflict resolvers share: the pull request's, worked out in a
 * separate copy (review-conflicts.js), and the one in somebody's own checkout
 * from the Git panel (git-conflicts.js).
 *
 * The same merge is read the same way in both — the unmerged files and their
 * kinds, a rename/rename as one file under three names, a side taken exactly
 * as that side has it — and the model's answers are read the same way: the
 * plan (parsePlan), the sides it chose, what it says it did per file. What a
 * resolution left is judged the same way too: no marker, still parses
 * (syntaxBroken), and each file beside both sides (reviewFiles).
 *
 * Everything takes `run(dir, args)` — git, in that directory — so neither
 * resolver's own git wrapper leaks in here.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const rules = require('./review-rules');
const { hasConflictMarkers } = require('./git');

/** Never let a resolution undo itself or leave the merge: the tool merges, commits and pushes. */
const RESOLVE_DENIED = [...rules.FIX_DENIED, 'Bash(git merge*)', 'Bash(git rebase*)', 'Bash(git stash*)', 'Bash(git pull*)', 'Bash(git fetch*)'];

/** What the per-file review of a resolution keeps of each diff, and of all of them together (it is stored with the job). */
const REVIEW_DIFF_EACH = 40000;
const REVIEW_DIFF_BUDGET = 400000;

/** One line per commit, for the analysis: `range`, of one file when `file` is given. [] when git cannot say. */
async function logOf(run, dir, range, file = null) {
  const args = ['log', '--format=%h %an: %s', '-n', '40', range];
  if (file) args.push('--', file);
  const res = await run(dir, args);
  return res.ok ? String(res.stdout ?? '').split('\n').filter(Boolean) : [];
}

/** A resolve or redo run's structured answer, or {} when it gave none. */
function outcomeOf(result) {
  return result?.structured && typeof result.structured === 'object' ? result.structured : {};
}

/**
 * The sides a resolve run chose for what cannot be merged line by line
 * (`sides`), by path. A path written `./logo.png` or absolute in the copy is
 * the conflicted one (`paths`), as in the plan: before, it left that file
 * "no side chosen" after a run that had chosen one.
 */
function chosenSides(outcome, paths = []) {
  return new Map((Array.isArray(outcome?.sides) ? outcome.sides : []).filter((one) => one && sideOf(one.side)).map((one) => [conflictedPath(one.path, paths) ?? String(one.path), sideOf(one.side)]));
}

/**
 * Each of `files` with nothing to merge line by line, settled on the side
 * `sideFor(path)` names — a rename/rename's names on the one side they agree
 * on. Recorded in `how` as decided `by` ('tool' from the proposal, 'model'
 * from the run). Text files are skipped; a file with no side is `undecided`.
 */
async function settleSides(run, dir, files, kinds, sideFor, by, how) {
  const settled = [];
  const undecided = [];
  for (const file of files) {
    const info = kinds.get(file);
    if (!info || info.kind === 'text') continue;
    const side = info.kind === 'renamed' ? renameSide(info.rename, sideFor) : sideFor(file);
    if (!side) {
      undecided.push(file);
      continue;
    }
    await takeSide(run, dir, file, info, side);
    settled.push(file);
    how.set(file, { by, side });
  }
  return { settled, undecided };
}

/**
 * Each conflicted file as a resolution left it, beside both sides: its diff
 * against `head` (ours) and `target` (theirs), +/- counts, whether it is one
 * side as it was, and who decided. `sha` is the merge commit; null reads the
 * index — a resolution staged in somebody's own checkout, not committed yet;
 * `worktree` reads the files on disk, which is where a hand edit made after
 * the resolution is before anything stages it.
 */
async function reviewFiles(run, dir, { head, target, sha = null, paths, kindOf, how, before = [], worktree = false }) {
  const earlier = new Map(before.map((one) => [one.path, one]));
  let budget = REVIEW_DIFF_BUDGET;
  const out = [];
  const to = worktree ? WORKTREE : sha;
  for (const file of paths) {
    const vsOurs = await fileDiff(run, dir, head, to, file);
    const vsTheirs = await fileDiff(run, dir, target, to, file);
    const keep = (diff) => {
      if (diff.text == null) return { text: null, truncated: false };
      const room = Math.max(0, Math.min(REVIEW_DIFF_EACH, budget));
      budget -= Math.min(diff.text.length, room);
      return { text: diff.text.slice(0, room), truncated: diff.text.length > room };
    };
    const ours = keep(vsOurs);
    const theirs = keep(vsTheirs);
    const was = earlier.get(file) ?? {};
    out.push({
      path: file,
      kind: kindOf(file) ?? 'text',
      by: how.get(file)?.by ?? was.by ?? 'model',
      side: how.get(file)?.side ?? (how.has(file) ? null : was.side ?? null),
      did: how.get(file)?.did ?? (how.has(file) ? null : was.did ?? null),
      redone: how.get(file)?.redone ?? (how.has(file) ? null : was.redone ?? null),
      // Same as one side, as git sees it: an empty diff. Unknown (null) when git could not say.
      sameAs: vsOurs.empty ? 'ours' : vsTheirs.empty ? 'theirs' : null,
      vsOurs: ours.text,
      vsTheirs: theirs.text,
      truncated: ours.truncated || theirs.truncated,
      lines: { ours: vsOurs.lines, theirs: vsTheirs.lines },
    });
  }
  return out;
}

/** `fileDiff`'s `to` for the files on disk rather than a commit or the index. */
const WORKTREE = Symbol('worktree');

/** One file's diff from a commit to another (or to the index, `to` null; to the disk, WORKTREE), renames not followed, with its +/- counts. */
async function fileDiff(run, dir, from, to, file) {
  const res = await run(dir, ['diff', '--no-color', '--no-ext-diff', ...(to === WORKTREE ? [from] : to ? [from, to] : ['--cached', from]), '--', file]);
  if (!res.ok) return { text: null, empty: false, lines: null };
  const text = String(res.stdout ?? '');
  let added = 0;
  let removed = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { text, empty: !text.trim(), lines: { added, removed } };
}

/**
 * The files git left unmerged, from the index: each one's stages (1 the base,
 * 2 ours, 3 theirs) and what kind of conflict it is. Only a text conflict has
 * markers to edit; the rest are a choice of side, and `git add -A` either
 * commits whatever side git happened to leave (a binary: ours, silently) or
 * refuses outright (a submodule: "does not have a commit checked out").
 *
 * @param {(dir: string, args: string[]) => Promise<{ ok: boolean, stdout: string }>} run
 * @returns {Promise<Map<string, { stages: object, kind: 'text'|'binary'|'submodule'|'deleted' }>>}
 */
async function unmergedOf(run, dir) {
  const listed = await run(dir, ['ls-files', '-u', '-z']);
  const out = new Map();
  for (const record of String(listed.stdout ?? '').split('\0')) {
    const match = record.match(/^(\d+) ([0-9a-f]+) ([123])\t(.+)$/s);
    if (!match) continue;
    const [, mode, sha, stage, file] = match;
    const info = out.get(file) ?? { stages: {}, kind: 'text' };
    info.stages[stage] = { mode, sha };
    out.set(file, info);
  }
  for (const [file, info] of out) {
    const modes = Object.values(info.stages).map((one) => one.mode);
    if (modes.includes('160000')) info.kind = 'submodule';
    else if (!info.stages[2] || !info.stages[3]) info.kind = 'deleted';
    // Both sides have it and git wrote no markers: it could not merge the contents (a binary, or `merge=binary`).
    else if (!hasConflictMarkers(path.join(dir, file), { deep: true })) info.kind = 'binary';
  }
  return out;
}

/**
 * Settle one unmerged file on one side, exactly as that side has it: its
 * contents, its submodule commit, or its absence. Staged, so the index no
 * longer calls it unmerged.
 */
async function takeSide(run, dir, file, info, side) {
  const entry = info.stages[side === 'OURS' ? 2 : 3];
  let done;
  if (!entry) {
    done = await run(dir, ['rm', '-q', '--cached', '--ignore-unmatch', '--', file]);
    // The file itself, not a directory: a submodule's checkout in somebody's working copy is theirs to remove.
    try {
      if (fs.lstatSync(path.join(dir, file)).isFile()) fs.rmSync(path.join(dir, file), { force: true });
    } catch {
      // Already gone.
    }
  } else if (entry.mode === '160000') {
    done = await run(dir, ['update-index', '--cacheinfo', `160000,${entry.sha},${file}`]);
  } else {
    done = await run(dir, ['checkout', side === 'OURS' ? '--ours' : '--theirs', '--', file]);
    if (done.ok) done = await run(dir, ['add', '--', file]);
  }
  if (!done.ok) throw new Error(`Could not keep ${side === 'OURS' ? 'the branch' : 'the incoming'} side of ${file}: ${String(done.output ?? done.error ?? done.stderr ?? '').slice(0, 300)}`);
}

/**
 * Who the copy commits as: the person's own git identity when they have one,
 * and the reviewer's otherwise. A machine with no user.email set made every
 * resolution end in "Please tell me who you are" after the whole run.
 */
async function identityArgs(run, dir) {
  const email = await run(dir, ['config', 'user.email']);
  const name = await run(dir, ['config', 'user.name']);
  const out = [];
  if (!email.ok || !String(email.stdout ?? '').trim()) out.push('-c', 'user.email=code-reviewer@localhost');
  if (!name.ok || !String(name.stdout ?? '').trim()) out.push('-c', 'user.name=Code Reviewer');
  return out;
}

/** What a resolution answered per file (`decisions`), by path — the conflicted one (`paths`) when it was written another way. */
function decisionsOf(outcome, paths = []) {
  const out = new Map();
  for (const one of Array.isArray(outcome?.decisions) ? outcome.decisions : []) {
    if (one && typeof one.path === 'string' && String(one.did ?? '').trim()) out.set(conflictedPath(one.path, paths) ?? one.path, String(one.did).trim().slice(0, 600));
  }
  return out;
}

/**
 * A file as one commit has it — its contents, its submodule commit, or its
 * absence — written and staged. What takeSide does during a merge, for a
 * merge already committed (the index no longer has the stages).
 */
async function sideFromCommit(run, dir, file, commit) {
  const listed = await run(dir, ['ls-tree', '-z', commit, '--', file]);
  const match = String(listed.stdout ?? '').match(/^(\d+) \w+ ([0-9a-f]+)\t/);
  let done;
  if (!match) {
    done = await run(dir, ['rm', '-q', '--cached', '--ignore-unmatch', '--', file]);
    try {
      if (fs.lstatSync(path.join(dir, file)).isFile()) fs.rmSync(path.join(dir, file), { force: true });
    } catch {
      // Already gone.
    }
  } else if (match[1] === '160000') {
    done = await run(dir, ['update-index', '--add', '--cacheinfo', `160000,${match[2]},${file}`]);
  } else {
    done = await run(dir, ['checkout', commit, '--', file]);
  }
  if (!done.ok) throw new Error(`Could not take ${file} from ${String(commit).slice(0, 7)}: ${String(done.output ?? '').slice(0, 300)}`);
}

/** Paths that differ from HEAD, in the index or on disk, untracked ones included. */
async function changedSince(run, dir) {
  const res = await run(dir, ['status', '--porcelain', '-z', '--untracked-files=all']);
  const out = [];
  const records = String(res.stdout ?? '').split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length < 4) continue;
    out.push(record.slice(3));
    // A rename's record is followed by its old name.
    if (record[0] === 'R' || record[0] === 'C') out.push(records[++i]);
  }
  return [...new Set(out.filter(Boolean))];
}

/** The side a choice names, or null: an approach from the plan, or the model's `sides`. */
function sideOf(value) {
  const side = String(value ?? '').toUpperCase();
  return side === 'OURS' || side === 'THEIRS' ? side : null;
}

/**
 * Renames git stopped on, from what it said while merging (HEAD is the branch,
 * the other name what is merged in):
 *   CONFLICT (rename/rename): A renamed to B in HEAD and to C in <other>.
 *   CONFLICT (rename/delete): A renamed to C in <x>, but deleted in <y>.
 * A rename/rename is one file under three unmerged names (A at the base only,
 * B ours only, C theirs only), which read as three files "deleted on one
 * side": keeping B for one and C for another kept the file twice.
 *
 * @returns {{ from: string, ours: string|null, theirs: string|null, deleted?: 'OURS'|'THEIRS' }[]}
 */
function renamesOf(said = []) {
  const out = [];
  for (const line of said) {
    let match = String(line).match(/^CONFLICT \(rename\/rename\): (.+) renamed to (.+) in HEAD and to (.+) in .+\.$/);
    if (match) {
      out.push({ from: match[1], ours: match[2], theirs: match[3] });
      continue;
    }
    match = String(line).match(/^CONFLICT \(rename\/delete\): (.+) renamed to (.+) in (.+), but deleted in .+\.$/);
    if (match) {
      const oursRenamed = match[3] === 'HEAD';
      out.push({ from: match[1], ours: oursRenamed ? match[2] : null, theirs: oursRenamed ? null : match[2], deleted: oursRenamed ? 'THEIRS' : 'OURS' });
    }
  }
  return out;
}

/**
 * Marks each rename/rename's names as one `renamed` file in the unmerged map
 * (`info.rename` = the group), and a rename/delete's name with where it came
 * from. Only names that are unmerged are touched.
 */
function markRenames(kinds, said) {
  for (const rename of renamesOf(said)) {
    const names = [rename.from, rename.ours, rename.theirs].filter(Boolean);
    if (!rename.deleted) {
      for (const name of names) {
        const info = kinds.get(name);
        if (info) Object.assign(info, { kind: 'renamed', rename });
      }
    } else {
      const info = kinds.get(rename.ours ?? rename.theirs);
      if (info) info.rename = rename;
    }
  }
  return kinds;
}

/**
 * The one side a rename/rename's names agree on, from per-path choices:
 * null when none was chosen, or when they disagree (that would keep the
 * file under both names, or under neither).
 */
function renameSide(rename, sideFor) {
  const sides = new Set([rename.from, rename.ours, rename.theirs].filter(Boolean).map(sideFor).filter(Boolean));
  return sides.size === 1 ? [...sides][0] : null;
}

/**
 * What a redo of one file works on: its kind, and the names it is redone
 * under — a file renamed differently on each side is one file under three
 * names, redone together or it ends up twice or gone. `group` is null for
 * such a file whose other names were not recorded (the caller says why).
 */
function redoGroup(job, file) {
  const kind = job?.kinds?.[file] ?? 'text';
  const rename = kind === 'renamed' ? job.renames?.[file] ?? null : null;
  const group = rename ? [...new Set([rename.from, rename.ours, rename.theirs].filter(Boolean))] : kind === 'renamed' ? null : [file];
  return { kind, rename, group };
}

/** The side a redo's answer chose for a file that has no lines to merge (any name of its group), or null. */
function redoSide(outcome, group) {
  return sideOf((Array.isArray(outcome?.sides) ? outcome.sides : []).find((one) => one && conflictedPath(one.path, group))?.side);
}

/** A file's content as a short hash, or null when it is not there: whether a run changed it. */
function fileStamp(full) {
  try {
    return createHash('sha1').update(fs.readFileSync(full)).digest('hex');
  } catch {
    return null;
  }
}

/** Files a resolution can be checked to parse without running anything: JSON, and plain JavaScript. */
const SYNTAX_CHECKED = /\.(json|js|cjs|mjs)$/i;
const SYNTAX_MAX_BYTES = 2 * 1024 * 1024;

/** Why this text does not parse as what its name says, or null. ES module syntax is not judged (see syntaxBroken). */
function syntaxError(file, text) {
  try {
    if (/\.json$/i.test(file)) JSON.parse(text.replace(/^﻿/, ''));
    // Compiled, never run: wrapped like a CommonJS module, so a top-level `return` is fine.
    else new vm.Script(`(function (exports, require, module, __filename, __dirname) {${text.replace(/^#!.*/, '')}\n})`, { filename: file });
    return null;
  } catch (error) {
    return String(error?.message ?? error).split('\n')[0].slice(0, 200);
  }
}

/**
 * Resolved files that no longer parse, where both sides did: the cheap check
 * past "no markers left". A resolution that keeps a stray comma, a lost
 * brace or a doubled key passed the marker check and, with no check command
 * set, went to the push. Only a file both sides could parse is judged — a
 * JSON with comments (tsconfig), an ES module, JSX fail on both sides and are
 * left to the repository's check.
 * `sides` are the two revisions to compare with (branch, target).
 */
async function syntaxBroken(run, dir, files, sides) {
  const broken = [];
  for (const file of files) {
    if (!SYNTAX_CHECKED.test(file)) continue;
    const full = path.join(dir, file);
    let text;
    try {
      if (!fs.existsSync(full) || fs.statSync(full).size > SYNTAX_MAX_BYTES) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const error = syntaxError(file, text);
    if (!error) continue;
    let judged = true;
    for (const side of sides) {
      const shown = await run(dir, ['show', `${side}:${file}`]);
      // A side without the file says nothing against it; a side that did not parse either means this tool cannot judge it.
      if (shown.ok && syntaxError(file, shown.stdout) !== null) judged = false;
    }
    if (judged) broken.push({ path: file, error });
  }
  return broken;
}

/** A JSON object out of a model's text: bare, in a fence after some prose (not always the first fence: a ```bash may come before), or the outermost braces. */
function jsonIn(text) {
  const tries = [text.trim()];
  for (const fenced of text.matchAll(/```[\w-]*[ \t]*\n?([\s\S]*?)```/g)) tries.push(fenced[1].trim());
  const open = text.indexOf('{');
  const close = text.lastIndexOf('}');
  if (open >= 0 && close > open) tries.push(text.slice(open, close + 1));
  for (const one of tries) {
    try {
      const value = JSON.parse(one);
      if (value && typeof value === 'object') return value;
    } catch {
      /* the next shape */
    }
  }
  return null;
}

/** The approach a model meant, in the words models use for it; anything else is a person's decision. */
function approachOf(raw) {
  const word = String(raw ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  if (['OURS', 'THEIRS', 'COMBINE', 'MANUAL'].includes(word)) return word;
  if (['KEEPOURS', 'BRANCH', 'SOURCE', 'HEAD', 'MINE', 'RAMA'].includes(word)) return 'OURS';
  if (['KEEPTHEIRS', 'TARGET', 'INCOMING', 'DESTINO', 'DESTINATION'].includes(word)) return 'THEIRS';
  if (['BOTH', 'KEEPBOTH', 'MERGE', 'UNION', 'COMBINED', 'AMBOS', 'AMBAS'].includes(word)) return 'COMBINE';
  return 'MANUAL';
}

/** A field the model may have answered as text, a list or an object, as text. */
function textOf(value, max) {
  if (value == null) return '';
  if (typeof value === 'string') return value.slice(0, max);
  if (Array.isArray(value)) return value.map((one) => textOf(one, max)).join('\n').slice(0, max);
  if (typeof value === 'object') return JSON.stringify(value).slice(0, max);
  return String(value).slice(0, max);
}

/**
 * The conflicted path a model's path names: as given, or written `./x`, `/x`,
 * `a/x`, with the copy's absolute folder in front, or quoted. Null when it
 * names none — a file that was not in conflict has no place in the plan.
 */
function conflictedPath(raw, paths) {
  const given = String(raw ?? '').trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/\\/g, '/');
  if (!given) return null;
  if (paths.includes(given)) return given;
  const bare = given.replace(/^\.\//, '').replace(/^[ab]\/(?=.)/, '');
  if (paths.includes(bare)) return bare;
  const plain = given.replace(/^(\.\/|\/)+/, '');
  if (paths.includes(plain)) return plain;
  // An absolute path in the copy: the longest conflicted path it ends with (`/copy/src/a.js` is `src/a.js`, not `a.js`).
  const ending = paths.filter((one) => given.endsWith(`/${one}`)).sort((a, b) => b.length - a.length);
  if (ending.length) return ending[0];
  const folded = paths.filter((one) => one.toLowerCase() === plain.toLowerCase());
  return folded.length === 1 ? folded[0] : null;
}

/**
 * The model's proposal, shaped, with every conflicted file accounted for.
 *
 * What comes back is not always the schema: prose before a fenced JSON, a
 * path written `./src/a.js`, "both" for COMBINE, a file twice, a file that was
 * not in conflict. Before, prose made the whole answer the "cause" and every
 * file MANUAL; a `./` path left its real file "not said" while the resolve
 * prompt listed the stray name as "already settled by the tool, don't touch".
 */
function parsePlan(raw, paths) {
  let value = raw;
  if (typeof value === 'string') value = jsonIn(value) ?? { cause: value, summary: '', files: [] };
  // Just the list of files, or the files as a map from path to entry.
  if (Array.isArray(value)) value = { files: value };
  if (!value || typeof value !== 'object') value = { cause: textOf(value, 4000), files: [] };
  let entries = value.files;
  if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
    entries = Object.entries(entries).map(([key, entry]) => (entry && typeof entry === 'object' ? { path: key, ...entry } : { path: key, approach: entry }));
  }
  const files = [];
  const strays = [];
  for (const file of Array.isArray(entries) ? entries : []) {
    if (!file || typeof file !== 'object') continue;
    const named = file.path ?? file.file ?? file.name;
    if (typeof named !== 'string') continue;
    const where = conflictedPath(named, paths);
    if (!where) {
      strays.push(named);
      continue;
    }
    const shaped = {
      path: where,
      approach: approachOf(file.approach),
      what: textOf(file.what, 3000),
      proposal: textOf(file.proposal, 3000),
      loses: textOf(file.loses, 1500),
    };
    // Named twice: the first answer that decides something stands; a MANUAL first gives way to it.
    const earlier = files.findIndex((one) => one.path === where);
    if (earlier < 0) files.push(shaped);
    else if (files[earlier].approach === 'MANUAL' && shaped.approach !== 'MANUAL') files[earlier] = shaped;
  }
  for (const missing of paths.filter((one) => !files.some((file) => file.path === one))) {
    files.push({ path: missing, approach: 'MANUAL', what: '', proposal: 'The analysis did not say what to do with this file.', loses: '' });
  }
  let risks = textOf(value.risks, 3000);
  if (strays.length) risks = [risks, `The analysis also named file(s) that are not in conflict, left out of the plan: ${strays.slice(0, 10).join(', ')}.`].filter(Boolean).join('\n\n');
  return { cause: textOf(value.cause, 4000), summary: textOf(value.summary, 1000), files, risks };
}

module.exports = {
  RESOLVE_DENIED, logOf, outcomeOf, chosenSides, settleSides,
  reviewFiles, fileDiff, WORKTREE, unmergedOf, takeSide, sideFromCommit, changedSince, identityArgs, decisionsOf,
  sideOf, renamesOf, markRenames, renameSide, redoGroup, redoSide, fileStamp, syntaxBroken, parsePlan,
};
