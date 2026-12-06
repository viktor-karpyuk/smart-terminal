'use strict';

/*
 * Every request the Forgejo adapter can make, held to Forgejo's own API
 * (test/fixtures/forgejo-api.json, from the server's swagger): each public
 * method of the adapter is driven once against a fake server that writes down
 * what it was asked and answers only with fields the API has. Then each
 * request in that log must be a route and method the API has, with query
 * names and body fields it takes — and what the adapter made of the answers
 * must be right, which it can only be if every field it reads is one Forgejo sends.
 */

const test = require('node:test');
const assert = require('node:assert');
const { Forge, Forgejo } = require('../electron/review-forge');
const { requestProblems, answerProblems, route } = require('./forgejo-spec');

const WEB = 'https://git.example.com';
const API = '/api/v1/repos/team/app';
const repo = { id: 'f', name: 'app', provider: 'FORGEJO', baseUrl: WEB, owner: 'team', slug: 'app', token: 'fj-token' };
const ana = { login: 'ana', full_name: 'Ana Gómez', email: 'ana@example.com' };
const rev = { login: 'rev', full_name: 'Reviewer', email: 'rev@example.com' };
const bo = { login: 'bo', full_name: 'Bo', email: 'bo@example.com' };

const pull = (number, extra = {}) => ({
  number, title: `PR ${number}`, user: ana, state: 'open', merged: false, html_url: `${WEB}/team/app/pulls/${number}`, draft: false, mergeable: true,
  head: { ref: 'feature/x', label: 'feature/x', sha: 'h1', repo: { full_name: 'team/app' } },
  base: { ref: 'main', sha: 'm2', repo: { full_name: 'team/app' } }, merge_base: 'm1',
  comments: 1, review_comments: 2, updated_at: '2026-12-01T10:00:00Z', created_at: '2026-11-30T09:00:00Z', body: 'why', ...extra,
});

/** A fake Forgejo: routes by "METHOD path" (query left out), answers spec-shaped bodies, logs every request and answer. */
function server() {
  const log = [];
  const reviews = [
    { id: 1, user: bo, state: 'REQUEST_REVIEW', official: true, comments_count: 0 },
    { id: 2, user: bo, state: 'APPROVED', official: true, stale: false, dismissed: false, comments_count: 0, submitted_at: '2026-12-01T10:00:00Z' },
    { id: 3, user: rev, state: 'COMMENT', comments_count: 1, updated_at: '2026-12-01T11:00:00Z' },
    { id: 4, user: rev, state: 'APPROVED', official: false, comments_count: 0 },
    { id: 5, user: null, team: { name: 'leads' }, state: 'REQUEST_REVIEW', official: true, comments_count: 0 },
  ];
  const routes = {
    'GET /api/v1/user': () => [200, rev],
    [`GET ${API}`]: () => [200, { full_name: 'team/app', default_branch: 'main' }],
    [`GET ${API}/pulls`]: (u) => [200, u.searchParams.get('state') === 'open' ? [pull(7)] : [pull(6, { state: 'closed', merged: true, merged_at: '2026-11-29T10:00:00Z', merge_commit_sha: 'mc6' })]],
    [`POST ${API}/pulls`]: () => [201, { number: 9, html_url: `${WEB}/team/app/pulls/9` }],
    [`GET ${API}/pulls/7`]: () => [200, pull(7)],
    [`GET ${API}/pulls/main/feature/x`]: () => [200, pull(7)],
    [`PATCH ${API}/pulls/7`]: () => [201, pull(7, { state: 'closed' })],
    [`GET ${API}/pulls/7/reviews`]: () => [200, reviews],
    [`POST ${API}/pulls/7/reviews`]: () => [200, { id: 20, state: 'COMMENT', html_url: `${WEB}/team/app/pulls/7#r20` }],
    [`GET ${API}/pulls/7/reviews/3/comments`]: () => [200, [{ id: 30, user: rev, body: 'look', path: 'a.js', position: 4, original_position: 0, created_at: '2026-12-01T11:00:00Z', pull_request_review_id: 3 }]],
    [`POST ${API}/pulls/7/reviews/3/comments`]: () => [200, { id: 31, html_url: `${WEB}/team/app/pulls/7#c31` }],
    [`GET ${API}/pulls/7/reviews/20/comments`]: () => [200, [{ id: 40, user: rev, body: 'on a line', path: 'b.js', position: 2, html_url: `${WEB}/team/app/pulls/7#c40` }]],
    // Dismissing takes an admin: our own approval, saying nothing on a line, is deleted instead.
    [`POST ${API}/pulls/7/reviews/4/dismissals`]: () => [403, { message: 'Must be repo admin', url: '' }],
    [`DELETE ${API}/pulls/7/reviews/4`]: () => [204, null],
    [`GET ${API}/pulls/7/commits`]: () => [200, [
      { sha: 'c1', author: ana, commit: { message: 'first\n\nbody', author: { name: 'Ana', date: '2026-11-30T09:00:00Z' }, committer: { date: '2026-11-30T09:00:00Z' } } },
      { sha: 'c2', author: ana, commit: { message: 'second', author: { name: 'Ana', date: '2026-11-30T10:00:00Z' }, committer: { date: '2026-11-30T10:00:00Z' } } },
    ]],
    [`GET ${API}/issues/7/comments`]: () => [200, [{ id: 10, user: ana, body: 'general', created_at: '2026-12-01T09:00:00Z' }]],
    [`POST ${API}/issues/7/comments`]: () => [201, { id: 11, html_url: `${WEB}/team/app/pulls/7#issuecomment-11` }],
    [`GET ${API}/issues/7/timeline`]: () => [200, [{ type: 'pull_scheduled_merge', created_at: '2026-12-01T10:00:00Z' }, { type: 'pull_cancel_scheduled_merge', created_at: '2026-12-01T10:05:00Z' }]],
    [`POST ${API}/pulls/7/merge`]: (u, body) => (body.merge_when_checks_succeed ? [201, null] : [200, null]),
    [`DELETE ${API}/pulls/7/merge`]: () => [204, null],
    [`POST ${API}/pulls/7/update`]: () => [200, null],
    [`GET ${API}/branches/main`]: () => [200, { name: 'main', protected: true, required_approvals: 2, enable_status_check: true, status_check_contexts: ['ci'], user_can_merge: true, effective_branch_protection_name: 'main' }],
    [`GET ${API}/branches/release/1.2`]: () => [200, { name: 'release/1.2', protected: false, user_can_merge: true }],
    [`GET ${API}/branch_protections/main`]: () => [200, { rule_name: 'main', block_on_outdated_branch: true, block_on_rejected_reviews: true, block_on_official_review_requests: false, dismiss_stale_approvals: true }],
    [`GET ${API}/commits/h1/status`]: () => [200, { state: 'failure', sha: 'h1', total_count: 2, statuses: [{ context: 'ci', status: 'failure', target_url: `${WEB}/team/app/actions/runs/3/jobs/0` }, { context: 'lint', status: 'success', target_url: '' }] }],
    'GET /team/app/actions/runs/3/jobs/0/logs': () => [200, 'FAIL add.test.js\n', 'text/plain'],
  };
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const handler = u.origin === WEB ? routes[`${method} ${u.pathname}`] : null;
    const [status, answer, type] = handler ? handler(u, body ?? {}) : [404, { message: 'not found', url: '' }];
    log.push({ method, url, body, status, answer, headers: init.headers ?? {} });
    const text = typeof answer === 'string' ? answer : answer === null ? '' : JSON.stringify(answer);
    const headers = { 'content-type': type ?? 'application/json' };
    return { status, text: async () => text, headers: { get: (name) => headers[name.toLowerCase()] ?? null } };
  };
  return { forge: new Forge({ fetch, sleep: async () => {}, random: () => 0 }), log };
}

test('every request the Forgejo adapter makes is one the Forgejo API has, and it reads only fields the API sends', async () => {
  const { forge, log } = server();
  const fj = forge.of(repo);
  const done = new Set();
  const run = async (name, ...args) => {
    done.add(name);
    return fj[name](...args);
  };

  const { prs } = await run('listOpen');
  assert.deepEqual(prs.map((one) => [one.id, one.sourceBranch, one.targetBranch, one.headSha, one.behindTarget, one.forgeMergeable, one.commentCount, one.authorEmail]),
    [[7, 'feature/x', 'main', 'h1', true, 'clean', 3, 'ana@example.com']]);
  const merged = await run('search', ['MERGED']);
  assert.deepEqual(merged.map((one) => [one.id, one.state, one.mergeCommit]), [[6, 'MERGED', 'mc6']]);
  assert.deepEqual((await run('forBranch', 'feature/x')).map((one) => one.id), [7, 6]);
  assert.equal((await run('forBaseHead', 'main', 'feature/x')).id, 7, 'the pair asked directly, the branch\'s slash kept');
  assert.equal(await run('upToDate', 7), false, 'merge base m1, target at m2');

  const got = await run('get', 7);
  assert.deepEqual([got.approvedBy, got.changesRequestedBy], [['Bo', 'Reviewer'], []]);
  assert.deepEqual(got.approvalNotes, { unofficial: ['Reviewer'], stale: [], requested: ['team leads'], headSha: 'h1' });
  assert.equal((await run('reviews', 7)).length, 5);
  const comments = await run('comments', 7);
  assert.deepEqual(comments.map((one) => [one.commentId, one.inlinePath, one.inlineLine]), [['ic-10', null, null], ['rc-30', 'a.js', 4]]);
  const commits = await run('commits', 7);
  assert.deepEqual(commits.map((one) => [one.sha, one.subject, one.body]), [['c2', 'second', ''], ['c1', 'first', 'body']]);

  assert.equal((await run('comment', 7, 'hello')).id, 'ic-11');
  assert.equal((await run('lineComment', 7, 'on a line', 'b.js', 2, 'h1')).id, 'rc-40');
  assert.equal((await run('reply', 7, 'rc-30', 'answer')).id, 'rc-31');
  assert.equal((await run('inline', 7, 'no line', 'c.js', null, 'h1')).id, 'ic-11');
  await run('review', 7, 'COMMENT', 'said');
  await run('approve', 7);
  await run('requestChanges', 7);
  // Our approval (#4) is withdrawn; the change request is not ours: said.
  await run('unapprove', 7);
  await assert.rejects(run('undoRequestChanges', 7), /no change request of yours/);
  await run('withdraw', 7, 'APPROVED');
  await run('decline', 7, 'not needed');

  assert.equal(await run('merge', 7, { message: 'Title\n\nBody', strategy: 'SQUASH', headSha: 'h1', closeSourceBranch: true }), `${WEB}/team/app/pulls/7`);
  assert.deepEqual(await fj.merge(7, { message: 'T', strategy: 'MERGE_COMMIT', headSha: 'h1', whenChecksPass: true }), { url: `${WEB}/team/app/pulls/7`, scheduled: true });
  assert.deepEqual(await run('updateBranch', 7, { style: 'rebase' }), { style: 'rebase', pending: false });
  await run('cancelAutoMerge', 7);
  assert.equal(await run('autoMergeScheduled', 7, '2026-12-01T10:00:00Z'), false, 'taken back after it was asked');

  const rules = await run('mergeRules', 'main');
  assert.equal(rules.requiredApprovals, 2);
  assert.deepEqual(rules.requiredChecks, ['ci']);
  assert.equal(rules.canMerge, true);
  assert.equal(rules.requireUpToDate, true);
  assert.equal(rules.blockOnChangesRequested, true);
  assert.equal(rules.ignoreStaleApprovals, true);
  assert.equal((await fj.mergeRules('release/1.2')).requiredApprovals, 0, 'a branch with a slash in its name is one path');

  const checks = await run('checks', 'h1');
  assert.equal(new URL(log.at(-1).url).searchParams.get('limit'), '50', 'the statuses are a page: the biggest one asked');
  assert.equal(checks.state, 'FAILED');
  assert.deepEqual(checks.failed.map((one) => [one.name, one.url]), [['ci', `${WEB}/team/app/actions/runs/3/jobs/0`]]);
  assert.equal(await run('checkLog', checks.failed[0]), 'FAIL add.test.js\n');

  assert.deepEqual(await run('createPr', { title: 'Revert', description: 'd', source: 'release/1.2', destination: 'main' }), { id: 9, url: `${WEB}/team/app/pulls/9` });
  assert.equal((await run('me')).login, 'rev');
  assert.equal((await run('info')).full_name, 'team/app');
  assert.match(await run('notFoundReason'), /pull requests/, "the repository reads: so a 404 is about its pull requests");

  // Every public method was driven: a new one has to be added here, and so held to the API too.
  const internal = new Set(['constructor', 'headers', 'json', 'paged', 'email', 'ownDomain', 'toPr']);
  const methods = Object.getOwnPropertyNames(Forgejo.prototype).filter((name) => !internal.has(name));
  assert.deepEqual(methods.filter((name) => !done.has(name)), [], 'a method of the adapter not driven against the API');

  // The log: every request a route the API has, its query names and body fields the API's own.
  const problems = log.flatMap((one) => [...requestProblems(one, { web: WEB }), ...answerProblems({ ...one, body: one.answer }, { web: WEB })]);
  assert.deepEqual(problems, []);
  assert.ok(log.every((one) => new URL(one.url).origin === WEB), 'nothing asked anywhere but the server');
  assert.ok(log.every((one) => one.headers.Authorization === 'token fj-token'), 'with the token, on every request');
  const routes = [...new Set(log.map((one) => `${one.method} ${route(one.method, one.url, { web: WEB }).template}`))].sort();
  assert.deepEqual(routes, [
    'DELETE /repos/{owner}/{repo}/pulls/{index}/merge',
    'DELETE /repos/{owner}/{repo}/pulls/{index}/reviews/{id}',
    'GET /repos/{owner}/{repo}',
    'GET /repos/{owner}/{repo}/branch_protections/{name}',
    'GET /repos/{owner}/{repo}/branches/{branch}',
    'GET /repos/{owner}/{repo}/commits/{ref}/status',
    'GET /repos/{owner}/{repo}/issues/{index}/comments',
    'GET /repos/{owner}/{repo}/issues/{index}/timeline',
    'GET /repos/{owner}/{repo}/pulls',
    'GET /repos/{owner}/{repo}/pulls/{base}/{head}',
    'GET /repos/{owner}/{repo}/pulls/{index}',
    'GET /repos/{owner}/{repo}/pulls/{index}/commits',
    'GET /repos/{owner}/{repo}/pulls/{index}/reviews',
    'GET /repos/{owner}/{repo}/pulls/{index}/reviews/{id}/comments',
    'GET /user',
    'GET {owner}/{repo}/actions/runs/{run}/jobs/{job}/logs',
    'PATCH /repos/{owner}/{repo}/pulls/{index}',
    'POST /repos/{owner}/{repo}/issues/{index}/comments',
    'POST /repos/{owner}/{repo}/pulls',
    'POST /repos/{owner}/{repo}/pulls/{index}/merge',
    'POST /repos/{owner}/{repo}/pulls/{index}/reviews',
    'POST /repos/{owner}/{repo}/pulls/{index}/reviews/{id}/comments',
    'POST /repos/{owner}/{repo}/pulls/{index}/reviews/{id}/dismissals',
    'POST /repos/{owner}/{repo}/pulls/{index}/update',
  ]);
  // The bodies, field by field, where the names are the API's own spelling.
  const merges = log.filter((one) => one.method === 'POST' && /\/merge$/.test(new URL(one.url).pathname));
  assert.deepEqual(merges[0].body, { Do: 'squash', MergeTitleField: 'Title', MergeMessageField: 'Body', delete_branch_after_merge: true, head_commit_id: 'h1' });
  assert.equal(merges[1].body.merge_when_checks_succeed, true);
  assert.equal(new URL(log.find((one) => /\/update$/.test(new URL(one.url).pathname)).url).searchParams.get('style'), 'rebase');
  assert.deepEqual(log.find((one) => one.method === 'POST' && new URL(one.url).pathname === `${API}/pulls`).body, { title: 'Revert', body: 'd', head: 'release/1.2', base: 'main' });
});

test('the API check itself: an unknown route, a query name, a body field or an answer field the API does not have is caught', () => {
  assert.deepEqual(requestProblems({ method: 'GET', url: `${WEB}/api/v1/repos/team/app/pull/7/checks` }), ['GET /api/v1/repos/team/app/pull/7/checks is not in the Forgejo API']);
  assert.deepEqual(requestProblems({ method: 'PUT', url: `${WEB}/api/v1/repos/team/app/pulls/7/merge` }), ['PUT /api/v1/repos/team/app/pulls/7/merge is not in the Forgejo API']);
  assert.deepEqual(requestProblems({ method: 'GET', url: `${WEB}/api/v1/repos/team/app/pulls?head=feature` }), ['GET /repos/{owner}/{repo}/pulls: no query parameter "head"']);
  assert.deepEqual(requestProblems({ method: 'POST', url: `${WEB}/api/v1/repos/team/app/pulls/7/merge`, body: { Do: 'merge', sha: 'x' } }), ['POST /repos/{owner}/{repo}/pulls/{index}/merge body: sha (not a field of MergePullRequestOption)']);
  assert.deepEqual(requestProblems({ method: 'POST', url: `${WEB}/api/v1/repos/team/app/pulls/7/reviews`, body: { event: 'COMMENT', comments: [{ path: 'a', line: 2 }] } }), ['POST /repos/{owner}/{repo}/pulls/{index}/reviews body: comments[0].line (not a field of CreatePullReviewComment)']);
  assert.deepEqual(answerProblems({ method: 'GET', url: `${WEB}/api/v1/repos/team/app/pulls/7`, status: 200, body: { number: 7, head: { sha: 'x', commit: 'y' } } }), ['GET /repos/{owner}/{repo}/pulls/{index} → 200: head.commit (not a field of PRBranchInfo)']);
  assert.deepEqual(route('GET', `${WEB}/api/v1/repos/team/app/pulls/pinned`).template, '/repos/{owner}/{repo}/pulls/pinned', 'a literal route before a templated one');
  assert.equal(route('GET', `${WEB}/api/v1/repos/team/app/branches/feature/x/y`).template, '/repos/{owner}/{repo}/branches/{branch}');
  assert.equal(route('GET', `${WEB}/team/app/actions/runs/1/jobs/2/logs`, { web: WEB }).web, true);
  assert.equal(route('GET', `${WEB}/team/app/settings`, { web: WEB }), null);
});
