'use strict';

/*
 * The conflict resolver's analyze → resolve → push flow, on real repositories
 * in a temporary folder and a model that answers from a script: what the card
 * is left saying when the app stops in the middle, when the push is refused
 * because somebody pushed, and when the check fails after resolving.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ReviewGit } = require('../electron/review-git');
const { Activity } = require('../electron/review-engine');
const { ConflictResolver } = require('../electron/review-conflicts');

for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' })) process.env[name] = value;

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

/** origin with main and feature changing the same line, a clone of it, and a resolver around them. */
function world(t, { checkCommand = '', resolveWith = () => 'merged\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-conflicts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(origin);
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  const seed = path.join(root, 'seed');
  sh(root, 'clone', '-q', origin, seed);
  const write = (dir, text) => fs.writeFileSync(path.join(dir, 'a.txt'), text);
  write(seed, 'base\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'base');
  sh(seed, 'push', '-q', 'origin', 'HEAD:main');
  sh(seed, 'checkout', '-qb', 'feature');
  write(seed, 'feature\n');
  sh(seed, 'commit', '-qam', 'feature');
  sh(seed, 'push', '-q', 'origin', 'feature');
  sh(seed, 'checkout', '-q', 'main');
  write(seed, 'main\n');
  sh(seed, 'commit', '-qam', 'main');
  sh(seed, 'push', '-q', 'origin', 'main');
  const local = path.join(root, 'local');
  sh(root, 'clone', '-q', origin, local);

  const prefs = new Map();
  const pr = { id: 7, state: 'OPEN', sourceBranch: 'feature', targetBranch: 'main', title: 'Feature', headSha: '' };
  const store = {
    pref: (key) => prefs.get(key) ?? null,
    setPref: (key, value) => (value == null ? prefs.delete(key) : prefs.set(key, value)),
    setConflicts: () => {},
    pr: () => pr,
  };
  const repo = { id: 'r1', name: 'app', localPath: local, checkCommand };
  const rechecked = [];
  const engine = {
    activity: new Activity(() => {}),
    requireRepo: () => repo,
    requireClone: () => {},
    prOrThrow: () => pr,
    inClone: (_dir, fn) => fn(),
    changed: () => {},
    checkConflicts: async (...args) => rechecked.push(args),
  };
  const prompts = [];
  let resolves = 0;
  const claude = {
    run: async ({ cwd, prompt, schema }) => {
      prompts.push(prompt);
      if (schema && schema.properties && schema.properties.resolved) {
        resolves += 1;
        write(cwd, resolveWith(resolves, prompt));
        return { ok: true, structured: { resolved: true, summary: `resolution ${resolves}` } };
      }
      return { ok: true, structured: { cause: 'Both changed a.txt', summary: 'Keep both', files: [{ path: 'a.txt', approach: 'COMBINE', what: '', proposal: 'Both lines' }] } };
    },
  };
  const resolver = new ConflictResolver({ store, git: new ReviewGit(), claude, engine, scratch: path.join(root, 'scratch'), language: () => 'English' });
  return { root, origin, seed, local, pr, prefs, resolver, prompts, rechecked, write };
}

test('analyze then resolve then push: the merge lands on the branch', async (t) => {
  const w = world(t);
  const proposed = await w.resolver.analyze('r1', 7);
  assert.strictEqual(proposed.state, 'PROPOSED');
  assert.deepStrictEqual(proposed.paths, ['a.txt']);
  const resolved = await w.resolver.resolve('r1', 7);
  assert.strictEqual(resolved.state, 'RESOLVED');
  const pushed = await w.resolver.push('r1', 7);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), pushed.sha);
  assert.strictEqual(w.resolver.state('r1', 7).state, 'PUSHED');
});

test('the app stopped while resolving: back to the proposal, which can be resolved again', async (t) => {
  const w = world(t);
  const proposed = await w.resolver.analyze('r1', 7);
  // What a quit in the middle of resolve() leaves behind: RESOLVING, and nothing running.
  w.prefs.set(w.resolver.key('r1', 7), JSON.stringify({ ...proposed, busy: true, state: 'RESOLVING' }));
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'PROPOSED', 'not drawn as a finished resolution with a push that can only fail');
  assert.match(after.error, /interrupted/);
  assert.strictEqual(after.plan.files[0].path, 'a.txt', 'the proposal survives');
  const resolved = await w.resolver.resolve('r1', 7);
  assert.strictEqual(resolved.state, 'RESOLVED');
  assert.strictEqual(resolved.error, null, 'the interruption is not still shown over a good resolution');
});

test('the app stopped while analyzing: a failure that says so, not a step that never ends', (t) => {
  const w = world(t);
  w.prefs.set(w.resolver.key('r1', 7), JSON.stringify({ state: 'ANALYZING' }));
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'FAILED');
  assert.match(after.error, /interrupted.*Analyze again/);
});

test('a push refused because somebody pushed ends the resolution and asks again whether it conflicts', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  await w.resolver.resolve('r1', 7);
  // The author pushes to the branch meanwhile.
  sh(w.seed, 'checkout', '-q', 'feature');
  fs.writeFileSync(path.join(w.seed, 'b.txt'), 'more\n');
  sh(w.seed, 'add', '.');
  sh(w.seed, 'commit', '-qm', 'more');
  sh(w.seed, 'push', '-q', 'origin', 'feature');
  const theirs = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  await assert.rejects(w.resolver.push('r1', 7), /moved since it was read/);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), theirs, 'never forced');
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'FAILED', 'no push button left that can only be refused again');
  assert.strictEqual(after.step, 'push');
  assert.match(after.error, /Analyze again/);
  assert.strictEqual(w.rechecked.length, 1, 'whether it still conflicts is asked at once');
  assert.ok(!fs.existsSync(w.resolver.dirFor({ name: 'app' }, 7)), 'the stale merge is not kept');
});

test('a push that fails for another reason keeps the merge, with the reason on it', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  // The origin refuses everything for a moment (a hook, a permission).
  fs.writeFileSync(path.join(w.origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho "denied by policy" >&2\nexit 1\n', { mode: 0o755 });
  await assert.rejects(w.resolver.push('r1', 7), /push failed/);
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'RESOLVED');
  assert.strictEqual(after.sha, resolved.sha);
  assert.match(after.error, /denied by policy/);
  fs.rmSync(path.join(w.origin, 'hooks', 'pre-receive'));
  await w.resolver.push('r1', 7);
  assert.strictEqual(w.resolver.state('r1', 7).state, 'PUSHED');
});

test('the check failed: resolve again from the same proposal, told what the check said', async (t) => {
  const w = world(t, {
    checkCommand: 'grep -q good a.txt || (echo "expected good in a.txt"; exit 1)',
    resolveWith: (n) => (n === 1 ? 'bad\n' : 'good\n'),
  });
  await w.resolver.analyze('r1', 7);
  const first = await w.resolver.resolve('r1', 7);
  assert.strictEqual(first.check.state, 'FAILED');
  const analyses = w.prompts.length;
  const second = await w.resolver.resolve('r1', 7, { note: 'keep it short' });
  assert.strictEqual(w.prompts.length, analyses + 1, 'no new analysis was paid for');
  const told = w.prompts[w.prompts.length - 1];
  assert.match(told, /keep it short/);
  assert.match(told, /expected good in a\.txt/, 'the check output is passed along');
  assert.strictEqual(second.state, 'RESOLVED');
  assert.strictEqual(second.check.state, 'PASSED');
  assert.notStrictEqual(second.sha, first.sha);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), sh(w.local, 'rev-parse', 'origin/feature'), 'nothing was pushed by resolving');
});

test('the forge shows commits the analysis did not see: the card can say so', async (t) => {
  const w = world(t);
  const proposed = await w.resolver.analyze('r1', 7);
  w.pr.headSha = proposed.head.slice(0, 12);
  assert.strictEqual(w.resolver.state('r1', 7).moved, false, 'a short hash of the same commit is the same commit');
  w.pr.headSha = 'abcdef123456';
  assert.strictEqual(w.resolver.state('r1', 7).moved, true);
});

test('the forge showing an OLDER head (force-pushed back, or its list lagging) does not disable a push that would go', async (t) => {
  const w = world(t);
  const proposed = await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  const parent = sh(w.origin, 'rev-parse', 'refs/heads/feature~1');
  // The author force-pushes the branch back to its parent: the analysed head is a descendant of it.
  sh(w.origin, 'update-ref', 'refs/heads/feature', parent);
  w.pr.headSha = parent;
  const seen = w.resolver.state('r1', 7);
  assert.strictEqual(seen.moved, false, 'an ancestor of the analysed head is not new work');
  assert.strictEqual(seen.behind, parent, 'but the card is told the forge shows an older head');
  // A head the copy never saw is new work, as before.
  w.pr.headSha = 'abcdef123456';
  assert.strictEqual(w.resolver.state('r1', 7).moved, true);
  assert.strictEqual(w.resolver.state('r1', 7).behind, undefined);
  // And the push indeed goes, as a fast-forward, never forced.
  w.pr.headSha = parent;
  const pushed = await w.resolver.push('r1', 7);
  assert.strictEqual(pushed.sha, resolved.sha);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), resolved.sha);
  assert.ok(proposed.head);
});

test('a pull request merged or declined meanwhile is not pushed to', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  await w.resolver.resolve('r1', 7);
  const before = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  w.pr.state = 'DECLINED';
  await assert.rejects(w.resolver.push('r1', 7), /declined now; nothing was pushed/);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), before);
});

test('a branch in a fork, or a repository left behind by a move, is refused up front in plain words', async (t) => {
  const w = world(t);
  w.pr.sourceBranch = 'ana/app:feature';
  await assert.rejects(w.resolver.analyze('r1', 7), /lives in a fork \(ana\/app\).*Tell the author/);
  assert.match(w.resolver.state('r1', 7).error, /fork/, 'the card says it too, not a git refspec error');
  w.pr.sourceBranch = 'feature';
  w.resolver.engine.requireRepo().movedTo = 'r2';
  await assert.rejects(w.resolver.analyze('r1', 7), /moved to another forge.*Open #7 in the moved repository/);
});

test('a branch that cannot be fetched stops the analysis instead of working on old refs', async (t) => {
  const w = world(t);
  w.pr.sourceBranch = 'gone-on-the-remote';
  await assert.rejects(w.resolver.analyze('r1', 7), /Could not fetch gone-on-the-remote and main from origin/);
});

test('the push goes nowhere when the clone\'s origin is another repository the reviewer knows (moved to Forgejo)', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  await w.resolver.resolve('r1', 7);
  const before = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  w.resolver.store.repos = () => [
    { id: 'r1', name: 'app', provider: 'BITBUCKET', owner: 'acme', slug: 'app' },
    { id: 'r2', name: 'app (Forgejo)', provider: 'FORGEJO', baseUrl: 'https://git.acme.dev', owner: 'acme', slug: 'app' },
  ];
  const run = w.resolver.git.run.bind(w.resolver.git);
  sh(w.local, 'remote', 'set-url', 'origin', 'https://git.acme.dev/acme/app.git');
  await assert.rejects(w.resolver.push('r1', 7), /origin is app \(Forgejo\) on Forgejo, not where #7 lives; nothing was pushed/);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), before);
  // And a push refused for credentials says what to do about them.
  w.resolver.store.repos = () => [];
  w.resolver.git.run = async (dir, args) => (args[0] === 'push' ? { ok: false, output: "fatal: could not read Username for 'https://git.acme.dev': terminal prompts disabled" } : run(dir, args));
  await assert.rejects(w.resolver.push('r1', 7), /could not sign in to origin with your credentials/);
  assert.strictEqual(w.resolver.state('r1', 7).state, 'RESOLVED', 'the merge stays to push again');
});

test('a resolution is reviewed file by file: its diff against each side, who decided, and what Claude said it did', async (t) => {
  const w = world(t);
  const run = w.resolver.claude.run;
  w.resolver.claude.run = async (args) => {
    const answer = await run(args);
    if (args.schema?.properties?.resolved) answer.structured.decisions = [{ path: 'a.txt', did: 'Kept both lines' }];
    return answer;
  };
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  assert.strictEqual(resolved.files.length, 1);
  const [file] = resolved.files;
  assert.strictEqual(file.path, 'a.txt');
  assert.strictEqual(file.by, 'model');
  assert.strictEqual(file.did, 'Kept both lines');
  assert.match(file.vsOurs, /^-feature$/m);
  assert.match(file.vsOurs, /^\+merged$/m);
  assert.match(file.vsTheirs, /^-main$/m);
  assert.strictEqual(file.sameAs, null);
  assert.deepStrictEqual(file.lines.ours, { added: 1, removed: 1 });
});

test('a resolution that silently kept one side says so', async (t) => {
  const w = world(t, { resolveWith: () => 'main\n' });
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  assert.strictEqual(resolved.files[0].sameAs, 'theirs', 'the branch\'s change to a.txt is gone, and the card can say it');
  assert.strictEqual(resolved.files[0].vsTheirs, '');
});

test('one file sent back with a note: redone alone, amended into the same merge commit, checked again', async (t) => {
  const w = world(t, { checkCommand: 'grep -q fixed a.txt' });
  await w.resolver.analyze('r1', 7);
  const first = await w.resolver.resolve('r1', 7);
  assert.strictEqual(first.check.state, 'FAILED');
  await assert.rejects(w.resolver.redoFile('r1', 7, { path: 'a.txt', note: '  ' }), /Say what is wrong/);
  await assert.rejects(w.resolver.redoFile('r1', 7, { path: 'zzz.txt', note: 'x' }), /not one of the files/);
  const asked = [];
  w.resolver.claude.run = async ({ cwd, prompt }) => {
    asked.push(prompt);
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'fixed\n');
    // Beyond what was sent back: dropped.
    fs.writeFileSync(path.join(cwd, 'stray.txt'), 'no\n');
    return { ok: true, structured: { resolved: true, summary: 'Wrote fixed' } };
  };
  const redone = await w.resolver.redoFile('r1', 7, { path: 'a.txt', note: 'It should say fixed' });
  assert.match(asked[0], /It should say fixed/);
  assert.match(asked[0], /git show [0-9a-f]{12}:a\.txt/, 'told where each side of the file is');
  assert.strictEqual(redone.state, 'RESOLVED');
  assert.notStrictEqual(redone.sha, first.sha);
  assert.strictEqual(redone.check.state, 'PASSED', 'the check ran again');
  const dir = w.resolver.dirFor({ name: 'app' }, 7);
  assert.strictEqual(sh(dir, 'rev-list', '--parents', '-n', '1', redone.sha).split(' ').length, 3, 'still one merge commit with two parents');
  assert.ok(!fs.existsSync(path.join(dir, 'stray.txt')), 'nothing beyond the file was kept');
  assert.strictEqual(sh(dir, 'show', `${redone.sha}:a.txt`), 'fixed');
  assert.strictEqual(redone.files[0].redone, 'It should say fixed');
  assert.strictEqual(redone.files[0].did, 'Wrote fixed');
  assert.strictEqual(redone.error, null);

  // Claude leaves it as it was: said, and the resolution stays.
  w.resolver.claude.run = async () => ({ ok: true, structured: { resolved: true, summary: 'nothing' } });
  await assert.rejects(w.resolver.redoFile('r1', 7, { path: 'a.txt', note: 'again' }), /left a\.txt as it was/);
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'RESOLVED');
  assert.strictEqual(after.sha, redone.sha);
  const pushed = await w.resolver.push('r1', 7);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), pushed.sha);
});

test('a redo cut off by the app stopping leaves the resolution as it was, and says so', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  w.prefs.set(w.resolver.key('r1', 7), JSON.stringify({ ...resolved, busy: undefined, redoing: 'a.txt' }));
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'RESOLVED');
  assert.strictEqual(after.redoing, undefined);
  assert.match(after.error, /Redoing a\.txt was interrupted/);
});

test('push takes the commit the card showed: a resolution changed since is not pushed unread', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  const first = await w.resolver.resolve('r1', 7);
  const second = await w.resolver.resolve('r1', 7, { note: 'again' });
  const before = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  await assert.rejects(w.resolver.push('r1', 7, { sha: first.sha.slice(0, 7) }), /changed since you looked at it.*nothing was pushed/);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), before);
  assert.strictEqual(w.resolver.state('r1', 7).state, 'RESOLVED', 'still there to look at and push');
  const pushed = await w.resolver.push('r1', 7, { sha: second.sha });
  assert.strictEqual(pushed.sha, second.sha);
});

test('a push is a run: nothing else starts on the copy while it goes, and one cut off says so and can be pushed again', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  // The push held up on the network: "Resolve again" or Analyze pressed meanwhile used to reset the copy under it.
  const run = w.resolver.git.run.bind(w.resolver.git);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  w.resolver.git.run = async (dir, args) => {
    if (args[0] === 'push') await gate;
    return run(dir, args);
  };
  const pushing = w.resolver.push('r1', 7);
  // Until the push is the one held at the gate (a fixed 50 ms was too short with other suites running beside it).
  for (let i = 0; i < 250 && !w.resolver.state('r1', 7)?.pushing; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  const during = w.resolver.state('r1', 7);
  assert.strictEqual(during.busy, true);
  assert.strictEqual(during.pushing, true);
  await assert.rejects(w.resolver.resolve('r1', 7), /already being worked on/);
  await assert.rejects(w.resolver.analyze('r1', 7), /already being worked on/);
  assert.throws(() => w.resolver.discard('r1', 7), /Still working on it/);
  release();
  await pushing;
  assert.strictEqual(w.resolver.state('r1', 7).state, 'PUSHED');

  // The app stopped in the middle of a push: not known whether it went; the same commit can be pushed again.
  w.prefs.set(w.resolver.key('r1', 7), JSON.stringify({ ...resolved, busy: undefined, moved: undefined, pushing: true }));
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'RESOLVED');
  assert.strictEqual(after.pushing, undefined);
  assert.match(after.error, /push was interrupted.*Push again/);
});

test('a push that throws before git runs puts the resolution back, not "pushing" for ever', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  await w.resolver.resolve('r1', 7);
  sh(w.local, 'remote', 'remove', 'origin');
  await assert.rejects(w.resolver.push('r1', 7), /no origin/);
  const after = JSON.parse(w.prefs.get(w.resolver.key('r1', 7)));
  assert.strictEqual(after.state, 'RESOLVED');
  assert.ok(!after.pushing);
  assert.match(after.error, /no origin/);
});

test('a redo cut off after its amend: the next redo starts from the resolution, which is not thrown away', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  const dir = w.resolver.dirFor({ name: 'app' }, 7);
  // What a quit after the amend leaves: the copy on another commit, and edits on disk.
  fs.writeFileSync(path.join(dir, 'a.txt'), 'half\n');
  sh(dir, 'commit', '-qam', 'amended half way');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'dirty\n');
  w.resolver.claude.run = async ({ cwd }) => {
    assert.strictEqual(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'merged\n', 'started from the resolution');
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'better\n');
    return { ok: true, structured: { resolved: true, summary: 'better' } };
  };
  const redone = await w.resolver.redoFile('r1', 7, { path: 'a.txt', note: 'make it better' });
  assert.strictEqual(redone.state, 'RESOLVED', 'not back to the proposal');
  assert.strictEqual(sh(dir, 'rev-parse', `${redone.sha}^1`), sh(dir, 'rev-parse', `${resolved.sha}^1`), 'amended from the resolution, same parents');
  assert.strictEqual(sh(dir, 'show', `${redone.sha}:a.txt`), 'better');
});

test('the copy commits as the person when git knows them, and as the reviewer otherwise', async () => {
  const { identityArgs } = require('../electron/review-conflicts');
  const known = async (_dir, args) => ({ ok: true, stdout: args[1] === 'user.email' ? 'me@x.org\n' : 'Me\n' });
  assert.deepStrictEqual(await identityArgs(known, '/x'), []);
  const unknown = async () => ({ ok: false, stdout: '' });
  assert.deepStrictEqual(await identityArgs(unknown, '/x'), ['-c', 'user.email=code-reviewer@localhost', '-c', 'user.name=Code Reviewer']);
});

test('Cancel during the check stops it: the resolution stays, the check reads cancelled, and it can be run again alone', async (t) => {
  const w = world(t, { checkCommand: 'sleep 30' });
  await w.resolver.analyze('r1', 7);
  const key = w.resolver.key('r1', 7);
  const activity = w.resolver.engine.activity;
  const started = Date.now();
  const resolving = w.resolver.resolve('r1', 7);
  // Cancel once the check is the thing running.
  while (!(activity.runs.get(key)?.lines ?? []).some((line) => /^Checking:/.test(line))) await new Promise((done) => setTimeout(done, 20));
  await new Promise((done) => setTimeout(done, 200));
  assert.ok(activity.cancel(key));
  const resolved = await resolving;
  assert.ok(Date.now() - started < 20000, 'stopped, not waited out');
  assert.strictEqual(resolved.state, 'RESOLVED', 'the merge commit is kept');
  assert.strictEqual(resolved.check.state, 'CANCELLED', 'not passed, not failed');
  // Resolving again is not told the check "failed".
  w.resolver.engine.requireRepo().checkCommand = 'true';
  const rechecked = await w.resolver.recheck('r1', 7);
  assert.strictEqual(rechecked.check.state, 'PASSED');
  assert.strictEqual(rechecked.sha, resolved.sha, 'the same merge commit, checked again');
  assert.strictEqual(rechecked.state, 'RESOLVED');
  // A recheck cut off by the app stopping says so.
  w.prefs.set(key, JSON.stringify({ ...rechecked, checking: true }));
  assert.match(w.resolver.state('r1', 7).error, /check was interrupted/);
  // A cancelled check is not passed on to a new resolution as a failure.
  w.prefs.set(key, JSON.stringify({ ...rechecked, check: { state: 'CANCELLED', output: 'Terminated' } }));
  await w.resolver.resolve('r1', 7);
  assert.doesNotMatch(w.prompts[w.prompts.length - 1], /failed the repository's check/);
});

test('Cancel while the copy is prepared, before Claude runs: nothing is committed', async (t) => {
  const w = world(t);
  await w.resolver.analyze('r1', 7);
  const key = w.resolver.key('r1', 7);
  const resolver = w.resolver;
  const prepare = resolver.prepare.bind(resolver);
  resolver.prepare = async (...args) => {
    resolver.engine.activity.cancel(key);
    return prepare(...args);
  };
  await assert.rejects(resolver.resolve('r1', 7), /Cancelled; nothing was committed/);
  const after = resolver.state('r1', 7);
  assert.strictEqual(after.state, 'PROPOSED', 'back to the proposal');
});

test('jobs of pull requests that closed or merge now are removed with their copies; an unpushed resolution on an open one stays', async (t) => {
  const { finishedJob } = require('../electron/review-conflicts');
  const w = world(t);
  const store = w.resolver.store;
  store.prefs = () => Object.fromEntries(w.prefs);
  store.repo = () => w.resolver.engine.requireRepo();
  const dir = w.resolver.dirFor({ name: 'app' }, 7);
  await w.resolver.analyze('r1', 7);
  assert.ok(fs.existsSync(dir));
  // Still conflicting: kept.
  Object.assign(w.pr, { conflicts: ['a.txt'], conflictsAt: new Date(Date.now() + 1000).toISOString() });
  assert.deepStrictEqual(w.resolver.sweep('r1'), []);
  // The author resolved it: an answer after the proposal says it merges.
  Object.assign(w.pr, { conflicts: [], conflictsAt: new Date(Date.now() + 1000).toISOString() });
  assert.deepStrictEqual(w.resolver.sweep('r1'), [{ prId: 7, why: 'merges' }]);
  assert.strictEqual(w.resolver.state('r1', 7), null);
  assert.ok(!fs.existsSync(dir), 'the copy goes with it');
  // A resolution waiting to be pushed is the person's while the pull request is open…
  Object.assign(w.pr, { conflicts: ['a.txt'] });
  await w.resolver.analyze('r1', 7);
  await w.resolver.resolve('r1', 7);
  Object.assign(w.pr, { conflicts: [], conflictsAt: new Date(Date.now() + 1000).toISOString() });
  assert.deepStrictEqual(w.resolver.sweep('r1'), []);
  // …and goes once it is merged or declined.
  w.pr.state = 'MERGED';
  assert.deepStrictEqual(w.resolver.sweep('r1'), [{ prId: 7, why: 'closed' }]);
  assert.ok(!fs.existsSync(dir));
  // An answer older than the job, or about another head, says nothing about it.
  const at = new Date().toISOString();
  const pr = { state: 'OPEN', conflicts: [], conflictsAt: new Date(Date.now() - 5000).toISOString() };
  assert.strictEqual(finishedJob({ state: 'FAILED', at }, pr), null);
  assert.strictEqual(finishedJob({ state: 'PUSHED', at }, { ...pr, conflictsAt: new Date(Date.now() + 5000).toISOString() }), 'merges');
  assert.strictEqual(finishedJob({ state: 'PUSHED', at }, { ...pr, conflictsAt: new Date(Date.now() + 5000).toISOString(), headSha: 'bbbb', conflictsShas: { source: 'aaaa' } }), null);
  assert.strictEqual(finishedJob({ state: 'FAILED', at }, { ...pr, conflicts: null, conflictsAt: new Date(Date.now() + 5000).toISOString() }), null, 'unknown is not clean');
});

test('the pull request\'s copy: only push() pushes, never forced — through analyze, resolve, redo, a refused push and a second try', async (t) => {
  const w = world(t, { resolveWith: (n) => `merged ${n}\n` });
  const calls = [];
  const real = w.resolver.git.run.bind(w.resolver.git);
  let phase = 'analyze';
  w.resolver.git.run = (cwd, args, ...rest) => {
    calls.push({ phase, args });
    return real(cwd, args, ...rest);
  };
  await w.resolver.analyze('r1', 7);
  phase = 'resolve';
  await w.resolver.resolve('r1', 7);
  phase = 'redo';
  await w.resolver.redoFile('r1', 7, { path: 'a.txt', note: 'say it once' });
  // The author pushes meanwhile: refused, not forced over them.
  sh(w.seed, 'checkout', '-q', 'feature');
  fs.writeFileSync(path.join(w.seed, 'b.txt'), 'theirs\n');
  sh(w.seed, 'add', '.');
  sh(w.seed, 'commit', '-qm', 'theirs');
  sh(w.seed, 'push', '-q', 'origin', 'feature');
  const theirs = sh(w.origin, 'rev-parse', 'refs/heads/feature');
  phase = 'push';
  await assert.rejects(w.resolver.push('r1', 7), /moved since it was read/);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), theirs);
  // Again from the start on the branch as it is: this one lands, as a fast-forward.
  phase = 'analyze';
  await w.resolver.analyze('r1', 7);
  phase = 'resolve';
  const resolved = await w.resolver.resolve('r1', 7);
  phase = 'push';
  await w.resolver.push('r1', 7);
  assert.strictEqual(sh(w.origin, 'rev-parse', 'refs/heads/feature'), resolved.sha);
  assert.ok(sh(w.origin, 'merge-base', '--is-ancestor', theirs, resolved.sha) === '', 'the author\'s commit is under the merge');
  const pushes = calls.filter(({ args }) => args.includes('push'));
  assert.strictEqual(pushes.length, 2);
  for (const { phase: when, args } of pushes) {
    assert.strictEqual(when, 'push', `pushed during ${when}`);
    assert.ok(!args.some((one) => /^(-f|--force.*|--mirror|--delete|-d)$/.test(one)), `forced: ${args.join(' ')}`);
    assert.ok(!args.some((one) => /^\+/.test(one)), `a forced refspec: ${args.join(' ')}`);
  }
});
