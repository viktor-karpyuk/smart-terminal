'use strict';

/*
 * The reviewer end to end on real git repositories in a temporary folder, with
 * a fake forge and a fake Claude runner (see review-engine-helpers.js): the
 * review queue, judging fixes, conflicts, changes in another repository,
 * telling people. It needs `node:sqlite`, which arrived in Node 22; on an
 * older Node these tests say so and skip.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { skip, git, setup, finding, until, fixed, writes, reviewRun } = require('./review-engine-helpers');

// ---------------------------------------------------------------- reviews side by side

/*
 * Reviewing one pull request must not stop you reviewing another.
 *
 * Nothing in the engine ever said otherwise — the claim it keeps is per pull
 * request, which is right, and two different ones were always free to run. The
 * limit was the panel: it marked itself busy under the bare key `review`, and
 * since that call resolves only when the whole review has finished, one running
 * review greyed out the button everywhere. These cover the two things that had
 * to become true underneath before that key could be per pull request.
 */
test('reviews run several at a time, and the rest wait rather than being refused', async () => {
  const { Semaphore } = require('../electron/review-engine');
  const slots = new Semaphore(4);

  let running = 0;
  let mostAtOnce = 0;
  const finished = [];
  const release = [];

  const runs = Array.from({ length: 7 }, (_, i) =>
    slots.use(async () => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      await new Promise((resolve) => release.push(resolve));
      running -= 1;
      finished.push(i);
    }),
  );

  // Let the first four take their slots…
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(mostAtOnce, 4, 'four at once, not one');

  // …then let them go, and keep letting go of whoever moves up behind them.
  // Draining once would only release the first four and leave the queue holding
  // three promises nobody ever settles.
  while (finished.length < 7) {
    while (release.length) release.shift()();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await Promise.all(runs);

  assert.strictEqual(finished.length, 7, 'and the other three ran, they did not fail');
  assert.ok(mostAtOnce <= 4, 'never more than the slots allow');
});

/*
 * The one thing two reviews of the same repository must not do together. A
 * review reads by sha and never touches the working tree — except the fetch,
 * which writes refs, and two of those at once is how you get "cannot lock ref"
 * on a review that had nothing wrong with the code it was reading.
 */
test('two reviews of one repository never fetch into it at the same time', async () => {
  const { ReviewEngine } = require('../electron/review-engine');
  const engine = Object.create(ReviewEngine.prototype);
  engine.fetching = new Map();

  let inside = 0;
  let overlapped = false;
  const order = [];
  const fetch = (name, ms) =>
    engine.inClone('/clone', async () => {
      inside += 1;
      if (inside > 1) overlapped = true;
      await new Promise((resolve) => setTimeout(resolve, ms));
      inside -= 1;
      order.push(name);
    });

  await Promise.all([fetch('a', 20), fetch('b', 1), fetch('c', 1)]);
  assert.strictEqual(overlapped, false, 'one at a time in one clone');
  assert.deepStrictEqual(order, ['a', 'b', 'c'], 'and in the order they asked');

  // A different clone is a different queue: one repository's fetch must not
  // hold up another's. The count is read on the way *in*, since the short one
  // is long finished by the time the slow one wakes up.
  inside = 0;
  let together = 0;
  const enter = async (ms) => {
    inside += 1;
    together = Math.max(together, inside);
    await new Promise((resolve) => setTimeout(resolve, ms));
    inside -= 1;
  };
  await Promise.all([engine.inClone('/one', () => enter(15)), engine.inClone('/two', () => enter(1))]);
  assert.strictEqual(together, 2, 'two clones do run together');
});

/*
 * A fetch that throws must not leave everyone behind it waiting on a promise
 * that will never settle — the queue has to survive the failure, while the
 * caller still sees it.
 */
test('a failed fetch does not wedge the queue behind it', async () => {
  const { ReviewEngine } = require('../electron/review-engine');
  const engine = Object.create(ReviewEngine.prototype);
  engine.fetching = new Map();

  const boom = engine.inClone('/clone', async () => {
    throw new Error('cannot lock ref');
  });
  await assert.rejects(boom, /cannot lock ref/, 'the caller is told');

  const after = await engine.inClone('/clone', async () => 'ran anyway');
  assert.strictEqual(after, 'ran anyway');
});

// ---------------------------------------------------------------- does it land

/*
 * Whether a branch merges is asked of the clone, not of the provider: GitHub
 * answers `mergeable: null` while it works it out in the background, Bitbucket
 * does not answer at all, and the clone has both sides already the moment a
 * review has fetched them.
 *
 * `merge-tree --write-tree` performs the merge in the object database and
 * writes nothing to the working tree, so a clone somebody is using is not
 * disturbed by being asked.
 */
test('a branch is told apart as merging, conflicting, or unanswerable', async () => {
  const { ReviewGit } = require('../electron/review-git');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-conflict-'));
  try {
    git(dir, 'init', '-q', '.');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(dir, 'shared.txt'), 'one\n');
    fs.writeFileSync(path.join(dir, 'apart.txt'), 'untouched\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');

    // One branch that touches a different file, one that touches the same line.
    git(dir, 'checkout', '-q', '-b', 'clean');
    fs.writeFileSync(path.join(dir, 'apart.txt'), 'changed over here\n');
    git(dir, 'commit', '-qam', 'elsewhere');

    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'clashing');
    fs.writeFileSync(path.join(dir, 'shared.txt'), 'theirs\n');
    git(dir, 'commit', '-qam', 'theirs');

    git(dir, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(dir, 'shared.txt'), 'ours\n');
    git(dir, 'commit', '-qam', 'ours');

    const g = new ReviewGit();
    assert.deepStrictEqual(await g.conflicts(dir, 'main', 'clean'), [], 'a branch that lands says so with nothing');
    assert.deepStrictEqual(await g.conflicts(dir, 'main', 'clashing'), ['shared.txt'], 'and one that does not names the file');

    /*
     * The case that made this need a test. A branch that does not exist exits
     * 1 as well — the same code as "merged with conflicts" — so reading the
     * exit code and parsing what follows reports a missing ref as a clean
     * merge. `null` is "could not tell", and it is the one answer that must
     * never be confused with "clean".
     */
    assert.strictEqual(await g.conflicts(dir, 'main', 'no-such-branch'), null);
    assert.strictEqual(await g.conflicts(dir, 'main', ''), null);
    assert.strictEqual(await g.conflicts(dir, '', 'clean'), null);

    // A name with a quote in it comes back as it is, not C-quoted.
    git(dir, 'checkout', '-q', '-b', 'quoted', 'main~1');
    fs.writeFileSync(path.join(dir, 'say "hi".txt'), 'theirs\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'quoted theirs');
    git(dir, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(dir, 'say "hi".txt'), 'ours\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'quoted ours');
    assert.deepStrictEqual(await g.conflicts(dir, 'main', 'quoted'), ['say "hi".txt']);

    /*
     * A conflict that leaves no file in conflict: main splits `d` into two
     * directories while the branch adds to `d`. git exits 1 with an empty
     * file list, which used to read as "merges cleanly".
     */
    fs.mkdirSync(path.join(dir, 'd'));
    fs.writeFileSync(path.join(dir, 'd', 'a'), '1\n');
    fs.writeFileSync(path.join(dir, 'd', 'b'), '2\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'dir');
    git(dir, 'checkout', '-q', '-b', 'adds-to-d');
    fs.writeFileSync(path.join(dir, 'd', 'c'), '3\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'add c');
    git(dir, 'checkout', '-q', 'main');
    fs.mkdirSync(path.join(dir, 'e'));
    fs.mkdirSync(path.join(dir, 'f'));
    git(dir, 'mv', 'd/a', 'e/a');
    git(dir, 'mv', 'd/b', 'f/b');
    git(dir, 'commit', '-qm', 'split');
    assert.deepStrictEqual(await g.conflicts(dir, 'main', 'adds-to-d'), ['d'], 'a split directory is a conflict, named by git\'s message');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/*
 * The author answers "no, and here is why", the reason holds, and you say so.
 *
 * Before this the only ways out of a published comment were a fix or a verify
 * run deciding for you — so a comment that was argued away stayed open for
 * ever, the readiness never reached 100%, and a number that can never be
 * reached is a number nobody reads. Settling it is one decision written as
 * one: it will not be fixed, here is why, and the thread is over.
 */
test('a published comment the author argued away can be settled, and that raises the readiness', { skip }, async () => {
  const { service, repo, forgeState } = setup([
    async () => ({ structured: { summary: 'One real bug.', findings: [finding()] } }),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  await service.call('publishAll', { repoId: repo.id, prId: 7 });

  forgeState.comments.push({
    commentId: '901', author: 'Ana', body: 'It is deliberate: callers pass b negated.',
    inlinePath: 'app.js', inlineLine: 2, deleted: false, createdOn: new Date(Date.now() + 1e6).toISOString(), parentId: '100',
  });
  await service.call('loadPr', { repoId: repo.id, prId: 7 });

  const before = await service.call('pr', { repoId: repo.id, prId: 7 });
  const findingId = before.findings[0].id;
  assert.ok(before.readiness.percent < 100);

  const settled = await service.call('settleFinding', { findingId, note: 'Callers pass b negated — deliberate.' });
  assert.equal(settled.ok, true);

  const after = await service.call('pr', { repoId: repo.id, prId: 7 });
  const one = after.findings[0];
  assert.equal(one.resolution, 'WONT_FIX');
  assert.equal(one.resolutionBy, 'YOU', 'a person decided it, not the verifier');
  assert.equal(one.resolutionNote, 'Callers pass b negated — deliberate.');
  assert.ok(one.closedAt, 'and the thread is over');
  assert.ok(after.readiness.percent > before.readiness.percent, `${after.readiness.percent}% should be above ${before.readiness.percent}%`);
  assert.equal(after.mergeBlocker, null, 'nothing is waiting on it any more');
  assert.equal(after.threads[0].state, 'OK');

  // And it is reversible: a commit that proves the answer wrong puts it back.
  await service.call('settleFinding', { findingId, settled: false });
  const back = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(back.findings[0].resolution, null);
  assert.equal(back.findings[0].closedAt, null);
  assert.equal(back.readiness.percent, before.readiness.percent);
});

test('a finding that was never published is dismissed, not settled', { skip }, async () => {
  const { service, repo } = setup([async () => ({ structured: { summary: 'x', findings: [finding()] } })]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  const refused = await service.call('settleFinding', { findingId: view.findings[0].id });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /dismiss it instead/);
});

// ---------------------------------------------------------------- judging a fix before taking it

/*
 * A fix is committed the moment the working tree is dirty. That answers "did
 * anything change" and nothing at all about whether it is any good — and the
 * commit message the tool writes ends with "revisá el diff antes de subirlo",
 * which the app then gave you nowhere to do. These are the four things a
 * person needs between a fix being written and it reaching their branch.
 */

test('the diff of a fix can be read in the app, file by file', { skip }, async () => {
  const { service, repo } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);

  const diff = await service.call('fixDiff', { fixId: fix.id });
  assert.equal(diff.ok, true, diff.error);
  assert.equal(diff.files.length, 1);
  assert.equal(diff.files[0].path, 'app.js');
  assert.ok(diff.files[0].lines.length, 'parsed into the lines the panel draws, not a raw patch');
  assert.ok(diff.files[0].lines.some((line) => line.kind === 'ADDED' && /a \+ b/.test(line.text)));
  assert.ok(diff.files[0].lines.some((line) => line.kind === 'REMOVED' && /a - b/.test(line.text)));

  // And the same thing asked as "what does my clone not have yet".
  const all = await service.call('workshopDiff', { repoId: repo.id, prId: 7 });
  assert.equal(all.ok, true, all.error);
  assert.deepEqual(all.files.map((file) => file.path), ['app.js']);
});

test('a repository can name a check, and a fix that fails it says so', { skip }, async () => {
  const { service, repo } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo, { checkCommand: 'grep -q "a + b" app.js' });
  const passed = service.store.fix(fix.id);
  assert.equal(passed.check.state, 'PASSED');

  const second = setup([reviewRun, writes('function add(a, b) {\n  return a * b;\n}\n')]);
  const bad = await fixed(second.service, second.repo, { checkCommand: 'grep -q "a + b" app.js' });
  assert.equal(second.service.store.fix(bad.fix.id).check.state, 'FAILED');
});

test('a fix with no check command says nothing ran, which is not the same as passing', { skip }, async () => {
  const { service, repo } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { fix } = await fixed(service, repo);
  assert.equal(service.store.fix(fix.id).check, null);
});

test('a fix can be taken back out of the workshop, and its finding comes back', { skip }, async () => {
  const { service, repo, w } = setup([reviewRun, writes('function add(a, b) {\n  return a + b;\n}\n')]);
  const { finding: f, fix } = await fixed(service, repo);
  const workshop = fix.workspace;
  const before = git(workshop, 'rev-parse', 'HEAD~1');

  const dropped = await service.call('dropFix', { fixId: fix.id });
  assert.equal(dropped.ok, true, dropped.error);
  assert.equal(dropped.how, 'reset', 'it was the tip, so the commit simply goes');
  assert.equal(git(workshop, 'rev-parse', 'HEAD'), before);

  const row = service.store.fix(fix.id);
  assert.equal(row.state, 'DROPPED');
  assert.ok(row.droppedAt);
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 0, 'nothing is waiting to be handed back any more');

  const back = service.store.finding(f.id);
  assert.equal(back.closedAt, null, 'the finding was closed because of that commit');
  assert.equal(back.resolution, null);

  // And the clone never saw any of it.
  assert.throws(() => git(w.clone, 'rev-parse', '--verify', '--quiet', 'refs/heads/feature'));
});

test('fixes are handed back up to one commit, and the rest stay in the workshop', { skip }, async () => {
  const { service, repo, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ line: 1, title: 'name it better' })] } }),
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    writes('function add(first, second) {\n  return first + second;\n}\n'),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const found = service.store.findingsForReview(service.store.latestDone(repo.id, 7).id);
  const first = (await service.call('fix', { findingId: found[0].id })).fix;
  const second = (await service.call('fix', { findingId: found[1].id })).fix;
  assert.equal(service.store.pendingReturn(repo.id, 7).length, 2);

  const given = await service.call('giveBack', { repoId: repo.id, prId: 7, upToFixId: first.id });
  assert.equal(given.ok, true, given.error);
  assert.equal(given.count, 1);
  assert.equal(given.left, 1, 'the one on top of it stays behind');
  assert.equal(git(w.clone, 'rev-parse', 'refs/heads/feature'), first.sha, 'the clone has the first commit and not the second');
  assert.deepEqual(service.store.pendingReturn(repo.id, 7).map((row) => row.id), [second.id]);

  // The rest follow later, and then the branches agree.
  const rest = await service.call('giveBack', { repoId: repo.id, prId: 7 });
  assert.equal(rest.count, 1);
  assert.equal(git(w.clone, 'rev-parse', 'refs/heads/feature'), second.sha);
});

test('a retry is told what to do differently, and what the last attempt did', { skip }, async () => {
  let secondPrompt = null;
  const { service, repo } = setup([
    reviewRun,
    writes('function add(a, b) {\n  return a + b;\n}\n'),
    async (options) => { secondPrompt = options.prompt; return { structured: { fixed: false, reason: 'nothing left' } }; },
  ]);
  const { finding: f, fix } = await fixed(service, repo);
  await service.call('dropFix', { fixId: fix.id });
  await service.call('fix', { findingId: f.id, note: 'No toques el DTO; el mapeo va en el servicio.' });

  assert.match(secondPrompt, /LO QUE TE PIDIERON ESTA VEZ[\s\S]*No toques el DTO/);
  assert.match(secondPrompt, /UN INTENTO ANTERIOR[\s\S]*Put the plus back/);
  // How it ended, not only what it did: taken out by the person is "not like that", with the commit to look at.
  assert.match(secondPrompt, new RegExp(`Cómo terminó: se escribió \\(commit ${fix.sha.slice(0, 10)}[^\\n]*quien revisa lo sacó del taller`));
  assert.equal(service.store.fixesForFinding(f.id)[0].note, 'No toques el DTO; el mapeo va en el servicio.');
});

test('a fix that says it did not fix it leaves nothing committed, and the next one is told why; the check command is named', { skip }, async () => {
  const prompts = [];
  const { service, repo } = setup([
    reviewRun,
    // Already settled, it says — and leaves a half-edit and a report its test run wrote.
    async (options) => {
      prompts.push(options.prompt);
      fs.writeFileSync(path.join(options.cwd, 'app.js'), 'function add(a, b) {\n  return a +\n');
      fs.writeFileSync(path.join(options.cwd, 'report.txt'), 'ran');
      return { structured: { fixed: false, summary: '', reason: 'Rounding is a product decision.' } };
    },
    async (options) => { prompts.push(options.prompt); return { structured: { fixed: true, summary: 'Done.' } }; },
  ]);
  const { finding: f, fix } = await fixed(service, repo, { checkCommand: 'npm run lint' });
  const workshop = service.fixer.dirFor(repo, 7);

  assert.equal(fix.state, 'NOTHING', 'its own word over a changed tree');
  assert.equal(fix.sha, null);
  assert.equal(fix.summary, 'Rounding is a product decision.');
  assert.equal(service.store.finding(f.id).closedAt, null, 'not closed by a commit that fixes nothing');
  assert.equal(git(workshop, 'status', '--porcelain'), '', 'the edits are out of the way');
  assert.match(git(workshop, 'stash', 'list'), /said it did not fix/, '…and kept');
  assert.ok(fix.log.some((line) => /set aside/.test(line)));
  // The repository's check, by name, so the fix can run it before saying it is done.
  assert.match(prompts[0], /se verifica con `npm run lint`/);

  // "Fixed", with nothing changed: said as that, and the next attempt hears how this one ended.
  const second = (await service.call('fix', { findingId: f.id })).fix;
  assert.equal(second.state, 'NOTHING');
  assert.match(second.summary, /^It said it fixed it, but no file changed: Done\./);
  assert.match(prompts[1], /UN INTENTO ANTERIOR\n- Cómo terminó: no cambió nada\.\n- Por qué: Rounding is a product decision\./);
});

test('the last attempt is said by how it ended: check output, cancel, failure, lost, reopened', () => {
  const P = require('../electron/review-prompts');
  const base = { finding: { filePath: 'a.js', lineNo: 1, severity: 'major', title: 't', body: 'b' }, prTitle: 'T', branch: 'feat', language: 'es' };
  const red = P.fixPrompt({ ...base, previous: { state: 'COMMITTED', sha: 'abcdef1234567', summary: 'Moved the guard.', check: { state: 'FAILED', output: 'x\nFAIL test/a.test.js' }, attempts: 2 } });
  assert.match(red, /UN INTENTO ANTERIOR \(el último de 2\)\n- Cómo terminó: se commiteó \(commit abcdef1234[^\n]*el check del repositorio falló\.\n- Qué hizo: Moved the guard\.\n- Lo que dijo el check[\s\S]*FAIL test\/a\.test\.js/);
  // "Fix again for the check" already quotes it: not twice.
  const again = P.fixPrompt({ ...base, note: 'Lo que dijo el check (el final):\n```text\nFAIL\n```', previous: { state: 'DROPPED', droppedAt: 'x', sha: 'abc', check: { state: 'FAILED', output: 'FAIL only-once' } } });
  assert.match(again, /el check del repositorio falló, y se sacó del taller/);
  assert.doesNotMatch(again, /FAIL only-once/);
  assert.match(P.fixPrompt({ ...base, previous: { state: 'FAILED', error: 'Cancelled.' } }), /se canceló antes de terminar/);
  assert.match(P.fixPrompt({ ...base, previous: { state: 'FAILED', error: 'spawn claude ENOENT' } }), /falló: spawn claude ENOENT/);
  assert.match(P.fixPrompt({ ...base, previous: { state: 'LOST', sha: 'abc', lostAt: 'x' } }), /force-push del autor lo sacó/);
  assert.match(P.fixPrompt({ ...base, previous: { state: 'COMMITTED', sha: 'abc' } }), /volvió a quedar abierto: no alcanzó/);
  // Older callers with a plain summary still read as before; no check command, the generic step.
  const plain = P.fixPrompt({ ...base, previous: 'did a thing' });
  assert.match(plain, /Qué hizo: did a thing/);
  assert.match(plain, /5\. Si podés compilar o correr los tests relevantes/);
  assert.doesNotMatch(plain, /se verifica con/);
});

test('the check command is kept on the repository, and an edit that omits it leaves it alone', { skip }, async () => {
  const { service, repo } = setup([]);
  const saved = await service.call('saveRepo', { repo: { ...service.store.repo(repo.id), token: '', checkCommand: 'npm run lint && npm test' } });
  assert.equal(saved.repo.checkCommand, 'npm run lint && npm test');
  assert.equal(service.store.repo(repo.id).checkCommand, 'npm run lint && npm test');

  // An older form, or another caller, that does not carry the field must not erase it.
  const { checkCommand, ...without } = service.store.repo(repo.id);
  void checkCommand;
  await service.call('saveRepo', { repo: { ...without, token: '' } });
  assert.equal(service.store.repo(repo.id).checkCommand, 'npm run lint && npm test');

  // Emptied on purpose, it goes.
  await service.call('saveRepo', { repo: { ...service.store.repo(repo.id), token: '', checkCommand: '' } });
  assert.equal(service.store.repo(repo.id).checkCommand, null);
});

/*
 * The pull request this was found on: the author answered a published comment,
 * then rebased. The next review could not be incremental — the reviewed commit
 * was gone from the branch — so it read everything afresh, found nothing, and
 * the comment with its answer disappeared from the screen: "0 findings, 100%",
 * and two answers nobody would ever see.
 */
test('a review of rewritten history keeps the comments already on the pull request, and their answers', { skip }, async () => {
  const { service, repo, forgeState, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async () => ({ structured: { summary: 'Nothing new.', findings: [] } }),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  await service.call('publishAll', { repoId: repo.id, prId: 7 });
  forgeState.comments.push({ commentId: '900', author: 'Ana', body: 'fixed it', inlinePath: 'app.js', inlineLine: 2, deleted: false, createdOn: new Date(Date.now() + 1e6).toISOString(), parentId: '100' });

  // Rewritten, not added to: the reviewed commit is no longer in the branch.
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n// done\n');
  git(w.seed, 'commit', '-q', '--amend', '-am', 'change, rebased');
  git(w.seed, 'push', '-q', '-f', 'origin', 'feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  await service.call('refreshPrs', { repoId: repo.id });

  const second = await service.call('review', { repoId: repo.id, prId: 7 });
  assert.equal(second.ok, true, second.error);
  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.done.headSha, forgeState.prs[0].headSha, 'the rebased commit is what was reviewed');
  assert.equal(view.done.previousReviewId, null, 'a full review, as it has to be after a rebase');
  assert.deepEqual(view.findings.map((one) => one.title), ['add subtracts'], 'the published comment came with it');
  assert.equal(view.threads.length, 1);
  assert.equal(view.threads[0].state, 'NEEDS_ANSWER', 'and the answer to it is still waiting on us');
  assert.notEqual(view.readiness.percent, 100);
});

test('a comment verified as fixed on an earlier review is still in the conversation', { skip }, async () => {
  const { service, repo, forgeState, w } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async () => ({ structured: { summary: 'Nothing new.', findings: [] } }),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  await service.call('publishAll', { repoId: repo.id, prId: 7 });
  const first = service.store.findingsForPr(repo.id, 7)[0];
  service.store.setResolution(first.id, 'RESOLVED', 'fixed');
  forgeState.comments.push({ commentId: '901', author: 'Ana', body: 'done, with a test', inlinePath: 'app.js', inlineLine: 2, deleted: false, createdOn: new Date(Date.now() + 1e6).toISOString(), parentId: '100' });
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git(w.seed, 'commit', '-q', '-am', 'fix');
  git(w.seed, 'push', '-q', 'origin', 'feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7, forceFull: true });

  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.findings.length, 0, 'a settled comment stays with the review that published it');
  assert.deepEqual(view.threads.map((thread) => [thread.title, thread.entries.map((entry) => entry.author)]), [['add subtracts', ['Ana']]]);
});

test('comments left behind before reviews adopted them are brought back once', { skip }, async () => {
  const { service, repo } = setup([async () => ({ structured: { summary: 's', findings: [finding()] } })]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  await service.call('publishAll', { repoId: repo.id, prId: 7 });
  // What the old code left: a newer finished review that knows nothing of the comment.
  const later = service.store.startReview({ repoId: repo.id, prId: 7, prTitle: 't', headSha: 'f00', depth: 'LIGHT', kind: 'GENERIC', model: 'haiku', auto: true, prAuthor: 'Ana' });
  service.store.finishReview(later, { body: 'nothing', costUsd: 0 });
  assert.equal((await service.call('pr', { repoId: repo.id, prId: 7 })).findings.length, 0);

  assert.equal(service.store.adoptAllLiveFindings(), 1);
  assert.equal(service.store.adoptAllLiveFindings(), 0, 'twice is once');
  assert.deepEqual((await service.call('pr', { repoId: repo.id, prId: 7 })).findings.map((one) => one.title), ['add subtracts']);
});

/*
 * A pull request whose comments were all answered and fixed read "0 findings"
 * once a later review found nothing new: the fixed ones stayed with the review
 * that published them. What the reviewer asked, and what became of it, stays listed.
 */
test('findings of earlier reviews that were published, ruled on or closed stay listed; stale drafts do not', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ title: 'a draft nobody published', line: 1 })] } }),
    async () => ({ structured: { summary: 'Nothing new.', findings: [] } }),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [published, draft] = service.store.findingsForPr(repo.id, 7);
  await service.call('publishFinding', { findingId: published.id });
  service.store.setResolution(published.id, 'RESOLVED', 'fixed by the author');

  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git(w.seed, 'commit', '-q', '-am', 'fix');
  git(w.seed, 'push', '-q', 'origin', 'feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7, forceFull: true });

  const view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.deepEqual(view.findings, [], 'the latest review found nothing new');
  assert.deepEqual(view.earlierFindings.map((one) => [one.title, one.resolution]), [['add subtracts', 'RESOLVED']],
    'the fixed one is still there, as done; the draft it replaced is not');
  assert.ok(!view.earlierFindings.some((one) => one.id === draft.id));
  // And they count: the readiness weighs the inherited comment, fixed, instead of leaving it out.
  const inherited = view.readiness.items.filter((item) => item.key === 'finding');
  assert.equal(inherited.length, 1, 'the earlier review\'s comment is judged');
  assert.equal(inherited[0].done, true);
});

test('the sidebar gets a count per repository, and nothing about a hidden one', { skip }, async () => {
  const { service, repo, w } = setup([]);
  const before = await service.call('sidebar');
  assert.equal(before.ok, true, before.error);
  assert.deepEqual(before.repos.map((one) => [one.name, one.open]), [['Demo App', 0]]);
  await service.call('refreshPrs', { repoId: repo.id });
  const after = await service.call('sidebar');
  assert.deepEqual(after.repos.map((one) => [one.id, one.open, one.readError]), [[repo.id, 1, false]]);
  assert.equal(typeof after.waiting, 'number');
  assert.equal(after.running, 0);
  const other = service.store.saveRepo({ name: 'Hidden One', provider: 'GITHUB', owner: 'me', slug: 'hid', localPath: w.clone, token: 'secret' });
  service.store.setHidden(other.id, true);
  assert.deepEqual((await service.call('sidebar')).repos.map((one) => one.name), ['Demo App']);
  assert.equal(JSON.stringify(after).includes('secret'), false);
});

test('conflicts: analyzed without changing anything, resolved in a copy, pushed only when asked, and the merge refused meanwhile', { skip }, async () => {
  const analysis = { cause: 'main multiplied where the branch subtracted.', summary: 'Keep the branch.', files: [{ path: 'app.js', approach: 'OURS', what: 'both edited the return', proposal: 'keep a - b' }], risks: '' };
  const { service, repo, w, forgeState } = setup([
    async () => ({ structured: analysis }),
    async ({ cwd }) => {
      // The resolver writes the file the way the proposal says, markers gone.
      fs.writeFileSync(path.join(cwd, 'app.js'), 'function add(a, b) {\n  return a - b;\n}\n// main wanted a * b\n');
      return { structured: { resolved: true, summary: 'Kept the branch, noted main.', files: ['app.js'] } };
    },
  ]);
  service.conflicts.claude = service.engine.claude;
  // The target moves under the branch, on the same line.
  git(w.seed, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a * b;\n}\n');
  git(w.seed, 'commit', '-qam', 'multiply');
  git(w.seed, 'push', '-q', 'origin', 'main');
  await service.call('refreshPrs', { repoId: repo.id });
  assert.deepEqual(await service.call('checkConflicts', { repoId: repo.id, prId: 7 }), ['app.js']);

  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.nextStep.action, 'conflicts-open');
  assert.match(view.mergeBlocker, /conflict/);
  assert.ok(view.readiness.percent < 100);
  await assert.rejects(service.engine.merge(repo.id, 7, {}), /conflict/);
  assert.ok(!forgeState.calls.some((call) => call.startsWith('merge')), 'the forge was never asked');

  const before = git(w.clone, 'rev-parse', 'origin/feature');
  const analyzed = await service.call('conflictsAnalyze', { repoId: repo.id, prId: 7 });
  assert.equal(analyzed.job.state, 'PROPOSED');
  assert.deepEqual(analyzed.job.paths, ['app.js']);
  assert.match(analyzed.job.plan.cause, /multiplied/);
  assert.equal(git(w.origin, 'rev-parse', 'feature'), before, 'analyzing pushed nothing');

  const resolved = await service.call('conflictsResolve', { repoId: repo.id, prId: 7 });
  assert.equal(resolved.job.state, 'RESOLVED');
  assert.match(resolved.job.diff, /\+\/\/ main wanted a \* b/, 'the change the merge makes on the branch, to read before pushing');
  assert.equal(git(w.origin, 'rev-parse', 'feature'), before, 'resolving pushed nothing either');

  const pushed = await service.call('conflictsPush', { repoId: repo.id, prId: 7 });
  assert.equal(pushed.ok, true, pushed.error);
  assert.equal(git(w.origin, 'rev-parse', 'feature'), resolved.job.sha);
  // A merge commit with both parents: the branch now contains main.
  assert.equal(git(w.origin, 'rev-list', '--parents', '-n', '1', 'feature').split(' ').length, 3);
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.deepEqual(view.pr.conflicts, []);
  assert.equal(view.conflictJob.state, 'PUSHED');
});

test('conflicts: a resolution that leaves a marker is not committed', { skip }, async () => {
  const { service, repo, w } = setup([
    async () => ({ structured: { cause: 'c', summary: 's', files: [{ path: 'app.js', approach: 'COMBINE', what: '', proposal: 'p' }] } }),
    async () => ({ structured: { resolved: true, summary: 'done, it says' } }),
  ]);
  service.conflicts.claude = service.engine.claude;
  git(w.seed, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a * b;\n}\n');
  git(w.seed, 'commit', '-qam', 'multiply');
  git(w.seed, 'push', '-q', 'origin', 'main');
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('conflictsAnalyze', { repoId: repo.id, prId: 7 });
  const result = await service.call('conflictsResolve', { repoId: repo.id, prId: 7 });
  assert.match(result.error, /markers are still in app\.js/);
  const job = (await service.call('pr', { repoId: repo.id, prId: 7 })).conflictJob;
  assert.equal(job.state, 'PROPOSED', 'back to the proposal, to try again');
  assert.match(job.error, /markers/);
});

test('re-check: a draft the author already fixed is dismissed, a published one resolved, one still true stays', { skip }, async () => {
  const { service, repo } = setup([
    async () => ({ structured: { summary: 's', findings: [finding(), finding({ line: 1, title: 'second' })] } }),
    async ({ prompt }) => {
      assert.match(prompt, /git show origin\/feature:<archivo>/, 'read from the branch, not the working tree');
      assert.match(prompt, /Un comando por llamada/);
      return { structured: { verdict: 'NOT_APPLICABLE', evidence: 'The file is V0669 now.' } };
    },
    async () => ({ structured: { verdict: 'STILL', evidence: 'Still returns a - b.' } }),
    async () => ({ structured: { verdict: 'FIXED', evidence: 'Returns a + b on the tip.' } }),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [draft, other] = service.store.findingsForPr(repo.id, 7);

  const gone = await service.call('recheckFinding', { findingId: draft.id });
  assert.equal(gone.verdict, 'NOT_APPLICABLE');
  const after = service.store.finding(draft.id);
  assert.ok(after.dismissedAt, 'a stale draft must not go out');
  assert.match(after.resolutionNote, /V0669/);

  await service.call('publishFinding', { findingId: other.id });
  const still = await service.call('recheckFinding', { findingId: other.id });
  assert.equal(still.verdict, 'STILL');
  assert.equal(service.store.finding(other.id).resolution, 'UNRESOLVED');
  assert.equal(service.store.finding(other.id).dismissedAt, null);

  await service.call('recheckFinding', { findingId: other.id });
  const fixed = service.store.finding(other.id);
  assert.equal(fixed.resolution, 'RESOLVED');
  assert.equal(fixed.dismissedAt, null, 'published: resolved, not dismissed');
});

test('a review whose every git command was refused is failed, not kept', { skip }, async () => {
  const { service, repo } = setup([
    async () => ({ bashUses: 2, denials: ['Bash(git fetch -q origin; git diff --stat x)', 'Bash(git -C /x diff)'], structured: { summary: 'I could not read it', findings: [finding()] } }),
  ]);
  await service.call('refreshPrs', { repoId: repo.id });
  const result = await service.call('review', { repoId: repo.id, prId: 7 });
  assert.match(String(result.error ?? JSON.stringify(result)), /Every git command it tried was refused/);
  assert.equal(service.store.findingsForPr(repo.id, 7).length, 0, 'none of what it said was kept');
});

test('commits are marked read or new, a rebased one is still read, and a commit names what it fixed', { skip }, async () => {
  const { service, repo, w, forgeState } = setup([async () => ({ structured: { summary: 's', findings: [finding()] } })]);
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  let list = await service.call('commits', { repoId: repo.id, prId: 7 });
  assert.equal(list.unreviewed, 0);
  assert.equal(list.commits[0].reviewed.how, 'read');

  // A new commit on the branch: one new, the reviewed one still read.
  git(w.seed, 'checkout', '-q', 'feature');
  fs.writeFileSync(path.join(w.seed, 'app.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git(w.seed, 'commit', '-qam', 'fix the sign');
  git(w.seed, 'push', '-q', 'origin', 'feature');
  const fixSha = git(w.seed, 'rev-parse', 'HEAD');
  forgeState.prs[0].headSha = fixSha;
  await service.call('refreshPrs', { repoId: repo.id });
  list = await service.call('commits', { repoId: repo.id, prId: 7 });
  assert.equal(list.unreviewed, 1);
  assert.deepEqual(list.commits.map((commit) => [commit.subject, Boolean(commit.reviewed)]), [['fix the sign', false], ['change', true]]);
  assert.equal(list.sinceReview, 1, 'the marker where the review stopped, even with a short head');

  // The verdict names the fixing commit; the list says so.
  const [first] = service.store.findingsForPr(repo.id, 7);
  service.store.setResolution(first.id, 'RESOLVED', 'fixed', 'VERIFY', fixSha.slice(0, 10));
  list = await service.call('commits', { repoId: repo.id, prId: 7 });
  assert.deepEqual(list.fixes.map((fix) => [fix.commit, fix.title]), [[fixSha.slice(0, 10), 'add subtracts']]);
  service.store.setResolution(first.id, 'UNRESOLVED', 'not yet', 'VERIFY', fixSha);
  assert.equal(service.store.finding(first.id).resolutionCommit, null, 'only a fix names a commit');

  // Rebased: the reviewed change under a new hash is still read; the new one is still new.
  git(w.seed, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(w.seed, 'other.txt'), 'x\n');
  git(w.seed, 'add', '.');
  git(w.seed, 'commit', '-qm', 'main moves');
  git(w.seed, 'push', '-q', 'origin', 'main');
  git(w.seed, 'checkout', '-q', 'feature');
  git(w.seed, 'rebase', '-q', 'main');
  git(w.seed, 'push', '-qf', 'origin', 'feature');
  forgeState.prs[0].headSha = git(w.seed, 'rev-parse', 'HEAD');
  await service.call('refreshPrs', { repoId: repo.id });
  list = await service.call('commits', { repoId: repo.id, prId: 7 });
  assert.deepEqual(list.commits.map((commit) => [commit.subject, commit.reviewed && commit.reviewed.how]), [['fix the sign', null], ['change', 'rebased']]);
});

test('the author is told, by direct message from you, which files conflict and what the analysis found', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const sent = [];
  service.deliver = async (message) => {
    sent.push(message);
    return { ok: true };
  };
  await assert.rejects(service.tellConflicts(repo.id, 7), /nothing to tell/);
  service.store.setConflicts(repo.id, 7, ['src/a.ts', 'src/b.ts']);
  service.store.setPref(service.conflicts.key(repo.id, 7), JSON.stringify({
    state: 'PROPOSED',
    plan: { cause: 'KS-718 went into main as a squash.', summary: '', risks: 'Run the stock tests.', files: [{ path: 'src/a.ts', approach: 'THEIRS', what: '', proposal: 'take main' }] },
  }));
  const result = await service.call('tellConflicts', { repoId: repo.id, prId: 7 });
  assert.equal(result.person.ok, true);
  const [message] = sent;
  assert.equal(message.voice, 'me', 'from you, never the bot');
  assert.equal(message.to.handle, 'github:Ana');
  assert.match(message.body, /`feature` \(#7\) ya no se puede mergear en `main`: 2 archivos/);
  assert.match(message.body, /• `src\/a\.ts` — take main/);
  assert.match(message.body, /• `src\/b\.ts`$/m);
  assert.match(message.body, /Qué pasó: KS-718 went into main as a squash/);
  assert.match(message.body, /Para probar después: Run the stock tests/);
});

test('telling the author about conflicts: a stale answer is asked again first, an old proposal is left out, a ready merge is offered', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const sent = [];
  service.deliver = async (message) => {
    sent.push(message);
    return { ok: true };
  };
  // Another pull request merged into main since the answer: asked again, and it merges now.
  service.store.setConflicts(repo.id, 7, ['src/a.ts'], { askedAt: Date.now() - 5000 });
  service.store.staleConflictsInto(repo.id, 'main');
  const asked = [];
  service.engine.checkConflicts = async (...args) => {
    asked.push(args);
    service.store.setConflicts(repo.id, 7, []);
    return [];
  };
  await assert.rejects(service.tellConflicts(repo.id, 7), /nothing to tell/);
  assert.equal(asked.length, 1, 'the stale answer was checked before telling anybody');
  assert.equal(sent.length, 0);
  // Many files, a proposal about an older head: the files, capped; not the advice.
  const many = Array.from({ length: 40 }, (_, i) => `src/f${i}.ts`);
  service.store.setConflicts(repo.id, 7, many);
  const proposal = { state: 'PROPOSED', head: 'f'.repeat(40), kinds: { 'src/f0.ts': 'binary' }, plan: { cause: 'old cause', summary: '', risks: '', files: [{ path: 'src/f0.ts', approach: 'THEIRS', what: '', proposal: 'old advice' }] } };
  service.store.setPref(service.conflicts.key(repo.id, 7), JSON.stringify(proposal));
  await service.tellConflicts(repo.id, 7);
  let body = sent.pop().body;
  assert.match(body, /40 archivos en conflicto/);
  assert.match(body, /• … y 15 más/);
  assert.ok(!/old advice|old cause/.test(body), 'a proposal about commits the branch no longer has is not passed on');
  assert.match(body, /git fetch origin && git merge origin\/main/);
  // The same proposal about the current head, resolved here: its kinds, and the merge offered.
  const head = service.store.pr(repo.id, 7).headSha;
  service.store.setPref(service.conflicts.key(repo.id, 7), JSON.stringify({ ...proposal, head, state: 'RESOLVED', sha: 'a'.repeat(40), check: { state: 'PASSED' } }));
  await service.tellConflicts(repo.id, 7);
  body = sent.pop().body;
  assert.match(body, /• `src\/f0\.ts` \(binario[^)]*\) — old advice/);
  assert.match(body, /Ya tengo ese merge resuelto en una copia aparte \(el check pasó\), sin subir/);
});


test('a fix that needs another repository: the change made there in a copy, pushed as a new branch, a pull request opened', { skip }, async () => {
  // The backend: its own origin and clone, configured as a second repository.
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

  const { service, repo, forgeState } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async ({ prompt }) => {
      assert.match(prompt, /Estos repositorios también los tenemos: Backend/);
      return { structured: { fixed: false, summary: '', reason: 'The backend has to return openedAt first.', elsewhere: [{ repo: 'Backend', change: 'Add `openedAt` to Dto and fill it.' }] } };
    },
    async ({ cwd, prompt }) => {
      assert.match(prompt, /Add `openedAt` to Dto/);
      assert.match(git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), /^feature-for-demo-app$/);
      fs.writeFileSync(path.join(cwd, 'Dto.java'), 'class Dto { String id; String openedAt; }\n');
      return { structured: { title: 'Return openedAt in Dto', summary: 'Added the field.' } };
    },
  ]);
  const backend = service.store.saveRepo({ name: 'Backend', provider: 'GITHUB', owner: 'me', slug: 'backend', localPath: clone, token: 'secret' });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [first] = service.store.findingsForPr(repo.id, 7);
  const fixed = await service.call('fix', { findingId: first.id });
  assert.equal(fixed.fix.state, 'NOTHING');
  assert.deepEqual(fixed.fix.elsewhere, [{ repo: 'Backend', change: 'Add `openedAt` to Dto and fill it.' }]);

  let view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.crossfixes[fixed.fix.id][0].known, true);

  const prepared = await service.call('crossfixPrepare', { fixId: fixed.fix.id, index: 0 });
  assert.equal(prepared.job?.state, 'PREPARED', JSON.stringify(prepared));
  assert.equal(prepared.job.base, 'main', 'from the branch the original pull request targets');
  assert.match(prepared.job.diff, /\+class Dto \{ String id; String openedAt; \}/);
  assert.throws(() => git(origin, 'rev-parse', '--verify', 'feature-for-demo-app'), 'nothing pushed yet');

  // Somebody pushed a branch by that name since it was prepared: theirs is left alone, ours takes the next name.
  git(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/feature-for-demo-app');
  const theirs = git(origin, 'rev-parse', 'feature-for-demo-app');
  // Pressed twice: one push, one pull request.
  const [opened, twice] = await Promise.all([
    service.call('crossfixPublish', { fixId: fixed.fix.id, index: 0 }),
    service.call('crossfixPublish', { fixId: fixed.fix.id, index: 0 }),
  ]);
  assert.equal(opened.prId, 501, JSON.stringify(opened));
  assert.match(twice.error, /being pushed already/);
  assert.equal(opened.branch, 'feature-for-demo-app-2');
  assert.equal(git(origin, 'rev-parse', 'feature-for-demo-app'), theirs, 'their branch is not moved');
  assert.equal(git(origin, 'rev-parse', 'feature-for-demo-app-2'), prepared.job.sha, 'the branch is on the backend');
  assert.deepEqual(forgeState.calls.filter((call) => call.startsWith('createPr')), ['createPr:feature-for-demo-app-2->main']);
  assert.match(forgeState.created[0].description, /Needed by Demo App #7/);
  view = await service.call('pr', { repoId: repo.id, prId: 7 });
  assert.equal(view.crossfixes[fixed.fix.id][0].job.state, 'OPENED');
  assert.equal(view.crossfixes[fixed.fix.id][0].job.branch, 'feature-for-demo-app-2');
  // Preparing again would throw away the only record of the opened pull request.
  assert.match((await service.call('crossfixPrepare', { fixId: fixed.fix.id, index: 0 })).error, /already open as #501/);

  // The app quit while one was being made: said as interrupted, not "being made" forever.
  service.store.setPref(service.crossfix.key(fixed.fix.id, 1), JSON.stringify({ state: 'PREPARING', target: 'Backend' }));
  const stale = service.crossfix.state(fixed.fix.id, 1);
  assert.equal(stale.state, 'FAILED');
  assert.match(stale.error, /Interrupted/);

  // A repository nobody configured is said plainly, not guessed at.
  service.store.setFixElsewhere(fixed.fix.id, [{ repo: 'Nowhere', change: 'x' }]);
  assert.match((await service.call('crossfixPrepare', { fixId: fixed.fix.id, index: 0 })).error, /not one of the repositories configured here/);
  assert.ok(backend.id);
});

test('a change in another repository pushed whose pull request did not open: found open on retry, opened on retry, and Discard takes back only exactly what was pushed', { skip }, async () => {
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
  const backendRun = async ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, 'Dto.java'), 'class Dto { String id; String openedAt; }\n');
    return { structured: { title: 'Return openedAt in Dto', summary: 'Added the field.', files: ['Dto.java'] } };
  };
  const { service, repo, forgeState } = setup([
    async () => ({ structured: { summary: 's', findings: [finding()] } }),
    async () => ({ structured: { fixed: false, summary: '', reason: 'Backend first.', elsewhere: [{ repo: 'Backend', change: 'Add `openedAt` to Dto.' }, { repo: 'Backend', change: 'Add `closedAt` to Dto.' }] } }),
    backendRun, backendRun, backendRun, backendRun,
  ]);
  service.store.saveRepo({ name: 'Backend', provider: 'GITHUB', owner: 'me', slug: 'backend', localPath: clone, token: 'secret' });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  const [first] = service.store.findingsForPr(repo.id, 7);
  const fixId = (await service.call('fix', { findingId: first.id })).fix.id;
  const client = service.crossfix.forge.of(null);
  const createPr = client.createPr;
  const open = [];
  client.forBranch = async (branch) => open.filter((one) => one.sourceBranch === branch);
  const job = (index) => service.crossfix.state(fixId, index);

  // 1. The push goes through, the request does not: kept as pushed, said so, and not prepared over.
  assert.equal((await service.call('crossfixPrepare', { fixId, index: 0 })).job?.state, 'PREPARED');
  client.createPr = async () => { throw new Error('502 Bad Gateway'); };
  const failed = await service.call('crossfixPublish', { fixId, index: 0 });
  assert.match(failed.error, /feature-for-demo-app is pushed to Backend, but the pull request did not open: 502/);
  const sha = job(0).sha;
  assert.equal(git(origin, 'rev-parse', 'feature-for-demo-app'), sha);
  assert.deepEqual(job(0).pushed, { branch: 'feature-for-demo-app', sha });
  assert.equal(job(0).state, 'PREPARED');
  assert.match(job(0).error, /Push and open it again to retry, or Discard/);
  assert.match((await service.call('crossfixPrepare', { fixId, index: 0 })).error, /is pushed to Backend already[\s\S]*Discard it/);
  // Retried: the lost answer had opened it — taken, not asked for again (a second would be refused).
  open.push({ id: 502, url: 'https://example.test/pr/502', state: 'OPEN', sourceBranch: 'feature-for-demo-app', targetBranch: 'main' });
  let asked = 0;
  client.createPr = async (options) => { asked += 1; return createPr(options); };
  const found = await service.call('crossfixPublish', { fixId, index: 0 });
  assert.equal(found.prId, 502, JSON.stringify(found));
  assert.equal(asked, 0);
  assert.equal(job(0).state, 'OPENED');
  assert.equal(job(0).pushed, undefined);
  assert.equal(job(0).error, undefined);
  assert.equal(git(origin, 'rev-parse', 'feature-for-demo-app'), sha, 'the branch is left as it was');

  // 2. Nothing open from it: retried, the same branch (ours) is kept and the request asked again.
  assert.equal((await service.call('crossfixPrepare', { fixId, index: 1 })).job?.state, 'PREPARED');
  client.createPr = async () => { throw new Error('timeout'); };
  assert.match((await service.call('crossfixPublish', { fixId, index: 1 })).error, /feature-for-demo-app-2 is pushed/);
  client.createPr = async (options) => { asked += 1; return createPr(options); };
  const again = await service.call('crossfixPublish', { fixId, index: 1 });
  assert.equal(again.prId, 501, JSON.stringify(again));
  assert.equal(again.branch, 'feature-for-demo-app-2', 'not a third branch');
  assert.equal(asked, 1);

  // 3. Discard after a failed request: the branch goes only while it is exactly what was pushed.
  service.store.setPref(service.crossfix.key(fixId, 1), null);
  assert.equal((await service.call('crossfixPrepare', { fixId, index: 1 })).job?.state, 'PREPARED');
  client.createPr = async () => { throw new Error('502'); };
  await service.call('crossfixPublish', { fixId, index: 1 });
  const third = job(1).pushed.branch;
  assert.equal(third, 'feature-for-demo-app-3');
  // Somebody pushed onto it meanwhile: it stays, and Discard says so.
  git(seed, 'fetch', '-q', 'origin', third);
  git(seed, 'checkout', '-q', '-b', 'theirs', 'FETCH_HEAD');
  fs.writeFileSync(path.join(seed, 'More.java'), 'class More {}\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'more');
  git(seed, 'push', '-q', 'origin', `HEAD:${third}`);
  const kept = await service.call('crossfixDiscard', { fixId, index: 1 });
  assert.equal(kept.left, third);
  assert.match(kept.message, /stays on the forge: it has commits this did not push/);
  assert.ok(git(origin, 'rev-parse', third), 'theirs is not deleted');
  assert.equal(job(1), null);
  // Exactly ours: deleted, with a lease on that commit.
  assert.equal((await service.call('crossfixPrepare', { fixId, index: 1 })).job?.state, 'PREPARED');
  await service.call('crossfixPublish', { fixId, index: 1 });
  const fourth = job(1).pushed.branch;
  assert.equal(git(origin, 'rev-parse', fourth), job(1).sha);
  const gone = await service.call('crossfixDiscard', { fixId, index: 1 });
  assert.equal(gone.ok, true, gone.error);
  assert.equal(gone.left, undefined);
  assert.throws(() => git(origin, 'rev-parse', '--verify', '-q', `refs/heads/${fourth}`), 'taken back off the forge');
  assert.ok(git(origin, 'rev-parse', 'main'));
});

test('publishing tells the channel once per batch, unless switched off; and the open comments can be asked for', { skip }, async () => {
  const { service, repo } = setup([async () => ({ structured: { summary: 's', findings: [finding(), finding({ line: 1, title: 'second', severity: 'minor' })] } })]);
  const sent = [];
  service.deliver = async (message) => {
    sent.push(message);
    return { ok: true };
  };
  service.publishedSettleMs = 20;
  service.store.setPref('announce.channel', 'code-review');
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  await service.call('publishAll', { repoId: repo.id, prId: 7 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(sent.length, 1, 'one message for the batch, not one per comment');
  assert.equal(sent[0].to.channel, 'code-review');
  assert.match(sent[0].title, /2 new comments to resolve on Demo App #7/);
  assert.ok(sent[0].body.indexOf('add subtracts') < sent[0].body.indexOf('second'), 'the worst first');

  // Asking for one, to the author, from you.
  sent.length = 0;
  const [first] = service.store.findingsForPr(repo.id, 7);
  const one = await service.call('notifyFindings', { repoId: repo.id, prId: 7, findingId: first.id, person: true });
  assert.equal(one.person.ok, true);
  assert.equal(sent[0].voice, 'me');
  assert.match(sent[0].title, /Please resolve this comment/);

  // Every open one, in the channel; a resolved one is left out.
  sent.length = 0;
  service.store.setResolution(first.id, 'RESOLVED', 'fixed');
  await service.call('notifyFindings', { repoId: repo.id, prId: 7, channel: true });
  assert.doesNotMatch(sent[0].body, /add subtracts/);
  assert.match(sent[0].body, /second/);

  // Switched off: publishing says nothing.
  service.store.setPref('announce.published', 'false');
  sent.length = 0;
  assert.equal((await service.announcePublished(repo.id, 7, [first.id])).why, 'off');
  assert.equal(sent.length, 0);
});

test('a reminder is remembered on the board and restarts the clock, so the automatic one repeats only after its days', { skip }, async () => {
  const { service, repo } = setup([async () => ({ structured: { summary: 's', findings: [finding()] } })]);
  service.deliver = async () => ({ ok: true });
  await service.call('refreshPrs', { repoId: repo.id });
  await service.call('review', { repoId: repo.id, prId: 7 });
  await service.call('publishAll', { repoId: repo.id, prId: 7 });
  const [published] = service.store.findingsForPr(repo.id, 7);
  // As if published four days ago, with the rule asking after three.
  service.store.db.prepare('UPDATE cr_pr_comment SET created_on = ? WHERE repo_id = ?').run('2026-01-01T00:00:00Z', repo.id);
  service.store.setPref('reminders.rules', JSON.stringify({ UNANSWERED: { mode: 'AUTO', days: 3 } }));
  const dueBefore = service.due().filter((one) => one.prId === 7 && one.rule.id === 'UNANSWERED');
  assert.equal(dueBefore.length, 1, 'waiting long enough: due');

  await service.call('notifyFindings', { repoId: repo.id, prId: 7, person: true });
  assert.ok(service.store.finding(published.id).followedUpAt, 'the comment is stamped');
  const row = (await service.call('dashboard')).rows.find((one) => one.pr.id === 7);
  assert.equal(row.reminded.how, 'author');
  assert.equal(service.due().filter((one) => one.prId === 7 && one.rule.id === 'UNANSWERED').length, 0, 'just reminded: not due again until its days pass');
});

test('the author\'s Teams address, given from the reviewer, is matched to the name the forge uses', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const matched = [];
  service.matchPerson = (handle, address) => {
    matched.push([handle, address]);
    return { ok: true, person: { handle, address } };
  };
  assert.match((await service.call('matchAuthor', { repoId: repo.id, prId: 7, address: 'Mateo' })).error, /somebody@yourcompany\.com/);
  const saved = await service.call('matchAuthor', { repoId: repo.id, prId: 7, address: ' ana@example.com ' });
  assert.equal(saved.ok, true);
  assert.deepEqual(matched, [['github:Ana', 'ana@example.com']], 'the same handle every message to them uses');
});

test('the author can be told with no comments open, and in the default room when none is named', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const said = [];
  service.deliver = async (message) => { said.push(message); return { ok: true }; };
  service.deliveryState = () => ({ defaultChannel: true });

  const out = await service.call('notifyFindings', { repoId: repo.id, prId: 7, channel: true, person: true });
  assert.equal(out.channel.ok, true);
  assert.equal(out.person.ok, true);
  assert.match(said[0].title, /take a look/);
  assert.equal(said[0].to.channel, 'the default room');
  assert.deepEqual(said[0].to.mention, { handle: 'github:Ana', display: 'Ana' }, 'tagged, so they hear about it');
  assert.equal(said[1].to.handle, 'github:Ana');
  assert.ok(said.every((message) => message.byHand), 'somebody pressed this');

  service.deliveryState = () => ({ defaultChannel: false });
  assert.equal((await service.call('notifyFindings', { repoId: repo.id, prId: 7, channel: true })).channel.why, 'no-channel');
});

test('your own pull request tags nobody, and you are known by who signed in', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const said = [];
  service.deliver = async (message) => { said.push(message); return { ok: true }; };
  service.deliveryState = () => ({ defaultChannel: true, signedInName: 'ana' });
  await service.call('notifyFindings', { repoId: repo.id, prId: 7, channel: true });
  assert.equal(said[0].to.mention, null);
  service.deliveryState = () => ({ defaultChannel: true, signedInName: 'someone else' });
  await service.call('notifyFindings', { repoId: repo.id, prId: 7, channel: true });
  assert.equal(said[1].to.mention.display, 'Ana');
});

test('a notice says what it is for: a review, the merge, or whatever you write', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const said = [];
  service.deliver = async (message) => { said.push(message); return { ok: true }; };
  service.deliveryState = () => ({ defaultChannel: false });
  const tell = (args) => service.call('notifyFindings', { repoId: repo.id, prId: 7, person: true, ...args });

  await tell({ reason: 'review' });
  assert.match(said.at(-1).title, /^Please review .* #7$/);

  service.store.setConflicts(repo.id, 7, ['src/a.js']);
  await tell({ reason: 'merge', note: 'before Friday' });
  assert.match(said.at(-1).title, /^Please resolve the merge conflict on .* #7$/);
  assert.match(said.at(-1).body, /src\/a\.js[^]*before Friday/, 'the files, then what you added');

  await tell({ reason: 'other', note: 'Can you pair on this?' });
  assert.match(said.at(-1).title, /^About .* #7$/);
  assert.match(said.at(-1).body, /Can you pair on this\?/);
  assert.match((await tell({ reason: 'other', note: '  ' })).error, /Say what you need/, 'something else has to say what');

  await tell({ reason: 'nonsense' });
  assert.match(said.at(-1).title, /^Please take a look at/, 'an unknown reason is no reason');
});

test('telling several from a pull request: each privately, or one chat with all of them', { skip }, async () => {
  const { service, repo } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const said = [];
  service.deliver = async (message) => { said.push(message); return { ok: true }; };
  service.deliveryState = () => ({ defaultChannel: false });
  service.personAddress = () => 'ana@example.com';

  const apart = await service.call('notifyFindings', { repoId: repo.id, prId: 7, person: true, also: ['b@example.com', 'b@example.com', 'c@example.com'] });
  assert.equal(apart.person.ok, true);
  assert.deepEqual(apart.others.map((one) => one.address), ['b@example.com', 'c@example.com']);
  assert.deepEqual(said.map((one) => one.to.email ?? one.to.handle), ['github:Ana', 'b@example.com', 'c@example.com']);
  assert.ok(said.every((one) => one.byHand && one.voice === 'me' && !one.group));

  said.length = 0;
  const together = await service.call('notifyFindings', { repoId: repo.id, prId: 7, person: true, also: ['b@example.com'], together: true });
  assert.equal(together.group.ok, true);
  assert.deepEqual(said.map((one) => one.group), [['ana@example.com', 'b@example.com']], 'one message, one chat');

  said.length = 0;
  service.personAddress = () => null;
  const unknown = await service.call('notifyFindings', { repoId: repo.id, prId: 7, person: true, also: ['b@example.com'], together: true });
  assert.equal(unknown.person.why, 'no-address', 'the author is asked about, so the chat is not started without them');
  assert.equal(said.length, 0);
});

test('an imported workspace that is the person\'s clone, or outside any workshop folder, is neither used nor deleted', { skip }, async () => {
  const { service, repo, w } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  const legacy = path.join(w.root, 'acr', 'fixes');
  fs.mkdirSync(legacy, { recursive: true });
  service.fixer.legacyRoots = [legacy];
  const own = path.join(service.fixer.root, `${require('../electron/review-rules').workshopName(repo)}-pr7`);
  let workspace = w.clone;
  service.store.fixesForPr = () => [{ id: 'f1', workspace }];
  // The clone itself, as AI Code Reviewer's database had it: the app's own workshop is used, and Discard leaves the clone.
  assert.equal(service.fixer.dirFor(repo, 7), own);
  assert.equal((await service.call('discardWorkshop', { repoId: repo.id, prId: 7 })).ok, true);
  assert.ok(fs.existsSync(path.join(w.clone, '.git')), 'the clone is still there');
  // A folder that holds the clone, and one outside any workshop folder: the same.
  workspace = path.dirname(w.clone);
  assert.equal(service.fixer.dirFor(repo, 7), own);
  workspace = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'not-a-workshop-'));
  assert.equal(service.fixer.dirFor(repo, 7), own);
  assert.equal((await service.call('discardWorkshop', { repoId: repo.id, prId: 7 })).ok, true);
  assert.ok(fs.existsSync(workspace));
  fs.rmSync(workspace, { recursive: true, force: true });
  // Inside AI Code Reviewer's workshop folder: used, and deleted by Discard.
  workspace = path.join(legacy, 'demo-pr7');
  fs.mkdirSync(workspace);
  assert.equal(service.fixer.dirFor(repo, 7), workspace);
  assert.equal((await service.call('discardWorkshop', { repoId: repo.id, prId: 7 })).ok, true);
  assert.ok(!fs.existsSync(workspace));
});

test('a copy read back from the database is deleted only inside its scratch folder: never the clone', { skip }, async () => {
  const { service, repo, w } = setup([]);
  await service.call('refreshPrs', { repoId: repo.id });
  service.afterMerge.save(repo.id, 7, { state: 'PREPARED', kind: 'fix', base: 'main', dir: w.clone });
  await assert.rejects(service.afterMerge.discard(repo.id, 7), /clone is not inside a workshop or scratch folder of the Code Reviewer, so it was not deleted/);
  assert.ok(fs.existsSync(path.join(w.clone, '.git')), 'the clone is still there');
});
