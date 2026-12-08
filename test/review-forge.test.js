'use strict';

/*
 * GitHub and Bitbucket without a network: a fake `fetch` answers from a script,
 * and `sleep` returns at once, so the retry rules can be watched attempt by
 * attempt.
 */

const test = require('node:test');
const assert = require('node:assert');
const { Forge, ForgeError, lenientParse, retryDelay, nextLink, parseRemote, mergeRefusal, summarizeChecks } = require('../electron/review-forge');

function scripted(responses) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body ? JSON.parse(init.body) : undefined });
    const next = responses.length > 1 ? responses.shift() : responses[0];
    const value = typeof next === 'function' ? next(url, init) : next;
    const headers = new Map(Object.entries(value.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { status: value.status ?? 200, text: async () => (typeof value.body === 'string' ? value.body : JSON.stringify(value.body ?? {})), headers: { get: (name) => headers.get(name.toLowerCase()) ?? null } };
  };
  const slept = [];
  const forge = new Forge({ fetch, sleep: async (ms) => { slept.push(ms); }, random: () => 0 });
  return { forge, calls, slept };
}

const bitbucket = { id: 'r', name: 'repo', provider: 'BITBUCKET', owner: 'team', slug: 'app', token: 'tok' };
const github = { id: 'g', name: 'gh', provider: 'GITHUB', owner: 'me', slug: 'lib', token: 'pat' };

test('JSON with raw control characters inside strings still parses', () => {
  assert.deepEqual(lenientParse('{"description":"line one\nline two\ttab","n":1}'), { description: 'line one\nline two\ttab', n: 1 });
  assert.throws(() => lenientParse('{broken'));
});

test('backoff starts at 250 ms and doubles from a second, capped at twenty', () => {
  const none = () => 0;
  assert.deepEqual([0, 1, 2, 3, 4, 10].map((attempt) => retryDelay(attempt, none)), [250, 500, 1000, 2000, 4000, 20000]);
});

test('a Bitbucket 401 is retried, even on a POST, because it usually is not the token', async () => {
  const { forge, calls, slept } = scripted([{ status: 401, body: 'nope' }, { status: 401, body: 'nope' }, { status: 201, body: { id: 77 } }]);
  const posted = await forge.of(bitbucket).comment(5, 'hello');
  assert.deepEqual(posted, { id: '77', url: 'https://bitbucket.org/team/app/pull-requests/5#comment-77' });
  assert.equal(calls.length, 3);
  assert.deepEqual(slept, [250, 500]);
  assert.equal(calls[0].headers.Authorization, 'Bearer tok', 'Bearer, never Basic');
  assert.deepEqual(calls[2].body, { content: { raw: 'hello' } });
});

test('a 500 on a POST is not retried: it may have happened', async () => {
  const { forge, calls } = scripted([{ status: 500, body: 'boom' }, { status: 201, body: { id: 1 } }]);
  await assert.rejects(forge.of(bitbucket).comment(5, 'x'), (error) => error instanceof ForgeError && error.status === 500);
  assert.equal(calls.length, 1);
});

test('a 500 on a GET is retried, a 404 is not', async () => {
  const first = scripted([{ status: 502 }, { body: { values: [] } }]);
  await first.forge.of(bitbucket).comments(3);
  assert.equal(first.calls.length, 2);
  const second = scripted([{ status: 404, body: 'gone' }]);
  await assert.rejects(second.forge.of(bitbucket).get(3), /HTTP 404/);
  assert.equal(second.calls.length, 1);
});

test('an exhausted 401 explains that the token may be fine', async () => {
  const { forge, calls } = scripted([{ status: 401, body: 'x' }]);
  await assert.rejects(forge.of(bitbucket).get(1), /after 10 attempts[\s\S]*does not necessarily mean the token expired/);
  assert.equal(calls.length, 10);
});

test('Bitbucket pages follow `next`, and PRs map their stances', async () => {
  const pr = (id, extra = {}) => ({ id, title: `PR ${id}`, author: { display_name: 'Ana' }, source: { branch: { name: 'feat' }, commit: { hash: 'abc' } }, destination: { branch: { name: 'main' } }, state: 'OPEN', created_on: '2026-09-01T10:20:30.000Z', updated_on: '2026-09-02T11:00:00Z', links: { html: { href: 'https://bitbucket.org/x' } }, ...extra });
  const { forge, calls } = scripted([
    // The conditional first page, then the whole list again from the start.
    { body: { values: [pr(1)], next: 'https://api.bitbucket.org/2.0/page2' } },
    { body: { values: [pr(1)], next: 'https://api.bitbucket.org/2.0/page2' } },
    { body: { values: [pr(2)] } },
  ]);
  const listed = await forge.of(bitbucket).listOpen({ etag: 'e1' });
  assert.deepEqual(listed.prs.map((p) => p.id), [1, 2]);
  assert.equal(listed.etag, null, 'with more than one page an ETag says nothing about the rest');
  assert.equal(calls[0].headers['If-None-Match'], 'e1');
  assert.equal(listed.prs[0].createdOn, '2026-09-01 10:20');
  const one = scripted([{ body: pr(9, { state: 'SUPERSEDED', participants: [{ state: 'approved', user: { display_name: 'Bo' } }, { state: 'changes_requested', user: { display_name: 'Cy' } }, { state: null, user: { display_name: 'Di' } }] }) }]);
  const got = await one.forge.of(bitbucket).get(9);
  assert.equal(got.state, 'DECLINED');
  assert.deepEqual([got.approvedBy, got.changesRequestedBy, got.participantsIdle], [['Bo'], ['Cy'], ['Di']]);
});

test('Bitbucket answers 304 to an unchanged open list', async () => {
  const { forge } = scripted([{ status: 304, body: '' }]);
  assert.deepEqual(await forge.of(bitbucket).listOpen({ etag: 'e9' }), { prs: [], etag: 'e9', notModified: true });
});

test('Bitbucket threads: inline anchors, parents, and a null line posted as a general comment naming the file', async () => {
  const { forge, calls } = scripted([
    { body: { values: [{ id: 1, user: { display_name: 'A' }, content: { raw: 'x' }, inline: { path: 'a.ts', to: null, from: 7 }, created_on: 't', parent: { id: 9 } }] } },
    { status: 201, body: { id: 2 } },
    { status: 201, body: { id: 3 } },
    { status: 201, body: { id: 4 } },
  ]);
  const [comment] = await forge.of(bitbucket).comments(5);
  assert.deepEqual(comment, { commentId: '1', author: 'A', body: 'x', inlinePath: 'a.ts', inlineLine: 7, deleted: false, createdOn: 't', parentId: '9' });
  await forge.of(bitbucket).inline(5, 'body', 'a.ts', null, 'sha');
  assert.deepEqual(calls[1].body, { content: { raw: '`a.ts`\n\nbody' } });
  await forge.of(bitbucket).inline(5, 'body', 'a.ts', 12, 'sha');
  assert.deepEqual(calls[2].body, { content: { raw: 'body' }, inline: { path: 'a.ts', to: 12 } });
  await forge.of(bitbucket).reply(5, '42', 'r');
  assert.deepEqual(calls[3].body, { content: { raw: 'r' }, parent: { id: 42 } });
});

test('Bitbucket merge and decline: the reason goes first, as a comment', async () => {
  const { forge, calls } = scripted([{ status: 201, body: { id: 1 } }, { status: 200, body: {} }, { status: 200, body: { links: { html: { href: 'u' } } } }]);
  await forge.of(bitbucket).decline(5, 'duplicated');
  assert.deepEqual(calls.map((c) => [c.method, c.url.split('/pullrequests/')[1]]), [['POST', '5/comments'], ['POST', '5/decline']]);
  assert.equal(await forge.of(bitbucket).merge(5, { message: 'm', closeSourceBranch: true, strategy: 'SQUASH' }), 'u');
  assert.deepEqual(calls[2].body, { message: 'm', close_source_branch: true, merge_strategy: 'squash' });
});

test('a refused merge is explained by its reason, in the forge\'s own words too', () => {
  const said = (provider, status, body) => mergeRefusal(provider, new ForgeError('x', status, typeof body === 'string' ? body : JSON.stringify(body)));
  const cases = [
    ['GITHUB', 405, { message: 'At least 1 approving review is required by reviewers with write access.' }, 'approvals'],
    ['GITHUB', 405, { message: 'Required status check "ci/test" is expected.' }, 'checks'],
    ['GITHUB', 409, { message: 'Head branch was modified. Review and try the merge again.' }, 'head-moved'],
    ['GITHUB', 405, { message: 'Base branch was modified. Review and try the merge again.' }, 'busy'],
    ['GITHUB', 405, { message: 'Merge commits are not allowed on this repository.' }, 'strategy'],
    ['GITHUB', 403, { message: 'Resource not accessible by integration' }, 'rights'],
    ['GITHUB', 401, { message: 'Bad credentials' }, 'rights'],
    ['FORGEJO', 405, { message: 'User not allowed to merge PR' }, 'rights'],
    ['FORGEJO', 405, { message: 'PR is not ready to be merged: Does not have enough approvals' }, 'approvals'],
    ['FORGEJO', 405, { message: 'PR is not ready to be merged: There are requested changes' }, 'changes-requested'],
    ['FORGEJO', 405, { message: 'Not all required status checks successful' }, 'checks'],
    ['FORGEJO', 405, { message: 'The head branch is behind the base branch' }, 'behind'],
    ['FORGEJO', 405, { message: 'PR is not ready to be merged: There are official review requests' }, 'approvals'],
    ['FORGEJO', 405, { message: 'PR is not ready to be merged: Changed protected files' }, 'rights'],
    ['FORGEJO', 405, { message: 'Merge DivergingFastForwardOnly' }, 'strategy'],
    ['FORGEJO', 405, { message: 'PR already merged' }, 'merged'],
    ['FORGEJO', 405, { message: 'PR is a work in progress' }, 'draft'],
    ['FORGEJO', 405, { message: 'Please try again later' }, 'busy'],
    ['FORGEJO', 409, { message: 'merge push out of date' }, 'busy'],
    ['FORGEJO', 423, { message: 'repo is archived' }, 'rights'],
    ['BITBUCKET', 400, { type: 'error', error: { message: 'You can\'t merge until you resolve all merge conflicts.' } }, 'conflicts'],
    ['BITBUCKET', 400, { type: 'error', error: { message: 'This pull request is already closed.' } }, 'closed'],
    ['BITBUCKET', 404, '<html>Not found</html>', 'gone'],
    ['BITBUCKET', 400, { type: 'error', error: { message: 'Something odd' } }, 'unknown'],
  ];
  for (const [provider, status, body, reason] of cases) assert.equal(said(provider, status, body).reason, reason, JSON.stringify(body));
  const one = said('FORGEJO', 405, { message: 'Does not have enough approvals' });
  assert.match(one.message, /approvals the branch requires[\s\S]*Forgejo said: "Does not have enough approvals"/);
  assert.equal(said('BITBUCKET', 404, '<html>x</html>').message.includes('<html>'), false, 'an error page is not quoted');
  assert.equal(mergeRefusal('GITHUB', new Error('fetch failed')).reason, 'network');
});

test('checks sum up as failed before pending before passed, and none is none', () => {
  assert.equal(summarizeChecks([]).state, 'NONE');
  assert.equal(summarizeChecks([{ name: 'a', state: 'SUCCESS' }, { name: 'b', state: 'PENDING' }]).state, 'PENDING');
  const red = summarizeChecks([{ name: 'a', state: 'FAILED' }, { name: 'b', state: 'PENDING' }, { name: 'c', state: 'SUCCESS' }]);
  assert.deepEqual([red.state, red.failed.map((one) => one.name), red.pending.map((one) => one.name)], ['FAILED', ['a'], ['b']]);
});

test('Bitbucket: a merge that goes on in the background is waited for, not taken as done', async () => {
  const task = 'https://api.bitbucket.org/2.0/repositories/team/app/pullrequests/5/merge/task-status/t1';
  const { forge, calls, slept } = scripted([
    { status: 202, body: '', headers: { location: task } },
    { body: { task_status: 'PENDING' } },
    { body: { task_status: 'SUCCESS', merge_result: { links: { html: { href: 'merged-url' } } } } },
  ]);
  assert.equal(await forge.of(bitbucket).merge(5, { message: 'm', strategy: 'MERGE_COMMIT' }), 'merged-url');
  assert.deepEqual(calls.map((c) => c.url), ['https://api.bitbucket.org/2.0/repositories/team/app/pullrequests/5/merge', task, task]);
  assert.deepEqual(slept, [2000]);
  // A task address anywhere else is not followed with the token.
  const away = scripted([{ status: 202, body: '', headers: { location: 'https://evil.example/x' } }]);
  await assert.rejects(away.forge.of(bitbucket).merge(5, { message: 'm' }), (error) => error.reason === 'busy');
  assert.equal(away.calls.length, 1);
  // Refused: the reason travels with the error.
  const no = scripted([{ status: 400, body: { type: 'error', error: { message: 'You can\'t merge until you resolve all merge conflicts.' } } }]);
  await assert.rejects(no.forge.of(bitbucket).merge(5, { message: 'm' }), (error) => error.reason === 'conflicts' && /Bitbucket said/.test(error.message));
});

test('Bitbucket and GitHub read a commit\'s checks', async () => {
  const bb = scripted([{ body: { values: [{ key: 'b1', name: 'Pipeline', state: 'FAILED', url: 'u1' }, { key: 'b2', name: 'Lint', state: 'INPROGRESS' }] } }]);
  const got = await bb.forge.of(bitbucket).checks('abc');
  assert.equal(got.state, 'FAILED');
  assert.deepEqual(got.failed, [{ name: 'Pipeline', state: 'FAILED', url: 'u1' }]);
  assert.match(bb.calls[0].url, /\/commit\/abc\/statuses/);
  const gh = scripted([
    (url) => (url.includes('/check-runs') ? { body: { check_runs: [{ name: 'build', status: 'in_progress' }, { name: 'lint', status: 'completed', conclusion: 'skipped' }] } } : { body: { state: 'success', statuses: [{ context: 'ci', state: 'success' }] } }),
  ]);
  const runs = await gh.forge.of(github).checks('def');
  assert.equal(runs.state, 'PENDING');
  assert.deepEqual(runs.pending.map((one) => one.name), ['build']);
});

test('GitHub marks an Actions run as a job and reads its log; another app\'s run has none', async () => {
  const gh = scripted([
    (url) => (url.includes('/check-runs')
      ? { body: { check_runs: [
        { id: 91, name: 'test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/me/lib/actions/runs/5/job/91', app: { slug: 'github-actions' } },
        { id: 92, name: 'sonar', status: 'completed', conclusion: 'failure', html_url: 'https://sonar.example/p/1', app: { slug: 'sonarcloud' } },
      ] } }
      : { body: { state: 'failure', statuses: [{ context: 'jenkins', state: 'failure', target_url: 'https://jenkins/1' }] } }),
  ]);
  const client = gh.forge.of(github);
  const got = await client.checks('abc');
  assert.deepEqual(got.failed.map((one) => [one.name, one.jobId ?? null, one.url]), [['jenkins', null, 'https://jenkins/1'], ['test', '91', 'https://github.com/me/lib/actions/runs/5/job/91'], ['sonar', null, 'https://sonar.example/p/1']]);
  const logs = scripted([{ body: 'Run npm test\nFAIL' }]);
  assert.equal(await logs.forge.of(github).checkLog(got.failed[1]), 'Run npm test\nFAIL');
  assert.equal(logs.calls[0].url, 'https://api.github.com/repos/me/lib/actions/jobs/91/logs');
  assert.equal(await logs.forge.of(github).checkLog(got.failed[2]), null);
  assert.equal(logs.calls.length, 1, 'not asked for a run that is no Actions job');
});

test('GitHub re-runs a failed Actions job, once; another app\'s run is not asked for', async () => {
  const gh = scripted([{ status: 201, body: '' }]);
  const client = gh.forge.of(github);
  assert.equal(await client.rerunCheck({ name: 'test', jobId: '91' }), true);
  assert.deepEqual([gh.calls[0].method, gh.calls[0].url], ['POST', 'https://api.github.com/repos/me/lib/actions/jobs/91/rerun']);
  assert.equal(await client.rerunCheck({ name: 'sonar', url: 'https://sonar.example/p/1' }), false);
  assert.equal(gh.calls.length, 1);
  const refused = scripted([{ status: 403, body: { message: 'Resource not accessible by personal access token' } }]);
  await assert.rejects(refused.forge.of(github).rerunCheck({ jobId: '91' }), /not accessible/);
  assert.equal(refused.calls.length, 1, 'a POST that starts a run is not repeated');
});

test('Bitbucket reads the failed steps of a Pipelines run from its status link, only for its own repository', async () => {
  const bb = scripted([(url) => {
    if (url.endsWith('/pipelines/42')) return { body: { uuid: '{p-1}', build_number: 42 } };
    if (url.includes('/steps/?')) return { body: { values: [{ uuid: '{s-1}', name: 'Build', state: { result: { name: 'SUCCESSFUL' } } }, { uuid: '{s-2}', name: 'Test', state: { result: { name: 'FAILED' } } }] } };
    if (url.includes('/steps/%7Bs-2%7D/log')) return { body: '+ npm test\nFAIL add.test.js' };
    return { status: 404, body: {} };
  }]);
  const client = bb.forge.of(bitbucket);
  assert.equal(await client.checkLog({ url: 'https://bitbucket.org/team/app/pipelines/results/42' }), '+ npm test\nFAIL add.test.js');
  assert.deepEqual(bb.calls.map((one) => one.url), [
    'https://api.bitbucket.org/2.0/repositories/team/app/pipelines/42',
    'https://api.bitbucket.org/2.0/repositories/team/app/pipelines/%7Bp-1%7D/steps/?pagelen=100',
    'https://api.bitbucket.org/2.0/repositories/team/app/pipelines/%7Bp-1%7D/steps/%7Bs-2%7D/log',
  ]);
  // The old address shape, with the number after the hash.
  assert.equal(await client.checkLog({ url: 'https://bitbucket.org/team/app/addon/pipelines/home#!/results/42' }), '+ npm test\nFAIL add.test.js');
  const before = bb.calls.length;
  // Another repository's pipeline, Jenkins, nonsense: not asked.
  assert.equal(await client.checkLog({ url: 'https://bitbucket.org/team/other/pipelines/results/42' }), null);
  assert.equal(await client.checkLog({ url: 'https://jenkins.example/job/app/42/' }), null);
  assert.equal(await client.checkLog({ url: 'not a url' }), null);
  assert.equal(bb.calls.length, before);
  // A run that cannot be read is no log, not an error.
  assert.equal(await client.checkLog({ url: 'https://bitbucket.org/team/app/pipelines/results/7' }), null);
});

test('GitHub merges the reviewed head only, and says which reason "not mergeable" was', async () => {
  const ok = scripted([{ body: { sha: 'm1' } }]);
  assert.equal(await ok.forge.of(github).merge(4, { message: 't\n\nb', strategy: 'SQUASH', headSha: 'h1' }), 'm1');
  assert.deepEqual(ok.calls[0].body, { commit_title: 't', commit_message: 'b', merge_method: 'squash', sha: 'h1' });
  const vague = scripted([{ status: 405, body: { message: 'Pull Request is not mergeable' } }, { body: { number: 4, mergeable_state: 'blocked' } }]);
  await assert.rejects(vague.forge.of(github).merge(4, { message: 't', headSha: 'h1' }), (error) => error.reason === 'blocked' && /protection/.test(error.message));
  const behind = scripted([{ status: 405, body: { message: 'Pull Request is not mergeable' } }, { body: { number: 4, mergeable_state: 'behind' } }]);
  await assert.rejects(behind.forge.of(github).merge(4, { message: 't' }), (error) => error.reason === 'behind');
});

test('GitHub deletes the merged branch when asked — only its own, never a fork\'s or the default one', async () => {
  const head = (repo, ref) => ({ body: { number: 4, head: { ref, repo: { full_name: repo } }, base: { ref: 'main', repo: { full_name: 'me/lib', default_branch: 'main' } } } });
  const own = scripted([{ body: { sha: 'm1' } }, head('me/lib', 'feature/x'), { status: 204, body: '' }]);
  assert.equal(await own.forge.of(github).merge(4, { message: 't', closeSourceBranch: true }), 'm1');
  assert.deepEqual(own.calls.map((c) => `${c.method} ${c.url.replace('https://api.github.com/repos/me/lib', '')}`), ['PUT /pulls/4/merge', 'GET /pulls/4', 'DELETE /git/refs/heads/feature/x']);
  // A fork's branch carries the same name as one of ours could: left alone.
  const fork = scripted([{ body: { sha: 'm1' } }, head('them/lib', 'main')]);
  await fork.forge.of(github).merge(4, { message: 't', closeSourceBranch: true });
  assert.equal(fork.calls.length, 2);
  // Not asked: not touched.
  const keep = scripted([{ body: { sha: 'm1' } }]);
  await keep.forge.of(github).merge(4, { message: 't', closeSourceBranch: false });
  assert.equal(keep.calls.length, 1);
  // Already deleted by the repository's own setting (422): still a merge.
  const gone = scripted([{ body: { sha: 'm1' } }, head('me/lib', 'f'), { status: 422, body: { message: 'Reference does not exist' } }]);
  assert.equal(await gone.forge.of(github).merge(4, { message: 't', closeSourceBranch: true }), 'm1');
});

test('GitHub pages by Link, merges both comment kinds, and threads replies only under review comments', async () => {
  assert.equal(nextLink('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"'), 'https://api.github.com/x?page=2');
  const { forge, calls } = scripted([
    { body: [{ id: 1, user: { login: 'a' }, body: 'general', created_at: '2026-01-02' }] },
    { body: [{ id: 10, user: { login: 'b' }, body: 'inline', path: 'x.ts', line: 3, created_at: '2026-01-01' }, { id: 11, user: { login: 'c' }, body: 'reply', path: 'x.ts', line: 3, in_reply_to_id: 10, created_at: '2026-01-03' }] },
    { status: 201, body: { id: 12, html_url: 'u12' } },
    { status: 201, body: { id: 13, html_url: 'u13' } },
  ]);
  const comments = await forge.of(github).comments(7);
  assert.deepEqual(comments.map((c) => [c.commentId, c.parentId]), [['rc-10', null], ['ic-1', null], ['rc-11', 'rc-10']]);
  assert.deepEqual(await forge.of(github).reply(7, 'rc-10', 'ok'), { id: 'rc-12', url: 'u12' });
  assert.match(calls[2].url, /pulls\/7\/comments\/10\/replies$/);
  assert.deepEqual(await forge.of(github).reply(7, 'ic-1', 'ok'), { id: 'ic-13', url: 'u13' });
  assert.match(calls[3].url, /issues\/7\/comments$/);
  assert.equal(calls[0].headers['X-GitHub-Api-Version'], '2022-11-28');
});

test('GitHub reads a PR with its state and who stands where, latest review per person winning', async () => {
  const { forge } = scripted([
    { body: { number: 4, title: 't', user: { login: 'a' }, head: { ref: 'f', sha: 's' }, base: { ref: 'main' }, state: 'closed', merged_at: '2026-01-01', draft: false } },
    { body: [{ user: { login: 'x' }, state: 'CHANGES_REQUESTED' }, { user: { login: 'x' }, state: 'APPROVED' }, { user: { login: 'y' }, state: 'COMMENTED' }, { user: { login: 'z' }, state: 'CHANGES_REQUESTED' }] },
  ]);
  const pr = await forge.of(github).get(4);
  assert.equal(pr.state, 'MERGED');
  assert.deepEqual([pr.approvedBy, pr.changesRequestedBy], [['x'], ['z']]);
});

test('GitHub inline comments anchor on the right side of the head commit', async () => {
  const { forge, calls } = scripted([{ status: 201, body: { id: 5, html_url: 'u' } }]);
  await forge.of(github).inline(7, 'b', 'src/a.ts', 9, 'headsha');
  assert.deepEqual(calls[0].body, { body: 'b', commit_id: 'headsha', path: 'src/a.ts', side: 'RIGHT', line: 9 });
});

test('remotes are read into provider, owner and slug', () => {
  assert.deepEqual(parseRemote('git@bitbucket.org:team/app.git'), { provider: 'BITBUCKET', owner: 'team', slug: 'app' });
  assert.deepEqual(parseRemote('https://github.com/me/lib'), { provider: 'GITHUB', owner: 'me', slug: 'lib' });
  assert.deepEqual(parseRemote('ssh://git@github.com/me/lib.git'), { provider: 'GITHUB', owner: 'me', slug: 'lib' });
  assert.equal(parseRemote('git@gitlab.com:x/y.git'), null);
});

test('a PR from another repository is named owner/repo:branch; 401 is retried only for Bitbucket', () => {
  const { forkBranch, isRetryable } = require('../electron/review-forge');
  assert.equal(forkBranch('someone/app', 'me/app', 'main'), 'someone/app:main');
  assert.equal(forkBranch('me/app', 'me/app', 'feature'), 'feature');
  assert.equal(forkBranch(undefined, 'me/app', 'feature'), 'feature');
  assert.equal(forkBranch(undefined, 'me/app', 'main', true), 'deleted-fork:main', 'GitHub: a deleted fork has no head repository');
  assert.equal(isRetryable(401, '', true), true);
  assert.equal(isRetryable(401, '', true, false), false);
});

test('a GitHub 401 fails at once instead of ten slow tries', async () => {
  const { forge, calls, slept } = scripted([{ status: 401, body: { message: 'Bad credentials' } }]);
  await assert.rejects(forge.of(github).json('https://api.github.com/repos/me/lib/pulls/1'), /HTTP 401/);
  assert.equal(calls.length, 1);
  assert.equal(slept.length, 0);
});

test('withdrawing an approval on GitHub dismisses our own review, not a comment beside it', async () => {
  const { forge, calls } = scripted([
    (url) => (url.endsWith('/user') ? { body: { login: 'me' } } : { body: [{ id: 5, user: { login: 'other' }, state: 'APPROVED' }, { id: 9, user: { login: 'me' }, state: 'APPROVED' }] }),
    { body: [{ id: 5, user: { login: 'other' }, state: 'APPROVED' }, { id: 9, user: { login: 'me' }, state: 'APPROVED' }] },
    { body: {} },
  ]);
  await forge.of(github).unapprove(3);
  const last = calls[calls.length - 1];
  assert.equal(last.method, 'PUT');
  assert.match(last.url, /\/pulls\/3\/reviews\/9\/dismissals$/);
});

test('a GitHub PR whose reviews cannot be read says its stances are unknown', async () => {
  const { forge } = scripted([
    { body: { number: 4, title: 't', user: { login: 'a' }, head: { ref: 'f', sha: 'abc', repo: { full_name: 'me/lib' } }, base: { ref: 'main', repo: { full_name: 'me/lib' } }, state: 'open' } },
    { status: 404, body: { message: 'Not Found' } },
  ]);
  const pr = await forge.of(github).get(4);
  assert.equal(pr.stancesUnknown, true);
  assert.equal(pr.sourceBranch, 'f');
});

test('what a target branch requires: GitHub from the branch, the protection and the rulesets; Bitbucket from its restrictions', async () => {
  const base = 'https://api.github.com/repos/me/lib';
  const answers = {
    [`${base}/branches/main`]: { body: { name: 'main', protected: true, protection: { required_status_checks: { contexts: ['ci/test'], checks: [{ context: 'lint' }] } } } },
    // Only an admin reads the classic protection: a 404 here is the usual answer.
    [`${base}/branches/main/protection/required_pull_request_reviews`]: { status: 404, body: { message: 'Not Found' } },
    [`${base}/rules/branches/main`]: { body: [{ type: 'pull_request', parameters: { required_approving_review_count: 2 } }, { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci/test' }, { context: 'e2e' }] } }] },
  };
  const gh = scripted([(url) => answers[url] ?? { status: 404, body: {} }]);
  assert.deepEqual(await gh.forge.of(github).mergeRules('main'), { requiredApprovals: 2, requiredChecks: ['ci/test', 'lint', 'e2e'], checksRequired: true, canMerge: null, blockOnChangesRequested: true, enforced: true });
  const nothing = scripted([{ status: 404, body: {} }]);
  assert.equal(await nothing.forge.of(github).mergeRules('main'), null);
  // A ruleset that wants branches up to date says so to anyone who reads the repository.
  answers[`${base}/rules/branches/main`].body[1].parameters.strict_required_status_checks_policy = true;
  assert.equal((await scripted([(url) => answers[url] ?? { status: 404, body: {} }]).forge.of(github).mergeRules('main')).requireUpToDate, true);

  const restrictions = { values: [
    { kind: 'require_approvals_to_merge', branch_match_kind: 'glob', pattern: 'release/*', value: 2 },
    { kind: 'require_passing_builds_to_merge', branch_match_kind: 'glob', pattern: 'release/*', value: 1 },
    { kind: 'require_approvals_to_merge', branch_match_kind: 'glob', pattern: 'main', value: 5 },
    { kind: 'require_approvals_to_merge', branch_match_kind: 'branching_model', branch_type: 'production', value: 9 },
  ] };
  const bb = scripted([{ body: restrictions }]);
  assert.deepEqual(await bb.forge.of(bitbucket).mergeRules('release/2.0'), { requiredApprovals: 2, requiredChecks: [], checksRequired: true, canMerge: null, blockOnChangesRequested: null, enforced: false }, 'without enforced merge checks Bitbucket only warns');
  const enforced = scripted([{ body: { values: [...restrictions.values, { kind: 'enforce_merge_checks', branch_match_kind: 'glob', pattern: '*' }] } }]);
  assert.equal((await enforced.forge.of(bitbucket).mergeRules('release/2.0')).enforced, true);
  // Reading restrictions takes admin rights: refused is "not known".
  const refusedRead = scripted([{ status: 403, body: { error: { message: 'Forbidden' } } }]);
  assert.equal(await refusedRead.forge.of(bitbucket).mergeRules('main'), null);
});

test('GitHub checks: a token that may not read check runs still reports a red status, but never green from half of it', async () => {
  const half = (statuses) => scripted([
    (url) => (url.includes('/check-runs') ? { status: 403, body: { message: 'Resource not accessible by personal access token' } } : { body: { state: 'x', statuses } }),
  ]);
  const red = await half([{ context: 'ci', state: 'failure', target_url: 'u' }]).forge.of(github).checks('abc');
  assert.equal(red.state, 'FAILED');
  assert.deepEqual(red.failed.map((one) => one.name), ['ci']);
  await assert.rejects(half([{ context: 'ci', state: 'success' }]).forge.of(github).checks('abc'), 'green statuses with unreadable runs are not "passed"');
  await assert.rejects(half([]).forge.of(github).checks('abc'));
});

test('GitHub\'s own "does it merge": dirty is conflicts, mergeable is clean, still computing says nothing', () => {
  const { Forge } = require('../electron/review-forge');
  const gh = new Forge({ fetch: async () => { throw new Error('no network'); } }).of({ id: 'g', name: 'app', provider: 'GITHUB', owner: 'o', slug: 'app', token: 't' });
  const raw = (extra) => ({ number: 1, title: 't', user: { login: 'a' }, state: 'open', head: { ref: 'f', sha: 'abc', repo: { full_name: 'o/app' } }, base: { ref: 'main', repo: { full_name: 'o/app' } }, ...extra });
  assert.strictEqual(gh.toPr(raw({ mergeable: false, mergeable_state: 'dirty' })).forgeMergeable, 'conflicts');
  assert.strictEqual(gh.toPr(raw({ mergeable: true, mergeable_state: 'blocked' })).forgeMergeable, 'clean', 'blocked by protection is not a conflict');
  assert.strictEqual(gh.toPr(raw({ mergeable: null, mergeable_state: 'unknown' })).forgeMergeable, null);
  assert.strictEqual(gh.toPr(raw({})).forgeMergeable, null, 'a list says nothing');
});

test('a build log handed out by redirect is fetched from the other host without the token — also where fetch throws on a manual redirect', async () => {
  // Node's way: the 3xx comes back, with its Location.
  const node = scripted([
    { status: 302, headers: { location: 'https://results.blob.example.net/log.txt?sig=abc' }, body: '' },
    { body: 'Run npm test\nFAIL' },
  ]);
  assert.equal(await node.forge.of(github).checkLog({ jobId: '91' }), 'Run npm test\nFAIL');
  assert.equal(node.calls[0].headers.Authorization, 'Bearer pat');
  assert.equal(node.calls[1].url, 'https://results.blob.example.net/log.txt?sig=abc');
  assert.equal(node.calls[1].headers.Authorization, undefined, 'the token stays with GitHub');
  // A redirect on the same host keeps it.
  const same = scripted([
    { status: 307, headers: { location: '/2.0/elsewhere/log' }, body: '' },
    { body: 'step log' },
  ]);
  assert.equal(await same.forge.download('https://api.bitbucket.org/2.0/x/log', { headers: { Authorization: 'Bearer tok' } }), 'step log');
  assert.equal(same.calls[1].url, 'https://api.bitbucket.org/2.0/elsewhere/log');
  assert.equal(same.calls[1].headers.Authorization, 'Bearer tok');
  // Electron's way: 'manual' throws; where it goes is asked of redirectOf, then fetched bare.
  const calls = [];
  const electronish = new Forge({
    fetch: async (url, init) => {
      calls.push({ url, headers: init?.headers ?? {} });
      if (init?.redirect === 'manual') throw new TypeError('Redirect was cancelled');
      return { status: 200, text: async () => 'the log', headers: { get: () => null } };
    },
    redirectOf: async (url, headers) => (url.endsWith('/logs') && headers.Authorization ? 'https://pipelines.example.net/log?sig=1' : null),
  });
  assert.equal(await electronish.of(github).checkLog({ jobId: '9' }), 'the log');
  assert.deepEqual(calls.map((one) => [one.url, one.headers.Authorization ?? null]), [
    ['https://api.github.com/repos/me/lib/actions/jobs/9/logs', 'Bearer pat'],
    ['https://pipelines.example.net/log?sig=1', null],
  ]);
  // Without a way to learn where, no log — never a follow with the token.
  const blind = new Forge({ fetch: async (url, init) => { if (init?.redirect === 'manual') throw new TypeError('Redirect was cancelled'); throw new Error('followed'); } });
  assert.equal(await blind.of(github).checkLog({ jobId: '9' }), null);
  // Bitbucket's step log goes the same way.
  const bb = scripted([(url) => {
    if (url.endsWith('/pipelines/42')) return { body: { uuid: '{p-1}' } };
    if (url.includes('/steps/?')) return { body: { values: [{ uuid: '{s-2}', name: 'Test', state: { result: { name: 'FAILED' } } }] } };
    if (url.includes('/steps/%7Bs-2%7D/log')) return { status: 307, headers: { location: 'https://bbuseastlogs.s3.amazonaws.com/x?sig=2' }, body: '' };
    if (url.startsWith('https://bbuseastlogs')) return { body: 'FAIL add.test.js' };
    return { status: 404, body: {} };
  }]);
  assert.equal(await bb.forge.of(bitbucket).checkLog({ url: 'https://bitbucket.org/team/app/pipelines/results/42' }), 'FAIL add.test.js');
  assert.equal(bb.calls.at(-1).headers.Authorization, undefined);
});

test('GitHub updates a branch by merging the target in, onto the head read; its refusals say what next', async () => {
  const { updateRefusal } = require('../electron/review-forge');
  const gh = scripted([{ status: 202, body: { message: 'Updating pull request branch.' } }]);
  assert.deepEqual(await gh.forge.of(github).updateBranch(5, { headSha: 'abc' }), { style: 'merge', pending: true });
  assert.deepEqual([gh.calls[0].method, gh.calls[0].url, gh.calls[0].body], ['PUT', 'https://api.github.com/repos/me/lib/pulls/5/update-branch', { expected_head_sha: 'abc' }]);
  await assert.rejects(gh.forge.of(github).updateBranch(5, { headSha: 'abc', style: 'rebase' }), (error) => error.reason === 'strategy');
  assert.equal(gh.calls.length, 1, 'a rebase is not done as something else');
  const conflict = scripted([{ status: 422, body: { message: 'merge conflict between base and head' } }]);
  await assert.rejects(conflict.forge.of(github).updateBranch(5, { headSha: 'abc' }), (error) => error.reason === 'conflicts' && /GitHub said: "merge conflict/.test(error.message));
  assert.equal(conflict.calls.length, 1, 'not retried');
  const cases = [
    [422, "expected head sha didn't match current head ref.", 'head-moved'],
    [422, 'There are no new commits on the base branch.', 'up-to-date'],
    [403, 'Resource not accessible by integration', 'rights'],
    [404, 'Not Found', 'gone'],
    [409, 'merge conflict', 'conflicts'],
    [500, 'boom', 'unknown'],
  ];
  for (const [status, message, reason] of cases) assert.equal(updateRefusal('GITHUB', { status, body: JSON.stringify({ message }) }).reason, reason, message);
  assert.equal(updateRefusal('FORGEJO', { status: 0, message: 'socket hang up' }).reason, 'network');
});

test('a server that did not answer a whole request is taken to be down for a while', async () => {
  const { Forge } = require('../electron/review-forge');
  let asked = 0;
  const forge = new Forge({ fetch: async () => { asked += 1; throw new Error('net::ERR_CONNECTION_REFUSED'); }, sleep: async () => {} });
  let clock = 1_000_000;
  forge.now = () => clock;
  await assert.rejects(forge.send('https://git.example.com/api/v1/user', { context: 'me' }), /ERR_CONNECTION_REFUSED/);
  assert.equal(asked, 10);
  await assert.rejects(forge.send('https://git.example.com/api/v1/repos/a/b/pulls', { context: 'list' }), /ERR_CONNECTION_REFUSED/);
  assert.equal(asked, 10, 'the next read of that server fails at once');
  // Another server is another matter, and so is this one a minute later.
  await assert.rejects(forge.send('https://other.example.com/x'), /ERR_CONNECTION_REFUSED/);
  assert.equal(asked, 20);
  clock += 60_000;
  await assert.rejects(forge.send('https://git.example.com/api/v1/user'), /ERR_CONNECTION_REFUSED/);
  assert.equal(asked, 30, 'asked again once the while is over');
});

test('a server that answers again is not held to be down', async () => {
  const { Forge } = require('../electron/review-forge');
  let fail = true;
  const forge = new Forge({ fetch: async () => { if (fail) throw new Error('fetch failed'); return { status: 200, headers: new Map(), text: async () => '{}' }; }, sleep: async () => {} });
  let clock = 0;
  forge.now = () => clock;
  await assert.rejects(forge.send('https://git.example.com/a'));
  fail = false;
  clock += 46_000;
  assert.equal((await forge.send('https://git.example.com/a')).status, 200);
  fail = true;
  // It is asked again in full, not refused from memory.
  let before = 0;
  forge.fetch = async () => { before += 1; throw new Error('fetch failed'); };
  await assert.rejects(forge.send('https://git.example.com/a'));
  assert.equal(before, 10);
});

test('a clone address given as the server is cut back to the server', () => {
  const { cleanBaseUrl } = require('../electron/review-store');
  assert.equal(cleanBaseUrl('https://git.example.com/'), 'https://git.example.com');
  assert.equal(cleanBaseUrl('git.example.com/forgejo'), 'https://git.example.com/forgejo');
  assert.equal(cleanBaseUrl('https://git.example.com/team/app.git'), 'https://git.example.com');
  assert.equal(cleanBaseUrl('https://git.example.com/forgejo/team/app.git/'), 'https://git.example.com/forgejo');
});

test('a host that does not resolve is asked twice, not ten times, and the reason is in the error', async () => {
  const { Forge: F } = require('../electron/review-forge');
  const rules = require('../electron/review-rules');
  let calls = 0;
  const dns = new F({ fetch: async () => { calls++; throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND git.example.invalid'), { code: 'ENOTFOUND' }) }); }, sleep: async () => {} });
  await assert.rejects(dns.send('https://git.example.invalid/api/v1/version', { context: 'erp' }), (error) => /fetch failed \(ENOTFOUND\)/.test(error.message));
  assert.equal(calls, 2);
  assert.match(rules.readableError('[erp] fetch failed (ENOTFOUND)'), /name does not resolve/);
  assert.match(rules.readableError('[erp] net::ERR_CERT_AUTHORITY_INVALID'), /certificate is not trusted/);

  // A dropped connection may well work the next time: still retried.
  calls = 0;
  const reset = new F({ fetch: async () => { calls++; throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }); }, sleep: async () => {} });
  await assert.rejects(reset.send('https://git.example.com/x', { attempts: 4 }));
  assert.equal(calls, 4);
});
