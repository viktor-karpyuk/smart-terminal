'use strict';

/*
 * Forgejo without a network: a fake server that answers the endpoints the
 * reviewer uses, from what the test put in it, and writes down what it was asked.
 */

const test = require('node:test');
const assert = require('node:assert');
const { Forge, parseHostRemote, remoteIsRepo } = require('../electron/review-forge');
const { requestProblems, answerProblems } = require('./forgejo-spec');

/** Every request and answer of every fake server in this file, held to Forgejo's API by the last test. */
const asked = [];

const WEB = 'https://git.example.com';
const API = `${WEB}/api/v1/repos/team/app`;
const repo = { id: 'f', name: 'app', provider: 'FORGEJO', baseUrl: WEB, owner: 'team', slug: 'app', token: 'fj-token' };
const ana = { login: 'ana', full_name: 'Ana Gómez', email: 'ana@example.com' };
const bo = { login: 'bo', full_name: '', email: 'bo@noreply.example.com' };

function server(given) {
  // Who the token is: its address says which domain the people's addresses may be at.
  const routes = { [`GET ${WEB}/api/v1/user`]: { body: { login: 'rev', email: 'rev@example.com' } }, ...given };
  const calls = [];
  const fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, headers: init?.headers ?? {}, body: init?.body ? JSON.parse(init.body) : undefined });
    const path = url.replace(/[?&]limit=50/, '').replace(/\?$/, '');
    const route = routes[`${method} ${path}`] ?? routes[`${method} ${url}`];
    const value = typeof route === 'function' ? route(calls[calls.length - 1]) : route;
    const answer = value ?? { status: 404, body: { message: 'not found' } };
    asked.push({ method, url, body: init?.body, status: answer.status ?? 200, answer: answer.body });
    const headers = new Map(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { status: answer.status ?? 200, text: async () => JSON.stringify(answer.body ?? {}), headers: { get: (name) => headers.get(name.toLowerCase()) ?? null } };
  };
  return { forge: new Forge({ fetch, sleep: async () => {}, random: () => 0 }), calls };
}

const pr = (number, extra = {}) => ({
  number, title: `PR ${number}`, user: ana, state: 'open', merged: false, html_url: `${WEB}/team/app/pulls/${number}`,
  head: { ref: 'feature', sha: 'abc123', repo: { full_name: 'team/app' } }, base: { ref: 'develop', repo: { full_name: 'team/app' } },
  comments: 2, review_comments: 1, updated_at: '2026-12-01T10:20:30Z', created_at: '2026-11-30T09:00:00Z', body: 'why', ...extra,
});

test('Forgejo is asked with a token header, pages by Link, and maps a pull request with its author\'s email', async () => {
  const { forge, calls } = server({
    [`GET ${API}/pulls?state=open&sort=recentupdate`]: { body: [pr(3)], headers: { link: `<${API}/pulls?state=open&sort=recentupdate&limit=50&page=2>; rel="next"` } },
    [`GET ${API}/pulls?state=open&sort=recentupdate&limit=50&page=2`]: { body: [pr(4, { title: 'WIP: not yet', user: bo })] },
  });
  const { prs } = await forge.of(repo).listOpen();
  assert.equal(calls[0].headers.Authorization, 'token fj-token');
  assert.deepEqual(prs.map((one) => [one.id, one.author, one.authorEmail, one.isDraft]), [[3, 'Ana Gómez', 'ana@example.com', false], [4, 'bo', null, true]]);
  assert.equal(prs[0].sourceBranch, 'feature');
  assert.equal(prs[0].url, `${WEB}/team/app/pulls/3`);
  assert.equal(prs[0].commentCount, 3);
});

test('a repository without a server address says so instead of calling anywhere', () => {
  const { forge } = server({});
  assert.throws(() => forge.of({ ...repo, baseUrl: null }), /no Forgejo address/);
});

test('stances: the latest standing review per person, dismissed ones not counting', async () => {
  const { forge } = server({
    [`GET ${API}/pulls/3`]: { body: pr(3) },
    [`GET ${API}/pulls/3/reviews`]: { body: [
      { id: 1, user: bo, state: 'REQUEST_CHANGES' },
      { id: 2, user: ana, state: 'APPROVED', dismissed: true },
      { id: 3, user: bo, state: 'APPROVED' },
      { id: 4, user: { login: 'cy', full_name: 'Cy' }, state: 'REQUEST_CHANGES' },
      { id: 5, user: { login: 'cy', full_name: 'Cy' }, state: 'COMMENT' },
    ] },
  });
  const got = await forge.of(repo).get(3);
  assert.deepEqual(got.approvedBy, ['bo']);
  assert.deepEqual(got.changesRequestedBy, ['Cy']);
});

test('comments: a review is a conversation on its line — the first roots, the rest of that review answer it; a draft review is not read', async () => {
  const { forge } = server({
    [`GET ${API}/issues/3/comments`]: { body: [{ id: 10, user: ana, body: 'general', created_at: '2026-12-01T10:00:00Z' }] },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 7, comments_count: 2 }, { id: 8, comments_count: 1 }, { id: 9, comments_count: 0 }, { id: 11, comments_count: 1, state: 'PENDING' }] },
    [`GET ${API}/pulls/3/reviews/7/comments`]: { body: [
      { id: 70, user: ana, body: 'root', path: 'a.js', position: 4, created_at: '2026-12-01T11:00:00Z' },
      { id: 71, user: bo, body: 'answer', path: 'a.js', position: 4, created_at: '2026-12-01T12:00:00-03:00' },
    ] },
    [`GET ${API}/pulls/3/reviews/8/comments`]: { body: [{ id: 81, user: bo, body: 'elsewhere', path: 'b.js', position: 0, original_position: 9, created_at: '2026-12-01T12:30:00Z' }] },
    [`GET ${API}/pulls/3/reviews/11/comments`]: { body: [{ id: 110, user: bo, body: 'draft', path: 'a.js', position: 4, created_at: '2026-12-01T13:00:00Z' }] },
  });
  const comments = await forge.of(repo).comments(3);
  assert.deepEqual(comments.map((one) => [one.commentId, one.inlinePath, one.inlineLine, one.parentId]), [
    ['ic-10', null, null, null], ['rc-70', 'a.js', 4, null], ['rc-81', 'b.js', null, null], ['rc-71', 'a.js', 4, 'rc-70'],
  ]);
  assert.equal(comments.find((one) => one.commentId === 'rc-71').createdOn, '2026-12-01T15:00:00.000Z', 'in UTC, as the app compares them');
});

test('a comment on a line goes as a review with one comment on the head, and its id is the comment\'s', async () => {
  const { forge, calls } = server({
    [`GET ${WEB}/api/v1/user`]: { body: { login: 'rev' } },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 2, user: { login: 'rev' }, state: 'COMMENT' }] },
    [`POST ${API}/pulls/3/reviews`]: { body: { id: 21, html_url: `${WEB}/team/app/pulls/3#r21` } },
    [`GET ${API}/pulls/3/reviews/21/comments`]: { body: [
      { id: 210, path: 'a.js', body: 'a draft of mine that went with it' },
      { id: 211, path: 'a.js', body: 'look here', html_url: `${WEB}/team/app/pulls/3/files#issuecomment-211` },
    ] },
  });
  const posted = await forge.of(repo).inline(3, 'look here', 'a.js', 12, 'abc123');
  assert.deepEqual(posted, { id: 'rc-211', url: `${WEB}/team/app/pulls/3/files#issuecomment-211` });
  assert.deepEqual(calls.find((call) => call.method === 'POST').body, { event: 'COMMENT', body: '', commit_id: 'abc123', comments: [{ path: 'a.js', body: 'look here', new_position: 12 }] });
});

test('an answer to a line comment goes into its review, on its line and side; to a general one, as a general comment', async () => {
  const { forge, calls } = server({
    [`GET ${API}/issues/3/comments`]: { body: [] },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 7, comments_count: 2 }] },
    [`GET ${API}/pulls/3/reviews/7/comments`]: { body: [
      { id: 70, user: ana, body: 'root', path: 'a.js', position: 4, created_at: '2026-12-01T11:00:00Z' },
      { id: 72, user: ana, body: 'old', path: 'a.js', position: 0, original_position: 6, created_at: '2026-12-01T11:00:01Z' },
    ] },
    [`POST ${API}/pulls/3/reviews/7/comments`]: (call) => ({ body: { id: call.body.old_position ? 222 : 221 } }),
    [`POST ${API}/issues/3/comments`]: { status: 201, body: { id: 30, html_url: `${WEB}/team/app/pulls/3#issuecomment-30` } },
  });
  const onLine = await forge.of(repo).reply(3, 'rc-70', 'fixed');
  assert.equal(onLine.id, 'rc-221');
  const posts = calls.filter((call) => call.method === 'POST');
  assert.deepEqual(posts[0].body, { path: 'a.js', body: 'fixed', new_position: 4 });
  const onOld = await forge.of(repo).reply(3, 'rc-72', 'right');
  assert.equal(onOld.id, 'rc-222');
  assert.deepEqual(calls.filter((call) => call.method === 'POST')[1].body, { path: 'a.js', body: 'right', old_position: 6 });
  assert.ok(!calls.some((call) => call.method === 'POST' && call.url.endsWith('/pulls/3/reviews')), 'no new review for an answer');
  const general = await forge.of(repo).reply(3, 'ic-10', 'thanks');
  assert.deepEqual(general, { id: 'ic-30', url: `${WEB}/team/app/pulls/3#issuecomment-30` });
});

test('a Forgejo merge names the reviewed head, and a refusal says why', async () => {
  const { forge, calls } = server({
    [`POST ${API}/pulls/3/merge`]: { status: 405, body: { message: 'PR is not ready to be merged: Not all required status checks successful' } },
    [`GET ${API}/commits/abc123/status`]: { body: { state: 'failure', statuses: [{ context: 'ci/build', status: 'failure', target_url: 'https://ci/9' }, { context: 'lint', status: 'success' }] } },
  });
  const fj = forge.of(repo);
  await assert.rejects(fj.merge(3, { message: 'm', strategy: 'MERGE_COMMIT', headSha: 'abc123' }), (error) => error.reason === 'checks' && /Forgejo said/.test(error.message));
  assert.equal(calls.at(-1).body.head_commit_id, 'abc123');
  const checks = await fj.checks('abc123');
  assert.equal(checks.state, 'FAILED');
  assert.deepEqual(checks.failed, [{ name: 'ci/build', state: 'FAILED', url: 'https://ci/9' }]);
});

test('approve, request changes, merge with its strategy, and close', async () => {
  const { forge, calls } = server({
    [`POST ${API}/pulls/3/reviews`]: { body: { id: 1 } },
    [`POST ${API}/pulls/3/merge`]: { body: {} },
    [`PATCH ${API}/pulls/3`]: { status: 201, body: pr(3, { state: 'closed' }) },
    [`POST ${API}/issues/3/comments`]: { status: 201, body: { id: 5 } },
  });
  const fj = forge.of(repo);
  await fj.approve(3);
  await fj.requestChanges(3);
  const url = await fj.merge(3, { message: 'Merge it\n\nbecause', strategy: 'SQUASH', closeSourceBranch: true });
  await fj.decline(3, 'not needed');
  assert.deepEqual(calls.map((call) => [call.method, call.url.replace(API, '')]), [['POST', '/pulls/3/reviews'], ['POST', '/pulls/3/reviews'], ['POST', '/pulls/3/merge'], ['POST', '/issues/3/comments'], ['PATCH', '/pulls/3']]);
  assert.equal(calls[0].body.event, 'APPROVED');
  assert.equal(calls[1].body.event, 'REQUEST_CHANGES');
  assert.deepEqual(calls[2].body, { Do: 'squash', MergeTitleField: 'Merge it', MergeMessageField: 'because', delete_branch_after_merge: true });
  assert.equal(url, `${WEB}/team/app/pulls/3`);
  assert.deepEqual(calls[4].body, { state: 'closed' });
});

test('withdrawing dismisses our own latest review in that state', async () => {
  const { forge, calls } = server({
    [`GET ${WEB}/api/v1/user`]: { body: { login: 'ana' } },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 1, user: ana, state: 'APPROVED' }, { id: 2, user: bo, state: 'APPROVED' }, { id: 3, user: ana, state: 'COMMENT' }] },
    [`POST ${API}/pulls/3/reviews/1/dismissals`]: { body: {} },
  });
  await forge.of(repo).unapprove(3);
  assert.equal(calls[calls.length - 1].url, `${API}/pulls/3/reviews/1/dismissals`);
  await assert.rejects(forge.of(repo).undoRequestChanges(3), /no change request of yours/);
});

test('commits come newest first, with both times, whichever way the server lists them', async () => {
  const commit = (sha, at) => ({ sha, commit: { message: `${sha} subject\n\nbody`, author: { name: 'Ana', date: at }, committer: { date: at } } });
  const { forge } = server({
    [`GET ${API}/pulls/3/commits?verification=false&files=false`]: { body: [commit('old', '2026-12-01T10:00:00Z'), commit('new', '2026-12-02T10:00:00Z')] },
  });
  const commits = await forge.of(repo).commits(3);
  assert.deepEqual(commits.map((one) => one.sha), ['new', 'old']);
  assert.equal(commits[0].date, '2026-12-02T10:00:00Z');
  assert.equal(commits[0].committed, '2026-12-02T10:00:00Z');
  assert.equal(commits[0].body, 'body');
});

test('a remote on any server is read into its host, owner and repository', () => {
  assert.deepEqual(parseHostRemote('https://git.example.org/team/erp.git'), { host: 'git.example.org', port: '', prefix: '', owner: 'team', slug: 'erp', web: true });
  assert.deepEqual(parseHostRemote('https://me@git.example.com/team/app'), { host: 'git.example.com', port: '', prefix: '', owner: 'team', slug: 'app', web: true });
  assert.deepEqual(parseHostRemote('git@git.example.com:team/app.git'), { host: 'git.example.com', port: '', prefix: '', owner: 'team', slug: 'app', web: false });
  assert.equal(parseHostRemote('not a remote'), null);
});

test('http, a port, a server under a path, and an scp remote whose path starts with digits', () => {
  assert.deepEqual(parseHostRemote('http://git.example.com:3000/team/app.git'), { host: 'git.example.com', port: '3000', prefix: '', owner: 'team', slug: 'app', web: true });
  assert.deepEqual(parseHostRemote('https://example.com/forgejo/team/app'), { host: 'example.com', port: '', prefix: '/forgejo', owner: 'team', slug: 'app', web: true });
  assert.deepEqual(parseHostRemote('git@example.com:2222/team/app'), { host: 'example.com', port: '', prefix: '/2222', owner: 'team', slug: 'app', web: false });
  assert.deepEqual(parseHostRemote('ssh://git@example.com:2222/team/app.git'), { host: 'example.com', port: '', prefix: '', owner: 'team', slug: 'app', web: false });
  const under = { provider: 'FORGEJO', baseUrl: 'https://example.com/forgejo', owner: 'team', slug: 'app' };
  assert.equal(remoteIsRepo(under, 'https://example.com/forgejo/team/app.git'), true);
  assert.equal(remoteIsRepo(under, 'https://example.com/team/app.git'), false);
  assert.equal(remoteIsRepo(under, 'git@example.com:team/app.git'), true, 'over SSH the server has no path');
  assert.equal(remoteIsRepo({ provider: 'GITHUB', owner: 'o', slug: 'r' }, 'https://github.com.evil.example/o/r'), false);
  assert.equal(remoteIsRepo({ provider: 'GITHUB', owner: 'o', slug: 'r' }, 'https://github.com/o/r.git'), true);
  assert.equal(remoteIsRepo({ provider: 'BITBUCKET', owner: 'o', slug: 'r' }, 'git@bitbucket-work:o/r.git'), true);
});

test('the next page is asked on the server it was configured with, whatever the server says its root is', async () => {
  const { forge, calls } = server({
    [`GET ${API}/pulls?state=open&sort=recentupdate`]: { body: [pr(1)], headers: { Link: '<http://localhost:3000/api/v1/repos/team/app/pulls?state=open&sort=recentupdate&limit=50&page=2>; rel="next"' } },
    [`GET ${API}/pulls?state=open&sort=recentupdate&limit=50&page=2`]: { body: [pr(2)] },
  });
  const got = await forge.of(repo).listOpen({});
  assert.deepEqual(got.prs.map((one) => one.id), [1, 2]);
  assert.ok(calls.every((call) => call.url.startsWith(WEB)), calls.map((call) => call.url).join('\n'));
});

test('a merged pull request whose branch was deleted keeps its branch name', async () => {
  const gone = pr(5, { state: 'closed', merged: true, merged_at: '2026-12-01T00:00:00Z', head: { ref: 'refs/pull/5/head', label: 'feature/KS-1', sha: 'abc', repo: { full_name: 'team/app' } } });
  const { forge } = server({ [`GET ${API}/pulls/5`]: { body: gone } });
  const got = await forge.of(repo).get(5);
  assert.equal(got.sourceBranch, 'feature/KS-1');
});

test('a hidden address at the server\'s own host is not an address; a company one is', async () => {
  const hidden = { login: 'cy', full_name: 'Cy', email: 'cy@git.example.com' };
  const company = { login: 'dee', full_name: 'Dee', email: 'dee@example.com' };
  const { forge } = server({ [`GET ${API}/pulls?state=open&sort=recentupdate`]: { body: [pr(1, { user: hidden }), pr(2, { user: company })] } });
  const got = await forge.of(repo).listOpen({});
  assert.deepEqual(got.prs.map((one) => one.authorEmail), [null, 'dee@example.com']);
});

test('a finding on a line somebody spoke on first is a conversation of its own, and answers in it hang from it', async () => {
  const { forge } = server({
    [`GET ${API}/issues/3/comments`]: { body: [] },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 7, comments_count: 1 }, { id: 8, comments_count: 4 }] },
    [`GET ${API}/pulls/3/reviews/7/comments`]: { body: [{ id: 70, user: ana, body: 'first', path: 'a.js', position: 4, created_at: '2026-12-01T11:00:00Z' }] },
    [`GET ${API}/pulls/3/reviews/8/comments`]: { body: [
      { id: 80, user: bo, body: 'finding', path: 'a.js', position: 4, created_at: '2026-12-01T12:00:00Z' },
      { id: 81, user: ana, body: 'old side', path: 'a.js', position: 0, original_position: 4, created_at: '2026-12-01T12:10:00Z' },
      { id: 82, user: { login: 'x', full_name: 'X' }, body: 'colleague', path: 'a.js', position: 4, created_at: '2026-12-01T12:30:00Z' },
      { id: 90, user: ana, body: 'fixed it', path: 'a.js', position: 4, created_at: '2026-12-01T13:00:00Z' },
    ] },
  });
  const by = Object.fromEntries((await forge.of(repo).comments(3)).map((one) => [one.commentId, one]));
  assert.equal(by['rc-80'].parentId, null, 'the finding roots its own conversation');
  assert.equal(by['rc-82'].parentId, 'rc-80');
  assert.equal(by['rc-90'].parentId, 'rc-80', 'the answer follows the finding even after somebody else');
  assert.equal(by['rc-81'].parentId, null, 'the old side of line 4 is not the new side');
});

test('stances read the reviews oldest first, however the server lists them', async () => {
  const { forge } = server({
    [`GET ${API}/pulls/3`]: { body: pr(3) },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 6, user: bo, state: 'REQUEST_CHANGES' }, { id: 2, user: bo, state: 'APPROVED' }] },
  });
  const got = await forge.of(repo).get(3);
  assert.deepEqual([got.approvedBy, got.changesRequestedBy], [[], ['bo']]);
});

test('withdrawing without the right to dismiss deletes our own review when it says nothing on a line', async () => {
  const { forge, calls } = server({
    [`GET ${WEB}/api/v1/user`]: { body: { login: 'ana' } },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 5, user: ana, state: 'APPROVED', comments_count: 0 }] },
    [`POST ${API}/pulls/3/reviews/5/dismissals`]: { status: 403, body: { message: 'forbidden' } },
    [`DELETE ${API}/pulls/3/reviews/5`]: { status: 204, body: {} },
  });
  await forge.of(repo).unapprove(3);
  assert.ok(calls.some((call) => call.method === 'DELETE'));
});

test('the same open list as last time is "not modified", as a forge with ETags would say', async () => {
  const { forge } = server({ [`GET ${API}/pulls?state=open&sort=recentupdate`]: { body: [pr(1)] } });
  const first = await forge.of(repo).listOpen({});
  assert.equal(first.notModified, false);
  const again = await forge.of(repo).listOpen({ etag: first.etag });
  assert.deepEqual([again.notModified, again.prs.length, again.etag], [true, 0, first.etag]);
});

test('a finding is not posted while the token\'s owner has a review in progress there: it would go out with it', async () => {
  const { forge, calls } = server({
    [`GET ${WEB}/api/v1/user`]: { body: { login: 'rev' } },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 9, user: { login: 'rev' }, state: 'PENDING', comments_count: 2 }] },
  });
  await assert.rejects(forge.of(repo).inline(3, 'look here', 'a.js', 12, 'abc'), /review in progress/);
  assert.ok(!calls.some((call) => call.method === 'POST'));
});

test('an author\'s address is used only at the domain of the token\'s owner: a profile says whatever its owner typed', async () => {
  const elsewhere = { login: 'eve', full_name: 'Eve', email: 'boss@other.example' };
  const sub = { login: 'sam', full_name: 'Sam', email: 'sam@mail.example.com' };
  const { forge } = server({ [`GET ${API}/pulls?state=open&sort=recentupdate`]: { body: [pr(1, { user: elsewhere }), pr(2, { user: sub }), pr(3)] } });
  const got = await forge.of(repo).listOpen({});
  assert.deepEqual(got.prs.map((one) => one.authorEmail), [null, 'sam@mail.example.com', 'ana@example.com']);
});

test('a pull request from a branch the server does not have is refused the way callers know, before anything is posted', async () => {
  const { forge, calls } = server({ [`GET ${API}/branches/feature/KS-1`]: { status: 404, body: { message: 'The target couldn\'t be found.' } } });
  await assert.rejects(forge.of(repo).createPr({ title: 't', description: '', source: 'feature/KS-1', destination: 'develop' }), /Branch not found/);
  assert.ok(!calls.some((call) => call.method === 'POST'));
  // The branch in the path with its slash, as Forgejo's `/branches/*` route takes it.
  assert.equal(calls.at(-1).url, `${API}/branches/feature/KS-1`);
  const there = server({
    [`GET ${API}/branches/feature`]: { body: { name: 'feature' } },
    [`POST ${API}/pulls`]: { status: 201, body: { number: 4, html_url: `${WEB}/team/app/pulls/4` } },
  });
  assert.deepEqual(await there.forge.of(repo).createPr({ title: 't', description: '', source: 'feature', destination: 'develop' }), { id: 4, url: `${WEB}/team/app/pulls/4` });
});

test('a server too old to answer into a review gets the answer as a general comment that quotes what it answers', async () => {
  const { forge, calls } = server({
    [`GET ${API}/issues/3/comments`]: { body: [] },
    [`GET ${API}/pulls/3/reviews`]: { body: [{ id: 7, comments_count: 1 }] },
    [`GET ${API}/pulls/3/reviews/7/comments`]: { body: [{ id: 70, user: ana, body: 'why?', path: 'a.js', position: 4, created_at: '2026-12-01T11:00:00Z' }] },
    [`POST ${API}/pulls/3/reviews/7/comments`]: { status: 404, body: { message: 'not found' } },
    [`POST ${API}/issues/3/comments`]: { status: 201, body: { id: 31 } },
  });
  const got = await forge.of(repo).reply(3, 'rc-70', 'because');
  assert.equal(got.id, 'ic-31');
  assert.equal(calls.at(-1).body.body, '> why?\n\nbecause');
});

test('Forgejo merges it itself when the build passes: scheduled (201), merged at once (200), already scheduled (409), and taken back', async () => {
  let answer = { status: 201, body: {} };
  const { forge, calls } = server({
    [`POST ${API}/pulls/3/merge`]: () => answer,
    [`DELETE ${API}/pulls/3/merge`]: { status: 204, body: {} },
  });
  const fj = forge.of(repo);
  const scheduled = await fj.merge(3, { message: 'm', strategy: 'MERGE_COMMIT', headSha: 'abc123', whenChecksPass: true });
  assert.deepEqual(scheduled, { url: `${WEB}/team/app/pulls/3`, scheduled: true });
  assert.equal(calls.at(-1).body.merge_when_checks_succeed, true);
  assert.equal(calls.at(-1).body.head_commit_id, 'abc123', 'still only the head that was reviewed');
  answer = { status: 200, body: {} };
  assert.deepEqual(await fj.merge(3, { message: 'm', whenChecksPass: true }), { url: `${WEB}/team/app/pulls/3`, scheduled: false }, 'the build had passed: merged now');
  answer = { status: 409, body: { message: 'pull request is already scheduled to auto merge' } };
  assert.equal((await fj.merge(3, { message: 'm', whenChecksPass: true })).scheduled, true);
  // Without asking for it, nothing changes: no flag sent, a plain URL back.
  answer = { status: 200, body: {} };
  assert.equal(await fj.merge(3, { message: 'm' }), `${WEB}/team/app/pulls/3`);
  assert.equal(calls.at(-1).body.merge_when_checks_succeed, undefined);
  await fj.cancelAutoMerge(3);
  assert.deepEqual([calls.at(-1).method, calls.at(-1).url], ['DELETE', `${API}/pulls/3/merge`]);
  // Nothing scheduled any more is the same outcome.
  const none = server({}).forge.of(repo);
  await none.cancelAutoMerge(3);
});

test('what a Forgejo branch requires is read from the branch: approvals, checks, and whether this token may merge', async () => {
  const { forge, calls } = server({
    [`GET ${API}/branches/release/1.x`]: { body: { name: 'release/1.x', protected: true, required_approvals: 2, enable_status_check: true, status_check_contexts: ['ci/build'], user_can_merge: false } },
    [`GET ${API}/branches/develop`]: { body: { name: 'develop', protected: false, required_approvals: 0, user_can_merge: true } },
  });
  const fj = forge.of(repo);
  assert.deepEqual(await fj.mergeRules('release/1.x'), { requiredApprovals: 2, requiredChecks: ['ci/build'], checksRequired: true, canMerge: false, blockOnChangesRequested: null, enforced: true });
  assert.equal(calls[0].url, `${API}/branches/release/1.x`, 'the slash of the branch name is kept');
  assert.deepEqual(await fj.mergeRules('develop'), { requiredApprovals: 0, requiredChecks: [], checksRequired: false, canMerge: true, blockOnChangesRequested: null, enforced: true });
  assert.equal(await fj.mergeRules('gone'), null, 'not knowing is not "nothing required"');
});

test('whether a scheduled Forgejo auto-merge still stands is read from the timeline since it was asked', async () => {
  const since = '2026-12-01T10:00:00.000Z';
  const path = `${API}/issues/3/timeline?since=${encodeURIComponent('2026-12-01T09:55:00.000Z')}`;
  let events = [
    { type: 'comment', created_at: '2026-12-01T09:59:00Z' },
    { type: 'pull_scheduled_merge', created_at: '2026-12-01T09:59:59Z' },
  ];
  const { forge, calls } = server({ [`GET ${path}`]: () => ({ body: events }) });
  const fj = forge.of(repo);
  assert.equal(await fj.autoMergeScheduled(3, since), true);
  assert.equal(calls.at(-1).url, `${path}&limit=50`, 'one short page, from a little before it was asked');
  // Taken back on the web, or by Forgejo itself.
  events = [...events, { type: 'pull_cancel_scheduled_merge', created_at: '2026-12-01T11:00:00Z' }];
  assert.equal(await fj.autoMergeScheduled(3, since), false);
  // Asked again afterwards: it stands.
  events = [...events, { type: 'pull_scheduled_merge', created_at: '2026-12-01T12:00:00Z' }];
  assert.equal(await fj.autoMergeScheduled(3, since), true);
  // Nothing about it since: nothing took it back.
  events = [{ type: 'comment', created_at: '2026-12-01T11:00:00Z' }];
  assert.equal(await fj.autoMergeScheduled(3, since), true);
  // A timeline it cannot read says nothing either way.
  assert.equal(await server({}).forge.of(repo).autoMergeScheduled(3, since), null);
});

test('a failed Forgejo Actions job hands over its log; a link elsewhere, or a login page, does not', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {}, redirect: init?.redirect });
    const html = url.includes('/runs/8/');
    return { status: 200, text: async () => (html ? '<!DOCTYPE html><html>Sign in</html>' : 'npm test\nFAIL add.test.js'), headers: { get: (name) => (name.toLowerCase() === 'content-type' ? (html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8') : null) } };
  };
  const fj = new Forge({ fetch, sleep: async () => {}, random: () => 0 }).of(repo);
  assert.equal(await fj.checkLog({ name: 'ci', url: `${WEB}/team/app/actions/runs/7/jobs/1` }), 'npm test\nFAIL add.test.js');
  assert.equal(calls[0].url, `${WEB}/team/app/actions/runs/7/jobs/1/logs`);
  assert.equal(calls[0].headers.Authorization, 'token fj-token');
  assert.equal(calls[0].redirect, 'error', 'the token follows no redirect');
  assert.equal(await fj.checkLog({ name: 'ci', url: '/team/app/actions/runs/7/jobs/2' }), 'npm test\nFAIL add.test.js', 'a relative link is this server');
  const before = calls.length;
  assert.equal(await fj.checkLog({ name: 'jenkins', url: 'https://jenkins.example.com/job/app/12/' }), null, 'Jenkins: only the link');
  assert.equal(await fj.checkLog({ name: 'other', url: `${WEB}/team/other/actions/runs/7/jobs/1` }), null, 'another repository\'s job');
  assert.equal(await fj.checkLog({ name: 'evil', url: 'https://git.example.com.evil.io/team/app/actions/runs/7/jobs/1' }), null);
  assert.equal(await fj.checkLog({ name: 'none', url: '' }), null);
  assert.equal(calls.length, before, 'nothing asked for any of those');
  assert.equal(await fj.checkLog({ name: 'ci', url: `${WEB}/team/app/actions/runs/8/jobs/0` }), null, 'a login page is not a log');
});

test('Forgejo\'s own "does it merge" is read from the pull request, and a draft\'s is not taken as a conflict', () => {
  const { forge } = server({});
  const fj = forge.of(repo);
  assert.strictEqual(fj.toPr(pr(3, { mergeable: true })).forgeMergeable, 'clean');
  assert.strictEqual(fj.toPr(pr(3, { mergeable: false })).forgeMergeable, 'conflicts-or-checking', 'false is a conflict, or still checking: not said as sure');
  assert.strictEqual(fj.toPr(pr(3, { mergeable: false, draft: true })).forgeMergeable, null, 'a draft is never mergeable there, conflicts or not');
  assert.strictEqual(fj.toPr(pr(3, { mergeable: false, title: 'WIP: x' })).forgeMergeable, null);
  assert.strictEqual(fj.toPr(pr(3)).forgeMergeable, null, 'a server that does not say');
});

test('Forgejo updates a branch by merge or rebase, says when it is behind, and hands a conflict back as one', async () => {
  const { forge, calls } = server({
    [`POST ${API}/pulls/3/update?style=rebase`]: { status: 200, body: {} },
    [`POST ${API}/pulls/3/update?style=merge`]: { status: 409, body: { message: 'merge conflicts' } },
  });
  const fj = forge.of(repo);
  assert.deepEqual(await fj.updateBranch(3, { style: 'rebase' }), { style: 'rebase', pending: false });
  assert.equal(calls.at(-1).headers.Authorization, 'token fj-token');
  await assert.rejects(fj.updateBranch(3, { style: 'merge' }), (error) => error.reason === 'conflicts');
  assert.equal(calls.filter((one) => one.url.includes('style=merge')).length, 1, 'not retried');
  // Behind: the target's tip is not where the branch left it.
  assert.strictEqual(fj.toPr(pr(3, { merge_base: 'm1', base: { ref: 'develop', sha: 'm2', repo: { full_name: 'team/app' } } })).behindTarget, true);
  assert.strictEqual(fj.toPr(pr(3, { merge_base: 'm2', base: { ref: 'develop', sha: 'm2', repo: { full_name: 'team/app' } } })).behindTarget, false);
  assert.strictEqual(fj.toPr(pr(3)).behindTarget, null, 'not said');
  assert.strictEqual(fj.toPr(pr(3, { state: 'closed', merge_base: 'm1', base: { ref: 'develop', sha: 'm2' } })).behindTarget, null);
});

/*
 * The rest of a Forgejo branch protection lives in the rule, which only an
 * admin may read: up to date, rejected reviews, official review requests,
 * stale approvals. Read when allowed; unknown (not "no") when refused.
 */
test('a Forgejo protection rule is read when the token may: up to date, rejected reviews, review requests, stale approvals', async () => {
  const branch = { name: 'main', protected: true, required_approvals: 1, enable_status_check: false, user_can_merge: true, effective_branch_protection_name: 'main' };
  const { forge, calls } = server({
    [`GET ${API}/branches/main`]: { body: branch },
    [`GET ${API}/branch_protections/main`]: { body: { rule_name: 'main', block_on_outdated_branch: true, block_on_rejected_reviews: true, block_on_official_review_requests: false, dismiss_stale_approvals: false, ignore_stale_approvals: true } },
    [`GET ${API}/branches/release/2`]: { body: { ...branch, name: 'release/2', effective_branch_protection_name: 'release/*' } },
    [`GET ${API}/branches/open`]: { body: { name: 'open', protected: false, required_approvals: 0, user_can_merge: true, effective_branch_protection_name: '' } },
  });
  const fj = forge.of(repo);
  assert.deepEqual(await fj.mergeRules('main'), {
    requiredApprovals: 1, requiredChecks: [], checksRequired: false, canMerge: true, blockOnChangesRequested: true, enforced: true,
    requireUpToDate: true, blockOnReviewRequests: false, ignoreStaleApprovals: true,
  });
  // The rule of a glob is asked by its own name; refused (not an admin): only what the branch says, nothing claimed.
  const refused = await fj.mergeRules('release/2');
  assert.ok(calls.some((one) => one.url === `${API}/branch_protections/release%2F*`));
  assert.equal(refused.requireUpToDate, undefined, 'not known is not "no"');
  assert.equal(refused.blockOnChangesRequested, null);
  assert.equal(refused.requiredApprovals, 1);
  // An unprotected branch has no rule to ask for.
  const before = calls.length;
  await fj.mergeRules('open');
  assert.ok(!calls.slice(before).some((one) => one.url.includes('branch_protections')));
});

test('Forgejo stances say which approvals it will not count and which official review requests are open', async () => {
  const cy = { login: 'cy', full_name: 'Cy' };
  const { forge } = server({
    [`GET ${API}/pulls/3`]: { body: pr(3) },
    [`GET ${API}/pulls/3/reviews`]: { body: [
      { id: 1, user: ana, state: 'APPROVED', official: true, stale: true },
      { id: 2, user: bo, state: 'APPROVED', official: false, stale: false },
      { id: 3, user: cy, state: 'REQUEST_REVIEW', official: true },
      { id: 4, user: null, team: { name: 'core' }, state: 'REQUEST_REVIEW', official: true },
      { id: 5, user: { login: 'dee' }, state: 'REQUEST_REVIEW', official: true },
      { id: 6, user: { login: 'dee' }, state: 'APPROVED', official: true, stale: false },
    ] },
  });
  const got = await forge.of(repo).get(3);
  assert.deepEqual(got.approvedBy, ['Ana Gómez', 'bo', 'dee']);
  assert.deepEqual(got.approvalNotes, { unofficial: ['bo'], stale: ['Ana Gómez'], requested: ['Cy', 'team core'], headSha: 'abc123' }, 'a request answered by a review is not open');
});

/*
 * Forgejo's `warning`: drawn as a pass, merged over where nothing is required,
 * but its required-checks gate takes only `success` — so it stays green in the
 * summary and is marked, for the hold to say.
 */
test('a check that ended with a warning is a pass, marked as a warning', async () => {
  const { forge } = server({
    [`GET ${API}/commits/abc123/status`]: { body: { state: 'warning', statuses: [{ context: 'ci/lint', status: 'warning', target_url: 'https://ci/3' }, { context: 'ci/build', status: 'success' }] } },
  });
  const checks = await forge.of(repo).checks('abc123');
  assert.equal(checks.state, 'SUCCESS');
  assert.deepEqual(checks.warned, [{ name: 'ci/lint', state: 'SUCCESS', url: 'https://ci/3', warning: true }]);
  assert.equal(checks.checks.find((one) => one.name === 'ci/build').warning, undefined);
});

/*
 * "Update branch" on a branch that already has the target: Forgejo answers an
 * error, and a production server hides its words from anybody but an admin
 * (a 500 with an empty message). The pull request read again says whether it
 * is up to date; only then is it "up to date", never on a guess.
 */
test('Forgejo "Update branch" on a branch already up to date is said as up to date, whatever the server answered', async () => {
  const upToDate = { merge_base: 'm2', base: { ref: 'develop', sha: 'm2', repo: { full_name: 'team/app' } } };
  const behind = { merge_base: 'm1', base: { ref: 'develop', sha: 'm2', repo: { full_name: 'team/app' } } };
  let now = upToDate;
  const { forge, calls } = server({
    [`POST ${API}/pulls/3/update?style=merge`]: { status: 500, body: { message: '', url: `${WEB}/api/swagger` } },
    [`POST ${API}/pulls/4/update?style=merge`]: { status: 500, body: { message: 'HeadBranch of PR 4 is up to date', url: `${WEB}/api/swagger` } },
    [`GET ${API}/pulls/3`]: () => ({ body: pr(3, now) }),
  });
  const fj = forge.of(repo);
  await assert.rejects(fj.updateBranch(3), (error) => error.reason === 'up-to-date' && /already has everything/.test(error.message));
  assert.equal(calls.filter((one) => one.method === 'POST').length, 1, 'asked once, not retried');
  await assert.rejects(fj.updateBranch(4), (error) => error.reason === 'up-to-date', 'the words say it when the server shows them');
  now = behind;
  await assert.rejects(fj.updateBranch(3), (error) => error.reason === 'unknown', 'still behind: a real failure, not "up to date"');
});

test('the pull request from a branch into a target is asked directly; a closed answer or an odd base goes to the list', async () => {
  const { forge, calls } = server({
    [`GET ${API}/pulls/main/revert-pr-7`]: { body: pr(8, { head: { ref: 'revert-pr-7', sha: 'r1', repo: { full_name: 'team/app' } }, base: { ref: 'main', repo: { full_name: 'team/app' } } }) },
    [`GET ${API}/pulls/main/fix/x`]: { body: pr(5, { state: 'closed', head: { ref: 'fix/x', sha: 'f1', repo: { full_name: 'team/app' } }, base: { ref: 'main', repo: { full_name: 'team/app' } } }) },
  });
  const fj = forge.of(repo);
  const open = await fj.forBaseHead('main', 'revert-pr-7');
  assert.equal(open.id, 8);
  assert.equal(open.state, 'OPEN');
  assert.strictEqual(await fj.forBaseHead('main', 'nothing'), null, '404: no pull request of that pair at all');
  assert.equal((await fj.forBaseHead('main', 'fix/x')).state, 'DECLINED', 'the branch keeps its slash in the path');
  assert.ok(calls.some((one) => one.url === `${API}/pulls/main/fix/x`));
  const before = calls.length;
  assert.strictEqual(await fj.forBaseHead('release/1', 'x'), undefined, 'a base with a slash is one segment the route does not take');
  assert.strictEqual(await fj.forBaseHead('7', 'files'), undefined, 'an all-digit base would be read as /pulls/7/files');
  assert.equal(calls.length, before, 'neither asked');
});

test('every request the fake servers above were asked is one the Forgejo API has, and every answer has only its fields', () => {
  assert.ok(asked.length > 50);
  const problems = asked.flatMap((one) => [...requestProblems(one, { web: WEB }), ...answerProblems({ ...one, body: one.answer }, { web: WEB })]);
  assert.deepEqual([...new Set(problems)], []);
});
