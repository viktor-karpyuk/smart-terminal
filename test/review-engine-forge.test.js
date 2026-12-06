'use strict';

/*
 * The reviewer end to end on real git repositories in a temporary folder, with
 * a fake forge and a fake Claude runner (see review-engine-helpers.js):
 * Forgejo and moved repositories, leftovers in the workshop, builds and what
 * the target requires. It needs `node:sqlite`, which arrived in Node 22; on an
 * older Node these tests say so and skip.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { skip, git, setup, finding, fixed, writes, reviewRun, fakeForgejo } = require('./review-engine-helpers');

test('a repository whose clone fetches from a Forgejo is found, and moved with its old pull requests kept apart', { skip }, async () => {
  const { service, repo, w } = setup([async () => ({ structured: { summary: 's', findings: [finding()] } })]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  service.store.setPref(`reminded:${repo.id}#7`, JSON.stringify({ at: 'x', how: 'author' }));
  const findingsBefore = service.store.findingsForPr(repo.id, 7).length;
  assert.ok(findingsBefore > 0);

  git(w.clone, 'remote', 'set-url', 'origin', 'https://git.example.com/team/app.git');
  const asked = [];
  service.fetchRaw = async (url) => { asked.push(url); return { ok: false, status: 403, text: async () => '{"message":"Only signed in user is allowed to call APIs."}' }; };
  const tokens = [];
  const forgejo = {
    me: async () => ({ login: 'ana' }),
    info: async () => ({}),
    listOpen: async () => ({ prs: [], etag: null, notModified: false }),
  };
  const before = service.forge;
  service.forge = { of: (one) => (one.provider === 'FORGEJO' ? (tokens.push(one.token), forgejo) : before.of(one)) };
  service.engine.forge = service.forge;

  const { candidates } = await service.call('forgejoCandidates', {});
  assert.deepEqual(candidates.map((one) => [one.repoId, one.baseUrl, one.owner, one.slug, one.from]), [[repo.id, 'https://git.example.com', 'team', 'app', 'GITHUB']]);
  assert.deepEqual(asked, ['https://git.example.com/api/v1/version'], 'the server is asked what it is');
  await service.call('forgejoCandidates', {});
  assert.equal(asked.length, 1, 'and the answer is kept');

  const noToken = await service.call('moveToForgejo', { repoIds: [repo.id], token: ' ' });
  assert.equal(noToken.ok, false);
  assert.match(noToken.error, /access token/);

  const moved = await service.call('moveToForgejo', { repoIds: [repo.id], token: 'fj' });
  assert.equal(moved.ok, true, moved.error);
  assert.deepEqual(moved.results.map((one) => one.ok), [true]);
  assert.equal(moved.as, 'ana');
  assert.ok(tokens.every((one) => one === 'fj'));

  const now = service.store.repo(repo.id);
  assert.deepEqual([now.provider, now.baseUrl, now.owner, now.slug, now.token, now.localPath], ['FORGEJO', 'https://git.example.com', 'team', 'app', 'fj', w.clone]);
  assert.equal(service.store.findingsForPr(repo.id, 7).length, 0, 'Forgejo #7 is not the old #7');
  assert.equal(service.store.pr(repo.id, 7), null);
  const archive = service.store.repos().find((one) => one.id !== repo.id);
  assert.equal(archive.name, 'Demo App (GitHub)');
  assert.equal(archive.hidden, true);
  assert.equal(archive.provider, 'GITHUB');
  assert.equal(service.store.findingsForPr(archive.id, 7).length, findingsBefore);
  assert.ok(service.store.pr(archive.id, 7));
  assert.ok(service.store.pref(`reminded:${archive.id}#7`));
  assert.equal(service.store.pref(`reminded:${repo.id}#7`), null);
  assert.match(service.fixer.dirFor(now, 7), /demo-app-forgejo-pr7$/, 'its folders are its own too');
  assert.match(service.fixer.dirFor(archive, 7), /demo-app-pr7$/, 'and the old ones stay where they were, with what they were');
  assert.equal(service.store.pr(archive.id, 7).state, 'MOVED', 'what was open there is not open for ever');
  assert.equal(service.store.pendingJobs().filter((job) => job.repo_id === archive.id).length, 0, 'nothing is waiting to be reviewed on the old forge');

  const again = await service.call('forgejoCandidates', {});
  assert.deepEqual(again.candidates, [], 'moved, it is not offered again');
});

test('a move waits for what is running on the repository, and does not clash with one already from Forgejo', { skip }, async () => {
  const { service, repo, w } = setup([]);
  git(w.clone, 'remote', 'set-url', 'origin', 'https://git.example.com/team/app.git');
  service.fetchRaw = async () => ({ ok: false, status: 403, text: async () => '{"message":"Only signed in user is allowed to call APIs."}' });
  const forgejo = { me: async () => ({ login: 'ana' }), info: async () => ({}), listOpen: async () => ({ prs: [], etag: null, notModified: false }) };
  const before = service.forge;
  service.forge = { of: (one) => (one.provider === 'FORGEJO' ? forgejo : before.of(one)) };
  service.engine.forge = service.forge;
  await service.call('forgejoCandidates', {});

  service.engine.activity.start('busy', { kind: 'review', repoId: repo.id, prId: 7 });
  const busy = await service.call('moveToForgejo', { repoIds: [repo.id], token: 'fj' });
  assert.equal(busy.results[0].ok, false);
  assert.match(busy.results[0].error, /review is running/);
  assert.equal(service.store.repo(repo.id).provider, 'GITHUB');
  service.engine.activity.runs.delete('busy');

  service.store.saveRepo({ name: 'Already', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'app', localPath: w.clone, token: 'x' });
  const clash = await service.call('moveToForgejo', { repoIds: [repo.id], token: 'fj' });
  assert.equal(clash.results[0].ok, false);
  assert.match(clash.results[0].error, /already set up from Forgejo, as Already/);
});

test('Teams is asked for an author by name, one row each, with the address the forge gave as its guess', { skip }, () => {
  const { service } = setup([]);
  const repo = { provider: 'FORGEJO' };
  const pr = { author: 'Ana Gómez', authorEmail: 'ana@example.com' };
  assert.deepEqual(service.authorTo(repo, pr), { handle: 'forgejo:Ana Gómez', email: 'ana@example.com', display: 'Ana Gómez' });
  assert.deepEqual(service.authorTo(repo, { author: 'Ana Gómez', authorEmail: null }), { handle: 'forgejo:Ana Gómez', display: 'Ana Gómez' });
  assert.deepEqual(service.authorTo(repo, pr, 'Bo'), { handle: 'forgejo:Bo', display: 'Bo' }, 'somebody else is not given the author\'s address');
});

test('a Forgejo repository needs its server\'s address, over https', { skip }, async () => {
  const { service, w } = setup([]);
  const base = { name: 'X', provider: 'FORGEJO', owner: 'team', slug: 'x', localPath: w.clone };
  assert.match((await service.call('saveRepo', { repo: base })).error, /server's address/);
  assert.match((await service.call('saveRepo', { repo: { ...base, baseUrl: 'http://git.example.com' } })).error, /https/);
  const saved = await service.call('saveRepo', { repo: { ...base, baseUrl: 'git.example.com/' } });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.repo.baseUrl, 'https://git.example.com');
});

test('the Timelogbook task a pull request names is read once, shaped, and its page may be opened', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  forgeState.prs[0].sourceBranch = 'feature/KS-830-access';
  forgeState.prs[0].title = 'KS-830: role grants';
  await service.call('refreshPrs', { repoId: repo.id });
  const asked = [];
  service.taskInfo = async (key) => {
    asked.push(key);
    return { ok: true, site: 'https://app.timelogbook.com', task: { id: 't1', spaceId: 's9', key, title: 'Role grants', status: { label: 'In review', category: 'IN_PROGRESS' }, assignee: { name: 'Ana' }, sprint: { name: 'S12' }, closed: false } };
  };
  const got = await service.call('task', { repoId: repo.id, prId: 7 });
  assert.equal(got.key, 'KS-830');
  assert.deepEqual([got.task.title, got.task.status, got.task.assignee, got.task.sprint], ['Role grants', 'In review', 'Ana', 'S12']);
  assert.equal(got.task.url, 'https://app.timelogbook.com/tasks/s9?task=t1');
  await service.call('task', { repoId: repo.id, prId: 7 });
  assert.deepEqual(asked, ['KS-830'], 'kept for a while');
  service.openExternal = () => {};
  assert.equal((await service.call('openUrl', { url: got.task.url })).ok, true);
  assert.equal((await service.call('openUrl', { url: 'https://app.timelogbook.com/tasks/other' })).ok, false, 'only the page it was handed');

  service.taskInfo = async () => ({ ok: false, why: 'no-timelogbook' });
  const none = await service.call('task', { repoId: repo.id, prId: 7, fresh: true });
  assert.deepEqual([none.key, none.task, none.why], ['KS-830', null, 'no-timelogbook']);
});

test('Forgejo end to end: a finding, its answer through Reply, ours back in the same conversation, verified', { skip }, async () => {
  const { Forge } = require('../electron/review-forge');
  const { service, w, claude } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async () => ({ text: 'Thanks, that settles it.' }),
    async (options) => {
      const id = /id=(\S+)/.exec(options.prompt)[1];
      assert.match(options.prompt, /↳ RESPUESTA de Ana: it is on purpose/);
      return { structured: { summary: 'checked', mergeable: true, items: [{ id, resolution: 'WONT_FIX', evidence: 'explained' }] } };
    },
  ]);
  const fj = fakeForgejo(w);
  const forge = new Forge({ fetch: fj.fetch, sleep: async () => {}, random: () => 0 });
  for (const holder of [service, service.engine, service.fixer]) holder.forge = forge;
  service.store.setPref('me', 'Reviewer');
  const repo = service.store.saveRepo({ name: 'App', provider: 'FORGEJO', baseUrl: fj.WEB, owner: 'team', slug: 'app', localPath: w.clone, token: 'fj' });

  assert.equal((await service.call('refreshPrs', { repoId: repo.id })).ok, true);
  assert.equal(service.store.pr(repo.id, 7).authorEmail, 'ana@example.com', 'at the domain of the token\'s owner');
  assert.equal((await service.call('review', { repoId: repo.id, prId: 7 })).ok, true);
  const published = await service.call('publishAll', { repoId: repo.id, prId: 7 });
  assert.equal(published.published, 1, JSON.stringify(published));
  const posted = fj.s.posts.find((one) => one.kind === 'review');
  assert.equal(posted.event, 'COMMENT');
  assert.deepEqual(posted.comments.map((c) => [c.path, c.new_position]), [['app.js', 2]]);
  const ours = fj.s.reviews[0].comments[0].id;
  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.findings[0].publishedId, `rc-${ours}`);

  fj.answer(ours, 'it is on purpose');
  await service.call('loadPr', { repoId: repo.id, prId: 7 });
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.threads[0].state, 'NEEDS_ANSWER');
  const draft = view.replies[0];
  assert.ok(draft, 'her answer is a reply waiting on us');
  assert.equal((await service.call('draftReply', { replyId: draft.id })).ok, true);
  const answered = await service.call('publishReply', { replyId: draft.id });
  assert.equal(answered.ok, true, answered.error);
  const reply = fj.s.posts.find((one) => one.kind === 'reply');
  assert.equal(reply.review, fj.s.reviews[0].id, 'into the same conversation, not a new review');
  assert.deepEqual([reply.path, reply.new_position], ['app.js', 2]);
  assert.equal(fj.s.reviews.length, 1);

  assert.equal((await service.call('verify', { repoId: repo.id, prId: 7 })).ok, true);
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.findings[0].resolution, 'WONT_FIX');
  assert.deepEqual(fj.s.unknown, [], 'nothing asked that the server does not have');
  assert.deepEqual(fj.s.log.flatMap((one) => require('./forgejo-spec').requestProblems(one, { web: fj.WEB })), [], 'nor anything a real Forgejo does not have');
  assert.equal(claude.runs.length, 3);
});

test('a moved repository does not review again what it reviewed on the forge it left, and deleting it takes its old history too', { skip }, async () => {
  const { service, repo, w } = setup([async () => ({ structured: { summary: 's', findings: [] } })]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  service.store.moveRepo(repo.id, { provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'app', token: 'fj' });
  assert.equal(service.store.existsForHead(repo.id, 3, w.head), true, 'Forgejo #3 is the same commit Bitbucket #7 was');
  assert.equal(service.store.existsForHead(repo.id, 3, 'other'), false);
  const again = await service.call('saveRepo', { repo: { name: 'Again', provider: 'GITHUB', owner: 'me', slug: 'demo', localPath: w.clone } });
  assert.match(again.error, /already here, as Demo App \(GitHub\) \(hidden/);
  service.store.deleteRepo(repo.id);
  assert.equal(service.store.repos().length, 0, 'the copy it left goes with it');
});

test('a cancelled fix sets its half-written edits aside, so the next fix starts instead of refusing', { skip }, async () => {
  const { service, repo } = setup([
    reviewRun,
    async (options) => {
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'half written\n');
      fs.writeFileSync(path.join(options.cwd, 'new.js'), 'untracked\n');
      return { ok: false, cancelled: true, structured: null };
    },
    writes('function add(a, b) {\n  return a + b;\n}\n'),
  ]);
  const { finding: f, fix: none } = await fixed(service, repo);
  assert.equal(none, undefined, 'the cancelled run failed');
  const [failed] = service.store.fixesForFinding(f.id);
  assert.equal(failed.state, 'FAILED');
  assert.match(failed.error, /^Cancelled\.[\s\S]*git stash/);
  const workshop = failed.workspace;
  assert.equal(git(workshop, 'status', '--porcelain'), '', 'the tree is clean again');
  assert.match(git(workshop, 'stash', 'list'), /Left by the failed fix/, 'what it wrote is kept, not deleted');

  const again = await service.call('fix', { findingId: f.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.fix.state, 'COMMITTED');
});

test('after the app quit mid-fix, its leftovers are set aside; changes nobody\'s fix made are asked about, and can be set aside', { skip }, async () => {
  const { service, repo } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'other.js'), 'x\n'); return { structured: { fixed: true, summary: 'other' } }; },
  ]);
  const { finding: f, fix } = await fixed(service, repo);
  const workshop = fix.workspace;
  const task = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add other.js' })).finding;

  // Typed in the workshop's terminal: not a fix's, so not swept away.
  fs.writeFileSync(path.join(workshop, 'mine.txt'), 'by hand\n');
  const refused = await service.call('fix', { findingId: task.id });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /uncommitted changes that no fix made[\s\S]*Set them aside/);
  const aside = await service.call('setAsideWorkshop', { repoId: repo.id, prId: 7 });
  assert.equal(aside.ok, true, aside.error);
  assert.equal(aside.setAside, true);
  assert.equal(git(workshop, 'status', '--porcelain'), '');

  // A fix running when the app went away: its row is failed at start, its edits still in the tree.
  service.store.startFix({ findingId: f.id, reviewId: f.reviewId, repoId: repo.id, prId: 7, branch: 'feature', workspace: workshop });
  fs.writeFileSync(path.join(workshop, 'app.js'), 'half written when it quit\n');
  service.store.orphanedFixes();
  const next = await service.call('fix', { findingId: task.id });
  assert.equal(next.ok, true, next.error);
  assert.equal(next.fix.state, 'COMMITTED');
  assert.ok(next.fix.log.some((line) => /set aside/.test(line)));
  assert.equal(git(workshop, 'stash', 'list').split('\n').length, 2, 'both kept in the stash');
  assert.equal(fs.readFileSync(path.join(workshop, 'app.js'), 'utf8'), 'function add(a, b) {\n  return a + b;\n}\n', 'the half-written edit is not in the new commit');
});

test('what the check writes is cleaned, and a fix that fails its check is written again told what it said', { skip }, async () => {
  const check = 'echo report > report.txt; test -f ok.txt || { echo "ok.txt is missing"; exit 1; }';
  const { service, repo, claude } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => {
      assert.match(options.prompt, /no pasó el check[\s\S]*ok\.txt is missing/);
      fs.writeFileSync(path.join(options.cwd, 'ok.txt'), 'ok\n');
      return { structured: { fixed: true, summary: 'With ok.txt.' } };
    },
  ]);
  const { finding: f, fix } = await fixed(service, repo, { checkCommand: check });
  const red = service.store.fix(fix.id);
  assert.equal(red.check.state, 'FAILED');
  assert.equal(git(fix.workspace, 'status', '--porcelain'), '', 'the report the check wrote does not stop the next fix');

  const again = await service.call('refixAfterCheck', { fixId: fix.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.fix.state, 'COMMITTED');
  assert.equal(again.fix.check.state, 'PASSED');
  assert.equal(service.store.fix(fix.id).state, 'DROPPED', 'the red commit was taken out');
  assert.deepEqual(service.store.pendingReturn(repo.id, 7).map((one) => one.id), [again.fix.id]);
  assert.ok(service.store.finding(f.id).closedAt);
  assert.equal(claude.runs.length, 3);
  const passed = await service.call('refixAfterCheck', { fixId: again.fix.id });
  assert.match(passed.error, /did not fail its check/);
});

test('a workshop can be discarded with the fixes still in it, and their findings come back', { skip }, async () => {
  const { service, repo } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { finding: f, fix } = await fixed(service, repo);
  const refused = await service.call('discardWorkshop', { repoId: repo.id, prId: 7 });
  assert.match(refused.error, /have not been handed back/);
  const gone = await service.call('discardWorkshop', { repoId: repo.id, prId: 7, force: true });
  assert.equal(gone.ok, true, gone.error);
  assert.equal(gone.dropped, 1);
  assert.equal(fs.existsSync(fix.workspace), false);
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 0, 'nothing counts as waiting in a workshop that is gone');
  assert.equal(service.store.fix(fix.id).state, 'DROPPED');
  const back = service.store.finding(f.id);
  assert.equal(back.closedAt, null);
  assert.equal(back.resolution, null);
});

test('taking a fix out reopens the other findings it said it settled too', { skip }, async () => {
  const { service, repo } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ line: 1, title: 'same cause' })] } }),
    async (options) => {
      const other = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id).find((one) => one.title === 'same cause');
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
      return { structured: { fixed: true, summary: 'Both.', alsoResolves: [other.id] } };
    },
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const all = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const one = all.find((x) => x.title !== 'same cause');
  const two = all.find((x) => x.title === 'same cause');
  const done = await service.call('fix', { findingId: one.id });
  assert.equal(done.ok, true, done.error);
  assert.ok(service.store.finding(two.id).closedAt, 'settled with it');
  await service.call('dropFix', { fixId: done.fix.id });
  assert.equal(service.store.finding(two.id).closedAt, null, 'its commit is gone, so it is open again');
  assert.equal(service.store.finding(two.id).resolution, null);
});


test('a check is stopped by Cancel — the whole process tree, not only the shell — and can be run again on the newest fix', { skip }, async () => {
  // The shell's timeout used to kill /bin/sh and wait for its children anyway.
  const { ReviewGit } = require('../electron/review-git');
  const quick = Date.now();
  const timed = await new ReviewGit({ resolvePath: async () => process.env.PATH }).shell(os.tmpdir(), 'sleep 30 | cat', { timeout: 300 });
  assert.equal(timed.timedOut, true);
  assert.ok(Date.now() - quick < 8000, 'a timeout stops the children too');

  const { service, repo } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => { fs.writeFileSync(path.join(options.cwd, 'second.js'), 'x\n'); return { structured: { fixed: true, summary: 'second' } }; },
  ]);
  service.store.saveRepo({ ...service.store.repo(repo.id), token: '', checkCommand: 'sleep 30 | cat' });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [f] = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const started = Date.now();
  const running = service.call('fix', { findingId: f.id });
  const key = `fix:${f.id}`;
  for (let i = 0; i < 200 && !(service.engine.activity.runs.get(key)?.lines ?? []).some((line) => /^Checking/.test(line)); i += 1) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await service.call('cancelRun', { key })).ok, true);
  const done = await running;
  assert.ok(Date.now() - started < 15000, 'Cancel stopped the check');
  assert.equal(done.fix.state, 'COMMITTED', 'the fix stays: only its check was stopped');
  assert.equal(done.fix.check.state, 'CANCELLED');
  assert.match((await service.call('refixAfterCheck', { fixId: done.fix.id })).error, /cancelled, not failed/);

  // Run again, with a check that answers.
  service.store.saveRepo({ ...service.store.repo(repo.id), token: '', checkCommand: 'grep -q "a + b" app.js' });
  const again = await service.call('recheckFix', { fixId: done.fix.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.state, 'PASSED');
  assert.equal(service.store.fix(done.fix.id).check.state, 'PASSED');

  // With a later fix on top, the check would judge both: it is run on that one.
  const task = (await service.call('addWorkshopTask', { repoId: repo.id, prId: 7, text: 'Add second.js' })).finding;
  const second = await service.call('fix', { findingId: task.id });
  assert.equal(second.ok, true, second.error);
  assert.match((await service.call('recheckFix', { fixId: done.fix.id })).error, /a later fix\. Run it on that one/);
  assert.equal((await service.call('recheckFix', { fixId: second.fix.id })).state, 'PASSED');
});

test('fixes of a PR merged meanwhile, its branch deleted, are not pushed to it — they go on a new branch', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);
  // Merged on the forge, branch deleted at the merge; the app has not looked since.
  forgeState.prs[0].state = 'MERGED';
  git(w.origin, 'branch', '-D', 'feature');
  const refused = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /PR #7 was merged and "feature" is gone from origin[\s\S]*create the branch again[\s\S]*new branch instead/);
  assert.throws(() => git(w.origin, 'rev-parse', '--verify', 'refs/heads/feature'), 'the deleted branch was not created again');
  assert.equal(service.store.pr(repo.id, 7).state, 'MERGED', 'and the app now knows');
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 1, 'still waiting');
  // "Push" of the clone's branch (what a hand-back without push leaves to do) is refused the same way: it recreated the deleted branch.
  git(w.clone, 'update-ref', 'refs/heads/feature', 'HEAD');
  assert.match((await service.call('push', { repoId: repo.id, prId: 7 })).error, /PR #7 was merged[\s\S]*new branch instead/);
  assert.throws(() => git(w.origin, 'rev-parse', '--verify', 'refs/heads/feature'), 'Push did not create the branch again either');

  // Known to be merged: refused straight away, without asking origin.
  assert.match((await service.call('giveBack', { repoId: repo.id, prId: 7, push: true })).error, /was merged/);
  assert.match((await service.call('giveBack', { repoId: repo.id, prId: 7, toBranch: 'main', push: true })).error, /already has a branch "main"/);
  assert.match((await service.call('giveBack', { repoId: repo.id, prId: 7, toBranch: 'bad..name' })).error, /not a branch name/);

  const moved = await service.call('giveBack', { repoId: repo.id, prId: 7, toBranch: 'feature-review-fixes', push: true });
  assert.equal(moved.ok, true, moved.error);
  assert.equal(moved.newBranch, true);
  assert.equal(moved.pushed.ok, true, moved.pushed.output);
  assert.equal(git(w.origin, 'rev-parse', 'feature-review-fixes'), fix.sha);
  assert.equal(git(w.clone, 'rev-parse', 'refs/heads/feature-review-fixes'), fix.sha);
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 0);
});

test('which builds a refresh asks about: never read, another head, running a minute, or finished long ago', () => {
  const { checksWantReading } = require('../electron/review-engine');
  const at = Date.parse('2026-12-05T12:00:00Z');
  const ago = (ms) => new Date(at - ms).toISOString();
  const pr = (checks) => ({ state: 'OPEN', headSha: 'h', checks });
  assert.equal(checksWantReading(pr(null), at), 3);
  assert.equal(checksWantReading(pr({ state: 'SUCCESS', headSha: 'old', at: ago(0) }), at), 3, 'a push since');
  assert.equal(checksWantReading(pr({ state: 'PENDING', headSha: 'h', at: ago(30_000) }), at), 0);
  assert.equal(checksWantReading(pr({ state: 'PENDING', headSha: 'h', at: ago(90_000) }), at), 2);
  assert.equal(checksWantReading(pr({ state: 'FAILED', headSha: 'h', at: ago(5 * 60_000) }), at), 0);
  assert.equal(checksWantReading(pr({ state: 'FAILED', headSha: 'h', at: ago(11 * 60_000) }), at), 1, 'a re-run may have turned it');
  // Re-run from here: asked about every minute, like a running one, for a few minutes.
  assert.equal(checksWantReading(pr({ state: 'FAILED', headSha: 'h', at: ago(90_000), rerunAt: ago(2 * 60_000) }), at), 2);
  assert.equal(checksWantReading(pr({ state: 'FAILED', headSha: 'h', at: ago(30_000), rerunAt: ago(2 * 60_000) }), at), 0, 'just read');
  assert.equal(checksWantReading(pr({ state: 'FAILED', headSha: 'h', at: ago(90_000), rerunAt: ago(6 * 60_000) }), at), 0, 'never started: back to the usual pace');
  assert.equal(checksWantReading({ ...pr(null), state: 'MERGED' }, at), 0);
});

test('a refresh of the list reads the builds that can have changed, a few at a time, so the board says a red build unopened', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  for (let id = 8; id <= 17; id++) forgeState.prs.push({ ...forgeState.prs[0], id, title: `PR ${id}`, headSha: `${id}`.padEnd(40, 'a') });
  const client = service.engine.forge.of(repo);
  const asked = [];
  client.checks = async (sha) => { asked.push(sha); return { state: sha.startsWith('9') ? 'FAILED' : 'PENDING', failed: sha.startsWith('9') ? [{ name: 'ci/test' }] : [], pending: [], checks: [{ name: 'ci/test' }] }; };
  await service.engine.refreshPrs(repo.id, { force: true });
  await service.engine.checkSweeps.get(repo.id);
  assert.equal(asked.length, 8, 'eleven open, eight per refresh');
  // Without opening anything, the board says it.
  const board = await service.call('dashboard');
  const nine = board.rows.find((row) => row.pr.id === 9);
  assert.equal(nine.pr.checks.state, 'FAILED');
  assert.equal(nine.mergeHold.reason, 'checks-failed');
  assert.match(nine.mergeBlocker, /The build failed/);
  // The next refresh asks the three left, not the eight it already knows (running, but less than a minute ago).
  asked.length = 0;
  await service.engine.refreshPrs(repo.id, { force: true });
  await service.engine.checkSweeps.get(repo.id);
  assert.equal(asked.length, 3);
  // A minute later the running ones are asked again; the red one is not.
  for (const pr of service.store.prs(repo.id, { states: ['OPEN'] })) {
    service.store.setChecks(repo.id, pr.id, { ...pr.checks, at: new Date(Date.now() - 90_000).toISOString() });
  }
  asked.length = 0;
  await service.engine.refreshPrs(repo.id, { force: true });
  await service.engine.checkSweeps.get(repo.id);
  assert.equal(asked.length, 8);
  assert.ok(!asked.some((sha) => sha.startsWith('9')), 'a finished build is trusted for ten minutes');
});

test('what the target requires is said before the click: approvals on the PR screen, who may merge on the board, conflicts on the board', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  let asked = 0;
  client.mergeRules = async (branch) => { asked++; assert.equal(branch, 'main'); return { requiredApprovals: 2, requiredChecks: [], checksRequired: false, canMerge: null, blockOnChangesRequested: null, enforced: true }; };
  await service.engine.loadPr(repo.id, 7);
  await service.engine.readMergeRules(repo.id, 'main');
  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.mergeHold.reason, 'approvals');
  assert.match(view.mergeHold.message, /main requires 2 approvals; it has 0/);
  assert.equal(view.mergeBlocker, view.mergeHold.message, 'the gate says it before anything about the review');
  await service.engine.readMergeRules(repo.id, 'main');
  assert.equal(asked, 1, 'kept for every pull request into main');
  // The board weighs the stances too while they match what the forge shows (just read), and who may merge it.
  let board = await service.call('dashboard');
  assert.equal(board.rows[0].mergeHold.reason, 'approvals');
  assert.equal(board.rows[0].blocked.reason, 'approvals');
  service.engine.mergeRulesKept.clear();
  service.store.setMergeRulesKept(repo.id, {});
  client.mergeRules = async () => ({ requiredApprovals: 0, requiredChecks: [], checksRequired: false, canMerge: false, blockOnChangesRequested: null, enforced: true });
  await service.engine.readMergeRules(repo.id, 'main');
  board = await service.call('dashboard');
  assert.equal(board.rows[0].mergeHold.reason, 'rights');
  // The told author hears it as foreseen, not as a merge that was tried.
  const sent = [];
  service.deliver = async (message) => { sent.push(message); return { ok: true }; };
  client.mergeRules = async () => ({ requiredApprovals: 0, requiredChecks: [], checksRequired: false, canMerge: null, blockOnChangesRequested: null, enforced: true });
  service.engine.mergeRulesKept.clear();
  service.store.setMergeRulesKept(repo.id, {});
  await service.engine.readMergeRules(repo.id, 'main');
  service.store.setChecks(repo.id, 7, { state: 'FAILED', headSha: service.store.pr(repo.id, 7).headSha, at: new Date().toISOString(), failed: [{ name: 'ci/test', url: 'https://ci/1' }], pending: [], names: ['ci/test'] });
  assert.equal((await service.call('tellMergeRefusal', { repoId: repo.id, prId: 7 })).person.ok, true);
  assert.match(sent[0].body, /quiero mergear `feature` \(#7\) en `main` y todavía no se puede[\s\S]*El build falló en \w{7}: ci\/test\./);
  // A branch in conflict is not "ready" on the board either.
  service.store.setChecks(repo.id, 7, null);
  service.store.setConflicts(repo.id, 7, ['app.js']);
  board = await service.call('dashboard');
  assert.match(board.rows[0].mergeBlocker, /1 file\(s\) conflict with main/);
});

test('a protection that wants the branch up to date, approvals the forge will not count and open review requests hold the merge before the click; mergeStatus says it like the board', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  const rules = { requiredApprovals: 1, requiredChecks: [], checksRequired: false, canMerge: null, blockOnChangesRequested: null, enforced: true, requireUpToDate: true, blockOnReviewRequests: true };
  client.mergeRules = async () => rules;
  const realGet = client.get.bind(client);
  let notes = { unofficial: ['Bo'], stale: [], requested: [] };
  client.get = async (id) => {
    const pr = await realGet(id);
    return pr ? { ...pr, approvedBy: ['Bo'], changesRequestedBy: [], approvalNotes: notes } : pr;
  };
  await service.engine.loadPr(repo.id, 7);
  await service.engine.readMergeRules(repo.id, 'main');
  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.mergeHold.reason, 'approvals');
  assert.match(view.mergeHold.message, /requires 1 approval; it has 0\. Not counted: Bo: not one of the approvers/);
  // Counted, but somebody asked to review has not: held on that.
  notes = { unofficial: [], stale: [], requested: ['Cy'] };
  await service.engine.loadPr(repo.id, 7);
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.match(view.mergeHold.message, /Cy was asked to review/);
  // Nothing left about stances; the forge says it is behind, and the branch must be up to date: held on behind, before the click.
  notes = { unofficial: [], stale: [], requested: [] };
  await service.engine.loadPr(repo.id, 7);
  const head = service.store.pr(repo.id, 7).headSha;
  service.engine.keepBehind(repo.id, { id: 7, headSha: head, behindTarget: true });
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.mergeHold.reason, 'behind');
  assert.equal(view.branchUpdate.required, true);
  // The other doors get the board's judgement for it.
  const { status } = await service.call('mergeStatus', { repoId: repo.id, prId: 7 });
  assert.equal(status.open, true);
  assert.equal(status.blocked.reason, 'behind');
  const board = await service.call('dashboard');
  assert.equal(board.rows.find((row) => row.pr.id === 7).blocked.reason, 'behind', 'the same reason as the board row');
  // Not required up to date: behind is not a hold.
  rules.requireUpToDate = false;
  service.engine.mergeRulesKept.clear();
  service.store.setMergeRulesKept(repo.id, {});
  await service.engine.readMergeRules(repo.id, 'main');
  assert.equal((await service.call('mergeStatus', { repoId: repo.id, prId: 7 })).status.blocked, null);
  // The board does not weigh stances per row, and neither are notes of an older head weighed.
  assert.equal(service.engine.mergeHold(repo.id, 7, { withApprovals: false }), null);
});

test('Forgejo merges it itself when the build passes: asked, kept with the pull request, and taken back', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  client.checks = async () => ({ state: 'PENDING', failed: [], pending: [{ name: 'ci/build' }], checks: [{ name: 'ci/build' }] });
  // Only Forgejo can be asked.
  let out = await service.call('merge', { repoId: repo.id, prId: 7, whenChecksPass: true });
  assert.equal(out.ok, false);
  assert.match(out.error, /only Forgejo can/);
  const fj = service.store.saveRepo({ name: 'On Forgejo', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'me', slug: 'demo', localPath: w.clone, token: 'secret' });
  service.store.upsertPr(fj.id, forgeState.prs[0]);
  const merges = [];
  client.merge = async (prId, options) => { merges.push(options); return options.whenChecksPass ? { url: 'https://git.example.com/me/demo/pulls/7', scheduled: true } : 'u'; };
  const cancels = [];
  client.cancelAutoMerge = async (prId) => { cancels.push(prId); };
  out = await service.call('merge', { repoId: fj.id, prId: 7 });
  assert.equal(out.refusal.reason, 'checks-pending', 'a plain merge still waits for the build');
  out = await service.call('merge', { repoId: fj.id, prId: 7, whenChecksPass: true, strategy: 'SQUASH' });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.scheduled, true);
  assert.equal(merges.at(-1).whenChecksPass, true);
  assert.equal(merges.at(-1).headSha, forgeState.prs[0].headSha);
  const stored = service.store.pr(fj.id, 7);
  assert.equal(stored.state, 'OPEN', 'promised, not merged');
  assert.deepEqual([stored.autoMerge.headSha, stored.autoMerge.strategy], [forgeState.prs[0].headSha, 'SQUASH']);
  assert.equal(stored.mergeRefusal, null, 'the build refusal is past');
  const view = await service.call('pr', { repoId: fj.id, prId: 7 });
  assert.equal(view.autoMerge.strategy, 'SQUASH');
  const board = await service.call('dashboard');
  assert.ok(board.rows.find((row) => row.repoId === fj.id).pr.autoMerge);
  assert.equal((await service.call('cancelAutoMerge', { repoId: fj.id, prId: 7 })).ok, true);
  assert.deepEqual(cancels, [7]);
  assert.equal(service.store.pr(fj.id, 7).autoMerge, null);
  // A red build is not something to wait for: still refused.
  client.checks = async () => ({ state: 'FAILED', failed: [{ name: 'ci/build' }], pending: [], checks: [{ name: 'ci/build' }] });
  out = await service.call('merge', { repoId: fj.id, prId: 7, whenChecksPass: true });
  assert.equal(out.refusal.reason, 'checks-failed');
  // Once merged, the promise is over.
  service.store.setAutoMerge(fj.id, 7, { headSha: 'x', at: new Date().toISOString(), strategy: 'MERGE_COMMIT' });
  forgeState.prs[0].state = 'MERGED';
  out = await service.call('merge', { repoId: fj.id, prId: 7 });
  assert.equal(out.alreadyMerged, true);
  assert.equal(service.store.pr(fj.id, 7).autoMerge, null);
});

test('the author rewrote the branch under fixes still waiting: only the fixes go on the new tip, never the author\'s old commits', { skip }, async () => {
  const { service, repo, w } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);
  // The clone has its own copy of the branch, at the old history.
  git(w.clone, 'fetch', '-q', 'origin');
  git(w.clone, 'branch', 'feature', 'origin/feature');
  const old = git(w.clone, 'rev-parse', 'feature');
  // The author amends their commit and force-pushes: the old one is gone from the branch.
  fs.writeFileSync(path.join(w.seed, 'other.txt'), 'amended\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '--amend', '--no-edit');
  git(w.seed, 'push', '-qf', 'origin', 'HEAD:feature');
  const rewritten = git(w.seed, 'rev-parse', 'HEAD');

  // Into the clone only: its branch is the old history, so git will not move it — said as such, not as a raw rejection.
  const refused = await service.call('giveBack', { repoId: repo.id, prId: 7 });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /author rewrote the branch[\s\S]*"Push to the PR" sends the fixes straight to origin/);
  assert.equal(git(w.clone, 'rev-parse', 'feature'), old, 'the clone\'s branch is not moved');

  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, push: true });
  assert.equal(given.ok, true, given.error);
  assert.equal(given.count, 1);
  assert.equal(given.pushed.direct, true);
  assert.equal(given.pushed.cloneBehind, true);
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature~1'), rewritten, 'on the rewritten commit; the old one is not brought back');
  assert.equal(git(w.origin, 'show', 'refs/heads/feature:app.js'), 'function add(a, b) {\n  return a + b;\n}');
  assert.equal(git(w.origin, 'show', 'refs/heads/feature:other.txt'), 'amended');
  assert.ok(service.store.fix(fix.id).returnedAt);
  assert.equal(git(w.clone, 'rev-parse', 'feature'), old, 'and the clone is still left as it was');
});

test('with nothing waiting, a workshop on a rewritten branch follows the new tip before the next fix', { skip }, async () => {
  const { service, repo, w, claude } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => {
      assert.equal(fs.readFileSync(path.join(options.cwd, 'other.txt'), 'utf8'), 'amended\n', 'written on the rewritten branch');
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return b + a;\n}\n');
      return { structured: { fixed: true, summary: 'again' } };
    },
  ]);
  const { finding: f, fix } = await fixed(service, repo);
  assert.equal((await service.call('dropFix', { fixId: fix.id })).ok, true);
  fs.writeFileSync(path.join(w.seed, 'other.txt'), 'amended\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '--amend', '--no-edit');
  git(w.seed, 'push', '-qf', 'origin', 'HEAD:feature');
  const rewritten = git(w.seed, 'rev-parse', 'HEAD');
  const again = await service.call('fix', { findingId: f.id });
  assert.equal(again.ok, true, again.error);
  assert.equal(claude.runs.length, 3);
  assert.equal(git(again.fix.workspace, 'rev-parse', `${again.fix.sha}~1`), rewritten);
});

test('fixes of a PR squash-merged meanwhile go on a new branch from the target: only the fixes, not the PR\'s commits again', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);
  git(w.seed, 'checkout', '-q', 'main');
  git(w.seed, 'merge', '-q', '--squash', 'feature');
  git(w.seed, 'commit', '-qm', 'Subtract instead (#7)');
  git(w.seed, 'push', '-q', 'origin', 'main');
  git(w.origin, 'branch', '-D', 'feature');
  forgeState.prs[0].state = 'MERGED';
  await service.engine.loadPr(repo.id, 7);
  const squashed = git(w.origin, 'rev-parse', 'main');

  const moved = await service.call('giveBack', { repoId: repo.id, prId: 7, toBranch: 'feature-review-fixes', push: true });
  assert.equal(moved.ok, true, moved.error);
  assert.equal(moved.from, 'target');
  assert.equal(moved.pushed.ok, true, moved.pushed.output);
  assert.equal(git(w.origin, 'rev-parse', 'feature-review-fixes~1'), squashed, 'straight on the target as it is now');
  assert.equal(git(w.origin, 'rev-list', '--count', 'main..feature-review-fixes'), '1', 'the fix and nothing else');
  assert.equal(git(w.origin, 'show', 'feature-review-fixes:app.js'), 'function add(a, b) {\n  return a + b;\n}');
  assert.equal(git(fix.workspace, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature', 'the workshop is back on its branch');
  assert.equal(git(fix.workspace, 'status', '--porcelain'), '');
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 0);
});

test('a change elsewhere: prepared again told what its check said; its pull request read again — merged, declined', { skip }, async () => {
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
  const { service, repo, forgeState, claude } = setup([
    reviewRun,
    async () => ({ structured: { fixed: false, summary: '', reason: 'backend first', elsewhere: [{ repo: 'Backend', change: 'Add `openedAt` to Dto.' }] } }),
    change('class Dto { String id; String openedAt; }\n'),
    async (options) => {
      // Not discarded first: told what the last attempt did and what the check said.
      assert.match(options.prompt, /EL INTENTO ANTERIOR[\s\S]*Lo que hizo: Added the field\.[\s\S]*No pasó el check[\s\S]*boom-from-the-check/);
      return change('class Dto { String id; java.time.Instant openedAt; }\n')(options);
    },
    async (options) => {
      assert.match(options.prompt, /PR #501[\s\S]*lo rechazaron/);
      assert.match(options.prompt, /use a String/);
      return change('class Dto { String id; String openedAt; }\n')(options);
    },
  ]);
  const backend = service.store.saveRepo({ name: 'Backend', provider: 'GITHUB', owner: 'me', slug: 'backend', localPath: clone, token: 'secret', checkCommand: 'echo boom-from-the-check; exit 1' });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [first] = service.store.findingsForPr(repo.id, 7);
  const fixedRow = (await service.call('fix', { findingId: first.id })).fix;
  const args = { fixId: fixedRow.id, index: 0 };

  const red = await service.call('crossfixPrepare', args);
  assert.equal(red.job.check.state, 'FAILED');
  const again = await service.call('crossfixPrepare', args);
  assert.equal(again.ok, true, again.error);
  assert.match(again.job.diff, /java\.time\.Instant/);

  const opened = await service.call('crossfixPublish', args);
  assert.equal(opened.prId, 501, JSON.stringify(opened));
  let job = (await service.call('pr', { repoId: repo.id, prId: 7 })).crossfixes[fixedRow.id][0].job;
  assert.equal(job.state, 'OPENED');
  assert.equal(job.remote.state, 'UNKNOWN', 'not read yet');

  // Merged on the backend: read again, said as merged, and not prepared again.
  const pr501 = { id: 501, title: 'Return openedAt in Dto', author: 'Me', sourceBranch: job.branch, targetBranch: 'main', headSha: job.sha, state: 'MERGED', createdOn: '2026-09-03 10:00', updatedOn: '2026-09-04 10:00', approvedBy: [], changesRequestedBy: [] };
  forgeState.prs.push(pr501);
  const tracked = await service.call('crossfixTrack', args);
  assert.equal(tracked.ok, true, tracked.error);
  assert.equal(tracked.job.remote.state, 'MERGED');
  assert.ok(tracked.job.checkedAt);
  assert.match((await service.call('crossfixPrepare', args)).error, /merged already as #501/);

  // Gone from the open list only: closed, not guessed as declined.
  service.store.setPref(service.crossfix.key(fixedRow.id, 0), JSON.stringify({ ...tracked.job, seen: null, remote: undefined, busy: undefined, publishing: undefined }));
  service.store.reconcileOpen(backend.id, []);
  assert.equal(service.crossfix.state(fixedRow.id, 0).remote.state, 'CLOSED');
  assert.match((await service.call('crossfixPrepare', args)).error, /was closed\. Check how first/);

  // Declined: prepared again, told so.
  pr501.state = 'DECLINED';
  assert.equal((await service.call('crossfixTrack', args)).job.remote.state, 'DECLINED');
  service.store.saveRepo({ ...service.store.repo(backend.id), token: '', checkCommand: '' });
  const redo = await service.call('crossfixPrepare', { ...args, note: 'use a String' });
  assert.equal(redo.ok, true, redo.error);
  assert.equal(redo.job.state, 'PREPARED');
  assert.equal(claude.runs.length, 5);
});

test('what the board says about merging stays true: a refusal the build has answered goes, an auto-merge taken back on Forgejo goes, approvals are counted', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const client = service.engine.forge.of(repo);
  const head = service.store.pr(repo.id, 7).headSha;
  // Refused while the build ran; the build has passed since.
  service.store.setMergeRefusal(repo.id, 7, { reason: 'checks-pending', message: 'The build has not finished.', headSha: head, at: new Date(Date.now() - 60000).toISOString() });
  service.store.setChecks(repo.id, 7, { state: 'SUCCESS', headSha: head, at: new Date().toISOString(), failed: [], pending: [], names: ['ci'] });
  let board = await service.call('dashboard');
  assert.equal(board.rows[0].pr.mergeRefusal, null, 'the board does not say a refusal the build has answered');
  assert.equal(service.store.pr(repo.id, 7).mergeRefusal, null, 'and it is cleared');
  assert.equal((await service.call('pr', { repoId: repo.id, prId: 7 })).mergeRefusal, null);
  // Approvals against what the target requires, once the stances were read in this run.
  client.mergeRules = async () => ({ requiredApprovals: 2, requiredChecks: [], checksRequired: false, canMerge: null, blockOnChangesRequested: null, enforced: true });
  await service.engine.readMergeRules(repo.id, service.store.pr(repo.id, 7).targetBranch);
  board = await service.call('dashboard');
  assert.equal(board.rows[0].approvals, null, 'stances never read: no count');
  await service.engine.loadPr(repo.id, 7);
  service.store.syncApprovals(repo.id, 7, { approvedBy: ['Bea'], changesRequestedBy: [] });
  board = await service.call('dashboard');
  assert.deepEqual([board.rows[0].approvals.have, board.rows[0].approvals.need], [1, 2]);
  // Forgejo: a merge scheduled from here and taken back there.
  const fj = service.store.saveRepo({ name: 'On Forgejo', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'me', slug: 'demo', localPath: w.clone, token: 'secret' });
  service.store.upsertPr(fj.id, forgeState.prs[0]);
  const asked = [];
  let still = false;
  client.autoMergeScheduled = async (prId, since) => { asked.push([prId, since]); return still; };
  client.checks = async () => ({ state: 'PENDING', failed: [], pending: [{ name: 'ci' }], checks: [{ name: 'ci' }] });
  const scheduledAt = new Date().toISOString();
  service.store.setAutoMerge(fj.id, 7, { headSha: forgeState.prs[0].headSha, at: scheduledAt, strategy: 'MERGE_COMMIT' });
  still = null;
  assert.equal(await service.engine.reconcileAutoMerge(fj.id, 7), null);
  assert.ok(service.store.pr(fj.id, 7).autoMerge, 'the timeline could not say: kept');
  still = true;
  assert.equal(await service.engine.reconcileAutoMerge(fj.id, 7), true);
  assert.ok(service.store.pr(fj.id, 7).autoMerge);
  assert.deepEqual(asked.at(-1), [7, scheduledAt], 'asked since it was scheduled');
  // The list refresh asks too, and not again within ten minutes.
  still = false;
  service.engine.autoMergeReadAt.clear();
  await service.engine.sweepChecks(fj.id);
  assert.equal(service.store.pr(fj.id, 7).autoMerge, null, 'taken back on Forgejo: no longer said');
  const before = asked.length;
  service.store.setAutoMerge(fj.id, 7, { headSha: forgeState.prs[0].headSha, at: new Date().toISOString(), strategy: 'MERGE_COMMIT' });
  await service.engine.sweepChecks(fj.id);
  assert.equal(asked.length, before, 'asked at most every ten minutes per pull request');
  board = await service.call('dashboard');
  assert.ok(board.rows.find((row) => row.repoId === fj.id).pr.autoMerge);
});
