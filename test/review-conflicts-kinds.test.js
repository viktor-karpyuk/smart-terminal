'use strict';

/*
 * Conflicts with nothing to edit line by line — a binary file, a submodule both
 * sides moved, a file one side deleted — and conflicts too big to read whole:
 * on real repositories, with the model played by a script. What used to happen:
 * a binary went into the merge as whatever side git left (ours) whatever the
 * proposal said, a submodule stopped the commit with git's "does not have a
 * commit checked out", and a conflicted file over 4 MB passed the marker check.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ReviewGit } = require('../electron/review-git');
const { Activity } = require('../electron/review-engine');
const { ConflictResolver } = require('../electron/review-conflicts');
const { hasConflictMarkers } = require('../electron/git');

for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' })) process.env[name] = value;

const sh = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 }).toString().trim();

/**
 * origin with a base, a feature branch and main shaped by the caller, a clone,
 * and a resolver whose model answers `plan` to the analysis and `resolve(cwd,
 * prompt)` to the resolution.
 */
function world(t, { base, feature, main, plan, resolve = () => ({ resolved: true, summary: 'done' }) }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-conflict-kinds-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(origin);
  sh(origin, 'init', '-q', '--bare');
  const seed = path.join(root, 'seed');
  sh(root, 'clone', '-q', origin, seed);
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
    fs.writeFileSync(path.join(seed, file), data);
  };
  const git = (...args) => sh(seed, ...args);
  base({ write, git });
  git('commit', '-qm', 'base');
  git('push', '-q', 'origin', 'HEAD:main');
  git('checkout', '-qb', 'feature');
  feature({ write, git });
  git('commit', '-qm', 'feature');
  git('push', '-q', 'origin', 'feature');
  git('checkout', '-q', 'main');
  main({ write, git });
  git('commit', '-qm', 'main');
  git('push', '-q', 'origin', 'main');
  const local = path.join(root, 'local');
  sh(root, 'clone', '-q', origin, local);

  const prefs = new Map();
  const pr = { id: 7, state: 'OPEN', sourceBranch: 'feature', targetBranch: 'main', title: 'Feature', headSha: '' };
  const store = { pref: (key) => prefs.get(key) ?? null, setPref: (key, value) => (value == null ? prefs.delete(key) : prefs.set(key, value)), setConflicts: () => {}, pr: () => pr };
  const repo = { id: 'r1', name: 'app', localPath: local, checkCommand: '' };
  const engine = {
    activity: new Activity(() => {}),
    requireRepo: () => repo,
    requireClone: () => {},
    prOrThrow: () => pr,
    inClone: (_dir, fn) => fn(),
    changed: () => {},
    checkConflicts: async () => null,
  };
  const prompts = [];
  const claude = {
    run: async ({ cwd, prompt, schema }) => {
      prompts.push(prompt);
      if (schema?.properties?.resolved) return { ok: true, structured: await resolve(cwd, prompt) };
      return { ok: true, structured: plan };
    },
  };
  const resolver = new ConflictResolver({ store, git: new ReviewGit(), claude, engine, scratch: path.join(root, 'scratch'), language: () => 'English' });
  const committed = (spec) => sh(resolver.dirFor(repo, 7), 'show', spec);
  return { root, origin, seed, local, pr, resolver, prompts, committed, dir: () => resolver.dirFor(repo, 7) };
}

const binary = (text) => Buffer.concat([Buffer.from(text), Buffer.from([0, 1, 2, 3])]);

function binaryWorld(t, approach, resolve) {
  return world(t, {
    base: ({ write, git }) => {
      write('logo.png', binary('base'));
      git('add', '.');
    },
    feature: ({ write, git }) => {
      write('logo.png', binary('feature'));
      git('add', '.');
    },
    main: ({ write, git }) => {
      write('logo.png', binary('main'));
      git('add', '.');
    },
    plan: { cause: 'Both redrew the logo.', summary: 'Keep main\'s logo.', files: [{ path: 'logo.png', approach, what: '', proposal: 'the new one' }] },
    resolve,
  });
}

test('a binary file: the side the proposal chose is the one committed, not whatever git left', async (t) => {
  let asked = 0;
  const w = binaryWorld(t, 'THEIRS', () => {
    asked += 1;
    return { resolved: true, summary: 'nothing to do' };
  });
  const proposed = await w.resolver.analyze('r1', 7);
  assert.deepStrictEqual(proposed.kinds, { 'logo.png': 'binary' }, 'the card can tell it apart');
  assert.match(w.prompts[0], /logo\.png \(binario/, 'the analysis is told it cannot be combined');
  assert.match(w.prompts[0], /CONFLICT \(content\): Merge conflict in logo\.png/, 'and what git said');
  const resolved = await w.resolver.resolve('r1', 7);
  assert.strictEqual(resolved.state, 'RESOLVED');
  assert.strictEqual(asked, 0, 'nothing for the model to edit: no run paid for');
  const blob = execFileSync('git', ['show', `${resolved.sha}:logo.png`], { cwd: w.dir() });
  assert.ok(blob.equals(binary('main')), 'the target\'s logo, as proposed — before, the branch\'s went in silently');
});

test('a binary file the proposal left open: a side chosen from the note, or a clear refusal', async (t) => {
  let side = null;
  const w = binaryWorld(t, 'MANUAL', (_cwd, prompt) => {
    assert.match(prompt, /HAY QUE ELEGIR UN LADO[\s\S]*logo\.png \(binary\)/);
    return side ? { resolved: true, summary: 'kept ours', sides: [{ path: 'logo.png', side }] } : { resolved: true, summary: 'edited around it' };
  });
  await w.resolver.analyze('r1', 7);
  await assert.rejects(w.resolver.resolve('r1', 7), /logo\.png \(binary\) cannot be merged line by line, and no side was chosen\. Say in the note/);
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'PROPOSED', 'back to the proposal, where the note is');
  assert.match(after.error, /no side was chosen/);
  side = 'OURS';
  const resolved = await w.resolver.resolve('r1', 7, { note: 'keep the branch logo' });
  const blob = execFileSync('git', ['show', `${resolved.sha}:logo.png`], { cwd: w.dir() });
  assert.ok(blob.equals(binary('feature')));
});

test('a submodule both sides moved: committed at the chosen side\'s commit, where `git add -A` used to fail', async (t) => {
  const shas = {};
  const w = world(t, {
    base: ({ write, git }) => {
      write('README', 'x\n');
      git('add', '.');
      shas.base = 'a'.repeat(40);
      git('update-index', '--add', '--cacheinfo', `160000,${shas.base},vendor/lib`);
    },
    feature: ({ git }) => git('update-index', '--cacheinfo', `160000,${'b'.repeat(40)},vendor/lib`),
    main: ({ git }) => git('update-index', '--cacheinfo', `160000,${'c'.repeat(40)},vendor/lib`),
    plan: { cause: 'Both bumped the library.', summary: '', files: [{ path: 'vendor/lib', approach: 'MANUAL', what: '', proposal: 'pick one' }] },
    resolve: () => ({ resolved: true, summary: 'main\'s bump', sides: [{ path: 'vendor/lib', side: 'THEIRS' }] }),
  });
  const proposed = await w.resolver.analyze('r1', 7);
  assert.strictEqual(proposed.kinds['vendor/lib'], 'submodule');
  const resolved = await w.resolver.resolve('r1', 7);
  assert.strictEqual(resolved.state, 'RESOLVED');
  assert.match(sh(w.dir(), 'ls-tree', resolved.sha, 'vendor/lib'), /^160000 commit c{40}\tvendor\/lib$/);
});

test('deleted on one side, changed on the other: the proposal\'s side is kept exactly, deletion included', async (t) => {
  const w = world(t, {
    base: ({ write, git }) => {
      write('old.js', 'module.exports = 1;\n');
      write('keep.js', 'ok\n');
      git('add', '.');
    },
    feature: ({ write, git }) => {
      write('old.js', 'module.exports = 2;\n');
      git('add', '.');
    },
    main: ({ git }) => git('rm', '-q', 'old.js'),
    plan: { cause: 'main removed old.js.', summary: 'Drop it.', files: [{ path: 'old.js', approach: 'THEIRS', what: '', proposal: 'gone' }] },
  });
  const proposed = await w.resolver.analyze('r1', 7);
  assert.strictEqual(proposed.kinds['old.js'], 'deleted');
  assert.match(w.prompts[0], /CONFLICT \(modify\/delete\)/);
  const resolved = await w.resolver.resolve('r1', 7);
  assert.doesNotMatch(sh(w.dir(), 'ls-tree', '--name-only', resolved.sha), /old\.js/, 'git left the branch\'s copy in the tree; the proposal said gone');
});

test('a conflicted file over 4 MB with its markers left in is not committed', async (t) => {
  const big = (word) => `${'filler line\n'.repeat(400000)}${word}\n`;
  const w = world(t, {
    base: ({ write, git }) => {
      write('lock.json', big('base'));
      git('add', '.');
    },
    feature: ({ write, git }) => {
      write('lock.json', big('feature'));
      git('add', '.');
    },
    main: ({ write, git }) => {
      write('lock.json', big('main'));
      git('add', '.');
    },
    plan: { cause: 'Both regenerated it.', summary: '', files: [{ path: 'lock.json', approach: 'COMBINE', what: '', proposal: 'both' }] },
    // The model says it is done and leaves the markers where they are.
    resolve: () => ({ resolved: true, summary: 'done' }),
  });
  const proposed = await w.resolver.analyze('r1', 7);
  assert.strictEqual(proposed.kinds['lock.json'], 'text', 'its markers are found, so it is not taken for a binary');
  await assert.rejects(w.resolver.resolve('r1', 7), /Conflict markers are still in lock\.json/);
});

test('hundreds of conflicted files: every one is named, the history only for the first ones', async (t) => {
  const many = Array.from({ length: 75 }, (_, i) => `f${String(i).padStart(3, '0')}.txt`);
  const w = world(t, {
    base: ({ write, git }) => {
      for (const file of many) write(file, 'base\n');
      git('add', '.');
    },
    feature: ({ write, git }) => {
      for (const file of many) write(file, 'feature\n');
      git('add', '.');
    },
    main: ({ write, git }) => {
      for (const file of many) write(file, 'main\n');
      git('add', '.');
    },
    plan: { cause: 'All of them.', summary: '', files: [] },
  });
  const proposed = await w.resolver.analyze('r1', 7);
  assert.strictEqual(proposed.paths.length, 75);
  assert.strictEqual(proposed.plan.files.length, 75, 'every file is accounted for in the plan');
  const prompt = w.prompts[0];
  assert.match(prompt, /y 15 archivo\(s\) más/);
  assert.match(prompt, /f074\.txt/, 'the last one is still named');
  assert.strictEqual((prompt.match(/en la rama: /g) || []).length, 60, 'history for the first 60 only');
});

test('the marker check reads a large file to the end, a marker across two pieces included', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'markers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'big.txt');
  // The opening marker straddles the 4 MiB boundary of the first piece.
  const pad = 'x'.repeat(4 * 1024 * 1024 - 4 - 1) + '\n';
  fs.writeFileSync(file, `${pad}<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n`);
  assert.strictEqual(hasConflictMarkers(file), false, 'a status refresh still does not read it');
  assert.strictEqual(hasConflictMarkers(file, { deep: true }), true);
  fs.writeFileSync(file, `${pad}no markers here\n`);
  assert.strictEqual(hasConflictMarkers(file, { deep: true }), false);
});

/*
 * A file renamed differently on each side is one file under three unmerged
 * names (the old one at the base only, each new one on one side only). Read as
 * three files "deleted on one side", a proposal could keep the branch's name
 * for one and the target's for the other: the file went in twice.
 */
function renameWorld(t, files, resolve) {
  return world(t, {
    base: ({ write, git }) => {
      write('a.txt', 'one\ntwo\nthree\n');
      git('add', '.');
    },
    feature: ({ git }) => git('mv', 'a.txt', 'feat.txt'),
    main: ({ git }) => git('mv', 'a.txt', 'main.txt'),
    plan: { cause: 'Both renamed a.txt.', summary: 'One name.', files },
    resolve,
  });
}

const tree = (w, sha) => execFileSync('git', ['ls-tree', '--name-only', sha], { cwd: w.dir() }).toString().trim().split('\n').sort();

test('rename/rename: the three names are one file, and the side chosen for one is taken for all', async (t) => {
  let asked = 0;
  const w = renameWorld(t, [{ path: 'main.txt', approach: 'THEIRS', what: '', proposal: 'main\'s name' }], () => {
    asked += 1;
    return { resolved: true, summary: 'nothing' };
  });
  const proposed = await w.resolver.analyze('r1', 7);
  assert.deepStrictEqual(proposed.kinds, { 'a.txt': 'renamed', 'feat.txt': 'renamed', 'main.txt': 'renamed' });
  assert.match(w.prompts[0], /CONFLICT \(rename\/rename\): a\.txt renamed to feat\.txt in HEAD and to main\.txt in /);
  assert.match(w.prompts[0], /main\.txt \(renombrado distinto en cada lado/);
  const resolved = await w.resolver.resolve('r1', 7);
  assert.strictEqual(asked, 0, 'settled by the tool');
  assert.deepStrictEqual(tree(w, resolved.sha), ['main.txt'], 'one file, under main\'s name');
});

test('rename/rename with sides that disagree: refused, then one side from the run is taken for every name', async (t) => {
  let sides = [];
  const w = renameWorld(t, [
    { path: 'feat.txt', approach: 'OURS', what: '', proposal: 'keep' },
    { path: 'main.txt', approach: 'THEIRS', what: '', proposal: 'keep' },
  ], (_cwd, prompt) => {
    assert.match(prompt, /HAY QUE ELEGIR UN LADO[\s\S]*feat\.txt \(renamed\)/);
    return { resolved: true, summary: 'picked', sides };
  });
  await w.resolver.analyze('r1', 7);
  await assert.rejects(w.resolver.resolve('r1', 7), /^Error: a\.txt \(renamed to feat\.txt on the branch and to main\.txt on main\) cannot be merged line by line, and no side was chosen/);
  sides = [{ path: 'a.txt', side: 'OURS' }];
  const resolved = await w.resolver.resolve('r1', 7, { note: 'keep the branch name' });
  assert.deepStrictEqual(tree(w, resolved.sha), ['feat.txt']);
});

test('renamesOf reads rename/rename and rename/delete either way round', () => {
  const { renamesOf } = require('../electron/review-conflicts');
  assert.deepStrictEqual(renamesOf([
    'CONFLICT (rename/rename): a.txt renamed to b.txt in HEAD and to c.txt in origin/main.',
    'CONFLICT (rename/delete): x.js renamed to y.js in HEAD, but deleted in origin/main.',
    'CONFLICT (rename/delete): p.js renamed to q.js in origin/main, but deleted in HEAD.',
    'CONFLICT (content): Merge conflict in z.txt',
  ]), [
    { from: 'a.txt', ours: 'b.txt', theirs: 'c.txt' },
    { from: 'x.js', ours: 'y.js', theirs: null, deleted: 'THEIRS' },
    { from: 'p.js', ours: null, theirs: 'q.js', deleted: 'OURS' },
  ]);
});

test('a conflict no file shows (a directory split on one side, added to on the other): said as that, not "git merge failed"', async (t) => {
  const w = world(t, {
    base: ({ write, git }) => {
      write('d/a', '1\n');
      write('d/b', '2\n');
      git('add', '.');
    },
    feature: ({ write, git }) => {
      write('d/c', '3\n');
      git('add', '.');
    },
    main: ({ write, git }) => {
      git('rm', '-q', 'd/a', 'd/b');
      write('e/a', '1\n');
      write('f/b', '2\n');
      git('add', '.');
    },
    plan: { cause: '', summary: '', files: [] },
  });
  await assert.rejects(w.resolver.analyze('r1', 7), /a conflict no file shows[\s\S]*directory rename split[\s\S]*by hand, push, then check again/);
  assert.strictEqual(w.resolver.state('r1', 7).state, 'FAILED');
});

test('a rename/rename sent back alone: the side chosen is taken for every name, so the file is neither lost nor doubled', async (t) => {
  let sides = [];
  const w = renameWorld(t, [{ path: 'feat.txt', approach: 'OURS', what: '', proposal: 'branch name' }], () => ({ resolved: true, summary: 'the target\'s name', sides }));
  const proposed = await w.resolver.analyze('r1', 7);
  assert.deepStrictEqual(proposed.renames['feat.txt'], { from: 'a.txt', ours: 'feat.txt', theirs: 'main.txt' }, 'the names are kept together past the analysis');
  const resolved = await w.resolver.resolve('r1', 7);
  assert.deepStrictEqual(tree(w, resolved.sha), ['feat.txt']);
  // Sent back with the side named on one name only: before, only feat.txt was taken from main (gone) and main.txt never came — the file was lost.
  sides = [{ path: 'feat.txt', side: 'THEIRS' }];
  const redone = await w.resolver.redoFile('r1', 7, { path: 'feat.txt', note: 'keep main\'s name' });
  assert.deepStrictEqual(tree(w, redone.sha), ['main.txt'], 'one file, under the name the target gave it');
  assert.strictEqual(execFileSync('git', ['rev-list', '--parents', '-n', '1', redone.sha], { cwd: w.dir() }).toString().trim().split(' ').length, 3, 'still the merge commit');
  assert.ok(redone.files.filter((one) => one.redone).length >= 2, 'every name of the file is marked redone');
});

test('a rename/rename from a resolution stored before its names were kept is refused in words, not half redone', async (t) => {
  const w = renameWorld(t, [{ path: 'feat.txt', approach: 'OURS', what: '', proposal: 'branch name' }]);
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  const key = w.resolver.key('r1', 7);
  const stored = JSON.parse(w.resolver.store.pref(key));
  delete stored.renames;
  w.resolver.store.setPref(key, JSON.stringify(stored));
  await assert.rejects(w.resolver.redoFile('r1', 7, { path: 'feat.txt', note: 'main\'s name' }), /renamed differently on each side.*Resolve again/);
  assert.strictEqual(w.resolver.state('r1', 7).sha, resolved.sha, 'the resolution is untouched');
  assert.strictEqual(w.resolver.state('r1', 7).busy, false);
});
