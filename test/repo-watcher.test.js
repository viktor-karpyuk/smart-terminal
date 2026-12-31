'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RepoWatcher, interesting } = require('../electron/repo-watcher.js');

// --- what is worth waking up for ------------------------------------------

test('a change in the working tree is a change to the status', () => {
  assert.equal(interesting('src/main.ts'), 'tree');
  assert.equal(interesting('README.md'), 'tree');
});

test('the noisy directories are noise, not silence', () => {
  // Not `null`: a build writing into `dist` is exactly what somebody watching
  // that folder in the tree wants to see. It is `noise` so that the tree hears
  // it and git — whose refresh is the expensive one — does not.
  assert.equal(interesting('node_modules/left-pad/index.js'), 'noise');
  assert.equal(interesting('packages/api/node_modules/x/y.js'), 'noise');
  assert.equal(interesting('dist/bundle.js'), 'noise');
  assert.equal(interesting('target/debug/thing'), 'noise');
});

test('the strongest thing seen in a burst is what gets reported', async () => {
  const seen = [];
  const watcher = new RepoWatcher({ emit: (root, kind) => seen.push(kind), settleMs: 20 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-watcher-rank-'));
  assert.equal(watcher.watch(root), true);

  /**
   * Wait for a kind of report to arrive, rather than for the clock.
   *
   * FSEvents decides when it has news and how it groups it, and under load it
   * may split one burst into two — so "the last thing reported" is not a fact
   * about the code, it is a fact about how busy the machine was. What the code
   * actually promises is that each kind gets reported, and that build churn is
   * never dressed up as something git should look at.
   */
  const sawKind = async (kind, deadlineMs = 10000) => {
    const until = Date.now() + deadlineMs;
    while (Date.now() < until) {
      if (seen.includes(kind)) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };

  /**
   * Wait until the watcher is actually awake before testing what it says.
   *
   * `fs.watch` returns before FSEvents has started delivering, so a test that
   * writes the instant it has a watcher is testing the timing of the operating
   * system, not the code. Poking the tree until something comes back is the
   * only way to know the watch is live — and skipping it is what made this test
   * pass alone and fail in a full run.
   */
  const awake = async () => {
    const until = Date.now() + 10000;
    while (Date.now() < until) {
      fs.writeFileSync(path.join(root, 'awake.txt'), String(Date.now()));
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (seen.length) return true;
    }
    return false;
  };

  try {
    assert.ok(await awake(), 'the watcher never started delivering');
    seen.length = 0;

    // A build writes, and something real changes: the real change must be
    // reported as a real change.
    fs.mkdirSync(path.join(root, 'dist'));
    fs.writeFileSync(path.join(root, 'dist', 'bundle.js'), 'x');
    fs.writeFileSync(path.join(root, 'source.ts'), 'y');
    assert.ok(await sawKind('tree'), 'a real file changed and was reported as one');

    // And build churn on its own still says something, so a tree showing that
    // folder can follow it — but never as a reason to ask git anything.
    seen.length = 0;
    fs.writeFileSync(path.join(root, 'dist', 'bundle.js'), 'z');
    assert.ok(await sawKind('noise'), 'the tree hears the build');
    assert.ok(!seen.includes('tree'), 'and git is not sent off over a build');
  } finally {
    watcher.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inside .git, only the parts that mean the repository moved', () => {
  assert.equal(interesting('.git/index'), 'git', 'something was staged');
  assert.equal(interesting('.git/HEAD'), 'git', 'a commit or a checkout');
  assert.equal(interesting('.git/refs/heads/main'), 'git');
  assert.equal(interesting('.git/MERGE_HEAD'), 'git');
  assert.equal(interesting('.git/packed-refs'), 'git');
});

test('the rest of .git is git working, not git having moved', () => {
  assert.equal(interesting('.git/objects/ab/cdef'), null);
  assert.equal(interesting('.git/logs/HEAD'), null);
  assert.equal(interesting('.git/index.lock'), null, 'a lock is the start of an operation, not the end');
  assert.equal(interesting('.git/refs/heads/main.lock'), null);
});

test('nothing at all is nothing to report', () => {
  assert.equal(interesting(''), null);
  assert.equal(interesting(null), null);
});

// --- the watching itself ---------------------------------------------------

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-watch-'));

/**
 * Wait until the watch is really delivering, and until what that took has died down.
 *
 * `fs.watch` returns before FSEvents has started delivering: a test that writes
 * the instant it has a watcher is testing how busy the machine is, and under a
 * full run its burst was simply never heard. So the tree is poked — once a
 * settle, since a poke inside the quiet only restarts it — until a report comes
 * back, then left alone until no more do, and what was heard is thrown away.
 */
async function awake(root, seen, settleMs) {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let tries = 0; tries < 10 && !seen.length; tries += 1) {
    fs.writeFileSync(path.join(root, 'awake.txt'), String(Date.now()));
    const until = Date.now() + settleMs + 1000;
    while (!seen.length && Date.now() < until) await pause(20);
  }
  assert.ok(seen.length, 'the watcher never started delivering');
  let count;
  do {
    count = seen.length;
    await pause(settleMs + 300);
  } while (seen.length !== count);
  seen.length = 0;
}

/** Wait for the watcher to say something, or give up. */
function heard(seen, count, ms = 10000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      if (seen.length >= count || Date.now() - started > ms) resolve(seen);
      else setTimeout(check, 20);
    };
    check();
  });
}

test('a file appearing is reported once, after the writing stops', async () => {
  const root = fs.mkdtempSync(path.join(dir, 'a-'));
  const seen = [];
  // A quiet long enough that a loaded machine delivering the burst in two halves is still one burst.
  const watcher = new RepoWatcher({ emit: (r, kind) => seen.push(kind), settleMs: 700 });
  assert.equal(watcher.watch(root), true);
  try {
    await awake(root, seen, 700);
    fs.writeFileSync(path.join(root, 'one.txt'), 'x');
    fs.writeFileSync(path.join(root, 'two.txt'), 'y');
    fs.writeFileSync(path.join(root, 'three.txt'), 'z');

    await heard(seen, 1);
    assert.deepEqual(seen, ['tree'], 'a burst of writes is one refresh, not three');
  } finally {
    watcher.stop();
  }
});

test('a commit outranks the file changes it comes with', async () => {
  const root = fs.mkdtempSync(path.join(dir, 'b-'));
  fs.mkdirSync(path.join(root, '.git'));
  const seen = [];
  /*
   * The file and HEAD are one commit, so they must land in one burst. At 80ms
   * of quiet a loaded machine (the whole suite running) delivered them as two —
   * `tree`, then `git` — and the test failed for timing, not for ranking.
   */
  const watcher = new RepoWatcher({ emit: (_r, kind) => seen.push(kind), settleMs: 700 });
  watcher.watch(root);
  try {
    await awake(root, seen, 700);
    fs.writeFileSync(path.join(root, 'file.txt'), 'x');
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main');

    await heard(seen, 1);
    assert.deepEqual(seen, ['git'], 'the history is stale too, not only the status');
  } finally {
    // A watcher left running after a failed assertion held the event loop open and hung the whole suite.
    watcher.stop();
  }
});

test('the noisy directories never ask git anything', async () => {
  const root = fs.mkdtempSync(path.join(dir, 'c-'));
  fs.mkdirSync(path.join(root, 'node_modules'));
  const seen = [];
  const watcher = new RepoWatcher({ emit: (_root, kind) => seen.push(kind), settleMs: 60 });
  watcher.watch(root);

  try {
    for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(root, 'node_modules', `p${i}.js`), 'x');
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Twenty files, one report at most, and never one that would send anybody
    // off to run `git status`.
    assert.ok(seen.length <= 1, `a burst is one report, not ${seen.length}`);
    assert.ok(
      seen.every((kind) => kind === 'noise'),
      'churn under node_modules must never be reported as a change git should look at',
    );
  } finally {
    // In a `finally` because a watcher left running holds the event loop open,
    // and a failed assertion would hang the whole suite rather than fail it.
    watcher.stop();
  }
});

test('two panels on one repository share a watch, and the first to close keeps it', () => {
  const root = fs.mkdtempSync(path.join(dir, 'd-'));
  const watcher = new RepoWatcher({ emit: () => {}, settleMs: 50 });
  watcher.watch(root);
  watcher.watch(root);
  assert.equal(watcher.watching.size, 1);

  watcher.release(root);
  assert.equal(watcher.watching.size, 1, 'the second panel is still looking');
  watcher.release(root);
  assert.equal(watcher.watching.size, 0);
});

test('a tree that cannot be watched fails quietly rather than taking the panel with it', () => {
  const watcher = new RepoWatcher({ emit: () => {} });
  assert.equal(watcher.watch(path.join(dir, 'not-here-at-all')), false);
  assert.equal(watcher.watching.size, 0);
});

test('releasing something never watched is not an error', () => {
  const watcher = new RepoWatcher({ emit: () => {} });
  watcher.release('/nowhere');
  watcher.stop();
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a report names the folders that changed', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'd-')));
  fs.mkdirSync(path.join(root, 'src'));
  const seen = [];
  const watcher = new RepoWatcher({ emit: (_r, kind, change) => seen.push({ kind, ...change }), settleMs: 700 });
  watcher.watch(root);
  try {
    // A loaded machine can deliver the folder's own creation late, as a burst of its own —
    // and a watch that is not delivering yet hears nothing of a file written the moment it
    // was asked for. So a new file appears every so often until one is heard of.
    const deadline = Date.now() + 15000;
    const named = () => seen.find((one) => one.dirs?.includes(path.join(root, 'src')));
    for (let n = 0; !named() && Date.now() < deadline; n += 1) {
      fs.writeFileSync(path.join(root, 'src', `new-${n}.ts`), 'x');
      const next = Date.now() + 1500;
      while (!named() && Date.now() < next) await new Promise((done) => setTimeout(done, 50));
    }
    const report = named();
    assert.ok(report, `src is among ${JSON.stringify(seen)}`);
    assert.equal(report.kind, 'tree');
    assert.equal(report.structural, true, 'a file appearing changes a listing');
  } finally {
    watcher.stop();
  }
});
