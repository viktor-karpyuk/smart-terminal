'use strict';

/*
 * The fix flow in a clone with several remotes — the owner's clones after the
 * move from Bitbucket to Forgejo keep the archived Bitbucket one, as `origin`
 * or under a name that sorts first — and what goes into a fix's commit when its
 * own test run wrote files. Real git in a temporary folder; the forges are
 * local bare repositories reached through `url.<path>.insteadOf`, so the
 * remotes carry real forge addresses.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {
  sqlite = null;
}
const skip = sqlite ? false : 'node:sqlite needs Node 22 or newer';

process.env.GIT_AUTHOR_NAME = 'Test';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = 'Test';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

require('../electron/review-claude').ClaudeRunner.prototype.run = async function realClaudeInATest(options) {
  throw new Error(`A test reached the real Claude CLI (kind: ${options?.kind}). Script it instead.`);
};

const { pickRemote, forgeRemoteOf, strayFiles, strayFilesIn } = require('../electron/review-fix');
const { ReviewGit } = require('../electron/review-git');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const FORGEJO_URL = 'https://git.example.com/team/app.git';
const BITBUCKET_URL = 'git@bitbucket.org:team/app.git';
const forgejoRepo = { name: 'App', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'app' };

test('pickRemote: the PR\'s live forge, whatever the names and their order', () => {
  const bb = { url: BITBUCKET_URL };
  const fj = { url: FORGEJO_URL };
  // origin is the archive, the live one beside it
  assert.equal(pickRemote([{ name: 'origin', ...bb }, { name: 'forgejo', ...fj }], forgejoRepo).name, 'forgejo');
  // no origin; the archive sorts and stands first
  assert.equal(pickRemote([{ name: 'archive', ...bb }, { name: 'bitbucket', ...bb }, { name: 'forgejo', ...fj }], forgejoRepo).name, 'forgejo');
  // the live one as origin, a mirror of it elsewhere named too: origin wins among matches
  assert.equal(pickRemote([{ name: 'a-mirror', ...fj }, { name: 'origin', ...fj }], forgejoRepo).name, 'origin');
  // SSH alias for the Forgejo host (not recognisable), the archive as origin: never the archive
  assert.equal(pickRemote([{ name: 'origin', url: 'bitbucket-work:team/app.git' }, { name: 'fj', url: 'forge-alias:team/app.git' }], forgejoRepo).name, 'fj');
  // two unknowns: the one ending in owner/slug
  assert.equal(pickRemote([{ name: 'a', url: 'forge-alias:someone/fork.git' }, { name: 'b', url: 'forge-alias:team/app.git' }, { name: 'c', url: BITBUCKET_URL }], forgejoRepo).name, 'b');
  // only the archive: nothing
  assert.equal(pickRemote([{ name: 'origin', ...bb }], forgejoRepo), null);
  // a Bitbucket repository still on Bitbucket, with a Forgejo mirror sorted first: its own remote
  const bbRepo = { name: 'App', provider: 'BITBUCKET', owner: 'team', slug: 'app' };
  assert.equal(pickRemote([{ name: 'a-forgejo', ...fj }, { name: 'old', ...bb }], bbRepo).name, 'old');
  // a local path (tests, a mirror on disk) as origin: still origin
  assert.equal(pickRemote([{ name: 'origin', url: '/tmp/x/origin.git' }], bbRepo).name, 'origin');
});

test('forgeRemoteOf: push URL with the clone\'s rewrites; a clone with only the archive is told how to add the live one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-remotes-'));
  const live = path.join(root, 'live.git');
  git(root, 'init', '--bare', live);
  const clone = path.join(root, 'clone');
  git(root, 'init', clone);
  git(clone, 'remote', 'add', 'archive', BITBUCKET_URL);
  const g = new ReviewGit({ resolvePath: async () => process.env.PATH });
  const repo = { ...forgejoRepo, localPath: clone };
  await assert.rejects(forgeRemoteOf(g, repo), (error) => /no remote on Forgejo for team\/app/.test(error.message)
    && /archive → git@bitbucket\.org:team\/app\.git/.test(error.message)
    && error.message.includes(`remote add forgejo https://git.example.com/team/app.git`));
  git(clone, 'remote', 'add', 'forgejo', FORGEJO_URL);
  git(clone, 'config', `url.${live}.insteadOf`, FORGEJO_URL);
  const got = await forgeRemoteOf(g, repo);
  assert.equal(got.name, 'forgejo');
  assert.equal(got.url, live, 'the URL a push really goes to, rewritten as the clone rewrites it');
  fs.rmSync(root, { recursive: true, force: true });
});

test('strayFiles: what a test run or build left is kept out, what the fix named or plainly wrote stays', () => {
  const changed = [
    { path: 'src/app.js', tracked: true },
    { path: 'src/helper.js', tracked: false },
    { path: 'coverage/lcov.info', tracked: false },
    { path: 'package-lock.json', tracked: true },
    { path: 'web/yarn.lock', tracked: true },
    { path: 'web/package.json', tracked: true },
    { path: 'src/app.js.orig', tracked: false },
    { path: 'test/__snapshots__/app.test.js.snap', tracked: true },
    { path: 'dist/bundle.js', tracked: true },
    { path: 'build/out.txt', tracked: false },
    { path: 'docs/new-guide.md', tracked: false },
    { path: 'web/dist/app.js', tracked: false },
    { path: 'src/main/java/app/build/Builder.java', tracked: false },
    { path: 'old.log', tracked: true, deleted: true },
  ];
  const out = strayFiles(changed, ['/w/ws/src/app.js', './docs/'], { ignored: ['dist/bundle.js'], dir: '/w/ws' });
  // The root lockfile follows web/package.json (a workspace), and a snapshot is a runner's on purpose: both kept, the snapshot said.
  assert.deepEqual(out.map((one) => one.path).sort(), [
    'build/out.txt', 'coverage/lcov.info', 'dist/bundle.js', 'src/app.js.orig', 'web/dist/app.js',
  ]);
  assert.deepEqual(out.doubts.map((one) => one.path), ['test/__snapshots__/app.test.js.snap']);
  const alone = strayFiles([{ path: 'package-lock.json', tracked: true }, { path: 'src/app.js', tracked: true }], ['src/app.js']);
  assert.match(alone[0].why, /lockfile an install rewrote \(no package\.json changed/);
  // named on purpose: kept, whatever it is
  assert.deepEqual(strayFiles(changed, ['src/app.js', 'package-lock.json', 'app.test.js.snap', 'coverage', 'build/out.txt', 'src/app.js.orig', 'dist/bundle.js', 'web/dist'], { ignored: ['dist/bundle.js'] }), []);
  // nothing named: the same kinds go, the rest stays
  assert.ok(!strayFiles(changed, []).some((one) => ['src/app.js', 'src/helper.js', 'docs/new-guide.md', 'web/yarn.lock'].includes(one.path)));
});

test('strayFiles keeps what is likelier part of the fix than junk: a workspace lockfile, an asked-for file, a force-added ignored file, a build folder the repository keeps', () => {
  const kept = (changed, said = [], options = {}) => {
    const out = strayFiles(changed, said, options);
    return { aside: out.map((one) => one.path), doubts: out.doubts.map((one) => one.path) };
  };
  // npm workspaces: packages/api/package.json changed, the root lockfile moved with it.
  assert.deepEqual(kept([{ path: 'packages/api/package.json', tracked: true }, { path: 'package-lock.json', tracked: true }], ['packages/api/package.json']).aside, []);
  // A Cargo workspace the same way; a lockfile under a folder whose manifest did not change still goes.
  assert.deepEqual(kept([{ path: 'crates/core/Cargo.toml', tracked: true }, { path: 'Cargo.lock', tracked: true }, { path: 'web/yarn.lock', tracked: true }]).aside, ['web/yarn.lock']);
  // A new package with its first lockfile: both new, both kept.
  assert.deepEqual(kept([{ path: 'tools/cli/package.json', tracked: false }, { path: 'tools/cli/package-lock.json', tracked: false }]).aside, []);
  // The finding asked for it: "regenerate package-lock.json", "update the snapshot app.test.js.snap".
  assert.deepEqual(kept([{ path: 'package-lock.json', tracked: true }, { path: 'src/app.js', tracked: true }], ['src/app.js'], { asked: 'The lockfile is out of date: regenerate package-lock.json.' }).aside, []);
  assert.deepEqual(kept([{ path: 'test/__snapshots__/app.test.js.snap', tracked: true }], [], { asked: 'Update app.test.js.snap: the label changed.' }), { aside: [], doubts: [] }, 'asked for: not even a doubt');
  // A tracked .env.example the .gitignore's `.env*` matches: a real file, kept and said; a tracked source map in dist: an output.
  assert.deepEqual(kept([{ path: '.env.example', tracked: true }, { path: 'dist/app.js.map', tracked: true }, { path: 'public/app.min.js', tracked: true }], [], { ignored: ['.env.example', 'dist/app.js.map', 'public/app.min.js'] }), { aside: ['dist/app.js.map', 'public/app.min.js'], doubts: ['.env.example'] });
  // A new step in scripts/build/, a folder the repository keeps files in: source. A fresh top-level build/: output.
  assert.deepEqual(kept([{ path: 'scripts/build/sign.sh', tracked: false }, { path: 'build/out.txt', tracked: false }], [], { trackedDirs: ['scripts/build'] }).aside, ['build/out.txt']);
  assert.deepEqual(kept([{ path: 'scripts/build/sign.sh', tracked: false }]).aside, ['scripts/build/sign.sh'], 'without knowing the folder is kept, a fresh one-down build folder is still output');
  // A deleted file is never set aside: a delete is on purpose.
  assert.deepEqual(kept([{ path: 'coverage/old.info', tracked: true, deleted: true }]).aside, []);
});

test('strayFilesIn asks git which output-named folders the repository keeps files in', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-strays-'));
  const g = new ReviewGit();
  git(root, 'init', '-q');
  write(root, 'scripts/build/pack.sh', 'echo pack\n');
  write(root, 'app.js', 'a\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  write(root, 'scripts/build/sign.sh', 'echo sign\n');
  write(root, 'build/out.txt', 'built\n');
  write(root, 'app.js', 'b\n');
  const out = await strayFilesIn(g, root, ['app.js']);
  assert.deepEqual(out.map((one) => one.path), ['build/out.txt'], 'scripts/build/ holds tracked files: its new script stays');
  fs.rmSync(root, { recursive: true, force: true });
});

test('setAsidePaths: only those paths, taken literally, the rest left in the tree', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-aside-'));
  git(root, 'init', '-q');
  fs.writeFileSync(path.join(root, 'a.js'), '1\n');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{}\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  fs.writeFileSync(path.join(root, 'a.js'), '2\n');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"churn":1}\n');
  fs.mkdirSync(path.join(root, 'coverage'));
  fs.writeFileSync(path.join(root, 'coverage', 'r[1].json'), 'x');
  fs.writeFileSync(path.join(root, 'r1.json'), 'keep');
  const g = new ReviewGit({ resolvePath: async () => process.env.PATH });
  assert.equal(await g.setAsidePaths(root, ['package-lock.json', 'coverage/r[1].json'], 'strays'), true);
  const left = (await g.changedFiles(root)).map((one) => one.path).sort();
  assert.deepEqual(left, ['a.js', 'r1.json'], 'a `[1]` in a name is not a pattern that takes r1.json too');
  assert.match(git(root, 'stash', 'list'), /strays/);
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * A live Forgejo and an archived Bitbucket, both bare repositories; the
 * archive stopped at the move, the author pushed to the live one after it.
 * The clone reaches both by their real addresses.
 */
function movedWorld({ remotes }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-moved-'));
  const live = path.join(root, 'forgejo.git');
  const archive = path.join(root, 'bitbucket.git');
  const seed = path.join(root, 'seed');
  git(root, 'init', '--bare', live);
  git(root, 'clone', '-q', live, seed);
  fs.writeFileSync(path.join(seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'base');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  git(seed, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(seed, 'app.js'), 'function add(a, b) {\n  return a - b;\n}\n');
  git(seed, 'commit', '-qam', 'change');
  git(seed, 'push', '-q', 'origin', 'feature');
  git(root, 'clone', '-q', '--bare', live, archive);
  const archived = git(seed, 'rev-parse', 'HEAD');
  // After the move: only the live forge gets the author's next commit.
  fs.writeFileSync(path.join(seed, 'notes.md'), 'after the move\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'after the move');
  git(seed, 'push', '-q', 'origin', 'feature');
  const head = git(seed, 'rev-parse', 'HEAD');
  const clone = path.join(root, 'clone');
  git(root, 'init', '-q', clone);
  for (const [name, url] of remotes) git(clone, 'remote', 'add', name, url);
  git(clone, 'config', `url.${live}.insteadOf`, FORGEJO_URL);
  git(clone, 'config', `url.${archive}.insteadOf`, BITBUCKET_URL);
  for (const [name] of remotes) git(clone, 'fetch', '-q', name);
  const liveName = remotes.find(([, url]) => url === FORGEJO_URL)[0];
  git(clone, 'checkout', '-qb', 'main', `${liveName}/main`);
  return { root, live, archive, clone, head, archived };
}

function service(w, script) {
  const { ReviewService } = require('../electron/review-service');
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const runs = [];
  const claude = {
    runs,
    run: async (options) => {
      runs.push(options);
      const answer = script.shift();
      if (!answer) throw new Error(`no scripted answer for run ${runs.length} (${options.kind})`);
      return { ok: true, text: '', stderr: '', structured: null, toolUses: 3, denials: [], limits: [], sessionId: 's', costUsd: 0.01, tokensIn: 1, tokensOut: 1, cacheRead: 0, cacheWrite: 0, accountName: 'Main', ...(await answer(options)) };
    },
  };
  const prs = [{ id: 7, title: 'Subtract', author: 'Ana', sourceBranch: 'feature', targetBranch: 'main', headSha: w.head, state: 'OPEN', createdOn: '2026-12-01 10:00', updatedOn: '2026-12-02 10:00', approvedBy: [], changesRequestedBy: [] }];
  const client = {
    listOpen: async () => ({ prs, etag: null, notModified: false }),
    search: async () => [],
    get: async (prId) => prs.find((pr) => pr.id === prId) ?? null,
    comments: async () => [],
    commits: async () => [],
    reply: async () => ({ id: '1', url: 'https://example.test/1' }),
    comment: async () => ({ id: '1', url: 'https://example.test/1' }),
    inline: async () => ({ id: '1', url: 'https://example.test/1' }),
  };
  const s = new ReviewService({
    db,
    secrets: { encrypt: (text) => `enc:${text}`, decrypt: (cipher) => cipher.replace(/^enc:/, '') },
    fetch: async () => { throw new Error('no network in tests'); },
    profiles: { list: () => [{ id: 'p', name: 'Main' }] },
    resolvePath: async () => process.env.PATH,
    notify: () => {},
    emit: () => {},
    dataDir: w.root,
    DatabaseSync: sqlite.DatabaseSync,
  });
  const forge = { of: () => client };
  for (const holder of [s, s.engine, s.fixer]) {
    holder.forge = forge;
    holder.claude = claude;
  }
  const repo = s.store.saveRepo({ name: 'App', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'app', localPath: w.clone, token: 'secret' });
  // A task hangs off a review; the review itself is not what is tested here.
  const reviewed = () => s.store.finishReview(s.store.startReview({ repoId: repo.id, prId: 7, prTitle: 'Subtract', headSha: w.head }), { body: 'ok' });
  return { s, repo, claude, reviewed };
}

/** The fix: the real change, plus what its own test run wrote. */
const fixWithJunk = async (options) => {
  fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  fs.mkdirSync(path.join(options.cwd, 'coverage'), { recursive: true });
  fs.writeFileSync(path.join(options.cwd, 'coverage', 'lcov.info'), 'TN:\n');
  fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), '{"lockfileVersion":3}\n');
  fs.writeFileSync(path.join(options.cwd, 'app.js.orig'), 'old\n');
  return { structured: { fixed: true, summary: 'Put the plus back.', files: ['app.js'] } };
};

for (const [label, remotes, checkedOut] of [
  ['origin is the archived Bitbucket, the live Forgejo beside it', [['origin', BITBUCKET_URL], ['upstream', FORGEJO_URL]], false],
  ['no origin, and the archive sorts first (archive < bitbucket < forgejo), with the branch checked out', [['archive', BITBUCKET_URL], ['bitbucket', BITBUCKET_URL], ['forgejo', FORGEJO_URL]], true],
]) {
  test(`a fix in a moved clone (${label}): read from, handed to and pushed on the live forge only; its test run's files kept out of the commit`, { skip }, async () => {
    const w = movedWorld({ remotes });
    const { s, repo, reviewed } = service(w, [fixWithJunk]);
    if (checkedOut) git(w.clone, 'checkout', '-qb', 'feature', `${remotes.find(([, url]) => url === FORGEJO_URL)[0]}/feature`);
    await s.call('refreshPrs', { repoId: repo.id });
    assert.ok(s.store.pr(repo.id, 7), 'the PR is known');
    reviewed();
  const task = s.fixer.addTask(repo.id, 7, { text: 'add subtracts', title: 'add subtracts', filePath: 'app.js', lineNo: 2 });
    const fixed = await s.call('fix', { findingId: task.id });
    assert.equal(fixed.ok, true, fixed.error);
    const fix = s.store.fixesForPr(repo.id, 7)[0];
    assert.equal(fix.state, 'COMMITTED', fix.error);
    const dir = s.fixer.dirFor(repo, 7);
    assert.equal(git(dir, 'rev-parse', `${fix.sha}~1`), w.head, 'written on the live tip, not on the archive\'s');
    assert.equal(git(dir, 'show', '--name-only', '--format=', fix.sha), 'app.js', 'only the fix in its commit');
    assert.match(git(dir, 'stash', 'show', '--include-untracked', '--name-only', 'stash@{0}'), /coverage\/lcov\.info[\s\S]*package-lock\.json|package-lock\.json[\s\S]*coverage\/lcov\.info/);
    assert.equal(git(dir, 'status', '--porcelain'), '', 'the workshop is clean for the next fix');
    assert.match(fix.log.join('\n'), /Not committed, set aside[\s\S]*coverage\/lcov\.info[\s\S]*lockfile/);

    const given = await s.call('giveBack', { repoId: repo.id, prId: 7, push: true });
    assert.equal(given.ok, true, given.error);
    assert.equal(given.pushed?.ok, true, JSON.stringify(given.pushed));
    assert.equal(given.remote, remotes.find(([, url]) => url === FORGEJO_URL)[0]);
    if (checkedOut) assert.equal(given.pushed.direct, true, 'checked out: straight from the workshop, to the live forge\'s URL');
    assert.equal(git(w.live, 'rev-parse', 'refs/heads/feature'), fix.sha, 'on the live forge');
    assert.equal(git(w.archive, 'rev-parse', 'refs/heads/feature'), w.archived, 'the archive is never written to');

    fs.rmSync(w.root, { recursive: true, force: true });
  });
}

test('a new branch for the fixes, and the push from the Commits tab, go to the live forge', { skip }, async () => {
  const w = movedWorld({ remotes: [['a-bitbucket', BITBUCKET_URL], ['origin', BITBUCKET_URL], ['zz-forgejo', FORGEJO_URL]] });
  const { s, repo, reviewed } = service(w, [fixWithJunk]);
  await s.call('refreshPrs', { repoId: repo.id });
  reviewed();
  const task = s.fixer.addTask(repo.id, 7, { text: 'add subtracts', title: 'add subtracts', filePath: 'app.js', lineNo: 2 });
  assert.equal((await s.call('fix', { findingId: task.id })).ok, true);
  const fix = s.store.fixesForPr(repo.id, 7)[0];
  const asBranch = await s.call('giveBack', { repoId: repo.id, prId: 7, push: true, toBranch: 'fix-add' });
  assert.equal(asBranch.ok, true, asBranch.error);
  assert.equal(asBranch.remote, 'zz-forgejo');
  assert.equal(git(w.live, 'rev-parse', 'refs/heads/fix-add'), fix.sha);
  assert.throws(() => git(w.archive, 'rev-parse', '--verify', '-q', 'refs/heads/fix-add'));
  // The clone's own branch, pushed from the Commits tab.
  git(w.clone, 'branch', 'feature', fix.sha);
  const pushed = await s.call('push', { repoId: repo.id, prId: 7 });
  assert.equal(pushed.ok, true, pushed.error);
  assert.equal(git(w.live, 'rev-parse', 'refs/heads/feature'), fix.sha);
  assert.equal(git(w.archive, 'rev-parse', 'refs/heads/feature'), w.archived);
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('the copy a move left behind pushes its fixes to the forge it moved to, never to the archive', { skip }, async () => {
  const w = movedWorld({ remotes: [['origin', BITBUCKET_URL], ['upstream', FORGEJO_URL]] });
  const { s, repo } = service(w, []);
  const archive = s.store.saveRepo({ name: 'App (Bitbucket)', provider: 'BITBUCKET', owner: 'team', slug: 'app', localPath: w.clone, token: 'secret' });
  assert.equal((await s.fixer.remoteOf(s.store.repo(archive.id))).name, 'origin', 'not moved: its own forge, the Bitbucket remote');
  s.store.run('UPDATE cr_repo SET moved_to = ? WHERE id = ?', repo.id, archive.id);
  const left = s.store.repo(archive.id);
  assert.equal(left.movedTo, repo.id);
  const remote = await s.fixer.remoteOf(left);
  assert.equal(remote.name, 'upstream', 'the live Forgejo: a new branch or a push of the clone from a PR left there goes where the repository lives');
  assert.equal(remote.url, w.live, 'its push URL, through the clone\'s rewrite');
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('a clone with only the archived remote: the fix stops before any run, saying how to add the live one', { skip }, async () => {
  const w = movedWorld({ remotes: [['origin', BITBUCKET_URL], ['forgejo', FORGEJO_URL]] });
  git(w.clone, 'remote', 'remove', 'forgejo');
  const { s, repo, claude, reviewed } = service(w, [fixWithJunk]);
  await s.call('refreshPrs', { repoId: repo.id });
  assert.ok(s.store.pr(repo.id, 7), 'the PR is known from the forge');
  reviewed();
  const task = s.fixer.addTask(repo.id, 7, { text: 'add subtracts', title: 'add subtracts', filePath: 'app.js', lineNo: 2 });
  const fixed = await s.call('fix', { findingId: task.id });
  assert.equal(fixed.ok, false);
  assert.match(fixed.error, /no remote on Forgejo for team\/app[\s\S]*remote add forgejo https:\/\/git\.example\.com\/team\/app\.git/);
  assert.equal(claude.runs.length, 0, 'no paid run on a clone that cannot reach the PR');
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('liveRemoteOfClone: the moved repository\'s Forgejo over an origin left on the old forge; a staler mirror, or a clone not moved, keeps origin', () => {
  const { liveRemoteOfClone } = require('../electron/review-git');
  const bb = { remote: 'origin', url: BITBUCKET_URL, provider: 'BITBUCKET', owner: 'team', slug: 'app', newest: 100 };
  const fj = { remote: 'forgejo', url: FORGEJO_URL, provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'app', newest: 200 };
  let got = liveRemoteOfClone([bb, fj]);
  assert.equal(got.pick.remote, 'forgejo');
  assert.match(got.why, /origin is on Bitbucket, but forgejo is on a Forgejo/);
  // A Forgejo mirror that stopped behind origin: origin is where the work is.
  got = liveRemoteOfClone([bb, { ...fj, newest: 50 }]);
  assert.equal(got.pick.remote, 'origin');
  assert.equal(got.why, null);
  // The app already knows origin's repository moved (the copy a move leaves): never proposed, whatever is fresher.
  got = liveRemoteOfClone([{ ...bb, newest: 900 }, { ...fj, newest: 1 }], [{ provider: 'BITBUCKET', owner: 'Team', slug: 'APP', movedTo: 'r2' }]);
  assert.equal(got.pick.remote, 'forgejo');
  assert.deepEqual(got.archives, ['origin']);
  assert.match(got.why, /already knows moved/);
  // Only origin, on Bitbucket: origin, as always.
  assert.equal(liveRemoteOfClone([bb]).pick.remote, 'origin');
  // origin a local path, a GitHub remote beside it: the one on a forge.
  got = liveRemoteOfClone([{ remote: 'origin', url: '/srv/app.git', newest: 300 }, { remote: 'gh', url: 'git@github.com:team/app.git', provider: 'GITHUB', owner: 'team', slug: 'app', newest: 10 }]);
  assert.equal(got.pick.remote, 'gh');
  assert.match(got.why, /not on GitHub, Bitbucket or a Forgejo/);
});

test('Read remote on a moved clone proposes the live Forgejo, lists the archive beside it, and a clone with only origin is read as before', { skip }, async (t) => {
  const w = movedWorld({ remotes: [['origin', BITBUCKET_URL], ['forgejo', FORGEJO_URL]] });
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }));
  const { s } = service(w, []);
  const asked = [];
  s.fetchRaw = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => '{"version":"11.0.0"}' };
  };
  const got = await s.call('detectRemote', { localPath: w.clone });
  assert.equal(got.ok, true, got.error);
  assert.deepEqual([got.remote, got.provider, got.baseUrl, got.owner, got.slug], ['forgejo', 'FORGEJO', 'https://git.example.com', 'team', 'app']);
  assert.match(got.why, /origin is on Bitbucket/);
  assert.equal(got.ssh, false);
  assert.deepEqual(got.remotes.map((one) => [one.remote, one.provider, one.archive]), [['origin', 'BITBUCKET', false], ['forgejo', 'FORGEJO', false]]);
  assert.deepEqual(asked, ['https://git.example.com/api/v1/version'], 'only the Forgejo is asked, never Bitbucket');
  // Once the app holds the copy a move left of team/app on Bitbucket, origin is called an archive.
  s.store.saveRepo({ name: 'Old', provider: 'BITBUCKET', owner: 'team', slug: 'app', localPath: w.clone, token: 't' });
  const old = s.store.repos().find((one) => one.provider === 'BITBUCKET');
  s.store.db.prepare('UPDATE cr_repo SET moved_to = ? WHERE id = ?').run('elsewhere', old.id);
  const again = await s.call('detectRemote', { localPath: w.clone });
  assert.equal(again.remote, 'forgejo');
  assert.deepEqual(again.remotes.filter((one) => one.archive).map((one) => one.remote), ['origin']);

  const plain = movedWorld({ remotes: [['origin', FORGEJO_URL]] });
  t.after(() => fs.rmSync(plain.root, { recursive: true, force: true }));
  const one = await s.call('detectRemote', { localPath: plain.clone });
  assert.deepEqual([one.remote, one.provider, one.why], ['origin', 'FORGEJO', null]);
});

test('a retry is told what the last attempt\'s commit left out as test-run output, read back from its log', () => {
  const { FixEngine } = require('../electron/review-fix');
  const prompts = require('../electron/review-prompts');
  const aside = 'Not committed, set aside in the workshop\'s git stash (`git stash list`): build/gen.js (written by a test run or a build), package-lock.json (a lockfile an install rewrote (no package.json changed beside or under it)). If one belongs to the fix, `git stash pop` in the workshop brings it back.';
  const store = { fixesForFinding: () => [{ id: 'f2', state: 'COMMITTED', sha: 'abc1234def', summary: 'Added the generator.', check: { state: 'FAILED', output: 'Cannot find module ./build/gen.js' }, droppedAt: 1, log: ['Committed abc1234.', aside] }] };
  const last = FixEngine.prototype.lastAttempt.call({ store }, 'finding', null);
  assert.equal(last.setAside, 'build/gen.js (written by a test run or a build), package-lock.json (a lockfile an install rewrote (no package.json changed beside or under it))');
  const finding = { filePath: 'app.js', lineNo: 2, severity: 'blocker', title: 't', body: 'b' };
  const promptWith = (previous) => prompts.fixPrompt({ finding, prTitle: 'PR', branch: 'feature', language: 'es', previous });
  const lines = promptWith(last);
  assert.match(lines, /Quedó fuera de su commit[\s\S]*build\/gen\.js[\s\S]*nombralo en `files` esta vez/);
  assert.match(lines, /Cannot find module/, 'with the check that failed for want of it');
  // Nothing set aside: not a word about it.
  const clean = FixEngine.prototype.lastAttempt.call({ store: { fixesForFinding: () => [{ id: 'f1', state: 'NOTHING', summary: 'x', log: ['Committed.'] }] } }, 'finding', null);
  assert.equal(clean.setAside, null);
  assert.doesNotMatch(promptWith(clean), /Quedó fuera/);
});
