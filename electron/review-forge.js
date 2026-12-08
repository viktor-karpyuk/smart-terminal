'use strict';

/**
 * Code Reviewer: GitHub and Bitbucket, as one interface.
 *
 * Everything that crosses the network lives here and nowhere else — a panel
 * cannot fetch at all, by its CSP — and `fetch` and `sleep` are handed in, so
 * the retry rules can be tested without a network and without waiting.
 *
 * Two things about Bitbucket shape the whole retry policy, both measured rather
 * than read in documentation:
 *
 * - **A 401 does not mean a bad token.** Bitbucket rate-limits with 401 instead
 *   of 429, and around 40% of requests fail at Atlassian's edge before the
 *   credential is even looked at. The bad 401 is recognisable by what it lacks
 *   (`x-asap-succeeded`, `x-credential-type`) and by rendering in ~1 ms. So 401
 *   is always retried — even on a POST, because the edge never got to act on it
 *   — and the backoff starts at 250 ms, because the immediate retry usually works.
 * - **Only `Bearer` works.** Basic `email:token` fails every time against
 *   api.bitbucket.org, and app passwords are gone.
 *
 * And Bitbucket returns JSON with raw control characters inside strings (PR
 * descriptions with literal newlines), which a strict parser rejects — hence
 * `lenientParse`.
 */

class ForgeError extends Error {
  constructor(message, status = 0, body = '') {
    super(message);
    this.status = status;
    /** What the forge answered, unshortened: a refused merge is explained from it. */
    this.body = String(body ?? '');
  }
}

/** JSON with raw control characters inside strings escaped first. */
function lenientParse(text) {
  const raw = String(text ?? '');
  try {
    return JSON.parse(raw);
  } catch {
    let out = '';
    let inString = false;
    let escaped = false;
    for (const ch of raw) {
      if (inString) {
        if (escaped) {
          escaped = false;
          out += ch;
        } else if (ch === '\\') {
          escaped = true;
          out += ch;
        } else if (ch === '"') {
          inString = false;
          out += ch;
        } else if (ch.charCodeAt(0) < 0x20) {
          out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
        } else {
          out += ch;
        }
      } else {
        if (ch === '"') inString = true;
        out += ch;
      }
    }
    return JSON.parse(out);
  }
}

/** 250 ms, 500 ms, then doubling from a second up to twenty, with jitter. */
/** A network failure that asking again soon will not fix: a host that does not exist, a certificate not trusted, an address that is not one. */
function unreachableForGood(text) {
  return /ENOTFOUND|ERR_NAME_NOT_RESOLVED|ERR_CERT_|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF|ERR_TLS_CERT|ERR_INVALID_URL|Invalid URL/i.test(String(text ?? ''));
}

function retryDelay(attempt, random = Math.random) {
  const base = attempt === 0 ? 250 : attempt === 1 ? 500 : Math.min(20000, 1000 * 2 ** (attempt - 2));
  return base + Math.floor(random() * (base / 2 + 1));
}

/**
 * Whether an answer is worth asking again. A 401 is, from Bitbucket only: its
 * edge answers 401 to requests it never checked and to rate limiting. From
 * GitHub a 401 means the token, and ten tries would only make the error late.
 */
function isRetryable(status, body, idempotent, retry401 = true) {
  if (status === 401) return retry401;
  if (status === 403 && /rate limit/i.test(body)) return true;
  if (!idempotent) return false;
  return status === 429 || status >= 500;
}

function describe(context, status, body, attempts, retry401 = true) {
  const where = context ? `[${context}] ` : '';
  const tries = attempts ? ` after ${attempts} attempts` : '';
  const hint =
    status === 401 && !retry401
      ? '\n\nThe token was refused: it is wrong, expired or revoked. Make a new one and save it in the repository.'
      : status === 401
      ? '\n\nA 401 from Bitbucket does not necessarily mean the token expired: part of the requests fail at ' +
        "Atlassian's edge without validating the credential, and it also answers 401 — not 429 — when it rate-limits. " +
        'If other calls to the same repository work, the token is fine: retry. If ALL of them fail, check the token.'
      : '';
  return `${where}HTTP ${status}${tries} — ${String(body).slice(0, 300)}${hint}`;
}

const BITBUCKET_API = 'https://api.bitbucket.org/2.0';
const GITHUB_API = 'https://api.github.com';

/**
 * A PR's branch, named the way the forges show one from a fork — `owner/repo:branch`
 * — when it lives in another repository. The clone's origin does not have that
 * branch, and a bare name would read the upstream branch of the same name, so the
 * colon is what the reviewer refuses on.
 */
function forkBranch(headRepo, baseRepo, name, missingMeansFork = false) {
  const branch = name ?? '?';
  // GitHub names no head repository once the fork is deleted: still not a branch of this one.
  if (!headRepo && baseRepo && missingMeansFork) return `deleted-fork:${branch}`;
  return headRepo && baseRepo && headRepo !== baseRepo ? `${headRepo}:${branch}` : branch;
}

const trimDate = (value) => (value ? String(value).slice(0, 16).replace('T', ' ') : '');

/** The forge's own sentence out of an error body: Bitbucket nests it, GitHub and Forgejo do not. */
function forgeSaid(body) {
  const text = String(body ?? '').trim();
  if (!text) return '';
  try {
    const object = lenientParse(text);
    const nested = object?.error?.message ?? object?.message ?? '';
    const fields = object?.error?.fields ? Object.values(object.error.fields).flat().join(' ') : '';
    const errors = Array.isArray(object?.errors) ? object.errors.map((one) => (typeof one === 'string' ? one : one?.message ?? '')).join(' ') : '';
    return [nested, fields, errors].filter(Boolean).join(' ').trim().slice(0, 400);
  } catch {
    // Some refusals are plain text, and an HTML error page is not a sentence anybody wants read.
    return /^</.test(text) ? '' : text.slice(0, 400);
  }
}

/**
 * Why a forge refused a merge: one reason the panel can offer a next step for,
 * and a sentence saying what is in the way and what to do.
 *
 * Read from the words, because the codes say little — GitHub and Forgejo both
 * answer 405 to conflicts, to a red build and to a missing approval alike —
 * with the code deciding only when the words are no help. The forge's own
 * words always follow, so nothing it said is lost in the translation.
 */
function mergeRefusal(provider, error) {
  const status = Number(error?.status ?? 0);
  const said = forgeSaid(error?.body) || (status ? '' : String(error?.message ?? error ?? ''));
  const text = said.toLowerCase();
  const name = forgeName(provider);
  const pick = () => {
    if (/already merged|has been merged|pr already merged/.test(text)) return ['merged', 'It was already merged.'];
    if (/already (closed|declined)|is (closed|declined)|pull request is not open|not open/.test(text)) return ['closed', 'It is closed: there is nothing open to merge. Reopen it on the forge if it should go in.'];
    if (/head branch was modified|head out of date|head_commit_id|sha .*does not match|does not match the head/.test(text)) return ['head-moved', 'The branch got new commits after this was loaded, so nothing was merged. Refresh and look at what came in before merging.'];
    if (/base branch was modified|push out of date|try the merge again|try again later|not in mergeable state|still (being )?(checked|calculated|merging)|merge is in progress/.test(text)) return ['busy', `${name} was not ready (still working out the merge, or the target moved a moment ago). Try again in a minute.`];
    if (/work in progress|\bdraft\b/.test(text)) return ['draft', 'It is still marked as a draft (work in progress). The author marks it ready, then it can merge.'];
    if (/archived|read-?only/.test(text) || status === 423) return ['rights', 'The repository is archived (read-only): nothing merges into it until it is unarchived.'];
    if (/not allowed to merge|permission|not authori[sz]ed|resource not accessible|forbidden|must have (write|admin|push)|insufficient|access denied/.test(text) || status === 401 || (status === 403 && !/approv|check|build|review/.test(text))) {
      return ['rights', status === 401 ? 'The token was refused: it is wrong, expired or revoked. Make a new one and save it in the repository.' : `The token cannot merge here: it needs write access, or the branch only lets certain people merge. Merge it on ${name}, or ask somebody who may.`];
    }
    if (/conflict|cannot be merged cleanly|unrelated histories/.test(text)) return ['conflicts', 'It does not merge cleanly into the target. Resolve the conflicts on the branch first.'];
    if (/request(ed)? changes|changes requested|rejected review|official.*reject/.test(text)) return ['changes-requested', 'Somebody requested changes and has not withdrawn it. They approve it or withdraw the request, then it can merge.'];
    if (/official review request/.test(text)) return ['approvals', 'Somebody was asked to review it and has not yet, and the branch does not merge while an official review request is open. They review it, or the request is taken back.'];
    if (/protected files?/.test(text)) return ['rights', `It changes files the target branch protects: only the people the protection lets push there may merge it. Merge it on ${name} as one of them, or ask one.`];
    if (/approv|review(s)? (is|are) required|code owner/.test(text)) return ['approvals', 'It does not have the approvals the branch requires yet.'];
    if (/status check|required check|checks? (failed|failing|pending|expected)|not all required|build|pipeline|commit status|ci /.test(text)) return ['checks', 'The build (the required checks) has not passed. Look at what failed, or wait for it to finish.'];
    if (/behind|not up to date|outdated|out of date/.test(text)) return ['behind', 'The branch is behind its target and the target requires it to be up to date. The target has to be merged into the branch (or the branch rebased) first.'];
    if (/fast.?forward|merge style|merge method|strategy|squash|rebase|merge commits? (are|is) not allowed|diverging/.test(text)) return ['strategy', 'That merge strategy is not possible here (not allowed in this repository, or the branches have diverged for a fast-forward). Pick another one.'];
    if (/branch.*(not found|does not exist|deleted|missing)|no such branch|source.*(not found|deleted)/.test(text)) return ['branch-gone', 'A branch of it is gone (deleted, or renamed). The author pushes it again, or the pull request is closed.'];
    if (status === 404) return ['gone', `${name} does not find it any more (deleted, closed, or the token cannot see it). Refresh the list.`];
    if (!status) return ['network', `${name} did not answer. It may or may not have merged: refresh before trying again.`];
    return ['unknown', `${name} refused the merge.`];
  };
  const [reason, explained] = pick();
  return { reason, message: said && reason !== 'network' ? `${explained} ${name} said: "${said}"` : explained };
}

/**
 * Why bringing the target into a pull request's branch ("Update branch") was
 * refused: `conflicts` (the merge or rebase stops at a conflict — the
 * conflict flow takes over), `head-moved` (somebody pushed meanwhile),
 * `up-to-date`, `rights`, `gone`, `network` or `unknown`; the forge's words
 * after the sentence, as for a merge.
 */
function updateRefusal(provider, error) {
  const status = Number(error?.status ?? 0);
  const said = forgeSaid(error?.body) || (status ? '' : String(error?.message ?? error ?? ''));
  const text = said.toLowerCase();
  const name = forgeName(provider);
  const pick = () => {
    if (/conflict/.test(text) || (status === 409 && !/up to date|no new commits/.test(text))) return ['conflicts', 'The target does not go into the branch cleanly: there are conflicts to resolve first.'];
    if (/expected.*head|head.*(sha|ref).*(match|changed)|head (branch )?was modified/.test(text)) return ['head-moved', 'The branch got new commits meanwhile, so it was not updated. Refresh and try again.'];
    if (/no new commits|up to date|nothing to update|already (up|contains)/.test(text)) return ['up-to-date', 'The branch already has everything its target has.'];
    if (/archived|read-?only/.test(text) || status === 423) return ['rights', 'The repository is archived (read-only): no branch of it can be updated.'];
    if (status === 401) return ['rights', 'The token was refused: it is wrong, expired or revoked. Make a new one and save it in the repository.'];
    if (status === 403 || /permission|not allowed|forbidden|resource not accessible|maintainer/.test(text)) return ['rights', `The token may not push to this branch (a fork that does not let maintainers edit, a protected branch, or no write access). Ask the author to bring the target in.`];
    if (status === 404) return ['gone', `${name} does not find it any more (deleted, closed, or the token cannot see it). Refresh.`];
    if (!status) return ['network', `${name} did not answer. The branch may or may not have been updated: refresh before trying again.`];
    return ['unknown', `${name} did not update the branch.`];
  };
  const [reason, explained] = pick();
  const message = said && reason !== 'network' ? `${explained} ${name} said: "${said}"` : explained;
  return Object.assign(new ForgeError(message, status, error?.body ?? ''), { reason });
}

/** A refused merge as a `ForgeError` that carries its reason and the sentence for it. */
function refused(provider, error) {
  const { reason, message } = mergeRefusal(provider, error);
  return Object.assign(new ForgeError(message, error?.status ?? 0, error?.body ?? ''), { reason });
}

/**
 * A commit's checks, the same for every forge: every check with its state,
 * and the one word that sums them up. A check that ran twice counts by its
 * newest run, which is what the forges show.
 */
function summarizeChecks(list) {
  const checks = (list ?? []).filter((one) => one && one.name);
  const failed = checks.filter((one) => one.state === 'FAILED');
  const pending = checks.filter((one) => one.state === 'PENDING');
  const state = !checks.length ? 'NONE' : failed.length ? 'FAILED' : pending.length ? 'PENDING' : 'SUCCESS';
  // Passed with a warning (Forgejo's `warning`): green to look at, but not to a gate that counts only success.
  const warned = checks.filter((one) => one.state === 'SUCCESS' && one.warning);
  return { state, checks, failed, pending, warned };
}

/** A branch name in a URL path: each segment encoded, the slashes kept — `feature/x` is one branch, not two segments. */
function branchPath(name) {
  return String(name ?? '').split('/').map(encodeURIComponent).join('/');
}

/** Bitbucket's branch pattern (`release/*`, `main`) against a branch name. */
function globMatches(pattern, branch) {
  const source = String(pattern ?? '').split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(String(branch ?? ''));
}

/**
 * What a target branch demands before anything merges into it, the same for
 * every forge, or null when the forge would not say (the token may not read
 * the protection): approvals, checks that must pass, whether this token may
 * merge at all, and whether the forge enforces it or only warns.
 */
function shapeMergeRules({ requiredApprovals = 0, requiredChecks = [], checksRequired = false, canMerge = null, blockOnChangesRequested = null, enforced = true, requireUpToDate = null, blockOnReviewRequests = null, ignoreStaleApprovals = null } = {}) {
  const shaped = {
    requiredApprovals: Math.max(0, Number(requiredApprovals) || 0),
    requiredChecks: [...new Set((requiredChecks ?? []).filter(Boolean).map(String))],
    checksRequired: Boolean(checksRequired) || (requiredChecks ?? []).length > 0,
    canMerge: typeof canMerge === 'boolean' ? canMerge : null,
    blockOnChangesRequested: typeof blockOnChangesRequested === 'boolean' ? blockOnChangesRequested : null,
    enforced: Boolean(enforced),
  };
  /*
   * Only where a forge says them (Forgejo's protection, which takes an admin
   * to read; GitHub's strict checks): absent means "not known", never "no".
   * requireUpToDate — the branch must contain the target's tip;
   * blockOnReviewRequests — an open official review request holds it;
   * ignoreStaleApprovals — an approval of an older head does not count.
   */
  if (typeof requireUpToDate === 'boolean') shaped.requireUpToDate = requireUpToDate;
  if (typeof blockOnReviewRequests === 'boolean') shaped.blockOnReviewRequests = blockOnReviewRequests;
  if (typeof ignoreStaleApprovals === 'boolean') shaped.ignoreStaleApprovals = ignoreStaleApprovals;
  return shaped;
}

/** For how long a server that did not answer a whole request, retries and all, is taken to be down. */
const DOWN_MS = 45_000;

class Forge {
  /**
   * @param {object} deps
   * @param {typeof fetch} deps.fetch
   * @param {(ms: number) => Promise<void>} [deps.sleep]
   */
  constructor({ fetch, sleep, random, redirectOf } = {}) {
    this.fetch = fetch ?? globalThis.fetch;
    /*
     * Where a request is redirected to, without following it: Electron's
     * `net.fetch` throws on `redirect: 'manual'` instead of handing the 3xx
     * back, so the app supplies this (net.request) for `download`.
     */
    this.redirectOf = redirectOf ?? null;
    this.sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = random ?? Math.random;
    /** Forgejo's reads kept across its adapters, which are made per call: a review's comments, a repository's pull requests by branch. */
    this.reviewComments = new Map();
    this.branchLists = new Map();
    this.ownDomains = new Map();
    /** Servers that did not answer a moment ago, by host: `{ until, said }`. */
    this.down = new Map();
    this.now = () => Date.now();
  }

  /**
   * One request with the retry rules. Returns `{status, body, headers}` for a 2xx
   * (or a 304 when `conditional`), and throws a `ForgeError` otherwise.
   */
  async send(url, { method = 'GET', headers = {}, body, idempotent = method === 'GET', attempts = 10, context = '', conditional = false, backoff, retry401 = true, redirect } = {}) {
    let lastStatus = 0;
    let lastBody = '';
    /*
     * A server that did not answer a whole request, retries and all, is not
     * put through them again for the next repository on it: thirty
     * repositories on one server that was down meant hours for one round of
     * the watch, with everything on other servers waiting behind it. For a
     * short while every read of that server fails at once with what it said.
     */
    let host = '';
    try { host = new URL(url).host; } catch { /* not an address: the fetch will say so */ }
    const known = this.down.get(host);
    if (known && idempotent) {
      if (known.until > this.now()) throw new ForgeError(`${context ? `[${context}] ` : ''}${known.said}`, 0, '');
      this.down.delete(host);
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
      let response;
      try {
        response = await this.fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
          signal: AbortSignal.timeout(30000),
          ...(redirect ? { redirect } : {}),
        });
      } catch (error) {
        // The network itself failed. Safe to retry only when nothing could have happened on the other side.
        lastStatus = 0;
        // Node's fetch says only "fetch failed": the reason is in its cause.
        const code = error?.cause?.code || error?.cause?.message || '';
        lastBody = `${String(error?.message ?? error)}${code && !String(error?.message ?? '').includes(code) ? ` (${code})` : ''}`;
        // A name that does not resolve or a certificate that is not trusted does not heal in a minute: one more try, then say so.
        const lasting = unreachableForGood(lastBody);
        if (!idempotent || attempt === attempts - 1 || (lasting && attempt >= 1)) break;
        await this.sleep(retryDelay(attempt, this.random));
        continue;
      }
      if (host) this.down.delete(host);
      const text = await response.text();
      if ((response.status >= 200 && response.status < 300) || (conditional && response.status === 304)) {
        return { status: response.status, body: text, headers: response.headers };
      }
      lastStatus = response.status;
      lastBody = text;
      if (!isRetryable(lastStatus, lastBody, idempotent || conditional, retry401)) {
        throw new ForgeError(describe(context, lastStatus, lastBody, 0, retry401), lastStatus, lastBody);
      }
      if (attempt === attempts - 1) break;
      await this.sleep(backoff ? backoff(attempt) : retryDelay(attempt, this.random));
    }
    // It never answered, through every retry: the next reads of that server are not made to wait through them again.
    if (!lastStatus && idempotent && host) this.down.set(host, { until: this.now() + DOWN_MS, said: lastBody });
    throw new ForgeError(
      lastStatus ? describe(context, lastStatus, lastBody, attempts, retry401) : `${context ? `[${context}] ` : ''}${lastBody}`,
      lastStatus,
      lastStatus ? lastBody : '',
    );
  }

  /**
   * A file a forge hands out through a redirect — a build log: GitHub sends
   * the job log, Bitbucket a step log, to a storage host elsewhere. Asked
   * with the token; the redirect is never followed with it, because the
   * fetch this runs on (Electron's) forwards `Authorization` to whatever
   * host it is redirected to. Same origin keeps the headers; any other host
   * is asked bare (the link it is given carries its own signature). Text,
   * or null when the redirect cannot be read; throws a `ForgeError` like
   * `send` for a refusal.
   */
  async download(url, { headers = {}, context = '', hops = 3 } = {}) {
    const fail = (status, body) => new ForgeError(describe(context, status, body, 0, false), status, body);
    let location = null;
    try {
      const response = await this.fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(30000), redirect: 'manual' });
      if (response.status >= 300 && response.status < 400) {
        location = response.headers?.get?.('location') ?? null;
        if (!location) return null;
      } else {
        const text = await response.text();
        if (response.status >= 200 && response.status < 300) return text;
        throw fail(response.status, text);
      }
    } catch (error) {
      if (error instanceof ForgeError) throw error;
      if (!/redirect was cancelled/i.test(String(error?.message ?? error))) throw new ForgeError(`${context ? `[${context}] ` : ''}${String(error?.message ?? error)}`, 0, '');
      location = this.redirectOf ? await Promise.resolve(this.redirectOf(url, headers)).catch(() => null) : null;
      if (!location) return null;
    }
    let next;
    try {
      next = new URL(location, url);
    } catch {
      return null;
    }
    if (!['https:', 'http:'].includes(next.protocol) || hops <= 0) return null;
    if (next.origin === new URL(url).origin) return this.download(next.href, { headers, context, hops: hops - 1 });
    // Another host: nothing of ours goes with it — no token, no cookie.
    const response = await this.fetch(next.href, { method: 'GET', headers: { Accept: '*/*' }, credentials: 'omit', signal: AbortSignal.timeout(60000) });
    const text = await response.text();
    if (response.status >= 200 && response.status < 300) return text;
    throw fail(response.status, text);
  }

  of(repo) {
    if (repo.provider === 'GITHUB') return new GitHub(this, repo);
    if (repo.provider === 'BITBUCKET') return new Bitbucket(this, repo);
    if (repo.provider === 'FORGEJO') return new Forgejo(this, repo);
    throw new ForgeError(`Unknown provider: ${repo.provider}`);
  }
}

class Bitbucket {
  constructor(forge, repo) {
    this.forge = forge;
    this.repo = repo;
    this.base = `${BITBUCKET_API}/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.slug)}`;
    this.context = `${repo.name} · ${repo.owner}/${repo.slug}`;
  }

  headers(extra = {}) {
    const headers = { Accept: 'application/json', ...extra };
    if (this.repo.token) headers.Authorization = `Bearer ${this.repo.token}`;
    return headers;
  }

  async json(url, options = {}) {
    const response = await this.forge.send(url, { headers: this.headers(options.body ? { 'Content-Type': 'application/json' } : {}), context: this.context, ...options });
    return response.body ? lenientParse(response.body) : {};
  }

  async paged(url, maxPages = 20) {
    const out = [];
    let next = url;
    let page = 0;
    while (next && page < maxPages) {
      const object = await this.json(next);
      out.push(...(Array.isArray(object.values) ? object.values : []));
      next = object.next ?? null;
      page++;
    }
    return out;
  }

  static state(value) {
    const state = String(value ?? '').toUpperCase();
    if (state === 'OPEN' || state === 'MERGED') return state;
    // SUPERSEDED and anything unknown read as declined: it is not open, and "merged" would be a happy ending that did not happen.
    return 'DECLINED';
  }

  toPr(pr) {
    if (pr?.id === undefined || pr?.id === null) return null;
    const participants = Array.isArray(pr.participants) ? pr.participants : [];
    const withState = (state) => participants.filter((p) => (p.state ?? null) === state).map((p) => p.user?.display_name).filter(Boolean);
    return {
      id: Number(pr.id),
      title: pr.title ?? '(untitled)',
      author: pr.author?.display_name ?? '?',
      sourceBranch: forkBranch(pr.source?.repository?.full_name, pr.destination?.repository?.full_name, pr.source?.branch?.name),
      targetBranch: pr.destination?.branch?.name ?? '?',
      headSha: pr.source?.commit?.hash ?? '',
      // The target's tip as Bitbucket last saw it (short): with no "does it merge" field, the one sign the target moved.
      targetSha: pr.destination?.commit?.hash ?? '',
      commentCount: Number(pr.comment_count ?? 0),
      updatedOn: trimDate(pr.updated_on),
      createdOn: trimDate(pr.created_on),
      state: Bitbucket.state(pr.state),
      url: pr.links?.html?.href ?? '',
      // Bitbucket has no draft flag; the skip rules look at the title instead.
      isDraft: false,
      approvedBy: withState('approved'),
      changesRequestedBy: withState('changes_requested'),
      participantsIdle: withState(null),
      description: pr.description ?? '',
      // What the merge put on the target, once merged: its build is the target's build after it.
      mergeCommit: Bitbucket.state(pr.state) === 'MERGED' ? pr.merge_commit?.hash ?? null : null,
    };
  }

  /**
   * Open PRs, conditionally. The ETag is only worth sending when the answer fits
   * on one page: with more pages a 304 on the first says nothing about the rest.
   */
  async listOpen({ etag } = {}) {
    const url = `${this.base}/pullrequests?state=OPEN&pagelen=50`;
    const headers = this.headers(etag ? { 'If-None-Match': etag } : {});
    const response = await this.forge.send(url, { headers, context: this.context, conditional: true });
    if (response.status === 304) return { prs: [], etag, notModified: true };
    const object = lenientParse(response.body);
    if (object.next) return { prs: (await this.paged(url)).map((pr) => this.toPr(pr)).filter(Boolean), etag: null, notModified: false };
    return {
      prs: (object.values ?? []).map((pr) => this.toPr(pr)).filter(Boolean),
      etag: response.headers?.get?.('etag') ?? null,
      notModified: false,
    };
  }

  async search(states, maxPages = 3) {
    if (!states.length) return [];
    const filter = states.map((state) => `state=${state}`).join('&');
    return (await this.paged(`${this.base}/pullrequests?${filter}&pagelen=50`, maxPages)).map((pr) => this.toPr(pr)).filter(Boolean);
  }

  /** Every PR a branch opened, in any state: Bitbucket filters by source branch server-side. */
  async forBranch(branch) {
    const q = encodeURIComponent(`source.branch.name="${String(branch).replace(/"/g, '\\"')}"`);
    const url = `${this.base}/pullrequests?q=${q}&state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&pagelen=50`;
    return (await this.paged(url, 2)).map((pr) => this.toPr(pr)).filter(Boolean);
  }

  /** Only this call returns `participants[].state` — approvals live here. */
  async get(prId) {
    return this.toPr(await this.json(`${this.base}/pullrequests/${prId}`));
  }

  async comments(prId) {
    const values = await this.paged(`${this.base}/pullrequests/${prId}/comments?pagelen=100`);
    return values.map((comment) => ({
      commentId: String(comment.id ?? ''),
      author: comment.user?.display_name ?? '?',
      body: comment.content?.raw ?? '',
      inlinePath: comment.inline?.path ?? null,
      inlineLine: comment.inline ? (comment.inline.to ?? comment.inline.from ?? null) : null,
      deleted: comment.deleted === true,
      createdOn: String(comment.created_on ?? ''),
      parentId: comment.parent?.id !== undefined && comment.parent?.id !== null ? String(comment.parent.id) : null,
    }));
  }

  posted(object, prId) {
    const id = String(object.id ?? '');
    return { id, url: `https://bitbucket.org/${this.repo.owner}/${this.repo.slug}/pull-requests/${prId}#comment-${id}` };
  }

  async comment(prId, body) {
    return this.posted(await this.json(`${this.base}/pullrequests/${prId}/comments`, { method: 'POST', body: { content: { raw: body } }, idempotent: false }), prId);
  }

  async reply(prId, parentId, body) {
    const payload = { content: { raw: body }, parent: { id: Number(parentId) || 0 } };
    return this.posted(await this.json(`${this.base}/pullrequests/${prId}/comments`, { method: 'POST', body: payload, idempotent: false }), prId);
  }

  /** A null line has no anchor: it goes as a general comment that names the file. */
  async inline(prId, body, path, line) {
    if (line === null || line === undefined) return this.comment(prId, `\`${path}\`\n\n${body}`);
    const payload = { content: { raw: body }, inline: { path, to: Number(line) } };
    return this.posted(await this.json(`${this.base}/pullrequests/${prId}/comments`, { method: 'POST', body: payload, idempotent: false }), prId);
  }

  /** A PR's commits as the provider keeps them — there even after its branch was merged and deleted. */
  async commits(prId) {
    const values = await this.paged(`${this.base}/pullrequests/${prId}/commits?pagelen=100`, 5);
    return values.map((commit) => ({
      sha: String(commit.hash ?? ''),
      author: commit.author?.user?.display_name ?? String(commit.author?.raw ?? '?').replace(/\s*<.*>$/, ''),
      date: String(commit.date ?? ''),
      subject: String(commit.message ?? '').split('\n')[0],
      body: String(commit.message ?? '').split('\n').slice(1).join('\n').trim(),
    }));
  }

  async approve(prId) {
    await this.json(`${this.base}/pullrequests/${prId}/approve`, { method: 'POST', idempotent: false });
  }

  async unapprove(prId) {
    await this.json(`${this.base}/pullrequests/${prId}/approve`, { method: 'DELETE', idempotent: false });
  }

  async requestChanges(prId) {
    await this.json(`${this.base}/pullrequests/${prId}/request-changes`, { method: 'POST', idempotent: false });
  }

  async undoRequestChanges(prId) {
    await this.json(`${this.base}/pullrequests/${prId}/request-changes`, { method: 'DELETE', idempotent: false });
  }

  async decline(prId, reason) {
    if (reason && reason.trim()) await this.comment(prId, reason);
    await this.json(`${this.base}/pullrequests/${prId}/decline`, { method: 'POST', idempotent: false });
  }

  /**
   * Merges, or says why not with a reason (`error.reason`) the panel can act on.
   *
   * A merge that takes Bitbucket long answers 202 and goes on in the
   * background: reading that as merged marked pull requests merged that then
   * failed. Its task is asked after until it says, and one that has not said
   * in a minute is reported as still going — not as done.
   */
  async merge(prId, { message, closeSourceBranch, strategy }) {
    const merge_strategy = { MERGE_COMMIT: 'merge_commit', SQUASH: 'squash', FAST_FORWARD: 'fast_forward' }[strategy] ?? 'merge_commit';
    let response;
    try {
      response = await this.forge.send(`${this.base}/pullrequests/${prId}/merge`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        context: this.context,
        body: { message, close_source_branch: Boolean(closeSourceBranch), merge_strategy },
        idempotent: false,
      });
    } catch (error) {
      throw refused('BITBUCKET', error);
    }
    let object = response.body ? lenientParse(response.body) : {};
    if (response.status === 202) {
      const location = response.headers?.get?.('location') ?? object.links?.self?.href ?? '';
      // The token goes only where it always goes.
      if (!String(location).startsWith(`${BITBUCKET_API}/`)) throw Object.assign(new ForgeError('Bitbucket is still merging it in the background. Refresh in a minute to see whether it went in.'), { reason: 'busy' });
      for (let attempt = 0; ; attempt++) {
        const task = await this.json(location);
        const status = String(task.task_status ?? '').toUpperCase();
        if (status === 'SUCCESS') {
          object = task.merge_result ?? {};
          break;
        }
        if (status && status !== 'PENDING') throw refused('BITBUCKET', new ForgeError(`Bitbucket's merge ended ${status}`, 400, JSON.stringify(task)));
        if (attempt >= 30) throw Object.assign(new ForgeError('Bitbucket is still merging it in the background. Refresh in a minute to see whether it went in.'), { reason: 'busy' });
        await this.forge.sleep(2000);
      }
    }
    return object.links?.html?.href ?? object.merge_commit?.hash ?? '';
  }

  /** The builds reported on a commit, newest per key. */
  async checks(sha) {
    if (!sha) return summarizeChecks([]);
    const values = await this.paged(`${this.base}/commit/${encodeURIComponent(sha)}/statuses?pagelen=100`, 3);
    const byKey = new Map();
    for (const one of values) {
      const key = one.key ?? one.name;
      const had = byKey.get(key);
      if (!had || String(one.updated_on ?? '') > String(had.updated_on ?? '')) byKey.set(key, one);
    }
    const state = (value) => ({ SUCCESSFUL: 'SUCCESS', FAILED: 'FAILED', STOPPED: 'FAILED', INPROGRESS: 'PENDING' })[String(value ?? '').toUpperCase()] ?? 'PENDING';
    return summarizeChecks([...byKey.values()].map((one) => ({ name: one.name || one.key, state: state(one.state), url: one.url ?? '' })));
  }

  /**
   * The log of a failed Bitbucket Pipelines run, for "Fix the build": the
   * build number from the status link (`…/pipelines/results/N` or the old
   * `…/addon/pipelines/home#!/results/N`), only for this repository on
   * bitbucket.org; then its failed steps' logs (the first three, joined).
   * Null for anything else — Jenkins or another CI reporting here — and
   * when any of it cannot be read: the link is still there.
   */
  async checkLog(check) {
    let link;
    try {
      link = new URL(String(check?.url ?? ''));
    } catch {
      return null;
    }
    if (link.hostname !== 'bitbucket.org') return null;
    const own = `/${this.repo.owner}/${this.repo.slug}/`.toLowerCase();
    if (!decodeURIComponent(link.pathname).toLowerCase().startsWith(own)) return null;
    const found = /\/pipelines\/results\/(\d+)/.exec(link.pathname) ?? /^#!\/results\/(\d+)/.exec(link.hash);
    if (!found) return null;
    try {
      const run = await this.json(`${this.base}/pipelines/${found[1]}`, { attempts: 2 });
      if (!run?.uuid) return null;
      const id = encodeURIComponent(run.uuid);
      const steps = await this.paged(`${this.base}/pipelines/${id}/steps/?pagelen=100`, 2);
      const failed = steps.filter((step) => ['FAILED', 'ERROR'].includes(String(step.state?.result?.name ?? '').toUpperCase())).slice(0, 3);
      const logs = [];
      for (const step of failed) {
        // Bitbucket may send the log from another host: `download` never takes the token there.
        const body = await this.forge.download(`${this.base}/pipelines/${id}/steps/${encodeURIComponent(step.uuid)}/log`, { headers: this.headers({ Accept: 'application/octet-stream' }), context: this.context });
        if (body) logs.push(failed.length > 1 ? `--- step ${step.name ?? step.uuid} ---\n${body}` : body);
      }
      return logs.join('\n') || null;
    } catch {
      return null;
    }
  }

  /**
   * The branch restrictions that match a target branch. Reading them takes
   * admin rights on the repository, so most tokens get null here and the
   * refusal is learned at the merge. Without `enforce_merge_checks` (a paid
   * plan) Bitbucket shows these as merge checks and merges anyway: said so,
   * so a warning is not taken for a wall. A branch named by the branching
   * model (`branch_type`) is not matched: which branch that is lives elsewhere.
   */
  async mergeRules(branch) {
    let values;
    try {
      values = await this.paged(`${this.base}/branch-restrictions?pagelen=100`, 3);
    } catch {
      return null;
    }
    const mine = values.filter((one) => (one.branch_match_kind ?? 'glob') === 'glob' && globMatches(one.pattern, branch));
    const most = (...kinds) => Math.max(0, ...mine.filter((one) => kinds.includes(one.kind)).map((one) => Number(one.value) || 0));
    const has = (kind) => mine.some((one) => one.kind === kind);
    return shapeMergeRules({
      requiredApprovals: most('require_approvals_to_merge', 'require_default_reviewer_approvals_to_merge'),
      checksRequired: most('require_passing_builds_to_merge') > 0 || has('require_passing_builds_to_merge'),
      blockOnChangesRequested: has('require_no_changes_requested') ? true : null,
      enforced: values.some((one) => one.kind === 'enforce_merge_checks' && globMatches(one.pattern, branch)),
    });
  }

  /** A new pull request from a branch already pushed. Not retried: a second POST is a second pull request. */
  async createPr({ title, description, source, destination }) {
    const object = await this.json(`${this.base}/pullrequests`, {
      method: 'POST',
      body: { title, description, source: { branch: { name: source } }, destination: { branch: { name: destination } }, close_source_branch: true },
      idempotent: false,
    });
    return { id: Number(object.id), url: object.links?.html?.href ?? '' };
  }
}

class GitHub {
  constructor(forge, repo) {
    this.forge = forge;
    this.repo = repo;
    this.base = `${GITHUB_API}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.slug)}`;
    this.context = `${repo.name} · ${repo.owner}/${repo.slug}`;
  }

  headers(extra = {}) {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...extra };
    if (this.repo.token) headers.Authorization = `Bearer ${this.repo.token}`;
    return headers;
  }

  async json(url, options = {}) {
    const response = await this.forge.send(url, { headers: this.headers(options.body ? { 'Content-Type': 'application/json' } : {}), context: this.context, retry401: false, ...options });
    return response.body ? lenientParse(response.body) : {};
  }

  /** GitHub pages by the Link header, and backs off from a second. */
  async paged(url, maxPages = 20) {
    const out = [];
    let next = url;
    let page = 0;
    while (next && page < maxPages) {
      const response = await this.forge.send(next, {
        headers: this.headers(),
        context: this.context,
        attempts: 7,
        retry401: false,
        backoff: (attempt) => Math.min(20000, 1000 * 2 ** attempt) + Math.floor(this.forge.random() * 400),
      });
      const value = lenientParse(response.body);
      if (Array.isArray(value)) out.push(...value);
      next = nextLink(response.headers?.get?.('link'));
      page++;
    }
    return out;
  }

  toPr(pr) {
    if (pr?.number === undefined || pr?.number === null) return null;
    const state = pr.merged_at || pr.merged ? 'MERGED' : pr.state === 'closed' ? 'DECLINED' : 'OPEN';
    return {
      id: Number(pr.number),
      title: pr.title ?? '(untitled)',
      author: pr.user?.login ?? '?',
      sourceBranch: forkBranch(pr.head?.repo?.full_name, pr.base?.repo?.full_name, pr.head?.ref, Boolean(pr.head)),
      targetBranch: pr.base?.ref ?? '?',
      headSha: pr.head?.sha ?? '',
      targetSha: pr.base?.sha ?? '',
      commentCount: Number(pr.comments ?? 0),
      updatedOn: trimDate(pr.updated_at),
      createdOn: trimDate(pr.created_at),
      state,
      url: pr.html_url ?? '',
      isDraft: pr.draft === true,
      approvedBy: [],
      changesRequestedBy: [],
      participantsIdle: [],
      description: pr.body ?? '',
      // Only the single-PR read has it: `blocked` (protection), `behind`, `dirty`, `clean`, `unstable`, `unknown`.
      mergeableState: pr.mergeable_state ?? null,
      // GitHub's own "does it merge" (single read only; null while it works it out, and on lists): set beside the clone's merge.
      forgeMergeable: pr.mergeable_state === 'dirty' ? 'conflicts' : pr.mergeable === true ? 'clean' : null,
      // Behind, as GitHub says it only when the branch's protection wants it up to date; otherwise not known.
      behindTarget: pr.mergeable_state === 'behind' ? true : null,
      mergeCommit: state === 'MERGED' ? pr.merge_commit_sha ?? null : null,
    };
  }

  async listOpen() {
    return { prs: (await this.paged(`${this.base}/pulls?state=open&per_page=50`)).map((pr) => this.toPr(pr)).filter(Boolean), etag: null, notModified: false };
  }

  async search(states, maxPages = 3) {
    if (!states.length) return [];
    const api = states.length === 1 && states[0] === 'OPEN' ? 'open' : states.includes('OPEN') ? 'all' : 'closed';
    const found = (await this.paged(`${this.base}/pulls?state=${api}&per_page=50&sort=updated&direction=desc`, maxPages)).map((pr) => this.toPr(pr)).filter(Boolean);
    return found.filter((pr) => states.includes(pr.state));
  }

  /** Every PR a branch opened, in any state. GitHub wants the head as owner:branch. */
  async forBranch(branch) {
    const head = encodeURIComponent(`${this.repo.owner}:${branch}`);
    return (await this.paged(`${this.base}/pulls?state=all&head=${head}&per_page=50`, 2)).map((pr) => this.toPr(pr)).filter(Boolean);
  }

  /**
   * One PR with its stances. The original app never read these for GitHub, so
   * a per-PR refresh reported every GitHub PR as open with nobody approving; the
   * reviews endpoint says who stands where, latest review per person winning.
   */
  async get(prId) {
    const pr = this.toPr(await this.json(`${this.base}/pulls/${prId}`));
    if (!pr) return null;
    try {
      const reviews = await this.paged(`${this.base}/pulls/${prId}/reviews?per_page=100`, 5);
      const latest = new Map();
      for (const review of reviews) {
        const login = review.user?.login;
        if (!login || review.state === 'COMMENTED' || review.state === 'PENDING') continue;
        latest.set(login, review.state);
      }
      pr.approvedBy = [...latest].filter(([, state]) => state === 'APPROVED').map(([login]) => login);
      pr.changesRequestedBy = [...latest].filter(([, state]) => state === 'CHANGES_REQUESTED').map(([login]) => login);
    } catch {
      // Stances are a nicety on top of the PR; the PR itself was read. Unknown is
      // not "nobody": the stored stances stay as they were.
      pr.stancesUnknown = true;
    }
    return pr;
  }

  /** General and inline comments, merged by time. Ids are prefixed so the two kinds never collide. */
  async comments(prId) {
    const general = (await this.paged(`${this.base}/issues/${prId}/comments?per_page=100`)).map((comment) => ({
      commentId: `ic-${comment.id}`,
      author: comment.user?.login ?? '?',
      body: comment.body ?? '',
      inlinePath: null,
      inlineLine: null,
      deleted: false,
      createdOn: String(comment.created_at ?? ''),
      parentId: null,
    }));
    const inline = (await this.paged(`${this.base}/pulls/${prId}/comments?per_page=100`)).map((comment) => ({
      commentId: `rc-${comment.id}`,
      author: comment.user?.login ?? '?',
      body: comment.body ?? '',
      inlinePath: comment.path ?? null,
      inlineLine: comment.line ?? comment.original_line ?? null,
      deleted: false,
      createdOn: String(comment.created_at ?? ''),
      parentId: comment.in_reply_to_id ? `rc-${comment.in_reply_to_id}` : null,
    }));
    return [...general, ...inline].sort((a, b) => a.createdOn.localeCompare(b.createdOn));
  }

  /** Oldest first on GitHub; newest first everywhere else in the app, so it is turned round. */
  async commits(prId) {
    const values = await this.paged(`${this.base}/pulls/${prId}/commits?per_page=100`, 5);
    return values
      .map((commit) => ({
        sha: String(commit.sha ?? ''),
        author: commit.commit?.author?.name ?? commit.author?.login ?? '?',
        date: String(commit.commit?.author?.date ?? ''),
        committed: commit.commit?.committer?.date ?? null,
        subject: String(commit.commit?.message ?? '').split('\n')[0],
        body: String(commit.commit?.message ?? '').split('\n').slice(1).join('\n').trim(),
      }))
      .reverse();
  }

  async comment(prId, body) {
    const object = await this.json(`${this.base}/issues/${prId}/comments`, { method: 'POST', body: { body }, idempotent: false });
    return { id: `ic-${object.id}`, url: object.html_url ?? '' };
  }

  /**
   * A reply hangs from a review comment. A general comment has no thread on
   * GitHub, so answering one is a new general comment quoting it.
   */
  async reply(prId, parentId, body) {
    const id = String(parentId);
    if (id.startsWith('rc-')) {
      const object = await this.json(`${this.base}/pulls/${prId}/comments/${id.slice(3)}/replies`, { method: 'POST', body: { body }, idempotent: false });
      return { id: `rc-${object.id}`, url: object.html_url ?? '' };
    }
    return this.comment(prId, body);
  }

  async inline(prId, body, path, line, headSha) {
    if (line === null || line === undefined) return this.comment(prId, `\`${path}\`\n\n${body}`);
    const object = await this.json(`${this.base}/pulls/${prId}/comments`, {
      method: 'POST',
      body: { body, commit_id: headSha, path, side: 'RIGHT', line: Number(line) },
      idempotent: false,
    });
    return { id: `rc-${object.id}`, url: object.html_url ?? '' };
  }

  async review(prId, event, body) {
    await this.json(`${this.base}/pulls/${prId}/reviews`, { method: 'POST', body: body ? { event, body } : { event }, idempotent: false });
  }

  approve(prId) {
    return this.review(prId, 'APPROVE');
  }

  /**
   * GitHub withdraws a review by dismissing it: the token's own latest review in
   * that state. A comment review would not replace it — GitHub goes on counting
   * the approval — so when dismissing is not allowed this says so and fails.
   */
  async withdraw(prId, state) {
    const me = (await this.json(`${GITHUB_API}/user`)).login;
    const reviews = await this.paged(`${this.base}/pulls/${prId}/reviews?per_page=100`, 5);
    const ours = reviews.filter((review) => review.user?.login === me && review.state === state).pop();
    if (!ours) throw new ForgeError(`There is no ${state === 'APPROVED' ? 'approval' : 'change request'} of yours on PR #${prId} to withdraw.`);
    try {
      await this.json(`${this.base}/pulls/${prId}/reviews/${ours.id}/dismissals`, { method: 'PUT', body: { message: 'Withdrawn.' }, idempotent: true });
    } catch (error) {
      throw new ForgeError(`GitHub did not let this token dismiss the review (it needs write access to the repository): ${error.message}`, error.status);
    }
  }

  unapprove(prId) {
    return this.withdraw(prId, 'APPROVED');
  }

  requestChanges(prId) {
    return this.review(prId, 'REQUEST_CHANGES', 'Hay cambios pedidos en los comentarios.');
  }

  undoRequestChanges(prId) {
    return this.withdraw(prId, 'CHANGES_REQUESTED');
  }

  async decline(prId, reason) {
    if (reason && reason.trim()) await this.comment(prId, reason);
    await this.json(`${this.base}/pulls/${prId}`, { method: 'PATCH', body: { state: 'closed' }, idempotent: false });
  }

  /**
   * Merges exactly the head that was reviewed (`sha`): a push after the
   * review is a 409, never a merge of commits nobody looked at.
   *
   * GitHub's refusal is often only "Pull Request is not mergeable"; its
   * `mergeable_state` then says which of the reasons it is.
   */
  async merge(prId, { message, strategy, headSha, closeSourceBranch }) {
    const merge_method = { MERGE_COMMIT: 'merge', SQUASH: 'squash', FAST_FORWARD: 'rebase' }[strategy] ?? 'merge';
    const [title, ...rest] = String(message ?? '').split('\n');
    try {
      const object = await this.json(`${this.base}/pulls/${prId}/merge`, {
        method: 'PUT',
        body: { commit_title: title, commit_message: rest.join('\n').trim(), merge_method, ...(headSha ? { sha: headSha } : {}) },
        idempotent: false,
      });
      if (closeSourceBranch) await this.deleteMergedBranch(prId);
      return object.sha ?? '';
    } catch (error) {
      const why = refused('GITHUB', error);
      if (why.reason !== 'unknown' || error.status !== 405) throw why;
      const pr = await this.json(`${this.base}/pulls/${prId}`).catch(() => null);
      const known = {
        dirty: ['conflicts', 'It does not merge cleanly into the target. Resolve the conflicts on the branch first.'],
        blocked: ['blocked', "The branch's protection blocks it: a required approval or a required check is missing. Look at the pull request on GitHub to see which."],
        behind: ['behind', 'The branch is behind its target and the target requires it to be up to date. The target has to be merged into the branch first.'],
        draft: ['draft', 'It is still a draft. The author marks it ready for review, then it can merge.'],
        unknown: ['busy', 'GitHub is still working out whether it merges. Try again in a minute.'],
      }[pr?.mergeable_state];
      if (known) Object.assign(why, { reason: known[0], message: `${known[1]} GitHub said: "${forgeSaid(error.body) || 'not mergeable'}"` });
      throw why;
    }
  }

  /**
   * Bring the target into the pull request's branch, GitHub's "Update
   * branch": a merge commit, only onto the head that was read
   * (`expected_head_sha` — a push meanwhile is refused, not merged over).
   * The REST API only merges; a rebase is refused here rather than done as
   * something else. 202: GitHub does it in the background, so the new head
   * comes a moment later. Not retried: a second call is a second merge.
   */
  async updateBranch(prId, { headSha, style = 'merge' } = {}) {
    if (style === 'rebase') throw Object.assign(new ForgeError('GitHub only updates a branch from here by merging the target into it; rebase it on GitHub, or locally.', 0, ''), { reason: 'strategy' });
    try {
      await this.forge.send(`${this.base}/pulls/${prId}/update-branch`, {
        method: 'PUT',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: headSha ? { expected_head_sha: headSha } : {},
        context: this.context,
        retry401: false,
        idempotent: false,
        attempts: 1,
      });
    } catch (error) {
      throw updateRefusal('GITHUB', error);
    }
    return { style: 'merge', pending: true };
  }

  /**
   * GitHub's merge has no "close the source branch" of its own (Bitbucket's
   * and Forgejo's do), so the branch is deleted after it — the box on the
   * merge form was ticked and nothing happened. Only a branch of this same
   * repository and never its default one: a fork's `main` has the same name
   * as ours. Best effort: the merge has happened, and a branch the repository
   * already deletes on merge answers 422, which is the same outcome.
   */
  async deleteMergedBranch(prId) {
    try {
      const pr = await this.json(`${this.base}/pulls/${prId}`);
      const ref = pr?.head?.ref;
      const ours = pr?.head?.repo?.full_name && pr.head.repo.full_name === pr?.base?.repo?.full_name;
      if (!ref || !ours || ref === pr.base?.repo?.default_branch || ref === pr.base?.ref) return false;
      const path = String(ref).split('/').map(encodeURIComponent).join('/');
      await this.forge.send(`${this.base}/git/refs/heads/${path}`, { method: 'DELETE', headers: this.headers(), context: this.context, retry401: false, idempotent: true, attempts: 3 });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Both kinds GitHub has: the old statuses and the check runs Actions reports.
   * A fine-grained token without the Checks permission gets 403 on the runs:
   * a red or running status it can read is still the build's answer, not
   * "unknown". Green from half of it is not said — the other half may be red.
   */
  async checks(sha) {
    if (!sha) return summarizeChecks([]);
    const ref = encodeURIComponent(sha);
    const [status, run] = await Promise.allSettled([this.json(`${this.base}/commits/${ref}/status`), this.json(`${this.base}/commits/${ref}/check-runs?per_page=100`)]);
    if (status.status === 'rejected' && run.status === 'rejected') throw status.reason;
    const combined = status.status === 'fulfilled' ? status.value ?? {} : {};
    const runs = run.status === 'fulfilled' ? run.value ?? {} : {};
    const statusState = (value) => ({ success: 'SUCCESS', failure: 'FAILED', error: 'FAILED' })[value] ?? 'PENDING';
    const runState = (run) => (run.status !== 'completed' ? 'PENDING' : ['success', 'neutral', 'skipped'].includes(run.conclusion) ? 'SUCCESS' : 'FAILED');
    const summary = summarizeChecks([
      ...(combined.statuses ?? []).map((one) => ({ name: one.context, state: statusState(one.state), url: one.target_url ?? '' })),
      // An Actions run is a job whose log can be read (`checkLog`); any other app's run only links to itself.
      ...(runs.check_runs ?? []).map((run) => ({ name: run.name, state: runState(run), url: run.html_url ?? '', ...(GitHub.actionsJob(run) ? { jobId: GitHub.actionsJob(run) } : {}) })),
    ]);
    if ((status.status === 'rejected' || run.status === 'rejected') && !['FAILED', 'PENDING'].includes(summary.state)) throw (status.reason ?? run.reason);
    return summary;
  }

  /** The Actions job a check run is, when it is one: its id is the job's. */
  static actionsJob(run) {
    if (!run?.id) return null;
    if (run.app?.slug === 'github-actions' || /\/actions\/runs\/\d+\/job\/\d+/.test(String(run.html_url ?? ''))) return String(run.id);
    return null;
  }

  /**
   * The log of a failed Actions job, as text, for "Fix the build". GitHub
   * answers with a redirect to a short-lived download on another host,
   * followed by `download` without the token (Electron's fetch would carry
   * it there). Null for a check that is not an Actions job — its log lives
   * wherever its link goes.
   */
  async checkLog(check) {
    if (!check?.jobId) return null;
    return (await this.forge.download(`${this.base}/actions/jobs/${encodeURIComponent(check.jobId)}/logs`, { headers: this.headers(), context: this.context })) || null;
  }

  /**
   * Run a failed Actions job again (and what it needs, as GitHub decides).
   * False for a check that is not an Actions job: another app's run is
   * re-run wherever it lives. Not retried: a second POST is a second run.
   */
  async rerunCheck(check) {
    if (!check?.jobId) return false;
    await this.forge.send(`${this.base}/actions/jobs/${encodeURIComponent(check.jobId)}/rerun`, { method: 'POST', headers: this.headers(), context: this.context, idempotent: false, retry401: false, attempts: 1 });
    return true;
  }

  /**
   * What the target branch demands, from the three places GitHub keeps it:
   * the branch (anyone who reads it sees its required checks), the classic
   * protection's review rule (only an admin may read it), and the rulesets
   * that apply to it (anyone who reads the repository). The strictest wins.
   * Null when none of them answered: not knowing is not "nothing required".
   */
  async mergeRules(branch) {
    const path = branchPath(branch);
    const quiet = (url) => this.forge.send(url, { headers: this.headers(), context: this.context, attempts: 2 }).then((response) => lenientParse(response.body || 'null')).catch(() => null);
    const [info, reviews, rules] = await Promise.all([
      quiet(`${this.base}/branches/${path}`),
      quiet(`${this.base}/branches/${path}/protection/required_pull_request_reviews`),
      quiet(`${this.base}/rules/branches/${path}`),
    ]);
    if (!info && !reviews && !Array.isArray(rules)) return null;
    const ruleList = Array.isArray(rules) ? rules : [];
    const approvals = [
      Number(reviews?.required_approving_review_count ?? 0),
      ...ruleList.filter((rule) => rule.type === 'pull_request').map((rule) => Number(rule.parameters?.required_approving_review_count ?? 0)),
    ];
    const checks = [
      ...(info?.protection?.required_status_checks?.contexts ?? []),
      ...(info?.protection?.required_status_checks?.checks ?? []).map((one) => one.context),
      ...ruleList.filter((rule) => rule.type === 'required_status_checks').flatMap((rule) => (rule.parameters?.required_status_checks ?? []).map((one) => one.context)),
    ];
    // A ruleset's "branches must be up to date" is readable by anyone; the classic protection's (`strict`) only by an admin, and `mergeable_state: behind` says it then.
    const strict = ruleList.some((rule) => rule.type === 'required_status_checks' && rule.parameters?.strict_required_status_checks_policy === true);
    return shapeMergeRules({ requiredApprovals: Math.max(0, ...approvals), requiredChecks: checks, blockOnChangesRequested: reviews || ruleList.some((rule) => rule.type === 'pull_request') ? true : null, requireUpToDate: strict ? true : null });
  }

  async createPr({ title, description, source, destination }) {
    const object = await this.json(`${this.base}/pulls`, {
      method: 'POST',
      body: { title, body: description, head: source, base: destination },
      idempotent: false,
    });
    return { id: Number(object.number), url: object.html_url ?? '' };
  }
}

/**
 * Forgejo (and Gitea, which shares its API): a forge on somebody's own server,
 * so every repository names its address in `baseUrl`.
 *
 * Close to GitHub in shape, with three differences that matter here:
 * - A comment on a line is part of a review. Posting one is a review with one
 *   comment, and there is no reply endpoint: an answer is another comment on
 *   the same line, which is how Forgejo threads them on the page — so that is
 *   how they are read back, the first on a line being the one the rest answer.
 * - Its review states are APPROVED and REQUEST_CHANGES, and withdrawing one is
 *   a dismissal, which only somebody who may merge can do.
 * - It knows people's emails (they signed in through the company), which is
 *   what Teams finds them by.
 */
class Forgejo {
  constructor(forge, repo) {
    if (!repo.baseUrl) throw new ForgeError(`${repo.name} has no Forgejo address. Edit the repository and set it.`);
    this.forge = forge;
    this.repo = repo;
    this.web = String(repo.baseUrl).replace(/\/+$/, '');
    this.api = `${this.web}/api/v1`;
    this.base = `${this.api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.slug)}`;
    this.context = `${repo.name} · ${repo.owner}/${repo.slug}`;
  }

  headers(extra = {}) {
    const headers = { Accept: 'application/json', ...extra };
    if (this.repo.token) headers.Authorization = `token ${this.repo.token}`;
    return headers;
  }

  async json(url, options = {}) {
    const response = await this.forge.send(url, { headers: this.headers(options.body ? { 'Content-Type': 'application/json' } : {}), context: this.context, retry401: false, redirect: 'error', ...options });
    return response.body ? lenientParse(response.body) : {};
  }

  /**
   * Pages by the Link header, fifty at a time — the most a stock server gives.
   *
   * Only the next page's query is taken from the link, never its address: a
   * server builds it from its own configured root, which behind a proxy can
   * be `http://localhost:3000` — and the token would go there with it.
   */
  async paged(url, maxPages = 20) {
    const out = [];
    let next = `${url}${url.includes('?') ? '&' : '?'}limit=50`;
    let page = 0;
    while (next && page < maxPages) {
      const response = await this.forge.send(next, { headers: this.headers(), context: this.context, retry401: false, redirect: 'error' });
      const value = lenientParse(response.body);
      if (!Array.isArray(value)) break;
      out.push(...value);
      const link = value.length ? nextLink(response.headers?.get?.('link')) : null;
      next = link ? sameServer(next, link) : null;
      page++;
    }
    return out;
  }

  /**
   * Why the repository's pull requests answered 404, told apart by asking
   * what this token can see: the repository read fine (pull requests are
   * turned off on it), or a token that sees no private repository at all
   * (made "public only", or without repository read), or one that sees
   * private ones but not this — then the names that look like it. Null when
   * nothing more could be learnt.
   */
  async notFoundReason() {
    try {
      const info = await this.json(this.base);
      // A pull mirror (how a repository is usually brought over from Bitbucket) has no pull requests on Forgejo at all: they stay where it is mirrored from.
      if (info?.mirror) return `The repository is a mirror${info.original_url ? ` of ${String(info.original_url).replace(/\/\/[^@/]*@/, '//')}` : ''}, and Forgejo has no pull requests on a mirror: they are still opened there. Review it on that forge, or make it a regular repository (its Settings → "Convert to regular repository") once the team works on Forgejo.`;
      if (info?.has_pull_requests === false) return 'The repository is there, but its pull requests are turned off: enable them in its Settings → Units.';
      return 'The repository reads, but its pull requests do not: the token may lack read on issues and pull requests. Make one with read and write on repositories and issues.';
    } catch (error) {
      if (Number(error?.status) !== 404) return null;
    }
    let mine;
    try {
      mine = await this.paged(`${this.api}/user/repos`, 4);
    } catch {
      return null;
    }
    const hidden = mine.filter((repo) => repo?.private || repo?.internal);
    if (!hidden.length) return `This token sees ${mine.length ? `only public repositories (${mine.length})` : 'no repository at all'}: it was most likely made with "public only" ticked, or without read on repositories. Make a new one in Settings → Applications without "public only", with read and write on repositories and issues and read on users.`;
    const wanted = String(this.repo.slug).toLowerCase();
    const near = mine.map((repo) => String(repo?.full_name ?? '')).filter((name) => name && (name.toLowerCase().includes(wanted) || wanted.includes(name.toLowerCase().split('/').pop())));
    return `This token sees ${hidden.length} private repositor${hidden.length === 1 ? 'y' : 'ies'}, but not this one${near.length ? `. Similar: ${near.slice(0, 5).join(', ')}` : ''}.`;
  }

  /** A hidden address comes back as `<login>@<the server's no-reply domain>`: not somebody Teams can find. */
  email(user) {
    const email = Forgejo.visibleEmail(user);
    if (!email) return null;
    const [local, domain] = email.toLowerCase().split('@');
    const host = new URL(this.web).hostname.toLowerCase();
    // The login at the server's own host, or at a host under it: what a no-reply address looks like. A company address is left alone.
    const login = String(user?.login ?? '').toLowerCase();
    if (local === login && (domain === host || domain.endsWith(`.${host}`))) return null;
    /*
     * Only an address at the company's own domain — the one the token's owner
     * has. A profile's address is whatever its owner typed, and Teams is told
     * to write to it: an author could otherwise send the reminders about their
     * own pull request to anybody. Not known which domain that is: none.
     */
    if (!this.domain || (domain !== this.domain && !domain.endsWith(`.${this.domain}`))) return null;
    return email;
  }

  /** The domain of the token owner's address, asked once per server. Null when the server does not say it. */
  async ownDomain() {
    // Per server and token: two people's tokens on one server are two owners. Only an answer is kept; a failure is asked again.
    const key = `${this.web}|${require('node:crypto').createHash('sha1').update(String(this.repo.token ?? '')).digest('hex').slice(0, 12)}`;
    if (this.forge.ownDomains.has(key)) return this.forge.ownDomains.get(key);
    let me;
    try {
      me = await this.me();
    } catch {
      return null;
    }
    const email = Forgejo.visibleEmail(me);
    const domain = email ? email.toLowerCase().split('@')[1] : null;
    this.forge.ownDomains.set(key, domain);
    return domain;
  }

  static who(user) {
    return String(user?.full_name || user?.login || '?').trim();
  }

  /** A real address, not the placeholder a forge shows for somebody who keeps theirs private. */
  static visibleEmail(user) {
    const email = String(user?.email ?? '').trim();
    return email && email.includes('@') && !/noreply/i.test(email) ? email : null;
  }

  toPr(pr) {
    if (pr?.number === undefined || pr?.number === null) return null;
    const state = pr.merged || pr.merged_at ? 'MERGED' : pr.state === 'closed' ? 'DECLINED' : 'OPEN';
    const title = pr.title ?? '(untitled)';
    return {
      id: Number(pr.number),
      title,
      author: Forgejo.who(pr.user),
      authorEmail: this.email(pr.user),
      // Once the branch is deleted — a merge here deletes it — `ref` is `refs/pull/<n>/head`; `label` keeps its name.
      sourceBranch: forkBranch(pr.head?.repo?.full_name, pr.base?.repo?.full_name, pr.head?.label || pr.head?.ref, Boolean(pr.head)),
      targetBranch: pr.base?.ref ?? '?',
      headSha: pr.head?.sha ?? '',
      targetSha: pr.base?.sha ?? '',
      commentCount: Number(pr.comments ?? 0) + Number(pr.review_comments ?? 0),
      updatedOn: trimDate(isoTime(pr.updated_at)),
      createdOn: trimDate(isoTime(pr.created_at)),
      state,
      url: pr.html_url ?? '',
      // The server says it (from its own WIP prefixes); a server too old to say gets the usual prefix read.
      isDraft: typeof pr.draft === 'boolean' ? pr.draft : /^\s*(wip|\[wip\])\s*:/i.test(title),
      /*
       * Forgejo's own "does it merge", on lists too. False is a conflict, or
       * still being checked, or an error there — and always for a draft, which
       * says nothing about conflicts, so a draft's is not kept.
       */
      forgeMergeable: typeof pr.mergeable !== 'boolean' || pr.draft === true || /^\s*(wip|\[wip\])\s*:/i.test(title) ? null : pr.mergeable ? 'clean' : 'conflicts-or-checking',
      // `base.sha` is the target's tip now, `merge_base` where the branch left it: apart, the target moved on without the branch ("Update branch").
      behindTarget: state === 'OPEN' && pr.merge_base && pr.base?.sha ? pr.merge_base !== pr.base.sha : null,
      mergeCommit: state === 'MERGED' ? pr.merge_commit_sha ?? null : null,
      approvedBy: [],
      changesRequestedBy: [],
      participantsIdle: [],
      description: pr.body ?? '',
    };
  }

  /**
   * The open pull requests. Forgejo has no ETag on lists, so the adapter
   * makes its own: a hash of what the app keeps of each. The same list as
   * last time says "not modified", as Bitbucket's would — or every check
   * every two minutes would count as a change, redraw every screen and
   * sweep every branch again.
   */
  async listOpen({ etag = null } = {}) {
    this.domain = await this.ownDomain();
    const prs = (await this.paged(`${this.base}/pulls?state=open&sort=recentupdate`)).map((pr) => this.toPr(pr)).filter(Boolean);
    const mark = `fj-${require('node:crypto').createHash('sha1').update(JSON.stringify(prs)).digest('hex').slice(0, 20)}`;
    return etag && etag === mark ? { prs: [], etag: mark, notModified: true } : { prs, etag: mark, notModified: false };
  }

  async search(states, maxPages = 3) {
    if (!states.length) return [];
    const api = states.length === 1 && states[0] === 'OPEN' ? 'open' : states.includes('OPEN') ? 'all' : 'closed';
    this.domain = await this.ownDomain();
    const found = (await this.paged(`${this.base}/pulls?state=${api}&sort=recentupdate`, maxPages)).map((pr) => this.toPr(pr)).filter(Boolean);
    return found.filter((pr) => states.includes(pr.state));
  }

  /**
   * Forgejo cannot filter by head branch, so the list is read and picked from:
   * every open one — an open one missed would be opened twice — and the
   * recent closed ones.
   */
  async forBranch(branch, { fresh = false } = {}) {
    // Asked per worktree, a few at a time: the lists are read once a minute per repository, and picked from. `fresh`: read now (a pull request just opened by hand is not in a list read a minute ago).
    const lists = this.forge.branchLists;
    if (fresh) lists.delete(this.base);
    let kept = lists.get(this.base);
    if (!kept || Date.now() - kept.at > 60_000) {
      const reading = (async () => {
        this.domain = await this.ownDomain();
        const open = (await this.paged(`${this.base}/pulls?state=open&sort=recentupdate`, 20)).map((pr) => this.toPr(pr)).filter(Boolean);
        const closed = await this.search(['MERGED', 'DECLINED'], 4);
        return [...open, ...closed];
      })();
      kept = { at: Date.now(), reading };
      lists.set(this.base, kept);
      reading.catch(() => lists.delete(this.base));
    }
    return (await kept.reading).filter((pr) => pr.sourceBranch === branch);
  }

  /**
   * The pull request from `head` into `base`, asked directly
   * (`GET /pulls/{base}/{head}`) instead of reading every list: null when
   * there is none — open or closed — and undefined when this way cannot
   * tell. Forgejo answers with one of them, not necessarily the open one,
   * so a closed answer is "ask the list". The route takes the base as one
   * path segment and puts `/pulls/{index}/…` first: a base with a slash or
   * all digits is not asked this way.
   */
  async forBaseHead(base, head) {
    if (!base || !head || /\//.test(base) || /^\d+$/.test(base)) return undefined;
    try {
      this.domain = await this.ownDomain();
      const pr = this.toPr(await this.json(`${this.base}/pulls/${encodeURIComponent(base)}/${branchPath(head)}`, { attempts: 2 }));
      return pr && pr.sourceBranch === head && pr.targetBranch === base ? pr : undefined;
    } catch (error) {
      return error?.status === 404 ? null : undefined;
    }
  }

  /** The latest standing review per person, dismissed ones not counting. */
  async get(prId) {
    this.domain = await this.ownDomain();
    const pr = this.toPr(await this.json(`${this.base}/pulls/${prId}`));
    if (!pr) return null;
    try {
      const latest = new Map();
      const asked = new Map();
      for (const review of await this.reviews(prId)) {
        const who = Forgejo.who(review.user);
        if (review.dismissed) continue;
        if (review.state === 'REQUEST_REVIEW') {
          // A request of a team has no user: the team is who was asked.
          asked.set(review.user ? who : `team ${review.team?.name ?? '?'}`, review);
          continue;
        }
        if (!['APPROVED', 'REQUEST_CHANGES'].includes(review.state)) continue;
        latest.set(who, review);
        asked.delete(who);
      }
      const approved = [...latest].filter(([, review]) => review.state === 'APPROVED');
      pr.approvedBy = approved.map(([who]) => who);
      pr.changesRequestedBy = [...latest].filter(([, review]) => review.state === 'REQUEST_CHANGES').map(([who]) => who);
      /*
       * Which of those approvals Forgejo will not count: one from somebody
       * outside the approvers (`official` false — the allow-list, teams and
       * all, or no write access), and one given on an older head (`stale`;
       * whether that counts is the protection's call). And the official
       * review requests still open, which hold a branch that says so.
       */
      pr.approvalNotes = {
        unofficial: approved.filter(([, review]) => review.official === false).map(([who]) => who),
        stale: approved.filter(([, review]) => review.stale === true).map(([who]) => who),
        requested: [...asked].filter(([, review]) => review.official !== false).map(([who]) => who),
        headSha: pr.headSha ?? '',
      };
    } catch {
      pr.stancesUnknown = true;
    }
    return pr;
  }

  /** Oldest first, by id: the server does not promise an order, and "latest per person" depends on one. */
  async reviews(prId) {
    return (await this.paged(`${this.base}/pulls/${prId}/reviews`, 20)).sort((a, b) => Number(a.id) - Number(b.id));
  }

  /**
   * General comments and comments on lines, merged by time.
   *
   * On Forgejo a conversation on a line is a review: a comment on a line
   * opens one, and the Reply button — here and on its page — adds to that
   * same review. So a review's first comment on a line roots it, and the
   * rest of that review on that line, on that side of the diff, answer it.
   * Another review on the same line is a conversation of its own, as the
   * page shows it. A review not submitted yet (somebody's draft) is not read.
   *
   * A review's comments are kept while it has as many and was not touched:
   * the reviewer syncs often, and each review is a request of its own.
   */
  async comments(prId) {
    const general = (await this.json(`${this.base}/issues/${prId}/comments`));
    const out = (Array.isArray(general) ? general : []).map((comment) => ({
      commentId: `ic-${comment.id}`,
      author: Forgejo.who(comment.user),
      body: comment.body ?? '',
      inlinePath: null,
      inlineLine: null,
      deleted: false,
      createdOn: isoTime(comment.created_at),
      parentId: null,
    }));
    const onLines = [];
    for (const review of await this.reviews(prId)) {
      if (!Number(review.comments_count) || review.state === 'PENDING') continue;
      const stamp = `${this.base}|${prId}|${review.id}|${review.comments_count}|${review.updated_at ?? review.submitted_at ?? ''}`;
      // Kept on the app's one Forge, so it outlives this adapter, which is made per call.
      const reviewComments = this.forge.reviewComments;
      let comments = reviewComments.get(stamp);
      // An edit changes neither the count nor the review: kept two minutes, not longer.
      if (!comments || Date.now() - comments.at > 2 * 60 * 1000) {
        const value = await this.json(`${this.base}/pulls/${prId}/reviews/${review.id}/comments`);
        comments = { at: Date.now(), value: Array.isArray(value) ? value : [] };
        reviewComments.set(stamp, comments);
        if (reviewComments.size > 2000) reviewComments.delete(reviewComments.keys().next().value);
      }
      for (const comment of comments.value) {
        // `position` is the line in the new file; a comment on a removed line has only `original_position`, a line in the old one.
        const old = !Number(comment.position) && Boolean(Number(comment.original_position));
        onLines.push({
          commentId: `rc-${comment.id}`,
          reviewId: review.id,
          author: Forgejo.who(comment.user),
          body: comment.body ?? '',
          inlinePath: comment.path ?? null,
          // A removed line's number is the old file's: said as the file, not as a line of the new one the app would read it as.
          inlineLine: old ? null : Number(comment.position) || null,
          oldSide: old,
          line: Number(comment.position || comment.original_position) || null,
          deleted: false,
          createdOn: isoTime(comment.created_at),
          parentId: null,
        });
      }
    }
    onLines.sort((a, b) => a.createdOn.localeCompare(b.createdOn) || Number(a.commentId.slice(3)) - Number(b.commentId.slice(3)));
    const roots = new Map();
    for (const comment of onLines) {
      const at = `${comment.reviewId}\u0000${comment.inlinePath}\u0000${comment.oldSide ? 'old' : 'new'}\u0000${comment.line}`;
      if (roots.has(at)) comment.parentId = roots.get(at);
      else roots.set(at, comment.commentId);
    }
    return [...out, ...onLines].sort((a, b) => a.createdOn.localeCompare(b.createdOn));
  }

  /** Newest first, as everywhere else in the app, whichever way the server lists them. */
  async commits(prId) {
    const values = await this.paged(`${this.base}/pulls/${prId}/commits?verification=false&files=false`, 5);
    const commits = values.map((commit) => ({
      sha: String(commit.sha ?? ''),
      author: commit.commit?.author?.name ?? Forgejo.who(commit.author),
      date: String(commit.commit?.author?.date ?? ''),
      committed: commit.commit?.committer?.date ?? null,
      subject: String(commit.commit?.message ?? '').split('\n')[0],
      body: String(commit.commit?.message ?? '').split('\n').slice(1).join('\n').trim(),
    }));
    const first = Date.parse(commits[0]?.committed ?? commits[0]?.date ?? '');
    const last = Date.parse(commits[commits.length - 1]?.committed ?? commits[commits.length - 1]?.date ?? '');
    return first < last ? commits.reverse() : commits;
  }

  async comment(prId, body) {
    const object = await this.json(`${this.base}/issues/${prId}/comments`, { method: 'POST', body: { body }, idempotent: false });
    return { id: `ic-${object.id}`, url: object.html_url ?? `${this.web}/${this.repo.owner}/${this.repo.slug}/pulls/${prId}#issuecomment-${object.id}` };
  }

  /**
   * One comment on one line, as a review that says nothing else. Its id is
   * the comment's, read back from the review — that is what answers hang
   * from; read back twice, because a review id would match nothing.
   */
  async lineComment(prId, body, path, line, headSha) {
    /*
     * Posting a review submits the poster's review in progress with it: a
     * draft somebody is writing on the page under this token would go out
     * too. Not done behind their back — they finish or discard it first.
     */
    const me = (await this.me()).login;
    const draft = (await this.reviews(prId)).find((review) => review.state === 'PENDING' && review.user?.login === me);
    if (draft) throw new ForgeError(`${me} has a review in progress on PR #${prId} in Forgejo (not submitted yet). Posting this would submit it too: finish or discard it there, then publish again.`);
    const anchor = { new_position: Number(line) };
    const review = await this.json(`${this.base}/pulls/${prId}/reviews`, {
      method: 'POST',
      body: { event: 'COMMENT', body: '', commit_id: headSha || undefined, comments: [{ path, body, ...anchor }] },
      idempotent: false,
    });
    let mine = null;
    for (let attempt = 0; attempt < 2 && !mine; attempt++) {
      const comments = await this.json(`${this.base}/pulls/${prId}/reviews/${review.id}/comments`).catch(() => []);
      // The body too: a draft review of the same person's would have been submitted with this one, and its comments come back with it.
      const list = Array.isArray(comments) ? comments : [];
      mine = list.find((comment) => comment.path === path && comment.body === body) ?? list.find((comment) => comment.body === body) ?? null;
    }
    let id = mine ? `rc-${mine.id}` : null;
    if (!id) {
      // It is posted whatever happens next — never thrown after that, or it would be posted again. Found among them all, then.
      const all = await this.comments(prId).catch(() => []);
      const same = all.filter((one) => one.inlinePath === path && one.body === body);
      id = same.length ? same[same.length - 1].commentId : `rv-${review.id}`;
    }
    return { id, url: mine?.html_url ?? review.html_url ?? `${this.web}/${this.repo.owner}/${this.repo.slug}/pulls/${prId}/files` };
  }

  /**
   * An answer to a line comment goes into that comment's review, on its line
   * and side — what the page's Reply button does — so it is one conversation
   * there and here. A general comment is answered with another.
   */
  async reply(prId, parentId, body) {
    const id = String(parentId);
    if (id.startsWith('rc-')) {
      const parent = (await this.comments(prId)).find((comment) => comment.commentId === id);
      if (!parent) throw new ForgeError(`The comment ${id} is not on PR #${prId} any more (deleted, or in a review not submitted), so nothing was posted as an answer to it.`);
      if (parent.inlinePath && parent.line && parent.reviewId) {
        const anchor = parent.oldSide ? { old_position: parent.line } : { new_position: parent.line };
        let object;
        try {
          object = await this.json(`${this.base}/pulls/${prId}/reviews/${parent.reviewId}/comments`, {
            method: 'POST',
            body: { path: parent.inlinePath, body, ...anchor },
            idempotent: false,
          });
        } catch (error) {
          // A server too old to answer into a review: a general comment that says what it answers.
          if (error.status === 404 || error.status === 405) return this.comment(prId, `> ${String(parent.body ?? '').split('\n').slice(0, 3).join('\n> ')}\n\n${body}`);
          throw error;
        }
        return { id: `rc-${object.id}`, url: object.html_url ?? `${this.web}/${this.repo.owner}/${this.repo.slug}/pulls/${prId}/files` };
      }
    }
    return this.comment(prId, body);
  }

  async inline(prId, body, path, line, headSha) {
    if (line === null || line === undefined) return this.comment(prId, `\`${path}\`\n\n${body}`);
    return this.lineComment(prId, body, path, line, headSha);
  }

  async review(prId, event, body) {
    await this.json(`${this.base}/pulls/${prId}/reviews`, { method: 'POST', body: { event, body: body ?? '' }, idempotent: false });
  }

  approve(prId) {
    return this.review(prId, 'APPROVED');
  }

  requestChanges(prId) {
    return this.review(prId, 'REQUEST_CHANGES', 'Hay cambios pedidos en los comentarios.');
  }

  /** Withdrawn by dismissing the token's own latest review in that state. */
  async withdraw(prId, state) {
    const me = (await this.me()).login;
    const ours = (await this.reviews(prId)).filter((review) => review.user?.login === me && review.state === state && !review.dismissed).pop();
    if (!ours) throw new ForgeError(`There is no ${state === 'APPROVED' ? 'approval' : 'change request'} of yours on PR #${prId} to withdraw.`);
    try {
      await this.json(`${this.base}/pulls/${prId}/reviews/${ours.id}/dismissals`, { method: 'POST', body: { message: 'Withdrawn.' }, idempotent: false });
    } catch (error) {
      /*
       * Dismissing takes an administrator of the repository; its author may
       * delete it instead. Only one that says nothing on a line, though —
       * deleting it would take its comments with it.
       */
      if (!Number(ours.comments_count)) {
        try {
          await this.json(`${this.base}/pulls/${prId}/reviews/${ours.id}`, { method: 'DELETE', idempotent: false });
          return;
        } catch {
          // Said below, with the first reason.
        }
      }
      throw new ForgeError(`Forgejo did not let this token withdraw it: dismissing takes an administrator of the repository${Number(ours.comments_count) ? ', and deleting it would take its comments on the lines with it' : ''}. ${error.message}`, error.status);
    }
  }

  unapprove(prId) {
    return this.withdraw(prId, 'APPROVED');
  }

  undoRequestChanges(prId) {
    return this.withdraw(prId, 'REQUEST_CHANGES');
  }

  async decline(prId, reason) {
    if (reason && reason.trim()) await this.comment(prId, reason);
    await this.json(`${this.base}/pulls/${prId}`, { method: 'PATCH', body: { state: 'closed' }, idempotent: false });
  }

  /**
   * Merges exactly the head that was reviewed (`head_commit_id`): a push after the review is refused, not merged.
   *
   * With `whenChecksPass` the server is asked to merge it itself the moment
   * the build goes green (`merge_when_checks_succeed`): it answers 201 when
   * it scheduled it, 200 when the build had already passed and it merged
   * now, 409 when it was already scheduled. Returned as
   * `{ url, scheduled }` then, so the caller can tell a merge from a promise.
   */
  async merge(prId, { message, closeSourceBranch, strategy, headSha, whenChecksPass = false }) {
    const Do = { MERGE_COMMIT: 'merge', SQUASH: 'squash', FAST_FORWARD: 'fast-forward-only' }[strategy] ?? 'merge';
    const [title, ...rest] = String(message ?? '').split('\n');
    const url = `${this.web}/${this.repo.owner}/${this.repo.slug}/pulls/${prId}`;
    let response;
    try {
      response = await this.forge.send(`${this.base}/pulls/${prId}/merge`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        context: this.context,
        retry401: false,
        redirect: 'error',
        body: { Do, MergeTitleField: title, MergeMessageField: rest.join('\n').trim(), delete_branch_after_merge: Boolean(closeSourceBranch), ...(headSha ? { head_commit_id: headSha } : {}), ...(whenChecksPass ? { merge_when_checks_succeed: true } : {}) },
        idempotent: false,
      });
    } catch (error) {
      if (whenChecksPass && error.status === 409 && /already scheduled|scheduled to auto.?merge|auto.?merge/i.test(forgeSaid(error.body) || String(error.body ?? ''))) return { url, scheduled: true };
      throw refused('FORGEJO', error);
    }
    return whenChecksPass ? { url, scheduled: response.status === 201 } : url;
  }

  /**
   * Bring the target into the pull request's branch on Forgejo ("Update
   * branch"): `merge` (a merge commit) or `rebase` (the branch replayed on
   * the target — its commits get new hashes). 409 is a conflict the forge
   * stopped at; nothing was pushed then. Forgejo takes no expected head, so
   * the caller re-reads the head just before. Not retried.
   */
  async updateBranch(prId, { style = 'merge' } = {}) {
    const how = style === 'rebase' ? 'rebase' : 'merge';
    try {
      await this.forge.send(`${this.base}/pulls/${prId}/update?style=${how}`, {
        method: 'POST',
        headers: this.headers(),
        context: this.context,
        retry401: false,
        redirect: 'error',
        idempotent: false,
        attempts: 1,
      });
    } catch (error) {
      const refusal = updateRefusal('FORGEJO', error);
      /*
       * A branch that has the target already is not "updated" by Forgejo: it
       * answers an error ("HeadBranch of PR 7 is up to date", a 500 whose
       * words a production server keeps to itself for anybody but an admin).
       * Not taken as a failure on the words alone: the pull request is read
       * again, and when its merge base is the target's tip it is up to date.
       */
      if (refusal.reason === 'unknown' && (await this.upToDate(prId))) {
        throw Object.assign(new ForgeError(`The branch already has everything its target has. Forgejo said: "${forgeSaid(error?.body) || `HTTP ${error?.status ?? '?'}`}"`, error?.status ?? 0, error?.body ?? ''), { reason: 'up-to-date' });
      }
      throw refusal;
    }
    return { style: how, pending: false };
  }

  /** Whether an open pull request's branch has its target's tip (Forgejo's merge base is the target's head): true, false, or null when it cannot be told. */
  async upToDate(prId) {
    try {
      const pr = await this.json(`${this.base}/pulls/${prId}`, { attempts: 1 });
      if (!pr?.merge_base || !pr.base?.sha || pr.state !== 'open') return null;
      return pr.merge_base === pr.base.sha;
    } catch {
      return null;
    }
  }

  /** Takes back a merge scheduled for when the build passes. A 404 is "nothing scheduled": the same outcome. */
  async cancelAutoMerge(prId) {
    try {
      await this.forge.send(`${this.base}/pulls/${prId}/merge`, { method: 'DELETE', headers: this.headers(), context: this.context, retry401: false, redirect: 'error', idempotent: true, attempts: 3 });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }

  /**
   * Whether the merge scheduled for when the build passes is still scheduled,
   * from the pull request's timeline: Forgejo has no endpoint that says it,
   * but every scheduling and every taking back (by a person, or by Forgejo
   * itself) leaves an event there. Read only since it was asked, so it is one
   * short page; the last of those events decides, and none at all means
   * nothing took it back. Null when the timeline cannot be read.
   */
  async autoMergeScheduled(prId, since) {
    const from = Date.parse(since ?? '');
    const after = Number.isFinite(from) ? `?since=${encodeURIComponent(new Date(from - 5 * 60 * 1000).toISOString())}` : '';
    let events;
    try {
      events = await this.paged(`${this.base}/issues/${prId}/timeline${after}`, 5);
    } catch {
      return null;
    }
    const marks = events.filter((one) => one?.type === 'pull_scheduled_merge' || one?.type === 'pull_cancel_scheduled_merge');
    if (!marks.length) return true;
    const last = marks.reduce((a, b) => (String(b.created_at ?? '') >= String(a.created_at ?? '') ? b : a));
    return last.type === 'pull_scheduled_merge';
  }

  /**
   * What the target branch demands, from the branch itself: anyone who can
   * read the repository sees its required approvals, its required checks and
   * whether this token may merge into it (`user_can_merge` already weighs the
   * protection's merge allow-list). Forgejo enforces all of it.
   */
  async mergeRules(branch) {
    let info;
    try {
      info = await this.json(`${this.base}/branches/${branchPath(branch)}`, { attempts: 2 });
    } catch {
      return null;
    }
    if (!info || typeof info !== 'object') return null;
    /*
     * The rest of the protection — must the branch be up to date, do a
     * rejected review or an open official review request hold it, whose
     * approvals count — is only in the rule itself, which takes an admin of
     * the repository to read. Most tokens get a 403 there: those fields then
     * stay unknown and the merge's refusal says them.
     */
    let rule = null;
    const name = info.protected ? String(info.effective_branch_protection_name ?? '') : '';
    if (name) {
      try {
        rule = await this.json(`${this.base}/branch_protections/${encodeURIComponent(name)}`, { attempts: 1 });
      } catch {
        rule = null;
      }
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) rule = null;
    }
    const flag = (value) => (rule && typeof value === 'boolean' ? value : null);
    // Whose approvals count (the approvers' allow-list, teams included) is not judged from the rule: each review carries the forge's own `official` mark, which `get` reads.
    return shapeMergeRules({
      requiredApprovals: info.protected ? info.required_approvals : 0,
      requiredChecks: info.protected && info.enable_status_check ? info.status_check_contexts ?? [] : [],
      checksRequired: Boolean(info.protected && info.enable_status_check),
      canMerge: info.user_can_merge,
      blockOnChangesRequested: flag(rule?.block_on_rejected_reviews),
      requireUpToDate: flag(rule?.block_on_outdated_branch),
      blockOnReviewRequests: flag(rule?.block_on_official_review_requests),
      ignoreStaleApprovals: rule ? Boolean(rule.ignore_stale_approvals || rule.dismiss_stale_approvals) : null,
    });
  }

  /**
   * The combined status of a commit: Forgejo Actions and any other CI that reports to it.
   * The list in it is paged like any other (thirty by default): asked for the most a server gives, so a
   * failed check past the first thirty is not missed.
   */
  async checks(sha) {
    if (!sha) return summarizeChecks([]);
    const combined = await this.json(`${this.base}/commits/${encodeURIComponent(sha)}/status?limit=50`);
    const state = (value) => ({ success: 'SUCCESS', warning: 'SUCCESS', failure: 'FAILED', error: 'FAILED' })[value] ?? 'PENDING';
    /*
     * A `warning` is a pass to look at — Forgejo draws it as such and merges
     * over it on an unprotected branch — but the protection's required-checks
     * gate counts only `success`: marked, so the hold can say it (rules.mergeHold).
     */
    return summarizeChecks((combined.statuses ?? []).map((one) => {
      const said = one.status ?? one.state;
      return { name: one.context, state: state(said), url: one.target_url ?? '', ...(said === 'warning' ? { warning: true } : {}) };
    }));
  }

  /**
   * The log of a failed Forgejo Actions job, for "Fix the build": the job's
   * own page (`…/actions/runs/R/jobs/J`) has its log one step further. Only a
   * link into this same repository on this same server is followed — the
   * token goes nowhere else, and a build reported by Jenkins or any other CI
   * is only linked. A server that wants a browser session for it answers
   * with its login page: that is not a log, so null.
   */
  async checkLog(check) {
    let link;
    try {
      link = new URL(String(check?.url ?? ''), `${this.web}/`);
    } catch {
      return null;
    }
    const web = new URL(`${this.web}/`);
    if (link.origin !== web.origin) return null;
    const root = web.pathname.replace(/\/+$/, '');
    const own = `${root}/${this.repo.owner}/${this.repo.slug}/actions/runs/`.toLowerCase();
    const path = decodeURIComponent(link.pathname);
    if (!path.toLowerCase().startsWith(own)) return null;
    const job = /^(\d+)\/jobs\/(\d+)\/?$/.exec(path.slice(own.length));
    if (!job) return null;
    const response = await this.forge.send(`${this.web}/${encodeURIComponent(this.repo.owner)}/${encodeURIComponent(this.repo.slug)}/actions/runs/${job[1]}/jobs/${job[2]}/logs`, {
      headers: { ...this.headers(), Accept: 'text/plain' }, context: this.context, retry401: false, redirect: 'error', attempts: 2,
    });
    if (/text\/html/i.test(String(response.headers?.get?.('content-type') ?? '')) || /^\s*<!doctype html|^\s*<html/i.test(response.body ?? '')) return null;
    return response.body || null;
  }

  async createPr({ title, description, source, destination }) {
    /*
     * Forgejo answers a missing head with a bare 404; said the way the callers know, so they push and ask again.
     * The branch goes in the path with its slashes (`/branches/*` takes them): `fix/x` encoded as `fix%2Fx` is not a route every server unescapes.
     */
    try {
      await this.json(`${this.base}/branches/${branchPath(source)}`);
    } catch (error) {
      if (error.status === 404) throw new ForgeError(`Branch not found on Forgejo: ${source}`, 404);
      throw error;
    }
    let object;
    try {
      object = await this.json(`${this.base}/pulls`, {
        method: 'POST',
        body: { title, body: description, head: source, base: destination },
        idempotent: false,
      });
    } finally {
      // Even when it failed: a request whose answer was lost may have opened it, and the caller looks for it next.
      this.forge.branchLists?.delete(this.base);
    }
    return { id: Number(object.number), url: object.html_url ?? '' };
  }

  /** Who the token is: what "Test" and the move to Forgejo check first. */
  me() {
    return this.json(`${this.api}/user`);
  }

  /** Whether the repository is there and this token sees it. */
  info() {
    return this.json(this.base);
  }
}

function nextLink(header) {
  if (!header) return null;
  for (const part of String(header).split(',')) {
    if (part.includes('rel="next"')) {
      const match = /<([^>]+)>/.exec(part);
      if (match) return match[1];
    }
  }
  return null;
}

/** `git@github.com:owner/repo.git`, `https://bitbucket.org/owner/repo` → provider, owner, slug. */
function parseRemote(url) {
  const text = String(url ?? '').trim();
  const match = /(github\.com|bitbucket\.org)[:/]+([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(text);
  if (!match) return null;
  return { provider: match[1] === 'github.com' ? 'GITHUB' : 'BITBUCKET', owner: match[2], slug: match[3] };
}

/**
 * Any other remote, as the server it is on and the repository there:
 * `https://git.example.com/team/app.git`, `ssh://git@git.example.com:2222/team/app`
 * and `git@git.example.com:team/app.git` alike. The repository is the last two
 * parts of the path, and anything before them is where the server lives on its
 * host (`https://example.com/git/team/app` → `/git`). Whether that server is a
 * Forgejo is asked of it, not guessed.
 */
function parseHostRemote(url) {
  const text = String(url ?? '').trim();
  let host;
  let port = '';
  let path;
  let web = false;
  let match = /^(https?):\/\/(?:[^@/\s]+@)?([^/:\s]+)(?::(\d+))?\/([^\s]+)$/i.exec(text);
  if (match) {
    web = true;
    host = match[2];
    port = match[3] ?? '';
    path = match[4];
  } else if ((match = /^ssh:\/\/(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?\/([^\s]+)$/i.exec(text))) {
    host = match[1];
    path = match[2];
  } else if ((match = /^(?:[^@/\s:]+@)?([^/:\s]+):(?!\/)([^\s]+)$/.exec(text))) {
    // scp-like `host:path` has no port: `git@host:2222/team/app` is the path `2222/team/app`.
    host = match[1];
    path = match[2];
  } else {
    return null;
  }
  // A host is letters, digits, dots and dashes: `a@b@evil.com` or `evil.com#corp.example.com` is not one.
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return null;
  const parts = path.replace(/\.git\/?$/, '').replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const slug = parts.pop();
  const owner = parts.pop();
  return { host: host.toLowerCase(), port, prefix: parts.length ? `/${parts.join('/')}` : '', owner, slug, web };
}

/** A time the way the app keeps them, in UTC: a server says them in its own zone, and they are compared as text. */
function isoTime(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(value ?? '');
}

/** The next page's query, on the address the first page was asked at. */
function sameServer(current, link) {
  try {
    const here = new URL(current);
    const there = new URL(link, current);
    here.search = there.search;
    return here.toString();
  } catch {
    return null;
  }
}

/**
 * Whether a git remote is this repository on its forge: by the forge's name in
 * the address for GitHub and Bitbucket (an SSH alias like `bitbucket-work`
 * included), and by the server's own host for a Forgejo.
 */
function remoteIsRepo(repo, url) {
  const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  if (repo?.provider === 'FORGEJO') {
    const parsed = parseHostRemote(url);
    let base;
    try {
      base = new URL(repo.baseUrl);
    } catch {
      return false;
    }
    // Over the web the server's own path comes before the repository's; over SSH it does not.
    const prefixOk = !parsed?.web || (same(parsed.prefix, base.pathname.replace(/\/+$/, '')) && same(parsed.port, base.port));
    return Boolean(parsed) && same(parsed.host, base.hostname) && prefixOk && same(parsed.owner, repo.owner) && same(parsed.slug, repo.slug);
  }
  const text = String(url ?? '').trim();
  // Over the web the host has to be the forge's own; an SSH alias (`bitbucket-work`) only has to name it.
  const web = parseHostRemote(text);
  if (web?.web && !['github.com', 'bitbucket.org', 'www.github.com', 'www.bitbucket.org'].includes(web.host)) return false;
  const match = /(github|bitbucket)[^:/\s]*[:/]+(?:[^/\s]+\/)*?([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text);
  if (!match) return false;
  return (match[1].toLowerCase() === 'github' ? 'GITHUB' : 'BITBUCKET') === repo?.provider && same(match[2], repo.owner) && same(match[3], repo.slug);
}

/** How a forge is called in a sentence. */
function forgeName(provider) {
  return { BITBUCKET: 'Bitbucket', GITHUB: 'GitHub', FORGEJO: 'Forgejo' }[provider] ?? 'the forge';
}

module.exports = {
  globMatches, shapeMergeRules, forgeName, remoteIsRepo, Forge, ForgeError, Forgejo, unreachableForGood, mergeRefusal, updateRefusal, summarizeChecks, lenientParse, retryDelay, isRetryable, nextLink, parseRemote, parseHostRemote, forkBranch };
