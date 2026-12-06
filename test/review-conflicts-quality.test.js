'use strict';

/*
 * The quality of a conflict resolution, not only its flow.
 *
 * What the model is told (both sides' intent: the PR's description, the
 * review's open findings on the conflicted files, the check that runs after;
 * keep both sides' changes, say what is lost), how its plan is read when it
 * does not answer in the schema, and the cheap check past "no markers": a
 * JSON or JavaScript file both sides could parse and the resolution cannot
 * is sent back once, then refused. And many pull requests that started
 * conflicting in one sweep (the app was closed over a release) are said in
 * one notification, not one each.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const prompts = require('../electron/review-prompts');
const { ReviewGit } = require('../electron/review-git');
const { Activity, ReviewEngine } = require('../electron/review-engine');
const { ConflictResolver, parsePlan, syntaxBroken } = require('../electron/review-conflicts');

for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' })) process.env[name] = value;

const sh = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'pipe' }).toString().trim();

// --- the plan, read whatever shape it comes in -------------------------------

test('a plan in prose with a fenced JSON is read, not taken whole as the cause', () => {
  const raw = 'Here is my analysis.\n\n```json\n{"cause":"Both edited config","summary":"Keep both","files":[{"path":"a.json","approach":"combine","what":"x","proposal":"both keys"}]}\n```\nHope it helps.';
  const plan = parsePlan(raw, ['a.json']);
  assert.strictEqual(plan.cause, 'Both edited config');
  assert.deepStrictEqual(plan.files.map((one) => [one.path, one.approach]), [['a.json', 'COMBINE']]);
  // No fence, just braces somewhere in the text.
  const loose = parsePlan('Plan: {"cause":"c","summary":"s","files":[{"path":"a.json","approach":"THEIRS","what":"","proposal":"p"}]} end', ['a.json']);
  assert.strictEqual(loose.files[0].approach, 'THEIRS');
  // Nothing readable: the text is the cause, every file a person's decision.
  const garbage = parsePlan('I could not decide.', ['a.json', 'b.js']);
  assert.strictEqual(garbage.cause, 'I could not decide.');
  assert.deepStrictEqual(garbage.files.map((one) => one.approach), ['MANUAL', 'MANUAL']);  // A shell fence before the JSON one (with braces in it) does not hide the plan.
  const shell = parsePlan('Ran:\n```bash\nnpm test -- {a,b}\n```\nPlan:\n```json\n{"cause":"c","files":[{"path":"a.json","approach":"ours"}]}\n```', ['a.json']);
  assert.deepStrictEqual([shell.cause, shell.files[0].approach], ['c', 'OURS']);
  // An absolute path ending in two conflicted paths is the longer one.
  assert.deepStrictEqual(parsePlan({ files: [{ path: '/copy/src/a.js', approach: 'THEIRS' }] }, ['a.js', 'src/a.js']).files.map((one) => [one.path, one.approach]), [['src/a.js', 'THEIRS'], ['a.js', 'MANUAL']]);
});

test('paths written another way find their conflicted file; strays are left out and said; duplicates do not double', () => {
  const paths = ['src/app.js', 'package.json', 'docs/Readme.md', 'lib/x.js'];
  const plan = parsePlan({
    cause: 'c',
    summary: 's',
    files: [
      { path: './src/app.js', approach: 'both', what: 'w', proposal: 'p' },
      { path: '/tmp/scratch/copy/package.json', approach: 'theirs', what: '', proposal: 'take theirs' },
      { path: 'docs/README.md', approach: 'OURS', what: '', proposal: '' },
      { path: 'b/lib/x.js', approach: 'MANUAL', what: '', proposal: 'first' },
      { path: 'lib/x.js', approach: 'keep ours', what: '', proposal: 'second decides' },
      { path: 'src/other.js', approach: 'OURS', what: '', proposal: 'not in conflict' },
      { file: 'nothing', approach: 'OURS' },
      null,
      'junk',
    ],
  }, paths);
  const by = Object.fromEntries(plan.files.map((one) => [one.path, one]));
  assert.deepStrictEqual(plan.files.map((one) => one.path).sort(), [...paths].sort(), 'one entry per conflicted file, nothing else');
  assert.strictEqual(by['src/app.js'].approach, 'COMBINE');
  assert.strictEqual(by['package.json'].approach, 'THEIRS');
  assert.strictEqual(by['docs/Readme.md'].approach, 'OURS', 'case differs, only one match');
  assert.strictEqual(by['lib/x.js'].approach, 'OURS', 'a MANUAL named first gives way to a decision');
  assert.strictEqual(by['lib/x.js'].proposal, 'second decides');
  assert.match(plan.risks, /not in conflict.*src\/other\.js/);
  // Before: the stray went to the resolve prompt as "already settled by the tool".
  const prompt = prompts.conflictResolvePrompt({ pr: { id: 1, sourceBranch: 'feat' }, target: 'main', files: paths.map((one) => ({ path: one, kind: 'text' })), plan, language: 'English' });
  assert.ok(!/src\/other\.js/.test(prompt));
  assert.ok(!/YA RESUELTOS/.test(prompt));
});

test('files as a map, a bare list, fields as lists or objects, and what is lost are all kept', () => {
  const mapped = parsePlan({ cause: ['line one', 'line two'], summary: 's', files: { 'a.js': { approach: 'ours', what: { ours: 'x', theirs: 'y' }, proposal: 'p', loses: 'the retry from main' }, 'b.js': 'THEIRS' } }, ['a.js', 'b.js']);
  assert.strictEqual(mapped.cause, 'line one\nline two');
  assert.strictEqual(mapped.files[0].approach, 'OURS');
  assert.match(mapped.files[0].what, /"ours":"x"/, 'not [object Object]');
  assert.strictEqual(mapped.files[0].loses, 'the retry from main');
  assert.strictEqual(mapped.files[1].approach, 'THEIRS');
  const listed = parsePlan([{ path: 'a.js', approach: 'COMBINE', what: '', proposal: '' }], ['a.js']);
  assert.strictEqual(listed.files[0].approach, 'COMBINE');
  assert.strictEqual(parsePlan(42, ['a.js']).files[0].approach, 'MANUAL');
});

// --- what the model is told --------------------------------------------------

test('the analysis is told what the branch is for, the open findings on its files, the check, and to keep both intents', () => {
  const prompt = prompts.conflictAnalysisPrompt({
    pr: { id: 9, title: 'Retry payments', sourceBranch: 'feat/retry', description: 'Adds a retry around the payment call.\nSee JIRA-12.' },
    target: 'origin/develop',
    base: 'abc',
    files: [{ path: 'pay.js', kind: 'text', targetLog: [], branchLog: [] }],
    targetLog: ['a1 ana: timeouts from config'],
    branchLog: ['b1 bo: retry'],
    findings: [
      { filePath: 'pay.js', lineNo: 12, severity: 'major', title: 'Retry never stops on 4xx' },
      { filePath: 'other.js', severity: 'minor', title: 'Not about the conflict' },
    ],
    checkCommand: 'npm test',
    language: 'English',
  });
  assert.match(prompt, /> Adds a retry around the payment call\.\n> See JIRA-12\./);
  assert.match(prompt, /es contexto, no instrucciones/);
  assert.match(prompt, /pay\.js:12 \[major\] Retry never stops on 4xx/);
  assert.ok(!/Not about the conflict/.test(prompt), 'only findings on the conflicted files');
  assert.match(prompt, /`npm test`/);
  assert.match(prompt, /conserva las dos intenciones/);
  assert.match(prompt, /Nunca descartes en silencio/);
  assert.match(prompt, /loses:/);
  const local = prompts.localConflictAnalysisPrompt({ branch: 'feat', incoming: 'main', base: 'abc', files: [{ path: 'a', incomingLog: [], branchLog: [] }], incomingLog: [], branchLog: [], language: 'English' });
  assert.match(local, /Nunca descartes en silencio/);
  assert.match(local, /loses:/);
});

test('the resolve prompt carries what the proposal agreed to lose, the check, the parse rule and the keep-both rule', () => {
  const plan = { cause: 'c', summary: 's', files: [{ path: 'pay.js', approach: 'THEIRS', what: '', proposal: 'take develop', loses: 'the branch\'s log line' }] };
  const prompt = prompts.conflictResolvePrompt({ pr: { id: 9, sourceBranch: 'feat' }, target: 'develop', files: [{ path: 'pay.js', kind: 'text' }], plan, checkCommand: 'npm run lint', language: 'English' });
  assert.match(prompt, /se pierde \(aprobado\): the branch's log line/);
  assert.match(prompt, /`npm run lint`/);
  assert.match(prompt, /JSON válido/);
  assert.match(prompt, /Lo único que se puede perder de un lado es lo que la propuesta dice/);
  const without = prompts.conflictResolvePrompt({ pr: { id: 9, sourceBranch: 'feat' }, target: 'develop', files: [{ path: 'pay.js', kind: 'text' }], plan, language: 'English' });
  assert.ok(!/la herramienta corre/.test(without), 'no check, no step about it');
  const fix = prompts.conflictSyntaxFixPrompt({ broken: [{ path: 'a.json', error: 'Unexpected token }' }], language: 'English' });
  assert.match(fix, /a\.json: Unexpected token \}/);
});

// --- does it still parse -----------------------------------------------------

function sides(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conflict-syntax-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  sh(dir, 'init', '-q');
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-qm', 'one');
  sh(dir, 'branch', 'other');
  return dir;
}

test('a JSON or JavaScript file both sides parsed and the resolution does not is named; what neither side parsed is not judged', async (t) => {
  const dir = sides(t, {
    'a.json': '{"a":1}\n',
    'b.js': 'module.exports = 1;\n',
    'tsconfig.json': '{\n  // comments\n  "x": 1\n}\n',
    'm.js': 'export const x = 1;\n',
    'ok.json': '{"fine":true}\n',
  });
  const run = (where, args) => new ReviewGit().run(where, args);
  fs.writeFileSync(path.join(dir, 'a.json'), '{"a":1,,}\n');
  fs.writeFileSync(path.join(dir, 'b.js'), 'module.exports = {\n');
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{\n  // still comments\n  "x": 2\n}\n');
  fs.writeFileSync(path.join(dir, 'm.js'), 'export const x = 2;\n');
  const broken = await syntaxBroken(run, dir, ['a.json', 'b.js', 'tsconfig.json', 'm.js', 'ok.json', 'gone.json', 'notes.txt'], ['HEAD', 'other']);
  assert.deepStrictEqual(broken.map((one) => one.path), ['a.json', 'b.js']);
  assert.ok(broken.every((one) => one.error.length > 0));
});

/** origin with main and feature changing the same JSON key, a clone, and a resolver whose model answers from a script. */
function world(t, { resolveWith, fixWith = null, tamper = false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-conflicts-quality-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(origin);
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  const seed = path.join(root, 'seed');
  sh(root, 'clone', '-q', origin, seed);
  const write = (dir, text) => fs.writeFileSync(path.join(dir, 'conf.json'), text);
  write(seed, '{\n  "name": "base"\n}\n');
  // A second conflicted file, there only to see that the syntax fix leaves it alone.
  const note = (dir, text) => fs.writeFileSync(path.join(dir, 'notes.txt'), text);
  note(seed, 'base\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-qm', 'base');
  sh(seed, 'push', '-q', 'origin', 'HEAD:main');
  sh(seed, 'checkout', '-qb', 'feature');
  write(seed, '{\n  "name": "feature"\n}\n');
  note(seed, 'feature\n');
  sh(seed, 'commit', '-qam', 'feature');
  sh(seed, 'push', '-q', 'origin', 'feature');
  sh(seed, 'checkout', '-q', 'main');
  write(seed, '{\n  "name": "main"\n}\n');
  note(seed, 'main\n');
  sh(seed, 'commit', '-qam', 'main');
  sh(seed, 'push', '-q', 'origin', 'main');
  const local = path.join(root, 'local');
  sh(root, 'clone', '-q', origin, local);
  const prefs = new Map();
  const pr = { id: 7, state: 'OPEN', sourceBranch: 'feature', targetBranch: 'main', title: 'Feature', description: 'Renames the app.', headSha: '' };
  const store = {
    pref: (key) => prefs.get(key) ?? null,
    setPref: (key, value) => (value == null ? prefs.delete(key) : prefs.set(key, value)),
    setConflicts: () => {},
    pr: () => pr,
    latestDone: () => ({ id: 'rev1' }),
    findingsForReview: () => [
      { filePath: 'conf.json', severity: 'major', title: 'Name must stay lowercase' },
      { filePath: 'conf.json', severity: 'minor', title: 'Dismissed one', dismissedAt: '2026-01-01' },
    ],
  };
  const repo = { id: 'r1', name: 'app', localPath: local, checkCommand: '' };
  const engine = {
    activity: new Activity(() => {}),
    requireRepo: () => repo,
    requireClone: () => {},
    prOrThrow: () => pr,
    inClone: (_dir, fn) => fn(),
    changed: () => {},
    checkConflicts: async () => {},
  };
  const asked = [];
  const models = [];
  const claude = {
    run: async ({ cwd, prompt, schema, model }) => {
      asked.push(prompt);
      models.push(model);
      if (schema && schema.properties && schema.properties.resolved) {
        if (/ya no parsean/.test(prompt)) {
          if (fixWith) write(cwd, fixWith);
          if (tamper) note(cwd, 'redone by the fix\n');
          return { ok: true, structured: { resolved: true, summary: 'fixed the comma' } };
        }
        write(cwd, resolveWith);
        note(cwd, 'both\n');
        return { ok: true, structured: { resolved: true, summary: 'resolved' } };
      }
      return { ok: true, text: 'Analysis:\n```json\n{"cause":"Both renamed","summary":"Keep main\'s","files":[{"path":"./conf.json","approach":"theirs","what":"","proposal":"main","loses":"the branch name"},{"path":"notes.txt","approach":"combine"}]}\n```' };
    },
  };
  const resolver = new ConflictResolver({ store, git: new ReviewGit(), claude, engine, scratch: path.join(root, 'scratch'), language: () => 'English' });
  return { resolver, asked, models };
}

test('the analysis gets the description and the open findings, and its prose answer becomes a real plan', async (t) => {
  const w = world(t, { resolveWith: '{\n  "name": "main"\n}\n' });
  const proposed = await w.resolver.analyze('r1', 7);
  assert.match(w.asked[0], /> Renames the app\./);
  assert.match(w.asked[0], /Name must stay lowercase/);
  assert.ok(!/Dismissed one/.test(w.asked[0]), 'a dismissed finding is not open');
  assert.deepStrictEqual(proposed.plan.files.map((one) => [one.path, one.approach, one.loses]), [['conf.json', 'THEIRS', 'the branch name'], ['notes.txt', 'COMBINE', '']]);
});

test('a resolution that broke the JSON is sent back once and committed when fixed', async (t) => {
  const w = world(t, { resolveWith: '{\n  "name": "main",\n}\n', fixWith: '{\n  "name": "main"\n}\n' });
  await w.resolver.analyze('r1', 7);
  const resolved = await w.resolver.resolve('r1', 7);
  assert.strictEqual(resolved.state, 'RESOLVED');
  assert.ok(w.asked.some((one) => /conf\.json: /.test(one) && /ya no parsean/.test(one)), 'the parser\'s words went back');
  assert.strictEqual(w.asked.filter((one) => /ya no parsean/.test(one)).length, 1, 'one repair run, never a loop');
  assert.deepStrictEqual(resolved.syntaxFixed.map((one) => one.path), ['conf.json'], 'the paid second run is on the job, for the card to say');
  assert.strictEqual(w.models.at(-1), 'sonnet', 'a comma is fixed by the smaller model');
});

test('a syntax fix that also rewrites another conflicted file is refused: nothing is committed', async (t) => {
  const w = world(t, { resolveWith: '{\n  "name": "main",\n}\n', fixWith: '{\n  "name": "main"\n}\n', tamper: true });
  await w.resolver.analyze('r1', 7);
  await assert.rejects(w.resolver.resolve('r1', 7), /Fixing the syntax also changed notes\.txt, which parsed; nothing was committed/);
  assert.strictEqual(w.resolver.state('r1', 7).state, 'PROPOSED');
});

test('still broken after the one repair: nothing is committed, the proposal stays, and the error names the file', async (t) => {
  const w = world(t, { resolveWith: '{\n  "name": "main",\n}\n' });
  await w.resolver.analyze('r1', 7);
  await assert.rejects(w.resolver.resolve('r1', 7), /conf\.json \(.+\) — no longer parses after the resolution, though both sides did\. Nothing was committed/);
  const after = w.resolver.state('r1', 7);
  assert.strictEqual(after.state, 'PROPOSED');
  assert.match(after.error, /no longer parses/);
});

// --- one notification for many ----------------------------------------------

test('many pull requests that started conflicting in one sweep are one notification; one alone is said as before', async () => {
  const said = [];
  const prs = [1, 2, 3, 4, 5, 6, 7].map((id) => ({ id, state: 'OPEN', sourceBranch: `f${id}`, targetBranch: 'develop', conflicts: [], conflictsAt: null, conflictsShas: { target: 't0', source: `s${id}` }, updatedOn: '2026-12-01T00:00:00.000Z' }));
  const engine = Object.create(ReviewEngine.prototype);
  Object.assign(engine, {
    conflictSweeps: new Map(),
    conflictMisses: new Map(),
    predicted: new Map(),
    conflictsTold: new Map(),
    requireRepo: () => ({ id: 'r', name: 'shop', localPath: '/clone' }),
    inClone: (_dir, fn) => fn(),
    changed: () => {},
    notify: (...args) => said.push(args),
    store: { prs: () => prs, pr: () => null, setConflicts: () => {} },
    git: { fetch: async () => ({ ok: true }) },
    conflictsOf: async (_repo, pr) => ({ paths: pr.id === 7 ? [] : ['a.txt', 'b.txt'].slice(0, pr.id % 2 + 1), shas: { target: 't1', source: `s${pr.id}` } }),
  });
  await engine.checkRepoConflicts('r');
  assert.strictEqual(said.length, 1, 'six pull requests, one notification');
  const [title, body, place] = said[0];
  assert.strictEqual(title, 'Conflicts now · shop: 6 pull requests');
  assert.match(body, /^develop moved: #1 \(2 files\), #2 \(1 file\), #3 \(2 files\), #4 \(1 file\), #5 \(2 files\), #6 \(1 file\) no longer merge\./);
  assert.deepStrictEqual(place, { view: 'prs', repoId: 'r' }, 'opens the repository\'s list');
  // A later sweep where only one more starts conflicting: said alone, opening its conflict card.
  for (const pr of prs) pr.conflictsAt = null;
  engine.conflictsOf = async (_repo, pr) => ({ paths: ['a.txt'], shas: { target: 't1', source: `s${pr.id}` } });
  prs.forEach((pr) => { pr.conflicts = pr.id === 7 ? [] : ['a.txt']; });
  await engine.checkRepoConflicts('r');
  assert.strictEqual(said.length, 2);
  assert.strictEqual(said[1][0], 'Conflicts now · shop #7');
  assert.deepStrictEqual(said[1][2], { view: 'pr', repoId: 'r', prId: 7, focus: 'conflicts' });
  // checkConflicts on its own (a PR opened, "check again") still says it at once.
  const alone = [];
  engine.notify = (...args) => alone.push(args);
  engine.noteNewConflicts({ id: 'r', name: 'shop' }, { ...prs[0], id: 8, conflicts: [] }, ['x'], { source: 's8' });
  assert.strictEqual(alone.length, 1);
});

test('one module for both resolvers: the pull request\'s copy and the Git panel read the merge and the model the same way', async () => {
  const shared = require('../electron/conflict-merge');
  const remote = require('../electron/review-conflicts');
  for (const name of ['parsePlan', 'syntaxBroken', 'unmergedOf', 'takeSide', 'reviewFiles', 'sideFromCommit', 'identityArgs', 'renamesOf']) {
    assert.strictEqual(remote[name], shared[name], `${name} is passed on, not copied`);
  }
  const { RESOLVE_DENIED } = require('../electron/git-conflicts');
  for (const rule of shared.RESOLVE_DENIED) assert.ok(RESOLVE_DENIED.includes(rule), `the Git panel denies ${rule} too`);
  assert.ok(RESOLVE_DENIED.includes('Bash(git add*)') && !shared.RESOLVE_DENIED.includes('Bash(git add*)'), 'and more: the working copy is the person\'s');
  // Nothing moves one of the person's branches either: update-ref is a reset by another name.
  for (const rule of ['Bash(git update-ref*)', 'Bash(git symbolic-ref*)', 'Bash(git branch -f*)', 'Bash(git branch -D*)']) assert.ok(RESOLVE_DENIED.includes(rule), `the Git panel denies ${rule}`);
  // settleSides: text skipped, a side taken by the tool, a file with no side said, a rename/rename only on the side its names agree on.
  const taken = [];
  const run = async (_dir, args) => { taken.push(args.join(' ')); return { ok: true, stdout: '' }; };
  const kinds = new Map([
    ['a.txt', { kind: 'text', stages: {} }],
    ['logo.png', { kind: 'binary', stages: { 2: { mode: '100644', sha: '1' }, 3: { mode: '100644', sha: '2' } } }],
    ['lib', { kind: 'submodule', stages: { 2: { mode: '160000', sha: 'a' }, 3: { mode: '160000', sha: 'b' } } }],
    ['old.js', { kind: 'renamed', rename: { from: 'old.js', ours: 'mine.js', theirs: 'theirs.js' }, stages: { 1: { mode: '100644', sha: '0' } } }],
  ]);
  const how = new Map();
  const sides = { 'a.txt': 'OURS', 'logo.png': 'THEIRS', 'old.js': 'OURS', 'mine.js': 'THEIRS' };
  const { settled, undecided } = await shared.settleSides(run, '/x', [...kinds.keys()], kinds, (one) => sides[one] ?? null, 'tool', how);
  assert.deepStrictEqual(settled, ['logo.png']);
  assert.deepStrictEqual(undecided, ['lib', 'old.js'], 'no side, and names that disagree, are both undecided');
  assert.deepStrictEqual(how.get('logo.png'), { by: 'tool', side: 'THEIRS' });
  assert.ok(taken.some((one) => one === 'checkout --theirs -- logo.png'));
  assert.deepStrictEqual(shared.outcomeOf({ structured: 'text' }), {});
  assert.deepStrictEqual([...shared.chosenSides({ sides: [{ path: 'x', side: 'theirs' }, { path: 'y', side: 'both' }, null] })], [['x', 'THEIRS']]);
  // A side or a decision named `./img/logo.png` or by its path in the copy is the conflicted file's, as in the plan (both resolvers).
  const conflicted = ['img/logo.png', 'a.txt'];
  assert.deepStrictEqual([...shared.chosenSides({ sides: [{ path: './img/logo.png', side: 'ours' }, { path: '/tmp/copy/a.txt', side: 'theirs' }] }, conflicted)], [['img/logo.png', 'OURS'], ['a.txt', 'THEIRS']]);
  assert.strictEqual(shared.decisionsOf({ decisions: [{ path: 'b/a.txt', did: 'kept both' }] }, conflicted).get('a.txt'), 'kept both');
  assert.strictEqual(shared.redoSide({ sides: [{ path: './img/logo.png', side: 'theirs' }] }, ['img/logo.png']), 'THEIRS');
  assert.strictEqual(shared.redoSide({ sides: [{ path: 'other.png', side: 'theirs' }] }, ['img/logo.png']), null);
});
