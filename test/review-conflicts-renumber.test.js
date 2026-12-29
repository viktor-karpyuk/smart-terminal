'use strict';

/*
 * Conflicts git does not see, and where a resolution goes.
 *
 * - A migration number taken twice merges cleanly and breaks the deploy: it is
 *   renumbered as a step of the conflict flow (in the separate copy, the old
 *   name updated wherever the branch uses it, the folder read again, the check
 *   run), then pushed like a resolution — alone, or on top of a merge that
 *   resolved conflicts, in one push.
 * - Clones that carry two forges' remotes (origin on Bitbucket, `forgejo`
 *   beside it) are read from and pushed to on the pull request's own forge.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { ReviewGit } = require('../electron/review-git');
const { Activity } = require('../electron/review-engine');
const { ConflictResolver, liveRemote, unrenumbered } = require('../electron/review-conflicts');
const { MigrationWatch } = require('../electron/review-migrations');

for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' })) process.env[name] = value;

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const put = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

/**
 * origin: main with db/V1, then V2__orders on main; feature (#7) adds
 * V2__invoices (already taken on main once main got its V2) and a changelog
 * that names it; optionally other (#8) adds V3__users, and feature and main
 * both change a.txt (a real conflict besides).
 */
function world(t, { conflict = false, checkCommand = '', other = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-renumber-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(origin);
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  const seed = path.join(root, 'seed');
  sh(root, 'clone', '-q', origin, seed);
  put(seed, 'a.txt', 'base\n');
  put(seed, 'db/V1__init.sql', 'create table a();\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'base');
  sh(seed, 'push', '-q', 'origin', 'HEAD:main');
  sh(seed, 'checkout', '-qb', 'feature');
  put(seed, 'db/V2__invoices.sql', 'create table invoices();\n');
  put(seed, 'db/changelog.txt', 'include V2__invoices.sql\ninclude V22__invoices.sql\n');
  if (conflict) put(seed, 'a.txt', 'feature\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'invoices');
  sh(seed, 'push', '-q', 'origin', 'feature');
  if (other) {
    sh(seed, 'checkout', '-q', 'main');
    sh(seed, 'checkout', '-qb', 'other');
    put(seed, 'db/V3__users.sql', 'create table users();\n');
    sh(seed, 'add', '.');
    sh(seed, 'commit', '-qm', 'users');
    sh(seed, 'push', '-q', 'origin', 'other');
  }
  sh(seed, 'checkout', '-q', 'main');
  put(seed, 'db/V2__orders.sql', 'create table orders();\n');
  if (conflict) put(seed, 'a.txt', 'main\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'orders');
  sh(seed, 'push', '-q', 'origin', 'main');
  const local = path.join(root, 'local');
  sh(root, 'clone', '-q', origin, local);

  const prefs = new Map();
  const pr = { id: 7, state: 'OPEN', sourceBranch: 'feature', targetBranch: 'main', title: 'Invoices', headSha: '', createdOn: '2026-12-01T10:00:00Z', conflicts: conflict ? ['a.txt'] : [] };
  const prs = [pr];
  if (other) prs.push({ id: 8, state: 'OPEN', sourceBranch: 'other', targetBranch: 'main', title: 'Users', headSha: '', createdOn: '2026-12-02T10:00:00Z', conflicts: [] });
  const repo = { id: 'r1', name: 'app', localPath: local, checkCommand, migrationsPath: 'db' };
  const reserved = [];
  const comments = [];
  const checks = [];
  const store = {
    pref: (key) => prefs.get(key) ?? null,
    setPref: (key, value) => (value == null ? prefs.delete(key) : prefs.set(key, value)),
    setConflicts: () => {},
    pr: (_repoId, id) => prs.find((one) => one.id === Number(id)) ?? null,
    repo: () => repo,
    prs: () => prs,
    migrationClashes: () => [],
    get: () => ({ n: Math.max(0, ...reserved.map((row) => row[1])) }),
    // The reservations table, as far as reserve and release use it.
    run: (sql, ...args) => {
      if (/^DELETE/.test(sql)) {
        const at = reserved.findIndex((row) => row[1] === args[1] && row[4] === args[3]);
        if (at >= 0) reserved.splice(at, 1);
      } else if (!reserved.some((row) => row[1] === args[1])) reserved.push(args);
    },
  };
  const git = new ReviewGit();
  const migrations = new MigrationWatch({ store, git, deliver: async () => ({ ok: true }), channelFor: () => '', forge: { of: () => ({ comment: async (prId, text) => comments.push({ prId, text, state: resolver.state('r1', prId)?.state }) }) } });
  migrations.check = async (repoId) => checks.push(repoId);
  const engine = {
    activity: new Activity(() => {}),
    requireRepo: () => repo,
    requireClone: () => {},
    prOrThrow: (_repoId, id) => store.pr('r1', id),
    inClone: (_dir, fn) => fn(),
    changed: () => {},
    checkConflicts: async () => null,
  };
  const claude = {
    run: async ({ cwd, schema }) => {
      if (schema && schema.properties && schema.properties.resolved) {
        put(cwd, 'a.txt', 'merged\n');
        return { ok: true, structured: { resolved: true, summary: 'both' } };
      }
      return { ok: true, structured: { cause: 'Both changed a.txt', summary: 'Keep both', files: [{ path: 'a.txt', approach: 'COMBINE', what: '', proposal: 'Both' }] } };
    },
  };
  const resolver = new ConflictResolver({ store, git, claude, engine, migrations, scratch: path.join(root, 'scratch'), language: () => 'English' });
  return { root, origin, seed, local, pr, prs, repo, prefs, resolver, reserved, comments, checks };
}

const onOrigin = (w, ref, file) => {
  try {
    return sh(w.origin, 'show', `${ref}:${file}`);
  } catch {
    return null;
  }
};

test('a number already on the target is renumbered in the copy, checked, and pushed like a resolution', async (t) => {
  const w = world(t, { checkCommand: 'test -f db/V3__invoices.sql' });
  const before = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  const job = await w.resolver.renumber('r1', 7);
  assert.strictEqual(job.state, 'RESOLVED');
  assert.strictEqual(job.kind, 'renumber');
  assert.deepStrictEqual(job.renumbered.renames.map((one) => [one.from, one.to]), [['db/V2__invoices.sql', 'db/V3__invoices.sql']]);
  assert.match(job.renumbered.why.join(' '), /main already has 2/);
  assert.deepStrictEqual(job.renumbered.references, ['db/changelog.txt']);
  assert.strictEqual(job.check.state, 'PASSED', 'the repository\'s check ran on the renumbered branch');
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), before, 'nothing leaves the copy before Push');

  await w.resolver.push('r1', 7, { sha: job.sha });
  assert.strictEqual(onOrigin(w, 'feature', 'db/V2__invoices.sql'), null);
  assert.strictEqual(onOrigin(w, 'feature', 'db/V3__invoices.sql'), 'create table invoices();');
  // Only the whole name: V22__invoices.sql is another file.
  assert.strictEqual(onOrigin(w, 'feature', 'db/changelog.txt'), 'include V3__invoices.sql\ninclude V22__invoices.sql');
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature^'), before, 'one commit on the branch, never forced');
  const pushed = w.resolver.state('r1', 7);
  assert.strictEqual(pushed.state, 'PUSHED');
  assert.strictEqual(pushed.renumbered.commented, true);
  assert.match(w.comments[0].text, /V2__invoices\.sql.*V3__invoices\.sql/);
  assert.deepStrictEqual(w.reserved.map((args) => args[1]), [3], 'the number it took is reserved');
  assert.deepStrictEqual(w.checks, ['r1'], 'the migrations are read again after the push');
});

test('two open pull requests with one number: the one asked moves, even when it is the older one', async (t) => {
  const w = world(t, { other: true });
  // main has V1 and V2, #8 adds V3: #7's V2 clashes with main, and the next free number is past #8's.
  const job = await w.resolver.renumber('r1', 7);
  assert.deepStrictEqual(job.renumbered.renames.map((one) => one.to), ['db/V4__invoices.sql']);
  // #8 against #7 alone: #7 is older and would keep it by the plan's rule, but #7 is the one asked to move.
  const lone = world(t, { other: true });
  sh(lone.seed, 'checkout', '-q', 'other');
  sh(lone.seed, 'mv', 'db/V3__users.sql', 'db/V2__users.sql');
  sh(lone.seed, 'commit', '-qam', 'users at 2');
  sh(lone.seed, 'push', '-q', 'origin', 'other');
  sh(lone.seed, 'checkout', '-q', 'main');
  sh(lone.seed, 'rm', '-q', 'db/V2__orders.sql');
  sh(lone.seed, 'commit', '-qm', 'no orders');
  sh(lone.seed, 'push', '-q', 'origin', 'main');
  const moved = await lone.resolver.renumber('r1', 7);
  assert.deepStrictEqual(moved.renumbered.renames.map((one) => one.to), ['db/V3__invoices.sql']);
  assert.match(moved.renumbered.why.join(' '), /#8 keeps 2/);
});

test('with conflicts and no resolution it refuses; on a resolution it goes on top of the merge and both go out in one push', async (t) => {
  const w = world(t, { conflict: true });
  await assert.rejects(w.resolver.renumber('r1', 7), /also has conflicts with main\. Resolve them first/);
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  const job = await w.resolver.renumber('r1', 7);
  assert.strictEqual(job.state, 'RESOLVED');
  assert.strictEqual(job.kind, undefined, 'still the resolution of the conflicts');
  assert.ok(job.renumbered.merge);
  assert.strictEqual(job.renumbered.base, resolved.sha);
  assert.deepStrictEqual(job.paths, ['a.txt'], 'the merge\'s own review stays');
  // A second renumbering starts from the merge again, not from the first renumbering.
  const again = await w.resolver.renumber('r1', 7);
  assert.strictEqual(again.renumbered.base, resolved.sha);
  // Put aside for a redo of a file of the merge: that amends the merge under it.
  assert.strictEqual(unrenumbered(again).sha, resolved.sha);
  assert.strictEqual(unrenumbered(again).renumbered, undefined);

  await w.resolver.push('r1', 7, { sha: again.sha });
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature^'), resolved.sha, 'renumbering on top of the merge commit');
  assert.strictEqual(onOrigin(w, 'feature', 'a.txt'), 'merged');
  assert.strictEqual(onOrigin(w, 'feature', 'db/V2__orders.sql'), 'create table orders();');
  assert.strictEqual(onOrigin(w, 'feature', 'db/V3__invoices.sql'), 'create table invoices();');
});

test('a renumbering cut off by a quit, and one with nothing left to renumber, say so', async (t) => {
  const w = world(t);
  w.prefs.set(w.resolver.key('r1', 7), JSON.stringify({ state: 'RENUMBERING', renumbering: true }));
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'FAILED');
  assert.strictEqual(after.step, 'renumber');
  assert.match(after.error, /interrupted.*Renumber again/);
  // The target took its number back out: nothing clashes.
  sh(w.seed, 'rm', '-q', 'db/V2__orders.sql');
  sh(w.seed, 'commit', '-qm', 'drop orders');
  sh(w.seed, 'push', '-q', 'origin', 'main');
  await assert.rejects(w.resolver.renumber('r1', 7), /No migration of #7 clashes now/);
  assert.strictEqual(w.resolver.state('r1', 7).step, 'renumber');
});

test('liveRemote: the pull request\'s own forge among origin, bitbucket and forgejo remotes', async () => {
  const fake = (remotes) => async (_dir, args) => {
    if (args[0] === 'remote' && args.length === 1) return { ok: true, stdout: Object.keys(remotes).join('\n') };
    if (args[0] === 'remote' && args[1] === 'get-url') return { ok: true, stdout: remotes[args[2]] };
    if (args[0] === 'config') return { ok: true, stdout: remotes[args[2].split('.')[1]] };
    return { ok: false, stdout: '' };
  };
  const forgejo = { provider: 'FORGEJO', baseUrl: 'https://git.acme.dev', owner: 'acme', slug: 'app' };
  const bitbucket = { provider: 'BITBUCKET', owner: 'acme', slug: 'app' };
  const both = { origin: 'git@bitbucket.org:acme/app.git', forgejo: 'https://git.acme.dev/acme/app.git' };
  assert.strictEqual((await liveRemote(fake(both), '.', forgejo)).name, 'forgejo');
  assert.strictEqual((await liveRemote(fake(both), '.', bitbucket)).name, 'origin');
  const flipped = { origin: 'https://git.acme.dev/acme/app.git', bitbucket: 'git@bitbucket.org:acme/app.git' };
  assert.strictEqual((await liveRemote(fake(flipped), '.', bitbucket)).name, 'bitbucket');
  assert.strictEqual((await liveRemote(fake(flipped), '.', forgejo)).name, 'origin');
  // An SSH alias for the Forgejo names neither host: its owner/slug, and not GitHub or Bitbucket, picks it.
  const alias = { origin: 'git@bitbucket.org:acme/app.git', fj: 'forgejo-work:acme/app.git' };
  assert.strictEqual((await liveRemote(fake(alias), '.', forgejo)).name, 'fj');
  // Nothing proves anything: origin, as before, marked unknown.
  const plain = await liveRemote(fake({ origin: '/srv/git/app.git' }), '.', bitbucket);
  assert.deepStrictEqual([plain.name, plain.known], ['origin', false]);
  assert.strictEqual(await liveRemote(fake({}), '.', bitbucket), null);
});

test('a clone with origin on the old server and a forgejo remote: the copy is read from, and pushed to, the forgejo', async (t) => {
  const w = world(t, { conflict: true });
  // The live server: the same history, plus a commit on feature the old one never got.
  const live = path.join(w.root, 'live.git');
  sh(w.root, 'clone', '-q', '--bare', w.origin, live);
  sh(w.seed, 'checkout', '-q', 'feature');
  put(w.seed, 'notes.txt', 'only on the live server\n');
  sh(w.seed, 'add', '.');
  sh(w.seed, 'commit', '-qm', 'live only');
  sh(w.seed, 'push', '-q', live, 'feature');
  const liveTip = sh(live, 'rev-parse', 'refs/heads/feature');
  const oldTip = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  // How the clone names it: the forge's address, mapped here to the folder.
  sh(w.local, 'remote', 'add', 'forgejo', 'https://git.acme.dev/acme/app.git');
  sh(w.local, 'config', 'url.' + live + '.insteadOf', 'https://git.acme.dev/acme/app.git');
  Object.assign(w.repo, { provider: 'FORGEJO', baseUrl: 'https://git.acme.dev', owner: 'acme', slug: 'app' });

  const proposed = await w.resolver.analyze('r1', 7);
  assert.strictEqual(proposed.head, liveTip, 'analyzed on the live server\'s branch, not origin\'s');
  const resolved = await w.resolver.resolve('r1', 7);
  await w.resolver.push('r1', 7, { sha: resolved.sha });
  assert.strictEqual(sh(live, 'rev-parse', 'refs/heads/feature'), resolved.sha, 'pushed to the forgejo');
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), oldTip, 'the old server is left alone');
});

test('the Bitbucket-style update in a copy goes to the live remote too', async (t) => {
  const w = world(t);
  const live = path.join(w.root, 'live.git');
  sh(w.root, 'clone', '-q', '--bare', w.origin, live);
  const oldTip = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  // origin re-pointed at the live server; `bitbucket` kept for the old history — and named first by git.
  sh(w.local, 'remote', 'rename', 'origin', 'bitbucket');
  sh(w.local, 'remote', 'set-url', 'bitbucket', 'git@bitbucket.org:acme/app.git');
  sh(w.local, 'config', 'url.' + w.origin + '.insteadOf', 'git@bitbucket.org:acme/app.git');
  sh(w.local, 'remote', 'add', 'origin', 'https://git.acme.dev/acme/app.git');
  sh(w.local, 'config', 'url.' + live + '.insteadOf', 'https://git.acme.dev/acme/app.git');
  Object.assign(w.repo, { provider: 'FORGEJO', baseUrl: 'https://git.acme.dev', owner: 'acme', slug: 'app' });
  const done = await w.resolver.updateBranch('r1', 7);
  assert.ok(done.ok && done.moved);
  assert.strictEqual(sh(live, 'rev-parse', 'refs/heads/feature'), done.headSha);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), oldTip);
});

test('"Rebase it" from the clone replays the branch on its target and pushes it over the branch', async (t) => {
  const w = world(t);
  const before = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  const main = sh(w.origin, 'rev-parse', 'refs/heads/main');
  const done = await w.resolver.updateBranch('r1', 7, { style: 'rebase' });
  assert.ok(done.ok && done.moved && done.style === 'rebase');
  const after = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  assert.strictEqual(after, done.headSha);
  assert.notStrictEqual(after, before);
  // On top of the target, and no merge commit: one parent.
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature~1'), main);
  assert.strictEqual(sh(w.origin, 'rev-list', '--parents', '-n', '1', after).split(/\s+/).length, 2);
});

test('"Rebase it" pushes nothing when the branch moved meanwhile', async (t) => {
  const w = world(t);
  const realHead = w.resolver.git.head.bind(w.resolver.git);
  // Somebody pushes to the branch while the copy is rebasing.
  w.resolver.git.head = async (dir) => {
    put(w.seed, 'late.txt', 'late\n');
    sh(w.seed, 'checkout', '-q', 'feature');
    sh(w.seed, 'add', '.');
    sh(w.seed, 'commit', '-qm', 'late');
    sh(w.seed, 'push', '-q', 'origin', 'feature');
    w.resolver.git.head = realHead;
    return realHead(dir);
  };
  const late = () => sh(w.origin, 'rev-parse', 'refs/heads/feature');
  await assert.rejects(w.resolver.updateBranch('r1', 7, { style: 'rebase' }), /moved while it was being rebased/);
  assert.strictEqual(sh(w.origin, 'log', '-1', '--format=%s', late()), 'late', 'the push that came in meanwhile is still there');
});

// ---- the card --------------------------------------------------------------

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
  const context = { state: { busy: {}, folds: {}, edits: {}, repoId: 'r1', prId: 7 }, md: (text) => String(text), edit: () => '', shortName: (name) => String(name), when: () => 'now' };
  vm.createContext(context);
  vm.runInContext(pieces.join('\n'), context);
  return context;
}

const P = fromPanel(['esc', 'busyAttr', 'isOpen', 'sha7', 'prKey', 'baseName', 'mergeState', 'conflictState', 'APPROACHES', 'plainDiffHtml', 'renumberedHtml', 'conflictReviewHtml', 'drawConflictCard', 'renumberHereButton', 'migChip', 'foreseenChip']);

const view = (job, extra = {}) => Object.assign({
  pr: { id: 7, state: 'OPEN', sourceBranch: 'feature', targetBranch: 'main', author: 'Ana', conflicts: [], conflictsAt: '2026-12-01T10:00:00Z' },
  conflictJob: job,
  running: [],
  settings: {},
  migrationClash: { numbers: ['2'], keys: ['2'], onTarget: true, with: [{ prId: null, branch: 'main', path: 'db/V2__orders.sql', number: '2' }] },
}, extra);
const renumbered = { renames: [{ from: 'db/V2__invoices.sql', to: 'db/V3__invoices.sql', folder: 'db' }], why: ['main already has 2'], references: ['db/changelog.txt'], base: 'aaa', merge: false };

test('card: a renumbering with no conflict is drawn as one, with its renames, push and renumber again', () => {
  const out = P.drawConflictCard(view({ state: 'RESOLVED', kind: 'renumber', sha: 'abcdef1234', paths: [], renumbered, check: { state: 'PASSED' } }));
  assert.match(out, /Migration number clashes/);
  assert.doesNotMatch(out, /0 files conflict/);
  assert.match(out, /V2__invoices\.sql<\/span> → <span class="mono"><b>V3__invoices\.sql/);
  assert.match(out, /db\/changelog\.txt/);
  assert.match(out, /data-act="conflicts-push"/);
  assert.match(out, /data-act="conflicts-renumber"[^>]*>Renumber again/);
  assert.doesNotMatch(out, /Resolve again/);
  // Migrations left alone and what a database that ran the old name needs, before the push.
  const told = P.drawConflictCard(view({ state: 'RESOLVED', kind: 'renumber', sha: 'abcdef1234', paths: [], check: { state: 'PASSED' }, renumbered: { ...renumbered, kept: ['db/V1__init.sql'], applied: 'Move the row in `flyway_schema_history`.' } }));
  assert.match(told, /Left as they are[^]*db\/V1__init\.sql[^]*checksum/);
  assert.match(told, /banner warn md[^]*flyway_schema_history/);
  // A resolution whose syntax a second run fixed says so.
  const plan = { cause: 'c', summary: 's', files: [{ path: 'a.json', approach: 'COMBINE' }] };
  const fixedCard = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, paths: ['a.json'], check: null, syntaxFixed: [{ path: 'a.json', error: 'Unexpected token }' }] }, { pr: { id: 7, state: 'OPEN', sourceBranch: 'feature', targetBranch: 'main', conflicts: ['a.json'], conflictsAt: '2026-12-01T10:00:00Z' } }));
  assert.match(fixedCard, /a\.json<\/span> not parsing \(Unexpected token \}\); one more run fixed it/);
  const pushed = P.drawConflictCard(view({ state: 'PUSHED', kind: 'renumber', sha: 'abcdef1234', branch: 'feature', renumbered: { ...renumbered, commented: true } }));
  assert.match(pushed, /✓ Renumbered/);
  assert.match(pushed, /thread was told/);
  const failed = P.drawConflictCard(view({ state: 'FAILED', step: 'renumber', error: 'No migration of #7 clashes now' }));
  assert.match(failed, /No migration of #7 clashes now/);
  assert.match(failed, /Renumber again/);
});

test('card: a resolution of the conflicts offers the renumbering on its merge, once', () => {
  const plan = { cause: 'c', summary: 's', files: [{ path: 'a.txt', approach: 'COMBINE' }] };
  const v = view({ state: 'RESOLVED', sha: 'abcdef1234', plan, paths: ['a.txt'], check: { state: 'PASSED' } }, { pr: { id: 7, state: 'OPEN', sourceBranch: 'feature', targetBranch: 'main', conflicts: ['a.txt'], conflictsAt: '2026-12-01T10:00:00Z' } });
  const out = P.drawConflictCard(v);
  assert.match(out, /Migration 2 also clashes with main/);
  assert.match(out, /data-act="conflicts-renumber"[^>]*>Renumber it on this merge/);
  assert.strictEqual(P.renumberHereButton(v), '', 'the migrations card does not offer it a second time');
  const done = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, paths: ['a.txt'], renumbered: { ...renumbered, merge: true }, check: { state: 'PASSED' } }, { pr: v.pr }));
  assert.doesNotMatch(done, /also clashes/);
  assert.match(done, /Merge commit and renumbering/);
  // Conflicts waiting for a resolution: the button says why it waits.
  const waiting = P.renumberHereButton(view(null, { pr: v.pr }));
  assert.match(waiting, /disabled/);
  assert.match(waiting, /resolve them first/);
  assert.doesNotMatch(P.renumberHereButton(view(null)), /disabled/);
});

test('board: a migration shared with another open pull request names it on the migrations chip, not as a second chip', () => {
  const row = {
    pr: { id: 7, state: 'OPEN', targetBranch: 'main' },
    migrations: { count: 1, numbers: ['12'], folders: ['db'], clashing: 1 },
    foreseen: [{ prId: 8, title: 'Users', files: [], migration: ['12'], migrationFiles: ['db/V12__users.sql'] }],
  };
  assert.match(P.migChip(row), /mig 12 ↔ #8/);
  assert.match(P.migChip(row), /#8 adds 12 too \(V12__users\.sql\)/);
  assert.strictEqual(P.foreseenChip(row), '');
  row.foreseen.push({ prId: 9, title: 'x', files: ['a.txt'] });
  assert.match(P.foreseenChip(row), /clashes with #9/);
});

test('foreseen pairs: another open pull request with the same migration number joins the foreseen list; the target does not', () => {
  const { ReviewService } = require('../electron/review-service');
  const fake = {
    engine: { predictedOf: () => [{ prId: 8, title: 'Users', files: ['a.txt'], landed: false }] },
    store: { pr: (_repo, id) => ({ id, title: id === 9 ? 'Orders' : 'x', author: 'Bo', state: 'OPEN' }) },
  };
  const clash = { numbers: ['12'], with: [
    { prId: 8, number: '12', path: 'db/V12__users.sql' },
    { prId: 9, number: '12', path: 'db/V12__orders.sql' },
    { prId: null, branch: 'main', number: '12', path: 'db/V12__x.sql' },
  ] };
  const out = ReviewService.prototype.foreseenOf.call(fake, 'r1', 7, clash);
  assert.deepStrictEqual(out.map((one) => [one.prId, one.files, one.migration, one.migrationFiles]), [
    [8, ['a.txt'], ['12'], ['db/V12__users.sql']],
    [9, [], ['12'], ['db/V12__orders.sql']],
  ]);
  assert.deepStrictEqual(ReviewService.prototype.foreseenOf.call(fake, 'r1', 7, null).map((one) => one.migration), [undefined]);
});

test('the numbers are reserved when the renumbering is committed, given back when it is made again or discarded, and the thread is told once, after PUSHED is saved', async (t) => {
  const w = world(t);
  const first = await w.resolver.renumber('r1', 7);
  assert.deepStrictEqual(w.reserved.map((row) => row[1]), [3], 'reserved before the push: the bus cannot hand 3 out meanwhile');
  // Renumbered again before the push: its own 3 is given back first, so it does not climb to 4.
  const again = await w.resolver.renumber('r1', 7);
  assert.deepStrictEqual(again.renumbered.renames.map((one) => one.to), ['db/V3__invoices.sql']);
  assert.deepStrictEqual(w.reserved.map((row) => row[1]), [3]);
  assert.notStrictEqual(again.sha, undefined);
  w.resolver.discard('r1', 7);
  assert.deepStrictEqual(w.reserved, [], 'a renumbering that never left the copy gives its number back');

  const job = await w.resolver.renumber('r1', 7);
  assert.ok(first.sha && job.sha);
  await w.resolver.push('r1', 7, { sha: job.sha });
  assert.strictEqual(w.comments.length, 1);
  assert.strictEqual(w.comments[0].state, 'PUSHED', 'a quit while the comment is on its way leaves nothing to push again');
  assert.strictEqual(w.resolver.state('r1', 7).renumbered.commented, true);
  await assert.rejects(w.resolver.push('r1', 7, { sha: job.sha }), /no resolved merge to push/);
  assert.strictEqual(w.comments.length, 1);
  assert.deepStrictEqual(w.reserved.map((row) => row[1]), [3], 'a pushed number stays reserved');
});

test('a pull request that closes with its renumbering never pushed gives the numbers back when its job is swept; a pushed one keeps them', async (t) => {
  const w = world(t, { other: true });
  w.resolver.store.prefs = () => Object.fromEntries(w.prefs);
  await w.resolver.renumber('r1', 7);
  assert.deepStrictEqual(w.reserved.map((row) => row[1]), [4]);
  w.pr.state = 'DECLINED';
  assert.deepStrictEqual(w.resolver.sweep('r1').map((one) => one.prId), [7]);
  assert.deepStrictEqual(w.reserved, [], 'nobody will push them now: the bus may hand them out again');
  assert.strictEqual(w.resolver.state('r1', 7), null);

  const pushed = world(t);
  pushed.resolver.store.prefs = () => Object.fromEntries(pushed.prefs);
  const job = await pushed.resolver.renumber('r1', 7);
  await pushed.resolver.push('r1', 7, { sha: job.sha });
  pushed.pr.state = 'MERGED';
  assert.deepStrictEqual(pushed.resolver.sweep('r1').map((one) => one.prId), [7]);
  assert.deepStrictEqual(pushed.reserved.map((row) => row[1]), [3], 'a number that reached the branch stays taken');
});

test('what a database that already ran the old name needs is on the job and in the thread (Flyway history, outOfOrder)', async (t) => {
  const w = world(t);
  const job = await w.resolver.renumber('r1', 7);
  assert.match(job.renumbered.applied, /flyway_schema_history/);
  assert.match(job.renumbered.applied, /UPDATE flyway_schema_history SET version = '3', script = 'V3__invoices\.sql' WHERE version = '2' AND script = 'V2__invoices\.sql'/);
  assert.match(job.renumbered.applied, /outOfOrder/);
  await w.resolver.push('r1', 7, { sha: job.sha });
  assert.match(w.comments[0].text, /flyway_schema_history/);
  const { appliedNote } = require('../electron/review-migrations');
  assert.match(appliedNote([{ from: 'db/002-invoices.xml', to: 'db/003-invoices.xml', fromNumber: '2', toNumber: '3' }]), /DATABASECHANGELOG/);
});

test('references: a Java migration\'s class follows its file, other migrations are left alone (their checksum), binaries are not read', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-renumber-refs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  sh(root, 'init', '-q', '-b', 'main');
  put(root, 'db/V1__init.sql', '-- runs before V2__Invoices.java\ncreate table a();\n');
  put(root, 'db/V2__Invoices.java', 'package db;\npublic class V2__Invoices extends BaseJavaMigration {}\n');
  put(root, 'src/Registry.java', 'import db.V2__Invoices;\nclass R { Object m = new V2__Invoices(); Object n = new V2__InvoicesOld(); }\n');
  fs.writeFileSync(path.join(root, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0xff]), Buffer.from('V2__Invoices.java')]));
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'base');
  sh(root, 'mv', 'db/V2__Invoices.java', 'db/V3__Invoices.java');
  const watch = new MigrationWatch({ store: {}, git: new ReviewGit(), deliver: async () => ({}), channelFor: () => '' });
  const kept = [];
  const changed = await watch.rewriteReferences(root, 'V2__Invoices.java', 'V3__Invoices.java', { own: ['db/V2__Invoices.java', 'db/V3__Invoices.java'], folders: ['db'], kept });
  assert.deepStrictEqual(changed.sort(), ['db/V3__Invoices.java', 'src/Registry.java']);
  assert.match(fs.readFileSync(path.join(root, 'db/V3__Invoices.java'), 'utf8'), /public class V3__Invoices /);
  assert.strictEqual(fs.readFileSync(path.join(root, 'src/Registry.java'), 'utf8'), 'import db.V3__Invoices;\nclass R { Object m = new V3__Invoices(); Object n = new V2__InvoicesOld(); }\n');
  assert.deepStrictEqual(kept, ['db/V1__init.sql']);
  assert.match(fs.readFileSync(path.join(root, 'db/V1__init.sql'), 'utf8'), /V2__Invoices\.java/, 'an applied migration keeps its checksum');
  assert.ok(fs.readFileSync(path.join(root, 'blob.bin')).includes(Buffer.from('V2__Invoices.java')), 'a binary is not rewritten');
});

test('a renumbering whose copy went: Push leads back to "Renumber again" (not a proposal the card cannot draw), and its numbers are given back', async (t) => {
  const w = world(t);
  const job = await w.resolver.renumber('r1', 7);
  assert.deepStrictEqual(w.reserved.map((row) => row[1]), [3]);
  fs.rmSync(w.resolver.dirFor(w.repo, 7), { recursive: true, force: true });
  await assert.rejects(w.resolver.push('r1', 7, { sha: job.sha }), /copy with the renumbering is gone; nothing was pushed\. Renumber again/);
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'FAILED');
  assert.strictEqual(after.step, 'renumber');
  assert.deepStrictEqual(w.reserved, []);
  // And the card draws it, with the way on.
  const out = P.drawConflictCard(view(after));
  assert.match(out, /copy with the renumbering is gone/);
  assert.match(out, /data-act="conflicts-renumber"[^>]*>Renumber again/);
});

test('renumbering again that fails once the copy was rebuilt does not put back a renumbering the copy no longer has', async (t) => {
  const w = world(t);
  await w.resolver.renumber('r1', 7);
  const dir = w.resolver.dirFor(w.repo, 7);
  w.resolver.prepare = async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error('Could not fetch feature and main from origin: offline');
  };
  await assert.rejects(w.resolver.renumber('r1', 7), /offline/);
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'FAILED', 'before: RESOLVED with a Push that could only say "the copy is gone"');
  assert.strictEqual(after.step, 'renumber');
  assert.match(after.error, /offline[^]*copy with the renumbering is gone/);
  assert.deepStrictEqual(w.reserved, [], 'the lost renumbering\'s number is free again');
});

test('a renumbering refused because the branch moved goes back to "Renumber again", its numbers given back', async (t) => {
  const w = world(t);
  const job = await w.resolver.renumber('r1', 7);
  sh(w.seed, 'checkout', '-q', 'feature');
  put(w.seed, 'b.txt', 'more\n');
  sh(w.seed, 'add', '.');
  sh(w.seed, 'commit', '-qm', 'more');
  sh(w.seed, 'push', '-q', 'origin', 'feature');
  await assert.rejects(w.resolver.push('r1', 7, { sha: job.sha }), /moved since it was read[^]*Renumber again on the branch/);
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'FAILED');
  assert.strictEqual(after.step, 'renumber');
  assert.deepStrictEqual(w.reserved, []);
});

test('redoing a file of a merge with a renumbering on it gives the renumbering\'s numbers back (renumbered again after, it does not climb)', async (t) => {
  const w = world(t, { conflict: true });
  await w.resolver.analyze('r1', 7);
  await w.resolver.resolve('r1', 7);
  await w.resolver.renumber('r1', 7);
  assert.deepStrictEqual(w.reserved.map((row) => row[1]), [3]);
  // Claude writes a.txt as it already is: the redo fails, and the renumbering is put aside all the same.
  await assert.rejects(w.resolver.redoFile('r1', 7, { path: 'a.txt', note: 'keep both' }), /left a\.txt as it was/);
  assert.deepStrictEqual(w.reserved, []);
  assert.strictEqual(w.resolver.state('r1', 7).renumbered, undefined);
  const again = await w.resolver.renumber('r1', 7);
  assert.deepStrictEqual(again.renumbered.renames.map((one) => one.to), ['db/V3__invoices.sql']);
});

test('card: every way on is offered once, and what can only be refused is not offered', () => {
  // Moved since renumbered: one "Renumber again", and a push that would be refused is disabled.
  const moved = P.drawConflictCard(view({ state: 'RESOLVED', kind: 'renumber', sha: 'abcdef1234', paths: [], renumbered, moved: true, check: { state: 'PASSED' } }));
  assert.strictEqual(moved.match(/data-act="conflicts-renumber"/g).length, 1);
  assert.match(moved, /data-act="conflicts-push" disabled/);
  // A failed renumbering where nothing clashes now: no clash chip, no "Renumber again" that could only say so.
  const gone = P.drawConflictCard(view({ state: 'FAILED', step: 'renumber', error: 'No migration of #7 clashes now; there is nothing to renumber.' }, { migrationClash: null }));
  assert.doesNotMatch(gone, /✗ Migration number clashes/);
  assert.doesNotMatch(gone, /data-act="conflicts-renumber"/);
  assert.match(gone, /did not finish/);
  // A failed renumbering with the clash still there: the card's "Renumber again", not a second one on the migrations card.
  const failed = view({ state: 'FAILED', step: 'renumber', error: 'boom' });
  assert.match(P.drawConflictCard(failed), /data-act="conflicts-renumber"[^>]*>Renumber again/);
  assert.strictEqual(P.renumberHereButton(failed), '');
});

/*
 * Numbers that follow the target, at a pull request's turn in a merge in order:
 * right after the target's highest, down when the branch jumped ahead, up when
 * it took a number twice — and past any number another open pull request uses.
 */
test('at its turn a branch\'s migrations follow the target: up past a number taken twice, and past one another branch uses', async (t) => {
  const w = world(t, { other: true });
  // #8 adds V3: the next free number after main's V2 is V4.
  w.resolver.migrations.inventory = () => ({ prs: [{ prId: 8, files: [{ path: 'db/V3__users.sql' }] }] });
  const job = await w.resolver.followTarget('r1', 7);
  assert.equal(job.state, 'RESOLVED');
  assert.deepEqual(job.renames.map((one) => [one.from, one.to]), [['db/V2__invoices.sql', 'db/V4__invoices.sql']]);
  await w.resolver.push('r1', 7, { sha: job.sha });
  assert.equal(onOrigin(w, 'refs/heads/feature', 'db/V4__invoices.sql'), 'create table invoices();');
  assert.equal(onOrigin(w, 'refs/heads/feature', 'db/V2__invoices.sql'), null);
  // The name is changed where the branch uses it, and only the exact one.
  assert.equal(onOrigin(w, 'refs/heads/feature', 'db/changelog.txt'), 'include V4__invoices.sql\ninclude V22__invoices.sql');
});

test('a branch that jumped ahead comes down to right after the target', async (t) => {
  const w = world(t);
  sh(w.seed, 'checkout', '-q', 'feature');
  sh(w.seed, 'mv', 'db/V2__invoices.sql', 'db/V9__invoices.sql');
  sh(w.seed, 'commit', '-qm', 'jump ahead');
  sh(w.seed, 'push', '-q', 'origin', 'feature');
  w.resolver.migrations.inventory = () => ({ prs: [] });
  const job = await w.resolver.followTarget('r1', 7);
  assert.deepEqual(job.renames.map((one) => [one.from, one.to]), [['db/V9__invoices.sql', 'db/V3__invoices.sql']]);
});

test('migrations that already follow the target are left as they are', async (t) => {
  const w = world(t);
  sh(w.seed, 'checkout', '-q', 'feature');
  sh(w.seed, 'mv', 'db/V2__invoices.sql', 'db/V3__invoices.sql');
  sh(w.seed, 'commit', '-qm', 'after main');
  sh(w.seed, 'push', '-q', 'origin', 'feature');
  w.resolver.migrations.inventory = () => ({ prs: [] });
  assert.equal(await w.resolver.followTarget('r1', 7), null);
});
