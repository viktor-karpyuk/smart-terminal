'use strict';

/**
 * The git verbs a panel can reach, against real repositories in a temp folder.
 *
 * What is tested is what a panel — possibly somebody else's extension — can
 * make git do with the strings it sends: a name that is an option, a file
 * that is not in the repository, a "branch" that is a refspec.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const git = require('../electron/git');

function repo({ commit = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-git-'));
  const sh = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 'test@example.com');
  sh('config', 'user.name', 'Test');
  sh('config', 'commit.gpgsign', 'false');
  if (commit) {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    sh('add', '.');
    sh('commit', '-q', '-m', 'first');
  }
  return { dir, sh };
}

test('a name that starts with a dash is refused, not handed to git as an option', async () => {
  const { dir, sh } = repo();
  const target = path.join(dir, 'clobbered');
  const listed = await git.commitFiles(dir, `--output=${target}`);
  assert.equal(listed.ok, false);
  assert.equal(fs.existsSync(target), false, 'git was not asked to write its output over a file');

  fs.writeFileSync(path.join(dir, 'a.txt'), 'uncommitted\n');
  const forced = await git.checkout(dir, '-f');
  assert.equal(forced.ok, false);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'uncommitted\n', 'what was not committed is still there');

  assert.equal((await git.rebase(dir, '--exec=touch pwned')).ok, false);
  assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
  assert.equal((await git.renameBranch(dir, '-f', 'main')).ok, false);
  assert.equal((await git.merge(dir, '--abort')).ok, false);
  assert.equal((await git.diff(dir, { sha: '--output=x' })).ok, false);
  assert.match(sh('status', '--short'), /a\.txt/);
});

test('the diff of an untracked file reads only inside the repository', async () => {
  const { dir } = repo();
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-out-')), 'secret');
  fs.writeFileSync(outside, 'do not read me\n');
  for (const file of [outside, path.relative(dir, outside)]) {
    const read = await git.diff(dir, { untracked: true, file });
    assert.equal(read.ok, false);
    assert.doesNotMatch(JSON.stringify(read), /do not read me/);
  }
  fs.writeFileSync(path.join(dir, 'new.txt'), 'mine\n');
  const own = await git.diff(dir, { untracked: true, file: 'new.txt' });
  assert.equal(own.ok, true);
  assert.match(own.patch, /\+mine/);
});

test('a push names a branch: a refspec that forces or deletes is refused', async () => {
  const { dir } = repo();
  for (const spec of ['+HEAD:refs/heads/main', ':main', '--force', 'a b']) {
    const pushed = await git.push(dir, { setUpstream: spec });
    assert.equal(pushed.ok, false, spec);
    assert.match(pushed.error, /not a name/);
  }
});

test('a renamed file is in its commit, and counted', async () => {
  const { dir, sh } = repo();
  sh('mv', 'a.txt', 'b.txt');
  const staged = await git.stat(dir, { staged: true });
  assert.ok(staged['b.txt'], 'the staged rename is counted under its new name');
  sh('commit', '-q', '-m', 'rename');
  const listed = await git.commitFiles(dir, 'HEAD');
  assert.deepEqual(listed.files.map((file) => file.path), ['b.txt']);
});

test('before the first commit a staged file can be read and taken back out', async () => {
  const { dir, sh } = repo({ commit: false });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  sh('add', 'a.txt');
  const read = await git.diff(dir, { file: 'a.txt' });
  assert.equal(read.ok, true);
  assert.match(read.patch, /\+one/);
  const out = await git.unstage(dir, ['a.txt']);
  assert.equal(out.ok, true, out.error);
  assert.match(sh('status', '--short'), /\?\? a\.txt/);
});

test('a rebase that stops on a conflict is seen, and can be given up or carried on', async () => {
  const { dir, sh } = repo();
  sh('checkout', '-q', '-b', 'topic');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'topic\n');
  sh('commit', '-q', '-am', 'topic change');
  sh('checkout', '-q', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n');
  sh('commit', '-q', '-am', 'main change');
  sh('checkout', '-q', 'topic');

  assert.equal((await git.status(dir)).operation, null);
  assert.equal((await git.rebase(dir, 'main')).ok, false);
  let status = await git.status(dir);
  assert.equal(status.operation.kind, 'rebase');
  assert.deepEqual(status.operation.conflicted, ['a.txt']);

  assert.equal((await git.abortOperation(dir)).ok, true);
  status = await git.status(dir);
  assert.equal(status.operation, null);
  assert.equal(status.branch, 'topic');

  await git.rebase(dir, 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'both\n');
  sh('add', 'a.txt');
  assert.deepEqual((await git.status(dir)).operation.conflicted, []);
  const on = await git.continueOperation(dir);
  assert.equal(on.ok, true, on.error);
  assert.equal((await git.status(dir)).operation, null);
  assert.match(sh('log', '--oneline'), /topic change/);
  assert.equal((await git.abortOperation(dir)).ok, false, 'nothing is in progress any more');
});

test('an amend is refused when the last commit is not the one that was shown', async () => {
  const { dir, sh } = repo();
  const shown = sh('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'second, by somebody else');
  const refused = await git.commit(dir, 'first, reworded', { amend: true, expect: shown });
  assert.equal(refused.ok, false);
  assert.match(sh('log', '-1', '--format=%s'), /second, by somebody else/);
  const fine = await git.commit(dir, 'second, reworded', { amend: true, expect: sh('rev-parse', 'HEAD').trim() });
  assert.equal(fine.ok, true, fine.error);
});

test('discard puts a changed file back, takes a new one away through what it is given, and stays in the repository', async () => {
  const { dir, sh } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  sh('add', 'a.txt');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed twice\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'never committed\n');
  fs.writeFileSync(path.join(dir, 'added.txt'), 'added, never committed\n');
  sh('add', 'added.txt');
  const trashed = [];
  const out = await git.discard(dir, ['a.txt', 'new.txt', 'added.txt'], { remove: async (full) => { trashed.push(path.basename(full)); fs.rmSync(full); } });
  assert.equal(out.ok, true, out.error);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\n');
  assert.deepEqual(trashed.sort(), ['added.txt', 'new.txt']);
  assert.equal(sh('status', '--short'), '');

  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-out-')), 'keep');
  fs.writeFileSync(outside, 'mine\n');
  assert.equal((await git.discard(dir, [outside, '--source=x'], { remove: async (full) => fs.rmSync(full) })).ok, false);
  assert.ok(fs.existsSync(outside));
});
