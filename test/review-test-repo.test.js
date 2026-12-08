'use strict';

/* The repository form's Test: a 404 says which repository and as whom, not the forge's "target couldn't be found". */

const test = require('node:test');
const assert = require('node:assert');
const { ReviewService } = require('../electron/review-service');

function fake(listOpen) {
  const forge = { me: async () => ({ login: 'viktor' }), listOpen };
  return { store: { repo: () => null }, forge: { of: () => forge } };
}

test('a repository the token cannot see is named, with the user the token belongs to', async () => {
  const notFound = Object.assign(new Error('HTTP 404 — {"message":"The target couldn\'t be found.","url":"https://git.example.com/api/swagger"}'), { status: 404 });
  const self = fake(async () => { throw notFound; });
  await assert.rejects(
    ReviewService.prototype.testRepo.call(self, { provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'kubrik', slug: 'erp-be', token: 't' }),
    (error) => /kubrik\/erp-be was not found on https:\/\/git\.example\.com, or viktor cannot see it/.test(error.message) && !/swagger/.test(error.message),
  );
});

test('other failures are passed on as they are, and a readable repository is listed', async () => {
  const refused = Object.assign(new Error('HTTP 401'), { status: 401 });
  await assert.rejects(ReviewService.prototype.testRepo.call(fake(async () => { throw refused; }), { provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'a', slug: 'b', token: 't' }), (error) => error === refused);
  const ok = await ReviewService.prototype.testRepo.call(fake(async () => ({ prs: [{ id: 1, title: 'One' }] })), { provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'a', slug: 'b', token: 't' });
  assert.deepStrictEqual(ok, { ok: true, as: 'viktor', count: 1, sample: ['#1 One'] });
});

/* Why the 404, asked of the real Forgejo adapter over a fake server held to the API. */
const { Forge } = require('../electron/review-forge');
const { requestProblems } = require('./forgejo-spec');

function server(routes) {
  const asked = [];
  const fetch = async (url, init = {}) => {
    asked.push(url);
    const problems = requestProblems({ method: init.method || 'GET', url });
    if (problems.length) throw new Error(problems.join('; '));
    const path = new URL(url).pathname;
    const answer = routes[path];
    const status = answer === undefined ? 404 : 200;
    const body = answer === undefined ? JSON.stringify({ message: "The target couldn't be found.", url: 'https://git.example.com/api/swagger' }) : JSON.stringify(answer);
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  };
  const forge = new Forge({ fetch, sleep: async () => {} });
  return { asked, forge };
}
const repo = { name: 'erp', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'kubrik', slug: 'erp-be', token: 't' };

test('a token that sees no private repository is told to be made again without "public only"', async () => {
  const { forge } = server({ '/api/v1/user/repos': [{ full_name: 'kubrik/site', private: false }] });
  const reason = await forge.of(repo).notFoundReason();
  assert.match(reason, /only public repositories \(1\).*"public only"/);
});

test('a token that sees private repositories but not this one names the similar ones', async () => {
  const { forge } = server({ '/api/v1/user/repos': [{ full_name: 'kubrik/kubrik-erp-be', private: true }, { full_name: 'kubrik/other', private: true }] });
  const reason = await forge.of(repo).notFoundReason();
  assert.match(reason, /sees 2 private repositories, but not this one\. Similar: kubrik\/kubrik-erp-be\.$/);
});

test('a repository that reads but whose pull requests do not: a mirror, the unit off, or the token', async () => {
  const mirror = server({ '/api/v1/repos/kubrik/erp-be': { full_name: 'kubrik/erp-be', mirror: true, has_pull_requests: false, original_url: 'https://user:secret@bitbucket.org/vkarp/erp-be.git' } });
  const said = await mirror.forge.of(repo).notFoundReason();
  assert.match(said, /is a mirror of https:\/\/bitbucket\.org\/vkarp\/erp-be\.git, and Forgejo has no pull requests on a mirror/);
  assert.doesNotMatch(said, /secret/, 'the credentials in the mirrored address are not shown');
  const off = server({ '/api/v1/repos/kubrik/erp-be': { full_name: 'kubrik/erp-be', has_pull_requests: false } });
  assert.match(await off.forge.of(repo).notFoundReason(), /pull requests are turned off: enable them in its Settings → Units/);
  const on = server({ '/api/v1/repos/kubrik/erp-be': { full_name: 'kubrik/erp-be', has_pull_requests: true } });
  assert.match(await on.forge.of(repo).notFoundReason(), /token may lack read on issues/);
});

/* A list read that answers 404 asks the forge why, and keeps the answer with the error, so the repository list can say it. */
const { ReviewEngine } = require('../electron/review-engine');
const rules = require('../electron/review-rules');

test('a 404 on reading the pull requests is stored with the forge\'s reason, and shown as it', async () => {
  const repo = { id: 'r1', name: 'erp', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'kubrik', slug: 'erp-be', token: 't' };
  let stored = null;
  const notFound = Object.assign(new Error('[erp · kubrik/erp-be] HTTP 404 — {"message":"The target couldn\'t be found."}'), { status: 404 });
  const forge = { listOpen: async () => { throw notFound; }, notFoundReason: async () => 'The repository is there, but its pull requests are turned off: enable them in its Settings → Units.' };
  const self = {
    requireRepo: () => repo, leftBehind: () => false, changed() {},
    forge: { of: () => forge },
    store: { prMeta: () => null, prs: () => [], repo: () => repo, setReadError: (id, message) => { stored = message; } },
  };
  await assert.rejects(ReviewEngine.prototype.refreshPrs.call(self, 'r1', { force: true }), (error) => error === notFound);
  assert.match(stored, /HTTP 404[\s\S]*\nWhy: The repository is there, but its pull requests are turned off/);
  assert.equal(rules.readableError(stored), 'Not found — The repository is there, but its pull requests are turned off: enable them in its Settings → Units.');

  // Another failure is stored as it came.
  const down = Object.assign(new Error('[erp] HTTP 502 — bad gateway'), { status: 502 });
  forge.listOpen = async () => { throw down; };
  await assert.rejects(ReviewEngine.prototype.refreshPrs.call(self, 'r1', { force: true }));
  assert.equal(stored, '[erp] HTTP 502 — bad gateway');
});
