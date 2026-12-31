'use strict';

/*
 * After the merge: a merge that went through and turned its target red. The
 * target's build of the merge commit is watched a bounded number of times,
 * said once when red (not when the target was red the same way before), and
 * the way on — fix it on a new branch from the target, or revert the merge —
 * is a new branch and a new pull request, never a push to the target. Real git
 * in a temporary folder, a fake forge and a scripted Claude.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {
  sqlite = null;
}
const skip = sqlite ? false : 'node:sqlite needs Node 22 or newer';

process.env.GIT_AUTHOR_NAME = 'Test';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = 'Test';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

require('../electron/review-claude').ClaudeRunner.prototype.run = async function realClaudeInATest(options) {
  throw new Error(`A test reached the real Claude CLI (kind: ${options?.kind}). Script it instead.`);
};

const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

/** An origin whose main already has feature merged into it (a real merge commit), and a clone of it. */
function world({ squash = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-after-merge-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  git(root, 'init', '--bare', origin);
  git(root, 'clone', origin, seed);
  fs.writeFileSync(path.join(seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'base');
  git(seed, 'push', 'origin', 'HEAD:main');
  const base = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'checkout', '-b', 'feature');
  fs.writeFileSync(path.join(seed, 'app.js'), 'function add(a, b) {\n  return a - b;\n}\n');
  git(seed, 'commit', '-am', 'change');
  git(seed, 'push', 'origin', 'feature');
  const head = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'checkout', 'main');
  if (squash) {
    git(seed, 'merge', '--squash', 'feature');
    git(seed, 'commit', '-m', 'Subtract instead (#7)');
  } else git(seed, 'merge', '--no-ff', '-m', 'Merged in feature (pull request #7)', 'feature');
  git(seed, 'push', 'origin', 'main');
  const merge = git(seed, 'rev-parse', 'HEAD');
  git(root, 'clone', origin, clone);
  return { root, origin, seed, clone, head, base, merge };
}

function setup({ squash = false, provider = 'GITHUB', script = [] } = {}) {
  const { ReviewService } = require('../electron/review-service');
  const w = world({ squash });
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const notes = [];
  const fs_ = { prs: [], calls: [], builds: {}, created: [] };
  const client = {
    listOpen: async () => ({ prs: fs_.prs.filter((pr) => pr.state === 'OPEN'), etag: null, notModified: false }),
    get: async (prId) => fs_.prs.find((pr) => pr.id === prId) ?? null,
    comments: async () => [],
    merge: async (prId, options) => { fs_.calls.push(`merge:${options.strategy}`); const pr = fs_.prs.find((one) => one.id === prId); pr.state = 'MERGED'; pr.mergeCommit = w.merge; return fs_.mergeAnswer ?? w.merge; },
    checks: async (sha) => {
      fs_.calls.push(`checks:${sha.slice(0, 7)}`);
      const said = fs_.builds[sha];
      if (!said) return { state: 'NONE', checks: [], failed: [], pending: [] };
      return { checks: [...(said.failed ?? []), ...(said.pending ?? [])], failed: [], pending: [], ...said };
    },
    createPr: async (options) => { fs_.calls.push(`createPr:${options.source}->${options.destination}`); fs_.created.push(options); return { id: 900, url: 'https://example.test/pr/900' }; },
  };
  const service = new ReviewService({
    db,
    secrets: { encrypt: (text) => `enc:${text}`, decrypt: (cipher) => cipher.replace(/^enc:/, '') },
    fetch: async () => { throw new Error('no network in tests'); },
    profiles: { list: () => [{ id: 'p', name: 'Main' }] },
    resolvePath: async () => process.env.PATH,
    notify: (title, body) => notes.push(`${title} | ${body}`),
    emit: () => {},
    dataDir: w.root,
    DatabaseSync: sqlite.DatabaseSync,
  });
  const forge = { of: () => client };
  const runs = [];
  const claude = {
    runs,
    run: async (options) => {
      runs.push(options);
      const answer = script.shift();
      if (!answer) throw new Error(`no scripted answer for run ${runs.length} (${options.kind})`);
      return { ok: true, text: '', stderr: '', structured: null, toolUses: 3, denials: [], limits: [], ...(await answer(options)) };
    },
  };
  for (const holder of [service, service.engine, service.fixer]) {
    holder.forge = forge;
    holder.claude = claude;
  }
  const repo = service.store.saveRepo({ name: 'Demo App', provider, owner: 'me', slug: 'demo', localPath: w.clone, token: 'secret' });
  fs_.prs.push({ id: 7, title: 'Subtract instead', author: 'Ana', sourceBranch: 'feature', targetBranch: 'main', headSha: w.head, state: 'OPEN', createdOn: '2026-09-01 10:00', updatedOn: '2026-09-02 10:00', approvedBy: [], changesRequestedBy: [] });
  return { service, w, fs: fs_, repo, notes, claude };
}

/** As if the merge had happened this long ago, so the watch's clock lets the next read through. */
function age(service, repoId, prId, ms) {
  const pr = service.store.pr(repoId, prId);
  const back = (iso) => (iso ? new Date(Date.parse(iso) - ms).toISOString() : iso);
  service.store.setAfterMerge(repoId, prId, { ...pr.afterMerge, mergedAt: back(pr.afterMerge.mergedAt), readAt: back(pr.afterMerge.readAt) });
}

async function mergedHere(t) {
  await t.service.engine.refreshPrs(t.repo.id, { force: true });
  t.fs.builds[t.w.head] = { state: 'SUCCESS' };
  const done = await t.service.call('merge', { repoId: t.repo.id, prId: 7, strategy: 'MERGE_COMMIT' });
  assert.ok(done.ok, done.error);
  return t.service.store.pr(t.repo.id, 7).afterMerge;
}

test('a merge from here is watched: read a bounded number of times, red said once, green ends it', { skip }, async () => {
  const t = setup();
  const { engine } = t.service;
  const watch = await mergedHere(t);
  assert.equal(watch.state, 'WATCHING');
  assert.equal(watch.mergeCommit, t.w.merge, 'GitHub answers with the merge commit');
  assert.equal(watch.strategy, 'MERGE_COMMIT');
  // Not read the moment it merged: the CI has not started.
  await engine.sweepAfterMerge(t.repo);
  assert.equal(t.fs.calls.filter((c) => c === `checks:${t.w.merge.slice(0, 7)}`).length, 0);

  age(t.service, t.repo.id, 7, 2 * 60 * 1000);
  t.fs.builds[t.w.merge] = { state: 'PENDING', pending: [{ name: 'ci/build' }] };
  await engine.sweepAfterMerge(t.repo);
  assert.equal(t.service.store.pr(t.repo.id, 7).afterMerge.state, 'WATCHING');
  // Asked a moment ago: not again.
  await engine.sweepAfterMerge(t.repo);
  assert.equal(t.service.store.pr(t.repo.id, 7).afterMerge.reads, 1);

  age(t.service, t.repo.id, 7, 5 * 60 * 1000);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci/build', url: 'https://ci.test/1' }] };
  await engine.sweepAfterMerge(t.repo);
  const red = t.service.store.pr(t.repo.id, 7).afterMerge;
  assert.equal(red.state, 'RED');
  assert.deepEqual(red.failed.map((one) => one.name), ['ci/build']);
  assert.equal(t.notes.length, 1);
  assert.match(t.notes[0], /main went red after #7 · Demo App \| ci\/build failed on/);
  // Read again, still red: not said twice.
  await engine.readAfterMerge(t.repo.id, 7, { force: true });
  assert.equal(t.notes.length, 1);

  const view = t.service.prView(t.repo.id, 7).afterMerge;
  assert.equal(view.canFix, true);
  assert.equal(view.canRevert, true);

  // A re-run turned it green: the watch ends, nothing more is read.
  t.fs.builds[t.w.merge] = { state: 'SUCCESS' };
  await engine.readAfterMerge(t.repo.id, 7, { force: true });
  assert.equal(t.service.store.pr(t.repo.id, 7).afterMerge.state, 'GREEN');
  const { afterMergeWants } = require('../electron/review-engine');
  assert.equal(afterMergeWants(t.service.store.pr(t.repo.id, 7).afterMerge, Date.now() + 3600e3), false);
});

test('a build that never reports is given up on after its reads, said as not known', { skip }, async () => {
  const t = setup();
  const { AFTER_MERGE_READS } = require('../electron/review-engine');
  await mergedHere(t);
  for (let i = 0; i < AFTER_MERGE_READS; i += 1) await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  const watch = t.service.store.pr(t.repo.id, 7).afterMerge;
  assert.equal(watch.state, 'UNKNOWN');
  assert.equal(watch.reads, AFTER_MERGE_READS);
  assert.equal(t.notes.length, 0);
  // The sweep leaves it alone from now on.
  const before = t.fs.calls.length;
  age(t.service, t.repo.id, 7, 10 * 60 * 1000);
  await t.service.engine.sweepAfterMerge(t.repo);
  assert.equal(t.fs.calls.length, before);
});

test('a target that was already red the same way before the merge is not blamed on it', { skip }, async () => {
  const t = setup();
  await mergedHere(t);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'lint' }] };
  t.fs.builds[t.w.base] = { state: 'FAILED', failed: [{ name: 'lint' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  const watch = t.service.store.pr(t.repo.id, 7).afterMerge;
  assert.equal(watch.state, 'RED');
  assert.equal(watch.alreadyRed.sha, t.w.base, 'the merge commit\'s first parent');
  assert.equal(t.notes.length, 0);
  const view = t.service.prView(t.repo.id, 7).afterMerge;
  assert.equal(view.canFix, false, 'nothing this merge did to fix');
});

test('seen merged (not from here): the merge commit is asked of the forge, and the watch starts once', { skip }, async () => {
  const t = setup();
  await t.service.engine.refreshPrs(t.repo.id, { force: true });
  Object.assign(t.fs.prs[0], { state: 'MERGED', mergeCommit: null });
  await t.service.engine.loadPr(t.repo.id, 7);
  const watch = t.service.store.pr(t.repo.id, 7).afterMerge;
  assert.equal(watch.by, 'seen');
  assert.equal(watch.mergeCommit, null);
  t.fs.prs[0].mergeCommit = t.w.merge;
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  assert.equal(t.service.store.pr(t.repo.id, 7).afterMerge.mergeCommit, t.w.merge);
  // Read again: the same merge is not watched from the start again.
  await t.service.engine.loadPr(t.repo.id, 7);
  assert.equal(t.service.store.pr(t.repo.id, 7).afterMerge.state, 'RED');
});

test('a merge Forgejo did by itself is followed when it leaves the list; an old merge opened from the history is not watched', { skip }, async () => {
  const t = setup({ provider: 'FORGEJO' });
  await t.service.engine.refreshPrs(t.repo.id, { force: true });
  t.service.store.setAutoMerge(t.repo.id, 7, { headSha: t.w.head, at: new Date().toISOString(), strategy: 'SQUASH' });
  Object.assign(t.fs.prs[0], { state: 'MERGED', mergeCommit: t.w.merge });
  await t.service.engine.refreshPrs(t.repo.id, { force: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const watch = t.service.store.pr(t.repo.id, 7).afterMerge;
  assert.equal(t.service.store.pr(t.repo.id, 7).state, 'MERGED');
  assert.equal(watch?.by, 'auto');
  assert.equal(watch.strategy, 'SQUASH');
  assert.equal(watch.mergeCommit, t.w.merge);

  const u = setup();
  await u.service.engine.refreshPrs(u.repo.id, { force: true });
  u.fs.prs[0].state = 'MERGED';
  await u.service.engine.refreshPrs(u.repo.id, { force: true });
  // Gone from the list a day ago, opened now from the history: its merge is long past.
  u.service.store.run('UPDATE cr_pr SET closed_at = ? WHERE repo_id = ? AND pr_id = 7', new Date(Date.now() - 24 * 3600e3).toISOString(), u.repo.id);
  await u.service.engine.loadPr(u.repo.id, 7);
  assert.equal(u.service.store.pr(u.repo.id, 7).afterMerge, null);
});

test('Revert this merge: a new branch from the target with the merge taken back, pushed new and opened as a PR — the target untouched', { skip }, async () => {
  const t = setup();
  await mergedHere(t);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci/build', url: 'https://ci.test/1' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  const prepared = await t.service.call('afterMergePrepare', { repoId: t.repo.id, prId: 7, kind: 'revert' });
  assert.ok(prepared.ok, prepared.error);
  assert.equal(prepared.job.state, 'PREPARED');
  assert.equal(prepared.job.branch, 'revert-pr-7');
  assert.match(prepared.job.diff, /-  return a - b;\n\+  return a \+ b;/);
  assert.match(prepared.job.title, /^Revert #7: Subtract instead/);
  // Nothing left the copy yet.
  assert.throws(() => git(t.w.origin, 'rev-parse', '--verify', 'refs/heads/revert-pr-7'));

  const published = await t.service.call('afterMergePublish', { repoId: t.repo.id, prId: 7 });
  assert.ok(published.ok, published.error);
  assert.equal(published.prId, 900);
  assert.deepEqual(t.fs.calls.filter((c) => c.startsWith('createPr')), ['createPr:revert-pr-7->main']);
  assert.match(t.fs.created[0].description, /ci\/build — https:\/\/ci\.test\/1/);
  assert.equal(git(t.w.origin, 'rev-parse', 'refs/heads/main'), t.w.merge, 'the target itself is never pushed to');
  assert.equal(git(t.w.origin, 'show', 'refs/heads/revert-pr-7:app.js'), 'function add(a, b) {\n  return a + b;\n}');
  const view = t.service.prView(t.repo.id, 7).afterMerge;
  assert.equal(view.job.state, 'OPENED');
  assert.equal(view.job.dir, undefined);
  // A second prepare does not lose the record of the opened one.
  assert.match((await t.service.call('afterMergePrepare', { repoId: t.repo.id, prId: 7, kind: 'revert' })).error, /open already as #900/);
});

test('a squash is reverted as its one commit; a merge of unknown shape with one parent is refused, not half reverted', { skip }, async () => {
  const t = setup({ squash: true });
  await mergedHere(t);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  // Merged from here with a merge commit chosen, yet one parent: not what it looks like, so not reverted.
  const refused = await t.service.call('afterMergePrepare', { repoId: t.repo.id, prId: 7, kind: 'revert' });
  assert.match(refused.error, /as its own commits/);
  assert.equal(t.service.prView(t.repo.id, 7).afterMerge.job.state, 'FAILED');
  const pr = t.service.store.pr(t.repo.id, 7);
  t.service.store.setAfterMerge(t.repo.id, 7, { ...pr.afterMerge, strategy: 'SQUASH' });
  const prepared = await t.service.call('afterMergePrepare', { repoId: t.repo.id, prId: 7, kind: 'revert' });
  assert.ok(prepared.ok, prepared.error);
  assert.match(prepared.job.diff, /\+  return a \+ b;/);
});

test('Fix the build on the target: Claude in a copy on a new branch, told what failed, the PR opened into the target', { skip }, async () => {
  const t = setup({
    script: [async (options) => {
      assert.match(options.prompt, /El build de main en Demo App quedó en rojo después de mergear el PR #7/);
      assert.match(options.prompt, /ci\/build — https:\/\/ci\.test\/1/);
      assert.match(options.prompt, /fix-main-build-after-7/);
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a + b; // fixed\n}\n');
      return { structured: { title: 'Make add add again', summary: 'add returned a - b.' } };
    }],
  });
  await mergedHere(t);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci/build', url: 'https://ci.test/1' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  const prepared = await t.service.call('afterMergePrepare', { repoId: t.repo.id, prId: 7, kind: 'fix' });
  assert.ok(prepared.ok, prepared.error);
  assert.equal(prepared.job.branch, 'fix-main-build-after-7');
  assert.equal(prepared.job.title, 'Make add add again');
  const published = await t.service.call('afterMergePublish', { repoId: t.repo.id, prId: 7 });
  assert.ok(published.ok, published.error);
  assert.deepEqual(t.fs.calls.filter((c) => c.startsWith('createPr')), ['createPr:fix-main-build-after-7->main']);
  assert.equal(git(t.w.origin, 'rev-parse', 'refs/heads/main'), t.w.merge);

  // Green again since: nothing to fix, said before any copy is made.
  const u = setup();
  await mergedHere(u);
  u.fs.builds[u.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  await u.service.engine.readAfterMerge(u.repo.id, 7, { force: true });
  u.fs.builds[u.w.merge] = { state: 'SUCCESS' };
  assert.match((await u.service.call('afterMergePrepare', { repoId: u.repo.id, prId: 7, kind: 'fix' })).error, /is not red any more/);
  assert.equal(u.claude.runs.length, 0);
});

test('dismiss stops saying it', { skip }, async () => {
  const t = setup();
  await mergedHere(t);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  assert.ok(t.service.prView(t.repo.id, 7).afterMerge);
  assert.ok((await t.service.call('afterMergeDismiss', { repoId: t.repo.id, prId: 7 })).ok);
  assert.equal(t.service.prView(t.repo.id, 7).afterMerge, null);
  const { afterMergeWants } = require('../electron/review-engine');
  assert.equal(afterMergeWants(t.service.store.pr(t.repo.id, 7).afterMerge, Date.now() + 3600e3), false);
});

test('the panel draws the after-merge banner per state', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'extensions', 'code-review', 'panel.html'), 'utf8');
  const source = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const pick = (name) => {
    const at = source.search(new RegExp(`\\n  (?:var|function) ${name}\\b`));
    assert.ok(at >= 0, `the panel no longer defines ${name}`);
    const rest = source.slice(at + 1);
    const end = rest.slice(1).search(/\n  (?:var|function|\/\*\*|\/\*|\/\/|\$\(|host\.|draw\(\)|[A-Za-z$_][\w$]*\s*(?:=|\())/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  };
  const context = { state: { busy: {}, repoId: 'r', prId: 7, open: {}, edits: {} }, sha7: (s) => String(s || '').slice(0, 7), md: (s) => String(s), isOpen: () => false, plainDiffHtml: (d) => `<pre>${d}</pre>`, busyAttr: () => '', prKey: (n) => `${n}:r:7` };
  vm.createContext(context);
  vm.runInContext([pick('esc'), pick('edit'), pick('afterMergeHtml'), pick('redTargetsHtml')].join('\n'), context);
  const v = (afterMerge, state = 'MERGED') => ({ pr: { id: 7, state, targetBranch: 'main' }, afterMerge });
  assert.equal(context.afterMergeHtml(v({ state: 'RED' }, 'OPEN')), '');
  assert.equal(context.afterMergeHtml(v(null)), '');
  const red = context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', mergeCommit: 'abcdef1234', failed: [{ name: '<ci>', url: 'https://ci.test/1' }], canFix: true, canRevert: true }));
  assert.match(red, /The build of main went red after this merge/);
  assert.match(red, /&lt;ci&gt; ↗/);
  assert.match(red, /data-act="after-merge-prepare" data-kind="fix"[^>]*>Fix the build on main</);
  assert.match(red, /data-kind="revert"[^>]*>Revert this merge</);
  const noFix = context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', mergeCommit: 'abcdef1234', failed: [], canFix: false, canRevert: true }));
  assert.ok(!/data-kind="fix"/.test(noFix));
  const was = context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', alreadyRed: { sha: '1234567aaa' }, failed: [{ name: 'lint' }] }));
  assert.match(was, /was before this merge/);
  assert.ok(!/after-merge-prepare/.test(was));
  const ready = context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', failed: [], job: { state: 'PREPARED', kind: 'revert', branch: 'revert-pr-7', base: 'main', sha: 'fedcba9876', stat: ' app.js | 2 +-', check: { state: 'FAILED', output: 'x' } } }));
  assert.match(ready, /Push and open the PR anyway/);
  assert.match(ready, /Nothing is pushed to main itself/);
  const opened = context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', failed: [], job: { state: 'OPENED', kind: 'revert', prId: 900, url: 'https://x/900', branch: 'revert-pr-7' } }));
  assert.match(opened, /Revert opened as/);
  assert.match(opened, /#900 ↗/);
  assert.match(context.afterMergeHtml(v({ state: 'WATCHING', targetBranch: 'main', mergeCommit: 'abcdef1234', pending: 2 })), /Watching the build of main after the merge.*2 still running/);
  assert.match(context.afterMergeHtml(v({ state: 'GREEN', targetBranch: 'main', mergeCommit: 'abcdef1234' })), /passed after the merge/);
  // Prepare it differently: the note box opens under a prepared fix, and under a fix that failed.
  const fixReady = (edits) => {
    context.state.edits = edits;
    return context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', failed: [], canFix: true, job: { state: 'PREPARED', kind: 'fix', branch: 'fix-main-build-after-7', base: 'main', sha: 'fedcba9876', note: 'only the test' } }));
  };
  assert.match(fixReady({}), /data-act="after-merge-redo"[^>]*>Prepare it differently…/);
  assert.match(fixReady({}), /asked: only the test/);
  assert.ok(!/<textarea/.test(fixReady({})));
  assert.match(fixReady({ 'after-merge-note:r:7': 'look at <db>' }), /<textarea[^>]*data-edit="after-merge-note:r:7"[^>]*>look at &lt;db&gt;<\/textarea>[\s\S]*data-kind="fix" data-note="1">Prepare it again/);
  context.state.edits = {};
  const failedFix = context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', failed: [], canFix: true, canRevert: true, job: { state: 'FAILED', kind: 'fix', error: 'Nothing was changed: flaky.' } }));
  assert.match(failedFix, /Nothing was changed: flaky/);
  assert.match(failedFix, /<textarea[^>]*data-edit="after-merge-note:r:7"/);
  assert.ok(!/after-merge-redo/.test(context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', failed: [], job: { state: 'PREPARED', kind: 'revert', branch: 'b', base: 'main', sha: 'fedcba9876' } }))), 'a revert is what it is: nothing to prepare differently');
  // A revert under later work on the same files: said before the push.
  const later = context.afterMergeHtml(v({ state: 'RED', targetBranch: 'main', failed: [], job: { state: 'PREPARED', kind: 'revert', branch: 'b', base: 'main', sha: 'fedcba9876', later: { count: 2, commits: [{ sha: 'abc1234', subject: 'Use <sub>' }] } } }));
  assert.match(later, /2 later commits on main touch the same files/);
  assert.match(later, /abc1234<\/span> Use &lt;sub&gt;/);

  // The board: one line per red target, the way on.
  const board = context.redTargetsHtml([
    { repoId: 'r', repoName: 'Demo', targetBranch: 'main', prId: 7, title: 'Subtract', failed: [{ name: 'ci' }], opened: null },
    { repoId: 's', repoName: 'Other', targetBranch: 'develop', prId: 3, title: 'X', failed: [], opened: { kind: 'revert', prId: 900, url: 'https://x/900' } },
  ]);
  assert.match(board, /main<\/span> of Demo went red after #7<\/strong> Subtract <span class="faint">· ci failed/);
  assert.match(board, /data-act="open-pr" data-repo="r" data-pr="7"[^>]*>Fix or revert…/);
  assert.match(board, /Revert opened as<\/span><button[^>]*data-url="https:\/\/x\/900">#900 ↗/);
  assert.match(board, /data-pr="3"[^>]*>Open #3/);
  assert.equal(context.redTargetsHtml(undefined), '');
});

test('redTargets: one line per target, the merge that did it; green, dismissed or a day old ends it', () => {
  const { redTargets } = require('../electron/review-rules');
  const now = Date.parse('2026-12-05T12:00:00Z');
  const at = (minutes) => new Date(now - minutes * 60e3).toISOString();
  const pr = (id, watch) => ({ id, title: `PR ${id}`, afterMerge: { targetBranch: 'main', failed: [{ name: 'ci' }], ...watch } });
  // #2 broke main, #3 merged after onto red (red the same way), #4 still watched: main is red because of #2.
  const prs = [pr(1, { state: 'GREEN', mergedAt: at(90) }), pr(2, { state: 'RED', mergedAt: at(60) }), pr(3, { state: 'RED', alreadyRed: { sha: 'x' }, mergedAt: at(30) }), pr(4, { state: 'WATCHING', mergedAt: at(5) })];
  assert.deepEqual(redTargets(prs, now).map((one) => [one.targetBranch, one.prId]), [['main', 2]]);
  // A later merge went green: main is green again.
  assert.deepEqual(redTargets([...prs, pr(5, { state: 'GREEN', mergedAt: at(1) })], now), []);
  // Dismissed: dealt with elsewhere.
  assert.deepEqual(redTargets([pr(2, { state: 'RED', mergedAt: at(60), dismissedAt: at(10) }), pr(3, { state: 'RED', alreadyRed: { sha: 'x' }, mergedAt: at(30) })], now), []);
  // A day old: not said any more.
  assert.deepEqual(redTargets([pr(2, { state: 'RED', mergedAt: at(25 * 60) })], now), []);
  // Each target on its own.
  const two = redTargets([pr(2, { state: 'RED', mergedAt: at(60) }), { id: 9, title: 'D', afterMerge: { targetBranch: 'develop', state: 'RED', mergedAt: at(10), failed: [] } }], now);
  assert.deepEqual(two.map((one) => one.targetBranch).sort(), ['develop', 'main']);
});

test('the board says a target a merge left red once, with the revert opened for it', { skip }, async () => {
  const t = setup();
  await mergedHere(t);
  assert.deepEqual(t.service.dashboard().redTargets, []);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  let red = t.service.dashboard().redTargets;
  assert.equal(red.length, 1);
  assert.deepEqual([red[0].repoName, red[0].targetBranch, red[0].prId, red[0].opened], ['Demo App', 'main', 7, null]);
  assert.ok((await t.service.call('afterMergePrepare', { repoId: t.repo.id, prId: 7, kind: 'revert' })).ok);
  assert.ok((await t.service.call('afterMergePublish', { repoId: t.repo.id, prId: 7 })).ok);
  red = t.service.dashboard().redTargets;
  assert.deepEqual(red[0].opened, { kind: 'revert', prId: 900, url: 'https://example.test/pr/900' });
  // Teams and the MCP read the same: a second fix is not started.
  assert.equal(t.service.mergeStatus(t.repo.id, 7).afterMerge.opened.prId, 900);
  assert.ok((await t.service.call('afterMergeDismiss', { repoId: t.repo.id, prId: 7 })).ok);
  assert.deepEqual(t.service.dashboard().redTargets, []);
});

test('red is said once even when two reads meet, and not while the commit it merged onto is still building', { skip }, async () => {
  const t = setup();
  await mergedHere(t);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  t.fs.builds[t.w.base] = { state: 'PENDING', pending: [{ name: 'ci' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  let watch = t.service.store.pr(t.repo.id, 7).afterMerge;
  assert.equal(watch.state, 'RED');
  assert.equal(t.notes.length, 0, 'the target before it may be what broke');
  assert.equal(watch.notifiedAt, null);
  // It finished red the same way: not this merge.
  t.fs.builds[t.w.base] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  watch = t.service.store.pr(t.repo.id, 7).afterMerge;
  assert.ok(watch.alreadyRed);
  assert.equal(t.notes.length, 0);

  const u = setup();
  await mergedHere(u);
  u.fs.builds[u.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  const both = await Promise.all([u.service.engine.readAfterMerge(u.repo.id, 7, { force: true }), u.service.engine.readAfterMerge(u.repo.id, 7, { force: true })]);
  assert.equal(both[0], both[1], 'the second ask joined the first');
  assert.equal(u.notes.length, 1);
  assert.equal(u.service.store.pr(u.repo.id, 7).afterMerge.reads, 1);
});

test('revert: to the live forge of a moved repository, never its archive; a taken name skipped; later work on the same files warned', { skip }, async () => {
  const t = setup({ provider: 'FORGEJO' });
  await mergedHere(t);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  // Moved from Bitbucket: the clone's origin is the old Bitbucket address (an archive, stopped before the merge), the live forge beside it.
  const archive = path.join(t.w.root, 'archive.git');
  git(t.w.root, 'clone', '--bare', t.w.origin, archive);
  git(archive, 'update-ref', 'refs/heads/main', t.w.base);
  git(t.w.clone, 'remote', 'rename', 'origin', 'forgejo');
  git(t.w.clone, 'remote', 'add', 'origin', 'https://bitbucket.org/me/demo.git');
  git(t.w.clone, 'config', `url.${archive}.insteadOf`, 'https://bitbucket.org/me/demo.git');
  // Later work on the same file, and somebody's branch by the revert's name.
  git(t.w.seed, 'pull', '-q', 'origin', 'main');
  fs.appendFileSync(path.join(t.w.seed, 'app.js'), '// later\n');
  git(t.w.seed, 'commit', '-qam', 'Later on app.js');
  git(t.w.seed, 'push', '-q', 'origin', 'main');
  git(t.w.seed, 'push', '-q', 'origin', 'HEAD:refs/heads/revert-pr-7');
  const tip = git(t.w.origin, 'rev-parse', 'refs/heads/main');

  const prepared = await t.service.call('afterMergePrepare', { repoId: t.repo.id, prId: 7, kind: 'revert' });
  assert.ok(prepared.ok, prepared.error);
  assert.equal(prepared.job.branch, 'revert-pr-7-2', 'the name somebody has is not reused');
  assert.equal(prepared.job.later.count, 1);
  assert.match(prepared.job.later.commits[0].subject, /Later on app\.js/);
  const published = await t.service.call('afterMergePublish', { repoId: t.repo.id, prId: 7 });
  assert.ok(published.ok, published.error);
  assert.ok(git(t.w.origin, 'rev-parse', '--verify', 'refs/heads/revert-pr-7-2'), 'pushed to the live forge');
  assert.throws(() => git(archive, 'rev-parse', '--verify', 'refs/heads/revert-pr-7-2'), 'never to the archive');
  assert.equal(git(t.w.origin, 'rev-parse', 'refs/heads/main'), tip, 'the target untouched');
  assert.equal(git(archive, 'rev-parse', 'refs/heads/main'), t.w.base);
  assert.match(t.fs.created[0].description, /Careful: 1 later commit on main touches the same files[\s\S]*Later on app\.js/);
  // The copy is gone once it is opened.
  // Out of its place at once; its files are deleted in the background, from the bin it was moved to (remove-later.js).
  const scratch = path.join(t.w.root, 'code-review', 'aftermerge');
  assert.deepEqual(fs.readdirSync(scratch).filter((name) => name !== '.removing'), []);
});

test('a "merge commit" that is the pull request\'s own head (its branch fast-forwarded) is not reverted with -m 1', { skip }, async () => {
  const t = setup();
  await mergedHere(t);
  t.fs.builds[t.w.merge] = { state: 'FAILED', failed: [{ name: 'ci' }] };
  await t.service.engine.readAfterMerge(t.repo.id, 7, { force: true });
  t.service.store.run('UPDATE cr_pr SET head_sha = ? WHERE repo_id = ? AND pr_id = 7', t.w.merge.slice(0, 12), t.repo.id);
  const refused = await t.service.call('afterMergePrepare', { repoId: t.repo.id, prId: 7, kind: 'revert' });
  assert.match(refused.error, /as its own commits, not as one merge commit/);
});

test('an interrupted prepare leaves no copy behind once discarded', { skip }, async () => {
  const t = setup();
  await mergedHere(t);
  // Where prepare makes its copies: only there is one deleted (review-git refuseToDelete).
  const dir = path.join(t.service.afterMerge.scratch, 'left-copy');
  fs.mkdirSync(dir, { recursive: true });
  t.service.store.setPref('aftermerge:' + t.repo.id + ':7', JSON.stringify({ state: 'PREPARING', kind: 'revert', base: 'main', dir }));
  const job = t.service.afterMerge.state(t.repo.id, 7);
  assert.equal(job.state, 'FAILED');
  assert.match(job.error, /Interrupted/);
  assert.ok((await t.service.call('afterMergeDiscard', { repoId: t.repo.id, prId: 7 })).ok);
  assert.equal(fs.existsSync(dir), false);
});

/*
 * What a repository left on Bitbucket when it moved to Forgejo is history:
 * nothing about merging runs on it — no list read again (that opened what was
 * marked moved, Merge button and all), no build, rules or watch read, no
 * merge, update, re-run, fix, revert, author asked or status given to Teams.
 */
test('on what a moved repository left behind, nothing merge-related runs', { skip }, async () => {
  const t = setup({ provider: 'BITBUCKET' });
  const { service, fs: fs_, repo, w } = t;
  fs_.prs.push({ id: 5, title: 'Still open there', author: 'Bo', sourceBranch: 'feature', targetBranch: 'main', headSha: w.head, state: 'OPEN', createdOn: '2026-09-01 10:00', updatedOn: '2026-09-02 10:00', approvedBy: [], changesRequestedBy: [] });
  await service.engine.refreshPrs(repo.id, { force: true });
  // #7 merged on Bitbucket before the move, its target watched.
  const merged = fs_.prs.find((one) => one.id === 7);
  merged.state = 'MERGED';
  merged.mergeCommit = w.merge;
  service.store.upsertPr(repo.id, merged);
  assert.ok(service.engine.watchAfterMerge(repo.id, 7, { targetBranch: 'main', mergeCommit: w.merge, by: 'seen' }));
  age(service, repo.id, 7, 5 * 60 * 1000);
  service.store.moveRepo(repo.id, { provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'team', slug: 'demo', token: 'fj' });
  const archive = service.store.repos().find((one) => one.movedTo === repo.id);
  assert.ok(archive, 'kept, hidden');
  assert.equal(service.store.pr(archive.id, 5).state, 'MOVED');
  fs_.calls.length = 0;
  let listed = 0;
  const list = t.service.engine.forge.of(archive).listOpen;
  t.service.engine.forge.of(archive).listOpen = async (...args) => { listed++; return list(...args); };

  const refreshed = await service.call('refreshPrs', { repoId: archive.id });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.leftBehind, true);
  assert.equal(listed, 0, 'the old forge\'s list is not read again');
  assert.equal(service.store.pr(archive.id, 5).state, 'MOVED');

  // Its thread can still be read; it stays "moved" though Bitbucket calls it open.
  const loaded = await service.call('loadPr', { repoId: archive.id, prId: 5 });
  assert.equal(loaded.ok, true, loaded.error);
  assert.equal(service.store.pr(archive.id, 5).state, 'MOVED');

  // Even one a dev build opened again there: refused, saying where it is done now.
  service.store.upsertPr(archive.id, { ...service.store.pr(archive.id, 5), state: 'OPEN' });
  for (const [verb, args] of [['merge', {}], ['updateBranch', {}], ['rerunBuild', {}], ['fixBuild', {}], ['tellMergeRefusal', {}]]) {
    const out = await service.call(verb, { repoId: archive.id, prId: 5, ...args });
    assert.equal(out.ok, false, verb);
    assert.match(out.error, /left on Bitbucket when the repository moved \(now Demo App\)/, verb);
  }
  assert.equal(service.mergeStatus(archive.id, 5), null, 'nothing to tell Teams or the MCP');
  assert.equal((await service.call('mergeStatus', { repoId: archive.id, prId: 5, fresh: true })).status ?? null, null);
  const state = service.mergeState(archive, service.store.pr(archive.id, 5));
  assert.deepEqual(Object.values(state).filter(Boolean), [], 'no hold, refusal, update, re-run or "Can\'t merge" on the board');

  // The watch carried over is not read, offered or swept.
  assert.equal(service.mergeStatus(archive.id, 7), null);
  assert.equal(service.afterMergeView(archive, service.store.pr(archive.id, 7)), null);
  assert.equal((await service.call('afterMergeCheck', { repoId: archive.id, prId: 7 })).ok, false);
  assert.match((await service.call('afterMergePrepare', { repoId: archive.id, prId: 7, kind: 'revert' })).error, /left on Bitbucket/);
  await service.engine.sweepChecks(archive.id);
  assert.equal(await service.engine.readChecks(archive.id, 5), null);
  assert.equal(await service.engine.readMergeRules(archive.id, 'main'), null);
  assert.equal(service.engine.watchAfterMerge(archive.id, 5, { targetBranch: 'main', mergeCommit: w.merge }), null);
  assert.deepEqual(fs_.calls.filter((one) => /^(checks|merge|createPr)/.test(one)), [], 'nothing asked of the old forge\'s builds, nothing merged or opened');
  assert.equal(git(w.origin, 'rev-parse', 'refs/heads/main'), w.merge, 'its target untouched');
});

test('a build kept with a Forgejo warning holds a target that requires its checks, on the board and in the merge status', { skip }, async () => {
  const t = setup({ provider: 'FORGEJO' });
  const { service, repo, w } = t;
  await service.engine.refreshPrs(repo.id, { force: true });
  service.engine.keepChecks(repo.id, 7, w.head, { state: 'SUCCESS', checks: [{ name: 'ci/lint', state: 'SUCCESS', warning: true }], failed: [], pending: [], warned: [{ name: 'ci/lint', state: 'SUCCESS', warning: true, url: 'https://ci/3' }] });
  assert.deepEqual(service.store.pr(repo.id, 7).checks.warned, [{ name: 'ci/lint', url: 'https://ci/3' }]);
  service.engine.mergeRulesKept.set(`${repo.id}\u0000FORGEJO\u0000main`, { at: Date.now(), rules: { requiredApprovals: 0, requiredChecks: ['ci/*'], checksRequired: true, canMerge: true, enforced: true } });
  const status = service.mergeStatus(repo.id, 7);
  assert.equal(status.hold.reason, 'checks');
  assert.equal(status.blocked.reason, 'checks');
  // A plain green build keeps no warning list.
  service.engine.keepChecks(repo.id, 7, w.head, { state: 'SUCCESS', checks: [{ name: 'ci/lint', state: 'SUCCESS' }], failed: [], pending: [], warned: [] });
  assert.equal(service.store.pr(repo.id, 7).checks.warned, undefined);
  assert.equal(service.mergeStatus(repo.id, 7).hold, null);
});

test('the pull request a pushed revert opened is asked of Forgejo by its pair; the list only when that cannot tell', async () => {
  const { openPrFrom } = require('../electron/review-git');
  let scans = 0;
  const client = (answer) => ({
    forBaseHead: async () => answer,
    forBranch: async () => { scans++; return [{ id: 8, state: 'OPEN', targetBranch: 'main', url: 'u8' }]; },
  });
  assert.strictEqual(await openPrFrom(client(null), 'revert-pr-7', 'main'), null, 'none at all: no list read');
  assert.equal(scans, 0);
  assert.deepEqual(await openPrFrom(client({ id: 9, state: 'OPEN', url: 'u9' }), 'revert-pr-7', 'main'), { id: 9, url: 'u9' });
  assert.equal(scans, 0);
  assert.deepEqual(await openPrFrom(client({ id: 3, state: 'DECLINED' }), 'revert-pr-7', 'main'), { id: 8, url: 'u8' }, 'Forgejo answered an old closed one: the list has the open one');
  assert.deepEqual(await openPrFrom(client(undefined), 'revert-pr-7', 'release/1'), null, 'the list\'s open one goes into another target: not it');
  assert.equal(scans, 2);
});

test('a Discard never deletes a pushed branch the forge could not say is free of an open pull request', async () => {
  const { openPrFrom } = require('../electron/review-git');
  const down = { forBaseHead: async () => { throw new Error('401'); }, forBranch: async () => { throw new Error('API rate limit exceeded'); } };
  // For publishing, "cannot say" is still null: the request is then made and the forge answers for itself.
  assert.strictEqual(await openPrFrom(down, 'revert-pr-7', 'main'), null);
  await assert.rejects(openPrFrom(down, 'revert-pr-7', 'main', { strict: true }), /could not say.*rate limit/);
  await assert.rejects(openPrFrom({}, 'revert-pr-7', 'main', { strict: true }), /could not say/);
  // A clear "none" is still none, strictly too.
  assert.strictEqual(await openPrFrom({ forBranch: async () => [] }, 'revert-pr-7', 'main', { strict: true }), null);

  // The after-merge Discard: the branch stays, said, and git is never asked to delete it.
  const { AfterMerge } = require('../electron/review-aftermerge');
  const pushes = [];
  const saved = [];
  const am = Object.create(AfterMerge.prototype);
  Object.assign(am, {
    state: () => ({ state: 'PREPARED', base: 'main', pushed: { branch: 'revert-pr-7', sha: 'a'.repeat(40) } }),
    engine: { requireRepo: () => ({ id: 1, localPath: '/nowhere' }) },
    forge: { of: () => down },
    git: { run: async (dir, args) => { pushes.push(args); return { ok: true, stdout: '', output: '' }; } },
    store: { pr: () => null },
    save: (...args) => saved.push(args),
  });
  const res = await am.discard(1, 7);
  assert.equal(res.left, 'revert-pr-7');
  assert.match(res.message, /stays on the forge: the forge could not say/);
  assert.deepEqual(pushes.filter((args) => args[0] === 'push'), [], 'nothing deleted on the forge');
});
