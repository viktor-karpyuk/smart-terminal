'use strict';

/**
 * The autonomous plan, against a forge, a workshop and a reviewer that are all
 * a few maps: what is checked is the order of the steps, how many reviews a
 * pull request gets, and where the plan stops and asks.
 */

const test = require('node:test');
const assert = require('node:assert');
const { ReviewPlan } = require('../electron/review-plan');

function world({ found = {}, gate = {}, order = {}, checks = {}, conflicts = {}, approvals = {}, resolutions = {}, verdicts = {}, follow = {} } = {}) {
  const prefs = {};
  const repos = new Map([['r1', { id: 'r1', name: 'shop', fixMode: 'MANUAL', skipDrafts: true, skipTitles: 'DO NOT MERGE' }]]);
  const prs = new Map();
  const reviews = [];
  const findings = [];
  const fixes = [];
  const calls = [];
  let seq = 0;
  let clock = Date.parse('2026-12-29T10:00:00Z');
  const iso = () => new Date(clock).toISOString();
  const key = (repoId, prId) => `${repoId}#${Number(prId)}`;
  const addPr = (prId, extra = {}) => prs.set(key('r1', prId), { id: prId, repoId: 'r1', state: 'OPEN', headSha: `h${prId}a`, title: `PR ${prId}`, sourceBranch: `b${prId}`, targetBranch: 'develop', author: 'ana', ...extra });
  const pr = (prId) => prs.get(key('r1', prId));

  const store = {
    pref: (k, fallback) => (k in prefs ? prefs[k] : fallback),
    setPref: (k, v) => { prefs[k] = v; },
    repo: (id) => repos.get(id) ?? null,
    repos: () => [...repos.values()],
    pr: (repoId, prId) => prs.get(key(repoId, prId)) ?? null,
    prs: (repoId) => [...prs.values()].filter((one) => one.repoId === repoId),
    reviewsFor: (repoId, prId) => reviews.filter((one) => one.prId === Number(prId)),
    fixesForPr: (repoId, prId) => fixes.filter((one) => one.prId === Number(prId)),
    doneForHead: (repoId, prId, head) => reviews.find((one) => one.prId === Number(prId) && one.headSha === head) ?? null,
    latestDone: (repoId, prId) => reviews.filter((one) => one.prId === Number(prId)).at(-1) ?? null,
    findingsForReview: (id) => findings.filter((one) => one.reviewId === id),
    findingsForPr: (repoId, prId) => findings.filter((one) => one.prId === Number(prId)),
    pendingReturn: (repoId, prId) => fixes.filter((one) => one.prId === Number(prId) && !one.returnedAt),
    approvals: (repoId, prId) => approvals[prId] ?? [],
    setResolution: (id, resolution, note) => { const one = findings.find((f) => f.id === id); if (one) Object.assign(one, { resolution, resolutionNote: note }); },
    closeFinding: (id, closed) => { const one = findings.find((f) => f.id === id); if (one) one.closedAt = closed ? iso() : null; },
  };
  const engine = {
    requireRepo: (id) => repos.get(id),
    prOrThrow: (repoId, prId) => pr(prId),
    loadPr: async () => null,
    refreshPrs: async () => null,
    review: async (repoId, prId) => {
      calls.push(`review ${prId}`);
      const id = `rv${++seq}`;
      reviews.push({ id, prId: Number(prId), headSha: pr(prId).headSha, status: 'DONE', costUsd: 0.5, createdAt: iso() });
      const n = (found[prId] ?? []).shift() ?? 0;
      for (let i = 0; i < n; i += 1) findings.push({ id: `f${++seq}`, reviewId: id, prId: Number(prId), title: `thing ${i}` });
      return { ok: true, review: { id } };
    },
    publishAll: async (repoId, prId) => {
      let published = 0;
      for (const one of findings) if (one.prId === Number(prId) && !one.publishedId) { one.publishedId = `c${one.id}`; published += 1; }
      if (published) calls.push(`publish ${prId} ${published}`);
      return { ok: true, published, errors: [] };
    },
    verify: async (repoId, prId) => {
      if (verdicts[prId]) {
        calls.push(`verify ${prId}`);
        verdicts[prId]();
        return { ok: true };
      }
      throw new Error('Nothing left to verify: the published comments already have a verdict or are closed.');
    },
    // `order[pr]`: the ones it goes after, as numbers (same lines) or as { prId, why: 'built' } (its branch was cut from that one).
    orderOf: (repoId, prId) => (order[prId] ?? []).map((other) => (typeof other === 'object' ? other : { prId: other, why: 'clash' }))
      .filter((other) => pr(other.prId)?.state === 'OPEN').map((other) => ({ prId: other.prId, title: '', why: other.why })),
    checkConflicts: async (repoId, prId) => (conflicts[prId] ? conflicts[prId].splice(0) : []),
    mergeHold: () => null,
    readChecks: async (repoId, prId) => ({ state: (checks[prId] ?? []).shift() ?? 'SUCCESS', failed: [] }),
    stance: async (repoId, prId) => { calls.push(`approve ${prId}`); },
    merge: async (repoId, prId) => {
      calls.push(`merge ${prId}`);
      pr(prId).state = 'MERGED';
      // As mergedNow does: the target's build is watched from the merge on.
      pr(prId).afterMerge = { state: 'WATCHING', targetBranch: 'develop', mergeCommit: `m${prId}` };
      return { ok: true };
    },
  };
  const fixer = {
    running: () => [],
    autoSkip: () => null,
    fixAll: async (ids, { note = '' } = {}) => {
      calls.push(`fix ${ids.length}${note ? ` (${note.split('\n').pop()})` : ''}`);
      for (const id of ids) {
        const one = findings.find((f) => f.id === id);
        one.resolution = 'RESOLVED';
        one.closedAt = iso();
        fixes.push({ id: `x${++seq}`, findingId: id, prId: one.prId, costUsd: 0.25, createdAt: iso() });
      }
      return { committed: ids.length, tried: ids.length, errors: [], stopped: null, done: ids };
    },
    giveBack: async (repoId, prId) => {
      calls.push(`push ${prId}`);
      for (const one of fixes) if (one.prId === Number(prId)) one.returnedAt = iso();
      pr(prId).headSha = `${pr(prId).headSha}+`;
      return { ok: true };
    },
    fix: async () => null,
    addTask: (repoId, prId, { text }) => {
      const one = { id: `t${++seq}`, reviewId: null, prId: Number(prId), title: text, askedBy: 'you' };
      findings.push(one);
      return one;
    },
  };
  const service = {
    // As the board judges it: a gate a test set, or else our published comments still open.
    prView: (repoId, prId) => {
      const open = findings.filter((one) => one.prId === Number(prId) && one.publishedId && !one.closedAt && one.resolution !== 'RESOLVED').length;
      const review = open ? { source: 'review', message: `${open} published comment(s) not resolved.`, held: false } : null;
      return { mergeGate: gate[prId] ?? review, mergeHold: null, mergeRefusal: null };
    },
    // `resolutions[pr]`: what each resolve answers in turn — 'ok', 'check' (its check fails) or 'side' (a file with no side chosen).
    conflicts: {
      state: () => null,
      analyze: async () => {
        calls.push('analyze');
        return { state: 'PROPOSED' };
      },
      resolve: async (repoId, prId, { note = '' } = {}) => {
        notes.push(`resolve note: ${note}`);
        const next = (resolutions[prId] ?? []).shift() ?? 'ok';
        calls.push(`resolve ${prId} ${next}`);
        if (next === 'side') throw new Error('logo.png (binary) cannot be merged line by line, and no side was chosen.');
        if (next === 'stale') throw new Error('develop moved since the analysis. Analyze again.');
        if (next === 'none') throw new Error('There is no proposal to carry out. Analyze the conflicts first.');
        return next === 'check' ? { state: 'RESOLVED', sha: 's1', check: { state: 'FAILED' } } : { state: 'RESOLVED', sha: 's2', check: { state: 'PASSED' } };
      },
      push: async (repoId, prId) => {
        calls.push(`push merge ${prId}`);
        pr(prId).headSha = `${pr(prId).headSha}m`;
      },
      // `follow[pr]`: the renames the turn's renumbering makes (none: its numbers already follow the target).
      followTarget: async (repoId, prId) => {
        if (follow[prId]) calls.push(`follow ${prId}`);
        const renames = follow[prId] ?? [];
        if (!renames.length) return null;
        delete follow[prId];
        return { state: 'RESOLVED', sha: 'f1', renames };
      },
      renumber: async (repoId, prId) => {
        calls.push(`renumber ${prId}`);
        delete gate[prId];
        return { state: 'RESOLVED', sha: 'r1' };
      },
    },
    updateBranch: async () => ({ message: 'updated' }),
    cleanupPr: async (repoId, prId) => {
      if (pr(prId)?.state === 'OPEN') throw new Error(`PR #${prId} is still open`);
      calls.push(`cleanup ${prId}`);
      return { workshop: true, conflicts: false, sessions: 3, jobs: 1 };
    },
    fixBuild: async () => ({ finding: { id: 'build' } }),
    afterPush: () => {},
  };
  const notes = [];
  const plan = new ReviewPlan({ service, store, engine, fixer, notify: (title, body) => notes.push(`${title}: ${body}`), setTimer: () => null, clearTimer: () => {}, now: () => clock });
  /** Ticks, finishing every step started, ten minutes apart, until nothing moves any more. */
  const settle = async (rounds = 40, every = 10 * 60 * 1000) => {
    for (let i = 0; i < rounds; i += 1) {
      await plan.tick();
      for (let spin = 0; spin < 50 && plan.running.size; spin += 1) await new Promise((resolve) => setImmediate(resolve));
      clock += every;
    }
  };
  return { plan, store, prs, pr, addPr, calls, notes, settle, checks, findings, prefs, repos, reload: () => new ReviewPlan({ service, store, engine, fixer, setTimer: () => null, clearTimer: () => {}, now: () => clock }) };
}

test('two reviews per pull request: review, fix, review the delta, fix, then merge', async () => {
  const w = world({ found: { 1: [5, 2, 9] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  w.plan.configure({ maxReviews: 2 });
  await w.settle();
  assert.deepEqual(w.calls, ['review 1', 'publish 1 5', 'fix 5', 'push 1', 'review 1', 'publish 1 2', 'fix 2', 'push 1', 'approve 1', 'merge 1']);
  const item = w.plan.item('r1#1');
  assert.equal(item.state, 'merged');
  assert.equal(item.reviews, 2);
  // Two reviews at $0.50 and seven fixes at $0.25.
  assert.equal(w.plan.summary().spentUsd, 2.75);
});

test('one review per pull request: the fixes go to the merge unreviewed', async () => {
  const w = world({ found: { 1: [3, 4] } });
  w.addPr(1);
  w.plan.configure({ maxReviews: 1 });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.deepEqual(w.calls.filter((call) => call.startsWith('review')), ['review 1']);
  assert.equal(w.plan.item('r1#1').state, 'merged');
});

test('a repository can have a number of reviews of its own', async () => {
  const w = world({ found: { 1: [1, 1, 1, 1] } });
  w.addPr(1);
  w.plan.configure({ maxReviews: 1, repoReviews: { r1: 3 } });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.equal(w.calls.filter((call) => call.startsWith('review')).length, 3);
});

test('a review that finds nothing goes straight on to the merge', async () => {
  const w = world({ found: { 1: [0] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.deepEqual(w.calls, ['review 1', 'approve 1', 'merge 1']);
});

test('merged in order: one that merges after another waits for it', async () => {
  const w = world({ order: { 1: [2] } });
  w.addPr(1);
  w.addPr(2);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  await w.settle();
  const merges = w.calls.filter((call) => call.startsWith('merge'));
  assert.deepEqual(merges, ['merge 2', 'merge 1']);
});

test('a person who asked for changes stops it, and the rest go on', async () => {
  const w = world({ approvals: { 1: [{ who: 'bob', byUs: false, state: 'CHANGES_REQUESTED' }] } });
  w.addPr(1);
  w.addPr(2);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  await w.settle();
  assert.equal(w.plan.item('r1#1').state, 'needs-you');
  assert.match(w.plan.item('r1#1').why, /bob asked for changes/);
  assert.equal(w.plan.item('r1#2').state, 'merged');
  assert.ok(w.notes.some((note) => /PR #1 needs you/.test(note)));
});

test('a gate it cannot pass by itself is said, not merged over', async () => {
  const w = world({ gate: { 1: { source: 'hold', message: 'Blocked by branch protection.', held: true } } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.ok(!w.calls.includes('merge 1'));
  assert.equal(w.plan.item('r1#1').state, 'needs-you');
  assert.equal(w.plan.item('r1#1').why, 'Blocked by branch protection.');
});

test('conflicts are resolved before the build and the merge', async () => {
  const w = world({ conflicts: { 1: ['a.js'] }, checks: { 1: ['PENDING', 'SUCCESS'] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.deepEqual(w.calls, ['review 1', 'analyze', 'resolve 1 ok', 'push merge 1', 'approve 1', 'merge 1']);
});

test('a DO NOT MERGE pull request is left out, even when chosen', async () => {
  const w = world();
  w.addPr(1, { title: 'DO NOT MERGE: spike' });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.equal(w.plan.item('r1#1').state, 'skipped');
  assert.ok(!w.calls.some((call) => call.startsWith('merge')));
});

test('a repository in the plan brings its new pull requests in, but not one a person took out', async () => {
  const w = world();
  w.addPr(1);
  await w.plan.add({ repos: ['r1'] });
  w.plan.pause();
  w.plan.remove({ key: 'r1#1' });
  w.addPr(2);
  w.plan.resume();
  await w.settle(3);
  assert.equal(w.plan.item('r1#1'), null);
  assert.ok(w.plan.item('r1#2'));
});

test('commits that are not the plan\'s are reviewed even after its reviews are used up', async () => {
  const w = world({ found: { 1: [0, 0] } });
  w.addPr(1);
  w.plan.configure({ maxReviews: 1 });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  // Held at the gate so a person can push before the merge.
  w.plan.configure({});
  w.plan.plan.status = 'paused';
  const item = w.plan.item('r1#1');
  Object.assign(item, { step: 'review', reviews: 1, ownHeads: [] });
  w.pr(1).headSha = 'somebody-else';
  w.plan.plan.status = 'running';
  await w.settle();
  assert.deepEqual(w.calls.filter((call) => call.startsWith('review')), ['review 1']);
  assert.equal(w.plan.item('r1#1').state, 'merged');
});

test('a restart takes up the step that was running', async () => {
  const w = world();
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  const saved = JSON.parse(w.prefs['autopilot.plan']);
  saved.items[0].state = 'working';
  saved.items[0].step = 'gate';
  w.prefs['autopilot.plan'] = JSON.stringify(saved);
  const again = w.reload();
  again.start();
  again.stop();
  assert.equal(again.item('r1#1').state, 'queued');
  assert.equal(again.item('r1#1').step, 'gate');
});

test('the plan pauses when its budget is spent', async () => {
  const w = world({ found: { 1: [2] } });
  w.addPr(1);
  w.plan.configure({ budgetUsd: 0.4 });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.equal(w.plan.plan.status, 'paused');
  assert.ok(!w.calls.includes('merge 1'));
  assert.ok(w.notes.some((note) => /budget/.test(note)));
});

test('a pull request built on another brings that one into the plan, and merges after it', async () => {
  const w = world({ order: { 2: [{ prId: 1, why: 'built' }] } });
  w.addPr(1);
  w.addPr(2);
  const out = await w.plan.add({ prs: [{ repoId: 'r1', prId: 2 }] });
  assert.equal(out.pulled, 1);
  assert.equal(w.plan.item('r1#1').pulledBy, 2);
  assert.deepEqual(w.plan.summary().items.map((item) => [item.prId, item.order]), [[1, 1], [2, 2]]);
  await w.settle();
  assert.deepEqual(w.calls.filter((call) => call.startsWith('merge')), ['merge 1', 'merge 2']);
});

test('the merge order is worked out before the start, chains included', async () => {
  const w = world({ order: { 3: [2], 2: [{ prId: 1, why: 'built' }] } });
  w.addPr(1);
  w.addPr(2);
  w.addPr(3);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 3 }, { repoId: 'r1', prId: 2 }] });
  const items = w.plan.summary().items;
  assert.deepEqual(items.map((item) => item.prId), [1, 2, 3]);
  assert.deepEqual(items.find((item) => item.prId === 3).after, [{ prId: 2, why: 'clash' }]);
});

test('what the person says goes to the next fixes', async () => {
  const w = world({ found: { 1: [2] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  w.plan.direct({ key: 'r1#1', text: 'Keep the public API as it is.' });
  await w.settle();
  assert.ok(w.calls.includes('fix 2 (Keep the public API as it is.)'));
  assert.ok(w.plan.item('r1#1').log.some((one) => one.text === 'You: Keep the public API as it is.'));
});

test('a task written into the plan is fixed and pushed before the merge', async () => {
  const w = world({ found: { 1: [0] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  w.plan.task({ key: 'r1#1', text: 'Rename total to amount' });
  await w.settle();
  const fix = w.calls.indexOf('fix 1');
  assert.ok(fix >= 0, w.calls.join(', '));
  assert.ok(fix < w.calls.indexOf('push 1'));
  assert.ok(w.calls.indexOf('push 1') < w.calls.indexOf('merge 1'));
});

test('without a budget the plan never pauses for money', async () => {
  const w = world({ found: { 1: [3] } });
  w.addPr(1);
  w.plan.configure({ budgetUsd: 0 });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.equal(w.plan.plan.settings.budgetUsd, 0);
  assert.equal(w.plan.item('r1#1').state, 'merged');
  assert.ok(!w.notes.some((note) => /budget/.test(note)));
});

test('a run that ends on a pull request of the plan stays in its console', async () => {
  const w = world();
  w.addPr(1);
  w.addPr(9);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  w.plan.onActivity({ key: 'fix:x', kind: 'fix', repoId: 'r1', prId: 1, startedAt: Date.now(), lines: ['Reading the finding…', 'Committed abc1234'], done: true });
  // Not in the plan: not kept.
  w.plan.onActivity({ key: 'fix:y', kind: 'fix', repoId: 'r1', prId: 9, lines: ['other'], done: true });
  const out = w.plan.console({ key: 'r1#1' });
  assert.equal(out.runs.length, 1);
  assert.deepEqual(out.runs[0].lines, ['Reading the finding…', 'Committed abc1234']);
  assert.equal(w.prefs['autopilot.runs:r1#9'], undefined);
  // The plan itself does not carry them: it is sent whole at every step.
  assert.ok(!JSON.stringify(w.plan.summary()).includes('Committed abc1234'));
});

test('after its own push, a pull request that had a build waits for the new one to show up', async () => {
  const w = world({ conflicts: { 1: ['a.js'] }, checks: { 1: ['NONE', 'NONE', 'PENDING', 'SUCCESS'] } });
  w.addPr(1, { checks: { state: 'SUCCESS' } });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  // A look every 30 seconds: the build of the resolution shows up a minute after the push, and passes.
  await w.settle(40, 30 * 1000);
  assert.equal(w.plan.item('r1#1').state, 'merged');
  // Every answer was read before the merge: two "no checks yet", one "running", one "passed".
  assert.deepEqual(w.checks[1], []);
});

test('a repository without any build is not kept waiting after a push', async () => {
  const w = world({ conflicts: { 1: ['a.js'] }, checks: { 1: ['NONE'] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(3, 30 * 1000);
  assert.equal(w.plan.item('r1#1').state, 'merged');
});

test('conflicts are resolved on their own: a failing check and a file with no side are tried again', async () => {
  const w = world({ conflicts: { 1: ['a.js', 'logo.png'] }, resolutions: { 1: ['side', 'check', 'ok'] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.deepEqual(w.calls, ['review 1', 'analyze', 'resolve 1 side', 'resolve 1 check', 'resolve 1 ok', 'push merge 1', 'approve 1', 'merge 1']);
  // Each attempt is told how to choose a side, and what went wrong the time before.
  const said = w.notes.filter((one) => one.startsWith('resolve note:'));
  assert.ok(said.every((one) => /choose a side/.test(one)));
  assert.match(said[1], /no side was chosen/);
  assert.match(said[2], /check failed/);
});

test('conflicts that still fail after every attempt are left for a person, not pushed', async () => {
  const w = world({ conflicts: { 1: ['a.js'] }, resolutions: { 1: ['check', 'check', 'check'] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.ok(!w.calls.includes('push merge 1'));
  assert.ok(!w.calls.includes('merge 1'));
  assert.equal(w.plan.item('r1#1').state, 'needs-you');
  assert.match(w.plan.item('r1#1').why, /could not be resolved in 3 attempt/);
});

test('a clashing migration number is renumbered and pushed, then it merges', async () => {
  const w = world({ gate: { 1: { source: 'migrations', message: 'V12 is taken twice.', held: true } } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.ok(w.calls.indexOf('renumber 1') >= 0);
  assert.ok(w.calls.indexOf('push merge 1') > w.calls.indexOf('renumber 1'));
  assert.equal(w.plan.item('r1#1').state, 'merged');
});

test('the plan\'s search finds open pull requests not in it, by number, words and author', async () => {
  const w = world();
  w.addPr(1, { title: 'Bank rules', author: 'ana' });
  w.addPr(12, { title: 'Bank statements import', author: 'luis' });
  w.addPr(13, { title: 'Clients list', author: 'luis' });
  w.addPr(14, { title: 'DO NOT MERGE spike' });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  w.plan.pause();
  assert.deepEqual(w.plan.candidates({ q: 'bank' }).prs.map((one) => one.prId), [12]);
  assert.deepEqual(w.plan.candidates({ q: '#13' }).prs.map((one) => one.prId), [13]);
  assert.deepEqual(w.plan.candidates({ q: 'luis' }).prs.map((one) => one.prId).sort(), [12, 13]);
  assert.match(w.plan.candidates({ q: 'spike' }).prs[0].skip, /DO NOT MERGE/);
  assert.equal(w.plan.candidates({ q: '' }).total, 3);
});

test('a console can be emptied, one or all, and goes with its pull request', async () => {
  const w = world();
  w.addPr(1);
  w.addPr(2);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  w.plan.pause();
  w.plan.direct({ key: 'r1#1', text: 'Keep the API.' });
  for (const prId of [1, 2]) w.plan.onActivity({ kind: 'fix', repoId: 'r1', prId, lines: ['work'], done: true });
  w.plan.clearConsole({ key: 'r1#1' });
  assert.deepEqual(w.plan.console({ key: 'r1#1' }).runs, []);
  assert.deepEqual(w.plan.item('r1#1').log.map((one) => one.text), ['Console cleared.']);
  // What it was told stays: it is how it goes on, not what it shows.
  assert.equal(w.plan.item('r1#1').directives.length, 1);
  assert.equal(w.plan.console({ key: 'r1#2' }).runs.length, 1);
  w.plan.remove({ key: 'r1#2' });
  assert.equal(w.prefs['autopilot.runs:r1#2'], undefined);
  w.plan.onActivity({ kind: 'fix', repoId: 'r1', prId: 1, lines: ['more'], done: true });
  w.plan.clearConsoles();
  assert.deepEqual(w.plan.console({ key: 'r1#1' }).runs, []);
});

test('only finished pull requests are cleaned up, and they leave the plan for good', async () => {
  const w = world();
  w.addPr(1);
  w.addPr(2);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  await w.settle();
  w.addPr(3);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 3 }] });
  w.plan.pause();
  await assert.rejects(() => w.plan.cleanup({ key: 'r1#3' }), /still in the works/);
  const out = await w.plan.cleanup({ all: true });
  assert.equal(out.prs, 2);
  assert.equal(out.sessions, 6);
  assert.deepEqual(w.calls.filter((call) => call.startsWith('cleanup')), ['cleanup 1', 'cleanup 2']);
  assert.deepEqual(w.plan.plan.items.map((item) => item.prId), [3]);
  assert.ok(w.plan.plan.removed.includes('r1#1'));
});

test('the order an author wrote in the title is followed, and brings the earlier ones in', async () => {
  const w = world();
  w.addPr(117);
  w.addPr(118, { title: 'POS-616: vender por peso (mergear después de #117)' });
  w.addPr(119, { title: 'POS-648: carnicería (mergear después de #118)' });
  const out = await w.plan.add({ prs: [{ repoId: 'r1', prId: 119 }] });
  assert.equal(out.pulled, 2);
  assert.deepEqual(w.plan.summary().items.map((item) => item.prId), [117, 118, 119]);
  await w.settle();
  assert.deepEqual(w.calls.filter((call) => call.startsWith('merge')), ['merge 117', 'merge 118', 'merge 119']);
});

test('exclude: several out at once, a whole repository, or one kept from being brought in', async () => {
  const w = world();
  for (const id of [1, 2, 3, 4]) w.addPr(id);
  await w.plan.add({ prs: [1, 2, 3].map((prId) => ({ repoId: 'r1', prId })) });
  w.plan.pause();
  assert.equal(w.plan.exclude({ keys: ['r1#1', 'r1#2'] }).removed, 2);
  assert.deepEqual(w.plan.plan.items.map((item) => item.prId), [3]);
  w.plan.exclude({ keys: ['r1#4'] });
  assert.ok(w.plan.candidates({ q: '#4' }).prs[0].excluded);
  await w.plan.add({ repos: ['r1'] });
  assert.ok(!w.plan.item('r1#4'), 'an excluded one is not brought in by its repository');
  w.plan.exclude({ repoId: 'r1' });
  assert.equal(w.plan.plan.items.length, 0);
  assert.deepEqual(w.plan.plan.scope.repos, []);
});

test('a stale analysis of conflicts is read again, not counted as a failed attempt', async () => {
  const w = world({ conflicts: { 1: ['a.js'] }, resolutions: { 1: ['stale', 'none', 'ok'] } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.equal(w.plan.item('r1#1').state, 'merged');
  assert.deepEqual(w.calls.filter((call) => /^(analyze|resolve)/.test(call)), ['analyze', 'resolve 1 stale', 'analyze', 'resolve 1 none', 'analyze', 'resolve 1 ok']);
});

test('open comments and nothing new since the review: verified at this head first, and merged once settled', async () => {
  const gate = { 1: { source: 'review', message: 'No new commits since the review.', held: false } };
  // One published comment its review left, which automatic fixing will not try again — and which the code already settles.
  let w = null;
  // The verification finds the code already does what the comment asked: it is settled, and the gate opens.
  w = world({ found: { 1: [1] }, gate, verdicts: { 1: () => { delete gate[1]; for (const one of w.findings) Object.assign(one, { resolution: 'RESOLVED', closedAt: 'now' }); } } });
  w.plan.fixer.autoSkip = () => 'its last attempt failed';
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.ok(w.calls.includes('verify 1'));
  assert.equal(w.plan.item('r1#1').state, 'merged');
});

test('open comments the plan cannot fix and nothing new: said with what is left, after one verification', async () => {
  const w = world({ gate: { 1: { source: 'review', message: 'No new commits since the review.', held: false } } });
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.equal(w.plan.item('r1#1').state, 'needs-you');
  assert.match(w.plan.item('r1#1').why, /No new commits since the review\. .*Answer or close them/);
  assert.ok(!w.calls.includes('merge 1'));
});

test('a fix is told the merge order, and one that gave up for lack of it is tried once more with it', async () => {
  const w = world({ found: { 2: [1] }, order: { 2: [1] } });
  w.addPr(1);
  w.addPr(2);
  let tries = 0;
  // Its first attempt changed nothing: "nobody has said in which order they merge".
  w.plan.fixer.autoSkip = () => (tries ? 'the last attempt changed nothing: Falta decidir en qué orden se mergean' : null);
  const fixAll = w.plan.fixer.fixAll;
  const notes = [];
  w.plan.fixer.fixAll = async (ids, options) => {
    tries += 1;
    notes.push(options.note);
    // The first attempt leaves it open, as automatic fixing did; the one told the order fixes it.
    if (tries === 1) return { committed: 0, tried: ids.length, errors: [], stopped: null, done: ids };
    return fixAll(ids, options);
  };
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  await w.settle();
  assert.equal(tries, 2, 'tried once more, not forever');
  assert.match(notes[0], /in this order: #1 → #2/);
  assert.match(notes[0], /#2, merges after #1/);
  assert.equal(w.plan.item('r1#2').state, 'merged');
});

test('at its turn, a pull request\'s migrations are renumbered to follow the target, and the comments about their order are settled', async () => {
  const w = world({ found: { 1: [1] }, follow: { 1: [{ from: 'db/V1010__lines.sql', to: 'db/V0987__lines.sql' }] } });
  w.addPr(1);
  // The review's comment: "V1010 jumps over V0987–V1004 of other branches". Automatic fixing gives up on it: nobody said the order.
  w.plan.fixer.autoSkip = () => 'the last attempt changed nothing: Falta decidir en qué orden se mergean';
  w.plan.fixer.fixAll = async (ids) => ({ committed: 0, tried: ids.length, errors: [], stopped: null, done: ids });
  const review = w.plan.engine.review;
  w.plan.engine.review = async (...args) => {
    const out = await review(...args);
    for (const one of w.findings) one.title = 'V1010 deja atrás a V0987–V1004 de otras ramas y puede impedir el arranque';
    return out;
  };
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.ok(w.calls.includes('follow 1'));
  assert.ok(w.calls.includes('push merge 1'), 'the renumbering is pushed');
  assert.equal(w.findings[0].resolution, 'RESOLVED');
  assert.match(w.findings[0].resolutionNote, /V1010__lines\.sql → V0987__lines\.sql/);
  assert.equal(w.plan.item('r1#1').state, 'merged');
});

test('a merge that turns the target red: the plan opens a fix, puts it first, and goes on once green', async () => {
  const w = world();
  w.addPr(1);
  w.addPr(2);
  w.addPr(3);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(3);
  assert.equal(w.plan.item('r1#1').state, 'merged');
  // Its merge turned develop red; #2 is waiting behind it.
  w.pr(1).afterMerge = { state: 'RED', targetBranch: 'develop', mergeCommit: 'm1' };
  let green = false;
  w.plan.engine.readAfterMerge = async () => ({ state: green ? 'GREEN' : 'RED', targetBranch: 'develop' });
  w.plan.service.afterMerge = {
    prepare: async () => { w.calls.push('prepare fix'); return { state: 'PREPARED' }; },
    publish: async () => { w.calls.push('open fix'); return { ok: true, prId: 3 }; },
  };
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 2 }] });
  await w.settle(1);
  assert.ok(w.plan.plan.holds.r1, 'held');
  assert.ok(w.calls.includes('open fix'));
  assert.equal(w.plan.item('r1#3').fixesHold, true);
  await w.settle(6);
  assert.equal(w.plan.item('r1#3').state, 'merged', 'the fix goes through the hold');
  assert.notEqual(w.plan.item('r1#2').state, 'merged', 'the rest waits while it is red');
  green = true;
  await w.settle(6);
  assert.equal(w.plan.plan.holds.r1, undefined, 'released once green');
  assert.equal(w.plan.item('r1#2').state, 'merged');
});

test('the migrations view: each pull request\'s numbers now and at its turn, in merge order, past numbers outside the plan', async () => {
  const w = world({ order: { 2: [1] } });
  w.addPr(1);
  w.addPr(2);
  w.addPr(9);
  w.store.migrationClashes = () => [];
  w.plan.service.migrations = {
    inventory: () => ({ folders: ['db'], checkedAt: 'now', prs: [
      { prId: 1, files: [{ path: 'db/V1010__lines.sql' }] },
      { prId: 2, files: [{ path: 'db/V0987__vat.sql' }, { path: 'db/V0988__vat_idx.sql' }] },
      { prId: 9, files: [{ path: 'db/V0988__other.sql' }] },
    ] }),
    onTarget: async () => ['db/V0985__a.sql', 'db/V0986__b.sql'],
  };
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  w.plan.pause();
  const { repos } = await w.plan.migrations();
  const [repo] = repos;
  assert.equal(repo.highest, 986);
  assert.equal(repo.latest, 'V0986__b.sql');
  // #1 goes first: V1010 comes down to V0987 — not V0988, which #9 (outside the plan) uses, nor #2's V0987? #2 is still open at #1's turn.
  assert.deepEqual(repo.turns.map((turn) => [turn.prId, turn.files.map((f) => [f.now, f.atTurn])]), [
    [1, [[1010, 989]]],
    [2, [[987, 990], [988, 991]]],
  ]);
  assert.deepEqual(repo.outside.map((one) => one.prId), [9]);
});

test('a repository in the plan without a migrations folder gets the ones its target has', async () => {
  const w = world();
  w.addPr(1);
  const repo = w.repos.get('r1');
  repo.localPath = '/src/shop';
  let saved = null;
  w.store.run = (sql, value, id) => { if (/migrations_path/.test(sql) && id === 'r1') { saved = value; repo.migrationsPath = value; } };
  w.plan.service.git = {
    run: async (dir, args) => (args[0] === 'remote' ? { ok: true, stdout: 'origin\n' } : {
      ok: true,
      stdout: ['app/src/main/resources/db/migration/V0001__init.sql', 'app/src/main/resources/db/migration/V0002__more.sql',
        'app/src/test/resources/db/migration/V0001__fixture.sql', 'app/src/test/resources/db/migration/V0002__fixture.sql',
        'app/src/main/resources/db/testMigrations/V0001__t.sql', 'app/src/main/resources/db/testMigrations/V0002__t.sql', 'README.md'].join('\n'),
    }),
  };
  let checked = 0;
  w.plan.service.migrations = { check: async () => { checked += 1; }, inventory: () => null };
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  assert.equal(saved, 'app/src/main/resources/db/migration');
  assert.equal(checked, 1);
  // Named once, it is left alone after.
  await w.plan.findMigrationFolders('r1');
  assert.equal(checked, 1);
});

test('the migrations view: a branch built on another carries its migrations, counted once, with the first', async () => {
  const w = world({ order: { 2: [{ prId: 1, why: 'built' }] } });
  w.addPr(1);
  w.addPr(2);
  w.store.migrationClashes = () => [];
  w.plan.service.migrations = {
    inventory: () => ({ folders: ['db'], prs: [
      { prId: 1, files: [{ path: 'db/V0996__sku.sql' }] },
      { prId: 2, files: [{ path: 'db/V0996__sku.sql' }, { path: 'db/V0999__label.sql' }] },
    ] }),
    onTarget: async () => ['db/V1018__bank.sql'],
  };
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 2 }, { repoId: 'r1', prId: 1 }] });
  w.plan.pause();
  const [repo] = (await w.plan.migrations()).repos;
  assert.deepEqual(repo.turns.map((turn) => [turn.prId, turn.files.map((f) => [f.now, f.atTurn]), turn.inherited.map((f) => [f.now, f.from])]), [
    [1, [[996, 1019]], []],
    [2, [[999, 1020]], [[996, 1]]],
  ]);
});

test('a pull request stopped on the order of migrations is taken up again on its own, once', async () => {
  const w = world();
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  w.plan.pause();
  Object.assign(w.plan.item('r1#1'), { state: 'needs-you', step: 'gate', why: '1 published comment(s) not resolved: "V1010 y V1014 saltan números que usan otras ramas"' });
  w.plan.resume();
  await w.settle(1);
  assert.ok(w.plan.item('r1#1').migrationRetried);
  assert.ok(w.plan.item('r1#1').log.some((one) => /taken up again/.test(one.text)));
  // Stopped the same way again: it is a person's now.
  Object.assign(w.plan.item('r1#1'), { state: 'needs-you', why: 'V1010 still jumps' });
  await w.plan.tendMigrations();
  assert.equal(w.plan.item('r1#1').state, 'needs-you');
});

test('the pull request that fixes the target goes first, past one on the repository\'s lane', async () => {
  const w = world();
  w.addPr(1);
  w.addPr(2);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  w.plan.pause();
  w.plan.lanes.set('r1', 'r1#1');
  w.plan.item('r1#2').fixesHold = true;
  assert.equal(w.plan.acquireLane(w.plan.item('r1#2')), true);
  assert.equal(w.plan.acquireLane(w.plan.item('r1#1')), false);
});

test('each repository advances so many of its pull requests at a time, within the plan\'s limit', async () => {
  const w = world();
  for (const id of [1, 2, 3, 4]) w.addPr(id);
  await w.plan.add({ prs: [1, 2, 3, 4].map((prId) => ({ repoId: 'r1', prId })) });
  w.plan.configure({ concurrency: 10, perRepo: 2 });
  // Steps that never end, so what started is what is counted.
  w.plan.run = () => new Promise(() => {});
  await w.plan.tick();
  assert.equal(w.plan.running.size, 2);
  w.plan.running.clear();
  w.plan.configure({ repoParallel: { r1: 3 } });
  for (const item of w.plan.plan.items) item.state = 'queued';
  await w.plan.tick();
  assert.equal(w.plan.running.size, 3, 'a repository\'s own number wins over the plan\'s');
});

test('stuck: a Claude session in its workshop takes it to the end, then is closed and the plan goes on', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-resolve-'));
  fs.mkdirSync(path.join(dir, '.git'));
  const w = world({ gate: { 1: { source: 'hold', message: 'Blocked by branch protection.', held: true } } });
  const events = [];
  w.plan.emit = (event) => events.push(event);
  w.plan.fixer.dirFor = () => dir;
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(3);
  const item = w.plan.item('r1#1');
  assert.equal(item.state, 'waiting', 'not left for a person');
  assert.match(item.why, /A Claude session is resolving it: Blocked by branch protection/);
  assert.deepEqual(events.filter((e) => e.type === 'plan-resolve').map((e) => e.key).slice(0, 1), ['r1#1']);
  assert.ok(!w.notes.some((note) => /needs you/.test(note)), 'nobody is told yet');

  // The first window gets the brief, the next nothing.
  const claim = w.plan.claimResolve({ key: 'r1#1' });
  assert.equal(claim.take, true);
  assert.equal(claim.cwd, dir);
  assert.match(claim.brief, /Blocked by branch protection/);
  assert.match(claim.brief, /plan-resolved\.json/);
  assert.match(claim.brief, /other_repos/);
  assert.equal(w.plan.claimResolve({ key: 'r1#1' }).take, false);
  w.plan.claimResolve({ key: 'r1#1', sessionId: 's9' });

  // While it works, the plan leaves the pull request alone.
  await w.settle(2);
  assert.equal(w.plan.item('r1#1').state, 'waiting');

  // It says it is done: the session is closed and the plan goes on from verifying.
  fs.writeFileSync(path.join(dir, '.git', 'plan-resolved.json'), JSON.stringify({ done: true, summary: 'Asked for the review the branch protection wanted.' }));
  w.plan.tendResolvers();
  assert.ok(events.some((e) => e.type === 'plan-resolve-close' && e.sessionId === 's9'));
  assert.equal(w.plan.item('r1#1').state, 'queued');
  assert.equal(w.plan.item('r1#1').step, 'verify');
  assert.ok(!fs.existsSync(path.join(dir, '.git', 'plan-resolved.json')));

  // The gate still holds: handed over again, three times, then never left standing: tried again later, with what the sessions found.
  for (let round = 0; round < 3; round += 1) {
    await w.settle(3);
    if (!w.plan.item('r1#1').resolver) break;
    fs.writeFileSync(path.join(dir, '.git', 'plan-resolved.json'), JSON.stringify({ done: true, summary: `tried ${round}` }));
    w.plan.tendResolvers();
  }
  await w.settle(3);
  const item2 = w.plan.item('r1#1');
  assert.equal(item2.resolveTries, 3);
  assert.equal(item2.state, 'waiting', 'not left for a person');
  assert.ok(!item2.resolver);
  assert.match(item2.why, /3 session\(s\) did not settle it: .*Looked at again on its own at/);
  assert.ok(item2.retryAt > 0);
  assert.ok(w.notes.some((note) => /PR #1 is waiting/.test(note)));
  assert.ok(!w.notes.some((note) => /needs you/.test(note)));
});

test('stuck: a session that says it needs a person, or never finishes, hands it to the person', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-resolve-'));
  fs.mkdirSync(path.join(dir, '.git'));
  const w = world({ gate: { 1: { source: 'hold', message: 'Blocked.', held: true }, 2: { source: 'hold', message: 'Blocked too.', held: true } } });
  w.plan.emit = () => {};
  w.plan.fixer.dirFor = (_repo, prId) => (prId === 1 ? dir : path.join(dir, 'none'));
  w.addPr(1);
  w.addPr(2);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  await w.settle(3);
  fs.writeFileSync(path.join(dir, '.git', 'plan-resolved.json'), JSON.stringify({ done: false, needsYou: 'Grant the deploy key.' }));
  w.plan.tendResolvers();
  assert.equal(w.plan.item('r1#1').state, 'waiting', 'said, and tried again later, never left standing');
  assert.match(w.plan.item('r1#1').why, /The session that tried it says: Grant the deploy key/);
  assert.ok(w.notes.some((note) => /PR #1 is waiting/.test(note)));
  // #2's session never writes anything: an hour after it opened, it is tried again later.
  assert.equal(w.plan.item('r1#2').state, 'waiting');
  assert.equal(w.plan.claimResolve({ key: 'r1#2' }).take, true);
  w.plan.claimResolve({ key: 'r1#2', sessionId: 's2' });
  await w.settle(8);
  assert.ok(!w.plan.item('r1#2').resolver);
  assert.match(w.plan.item('r1#2').why, /did not finish/);
  // A window that opens its session only after the plan gave it up is told to close it again.
  assert.deepEqual(w.plan.claimResolve({ key: 'r1#2', sessionId: 's5' }), { ok: true, take: false, close: true });
});

test('stuck: the hour of a resolving session runs from when a window opened it, and none opening it is said so', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-resolve-'));
  fs.mkdirSync(path.join(dir, '.git'));
  const w = world({ gate: { 1: { source: 'hold', message: 'Blocked.', held: true } } });
  w.plan.emit = () => {};
  w.plan.fixer.dirFor = () => dir;
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(3);
  assert.equal(w.plan.item('r1#1').state, 'waiting');
  await w.settle(8);
  assert.ok(!w.plan.item('r1#1').resolver);
  assert.match(w.plan.item('r1#1').why, /No Smart Terminal window opened a session for it/);
});

test('stuck: comments the session finds already settled are closed on its word, not handed to a person', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-resolve-'));
  fs.mkdirSync(path.join(dir, '.git'));
  const gate = { 1: { source: 'review', message: 'No new commits since the review.', held: false } };
  const w = world({ gate });
  w.plan.emit = () => {};
  w.plan.fixer.dirFor = () => dir;
  w.plan.fixer.autoSkip = () => 'tried twice';
  w.addPr(1);
  w.findings.push({ id: 'f77', prId: 1, publishedId: 'c77', title: 'SUM(d.amount) counts the whole sale' }, { id: 'f78', prId: 2, publishedId: 'c78', title: 'another PR' });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(4);
  assert.equal(w.plan.item('r1#1').state, 'waiting');
  const brief = w.plan.claimResolve({ key: 'r1#1' }).brief;
  assert.match(brief, /\[f77\]/, 'the brief names each comment by id');
  assert.match(brief, /"settled"/);
  fs.writeFileSync(path.join(dir, '.git', 'plan-resolved.json'), JSON.stringify({ done: true, summary: 'Already fixed by 27dae02.', settled: [{ id: 'f77', fixed: true, commit: '27dae0233', why: 'Each use takes its amount from AppliedPromotion.of.' }, { id: 'f78', fixed: true }] }));
  w.plan.tendResolvers();
  assert.equal(w.findings[0].resolution, 'RESOLVED');
  assert.match(w.findings[0].resolutionNote, /AppliedPromotion\.of/);
  assert.equal(w.findings[1].resolution, undefined, 'another pull request is not touched');
  assert.equal(w.plan.item('r1#1').state, 'queued');
  assert.match(w.plan.item('r1#1').log.at(-1).text, /1 comment\(s\) closed on its word/);
  delete gate[1];
  await w.settle(6);
  assert.equal(w.plan.item('r1#1').state, 'merged');
});

test('merged: fixes left in its workshop that the target already has are dropped once, and said in its log', async () => {
  const w = world();
  const asked = [];
  w.plan.fixer.dropSettledLeftovers = async (repoId, prId) => { asked.push(prId); return { dropped: [{ id: 'x1' }], kept: 0 }; };
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(8);
  assert.equal(w.plan.item('r1#1').state, 'merged');
  await w.settle(3);
  assert.deepEqual(asked, [1], 'asked once');
  assert.ok(w.plan.item('r1#1').log.some((one) => /1 fix\(es\) left in its workshop were already on .*dropped, and the workshop with them/.test(one.text)));
});

// --- never left standing -------------------------------------------------------------------

function resolveDir() {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-resolve-'));
  fs.mkdirSync(path.join(dir, '.git'));
  return { dir, write: (said) => fs.writeFileSync(path.join(dir, '.git', 'plan-resolved.json'), JSON.stringify(said)) };
}

test('never stops: a pull request taken out while a session resolves it has that session closed', async () => {
  const { dir } = resolveDir();
  const w = world({ gate: { 1: { source: 'hold', message: 'Blocked.', held: true } } });
  const events = [];
  w.plan.emit = (event) => events.push(event);
  w.plan.fixer.dirFor = () => dir;
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(3);
  w.plan.claimResolve({ key: 'r1#1' });
  w.plan.claimResolve({ key: 'r1#1', sessionId: 's7' });
  w.plan.remove({ key: 'r1#1' });
  assert.ok(events.some((e) => e.type === 'plan-resolve-close' && e.sessionId === 's7'));
});

test('never stops: a window that took a session and never opened it gives it back after two minutes', async () => {
  const { dir } = resolveDir();
  const w = world({ gate: { 1: { source: 'hold', message: 'Blocked.', held: true } } });
  const events = [];
  w.plan.emit = (event) => events.push(event);
  w.plan.fixer.dirFor = () => dir;
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(3);
  assert.equal(w.plan.claimResolve({ key: 'r1#1' }).take, true);
  const asked = events.filter((e) => e.type === 'plan-resolve').length;
  await w.settle(1, 3 * 60 * 1000);
  await w.settle(1, 3 * 60 * 1000);
  assert.ok(events.filter((e) => e.type === 'plan-resolve').length > asked, 'offered again');
  assert.equal(w.plan.claimResolve({ key: 'r1#1' }).take, true, 'and taken again');
  // A restart forgets the session it had: offered again too.
  w.plan.claimResolve({ key: 'r1#1', sessionId: 's1' });
  w.plan.start();
  w.plan.stop();
  assert.equal(w.plan.item('r1#1').resolver.sessionId, null);
});

test('never stops: what only a person can do is waited for, re-asked on its own, without a session, the lane left to the others', async () => {
  const w = world({ approvals: { 1: [{ who: 'Luz', state: 'CHANGES_REQUESTED', byUs: false }] } });
  w.plan.fixer.dirFor = () => '/nowhere';
  const events = [];
  w.plan.emit = (event) => events.push(event);
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(3);
  const item = w.plan.item('r1#1');
  assert.equal(item.state, 'waiting');
  assert.ok(!item.resolver, 'no session for a person\'s word');
  assert.match(item.why, /Waiting for a person: Luz asked for changes/);
  assert.ok(!events.some((e) => e.type === 'plan-resolve'));
  assert.equal(w.notes.filter((note) => /PR #1 is waiting/.test(note)).length, 1, 'said once');
});

test('never stops: "after kubrik-erp-be#159" in a title waits for that pull request of the other repository, bringing it in', async () => {
  const w = world();
  w.repos.set('r2', { id: 'r2', name: 'kubrik-erp-be', fixMode: 'MANUAL' });
  w.prs.set('r2#159', { id: 159, repoId: 'r2', state: 'OPEN', headSha: 'x', title: 'back end', sourceBranch: 'be', targetBranch: 'develop' });
  w.addPr(1, { title: '[Mergear después de kubrik-erp-be#159] POS-747' });
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(6);
  assert.equal(w.plan.item('r1#1').state, 'waiting');
  assert.match(w.plan.item('r1#1').why, /after kubrik-erp-be#159/);
  assert.ok(w.plan.item('r2#159'), 'brought into the plan');
  assert.ok(!w.calls.includes('merge 1'));
  w.prs.get('r2#159').state = 'MERGED';
  await w.settle(6);
  assert.ok(w.calls.includes('merge 1'), 'merged once the other is');
});

test('never stops: a session that opens the other half in another repository makes this one wait for it, and its decision is kept', async () => {
  const { dir, write } = resolveDir();
  const w = world({ gate: { 1: { source: 'hold', message: 'Blocked.', held: true } } });
  w.repos.set('r2', { id: 'r2', name: 'kubrik-erp-be', fixMode: 'MANUAL', localPath: '/be' });
  w.plan.emit = () => {};
  w.plan.fixer.dirFor = () => dir;
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(3);
  const brief = w.plan.claimResolve({ key: 'r1#1' }).brief;
  assert.match(brief, /kubrik-erp-be: \/be/);
  assert.match(brief, /"companions"/);
  assert.match(brief, /do not ask: take the one you would recommend/);
  w.prs.set('r2#175', { id: 175, repoId: 'r2', state: 'OPEN', headSha: 'y', title: 'exchangeId on the sale', sourceBranch: 'c', targetBranch: 'develop' });
  write({ done: true, summary: 'Front end reads exchangeId.', decision: 'GET /sales/{id} returns exchangeId (option A).', companions: [{ repo: 'kubrik-erp-be', prId: 175 }] });
  w.plan.tendResolvers();
  await new Promise((resolve) => setImmediate(resolve));
  const item = w.plan.item('r1#1');
  assert.deepEqual(item.companions, [{ repoId: 'r2', prId: 175 }]);
  assert.ok(item.log.some((one) => /Decided by the session: GET \/sales\/\{id\} returns exchangeId/.test(one.text)));
  assert.ok(w.plan.item('r2#175'), 'the other half joined the plan');
  delete w.plan.fixer.dirFor;
});

test('never stops: a push the forge refused is pushed again, and the commits of somebody else that came with it are reviewed', async () => {
  const w = world({ found: { 1: [1] } });
  let refusals = 1;
  const fixer = w.plan.fixer;
  const giveBack = fixer.giveBack;
  fixer.giveBack = async (repoId, prId) => {
    await giveBack(repoId, prId);
    return { ok: true, count: 1, branch: 'b1', remote: 'origin', pushed: refusals-- > 0 ? { ok: false, output: 'remote hung up' } : { ok: true } };
  };
  fixer.git = { pushBranch: async () => ({ ok: true }) };
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle(10);
  assert.ok(w.plan.item('r1#1').log.some((one) => /Pushed the fixes to the branch \(on another try\)/.test(one.text)), 'pushed on another try');
  assert.equal(w.plan.item('r1#1').state, 'merged');
});

test('never stops: Retry starts over what would only stop it again at once', async () => {
  const w = world();
  w.addPr(1);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  const item = w.plan.item('r1#1');
  Object.assign(item, { state: 'waiting', updates: 7, renumbered: true, approvedTried: true, resolveTries: 3, retryAt: 1 });
  w.plan.retry({ key: 'r1#1' });
  assert.equal(item.updates, 0);
  assert.equal(item.renumbered, false);
  assert.equal(item.approvedTried, false);
  assert.equal(item.resolveTries, 0);
});

test('never stops: a dependency taken out of the plan is not brought back; the one built on it waits for a person', async () => {
  const w = world({ order: { 2: [{ prId: 1, why: 'built' }] } });
  w.addPr(1);
  w.addPr(2);
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }, { repoId: 'r1', prId: 2 }] });
  w.plan.remove({ key: 'r1#1' });
  await w.settle(6);
  assert.ok(!w.plan.item('r1#1'), 'not brought back');
  assert.match(w.plan.item('r1#2').why, /built on PR #1, which you took out/);
});

test('held by another machine, the plan does not move here; what that machine cost counts, and its plan can be put in place of this one', async () => {
  const w = world({ found: { 1: [5] } });
  w.addPr(1);
  const touched = [];
  // What review-plan-sync.js is to the engine: told of every save, asked whether the plan may move.
  const sync = { held: true, frozen: () => sync.held, touch: () => touched.push('plan'), touchRuns: (key) => touched.push(key), status: () => ({ on: true, mine: !sync.held }) };
  w.plan.sync = sync;
  await w.plan.add({ prs: [{ repoId: 'r1', prId: 1 }] });
  await w.settle();
  assert.deepEqual(w.calls, [], 'not a review, not a call to the forge');
  assert.equal(w.plan.item('r1#1').state, 'queued');
  assert.ok(touched.includes('plan'), 'every save is offered to the sync, which decides whether it goes anywhere');
  assert.deepEqual(w.plan.summary().sync, { on: true, mine: false }, 'and the panel is told who has it');

  // Taken here: the plan as the other machine left it, with what it spent there.
  const before = touched.length;
  w.plan.replace({ status: 'running', items: [{ ...w.plan.item('r1#1'), carriedUsd: 4 }], settings: { maxReviews: 1 } });
  assert.equal(touched.length, before, 'what came from the server is not sent back to it');
  assert.equal(w.plan.summary().spentUsd, 4);
  sync.held = false;
  await w.settle();
  assert.equal(w.plan.item('r1#1').state, 'merged');
  // One review at $0.50 and five fixes at $0.25 here, on top of the four dollars from there.
  assert.equal(w.plan.summary().spentUsd, 5.75);
});
