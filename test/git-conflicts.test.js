'use strict';

/*
 * A merge stopped on conflicts in a working copy, fixed from the Git panel —
 * against real git, with Claude played by a script.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const git = require('../electron/git');
const { LocalConflicts } = require('../electron/git-conflicts');

const sh = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

/** main and feature both changed one line; feature is merged into main and stops. */
function conflicted() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-conflicts-'));
  sh(root, 'init', '-q');
  sh(root, 'config', 'user.name', 'T');
  sh(root, 'config', 'user.email', 't@t');
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: red; }\n');
  fs.writeFileSync(path.join(root, 'NOTES.md'), 'Title\n=======\n\ntext\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'base');
  sh(root, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: blue; }\n');
  sh(root, 'commit', '-qam', 'blue');
  sh(root, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: green; }\n');
  fs.writeFileSync(path.join(root, 'NOTES.md'), 'Title\n=======\n\nmore text\n');
  sh(root, 'commit', '-qam', 'green');
  try {
    sh(root, 'merge', '--no-edit', 'feature');
  } catch {
    // Stops on the conflict, as it should.
  }
  return root;
}

function script(...answers) {
  const runs = [];
  return {
    runs,
    run: async (options) => {
      runs.push(options);
      const answer = answers.shift();
      if (!answer) throw new Error('no scripted answer');
      return { ok: true, text: '', stderr: '', toolUses: 2, denials: [], limits: [], costUsd: 0, ...(await answer(options)) };
    },
  };
}

const plan = { cause: 'Both sides changed the colour.', summary: 'Keep blue.', files: [{ path: 'a.scss', approach: 'THEIRS', what: 'green vs blue', proposal: 'blue' }], risks: '' };

test('a merge in progress is reported with the files in conflict, and a Markdown heading is not one', async () => {
  const root = conflicted();
  const status = await git.status(root);
  assert.ok(status.merge, 'the merge is seen');
  assert.match(status.merge.message, /Merge branch 'feature'/);
  assert.deepEqual(status.merge.conflicted, ['a.scss']);
  // Added with its markers still in: git calls it resolved, the panel does not.
  sh(root, 'add', 'a.scss');
  const added = await git.status(root);
  assert.deepEqual(added.merge.conflicted, ['a.scss']);
  assert.equal(added.files.find((file) => file.path === 'a.scss').markers, true);
  sh(root, 'merge', '--abort');
  assert.equal((await git.status(root)).merge, null, 'no merge, nothing reported');
});

test('fix conflicts: a proposal first, then the files resolved and staged, then the merge concluded', async () => {
  const root = conflicted();
  const claude = script(
    async () => ({ structured: plan }),
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.scss'), '.a { color: blue; }\n');
      return { structured: { resolved: true, summary: 'Kept blue.' } };
    },
  );
  const fixer = new LocalConflicts({ claude: () => claude });

  const analyzed = await fixer.analyze(root);
  assert.equal(analyzed.step, 'PROPOSED');
  assert.match(analyzed.plan.cause, /colour/);
  assert.equal(claude.runs[0].disallowedTools.includes('Edit'), true, 'analysis cannot edit');
  assert.match(fs.readFileSync(path.join(root, 'a.scss'), 'utf8'), /^<{7}/m, 'analysis changed nothing');

  const resolved = await fixer.resolve(root);
  assert.equal(resolved.step, 'RESOLVED');
  assert.ok(claude.runs[1].disallowedTools.some((rule) => /git commit/.test(rule)), 'resolving cannot commit');
  const status = await git.status(root);
  assert.deepEqual(status.merge.conflicted, []);
  assert.equal(status.files.find((file) => file.path === 'a.scss').staged, true, 'left staged to be looked at');
  assert.ok(status.merge, 'and not committed');

  await fixer.conclude(root);
  assert.equal((await git.status(root)).merge, null);
  assert.equal(sh(root, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'a merge commit');
});

test('a resolution that leaves a marker stages nothing, and conclude refuses while anything is in conflict', async () => {
  const root = conflicted();
  const fixer = new LocalConflicts({ claude: () => script(async () => ({ structured: plan }), async () => ({ structured: { resolved: true, summary: 'says so' } })) });
  await fixer.analyze(root);
  await assert.rejects(fixer.resolve(root), /markers are still in a\.scss/);
  assert.equal(fixer.job(root).step, 'PROPOSED', 'back to the proposal');
  await assert.rejects(fixer.conclude(root), /still have conflicts/);
  assert.ok((await git.status(root)).merge, 'the merge is still there to fix');
});

/** A repository whose merge of `feature` into main stops, built by `shape(root, commit)`. */
function repoWith(shape) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-conflicts-'));
  sh(root, 'init', '-q');
  sh(root, 'config', 'user.name', 'T');
  sh(root, 'config', 'user.email', 't@t');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  shape({ root, write, git: (...args) => sh(root, ...args) });
  try {
    sh(root, 'merge', '--no-edit', 'feature');
  } catch {
    // Stops on the conflict.
  }
  return root;
}

const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');

test('a file fixed by hand and not added is not a conflict, and concluding adds it — and only it', async () => {
  const root = repoWith(({ write, git }) => {
    write('a.scss', 'red\n');
    write('mine.txt', 'mine\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('a.scss', 'blue\n');
    git('commit', '-qam', 'blue');
    git('checkout', '-q', 'main');
    write('a.scss', 'green\n');
    git('commit', '-qam', 'green');
    // Somebody's own work, nothing to do with the merge.
    write('mine.txt', 'mine, edited\n');
  });
  fs.writeFileSync(path.join(root, 'a.scss'), 'blue and green\n');
  const status = await git.status(root);
  assert.deepEqual(status.merge.conflicted, [], 'no markers left: not a conflict');
  assert.deepEqual(status.merge.settled, ['a.scss']);

  await new LocalConflicts({ claude: () => null }).conclude(root);
  assert.equal((await git.status(root)).merge, null);
  assert.equal(sh(root, 'show', 'HEAD:a.scss'), 'blue and green');
  assert.equal(sh(root, 'show', 'HEAD:mine.txt'), 'mine', 'the unrelated edit is not in the merge commit');
  assert.equal(read(root, 'mine.txt'), 'mine, edited\n', 'and it is still there, uncommitted');
});

test('deleted on one side, changed on the other: a conflict with no markers, resolved by a decision', async () => {
  const root = repoWith(({ write, git }) => {
    write('old.ts', 'export const x = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    git('rm', '-q', 'old.ts');
    git('commit', '-qm', 'drop old');
    git('checkout', '-q', 'main');
    write('old.ts', 'export const x = 2;\n');
    git('commit', '-qam', 'change old');
  });
  const status = await git.status(root);
  assert.deepEqual(status.merge.conflicted, ['old.ts']);
  const claude = script(
    async ({ prompt }) => {
      assert.match(prompt, /old\.ts \(.*borró/, 'the analysis is told what kind of conflict it is');
      return { structured: { cause: 'one side deleted it', summary: 'delete it', files: [{ path: 'old.ts', approach: 'THEIRS', what: '', proposal: 'delete' }] } };
    },
    async ({ cwd }) => {
      fs.rmSync(path.join(cwd, 'old.ts'));
      return { structured: { resolved: true, summary: 'Deleted, as the feature wanted.' } };
    },
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await fixer.resolve(root);
  await fixer.conclude(root);
  assert.throws(() => sh(root, 'show', 'HEAD:old.ts'), 'the deletion is what was committed');
});

test('what Claude touches besides the conflict is staged with it; the person\'s own changes are not', async () => {
  const root = repoWith(({ write, git }) => {
    write('src/a b.ts', 'import { x } from "./x";\nx(1);\n');
    write('src/x.ts', 'export const x = (n) => n;\n');
    write('notes.txt', 'n\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('src/a b.ts', 'import { x } from "./x";\nx(2);\n');
    git('commit', '-qam', 'two');
    git('checkout', '-q', 'main');
    write('src/a b.ts', 'import { x } from "./x";\nx(3);\n');
    git('commit', '-qam', 'three');
    write('notes.txt', 'n, mine\n');
  });
  assert.deepEqual((await git.status(root)).merge.conflicted, ['src/a b.ts'], 'a path with a space in it');
  const claude = script(
    async () => ({ structured: plan }),
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'src/a b.ts'), 'import { x } from "./x";\nx(2 + 3);\n');
      fs.writeFileSync(path.join(cwd, 'src/x.ts'), 'export const x = (n: number) => n;\n');
      return { structured: { resolved: true, summary: 'Both, and typed x.' } };
    },
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  const done = await fixer.resolve(root);
  assert.deepEqual(done.touched, ['src/x.ts']);
  const files = (await git.status(root)).files;
  assert.equal(files.find((file) => file.path === 'src/x.ts').staged, true);
  assert.equal(files.find((file) => file.path === 'notes.txt').staged, false, 'not theirs to stage');
});

test('the steps refuse what does not make sense: no merge, nothing in conflict, a different merge, no Claude', async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'git-conflicts-'));
  sh(plain, 'init', '-q');
  const fixer = new LocalConflicts({ claude: () => script(async () => ({ structured: plan })) });
  await assert.rejects(fixer.analyze(plain), /No merge is in progress/);

  const root = conflicted();
  await assert.rejects(new LocalConflicts({ claude: () => null }).analyze(root), /Claude is not available/);
  await assert.rejects(fixer.resolve(root), /no proposal/);
  await fixer.analyze(root);
  // The merge is abandoned and another one started: the proposal was about something else.
  sh(root, 'merge', '--abort');
  sh(root, 'checkout', '-qb', 'other', 'feature');
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: pink; }\n');
  sh(root, 'commit', '-qam', 'pink');
  sh(root, 'checkout', '-q', 'main');
  try {
    sh(root, 'merge', '--no-edit', 'other');
  } catch {
    // Stops.
  }
  await assert.rejects(fixer.resolve(root), /different merge/);

  const clean = repoWith(({ write, git }) => {
    write('a', '1\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('b', '2\n');
    git('add', '.');
    git('commit', '-qm', 'b');
    git('checkout', '-q', 'main');
    write('c', '3\n');
    git('add', '.');
    git('commit', '-qm', 'c');
  });
  // That one merged by itself; a merge stopped with --no-commit has nothing in conflict.
  assert.equal((await git.status(clean)).merge, null);
});

test('a cancelled or failed run says so and leaves the merge as it was', async () => {
  const root = conflicted();
  const fixer = new LocalConflicts({
    claude: () => ({ run: async () => ({ ok: false, cancelled: true, stderr: '', toolUses: 0, denials: [], limits: [] }) }),
  });
  await assert.rejects(fixer.analyze(root), /Cancelled/);
  assert.equal(fixer.job(root).step, 'FAILED');
  assert.equal(fixer.job(root).busy, false);
  assert.match(read(root, 'a.scss'), /^<{7}/m);
});

const binary = (text) => Buffer.concat([Buffer.from(text), Buffer.from([0, 1, 2, 3])]);

function binaryConflict() {
  return repoWith(({ write, git }) => {
    write('logo.png', binary('base'));
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('logo.png', binary('feature'));
    git('commit', '-qam', 'feature logo');
    git('checkout', '-q', 'main');
    write('logo.png', binary('main'));
    git('commit', '-qam', 'main logo');
  });
}

test('a binary git could not merge is a conflict, not "fixed by hand": concluding does not commit our side unasked', async () => {
  const root = binaryConflict();
  const status = await git.status(root);
  assert.deepEqual(status.merge.conflicted, ['logo.png'], 'before, it was listed as settled and concluding staged it');
  assert.equal(status.files.find((file) => file.path === 'logo.png').undecided, 'binary');
  await assert.rejects(new LocalConflicts({ claude: () => null }).conclude(root), /still have conflicts: logo\.png/);
  // Replaced by somebody (here: the incoming side, feature's, copied over it) — that is a decision, and settled.
  fs.writeFileSync(path.join(root, 'logo.png'), binary('feature'));
  assert.deepEqual((await git.status(root)).merge.settled, ['logo.png']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a binary conflict is settled by the tool on the side the proposal chose, and the merge concludes', async () => {
  const root = binaryConflict();
  const claude = script(async ({ prompt }) => {
    assert.match(prompt, /logo\.png \(binario/);
    return { structured: { cause: 'both redrew it', summary: 'take main', files: [{ path: 'logo.png', approach: 'OURS', what: '', proposal: 'ours' }] } };
  });
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  const resolved = await fixer.resolve(root);
  assert.equal(claude.runs.length, 1, 'nothing to edit: no second run');
  assert.deepEqual(resolved.resolved, ['logo.png']);
  await fixer.conclude(root);
  assert.ok(execFileSync('git', ['show', 'HEAD:logo.png'], { cwd: root }).equals(binary('main')), 'ours (main, where the merge runs) as proposed');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a binary conflict the proposal left open asks for a side, then takes the one the run chose', async () => {
  const root = binaryConflict();
  const claude = script(
    async () => ({ structured: { cause: 'both redrew it', summary: '', files: [{ path: 'logo.png', approach: 'MANUAL', what: '', proposal: 'ask' }] } }),
    async () => ({ structured: { resolved: true, summary: 'nothing chosen' } }),
    async () => ({ structured: { resolved: true, summary: 'feature logo', sides: [{ path: 'logo.png', side: 'THEIRS' }] } }),
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await assert.rejects(fixer.resolve(root), /logo\.png cannot be merged line by line, and no side was chosen/);
  await fixer.resolve(root, { note: 'the feature logo' });
  await fixer.conclude(root);
  assert.ok(execFileSync('git', ['show', 'HEAD:logo.png'], { cwd: root }).equals(binary('feature')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('a submodule both sides moved: a conflict, settled at the chosen commit without touching its checkout', async () => {
  const root = repoWith(({ write, git }) => {
    write('README', 'x\n');
    git('add', '.');
    git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},lib`);
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    git('update-index', '--cacheinfo', `160000,${'b'.repeat(40)},lib`);
    git('commit', '-qm', 'feature bump');
    git('checkout', '-q', 'main');
    git('update-index', '--cacheinfo', `160000,${'c'.repeat(40)},lib`);
    git('commit', '-qm', 'main bump');
  });
  const status = await git.status(root);
  assert.deepEqual(status.merge.conflicted, ['lib']);
  assert.equal(status.files.find((file) => file.path === 'lib').undecided, 'submodule');
  const claude = script(async () => ({ structured: { cause: 'both bumped it', summary: '', files: [{ path: 'lib', approach: 'THEIRS', what: '', proposal: 'feature' }] } }));
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await fixer.resolve(root);
  await fixer.conclude(root);
  assert.match(sh(root, 'ls-tree', 'HEAD', 'lib'), /^160000 commit b{40}\tlib$/);
  fs.rmSync(root, { recursive: true, force: true });
});

/*
 * The Git panel's list of files in conflict said only their names, so a
 * binary, a submodule or a file a side deleted looked like markers to edit.
 * Each now carries a chip, from what status already knows. The function is
 * lifted from the component as it ships.
 */
function conflictKindFromPanel() {
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'GitPanel.tsx'), 'utf8');
  const at = source.indexOf('function conflictKind(');
  assert.ok(at >= 0, 'the panel no longer defines conflictKind');
  const end = source.indexOf('\n}\n', at);
  const js = ts.transpileModule(source.slice(at, end + 2), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  return new Function(`${js}; return conflictKind;`)();
}

test('the Git panel names each kind of conflict that has no markers', async () => {
  const conflictKind = conflictKindFromPanel();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-conflicts-kinds-'));
  try {
    sh(root, 'init', '-q');
    fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(root, 'gone.txt'), 'x\n');
    sh(root, 'add', '.');
    sh(root, 'commit', '-qm', 'base');
    sh(root, 'checkout', '-qb', 'feature');
    sh(root, 'mv', 'a.txt', 'feat.txt');
    fs.writeFileSync(path.join(root, 'gone.txt'), 'changed\n');
    sh(root, 'commit', '-qam', 'feature');
    sh(root, 'checkout', '-q', 'main');
    sh(root, 'mv', 'a.txt', 'main.txt');
    sh(root, 'rm', '-q', 'gone.txt');
    sh(root, 'commit', '-qm', 'main');
    try {
      sh(root, 'merge', '--no-edit', 'feature');
    } catch {
      // Stops, as it should.
    }
    const status = await git.status(root);
    const kind = (name) => conflictKind(status.files.find((one) => one.path === name))?.[0] ?? null;
    assert.deepStrictEqual([...status.merge.conflicted].sort(), ['a.txt', 'feat.txt', 'gone.txt', 'main.txt']);
    assert.strictEqual(kind('a.txt'), 'gone on both sides');
    assert.strictEqual(kind('feat.txt'), 'only on one side');
    assert.strictEqual(kind('main.txt'), 'only on one side');
    assert.strictEqual(kind('gone.txt'), 'deleted on one side');
    assert.strictEqual(conflictKind({ undecided: 'binary' })[0], 'binary');
    assert.strictEqual(conflictKind({ undecided: 'submodule' })[0], 'submodule');
    assert.strictEqual(conflictKind({ unmerged: 'UU' }), null, 'markers to edit: no chip');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/*
 * Renamed differently on each side: one file under three unmerged names. In
 * the person's own checkout git's CONFLICT lines are gone (the merge ran in
 * their terminal), so the three names were three unrelated "deleted on one
 * side" files, and per-name choices could keep the file twice. They are
 * asked of `merge-tree` again and grouped, as in the reviewer's copy.
 */
function renameRename() {
  return repoWith(({ write, git }) => {
    write('a.txt', Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    git('mv', 'a.txt', 'b.txt');
    git('commit', '-qm', 'feature renames to b');
    git('checkout', '-q', 'main');
    git('mv', 'a.txt', 'c.txt');
    git('commit', '-qm', 'main renames to c');
  });
}

const tree = (root) => execFileSync('git', ['ls-tree', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);

test('renamed differently on each side: the analysis is told it is one file, and one side settles all three names', async () => {
  const root = renameRename();
  const claude = script(async ({ prompt }) => {
    assert.match(prompt, /a\.txt pasó a c\.txt en esta rama y a b\.txt en lo mergeado/, 'the three names tied together');
    return { structured: { cause: 'renamed twice', summary: 'feature name', files: ['a.txt', 'b.txt', 'c.txt'].map((one) => ({ path: one, approach: 'THEIRS', what: '', proposal: 'b.txt' })) } };
  });
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await fixer.resolve(root);
  assert.equal(claude.runs.length, 1, 'nothing to edit: no second run');
  await fixer.conclude(root);
  assert.deepEqual(tree(root), ['b.txt'], 'the file once, under the incoming name');
  fs.rmSync(root, { recursive: true, force: true });
});

test('renamed differently on each side, sides that disagree per name: asked once for the group, never kept twice', async () => {
  const root = renameRename();
  const claude = script(
    async () => ({ structured: { cause: 'renamed twice', summary: '', files: [{ path: 'b.txt', approach: 'THEIRS' }, { path: 'c.txt', approach: 'OURS' }, { path: 'a.txt', approach: 'MANUAL' }] } }),
    async ({ prompt }) => {
      assert.match(prompt, /c\.txt \(renamed\)/);
      return { structured: { resolved: true, summary: 'nothing chosen' } };
    },
    async () => ({ structured: { resolved: true, summary: 'main name', sides: [{ path: 'c.txt', side: 'OURS' }] } }),
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await assert.rejects(fixer.resolve(root), /a\.txt \(renamed to c\.txt on this branch and to b\.txt in feature\)/);
  await fixer.resolve(root, { note: 'keep the main name' });
  await fixer.conclude(root);
  assert.deepEqual(tree(root), ['c.txt']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a resolution is reviewed file by file before concluding: each side\'s diff, who decided, what Claude said it did', async () => {
  const root = conflicted();
  const claude = script(
    async () => ({ structured: plan }),
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.scss'), '.a { color: blue; }\n');
      return { structured: { resolved: true, summary: 'Kept blue.', decisions: [{ path: 'a.scss', did: 'Took the feature\'s blue.' }] } };
    },
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  const resolved = await fixer.resolve(root);
  const [file] = resolved.files;
  assert.equal(file.path, 'a.scss');
  assert.equal(file.by, 'model');
  assert.equal(file.did, 'Took the feature\'s blue.');
  assert.equal(file.sameAs, 'theirs', 'silently one side is said');
  assert.match(file.vsOurs, /-\.a \{ color: green; \}/);
  assert.match(file.vsOurs, /\+\.a \{ color: blue; \}/);
  assert.deepEqual(file.lines.ours, { added: 1, removed: 1 });
  assert.equal(fixer.job(root).files.length, 1, 'the panel reads it');
});

test('one file sent back with a note: redone and staged again, what Claude touched besides it put back, the person\'s work kept', async () => {
  const root = repoWith(({ write, git }) => {
    write('a.txt', 'base\n');
    write('other.txt', 'other\n');
    write('mine.txt', 'mine\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('a.txt', 'feature\n');
    git('commit', '-qam', 'feature');
    git('checkout', '-q', 'main');
    write('a.txt', 'main\n');
    git('commit', '-qam', 'main');
    write('mine.txt', 'mine, edited\n');
  });
  const plan2 = { cause: 'both', summary: 'combine', files: [{ path: 'a.txt', approach: 'COMBINE', what: '', proposal: 'both lines' }], risks: '' };
  const claude = script(
    async () => ({ structured: plan2 }),
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.txt'), 'main\n');
      return { structured: { resolved: true, summary: 'Kept main.', decisions: [{ path: 'a.txt', did: 'Kept main only.' }] } };
    },
    async ({ cwd, prompt }) => {
      assert.match(prompt, /merge en curso/, 'told it is the person\'s checkout, not a copy');
      assert.match(prompt, /both lines too/, 'the note');
      assert.match(prompt, /Kept main only/, 'what it did before');
      fs.writeFileSync(path.join(cwd, 'a.txt'), 'main\nfeature\n');
      fs.writeFileSync(path.join(cwd, 'other.txt'), 'meddled\n');
      fs.writeFileSync(path.join(cwd, 'mine.txt'), 'meddled\n');
      return { structured: { resolved: true, summary: 'Both lines now.' } };
    },
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await fixer.resolve(root);
  await assert.rejects(fixer.redoFile(root, { path: 'a.txt', note: '' }), /Say what is wrong/);
  await assert.rejects(fixer.redoFile(root, { path: 'mine.txt', note: 'x' }), /not one of the files in conflict/);
  const redone = await fixer.redoFile(root, { path: 'a.txt', note: 'Keep the feature line, both lines too.' });
  assert.equal(redone.busy, false);
  assert.equal(sh(root, 'show', ':a.txt'), 'main\nfeature', 'staged as redone');
  assert.equal(fs.readFileSync(path.join(root, 'other.txt'), 'utf8'), 'other\n', 'what Claude touched besides it is put back');
  assert.equal(fs.readFileSync(path.join(root, 'mine.txt'), 'utf8'), 'mine, edited\n', 'the person\'s own change is as they left it');
  const [file] = redone.files;
  assert.equal(file.redone, 'Keep the feature line, both lines too.');
  assert.equal(file.did, 'Both lines now.');
  assert.equal(file.sameAs, null);
  await fixer.conclude(root);
  assert.equal(sh(root, 'show', 'HEAD:a.txt'), 'main\nfeature');
});

test('a redo that goes wrong leaves the file and its staged version exactly as they were', async () => {
  const root = conflicted();
  const claude = script(
    async () => ({ structured: plan }),
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.scss'), '.a { color: blue; }\n');
      return { structured: { resolved: true, summary: 'Kept blue.' } };
    },
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.scss'), '<<<<<<< HEAD\n.a { color: green; }\n=======\n.a { color: blue; }\n>>>>>>> feature\n');
      return { structured: { resolved: true, summary: 'oops' } };
    },
    async () => ({ structured: { resolved: true, summary: 'nothing' } }),
    async () => ({ ok: false, cancelled: true }),
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await fixer.resolve(root);
  const staged = sh(root, 'ls-files', '-s', 'a.scss');
  await assert.rejects(fixer.redoFile(root, { path: 'a.scss', note: 'make it teal' }), /Conflict markers are in a\.scss again/);
  assert.equal(fs.readFileSync(path.join(root, 'a.scss'), 'utf8'), '.a { color: blue; }\n');
  assert.equal(sh(root, 'ls-files', '-s', 'a.scss'), staged);
  assert.equal(fixer.job(root).step, 'RESOLVED', 'the resolution is still there to conclude');
  assert.match(fixer.job(root).error, /markers/);
  await assert.rejects(fixer.redoFile(root, { path: 'a.scss', note: 'make it teal' }), /left a\.scss as it was/);
  await assert.rejects(fixer.redoFile(root, { path: 'a.scss', note: 'make it teal' }), /Cancelled; a\.scss is as it was/);
  assert.equal(sh(root, 'ls-files', '-s', 'a.scss'), staged);
  await fixer.conclude(root);
  assert.equal(sh(root, 'show', 'HEAD:a.scss'), '.a { color: blue; }');
});

test('a file with no markers is redone by a side: the tool takes it, staged', async () => {
  const root = repoWith(({ write, git }) => {
    write('old.ts', 'export const x = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    git('rm', '-q', 'old.ts');
    git('commit', '-qm', 'drop old');
    git('checkout', '-q', 'main');
    write('old.ts', 'export const x = 2;\n');
    git('commit', '-qam', 'change old');
  });
  const claude = script(
    async () => ({ structured: { cause: 'one side deleted it', summary: 'keep it', files: [{ path: 'old.ts', approach: 'OURS', what: '', proposal: 'keep' }] } }),
    // Resolving runs no model: the tool keeps the proposal's side.
    async () => ({ structured: { resolved: true, summary: 'Deleted it, as asked.', sides: [{ path: 'old.ts', side: 'THEIRS' }] } }),
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  const resolved = await fixer.resolve(root);
  assert.equal(resolved.files[0].by, 'tool');
  assert.equal(resolved.files[0].side, 'OURS');
  const redone = await fixer.redoFile(root, { path: 'old.ts', note: 'It should go, the feature removed it on purpose.' });
  assert.equal(redone.files[0].side, 'THEIRS');
  assert.equal(redone.files[0].sameAs, 'theirs');
  assert.ok(!fs.existsSync(path.join(root, 'old.ts')));
  await fixer.conclude(root);
  assert.throws(() => sh(root, 'show', 'HEAD:old.ts'));
});

test('the Git panel shows each resolved file with who decided, a side it silently kept, and a way to send it back', () => {
  const ts = require('typescript');
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'GitPanel.tsx'), 'utf8');
  const at = source.indexOf('export function ResolvedFile(');
  assert.ok(at >= 0, 'the panel no longer defines ResolvedFile');
  const end = source.indexOf('\n}\n', at);
  const js = ts.transpileModule(source.slice(at, end + 2).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React } }).outputText;
  const ResolvedFile = new Function('React', 'useState', 'Patch', `${js}; return ResolvedFile;`)(React, React.useState, () => null);
  const file = { path: 'a.scss', kind: 'text', by: 'model', side: null, did: 'Took the feature\'s blue.', redone: 'make it blue', sameAs: 'theirs', vsOurs: '-green\n+blue\n', vsTheirs: '', truncated: false, lines: { ours: { added: 1, removed: 1 }, theirs: { added: 0, removed: 0 } } };
  const out = renderToStaticMarkup(React.createElement(ResolvedFile, { file, incoming: 'feature', onRedo: async () => true }));
  assert.match(out, /a\.scss/);
  assert.match(out, /Claude merged it/);
  assert.match(out, /same as feature/);
  assert.match(out, /Took the feature&#x27;s blue\./);
  assert.match(out, /redone/);
  assert.match(out, /Against this branch \+1 −1/);
  assert.match(out, /Send back to Claude…/);
  const tool = renderToStaticMarkup(React.createElement(ResolvedFile, { file: { ...file, by: 'tool', side: 'OURS', did: null, redone: null, sameAs: 'ours' }, incoming: 'feature', onRedo: async () => true }));
  assert.match(tool, /Kept this branch as the proposal said/);
});

test('a resolved file edited by hand afterwards: the review is read again from disk, and Conclude takes the edit', async () => {
  const root = conflicted();
  const claude = script(
    async () => ({ structured: plan }),
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.scss'), '.a { color: blue; }\n');
      return { structured: { resolved: true, summary: 'Kept blue.', decisions: [{ path: 'a.scss', did: 'Took blue.' }] } };
    },
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await fixer.resolve(root);
  const same = await fixer.fresh(root);
  assert.equal(same.files[0].edited, undefined, 'nothing changed: the review is the one worked out');
  assert.equal(same.files[0].sameAs, 'theirs');
  // By hand, in an editor, not staged.
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: teal; }\n');
  const after = await fixer.fresh(root);
  const [file] = after.files;
  assert.equal(file.edited, true);
  assert.equal(file.unstaged, true);
  assert.equal(file.markers, false);
  assert.equal(file.sameAs, null, 'no longer one side');
  assert.match(file.vsOurs, /\+\.a \{ color: teal; \}/, 'the diff is what is on disk now');
  assert.equal(file.did, 'Took blue.', 'what Claude did stays said');
  // Markers typed back in: Conclude refuses rather than commit them.
  fs.writeFileSync(path.join(root, 'a.scss'), '<<<<<<< HEAD\n.a { color: teal; }\n=======\nx\n>>>>>>> feature\n');
  assert.equal((await fixer.fresh(root)).files[0].markers, true);
  await assert.rejects(fixer.conclude(root), /Conflict markers are in a\.scss again/);
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: teal; }\n');
  await fixer.conclude(root);
  assert.equal(sh(root, 'show', 'HEAD:a.scss'), '.a { color: teal; }', 'the hand edit is in the merge commit');
  assert.equal(sh(root, 'status', '--porcelain'), '', 'nothing left behind');
});

test('files Claude creates during a redo are listed apart: removed with one button or kept; the person\'s own untracked files are not', async () => {
  const root = conflicted();
  fs.writeFileSync(path.join(root, 'my-notes.txt'), 'mine\n');
  const claude = script(
    async () => ({ structured: plan }),
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.scss'), '.a { color: blue; }\n');
      return { structured: { resolved: true, summary: 'Kept blue.' } };
    },
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.scss'), '.a { color: navy; }\n');
      fs.mkdirSync(path.join(cwd, 'tmp'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'tmp', 'scratch.js'), 'x\n');
      fs.writeFileSync(path.join(cwd, 'helper.scss'), 'y\n');
      return { structured: { resolved: true, summary: 'Navy.' } };
    },
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.scss'), '.a { color: black; }\n');
      fs.writeFileSync(path.join(cwd, 'again.txt'), 'z\n');
      return { structured: { resolved: true, summary: 'Black.' } };
    },
  );
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await fixer.resolve(root);
  const redone = await fixer.redoFile(root, { path: 'a.scss', note: 'navy please' });
  assert.deepEqual([...redone.created].sort(), ['helper.scss', 'tmp/scratch.js']);
  assert.deepEqual(redone.strays, [], 'the person\'s untracked file is not Claude\'s');
  // One picked: only it goes.
  const one = await fixer.removeCreated(root, { paths: ['tmp/scratch.js', 'my-notes.txt'] });
  assert.ok(!fs.existsSync(path.join(root, 'tmp', 'scratch.js')));
  assert.ok(fs.existsSync(path.join(root, 'my-notes.txt')), 'not listed, never removed');
  assert.deepEqual(one.created, ['helper.scss']);
  // A second redo adds to the list; Keep clears it and removes nothing.
  const again = await fixer.redoFile(root, { path: 'a.scss', note: 'black' });
  assert.deepEqual(again.created, ['helper.scss', 'again.txt']);
  // One the person added meanwhile is theirs now.
  sh(root, 'add', 'again.txt');
  const rest = await fixer.removeCreated(root);
  assert.ok(!fs.existsSync(path.join(root, 'helper.scss')));
  assert.ok(fs.existsSync(path.join(root, 'again.txt')), 'staged since: kept');
  assert.deepEqual(rest.created, ['again.txt']);
  assert.deepEqual(fixer.keepCreated(root).created, []);
  assert.ok(fs.existsSync(path.join(root, 'again.txt')));
});

test('the Git panel lists the files Claude created with Remove and Keep, and says a file was edited by hand', () => {
  const ts = require('typescript');
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'GitPanel.tsx'), 'utf8');
  const lift = (name) => {
    const at = source.indexOf(`export function ${name}(`);
    assert.ok(at >= 0, `the panel no longer defines ${name}`);
    const end = source.indexOf('\n}\n', at);
    return ts.transpileModule(source.slice(at, end + 2).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React } }).outputText;
  };
  const CreatedFiles = new Function('React', `${lift('CreatedFiles')}; return CreatedFiles;`)(React);
  const out = renderToStaticMarkup(React.createElement(CreatedFiles, { created: ['tmp/x.js', 'y.scss'], run: async () => true }));
  assert.match(out, /2 new files/);
  assert.match(out, /tmp\/x\.js, y\.scss/);
  assert.match(out, /Remove them/);
  assert.match(out, /Keep them/);
  const ResolvedFile = new Function('React', 'useState', 'Patch', `${lift('ResolvedFile')}; return ResolvedFile;`)(React, React.useState, () => null);
  const file = { path: 'a.scss', kind: 'text', by: 'model', side: null, did: null, redone: null, sameAs: null, vsOurs: '', vsTheirs: '', truncated: false, lines: { ours: null, theirs: null }, edited: true, unstaged: true, markers: false };
  assert.match(renderToStaticMarkup(React.createElement(ResolvedFile, { file, incoming: 'feature', onRedo: async () => true })), /edited by hand, not staged/);
  assert.match(renderToStaticMarkup(React.createElement(ResolvedFile, { file: { ...file, markers: true }, incoming: 'feature', onRedo: async () => true })), /markers in it/);
});

test('Conclude takes a resolved file edited by hand even with no resolution in memory (a restart, or resolved by hand), and nothing unrelated', async () => {
  const root = conflicted();
  // Resolved and added by hand (or by a resolution a restart forgot), then edited again.
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: blue; }\n');
  sh(root, 'add', 'a.scss');
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: teal; }\n');
  // Somebody's own change to a file the merge does not touch: not the merge's.
  fs.writeFileSync(path.join(root, 'NOTES.md'), 'Title\n=======\n\nmy own notes\n');
  const fresh = new LocalConflicts({ claude: () => null });
  // Markers typed back into it: refused before anything is staged.
  fs.writeFileSync(path.join(root, 'a.scss'), '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> feature\n');
  await assert.rejects(fresh.conclude(root), /a\.scss/);
  assert.equal(sh(root, 'show', ':a.scss'), '.a { color: blue; }', 'the staged resolution is as it was');
  fs.writeFileSync(path.join(root, 'a.scss'), '.a { color: teal; }\n');
  await fresh.conclude(root);
  assert.equal(sh(root, 'show', 'HEAD:a.scss'), '.a { color: teal; }', 'the edit is in the merge commit');
  assert.equal(sh(root, 'rev-list', '--no-walk', '--count', 'HEAD^@'), '2', 'a merge commit');
  assert.equal(sh(root, 'status', '--porcelain'), 'M NOTES.md', 'the unrelated change stays out of it');
});

test('a local resolution that leaves a JSON both sides parsed unparsable is not staged', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-conflicts-json-'));
  sh(root, 'init', '-q');
  sh(root, 'config', 'user.name', 'T');
  sh(root, 'config', 'user.email', 't@t');
  fs.writeFileSync(path.join(root, 'conf.json'), '{\n  "name": "base"\n}\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'base');
  sh(root, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(root, 'conf.json'), '{\n  "name": "feature"\n}\n');
  sh(root, 'commit', '-qam', 'feature');
  sh(root, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(root, 'conf.json'), '{\n  "name": "main"\n}\n');
  sh(root, 'commit', '-qam', 'main');
  try {
    sh(root, 'merge', '--no-edit', 'feature');
  } catch {
    // Stops on the conflict.
  }
  const jsonPlan = { cause: 'c', summary: 's', files: [{ path: 'conf.json', approach: 'COMBINE', what: '', proposal: 'both' }], risks: '' };
  const claude = script(async () => ({ structured: jsonPlan }), async ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, 'conf.json'), '{\n  "name": "main",\n  "alias": "feature",\n}\n');
    return { structured: { resolved: true, summary: 'both' } };
  });
  const fixer = new LocalConflicts({ claude: () => claude });
  await fixer.analyze(root);
  await assert.rejects(fixer.resolve(root), /conf\.json \(.+\) — no longer parses after the resolution, though both sides did\. Nothing was staged/);
  assert.equal(fixer.job(root).step, 'PROPOSED');
  assert.match(sh(root, 'ls-files', '-u'), /conf\.json/, 'still unmerged in the index: nothing staged');
  fs.rmSync(root, { recursive: true, force: true });
});

test('the Git panel does not offer Conclude while a resolved file has markers typed back in, and says why', () => {
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'GitPanel.tsx'), 'utf8');
  const at = source.indexOf('export function concludeRefusal(');
  assert.ok(at >= 0, 'the panel no longer defines concludeRefusal');
  const end = source.indexOf('\n}\n', at);
  const js = ts.transpileModule(source.slice(at, end + 2).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  const concludeRefusal = new Function(`${js}; return concludeRefusal;`)();
  assert.strictEqual(concludeRefusal([{ path: 'a.txt', markers: false }]), null);
  assert.strictEqual(concludeRefusal(undefined), null);
  assert.match(concludeRefusal([{ path: 'a.txt', markers: true }, { path: 'b.txt' }]), /markers are in a\.txt again: fix it first/);
  // The button uses it, and the proposal's own file cards replace the plain list (each file said once, with its kind).
  assert.match(source, /disabled=\{Boolean\(refusal\)\}/);
  assert.match(source, /conflicted\.length > 0 && !proposing/);
});

test('the Git panel clears a refusal once the merge moves on, not only at the next button press', () => {
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'GitPanel.tsx'), 'utf8');
  const at = source.indexOf('export function conflictStamp(');
  assert.ok(at >= 0, 'the panel no longer defines conflictStamp');
  const end = source.indexOf('\n}\n', at);
  const js = ts.transpileModule(source.slice(at, end + 2).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  const conflictStamp = new Function(`${js}; return conflictStamp;`)();
  const job = { step: 'PROPOSED', busy: false, lines: ['a'], resolved: [] };
  const base = conflictStamp(job, ['a.txt'], '');
  assert.strictEqual(conflictStamp({ ...job, lines: ['a', 'b'], busy: true }, ['a.txt'], ''), base, 'progress lines alone are not a new state');
  assert.notStrictEqual(conflictStamp({ ...job, step: 'RESOLVED' }, ['a.txt'], ''), base);
  assert.notStrictEqual(conflictStamp(job, [], ''), base, 'a file staged by hand');
  assert.notStrictEqual(conflictStamp(job, ['a.txt'], 'a.txt:M /1'), base, 'a resolved file edited');
  assert.notStrictEqual(conflictStamp(null, ['a.txt'], ''), base);
  // The error is set after the run's refresh and dropped when the stamp moves.
  assert.match(source, /if \(failed\) setError\(failed\)/);
  assert.match(source, /else if \(errorAt !== stamp\) \{\s*setError\(null\)/);
});

test('the person\'s own checkout: analyze, resolve and redo never commit, push, reset, abort or move HEAD — only Conclude commits', async () => {
  // Text (Claude edits it) and a deleted-on-one-side file (the shared settleSides/takeSide from conflict-merge.js takes it).
  const root = repoWith(({ write, git }) => {
    write('a.txt', 'base\n');
    write('old.ts', 'export const x = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feature');
    write('a.txt', 'feature\n');
    git('rm', '-q', 'old.ts');
    git('commit', '-qam', 'feature');
    git('checkout', '-q', 'main');
    write('a.txt', 'main\n');
    write('old.ts', 'export const x = 2;\n');
    git('commit', '-qam', 'main');
  });
  const head = sh(root, 'rev-parse', 'HEAD');
  const mergeHead = sh(root, 'rev-parse', 'MERGE_HEAD');
  const claude = script(
    async () => ({ structured: { cause: 'both', summary: 'combine', files: [{ path: 'a.txt', approach: 'COMBINE', what: '', proposal: 'both' }, { path: 'old.ts', approach: 'OURS', what: '', proposal: 'keep' }] } }),
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.txt'), 'main\nfeature\n');
      return { structured: { resolved: true, summary: 'both' } };
    },
    async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'a.txt'), 'feature\nmain\n');
      return { structured: { resolved: true, summary: 'the other order' } };
    },
    async () => ({ structured: { resolved: true, summary: 'Deleted it.', sides: [{ path: 'old.ts', side: 'THEIRS' }] } }),
  );
  const seen = [];
  const real = git.run;
  git.run = (cwd, args, ...rest) => {
    seen.push(args);
    return real(cwd, args, ...rest);
  };
  try {
    const fixer = new LocalConflicts({ claude: () => claude });
    await fixer.analyze(root);
    await fixer.resolve(root);
    await fixer.redoFile(root, { path: 'a.txt', note: 'feature first' });
    await fixer.redoFile(root, { path: 'old.ts', note: 'it goes' });
    const forbidden = seen.filter(([verb, ...rest]) =>
      ['commit', 'push', 'reset', 'rebase', 'stash', 'clean', 'switch', 'update-ref', 'pull', 'fetch'].includes(verb) ||
      (verb === 'merge' && rest.length > 0) ||
      (verb === 'checkout' && !rest.includes('--')));
    assert.ok(seen.some(([verb]) => verb === 'rm') && seen.some(([verb]) => verb === 'checkout'), 'the shared side-taking ran here (and was watched)');
    assert.deepEqual(forbidden, [], 'nothing that commits, aborts or moves the branch');
    assert.equal(sh(root, 'rev-parse', 'HEAD'), head, 'HEAD where the person left it');
    assert.equal(sh(root, 'rev-parse', 'MERGE_HEAD'), mergeHead, 'the merge still in progress');
    // What Claude may run itself in the person's checkout: none of those either.
    for (const rule of ['git commit', 'git push', 'git reset', 'git merge', 'git checkout', 'git add', 'git rm', 'git stash', 'git restore']) {
      for (const one of claude.runs.slice(1)) assert.ok(one.disallowedTools.some((denied) => denied.startsWith(`Bash(${rule}`)), `${rule} is denied to the run`);
    }
    // Conclude, the person's own button, is the one commit.
    seen.length = 0;
    await fixer.conclude(root);
    assert.deepEqual(seen.filter(([verb]) => verb === 'commit').length, 1);
  } finally {
    git.run = real;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
