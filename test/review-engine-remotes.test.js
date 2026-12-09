'use strict';

/*
 * The reviews, the conflict check, the PR's files and commits and the
 * migration clash, in a clone moved from Bitbucket to Forgejo that keeps the
 * archived Bitbucket remote as `origin`. Everything must read (and push to)
 * the live Forgejo remote: the archive stopped at the move. Real git in a
 * temporary folder; both forges are local bare repositories reached through
 * `url.<path>.insteadOf`, so the remotes carry real forge addresses.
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

const { ReviewGit, pickRemote, liveRemote, liveForgeRemote, forgetForgeRemote } = require('../electron/review-git');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const FORGEJO_URL = 'https://git.example.com/team/app.git';
const BITBUCKET_URL = 'git@bitbucket.org:team/app.git';

/**
 * At the move the archive was a copy of the live forge. After it, on the live
 * one only: main changed app.js and took migration number 2, and the author
 * pushed one more commit to feature. So the live forge says "conflicts on
 * app.js, migration 2 taken twice, one commit behind"; the archive says clean.
 */
function movedWorld({ remotes = [['origin', BITBUCKET_URL], ['forgejo', FORGEJO_URL]] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-moved-'));
  const live = path.join(root, 'forgejo.git');
  const archive = path.join(root, 'bitbucket.git');
  const seed = path.join(root, 'seed');
  git(root, 'init', '-q', '--bare', live);
  git(root, 'clone', '-q', live, seed);
  write(seed, 'app.js', 'base\n');
  write(seed, 'db/migration/V1__init.sql', 'create table a (id int);\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'base');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  git(seed, 'checkout', '-qb', 'feature');
  write(seed, 'app.js', 'feature\n');
  write(seed, 'db/migration/V2__orders.sql', 'create table orders (id int);\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'orders');
  git(seed, 'push', '-q', 'origin', 'feature');
  git(root, 'clone', '-q', '--bare', live, archive);
  const archived = git(seed, 'rev-parse', 'HEAD');
  write(seed, 'notes.md', 'after the move\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'after the move');
  git(seed, 'push', '-q', 'origin', 'feature');
  const head = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'checkout', '-q', 'main');
  write(seed, 'app.js', 'target moved\n');
  write(seed, 'db/migration/V2__invoices.sql', 'create table invoices (id int);\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'invoices');
  git(seed, 'push', '-q', 'origin', 'main');
  const clone = path.join(root, 'clone');
  git(root, 'init', '-q', clone);
  for (const [name, url] of remotes) git(clone, 'remote', 'add', name, url);
  git(clone, 'config', `url.${live}.insteadOf`, FORGEJO_URL);
  git(clone, 'config', `url.${archive}.insteadOf`, BITBUCKET_URL);
  for (const [name] of remotes) git(clone, 'fetch', '-q', name);
  return { root, live, archive, clone, head, archived };
}

function service(w, script = [], repoExtra = {}) {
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
  const prs = [{ id: 7, title: 'Orders', author: 'Ana', sourceBranch: 'feature', targetBranch: 'main', headSha: w.head, state: 'OPEN', createdOn: '2026-12-01 10:00', updatedOn: '2026-12-02 10:00', approvedBy: [], changesRequestedBy: [] }];
  const posted = [];
  const client = {
    listOpen: async () => ({ prs, etag: null, notModified: false }),
    search: async () => [],
    get: async (prId) => prs.find((pr) => pr.id === prId) ?? null,
    comments: async () => [],
    commits: async () => [],
    comment: async (prId, body) => { posted.push({ prId, body }); return { id: '1', url: 'https://example.test/1' }; },
    reply: async () => ({ id: '1', url: 'https://example.test/1' }),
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
  s.migrations.forge = forge;
  const repo = s.store.saveRepo({ name: 'App', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'app', localPath: w.clone, token: 'secret', ...repoExtra });
  return { s, repo, claude, posted };
}

test('one helper: the SSH alias, the expanded address, never the archive; liveRemote reads through run', async () => {
  const forgejo = { provider: 'FORGEJO', baseUrl: 'https://git.acme.dev', owner: 'acme', slug: 'app' };
  // An alias that expands (insteadOf) to the Forgejo: proven by the expanded address.
  const picked = pickRemote([{ name: 'origin', url: 'git@bitbucket.org:acme/app.git' }, { name: 'fj', url: 'work:x.git', expanded: 'https://git.acme.dev/acme/app.git' }], forgejo);
  assert.deepStrictEqual([picked.name, picked.known], ['fj', true]);
  // An alias that names the owner/slug and no other forge: known; origin first among those.
  assert.strictEqual(pickRemote([{ name: 'a', url: 'fj-alias:acme/app.git' }, { name: 'origin', url: 'fj2:acme/app.git' }], forgejo).name, 'origin');
  // Only the archive: nothing, never the archive.
  assert.strictEqual(pickRemote([{ name: 'origin', url: 'git@bitbucket.org:acme/app.git' }], forgejo), null);
  const run = async (_dir, args) => {
    const remotes = { origin: 'git@bitbucket.org:acme/app.git', forgejo: 'https://git.acme.dev/acme/app.git' };
    if (args[0] === 'remote' && args.length === 1) return { ok: true, stdout: Object.keys(remotes).join('\n') };
    if (args[0] === 'remote') return { ok: true, stdout: remotes[args[2]] };
    return { ok: true, stdout: remotes[args[2].split('.')[1]] };
  };
  const live = await liveRemote(run, '.', forgejo);
  assert.deepStrictEqual([live.name, live.url, live.known], ['forgejo', 'https://git.acme.dev/acme/app.git', true]);
});

test('the choice is remembered per repository, and asked again when the clone\'s remotes or the repository change', async () => {
  const w = movedWorld();
  const g = new ReviewGit({ resolvePath: async () => process.env.PATH });
  let asked = 0;
  const remotes = g.remotes.bind(g);
  g.remotes = (...args) => { asked += 1; return remotes(...args); };
  const repo = { id: 'cache-1', name: 'App', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'app', localPath: w.clone };
  assert.strictEqual((await liveForgeRemote(g, repo)).name, 'forgejo');
  assert.strictEqual((await liveForgeRemote(g, repo)).name, 'forgejo');
  assert.strictEqual(asked, 1, 'asked of git once');
  // The person renames the remotes: the config changed, so it is asked again.
  git(w.clone, 'remote', 'rename', 'origin', 'bitbucket');
  git(w.clone, 'remote', 'rename', 'forgejo', 'origin');
  assert.strictEqual((await liveForgeRemote(g, repo)).name, 'origin');
  assert.strictEqual(asked, 2);
  // The repository is the Bitbucket one (another forge, as a move back or an edit would say): asked again, the archive is its remote.
  assert.strictEqual((await liveForgeRemote(g, { ...repo, provider: 'BITBUCKET', baseUrl: null })).name, 'bitbucket');
  assert.strictEqual(asked, 3);
  forgetForgeRemote('cache-1');
  await liveForgeRemote(g, repo);
  assert.strictEqual(asked, 4, 'forgotten, asked again');
});

test('the conflict check, the review and the PR\'s files and commits read the live forge, not origin = the archive', { skip }, async () => {
  const w = movedWorld();
  const { s, repo, claude } = service(w, [async () => ({ structured: { summary: 'ok', findings: [] } })]);
  const listed = await s.call('refreshPrs', { repoId: repo.id });
  assert.strictEqual(listed.ok, true, listed.error);
  // Conflicts: the live main moved app.js; the archive's main did not. The list's own sweep reads the live remote too.
  await s.engine.checkRepoConflicts(repo.id);
  assert.deepStrictEqual(s.store.pr(repo.id, 7).conflicts, ['app.js'], 'the sweep read forgejo/, not origin/');
  assert.strictEqual(s.store.pr(repo.id, 7).conflictsShas.source, w.head);
  const paths = await s.engine.checkConflicts(repo.id, 7, { fetch: true });
  assert.deepStrictEqual(paths, ['app.js']);
  const pr = s.store.pr(repo.id, 7);
  assert.strictEqual(pr.conflictsShas.source, w.head, 'the live head, not the archived one');
  assert.strictEqual(pr.conflictsShas.behind, 1, 'one commit behind the live main');
  // The review: its range is the live remote's, and the head it records is the live one.
  const outcome = await s.call('review', { repoId: repo.id, prId: 7 });
  assert.strictEqual(outcome.ok, true, outcome.error);
  assert.match(claude.runs[0].prompt, /forgejo\/main\.\.\.forgejo\/feature/);
  assert.doesNotMatch(claude.runs[0].prompt, /origin\/feature/);
  assert.strictEqual(s.store.reviewsFor(repo.id, 7)[0].headSha, w.head);
  // Files, one file, its diff, the commits: the commit after the move is there.
  const files = await s.prFiles(repo.id, 7);
  assert.ok(files.files.some((file) => file.path === 'notes.md'), 'notes.md came after the move');
  assert.deepStrictEqual((await s.prFileText(repo.id, 7, 'notes.md')).lines, ['after the move']);
  assert.ok((await s.prDiff(repo.id, 7, 'notes.md')).lines.length > 0);
  const commits = await s.prCommits(repo.id, 7);
  assert.ok(commits.commits.some((commit) => commit.subject === 'after the move'));
  // The brief a session gets names the remote to diff against.
  assert.match(s.brief({ repoId: repo.id, prId: 7 }), /git diff forgejo\/main\.\.\.forgejo\/feature/);
  // The pull request's own terminal is told where it stands and to wait, not to start a review.
  const consult = s.brief({ repoId: repo.id, prId: 7, about: 'consult' });
  assert.match(consult, /git diff forgejo\/main\.\.\.forgejo\/feature/);
  assert.match(consult, /wait for my question/);
  assert.doesNotMatch(consult, /Read the diff first/);
});

test('the migration clash is read from the live forge, and the renumbering is pushed there, never to the archive', { skip }, async () => {
  const w = movedWorld();
  const { s, repo, posted } = service(w, [], { migrationsPath: 'db/migration' });
  await s.call('refreshPrs', { repoId: repo.id });
  const pr = s.store.pr(repo.id, 7);
  // Number 2 is taken on the live main only.
  const blocked = await s.migrations.blockMerge(s.store.repo(repo.id), pr);
  assert.ok(blocked, 'the live target already has V2');
  const archiveBefore = git(w.archive, 'rev-parse', 'refs/heads/feature');
  const result = await s.migrations.renumber(repo.id, { comment: true });
  assert.deepStrictEqual(result.done.map((one) => one.ok), [true], JSON.stringify(result));
  const liveFiles = git(w.live, 'ls-tree', '-r', '--name-only', 'refs/heads/feature', '--', 'db/migration').split('\n');
  assert.ok(!liveFiles.includes('db/migration/V2__orders.sql') && liveFiles.some((file) => /V3__orders\.sql$/.test(file)), liveFiles.join(', '));
  assert.ok(liveFiles.includes('db/migration/V2__invoices.sql') === false, 'only the branch\'s own files were renamed');
  assert.strictEqual(git(w.archive, 'rev-parse', 'refs/heads/feature'), archiveBefore, 'the archive is untouched');
  assert.strictEqual(posted.length, 1);
});

test('a clone with only the archived remote: no conflict answer, the review fails saying which remote to add, Claude never runs', { skip }, async () => {
  const w = movedWorld({ remotes: [['origin', BITBUCKET_URL]] });
  const { s, repo, claude } = service(w, []);
  await s.call('refreshPrs', { repoId: repo.id });
  assert.strictEqual(await s.engine.checkConflicts(repo.id, 7, { fetch: true }), null, 'could not tell, not clean');
  const outcome = await s.call('review', { repoId: repo.id, prId: 7 });
  assert.strictEqual(outcome.ok, false);
  assert.match(outcome.error, /no remote on Forgejo for team\/app[\s\S]*remote add forgejo https:\/\/git\.example\.com\/team\/app\.git/);
  assert.strictEqual(claude.runs.length, 0);
  await assert.rejects(s.prFiles(repo.id, 7), /remote add forgejo/);
  // Added: seen at once (the clone's config changed), no restart.
  git(w.clone, 'remote', 'add', 'forgejo', FORGEJO_URL);
  assert.deepStrictEqual(await s.engine.checkConflicts(repo.id, 7, { fetch: true }), ['app.js']);
});
