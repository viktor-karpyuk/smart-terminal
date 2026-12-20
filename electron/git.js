'use strict';

/**
 * Talking to git.
 *
 * Every call is `execFile('git', [...args])` with the arguments as an array and
 * never a shell string. That is not decoration: a branch called
 * `x; rm -rf ~` is a legal branch name, and a file path may contain anything at
 * all. Nothing here is ever concatenated into a command line.
 *
 * It runs in the panel's folder rather than in a session's terminal, so a commit
 * never interrupts what Claude is doing — and equally, a session running `git`
 * itself is invisible to this, which is why the panel refreshes rather than
 * assuming its picture is still true.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** Long enough for a push over a slow link, short enough to not hang a panel. */
const TIMEOUT = 120000;
/** Field and record separators for `--format`: bytes that cannot occur in a ref. */
const FS = '\x1f';
const RS = '\x1e';

function run(root, args, { timeout = TIMEOUT, env = null } = {}) {
  return new Promise((resolve) => {
    execFile(
      'git',
      // `-c color.ui=false` because a global config may force colour on, and
      // escape codes in the middle of a path make every parser here wrong.
      ['-c', 'color.ui=false', ...args],
      /*
       * GIT_OPTIONAL_LOCKS=0: without it `git status` quietly refreshes and
       * rewrites `.git/index` whenever a file's stat data moved. The repository
       * watcher sees the index change, reports it as git activity, the panel
       * runs status again — and every save by a session became two or three
       * rounds of git. Reads here never need the refresh; anything that does
       * write the index takes its lock regardless.
       */
      { cwd: root, timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...(env ?? {}) } },
      (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, stdout, stderr });
        resolve({
          ok: false,
          stdout: stdout || '',
          // git says useful things on stderr even when it fails; that text is what
          // the panel shows, because our paraphrase of it would be worse.
          error: (stderr || error.message || 'git failed').trim(),
          code: typeof error.code === 'number' ? error.code : null,
        });
      },
    );
  });
}

/** The repository a folder is in, or null. Also what tells a panel to offer Git at all. */
async function repoRoot(dir) {
  const result = await run(dir, ['rev-parse', '--show-toplevel']);
  return result.ok ? result.stdout.trim() || null : null;
}

/**
 * What is changed, and where the branch stands.
 *
 * `--porcelain=v2 -z` is the only status output meant to be parsed: it is
 * explicitly stable, it carries the branch and its ahead/behind counts in the
 * same call, and NUL termination is the only way a path with a newline in it
 * survives the trip.
 */
async function status(root) {
  const result = await run(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z']);
  if (!result.ok) return { ok: false, error: result.error };

  const out = {
    ok: true,
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    detached: false,
    files: [],
  };

  const records = result.stdout.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const line = records[i];
    if (!line) continue;

    if (line.startsWith('# branch.head ')) {
      const name = line.slice(14);
      if (name === '(detached)') out.detached = true;
      else out.branch = name;
      continue;
    }
    if (line.startsWith('# branch.upstream ')) {
      out.upstream = line.slice(18);
      continue;
    }
    if (line.startsWith('# branch.ab ')) {
      const [ahead, behind] = line.slice(12).split(' ');
      out.ahead = Math.abs(Number(ahead) || 0);
      out.behind = Math.abs(Number(behind) || 0);
      continue;
    }
    if (line.startsWith('#')) continue;

    if (line.startsWith('1 ')) {
      const parts = line.split(' ');
      const xy = parts[1];
      out.files.push(entry(root, parts.slice(8).join(' '), xy));
      continue;
    }
    if (line.startsWith('2 ')) {
      // A rename: the original path is the NEXT NUL-separated record.
      const parts = line.split(' ');
      const xy = parts[1];
      const filePath = parts.slice(9).join(' ');
      const from = records[i + 1] ?? '';
      i += 1;
      out.files.push({ ...entry(root, filePath, xy), from });
      continue;
    }
    if (line.startsWith('u ')) {
      const parts = line.split(' ');
      // Which kind of conflict it is: both changed it (UU, AA), or one side deleted it (DU, UD...).
      // `u XY sub m1 m2 m3 mW h1 h2 h3 path`: whether it is a submodule, and our side's blob — what git leaves in the tree when it cannot merge a binary.
      out.files.push({ ...entry(root, parts.slice(10).join(' '), 'UU'), conflicted: true, unmerged: parts[1], submodule: parts[2]?.startsWith('S') || parts[4] === '160000' || parts[5] === '160000', oursBlob: parts[8] });
      continue;
    }
    if (line.startsWith('? ')) {
      out.files.push(entry(root, line.slice(2), '??'));
      continue;
    }
  }
  out.merge = await mergeState(root, out.files);
  out.operation = out.merge ? null : await operationState(root, out.files);
  return out;
}

/** A conflict block: a line that opens one and a line that closes it. A lone `=======` is a Markdown heading. */
const OPEN_MARKER = /^<{7}( |$)/m;
const CLOSE_MARKER = /^>{7}( |$)/m;
const MARKER_SCAN_LIMIT = 4 * 1024 * 1024;

/**
 * Whether a file still holds a conflict block.
 *
 * A status refresh reads every changed file, so past a few megabytes it does
 * not look. `deep` is for the places where a "no" lets a merge be committed —
 * a resolution's last check, a file git still calls unmerged: there a large
 * lockfile or generated file with its markers left in is read to the end, in
 * pieces, rather than waved through as clean.
 */
function hasConflictMarkers(file, { deep = false } = {}) {
  try {
    const size = fs.statSync(file).size;
    if (size <= MARKER_SCAN_LIMIT) {
      const text = fs.readFileSync(file, 'utf8');
      return OPEN_MARKER.test(text) && CLOSE_MARKER.test(text);
    }
    if (!deep) return false;
    return scanForMarkers(file);
  } catch {
    return false;
  }
}

/** The same test over a file too big to read at once. A marker split across two pieces is still found. */
function scanForMarkers(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(MARKER_SCAN_LIMIT);
    let carry = '';
    let open = false;
    let close = false;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      const text = carry + buffer.toString('latin1', 0, read);
      open = open || OPEN_MARKER.test(text);
      close = close || CLOSE_MARKER.test(text);
      if (open && close) return true;
      // What follows the last newline may be the start of a marker line; anything longer cannot be one, and is no line start for the next piece.
      const tail = text.slice(text.lastIndexOf('\n') + 1);
      carry = tail.length < 8 ? tail : '\0';
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

/** Git's own test for a binary file: a NUL in its first 8000 bytes. */
function looksBinary(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(8000);
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.subarray(0, read).includes(0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Throw away what changed in these files, back to the last commit.
 *
 * A file the last commit has is put back as it was there, staged or not. One
 * it does not have — new, added or not — is taken out of the index and handed
 * to `remove`, which the app gives as "move to the Trash": the only copy of an
 * untracked file is the one on the disk, and that is not deleted outright.
 */
async function discard(root, paths, { remove = (full) => fs.promises.rm(full, { recursive: true, force: true }) } = {}) {
  const list = (paths ?? []).filter((one) => typeof one === 'string' && one && !one.startsWith('-') && inside(root, one));
  if (!list.length) return { ok: false, error: 'Nothing to discard.' };
  /*
   * With no commit yet there is no "as it was" to go back to: every path
   * looked new, and a rollback of a folder — or of the repository itself,
   * `.git` and all — went to the Trash. There, only the staging is undone.
   */
  const hasHead = (await run(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok;
  const kept = [];
  const fresh = [];
  for (const one of list) {
    if (!hasHead) fresh.push(one);
    // The repository itself is always "as the last commit has it", never new.
    else if (inside(root, one) === path.resolve(root)) kept.push('.');
    else ((await run(root, ['cat-file', '-e', `HEAD:${one}`])).ok ? kept : fresh).push(one);
  }
  if (kept.length) {
    const back = await overPaths(root, ['restore', '--source=HEAD', '--staged', '--worktree', '--'], kept);
    if (!back.ok) return back;
  }
  if (fresh.length) {
    // What was added since the last commit, file by file: a new folder's untracked and ignored contents are not git's to throw away.
    const listed = await run(root, ['diff', '--cached', '--name-only', '--diff-filter=A', '-z', '--', ...fresh]);
    const added = listed.ok ? String(listed.stdout).split('\0').filter(Boolean) : [];
    const out = await overPaths(root, ['rm', '--cached', '--quiet', '--ignore-unmatch', '-r', '--'], fresh);
    if (!out.ok) return out;
    if (hasHead) {
      const files = new Set(added);
      // A single file git never had at all, asked for by name, goes too (to the Trash, so it can come back).
      for (const one of fresh) {
        const full = inside(root, one);
        if (full && full !== path.resolve(root) && fs.existsSync(full) && fs.statSync(full).isFile()) files.add(one);
      }
      for (const one of files) {
        const full = inside(root, one);
        if (full && full !== path.resolve(root) && fs.existsSync(full)) await remove(full);
      }
    }
  }
  return { ok: true, stdout: '', stderr: '', discarded: list.length, unstagedOnly: !hasHead };
}

/**
 * A rebase, a revert or a cherry-pick that stopped part-way.
 *
 * git leaves each of them standing on a conflict, waiting to be continued or
 * given up, and says so only in files under `.git`. The panel looked for a
 * merge alone: a rebase that stopped showed a detached HEAD and some `!` rows,
 * with no way on and no way back but a terminal.
 */
async function operationState(root, files = []) {
  const dir = (await run(root, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
  if (!dir) return null;
  const there = (name) => fs.existsSync(path.join(dir, name));
  const kind = there('rebase-merge') || there('rebase-apply') ? 'rebase' : there('REVERT_HEAD') ? 'revert' : there('CHERRY_PICK_HEAD') ? 'cherry-pick' : null;
  if (!kind) return null;
  return { kind, conflicted: files.filter((file) => file.unmerged).map((file) => file.path) };
}

/** Give up whichever of them is in progress, back to where it started. */
async function abortOperation(root) {
  const state = await operationState(root);
  if (!state) return { ok: false, error: 'Nothing is in progress.' };
  return run(root, [state.kind, '--abort']);
}

/** Go on with it, once nothing is left in conflict. The message it had is kept: nobody is asked for one in an editor. */
async function continueOperation(root) {
  const state = await operationState(root);
  if (!state) return { ok: false, error: 'Nothing is in progress.' };
  return run(root, ['-c', 'core.editor=true', state.kind, '--continue']);
}

/**
 * A merge in progress, and which files are still in conflict.
 *
 * Not only the files git calls unmerged. A file added with its markers still
 * in it is "resolved" as far as the index knows — git shows it as an ordinary
 * modification — and committing it puts `<<<<<<< HEAD` in the history. So the
 * changed files are read for markers too, while a merge is going on.
 */
async function mergeState(root, files) {
  const head = await run(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  const sha = head.ok ? head.stdout.trim() : '';
  if (!sha) return null;
  const gitDir = (await run(root, ['rev-parse', '--git-dir'])).stdout.trim() || '.git';
  let message = '';
  try {
    message = fs.readFileSync(path.resolve(root, gitDir, 'MERGE_MSG'), 'utf8').split('\n')[0].trim();
  } catch {
    // No message file: the merge is still in progress, it just says less about itself.
  }
  /*
   * In conflict: a file with markers in it, or one where a side deleted it and
   * the other changed it — there are no markers for that, only a decision.
   * Not a file git still calls unmerged whose markers are gone: somebody fixed
   * it by hand and has not added it yet, and calling it a conflict would stop
   * the merge from being concluded and offer to fix it again.
   */
  const conflicted = [];
  /** Fixed by hand, not added yet: concluding adds these. */
  const settled = [];
  for (const file of files) {
    if (file.untracked) continue;
    const full = path.join(root, file.path);
    const markers = hasConflictMarkers(full, { deep: Boolean(file.unmerged) });
    /*
     * One side only: deleted by one (UD, DU, DD), or added by one alone (AU,
     * UA) — which is how a file both sides renamed differently comes out,
     * under each new name. No markers in either; the AU/UA ones were taken
     * for "fixed by hand", and concluding committed the file under both names.
     */
    const deletion = Boolean(file.unmerged && (file.unmerged.includes('D') || file.unmerged === 'AU' || file.unmerged === 'UA'));
    /*
     * Also no markers, and no less a conflict: a submodule both sides moved,
     * and a binary file git could not merge, which it leaves as our side.
     * Taken for "fixed by hand", concluding staged our side without anybody
     * choosing it (and a submodule could not be staged at all). A binary that
     * is no longer our side was replaced by somebody, and is settled.
     */
    let undecided = null;
    if (!markers && !deletion && file.unmerged) {
      if (file.submodule) undecided = 'submodule';
      else if (looksBinary(full) && file.oursBlob && (await run(root, ['hash-object', '--', file.path])).stdout.trim() === file.oursBlob) undecided = 'binary';
    }
    if (markers || deletion || undecided) {
      file.markers = markers;
      if (undecided) file.undecided = undecided;
      conflicted.push(file.path);
    } else if (file.unmerged) {
      settled.push(file.path);
    }
  }
  return { head: sha, message, conflicted, settled };
}

/**
 * One changed file, as the panel needs it.
 *
 * git reports two states — what is staged and what is not — and a file can be
 * both at once. The panel needs to know that a half-staged file is half staged,
 * so both letters are kept rather than flattened into one.
 */
function entry(root, filePath, xy) {
  const index = xy[0];
  const worktree = xy[1];
  const untracked = xy === '??';
  return {
    path: filePath,
    absolute: path.join(root, filePath),
    dir: path.dirname(filePath) === '.' ? '' : path.dirname(filePath),
    name: path.basename(filePath),
    index,
    worktree,
    untracked,
    conflicted: xy === 'UU',
    /** Fully staged: something in the index, nothing left in the working tree. */
    staged: !untracked && index !== '.' && worktree === '.',
    partial: !untracked && index !== '.' && worktree !== '.',
    /** One letter for the row: what happened to this file, from git's own set. */
    letter: untracked ? '?' : xy === 'UU' ? '!' : index !== '.' ? index : worktree,
  };
}

/** Line counts per changed file, for the numbers beside each row. */
async function stat(root, { staged = false } = {}) {
  const args = ['diff', '--numstat', '-z'];
  if (staged) args.push('--cached');
  const result = await run(root, args);
  if (!result.ok) return {};
  const counts = {};
  const parts = result.stdout.split('\0');
  for (let index = 0; index < parts.length; index += 1) {
    if (!parts[index]) continue;
    const [added, removed, listed] = parts[index].split('\t');
    if (added === undefined || removed === undefined) continue;
    // A rename under -z: counts with an empty path, then the old name and the new one. It is counted under the new.
    const file = listed || parts[index + 2];
    if (!listed) index += 2;
    if (!file) continue;
    counts[file] = { added: Number(added) || 0, removed: Number(removed) || 0 };
  }
  return counts;
}

/** The commits, newest first, with their parents and refs — the graph's input. */
async function log(root, { limit = 200, all = true } = {}) {
  // `%b` last, and read as everything after the subject: a body is the only
  // field here that can be any length and contain anything, so nothing is put
  // behind it and it is never assumed to be one field.
  const format = ['%H', '%P', '%an', '%aI', '%D', '%s', '%b'].join(FS) + RS;
  // `--topo-order` is not a preference. In date order a branch's commits can be
  // listed before the merge that brings them in, and the lane layout then opens a
  // lane for the branch and pushes the trunk sideways — the trunk stops being a
  // straight line, which is the one thing the picture is for.
  const args = [
    'log',
    `--format=${format}`,
    `--max-count=${limit}`,
    '--decorate=full',
    '--topo-order',
  ];
  if (all) args.push('--all');
  const result = await run(root, args);
  if (!result.ok) return { ok: false, error: result.error };

  const commits = result.stdout
    .split(RS)
    .map((record) => record.replace(/^\n/, ''))
    .filter(Boolean)
    .map((record) => {
      const [sha, parents, author, date, refs, subject, ...body] = record.split(FS);
      return {
        sha,
        parents: parents ? parents.split(' ').filter(Boolean) : [],
        author,
        date,
        subject,
        // The rest of the message. A subject is a title, and half the reason
        // anyone opens a history is to read the paragraph under one.
        body: body.join(FS).replace(/\s+$/, ''),
        refs: parseRefs(refs),
      };
    });
  return { ok: true, commits };
}

/**
 * `HEAD -> refs/heads/main, tag: refs/tags/v1, refs/remotes/origin/main`
 *
 * The `tag: ` is git's, and only on an *annotated* tag — a lightweight one is
 * decorated as a bare `refs/tags/v1`. Both are tags to everybody except the
 * person who made them, so the prefix comes off here rather than turning every
 * annotated tag in the graph into an unrecognised label reading
 * "tag: refs/tags/v1".
 */
function parseRefs(decoration) {
  if (!decoration) return [];
  return decoration
    .split(', ')
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((raw) => {
      const head = raw.startsWith('HEAD -> ');
      const name = (head ? raw.slice(8) : raw).replace(/^tag: /, '');
      if (name === 'HEAD') return { kind: 'head', name: 'HEAD', head: true };
      if (name.startsWith('refs/heads/')) return { kind: 'local', name: name.slice(11), head };
      if (name.startsWith('refs/remotes/')) return { kind: 'remote', name: name.slice(13), head: false };
      if (name.startsWith('refs/tags/')) return { kind: 'tag', name: name.slice(10), head: false };
      return { kind: 'other', name, head };
    });
}

/** Every ref worth listing, with how each branch stands against its upstream. */
async function refs(root) {
  const format = ['%(refname)', '%(objectname)', '%(upstream:short)', '%(upstream:track)', '%(committerdate:iso8601)'].join(FS);
  const result = await run(root, ['for-each-ref', `--format=${format}`, 'refs/heads', 'refs/remotes', 'refs/tags']);
  if (!result.ok) return { ok: false, error: result.error };

  const local = [];
  const remote = [];
  const tags = [];
  for (const line of result.stdout.split('\n').filter(Boolean)) {
    const [refname, sha, upstream, track, date] = line.split(FS);
    // `[ahead 3, behind 1]`, `[gone]`, or empty.
    const ahead = Number(/ahead (\d+)/.exec(track ?? '')?.[1] ?? 0);
    const behind = Number(/behind (\d+)/.exec(track ?? '')?.[1] ?? 0);
    const gone = /gone/.test(track ?? '');
    if (refname.startsWith('refs/heads/')) {
      local.push({ name: refname.slice(11), sha, upstream: upstream || null, ahead, behind, gone, date });
    } else if (refname.startsWith('refs/remotes/')) {
      const name = refname.slice(13);
      // `origin/HEAD` is a pointer, not a branch anyone checks out.
      if (!name.endsWith('/HEAD')) remote.push({ name, sha, date });
    } else if (refname.startsWith('refs/tags/')) {
      tags.push({ name: refname.slice(10), sha, date });
    }
  }

  const head = await run(root, ['symbolic-ref', '--short', 'HEAD']);
  const stashes = await run(root, ['stash', 'list', `--format=%gd${FS}%gs${FS}%aI`]);
  return {
    ok: true,
    current: head.ok ? head.stdout.trim() : null,
    local,
    remote,
    tags,
    stashes: stashes.ok
      ? stashes.stdout
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [ref, subject, date] = line.split(FS);
            return { ref, subject, date };
          })
      : [],
  };
}

/**
 * A ref, a sha or a branch name that came from outside, before git is handed it.
 *
 * git reads anything that starts with a dash as an option wherever it stands:
 * `show --output=/some/file` writes over that file, `checkout -f` throws away
 * what is uncommitted, `rebase --exec=…` runs a command. These come from a
 * panel, which may be somebody else's extension, so a name is a name or it is
 * refused.
 */
const badName = (value) => {
  const text = String(value ?? '');
  return !text || text.startsWith('-') || /[\0\r\n]/.test(text);
};
const refused = (value) => ({ ok: false, error: `"${String(value ?? '').slice(0, 80)}" is not a name git takes here.`, stdout: '', stderr: '' });
/** Run it when every name is one; otherwise the refusal, as a failed run. */
const named = (names, work) => {
  const bad = names.find(badName);
  return bad === undefined ? work() : Promise.resolve(refused(bad));
};

/** A path inside the repository, or null: nothing above it and nothing absolute that is not under it. */
function inside(root, file) {
  const base = path.resolve(String(root));
  const full = path.resolve(base, String(file ?? ''));
  return full === base || full.startsWith(base + path.sep) ? full : null;
}

/** How far apart two refs are, for "2 commits you have that main does not". */
async function compare(root, a, b) {
  if (badName(a) || badName(b)) return { ahead: 0, behind: 0 };
  const result = await run(root, ['rev-list', '--left-right', '--count', `${a}...${b}`]);
  if (!result.ok) return { ahead: 0, behind: 0 };
  const [left, right] = result.stdout.trim().split(/\s+/);
  return { ahead: Number(left) || 0, behind: Number(right) || 0 };
}

/** One commit's files, for the panel beside the graph. */
async function commitFiles(root, sha) {
  if (badName(sha)) return { ok: false, error: refused(sha).error };
  const result = await run(root, ['show', '--numstat', '--format=', '-z', sha]);
  if (!result.ok) return { ok: false, error: result.error };
  const files = [];
  const parts = result.stdout.split('\0');
  for (let index = 0; index < parts.length; index += 1) {
    if (!parts[index]) continue;
    const [added, removed, listed] = parts[index].split('\t');
    if (added === undefined || removed === undefined) continue;
    // With -z a rename is written as counts and an empty path, then the old name and the new one as records of their own.
    const file = listed || parts[index + 2];
    if (!listed) index += 2;
    if (!file) continue;
    files.push({
      path: file,
      name: path.basename(file),
      added: added === '-' ? null : Number(added) || 0,
      removed: removed === '-' ? null : Number(removed) || 0,
    });
  }
  return { ok: true, files };
}

/**
 * The commit an amend would rewrite.
 *
 * Its *whole* message, not the subject: `git log --format=%s` throws away every
 * line after the first, and an amend that silently drops the body of a commit
 * message is a worse outcome than not offering amend at all. `%B` keeps it.
 *
 * The files come along because they are half the question. "Amend" means adding
 * to a commit that already exists, and nobody can decide whether that is the
 * right thing to do without seeing what is already in it.
 */
async function head(root) {
  const result = await run(root, ['log', '-1', `--format=%H${FS}%an${FS}%aI${FS}%B`]);
  if (!result.ok) return { ok: false, error: result.error };
  const [sha, author, date, ...rest] = result.stdout.split(FS);
  if (!sha) return { ok: false, error: 'This repository has no commits yet.' };

  // `%B` keeps git's own trailing newline; a message box should not start life
  // with blank lines at the end of it.
  const message = rest.join(FS).replace(/\s+$/, '');
  const listed = await commitFiles(root, sha.trim());
  return {
    ok: true,
    sha: sha.trim(),
    author,
    date,
    message,
    files: listed.ok ? listed.files : [],
  };
}

/** The diff of one file — of a commit, of the index, or of the working tree. */
async function diff(root, { sha = null, file = null, staged = false, untracked = false } = {}) {
  // An untracked file is in no diff at all — git has never seen it. Showing it
  // whole, as one long addition, is what someone means by "what changed here".
  if (sha && badName(sha)) return { ok: false, error: refused(sha).error };
  if (untracked && file) {
    // `--no-index` reads any file on the disk, so it is kept to this repository's own.
    if (!inside(root, file)) return { ok: false, error: 'That file is not in this repository.' };
    const read = await run(root, ['diff', '--no-color', '--no-index', '--', '/dev/null', file]);
    // `--no-index` exits 1 when the files differ, which is the normal case here.
    return { ok: true, patch: read.stdout || read.error || '' };
  }
  const args = ['diff', '--no-color'];
  if (sha) {
    args.length = 0;
    args.push('show', '--no-color', '--format=', sha);
  } else if (staged) {
    args.push('--cached');
  } else {
    // Against HEAD, so a file that is half staged still shows everything that
    // changed rather than only the half git happens to be asked about. A
    // repository with no commit yet has no HEAD to be against: what is staged is everything there is.
    args.push((await hasHead(root)) ? 'HEAD' : '--cached');
  }
  if (file) args.push('--', file);
  const result = await run(root, args);
  return result.ok ? { ok: true, patch: result.stdout } : { ok: false, error: result.error };
}

/**
 * A file as a revision has it (HEAD by default), for the diff tab's left side.
 * A file the revision does not have comes back empty and `missing`: new since.
 */
async function showFile(root, { file = null, rev = 'HEAD' } = {}) {
  if (!file) return { ok: false, error: 'No file.' };
  if (badName(rev)) return { ok: false, error: refused(rev).error };
  const relative = String(file).startsWith(`${root}/`) ? String(file).slice(root.length + 1) : String(file);
  if (!inside(root, path.join(root, relative))) return { ok: false, error: 'That file is not in this repository.' };
  const sha = await run(root, ['rev-parse', '--short=8', rev]);
  if (!sha.ok) return { ok: true, text: '', missing: true, sha: null };
  const read = await run(root, ['show', `${rev}:${relative}`]);
  if (!read.ok) return { ok: true, text: '', missing: true, sha: sha.stdout.trim() };
  return { ok: true, text: read.stdout, missing: false, sha: sha.stdout.trim() };
}

/**
 * Stage a file as the given text rather than as it is on disk: a commit of
 * part of a file's changes (the diff's checkboxes). The text goes into git as a
 * blob and the index points at it; the file on disk is not touched.
 */
async function stageContent(root, { file = null, text = '' } = {}) {
  if (!file) return { ok: false, error: 'No file.' };
  const relative = String(file).startsWith(`${root}/`) ? String(file).slice(root.length + 1) : String(file);
  if (!inside(root, path.join(root, relative))) return { ok: false, error: 'That file is not in this repository.' };
  const sha = await new Promise((resolve) => {
    const child = execFile('git', ['-c', 'color.ui=false', 'hash-object', '-w', '--stdin', '--path', relative], { cwd: root, windowsHide: true }, (error, stdout, stderr) =>
      resolve(error ? { ok: false, error: String(stderr || error.message).trim() } : { ok: true, sha: String(stdout).trim() }),
    );
    // git gone before it read the text is an EPIPE; unheard, it takes the app down. Its exit says why.
    child.stdin.on('error', () => {});
    child.stdin.end(String(text));
  });
  if (!sha.ok) return sha;
  // The mode the file already has (an executable stays executable); a new file is a plain one.
  const listed = await run(root, ['ls-files', '-s', '--', relative]);
  const mode = (listed.ok && /^(\d{6}) /.exec(listed.stdout)?.[1]) || '100644';
  const updated = await run(root, ['update-index', '--add', '--cacheinfo', `${mode},${sha.sha},${relative}`]);
  return updated.ok ? { ok: true } : { ok: false, error: updated.error };
}

// --- the verbs -------------------------------------------------------------

/**
 * A command line has a size. A changeset does not.
 *
 * Every path goes into the argument list, and the kernel refuses a list past
 * ARG_MAX — a megabyte on macOS, and the environment is counted against it too.
 * Ten thousand ordinary paths is a quarter of that and goes through fine; a
 * checkout that drops a vendored tree into the working copy, or an untracked
 * folder with a build in it, is not, and "Stage everything" came back as
 * `spawn E2BIG` — a sentence nobody can act on, from a button that had just
 * stopped working for no visible reason.
 *
 * So the paths go over in batches that fit. Well under the real limit, because
 * the real limit is not a number this can know: it depends on how big the
 * person's environment is.
 */
const ARG_BUDGET = 96 * 1024;

/** Pure, so the arithmetic is tested rather than assumed. */
function batches(paths, budget = ARG_BUDGET) {
  const out = [];
  let current = [];
  let size = 0;
  for (const path of paths) {
    const cost = Buffer.byteLength(String(path)) + 1;
    if (current.length && size + cost > budget) {
      out.push(current);
      current = [];
      size = 0;
    }
    // A single path longer than the whole budget still goes, on its own: the
    // alternative is this deciding that a legal filename is not one.
    current.push(path);
    size += cost;
  }
  if (current.length) out.push(current);
  return out;
}

/**
 * The same command, over as many argument lists as it takes.
 *
 * Sequential rather than parallel: `git add` takes the index lock, and two of
 * them at once is one of them failing with a lock error. It stops at the first
 * failure, so a batch that goes wrong is reported instead of being buried under
 * the ones after it.
 */
async function overPaths(root, command, paths) {
  const list = (paths ?? []).filter((path) => typeof path === 'string' && path);
  if (!list.length) return { ok: true, stdout: '', stderr: '' };
  let last = { ok: true, stdout: '', stderr: '' };
  for (const batch of batches(list)) {
    last = await run(root, [...command, ...batch]);
    if (!last.ok) return last;
  }
  return last;
}

const stage = (root, paths) => overPaths(root, ['add', '--'], paths);
/** `reset` leaves the working tree alone; it only takes things back out of the index. */
/** Before the first commit there is no HEAD to reset to, and taking a file out of the index is `rm --cached`. */
const hasHead = async (root) => (await run(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok;
const unstage = async (root, paths) =>
  ((await hasHead(root)) ? overPaths(root, ['reset', '--quiet', 'HEAD', '--'], paths) : overPaths(root, ['rm', '--cached', '--quiet', '-r', '--'], paths));

/**
 * Commit what is staged.
 *
 * The message goes through stdin rather than `-m`, so a message containing
 * anything at all — quotes, newlines, a lone backslash — arrives intact.
 */
async function commit(root, message, { amend = false, expect = null } = {}) {
  /*
   * An amend rewrites whatever HEAD is when it runs. The panel shows the
   * commit it read when Amend was ticked, and a session may have committed
   * since: the message of one commit would then be written over another.
   */
  if (amend && expect) {
    const now = await run(root, ['rev-parse', 'HEAD']);
    if (now.ok && now.stdout.trim() !== String(expect)) {
      return { ok: false, error: 'The last commit changed since Amend was ticked. Look at it again before rewriting it.' };
    }
  }
  return new Promise((resolve) => {
    const args = ['-c', 'color.ui=false', 'commit', '--file=-', '--cleanup=strip'];
    if (amend) args.push('--amend');
    const child = execFile(
      'git',
      args,
      { cwd: root, timeout: TIMEOUT, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, stdout });
        resolve({ ok: false, error: (stderr || error.message).trim() });
      },
    );
    child.stdin.on('error', () => {});
    child.stdin.end(message, 'utf8');
  });
}

/**
 * What a push would send: the branch, where it goes, and the commits that are
 * not there yet, newest first, each with its files counted.
 *
 * With an upstream, `@{u}..HEAD`. Without one — a branch never pushed — the
 * commits no remote has, which is what setting the upstream would send.
 */
async function outgoing(root, { limit = 200 } = {}) {
  const branch = await run(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch.ok) return { ok: false, error: branch.error };
  const name = branch.stdout.trim();
  const upstream = await run(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const target = upstream.ok ? upstream.stdout.trim() : null;
  const range = target ? ['@{u}..HEAD'] : ['HEAD', '--not', '--remotes'];
  const format = ['%H', '%an', '%aI', '%s', '%b'].join(FS) + RS;
  const result = await run(root, ['log', `--format=${format}`, `--max-count=${limit}`, '--shortstat', ...range]);
  if (!result.ok) return { ok: false, error: result.error };
  const commits = [];
  for (const record of result.stdout.split(RS)) {
    const text = record.replace(/^\n+/, '');
    if (!text.trim()) continue;
    // The shortstat of a commit comes after its record, at the start of the next one.
    const stat = /^\s*(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(text);
    if (stat && commits.length && !text.includes(FS)) {
      Object.assign(commits[commits.length - 1], { files: Number(stat[1]), added: Number(stat[2] || 0), removed: Number(stat[3] || 0) });
      continue;
    }
    let body = text;
    if (stat && commits.length) {
      Object.assign(commits[commits.length - 1], { files: Number(stat[1]), added: Number(stat[2] || 0), removed: Number(stat[3] || 0) });
      body = text.slice(stat[0].length).replace(/^\n+/, '');
    }
    const [sha, author, date, subject, ...rest] = body.split(FS);
    if (!sha || !subject && subject !== '') continue;
    commits.push({ sha: sha.trim(), author, date, subject, body: rest.join(FS).replace(/\s+$/, ''), files: 0, added: 0, removed: 0 });
  }
  const remote = target ? target.split('/')[0] : ((await run(root, ['remote'])).stdout || '').split('\n').map((one) => one.trim()).filter(Boolean)[0] ?? 'origin';
  return { ok: true, branch: name, upstream: target, remote, commits, more: commits.length >= limit };
}

const push = (root, { force = false, setUpstream = null } = {}) =>
  // A branch name and nothing else: `+main` is a force, `:main` deletes it, and neither was asked about.
  (setUpstream && !/^[A-Za-z0-9][\w./-]*$/.test(String(setUpstream))
    ? Promise.resolve(refused(setUpstream))
    : run(root, [
    'push',
    // Never a bare --force: this refuses when the remote moved in a way we have
    // not seen, which is the difference between overwriting your own commit and
    // overwriting somebody else's.
    ...(force ? ['--force-with-lease'] : []),
    ...(setUpstream ? ['--set-upstream', 'origin', setUpstream] : []),
  ]));

/**
 * What a pull actually brought.
 *
 * `git pull` says "Fast-forward" and a diffstat, or "Already up to date", and
 * both are sentences rather than counts — so this asks the question the way it
 * can be answered: where HEAD was, where it is now, and what is different
 * between the two. Renames are asked for (`-M`) because a file that moved is
 * one file that moved, not one deleted and one created.
 *
 * Pure, so the counting is tested rather than believed.
 */
/*
 * `-z` for the same reason every other read here uses it.
 *
 * Without it git C-quotes any path that is not plain ASCII, so pulling a branch
 * that adds `café.txt` produced the literal row `"caf\303\251.txt"` — and
 * clicking it asked to open a file of that name, which resolves to nothing. The
 * records are separated by NUL and a rename's two names are two records, so the
 * line-and-tab split becomes a walk over a flat list.
 */
function summarizePull(nameStatus, commitCount) {
  const summary = { commits: Number(String(commitCount ?? '').trim()) || 0, added: 0, updated: 0, removed: 0, renamed: 0, total: 0, files: [] };
  const fields = String(nameStatus ?? '').split('\0').filter((field) => field !== '');
  for (let i = 0; i < fields.length; i += 1) {
    const mark = fields[i][0];
    if (!mark) continue;
    // A rename or a copy carries two names; everything else carries one.
    const twoNames = mark === 'R' || mark === 'C';
    const path = twoNames ? fields[i + 2] : fields[i + 1];
    i += twoNames ? 2 : 1;
    if (!path) continue;
    if (mark === 'A') summary.added += 1;
    else if (mark === 'D') summary.removed += 1;
    else if (mark === 'R' || mark === 'C') summary.renamed += 1;
    else summary.updated += 1;
    summary.total += 1;
    // Enough to look through, not enough to be a second copy of the diff.
    if (summary.files.length < 200) summary.files.push({ status: mark, path });
  }
  return summary;
}

async function pull(root, { rebase = false } = {}) {
  const before = await run(root, ['rev-parse', 'HEAD']);
  const result = await run(root, ['pull', ...(rebase ? ['--rebase'] : ['--ff'])]);
  if (!result.ok) return result;

  const from = (before.stdout ?? '').trim();
  const after = await run(root, ['rev-parse', 'HEAD']);
  const to = (after.stdout ?? '').trim();
  // Nowhere to compare from, or nowhere new: nothing came in.
  if (!from || !to || from === to) return { ...result, changed: summarizePull('', '0') };

  const [names, commits] = await Promise.all([
    run(root, ['diff', '--name-status', '-M', '-z', `${from}..${to}`]),
    run(root, ['rev-list', '--count', `${from}..${to}`]),
  ]);
  return { ...result, changed: summarizePull(names.stdout, commits.stdout) };
}
const fetch = (root) => run(root, ['fetch', '--prune']);
/**
 * The fetch nobody asked for: run in the background so the tree can show what
 * is waiting upstream. It must never stop to ask for anything — no password,
 * no passphrase, no host key — so a repository that needs one is just skipped
 * until the person fetches it themselves.
 */
const fetchQuietly = (root) =>
  run(root, ['-c', 'credential.interactive=never', 'fetch', '--prune', '--no-write-fetch-head', '--quiet'], {
    timeout: 60000,
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GCM_INTERACTIVE: 'never',
      SSH_ASKPASS_REQUIRE: 'never',
    },
  });
const checkout = (root, ref) => named([ref], () => run(root, ['checkout', ref]));
const createBranch = (root, name, from) => named(from ? [name, from] : [name], () => run(root, ['checkout', '-b', name, ...(from ? [from] : [])]));
const deleteBranch = (root, name, { force = false } = {}) => named([name], () => run(root, ['branch', force ? '-D' : '-d', name]));
const renameBranch = (root, from, to) => named([from, to], () => run(root, ['branch', '-m', from, to]));
/**
 * Check out a remote branch as a local one that tracks it. `git checkout <name>`
 * already does this when exactly one remote has that name, but saying it plainly
 * means it also works when the local name is not the remote's last segment.
 */
const trackRemote = (root, remote, local) =>
  named([remote, local], () => run(root, ['checkout', '-b', local, '--track', remote]));
const merge = (root, ref) => named([ref], () => run(root, ['merge', '--no-edit', ref]));
const rebase = (root, ref) => named([ref], () => run(root, ['rebase', ref]));
const abortMerge = (root) => run(root, ['merge', '--abort']);
const revertCommit = (root, sha) => named([sha], () => run(root, ['revert', '--no-edit', sha]));
const stashPush = (root, message) =>
  run(root, ['stash', 'push', '--include-untracked', ...(message ? ['-m', message] : [])]);
const stashPop = (root, ref) => named(ref ? [ref] : [], () => run(root, ['stash', 'pop', ...(ref ? [ref] : [])]));

/**
 * Who last changed each line of a file, and when: `git blame --line-porcelain`,
 * read into one row per line. Lines not committed yet say so.
 */
async function blame(root, file) {
  const full = inside(root, file);
  if (!full) return { ok: false, error: 'That file is not in this repository.' };
  const result = await run(root, ['blame', '--line-porcelain', '--', path.relative(root, full)], { timeout: 30000 });
  if (!result.ok) return { ok: false, error: result.error };
  const lines = [];
  let current = null;
  for (const line of result.stdout.split('\n')) {
    const head = /^([0-9a-f]{40}) \d+ (\d+)/.exec(line);
    if (head) {
      current = { sha: head[1], line: Number(head[2]), author: '', time: 0, summary: '' };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('author ')) current.author = line.slice(7);
    else if (line.startsWith('author-time ')) current.time = Number(line.slice(12)) * 1000;
    else if (line.startsWith('summary ')) current.summary = line.slice(8);
    else if (line.startsWith('\t')) {
      if (/^0{40}$/.test(current.sha)) current.author = 'Not committed yet';
      lines.push(current);
      current = null;
    }
  }
  return { ok: true, lines };
}

module.exports = {
  fetchQuietly,
  blame,
  run,
  mergeState,
  hasConflictMarkers,
  repoRoot,
  status,
  stat,
  log,
  refs,
  compare,
  commitFiles,
  outgoing,
  head,
  diff,
  showFile,
  stageContent,
  stage,
  unstage,
  commit,
  push,
  pull,
  summarizePull,
  fetch,
  checkout,
  createBranch,
  renameBranch,
  trackRemote,
  deleteBranch,
  merge,
  rebase,
  abortMerge,
  discard,
  operationState,
  abortOperation,
  continueOperation,
  revertCommit,
  stashPush,
  stashPop,
  parseRefs,
  entry,
  batches,
};
