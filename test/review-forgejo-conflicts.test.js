'use strict';

/*
 * Conflicts on the owner's setup, all the way: a repository moved from
 * Bitbucket to Forgejo, whose clone keeps the archived Bitbucket as `origin`
 * and the live server as `forgejo`. A fake Forgejo answers the API from a
 * real bare repository (mergeable is git's own merge-tree of the target and
 * the head), and both servers' bare repositories write down every push.
 *
 *   the target moves → the list read sweeps the branches, finds the conflict,
 *   and Forgejo's mergeable=false agrees → "Conflicts now" → analyze (a
 *   scripted Claude) → resolve → each file reviewed → push to forgejo only,
 *   never forced → Forgejo re-reads mergeable → the conflict is gone and the
 *   old job swept.
 *
 *   two pull requests add the same migration number → the clash is seen on
 *   the live branches → the later one is renumbered → pushed to forgejo.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { requestProblems, answerProblems } = require('./forgejo-spec');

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

const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const WEB = 'https://git.example.com';
const API = '/api/v1/repos/team/app';
const LIVE_URL = `${WEB}/team/app.git`;
const ARCHIVE_URL = 'git@bitbucket.org:team/app.git';

/**
 * Two servers: the archive (Bitbucket, frozen on the day of the move) and the
 * live Forgejo, each a bare repository with a hook that writes down pushes.
 * The teammate works on Forgejo; the person's clone has origin → archive and
 * forgejo → live, both through `insteadOf`, as an SSH alias would.
 *
 * Forgejo: main (app.js, db/V1), #7 feature changes app.js line 2,
 * #8 invoices adds db/V2__invoices.sql, #9 orders adds db/V2__orders.sql.
 */
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-forgejo-conflicts-'));
  const live = path.join(root, 'forgejo', 'team', 'app.git');
  const archive = path.join(root, 'bitbucket', 'team', 'app.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  const pushes = { live: path.join(root, 'live.log'), archive: path.join(root, 'archive.log') };
  for (const [bare, log] of [[live, pushes.live], [archive, pushes.archive]]) {
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    git(root, 'init', '-q', '--bare', bare);
    fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), `#!/bin/sh\nwhile read old new ref; do echo "$ref $old $new" >> '${log}'; done\n`, { mode: 0o755 });
  }
  git(root, 'clone', '-q', live, seed);
  put(seed, 'app.js', 'function add(a, b) {\n  return a + b;\n}\n');
  put(seed, 'db/V1__init.sql', 'create table a();\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'base');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  // The archive: what Bitbucket had on the day of the move — main as it was, no branches since.
  git(seed, 'push', '-q', archive, 'HEAD:main');
  const branch = (name, files, message) => {
    git(seed, 'checkout', '-q', '-B', name, 'origin/main');
    for (const [file, text] of Object.entries(files)) put(seed, file, text);
    git(seed, 'add', '.');
    git(seed, 'commit', '-qm', message);
    git(seed, 'push', '-q', 'origin', name);
  };
  branch('feature', { 'app.js': 'function add(a, b) {\n  return a + b + 0; // feature\n}\n' }, 'Feature');
  branch('invoices', { 'db/V2__invoices.sql': 'create table invoices();\n' }, 'Invoices');
  branch('orders', { 'db/V2__orders.sql': 'create table orders();\n' }, 'Orders');
  git(seed, 'checkout', '-q', 'main');
  git(root, 'clone', '-q', archive, clone);
  git(clone, 'remote', 'set-url', 'origin', ARCHIVE_URL);
  git(clone, 'config', `url.${archive}.insteadOf`, ARCHIVE_URL);
  git(clone, 'remote', 'add', 'forgejo', LIVE_URL);
  git(clone, 'config', `url.${live}.insteadOf`, LIVE_URL);
  git(clone, 'fetch', '-q', 'forgejo');
  fs.writeFileSync(pushes.live, '');
  fs.writeFileSync(pushes.archive, '');
  /** The target moves on Forgejo: a teammate changes the line #7 changes. */
  const moveTarget = () => {
    git(seed, 'checkout', '-q', 'main');
    git(seed, 'pull', '-q', 'origin', 'main');
    put(seed, 'app.js', 'function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    git(seed, 'commit', '-qam', 'Numbers');
    git(seed, 'push', '-q', 'origin', 'main');
  };
  return { root, live, archive, seed, clone, pushes, moveTarget };
}

/**
 * Forgejo over the live repository. `mergeable` is worked out the way the
 * server does — a merge of the head into the target's tip — every time it is
 * read, so after the target moves it says false, and after the resolution is
 * pushed it says true again.
 */
function fakeForgejo(w) {
  const me = { login: 'rev', full_name: 'Reviewer', email: 'rev@example.com' };
  const ana = { login: 'ana', full_name: 'Ana', email: 'ana@example.com' };
  const s = { log: [], unknown: [], comments: new Map(), nextId: 100, prs: [
    { number: 7, title: 'Feature', head: 'feature', created: '2026-12-01T10:00:00Z' },
    { number: 8, title: 'Invoices', head: 'invoices', created: '2026-12-01T11:00:00Z' },
    { number: 9, title: 'Orders', head: 'orders', created: '2026-12-01T12:00:00Z' },
  ] };
  const ref = (name) => {
    try {
      return git(w.live, 'rev-parse', '--verify', '-q', `refs/heads/${name}`);
    } catch {
      return null;
    }
  };
  const mergeable = (head) => spawnSync('git', ['merge-tree', '--write-tree', ref('main'), ref(head)], { cwd: w.live }).status === 0;
  const toJson = (one) => {
    const tip = ref('main');
    const h = ref(one.head);
    return {
      number: one.number, title: one.title, user: ana, state: 'open', merged: false, draft: false, mergeable: mergeable(one.head),
      html_url: `${WEB}/team/app/pulls/${one.number}`, body: `Why: ${one.title}.`,
      head: { ref: one.head, label: one.head, sha: h, repo: { full_name: 'team/app' } },
      base: { ref: 'main', label: 'main', sha: tip, repo: { full_name: 'team/app' } },
      merge_base: git(w.live, 'merge-base', tip, h),
      comments: (s.comments.get(one.number) ?? []).length, review_comments: 0, created_at: one.created, updated_at: one.created,
    };
  };
  const find = (m) => s.prs.find((one) => one.number === Number(m[1]));
  const routes = [
    ['GET', /^\/api\/v1\/user$/, () => [200, me]],
    ['GET', new RegExp(`^${API}/pulls$`), (u) => [200, u.searchParams.get('state') === 'closed' ? [] : s.prs.map(toJson)]],
    ['GET', new RegExp(`^${API}/pulls/(\\d+)$`), (u, body, m) => (find(m) ? [200, toJson(find(m))] : [404, { message: 'not found', url: '' }])],
    ['GET', new RegExp(`^${API}/pulls/(\\d+)/(?:reviews|commits)$`), () => [200, []]],
    ['GET', new RegExp(`^${API}/issues/(\\d+)/timeline$`), () => [200, []]],
    ['GET', new RegExp(`^${API}/issues/(\\d+)/comments$`), (u, body, m) => [200, s.comments.get(Number(m[1])) ?? []]],
    ['POST', new RegExp(`^${API}/issues/(\\d+)/comments$`), (u, body, m) => {
      const c = { id: s.nextId++, user: me, body: body.body, created_at: new Date().toISOString(), html_url: `${WEB}/team/app/pulls/${m[1]}#issuecomment-${s.nextId}` };
      s.comments.set(Number(m[1]), [...(s.comments.get(Number(m[1])) ?? []), c]);
      return [201, c];
    }],
    ['GET', /\/commits\/([0-9a-f]+)\/status$/, (u, body, m) => [200, { state: 'success', sha: m[1], total_count: 1, statuses: [{ context: 'ci', status: 'success', target_url: `${WEB}/team/app/actions/runs/1/jobs/0` }] }]],
    ['GET', new RegExp(`^${API}/branches/(.+)$`), (u, body, m) => {
      const name = decodeURIComponent(m[1]);
      return ref(name) ? [200, { name, protected: false, user_can_merge: true, user_can_push: true }] : [404, { message: 'branch not found', url: '' }];
    }],
  ];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    const u = new URL(url);
    let answer = null;
    if (u.origin === WEB) {
      for (const [m, pattern, handler] of routes) {
        const match = m === method ? pattern.exec(u.pathname) : null;
        if (match) {
          answer = handler(u, body ?? {}, match);
          break;
        }
      }
    }
    if (!answer) {
      s.unknown.push(`${method} ${url}`);
      answer = [404, { message: 'not found', url: '' }];
    }
    const [status, value] = answer;
    s.log.push({ method, url, body, status, answer: value });
    const text = value === null ? '' : JSON.stringify(value);
    return { status, text: async () => text, headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) } };
  };
  return { s, fetch, ref, mergeable };
}

function setup(script) {
  const { ReviewService } = require('../electron/review-service');
  const { Forge } = require('../electron/review-forge');
  const w = world();
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const notes = [];
  const service = new ReviewService({
    db,
    secrets: { encrypt: (text) => `enc:${text}`, decrypt: (cipher) => cipher.replace(/^enc:/, '') },
    fetch: async (url) => { throw new Error(`no network in tests: ${url}`); },
    profiles: { list: () => [{ id: 'p', name: 'Main' }] },
    resolvePath: async () => process.env.PATH,
    notify: (title, body, place) => notes.push({ title, body, place }),
    emit: () => {},
    deliver: async () => ({ ok: true }),
    dataDir: w.root,
    DatabaseSync: sqlite.DatabaseSync,
  });
  const fj = fakeForgejo(w);
  const forge = new Forge({ fetch: fj.fetch, sleep: async () => {}, random: () => 0 });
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
  for (const holder of [service, service.engine, service.fixer]) {
    holder.forge = forge;
    holder.claude = claude;
  }
  service.store.setPref('me', 'Reviewer');
  const repo = service.store.saveRepo({ name: 'App', provider: 'FORGEJO', baseUrl: WEB, owner: 'team', slug: 'app', localPath: w.clone, token: 'fj', migrationsPath: 'db' });
  // Every list read ends with the branches swept (conflicts, foreseen pairs, then onBranches): awaited here, not raced.
  let swept = 0;
  const onBranches = service.engine.onBranches;
  service.engine.onBranches = async (repoId) => {
    try {
      return await onBranches(repoId);
    } finally {
      swept += 1;
    }
  };
  const refresh = async () => {
    const before = swept;
    const got = await service.call('refreshPrs', { repoId: repo.id });
    assert.equal(got.ok, true, got.error);
    // Up to a minute: the sweep is real git, and under a full parallel suite it can take seconds. Ends as soon as it is done.
    for (let i = 0; i < 6000 && swept === before; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(swept > before, 'the branches were swept after the list read');
  };
  return { service, w, fj, repo, notes, claude, refresh };
}

const pushed = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split(' '));
const isAncestor = (dir, a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: dir }).status === 0;

test('Forgejo, the target moves under a pull request: found, told, analyzed, resolved file by file, pushed to forgejo only, and cleared', { skip }, async (t) => {
  const { service, w, fj, repo, notes, claude, refresh } = setup([
    // analyze
    async (options) => {
      assert.match(options.prompt, /app\.js/);
      return { structured: { cause: 'Both changed the sum in app.js.', summary: 'Keep the numbers from main and the feature\'s + 0.', files: [{ path: 'app.js', approach: 'COMBINE', what: 'main casts to Number, the feature adds 0', proposal: 'Number(a) + Number(b) + 0' }] } };
    },
    // resolve
    async (options) => {
      put(options.cwd, 'app.js', 'function add(a, b) {\n  return Number(a) + Number(b) + 0; // feature\n}\n');
      return { structured: { resolved: true, summary: 'Combined both.', decisions: [] } };
    },
  ]);
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }));
  const call = (name, args = {}) => service.call(name, { repoId: repo.id, prId: 7, ...args });
  const pr7 = () => service.store.pr(repo.id, 7);

  // 1. All three merge: known clean, on the live branches (the archive has none of them).
  await refresh();
  assert.deepEqual(pr7().conflicts, [], JSON.stringify(pr7()));
  assert.equal(service.engine.forgeMergeOf(repo.id, 7)?.said, 'clean');
  assert.deepEqual(notes.filter((one) => /Conflicts/.test(one.title)), []);

  // 2. The target moves on Forgejo. The next list read finds it — Forgejo says so too — and says it once.
  w.moveTarget();
  assert.equal(fj.mergeable('feature'), false, 'the server sees the conflict');
  await refresh();
  assert.deepEqual(pr7().conflicts, ['app.js'], 'the sweep found the conflict without waiting for the ten-minute freshness');
  assert.equal(service.engine.forgeMergeOf(repo.id, 7)?.said, 'conflicts-or-checking');
  assert.equal(service.engine.forgeMergeOf(repo.id, 7)?.disagreement, null, 'Forgejo and the clone agree');
  const told = notes.filter((one) => /Conflicts now/.test(one.title));
  assert.equal(told.length, 1, JSON.stringify(notes));
  assert.match(told[0].title, /#7/);
  assert.deepEqual(told[0].place, { ...told[0].place, repoId: repo.id, prId: 7, focus: 'conflicts' });
  await refresh();
  assert.equal(notes.filter((one) => /Conflicts now/.test(one.title)).length, 1, 'not said again on the next read');

  // 3. Analyze → resolve, read from forgejo (not the archive).
  const analyzed = await call('conflictsAnalyze');
  assert.equal(analyzed.ok, true, analyzed.error);
  assert.equal(analyzed.job.state, 'PROPOSED');
  assert.deepEqual(analyzed.job.paths, ['app.js']);
  const resolved = await call('conflictsResolve');
  assert.equal(resolved.ok, true, resolved.error);
  const job = resolved.job;
  assert.equal(job.state, 'RESOLVED', job.error);

  // 4. Each file as the resolution left it, against both sides.
  const files = job.files ?? job.review?.files;
  assert.ok(Array.isArray(files) && files.length === 1, JSON.stringify(job));
  assert.equal(files[0].path, 'app.js');
  assert.match(JSON.stringify(files[0]), /Number\(a\) \+ Number\(b\) \+ 0/);
  let view = await call('pr');
  assert.equal(view.conflictJob?.state, 'RESOLVED');

  // 5. Push: to forgejo only, on the head it was worked out on — a fast-forward, never forced.
  const headBefore = fj.ref('feature');
  // The teammate's push to main is theirs; from here on every push is the app's.
  fs.writeFileSync(w.pushes.live, '');
  const out = await call('conflictsPush', { sha: job.sha });
  assert.equal(out.ok, true, out.error);
  assert.equal(fj.ref('feature'), job.sha, 'the merge is on the pull request\'s branch on Forgejo');
  assert.ok(isAncestor(w.live, headBefore, job.sha), 'the old head is under it: nothing was rewritten');
  assert.ok(isAncestor(w.live, fj.ref('main'), job.sha), 'the target is in it');
  assert.deepEqual(pushed(w.pushes.live).map(([ref, old, now]) => [ref, old, now]), [['refs/heads/feature', headBefore, job.sha]]);
  assert.deepEqual(pushed(w.pushes.archive), [], 'nothing went to the archived Bitbucket');
  assert.equal(git(w.clone, 'config', '--get', 'remote.origin.url'), ARCHIVE_URL, 'the clone\'s remotes are as they were');
  assert.equal(service.conflicts.state(repo.id, 7)?.state, 'PUSHED');

  // 6. Forgejo re-reads mergeable on the next list: clean, the conflict gone, the old job and its copy swept.
  assert.equal(fj.mergeable('feature'), true);
  await refresh();
  assert.deepEqual(pr7().conflicts, []);
  assert.equal(service.engine.forgeMergeOf(repo.id, 7)?.said, 'clean');
  assert.equal(service.conflicts.state(repo.id, 7), null, 'the pushed job is gone');
  assert.equal(fs.existsSync(service.conflicts.dirFor(service.store.repo(repo.id), 7)), false, 'and its copy');
  view = await call('pr');
  assert.equal(view.conflictJob, null);
  assert.equal(claude.runs.length, 2);

  const problems = fj.s.log.flatMap((one) => [...requestProblems(one, { web: WEB }), ...answerProblems({ ...one, body: one.answer }, { web: WEB })]);
  assert.deepEqual(problems, []);
});

test('Forgejo, two pull requests add the same migration number: the clash is read on the live branches, the later one renumbered and pushed to forgejo', { skip }, async (t) => {
  const { service, w, fj, repo, refresh } = setup([]);
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }));
  await refresh();
  await service.migrations.check(repo.id);
  const clashes = service.store.migrationClashes(repo.id);
  assert.deepEqual(clashes.map((one) => [one.number, JSON.stringify(one.members).match(/#?\b[89]\b/g)?.length > 0]), [[2, true]], JSON.stringify(clashes));
  const v9 = await service.call('pr', { repoId: repo.id, prId: 9 });
  assert.ok(v9.migrationClash, 'the pull request says it');

  const headBefore = fj.ref('orders');
  const done = await service.call('conflictsRenumber', { repoId: repo.id, prId: 9 });
  assert.equal(done.ok, true, done.error);
  assert.equal(done.job.state, 'RESOLVED', done.job.error);
  assert.deepEqual(done.job.renumbered.renames.map((one) => [one.from, one.to]), [['db/V2__orders.sql', 'db/V3__orders.sql']]);
  assert.equal(fj.ref('orders'), headBefore, 'nothing leaves the copy before Push');

  const out = await service.call('conflictsPush', { repoId: repo.id, prId: 9, sha: done.job.sha });
  assert.equal(out.ok, true, out.error);
  assert.equal(fj.ref('orders'), done.job.sha);
  assert.ok(isAncestor(w.live, headBefore, done.job.sha), 'never forced');
  assert.equal(git(w.live, 'show', 'orders:db/V3__orders.sql'), 'create table orders();');
  assert.deepEqual(pushed(w.pushes.archive), [], 'nothing went to the archived Bitbucket');
  assert.equal(fj.ref('invoices'), git(w.seed, 'rev-parse', 'origin/invoices'), '#8 keeps its number and its branch');
  assert.match((fj.s.comments.get(9) ?? []).map((one) => one.body).join('\n'), /V2__orders\.sql[\s\S]*V3__orders\.sql/, 'the thread is told on Forgejo');
  // Read again after the push, on the live branches: the number is no longer taken twice.
  assert.deepEqual(service.store.migrationClashes(repo.id), []);
});

test('the sweep asks again when the forge changed its answer after ours, on the same head: once per change, not every read', () => {
  const { conflictsWantChecking } = require('../electron/review-engine');
  const now = Date.parse('2026-12-05T10:05:00Z');
  const base = { headSha: 'abc1234', updatedOn: '2026-12-01T10:00:00Z', conflictsAt: '2026-12-05T10:00:00Z', conflictsShas: { source: 'abc1234' }, conflicts: [] };
  assert.equal(conflictsWantChecking(base, now), false, 'fresh, nothing moved');
  const flipped = { ...base, forgeMergeKept: { said: 'conflicts-or-checking', headSha: 'abc1234', at: '2026-12-05T10:03:00Z' } };
  assert.equal(conflictsWantChecking(flipped, now), true, 'Forgejo says it cannot merge since our clean answer: the target moved');
  assert.equal(conflictsWantChecking({ ...flipped, conflictsAt: '2026-12-05T10:04:00Z' }, now), false, 'asked after the change: not again until it changes');
  assert.equal(conflictsWantChecking({ ...flipped, conflicts: ['a.js'] }, now), false, 'they agree');
  assert.equal(conflictsWantChecking({ ...flipped, forgeMergeKept: { ...flipped.forgeMergeKept, headSha: 'fff0000' } }, now), false, 'about other commits');
  const cleared = { ...base, conflicts: ['a.js'], forgeMergeKept: { said: 'clean', headSha: 'abc1234', at: '2026-12-05T10:03:00Z' } };
  assert.equal(conflictsWantChecking(cleared, now), true, 'Forgejo says it merges now (somebody merged the target in on the server)');
  assert.equal(conflictsWantChecking({ ...base, conflicts: null, forgeMergeKept: flipped.forgeMergeKept }, now), false, 'ours unknown is the miss backoff\'s to ask');
});
