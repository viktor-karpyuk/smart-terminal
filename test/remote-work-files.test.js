'use strict';

/**
 * Git and the disk for work that goes to another computer, on real
 * repositories in a temporary folder: a remote, a clone on the computer that
 * sends, and a home folder for the one that takes it.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFile, execFileSync } = require('node:child_process');

const { RemoteWorkFiles, remoteKey, withoutCredentials, safeRemote } = require('../electron/remote-work-files');

const REMOTE = 'https://git.test/acme/api.git';
const ID = '11111111-2222-4333-8444-555555555555';

/** A remote that is a folder, reached by an https address: what git is told through its own configuration. */
function world(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-work-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'gitconfig');
  fs.mkdirSync(path.join(root, 'remotes', 'acme'), { recursive: true });
  fs.writeFileSync(config, `[url "${path.join(root, 'remotes')}/"]\n\tinsteadOf = https://git.test/\n[user]\n\tname = Ana\n\temail = ana@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n`);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const git = (cwd, args, options = {}) => new Promise((resolve) => {
    execFile('git', args, { cwd, env: { ...env, ...(options.env ?? {}) }, encoding: options.buffer ? 'buffer' : 'utf8', maxBuffer: 128 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr: String(stderr ?? '') }));
  });
  sh(root, 'init', '--bare', '-q', path.join(root, 'remotes', 'acme', 'api.git'));
  // The computer that sends: a clone under its home, one commit pushed.
  const homeA = path.join(root, 'homeA');
  const repo = path.join(homeA, 'dev', 'api');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q');
  sh(repo, 'remote', 'add', 'origin', REMOTE);
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'totals.js'), 'module.exports = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', 'first');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
  sh(repo, 'checkout', '-q', '-b', 'feature/pos-9999');
  fs.writeFileSync(path.join(repo, 'src', 'totals.js'), 'module.exports = (a, b) => a + b;\n');
  sh(repo, 'commit', '-q', '-am', 'add, not subtract');
  sh(repo, 'push', '-q', '-u', 'origin', 'feature/pos-9999');
  const homeB = path.join(root, 'homeB');
  fs.mkdirSync(homeB, { recursive: true });
  const trusted = [];
  const files = (home, extra = {}) => new RemoteWorkFiles({
    git, home, workRoot: path.join(home, 'app', 'remote-work'), tmp: root,
    transcriptFile: ({ cwd, claudeSessionId }) => path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${claudeSessionId}.jsonl`),
    trust: (dir) => trusted.push(dir),
    ...extra,
  });
  return { root, repo, homeA, homeB, sh, git, files, trusted };
}

test('a repository is the same repository under any spelling of its remote, and a remote is never an option', () => {
  assert.equal(remoteKey('git@GitHub.com:Acme/API.git'), 'github.com/acme/api');
  assert.equal(remoteKey('https://ana:tok@github.com/acme/api'), 'github.com/acme/api');
  assert.equal(remoteKey('ssh://git@git.example.com:2222/kubrik/pos.git'), 'git.example.com:2222/kubrik/pos');
  assert.equal(remoteKey('/local/path'), null);
  assert.equal(withoutCredentials('https://ana:tok@github.com/acme/api.git'), 'https://github.com/acme/api.git');
  for (const no of ['--upload-pack=x', 'ext::sh -c x', '/local/path', 'file:///etc', '']) assert.equal(safeRemote(no), false, no);
});

test('what a folder is, as the other computer needs it — and commits it could not get are counted, not sent', async (t) => {
  const w = world(t);
  const a = w.files(w.homeA);
  const here = await a.describe(path.join(w.repo, 'src'), { needsPushed: true });
  assert.equal(here.root, w.repo);
  assert.deepEqual([here.repo.remote, here.repo.key, here.repo.name, here.repo.branch, here.repo.path], [REMOTE, 'git.test/acme/api', 'api', 'feature/pos-9999', '~/dev/api']);
  assert.equal(here.repo.head, w.sh(w.repo, 'rev-parse', 'HEAD'));

  fs.writeFileSync(path.join(w.repo, 'notes.md'), 'x\n');
  w.sh(w.repo, 'add', '-A');
  w.sh(w.repo, 'commit', '-q', '-m', 'local only');
  await assert.rejects(a.describe(w.repo, { needsPushed: true }), /1 commit on feature\/pos-9999 is not pushed/);
  // New work does not need it: it starts from whatever commit is there, and the other computer says if it cannot get it.
  assert.equal((await a.describe(w.repo, { needsPushed: false })).repo.branch, 'feature/pos-9999');
  await assert.rejects(a.describe(w.homeA), /not a git repository/);
});

test('the uncommitted changes leave as one patch — staged, unstaged and new files, not what is ignored — and the person\'s index is as it was', async (t) => {
  const w = world(t);
  const a = w.files(w.homeA);
  assert.equal(await a.patch(w.repo), null, 'nothing changed, nothing to send');
  fs.writeFileSync(path.join(w.repo, 'src', 'totals.js'), 'module.exports = (a, b) => a + b; // rounded\n');
  fs.writeFileSync(path.join(w.repo, 'src', 'new.js'), 'new file\n');
  fs.writeFileSync(path.join(w.repo, 'staged.txt'), 'staged\n');
  w.sh(w.repo, 'add', 'staged.txt');
  fs.mkdirSync(path.join(w.repo, 'dist'));
  fs.writeFileSync(path.join(w.repo, 'dist', 'bundle.js'), 'built\n');
  fs.writeFileSync(path.join(w.repo, 'logo.bin'), Buffer.from([0, 1, 2, 255, 254, 0, 9]));
  const before = w.sh(w.repo, 'status', '--porcelain');
  const patch = await a.patch(w.repo);
  const text = patch.toString('latin1');
  for (const name of ['src/totals.js', 'src/new.js', 'staged.txt', 'logo.bin']) assert.ok(text.includes(name), name);
  assert.equal(text.includes('dist/bundle.js'), false);
  assert.equal(w.sh(w.repo, 'status', '--porcelain'), before, 'what was staged is staged, what was not is not');
});

test('a session handed over: cloned where it was, on its branch in a worktree of its own, with the changes and the conversation in place', async (t) => {
  const w = world(t);
  const a = w.files(w.homeA, { transcriptOf: async () => ({ file: path.join(w.root, 'transcript.jsonl'), claudeSessionId: ID, cwd: path.join(w.repo, 'src') }) });
  fs.writeFileSync(path.join(w.repo, 'src', 'new.js'), 'new file\n');
  fs.writeFileSync(path.join(w.repo, 'logo.bin'), Buffer.from([0, 1, 2, 255, 254, 0, 9]));
  const lines = [
    { type: 'user', cwd: path.join(w.repo, 'src'), message: { content: 'fix totals' } },
    { type: 'assistant', cwd: path.join(w.repo, 'src'), message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: path.join(w.repo, 'src', 'totals.js') } }] } },
    { type: 'user', cwd: path.join(w.repo, 'src'), message: { content: 'the "quoted" path C:\\x and ñ stay as they are' } },
  ];
  fs.writeFileSync(path.join(w.root, 'transcript.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  const here = await a.describe(w.repo, { needsPushed: true });
  const patch = await a.patch(w.repo);
  const conversation = await a.conversation({ sessionId: 's' });
  assert.equal(zlib.gunzipSync(conversation.data).toString().split('\n').length, 4);

  // The other computer: no clone of it at all.
  const b = w.files(w.homeB);
  const made = await b.prepare({ id: 'abcd1234-0000', kind: 'handover', repo: here.repo });
  assert.equal(fs.existsSync(path.join(w.homeB, 'dev', 'api', '.git')), true, 'cloned where it was on the other computer');
  assert.equal(made.folder, path.join(w.homeB, 'app', 'remote-work', 'api-abcd1234'));
  assert.equal(made.branch, 'feature/pos-9999');
  assert.equal(w.sh(made.folder, 'rev-parse', 'HEAD'), here.repo.head);
  assert.deepEqual(w.trusted, [made.folder], 'Claude can start there without being asked whether it is trusted');
  assert.equal(w.sh(path.join(w.homeB, 'dev', 'api'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'the clone itself stays on its own branch');

  await b.applyPatch(made.folder, patch);
  assert.equal(fs.readFileSync(path.join(made.folder, 'src', 'new.js'), 'utf8'), 'new file\n');
  assert.deepEqual([...fs.readFileSync(path.join(made.folder, 'logo.bin'))], [0, 1, 2, 255, 254, 0, 9], 'a binary file arrives byte for byte');
  assert.match(w.sh(made.folder, 'status', '--porcelain'), /\?\? logo\.bin/, 'as changes that are not committed');

  const placed = await b.placeConversation({ folder: made.folder, conversation: { claudeSessionId: ID, cwd: conversation.cwd, root: here.root }, data: conversation.data });
  assert.deepEqual(placed, { id: ID, cwd: path.join(made.folder, 'src') });
  const file = path.join(w.homeB, '.claude', 'projects', placed.cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${ID}.jsonl`);
  const arrived = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(arrived[0].cwd, path.join(made.folder, 'src'));
  assert.equal(arrived[1].message.content[0].input.file_path, path.join(made.folder, 'src', 'totals.js'), 'the paths in it are paths that exist here');
  assert.equal(arrived[2].message.content, lines[2].message.content, 'and what is not a path is untouched');
  assert.equal(fs.readFileSync(file, 'utf8').includes(w.homeA), false);
  // Pushing from there goes to the branch it came from.
  fs.writeFileSync(path.join(made.folder, 'src', 'new.js'), 'changed there\n');
  w.sh(made.folder, 'add', '-A');
  w.sh(made.folder, 'commit', '-q', '-m', 'from the other computer');
  w.sh(made.folder, 'push', '-q');
  w.sh(w.repo, 'fetch', '-q');
  assert.equal(w.sh(w.repo, 'rev-parse', 'origin/feature/pos-9999'), w.sh(made.folder, 'rev-parse', 'HEAD'));

  // The same conversation twice is not written over, and the same work twice is not made twice.
  await assert.rejects(b.placeConversation({ folder: made.folder, conversation: { claudeSessionId: ID, cwd: conversation.cwd, root: here.root }, data: conversation.data }), /already on this computer/);
  await assert.rejects(b.prepare({ id: 'abcd1234-0000', kind: 'handover', repo: here.repo }), /already on this computer/);
  await assert.rejects(b.placeConversation({ folder: made.folder, conversation: { claudeSessionId: '../../etc/x', root: here.root }, data: conversation.data }), /no id/);
});

test('where the person has that branch checked out, their clone keeps it and the work gets one of its own that pushes to the same', async (t) => {
  const w = world(t);
  const a = w.files(w.homeA);
  const here = await a.describe(w.repo, { needsPushed: true });
  // The other computer already has a clone, found by its remote, on that very branch.
  const theirs = path.join(w.homeB, 'code', 'api');
  fs.mkdirSync(path.dirname(theirs), { recursive: true });
  w.sh(w.homeB, 'clone', '-q', REMOTE, theirs);
  w.sh(theirs, 'checkout', '-q', 'feature/pos-9999');
  fs.writeFileSync(path.join(theirs, 'mine.txt'), 'their own work in progress\n');
  const b = w.files(w.homeB, { findRepo: async (key) => (key === 'git.test/acme/api' ? theirs : null) });
  const made = await b.prepare({ id: 'feedbeef', kind: 'handover', repo: here.repo });
  assert.equal(made.branch, 'feature/pos-9999-feedbeef');
  assert.equal(made.pushesTo, 'feature/pos-9999');
  assert.equal(fs.existsSync(path.join(w.homeB, 'dev', 'api')), false, 'not cloned again');
  assert.equal(w.sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/pos-9999');
  assert.equal(fs.readFileSync(path.join(theirs, 'mine.txt'), 'utf8'), 'their own work in progress\n');
  fs.writeFileSync(path.join(made.folder, 'x.txt'), 'x\n');
  w.sh(made.folder, 'add', '-A');
  w.sh(made.folder, 'commit', '-q', '-m', 'x');
  w.sh(made.folder, 'push', '-q');
  assert.equal(w.sh(theirs, 'ls-remote', 'origin', 'refs/heads/feature/pos-9999').split(/\s/)[0], w.sh(made.folder, 'rev-parse', 'HEAD'));
});

test('new work gets a branch of its own, and a commit the remote does not have is said plainly', async (t) => {
  const w = world(t);
  const a = w.files(w.homeA);
  const here = await a.describe(w.repo, { needsPushed: false });
  const b = w.files(w.homeB);
  const made = await b.prepare({ id: 'c0ffee00', kind: 'new', repo: here.repo });
  assert.equal(made.branch, 'work/c0ffee00');
  assert.equal(made.pushesTo, null);
  await assert.rejects(b.prepare({ id: 'deadbeef', kind: 'new', repo: { ...here.repo, head: '0123456789abcdef0123456789abcdef01234567' } }), /not on the remote/);
  await assert.rejects(b.prepare({ id: 'x', kind: 'new', repo: { ...here.repo, remote: '--upload-pack=x' } }), /which repository/);
  await assert.rejects(b.prepare({ id: 'x', kind: 'new', repo: { ...here.repo, head: '$(rm -rf)' } }), /which commit/);
});

test('a session with no conversation on disk has none to hand over, and saying so is all that happens', async (t) => {
  const w = world(t);
  const gone = w.files(w.homeA, { transcriptOf: async () => ({ file: path.join(w.root, 'not-there.jsonl'), claudeSessionId: ID, cwd: w.repo }) });
  assert.equal(await gone.conversation({ sessionId: 's' }), null);
  assert.equal(await w.files(w.homeA).conversation({ sessionId: 's' }), null);
});
