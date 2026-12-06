'use strict';

/*
 * A pull request that cannot be merged, taken all the way through on Forgejo:
 * the real adapter, over a fake Forgejo whose pull request is a real git
 * repository (its head, target, merge base, update and merge are git's), and
 * that answers only what the Forgejo API has (test/forgejo-spec.js).
 *
 *   red build → "Can't merge" says it → Fix the build (a task, fixed, pushed)
 *   → behind its target → Update the branch (by Forgejo) → approvals missing
 *   → approved → merge, guarded by the head it was judged on → the target
 *   goes red → a revert opened as a new pull request on the same server.
 *
 * Every request is held to the API, nothing is asked anywhere but the server,
 * and a hook on the repository writes down every push: the app pushes the
 * pull request's branch and a new revert branch, never the target.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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
/** Git as somebody else than the app: the server itself, or a teammate. The push hook writes down who. */
const as = (who) => (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env: { ...process.env, PUSHED_BY: who } }).trim();

const WEB = 'https://git.example.com';
const API = '/api/v1/repos/team/app';

/** The repository on the server (team/app.git, a push hook that logs who pushed what), a teammate's checkout, and the person's clone. */
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-forgejo-flow-'));
  const origin = path.join(root, 'team', 'app.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  const pushes = path.join(root, 'pushes.log');
  fs.mkdirSync(path.dirname(origin), { recursive: true });
  git(root, 'init', '--bare', origin);
  fs.writeFileSync(path.join(origin, 'hooks', 'pre-receive'), `#!/bin/sh\nwhile read old new ref; do echo "\${PUSHED_BY:-app} $ref $new" >> '${pushes}'; done\n`, { mode: 0o755 });
  const team = as('teammate');
  team(root, 'clone', origin, seed);
  fs.writeFileSync(path.join(seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(seed, 'README.md'), '# app\n');
  team(seed, 'add', '.');
  team(seed, 'commit', '-m', 'base');
  team(seed, 'push', '-q', 'origin', 'HEAD:main');
  team(seed, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(seed, 'app.js'), 'function add(a, b) {\n  return a - b;\n}\n');
  team(seed, 'commit', '-qam', 'Subtract instead');
  team(seed, 'push', '-q', 'origin', 'feature');
  git(root, 'clone', '-q', origin, clone);
  fs.writeFileSync(pushes, '');
  return { root, origin, seed, clone, pushes, team };
}

/**
 * Forgejo, faked over the repository: the pull request's head, its target's
 * tip and their merge base are read from git; "Update branch" and the merge
 * are done with git, by the server (its pushes are the server's, not the
 * app's). Protection of main: one approval, the `ci` check, up to date.
 */
function fakeForgejo(w) {
  const me = { login: 'rev', full_name: 'Reviewer', email: 'rev@example.com' };
  const ana = { login: 'ana', full_name: 'Ana', email: 'ana@example.com' };
  const bo = { login: 'bo', full_name: 'Bo', email: 'bo@example.com' };
  const server = as('forgejo');
  const s = {
    log: [], unknown: [], red: new Map(), reviews: [], comments: [], created: [], nextId: 100,
    pr: { number: 7, title: 'Subtract instead', state: 'open', merged: false, mergedAt: null, mergeCommit: null, head: null, branchGone: false },
    beforeMerge: null, createAnswer: null,
  };
  const ref = (name) => {
    try {
      return git(w.origin, 'rev-parse', '--verify', '-q', `refs/heads/${name}`);
    } catch {
      return null;
    }
  };
  const head = () => (s.pr.merged || s.pr.branchGone ? s.pr.head : ref('feature'));
  const createdJson = (one) => ({
    number: one.number, title: one.title, body: one.body, user: me, state: 'open', merged: false, draft: false, html_url: `${WEB}/team/app/pulls/${one.number}`,
    head: { ref: one.head, label: one.head, sha: ref(one.head), repo: { full_name: 'team/app' } }, base: { ref: one.base, label: one.base, sha: ref(one.base), repo: { full_name: 'team/app' } },
    created_at: '2026-12-02T10:00:00Z', updated_at: '2026-12-02T10:00:00Z', comments: 0, review_comments: 0,
  });
  const toJson = () => {
    const tip = ref('main');
    const h = head();
    return {
      number: 7, title: s.pr.title, user: ana, state: s.pr.state, merged: s.pr.merged, merged_at: s.pr.mergedAt, merge_commit_sha: s.pr.mergeCommit,
      html_url: `${WEB}/team/app/pulls/7`, draft: false, mergeable: true, body: 'Why: subtract.',
      head: { ref: 'feature', label: 'feature', sha: h, repo: { full_name: 'team/app' } },
      base: { ref: 'main', label: 'main', sha: tip, repo: { full_name: 'team/app' } },
      merge_base: s.pr.merged ? null : git(w.origin, 'merge-base', tip, h),
      comments: 0, review_comments: 0, created_at: '2026-12-01T10:00:00Z', updated_at: new Date(Date.parse('2026-12-01T10:00:00Z') + s.nextId * 1000).toISOString(),
    };
  };
  const statusOf = (sha) => {
    const red = s.red.get(sha);
    return { state: red ? 'failure' : 'success', sha, total_count: 1, statuses: [{ context: 'ci', status: red ? 'failure' : 'success', target_url: `${WEB}/team/app/actions/runs/${red ?? 1}/jobs/0` }] };
  };
  /** Git work as the server: a scratch checkout of the repository, pushed back by Forgejo itself. */
  const work = (fn) => {
    const dir = fs.mkdtempSync(path.join(w.root, 'server-'));
    try {
      server(w.root, 'clone', '-q', w.origin, dir);
      return fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const routes = [
    ['GET', /^\/api\/v1\/user$/, () => [200, me]],
    ['GET', new RegExp(`^${API}/pulls$`), (u) => {
      const state = u.searchParams.get('state');
      const all = [toJson(), ...s.created.map(createdJson)];
      return [200, all.filter((one) => state === 'all' || one.state === state)];
    }],
    ['GET', new RegExp(`^${API}/pulls/7$`), () => [200, toJson()]],
    // The pull requests opened from here (a revert): there, with nothing on them yet.
    ['GET', new RegExp(`^${API}/pulls/(\\d+)$`), (u, body, m) => {
      const one = s.created.find((c) => c.number === Number(m[1]));
      return one ? [200, createdJson(one)] : [404, { message: 'not found', url: '' }];
    }],
    ['GET', new RegExp(`^${API}/pulls/7/reviews$`), () => [200, s.reviews]],
    ['GET', new RegExp(`^${API}/pulls/7/commits$`), () => [200, []]],
    ['GET', new RegExp(`^${API}/issues/7/comments$`), () => [200, s.comments]],
    ['POST', new RegExp(`^${API}/issues/7/comments$`), (u, body) => {
      const c = { id: s.nextId++, user: me, body: body.body, created_at: new Date().toISOString() };
      s.comments.push(c);
      return [201, c];
    }],
    ['GET', new RegExp(`^${API}/issues/7/timeline$`), () => [200, []]],
    ['GET', /\/commits\/([0-9a-f]+)\/status$/, (u, body, m) => [200, statusOf(m[1])]],
    ['GET', new RegExp(`^${API}/branches/(.+)$`), (u, body, m) => {
      const name = decodeURIComponent(m[1]);
      if (!ref(name)) return [404, { message: 'branch not found', url: '' }];
      return [200, name === 'main'
        ? { name, protected: true, required_approvals: 1, enable_status_check: true, status_check_contexts: ['ci'], user_can_merge: true, user_can_push: false, effective_branch_protection_name: 'main' }
        : { name, protected: false, user_can_merge: true, user_can_push: true }];
    }],
    ['GET', new RegExp(`^${API}/branch_protections/main$`), () => [200, { rule_name: 'main', required_approvals: 1, enable_status_check: true, status_check_contexts: ['ci'], block_on_outdated_branch: true, block_on_rejected_reviews: true, block_on_official_review_requests: false, dismiss_stale_approvals: false }]],
    // A job's log, as the web UI hands it out.
    ['GET', /^\/team\/app\/actions\/runs\/(\d+)\/jobs\/0\/logs$/, () => [200, 'npm test\nFAIL test/add.test.js\n  expected 3, got -1\n', 'text/plain; charset=utf-8']],
    ['POST', new RegExp(`^${API}/pulls/7/update$`), (u) => {
      if (u.searchParams.get('style') !== 'merge') return [422, { message: 'only merge here', url: '' }];
      work((dir) => {
        server(dir, 'checkout', '-q', 'feature');
        server(dir, 'merge', '-q', '--no-edit', 'origin/main');
        server(dir, 'push', '-q', 'origin', 'feature');
      });
      return [200, null];
    }],
    ['POST', new RegExp(`^${API}/pulls/7/merge$`), (u, body) => {
      if (s.beforeMerge) {
        const run = s.beforeMerge;
        s.beforeMerge = null;
        run();
      }
      if (s.pr.state !== 'open') return [405, { message: 'The PR is closed', url: '' }];
      if (body.head_commit_id && body.head_commit_id !== head()) return [409, { message: 'head out of date', url: '' }];
      const approvals = s.reviews.filter((r) => r.state === 'APPROVED' && r.official && !r.dismissed).length;
      if (approvals < 1) return [405, { message: 'Does not have enough approvals', url: '' }];
      if (s.red.has(head())) return [405, { message: 'Not all required status checks successful', url: '' }];
      if (git(w.origin, 'merge-base', ref('main'), head()) !== ref('main')) return [405, { message: 'head branch is behind base branch', url: '' }];
      const merged = head();
      work((dir) => {
        server(dir, 'merge', '-q', '--no-ff', '-m', `${body.MergeTitleField}\n\n${body.MergeMessageField ?? ''}`.trim(), 'origin/feature');
        server(dir, 'push', '-q', 'origin', 'main');
        if (body.delete_branch_after_merge) server(dir, 'push', '-q', 'origin', '--delete', 'feature');
      });
      Object.assign(s.pr, { state: 'closed', merged: true, mergedAt: new Date().toISOString(), mergeCommit: ref('main'), head: merged, branchGone: Boolean(body.delete_branch_after_merge) });
      return [200, null];
    }],
    ['POST', new RegExp(`^${API}/pulls$`), (u, body) => {
      if (!ref(body.head)) return [404, { message: 'branch not found', url: '' }];
      if (s.created.some((one) => one.head === body.head && one.base === body.base)) return [409, { message: `pull request already exists for these targets [head: ${body.head}, base: ${body.base}]`, url: '' }];
      if (s.createAnswer === 'fail') return [500, { message: 'database is locked', url: '' }];
      const number = 8 + s.created.length;
      s.created.push({ number, ...body });
      if (s.createAnswer === 'lost') return 'lost';
      return [201, createdJson(s.created.at(-1))];
    }],
    // A pull request by its pair (`/pulls/{base}/{head}`, the head with its slashes): one of them, as Forgejo answers; 404 when there is none.
    ['GET', new RegExp(`^${API}/pulls/(?!\\d+/)([^/]+)/(.+)$`), (u, body, m) => {
      const one = s.created.find((pr) => pr.base === decodeURIComponent(m[1]) && pr.head === decodeURIComponent(m[2]));
      return one ? [200, createdJson(one)] : [404, { message: 'not found', url: '' }];
    }],
    // Anything else on the pull requests opened from here: nothing on them yet.
    ['GET', new RegExp(`^${API}/(?:pulls/\\d+/(?:reviews|commits)|issues/\\d+/(?:comments|timeline))$`), () => [200, []]],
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
    if (answer === 'lost') {
      s.log.push({ method, url, body, status: 0, answer: null, authorization: init.headers?.Authorization });
      throw new TypeError('fetch failed: socket hang up');
    }
    if (!answer) {
      s.unknown.push(`${method} ${url}`);
      answer = [404, { message: 'not found', url: '' }];
    }
    const [status, value, type] = answer;
    s.log.push({ method, url, body, status, answer: value, authorization: init.headers?.Authorization });
    const text = typeof value === 'string' ? value : value === null ? '' : JSON.stringify(value);
    const headers = { 'content-type': type ?? 'application/json' };
    return { status, text: async () => text, headers: { get: (name) => headers[name.toLowerCase()] ?? null } };
  };
  const approve = (user = bo) => s.reviews.push({ id: s.nextId++, user, state: 'APPROVED', official: true, stale: false, dismissed: false, comments_count: 0, commit_id: head(), submitted_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  return { s, fetch, ref, head, approve };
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
    notify: (title, body) => notes.push(`${title} | ${body}`),
    emit: () => {},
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
  if (service.afterMerge) service.afterMerge.claude = claude;
  service.store.setPref('me', 'Reviewer');
  const repo = service.store.saveRepo({ name: 'App', provider: 'FORGEJO', baseUrl: WEB, owner: 'team', slug: 'app', localPath: w.clone, token: 'fj' });
  return { service, w, fj, repo, notes, claude };
}

const pushedBy = (w, who) => fs.readFileSync(w.pushes, 'utf8').split('\n').filter(Boolean).map((line) => line.split(' ')).filter(([by]) => by === who).map(([, ref]) => ref);

test('Forgejo, a pull request that cannot be merged, all the way: red build, fixed, updated, approved, merged on its head, the target red, reverted by a new pull request', { skip }, async () => {
  const { service, w, fj, repo, notes, claude } = setup([
    async () => ({ structured: { summary: 'Looks fine.', findings: [] } }),
    async (options) => {
      assert.match(options.prompt, /expected 3, got -1/, 'the fix is told what the build said');
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
      return { structured: { fixed: true, summary: 'Put the plus back.', files: ['app.js'] } };
    },
  ]);
  const call = async (name, args = {}) => {
    const out = await service.call(name, { repoId: repo.id, prId: 7, ...args });
    return out;
  };
  const view = () => call('pr');
  const head0 = fj.head();
  const mainAtStart = fj.ref('main');

  // 1. The build of the head is red. The board says it can't merge, and why.
  fj.s.red.set(head0, 41);
  assert.equal((await call('refreshPrs')).ok, true);
  await call('loadPr');
  let board = await service.call('dashboard');
  let row = board.rows.find((one) => one.pr.id === 7);
  assert.equal(row.blocked?.reason, 'checks-failed', JSON.stringify(row.blocked));
  assert.ok(board.stats.blocked >= 1, 'counted in "Can\'t merge"');
  let v = await view();
  assert.equal(v.mergeHold?.reason, 'checks-failed');

  // 2. Fix the build: a task with the failed check and its log (read from the server, same repository), fixed, pushed.
  assert.equal((await call('review')).ok, true);
  const task = await call('fixBuild');
  assert.equal(task.ok, true, task.error);
  assert.deepEqual(task.failed, [{ name: 'ci', url: `${WEB}/team/app/actions/runs/41/jobs/0`, logRead: true }]);
  const fixed = await service.call('fix', { findingId: task.finding.id });
  assert.equal(fixed.ok, true, fixed.error);
  const given = await call('giveBack', { push: true });
  assert.equal(given.ok, true, given.error);
  const head1 = fj.head();
  assert.notEqual(head1, head0, 'the fix is on the pull request now');
  assert.ok(claude.runs.length === 2);

  // 3. Meanwhile the target moves; the branch is behind, and main wants it up to date.
  fs.writeFileSync(path.join(w.seed, 'README.md'), '# app\n\nUsage.\n');
  w.team(w.seed, 'checkout', '-q', 'main');
  w.team(w.seed, 'pull', '-q', 'origin', 'main');
  w.team(w.seed, 'commit', '-qam', 'Docs');
  w.team(w.seed, 'push', '-q', 'origin', 'main');
  await call('loadPr');
  v = await view();
  assert.equal(v.mergeHold?.reason, 'behind', JSON.stringify(v.mergeHold));
  assert.equal(v.branchUpdate?.how, 'forge');
  board = await service.call('dashboard');
  assert.equal(board.rows.find((one) => one.pr.id === 7).blocked?.reason, 'behind');

  // 4. Update the branch: Forgejo merges the target in; the app pushes nothing for it.
  const updated = await call('updateBranch');
  assert.equal(updated.ok, true, updated.error);
  const head2 = fj.head();
  assert.notEqual(head2, head1);
  assert.equal(git(w.origin, 'merge-base', 'main', 'feature'), fj.ref('main'), 'the target is in the branch');

  // 5. Up to date and green: what holds it now is the missing approval.
  await call('loadPr');
  v = await view();
  assert.equal(v.mergeHold?.reason, 'approvals', JSON.stringify(v.mergeHold));
  fj.approve();
  await call('loadPr');
  v = await view();
  assert.equal(v.mergeHold ?? null, null, JSON.stringify(v.mergeHold));
  assert.equal(v.blocked ?? null, null, JSON.stringify(v.blocked));

  // 6. The merge names the head it was judged on: Ana pushes in the moment between, and nothing is merged.
  fj.s.beforeMerge = () => {
    w.team(w.seed, 'fetch', '-q', 'origin');
    w.team(w.seed, 'checkout', '-q', '-B', 'feature', 'origin/feature');
    fs.writeFileSync(path.join(w.seed, 'NOTES.md'), 'late\n');
    w.team(w.seed, 'add', 'NOTES.md');
    w.team(w.seed, 'commit', '-qm', 'Late push');
    w.team(w.seed, 'push', '-q', 'origin', 'feature');
  };
  const mainBefore = fj.ref('main');
  let merged = await call('merge', { strategy: 'MERGE_COMMIT', message: 'Merge #7' });
  assert.equal(merged.ok, false);
  assert.equal(merged.refusal?.reason, 'head-moved', JSON.stringify(merged.refusal));
  assert.equal(fj.ref('main'), mainBefore, 'nothing merged');
  const asked = fj.s.log.filter((one) => one.method === 'POST' && one.url.endsWith('/pulls/7/merge'));
  assert.equal(asked.at(-1).body.head_commit_id, head2, 'the head it was judged on');

  await call('loadPr');
  const head3 = fj.head();
  merged = await call('merge', { strategy: 'MERGE_COMMIT', message: 'Merge #7' });
  assert.equal(merged.ok, true, merged.error);
  assert.equal(fj.s.log.filter((one) => one.method === 'POST' && one.url.endsWith('/pulls/7/merge')).at(-1).body.head_commit_id, head3);
  const mergeCommit = fj.ref('main');
  assert.deepEqual(git(w.origin, 'rev-list', '--parents', '-n', '1', mergeCommit).split(' ').slice(1), [mainBefore, head3]);

  // 7. The target's build of the merge goes red (and was green before it): said once, with the way on.
  fj.s.red.set(mergeCommit, 42);
  const after = await call('afterMergeCheck');
  assert.equal(after.ok, true, after.error);
  assert.equal(after.afterMerge.state, 'RED', JSON.stringify(after.afterMerge));
  assert.equal(after.afterMerge.mergeCommit, mergeCommit);
  assert.ok(notes.some((one) => /main went red after #7/.test(one)), notes.join('\n'));

  // 8. Revert it: a new branch from main with the merge taken back, opened as a pull request on the same server.
  const prepared = await call('afterMergePrepare', { kind: 'revert' });
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(prepared.job.state, 'PREPARED');
  const published = await call('afterMergePublish');
  assert.equal(published.ok, true, published.error);
  assert.equal(published.branch, 'revert-pr-7');
  assert.equal(published.prId, 8);
  assert.deepEqual(fj.s.created.map((one) => [one.head, one.base]), [['revert-pr-7', 'main']]);
  assert.equal(git(w.origin, 'show', 'revert-pr-7:app.js'), git(w.origin, 'show', `${mainBefore}:app.js`), 'the revert takes #7 back out');

  // Nothing pushed to the target: main moved only by the teammate and by Forgejo's own merge.
  assert.equal(fj.ref('main'), mergeCommit);
  assert.deepEqual(pushedBy(w, 'app'), ['refs/heads/feature', 'refs/heads/revert-pr-7']);
  assert.deepEqual(pushedBy(w, 'forgejo'), ['refs/heads/feature', 'refs/heads/main', 'refs/heads/feature']);
  assert.notEqual(mainAtStart, mergeCommit);

  // Every request went to the server, with the token, and is one a real Forgejo has.
  assert.deepEqual(fj.s.unknown, [], 'nothing asked the server does not answer');
  assert.ok(fj.s.log.every((one) => new URL(one.url).origin === WEB));
  assert.ok(fj.s.log.every((one) => one.authorization === 'token fj'));
  const problems = fj.s.log.flatMap((one) => [...requestProblems(one, { web: WEB }), ...answerProblems({ ...one, body: one.answer }, { web: WEB })]);
  assert.deepEqual([...new Set(problems)], []);
});

/** Merged from here on a green, approved, up-to-date head; then the target red, and a revert prepared. */
async function revertPrepared(t) {
  const { service, fj, repo } = t;
  const call = (name, args = {}) => service.call(name, { repoId: repo.id, prId: 7, ...args });
  await call('refreshPrs');
  fj.approve();
  await call('loadPr');
  const merged = await call('merge', { strategy: 'MERGE_COMMIT', message: 'Merge #7' });
  assert.equal(merged.ok, true, merged.error);
  fj.s.red.set(fj.ref('main'), 42);
  assert.equal((await call('afterMergeCheck')).afterMerge.state, 'RED');
  const prepared = await call('afterMergePrepare', { kind: 'revert' });
  assert.equal(prepared.ok, true, prepared.error);
  return call;
}

test('a revert pushed whose pull request did not open: said, opened on a second try; Discard takes the branch back off Forgejo, never one somebody opened a PR from', { skip }, async () => {
  const t = setup([]);
  const { service, fj, w, repo } = t;
  const call = await revertPrepared(t);
  const main = fj.ref('main');

  // The server fails the request after the push: the branch is there, no pull request; the screen says both, and the way on.
  fj.s.createAnswer = 'fail';
  let out = await call('afterMergePublish');
  assert.equal(out.ok, false);
  assert.match(out.error, /revert-pr-7 is pushed, but the pull request did not open/);
  let job = (await call('pr')).afterMerge.job;
  assert.equal(job.state, 'PREPARED');
  assert.deepEqual(job.pushed, { branch: 'revert-pr-7', sha: fj.ref('revert-pr-7') });
  assert.match(job.error, /Push and open it again to retry, or Discard/);

  // Discard: the branch goes from the forge (it is still exactly what was pushed), the record with it.
  out = await call('afterMergeDiscard');
  assert.equal(out.ok, true, out.error);
  assert.equal(out.left, undefined);
  assert.equal(fj.ref('revert-pr-7'), null, 'taken back off the forge');
  assert.equal((await call('pr')).afterMerge.job, null);

  // Again, and this time the answer is lost though the pull request opened: publishing again finds it, not a 409 forever.
  assert.equal((await call('afterMergePrepare', { kind: 'revert' })).ok, true);
  fj.s.createAnswer = 'lost';
  out = await call('afterMergePublish');
  assert.equal(out.ok, true, out.error);
  assert.equal(out.prId, 8, 'the one that opened');
  assert.equal(fj.s.created.length, 1);
  job = (await call('pr')).afterMerge.job;
  assert.deepEqual([job.state, job.prId, job.error ?? null, job.pushed ?? null], ['OPENED', 8, null, null]);

  // A branch pushed, its request failed, and somebody opened the pull request by hand: Discard keeps it, as opened.
  fj.s.createAnswer = null;
  await call('afterMergeDiscard');
  fj.s.created.length = 0;
  fj.s.red.set(fj.ref('main'), 42);
  assert.equal((await call('afterMergePrepare', { kind: 'revert' })).ok, true);
  fj.s.createAnswer = 'fail';
  out = await call('afterMergePublish');
  assert.equal(out.ok, false);
  const branch = (await call('pr')).afterMerge.job.pushed.branch;
  fj.s.createAnswer = null;
  fj.s.created.push({ number: 9, head: branch, base: 'main', title: 'by hand', body: '' });
  out = await call('afterMergeDiscard');
  assert.equal(out.kept, true);
  assert.match(out.message, /open from .* already \(#9\)/);
  assert.notEqual(fj.ref(branch), null, 'its pull request still has its branch');
  assert.equal((await call('pr')).afterMerge.job.state, 'OPENED');

  // A pushed branch somebody added to is not deleted: said instead.
  await call('afterMergeDiscard');
  fj.s.created.length = 0;
  assert.equal((await call('afterMergePrepare', { kind: 'revert' })).ok, true);
  fj.s.createAnswer = 'fail';
  await call('afterMergePublish');
  const pushedAs = (await call('pr')).afterMerge.job.pushed.branch;
  w.team(w.seed, 'fetch', '-q', 'origin');
  w.team(w.seed, 'checkout', '-q', '-B', 'extra', `origin/${pushedAs}`);
  fs.writeFileSync(path.join(w.seed, 'MORE.md'), 'more\n');
  w.team(w.seed, 'add', 'MORE.md');
  w.team(w.seed, 'commit', '-qm', 'More');
  w.team(w.seed, 'push', '-q', 'origin', `HEAD:${pushedAs}`);
  out = await call('afterMergeDiscard');
  assert.equal(out.left, pushedAs);
  assert.match(out.message, /stays on the forge: it has commits this did not push/);
  assert.notEqual(fj.ref(pushedAs), null);

  assert.equal(fj.ref('main'), main, 'the target never moved');
  assert.ok(!pushedBy(w, 'app').includes('refs/heads/main'));
  assert.deepEqual(fj.s.unknown, []);
  const problems = fj.s.log.flatMap((one) => [...requestProblems(one, { web: WEB }), ...answerProblems({ ...one, body: one.answer }, { web: WEB })]);
  assert.deepEqual([...new Set(problems)], []);
  assert.ok(service);
});
