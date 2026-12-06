'use strict';

/*
 * The reviewer end to end on real git repositories in a temporary folder, with
 * a fake forge and a fake Claude runner (see review-engine-helpers.js):
 * stances, branches moved or rewritten under fixes, lost fixes, automatic
 * fixing, updating a branch. It needs `node:sqlite`, which arrived in Node 22;
 * on an older Node these tests say so and skip.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { skip, git, setup, finding, until, fixed, writes, reviewRun } = require('./review-engine-helpers');

test('approvals hold a row in "Can\'t merge" while the stances match the forge: read by the sweep, kept across a restart, dropped when the pull request changes', { skip }, async () => {
  const { service, repo, forgeState, db } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  client.mergeRules = async () => ({ requiredApprovals: 2, requiredChecks: [], checksRequired: false, canMerge: null, blockOnChangesRequested: null, enforced: true });
  let approvedBy = ['Bea'];
  let gets = 0;
  client.get = async (prId) => { gets += 1; const pr = forgeState.prs.find((one) => one.id === prId); return pr ? { ...pr, approvedBy: approvedBy.slice() } : null; };
  // Never read: nothing judged on approvals.
  let row = (await service.call('dashboard')).rows[0];
  assert.equal(row.blocked, null);
  assert.equal(row.approvals, null);
  // The sweep reads the target's rules, and the stances of the pull request into a branch that needs them.
  await service.engine.sweepChecks(repo.id);
  assert.equal(gets, 1);
  let board = await service.call('dashboard');
  row = board.rows[0];
  assert.equal(row.blocked.reason, 'approvals');
  assert.match(row.blocked.message, /main requires 2 approvals; it has 1 \(Bea\)/);
  assert.deepEqual([row.approvals.have, row.approvals.need], [1, 2]);
  assert.equal(board.stats.blocked, 1);
  const { status } = await service.call('mergeStatus', { repoId: repo.id, prId: 7 });
  assert.deepEqual(status.blocked, row.blocked, 'Teams and the MCP say what the row says');
  assert.deepEqual((await service.call('pr', { repoId: repo.id, prId: 7 })).blocked, row.blocked, 'and so does the PR screen');
  // Not asked again within ten minutes.
  await service.engine.sweepChecks(repo.id);
  assert.equal(gets, 1);
  // A restart: what the target requires and what the stances were read against are kept.
  const { ReviewStore } = require('../electron/review-store');
  assert.ok(new ReviewStore(db, { encrypt: (t) => t, decrypt: (t) => t }).pr(repo.id, 7).stancesBasis.updatedOn);
  service.engine.mergeRulesKept.clear();
  service.engine.stancesSeenAt.clear();
  assert.equal(service.engine.mergeRulesOf(repo.id, 'main').requiredApprovals, 2);
  assert.equal((await service.call('dashboard')).rows[0].blocked.reason, 'approvals');
  // Something happened on the forge (an approval, a push): the stored stances are not judged any more…
  approvedBy = ['Bea', 'Cy'];
  forgeState.prs[0] = { ...forgeState.prs[0], updatedOn: '2026-09-03 10:00' };
  await service.call('refreshPrs', { repoId: repo.id, force: true });
  await service.engine.checkSweeps.get(repo.id);
  assert.equal(gets, 1, 'asked within ten minutes: not read again yet');
  row = (await service.call('dashboard')).rows[0];
  assert.equal(row.blocked, null, 'stale stances are no verdict');
  assert.equal(row.approvals, null);
  service.engine.stancesAskedAt.clear();
  // …until the sweep reads them again: approved twice now, nothing holds it.
  await service.engine.sweepChecks(repo.id);
  assert.ok(gets >= 2);
  row = (await service.call('dashboard')).rows[0];
  assert.equal(row.blocked, null);
  assert.deepEqual([row.approvals.have, row.approvals.need], [2, 2]);
  // Cy takes the approval back, and the forge does not move updatedOn for it (Bitbucket): nothing held is still read again, after half an hour.
  approvedBy = ['Bea'];
  service.engine.stancesAskedAt.clear();
  const read = gets;
  await service.engine.sweepChecks(repo.id);
  assert.equal(gets, read, 'read a moment ago and nothing holds it: not asked');
  const kept = service.store.pr(repo.id, 7).stancesBasis;
  service.store.setStancesBasis(repo.id, 7, { ...kept, at: new Date(Date.now() - 31 * 60 * 1000).toISOString() });
  service.engine.stancesAskedAt.clear();
  await service.engine.sweepChecks(repo.id);
  assert.equal(gets, read + 1, 'half an hour old: read again though updatedOn did not move');
  row = (await service.call('dashboard')).rows[0];
  assert.equal(row.blocked.reason, 'approvals', 'the approval taken back is seen');
  assert.equal(row.blocked.es, '`main` pide 2 aprobaciones; tiene 1.', 'and said in Spanish for the bot');
});

test('the author took a commit off the branch under fixes still waiting: it does not come back with them', { skip }, async () => {
  const { service, repo, w } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const base = w.head;
  // The author pushed one more commit before the fix was written on top of it…
  fs.writeFileSync(path.join(w.seed, 'extra.txt'), 'later dropped\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-qm', 'extra');
  git(w.seed, 'push', '-q', 'origin', 'HEAD:feature');
  const { fix } = await fixed(service, repo);
  assert.equal(fix.state, 'COMMITTED');
  // …then took it back off (reset, force-push): the tip is now under the workshop's head.
  git(w.seed, 'reset', '-q', '--hard', base);
  git(w.seed, 'push', '-qf', 'origin', 'HEAD:feature');

  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(given.ok, true, given.error);
  assert.equal(given.count, 1);
  assert.equal(given.rewritten, 1, 'the commit taken off is counted');
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature~1'), base, 'the fix sits on the branch as the author left it');
  assert.throws(() => git(w.origin, 'cat-file', '-e', 'refs/heads/feature:extra.txt'), 'the dropped commit was not pushed back');
  assert.equal(git(w.origin, 'show', 'refs/heads/feature:app.js'), 'function add(a, b) {\n  return a + b;\n}');
});

test('nothing moves the workshop under a running fix or beside a hand-back; what was set aside survives a discard', { skip }, async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { service, repo } = setup([
    reviewRun,
    async (options) => {
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'half written\n');
      return { ok: false, cancelled: true, structured: null };
    },
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => { await gate; fs.writeFileSync(path.join(options.cwd, 'second.js'), 'x\n'); return { structured: { fixed: true, summary: 'second' } }; },
  ]);
  const { finding: f } = await fixed(service, repo);
  const first = (await service.call('fix', { findingId: f.id })).fix;
  assert.equal(first.state, 'COMMITTED');

  // A fix writing in the workshop: taking a commit out, setting aside or discarding there is refused, not raced.
  const task = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add second.js' })).finding;
  const running = service.call('fix', { findingId: task.id });
  for (let i = 0; i < 1500 && !(service.engine.activity.runs.get(`fix:${task.id}`)?.lines ?? []).some((line) => /^Depth/.test(line)); i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.match((await service.call('dropFix', { fixId: first.id })).error, /A fix is being written/);
  assert.match((await service.call('refixAfterCheck', { fixId: first.id })).error, /did not fail its check|A fix is being written/);
  assert.match((await service.call('setAsideWorkshop', { repoId: repo.id, prId: 7 })).error, /A fix is being written/);
  await assert.rejects(service.fixer.discard(repo.id, 7, { force: true }), /A fix is being written/);
  release();
  assert.equal((await running).ok, true);
  assert.equal(service.store.fix(first.id).droppedAt, null, 'the first fix is still there');

  // A hand-back in progress holds the workshop: a discard meanwhile is refused, a fix pressed meanwhile waits its turn.
  const giving = service.fixer.giveBack(repo.id, 7);
  await assert.rejects(service.fixer.discard(repo.id, 7, { force: true }), /busy handing fixes back/);
  await assert.rejects(service.fixer.dropFix(first.id), /busy handing fixes back/);
  const given = await giving;
  assert.equal(given.count, 2);

  // The cancelled attempt's edits were set aside in the stash; discarding the workshop writes them out first.
  const gone = await service.fixer.discard(repo.id, 7);
  assert.equal(gone.ok, true);
  assert.equal(gone.keptAsideCount, 1);
  const patch = fs.readFileSync(path.join(gone.keptAside, 'set-aside-1.patch'), 'utf8');
  assert.match(patch, /Left by the failed fix/);
  assert.match(patch, /\+half written/);
  assert.ok(!gone.keptAside.startsWith(service.fixer.root + path.sep), 'outside the workshops, which housekeeping removes');
});

test('a change elsewhere merged: said once by notification, and this side fixed again even though the partial fix closed the finding', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-backend-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  git(root, 'init', '--bare', origin);
  git(root, 'clone', '-q', origin, seed);
  fs.writeFileSync(path.join(seed, 'Dto.java'), 'class Dto { String id; }\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'base');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  git(root, 'clone', '-q', origin, clone);
  const change = (text) => async ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, 'Dto.java'), text);
    return { structured: { title: 'Return openedAt in Dto', summary: 'Added the field.' } };
  };
  const { service, repo, forgeState, notes, claude } = setup([
    reviewRun,
    // This side changed what it could, and named the rest: committed, so the finding closes.
    async (options) => {
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
      return { structured: { fixed: true, summary: 'Plus back; the date needs the backend.', elsewhere: [{ repo: 'Backend', change: 'Add `openedAt` to Dto.' }] } };
    },
    change('class Dto { String id; String openedAt; }\n'),
    async () => ({ ok: false, cancelled: true, structured: null }),
    async (options) => {
      // A cancelled retry did not make it forget the attempt before it and its red check.
      assert.match(options.prompt, /EL INTENTO ANTERIOR[\s\S]*No pasó el check[\s\S]*red-check-said/);
      return change('class Dto { String id; String openedAt; }\n')(options);
    },
    // Fixing this side after the merge: the first try changes nothing, the second writes it.
    async (options) => {
      assert.match(options.prompt, /PR #501[\s\S]*ya mergeada en main/);
      return { structured: { fixed: false, summary: 'nothing yet', reason: 'not sure' } };
    },
    async (options) => {
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b; // openedAt\n}\n');
      return { structured: { fixed: true, summary: 'Uses openedAt now.' } };
    },
  ]);
  const backend = service.store.saveRepo({ name: 'Backend', provider: 'GITHUB', owner: 'me', slug: 'backend', localPath: clone, token: 'secret', checkCommand: 'echo red-check-said; exit 1' });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [first] = service.store.findingsForPr(repo.id, 7);
  const partial = (await service.call('fix', { findingId: first.id })).fix;
  assert.ok(partial.sha);
  assert.ok(service.store.finding(first.id).closedAt, 'the partial fix closed it');
  const args = { fixId: partial.id, index: 0 };

  assert.equal((await service.call('crossfixPrepare', args)).job.check.state, 'FAILED');
  assert.match((await service.call('crossfixPrepare', args)).error, /Cancelled/);
  assert.match(service.crossfix.state(partial.id, 0).attempt.check.output, /red-check-said/, 'kept on the failed job');
  const ready = await service.call('crossfixPrepare', args);
  assert.equal(ready.ok, true, ready.error);
  assert.match((await service.call('crossfixFront', args)).error, /No pull request was opened/);
  assert.equal((await service.call('crossfixPublish', args)).prId, 501);

  // Merged on the backend; the next read of its list says so, once.
  const job = service.crossfix.state(partial.id, 0);
  forgeState.prs.push({ id: 501, title: 'Return openedAt in Dto', author: 'Me', sourceBranch: job.branch, targetBranch: 'main', headSha: job.sha, state: 'MERGED', createdOn: '2026-09-03 10:00', updatedOn: '2026-09-04 10:00', approvedBy: [], changesRequestedBy: [] });
  service.store.upsertPr(backend.id, { ...forgeState.prs.at(-1), state: 'OPEN' });
  await service.engine.refreshPrs(backend.id, { force: true });
  // Said by work the refresh starts and does not await: real git, so allowed up to half a minute under a loaded suite.
  for (let i = 0; i < 1500 && !notes.some((n) => /^Merged · Backend #501/.test(n)); i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.ok(notes.some((n) => /^Merged · Backend #501 \| The change Demo App #7 \("add subtracts"\) was waiting for is in/.test(n)), notes.join('\n'));
  await service.crossfix.sweep(backend.id);
  await service.engine.onBranches(backend.id);
  assert.equal(notes.filter((n) => /^Merged · Backend #501/.test(n)).length, 1, 'said once');
  assert.equal(service.crossfix.state(partial.id, 0).remote.state, 'MERGED');

  // Nothing written this side: the finding goes back to closed, as the partial fix left it.
  const none = await service.call('crossfixFront', args);
  assert.equal(none.ok, true, none.error);
  assert.equal(none.fix.sha, null);
  assert.ok(service.store.finding(first.id).closedAt, 'closed again');
  assert.equal(service.store.finding(first.id).resolution, 'RESOLVED');

  const done = await service.call('crossfixFront', args);
  assert.equal(done.ok, true, done.error);
  assert.ok(done.fix.sha);
  assert.notEqual(done.fix.sha, partial.sha);
  assert.ok(service.store.finding(first.id).closedAt);
  assert.equal(claude.runs.length, 7);
});

test('a red build is handed to the workshop: failed checks, links and log tails become a task the fix is told', { skip }, async () => {
  const { service, repo, forgeState, claude } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  // Not reviewed yet: the workshop hangs off a review, said so.
  client.checks = async () => ({ state: 'FAILED', failed: [{ name: 'test (ubuntu)', state: 'FAILED', url: 'https://github.com/me/demo/actions/runs/1/job/9', jobId: '9' }, { name: 'jenkins/pr', state: 'FAILED', url: 'https://jenkins.example/job/pr/4/' }], pending: [], checks: [{ name: 'test (ubuntu)' }, { name: 'jenkins/pr' }] });
  const logs = [];
  client.checkLog = async (check) => { logs.push(check.name); return check.jobId ? `2026-12-01T10:00:00.0000000Z setup\n${'noise\n'.repeat(2000)}FAIL test/add.test.js\n  expected 3, got -1\n##[error]Process completed with exit code 1.` : null; };
  let out = await service.call('fixBuild', { repoId: repo.id, prId: 7 });
  assert.equal(out.ok, false);
  assert.match(out.error, /run a review of it first/);
  await service.call('review', { repoId: repo.id, prId: 7 });

  out = await service.call('fixBuild', { repoId: repo.id, prId: 7 });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.failed, [{ name: 'test (ubuntu)', url: 'https://github.com/me/demo/actions/runs/1/job/9', logRead: true }, { name: 'jenkins/pr', url: 'https://jenkins.example/job/pr/4/', logRead: false }]);
  const task = out.finding;
  assert.equal(task.title, `Make the build pass on ${forgeState.prs[0].headSha.slice(0, 7)}`);
  assert.match(task.body, /- test \(ubuntu\) — https:\/\/github\.com\/me\/demo\/actions\/runs\/1\/job\/9\n- jenkins\/pr — https:\/\/jenkins\.example\/job\/pr\/4\/ \(log not readable from here: only the link\)/);
  assert.match(task.body, /FAIL test\/add\.test\.js\n {2}expected 3, got -1\n##\[error\]Process completed/);
  assert.ok(!/2026-12-01T10/.test(task.body), 'CI timestamps taken out');
  assert.ok(task.body.length < 8000, 'within what a task holds');
  assert.equal(service.store.pr(repo.id, 7).checks.state, 'FAILED', 'the board learns the build too');

  // Pressed again before it is fixed: the same task, not a second one.
  const again = await service.call('fixBuild', { repoId: repo.id, prId: 7 });
  assert.equal(again.again, true);
  assert.equal(again.finding.id, task.id);

  // The panel then fixes it like any task: the run is told the failure.
  const fix = await service.call('fix', { findingId: task.id });
  assert.equal(fix.ok, true, fix.error);
  assert.ok(fix.fix.sha, 'committed in the workshop');
  assert.match(claude.runs.at(-1).prompt, /expected 3, got -1/);

  // Green or still running: nothing to fix, said.
  client.checks = async () => ({ state: 'SUCCESS', failed: [], pending: [], checks: [{ name: 'ci' }] });
  out = await service.call('fixBuild', { repoId: repo.id, prId: 7 });
  assert.match(out.error, /passes on \w+ now/);
  client.checks = async () => ({ state: 'PENDING', failed: [], pending: [{ name: 'ci' }], checks: [{ name: 'ci' }] });
  out = await service.call('fixBuild', { repoId: repo.id, prId: 7 });
  assert.match(out.error, /still running/);
  // Fixes switched off: no way round it from here.
  service.store.saveRepo({ ...service.store.repo(repo.id), token: '', fixMode: 'OFF' });
  out = await service.call('fixBuild', { repoId: repo.id, prId: 7 });
  assert.match(out.error, /Fixes are switched off/);
});

test('a build on a Jenkins the app knows: its console read and the build re-run through the Jenkins extension; GitHub jobs re-run; other CI only linked', { skip }, async () => {
  const { service, repo, forgeState } = setup([reviewRun]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const client = service.engine.forge.of(repo);
  const head = forgeState.prs[0].headSha;
  const failed = [
    { name: 'test (ubuntu)', state: 'FAILED', url: 'https://github.com/me/demo/actions/runs/1/job/9', jobId: '9' },
    { name: 'continuous-integration/jenkins/pr-merge', state: 'FAILED', url: 'https://ci.example.com/jenkins/job/team/job/demo/job/PR-7/12/display/redirect' },
    { name: 'other-ci', state: 'FAILED', url: 'https://other.example/build/3' },
  ];
  client.checks = async () => ({ state: 'FAILED', failed, pending: [], checks: failed });
  client.checkLog = async () => null;
  const asked = [];
  // The Jenkins extension, faked: servers as it keeps them, and its verbs answered the way `call` answers.
  service.engine.jenkins = {
    servers: () => [{ id: 'other', url: 'https://jenkins.elsewhere.com' }, { id: 'j1', url: 'https://ci.example.com/jenkins' }],
    call: async (name, args) => {
      asked.push({ name, args });
      if (name === 'brief') return { ok: true, title: `${args.path} #${args.number}`, text: `Jenkins build ${args.path} #${args.number}: failed.\n${'[Pipeline] echo\n'.repeat(500)}ERROR: npm test exited with 1\nexpected 3, got -1` };
      if (name === 'rebuild') return { ok: true, number: null, from: args.number, unset: ['SECRET'] };
      return { ok: false, error: 'no' };
    },
  };

  const out = await service.call('fixBuild', { repoId: repo.id, prId: 7 });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.failed.map((one) => one.logRead), [false, true, false], 'the Jenkins console was read; the rest only linked');
  assert.deepEqual(asked[0], { name: 'brief', args: { server: 'j1', path: 'team/demo/PR-7', number: 12 } });
  assert.match(out.finding.body, /ERROR: npm test exited with 1\nexpected 3, got -1/);

  // The PR screen knows what "Re-run" can do: the Actions job and the Jenkins build, not the other CI.
  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.deepEqual(view.buildRerun, { names: ['test (ubuntu)', 'continuous-integration/jenkins/pr-merge'], at: null });

  const reran = [];
  client.rerunCheck = async (check) => { reran.push(check.jobId); return true; };
  let done = await service.call('rerunBuild', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, true, done.error);
  assert.deepEqual(reran, ['9']);
  assert.deepEqual(asked.at(-1), { name: 'rebuild', args: { server: 'j1', path: 'team/demo/PR-7', number: 12 } });
  assert.deepEqual(done.linkOnly, [{ name: 'other-ci', url: 'https://other.example/build/3' }]);
  assert.match(done.message, /Re-running test \(ubuntu\), continuous-integration\/jenkins\/pr-merge\. Jenkins hides SECRET.*Re-run from its own page: other-ci/);
  // Watched until the CI says it started: a read that is still red keeps the mark, and the sweep asks again soon.
  const kept = service.store.pr(repo.id, 7).checks;
  assert.ok(kept.rerunAt);
  assert.equal(kept.headSha, head);
  await service.engine.readChecks(repo.id, 7);
  assert.equal(service.store.pr(repo.id, 7).checks.rerunAt, kept.rerunAt, 'still red: still waited for');
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.buildRerun.at, kept.rerunAt);
  client.checks = async () => ({ state: 'PENDING', failed: [], pending: failed, checks: failed });
  await service.engine.readChecks(repo.id, 7);
  assert.equal(service.store.pr(repo.id, 7).checks.rerunAt, undefined, 'running now: the mark is done');

  // Jenkins refusing, and nothing else re-runnable: said, nothing pretended.
  client.checks = async () => ({ state: 'FAILED', failed: failed.slice(1), pending: [], checks: failed });
  service.engine.jenkins.call = async () => ({ ok: false, error: 'team/demo/PR-7 is disabled — enable it in Jenkins first' });
  done = await service.call('rerunBuild', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, false);
  assert.match(done.error, /Nothing was re-run\. continuous-integration\/jenkins\/pr-merge: team\/demo\/PR-7 is disabled.*other-ci runs outside what this app can re-run/);
  // A green build: nothing to re-run.
  client.checks = async () => ({ state: 'SUCCESS', failed: [], pending: [], checks: failed });
  done = await service.call('rerunBuild', { repoId: repo.id, prId: 7 });
  assert.match(done.error, /passes on \w+ now: there is nothing to re-run/);
  // Without the Jenkins extension, a Jenkins link is only a link.
  service.engine.jenkins = null;
  assert.equal(service.engine.canRerun(repo, failed[1]), false);
});

test('when the stances were last read survives a restart: an approvals refusal answered before it is not said after it', { skip }, async () => {
  const { service, repo, db } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  client.merge = async () => { throw Object.assign(new Error('Needs 1 approval.'), { reason: 'approvals' }); };
  await service.engine.loadPr(repo.id, 7);
  const out = await service.call('merge', { repoId: repo.id, prId: 7 });
  assert.equal(out.refusal.reason, 'approvals');
  await new Promise((resolve) => setTimeout(resolve, 5));
  // Approved elsewhere, and read (here: kept in the store, the way a read of the PR keeps it), then the app quits before anything asked.
  service.store.recordStance(repo.id, 7, 'Bo', 'APPROVED');
  service.engine.seeStances(repo.id, 7);
  const { ReviewStore } = require('../electron/review-store');
  assert.ok(new ReviewStore(db, { encrypt: (t) => t, decrypt: (t) => t }).pr(repo.id, 7).stancesSeenAt, 'kept with the pull request');
  assert.ok(service.store.pr(repo.id, 7).mergeRefusal, 'not asked about yet');
  // A restart: nothing in memory.
  service.engine.stancesSeenAt.clear();
  assert.equal(service.engine.mergeRefusal(repo.id, 7), null);
  assert.equal(service.store.pr(repo.id, 7).mergeRefusal, null);
});

test('the author is told only what the author can fix, and stances given since clear an approvals refusal', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  const sent = [];
  service.deliver = async (message) => { sent.push(message); return { ok: true }; };
  // Our token may not merge: that is ours, not the author's.
  client.merge = async () => { throw Object.assign(new Error('You are not allowed to merge.'), { reason: 'rights' }); };
  let out = await service.call('merge', { repoId: repo.id, prId: 7 });
  assert.equal(out.refusal.reason, 'rights');
  out = await service.call('tellMergeRefusal', { repoId: repo.id, prId: 7 });
  assert.equal(out.ok, false);
  assert.match(out.error, /not the author's to fix/);
  assert.equal(sent.length, 0);

  // Approvals missing: refused, and it stands while the stances read since are the same.
  client.merge = async () => { throw Object.assign(new Error('Needs 1 approval.'), { reason: 'approvals' }); };
  await service.engine.loadPr(repo.id, 7);
  out = await service.call('merge', { repoId: repo.id, prId: 7 });
  assert.equal(out.refusal.reason, 'approvals');
  assert.deepEqual(service.store.pr(repo.id, 7).mergeRefusal.stances, { approved: 0, changes: 0 });
  const told = await service.call('tellMergeRefusal', { repoId: repo.id, prId: 7 });
  assert.equal(told.person?.ok, true, told.error);
  assert.match(sent[0].body, /Le faltan aprobaciones/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await service.engine.loadPr(repo.id, 7);
  assert.equal(service.engine.mergeRefusal(repo.id, 7)?.reason, 'approvals', 'nothing changed: still refused');
  // An approval given from here since: the refusal is old news.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await service.call('approve', { repoId: repo.id, prId: 7 });
  assert.equal(service.engine.mergeRefusal(repo.id, 7), null);
  assert.equal(service.store.pr(repo.id, 7).mergeRefusal, null, 'cleared from the store');

  // Changes requested: cleared once nobody's request stands.
  client.merge = async () => { throw Object.assign(new Error('Changes were requested.'), { reason: 'changes-requested' }); };
  service.store.recordStance(repo.id, 7, 'Bo', 'CHANGES_REQUESTED');
  out = await service.call('merge', { repoId: repo.id, prId: 7 });
  assert.equal(out.refusal.reason, 'changes-requested');
  await new Promise((resolve) => setTimeout(resolve, 5));
  await service.engine.loadPr(repo.id, 7);
  assert.equal(service.engine.mergeRefusal(repo.id, 7), null, 'the fresh read has no request standing');
});

test('the forge saying otherwise than the merge here is kept per head, said on the PR and the board, and asks again', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  await until(() => Array.isArray(service.store.pr(repo.id, 7)?.conflicts));
  assert.deepEqual(service.store.pr(repo.id, 7).conflicts, [], 'merges cleanly here');
  // GitHub says dirty.
  forgeState.prs[0].forgeMergeable = 'conflicts';
  const asked = [];
  const real = service.engine.checkConflicts.bind(service.engine);
  service.engine.checkConflicts = (...args) => { asked.push(args); return real(...args); };
  const firstAt = service.store.pr(repo.id, 7).conflictsAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await service.engine.loadPr(repo.id, 7);
  assert.equal(service.engine.forgeMergeOf(repo.id, 7).disagreement.kind, 'forge-conflicts');
  // The forge changed its answer after ours was worked out (the target moved, as far as anyone here knows): asked once.
  assert.equal(asked.length, 1, 'the forge\'s change is asked about once');
  await until(() => service.store.pr(repo.id, 7).conflictsAt !== firstAt);
  await service.engine.loadPr(repo.id, 7);
  assert.equal(asked.length, 1, 'an answer worked out a moment ago, after the forge said it, is not asked again at every open');
  // An older answer is asked again: one of the two is behind.
  service.store.run('UPDATE cr_pr SET conflicts_at = ? WHERE repo_id = ? AND pr_id = ?', new Date(Date.now() - 5 * 60 * 1000).toISOString(), repo.id, 7);
  await service.engine.loadPr(repo.id, 7);
  assert.equal(asked.length, 2);
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.forgeMerge.forge, 'GitHub');
  assert.match(view.mergeBlocker, /GitHub says it has conflicts with main, but merging it here found none/, 'not "ready" over a forge that will refuse');
  const board = await service.call('dashboard');
  assert.equal(board.rows[0].forgeMerge.disagreement.kind, 'forge-conflicts');
  assert.match(board.rows[0].mergeBlocker, /GitHub says it has conflicts/);
  // A push: what the forge said was about other commits.
  service.store.upsertPr(repo.id, { ...forgeState.prs[0], headSha: 'f'.repeat(40), forgeMergeable: undefined });
  assert.equal(service.engine.forgeMergeOf(repo.id, 7), null);
});

test('a check cut off by the app quitting: its files are set aside before the next fix, and the check can be run again', { skip }, async () => {
  const { service, repo } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'second.js'), 'x\n'); return { structured: { fixed: true, summary: 'second' } }; },
  ]);
  const { fix } = await fixed(service, repo, { checkCommand: 'true' });
  assert.equal(fix.check.state, 'PASSED');
  const workshop = fix.workspace;
  // The check was running when the app went away: its row says RUNNING, its report is in the tree.
  service.store.fixChecked(fix.id, { state: 'RUNNING', output: '', seconds: null });
  fs.writeFileSync(path.join(workshop, 'report.xml'), '<half/>\n');
  service.store.orphanedFixes();
  assert.equal(service.store.fix(fix.id).check.state, 'INTERRUPTED');
  assert.match((await service.call('refixAfterCheck', { fixId: fix.id })).error, /cut off when Smart Terminal closed, not failed/);

  const task = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add second.js' })).finding;
  const next = await service.call('fix', { findingId: task.id });
  assert.equal(next.ok, true, next.error);
  assert.equal(next.fix.state, 'COMMITTED');
  assert.ok(next.fix.log.some((line) => /cut off when Smart Terminal closed[\s\S]*set aside/.test(line)), 'said, not refused as changes no fix made');
  assert.match(git(workshop, 'stash', 'list'), /interrupted check/);
  assert.equal(fs.existsSync(path.join(workshop, 'report.xml')), false);
  assert.equal(git(workshop, 'show', '--name-only', '--format=', next.fix.sha), 'second.js', 'the report is not in the new commit');
});

test('taking out a fix with another on top removes it from the branch — no revert commit — and the one above keeps its row', { skip }, async () => {
  const { service, repo } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'second.js'), 'x\n'); return { structured: { fixed: true, summary: 'second' } }; },
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return (a + b);\n}\n'); return { structured: { fixed: true, summary: 'third' } }; },
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return (b + a);\n}\n'); return { structured: { fixed: true, summary: 'fourth' } }; },
  ]);
  const { finding: f, fix } = await fixed(service, repo, { checkCommand: 'true' });
  const workshop = fix.workspace;
  const task = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add second.js' })).finding;
  const second = (await service.call('fix', { findingId: task.id })).fix;
  assert.equal(second.check.state, 'PASSED');

  const dropped = await service.call('dropFix', { fixId: fix.id });
  assert.equal(dropped.ok, true, dropped.error);
  assert.equal(dropped.how, 'rebase');
  assert.equal(dropped.moved, 1);
  assert.doesNotMatch(git(workshop, 'log', '--format=%s'), /Revert/, 'no commit nobody knows of');
  const moved = service.store.fix(second.id);
  assert.notEqual(moved.sha, second.sha);
  assert.equal(git(workshop, 'rev-parse', 'HEAD'), moved.sha, 'the fix above is the tip, under its new id');
  assert.equal(moved.check.state, 'OUTDATED', 'its check answered with the other one in');
  // What was written from the old commit follows it: the finding it settled names the commit the workshop has.
  const note = service.store.finding(task.id).resolutionNote;
  assert.match(note, new RegExp(moved.sha.slice(0, 7)));
  assert.doesNotMatch(note, new RegExp(second.sha.slice(0, 7)));
  assert.equal(service.store.finding(task.id).resolution, 'RESOLVED');
  assert.equal(fs.readFileSync(path.join(workshop, 'app.js'), 'utf8'), 'function add(a, b) {\n  return a - b;\n}\n');
  assert.equal(service.store.finding(f.id).closedAt, null);
  // And the newest can be checked again: it is the tip.
  const again = await service.call('recheckFix', { fixId: moved.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.state, 'PASSED');
  assert.deepEqual(service.store.pendingReturn(repo.id, 7).map((one) => one.id), [second.id]);

  // A fix that builds on the one taken out: refused by name, nothing changed.
  const third = await service.call('fix', { findingId: f.id, note: 'again' });
  assert.equal(third.ok, true, third.error);
  const t4 = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Swap the operands', title: 'swap them' })).finding;
  const fourth = await service.call('fix', { findingId: t4.id });
  assert.equal(fourth.ok, true, fourth.error);
  const tip = git(workshop, 'rev-parse', 'HEAD');
  const refused = await service.call('dropFix', { fixId: third.fix.id });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /The fix written after it \("swap them", [0-9a-f]{7}\) builds on its change[\s\S]*Take that one out first/);
  assert.equal(git(workshop, 'rev-parse', 'HEAD'), tip, 'nothing was changed');
  assert.equal(git(workshop, 'status', '--porcelain'), '');
  assert.equal(service.store.fix(third.fix.id).state, 'COMMITTED');
});

test('the thread told "not on the branch yet" hears once, under the same answer, that the fix is on the branch now', { skip }, async () => {
  const { service, repo, forgeState, w } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);
  assert.ok(fix.replyId, 'answered at commit time');
  assert.match(forgeState.posted.find((one) => one.id === fix.replyId)?.body ?? '', /Todavía no está en la rama/);
  const landedNotes = () => forgeState.posted.filter((one) => /Ya está en la rama/.test(one.body ?? ''));
  // Handed back without a push: in the clone, not on the PR — nothing to say yet.
  assert.equal((await service.call('giveBack', { repoId: repo.id, prId: 7 })).ok, true);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.fixer.watch(repo.id);
  assert.equal(landedNotes().length, 0, 'not on the branch: not said');
  // Pushed: the next look at the branch says it, under the first answer.
  const client = service.fixer.forge.of(repo);
  const reply = client.reply;
  let refused = 0;
  client.reply = async () => { refused += 1; throw new Error('forge down'); };
  const pushed = await service.call('push', { repoId: repo.id, prId: 7 });
  assert.equal(pushed.ok, true, pushed.error);
  forgeState.prs[0].headSha = git(w.origin, 'rev-parse', 'refs/heads/feature');
  assert.equal(forgeState.prs[0].headSha, fix.sha);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.fixer.watch(repo.id);
  assert.equal(landedNotes().length, 0);
  assert.ok(refused >= 1, 'the look found it on the branch and tried');
  assert.equal(service.store.fix(fix.id).landedId, null, 'a failed post gives the claim back');
  client.reply = reply;
  // Owed to the thread, so asked again in a while — not only at the author's next push (same head, same fixes).
  await service.fixer.watch(repo.id);
  assert.equal(landedNotes().length, 0, 'not on every read');
  const missed = service.fixer.missed.get(`${repo.id}#7`);
  assert.ok(missed, 'the look that could not say it is kept to retry');
  missed.at -= 16 * 60 * 1000;
  await service.fixer.watch(repo.id);
  const [note] = landedNotes();
  assert.ok(note, 'said once the forge answers');
  assert.equal(note.parentId, fix.replyId, 'the same reply path as the first answer');
  assert.ok(note.body.includes(fix.sha.slice(0, 7)) && note.body.includes('`feature`'));
  assert.equal(service.store.fix(fix.id).landedId, note.id);
  assert.ok(service.store.ourCommentIds(repo.id, 7).has(note.id), 'ours: never read as a reply waiting on us');
  // Looked at again (and after a restart forgets what the last look found): never twice.
  service.fixer.watched.clear();
  service.fixer.store.dropPrefsExcept(`fix-watch:${repo.id}#`, []);
  await service.fixer.watch(repo.id);
  await service.call('refreshPrs', { repoId: repo.id });
  assert.equal(landedNotes().length, 1);
  // Two looks at once claim it once.
  service.store.fixLanded(fix.id, null);
  const live = service.fixer.liveFixes(repo.id, 7);
  const prRow = service.store.pr(repo.id, 7);
  const both = await Promise.all([service.fixer.sayLanded(repo, prRow, live, 'abc'), service.fixer.sayLanded(repo, prRow, live, 'abc')]);
  assert.deepEqual(both.sort(), [0, 1]);
  assert.equal(service.fixer.missed.has(`${repo.id}#7`), false, 'nothing owed: no retry kept');
  // A claim the app went away under (mid-post) is given back at start, so the next look says it.
  service.store.fixLanded(fix.id, null);
  assert.equal(service.store.claimLanded(fix.id), true);
  service.store.orphanedFixes();
  assert.equal(service.store.fix(fix.id).landedId, null);
});

test('a pushed fix the author\'s force-push took off the PR is marked lost, its finding opened, the person told — and it can be fixed again', { skip }, async () => {
  const { service, repo, w, notes, claude, forgeState } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'second.js'), 'x\n'); return { structured: { fixed: true, summary: 'second' } }; },
    async (options) => {
      assert.match(options.prompt, /force-push/);
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
      return { structured: { fixed: true, summary: 'Put the plus back, again.' } };
    },
  ]);
  const { finding: f, fix } = await fixed(service, repo);
  const pushed = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(pushed.ok, true, pushed.error);
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature'), fix.sha);
  // The author had not pulled: amends their own commit and force-pushes, the fix goes with the old history.
  fs.writeFileSync(path.join(w.seed, 'other.txt'), 'amended\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '--amend', '--no-edit');
  git(w.seed, 'push', '-qf', 'origin', 'HEAD:feature');
  // The thread had been told "fixed in …"; saying otherwise fails the first time.
  assert.ok(fix.replyId, 'the thread was answered');
  const client = service.fixer.forge.of(repo);
  const reply = client.reply;
  client.reply = async () => { throw new Error('forge down'); };

  const task = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add second.js' })).finding;
  const next = await service.call('fix', { findingId: task.id });
  assert.equal(next.ok, true, next.error);
  let lost = service.store.fix(fix.id);
  assert.equal(lost.correctionId, null);
  assert.match(lost.correctionError, /forge down/);
  assert.ok(next.fix.log.some((line) => /Could not say in the thread of "add subtracts" that its fix is gone/.test(line)));
  // Retried through the same reply path, under the answer it corrects; once.
  client.reply = reply;
  const told = await service.call('retryFixReply', { fixId: fix.id });
  assert.equal(told.ok, true, told.error);
  const correction = forgeState.posted[forgeState.posted.length - 1];
  assert.equal(correction.parentId, fix.replyId);
  assert.match(correction.body, /Ya no está arreglado[\s\S]*`feature` con un force-push/);
  assert.ok(correction.body.includes(fix.sha.slice(0, 7)));
  lost = service.store.fix(fix.id);
  assert.equal(lost.correctionId, correction.id);
  assert.equal(lost.correctionError, null);
  assert.ok(service.store.ourCommentIds(repo.id, 7).has(correction.id), 'ours: never read as a reply waiting on us');
  assert.match((await service.call('retryFixReply', { fixId: fix.id })).error, /already told/);
  assert.equal(forgeState.posted.filter((one) => one.parentId === fix.replyId).length, 1);
  lost = service.store.fix(fix.id);
  assert.equal(lost.state, 'LOST');
  assert.ok(lost.lostAt);
  assert.match(lost.error, /taken off feature by a force-push/);
  assert.equal(service.store.finding(f.id).closedAt, null, 'its finding is open again');
  assert.equal(service.store.finding(f.id).resolution, null);
  assert.ok(notes.some((note) => /Fixes taken off PR #7[\s\S]*add subtracts/.test(note)));
  assert.ok(next.fix.log.some((line) => /took off 1 fix\(es\) already pushed/.test(line)));

  const again = await service.call('refixLost', { fixId: fix.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.fix.state, 'COMMITTED');
  assert.equal(claude.runs.length, 4);
  assert.match((await service.call('refixLost', { fixId: fix.id })).error, /already written again/);

  // A rewrite that keeps the change (squashed into the author's commit) is not a loss.
  const kept = await service.git.changeKept(again.fix.workspace, again.fix.sha, again.fix.sha);
  assert.equal(kept, true);
  assert.equal(await service.git.changeKept(again.fix.workspace, 'refs/remotes/pr-head/feature', again.fix.sha), false);
});

test('automatic fixes stay within limits: once per finding, a budget per PR, a cap per review — and say where they stopped', { skip }, async () => {
  const nothing = async () => ({ structured: { fixed: false, summary: '', reason: 'It needs a decision about rounding.' } });
  const adds = (name) => async (options) => { fs.writeFileSync(path.join(options.cwd, name), 'x\n'); return { structured: { fixed: true, summary: name } }; };
  const { service, repo, notes, claude } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ line: 1, title: 'rounding', severity: 'minor' })] } }),
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    nothing,
    adds('a.js'),
    adds('b.js'),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  service.store.saveRepo({ ...service.store.repo(repo.id), token: '', fixMode: 'AUTO' });
  const auto = () => service.fixer.autoFix(service.store.repo(repo.id), service.store.pr(repo.id, 7), service.store.latestDone(repo.id, 7));
  assert.equal(await auto(), 1);
  assert.equal(claude.runs.length, 3);
  assert.ok(service.store.fixesForPr(repo.id, 7).every((fix) => fix.automatic), 'counted as automatic');

  // The next review finds the same: the one that changed nothing is not paid for again.
  assert.equal(await auto(), 0);
  assert.equal(claude.runs.length, 3, 'no run spent');
  let report = service.fixer.workshopState(service.store.repo(repo.id), 7).auto;
  assert.deepEqual(report.skipped.map((one) => one.title), ['rounding']);
  assert.match(report.skipped[0].why, /changed nothing: It needs a decision about rounding/);

  // Past the budget on this pull request: stops, says why, and lists what it did not reach.
  service.store.setPref('fix.auto.budget.usd', '0.01');
  const t1 = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add a.js' })).finding;
  assert.equal(await auto(), 0);
  report = service.fixer.workshopState(service.store.repo(repo.id), 7).auto;
  assert.match(report.stopped.reason, /cost \$0\.02, and the limit is \$0\.01/);
  assert.deepEqual(report.stopped.left.map((one) => one.id), [t1.id]);
  assert.ok(notes.some((note) => /Automatic fixes stopped on PR #7/.test(note)));

  // At most so many after one review — counted over the review, not the call: its first call started 2 already, so a cap of 2 starts nothing more…
  service.store.setPref('fix.auto.budget.usd', '0');
  service.store.setPref('fix.auto.max.per.review', '2');
  const t2 = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add b.js' })).finding;
  assert.equal(await auto(), 0);
  assert.match(service.fixer.workshopState(service.store.repo(repo.id), 7).auto.stopped.reason, /at most 2 fix/);
  // …and a cap of 3 one.
  service.store.setPref('fix.auto.max.per.review', '3');
  assert.equal(await auto(), 1);
  report = service.fixer.workshopState(service.store.repo(repo.id), 7).auto;
  assert.match(report.stopped.reason, /at most 3 fix/);
  assert.equal(report.stopped.left.length, 1);
  assert.ok([t1.id, t2.id].includes(report.stopped.left[0].id));

  // A workshop that refuses refuses them all: stopped at the first, not one error per finding.
  service.store.setPref('fix.auto.max.per.review', '10');
  fs.writeFileSync(path.join(service.store.fixesForPr(repo.id, 7)[0].workspace, 'mine.txt'), 'typed by hand\n');
  const before = claude.runs.length;
  const t3 = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add c.js' })).finding;
  assert.equal(await auto(), 0);
  assert.equal(claude.runs.length, before);
  report = service.fixer.workshopState(service.store.repo(repo.id), 7).auto;
  assert.match(report.stopped.reason, /uncommitted changes that no fix made/);
  assert.ok(report.stopped.left.some((one) => one.id === t3.id));
  // The same refusal by hand: one stop, not an error per finding.
  const byHand = await service.call('fixAll', { repoId: repo.id, prId: 7, findingIds: [t3.id] });
  assert.equal(byHand.ok, true, byHand.error);
  assert.match(byHand.stopped.reason, /uncommitted changes/);
  assert.equal(byHand.errors.length, 0);
  assert.equal((await service.call('clearAutoFixNote', { repoId: repo.id, prId: 7 })).ok, true);
  assert.equal(service.fixer.workshopState(service.store.repo(repo.id), 7).auto, null);
});

test('automatic fixing the app closed under is taken up once at start, within the review\'s cap, and never on a moved repository', { skip }, async () => {
  const adds = (name) => async (options) => { fs.writeFileSync(path.join(options.cwd, name), 'x\n'); return { structured: { fixed: true, summary: name, files: [name] } }; };
  const { service, repo, claude, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ line: 1, title: 'second', severity: 'minor' }), finding({ line: 2, title: 'third', severity: 'minor' })] } }),
    adds('a.js'), adds('b.js'),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  service.store.saveRepo({ ...service.store.repo(repo.id), token: '', fixMode: 'AUTO' });
  service.store.setPref('fix.auto.max.per.review', '2');
  const review = service.store.latestDone(repo.id, 7);
  const [first, second, third] = service.store.findingsForReview(review.id);
  // The app went away while the first automatic fix ran: its row is RUNNING, the other two never started.
  service.store.startFix({ findingId: first.id, reviewId: review.id, repoId: repo.id, prId: 7, branch: 'feature', workspace: path.join(w.root, 'nowhere'), automatic: true });
  service.start();
  service.auto.stopAll();
  assert.deepEqual(service.fixer.interrupted, [{ repoId: repo.id, prId: 7, reviewId: review.id }]);
  assert.equal(service.store.fixesForFinding(first.id)[0].state, 'FAILED');
  assert.equal(await service.fixer.resumeAutomatic(), 1);
  // The interrupted one counts toward the cap of 2: one more run, not two.
  assert.equal(claude.runs.length - 1, 1, 'one paid run after the review');
  const tried = [first, second, third].filter((one) => service.store.fixesForFinding(one.id).some((fix) => fix.state === 'COMMITTED'));
  assert.equal(tried.length, 1);
  assert.match(service.fixer.workshopState(service.store.repo(repo.id), 7).auto.stopped.reason, /at most 2 fix/);
  assert.equal(await service.fixer.resumeAutomatic(), 0, 'taken up once');
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature'), w.head, 'nothing pushed: it only commits in the workshop');

  // A repository that moved: no fix on the old copy, by hand or automatically; a fix in another repository names the live one.
  service.store.setPref('fix.auto.max.per.review', '10');
  const live = service.store.saveRepo({ name: 'Demo App', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'demo-app', localPath: w.clone, token: 't' });
  service.store.run('UPDATE cr_repo SET moved_to = ? WHERE id = ?', live.id, repo.id);
  const runs = claude.runs.length;
  assert.equal(await service.fixer.autoFix(service.store.repo(repo.id), service.store.pr(repo.id, 7), review), 0);
  const byHand = await service.call('fix', { findingId: third.id });
  assert.match(byHand.error, /left on .* when the repository moved[\s\S]*fixing is done there/);
  assert.equal(claude.runs.length, runs);
  assert.equal(service.crossfix.targetFor('Demo App').id, live.id);
  assert.equal(service.crossfix.targetFor('demo-app').id, live.id);
});

test('a full review that finds again what a fix waiting in the workshop settles is not fixed again automatically, and the finding says so', { skip }, async () => {
  const again = async () => ({ structured: { summary: 's', findings: [
    finding({ title: 'add() subtracts instead of adding', line: 3 }),
    finding({ file: 'other.txt', line: 1, title: 'naming', severity: 'minor' }),
  ] } });
  const { service, repo, claude } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    again,
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'other.txt'), 'named\n'); return { structured: { fixed: true, summary: 'renamed' } }; },
  ]);
  const { fix } = await fixed(service, repo);
  assert.equal(fix.state, 'COMMITTED');
  // Read from the PR's branch, which has no idea of the fix still in the workshop.
  const full = await service.call('review', { repoId: repo.id, prId: 7, forceFull: true });
  assert.equal(full.ok, true, full.error);
  service.store.saveRepo({ ...service.store.repo(repo.id), token: '', fixMode: 'AUTO' });
  const review = service.store.latestDone(repo.id, 7);
  const [dup] = service.store.findingsForReview(review.id).filter((one) => one.filePath === 'app.js');
  assert.ok(dup && !dup.closedAt);
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.fixCovers[dup.id]?.fixId, fix.id);
  assert.equal(view.fixCovers[dup.id].waiting, true);
  assert.equal(Object.keys(view.fixCovers).length, 1, 'the other one is its own');

  const runs = claude.runs.length;
  assert.equal(await service.fixer.autoFix(service.store.repo(repo.id), service.store.pr(repo.id, 7), review), 1);
  assert.equal(claude.runs.length, runs + 1, 'only the new finding was fixed');
  const report = service.fixer.workshopState(service.store.repo(repo.id), 7).auto;
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0].id, dup.id);
  assert.match(report.skipped[0].why, new RegExp(`a fix waiting in the workshop \\(${fix.sha.slice(0, 7)}, for "add subtracts"\\)`));

  // Handed back and still found: the fix → review → fix loop, also left alone.
  const back = await service.call('giveBack', { repoId: repo.id, prId: 7 });
  assert.equal(back.ok, true, back.error);
  assert.match(service.fixer.autoSkip(dup), /fixed as [0-9a-f]{7} and handed back, and the review still finds it/);

  const rules = require('../electron/review-rules');
  assert.equal(rules.sameConcern({ filePath: 'a.js', title: 'Null check missing', lineNo: 4 }, { filePath: 'a.js', title: 'Missing null check', lineNo: 40 }), true);
  assert.equal(rules.sameConcern({ filePath: 'a.js', title: 'Null check missing', lineNo: 4 }, { filePath: 'b.js', title: 'Null check missing', lineNo: 4 }), false);
  assert.equal(rules.sameConcern({ filePath: 'a.js', title: 'Query not paginated', lineNo: 4 }, { filePath: 'a.js', title: 'Password logged in clear', lineNo: 5 }), false);
});

test('the forge\'s "does it merge" survives a restart: kept with the pull request, per head', { skip }, async () => {
  const { service, repo, forgeState, db } = setup([]);
  forgeState.prs[0].forgeMergeable = 'conflicts';
  await service.call('refreshPrs', { repoId: repo.id });
  assert.equal(service.store.pr(repo.id, 7).forgeMergeKept.said, 'conflicts');
  // What a restart forgets: the engine's memory. The stored answer is what is left.
  service.engine.forgeMerge.clear();
  forgeState.prs[0].forgeMergeable = null;
  await service.call('refreshPrs', { repoId: repo.id });
  assert.equal(service.engine.forgeMergeOf(repo.id, 7)?.said, 'conflicts', 'a list that says nothing does not forget what the forge said before');
  assert.ok(db, 'same database');
  // Another head: what was said was about other commits.
  service.store.upsertPr(repo.id, { ...forgeState.prs[0], headSha: 'f'.repeat(40) });
  assert.equal(service.engine.forgeMergeOf(repo.id, 7), null);
});

test('telling the author about conflicts weighs the forge\'s answer: sure conflicts only it sees, "merges" from it, and "could not tell"', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const sent = [];
  service.deliver = async (message) => {
    sent.push(message);
    return { ok: true };
  };
  const head = service.store.pr(repo.id, 7).headSha;
  const forgeSays = (said) => {
    service.engine.forgeMerge.clear();
    service.store.setForgeMerge(repo.id, 7, said ? { headSha: head, said, at: new Date().toISOString() } : null);
  };
  let answer = null;
  service.engine.checkConflicts = async () => {
    service.store.setConflicts(repo.id, 7, answer);
    return answer;
  };
  // Not worked out here, and nobody else said: not "it merges".
  service.store.run('UPDATE cr_pr SET conflicts = NULL, conflicts_at = NULL WHERE repo_id = ? AND pr_id = ?', repo.id, 7);
  await assert.rejects(service.tellConflicts(repo.id, 7), /could not be worked out here.*Check again/);
  // Forgejo's false may be "still checking": not sent.
  forgeSays('conflicts-or-checking');
  await assert.rejects(service.tellConflicts(repo.id, 7), /could not be worked out here.*still checking/);
  // GitHub's dirty is sure: told in its name, without a list nobody here has.
  forgeSays('conflicts');
  await service.tellConflicts(repo.id, 7);
  assert.match(sent.pop().body, /ya no se puede mergear en `main`: GitHub dice que tiene conflictos con `main` \(acá no los pude ver/);
  // Clean here and sure conflicts there: the same.
  answer = [];
  service.store.setConflicts(repo.id, 7, []);
  await service.tellConflicts(repo.id, 7);
  assert.match(sent.pop().body, /GitHub dice que tiene conflictos/);
  // Files here, and GitHub says it merges: asked again first; still so → not sent unless told anyway.
  forgeSays('clean');
  answer = ['src/a.ts'];
  service.store.setConflicts(repo.id, 7, ['src/a.ts']);
  service.store.run('UPDATE cr_pr SET conflicts_at = ? WHERE repo_id = ? AND pr_id = ?', new Date(Date.now() - 5 * 60 * 1000).toISOString(), repo.id, 7);
  await assert.rejects(service.tellConflicts(repo.id, 7), /GitHub says it merges.*look on GitHub first, or tell them anyway/);
  assert.equal(sent.length, 0);
  const told = await service.call('tellConflicts', { repoId: repo.id, prId: 7, anyway: true });
  assert.equal(told.person.ok, true, told.error);
  assert.match(sent.pop().body, /1 archivo en conflicto[\s\S]*src\/a\.ts/);
  // And once the check again finds it merges here too, GitHub and the merge here agree: nothing to tell.
  answer = [];
  service.store.run('UPDATE cr_pr SET conflicts_at = ? WHERE repo_id = ? AND pr_id = ?', new Date(Date.now() - 5 * 60 * 1000).toISOString(), repo.id, 7);
  await assert.rejects(service.tellConflicts(repo.id, 7), /merges: there is nothing to tell/);
});

test('a sweep that cannot tell whether a pull request merges keeps the last answer and does not stamp "unknown" as fresh', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  await until(() => Array.isArray(service.store.pr(repo.id, 7)?.conflicts));
  service.store.setConflicts(repo.id, 7, ['src/a.ts']);
  service.store.run('UPDATE cr_pr SET conflicts_at = ? WHERE repo_id = ? AND pr_id = ?', new Date(Date.now() - 60 * 60 * 1000).toISOString(), repo.id, 7);
  const real = service.engine.conflictsOf.bind(service.engine);
  service.engine.conflictsOf = async () => ({ paths: null, shas: null });
  await service.engine.checkRepoConflicts(repo.id);
  const pr = service.store.pr(repo.id, 7);
  assert.deepEqual(pr.conflicts, ['src/a.ts'], 'the last real answer is not wiped');
  assert.ok(Date.now() - Date.parse(pr.conflictsAt) > 30 * 60 * 1000, 'not stamped as just answered');
  assert.equal(service.engine.conflictMissFresh(repo.id, pr), true, 'left alone a while, like a branch that could not be fetched');
  service.engine.conflictsOf = real;
});

test('a branch only behind its target is updated through the forge; a conflict there hands over to the conflict flow', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  const head = forgeState.prs[0].headSha;
  // Behind, as GitHub says it when the branch must be up to date: offered on the PR screen, held on it.
  forgeState.prs[0].behindTarget = true;
  forgeState.prs[0].mergeableState = 'behind';
  await service.engine.loadPr(repo.id, 7);
  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.mergeHold?.reason, 'behind');
  assert.deepEqual(view.branchUpdate, { behind: true, required: true, how: 'clone', styles: ['merge'], count: null }, 'a forge without the API: done in a copy');
  const asked = [];
  client.updateBranch = async (prId, options) => {
    asked.push({ prId, ...options });
    forgeState.prs[0] = { ...forgeState.prs[0], headSha: 'b'.repeat(40), behindTarget: false, mergeableState: 'clean' };
    return { style: 'merge', pending: false };
  };
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.branchUpdate.how, 'forge');
  let done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, true, done.error);
  assert.deepEqual(asked, [{ prId: 7, headSha: head, style: 'merge' }], 'only onto the head just read');
  assert.equal(done.moved, true);
  assert.match(done.message, /Merged main into feature: the head is bbbbbbb now/);
  assert.equal(service.store.pr(repo.id, 7).headSha, 'b'.repeat(40));
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.branchUpdate, null, 'up to date: no longer offered');

  // The forge stops at a conflict: a refusal `conflicts`, nothing claimed.
  forgeState.prs[0].behindTarget = true;
  await service.engine.loadPr(repo.id, 7);
  client.updateBranch = async () => { throw Object.assign(new Error('merge conflict between base and head'), { reason: 'conflicts' }); };
  done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, false);
  assert.equal(done.refusal.reason, 'conflicts');
  // Up to date already: said, not an error.
  client.updateBranch = async () => { throw Object.assign(new Error('There are no new commits on the base branch.'), { reason: 'up-to-date' }); };
  done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, true);
  assert.match(done.message, /already has everything main has/);
  // Known, fresh conflicts stop it before the forge is asked.
  let called = 0;
  client.updateBranch = async () => { called++; return { style: 'merge' }; };
  service.store.setConflicts(repo.id, 7, ['app.js'], { shas: { target: 'a'.repeat(40), source: 'b'.repeat(40) }, askedAt: Date.now() });
  done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.equal(done.refusal?.reason, 'conflicts');
  assert.equal(called, 0);
  // Closed meanwhile: nothing to update.
  forgeState.prs[0].state = 'DECLINED';
  done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.match(done.error, /declined: there is no branch to update/);
});

test('a forge with no update API: the target merged in a copy and pushed when it goes in cleanly; a conflict pushes nothing', { skip }, async () => {
  const { service, repo, forgeState, w } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  // main moves on in another file: the branch is behind, without conflicts.
  git(w.seed, 'checkout', 'main');
  fs.writeFileSync(path.join(w.seed, 'other.js'), 'module.exports = 1;\n');
  git(w.seed, 'add', '.');
  git(w.seed, 'commit', '-m', 'main moves');
  git(w.seed, 'push', 'origin', 'main');
  const mainTip = git(w.seed, 'rev-parse', 'HEAD');
  let done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, true, done.error);
  assert.equal(done.moved, true);
  const pushed = git(w.root, '--git-dir', w.origin, 'rev-parse', 'feature');
  assert.equal(done.headSha, pushed);
  assert.equal(git(w.root, '--git-dir', w.origin, 'rev-list', '--parents', '-n', '1', 'feature').split(' ').length, 3, 'a merge commit');
  assert.doesNotThrow(() => git(w.root, '--git-dir', w.origin, 'merge-base', '--is-ancestor', mainTip, 'feature'));
  assert.equal(fs.existsSync(service.conflicts.dirFor(repo, 7)), false, 'the copy is not kept');
  // Rebase cannot be done that way: said.
  done = await service.call('updateBranch', { repoId: repo.id, prId: 7, style: 'rebase' });
  assert.match(done.error, /only be updated by merging/);
  // Up to date now.
  forgeState.prs[0].headSha = pushed;
  service.store.upsertPr(repo.id, forgeState.prs[0]);
  done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.equal(done.upToDate, true, done.error);

  // main changes the same line: conflicts are recorded, nothing is pushed.
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return b + a;\n}\n');
  git(w.seed, 'commit', '-am', 'main touches add');
  git(w.seed, 'push', 'origin', 'main');
  done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, false);
  assert.equal(done.refusal?.reason, 'conflicts');
  assert.match(done.error, /1 file in conflict\); nothing was pushed/);
  assert.equal(git(w.root, '--git-dir', w.origin, 'rev-parse', 'feature'), pushed);
  assert.deepEqual(service.store.pr(repo.id, 7).conflicts, ['app.js']);
});

test('how far behind its target is counted in the clone at the conflict check, on every forge; the board lists what cannot merge with the step', { skip }, async () => {
  const { service, repo, forgeState, w } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  await until(() => Array.isArray(service.store.pr(repo.id, 7)?.conflicts));
  assert.equal(service.engine.behindOf(repo.id, 7)?.count, 0, 'up to date: counted, zero');
  // main moves on twice, elsewhere: behind by two, no conflict.
  git(w.seed, 'checkout', 'main');
  for (const n of [1, 2]) {
    fs.writeFileSync(path.join(w.seed, `other${n}.js`), `module.exports = ${n};\n`);
    git(w.seed, 'add', '.');
    git(w.seed, 'commit', '-m', `main moves ${n}`);
  }
  git(w.seed, 'push', 'origin', 'main');
  service.store.run('UPDATE cr_pr SET conflicts_at = ? WHERE repo_id = ? AND pr_id = ?', new Date(Date.now() - 60 * 60 * 1000).toISOString(), repo.id, 7);
  await service.engine.checkRepoConflicts(repo.id);
  assert.equal(service.engine.behindOf(repo.id, 7)?.count, 2);
  let board = service.dashboard();
  let row = board.rows.find((one) => one.pr.id === 7);
  assert.equal(row.behind.count, 2, 'on the board row');
  assert.equal(row.blocked, null, 'behind and not held on it: it can still merge');
  assert.equal(board.stats.blocked, 0);
  // Offered on the PR screen though the forge (Bitbucket here) never says "behind".
  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.deepEqual(view.branchUpdate, { behind: true, required: false, how: 'clone', styles: ['merge'], count: 2 });
  // The merge was refused for it: in the "Can't merge" list, with Update the branch as its step.
  const head = service.store.pr(repo.id, 7).headSha;
  service.store.setMergeRefusal(repo.id, 7, { reason: 'behind', message: 'main requires the branch to be up to date.', headSha: head, at: new Date().toISOString() });
  board = service.dashboard();
  row = board.rows.find((one) => one.pr.id === 7);
  assert.deepEqual([row.blocked.reason, row.blocked.step, row.blocked.order], ['behind', 'update-branch', 0]);
  assert.match(row.blocked.message, /\(2 commits\)/);
  assert.equal(board.stats.blocked, 1);
  // Done from the board: the target merged in, and not offered again before the new head is read.
  const done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, true, done.error);
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.branchUpdate, null, 'not offered again on the head it was updated from');
  // A new head: the old count is not about it.
  forgeState.prs[0].headSha = done.headSha;
  service.store.upsertPr(repo.id, forgeState.prs[0]);
  assert.equal(service.engine.behindOf(repo.id, 7), null);
});

test('Update the branch in a copy builds only on the branch as origin has it, and pushes only its tip joined with the target', { skip }, async () => {
  const { service, repo, w } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  git(w.seed, 'checkout', 'main');
  fs.writeFileSync(path.join(w.seed, 'other.js'), 'module.exports = 1;\n');
  git(w.seed, 'add', '.');
  git(w.seed, 'commit', '-m', 'main moves');
  git(w.seed, 'push', 'origin', 'main');
  const before = git(w.root, '--git-dir', w.origin, 'rev-parse', 'feature');
  // The copy stands on something else than origin's tip of the branch (the clone's local branch, with unpushed work, when origin could not be read).
  const real = service.conflicts.prepare.bind(service.conflicts);
  service.conflicts.prepare = async (...args) => {
    const prepared = await real(...args);
    git(prepared.dir, 'update-ref', 'refs/remotes/pr-head/feature', prepared.target);
    return prepared;
  };
  const done = await service.call('updateBranch', { repoId: repo.id, prId: 7 });
  service.conflicts.prepare = real;
  assert.equal(done.ok, false);
  assert.match(done.error, /could not be read as it is on origin; nothing was pushed/);
  assert.equal(git(w.root, '--git-dir', w.origin, 'rev-parse', 'feature'), before, 'nothing pushed');
  assert.equal(fs.existsSync(service.conflicts.dirFor(repo, 7)), false, 'the copy is not kept');
  assert.equal(service.engine.activity.has(service.conflicts.key(repo.id, 7)), false, 'not left running');
});

test('Jenkins refusing a rebuild without saying why is still not a re-run', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  const failed = [{ name: 'jenkins', state: 'FAILED', url: 'https://ci.example.com/job/demo/job/PR-7/3/' }];
  client.checks = async () => ({ state: 'FAILED', failed, pending: [], checks: failed });
  service.engine.jenkins = { servers: () => [{ id: 'j', url: 'https://ci.example.com' }], call: async () => ({ ok: false }) };
  const done = await service.call('rerunBuild', { repoId: repo.id, prId: 7 });
  assert.equal(done.ok, false);
  assert.match(done.error, /Jenkins did not start it/);
  // A console read that throws at once is a log not read, not a failure.
  service.engine.jenkins.call = () => { throw new Error('boom'); };
  assert.equal(await service.engine.jenkinsLog(failed[0]), null);
});

test('a force-push under pushed fixes is noticed when the list is read — lost, said, on the board — without a run', { skip }, async () => {
  const { service, repo, w, notes, claude, forgeState } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { finding: f, fix } = await fixed(service, repo);
  const pushed = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(pushed.ok, true, pushed.error);
  forgeState.prs[0].headSha = fix.sha;
  service.store.setPrMeta(repo.id, { fetchedAt: null });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.fixer.watch(repo.id);
  let board = await service.call('dashboard');
  assert.deepEqual(board.fixBoard, [], 'pushed to a PR still open is no loose end');
  assert.equal(board.stats.fixes, 0);

  // The author had not pulled: amends and force-pushes. Nobody opens the workshop.
  fs.writeFileSync(path.join(w.seed, 'other.txt'), 'amended\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '--amend', '--no-edit');
  git(w.seed, 'push', '-qf', 'origin', 'HEAD:feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  service.store.setPrMeta(repo.id, { fetchedAt: null });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.fixer.watch(repo.id);
  await service.fixer.watch(repo.id);
  assert.equal(service.store.fix(fix.id).state, 'LOST', 'seen at the list read, not at the next fix');
  assert.equal(service.store.finding(f.id).closedAt, null);
  assert.equal(notes.filter((note) => /Fixes taken off PR #7/.test(note)).length, 1, 'said once');
  assert.equal(claude.runs.length, 2, 'no run spent to see it');
  board = await service.call('dashboard');
  const entry = board.fixBoard[0];
  assert.equal(entry.items[0].kind, 'lost');
  assert.equal(entry.items[0].step, 'refix-lost');
  assert.equal(entry.items[0].fixId, fix.id);
  assert.match(entry.items[0].message, /no longer on feature/);
});

test('a push under fixes still waiting is flagged when the list is read, and "Put them on the new code" replays them without pushing', { skip }, async () => {
  const { service, repo, w, notes, forgeState } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);
  const workshop = fix.workspace;
  const read = async () => {
    service.store.setPrMeta(repo.id, { fetchedAt: null });
    await service.call('refreshPrs', { repoId: repo.id });
    await service.fixer.watch(repo.id);
    return service.call('dashboard');
  };
  // The author pushes on: forward, nothing taken off.
  fs.writeFileSync(path.join(w.seed, 'more.txt'), 'more\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '-m', 'more');
  git(w.seed, 'push', '-q', 'origin', 'HEAD:feature');
  const moved = git(w.seed, 'rev-parse', 'HEAD');
  forgeState.prs[0].headSha = moved;
  let board = await read();
  let ws = service.fixer.workshopState(service.store.repo(repo.id), 7);
  assert.equal(ws.moved.rewritten, 0);
  assert.equal(ws.moved.tip, moved);
  assert.deepEqual(board.fixBoard[0].items.map((item) => [item.kind, item.step]), [['replay', 'replay'], ['waiting', 'workshop']]);
  assert.ok(!notes.some((note) => /rewritten under its fixes/.test(note)), 'a push forward is not news to be told');

  const replayed = await service.call('replayWorkshop', { repoId: repo.id, prId: 7 });
  assert.equal(replayed.ok, true, replayed.error);
  assert.equal(replayed.waiting, 1);
  assert.equal(replayed.tip, moved);
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature'), moved, 'nothing pushed');
  const now = service.store.pendingReturn(repo.id, 7)[0];
  assert.notEqual(now.sha, fix.sha, 'the fix follows to its new commit');
  assert.equal(git(workshop, 'rev-parse', 'HEAD'), now.sha);
  assert.equal(git(workshop, 'rev-parse', 'HEAD~1'), moved, 'on top of the new tip');
  board = await read();
  assert.equal(service.fixer.workshopState(service.store.repo(repo.id), 7).moved, null);
  assert.deepEqual(board.fixBoard[0].items.map((item) => item.kind), ['waiting']);

  // Then the author rewrites the branch under it: said loud, and told once.
  fs.writeFileSync(path.join(w.seed, 'more.txt'), 'amended\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '--amend', '--no-edit');
  git(w.seed, 'push', '-qf', 'origin', 'HEAD:feature');
  const rewritten = git(w.seed, 'rev-parse', 'HEAD');
  forgeState.prs[0].headSha = rewritten;
  board = await read();
  await service.fixer.watch(repo.id);
  ws = service.fixer.workshopState(service.store.repo(repo.id), 7);
  assert.equal(ws.moved.rewritten, 1);
  const item = board.fixBoard[0].items[0];
  assert.equal(item.kind, 'replay');
  assert.equal(item.loud, true);
  assert.match(item.message, /force-pushed feature/);
  assert.equal(notes.filter((note) => /rewritten under its fixes/.test(note)).length, 1);
  const again = await service.call('replayWorkshop', { repoId: repo.id, prId: 7 });
  assert.equal(again.ok, true, again.error);
  assert.equal(git(workshop, 'rev-parse', 'HEAD~1'), rewritten, 'on the rewritten tip, the dropped commit left out');
  assert.equal(fs.readFileSync(path.join(workshop, 'more.txt'), 'utf8'), 'amended\n');

  // Handed to the clone only: the board says it is not on the forge yet.
  const back = await service.call('giveBack', { repoId: repo.id, prId: 7 });
  assert.equal(back.ok, true, back.error);
  board = await read();
  assert.deepEqual(board.fixBoard[0].items.map((one) => [one.kind, one.step]), [['unpushed', 'commits']]);
  assert.equal(service.fixer.workshopState(service.store.repo(repo.id), 7).unpushed, 1);
  assert.match((await service.call('replayWorkshop', { repoId: repo.id, prId: 7 })).error, /no fixes waiting/);
});

test('where a PR\'s fixes stand: closed with fixes left, check failed, cut off, cancelled left alone, lost already written again', () => {
  const { fixStanding } = require('../electron/review-fix');
  const pr = { id: 7, state: 'OPEN', sourceBranch: 'feature' };
  const fix = (extra) => ({ id: 'x', findingId: 'f1', state: 'COMMITTED', sha: 'abc', createdAt: '2026-11-01T10:00:00Z', returnedAt: null, droppedAt: null, check: null, ...extra });
  const kinds = (args) => fixStanding({ pr, ...args }).map((item) => item.kind);
  assert.deepEqual(kinds({ fixes: [] }), []);
  assert.deepEqual(kinds({ fixes: [fix({ check: { state: 'FAILED' } })] }), ['check', 'waiting']);
  assert.deepEqual(kinds({ fixes: [fix({ check: { state: 'INTERRUPTED' } })] }), ['interrupted', 'waiting']);
  const cut = fixStanding({ pr, fixes: [fix({ state: 'FAILED', sha: null, error: 'Smart Terminal closed while this fix was running.' })] });
  assert.deepEqual(cut.map((item) => [item.kind, item.title]), [['interrupted', 'Interrupted']]);
  assert.deepEqual(kinds({ fixes: [fix({ state: 'FAILED', sha: null, error: 'Cancelled.' })] }), [], 'a cancel was meant');
  assert.deepEqual(kinds({ fixes: [fix({ state: 'FAILED', sha: null, error: 'boom' })], findingOpen: () => false }), [], 'its finding was closed since');
  // An older failure under a newer attempt is the newer one's business.
  assert.deepEqual(kinds({ fixes: [fix({ id: 'n', createdAt: '2026-11-02T10:00:00Z' }), fix({ id: 'o', state: 'FAILED', sha: null, error: 'boom' })] }), ['waiting']);
  const lost = fix({ id: 'L', state: 'LOST', returnedAt: '2026-11-01T11:00:00Z' });
  assert.deepEqual(fixStanding({ pr, fixes: [lost] }).map((item) => [item.kind, item.step, item.fixId]), [['lost', 'refix-lost', 'L']]);
  assert.deepEqual(fixStanding({ pr, fixes: [lost], running: true }).map((item) => item.step), ['workshop'], 'not while the workshop runs');
  assert.deepEqual(kinds({ fixes: [fix({ id: 'N', createdAt: '2026-11-03T10:00:00Z' }), lost] }), ['waiting'], 'written again since');
  const merged = fixStanding({ pr: { ...pr, state: 'MERGED' }, fixes: [fix({}), lost] });
  assert.deepEqual(merged.map((item) => [item.kind, item.label]), [['closed', 'Put them on a new branch…']]);
  assert.match(merged[0].title, /merged/);
  assert.deepEqual(kinds({ pr: { ...pr, state: 'MERGED' }, fixes: [fix({ returnedAt: 'x' })] }), [], 'pushed and merged: done');
  // Without a look at the branch yet, handed-back fixes are not guessed at.
  assert.deepEqual(kinds({ fixes: [fix({ returnedAt: 'x' })] }), []);
  assert.deepEqual(kinds({ fixes: [fix({ returnedAt: 'x' })], watch: { onPr: [], unpushed: ['x'] } }), ['unpushed']);
  assert.deepEqual(kinds({ fixes: [fix({ returnedAt: 'x' })], watch: { onPr: ['x'], unpushed: [] } }), [], 'on the PR: nothing left to do');
  // Taken out because it no longer fit the moved branch: said, with the run left to the person.
  const stuck = fix({ id: 'S', state: 'DROPPED', droppedAt: 'y', stuckAt: 'y', error: 'It no longer applies' });
  assert.deepEqual(fixStanding({ pr, fixes: [stuck] }).map((item) => [item.kind, item.step, item.fixId, item.label]), [['stuck', 'refix-lost', 'S', 'Write it again']]);
  assert.deepEqual(kinds({ fixes: [stuck], findingOpen: () => false }), [], 'settled another way since');
  assert.deepEqual(kinds({ fixes: [fix({ id: 'R', state: 'RUNNING', sha: null, createdAt: '2026-11-04T10:00:00Z' }), stuck] }), [], 'being written again');
  assert.deepEqual(kinds({ fixes: [fix({ id: 'D', state: 'DROPPED', droppedAt: 'y' })] }), [], 'taken out by hand is meant');
  assert.deepEqual(kinds({ fixes: [fix({ check: { state: 'FAILED' } })], watch: { moved: true, rewritten: 0 } }), ['replay', 'check', 'waiting']);
  assert.deepEqual(kinds({ fixes: [fix({ returnedAt: 'x' })], watch: { moved: true } }), [], 'moved matters only under fixes waiting');
});

test('a fix written again is told why the last one went, in one note for all three reasons', () => {
  const { FixEngine } = require('../electron/review-fix');
  const note = FixEngine.prototype.redoNote;
  const base = { sha: 'abcdef1234567', summary: 'Guarded the null.', note: 'keep the DTO' };
  const lost = note({ ...base, state: 'LOST' });
  assert.match(lost, /force-push[\s\S]*Lo que hacía: Guarded the null[\s\S]*fixed=false[\s\S]*keep the DTO/);
  assert.match(note({ ...base, state: 'DROPPED', stuckAt: 'x' }), /La rama avanzó[\s\S]*ya no aplica[\s\S]*Rehacelo sobre el código actual/);
  const red = note({ ...base, state: 'COMMITTED', check: { state: 'FAILED', output: 'x\n1 test failed' } }, { checkCommand: 'npm test' });
  assert.match(red, /no pasó el check del repositorio \(`npm test`\)[\s\S]*Lo que hacía[\s\S]*```text\nx\n1 test failed\n```[\s\S]*de forma que el check pase[\s\S]*keep the DTO/);
  assert.match(note({ ...base, state: 'COMMITTED', check: { state: 'TIMEOUT', output: '' } }, { checkCommand: '' }), /no terminara a tiempo\. Ya lo saqué[\s\S]*El check no dijo nada/);
});

test('the look at the list costs no git while the head and the fixes are what it answered, survives a restart, and never waits on the workshop', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);
  const workshop = fix.workspace;
  const key = `${repo.id}#7`;
  let runs = 0;
  const realRun = service.fixer.git.run.bind(service.fixer.git);
  service.fixer.git.run = (dir, ...rest) => {
    if (dir === workshop) runs += 1;
    return realRun(dir, ...rest);
  };
  const read = async () => {
    service.store.setPrMeta(repo.id, { fetchedAt: null });
    await service.call('refreshPrs', { repoId: repo.id });
    await service.fixer.watch(repo.id);
    await service.fixer.watch(repo.id);
  };
  fs.writeFileSync(path.join(w.seed, 'more.txt'), 'more\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '-m', 'more');
  git(w.seed, 'push', '-q', 'origin', 'HEAD:feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  await read();
  assert.equal(service.fixer.seen(repo.id, 7).moved, true);

  runs = 0;
  await service.fixer.watch(repo.id);
  assert.equal(runs, 0, 'same head, same fixes: nothing asked of git');

  // A restart: memory gone, what was seen is not.
  service.fixer.watched.clear();
  service.fixer.missed.clear();
  assert.equal(service.fixer.workshopState(service.store.repo(repo.id), 7).moved.tip, forgeState.prs[0].headSha, 'still said after a restart');
  await service.fixer.watch(repo.id);
  assert.equal(runs, 0, 'and not asked of git again');
  assert.deepEqual(service.dashboard().fixBoard[0].items.map((item) => item.kind), ['replay', 'waiting']);

  // A new head while something is queued or running in the workshop: the look neither runs beside it nor waits behind it.
  forgeState.prs[0].headSha = 'f'.repeat(40);
  service.store.upsertPr(repo.id, forgeState.prs[0]);
  let release;
  service.fixer.queues.set(key, new Promise((resolve) => { release = resolve; }));
  const seen = await service.fixer.watch(repo.id);
  assert.equal(runs, 0, 'nothing while the queue holds something');
  assert.equal(seen[0].moved, true, 'the last answer stands meanwhile');
  release();
  service.fixer.queues.delete(key);
  service.fixer.holding.set(key, 'handing fixes back');
  await service.fixer.watch(repo.id);
  assert.equal(runs, 0, 'nor while a hand-back holds the workshop');
  service.fixer.holding.delete(key);

  // A head the clone cannot reach (not on origin): looked at once, then left alone until it changes or a while passes.
  await service.fixer.watch(repo.id);
  const once = runs;
  assert.ok(once > 0);
  await service.fixer.watch(repo.id);
  await service.fixer.watch(repo.id);
  assert.equal(runs, once, 'not asked again on every read');

  // A PR with no fix left keeps nothing.
  service.store.setPref(`fix-watch:${repo.id}#99`, '{}');
  await service.fixer.watch(repo.id);
  assert.equal(service.store.pref(`fix-watch:${repo.id}#99`), null);
  assert.ok(service.store.pref(`fix-watch:${key}`));
});

test('the author resetting the branch back under waiting fixes is "moved" too, and replaying leaves the dropped commit out', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);
  const workshop = fix.workspace;
  const read = async () => {
    service.store.setPrMeta(repo.id, { fetchedAt: null });
    await service.call('refreshPrs', { repoId: repo.id });
    await service.fixer.watch(repo.id);
  };
  fs.writeFileSync(path.join(w.seed, 'more.txt'), 'more\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '-m', 'more');
  git(w.seed, 'push', '-q', 'origin', 'HEAD:feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  await read();
  assert.equal((await service.call('replayWorkshop', { repoId: repo.id, prId: 7 })).ok, true);
  await read();
  assert.equal(service.fixer.seen(repo.id, 7)?.moved ?? false, false, 'on the tip now');

  // The author takes "more" off again: the tip is now under the workshop's head.
  git(w.seed, 'reset', '-q', '--hard', 'HEAD~1');
  git(w.seed, 'push', '-qf', 'origin', 'HEAD:feature');
  const back = git(w.seed, 'rev-parse', 'HEAD');
  forgeState.prs[0].headSha = back;
  await read();
  const seen = service.fixer.seen(repo.id, 7);
  assert.equal(seen.moved, true, 'a reset back is a move: handing back would push "more" again');
  assert.equal(seen.rewritten, 1);
  assert.equal(service.dashboard().fixBoard[0].items[0].kind, 'replay');
  assert.equal((await service.call('replayWorkshop', { repoId: repo.id, prId: 7 })).ok, true);
  assert.equal(git(workshop, 'rev-parse', 'HEAD~1'), back);
  assert.equal(fs.existsSync(path.join(workshop, 'more.txt')), false, 'the dropped commit is left out');
});

test('a fix that no longer applies on the moved branch is taken out and said, and written again only when asked', { skip }, async () => {
  const { service, repo, w, claude, forgeState } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n'), writes('function add(a, b) {\n  return a + b; // again\n}\n')]);
  const { finding: f, fix } = await fixed(service, repo);
  // The author rewrites the same line another way.
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a * b;\n}\n');
  git(w.seed, 'commit', '-qam', 'times');
  git(w.seed, 'push', '-q', 'origin', 'HEAD:feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  service.store.setPrMeta(repo.id, { fetchedAt: null });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.fixer.watch(repo.id);
  const before = claude.runs.length;
  const replayed = await service.call('replayWorkshop', { repoId: repo.id, prId: 7 });
  assert.equal(replayed.ok, true, replayed.error);
  assert.deepEqual(replayed.stuck.map((one) => one.id), [fix.id]);
  assert.equal(replayed.waiting, 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(claude.runs.length, before, 'no run started by itself');
  assert.equal(service.fixer.running().length, 0);
  assert.equal(service.store.finding(f.id).closedAt, null, 'its finding is open again');
  const item = service.dashboard().fixBoard[0].items[0];
  assert.deepEqual([item.kind, item.step, item.fixId], ['stuck', 'refix-lost', fix.id]);
  // Asked: written again, told why.
  const again = await service.call('refixLost', { fixId: fix.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(claude.runs.length, before + 1);
  assert.match(claude.runs.at(-1).prompt, /ya no aplica encima/);
  assert.equal(service.dashboard().fixBoard[0].items.map((one) => one.kind).includes('stuck'), false, 'written again: no longer a loose end');
  assert.match((await service.call('refixLost', { fixId: fix.id })).error, /written again since/);
});

test('a refusal that still stands is the merge gate on the PR screen and the board: "ready" is not said beside "Not merged"', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.engine.loadPr(repo.id, 7);
  const client = service.engine.forge.of(repo);
  client.merge = async () => { throw Object.assign(new Error('Changes were requested.'), { reason: 'changes-requested' }); };
  const out = await service.call('merge', { repoId: repo.id, prId: 7 });
  assert.equal(out.refusal.reason, 'changes-requested');
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.deepEqual([view.mergeGate.source, view.mergeGate.held], ['hold', true]);
  assert.equal(view.mergeBlocker, view.mergeRefusal.message, 'the refusal, before "not reviewed"');
  assert.equal((await service.call('dashboard')).rows[0].mergeBlocker, view.mergeBlocker, 'the board says the same');
});
