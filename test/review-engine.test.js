'use strict';

/*
 * The reviewer end to end on real git repositories in a temporary folder, with
 * a fake forge and a fake Claude runner (see review-engine-helpers.js):
 * reviews, publishing, the first fixes, merging, the database. It needs
 * `node:sqlite`, which arrived in Node 22; on an older Node these tests say so
 * and skip.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { sqlite, skip, git, setup, finding, until, fixed } = require('./review-engine-helpers');

test('a review: planned from the diff, read-only, findings stored, body rendered', { skip }, async () => {
  const { service, claude, repo, forgeState, notes } = setup([async () => ({ structured: { summary: 'One real bug.', findings: [finding()] } })]);
  const call = (name, args) => service.call(name, args);
  const listed = await call('refreshPrs', { repoId: repo.id });
  assert.equal(listed.ok, true, listed.error);
  assert.equal(notes.length, 0, 'a repository\'s first sweep announces nothing');
  const outcome = await call('review', { repoId: repo.id, prId: 7 });
  assert.equal(outcome.ok, true, outcome.error);
  const run = claude.runs[0];
  assert.equal(run.kind, 'review');
  assert.equal(run.model, 'haiku', 'one file, two lines: a light review');
  assert.deepEqual(run.disallowedTools, ['Edit', 'Write', 'WebFetch', 'WebSearch', 'Bash(git *--output*)', 'Bash(git grep *)']);
  assert.match(run.prompt, /Rango del diff: origin\/main\.\.\.origin\/feature/);
  const view = (await call('pr', { repoId: repo.id, prId: 7 }));
  assert.equal(view.ok, true, view.error);
  assert.equal(view.findings.length, 1);
  assert.equal(view.review.status, 'DONE');
  assert.match(view.review.body, /### Code review\n\nOne real bug\.\n\nEncontré 1 problema/);
  assert.match(view.mergeBlocker, /1 finding/);
  const board = await call('dashboard');
  assert.deepEqual(board.rows[0].flags, ['TO_PUBLISH']);
  assert.equal(forgeState.posted.length, 0, 'nothing is published by a review');
});

test('a run that used no tool did not read the diff, and is failed rather than saved', { skip }, async () => {
  const { service, repo } = setup([async () => ({ toolUses: 0, text: 'I cannot access the diff.', structured: { summary: 'x', findings: [] } })]);
  await service.call('refreshPrs', { repoId: repo.id });
  const outcome = await service.call('review', { repoId: repo.id, prId: 7 });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /without opening the diff/);
  assert.equal(service.store.reviewsFor(repo.id, 7)[0].status, 'FAILED');
  assert.equal((await service.call('rerunCheck', { repoId: repo.id, prId: 7 })).existing, null, 'a failed review does not warn a rerun');
});

test('the second review looks only at what is new, and rules on what it left open', { skip }, async () => {
  const { service, repo, w, forgeState, claude } = setup([
    async () => ({ structured: { summary: 'first', findings: [finding(), finding({ line: 1, title: 'naming', severity: 'minor', category: 'CONVENTION' })] } }),
    async (options) => {
      const ids = [...options.prompt.matchAll(/- id: (\S+)/g)].map((m) => m[1]);
      return { structured: { summary: 'second', findings: [], carried: [{ id: ids[0], verdict: 'FIXED', evidence: 'now a + b' }] } };
    },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git(w.seed, 'commit', '-am', 'fix');
  git(w.seed, 'push', 'origin', 'feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  service.store.setPrMeta(repo.id, { fetchedAt: null });
  await service.call('refreshPrs', { repoId: repo.id });
  const second = await service.call('review', { repoId: repo.id, prId: 7 });
  assert.equal(second.ok, true, second.error);
  assert.match(claude.runs[1].prompt, new RegExp(`Commits nuevos a revisar: ${w.head}\\.\\.`));
  const reviews = service.store.reviewsFor(repo.id, 7);
  assert.equal(reviews[0].sinceSha, w.head);
  const carried = service.store.findingsForReview(reviews[0].id);
  assert.deepEqual(carried.map((f) => f.title), ['naming'], 'the one it did not rule on is carried forward, open');
  const fixed = service.store.findingsForReview(reviews[1].id);
  assert.deepEqual(fixed.map((f) => [f.title, f.resolution]), [['add subtracts', 'RESOLVED']]);
  assert.match(reviews[0].body, /1 observación\(es\) anterior\(es\) sin resolver/);
});

test('publishing, the thread, a reply detected, drafted and published, and verification', { skip }, async () => {
  const { service, repo, forgeState, claude, notes } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async () => ({ text: 'You are right, thanks.' }),
    async (options) => {
      const id = /id=(\S+)/.exec(options.prompt)[1];
      assert.match(options.prompt, /↳ RESPUESTA de Ana: fixed it/);
      return { structured: { summary: 'checked', mergeable: true, items: [{ id, resolution: 'WONT_FIX', evidence: 'explained' }] } };
    },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const published = await service.call('publishAll', { repoId: repo.id, prId: 7 });
  assert.equal(published.published, 1, JSON.stringify(published));
  assert.match(forgeState.posted[0].body, /^_bug_ · \*\*add subtracts\*\*[\s\S]*Cómo se resolvería/);
  assert.equal(forgeState.posted[0].inlineLine, 2);
  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.review.publishedUrl, 'https://example.test/100', 'the last inline comment makes the review published');
  assert.ok(view.comments.find((c) => c.commentId === '100').ours);

  forgeState.comments.push({ commentId: '900', author: 'Ana', body: 'fixed it', inlinePath: 'app.js', inlineLine: 2, deleted: false, createdOn: new Date(Date.now() + 1e6).toISOString(), parentId: '100' });
  await service.call('loadPr', { repoId: repo.id, prId: 7 });
  assert.ok(notes.some((n) => /They replied/.test(n)));
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.threads[0].state, 'NEEDS_ANSWER');
  const draft = view.replies[0];
  assert.equal((await service.call('draftReply', { replyId: draft.id })).ok, true);
  assert.equal(claude.runs[1].kind, 'reply');
  const answered = await service.call('publishReply', { replyId: draft.id });
  assert.equal(answered.ok, true, answered.error);
  assert.equal(forgeState.posted[1].parentId, '900');
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.threads[0].state, 'UNVERIFIED');
  assert.equal(view.replies.filter((r) => r.status !== 'PUBLISHED').length, 0, 'our own answer is not a reply waiting for an answer');

  assert.equal(view.mergeBlocker, 'No new commits since the review.', 'we asked for something and no commit arrived');

  const verified = await service.call('verify', { repoId: repo.id, prId: 7 });
  assert.equal(verified.ok, true, verified.error);
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.findings[0].resolution, 'WONT_FIX');
  assert.equal(view.threads[0].state, 'OK');
  assert.equal(view.mergeBlocker, null, 'the one thing asked for was verified as settled: no commit is owed for it');
});

test('a fix: written in the workshop, committed by the tool, the finding closed, the thread told, handed back, pushed', { skip }, async () => {
  const { service, repo, w, forgeState, claude, notes } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async (options) => {
      assert.equal(options.kind, 'fix');
      assert.ok(options.disallowedTools.includes('Bash(git push*)'));
      assert.notEqual(options.cwd, w.clone, 'never in the person\'s clone');
      assert.equal(git(options.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
      return { structured: { fixed: true, summary: 'Put the plus back.', files: ['app.js'] } };
    },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const fixed = await service.call('fix', { findingId: f.id });
  assert.equal(fixed.ok, true, fixed.error);
  assert.equal(fixed.fix.state, 'COMMITTED');
  const workshop = fixed.fix.workspace;
  assert.match(git(workshop, 'log', '-1', '--format=%B'), /^fix: add subtracts\n\nPut the plus back\.\n\nHallazgo blocker en app\.js:2/);
  // The clone is exactly as it was: on main, clean, and with no local feature branch yet.
  assert.equal(git(w.clone, 'status', '--porcelain'), '');
  assert.equal(git(w.clone, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.throws(() => git(w.clone, 'rev-parse', '--verify', '--quiet', 'refs/heads/feature'));
  const after = service.store.finding(f.id);
  assert.ok(after.closedAt);
  assert.equal(after.resolution, 'RESOLVED');
  assert.match(after.resolutionNote, /^Arreglado por la review en el commit [0-9a-f]{7}\. Put the plus back\./);
  assert.match(forgeState.posted[0].body, /^\*\*add subtracts\*\*\n\n✅ \*\*Arreglado\*\*[\s\S]*Todavía no está en la rama/, 'an unpublished finding is announced on its own, anchored');
  assert.ok(notes.some((n) => /Fix ready/.test(n)));
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.workshop.pendingReturn, 1);
  assert.equal(view.replies.length, 0, 'the fix\'s own notice is not taken for a reply');

  // The clone has main checked out, so the feature branch can be updated from the workshop.
  const given = await service.call('giveBack', { repoId: repo.id, prId: 7 });
  assert.equal(given.ok, true, given.error);
  assert.equal(git(w.clone, 'rev-parse', 'refs/heads/feature'), git(workshop, 'rev-parse', 'HEAD'));
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 0);
  const refused = await service.call('discardWorkshop', { repoId: repo.id, prId: 7 });
  assert.equal(refused.ok, true, 'nothing left to hand back, so it can go');

  const commits = await service.call('commits', { repoId: repo.id, prId: 7 });
  assert.equal(commits.local.length, 1, 'one commit in the clone that origin does not have');
  const pushed = await service.call('push', { repoId: repo.id, prId: 7 });
  assert.equal(pushed.ok, true, pushed.error);
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature'), git(w.clone, 'rev-parse', 'refs/heads/feature'));
});

test('handing back with push puts the fix on origin in one go, and a refused push says so', { skip }, async () => {
  const { service, repo, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ title: 'second', line: 2 })] } }),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'one\n'); return { structured: { fixed: true, summary: 'one' } }; },
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'two\n'); return { structured: { fixed: true, summary: 'two' } }; },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [a, b] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const first = (await service.call('fix', { findingId: a.id })).fix;
  await service.call('fix', { findingId: b.id });

  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, upToFixId: first.id, push: true });
  assert.equal(given.ok, true, given.error);
  assert.deepEqual(given.pushed, { ok: true });
  assert.equal(given.left, 1);
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature'), first.sha, 'the chosen commit is on origin, the other is not');

  // Someone pushed to the branch meanwhile: the rest is replayed on top of it and still reaches origin.
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-other-'));
  git(other, 'clone', w.origin, '.');
  git(other, 'checkout', 'feature');
  fs.writeFileSync(path.join(other, 'other.txt'), 'x\n');
  git(other, 'add', '-A');
  git(other, '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-m', 'meanwhile');
  git(other, 'push', 'origin', 'feature');
  const theirs = git(other, 'rev-parse', 'HEAD');
  const rest = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(rest.ok, true, rest.error);
  assert.deepEqual(rest.pushed, { ok: true });
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature~1'), theirs, 'on top of what was pushed meanwhile');
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 0);

  // Without push, nothing leaves the machine — as before.
  assert.equal((await service.call('giveBack', { repoId: repo.id, prId: 7 })).ok, false, 'nothing left to hand back');
});

test('pushing to the PR with the branch checked out in the clone goes straight from the workshop to origin', { skip }, async () => {
  const { service, repo, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'x\n'); return { structured: { fixed: true, summary: 'x' } }; },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  // Checked out in a worktree of the clone, the way people keep one per branch.
  const tree = path.join(w.root, 'feature-tree');
  git(w.clone, 'worktree', 'add', tree, 'feature');
  const cloneBefore = git(w.clone, 'rev-parse', 'refs/heads/feature');
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const fix = (await service.call('fix', { findingId: f.id })).fix;
  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(given.ok, true, given.error);
  assert.deepEqual(given.pushed, { ok: true, direct: true });
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature'), fix.sha, 'on the PR');
  assert.equal(git(w.clone, 'rev-parse', 'refs/heads/feature'), cloneBefore, 'the clone is left as it was');
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 0);
});

test('when the branch moved after the fixes were written, they are replayed on the new tip and pushed', { skip }, async () => {
  const { service, repo, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n'); return { structured: { fixed: true, summary: 'plus' } }; },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const fix = (await service.call('fix', { findingId: f.id })).fix;

  // The author pushes another file meanwhile.
  git(w.seed, 'pull', '-q', 'origin', 'feature');
  fs.writeFileSync(path.join(w.seed, 'other.txt'), 'theirs\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-m', 'meanwhile');
  git(w.seed, 'push', 'origin', 'HEAD:feature');
  const theirs = git(w.seed, 'rev-parse', 'HEAD');

  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(given.ok, true, given.error);
  assert.deepEqual(given.pushed, { ok: true });
  const tip = git(w.origin, 'rev-parse', 'refs/heads/feature');
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature~1'), theirs, 'on top of what the author pushed');
  const moved = service.store.fix(fix.id);
  assert.notEqual(moved.sha, fix.sha, 'replayed, so a new id');
  assert.equal(moved.sha, tip, 'and the fix knows it');
});

test('a fix that no longer applies on the moved branch is taken out and named, the others still go, and it is written again only when asked', { skip }, async () => {
  const { service, repo, w, claude } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ file: 'b.js', line: 1, title: 'b missing' })] } }),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'ours\n'); return { structured: { fixed: true, summary: 'ours' } }; },
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'b.js'), 'b\n'); return { structured: { fixed: true, summary: 'b' } }; },
    // The one that no longer fits, written again on the new code when asked — told why.
    async (options) => {
      assert.match(options.prompt, /La rama avanzó[\s\S]*ya no aplica encima/);
      assert.equal(fs.readFileSync(path.join(options.cwd, 'app.js'), 'utf8'), 'theirs\n', 'on the author\'s code');
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'theirs, fixed\n');
      return { structured: { fixed: true, summary: 'again' } };
    },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [one, two] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const first = (await service.call('fix', { findingId: one.id })).fix;
  const second = (await service.call('fix', { findingId: two.id })).fix;

  git(w.seed, 'pull', '-q', 'origin', 'feature');
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'theirs\n');
  git(w.seed, 'commit', '-am', 'same line');
  git(w.seed, 'push', 'origin', 'HEAD:feature');
  const theirs = git(w.origin, 'rev-parse', 'refs/heads/feature');

  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(given.ok, true, given.error);
  assert.equal(given.count, 1, 'the one that applies went');
  assert.deepEqual(given.stuck.map((fix) => [fix.id, fix.findingId]), [[first.id, one.id]]);
  assert.equal(given.redoing, undefined, 'nothing is rewritten by itself');
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature~1'), theirs, 'on top of what the author pushed');
  assert.equal(git(w.origin, 'show', 'refs/heads/feature:b.js'), 'b');
  const stuck = service.store.fix(first.id);
  assert.equal(stuck.state, 'DROPPED');
  assert.ok(stuck.stuckAt);
  assert.match(stuck.error, /no longer applies/);
  assert.ok(service.store.fix(second.id).returnedAt);

  // A hand-back spends no run of its own: the stuck one waits for "Write it again".
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(claude.runs.length, 3, 'no run started by the hand-back');
  assert.equal(service.fixer.running().length, 0);
  assert.equal(service.store.finding(one.id).closedAt, null, 'its finding is open again');
  // Asked: written again on the new code.
  const again = await service.call('refixLost', { fixId: first.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(claude.runs.length, 4);
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 1, 'the new one waits to be handed back');
});

test('a fix on another finding catches the workshop up, and a waiting fix that no longer applies is taken out, not rewritten by itself', { skip }, async () => {
  const { service, repo, w, claude } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ file: 'b.js', line: 1, title: 'b missing' })] } }),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'ours\n'); return { structured: { fixed: true, summary: 'ours' } }; },
    async (options) => {
      assert.equal(fs.readFileSync(path.join(options.cwd, 'app.js'), 'utf8'), 'theirs\n', 'written on the author\'s new code, without the stuck fix');
      fs.writeFileSync(path.join(options.cwd, 'b.js'), 'b\n');
      return { structured: { fixed: true, summary: 'b' } };
    },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [one, two] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const first = (await service.call('fix', { findingId: one.id })).fix;

  git(w.seed, 'pull', '-q', 'origin', 'feature');
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'theirs\n');
  git(w.seed, 'commit', '-am', 'same line');
  git(w.seed, 'push', 'origin', 'HEAD:feature');

  const second = (await service.call('fix', { findingId: two.id })).fix;
  assert.equal(second.state, 'COMMITTED');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(claude.runs.length, 3, 'only the fix that was asked for ran');
  assert.equal(service.fixer.running().length, 0);
  const stuck = service.store.fix(first.id);
  assert.equal(stuck.state, 'DROPPED');
  assert.ok(stuck.stuckAt);
  assert.equal(service.store.finding(one.id).closedAt, null, 'its finding is open again');
  assert.ok(service.dashboard().fixBoard[0].items.some((item) => item.kind === 'stuck' && item.fixId === first.id), 'named on the board with "Write it again"');
});

test('a fix that was a merge is replayed by its first parent, and not at all when the tip already has what it merged', { skip }, async () => {
  const { service, repo, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async (options) => {
      // The fix merges another branch — which brings that branch's commits with it.
      git(options.cwd, 'fetch', '-q', 'origin', '+refs/remotes/origin/other:refs/remotes/origin/other');
      git(options.cwd, 'merge', '--no-ff', '--no-edit', 'origin/other');
      return { structured: { fixed: true, summary: 'merged other' } };
    },
  ]);
  // Another branch, with a commit of its own.
  git(w.seed, 'checkout', '-q', '-b', 'other', 'origin/main');
  fs.writeFileSync(path.join(w.seed, 'other.txt'), 'other\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-qm', 'from other');
  git(w.seed, 'push', '-q', 'origin', 'other');
  git(w.clone, 'fetch', '-q', 'origin');
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const fix = (await service.call('fix', { findingId: f.id })).fix;
  assert.equal(fix.state, 'COMMITTED', fix.error);

  // The author merges the same branch themselves, and pushes.
  git(w.seed, 'checkout', '-q', 'feature');
  git(w.seed, 'pull', '-q', 'origin', 'feature');
  git(w.seed, 'merge', '-q', '--no-ff', '--no-edit', 'other');
  git(w.seed, 'push', '-q', 'origin', 'HEAD:feature');
  const theirs = git(w.origin, 'rev-parse', 'refs/heads/feature');

  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(given.ok, true, given.error);
  assert.equal(given.already, 1, 'the tip has it already');
  assert.equal(given.count, 0);
  assert.equal(given.stuck.length, 0, 'never cherry-picked the merged branch\'s commits one by one');
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature'), theirs, 'nothing to push');
  assert.ok(service.store.fix(fix.id).returnedAt, 'counted as delivered');
});

test('a fix runs on the newest tip: the fixes waiting are replayed first, and it is told the head and what else is open', { skip }, async () => {
  const { service, repo, w, claude } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ file: 'b.js', line: 1, title: 'b missing' })] } }),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'b.js'), 'b\n'); return { structured: { fixed: true, summary: 'b' } }; },
    async (options) => {
      assert.equal(fs.readFileSync(path.join(options.cwd, 'other.txt'), 'utf8'), 'theirs\n', 'the author\'s new commit is in the workshop');
      assert.equal(fs.readFileSync(path.join(options.cwd, 'b.js'), 'utf8'), 'b\n', 'and the fix waiting is on top of it');
      assert.match(options.prompt, /al día con el último commit del PR/);
      assert.match(options.prompt, /ALCANCE: MEJORA/);
      assert.match(options.prompt, /INSTRUCCIONES PARA TODOS LOS ARREGLOS DE ESTE PR[\s\S]*usá el lock del tenant/);
      assert.equal(options.model, 'opus');
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
      return { structured: { fixed: true, summary: 'plus', alternatives: 'Could have rewritten add.' } };
    },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [one, two] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  await service.call('fix', { findingId: two.id });

  git(w.seed, 'pull', '-q', 'origin', 'feature');
  fs.writeFileSync(path.join(w.seed, 'other.txt'), 'theirs\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-qm', 'meanwhile');
  git(w.seed, 'push', '-q', 'origin', 'HEAD:feature');

  assert.equal((await service.call('setWorkshopBrief', { repoId: repo.id, prId: 7, text: 'usá el lock del tenant' })).ok, true);
  const preview = await service.call('previewFix', { findingId: one.id, depth: 'IMPROVE' });
  assert.doesNotMatch(preview.prompt, /b missing/, 'a finding already fixed is not offered as open');
  assert.match(preview.prompt, /ALCANCE: MEJORA/);
  const fixed = await service.call('fix', { findingId: one.id, depth: 'IMPROVE' });
  assert.equal(fixed.ok, true, fixed.error);
  assert.equal(fixed.fix.depth, 'IMPROVE');
  assert.equal(fixed.fix.alternatives, 'Could have rewritten add.');
  assert.ok(fixed.fix.log.some((line) => /Committed/.test(line)), 'what it did is kept');
  assert.match(fixed.fix.prompt, /ALCANCE: MEJORA/);
  assert.equal(claude.runs.length, 3);
});

test('a prompt edited by hand is sent as it is, and a task typed into the workshop is fixed without a word on the PR', { skip }, async () => {
  const { service, repo, forgeState } = setup([
    async () => ({ structured: { summary: 's', findings: [] } }),
    async (options) => {
      assert.match(options.prompt, /^MI PROPIO PROMPT/);
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'by hand\n');
      return { structured: { fixed: true, summary: 'done by hand' } };
    },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const posted = forgeState.posted.length;
  const task = await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Renombrá add a sum', filePath: 'app.js' });
  assert.equal(task.ok, true, task.error);
  assert.equal(task.finding.askedBy, 'you');
  const preview = await service.call('previewFix', { findingId: task.finding.id });
  assert.match(preview.prompt, /LO QUE TE PIDIERON \(lo escribió a mano/);
  const fixed = await service.call('fix', { findingId: task.finding.id, prompt: 'MI PROPIO PROMPT: hacelo así.' });
  assert.equal(fixed.ok, true, fixed.error);
  assert.equal(fixed.fix.state, 'COMMITTED');
  assert.equal(forgeState.posted.length, posted, 'nothing said on the pull request');
});

test('handing back refuses when the clone has the branch checked out, and says so', { skip }, async () => {
  const { service, repo, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'app.js'), 'x\n'); return { structured: { fixed: true, summary: 'x' } }; },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  git(w.clone, 'checkout', 'feature');
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  await service.call('fix', { findingId: f.id });
  const given = await service.call('giveBack', { repoId: repo.id, prId: 7 });
  assert.equal(given.ok, false);
  assert.match(given.error, /Your clone has "feature" checked out[\s\S]*Push to the PR/);
  const discard = await service.call('discardWorkshop', { repoId: repo.id, prId: 7 });
  assert.equal(discard.ok, false);
  assert.match(discard.error, /have not been handed back/);
});

test('someone else\'s comment is adopted, fixed, and answered in their own thread', { skip }, async () => {
  const { service, repo, forgeState } = setup([
    async () => ({ structured: { summary: 's', findings: [] } }),
    async (options) => {
      assert.match(options.prompt, /Lo pidió: Bo/);
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'renamed\n');
      return { structured: { fixed: true, summary: 'Renamed.' } };
    },
  ]);
  forgeState.comments.push({ commentId: '555', author: 'Bo', body: 'Please rename add\nit is confusing', inlinePath: 'app.js', inlineLine: 1, deleted: false, createdOn: '2026-09-03T00:00:00Z', parentId: null });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.deepEqual(view.foreign.map((r) => r.commentId), ['555']);
  const adopted = await service.call('adopt', { repoId: repo.id, prId: 7, commentId: '555' });
  assert.equal(adopted.finding.askedBy, 'Bo');
  assert.equal(adopted.finding.title, 'Please rename add');
  assert.equal((await service.call('adopt', { repoId: repo.id, prId: 7, commentId: '555' })).finding.id, adopted.finding.id, 'adopting twice is the same finding');
  const fixed = await service.call('fix', { findingId: adopted.finding.id });
  assert.equal(fixed.ok, true, fixed.error);
  assert.equal(forgeState.posted[0].parentId, '555', 'the answer hangs from their comment');
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.foreign[0].adoptedFindingId, adopted.finding.id);
  // A rerun replaces what the review found, never what somebody asked for.
  service.store.replaceFindings(service.store.latestDone(repo.id, 7).id, repo.id, 7, []);
  assert.ok(service.store.finding(adopted.finding.id));
});

test('requests from others count towards the readiness like ours, and are shown with an email', { skip }, async () => {
  const { service, repo, forgeState, w } = setup([async () => ({ structured: { summary: 's', findings: [] } })]);
  // Tomás commits in this repository; the forge only knows him by his display name, written without the accent.
  git(w.clone, 'checkout', '-b', 'side');
  fs.writeFileSync(path.join(w.clone, 'side.txt'), 'x\n');
  git(w.clone, 'add', '-A');
  git(w.clone, 'commit', '--author=Tomas Rivero <tomas@example.com>', '-m', 'side');
  git(w.clone, 'checkout', 'main');
  forgeState.comments.push({ commentId: '601', author: 'Tomás Rivero', body: 'stock is 0 for services', inlinePath: 'app.js', inlineLine: 2, deleted: false, createdOn: '2026-10-16T00:00:00Z', parentId: null });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });

  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  const item = view.readiness.items.find((entry) => entry.key === 'foreign');
  assert.ok(item, 'the request is in the readiness');
  assert.equal(item.done, false);
  assert.equal(item.weight, 3, 'weighed like a published comment of ours');
  assert.match(item.label, /Tomás Rivero/);

  for (let i = 0; i < 50 && !view.people['Tomás Rivero']; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    view = await service.call('pr', { repoId: repo.id, prId: 7 });
  }
  assert.equal(view.people['Tomás Rivero'], 'tomas@example.com', 'found in the history, accents aside');

  const closed = await service.call('closeRequest', { repoId: repo.id, prId: 7, commentId: '601' });
  assert.equal(closed.ok, true, closed.error);
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.foreign[0].closed, true);
  assert.equal(view.readiness.items.find((entry) => entry.key === 'foreign').done, true);
  assert.equal(view.readiness.items.filter((entry) => entry.key === 'finding').length, 0, 'counted once, as a request, not again as a finding');

  await service.call('closeRequest', { repoId: repo.id, prId: 7, commentId: '601', closed: false });
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.foreign[0].closed, false, 'and reopened');
});

test('a Teams address for somebody wins over the one in the history', { skip }, async () => {
  const { service, repo, forgeState } = setup([async () => ({ structured: { summary: 's', findings: [] } })]);
  const asked = [];
  service.personAddress = (handle) => { asked.push(handle); return handle.endsWith(':Bo') ? 'bo@teams.example' : null; };
  forgeState.comments.push({ commentId: '602', author: 'Bo', body: 'hm', inlinePath: 'app.js', inlineLine: 1, deleted: false, createdOn: '2026-10-16T00:00:00Z', parentId: null });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.people.Bo, 'bo@teams.example');
  assert.ok(asked.includes('github:Bo'));
});

test('stances, decline and merge go to the forge and are remembered', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  service.store.setPref('me.author', 'Reviewer');
  await service.call('approve', { repoId: repo.id, prId: 7 });
  assert.deepEqual(service.store.approvals(repo.id, 7).map((a) => [a.who, a.state, a.byUs]), [['Reviewer', 'APPROVED', true]]);
  await service.call('undoRequestChanges', { repoId: repo.id, prId: 7 });
  assert.equal(service.store.approvals(repo.id, 7).length, 0);
  assert.equal((await service.call('decline', { repoId: repo.id, prId: 7, reason: '  ' })).ok, false, 'a decline needs a reason');
  const merged = await service.call('merge', { repoId: repo.id, prId: 7, strategy: 'SQUASH' });
  assert.equal(merged.ok, true, merged.error);
  assert.deepEqual(forgeState.calls, ['approve', 'undoRequestChanges', 'merge:SQUASH']);
  assert.equal(service.store.pr(repo.id, 7).state, 'MERGED');
  assert.equal(service.store.pref('merge.strategy'), 'SQUASH');
});

test('a merge asks the forge first: merged meanwhile, new commits, a red build, and a timeout that did merge', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const live = forgeState.prs[0];
  const client = service.engine.forge.of(repo);

  // New commits since it was loaded: nothing is merged, the board takes the new head, and the reason is kept for the view.
  live.headSha = 'f'.repeat(40);
  let out = await service.call('merge', { repoId: repo.id, prId: 7 });
  assert.equal(out.ok, false);
  assert.equal(out.refusal.reason, 'head-moved');
  assert.match(out.error, /new commits/);
  assert.equal(service.store.pr(repo.id, 7).headSha, live.headSha);
  assert.ok(!forgeState.calls.some((call) => call.startsWith('merge')), 'the forge was not asked to merge');
  // Said about the head the board now has, so it shows until somebody looks; a newer head makes it stale.
  assert.equal(service.engine.mergeRefusal(repo.id, 7).reason, 'head-moved');
  service.store.upsertPr(repo.id, { ...service.store.pr(repo.id, 7), headSha: 'e'.repeat(40) });
  assert.equal(service.engine.mergeRefusal(repo.id, 7), null);
  service.store.upsertPr(repo.id, { ...service.store.pr(repo.id, 7), headSha: live.headSha });

  // A red build stops it, with what failed; "merge anyway" goes on past it.
  client.checks = async () => ({ state: 'FAILED', failed: [{ name: 'ci/test', url: 'https://ci/1' }], pending: [], checks: [] });
  out = await service.call('merge', { repoId: repo.id, prId: 7 });
  assert.equal(out.refusal.reason, 'checks-failed');
  assert.match(out.error, /ci\/test/);
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.mergeRefusal.reason, 'checks-failed', 'the panel sees why');
  assert.deepEqual(view.mergeRefusal.checks.map((one) => one.name), ['ci/test']);
  // The author is told why, with what failed, from you.
  const sent = [];
  service.deliver = async (message) => { sent.push(message); return { ok: true }; };
  assert.equal((await service.call('tellMergeRefusal', { repoId: repo.id, prId: 7 })).person.ok, true);
  assert.equal(sent[0].voice, 'me');
  assert.match(sent[0].body, /intenté mergear `feature` \(#7\) en `main` y no se pudo[\s\S]*El build falló en \w{7}: ci\/test\.[\s\S]*• ci\/test — https:\/\/ci\/1[\s\S]*Mirá el build/);
  assert.ok(!/The build failed/.test(sent[0].body), 'the reason in the author\'s language, not the panel\'s English');

  // The forge refuses with a reason: it is carried to the panel.
  const merge = client.merge;
  client.merge = async () => { throw Object.assign(new Error('The branch is behind.'), { reason: 'behind' }); };
  out = await service.call('merge', { repoId: repo.id, prId: 7, ignoreChecks: true });
  assert.equal(out.refusal.reason, 'behind');

  // The merge call fails (a timeout), but the forge says it is merged: that is a merge.
  client.merge = async () => { live.state = 'MERGED'; throw new Error('network timeout'); };
  out = await service.call('merge', { repoId: repo.id, prId: 7, ignoreChecks: true });
  assert.equal(out.ok, true, out.error);
  assert.equal(service.store.pr(repo.id, 7).state, 'MERGED');
  assert.equal(service.engine.mergeRefusal(repo.id, 7), null);
  client.merge = merge;
});

test('a merge takes the head the card showed: a refresh between looking and pressing merges nothing new', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const live = forgeState.prs[0];
  const seen = service.store.pr(repo.id, 7).headSha;
  const client = service.engine.forge.of(repo);
  const sent = [];
  const merge = client.merge;
  client.merge = async (prId, options) => { sent.push(options.headSha); return merge(prId, options); };
  // Somebody pushes, and the background refresh takes the new head before Merge is pressed: board and forge agree on it.
  live.headSha = 'f'.repeat(40);
  await service.call('refreshPrs', { repoId: repo.id });
  assert.equal(service.store.pr(repo.id, 7).headSha, live.headSha);
  let out = await service.call('merge', { repoId: repo.id, prId: 7, headSha: seen });
  assert.equal(out.ok, false);
  assert.equal(out.refusal.reason, 'head-moved');
  assert.match(out.error, /New commits arrived .* since you looked .*Review them first/);
  assert.ok(!forgeState.calls.some((call) => call.startsWith('merge')), 'the forge was not asked to merge');
  // Pushed between pressing and the forge being asked: still the head looked at, not the one the forge has.
  live.headSha = 'e'.repeat(40);
  out = await service.call('merge', { repoId: repo.id, prId: 7, headSha: 'f'.repeat(40) });
  assert.equal(out.refusal.reason, 'head-moved');
  assert.match(out.error, /since you looked \(fffffff → eeeeeee\)/);
  // Opened again on the head that is there now (a short sha is the same commit): that one is merged, and only it is sent.
  out = await service.call('merge', { repoId: repo.id, prId: 7, headSha: 'eeeeeee', ignoreChecks: true });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(sent, ['e'.repeat(40)]);
});

test('Bitbucket takes no expected head: a merge whose head it could not confirm is not done', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const seen = service.store.pr(repo.id, 7).headSha;
  const stored = service.engine.requireRepo(repo.id);
  service.engine.requireRepo = () => ({ ...stored, provider: 'BITBUCKET' });
  const client = service.engine.forge.of(repo);
  const get = client.get;
  client.get = async () => { throw new Error('503'); };
  const out = await service.call('merge', { repoId: repo.id, prId: 7, headSha: seen });
  assert.equal(out.ok, false);
  assert.equal(out.refusal.reason, 'network');
  assert.ok(!forgeState.calls.some((call) => call.startsWith('merge')), 'the forge was not asked to merge');
  client.get = get;
});

test('a refused merge and a red build are kept with the pull request: across a restart, and on the board', { skip }, async () => {
  const { service, repo, db } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  client.checks = async () => ({ state: 'FAILED', failed: [{ name: 'ci/test', url: 'https://ci/1' }], pending: [], checks: [{ name: 'ci/test' }] });
  client.merge = async () => { throw Object.assign(new Error('Approvals missing.'), { reason: 'approvals' }); };
  const out = await service.call('merge', { repoId: repo.id, prId: 7, ignoreChecks: true });
  assert.equal(out.refusal.reason, 'approvals');
  // Another store over the same database — what the app sees after a restart.
  const { ReviewStore } = require('../electron/review-store');
  const again = new ReviewStore(db, { encrypt: (t) => t, decrypt: (t) => t }).pr(repo.id, 7);
  assert.equal(again.mergeRefusal.reason, 'approvals');
  assert.equal(again.mergeRefusal.headSha, again.headSha);
  // The build was read on the way (ignoreChecks only skips the stop), and the board rows carry both.
  const board = await service.call('dashboard');
  assert.equal(board.rows[0].pr.checks.state, 'FAILED');
  assert.deepEqual(board.rows[0].pr.checks.failed, [{ name: 'ci/test', url: 'https://ci/1' }]);
  assert.equal(board.rows[0].pr.mergeRefusal.reason, 'approvals');
  // Opening the pull request reads the build too, so the board learns of it before anybody presses Merge.
  client.checks = async () => ({ state: 'SUCCESS', failed: [], pending: [], checks: [{ name: 'ci/test' }] });
  await service.engine.loadPr(repo.id, 7);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.store.pr(repo.id, 7).checks.state, 'SUCCESS');
  // New commits make the refusal old news, and it is cleared from the store.
  service.store.upsertPr(repo.id, { ...service.store.pr(repo.id, 7), headSha: 'e'.repeat(40) });
  assert.equal(service.engine.mergeRefusal(repo.id, 7), null);
  assert.equal(service.store.pr(repo.id, 7).mergeRefusal, null);
});

test('a pull request merged on the forge meanwhile is recorded as merged, not merged twice', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  forgeState.prs[0].state = 'MERGED';
  const out = await service.call('merge', { repoId: repo.id, prId: 7 });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.alreadyMerged, true);
  assert.ok(!forgeState.calls.some((call) => call.startsWith('merge')));
  assert.equal(service.store.pr(repo.id, 7).state, 'MERGED');
});

test('the verb table: unknown names do not run, tokens never leave, repositories are validated', { skip }, async () => {
  const { service, repo, w } = setup([]);
  assert.match((await service.call('nope')).error, /No such Code Reviewer action/);
  assert.match((await service.call('constructor')).error, /No such/);
  const listed = await service.call('repos');
  assert.equal(listed.repos[0].token, undefined);
  assert.equal(listed.repos[0].hasToken, true);
  assert.equal(JSON.stringify(await service.call('overview')).includes('secret'), false);
  assert.match((await service.call('saveRepo', { repo: { name: 'x', provider: 'GITHUB', owner: 'o', slug: 's', localPath: w.root } })).error, /not a git working copy/);
  const detected = await service.call('detectRemote', { localPath: w.clone });
  assert.equal(detected.ok, true);
  const edited = await service.call('saveRepo', { repo: { id: repo.id, name: 'Renamed', provider: 'BITBUCKET', owner: 'other', slug: 'other', localPath: w.clone, token: '' } });
  assert.equal(edited.ok, true, edited.error);
  const stored = service.store.repo(repo.id);
  assert.deepEqual([stored.name, stored.provider, stored.owner, stored.token], ['Renamed', 'GITHUB', 'me', 'secret'], 'provider, owner and slug are fixed; a blank token keeps the stored one');
  assert.match((await service.call('openUrl', { url: 'file:///etc/passwd' })).error, /Only links to the forges of your repositories/);
});

test('runs left running by a previous process are failed and queued, once', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  service.store.startReview({ repoId: repo.id, prId: 7, headSha: 'x', depth: 'LIGHT' });
  service.store.orphanedRuns();
  assert.equal(service.store.reviewsFor(repo.id, 7)[0].status, 'FAILED');
  assert.equal(service.store.pendingJobs().length, 1);
  service.store.orphanedRuns();
  assert.equal(service.store.pendingJobs().length, 1);
});

test('importing an AI Code Reviewer database: tokens decrypted with its key, history copied, twice is once', { skip }, async () => {
  const { service, w } = setup([]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-import-'));
  const dbFile = path.join(dir, 'acr.db');
  const keyFile = path.join(dir, 'master.key');
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key);
  const { encryptToken, inspect, importAll } = require('../electron/review-import');
  const acr = new sqlite.DatabaseSync(dbFile);
  acr.exec(`
    CREATE TABLE repo (id TEXT, name TEXT, provider TEXT, owner TEXT, slug TEXT, local_path TEXT, token_cipher BLOB, created_at TEXT, project_kind TEXT, default_depth TEXT, default_model TEXT, auto_review INTEGER, skip_drafts INTEGER, skip_titles TEXT, skip_authors TEXT, only_targets TEXT, reply_mode TEXT, local_only INTEGER, hidden INTEGER, fix_mode TEXT);
    CREATE TABLE review (id TEXT, repo_id TEXT, pr_id INTEGER, pr_title TEXT, head_sha TEXT, status TEXT, body TEXT, created_at TEXT, cost_usd REAL, unknown_column TEXT);
    CREATE TABLE finding (id TEXT, review_id TEXT, repo_id TEXT, pr_id INTEGER, file_path TEXT, line_no INTEGER, severity TEXT, title TEXT, body TEXT, created_at TEXT, asked_by TEXT);
    CREATE TABLE closed_pr (repo_id TEXT, pr_id INTEGER, closed_at TEXT, state TEXT);
    CREATE TABLE pref (k TEXT, v TEXT);
  `);
  acr.prepare('INSERT INTO repo VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('R1', 'Legacy', 'BITBUCKET', 'team', 'legacy', w.clone, encryptToken('bb-token', key), '2026-01-01', 'AUTO', 'HEAVY', 'AUTO', 1, 1, 'WIP', '', '', 'AUTO', 0, 0, 'AUTO');
  acr.prepare('INSERT INTO repo VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('R2', 'Folder', 'BITBUCKET', 'x', 'y', w.clone, null, '2026-01-01', 'AUTO', 'AUTO', 'AUTO', 0, 1, '', '', '', 'DRAFT', 1, 0, 'MANUAL');
  acr.prepare('INSERT INTO review VALUES (?,?,?,?,?,?,?,?,?,?)').run('V1', 'R1', 12, 'Old PR', 'abc', 'DONE', 'body', '2026-02-01', 0.5, 'ignored');
  acr.prepare('INSERT INTO review VALUES (?,?,?,?,?,?,?,?,?,?)').run('V2', 'R1', 13, 'Crashed', 'def', 'RUNNING', null, '2026-02-02', 0, null);
  acr.prepare('INSERT INTO finding VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('F1', 'V1', 'R1', 12, 'a.kt', 3, 'major', 'T', 'B', '2026-02-01', null);
  // Old rows with holes: a review with no head or title, its finding, and a finding whose review is gone.
  acr.prepare('INSERT INTO review VALUES (?,?,?,?,?,?,?,?,?,?)').run('V3', 'R1', 14, null, null, 'DONE', null, '2026-02-03', null, null);
  acr.prepare('INSERT INTO finding VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('F2', 'V3', 'R1', 14, 'b.kt', null, 'minor', 'U', 'C', '2026-02-03', null);
  acr.prepare('INSERT INTO finding VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('F3', 'GONE', 'R1', 14, 'c.kt', null, 'minor', 'Orphan', 'D', '2026-02-03', null);
  acr.prepare('INSERT INTO closed_pr VALUES (?,?,?,?)').run('R1', 12, '2026-03-01', 'MERGED');
  acr.prepare('INSERT INTO pref VALUES (?,?)').run('review.language', 'English');
  acr.prepare('INSERT INTO pref VALUES (?,?)').run('auto.enabled', 'true');
  acr.prepare('INSERT INTO pref VALUES (?,?)').run('pane.sidebar', '266');
  acr.close();

  const source = { dbFile, keyFile, fixesDir: path.join(dir, 'fixes') };
  const found = inspect({ DatabaseSync: sqlite.DatabaseSync, source });
  assert.equal(found.repos.length, 2);
  assert.equal(found.counts.findings, 3);
  const report = importAll({ DatabaseSync: sqlite.DatabaseSync, store: service.store, source });
  assert.equal(report.repos, 1);
  assert.match(report.skippedRepos[0], /Folder: a local folder/);
  const legacy = service.store.repo('R1');
  assert.equal(legacy.token, 'bb-token');
  assert.deepEqual([legacy.autoReview, legacy.replyMode, legacy.fixMode, legacy.defaultDepth, legacy.projectKind, legacy.defaultModel], [false, 'DRAFT', 'MANUAL', 'HEAVY', null, ''], 'automatic modes arrive switched off; AUTO means unset');
  assert.equal(service.store.finding('F1').title, 'T');
  assert.equal(service.store.review('V3').status, 'DONE', 'a review with NULLs takes the defaults instead of being dropped');
  assert.equal(service.store.finding('F2').title, 'U');
  assert.equal(service.store.finding('F3'), null, 'an orphan is left behind');
  assert.equal(report.skippedRows, 1);
  assert.equal(service.store.review('V2').status, 'FAILED');
  assert.equal(service.store.pr('R1', 12).state, 'MERGED');
  assert.equal(service.store.pr('R1', 13).title, 'Crashed', 'a PR known only from a review still gets a row');
  assert.equal(service.store.pref('review.language'), 'English');
  assert.equal(service.store.pref('auto.enabled'), 'false');
  assert.equal(service.store.pref('pane.sidebar'), null);
  const again = importAll({ DatabaseSync: sqlite.DatabaseSync, store: service.store, source });
  assert.equal(again.repos, 0);
  assert.equal(again.rows.cr_finding, 0);
});

test('a database newer than this build refuses to open', { skip }, () => {
  const { ReviewStore, MIGRATIONS } = require('../electron/review-store');
  const db = new sqlite.DatabaseSync(':memory:');
  new ReviewStore(db);
  db.prepare('UPDATE cr_schema SET version = ?').run(MIGRATIONS.length + 1);
  assert.throws(() => new ReviewStore(db), /newer than this build knows/);
});


test('a finding someone else already published is recognised, and never posted twice', { skip }, async () => {
  const { service, repo, forgeState } = setup([async () => ({ structured: { summary: 's', findings: [finding()] } })]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  // AI Code Reviewer, running beside this app, published it in the meantime.
  forgeState.comments.push({ commentId: '777', author: 'Viktor', body: '_bug_ · **add subtracts**\n\nIt returns a - b.', inlinePath: 'app.js', inlineLine: 2, deleted: false, createdOn: new Date().toISOString(), parentId: null });
  const posted = forgeState.posted.length;
  const published = await service.call('publishAll', { repoId: repo.id, prId: 7 });
  assert.equal(published.ok, true, JSON.stringify(published));
  assert.equal(forgeState.posted.length, posted, 'nothing was posted again');
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.findings[0].publishedId, '777');
  assert.ok(view.comments.find((c) => c.commentId === '777').ours, 'and its comment is ours, so a reply to it is a reply to us');
  forgeState.comments.push({ commentId: '778', author: 'Ana', body: 'fixed', inlinePath: 'app.js', inlineLine: 2, deleted: false, createdOn: new Date(Date.now() + 1000).toISOString(), parentId: '777' });
  await service.call('loadPr', { repoId: repo.id, prId: 7 });
  assert.equal((await service.call('pr', { repoId: repo.id, prId: 7 })).threads[0].state, 'NEEDS_ANSWER');
});

test('commits: a branch missing from the clone is fetched, and a deleted one is read from the provider', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  git(w.clone, 'update-ref', '-d', 'refs/remotes/origin/feature');
  const fetched = await service.call('commits', { repoId: repo.id, prId: 7 });
  assert.equal(fetched.ok, true, fetched.error);
  assert.equal(fetched.commits.length, 1, 'the missing branch was fetched, not shown as empty');
  assert.equal(fetched.note, null);
  const files = await service.call('files', { repoId: repo.id, prId: 7 });
  assert.deepEqual(files.files.map((f) => f.path), ['app.js']);

  // The PR is merged and its branch deleted on the remote.
  git(w.seed, 'push', 'origin', '--delete', 'feature');
  git(w.clone, 'update-ref', '-d', 'refs/remotes/origin/feature');
  service.store.upsertPr(repo.id, { ...service.store.pr(repo.id, 7), state: 'MERGED' });
  const gone = await service.call('commits', { repoId: repo.id, prId: 7 });
  assert.equal(gone.ok, true, gone.error);
  assert.match(gone.note, /The branch feature is not on origin any more: the pull request is merged, and its branch was deleted\. These commits are read from GitHub/);
  assert.deepEqual(gone.commits.map((c) => c.subject), ['from the provider']);
  assert.ok(forgeState.calls.includes('commits'));
  const noFiles = await service.call('files', { repoId: repo.id, prId: 7 });
  assert.match(noFiles.error, /The branch feature is not on origin any more/);
});

test('a review records the commit it read, even when the author pushed after the list was read', { skip }, async () => {
  const { service, w, repo } = setup([async () => ({ structured: { summary: 'Fine.', findings: [] } })]);
  const call = (name, args) => service.call(name, args);
  assert.equal((await call('refreshPrs', { repoId: repo.id })).ok, true);
  // The author pushes again; the PR row still names the commit the list saw.
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a - b - 0;\n}\n');
  git(w.seed, 'commit', '-am', 'again');
  git(w.seed, 'push', 'origin', 'feature');
  const newer = git(w.seed, 'rev-parse', 'HEAD');
  const outcome = await call('review', { repoId: repo.id, prId: 7 });
  assert.equal(outcome.ok, true, outcome.error);
  const view = await call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.review.headSha, newer);
});

test('a final pass that cannot fetch says so, instead of stamping a head it never saw', { skip }, async () => {
  const { service, w, repo, claude } = setup([
    async () => ({ structured: { summary: 'Fine.', findings: [] } }),
    async () => ({ structured: { summary: 'Nothing.', mergeable: true, blockers: [] } }),
  ]);
  const call = (name, args) => service.call(name, args);
  assert.equal((await call('refreshPrs', { repoId: repo.id })).ok, true);
  assert.equal((await call('review', { repoId: repo.id, prId: 7 })).ok, true);
  git(w.clone, 'remote', 'set-url', 'origin', path.join(w.root, 'gone.git'));
  const outcome = await call('finalPass', { repoId: repo.id, prId: 7 });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /git fetch failed/);
  assert.equal(claude.runs.length, 1, 'the model was never asked');
  const view = await call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.finalPassDone, false);
});

test('cancel stops a run before its process exists, and a stale cancel is not remembered', () => {
  const { Activity } = require('../electron/review-engine');
  const activity = new Activity(() => {});
  assert.equal(activity.cancel('review:r:1'), false, 'nothing running: nothing to remember');
  activity.start('review:r:1', { kind: 'review' });
  assert.equal(activity.cancel('review:r:1'), true);
  let killed = 0;
  activity.patch('review:r:1', { handle: { cancel: () => killed++ } });
  assert.equal(killed, 1, 'the process is stopped as soon as it registers');
  activity.end('review:r:1');
  activity.start('review:r:1', { kind: 'review' });
  activity.patch('review:r:1', { handle: { cancel: () => killed++ } });
  assert.equal(killed, 1, 'the next run of the same PR is not killed by the old cancel');
});

test('publishing the same finding twice at once posts it once', { skip }, async () => {
  const { service, repo, forgeState } = setup([async () => ({ structured: { summary: 'One.', findings: [finding()] } })]);
  const call = (name, args) => service.call(name, args);
  assert.equal((await call('refreshPrs', { repoId: repo.id })).ok, true);
  assert.equal((await call('review', { repoId: repo.id, prId: 7 })).ok, true);
  const [f] = (await call('pr', { repoId: repo.id, prId: 7 })).findings;
  const results = await Promise.all([service.engine.publishFinding(f.id), service.engine.publishFinding(f.id)]);
  assert.equal(forgeState.posted.length, 1);
  assert.equal(results[0].url, results[1].url);
});

test('editing a hidden repository leaves it hidden', { skip }, () => {
  const { service, repo } = setup([]);
  service.store.setHidden(repo.id, true);
  const saved = service.store.saveRepo({ id: repo.id, name: 'Renamed', localPath: repo.localPath });
  assert.equal(saved.hidden, true);
  assert.equal(service.store.saveRepo({ id: repo.id, name: 'Renamed', localPath: repo.localPath, hidden: false }).hidden, false);
});

test('the code view: statuses, the file at the head, and viewed marks that survive commits that did not touch them', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([]);
  const call = (name, args) => service.call(name, args);
  // A second file, added on the branch.
  fs.writeFileSync(path.join(w.seed, 'notes.md'), '# Notes\n\none\n');
  git(w.seed, 'add', '.');
  git(w.seed, 'commit', '-m', 'notes');
  git(w.seed, 'push', 'origin', 'feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  assert.equal((await call('refreshPrs', { repoId: repo.id })).ok, true);

  const files = await call('files', { repoId: repo.id, prId: 7 });
  assert.equal(files.ok, true, files.error);
  assert.deepEqual(files.files.map((f) => [f.path, f.status]), [['app.js', 'M'], ['notes.md', 'A']]);
  const text = await call('fileText', { repoId: repo.id, prId: 7, file: 'app.js' });
  assert.deepEqual([text.total, text.truncated, text.lines[1]], [3, false, '  return a - b;']);
  assert.match((await call('fileText', { repoId: repo.id, prId: 7, file: 'nope.js' })).error, /not on feature/);

  assert.deepEqual((await call('setViewed', { repoId: repo.id, prId: 7, file: 'app.js' })).files, ['app.js']);
  assert.deepEqual((await call('setViewed', { repoId: repo.id, prId: 7, file: 'notes.md' })).files, ['app.js', 'notes.md']);

  // New commits change notes.md only: app.js is still read, notes.md comes back.
  fs.writeFileSync(path.join(w.seed, 'notes.md'), '# Notes\n\ntwo\n');
  git(w.seed, 'commit', '-am', 'more notes');
  git(w.seed, 'push', 'origin', 'feature');
  git(w.clone, 'fetch', 'origin');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  assert.equal((await call('refreshPrs', { repoId: repo.id })).ok, true);
  assert.deepEqual((await call('viewed', { repoId: repo.id, prId: 7 })).files, ['app.js']);
  assert.deepEqual((await call('setViewed', { repoId: repo.id, prId: 7, file: 'app.js', viewed: false })).files, []);
});

test('a reply from the code view goes into that thread and is recorded as ours; a note is kept, then published', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  const call = (name, args) => service.call(name, args);
  assert.equal((await call('refreshPrs', { repoId: repo.id })).ok, true);
  forgeState.comments.push({ commentId: '900', author: 'Ana', body: 'Why subtract?', inlinePath: 'app.js', inlineLine: 2, deleted: false, createdOn: '2026-09-03T10:00:00Z', parentId: null });
  assert.equal((await call('pr', { repoId: repo.id, prId: 7 })).ok, true);
  await service.engine.syncComments(service.engine.requireRepo(repo.id), 7);

  assert.match((await call('replyToComment', { repoId: repo.id, prId: 7, commentId: '900', body: '  ' })).error, /empty/);
  assert.match((await call('replyToComment', { repoId: repo.id, prId: 7, commentId: 'missing', body: 'x' })).error, /not in the stored thread/);
  const replied = await call('replyToComment', { repoId: repo.id, prId: 7, commentId: '900', body: 'It should not.' });
  assert.equal(replied.ok, true, replied.error);
  assert.deepEqual(forgeState.posted.map((p) => [p.parentId, p.body]), [['900', 'It should not.']]);
  const view = await call('pr', { repoId: repo.id, prId: 7 });
  assert.ok(view.publications.some((p) => p.body === 'It should not.'));

  const added = await call('addNote', { repoId: repo.id, prId: 7, file: 'app.js', line: 2, body: 'Check the sign.' });
  assert.equal(added.ok, true, added.error);
  const noteId = (await call('pr', { repoId: repo.id, prId: 7 })).notes[0].id;
  assert.equal((await call('publishNote', { noteId })).ok, true);
  assert.deepEqual(forgeState.posted.slice(-1).map((p) => [p.inlinePath, p.inlineLine, p.body]), [['app.js', 2, 'Check the sign.']]);
  assert.ok((await call('pr', { repoId: repo.id, prId: 7 })).notes[0].publishedId);
});

test('a PR imported without branch names says so instead of naming an empty branch', { skip }, async () => {
  const { service, repo } = setup([]);
  assert.equal((await service.call('refreshPrs', { repoId: repo.id })).ok, true);
  service.store.upsertPr(repo.id, { ...service.store.pr(repo.id, 7), sourceBranch: '', targetBranch: '', state: 'MERGED' });
  const files = await service.call('files', { repoId: repo.id, prId: 7 });
  assert.match(files.error, /imported without its branch names/);
});

test('an incremental review whose PR row is behind the branch still reads the new commits', { skip }, async () => {
  const { service, repo, w, claude } = setup([
    async () => ({ structured: { summary: 'first', findings: [] } }),
    async () => ({ structured: { summary: 'second', findings: [], carried: [] } }),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  assert.equal((await service.call('review', { repoId: repo.id, prId: 7 })).ok, true);
  // Pushed, but nothing reloaded the PR row: it still names the first commit.
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git(w.seed, 'commit', '-am', 'fix');
  git(w.seed, 'push', 'origin', 'feature');
  const newer = git(w.seed, 'rev-parse', 'HEAD');
  const second = await service.call('review', { repoId: repo.id, prId: 7 });
  assert.equal(second.ok, true, second.error);
  assert.match(claude.runs[1].prompt, new RegExp(`Commits nuevos a revisar: ${w.head}\\.\\.${newer}`), 'the range ends at what was fetched, not at the stale row');
});

test('switched off, the reviewer does nothing: no clocks, no forge, no Claude, whoever asks — and it comes back where it was', { skip }, async () => {
  const { service, claude, repo, forgeState, events } = setup([async () => ({ structured: { summary: 'One real bug.', findings: [finding()] } })]);
  const timers = [];
  service.auto.setTimer = (fn, ms) => {
    const timer = { fn, ms, unref() {} };
    timers.push(timer);
    return timer;
  };
  service.auto.clearTimer = (timer) => timers.splice(timers.indexOf(timer), 1);
  await service.call('refreshPrs', { repoId: repo.id });
  service.start();
  assert.ok(timers.length > 0, 'on, its clocks are running');
  assert.equal(service.settings().enabled, true, 'on unless someone switched it off');

  const off = await service.call('saveSettings', { settings: { enabled: false } });
  assert.equal(off.settings.enabled, false);
  assert.deepEqual(timers, [], 'both clocks are down');
  const calls = forgeState.calls.length;
  for (const [name, args] of [['refreshPrs', { repoId: repo.id }], ['refreshAll', {}], ['review', { repoId: repo.id, prId: 7 }], ['autoRunNow', {}], ['sweepReminders', {}], ['publishAll', { repoId: repo.id, prId: 7 }], ['merge', { repoId: repo.id, prId: 7 }], ['saveRepo', { repo: {} }]]) {
    const answer = await service.call(name, args);
    assert.equal(answer.ok, false, name);
    assert.equal(answer.code, 'OFF', name);
    assert.match(answer.error, /switched off/, name);
  }
  // A cycle that was already running when it was switched off does not book the next one.
  await service.auto.tick();
  assert.deepEqual(timers, []);
  assert.equal(claude.runs.length, 0, 'Claude was never started');
  assert.equal(forgeState.calls.length, calls, 'and the forge never heard from it');
  // What it already knows can still be read, and the settings still answer: that is where it is switched back on.
  for (const name of ['overview', 'dashboard', 'repos', 'usage']) assert.equal((await service.call(name, {})).ok, true, name);
  assert.equal((await service.call('saveSettings', { settings: { language: 'English' } })).settings.language, 'English');

  // Still off after a restart: starting the app starts nothing.
  service.start();
  assert.deepEqual(timers, []);

  const on = await service.call('saveSettings', { settings: { enabled: true } });
  assert.equal(on.settings.enabled, true);
  assert.ok(timers.length > 0, 'the clocks are back');
  assert.ok(events.some((event) => event.type === 'settings'));
  const outcome = await service.call('review', { repoId: repo.id, prId: 7 });
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(claude.runs.length, 1);
  service.stop();
});
