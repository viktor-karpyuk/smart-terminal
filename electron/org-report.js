'use strict';

/**
 * What this machine tells its company's Smart Terminal server, worked out
 * from what the app already knows. Pure, so what is said can be read and
 * tested apart from how it is sent.
 *
 * Per open session: what kind it is, its title, the folder and repository it
 * is in, the branch, the tickets those name, which account it runs on, and
 * whether anything happened in it lately. Per account: how much of the session
 * and the week is used, and its plan; never its e-mail address. Titles and
 * plans only while the company collects them. Nothing else — no file contents, no conversation, no
 * commands — and the full path only when the company asks for it.
 */

/** `git@github.com:acme/api.git`, `https://user:token@bitbucket.org/acme/api` → `acme/api`. */
function repoName(remote) {
  const text = String(remote ?? '').trim();
  if (!text) return '';
  const match = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(text.replace(/^[a-z]+:\/\/[^@/]*@/i, 'x://'));
  return match ? match[1] : '';
}

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * Whether a ticket pattern has a shape that cannot run away. The pattern comes
 * from the company's server, and a regular expression is matched in the app's
 * main process: a nested quantifier such as `(a+)+` on a long title would hang
 * it. Groups may not be repeated, back-references and lookarounds are out.
 */
function safeTicketPattern(pattern) {
  const text = String(pattern ?? '');
  if (!text || text.length > 200) return false;
  if (/\\[1-9]|\\k<|\(\?<?[=!]/.test(text)) return false;
  // A group closed and then repeated: `(…)+`, `(…)*`, `(…){2,}`, `(…)?` stays allowed.
  if (/\)(?:[+*]|\{\d*,?\d*\})/.test(text.replace(/\\./g, '_'))) return false;
  try { new RegExp(text, 'g'); } catch { return false; }
  return true;
}

// Matching runs in its own context, with a time limit: whatever the pattern, the app is never held up.
const matcher = vm.createContext({ args: null });
const MATCH = new vm.Script(`(() => {
  const { texts, pattern, anyCase } = args;
  const re = new RegExp(pattern, 'g');
  const loose = new RegExp(pattern, 'gi');
  const found = [];
  for (let index = 0; index < texts.length; index++) {
    const which = anyCase.includes(index) ? loose : re;
    which.lastIndex = 0;
    for (const match of texts[index].matchAll(which)) {
      const ticket = match[0].toUpperCase();
      if (ticket && !found.includes(ticket)) found.push(ticket);
      if (found.length >= 20) return found.join('\\n');
    }
  }
  return found.join('\\n');
})()`);
/** Patterns that ran out of time once: not tried again. */
const tooSlow = new Set();

/** Every distinct match of the company's ticket pattern in these texts, in order. */
function ticketsIn(texts, pattern, { anyCase = [], timeoutMs = 50 } = {}) {
  // Branch names are usually lower case (`feature/ks-142-totals`); titles and
  // commit subjects are matched as written, so "utf-8" is not a ticket.
  if (!safeTicketPattern(pattern) || tooSlow.has(pattern)) return [];
  matcher.args = { texts: texts.map((t) => String(t ?? '').slice(0, 500)), pattern: String(pattern), anyCase: [...anyCase] };
  try {
    const joined = String(MATCH.runInContext(matcher, { timeout: timeoutMs }));
    return joined ? joined.split('\n') : [];
  } catch {
    tooSlow.add(pattern);
    return [];
  } finally {
    matcher.args = null;
  }
}

const folderName = (cwd) => String(cwd ?? '').split('/').filter(Boolean).pop() ?? '';

/** The folder as the disk has it: links followed, `..` gone. A folder that is not there stays as written. */
function realFolder(folder, realpath) {
  const text = String(folder ?? '').replace(/\/+$/, '');
  if (!text) return '';
  try { return String(realpath(text)).replace(/\/+$/, ''); } catch { return path.resolve(text); }
}

/**
 * Whether this folder is one of the never-shared ones, or inside one. Compared
 * as the disk has them, so a link into a private folder is private too; and
 * where the disk ignores case (macOS, Windows), so does the comparison.
 */
function isPrivate(cwd, privateFolders, { realpath = fs.realpathSync.native, caseless = process.platform !== 'linux' } = {}) {
  const fold = (text) => (caseless ? text.toLowerCase() : text);
  const at = fold(realFolder(cwd, realpath));
  if (!at) return false;
  return (privateFolders ?? []).some((folder) => {
    const root = fold(realFolder(folder, realpath));
    return root && (at === root || at.startsWith(root === '/' ? '/' : `${root}/`));
  });
}

/**
 * @param sessions  [{ kind, title, cwd, profileName, lastWorkedAt, lastOutputAt }]
 * @param repos     Map cwd → { remote, branch, subject } (what git said about that folder)
 * @param accounts  [{ name, email, plan, usage }]
 * @param privateFolders  folders whose sessions are only counted, never described
 */
function buildReport({ sessions, repos, accounts, policy, appVersion, now, intervalSeconds, privateFolders = [] }) {
  const window = Math.max(60, intervalSeconds) * 1000;
  const shared = sessions.filter((s) => !isPrivate(s.cwd, privateFolders));
  return {
    appVersion,
    paused: false,
    intervalSeconds,
    hiddenSessions: sessions.length - shared.length,
    sessions: shared.map((s) => {
      const git = repos.get(s.cwd) ?? {};
      return {
        id: String(s.id ?? '').slice(0, 80),
        kind: s.kind === 'claude' ? 'claude' : 'shell',
        title: policy.shareTitles === false ? '' : String(s.title ?? '').slice(0, 120),
        folder: folderName(s.cwd),
        path: policy.sharePaths ? String(s.cwd ?? '') : '',
        repo: repoName(git.remote) || (git.root ? folderName(git.root) : ''),
        branch: git.branch ?? '',
        tickets: ticketsIn([git.branch, s.title, git.subject], policy.ticketPattern, { anyCase: [0] }),
        account: s.profileName ?? '',
        busy: Boolean(s.lastOutputAt && now - s.lastOutputAt < 20_000),
        active: Boolean((s.lastWorkedAt && now - s.lastWorkedAt < window) || (s.lastOutputAt && now - s.lastOutputAt < window)),
      };
    }),
    accounts: accounts.map((a) => ({
      name: a.name ?? '',
      // The server knows who this is; the account's own address is not its business.
      plan: policy.sharePlans === false ? '' : a.plan ?? '',
      sessionUsed: a.usage?.session?.percentUsed ?? null,
      sessionResets: a.usage?.session?.resets ?? '',
      weekUsed: a.usage?.week?.percentUsed ?? null,
      weekResets: a.usage?.week?.resets ?? '',
      readAt: a.usage?.readAt ?? null,
    })),
  };
}

module.exports = { repoName, ticketsIn, safeTicketPattern, buildReport, folderName, isPrivate };
