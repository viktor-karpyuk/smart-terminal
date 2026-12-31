'use strict';

/**
 * Git and the disk, for work that goes to another computer (remote-work.js).
 *
 * On the computer that sends: which repository a folder is, the changes in it
 * that are not committed, and a session's conversation. On the one that takes
 * it: a worktree of that repository made for the work, the changes applied in
 * it, and the conversation filed where Claude will look for it.
 *
 * **What is the person's is left alone, on both.** Here, the uncommitted
 * changes are read through an index of their own — the real one, and what is
 * staged in it, are not touched. There, the work gets a worktree under the
 * app's own folder: the clone the person works in keeps its branch and its
 * files, nothing is committed or pushed, and a file that exists is never
 * written over.
 *
 * Nothing here is the main thread's to wait for: git runs as a process, and a
 * conversation — which can be hundreds of megabytes — is read, compressed,
 * rewritten and written as a stream, never held whole as text.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');

/** Uncommitted work is a few files. Past this it is a build output that was not ignored, and not something to send. */
const MAX_PATCH_BYTES = 64 * 1024 * 1024;
const FETCH_MS = 5 * 60 * 1000;
const CLONE_MS = 20 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `git@host:owner/name.git` and `https://user:pw@host/owner/name` alike, as `host/owner/name`: the same repository under any spelling. */
function remoteKey(url) {
  const text = String(url ?? '').trim();
  let host = '';
  let rest = '';
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(text);
  if (scp) [, host, rest] = scp;
  else {
    try {
      const parsed = new URL(text);
      host = parsed.host;
      rest = parsed.pathname;
    } catch {
      return null;
    }
  }
  const name = rest.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  return host && name ? `${host}/${name}`.toLowerCase() : null;
}

/** A remote without what may be written into it: `https://user:token@host/…` is `https://host/…`. */
function withoutCredentials(url) {
  return String(url ?? '').replace(/^(https?:\/\/)[^/@]+@/i, '$1');
}

/** A remote git may be asked to clone: https, ssh, or `user@host:path`. Nothing that could be read as an option. */
function safeRemote(url) {
  const text = String(url ?? '');
  if (!text || text.length > 2000 || /[\s\0]/.test(text) || text.startsWith('-')) return false;
  return /^(https?|ssh):\/\/[^/]+\/.+/i.test(text) || /^[\w.-]+@[\w.-]+:[\w./~+-]+$/.test(text);
}

const safeRef = (name) => /^[\w][\w./-]{0,200}$/.test(String(name ?? '')) && !String(name).includes('..') && !String(name).endsWith('.lock');
const safeSha = (sha) => /^[0-9a-f]{7,64}$/i.test(String(sha ?? ''));

class RemoteWorkFiles {
  /**
   * @param {object} deps
   * @param {(cwd, args, options?) => Promise<{ ok, stdout, stderr }>} deps.git git as a process; `options.env`, `options.timeout`, `options.buffer` (stdout as a Buffer)
   * @param {string} deps.home this person's home folder
   * @param {string} deps.workRoot where the worktrees made for incoming work live (the app's own folder)
   * @param {(remoteKey) => Promise<string|null>} deps.findRepo the clone of a repository on this computer, if there is one
   * @param {(sessionId) => Promise<{ file, claudeSessionId, cwd } | null>} deps.transcriptOf a session's conversation on disk
   * @param {({ cwd, claudeSessionId }) => string} deps.transcriptFile where Claude keeps a conversation started in `cwd`
   * @param {(dir) => void} deps.trust lets Claude start in a folder the app made without asking whether it is trusted
   */
  constructor({ git, home, workRoot, findRepo = async () => null, transcriptOf = async () => null, transcriptFile, trust = () => {}, tmp = os.tmpdir() }) {
    Object.assign(this, { git, home, workRoot, findRepo, transcriptOf, transcriptFile, trust, tmp });
  }

  async run(cwd, args, options) {
    const done = await this.git(cwd, args, options);
    if (!done.ok) throw new Error(String(done.stderr || 'git did not say why').split('\n').map((line) => line.trim()).filter(Boolean).pop().replace(/\/\/[^/@\s]*@/g, '//').slice(0, 300));
    return done.stdout;
  }

  // --- on the computer that sends -------------------------------------------------------------

  /**
   * The repository `folder` is in, as the other computer needs it: where it
   * is cloned from, the branch, and the commit. With `needsPushed`, the commit
   * has to be on the remote — the other computer gets it from there — and it
   * says how many are not.
   */
  async describe(folder, { needsPushed = false } = {}) {
    const dir = String(folder ?? '');
    if (!dir) throw new Error('That session is not in a folder.');
    const root = (await this.git(dir, ['rev-parse', '--show-toplevel'])).stdout?.trim();
    if (!root) throw new Error('That folder is not a git repository: work is sent as a repository and a branch.');
    const remote = (await this.git(root, ['config', '--get', 'remote.origin.url'])).stdout?.trim() ?? '';
    if (!safeRemote(remote)) throw new Error('That repository has no remote the other computer could get it from.');
    const head = (await this.run(root, ['rev-parse', 'HEAD'])).trim();
    const named = await this.git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branch = named.ok ? named.stdout.trim() : '';
    if (needsPushed) {
      if (!branch) throw new Error('That folder is not on a branch. Check one out, push it, then hand the session over.');
      // Whether any remote branch has this commit: asked of what was last fetched, which a push updates.
      const there = (await this.git(root, ['branch', '-r', '--contains', head])).stdout?.trim();
      if (!there) {
        const count = (await this.git(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])).stdout?.trim();
        const many = Number(count) || 0;
        throw new Error(`${many || 'Some'} commit${many === 1 ? '' : 's'} on ${branch} ${many === 1 ? 'is' : 'are'} not pushed. Push ${many === 1 ? 'it' : 'them'}, then hand the session over: the other computer gets the branch from the remote.`);
      }
    }
    return {
      root,
      repo: {
        remote: withoutCredentials(remote),
        key: remoteKey(remote),
        name: path.basename(root),
        branch,
        head,
        // Where it is under the home folder here, so a clone made there lands in the same place.
        path: root.startsWith(`${this.home}${path.sep}`) ? `~/${root.slice(this.home.length + 1).split(path.sep).join('/')}` : null,
      },
    };
  }

  /**
   * Everything in the working tree that is not in the last commit — staged,
   * unstaged, and new files git would not ignore — as one patch, or null when
   * there is nothing. Read through an index of its own: the person's index,
   * and what they staged in it, are exactly as they were.
   */
  async patch(root) {
    const index = path.join(this.tmp, `st-work-index-${crypto.randomBytes(6).toString('hex')}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.run(root, ['read-tree', 'HEAD'], { env });
      await this.run(root, ['add', '-A'], { env });
      const diff = await this.git(root, ['diff', '--cached', '--binary', '--no-color', 'HEAD'], { env, buffer: true });
      if (!diff.ok) throw new Error('The uncommitted changes could not be read.');
      const bytes = Buffer.isBuffer(diff.stdout) ? diff.stdout : Buffer.from(String(diff.stdout ?? ''), 'utf8');
      if (bytes.length > MAX_PATCH_BYTES) throw new Error('The uncommitted changes are too large to send (more than 64 MB). Commit and push them, or ignore what is build output.');
      return bytes.length ? bytes : null;
    } finally {
      fs.rm(index, { force: true }, () => {});
    }
  }

  /** A session's conversation, compressed, with where it was held. Null when it has none yet. */
  async conversation({ sessionId }) {
    const found = await this.transcriptOf(sessionId);
    if (!found?.file || !UUID.test(String(found.claudeSessionId ?? ''))) return null;
    const chunks = [];
    try {
      // Read to its end as it is compressed: every piece, the last one included.
      const source = fs.createReadStream(found.file);
      const gzip = zlib.createGzip();
      // A file that went away while it was read ends the reading, rather than nobody hearing of it.
      source.on('error', (error) => gzip.destroy(error));
      for await (const chunk of source.pipe(gzip)) chunks.push(chunk);
    } catch {
      return null;
    }
    const data = Buffer.concat(chunks);
    return data.length ? { claudeSessionId: found.claudeSessionId, cwd: found.cwd, data } : null;
  }

  // --- on the computer that takes it ---------------------------------------------------------

  /** The clone of that repository here; made, when there is none, where it was on the other computer or under the app's folder. */
  async cloneOf(repo) {
    const key = remoteKey(repo.remote);
    if (!key || !safeRemote(repo.remote)) throw new Error('That request does not say which repository it is for.');
    const here = await this.findRepo(key);
    if (here) return here;
    const name = String(repo.name || key.split('/').pop()).replace(/[^\w.-]/g, '-').slice(0, 80) || 'repository';
    const samePlace = /^~\/[^\0]+$/.test(String(repo.path ?? '')) && !String(repo.path).split('/').includes('..') ? path.join(this.home, ...String(repo.path).slice(2).split('/')) : null;
    const target = samePlace && !fs.existsSync(samePlace) ? samePlace : path.join(this.workRoot, 'clones', name);
    if (fs.existsSync(target)) {
      const origin = (await this.git(target, ['config', '--get', 'remote.origin.url'])).stdout?.trim();
      if (remoteKey(origin) === key) return target;
      throw new Error(`That repository is not on this computer, and ${target} is taken by something else.`);
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const cloned = await this.git(path.dirname(target), ['clone', '--', repo.remote, target], { timeout: CLONE_MS });
    if (!cloned.ok) throw new Error(`That repository is not on this computer, and it could not be cloned: ${String(cloned.stderr).split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? 'git did not say why'}`.replace(/\/\/[^/@\s]*@/g, '//').slice(0, 300));
    return target;
  }

  /**
   * A worktree for the work, at the commit it was sent from.
   *
   * A session handed over goes on the branch it was on when that branch is
   * free here; where the person has that branch checked out in their own
   * clone, the work gets a branch of its own that pushes to the same one — a
   * branch is in one worktree at a time, and theirs is not taken from them.
   * New work gets a branch of its own from that commit.
   */
  async prepare({ id, kind, repo }) {
    if (!safeSha(repo?.head)) throw new Error('That request does not say which commit to start from.');
    const clone = await this.cloneOf(repo);
    const fetched = await this.git(clone, ['fetch', '--quiet', 'origin'], { timeout: FETCH_MS });
    const has = await this.git(clone, ['cat-file', '-e', `${repo.head}^{commit}`]);
    if (!has.ok) throw new Error(fetched.ok ? 'The commit that work starts from is not on the remote. Push it from the other computer first.' : 'The repository could not be fetched here, so the commit that work starts from is missing.');
    const short = String(id).replace(/[^\w]/g, '').slice(0, 8) || crypto.randomBytes(4).toString('hex');
    const name = String(repo.name || path.basename(clone)).replace(/[^\w.-]/g, '-').slice(0, 60);
    const folder = path.join(this.workRoot, `${name}-${short}`);
    if (fs.existsSync(folder)) throw new Error('That work is already on this computer.');
    await fs.promises.mkdir(this.workRoot, { recursive: true });
    const theirs = kind === 'handover' && safeRef(repo.branch) ? repo.branch : null;
    let branch = theirs ?? `work/${short}`;
    let made = await this.git(clone, ['worktree', 'add', '-b', branch, folder, repo.head]);
    if (!made.ok && theirs) {
      // The branch exists here. At that very commit and in no worktree, it is simply used; otherwise the work gets its own.
      const tip = (await this.git(clone, ['rev-parse', '--verify', '--quiet', `refs/heads/${theirs}`])).stdout?.trim();
      made = tip === repo.head ? await this.git(clone, ['worktree', 'add', folder, theirs]) : { ok: false };
      if (!made.ok) {
        branch = `${theirs}-${short}`;
        made = await this.git(clone, ['worktree', 'add', '-b', branch, folder, repo.head]);
      }
    }
    if (!made.ok) throw new Error(`A folder for that work could not be made: ${String(made.stderr ?? '').split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? 'git did not say why'}`.slice(0, 300));
    if (theirs) {
      // `git push` from here goes to the branch it came from, whatever it is called here.
      await this.git(folder, ['config', `branch.${branch}.remote`, 'origin']);
      await this.git(folder, ['config', `branch.${branch}.merge`, `refs/heads/${theirs}`]);
      if (branch !== theirs) await this.git(folder, ['config', 'push.default', 'upstream']);
    }
    this.trust(folder);
    return { folder, branch, pushesTo: theirs };
  }

  /** The changes that were not committed there, put in the worktree as changes that are not committed here. */
  async applyPatch(folder, patch) {
    const file = path.join(this.tmp, `st-work-patch-${crypto.randomBytes(6).toString('hex')}`);
    await fs.promises.writeFile(file, patch, { mode: 0o600 });
    try {
      const applied = await this.git(folder, ['apply', '--binary', '--whitespace=nowarn', file]);
      if (!applied.ok) throw new Error(`The uncommitted changes did not apply here: ${String(applied.stderr ?? '').split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? 'git did not say why'}`.slice(0, 300));
    } finally {
      fs.rm(file, { force: true }, () => {});
    }
  }

  /**
   * The conversation, filed where Claude looks for one started in this
   * worktree, with every mention of the folder it was held in there turned
   * into the folder it is in here — the paths in it are then paths that exist.
   * Answers with the conversation to resume and the folder to resume it in.
   */
  async placeConversation({ folder, conversation, data }) {
    const claudeSessionId = String(conversation?.claudeSessionId ?? '');
    if (!UUID.test(claudeSessionId)) throw new Error('That conversation has no id this computer can file it under.');
    const from = String(conversation.root ?? '');
    const was = String(conversation.cwd ?? from);
    // In a subfolder of the repository there, it resumes in the same subfolder here.
    const inside = from && (was === from || was.startsWith(`${from}/`) || was.startsWith(`${from}\\`)) ? was.slice(from.length).split(/[\\/]/).filter((part) => part && part !== '..') : [];
    const cwd = path.join(folder, ...inside);
    await fs.promises.mkdir(cwd, { recursive: true });
    const file = this.transcriptFile({ cwd, claudeSessionId });
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    // As it stands inside a JSON string, which is where every path in a transcript is.
    const quoted = (text) => JSON.stringify(text).slice(1, -1);
    const [find, put] = [quoted(from), quoted(folder)];
    // `wx`: a conversation already filed under that id here is never written over.
    const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
    try {
      await new Promise((resolve, reject) => {
        out.on('error', reject);
        out.on('open', resolve);
      });
      // Made only now, and read at once: lines that arrive before anyone is reading them are lost.
      const lines = readline.createInterface({ input: Readable.from([data]).pipe(zlib.createGunzip()), crlfDelay: Infinity });
      for await (const line of lines) {
        const text = find && find !== put ? line.split(find).join(put) : line;
        if (!out.write(`${text}\n`)) await new Promise((resolve) => out.once('drain', resolve));
      }
      await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
    } catch (error) {
      out.destroy();
      if (error?.code === 'EEXIST') throw new Error('That conversation is already on this computer.');
      await fs.promises.rm(file, { force: true });
      throw new Error('The conversation could not be read as it arrived.');
    }
    return { id: claudeSessionId, cwd };
  }
}

module.exports = { RemoteWorkFiles, remoteKey, withoutCredentials, safeRemote };
