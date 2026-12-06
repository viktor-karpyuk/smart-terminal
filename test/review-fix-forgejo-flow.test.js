'use strict';

/*
 * A fix taken all the way on a repository moved from Bitbucket to Forgejo,
 * whose clone keeps the archived Bitbucket remote as `origin` and has the
 * live Forgejo one as `forgejo`:
 *
 *   finding published in a Forgejo review → Fix (the workshop on the live
 *   head, not the archive's) → its test run's leftovers kept out of the commit
 *   → the repository's check → the thread answered inside that review → Hand
 *   back with push → the commit on Forgejo's branch, the archive untouched.
 *
 * Real git (both forges are local bare repositories reached through
 * `url.<path>.insteadOf`, so the remotes carry real addresses) and the real
 * Forgejo adapter over a fake server that reads the pull request's head from
 * the live repository and answers only what the Forgejo API has.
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
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const WEB = 'https://git.example.com';
const FORGEJO_URL = `${WEB}/team/app.git`;
const BITBUCKET_URL = 'git@bitbucket.org:team/app.git';

/** At the move the archive was a copy; after it the author pushed one more commit to feature, on Forgejo only. */
function movedWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-forgejo-flow-'));
  const live = path.join(root, 'forgejo.git');
  const archive = path.join(root, 'bitbucket.git');
  const seed = path.join(root, 'seed');
  git(root, 'init', '-q', '--bare', live);
  git(root, 'clone', '-q', live, seed);
  write(seed, 'app.js', 'function add(a, b) {\n  return a + b;\n}\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'base');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  git(seed, 'checkout', '-qb', 'feature');
  write(seed, 'app.js', 'function add(a, b) {\n  return a - b;\n}\n');
  git(seed, 'commit', '-qam', 'Subtract instead');
  git(seed, 'push', '-q', 'origin', 'feature');
  git(root, 'clone', '-q', '--bare', live, archive);
  const archived = git(seed, 'rev-parse', 'HEAD');
  write(seed, 'notes.md', 'after the move\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'after the move');
  git(seed, 'push', '-q', 'origin', 'feature');
  const clone = path.join(root, 'clone');
  git(root, 'init', '-q', clone);
  git(clone, 'remote', 'add', 'origin', BITBUCKET_URL);
  git(clone, 'remote', 'add', 'forgejo', FORGEJO_URL);
  git(clone, 'config', `url.${live}.insteadOf`, FORGEJO_URL);
  git(clone, 'config', `url.${archive}.insteadOf`, BITBUCKET_URL);
  git(clone, 'fetch', '-q', 'origin');
  git(clone, 'fetch', '-q', 'forgejo');
  git(clone, 'checkout', '-q', '-b', 'main', 'forgejo/main');
  return { root, live, archive, clone, archived };
}

/** Pull request #7, its head read from the live repository; reviews hold their line conversations. */
function fakeForgejo(w) {
  const API = '/api/v1/repos/team/app';
  const me = { login: 'rev', full_name: 'Reviewer', email: 'rev@example.com' };
  const ana = { login: 'ana', full_name: 'Ana', email: 'ana@example.com' };
  const s = { reviews: [], issueComments: [], nextId: 100, unknown: [], posts: [], log: [] };
  const head = () => git(w.live, 'rev-parse', 'refs/heads/feature');
  const pr = () => ({
    number: 7, title: 'Subtract instead', user: ana, state: 'open', merged: false, draft: false, html_url: `${WEB}/team/app/pulls/7`, body: '',
    head: { ref: 'feature', label: 'feature', sha: head(), repo: { full_name: 'team/app' } }, base: { ref: 'main', label: 'main', sha: git(w.live, 'rev-parse', 'refs/heads/main'), repo: { full_name: 'team/app' } },
    created_at: '2026-12-01T10:00:00Z', updated_at: new Date(Date.parse('2026-12-01T10:00:00Z') + s.nextId * 1000).toISOString(), comments: 0, review_comments: 0,
  });
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    const u = new URL(url);
    const p = u.pathname.startsWith(API) ? u.pathname.slice(API.length) : null;
    const now = new Date(Date.now() + s.nextId * 1000).toISOString();
    let answer = null;
    let m = null;
    if (u.origin !== WEB) answer = null;
    else if (method === 'GET' && u.pathname === '/api/v1/user') answer = [200, me];
    else if (method === 'GET' && p === '/pulls') answer = [200, u.searchParams.get('state') === 'closed' ? [] : [pr()]];
    else if (method === 'GET' && p === '/pulls/7') answer = [200, pr()];
    else if (method === 'GET' && p === '/pulls/7/reviews') answer = [200, s.reviews.map((r) => ({ id: r.id, user: r.user, state: r.state, official: false, stale: false, dismissed: false, comments_count: r.comments.length, commit_id: r.commit, submitted_at: r.updated, updated_at: r.updated }))];
    else if ((m = /^\/pulls\/7\/reviews\/(\d+)\/comments$/.exec(p ?? '')) && method === 'GET') answer = [200, s.reviews.find((r) => r.id === Number(m[1]))?.comments ?? []];
    else if (m && method === 'POST') {
      const review = s.reviews.find((r) => r.id === Number(m[1]));
      const comment = { id: s.nextId++, user: me, body: body.body, path: body.path, position: body.new_position ?? 0, original_position: body.old_position ?? 0, created_at: now, updated_at: now, pull_request_review_id: review.id, html_url: `${WEB}/team/app/pulls/7/files#issuecomment-${s.nextId}` };
      review.comments.push(comment);
      review.updated = now;
      s.posts.push({ kind: 'reply', review: review.id, ...body });
      answer = [200, comment];
    } else if (method === 'POST' && p === '/pulls/7/reviews') {
      const review = { id: s.nextId++, user: me, state: body.event === 'COMMENT' ? 'COMMENT' : body.event, comments: [], updated: now, commit: body.commit_id };
      for (const c of body.comments ?? []) review.comments.push({ id: s.nextId++, user: me, body: c.body, path: c.path, position: c.new_position ?? 0, original_position: c.old_position ?? 0, created_at: now, updated_at: now, pull_request_review_id: review.id });
      s.reviews.push(review);
      s.posts.push({ kind: 'review', ...body });
      answer = [200, { id: review.id, state: review.state, user: me, body: '', commit_id: body.commit_id, comments_count: review.comments.length, submitted_at: now, updated_at: now, official: false, stale: false, dismissed: false }];
    } else if (method === 'GET' && p === '/issues/7/comments') answer = [200, s.issueComments];
    else if (method === 'POST' && p === '/issues/7/comments') {
      const c = { id: s.nextId++, user: me, body: body.body, created_at: now, updated_at: now, html_url: `${WEB}/team/app/pulls/7#issuecomment-${s.nextId}` };
      s.issueComments.push(c);
      s.posts.push({ kind: 'general', ...body });
      answer = [201, c];
    } else if (method === 'GET' && p === '/pulls/7/commits') answer = [200, []];
    else if (method === 'GET' && p === '/issues/7/timeline') answer = [200, []];
    else if (method === 'GET' && /^\/commits\/[0-9a-f]+\/status$/.test(p ?? '')) answer = [200, { state: 'success', sha: p.split('/')[2], total_count: 1, statuses: [{ context: 'ci', status: 'success' }] }];
    else if (method === 'GET' && /^\/branches\/.+/.test(p ?? '')) answer = [200, { name: decodeURIComponent(p.slice('/branches/'.length)), protected: false, user_can_merge: true, user_can_push: true }];
    if (!answer) {
      s.unknown.push(`${method} ${url}`);
      answer = [404, { message: 'not found', url: '' }];
    }
    const [status, value] = answer;
    s.log.push({ method, url, body, status, answer: value });
    const text = JSON.stringify(value);
    return { status, text: async () => text, headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) } };
  };
  return { s, fetch, head };
}

function setup(script) {
  const { ReviewService } = require('../electron/review-service');
  const { Forge } = require('../electron/review-forge');
  const w = movedWorld();
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const service = new ReviewService({
    db,
    secrets: { encrypt: (text) => `enc:${text}`, decrypt: (cipher) => cipher.replace(/^enc:/, '') },
    fetch: async (url) => { throw new Error(`no network in tests: ${url}`); },
    profiles: { list: () => [{ id: 'p', name: 'Main' }] },
    resolvePath: async () => process.env.PATH,
    notify: () => {},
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
  if (service.migrations) service.migrations.forge = forge;
  service.store.setPref('me', 'Reviewer');
  const repo = service.store.saveRepo({ name: 'App', provider: 'FORGEJO', baseUrl: WEB, owner: 'team', slug: 'app', localPath: w.clone, token: 'fj', checkCommand: 'grep -q "a + b" app.js' });
  return { service, w, fj, repo, claude };
}

test('Forgejo, a fix all the way in a moved clone: published finding → fix on the live head → check → answered in its review → handed back and pushed to forgejo, the archive untouched', { skip }, async (t) => {
  const { service, w, fj, repo, claude } = setup([
    async (options) => {
      assert.equal(options.kind, 'review');
      return { structured: { summary: 'One real bug.', findings: [{ file: 'app.js', line: 2, severity: 'blocker', category: 'BUG', title: 'add subtracts', body: 'It returns a - b.', suggestion: 'return a + b;' }] } };
    },
    async (options) => {
      assert.equal(options.kind, 'fix');
      // The workshop stands on what Forgejo has now, the commit pushed after the move included.
      assert.equal(git(options.cwd, 'rev-parse', 'HEAD'), fj.head(), 'on the live head, not the archive\'s');
      assert.ok(fs.existsSync(path.join(options.cwd, 'notes.md')));
      assert.match(options.prompt, /grep -q "a \+ b" app\.js/, 'the repository\'s check is named');
      write(options.cwd, 'app.js', 'function add(a, b) {\n  return a + b;\n}\n');
      // Its own test run wrote these: coverage goes, the new snapshot of the test it wrote stays (and is said).
      write(options.cwd, 'coverage/lcov.info', 'TN:\n');
      write(options.cwd, 'test/__snapshots__/add.test.js.snap', 'exports[`add 1`] = `3`;\n');
      write(options.cwd, 'test/add.test.js', 'expect(add(1, 2)).toMatchSnapshot();\n');
      return { structured: { fixed: true, summary: 'Put the plus back.', files: ['app.js', 'test/add.test.js'] } };
    },
  ]);
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }));
  const call = async (name, args) => {
    const out = await service.call(name, args);
    assert.notEqual(out?.ok, false, `${name}: ${out?.error}`);
    return out;
  };

  await call('refreshPrs', { repoId: repo.id });
  assert.equal(service.store.pr(repo.id, 7).headSha, fj.head());
  await call('review', { repoId: repo.id, prId: 7 });
  const published = await call('publishAll', { repoId: repo.id, prId: 7 });
  assert.equal(published.published, 1, JSON.stringify(published));
  const review = fj.s.reviews[0];
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  assert.equal(service.store.finding(f.id).publishedId, `rc-${review.comments[0].id}`);

  const fixed = await call('fix', { findingId: f.id });
  assert.equal(fixed.fix.state, 'COMMITTED');
  const workshop = fixed.fix.workspace;
  const sha = git(workshop, 'rev-parse', 'HEAD');
  assert.deepEqual(git(workshop, 'show', '--name-only', '--format=', sha).split('\n').sort(), ['app.js', 'test/__snapshots__/add.test.js.snap', 'test/add.test.js'], 'the coverage report is not in the fix; the snapshot of its new test is');
  assert.match(git(workshop, 'stash', 'list'), /test run or build/);
  const row = service.store.fix(fixed.fix.id);
  assert.ok(row.log.some((line) => /Not committed, set aside.*coverage\/lcov\.info/.test(line)), 'what was set aside is said');
  assert.ok(row.log.some((line) => /Kept in the commit though it did not name it: test\/__snapshots__\/add\.test\.js\.snap \(a new test snapshot\)/.test(line)), 'what was kept on the benefit of the doubt is said');
  assert.equal(row.check.state, 'PASSED', row.check.output);

  // Answered inside the review it was published in, on its line — not a new review, not a general comment.
  const replies = fj.s.posts.filter((one) => one.kind === 'reply');
  assert.equal(replies.length, 1, JSON.stringify(fj.s.posts));
  assert.equal(replies[0].review, review.id);
  assert.equal(replies[0].path, 'app.js');
  assert.match(replies[0].body, new RegExp(`Put the plus back\\.[\\s\\S]*${sha.slice(0, 7)}`));
  assert.equal(fj.s.posts.filter((one) => one.kind === 'review').length, 1, 'only the review that published the finding');
  assert.ok(row.replyId);

  const archiveBefore = git(w.archive, 'rev-parse', 'refs/heads/feature');
  const given = await call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(given.remote, 'forgejo');
  assert.equal(given.pushed?.ok, true, JSON.stringify(given.pushed));
  assert.equal(git(w.live, 'rev-parse', 'refs/heads/feature'), sha, 'the fix is on Forgejo\'s branch');
  assert.equal(git(w.archive, 'rev-parse', 'refs/heads/feature'), archiveBefore, 'the archive is untouched');
  assert.equal(archiveBefore, w.archived);
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 0);
  assert.equal(fj.head(), sha, 'the pull request\'s head is the fix');

  assert.equal(claude.runs.length, 2, 'one review, one fix: nothing else was paid for');
  assert.deepEqual(fj.s.unknown, []);
  const problems = fj.s.log.flatMap((one) => [...requestProblems(one, { web: WEB }), ...answerProblems({ ...one, body: one.answer }, { web: WEB })]);
  assert.deepEqual(problems, []);
});

test('Forgejo, a moved clone with only the archive: Fix is refused before any run, naming the remote to add; added while the app runs, the next Fix works', { skip }, async (t) => {
  const { service, w, fj, repo, claude } = setup([
    async () => ({ structured: { summary: 's', findings: [{ file: 'app.js', line: 2, severity: 'blocker', category: 'BUG', title: 'add subtracts', body: 'It returns a - b.' }] } }),
    async (options) => {
      write(options.cwd, 'app.js', 'function add(a, b) {\n  return a + b;\n}\n');
      return { structured: { fixed: true, summary: 'Put the plus back.', files: ['app.js'] } };
    },
  ]);
  t.after(() => fs.rmSync(w.root, { recursive: true, force: true }));
  await service.call('refreshPrs', { repoId: repo.id });
  assert.equal((await service.call('review', { repoId: repo.id, prId: 7 })).ok, true);
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  // The Forgejo remote is taken away: only the archived Bitbucket origin is left.
  git(w.clone, 'remote', 'remove', 'forgejo');
  const refused = await service.call('fix', { findingId: f.id });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /no remote on Forgejo for team\/app[\s\S]*remote add forgejo https:\/\/git\.example\.com\/team\/app\.git/);
  assert.equal(claude.runs.length, 1, 'no paid run on the archive');
  assert.equal(service.store.fixesForFinding(f.id).length, 0);
  // Added back while the app runs: seen at once, nothing to restart or forget by hand.
  git(w.clone, 'remote', 'add', 'forgejo', FORGEJO_URL);
  const fixed = await service.call('fix', { findingId: f.id });
  assert.equal(fixed.ok, true, fixed.error);
  assert.equal(git(fixed.fix.workspace, 'rev-parse', 'HEAD~1'), fj.head());
  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(given.ok, true, given.error);
  assert.equal(given.remote, 'forgejo');
  assert.equal(git(w.archive, 'rev-parse', 'refs/heads/feature'), w.archived);
});
