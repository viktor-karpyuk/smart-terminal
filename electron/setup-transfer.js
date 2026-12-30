'use strict';

/**
 * What goes into a setup file, and what coming out of one does.
 *
 * `collect` reads this computer: the accounts, the repositories worked in and
 * where they were cloned from, the Code Reviewer's repositories with their
 * tokens, the Jenkins servers, the database connections, the saved port
 * forwards, the settings, and — only the ones ticked — a few files from the
 * home folder that everything else leans on (SSH keys, git's config, the
 * kubeconfig). `apply` does the reverse on another computer, and it only ever
 * *adds*: something that is already here under the same name is left exactly
 * as it is and said so, so importing twice makes nothing twice and importing
 * over a working setup breaks nothing.
 *
 * Everything it touches is handed to it — the stores, git, the disk, the home
 * folder — so the whole of it runs in a test with none of the app around.
 */

const path = require('node:path');
const { toPortable, fromPortable, isHomePath, SetupError } = require('./setup-bundle');

const SECTIONS = ['accounts', 'files', 'repos', 'review', 'jenkins', 'databases', 'forwards', 'settings'];

/** Folders looked at for repositories. The last few hundred places worked in is everything anybody means by "my repos". */
const MAX_FOLDERS = 400;
const MAX_REPOS = 300;
/** A key, a config. The kubeconfig is the big one, and a megabyte of it is already unusual. */
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES_BYTES = 6 * 1024 * 1024;
const CLONE_TIMEOUT = 20 * 60 * 1000;
const CLONES_AT_ONCE = 3;

/** In `~/.ssh`, what is a record of this machine rather than something of yours. */
const SSH_LEFT_OUT = /^(known_hosts.*|authorized_keys.*|environment|rc|agent.*|.*\.sock)$/;

/** The only places a setup file may write a file to. Read on the way out and — the one that matters — on the way in. */
function isAllowedFile(portable) {
  const text = String(portable ?? '');
  if (!isHomePath(text)) return false;
  if (text === '~/.gitconfig' || text === '~/.kube/config') return true;
  const ssh = /^~\/\.ssh\/([^/]+)$/.exec(text);
  return Boolean(ssh) && !SSH_LEFT_OUT.test(ssh[1]);
}

/** A remote git may be asked to clone: https, ssh, or `user@host:path`. Nothing that could be read as an option or a command. */
function isSafeRemote(url) {
  const text = String(url ?? '');
  if (!text || text.length > 2000 || /[\s\0]/.test(text) || text.startsWith('-')) return false;
  return /^(https?|ssh):\/\/[^/]+\/.+/i.test(text) || /^[\w.-]+@[\w.-]+:[\w./~+-]+$/.test(text);
}

/** A Code Reviewer preference that is a setting, rather than state about one pull request or the plan under way. */
function isSetting(key) {
  return !key.includes(':') && !key.startsWith('autopilot.');
}

function report() {
  return { added: [], skipped: [], failed: [] };
}

/** Run `work` over `items`, a few at a time, in order of arrival. */
async function pool(items, size, work) {
  const out = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const at = next;
      next += 1;
      out[at] = await work(items[at], at);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, lane));
  return out;
}

/* ---------- reading this computer ---------- */

/** The files that may travel and are here, with their sizes — what the export form offers to tick. */
function candidateFiles({ home, fs }) {
  const found = [];
  const add = (file) => {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) return;
      const portable = toPortable(file, home);
      if (isAllowedFile(portable)) found.push({ path: portable, bytes: stat.size });
    } catch {
      /* not there: nothing to offer */
    }
  };
  add(path.join(home, '.gitconfig'));
  add(path.join(home, '.kube', 'config'));
  let names = [];
  try {
    names = fs.readdirSync(path.join(home, '.ssh'));
  } catch {
    names = [];
  }
  for (const name of names.sort()) add(path.join(home, '.ssh', name));
  return found;
}

/** The repository a folder belongs to and where it came from, or null: not a repository, a linked worktree, no remote, not under home. */
async function repoOf(folder, { home, git }) {
  const asked = await git(folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
  if (!asked.ok) return null;
  const [root, gitDir, commonDir] = asked.stdout.split('\n').map((line) => line.trim());
  if (!root || !gitDir || !commonDir) return null;
  // A linked worktree is a second view of a clone that is already listed: cloning it again would make a second repository.
  if (path.resolve(folder, commonDir) !== path.resolve(gitDir)) return null;
  const portable = toPortable(root, home);
  if (!isHomePath(portable) || portable === '~') return null;
  const origin = await git(root, ['config', '--get', 'remote.origin.url']);
  const remote = origin.ok ? origin.stdout.trim() : '';
  if (!isSafeRemote(remote)) return null;
  return { name: path.basename(root), path: portable, remote };
}

async function collectRepos(deps, extraFolders = []) {
  const { fs } = deps;
  const folders = [...new Set([...extraFolders, ...(deps.folders ? deps.folders(MAX_FOLDERS) : [])].filter(Boolean))]
    .filter((folder) => {
      try {
        return fs.statSync(folder).isDirectory();
      } catch {
        return false;
      }
    })
    .slice(0, MAX_FOLDERS);
  const found = await pool(folders, 6, (folder) => repoOf(folder, deps).catch(() => null));
  const byPath = new Map();
  for (const repo of found) if (repo && !byPath.has(repo.path)) byPath.set(repo.path, repo);
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)).slice(0, MAX_REPOS);
}

/** What there is to take, as numbers: enough for the export form, and nothing is decrypted to answer it. */
function inventory(deps) {
  const count = (read) => {
    try {
      return read();
    } catch {
      return 0;
    }
  };
  return {
    accounts: count(() => deps.profiles.list().length),
    review: count(() => (deps.review ? deps.review.count() : 0)),
    jenkins: count(() => (deps.jenkins ? deps.jenkins.count() : 0)),
    databases: count(() => (deps.rdb ? deps.rdb.connections().length : 0)),
    forwards: count(() => (deps.pf ? deps.pf.forwards().length : 0)),
    files: candidateFiles(deps),
  };
}

/**
 * Gather the payload.
 *
 * @param {{ sections: string[], files?: string[], settings?: object|null }} wanted
 * @param {object} deps
 */
async function collect({ sections = SECTIONS, files = [], settings = null } = {}, deps) {
  const { home, fs } = deps;
  const want = new Set(sections);
  const payload = {};
  const left = [];

  if (want.has('accounts')) {
    payload.accounts = deps.profiles.list().map((profile) => ({
      ...profile,
      configDir: profile.configDir ? toPortable(profile.configDir, home) : null,
      cwd: toPortable(profile.cwd, home),
    }));
  }

  let reviewRepos = [];
  // A repository that moved to another forge leaves a copy behind for its history: the one that moved is the one that travels.
  if ((want.has('review') || want.has('repos')) && deps.review) reviewRepos = deps.review.repos().filter((repo) => !repo.movedTo);

  if (want.has('review') && deps.review) {
    payload.review = [];
    for (const repo of reviewRepos) {
      if (repo.tokenUnreadable) left.push({ section: 'review', name: repo.name, reason: 'Its token could not be read here, so it travels without one' });
      const { id: _id, hasToken: _has, tokenUnreadable: _bad, createdAt: _at, movedTo: _moved, ...rest } = repo;
      payload.review.push({ ...rest, localPath: toPortable(repo.localPath, home) });
    }
  }

  if (want.has('review') && deps.review) {
    // The Code Reviewer's own settings, without what it remembers about single pull requests (`viewed:…`, `reminded:…`)
    // and without the plan in progress: that is work under way, written in this computer's own repository ids.
    payload.reviewPrefs = Object.fromEntries(Object.entries(deps.review.prefs()).filter(([key]) => isSetting(key)));
    const named = (repo) => (repo ? { provider: repo.provider, owner: repo.owner, slug: repo.slug } : null);
    payload.reviewGuidelines = [null, ...reviewRepos].flatMap((repo) =>
      deps.review.guidelines(repo ? repo.id : null).map((doc) => ({
        repo: named(repo),
        name: doc.name,
        content: doc.content,
        enabled: doc.enabled,
        source: doc.source,
        linkedPath: doc.linkedPath ? toPortable(doc.linkedPath, home) : null,
        linkedHash: doc.linkedHash ?? null,
      })),
    );
  }

  if (want.has('repos')) {
    payload.repos = await collectRepos(deps, reviewRepos.map((repo) => repo.localPath));
  }

  if (want.has('jenkins') && deps.jenkins) {
    payload.jenkins = [];
    for (const server of deps.jenkins.secrets()) {
      if (server.tokenError || !server.token) {
        left.push({ section: 'jenkins', name: server.name, reason: 'Its token could not be read here' });
        continue;
      }
      payload.jenkins.push({ name: server.name, url: server.url, user: server.user, token: server.token });
    }
  }

  if (want.has('databases') && deps.rdb) {
    payload.databases = [];
    for (const shown of deps.rdb.connections()) {
      let full;
      try {
        full = deps.rdb.secret(shown.id);
      } catch {
        left.push({ section: 'databases', name: shown.name, reason: 'Its password could not be read here, so it travels without one' });
        full = { ...shown, password: '' };
      }
      const { id: _id, hasPassword: _has, ...rest } = full;
      payload.databases.push({ ...rest, file: rest.file ? toPortable(rest.file, home) : '', ...(rest.sshKey ? { sshKey: toPortable(rest.sshKey, home) } : {}) });
    }
  }

  if (want.has('forwards') && deps.pf) {
    payload.forwards = { groups: deps.pf.groups(), forwards: deps.pf.forwards(), profiles: deps.pf.profiles() };
  }

  if (want.has('settings') && settings && typeof settings === 'object') payload.settings = settings;

  if (want.has('files')) {
    payload.files = [];
    let total = 0;
    for (const portable of [...new Set(files.map(String))]) {
      if (!isAllowedFile(portable)) continue;
      const file = fromPortable(portable, home, deps.platform);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('too big');
        total += stat.size;
        if (total > MAX_FILES_BYTES) {
          left.push({ section: 'files', name: portable, reason: 'The files together are too big for a setup file' });
          continue;
        }
        payload.files.push({ path: portable, mode: stat.mode & 0o777, data: fs.readFileSync(file).toString('base64') });
      } catch {
        left.push({ section: 'files', name: portable, reason: 'It could not be read' });
      }
    }
  }

  return { payload, left, counts: countsOf(payload) };
}

function countsOf(payload) {
  return {
    accounts: payload.accounts?.length ?? 0,
    repos: payload.repos?.length ?? 0,
    review: payload.review?.length ?? 0,
    jenkins: payload.jenkins?.length ?? 0,
    databases: payload.databases?.length ?? 0,
    forwards: payload.forwards?.forwards?.length ?? 0,
    files: payload.files?.length ?? 0,
    settings: payload.settings ? 1 : 0,
  };
}

/* ---------- arriving on another computer ---------- */

const list = (value) => (Array.isArray(value) ? value.filter((one) => one && typeof one === 'object') : []);
const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const jenkinsKey = (server) => `${String(server.url ?? '').replace(/\/+$/, '').toLowerCase()} ${server.user ?? ''}`;
const dbKey = (one) => [one.engine, one.name, one.host, one.port ?? '', one.database, one.user].map((part) => String(part ?? '')).join('|').toLowerCase();
const forwardKey = (one) => [one.name, one.context, one.namespace, one.kind, one.target].map((part) => String(part ?? '')).join('|');

/**
 * What a file holds, said without a single secret, and what of it is already
 * here: the list the person ticks before anything is written.
 */
function preview(payload, deps) {
  const { home, platform, fs } = deps;
  const exists = (file) => {
    try {
      fs.statSync(file);
      return true;
    } catch {
      return false;
    }
  };
  const out = {};
  if (payload.accounts) {
    const here = deps.profiles.list();
    out.accounts = list(payload.accounts).map((one) => ({
      name: String(one.name ?? ''),
      detail: one.configDir ? fromPortable(one.configDir, home, platform) : 'Default login',
      exists: here.some((mine) => mine.id === one.id || same(mine.name, one.name)),
    }));
  }
  if (payload.files) {
    out.files = list(payload.files).filter((one) => isAllowedFile(one.path)).map((one) => ({
      name: String(one.path),
      detail: '',
      exists: exists(fromPortable(one.path, home, platform)),
    }));
  }
  if (payload.repos) {
    out.repos = list(payload.repos).filter((one) => isHomePath(one.path) && isSafeRemote(one.remote)).map((one) => ({
      name: String(one.path),
      detail: String(one.remote).replace(/\/\/[^/@]*@/, '//'),
      exists: exists(fromPortable(one.path, home, platform)),
    }));
  }
  if (payload.review) {
    const here = deps.review ? deps.review.repos() : [];
    out.review = list(payload.review).map((one) => ({
      name: String(one.name ?? ''),
      detail: `${one.owner}/${one.slug}`,
      exists: here.some((mine) => mine.provider === one.provider && same(mine.owner, one.owner) && same(mine.slug, one.slug)),
    }));
  }
  if (payload.review) {
    const prefs = payload.reviewPrefs && typeof payload.reviewPrefs === 'object' ? Object.keys(payload.reviewPrefs).length : 0;
    const guides = list(payload.reviewGuidelines).length;
    if (prefs) out.review.push({ name: 'Code Reviewer settings', detail: 'Language, author, intervals, channels — automatic reviews arrive switched off', exists: false });
    if (guides) out.review.push({ name: 'Review guidelines', detail: `${guides} ${guides === 1 ? 'guideline' : 'guidelines'}`, exists: false });
  }
  if (payload.jenkins) {
    const here = new Set((deps.jenkins ? deps.jenkins.servers() : []).map(jenkinsKey));
    out.jenkins = list(payload.jenkins).map((one) => ({ name: String(one.name ?? ''), detail: String(one.url ?? ''), exists: here.has(jenkinsKey(one)) }));
  }
  if (payload.databases) {
    const here = new Set((deps.rdb ? deps.rdb.connections() : []).map(dbKey));
    out.databases = list(payload.databases).map((one) => ({
      name: String(one.name ?? ''),
      detail: one.engine === 'sqlite' ? String(one.file ?? '') : `${one.engine} · ${one.host}${one.database ? `/${one.database}` : ''}`,
      exists: here.has(dbKey(one)),
    }));
  }
  if (payload.forwards) {
    const here = new Set((deps.pf ? deps.pf.forwards() : []).map(forwardKey));
    out.forwards = list(payload.forwards.forwards).map((one) => ({
      name: String(one.name ?? ''),
      detail: [one.context, one.namespace, one.target].filter(Boolean).join(' · '),
      exists: here.has(forwardKey(one)),
    }));
  }
  if (payload.settings && typeof payload.settings === 'object') out.settings = [{ name: 'Settings', detail: 'Look, terminal, files, sessions', exists: false }];
  return out;
}

function applyAccounts(payload, deps, out) {
  const { home, platform, fs } = deps;
  for (const one of list(payload.accounts)) {
    const name = String(one.name ?? '').trim() || 'Untitled';
    const here = deps.profiles.list();
    if (here.some((mine) => mine.id === one.id || same(mine.name, name))) {
      out.skipped.push({ name, reason: 'Already here' });
      continue;
    }
    try {
      const configDir = one.configDir ? fromPortable(one.configDir, home, platform) : null;
      // The folder is where that account's login will live; it has to exist before Claude is pointed at it.
      if (configDir) fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const cwd = fromPortable(one.cwd || '~', home, platform);
      // A shell that is not installed here would leave the account unable to open a tab: it falls back to the system's.
      let shell = null;
      try {
        if (one.shell && fs.statSync(String(one.shell)).isFile()) shell = String(one.shell);
      } catch {
        shell = null;
      }
      deps.profiles.save({ ...one, name, configDir, cwd: isHomePath(toPortable(cwd, home)) ? cwd : home, shell });
      out.added.push(name);
    } catch (error) {
      out.failed.push({ name, reason: String(error?.message ?? error) });
    }
  }
}

function applyFiles(payload, deps, out) {
  const { home, platform, fs } = deps;
  for (const one of list(payload.files)) {
    const name = String(one.path ?? '');
    if (!isAllowedFile(name)) {
      out.failed.push({ name, reason: 'A setup file may not write there' });
      continue;
    }
    const target = fromPortable(name, home, platform);
    try {
      let data;
      try {
        data = Buffer.from(String(one.data ?? ''), 'base64');
      } catch {
        data = null;
      }
      if (!data || data.length === 0 || data.length > MAX_FILE_BYTES) throw new Error('It is empty or damaged');
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      // SSH refuses a private key anybody else can read, so nothing from a file arrives more open than 0644 — and a key stays 0600.
      const mode = (Number(one.mode) || 0o600) & 0o644;
      // `wx`: what is already here is never written over — and is never followed if it is a link to somewhere else.
      fs.writeFileSync(target, data, { mode: mode || 0o600, flag: 'wx' });
      out.added.push(name);
    } catch (error) {
      if (error?.code === 'EEXIST') out.skipped.push({ name, reason: 'Already here, left as it is' });
      else out.failed.push({ name, reason: String(error?.message ?? error) });
    }
  }
}

async function applyRepos(payload, deps, out, progress) {
  const { home, platform, fs, git } = deps;
  const wanted = [];
  for (const one of list(payload.repos)) {
    const name = String(one.path ?? '');
    if (!isHomePath(name) || name === '~' || !isSafeRemote(one.remote)) {
      out.failed.push({ name, reason: 'It does not say where to clone it from, or where to' });
      continue;
    }
    const target = fromPortable(name, home, platform);
    let there = false;
    try {
      fs.statSync(target);
      there = true;
    } catch {
      there = false;
    }
    if (there) out.skipped.push({ name, reason: 'That folder is already here' });
    else wanted.push({ name, target, remote: String(one.remote) });
  }
  let done = 0;
  progress({ section: 'repos', done, total: wanted.length, name: null });
  await pool(wanted, CLONES_AT_ONCE, async (repo) => {
    progress({ section: 'repos', done, total: wanted.length, name: repo.name });
    try {
      fs.mkdirSync(path.dirname(repo.target), { recursive: true });
      const cloned = await git(path.dirname(repo.target), ['clone', '--', repo.remote, repo.target], { timeout: CLONE_TIMEOUT });
      if (cloned.ok) out.added.push(repo.name);
      else out.failed.push({ name: repo.name, reason: lastLine(cloned.stderr) || 'git could not clone it' });
    } catch (error) {
      out.failed.push({ name: repo.name, reason: String(error?.message ?? error) });
    }
    done += 1;
    progress({ section: 'repos', done, total: wanted.length, name: repo.name });
  });
}

/** git's last word, which is the one that says what went wrong. Never the remote itself: it may carry a password. */
function lastLine(text) {
  const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  return (lines.pop() ?? '').replace(/\/\/[^/@\s]*@/g, '//').slice(0, 300);
}

function applyReview(payload, deps, out) {
  const { home, platform, fs } = deps;
  if (!deps.review) {
    for (const one of list(payload.review)) out.failed.push({ name: String(one.name ?? ''), reason: 'The Code Reviewer is not running here' });
    return;
  }
  for (const one of list(payload.review)) {
    const name = String(one.name ?? '');
    const here = deps.review.repos();
    if (here.some((mine) => mine.provider === one.provider && same(mine.owner, one.owner) && same(mine.slug, one.slug))) {
      out.skipped.push({ name, reason: 'Already set up' });
      continue;
    }
    const localPath = fromPortable(one.localPath, home, platform);
    let isDir = false;
    try {
      isDir = fs.statSync(localPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      out.failed.push({ name, reason: `Its folder is not here (${one.localPath}). Clone it and add it from the Code Reviewer.` });
      continue;
    }
    try {
      deps.review.save({ ...one, id: undefined, localPath, token: typeof one.token === 'string' ? one.token : '' });
      out.added.push(name);
    } catch (error) {
      out.failed.push({ name, reason: String(error?.message ?? error) });
    }
  }
}

/** Two computers reviewing, announcing and reminding by themselves is everything said twice: these arrive off, to be turned on by hand. */
const ARRIVES_OFF = ['auto.enabled', 'announce.enabled'];

/** The Code Reviewer's settings and guidelines. Only what is not set here yet: a setting somebody chose on this computer stays. */
function applyReviewConfig(payload, deps, out) {
  if (!deps.review) return;
  const prefs = payload.reviewPrefs && typeof payload.reviewPrefs === 'object' && !Array.isArray(payload.reviewPrefs) ? payload.reviewPrefs : {};
  let set = 0;
  for (const [key, value] of Object.entries(prefs)) {
    if (!isSetting(key) || key.length > 80 || typeof value !== 'string' || value.length > 20000) continue;
    if (ARRIVES_OFF.includes(key) || deps.review.pref(key) !== null) continue;
    deps.review.setPref(key, value);
    set += 1;
  }
  // Said outright, and whenever anything of the reviewer arrives: absent means on, which for automatic reviews it does.
  if (Object.keys(prefs).length || list(payload.review).length) {
    for (const key of ARRIVES_OFF) if (deps.review.pref(key) === null) deps.review.setPref(key, 'false');
  }
  if (Object.keys(prefs).length) {
    if (set) out.added.push(`Code Reviewer settings (${set})`);
    else out.skipped.push({ name: 'Code Reviewer settings', reason: 'Already set here' });
  }
  const here = deps.review.repos();
  for (const doc of list(payload.reviewGuidelines)) {
    const name = String(doc.name ?? '').trim();
    const label = `Guideline: ${name}`;
    if (!name) continue;
    let repoId = null;
    if (doc.repo) {
      const repo = here.find((mine) => mine.provider === doc.repo.provider && same(mine.owner, doc.repo.owner) && same(mine.slug, doc.repo.slug));
      if (!repo) {
        out.failed.push({ name: label, reason: `Its repository (${doc.repo.owner}/${doc.repo.slug}) is not set up here` });
        continue;
      }
      repoId = repo.id;
    }
    if (deps.review.guidelines(repoId).some((mine) => same(mine.name, name))) {
      out.skipped.push({ name: label, reason: 'Already here' });
      continue;
    }
    try {
      deps.review.saveGuideline({
        repoId,
        name,
        content: String(doc.content ?? '').slice(0, 200000),
        enabled: doc.enabled !== false,
        source: doc.source === 'CLAUDE_MD' ? 'CLAUDE_MD' : 'TYPED',
        linkedPath: doc.linkedPath ? fromPortable(doc.linkedPath, deps.home, deps.platform) : null,
        linkedHash: doc.linkedHash ?? null,
      });
      out.added.push(label);
    } catch (error) {
      out.failed.push({ name: label, reason: String(error?.message ?? error) });
    }
  }
}

async function applyJenkins(payload, deps, out) {
  const servers = list(payload.jenkins);
  if (!servers.length) return;
  if (!deps.jenkins) {
    for (const one of servers) out.failed.push({ name: String(one.name ?? ''), reason: 'Jenkins is not running here' });
    return;
  }
  const here = new Set(deps.jenkins.servers().map(jenkinsKey));
  const fresh = [];
  for (const one of servers) {
    if (here.has(jenkinsKey(one))) out.skipped.push({ name: String(one.name ?? ''), reason: 'Already set up' });
    else fresh.push({ name: one.name, url: one.url, user: one.user, token: one.token });
  }
  if (!fresh.length) return;
  try {
    const done = await deps.jenkins.importServers(fresh);
    for (const one of done.imported ?? []) out.added.push(String(one.name ?? one.url ?? ''));
    for (const one of done.skipped ?? []) out.failed.push({ name: String(one.name ?? fresh[one.index]?.name ?? ''), reason: String(one.reason ?? 'It could not be kept') });
  } catch (error) {
    for (const one of fresh) out.failed.push({ name: String(one.name ?? ''), reason: String(error?.message ?? error) });
  }
}

function applyDatabases(payload, deps, out) {
  const { home, platform } = deps;
  if (!deps.rdb) {
    for (const one of list(payload.databases)) out.failed.push({ name: String(one.name ?? ''), reason: 'Databases is not running here' });
    return;
  }
  for (const one of list(payload.databases)) {
    const name = String(one.name ?? '');
    if (deps.rdb.connections().some((mine) => dbKey(mine) === dbKey(one))) {
      out.skipped.push({ name, reason: 'Already set up' });
      continue;
    }
    try {
      // Watching a server is a clock of its own: like a forward that starts by itself, it arrives off.
      deps.rdb.save({
        ...one,
        id: undefined,
        file: one.file ? fromPortable(one.file, home, platform) : '',
        ...(one.sshKey ? { sshKey: fromPortable(one.sshKey, home, platform) } : {}),
        watch: false,
      });
      out.added.push(name);
    } catch (error) {
      out.failed.push({ name, reason: String(error?.message ?? error) });
    }
  }
}

function applyForwards(payload, deps, out) {
  const given = payload.forwards && typeof payload.forwards === 'object' ? payload.forwards : {};
  if (!deps.pf) {
    for (const one of list(given.forwards)) out.failed.push({ name: String(one.name ?? ''), reason: 'Port Forward is not running here' });
    return;
  }
  const groupIds = new Map();
  for (const group of list(given.groups)) {
    try {
      groupIds.set(group.id, deps.pf.saveGroup({ name: group.name }).id);
    } catch {
      /* a forward whose group could not be made arrives in no group */
    }
  }
  const forwardIds = new Map();
  for (const one of list(given.forwards)) {
    const name = String(one.name ?? '');
    const mine = deps.pf.forwards().find((here) => forwardKey(here) === forwardKey(one));
    if (mine) {
      forwardIds.set(one.id, mine.id);
      out.skipped.push({ name, reason: 'Already here' });
      continue;
    }
    try {
      // A forward that starts by itself on a computer it has never run on is a surprise: it arrives switched off.
      const saved = deps.pf.saveForward({ ...one, id: undefined, groupId: groupIds.get(one.groupId) ?? null, autoStart: false });
      forwardIds.set(one.id, saved.id);
      out.added.push(name);
    } catch (error) {
      out.failed.push({ name, reason: String(error?.message ?? error) });
    }
  }
  const profilesHere = new Set(deps.pf.profiles().map((one) => String(one.name).toLowerCase()));
  for (const profile of list(given.profiles)) {
    if (profilesHere.has(String(profile.name ?? '').toLowerCase())) continue;
    try {
      deps.pf.saveProfile({ name: profile.name, forwards: list0(profile.forwards).map((id) => forwardIds.get(id)).filter(Boolean) });
    } catch {
      /* a profile is a convenience over forwards that did arrive */
    }
  }
}

const list0 = (value) => (Array.isArray(value) ? value : []);

/**
 * Bring a payload in. Files first — a clone over SSH needs the key — then the
 * accounts, the clones, and only then what points at a cloned folder.
 *
 * @param {object} payload what `open` gave back
 * @param {{ sections: string[] }} options which parts the person ticked
 * @param {object} deps
 * @param {(step: object) => void} progress
 */
async function apply(payload, { sections = SECTIONS } = {}, deps, progress = () => {}) {
  if (!payload || typeof payload !== 'object') throw new SetupError('That setup file is damaged.');
  const want = new Set(sections);
  const result = {};
  const step = async (section, work) => {
    if (!want.has(section) || payload[section] === undefined) return;
    progress({ section, done: 0, total: 0, name: null });
    const out = report();
    result[section] = out;
    try {
      await work(out);
    } catch (error) {
      out.failed.push({ name: section, reason: String(error?.message ?? error) });
    }
  };
  await step('files', (out) => applyFiles(payload, deps, out));
  await step('accounts', (out) => applyAccounts(payload, deps, out));
  await step('repos', (out) => applyRepos(payload, deps, out, progress));
  await step('review', (out) => {
    applyReview(payload, deps, out);
    applyReviewConfig(payload, deps, out);
  });
  await step('jenkins', (out) => applyJenkins(payload, deps, out));
  await step('databases', (out) => applyDatabases(payload, deps, out));
  await step('forwards', (out) => applyForwards(payload, deps, out));
  const settings = want.has('settings') && payload.settings && typeof payload.settings === 'object' && !Array.isArray(payload.settings) ? payload.settings : null;
  if (settings) result.settings = { added: ['Settings'], skipped: [], failed: [] };
  return { result, settings };
}

module.exports = { SECTIONS, inventory, candidateFiles, collect, countsOf, preview, apply, isAllowedFile, isSafeRemote };
