'use strict';

/**
 * The setup file: one computer's accounts, repositories, servers and
 * connections, sealed with a passphrase, arriving on another.
 *
 * Two things can go badly wrong with it, and both are tested as such. A file
 * that leaks: it holds tokens, so nothing of it may be readable without the
 * passphrase, and a file that was edited must not open. And a file that
 * *writes*: it is opened on a computer that trusts it, so it may put a file
 * only where a setup file is meant to, clone only from what git can be safely
 * handed, and never write over what is already there.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bundle = require('../electron/setup-bundle');
const transfer = require('../electron/setup-transfer');

const PASS = 'correct horse battery';

function tempHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-setup-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A computer, as far as moving a setup is concerned: stores in memory, a real folder for a home, a git that is told what to say. */
function computer(home, { platform = 'darwin' } = {}) {
  const state = { profiles: [], repos: [], prefs: {}, guidelines: [], servers: [], connections: [], groups: [], forwards: [], pfProfiles: [], cloned: [] };
  let next = 0;
  const id = (prefix) => `${prefix}-${(next += 1)}`;
  const deps = {
    home,
    platform,
    fs,
    state,
    remotes: new Map(),
    folders: () => [...deps.remotes.keys()],
    git: async (cwd, args) => {
      if (args[0] === 'rev-parse') {
        if (!deps.remotes.has(cwd)) return { ok: false, stdout: '', stderr: 'not a git repository' };
        return { ok: true, stdout: `${cwd}\n${path.join(cwd, '.git')}\n.git\n`, stderr: '' };
      }
      if (args[0] === 'config') return { ok: true, stdout: `${deps.remotes.get(cwd)}\n`, stderr: '' };
      if (args[0] === 'clone') {
        const [, dashes, remote, target] = args;
        assert.equal(dashes, '--', 'the remote is never where an option could be read');
        if (remote.includes('broken')) return { ok: false, stdout: '', stderr: 'Cloning…\nfatal: repository not found' };
        fs.mkdirSync(path.join(target, '.git'), { recursive: true });
        state.cloned.push({ remote, target });
        return { ok: true, stdout: '', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: 'unexpected' };
    },
    profiles: {
      list: () => state.profiles,
      save: (profile) => {
        state.profiles.push({ ...profile, id: profile.id || id('p') });
      },
    },
    review: {
      count: () => state.repos.length,
      repos: () => state.repos.map((repo) => ({ ...repo, hasToken: Boolean(repo.token), tokenUnreadable: false })),
      save: (input) => {
        if (!fs.existsSync(path.join(input.localPath, '.git'))) throw new Error('not a git working copy');
        state.repos.push({ ...input, id: id('r') });
      },
      prefs: () => ({ ...state.prefs }),
      pref: (key) => state.prefs[key] ?? null,
      setPref: (key, value) => {
        state.prefs[key] = String(value);
      },
      guidelines: (repoId) => state.guidelines.filter((doc) => (doc.repoId ?? null) === (repoId ?? null)),
      saveGuideline: (doc) => {
        state.guidelines.push({ ...doc, id: id('g') });
      },
    },
    jenkins: {
      count: () => state.servers.length,
      servers: () => state.servers.map(({ token: _token, ...rest }) => rest),
      secrets: () => state.servers,
      importServers: async (servers) => {
        const imported = [];
        for (const one of servers) {
          state.servers.push({ ...one, id: id('jk') });
          imported.push({ name: one.name, url: one.url });
        }
        return { imported, skipped: [] };
      },
    },
    rdb: {
      connections: () => state.connections.map(({ password, ...rest }) => ({ ...rest, hasPassword: Boolean(password) })),
      secret: (which) => state.connections.find((one) => one.id === which),
      save: (input) => {
        state.connections.push({ ...input, id: id('db') });
      },
    },
    pf: {
      groups: () => state.groups,
      forwards: () => state.forwards,
      profiles: () => state.pfProfiles,
      saveGroup: ({ name }) => {
        let group = state.groups.find((one) => one.name === name);
        if (!group) state.groups.push((group = { id: id('grp'), name }));
        return group;
      },
      saveForward: (input) => {
        const saved = { ...input, id: id('fw') };
        state.forwards.push(saved);
        return saved;
      },
      saveProfile: ({ name, forwards }) => {
        state.pfProfiles.push({ id: id('pp'), name, forwards });
      },
    },
  };
  return deps;
}

/** A Mac with one of everything on it. */
function furnished(t) {
  const home = tempHome(t);
  const mac = computer(home);
  const repo = path.join(home, 'dev', 'kubrik', 'app');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  mac.remotes.set(repo, 'git@forge.example.com:kubrik/app.git');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'PRIVATE KEY\n', { mode: 0o600 });
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAA\n', { mode: 0o644 });
  fs.writeFileSync(path.join(home, '.ssh', 'known_hosts'), 'forge.example.com ssh-ed25519 BBBB\n');
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = Ana\n');
  mac.state.profiles.push({
    id: 'acct-1',
    name: 'Work',
    color: '#7aa2f7',
    configDir: path.join(home, 'Library', 'Application Support', 'AICodeReviewer', 'accounts', 'work'),
    cwd: path.join(home, 'dev'),
    shell: '/no/such/shell',
    claudeCommand: 'claude',
    claudeArgs: [],
    env: {},
    fallbackProfileId: null,
  });
  mac.state.repos.push({ id: 'r-mac', name: 'app', provider: 'GITHUB', owner: 'kubrik', slug: 'app', localPath: repo, token: 'forge-token-123', autoReview: true, fixMode: 'AUTO' });
  mac.state.prefs = { 'review.language': 'es', 'auto.enabled': 'true', 'announce.enabled': 'true', 'viewed:r-mac#7': '{"head":"abc"}', 'autopilot.plan': '{"status":"running","items":[{"repoId":"r-mac"}]}' };
  mac.state.guidelines.push({ id: 'g-all', repoId: null, name: 'House rules', content: 'No magic numbers.', enabled: true, source: 'TYPED', linkedPath: null, linkedHash: null });
  mac.state.guidelines.push({ id: 'g-app', repoId: 'r-mac', name: 'App rules', content: 'Signals, not subjects.', enabled: true, source: 'TYPED', linkedPath: null, linkedHash: null });
  mac.state.servers.push({ id: 'jk-mac', name: 'CI', url: 'https://ci.example.com', user: 'ana', token: 'jenkins-token-456' });
  mac.state.connections.push({ id: 'db-mac', name: 'prod', engine: 'postgres', host: 'db.example.com', port: 5432, user: 'app', password: 'db-password-789', database: 'main', file: '', ssl: 'on', readOnly: true, production: true });
  mac.state.groups.push({ id: 'grp-mac', name: 'Dev' });
  mac.state.forwards.push({ id: 'fw-mac', name: 'api', context: 'dev', namespace: 'default', kind: 'service', target: 'api', ports: [{ local: 8080, remote: 80 }], address: '127.0.0.1', autoStart: true, autoRestart: true, ttlMinutes: 0, groupId: 'grp-mac' });
  mac.state.pfProfiles.push({ id: 'pp-mac', name: 'Morning', forwards: ['fw-mac'] });
  return mac;
}

async function exported(mac, files = ['~/.ssh/id_ed25519', '~/.ssh/id_ed25519.pub', '~/.gitconfig']) {
  const gathered = await transfer.collect({ sections: transfer.SECTIONS, files, settings: { fontSize: 14 } }, mac);
  const text = await bundle.seal(gathered.payload, PASS, { app: '0.9.0', platform: 'darwin' });
  return { gathered, text };
}

test('what is sealed opens with its passphrase and with nothing else', async () => {
  const text = await bundle.seal({ jenkins: [{ token: 'jenkins-token-456' }] }, PASS, { app: '0.9.0', platform: 'darwin' });
  assert.equal(text.includes('jenkins-token-456'), false, 'no secret is readable in the file');
  assert.equal(text.includes('jenkins'), false, 'nor what kind of thing it holds');
  const opened = await bundle.open(text, PASS);
  assert.deepEqual(opened.payload, { jenkins: [{ token: 'jenkins-token-456' }] });
  assert.equal(opened.header.platform, 'darwin');
  await assert.rejects(bundle.open(text, 'correct horse batterx'), /does not open/);
  await assert.rejects(bundle.open(text, ''), /Type the passphrase/);
});

test('a short passphrase seals nothing', async () => {
  await assert.rejects(bundle.seal({}, 'short'), /at least 8/);
});

test('a file that was edited does not open: neither its contents nor what it says about itself', async () => {
  const text = await bundle.seal({ a: 1 }, PASS);
  const file = JSON.parse(text);
  const flipped = Buffer.from(file.data, 'base64');
  flipped[0] ^= 1;
  await assert.rejects(bundle.open(JSON.stringify({ ...file, data: flipped.toString('base64') }), PASS), /does not open/);
  await assert.rejects(bundle.open(JSON.stringify({ ...file, createdAt: '2001-01-01T00:00:00.000Z' }), PASS), /does not open/);
  await assert.rejects(bundle.open(JSON.stringify({ ...file, platform: 'linux' }), PASS), /does not open/);
});

test('a file may not make this computer work for it, and what is not a setup file says so', () => {
  const file = JSON.parse(`{"format":"smart-terminal-setup","version":1,"kdf":{"name":"scrypt","N":32768,"r":8,"p":1,"salt":"AAAA"},"cipher":{"name":"aes-256-gcm","iv":"AAAA","tag":"AAAA"},"data":"AAAA"}`);
  assert.doesNotThrow(() => bundle.readHeader(JSON.stringify(file)));
  for (const kdf of [{ N: 2 ** 30 }, { N: 1000 }, { N: 3 * 2 ** 14 }, { r: 512 }, { p: 64 }, { name: 'pbkdf2' }]) {
    assert.throws(() => bundle.readHeader(JSON.stringify({ ...file, kdf: { ...file.kdf, ...kdf } })), /damaged/, JSON.stringify(kdf));
  }
  assert.throws(() => bundle.readHeader('{"servers":[]}'), /not a setup file/);
  assert.throws(() => bundle.readHeader('hello'), /not a setup file/);
  assert.throws(() => bundle.readHeader(JSON.stringify({ ...file, version: 2 })), /newer/);
});

test('a path under home means the same place on another computer, and never walks out of it', () => {
  assert.equal(bundle.toPortable('/Users/ana/dev/app', '/Users/ana'), '~/dev/app');
  assert.equal(bundle.toPortable('/Users/ana', '/Users/ana'), '~');
  assert.equal(bundle.toPortable('/Users/anabel/dev', '/Users/ana'), '/Users/anabel/dev', 'a name that only starts the same is not under it');
  assert.equal(bundle.toPortable('/Volumes/work/app', '/Users/ana'), '/Volumes/work/app');
  assert.equal(bundle.fromPortable('~/dev/app', '/home/ana', 'linux'), path.join('/home/ana', 'dev', 'app'));
  assert.equal(bundle.isHomePath('~/dev/../../etc/passwd'), false);
  assert.equal(bundle.isHomePath('~/dev//app'), false);
  assert.equal(bundle.isHomePath('/etc/passwd'), false);
  assert.equal(bundle.fromPortable('~/../etc', '/home/ana', 'linux'), '~/../etc', 'what is not a home path is not made into one');
  // The macOS place for an account's folder has no meaning elsewhere.
  const mac = '~/Library/Application Support/AICodeReviewer/accounts/work';
  assert.equal(bundle.fromPortable(mac, '/home/ana', 'linux'), path.join('/home/ana', '.config', 'claude-accounts', 'work'));
  assert.equal(bundle.fromPortable(mac, '/Users/ana', 'darwin'), path.join('/Users/ana', 'Library', 'Application Support', 'AICodeReviewer', 'accounts', 'work'));
});

test('a setup file writes only where a setup file is meant to, and clones only what git can be safely handed', () => {
  for (const ok of ['~/.gitconfig', '~/.kube/config', '~/.ssh/id_ed25519', '~/.ssh/config']) assert.equal(transfer.isAllowedFile(ok), true, ok);
  for (const no of ['~/.bashrc', '~/.ssh/authorized_keys', '~/.ssh/known_hosts', '~/.ssh/../.bashrc', '~/.ssh/sub/key', '/etc/passwd', '~/.config/autostart/x.desktop', '~']) {
    assert.equal(transfer.isAllowedFile(no), false, no);
  }
  for (const ok of ['https://github.com/a/b.git', 'ssh://git@host:2222/a/b.git', 'git@github.com:a/b.git']) assert.equal(transfer.isSafeRemote(ok), true, ok);
  for (const no of ['--upload-pack=touch /tmp/x', '-oProxyCommand=x', 'ext::sh -c x', 'file:///etc', '/local/path', 'git@host:a b', '']) {
    assert.equal(transfer.isSafeRemote(no), false, no);
  }
});

test('what leaves a computer: everything asked for, in paths that travel, and only the files that were ticked', async (t) => {
  const mac = furnished(t);
  const { gathered } = await exported(mac);
  const { payload, counts } = gathered;
  assert.deepEqual(counts, { accounts: 1, repos: 1, review: 1, jenkins: 1, databases: 1, forwards: 1, files: 3, settings: 1 });
  assert.equal(payload.accounts[0].configDir, '~/Library/Application Support/AICodeReviewer/accounts/work');
  assert.deepEqual(payload.repos, [{ name: 'app', path: '~/dev/kubrik/app', remote: 'git@forge.example.com:kubrik/app.git' }]);
  assert.equal(payload.review[0].localPath, '~/dev/kubrik/app');
  assert.equal(payload.review[0].token, 'forge-token-123');
  assert.equal(payload.review[0].id, undefined);
  assert.deepEqual(Object.keys(payload.reviewPrefs).sort(), ['announce.enabled', 'auto.enabled', 'review.language'], 'what it remembers about one pull request, and the plan under way, stay behind');
  assert.deepEqual(payload.reviewGuidelines.map((doc) => [doc.name, doc.repo?.slug ?? null]), [['House rules', null], ['App rules', 'app']]);
  assert.equal(payload.jenkins[0].token, 'jenkins-token-456');
  assert.equal(payload.databases[0].password, 'db-password-789');
  assert.deepEqual(payload.files.map((one) => one.path), ['~/.ssh/id_ed25519', '~/.ssh/id_ed25519.pub', '~/.gitconfig']);
  // known_hosts is this machine's memory of others; it is not even offered.
  assert.equal(transfer.candidateFiles(mac).some((one) => one.path.includes('known_hosts')), false);
  // A file that was not offered cannot be asked for by name.
  const sneaky = await transfer.collect({ sections: ['files'], files: ['~/.ssh/known_hosts', '~/.bashrc', '/etc/passwd'] }, mac);
  assert.deepEqual(sneaky.payload.files, []);
});

test('only what was asked for leaves', async (t) => {
  const mac = furnished(t);
  const { payload } = await transfer.collect({ sections: ['jenkins'] }, mac);
  assert.deepEqual(Object.keys(payload), ['jenkins']);
});

test('arriving on another computer: the keys land first, the repositories are cloned where they were, and everything points at them', async (t) => {
  const mac = furnished(t);
  const { text } = await exported(mac);
  const home = tempHome(t);
  const linux = computer(home, { platform: 'linux' });
  const { payload } = await bundle.open(text, PASS);

  const shown = transfer.preview(payload, linux);
  assert.equal(JSON.stringify(shown).includes('token'), false, 'what is shown before the go-ahead holds no secret');
  assert.equal(JSON.stringify(shown).includes('db-password-789'), false);
  assert.equal(shown.repos[0].exists, false);

  const steps = [];
  const { result, settings } = await transfer.apply(payload, { sections: transfer.SECTIONS }, linux, (step) => steps.push(step));

  // Files, with a private key that stayed private.
  assert.equal(fs.readFileSync(path.join(home, '.ssh', 'id_ed25519'), 'utf8'), 'PRIVATE KEY\n');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(home, '.ssh', 'id_ed25519')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(home, '.ssh')).mode & 0o777, 0o700);
  }
  // The account, in the place this system keeps them, with a shell that exists.
  const account = linux.state.profiles[0];
  assert.equal(account.id, 'acct-1');
  assert.equal(account.configDir, path.join(home, '.config', 'claude-accounts', 'work'));
  assert.equal(fs.statSync(account.configDir).isDirectory(), true);
  assert.equal(account.shell, null);
  assert.equal(account.cwd, path.join(home, 'dev'));
  // The clone, and the Code Reviewer's repository pointing at it with its token.
  assert.deepEqual(linux.state.cloned, [{ remote: 'git@forge.example.com:kubrik/app.git', target: path.join(home, 'dev', 'kubrik', 'app') }]);
  assert.equal(linux.state.repos[0].localPath, path.join(home, 'dev', 'kubrik', 'app'));
  assert.equal(linux.state.repos[0].token, 'forge-token-123');
  // Its settings — and it does not start reviewing and announcing by itself on a second computer.
  assert.equal(linux.state.prefs['review.language'], 'es');
  assert.equal(linux.state.prefs['auto.enabled'], 'false');
  assert.equal(linux.state.prefs['announce.enabled'], 'false');
  assert.equal(Object.keys(linux.state.prefs).some((key) => key.includes(':')), false);
  // Guidelines, each under the repository it belongs to here.
  assert.deepEqual(linux.state.guidelines.map((doc) => [doc.name, doc.repoId]), [['House rules', null], ['App rules', linux.state.repos[0].id]]);
  assert.equal(linux.state.servers[0].token, 'jenkins-token-456');
  assert.equal(linux.state.connections[0].password, 'db-password-789');
  // The forward, in its group, in its profile — and not starting by itself.
  const forward = linux.state.forwards[0];
  assert.equal(forward.groupId, linux.state.groups[0].id);
  assert.equal(forward.autoStart, false);
  assert.deepEqual(linux.state.pfProfiles[0].forwards, [forward.id]);
  assert.deepEqual(settings, { fontSize: 14 });
  for (const section of ['files', 'accounts', 'repos', 'review', 'jenkins', 'databases', 'forwards']) {
    assert.deepEqual(result[section].failed, [], section);
    assert.ok(result[section].added.length > 0, section);
  }
  assert.ok(steps.some((step) => step.section === 'repos' && step.done === 1 && step.total === 1));
});

test('importing twice makes nothing twice, and writes over nothing', async (t) => {
  const mac = furnished(t);
  const { text } = await exported(mac);
  const home = tempHome(t);
  const linux = computer(home, { platform: 'linux' });
  const { payload } = await bundle.open(text, PASS);
  await transfer.apply(payload, {}, linux);
  // Something the person changed here after the first import.
  fs.writeFileSync(path.join(home, '.gitconfig'), 'mine now\n');
  linux.state.prefs['review.language'] = 'en';
  const before = JSON.stringify(linux.state);

  const shown = transfer.preview(payload, linux);
  for (const section of ['accounts', 'files', 'repos', 'jenkins', 'databases', 'forwards']) {
    assert.equal(shown[section].every((one) => one.exists), true, section);
  }
  const { result } = await transfer.apply(payload, {}, linux);
  assert.equal(JSON.stringify(linux.state), before);
  assert.equal(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8'), 'mine now\n');
  for (const section of ['files', 'accounts', 'repos', 'review', 'jenkins', 'databases', 'forwards']) {
    assert.deepEqual(result[section].added, [], section);
    assert.deepEqual(result[section].failed, [], section);
  }
});

test('only the ticked parts arrive', async (t) => {
  const mac = furnished(t);
  const { text } = await exported(mac);
  const linux = computer(tempHome(t), { platform: 'linux' });
  const { payload } = await bundle.open(text, PASS);
  const { result, settings } = await transfer.apply(payload, { sections: ['jenkins'] }, linux);
  assert.deepEqual(Object.keys(result), ['jenkins']);
  assert.equal(settings, null);
  assert.equal(linux.state.servers.length, 1);
  assert.equal(linux.state.profiles.length, 0);
  assert.equal(linux.state.cloned.length, 0);
  assert.equal(fs.existsSync(path.join(linux.home, '.ssh')), false);
});

test('a file made by hand cannot write outside its places, be cloned from an option, or follow a link out', async (t) => {
  const home = tempHome(t);
  const linux = computer(home, { platform: 'linux' });
  const outside = path.join(tempHome(t), 'victim');
  fs.writeFileSync(outside, 'untouched\n');
  fs.mkdirSync(path.join(home, '.ssh'));
  if (process.platform !== 'win32') fs.symlinkSync(outside, path.join(home, '.ssh', 'config'));
  const data = Buffer.from('evil\n').toString('base64');
  const payload = {
    files: [
      { path: '~/.bashrc', mode: 0o755, data },
      { path: '~/.ssh/../.profile', mode: 0o644, data },
      { path: '/etc/cron.d/x', mode: 0o644, data },
      { path: '~/.ssh/authorized_keys', mode: 0o600, data },
      { path: '~/.ssh/config', mode: 0o644, data },
      { path: '~/.ssh/id_new', mode: 0o777, data },
    ],
    repos: [
      { path: '~/dev/a', remote: '--upload-pack=touch /tmp/pwned' },
      { path: '~/../../tmp/b', remote: 'https://example.com/b.git' },
      { path: '/tmp/c', remote: 'https://example.com/c.git' },
      { path: '~/dev/broken', remote: 'https://user:hunter2@example.com/broken.git' },
    ],
  };
  const { result } = await transfer.apply(payload, {}, linux);
  assert.deepEqual(result.files.added, ['~/.ssh/id_new']);
  assert.equal(fs.existsSync(path.join(home, '.bashrc')), false);
  assert.equal(fs.existsSync(path.join(home, '.profile')), false);
  assert.equal(fs.existsSync(path.join(home, '.ssh', 'authorized_keys')), false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched\n', 'a link that was already there is not written through');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, '.ssh', 'id_new')).mode & 0o777, 0o644, 'nothing arrives executable or writable by others');
  assert.deepEqual(linux.state.cloned, []);
  assert.equal(result.repos.failed.length, 4);
  // git's words are passed on, the password in the remote is not.
  assert.equal(JSON.stringify(result).includes('hunter2'), false);
  assert.match(result.repos.failed.find((one) => one.name === '~/dev/broken').reason, /repository not found/);
});

test('a Code Reviewer repository whose folder did not arrive says so instead of pointing at nothing', async (t) => {
  const linux = computer(tempHome(t), { platform: 'linux' });
  const payload = {
    review: [{ name: 'app', provider: 'GITHUB', owner: 'kubrik', slug: 'app', localPath: '~/dev/kubrik/app', token: 't' }],
    reviewGuidelines: [{ repo: { provider: 'GITHUB', owner: 'kubrik', slug: 'app' }, name: 'App rules', content: 'x' }],
  };
  const { result } = await transfer.apply(payload, {}, linux);
  assert.equal(linux.state.repos.length, 0);
  assert.match(result.review.failed[0].reason, /folder is not here/);
  assert.match(result.review.failed[1].reason, /not set up here/);
});
