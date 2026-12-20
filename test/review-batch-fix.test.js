'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ReviewService } = require('../electron/review-service.js');

/*
 * Fixing the conflicts of several pull requests at once, in the merge order:
 * each read again, resolved, checked, pushed and — when asked — merged once its
 * build passes, before the next; and a resolution accepted from the row.
 */
function fake({ conflicts = {}, checks = {}, pending = {}, refuse = [] } = {}) {
  const calls = [];
  const jobs = {};
  const heads = {};
  const engine = {
    requireRepo: () => ({ localPath: '/clone' }),
    checkConflicts: async (repoId, prId) => {
      calls.push(['check', prId]);
      return conflicts[prId] ?? [];
    },
    prOrThrow: (repoId, prId) => ({ id: prId, title: `PR ${prId}`, sourceBranch: `b${prId}`, targetBranch: 'develop', headSha: heads[prId] ?? `head${prId}` }),
    loadPr: async (repoId, prId) => { calls.push(['load', prId]); },
    merge: async (repoId, prId, options) => {
      calls.push(['merge', prId, options.headSha]);
      if (pending[prId] > 0) {
        pending[prId] -= 1;
        throw Object.assign(new Error('still building'), { refusal: { reason: 'checks-pending' } });
      }
      if (refuse.includes(prId)) throw Object.assign(new Error('The build failed'), { refusal: { reason: 'checks-failed' } });
      return {};
    },
  };
  const results = (prId) => checks[prId] ?? ['PASSED'];
  const conflictsApi = {
    state: (repoId, prId) => jobs[prId] ?? null,
    analyze: async (repoId, prId) => { calls.push(['analyze', prId]); jobs[prId] = { state: 'PROPOSED', head: `head${prId}`, plan: {} }; return jobs[prId]; },
    resolve: async (repoId, prId) => {
      calls.push(['resolve', prId]);
      const next = results(prId).shift() ?? 'PASSED';
      jobs[prId] = { state: 'RESOLVED', head: `head${prId}`, sha: `merge${prId}`, check: { state: next } };
      return jobs[prId];
    },
    push: async (repoId, prId, { sha }) => { calls.push(['push', prId, sha]); heads[prId] = sha; jobs[prId] = { state: 'PUSHED', sha }; return { sha }; },
  };
  const self = Object.create(ReviewService.prototype);
  self.engine = engine;
  self.conflicts = conflictsApi;
  self.fixer = {};
  self.store = { prefs: () => ({ 'merge.strategy': 'MERGE_COMMIT' }) };
  return { self, verbs: ReviewService.prototype.verbs.call(self), calls, jobs };
}

test('each is resolved, pushed and merged before the next, in the order sent', async () => {
  const { verbs, calls } = fake({ conflicts: { 41: ['a.ts', 'b.ts'], 42: ['c.ts'] } });
  const r = await verbs.batchPrs({ op: 'fix', merge: true, prs: [{ repoId: 'r', prId: 41 }, { repoId: 'r', prId: 42, after: [41] }, { repoId: 'r', prId: 44 }] });
  const steps = calls.filter((c) => c[0] !== 'check' && c[0] !== 'load').map((c) => `${c[0]}#${c[1]}`);
  assert.deepEqual(steps, ['analyze#41', 'resolve#41', 'push#41', 'merge#41', 'analyze#42', 'resolve#42', 'push#42', 'merge#42', 'merge#44']);
  // Merged at the commit that was pushed, not the one the board knew before.
  assert.equal(calls.find((c) => c[0] === 'merge' && c[1] === 41)[2], 'merge41');
  assert.equal(r.done, 3);
  assert.match(r.results[0].message, /2 conflicting files resolved and pushed; merged/);
  assert.match(r.results[2].message, /no conflicts; merged/);
});

test('a failing check is resolved once more with what it said, and left for the person if it still fails', async () => {
  const { verbs, calls } = fake({ conflicts: { 41: ['a.ts'], 42: ['b.ts'] }, checks: { 41: ['FAILED', 'PASSED'], 42: ['FAILED', 'FAILED'] } });
  const r = await verbs.batchPrs({ op: 'fix', merge: true, prs: [{ repoId: 'r', prId: 41 }, { repoId: 'r', prId: 42 }, { repoId: 'r', prId: 43, after: [42] }] });
  assert.equal(calls.filter((c) => c[0] === 'resolve' && c[1] === 41).length, 2);
  assert.ok(calls.some((c) => c[0] === 'push' && c[1] === 41));
  assert.ok(!calls.some((c) => c[0] === 'push' && c[1] === 42), 'a resolution whose check fails is not pushed');
  assert.match(r.results[1].error, /check still fails/);
  // The one after it is not fixed against a target that is not coming.
  assert.equal(r.results[2].skipped, true);
  assert.ok(!calls.some((c) => c[1] === 43 && c[0] !== 'check'));
});

test('a build still running is waited for; a failed one is not merged', async () => {
  const { self } = fake({ conflicts: { 41: ['a.ts'] }, pending: { 41: 2 }, refuse: [42] });
  const merged = await self.fixAndMaybeMerge('r', 41, { merge: true, everyMs: 1 });
  assert.match(merged, /merged$/);
  await assert.rejects(self.fixAndMaybeMerge('r', 42, { merge: true, everyMs: 1 }), /not merged: The build failed/);
});

test('without merging, each is only fixed', async () => {
  const { verbs, calls } = fake({ conflicts: { 41: ['a.ts'] } });
  await verbs.batchPrs({ op: 'fix', merge: false, prs: [{ repoId: 'r', prId: 41 }] });
  assert.ok(!calls.some((c) => c[0] === 'merge'));
  assert.ok(calls.some((c) => c[0] === 'push'));
});

test('resolutions waiting are accepted together, except one whose check failed', async () => {
  const { verbs, calls, jobs } = fake();
  jobs[41] = { state: 'RESOLVED', sha: 'm41', check: { state: 'PASSED' } };
  jobs[42] = { state: 'RESOLVED', sha: 'm42', check: { state: 'FAILED' } };
  const r = await verbs.batchPrs({ op: 'push', prs: [{ repoId: 'r', prId: 41 }, { repoId: 'r', prId: 42 }, { repoId: 'r', prId: 43 }] });
  assert.deepEqual(calls.filter((c) => c[0] === 'push').map((c) => c[1]), [41]);
  assert.equal(r.done, 1);
  assert.match(r.results[1].error, /check failed/);
  assert.match(r.results[2].error, /no resolution/);
});

test('a row reads its resolution small, without the diff, parsed once', () => {
  const self = Object.create(ReviewService.prototype);
  let parsed = 0;
  const raw = JSON.stringify({ state: 'RESOLVED', head: 'abc123', sha: 'def456', check: { state: 'PASSED' }, paths: ['a', 'b'], diff: 'x'.repeat(200000) });
  self.store = { prefs: () => ({ 'conflicts:r#41': raw }) };
  const realParse = JSON.parse;
  JSON.parse = (text, ...rest) => { parsed += 1; return realParse(text, ...rest); };
  try {
    const one = self.resolutionOf({ repoId: 'r', id: 41, headSha: 'abc123' }, []);
    self.resolutionOf({ repoId: 'r', id: 41, headSha: 'abc123' }, []);
    assert.deepEqual(one, { state: 'RESOLVED', sha: 'def456', head: 'abc123', check: 'PASSED', files: 2, error: null, busy: false, moved: false });
    assert.equal(parsed, 1);
    assert.equal(self.resolutionOf({ repoId: 'r', id: 41, headSha: 'zzz999' }, []).moved, true);
    assert.equal(self.resolutionOf({ repoId: 'r', id: 41, headSha: 'abc123' }, [{ kind: 'conflicts' }]).busy, true);
  } finally {
    JSON.parse = realParse;
  }
});
