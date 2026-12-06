'use strict';

/*
 * What the review-engine*.test.js files share: real git worlds, a fake forge,
 * a scripted Claude, the service wired to them. The tests are in four files so
 * the runner can take them side by side — one file of 128 end-to-end tests on
 * real git took over five minutes alone.
 */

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

/*
 * No test runs the real CLI. Every run is scripted; one that reaches the real
 * runner is a module holding its own reference to it, and it would spend from
 * whoever runs the suite. Caught here, loudly, instead.
 */
require('../electron/review-claude').ClaudeRunner.prototype.run = async function realClaudeInATest(options) {
  throw new Error(`A test reached the real Claude CLI (kind: ${options?.kind}). Script it instead.`);
};

const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

/** An origin, a clone of it with a feature branch pushed, and the PR that branch is. */
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-engine-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  git(root, 'init', '--bare', origin);
  git(root, 'clone', origin, seed);
  fs.writeFileSync(path.join(seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'base');
  git(seed, 'push', 'origin', 'HEAD:main');
  git(seed, 'checkout', '-b', 'feature');
  fs.writeFileSync(path.join(seed, 'app.js'), 'function add(a, b) {\n  return a - b;\n}\n');
  git(seed, 'commit', '-am', 'change');
  git(seed, 'push', 'origin', 'feature');
  git(root, 'clone', origin, clone);
  const head = git(seed, 'rev-parse', 'HEAD');
  return { root, origin, seed, clone, head };
}

/** A forge that remembers what was posted and answers what the test tells it to. */
function fakeForge(state) {
  let next = 100;
  const client = {
    listOpen: async () => ({ prs: state.prs.filter((pr) => pr.state === 'OPEN'), etag: null, notModified: false }),
    search: async () => state.prs.filter((pr) => pr.state !== 'OPEN'),
    get: async (prId) => state.prs.find((pr) => pr.id === prId) ?? null,
    comments: async () => state.comments.slice(),
    comment: async (prId, body) => post({ prId, body }),
    reply: async (prId, parentId, body) => post({ prId, body, parentId }),
    inline: async (prId, body, filePath, line) => post({ prId, body, inlinePath: filePath, inlineLine: line }),
    approve: async () => state.calls.push('approve'),
    unapprove: async () => state.calls.push('unapprove'),
    requestChanges: async () => state.calls.push('requestChanges'),
    undoRequestChanges: async () => state.calls.push('undoRequestChanges'),
    decline: async (prId, reason) => state.calls.push(`decline:${reason}`),
    merge: async (prId, options) => { state.calls.push(`merge:${options.strategy}`); return 'sha'; },
    createPr: async (options) => { state.calls.push(`createPr:${options.source}->${options.destination}`); (state.created ??= []).push(options); return { id: 501, url: 'https://example.test/pr/501' }; },
    commits: async () => { state.calls.push('commits'); return [{ sha: 'abc1234def', author: 'Ana', date: '2026-09-01', subject: 'from the provider', body: '' }]; },
  };
  function post(comment) {
    const id = String(next++);
    state.comments.push({ commentId: id, author: 'Reviewer', body: comment.body, inlinePath: comment.inlinePath ?? null, inlineLine: comment.inlineLine ?? null, deleted: false, createdOn: new Date(Date.now() + next).toISOString(), parentId: comment.parentId ?? null });
    state.posted.push({ id, ...comment });
    return { id, url: `https://example.test/${id}` };
  }
  return { of: () => client };
}

/** Claude, by script: each run is answered by the next function in the list. */
function fakeClaude(script) {
  const runs = [];
  return {
    runs,
    run: async (options) => {
      runs.push(options);
      const answer = script.shift();
      if (!answer) throw new Error(`no scripted answer for run ${runs.length} (${options.kind})`);
      const result = await answer(options);
      return { ok: true, text: '', stderr: '', structured: null, toolUses: 3, denials: [], limits: [], sessionId: 's', costUsd: 0.01, tokensIn: 1, tokensOut: 1, cacheRead: 0, cacheWrite: 0, accountName: 'Main', ...result };
    },
  };
}

function setup(script) {
  const { ReviewService } = require('../electron/review-service');
  const w = world();
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const forgeState = { prs: [], comments: [], posted: [], calls: [] };
  const notes = [];
  const events = [];
  const service = new ReviewService({
    db,
    secrets: { encrypt: (text) => `enc:${text}`, decrypt: (cipher) => cipher.replace(/^enc:/, '') },
    fetch: async () => { throw new Error('no network in tests'); },
    profiles: { list: () => [{ id: 'p', name: 'Main' }] },
    resolvePath: async () => process.env.PATH,
    notify: (title, body) => notes.push(`${title} | ${body}`),
    emit: (event) => events.push(event),
    dataDir: w.root,
    DatabaseSync: sqlite.DatabaseSync,
  });
  const forge = fakeForge(forgeState);
  const claude = fakeClaude(script);
  // The engines hold their own references; swap the network and the model underneath them.
  for (const holder of [service, service.engine, service.fixer]) {
    holder.forge = forge;
    holder.claude = claude;
  }
  const repo = service.store.saveRepo({ name: 'Demo App', provider: 'GITHUB', owner: 'me', slug: 'demo', localPath: w.clone, token: 'secret' });
  forgeState.prs.push({ id: 7, title: 'Subtract instead', author: 'Ana', sourceBranch: 'feature', targetBranch: 'main', headSha: w.head, state: 'OPEN', createdOn: '2026-09-01 10:00', updatedOn: '2026-09-02 10:00', approvedBy: [], changesRequestedBy: [] });
  return { service, w, forgeState, claude, repo, notes, events, db };
}

const finding = (extra = {}) => ({ file: 'app.js', line: 2, severity: 'blocker', category: 'BUG', title: 'add subtracts', body: 'It returns a - b.', suggestion: 'return a + b;', ...extra });

/** Until a condition holds, for work the app starts and does not wait for (a fix written again). */
async function until(check, ms = 30000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A review, a published-less finding, and a fix that rewrites app.js. */
async function fixed(service, repo, { checkCommand } = {}) {
  if (checkCommand !== undefined) service.store.saveRepo({ ...service.store.repo(repo.id), token: '', checkCommand });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  return { finding: f, fix: (await service.call('fix', { findingId: f.id })).fix };
}

const writes = (text) => async (options) => {
  fs.writeFileSync(path.join(options.cwd, 'app.js'), text);
  return { structured: { fixed: true, summary: 'Put the plus back.', files: ['app.js'] } };
};
const reviewRun = async () => ({ structured: { summary: 's', findings: [finding()] } });

/*
 * The whole conversation on Forgejo, with the real adapter over a fake server
 * that keeps what was posted: a finding goes as a review of its own, the
 * author answers it with the page's Reply (into that review), our answer goes
 * into the same review, and verification reads the answer under the finding.
 */
function fakeForgejo(w) {
  const WEB = 'https://git.example.com';
  const API = `${WEB}/api/v1/repos/team/app`;
  const me = { login: 'rev', full_name: 'Reviewer', email: 'rev@example.com' };
  const ana = { login: 'ana', full_name: 'Ana', email: 'ana@example.com' };
  const s = { reviews: [], issueComments: [], nextId: 100, unknown: [], posts: [], log: [] };
  const pr = () => ({ number: 7, title: 'Subtract instead', user: ana, state: 'open', merged: false, html_url: `${WEB}/team/app/pulls/7`,
    head: { ref: 'feature', label: 'feature', sha: w.head, repo: { full_name: 'team/app' } }, base: { ref: 'main', repo: { full_name: 'team/app' } },
    created_at: '2026-09-01T10:00:00Z', updated_at: '2026-09-02T10:00:00Z', body: '' });
  const json = (status, body, headers = {}) => ({ status, text: async () => JSON.stringify(body), headers: { get: (n) => headers[n.toLowerCase()] ?? null } });
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const u = new URL(url);
    const p = u.pathname.replace('/api/v1/repos/team/app', '');
    const now = new Date(Date.now() + s.nextId * 1000).toISOString();
    s.log.push({ method, url, body });
    if (method === 'GET' && u.pathname === '/api/v1/user') return json(200, me);
    if (method === 'GET' && p === '/pulls') return json(200, u.searchParams.get('state') === 'open' ? [pr()] : []);
    if (method === 'GET' && p === '/pulls/7') return json(200, pr());
    if (method === 'GET' && p === '/pulls/7/reviews') return json(200, s.reviews.map((r) => ({ id: r.id, user: r.user, state: r.state, comments_count: r.comments.length, updated_at: r.updated })));
    let m = /^\/pulls\/7\/reviews\/(\d+)\/comments$/.exec(p);
    if (m && method === 'GET') return json(200, s.reviews.find((r) => r.id === Number(m[1]))?.comments ?? []);
    if (m && method === 'POST') {
      const review = s.reviews.find((r) => r.id === Number(m[1]));
      const comment = { id: s.nextId++, user: me, body: body.body, path: body.path, position: body.new_position ?? 0, original_position: body.old_position ?? 0, created_at: now, pull_request_review_id: review.id };
      review.comments.push(comment);
      review.updated = now;
      s.posts.push({ kind: 'reply', review: review.id, ...body });
      return json(201, comment);
    }
    if (method === 'POST' && p === '/pulls/7/reviews') {
      const review = { id: s.nextId++, user: me, state: body.event === 'COMMENT' ? 'COMMENT' : body.event, comments: [], updated: now };
      for (const c of body.comments ?? []) review.comments.push({ id: s.nextId++, user: me, body: c.body, path: c.path, position: c.new_position ?? 0, original_position: c.old_position ?? 0, created_at: now, pull_request_review_id: review.id });
      s.reviews.push(review);
      s.posts.push({ kind: 'review', ...body });
      return json(200, { id: review.id, state: review.state });
    }
    if (method === 'GET' && p === '/issues/7/comments') return json(200, s.issueComments);
    if (method === 'POST' && p === '/issues/7/comments') {
      const c = { id: s.nextId++, user: me, body: body.body, created_at: now };
      s.issueComments.push(c);
      s.posts.push({ kind: 'general', ...body });
      return json(201, c);
    }
    if (method === 'GET' && p.startsWith('/pulls/7/commits')) return json(200, []);
    // The build of a head, read when the pull request is opened: green here.
    if (method === 'GET' && /^\/commits\/[^/]+\/status$/.test(p)) return json(200, { state: 'success', statuses: [{ context: 'ci', status: 'success' }] });
    // What the target branch requires, read alongside: one approval, and this token may merge.
    if (method === 'GET' && /^\/branches\/.+/.test(p)) return json(200, { name: decodeURIComponent(p.slice('/branches/'.length)), protected: true, required_approvals: 1, enable_status_check: false, user_can_merge: true });
    if (method === 'GET' && u.pathname === '/api/v1/repos/team/app')return json(200, { full_name: 'team/app' });
    s.unknown.push(`${method} ${u.pathname}${u.search}`);
    return json(404, { message: 'not found' });
  };
  // Ana presses Reply under our comment on the page: her answer goes into our review.
  const answer = (commentId, text) => {
    const review = s.reviews.find((r) => r.comments.some((c) => c.id === commentId));
    const parent = review.comments.find((c) => c.id === commentId);
    review.comments.push({ id: s.nextId++, user: ana, body: text, path: parent.path, position: parent.position, original_position: 0, created_at: new Date(Date.now() + 5e6).toISOString(), pull_request_review_id: review.id });
    review.updated = new Date().toISOString();
  };
  return { fetch, s, answer, WEB };
}

module.exports = { sqlite, skip, git, world, fakeForge, fakeClaude, setup, finding, until, fixed, writes, reviewRun, fakeForgejo };
