'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Noticing that a working tree has changed.
 *
 * The Git panel used to be a photograph: taken when it opened, and true only
 * until the next thing happened. Everything that happens in this app happens
 * somewhere else too — a session runs `git add`, a build writes a file, a
 * checkout swaps a branch — so a panel that only refreshes when asked is a panel
 * that is usually wrong.
 *
 * Two different things are watched, because they mean different things. A change
 * in the working tree changes the *status*: which files are modified, added,
 * gone. A change inside `.git` changes the repository itself: a commit landed, a
 * branch moved, a merge started — and that invalidates the history and the
 * branch list as well. Telling them apart is what keeps a file being saved from
 * re-reading the whole commit graph.
 */

/** Long enough to swallow a build's worth of writes, short enough to feel live. */
const SETTLE_MS = 400;

/**
 * Directories whose churn is not worth asking git about.
 *
 * Not a nicety: `npm install` writes tens of thousands of files into
 * `node_modules`, and a watcher that ran `git status` for each one would keep
 * the machine busy until it finished.
 *
 * They are not silence, though — that was the old mistake. A build writing into
 * `dist` is exactly the thing somebody watching that folder in the tree wants to
 * see appear, and the tree only re-reads the folders it is already showing,
 * which costs a `readdir` and nothing else. So churn in here is reported as
 * `noise`: the tree listens to it, git does not.
 */
const IGNORED = new Set([
  'node_modules', 'dist', 'release', '.next', '__pycache__', '.venv', 'target', 'build', '.turbo',
  // The caches of Angular, Gradle, Nx and the bundlers, and test coverage: rewritten
  // through every build or `ng serve`, and never anything git is asked about.
  '.angular', '.gradle', '.nx', '.parcel-cache', '.cache', 'coverage',
]);

/** Past this many folders in one burst, the report says "anything" rather than listing them. */
const MAX_DIRS = 256;

/**
 * The parts of `.git` worth waking up for.
 *
 * Git rewrites its own directory constantly — object files, logs, lock files
 * appearing and vanishing for every command. These few are the ones that mean
 * the repository moved: the index (something was staged), HEAD (a commit or a
 * checkout), the refs, and the files that only exist mid-merge or mid-rebase.
 */
const GIT_INTERESTING = /^(index|HEAD|ORIG_HEAD|MERGE_HEAD|REBASE_HEAD|CHERRY_PICK_HEAD|refs[/\\]|packed-refs)/;

function interesting(relative) {
  if (!relative) return null;
  const parts = relative.split(path.sep);
  if (parts[0] === '.git') {
    const inside = parts.slice(1).join('/');
    // A lock file is git working, not git having finished. Waiting for the real
    // file to change is the difference between one refresh and three.
    if (inside.endsWith('.lock')) return null;
    return GIT_INTERESTING.test(inside) ? 'git' : null;
  }
  for (const part of parts) if (IGNORED.has(part)) return 'noise';
  return 'tree';
}

/** Which of two reports says more; the stronger one is what gets sent. */
const RANK = { noise: 0, tree: 1, git: 2 };

class RepoWatcher {
  /**
   * @param {object} deps
   * @param {(root: string, kind: 'tree' | 'git' | 'noise', change: { dirs: string[] | null, structural: boolean }) => void} deps.emit
   */
  constructor({ emit, settleMs = SETTLE_MS }) {
    this.emit = emit;
    this.settleMs = settleMs;
    /** root -> { watcher, holders, timer, kind } */
    this.watching = new Map();
  }

  /**
   * Start watching, or note one more reason to keep watching.
   *
   * Counted rather than boolean: two panels can be open on the same repository,
   * and the first one closing must not blind the second.
   */
  watch(root) {
    if (!root) return false;
    const existing = this.watching.get(root);
    if (existing) {
      existing.holders += 1;
      return true;
    }

    let watcher;
    try {
      watcher = fs.watch(root, { recursive: true }, (event, name) => this.#saw(root, name, event));
    } catch {
      // An unreadable or enormous tree; the panel still works, it just will not
      // refresh by itself. Failing loudly here would be worse than that.
      return false;
    }
    watcher.on('error', () => this.release(root, true));
    this.watching.set(root, { watcher, holders: 1, timer: null, kind: 'noise' });
    return true;
  }

  /** One fewer reason to watch; the last one stops it. */
  release(root, force = false) {
    const entry = this.watching.get(root);
    if (!entry) return;
    /*
     * A forced release is the watch failing, not a panel letting go of it.
     *
     * Counting it as one dropped the entry while other panels still held it, so
     * the next `watch()` started again at one holder — and the first of those
     * panels to close blinded all the rest. Forced means gone for everybody; the
     * count is only for the ordinary case.
     */
    if (!force) entry.holders -= 1;
    if (!force && entry.holders > 0) return;
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.watcher.close();
    } catch {
      /* already gone */
    }
    this.watching.delete(root);
  }

  stop() {
    for (const root of [...this.watching.keys()]) this.release(root, true);
  }

  /**
   * Something happened. Wait to see whether more is coming.
   *
   * A single `git commit` touches the index, HEAD, the refs and a dozen objects;
   * saving a file in an editor is often two events. Reporting each one would run
   * `git status` several times for one action, so the timer restarts on every
   * event and only the quiet at the end of a burst sends anything.
   */
  #saw(root, name, event = 'rename') {
    /*
     * macOS reports the watched folder itself, under its own name, as though it
     * were something inside it — when the folder was just created, or its own
     * metadata changed. Read as a path inside the root it is a file that does
     * not exist, classified as a change to the tree: a refresh for nothing, and
     * a build's churn under `node_modules` dressed up as one. Only when nothing
     * by that name is really there, so a folder inside the repository that
     * shares the repository's name is still heard.
     */
    if (name && name === path.basename(root) && !fs.existsSync(path.join(root, name))) return;
    let kind = interesting(name ?? '');
    if (!kind) return;
    /*
     * The index alone is something staged, or only a `git status` run in a
     * session, which rewrites it: the status is what to read again, not the whole
     * history and every branch. HEAD and the refs moving still say `git`.
     */
    const indexOnly = kind === 'git' && /^\.git[/\\]index$/.test(name);
    if (indexOnly) kind = 'tree';
    const entry = this.watching.get(root);
    if (!entry) return;

    // The strongest of what has been seen since the last report wins: a commit
    // touches the tree as well, and reporting that as a mere file change would
    // leave the history and the branch list stale — while a build writing into
    // `dist` must not be dressed up as a change git should look at.
    if (RANK[kind] > RANK[entry.kind]) entry.kind = kind;
    /*
     * Which folders' listings to read again, and whether any listing changed at
     * all. Without them every save re-read every folder on screen in every window:
     * `change` is a file's content, which no listing shows; `rename` is something
     * appearing, going or moving, in the folder that holds it.
     */
    if (kind !== 'git' && !indexOnly) {
      if (event !== 'change') entry.structural = true;
      if (entry.dirs !== null) {
        entry.dirs ??= new Set();
        entry.dirs.add(path.join(root, path.dirname(name)));
        // Under load macOS can name the folder rather than the file inside it: the
        // folder's own listing is then the one that changed. Listed, it is read
        // again only if it is a folder somebody has open.
        entry.dirs.add(path.join(root, name));
        if (entry.dirs.size > MAX_DIRS) entry.dirs = null;
      }
    }
    if (entry.timer) clearTimeout(entry.timer);
    /*
     * Quiet for a moment, or long enough already. Waiting only for quiet, a
     * log written to five times a second never let the moment come, and
     * nothing in the repository was reported at all while it ran.
     */
    const now = Date.now();
    entry.since ??= now;
    let wait = Math.max(0, Math.min(this.settleMs, entry.since + this.settleMs * 5 - now));
    /*
     * And never sooner than a little after the last report. Each one costs the
     * panels a round of git; a session saving a file every few hundred
     * milliseconds otherwise kept git running back to back for as long as it
     * worked, when a refresh every second and a bit shows the same thing.
     */
    if (entry.lastAt) wait = Math.max(wait, entry.lastAt + this.settleMs * 3 - now);
    entry.timer = setTimeout(() => {
      const reporting = entry.kind;
      // `undefined` when only `.git` moved: no folder of the tree did.
      const dirs = entry.dirs === undefined ? [] : entry.dirs === null ? null : [...entry.dirs];
      const structural = Boolean(entry.structural);
      entry.kind = 'noise';
      entry.dirs = undefined;
      entry.structural = false;
      entry.timer = null;
      entry.since = null;
      entry.lastAt = Date.now();
      this.emit(root, reporting, { dirs, structural });
    }, wait);
    entry.timer.unref?.();
  }
}

module.exports = { RepoWatcher, interesting, IGNORED, SETTLE_MS };
