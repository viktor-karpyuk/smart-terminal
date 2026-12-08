'use strict';

/**
 * When the question "does it merge" is asked again.
 *
 * The answer used to be written down once, by a review, and shown for ever:
 * a pull request reviewed on Monday still said Monday's answer after
 * Thursday's commits, and one nobody had reviewed said nothing. The rule now
 * is the one a person applies — ask if you never have, ask if things changed,
 * and ask anyway after a while, because the target branch moves on its own.
 */

const test = require('node:test');
const assert = require('node:assert');
const { conflictsWantChecking } = require('../electron/review-engine');

const at = Date.parse('2026-09-21T12:00:00.000Z');
const MIN = 60 * 1000;

test('never asked: ask', () => {
  assert.strictEqual(conflictsWantChecking({ conflictsAt: null }, at), true);
  assert.strictEqual(conflictsWantChecking({ conflictsAt: 'yesterday-ish' }, at), true);
  assert.strictEqual(conflictsWantChecking(null, at), false, 'no PR is nothing to ask about');
});

test('asked before the newest commits: ask again', () => {
  const pr = { conflictsAt: new Date(at - 2 * MIN).toISOString(), updatedOn: new Date(at - MIN).toISOString() };
  assert.strictEqual(conflictsWantChecking(pr, at), true);
});

test('asked a moment ago and nothing changed: the answer stands', () => {
  const pr = { conflictsAt: new Date(at - 2 * MIN).toISOString(), updatedOn: new Date(at - 60 * MIN).toISOString() };
  assert.strictEqual(conflictsWantChecking(pr, at), false);
});

test('asked long enough ago that the target may have moved: ask again', () => {
  const pr = { conflictsAt: new Date(at - 11 * MIN).toISOString(), updatedOn: new Date(at - 60 * MIN).toISOString() };
  assert.strictEqual(conflictsWantChecking(pr, at), true);
});

/*
 * The freshness rule is only worth having if the thing it guards asks it.
 *
 * `checkRepoConflicts` swept every open pull request every time the list was
 * refreshed and never consulted this at all — and the expensive half of that
 * sweep is a real `git fetch` of every branch they name, against the remote.
 * It went unnoticed while the list was refreshed every ten minutes. The moment
 * the list started being refreshed every two, it became a fetch of fourteen
 * clones every two minutes for answers that had not changed.
 */
test('the repository-wide sweep asks the freshness rule, not just the single check', () => {
  const engine = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'electron', 'review-engine.js'),
    'utf8',
  );
  const at = engine.indexOf('checkRepoConflicts(repoId) {');
  assert.ok(at > 0, 'the sweep is still there');
  const sweep = engine.slice(at, at + 1800);
  assert.match(sweep, /conflictsWantChecking\(pr\)/, 'it filters by what actually wants checking');
  assert.match(sweep, /if \(!wanting\.length\) return;/, 'and does not fetch at all when nothing does');
  assert.ok(!/for \(const pr of ours\)/.test(sweep), 'nothing walks the whole list any more');
});

/*
 * A source branch deleted on the remote while its pull request stays open:
 * the sweep's one fetch fails, and it then fetched that pull request alone —
 * every list refresh, for an answer that could not come. It is left alone for
 * the freshness period now, unless the pull request changes; "check again"
 * (checkConflicts itself) always asks.
 */
test('a pull request whose branch cannot be fetched is not fetched again on every sweep', async () => {
  const { ReviewEngine } = require('../electron/review-engine');
  const prs = [
    { id: 1, state: 'OPEN', sourceBranch: 'gone', targetBranch: 'main', conflictsAt: null, updatedOn: '2026-09-21T10:00:00.000Z' },
    { id: 2, state: 'OPEN', sourceBranch: 'here', targetBranch: 'main', conflictsAt: null, updatedOn: '2026-09-21T10:00:00.000Z' },
  ];
  const fetched = [];
  const stamped = [];
  const engine = Object.create(ReviewEngine.prototype);
  Object.assign(engine, {
    conflictSweeps: new Map(),
    conflictMisses: new Map(),
    requireRepo: () => ({ id: 'r', localPath: '/clone' }),
    prOrThrow: (_repo, id) => prs.find((pr) => pr.id === Number(id)),
    inClone: (_dir, fn) => fn(),
    changed: () => {},
    store: {
      prs: () => prs,
      setConflicts: (_repo, id, paths) => {
        stamped.push(id);
        prs.find((pr) => pr.id === id).conflictsAt = new Date().toISOString();
        prs.find((pr) => pr.id === id).conflicts = paths;
      },
    },
    git: {
      fetch: async (_dir, ...branches) => {
        fetched.push(branches.join(' '));
        return { ok: !branches.includes('gone') };
      },
      conflicts: async () => [],
    },
  });
  await engine.checkRepoConflicts('r');
  assert.deepStrictEqual(fetched, ['main gone here', 'main gone', 'main here'], 'first sweep: all at once, then one by one');
  assert.deepStrictEqual(stamped, [2]);
  fetched.length = 0;
  await engine.checkRepoConflicts('r');
  assert.deepStrictEqual(fetched, [], 'the next sweep leaves the unfetchable one alone');
  prs[0].updatedOn = '2026-09-21T11:00:00.000Z';
  await engine.checkRepoConflicts('r');
  assert.deepStrictEqual(fetched, ['main gone', 'main gone'], 'until the pull request changes');
  fetched.length = 0;
  assert.strictEqual(await engine.checkConflicts('r', 1, { fetch: true }), null);
  assert.deepStrictEqual(fetched, ['main gone'], '"check again" always asks');
});

/*
 * A sweep reads the branches, another pull request merges into the target,
 * staleConflictsInto clears every answer about it — and then the sweep wrote
 * the answer it had worked out from the old target, stamped now, fresh for
 * ten minutes. Answers carry the two commits they are about and when those
 * were read; one read before the target moved is kept as a guess, unstamped.
 */
let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
const skip = sqlite ? false : 'node:sqlite needs Node 22 or newer';

function storeWithPr() {
  const { ReviewStore } = require('../electron/review-store');
  const store = new ReviewStore(new sqlite.DatabaseSync(':memory:'), { encrypt: (t) => t, decrypt: (t) => t });
  const repo = store.saveRepo({ name: 'Demo', provider: 'GITHUB', owner: 'me', slug: 'demo', localPath: '/clone', token: 't' });
  for (const id of [1, 2]) store.upsertPr(repo.id, { id, title: `PR ${id}`, author: 'Ana', sourceBranch: `b${id}`, targetBranch: 'main', headSha: `${id}`.repeat(40), state: 'OPEN', createdOn: '2026-09-01 10:00', updatedOn: '2026-09-02 10:00' });
  return { store, repo };
}

test('an answer worked out from refs read before the target moved is not stamped', { skip }, () => {
  const { store, repo } = storeWithPr();
  const askedAt = Date.now() - 1000;
  store.staleConflictsInto(repo.id, 'main', 2);
  const shas = { target: 'a'.repeat(40), source: '1'.repeat(40) };
  assert.strictEqual(store.setConflicts(repo.id, 1, [], { shas, askedAt }), false);
  let pr = store.pr(repo.id, 1);
  assert.deepStrictEqual(pr.conflicts, [], 'the answer is kept, as a guess');
  assert.strictEqual(pr.conflictsAt, null, 'but not stamped: it reads "merges?" and is asked again');
  assert.deepStrictEqual(pr.conflictsShas, shas, 'with the commits it is about');
  assert.strictEqual(conflictsWantChecking(pr), true);
  // Asked again after the move: that one stands.
  assert.strictEqual(store.setConflicts(repo.id, 1, ['x.txt'], { shas, askedAt: Date.now() + 1 }), true);
  pr = store.pr(repo.id, 1);
  assert.ok(pr.conflictsAt);
  assert.strictEqual(conflictsWantChecking(pr), false);
});

test('a head past the commit the answer is about asks again, even when updatedOn did not move', () => {
  const pr = { conflictsAt: new Date(at - 2 * MIN).toISOString(), updatedOn: new Date(at - 60 * MIN).toISOString(), headSha: 'b'.repeat(40), conflictsShas: { target: 'a'.repeat(40), source: 'c'.repeat(40) } };
  assert.strictEqual(conflictsWantChecking(pr, at), true, 'force-pushed: another head');
  assert.strictEqual(conflictsWantChecking({ ...pr, headSha: 'c'.repeat(12) }, at), false, 'a short hash of the same head is the same head');
});

test('a sweep caught by a merge into the target does not stamp, and is followed by one that does', { skip }, async () => {
  const { ReviewEngine } = require('../electron/review-engine');
  const { store, repo } = storeWithPr();
  const engine = Object.create(ReviewEngine.prototype);
  let merges = 0;
  const asked = [];
  Object.assign(engine, {
    store,
    conflictSweeps: new Map(),
    conflictMisses: new Map(),
    requireRepo: () => repo,
    inClone: (_dir, fn) => fn(),
    changed: () => {},
    git: {
      // A fetch takes a moment: the follow-up's refs are read after the merge, not in the same millisecond.
      fetch: async () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 5)),
      revParse: async (_dir, ref) => (ref === 'origin/main' ? `${merges}`.repeat(40) : 'f'.repeat(40)),
      conflicts: async (_dir, target) => {
        asked.push(target.slice(0, 1));
        // PR 2 merges into main while the first sweep is between its fetch and its answers.
        if (!merges) {
          merges = 1;
          store.staleConflictsInto(repo.id, 'main', 2);
          store.upsertPr(repo.id, { ...store.pr(repo.id, 2), state: 'MERGED' });
          engine.checkRepoConflicts(repo.id);
        }
        return [];
      },
    },
  });
  await engine.checkRepoConflicts(repo.id);
  assert.strictEqual(store.pr(repo.id, 1).conflictsAt, null, 'the answer from before the merge is not stamped');
  for (let i = 0; i < 20 && engine.conflictSweeps.size; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(store.pr(repo.id, 1).conflictsAt, 'the follow-up sweep asked again and stamped');
  assert.deepStrictEqual(store.pr(repo.id, 1).conflictsShas.target, '1'.repeat(40), 'about the target after the merge');
  assert.strictEqual(asked[0], '0', 'the first answer was about main before the merge');
});

/*
 * Bitbucket has no "does it merge" of its own, so a target moved by a direct
 * push (or a merge the list never showed) waited out the ten minutes. The list
 * gives the target's tip (destination.commit.hash, short); apart from the one
 * the answer was worked out on, the next list read asks again — once per tip,
 * since Bitbucket's tip can lag the one fetched.
 */
test('Bitbucket: a target that moved is asked about on the next list read, once per tip', { skip }, async () => {
  const { ReviewEngine } = require('../electron/review-engine');
  const { Forge } = require('../electron/review-forge');
  const { store, repo } = storeWithPr();
  const bitbucket = new Forge({ fetch: async () => { throw new Error('no network'); } }).of({ id: 'b', name: 'app', provider: 'BITBUCKET', owner: 'w', slug: 'app', token: 't' });
  let tip = 'a'.repeat(40);
  const raw = (id) => ({ id, title: `PR ${id}`, state: 'OPEN', author: { display_name: 'Ana' }, source: { branch: { name: `b${id}` }, commit: { hash: `${id}`.repeat(12) } }, destination: { branch: { name: 'main' }, commit: { hash: tip.slice(0, 12) } }, updated_on: '2026-09-02T10:00:00+00:00', created_on: '2026-09-01T10:00:00+00:00' });
  assert.strictEqual(bitbucket.toPr(raw(1)).targetSha, 'a'.repeat(12), 'the list says the target\'s tip');
  let swept = 0;
  const engine = Object.create(ReviewEngine.prototype);
  Object.assign(engine, {
    store,
    behindHints: new Map(),
    requireRepo: () => repo,
    leftBehind: () => false,
    changed: () => {},
    notify: () => {},
    keepForgeMerge: () => {},
    sweepBranches: () => { swept++; },
    sweepChecks: async () => {},
    forge: { of: () => ({ listOpen: async () => ({ prs: [raw(1), raw(2)].map((one) => bitbucket.toPr(one)), etag: null }) }) },
  });
  const answer = (target) => {
    for (const id of [1, 2]) store.setConflicts(repo.id, id, [], { shas: { target, source: `${id}`.repeat(40) }, askedAt: Date.now() + 1 });
  };
  answer('a'.repeat(40));
  await engine.refreshPrs(repo.id, { force: true });
  assert.ok(store.pr(repo.id, 1).conflictsAt, 'the same tip: the answer stands');
  assert.strictEqual(conflictsWantChecking(store.pr(repo.id, 1)), false);

  // Pushed straight to main: same heads, same updated_on; only the destination commit moved.
  tip = 'b'.repeat(40);
  await engine.refreshPrs(repo.id, { force: true });
  assert.strictEqual(store.pr(repo.id, 1).conflictsAt, null, 'asked again on this read');
  assert.strictEqual(store.pr(repo.id, 2).conflictsAt, null, 'every pull request into it');
  assert.strictEqual(conflictsWantChecking(store.pr(repo.id, 1)), true);
  assert.ok(swept >= 2, 'and the sweep that asks follows the read');

  // The sweep fetched a newer tip than Bitbucket shows yet: asked once for that tip, not on every read.
  answer('c'.repeat(40));
  await engine.refreshPrs(repo.id, { force: true });
  assert.ok(store.pr(repo.id, 1).conflictsAt, 'a lagging tip already acted on is not asked about again');
  tip = 'c'.repeat(40);
  await engine.refreshPrs(repo.id, { force: true });
  assert.ok(store.pr(repo.id, 1).conflictsAt, 'caught up with ours: nothing to ask');
});
