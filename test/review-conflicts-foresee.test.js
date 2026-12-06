'use strict';

/*
 * Being ahead of conflicts.
 *
 * Two open pull requests into develop can each merge cleanly and still change
 * the same lines: the second to merge found out at its merge. They are now
 * foreseen in the clone (git merge-tree, no Claude, no network), shown on the
 * pull request and the board, and when one of them goes in the other says
 * "conflicts likely" until its own answer is renewed. A pull request that
 * starts conflicting is said once, with the files and where to click.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { ReviewGit } = require('../electron/review-git');
const { ReviewEngine } = require('../electron/review-engine');

const sh = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

/** main with a.txt and b.txt; x and y change a.txt's second line differently, z changes b.txt, w changes a.txt's last line only. */
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foresee-'));
  sh(dir, 'init', '-q');
  const write = (file, text) => fs.writeFileSync(path.join(dir, file), text);
  write('a.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
  write('b.txt', 'b\n');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-qm', 'base');
  const branch = (name, file, text) => {
    sh(dir, 'checkout', '-qb', name, 'main');
    write(file, text);
    sh(dir, 'commit', '-qam', name);
  };
  branch('x', 'a.txt', 'one\nTWO by x\nthree\nfour\nfive\nsix\nseven\n');
  branch('y', 'a.txt', 'one\nTWO by y\nthree\nfour\nfive\nsix\nseven\n');
  branch('z', 'b.txt', 'b by z\n');
  branch('w', 'a.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nSEVEN by w\n');
  sh(dir, 'checkout', '-q', 'main');
  const shas = Object.fromEntries(['main', 'x', 'y', 'z', 'w'].map((name) => [name, sh(dir, 'rev-parse', name)]));
  return { dir, shas };
}

test('git: the files a branch changes, and what the second would conflict on once the first merged', async () => {
  const { dir, shas } = repo();
  const git = new ReviewGit();
  assert.deepEqual(await git.branchFiles(dir, shas.main, shas.z), ['b.txt']);
  assert.deepEqual(await git.conflicts(dir, shas.main, shas.x), [], 'each merges cleanly alone');
  assert.deepEqual(await git.conflicts(dir, shas.main, shas.y), []);
  assert.deepEqual(await git.conflictsAfter(dir, shas.main, shas.x, shas.y), ['a.txt'], 'but not one after the other');
  assert.deepEqual(await git.conflictsAfter(dir, shas.main, shas.x, shas.w), [], 'the same file, other lines: clean');
  assert.strictEqual(await git.conflictsAfter(dir, shas.main, 'no-such', shas.y), null, 'could not tell is not clean');
  assert.equal(sh(dir, 'status', '--porcelain'), '', 'the clone is not touched');
  assert.equal(sh(dir, 'rev-parse', 'main'), shas.main);
});

/** An engine over the real clone with a store of plain rows. */
function engineOver(dir, rows, { notify = () => {} } = {}) {
  const engine = Object.create(ReviewEngine.prototype);
  const git = new ReviewGit();
  const calls = { after: 0, files: 0 };
  Object.assign(engine, {
    store: {
      prs: () => rows.filter((row) => row.state === 'OPEN'),
      pr: (_repoId, prId) => rows.find((row) => row.id === Number(prId)) ?? null,
    },
    git: {
      branchFiles: (...args) => { calls.files++; return git.branchFiles(...args); },
      conflictsAfter: (...args) => { calls.after++; return git.conflictsAfter(...args); },
    },
    requireRepo: () => ({ id: 'r', name: 'shop', localPath: dir }),
    predicted: new Map(),
    predictKept: new Map(),
    conflictsTold: new Map(),
    notify,
    emit: () => {},
  });
  return { engine, calls };
}

const row = (id, source, shas, extra = {}) => ({ id, state: 'OPEN', title: `PR ${id}`, author: 'ana', sourceBranch: source, targetBranch: 'main', headSha: shas[source], conflicts: [], conflictsShas: { target: shas.main, source: shas[source] }, ...extra });

test('open pull requests of one target that change the same lines are foreseen to conflict; others are not asked', async () => {
  const { dir, shas } = repo();
  const rows = [row(1, 'x', shas), row(2, 'y', shas), row(3, 'z', shas), row(4, 'w', shas)];
  const { engine, calls } = engineOver(dir, rows);
  await engine.predictConflicts('r');
  assert.deepEqual(engine.predictedOf('r', 1), [{ prId: 2, title: 'PR 2', author: 'ana', files: ['a.txt'], landed: false }]);
  assert.deepEqual(engine.predictedOf('r', 2).map((one) => one.prId), [1]);
  assert.deepEqual(engine.predictedOf('r', 3), [], 'no file in common: not a pair');
  assert.deepEqual(engine.predictedOf('r', 4), [], 'same file, other lines');
  // x–y, x–w, y–w overlap on a.txt; z overlaps nobody.
  assert.equal(calls.after, 3);
  // Nothing moved: nothing asked again.
  await engine.predictConflicts('r');
  assert.equal(calls.after, 3, 'kept per commit triple');
  assert.equal(calls.files, 4);
  // A pull request whose answer is about another target commit, or none, is left out until renewed.
  rows[1].conflictsShas = { target: 'f'.repeat(40), source: shas.y };
  await engine.predictConflicts('r');
  assert.deepEqual(engine.predictedOf('r', 1), []);
});

test('one already in conflict with the target goes second, and its own conflicts are not foreseen again', async () => {
  const { dir, shas } = repo();
  const rows = [row(1, 'x', shas, { conflicts: ['a.txt'] }), row(2, 'y', shas)];
  const { engine } = engineOver(dir, rows);
  await engine.predictConflicts('r');
  assert.deepEqual(engine.predictedOf('r', 2), [], 'what #1 would hit, it has already');
  rows[1].conflicts = ['other.txt'];
  await engine.predictConflicts('r');
  assert.deepEqual(engine.predictedOf('r', 2), [], 'both in conflict with the target: nothing to foresee');
});

test('after one of them merges, the other says it landed until the next sweep; starting to conflict is told once, naming it', async () => {
  const { dir, shas } = repo();
  const rows = [row(1, 'x', shas), row(2, 'y', shas)];
  const said = [];
  const { engine } = engineOver(dir, rows, { notify: (...args) => said.push(args) });
  await engine.predictConflicts('r');
  rows[0].state = 'MERGED';
  assert.equal(engine.predictedOf('r', 2)[0].landed, true);
  const repoRow = { id: 'r', name: 'shop' };
  const newShas = { target: 'a'.repeat(40), source: shas.y };
  engine.noteNewConflicts(repoRow, rows[1], ['a.txt'], newShas);
  assert.equal(said.length, 1);
  const [title, body, place] = said[0];
  assert.equal(title, 'Conflicts now · shop #2');
  assert.match(body, /#1 went into main: 1 file no longer merges into main — a\.txt\. Open it and press "Resolve the conflicts…"/);
  assert.deepEqual(place, { view: 'pr', repoId: 'r', prId: 2, focus: 'conflicts' }, 'opens on the conflict card');
  engine.noteNewConflicts(repoRow, rows[1], ['a.txt'], newShas);
  assert.equal(said.length, 1, 'said once, whichever check gets there');
  // Clean again, then conflicting again: news again.
  engine.noteNewConflicts(repoRow, rows[1], [], newShas);
  engine.noteNewConflicts(repoRow, rows[1], ['a.txt'], newShas);
  assert.equal(said.length, 2);
  // The next sweep: the merged one is not open, so it is no longer a pair.
  await engine.predictConflicts('r');
  assert.deepEqual(engine.predictedOf('r', 2), []);
});

test('only a change from a known clean answer is told, with its cause; many files are cut short', () => {
  const said = [];
  const engine = Object.create(ReviewEngine.prototype);
  Object.assign(engine, { predicted: new Map(), conflictsTold: new Map(), notify: (...args) => said.push(args), store: { pr: () => null } });
  const repoRow = { id: 'r', name: 'shop' };
  const base = { id: 5, state: 'OPEN', sourceBranch: 'feat', targetBranch: 'develop', conflictsShas: { target: 't1', source: 'abc1234' } };
  engine.noteNewConflicts(repoRow, { ...base, conflicts: null }, ['a'], { source: 'abc1234' });
  engine.noteNewConflicts(repoRow, { ...base, conflicts: ['a'] }, ['a', 'b'], { source: 'abc1234' });
  engine.noteNewConflicts(repoRow, { ...base, state: 'MERGED', conflicts: [] }, ['a'], { source: 'abc1234' });
  assert.equal(said.length, 0, 'a first answer, one already in conflict, or a closed pull request: the board says it');
  engine.noteNewConflicts(repoRow, { ...base, conflicts: [] }, ['1', '2', '3', '4', '5', '6', '7'], { source: 'abc1234', target: 't2' });
  assert.match(said[0][1], /^develop moved: 7 files no longer merge into develop — 1, 2, 3, 4, 5 and 2 more\./);
  engine.noteNewConflicts(repoRow, { ...base, id: 6, conflicts: [] }, ['a'], { source: 'def5678', target: 't1' });
  assert.match(said[1][1], /^New commits on feat: /);
});

const html = fs.readFileSync(path.join(__dirname, '..', 'extensions', 'code-review', 'panel.html'), 'utf8');
const source = /<script>([\s\S]*)<\/script>/.exec(html)[1];
function fromPanel(names) {
  const pieces = names.map((name) => {
    const at = source.search(new RegExp(`\\n  (?:var|function) ${name}\\b`));
    assert.ok(at >= 0, `the panel no longer defines ${name}`);
    const rest = source.slice(at + 1);
    const end = rest.slice(1).search(/\n  (?:var|function|\/\*\*|\/\*|\/\/|\$\(|host\.|draw\(\)|[A-Za-z$_][\w$]*\s*(?:=|\())/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  });
  const context = { state: {} };
  vm.createContext(context);
  vm.runInContext(pieces.join('\n'), context);
  return context;
}

test('the board and the pull request say which open pull requests it will conflict with, and when one went in', () => {
  const P = fromPanel(['esc', 'foreseenChip', 'foreseenHtml']);
  const pr = { id: 2, repoId: 'r', state: 'OPEN', targetBranch: 'develop' };
  const foreseen = [{ prId: 1, title: 'Checkout v2', files: ['a.txt', 'b.txt'], landed: false }];
  assert.match(P.foreseenChip({ pr, foreseen }), /clashes with #1</);
  assert.equal(P.foreseenChip({ pr, foreseen: [] }), '');
  assert.equal(P.foreseenChip({ pr: { ...pr, state: 'MERGED' }, foreseen }), '');
  const banner = P.foreseenHtml({ pr, foreseen });
  assert.match(banner, /Will conflict with another open pull request once either merges\./);
  assert.match(banner, /data-act="open-pr" data-repo="r" data-pr="1"/);
  assert.match(banner, /a\.txt, b\.txt/);
  assert.match(banner, /whichever merges into develop second/);
  const landed = [{ ...foreseen[0], landed: true }];
  assert.match(P.foreseenChip({ pr, foreseen: landed }), /badc[^>]*>Conflicts likely</);
  assert.match(P.foreseenHtml({ pr, foreseen: landed }), /banner bad[\s\S]*went into develop[\s\S]*went in</);
});

/** An engine over a scripted git: every branch changes the same file, nothing conflicts; each call counted. */
function stubEngine(rows, meta = {}) {
  const engine = Object.create(ReviewEngine.prototype);
  const calls = { after: 0, files: 0, saved: 0 };
  let release = null;
  Object.assign(engine, {
    store: {
      prs: () => rows.filter((one) => one.state === 'OPEN'),
      pr: (_repoId, prId) => rows.find((one) => one.id === Number(prId)) ?? null,
      foreseenKept: () => meta.pairs ?? {},
      setForeseenKept: (_repoId, pairs) => { calls.saved++; meta.pairs = JSON.parse(JSON.stringify(pairs)); },
    },
    git: {
      branchFiles: async () => { calls.files++; return ['package.json']; },
      conflictsAfter: async (_dir, _target, first, second) => {
        calls.after++;
        if (engine.hold) await new Promise((resolve) => { release = resolve; });
        return first === 'x1' && second === 'x2' ? ['package.json'] : [];
      },
    },
    requireRepo: () => ({ id: 'r', name: 'shop', localPath: '/clone' }),
    notify: () => {},
    emit: () => {},
  });
  return { engine, calls, release: () => release && release() };
}

const fake = (id, source) => ({ id, state: 'OPEN', title: `PR ${id}`, sourceBranch: `b${id}`, targetBranch: 'develop', headSha: source, conflicts: [], conflictsShas: { target: 't'.repeat(40), source } });

test('forty open pull requests touching one file: a dozen merge-trees a sweep, each branch read once, never asked twice', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => fake(i + 1, `s${i + 1}`));
  const { engine, calls } = stubEngine(rows);
  await engine.predictConflicts('r');
  assert.equal(calls.after, 12, 'bounded per sweep');
  assert.equal(calls.files, 40, 'one diff per branch');
  for (let sweep = 0; sweep < 70; sweep++) await engine.predictConflicts('r');
  assert.equal(calls.after, 40 * 39 / 2, 'every pair once, over sweeps');
  assert.equal(calls.files, 40, 'the changed files are not read again');
  await engine.predictConflicts('r');
  assert.equal(calls.after, 780, 'nothing moved: nothing asked');
});

test('two sweeps at once ask each pair once; the foreseen pairs survive a restart without a merge-tree', async () => {
  const rows = [fake(1, 'x1'), fake(2, 'x2')];
  const meta = {};
  const { engine, calls, release } = stubEngine(rows, meta);
  engine.hold = true;
  const one = engine.predictConflicts('r');
  const two = engine.predictConflicts('r');
  await new Promise((resolve) => setImmediate(resolve));
  engine.hold = false;
  release();
  await Promise.all([one, two]);
  // The second ask runs once more after the first, from the cache.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.after, 1, 'not asked twice by two sweeps at once');
  assert.deepEqual(engine.predictedOf('r', 2).map((o) => o.prId), [1]);
  assert.equal(calls.saved, 1, 'written once, when it changed');
  // A restart: a new engine over the same database.
  const after = stubEngine(rows, meta);
  await after.engine.predictConflicts('r');
  assert.deepEqual(after.engine.predictedOf('r', 2).map((o) => o.prId), [1], 'shown again at the first sweep');
  assert.equal(after.calls.after, 0, 'no merge-tree');
  assert.equal(after.calls.files, 0, 'no diff either');
  assert.equal(after.calls.saved, 0, 'nothing new to write');
});

test('a "Conflicts now" notification lands on the conflict card, once the pull request it names is drawn, and only once', () => {
  const P = fromPanel(['focusWanted']);
  let scrolled = 0;
  P.document = { getElementById: (id) => (id === 'conflicts-card' ? { scrollIntoView: () => { scrolled++; } } : null) };
  P.state.view = 'pr';
  P.state.repoId = 'r';
  P.state.prId = 2;
  P.state.focusOn = { repoId: 'r', prId: 2 };
  P.state.pr = { pr: { id: 1 }, repo: { id: 'r' } };
  P.focusWanted();
  assert.equal(scrolled, 0, 'the pull request before it is still drawn: wait');
  P.state.pr = { pr: { id: 2 }, repo: { id: 'r' } };
  P.focusWanted();
  assert.equal(scrolled, 1);
  P.focusWanted();
  assert.equal(scrolled, 1, 'a later redraw leaves the scroll alone');
  // The panel's navigate handler asks for it, on the Review tab.
  assert.match(source, /place\.focus === 'conflicts'[\s\S]{0,400}prTab = 'review'/);
});
