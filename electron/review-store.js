'use strict';

const { randomUUID } = require('node:crypto');
const rules = require('./review-rules');

/**
 * Code Reviewer: what it remembers, in the app's own database.
 *
 * One database, one app — the rule that keeps two copies of Smart Terminal from
 * writing over each other applies to this too, so the reviewer's tables live in
 * `smart-terminal.db` beside everything else, prefixed `cr_`. It is handed the
 * open `DatabaseSync` rather than opening one, which is also what lets the tests
 * give it an in-memory one.
 *
 * The columns are AI Code Reviewer's, name for name. That is deliberate: it is
 * what makes importing a person's whole review history a copy rather than a
 * translation, and it keeps the two schemas readable side by side.
 *
 * Migrations are forward-only. A published one is never edited; a new one is
 * appended. A database newer than the code refuses to open rather than being
 * written by code that does not know its shape.
 */

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS cr_repo (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, owner TEXT NOT NULL, slug TEXT NOT NULL,
     local_path TEXT NOT NULL, token_cipher TEXT, created_at TEXT NOT NULL,
     project_kind TEXT, default_depth TEXT, default_model TEXT NOT NULL DEFAULT '',
     auto_review INTEGER NOT NULL DEFAULT 0, skip_drafts INTEGER NOT NULL DEFAULT 1,
     skip_titles TEXT NOT NULL DEFAULT 'DO NOT MERGE,WIP', skip_authors TEXT NOT NULL DEFAULT '',
     only_targets TEXT NOT NULL DEFAULT '', reply_mode TEXT NOT NULL DEFAULT 'DRAFT',
     hidden INTEGER NOT NULL DEFAULT 0, fix_mode TEXT NOT NULL DEFAULT 'MANUAL',
     UNIQUE(provider, owner, slug)
   );
   CREATE TABLE IF NOT EXISTS cr_review (
     id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES cr_repo(id) ON DELETE CASCADE, pr_id INTEGER NOT NULL,
     pr_title TEXT NOT NULL DEFAULT '', head_sha TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, body TEXT, error TEXT,
     session_id TEXT, cost_usd REAL, published_url TEXT, created_at TEXT NOT NULL, finished_at TEXT,
     depth TEXT, project_kind TEXT, model TEXT, trigger_kind TEXT NOT NULL DEFAULT 'MANUAL',
     tokens_in INTEGER, tokens_out INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER,
     denied_tools TEXT, resolution_summary TEXT, resolution_at TEXT, resolution_head TEXT,
     final_pass_head TEXT, final_pass_summary TEXT, final_pass_blockers INTEGER,
     previous_review_id TEXT, since_sha TEXT, pr_author TEXT, plan_reason TEXT, account_name TEXT
   );
   CREATE INDEX IF NOT EXISTS cr_review_pr ON cr_review(repo_id, pr_id, created_at DESC);
   CREATE TABLE IF NOT EXISTS cr_finding (
     id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES cr_review(id) ON DELETE CASCADE,
     repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL, file_path TEXT NOT NULL, line_no INTEGER,
     severity TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, published_id TEXT, created_at TEXT NOT NULL,
     published_url TEXT, dismissed_at TEXT, publish_error TEXT, resolution TEXT, resolution_note TEXT,
     followed_up_at TEXT, closed_at TEXT, suggestion TEXT, category TEXT, asked_by TEXT
   );
   CREATE INDEX IF NOT EXISTS cr_finding_pr ON cr_finding(repo_id, pr_id);
   CREATE INDEX IF NOT EXISTS cr_finding_review ON cr_finding(review_id);
   CREATE TABLE IF NOT EXISTS cr_publication (
     id TEXT PRIMARY KEY, review_id TEXT, repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL,
     comment_id TEXT, url TEXT, body TEXT, published_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS cr_pr_comment (
     id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL, comment_id TEXT NOT NULL,
     author TEXT NOT NULL, body TEXT NOT NULL, inline_path TEXT, inline_line INTEGER,
     is_deleted INTEGER NOT NULL DEFAULT 0, is_ours INTEGER NOT NULL DEFAULT 0, created_on TEXT NOT NULL DEFAULT '',
     synced_at TEXT NOT NULL, parent_id TEXT, UNIQUE(repo_id, pr_id, comment_id)
   );
   CREATE TABLE IF NOT EXISTS cr_local_note (
     id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL, file_path TEXT NOT NULL, line_no INTEGER,
     side TEXT NOT NULL DEFAULT 'NEW', body TEXT NOT NULL, published_id TEXT, created_at TEXT NOT NULL, published_url TEXT
   );
   CREATE TABLE IF NOT EXISTS cr_reply_draft (
     id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL, their_comment_id TEXT NOT NULL,
     their_author TEXT NOT NULL, their_body TEXT NOT NULL, our_comment_id TEXT, our_body TEXT,
     file_path TEXT, line_no INTEGER, body TEXT, status TEXT NOT NULL DEFAULT 'PENDING', error TEXT,
     published_id TEXT, published_url TEXT, cost_usd REAL, created_at TEXT NOT NULL, dismissed_at TEXT,
     UNIQUE(repo_id, pr_id, their_comment_id)
   );
   CREATE TABLE IF NOT EXISTS cr_pr (
     repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '',
     source TEXT NOT NULL DEFAULT '', target TEXT NOT NULL DEFAULT '', head_sha TEXT NOT NULL DEFAULT '',
     comments INTEGER NOT NULL DEFAULT 0, updated_on TEXT NOT NULL DEFAULT '', created_on TEXT NOT NULL DEFAULT '',
     url TEXT NOT NULL DEFAULT '', is_draft INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'OPEN',
     description TEXT, first_seen_at TEXT, closed_at TEXT, fetched_at TEXT,
     PRIMARY KEY (repo_id, pr_id)
   );
   CREATE TABLE IF NOT EXISTS cr_pr_meta (repo_id TEXT PRIMARY KEY, etag TEXT, fetched_at TEXT, swept_at TEXT);
   CREATE TABLE IF NOT EXISTS cr_pr_approval (
     repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL, approved_by TEXT NOT NULL, by_us INTEGER NOT NULL DEFAULT 0,
     approved_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'APPROVED', PRIMARY KEY (repo_id, pr_id, approved_by)
   );
   CREATE TABLE IF NOT EXISTS cr_pending_job (
     id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL, depth TEXT, kind TEXT, model TEXT,
     auto INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(repo_id, pr_id)
   );
   CREATE TABLE IF NOT EXISTS cr_guideline (
     id TEXT PRIMARY KEY, repo_id TEXT, name TEXT NOT NULL, content TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'TYPED', created_at TEXT NOT NULL, linked_path TEXT, linked_hash TEXT
   );
   CREATE TABLE IF NOT EXISTS cr_finding_fix (
     id TEXT PRIMARY KEY, finding_id TEXT NOT NULL, review_id TEXT, repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL,
     branch TEXT NOT NULL, state TEXT NOT NULL, sha TEXT, summary TEXT, error TEXT, session_id TEXT, cost_usd REAL,
     workspace TEXT, created_at TEXT NOT NULL, finished_at TEXT, returned_at TEXT, reply_id TEXT, reply_url TEXT, reply_error TEXT
   );
   CREATE INDEX IF NOT EXISTS cr_fix_pr ON cr_finding_fix(repo_id, pr_id);
   CREATE TABLE IF NOT EXISTS cr_cli_usage (
     id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, model TEXT, session_id TEXT, ok INTEGER NOT NULL,
     seconds INTEGER, tokens_in INTEGER, tokens_out INTEGER, cache_read INTEGER, cache_write INTEGER,
     cost_usd REAL, account_id TEXT
   );
   CREATE TABLE IF NOT EXISTS cr_pref (k TEXT PRIMARY KEY, v TEXT)`,

  // 2 — the bus: who is writing in which repository, what they claimed, what they said.
  `CREATE TABLE IF NOT EXISTS cr_bus_member (
     token TEXT PRIMARY KEY, kind TEXT NOT NULL, session_id TEXT, repo_id TEXT, pr_id INTEGER,
     label TEXT NOT NULL, branch TEXT, work_dir TEXT, started_at TEXT NOT NULL, ended_at TEXT
   );
   CREATE TABLE IF NOT EXISTS cr_bus_message (
     id TEXT PRIMARY KEY, scope TEXT NOT NULL, repo_id TEXT, pr_id INTEGER, from_token TEXT,
     from_label TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS cr_bus_message_at ON cr_bus_message(at, id);
   CREATE TABLE IF NOT EXISTS cr_bus_read (token TEXT PRIMARY KEY, last_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS cr_bus_claim (
     repo_id TEXT NOT NULL, path TEXT NOT NULL, token TEXT NOT NULL, label TEXT NOT NULL, reason TEXT, at TEXT NOT NULL,
     PRIMARY KEY (repo_id, path)
   );
   CREATE TABLE IF NOT EXISTS cr_bus_touch (
     repo_id TEXT NOT NULL, path TEXT NOT NULL, pr_id INTEGER NOT NULL, branch TEXT, label TEXT NOT NULL, at TEXT NOT NULL,
     PRIMARY KEY (repo_id, path, pr_id)
   );
   CREATE TABLE IF NOT EXISTS cr_migration_slot (
     scope TEXT NOT NULL, number INTEGER NOT NULL, token TEXT, repo_id TEXT, pr_id INTEGER, label TEXT,
     filename TEXT, created_at TEXT NOT NULL, PRIMARY KEY (scope, number)
   )`,

  // 3 — why a repository could not be read, kept where it is shown; and a reserved number as it was handed out.
  `ALTER TABLE cr_pr_meta ADD COLUMN error TEXT;
   ALTER TABLE cr_pr_meta ADD COLUMN error_at TEXT;
   ALTER TABLE cr_migration_slot ADD COLUMN code TEXT`,

  /*
   * 4 — whether this branch would land on its target, and when that was asked.
   *
   * Two columns because they answer different questions. The paths are what is
   * in the way; the stamp is how old that answer is, and an answer about a
   * branch is only true until either side of the merge moves. Empty means it
   * merges clean; NULL means nobody has been able to tell, which is not the
   * same thing and must never be drawn as one.
   */
  `ALTER TABLE cr_pr ADD COLUMN conflicts TEXT;
   ALTER TABLE cr_pr ADD COLUMN conflicts_at TEXT`,

  /*
   * 5 — who decided a finding was settled.
   *
   * The resolution alone cannot say. A `WONT_FIX` written by the verifier is a
   * judgement about the code; a `WONT_FIX` written by the person reading the
   * thread is "the author argued this away and I agree" — and those must not
   * be drawn as the same thing, because only one of them was a person taking
   * responsibility for it. Null is every finding decided before this column
   * existed, which is the verifier's work by definition.
   */
  `ALTER TABLE cr_finding ADD COLUMN resolution_by TEXT`,

  /*
   * 6 — what happened to a fix after it was written.
   *
   * `check_*` is the answer to "does it still build": the command a repository
   * names, run in the workshop on the commit, with its tail kept. Nothing ran
   * is NULL, which is not the same as passing and must never be drawn as one.
   *
   * `dropped_at` is a fix taken back out of the workshop. The row stays because
   * it was paid for and its thread was answered; what it no longer is, is a
   * commit waiting to be handed back.
   *
   * `note` is what was asked of the retry, kept so the next reader can see why
   * the second attempt differs from the first.
   */
  `ALTER TABLE cr_finding_fix ADD COLUMN check_state TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN check_output TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN check_seconds INTEGER;
   ALTER TABLE cr_finding_fix ADD COLUMN dropped_at TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN note TEXT;
   ALTER TABLE cr_repo ADD COLUMN check_command TEXT`,

  /*
   * 7 — a repository that looks after itself, and its migration numbers.
   *
   * `publish_mode` is whether a finished review goes on the pull request by
   * itself. NULL is every repository from before, which is `MANUAL`: nothing
   * a repository did not ask for starts being said in public.
   *
   * `migrations_path` is the folder the repository creates its numbered
   * migrations in, relative to the clone. NULL is not watched.
   *
   * `alert_channel` is the room this repository's alerts go to, by the name
   * the delivery extension knows it under. NULL is the reviewer's own room.
   *
   * `cr_migration_clash` is one number taken twice, as it stands now: which
   * pull requests (or the target branch) carry it, and what the room was told.
   * A row goes when the clash does. `signature` is who is in it, so a third
   * pull request joining is news and the same two still clashing is not.
   */
  `ALTER TABLE cr_repo ADD COLUMN publish_mode TEXT;
   ALTER TABLE cr_repo ADD COLUMN migrations_path TEXT;
   ALTER TABLE cr_repo ADD COLUMN alert_channel TEXT;
   CREATE TABLE IF NOT EXISTS cr_migration_clash (
     repo_id TEXT NOT NULL, number TEXT NOT NULL, members TEXT NOT NULL, signature TEXT NOT NULL,
     seen_at TEXT NOT NULL, notified_signature TEXT, notified_at TEXT, notify_result TEXT,
     PRIMARY KEY (repo_id, number))`,

  /*
   * 7 — which commit fixed a finding.
   *
   * The verdict said "resolved" and the evidence said why, in prose. Which of
   * the commits that arrived did it is the question somebody asks when reading
   * the commit list — "what did this one fix?" — and prose cannot be joined to
   * a commit. Null when the verdict did not name one, or it is not resolved.
   */
  `ALTER TABLE cr_finding ADD COLUMN resolution_commit TEXT`,

  /*
   * 8 — what a fix needs from another repository.
   *
   * A front-end fix that needs the backend to return a field cannot be made in
   * the front alone, and "it needs another repository" in prose left it there.
   * Kept as data — which repository, what change — so the change can be made
   * there and offered as a pull request of its own.
   */
  `ALTER TABLE cr_finding_fix ADD COLUMN elsewhere TEXT`,

  /*
   * The workshop, worked with rather than only waited on.
   *
   * `depth` is how far the fix was asked to go (FIX, IMPROVE, REWRITE); `prompt`
   * is what was actually sent, edited or not, so how it was resolved can be read
   * back; `log` is what it did while it ran, kept after the run is over.
   * `options` are the ways it offered when the choice was not its to make,
   * `alternatives` the ways it weighed and did not take, and `also_resolves`
   * the other findings its change settled too. `stuck_at` is a fix whose commit
   * no longer applied on the moved branch, taken out so the rest could go.
   */
  `ALTER TABLE cr_finding_fix ADD COLUMN depth TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN prompt TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN log TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN options TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN alternatives TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN also_resolves TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN stuck_at TEXT`,
  /*
   * Forgejo is somebody's own server, so a repository there names it:
   * `base_url` is where its web pages and its API live. And a pull request's
   * author by email when the forge says it — Forgejo does — which is what
   * Teams finds people by.
   *
   * And why a pull request could not be merged from here, and how its build
   * stands: both were known only to the screen that asked, so the board never
   * showed a red build and a restart forgot every refusal.
   *
   * A fix's `lost_at` is a pushed fix the author's force-push took off the
   * branch — its finding open again, not "handed back" for ever. `automatic`
   * is a fix automatic mode started, which is what its limits count.
   * `correction_id` is the reply that told the thread such a fix is gone
   * (it had been told "fixed"), `correction_error` why it could not be said.
   * `landed_id` is the one follow-up that told it the fix is on the branch
   * now (its first answer said "not on the branch yet"); fixes handed back
   * before this existed are marked as told, not announced late.
   */
  `ALTER TABLE cr_repo ADD COLUMN base_url TEXT;
   ALTER TABLE cr_pr ADD COLUMN author_email TEXT;
   ALTER TABLE cr_repo ADD COLUMN moved_to TEXT;
   ALTER TABLE cr_pr ADD COLUMN merge_refusal TEXT;
   ALTER TABLE cr_pr ADD COLUMN checks TEXT;
   ALTER TABLE cr_pr ADD COLUMN auto_merge TEXT;
   ALTER TABLE cr_pr ADD COLUMN conflicts_shas TEXT;
   ALTER TABLE cr_pr ADD COLUMN forge_merge TEXT;
   ALTER TABLE cr_pr ADD COLUMN stances_seen_at TEXT;
   ALTER TABLE cr_pr ADD COLUMN stances_basis TEXT;
   ALTER TABLE cr_pr ADD COLUMN after_merge TEXT;
   ALTER TABLE cr_pr_meta ADD COLUMN merge_rules TEXT;
   ALTER TABLE cr_pr_meta ADD COLUMN foreseen TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN lost_at TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN automatic INTEGER;
   ALTER TABLE cr_finding_fix ADD COLUMN correction_id TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN correction_error TEXT;
   ALTER TABLE cr_finding_fix ADD COLUMN landed_id TEXT;
   UPDATE cr_finding_fix SET landed_id = 'before' WHERE returned_at IS NOT NULL`,

  // 12 — indexes for what the sweeps ask every couple of minutes: open PRs by state,
  // and the notes, publications, fixes and usage looked up per PR or by time.
  `CREATE INDEX IF NOT EXISTS cr_pr_state ON cr_pr(state, repo_id);
   CREATE INDEX IF NOT EXISTS cr_local_note_pr ON cr_local_note(repo_id, pr_id);
   CREATE INDEX IF NOT EXISTS cr_publication_pr ON cr_publication(repo_id, pr_id);
   CREATE INDEX IF NOT EXISTS cr_fix_finding ON cr_finding_fix(finding_id);
   CREATE INDEX IF NOT EXISTS cr_cli_usage_at ON cr_cli_usage(at)`,
];

/** Who asked for a task typed into the workshop: the person at the keyboard. */
const TASK_ASKER = 'you';

const now = () => new Date().toISOString();
const id = () => randomUUID();
const bool = (value) => (value ? 1 : 0);
const nul = (value) => (value === undefined || value === '' ? null : value);

/**
 * A folder inside the clone, as a path git understands: relative, forward
 * slashes, no leading `./` or trailing `/`. Anything that climbs out of the
 * clone is refused rather than tidied, because it names a folder that is not
 * the repository's.
 */
function cleanFolder(value) {
  const text = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '').replace(/\/{2,}/g, '/');
  if (!text) return '';
  if (text.startsWith('/') || text.split('/').includes('..')) throw new Error('The migrations folder has to be a folder inside the repository, written relative to it.');
  return text;
}

/** One folder or several, one per line (commas work too): each cleaned like `cleanFolder`, duplicates dropped. */
function cleanFolders(value) {
  const out = [];
  for (const one of String(value ?? '').split(/[\n,;]+/)) {
    const clean = cleanFolder(one);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  if (out.length > 20) throw new Error('At most 20 migrations folders.');
  return out.join('\n');
}

function repoRow(row, decrypt) {
  if (!row) return null;
  let token = null;
  if (row.token_cipher) {
    try {
      token = decrypt(row.token_cipher);
    } catch {
      token = null;
    }
  }
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    owner: row.owner,
    slug: row.slug,
    localPath: row.local_path,
    token,
    hasToken: Boolean(row.token_cipher),
    tokenUnreadable: Boolean(row.token_cipher) && token === null,
    createdAt: row.created_at,
    projectKind: row.project_kind || null,
    defaultDepth: row.default_depth || null,
    defaultModel: row.default_model || '',
    autoReview: Boolean(row.auto_review),
    skipDrafts: Boolean(row.skip_drafts),
    skipTitles: row.skip_titles ?? '',
    skipAuthors: row.skip_authors ?? '',
    onlyTargets: row.only_targets ?? '',
    replyMode: row.reply_mode || 'DRAFT',
    hidden: Boolean(row.hidden),
    fixMode: row.fix_mode || 'MANUAL',
    checkCommand: row.check_command ?? null,
    publishMode: row.publish_mode || 'MANUAL',
    migrationsPath: row.migrations_path ?? null,
    alertChannel: row.alert_channel ?? null,
    baseUrl: row.base_url ?? null,
    /** Set on the copy a move to another forge leaves behind: the id of the repository that moved. */
    movedTo: row.moved_to ?? null,
  };
}

/** Everything that belongs to a repository's pull requests, rather than to the repository. */
const MOVED_WITH_A_REPO = ['cr_review', 'cr_finding', 'cr_publication', 'cr_pr_comment', 'cr_local_note', 'cr_reply_draft', 'cr_pr', 'cr_pr_approval', 'cr_finding_fix'];

/** `https://git.example.com/` and `git.example.com` alike, as `https://git.example.com`. Only https. */
function cleanBaseUrl(value) {
  const text = String(value ?? '').trim().replace(/\/+$/, '');
  if (!text) return null;
  const url = /^[a-z]+:\/\//i.test(text) ? text : `https://${text}`;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Not an address: ${text.slice(0, 80)}`);
  }
  if (parsed.protocol !== 'https:') throw new Error('The forge has to be reached over https.');
  /*
   * The server, not a repository on it. A clone address pasted here —
   * `…/team/app.git` — was kept whole, the API was then looked for under the
   * repository, and what came back was "not found: the token cannot see it".
   */
  let at = parsed.pathname.replace(/\/+$/, '');
  if (/\.git$/i.test(at)) at = at.replace(/\/[^/]+\/[^/]+\.git$/i, '');
  return `${parsed.origin}${at}`;
}

const reviewRow = (row) =>
  row && {
    id: row.id,
    repoId: row.repo_id,
    prId: Number(row.pr_id),
    prTitle: row.pr_title,
    headSha: row.head_sha,
    status: row.status,
    body: row.body,
    error: row.error,
    sessionId: row.session_id,
    costUsd: row.cost_usd,
    publishedUrl: row.published_url,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    depth: row.depth,
    projectKind: row.project_kind,
    model: row.model,
    trigger: row.trigger_kind,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    tokensCacheRead: row.tokens_cache_read,
    tokensCacheWrite: row.tokens_cache_write,
    deniedTools: row.denied_tools,
    resolutionSummary: row.resolution_summary,
    resolutionAt: row.resolution_at,
    resolutionHead: row.resolution_head,
    finalPassHead: row.final_pass_head,
    finalPassSummary: row.final_pass_summary,
    finalPassBlockers: row.final_pass_blockers,
    previousReviewId: row.previous_review_id,
    sinceSha: row.since_sha,
    prAuthor: row.pr_author,
    planReason: row.plan_reason,
    accountName: row.account_name,
  };

const findingRow = (row) =>
  row && {
    id: row.id,
    reviewId: row.review_id,
    repoId: row.repo_id,
    prId: Number(row.pr_id),
    filePath: row.file_path,
    lineNo: row.line_no ?? null,
    severity: row.severity,
    title: row.title,
    body: row.body,
    publishedId: row.published_id,
    createdAt: row.created_at,
    publishedUrl: row.published_url,
    dismissedAt: row.dismissed_at,
    publishError: row.publish_error,
    resolution: row.resolution,
    resolutionBy: row.resolution_by ?? null,
    resolutionCommit: row.resolution_commit ?? null,
    resolutionNote: row.resolution_note,
    followedUpAt: row.followed_up_at,
    closedAt: row.closed_at,
    suggestion: row.suggestion,
    category: row.category,
    askedBy: row.asked_by,
  };

const commentRow = (row) => ({
  commentId: row.comment_id,
  author: row.author,
  body: row.body,
  inlinePath: row.inline_path,
  inlineLine: row.inline_line ?? null,
  deleted: Boolean(row.is_deleted),
  ours: Boolean(row.is_ours),
  createdOn: row.created_on,
  parentId: row.parent_id,
});

const noteRow = (row) => ({
  id: row.id,
  repoId: row.repo_id,
  prId: Number(row.pr_id),
  filePath: row.file_path,
  lineNo: row.line_no ?? null,
  side: row.side,
  body: row.body,
  publishedId: row.published_id,
  publishedUrl: row.published_url,
  createdAt: row.created_at,
});

const replyRow = (row) =>
  row && {
    id: row.id,
    repoId: row.repo_id,
    prId: Number(row.pr_id),
    theirCommentId: row.their_comment_id,
    theirAuthor: row.their_author,
    theirBody: row.their_body,
    ourCommentId: row.our_comment_id,
    ourBody: row.our_body,
    filePath: row.file_path,
    lineNo: row.line_no ?? null,
    body: row.body,
    status: row.status,
    error: row.error,
    publishedId: row.published_id,
    publishedUrl: row.published_url,
    costUsd: row.cost_usd,
    createdAt: row.created_at,
    dismissedAt: row.dismissed_at,
  };

const prRow = (row) =>
  row && {
    repoId: row.repo_id,
    id: Number(row.pr_id),
    title: row.title,
    author: row.author,
    sourceBranch: row.source,
    targetBranch: row.target,
    headSha: row.head_sha,
    commentCount: row.comments,
    updatedOn: row.updated_on,
    createdOn: row.created_on,
    url: row.url,
    isDraft: Boolean(row.is_draft),
    state: row.state,
    description: row.description ?? '',
    authorEmail: row.author_email ?? null,
    firstSeenAt: row.first_seen_at,
    closedAt: row.closed_at,
    fetchedAt: row.fetched_at,
    /*
     * `null` is "nobody could tell" and an array is an answer — an empty one
     * meaning it merges clean. The panel has to keep those apart: saying a
     * branch is clean when the question was never answered is how somebody
     * presses Merge and finds out the hard way.
     */
    conflicts: row.conflicts == null ? null : JSON.parse(row.conflicts),
    conflictsAt: row.conflicts_at ?? null,
    /** The two commits that answer is about, `{target, source}` — the branch moving past `source` makes it stale. */
    conflictsShas: jsonObject(row.conflicts_shas),
    /** The forge's own answer to "does it merge" (GitHub mergeable_state, Forgejo mergeable): `{headSha, said, at}`, or null. */
    forgeMergeKept: jsonObject(row.forge_merge),
    /** The last merge from here that was refused: `{reason, message, headSha, at, checks?}`, or null. */
    mergeRefusal: jsonObject(row.merge_refusal),
    /** The build as last read: `{state, headSha, at, failed, pending}` (state SUCCESS/FAILED/PENDING/NONE), or null. */
    checks: jsonObject(row.checks),
    /** A merge the forge was asked to do itself once the build passes (Forgejo): `{headSha, at, strategy}`, or null. */
    autoMerge: jsonObject(row.auto_merge),
    /** When the approvals and change requests stored for it were last known to be current (read, or one given from here). */
    stancesSeenAt: row.stances_seen_at ?? null,
    /**
     * What the stances were read against: `{updatedOn, headSha, at, notes}` —
     * the pull request's last change on the forge then, and Forgejo's notes on
     * them. While the forge still shows that same last change, nobody has
     * approved or asked anything since, and the board can judge approvals.
     */
    stancesBasis: jsonObject(row.stances_basis),
    /**
     * The target's build after this pull request went in, watched a few times:
     * `{targetBranch, mergeCommit, mergedAt, by, strategy, reads, readAt, state, failed, notifiedAt}`
     * (state WATCHING, GREEN, RED, UNKNOWN). A merge that went through and broke
     * the target is still a merge that went wrong.
     */
    afterMerge: jsonObject(row.after_merge),
  };

/** A stored JSON object, or null for none — or for one a crash left half written. */
function jsonObject(text) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const jsonList = (text) => {
  try {
    const value = text ? JSON.parse(text) : [];
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

const fixRow = (row) =>
  row && {
    elsewhere: (() => {
      try {
        return row.elsewhere ? JSON.parse(row.elsewhere) : [];
      } catch {
        return [];
      }
    })(),
    id: row.id,
    findingId: row.finding_id,
    reviewId: row.review_id,
    repoId: row.repo_id,
    prId: Number(row.pr_id),
    branch: row.branch,
    state: row.state,
    sha: row.sha,
    summary: row.summary,
    error: row.error,
    sessionId: row.session_id,
    costUsd: row.cost_usd,
    workspace: row.workspace,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    returnedAt: row.returned_at,
    droppedAt: row.dropped_at ?? null,
    note: row.note ?? null,
    depth: row.depth ?? null,
    prompt: row.prompt ?? null,
    log: row.log ? String(row.log).split('\n') : [],
    options: jsonList(row.options),
    alternatives: row.alternatives ?? null,
    alsoResolves: jsonList(row.also_resolves),
    stuckAt: row.stuck_at ?? null,
    /** Pushed, then taken off the pull request's branch by a force-push of the author's. */
    lostAt: row.lost_at ?? null,
    /** Started by automatic mode after a review, not by a person. */
    automatic: Boolean(row.automatic),
    check: row.check_state ? { state: row.check_state, output: row.check_output ?? '', seconds: row.check_seconds ?? null } : null,
    replyId: row.reply_id,
    replyUrl: row.reply_url,
    replyError: row.reply_error,
    /** The thread told that a fix it had heard of is gone again (taken off by a force-push). */
    correctionId: row.correction_id ?? null,
    correctionError: row.correction_error ?? null,
    /** The thread told the fix is on the pull request's branch now ('before': handed back before that was said). */
    landedId: row.landed_id ?? null,
  };

const guidelineRow = (row) => ({
  id: row.id,
  repoId: row.repo_id,
  name: row.name,
  content: row.content,
  enabled: Boolean(row.enabled),
  source: row.source,
  createdAt: row.created_at,
  linkedPath: row.linked_path,
  linkedHash: row.linked_hash,
});

class ReviewStore {
  /**
   * @param {import('node:sqlite').DatabaseSync} db
   * @param {{encrypt: (text: string) => string, decrypt: (cipher: string) => string}} secrets
   */
  constructor(db, secrets) {
    this.db = db;
    /** When each target branch was last known to move (`repo\0branch` → ms): an answer asked before that is about the old target. */
    this.targetMovedAt = new Map();
    this.secrets = secrets ?? { encrypt: (text) => Buffer.from(text).toString('base64'), decrypt: (cipher) => Buffer.from(cipher, 'base64').toString() };
    this.#migrate();
  }

  #migrate() {
    this.db.exec('CREATE TABLE IF NOT EXISTS cr_schema (version INTEGER NOT NULL)');
    let row = this.db.prepare('SELECT version FROM cr_schema').get();
    if (!row) {
      this.db.prepare('INSERT INTO cr_schema (version) VALUES (0)').run();
      row = { version: 0 };
    }
    if (row.version > MIGRATIONS.length) {
      throw new Error(`The Code Reviewer tables are at version ${row.version}, newer than this build knows (${MIGRATIONS.length}). Update Smart Terminal.`);
    }
    for (let version = row.version; version < MIGRATIONS.length; version++) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[version]);
        this.db.prepare('UPDATE cr_schema SET version = ?').run(version + 1);
      });
    }
  }

  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      // A pref written inside it is undone, and so must be the copy of it.
      this.prefsKept = null;
      this.factsKept = null;
      throw error;
    }
  }

  /**
   * The statement for this SQL, compiled once. The sweeps ask the same few dozen
   * questions every couple of minutes, for ever; a few are built with a list in
   * them, so the cache is emptied when it grows past what the fixed ones need.
   */
  statement(sql) {
    this.compiled ??= new Map();
    let kept = this.compiled.get(sql);
    if (!kept) {
      if (this.compiled.size >= 400) this.compiled.clear();
      kept = this.db.prepare(sql);
      this.compiled.set(sql, kept);
    }
    return kept;
  }

  all(sql, ...params) {
    return this.statement(sql).all(...params);
  }

  get(sql, ...params) {
    return this.statement(sql).get(...params);
  }

  run(sql, ...params) {
    // Any write to the prefs forgets the copy prefs() keeps.
    if (sql.includes('cr_pref')) this.prefsKept = null;
    // And any write at all, what boardFacts() worked out.
    this.factsKept = null;
    return this.statement(sql).run(...params);
  }

  // --- preferences -------------------------------------------------------

  pref(key, fallback = null) {
    const row = this.get('SELECT v FROM cr_pref WHERE k = ?', key);
    return row ? row.v : fallback;
  }

  setPref(key, value) {
    if (value === null || value === undefined) this.run('DELETE FROM cr_pref WHERE k = ?', key);
    else this.run('INSERT INTO cr_pref (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', key, String(value));
  }

  /** Every pref under `prefix` but the `keep` keys removed: what was kept per PR, once the PR is gone. */
  dropPrefsExcept(prefix, keep = []) {
    const like = `${String(prefix).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const kept = new Set(keep);
    for (const row of this.all("SELECT k FROM cr_pref WHERE k LIKE ? ESCAPE '\\'", like)) {
      if (!kept.has(row.k)) this.run('DELETE FROM cr_pref WHERE k = ?', row.k);
    }
  }

  /*
   * Every pref, as one object, kept until a pref is written.
   *
   * The table also holds what is kept per pull request — reminders, conflict
   * checks, cross-repo fixes — so on a real install it is hundreds of rows and
   * megabytes of JSON, and the sweeps asked for all of it on every round:
   * close to 100 ms of the main process each time. Callers only read it.
   */
  prefs() {
    if (!this.prefsKept) this.prefsKept = Object.freeze(Object.fromEntries(this.all('SELECT k, v FROM cr_pref').map((row) => [row.k, row.v])));
    return this.prefsKept;
  }

  // --- repositories --------------------------------------------------------

  repos({ withHidden = true } = {}) {
    const rows = this.all(`SELECT * FROM cr_repo ${withHidden ? '' : 'WHERE hidden = 0'} ORDER BY name COLLATE NOCASE`);
    return rows.map((row) => repoRow(row, this.secrets.decrypt));
  }

  repo(repoId) {
    return repoRow(this.get('SELECT * FROM cr_repo WHERE id = ?', repoId), this.secrets.decrypt);
  }

  saveRepo(input) {
    const existing = input.id ? this.get('SELECT * FROM cr_repo WHERE id = ?', input.id) : null;
    const token = typeof input.token === 'string' && input.token.trim() ? this.secrets.encrypt(input.token.trim()) : existing?.token_cipher ?? null;
    const values = [
      String(input.name).trim(),
      input.localPath,
      token,
      nul(input.projectKind),
      nul(input.defaultDepth),
      input.defaultModel ?? '',
      bool(input.autoReview),
      bool(input.skipDrafts ?? true),
      input.skipTitles ?? 'DO NOT MERGE,WIP',
      input.skipAuthors ?? '',
      input.onlyTargets ?? '',
      input.replyMode ?? 'DRAFT',
      // The edit form does not carry it: an edit leaves a hidden repository hidden.
      input.hidden === undefined ? (existing?.hidden ?? 0) : bool(input.hidden),
      input.fixMode ?? 'MANUAL',
      // Undefined leaves what is stored: the edit form may not carry it.
      input.checkCommand === undefined ? (existing?.check_command ?? null) : nul(String(input.checkCommand).trim()),
      // The same for these three: an older caller that does not send them leaves them as they were.
      input.publishMode === undefined ? (existing?.publish_mode ?? 'MANUAL') : input.publishMode || 'MANUAL',
      input.migrationsPath === undefined ? (existing?.migrations_path ?? null) : nul(cleanFolders(input.migrationsPath)),
      input.alertChannel === undefined ? (existing?.alert_channel ?? null) : nul(String(input.alertChannel ?? '').trim()),
      input.baseUrl === undefined ? (existing?.base_url ?? null) : nul(cleanBaseUrl(input.baseUrl)),
    ];
    if (existing) {
      this.run(
        `UPDATE cr_repo SET name=?, local_path=?, token_cipher=?, project_kind=?, default_depth=?, default_model=?, auto_review=?,
           skip_drafts=?, skip_titles=?, skip_authors=?, only_targets=?, reply_mode=?, hidden=?, fix_mode=?, check_command=?,
           publish_mode=?, migrations_path=?, alert_channel=?, base_url=? WHERE id=?`,
        ...values,
        existing.id,
      );
      return this.repo(existing.id);
    }
    const repoId = input.id || id();
    this.run(
      `INSERT INTO cr_repo (name, local_path, token_cipher, project_kind, default_depth, default_model, auto_review, skip_drafts,
         skip_titles, skip_authors, only_targets, reply_mode, hidden, fix_mode, check_command, publish_mode, migrations_path, alert_channel, base_url,
         id, provider, owner, slug, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ...values,
      repoId,
      input.provider,
      String(input.owner).trim(),
      String(input.slug).trim(),
      input.createdAt ?? now(),
    );
    return this.repo(repoId);
  }

  setHidden(repoId, hidden) {
    this.run('UPDATE cr_repo SET hidden = ? WHERE id = ?', bool(hidden), repoId);
  }

  /**
   * A repository that moved to another forge: the same clone, settings and
   * guidelines, now read from there.
   *
   * What it had on the old forge — pull requests, reviews, findings, drafts —
   * is kept, but under a hidden repository of its own named after where it
   * was: the new forge numbers its pull requests from one again, and #12 there
   * is not #12 here. Mixed, a review of one would be shown as the other's.
   */
  moveRepo(repoId, { provider, baseUrl = null, owner, slug, token = null }) {
    const before = this.get('SELECT * FROM cr_repo WHERE id = ?', repoId);
    if (!before) throw new Error('That repository is gone.');
    const archiveId = id();
    const label = { BITBUCKET: 'Bitbucket', GITHUB: 'GitHub', FORGEJO: 'Forgejo' }[before.provider] ?? before.provider;
    this.transaction(() => {
      this.run('UPDATE cr_repo SET provider = ?, base_url = ?, owner = ?, slug = ?, token_cipher = COALESCE(?, token_cipher) WHERE id = ?',
        provider, nul(cleanBaseUrl(baseUrl)), String(owner).trim(), String(slug).trim(), token ? this.secrets.encrypt(String(token).trim()) : null, repoId);
      const columns = Object.keys(before).filter((column) => !['id', 'name', 'hidden', 'auto_review', 'moved_to'].includes(column));
      this.run(
        `INSERT INTO cr_repo (id, name, hidden, auto_review, moved_to, ${columns.join(', ')}) VALUES (?, ?, 1, 0, ?, ${columns.map(() => '?').join(', ')})`,
        archiveId, `${before.name} (${label})`, repoId, ...columns.map((column) => before[column]),
      );
      for (const table of MOVED_WITH_A_REPO) this.run(`UPDATE ${table} SET repo_id = ? WHERE repo_id = ?`, archiveId, repoId);
      /*
       * What is about the clone and the sessions working in it — who is in it,
       * their claims, the migration numbers — stays with the repository. What
       * a session said about one pull request, and the files it touched there,
       * are that pull request's and go with it. What was waiting to be
       * reviewed was waiting on the old forge, and goes; a clash between old
       * pull requests is worked out again from the new ones.
       */
      this.run('UPDATE cr_bus_touch SET repo_id = ? WHERE repo_id = ?', archiveId, repoId);
      this.run('UPDATE cr_bus_message SET repo_id = ? WHERE repo_id = ? AND pr_id IS NOT NULL', archiveId, repoId);
      this.run('DELETE FROM cr_pending_job WHERE repo_id = ?', repoId);
      this.run('DELETE FROM cr_migration_clash WHERE repo_id = ?', repoId);
      this.run('DELETE FROM cr_pr_meta WHERE repo_id = ?', repoId);
      /*
       * The archive is never read again, so what was open stays open for
       * ever unless it says otherwise: it was moved. And it keeps no folder to
       * watch and no room to tell — the live repository does that.
       */
      this.run("UPDATE cr_pr SET state = 'MOVED', closed_at = COALESCE(closed_at, ?) WHERE repo_id = ? AND state = 'OPEN'", now(), archiveId);
      this.run('UPDATE cr_repo SET migrations_path = NULL, alert_channel = NULL WHERE id = ?', archiveId);
      // What is kept per pull request, by key: `reminded:<repo>#<pr>` and the like.
      for (const row of this.all("SELECT k FROM cr_pref WHERE instr(k, ? || '#') > 0", repoId)) {
        this.run('UPDATE OR REPLACE cr_pref SET k = ? WHERE k = ?', row.k.split(`${repoId}#`).join(`${archiveId}#`), row.k);
      }
    });
    return { repo: this.repo(repoId), archive: this.repo(archiveId) };
  }

  /** Everything the repository owns goes with it; cascades cover reviews and findings, the rest by hand. */
  deleteRepo(repoId) {
    // What it left on the forge it moved from goes with it: hidden, nobody could reach it — and it would hold the old address for ever.
    for (const archive of this.all('SELECT id FROM cr_repo WHERE moved_to = ?', repoId)) this.deleteRepo(archive.id);
    this.transaction(() => {
      for (const table of ['cr_finding', 'cr_publication', 'cr_pr_comment', 'cr_local_note', 'cr_reply_draft', 'cr_pr', 'cr_pr_meta', 'cr_pr_approval', 'cr_pending_job', 'cr_guideline', 'cr_finding_fix', 'cr_bus_claim', 'cr_bus_touch', 'cr_migration_slot', 'cr_migration_clash']) {
        this.run(`DELETE FROM ${table} WHERE repo_id = ?`, repoId);
      }
      this.run('DELETE FROM cr_review WHERE repo_id = ?', repoId);
      this.run('DELETE FROM cr_repo WHERE id = ?', repoId);
    });
  }

  // --- pull requests ---------------------------------------------------------

  pr(repoId, prId) {
    return prRow(this.get('SELECT * FROM cr_pr WHERE repo_id = ? AND pr_id = ?', repoId, prId));
  }

  prs(repoId, { states } = {}) {
    // Filtered in SQL: a repository's merged and declined history is most of its
    // rows, and every one was parsed only to be thrown away, ten times a sweep.
    if (states?.length) {
      const marks = states.map(() => '?').join(', ');
      return this.all(`SELECT * FROM cr_pr WHERE repo_id = ? AND state IN (${marks})`, repoId, ...states).map(prRow);
    }
    return this.all('SELECT * FROM cr_pr WHERE repo_id = ?', repoId).map(prRow);
  }

  openPrs() {
    return this.all("SELECT p.* FROM cr_pr p JOIN cr_repo r ON r.id = p.repo_id WHERE p.state = 'OPEN'").map(prRow);
  }

  prMeta(repoId) {
    return this.get('SELECT * FROM cr_pr_meta WHERE repo_id = ?', repoId) ?? null;
  }

  /**
   * Store what the forge said about one PR. Returns true when the PR was never
   * seen before — the signal for "new PR" notifications — which is not the same
   * as "not in the table": a PR first stored as history is not news.
   */
  /** What stands in the way of this branch landing, as of now. */
  /** Why the last merge from here was refused (null: it was not, or it no longer matters). Survives a restart. */
  setMergeRefusal(repoId, prId, refusal) {
    this.run('UPDATE cr_pr SET merge_refusal = ? WHERE repo_id = ? AND pr_id = ?', refusal ? JSON.stringify(refusal) : null, repoId, Number(prId));
  }

  /** A merge scheduled on the forge for when the build passes, or null when there is none (any more). */
  setAutoMerge(repoId, prId, autoMerge) {
    this.run('UPDATE cr_pr SET auto_merge = ? WHERE repo_id = ? AND pr_id = ?', autoMerge ? JSON.stringify(autoMerge) : null, repoId, Number(prId));
  }

  /** The stances stored for a pull request were current at `at`: a refusal about approvals made before that is weighed against them. */
  setStancesSeen(repoId, prId, at) {
    this.run('UPDATE cr_pr SET stances_seen_at = ? WHERE repo_id = ? AND pr_id = ?', at, repoId, Number(prId));
  }

  /** What the stances just read were read against (see prRow `stancesBasis`). */
  setStancesBasis(repoId, prId, basis) {
    this.run('UPDATE cr_pr SET stances_basis = ? WHERE repo_id = ? AND pr_id = ?', basis ? JSON.stringify(basis) : null, repoId, Number(prId));
  }

  /**
   * What each target branch of a repository requires, as last read:
   * `{ "<provider>\u0000<branch>": {at, rules} }`. Kept so a restart still
   * knows that `main` needs two approvals before any pull request into it is
   * opened again; it goes with the repository's other list state on a move.
   */
  mergeRulesKept(repoId) {
    return jsonObject(this.prMeta(repoId)?.merge_rules) ?? {};
  }

  setMergeRulesKept(repoId, kept) {
    if (!this.prMeta(repoId)) this.setPrMeta(repoId, {});
    this.run('UPDATE cr_pr_meta SET merge_rules = ? WHERE repo_id = ?', JSON.stringify(kept ?? {}), repoId);
  }

  /**
   * The conflicts foreseen between open pull requests, as worked out: pair key
   * (target, first and second commit) → files. Kept so a restart shows them at
   * the first sweep without a merge-tree per pair again.
   */
  foreseenKept(repoId) {
    return jsonObject(this.prMeta(repoId)?.foreseen) ?? {};
  }

  setForeseenKept(repoId, pairs) {
    if (!this.prMeta(repoId)) this.setPrMeta(repoId, {});
    this.run('UPDATE cr_pr_meta SET foreseen = ? WHERE repo_id = ?', JSON.stringify(pairs ?? {}), repoId);
  }

  /**
   * What the forge last said about whether it merges, for one head. Kept: a
   * GitHub list says nothing about it, so after a restart only the pull
   * requests opened since had the forge's word.
   */
  setForgeMerge(repoId, prId, said) {
    this.run('UPDATE cr_pr SET forge_merge = ? WHERE repo_id = ? AND pr_id = ?', said ? JSON.stringify(said) : null, repoId, Number(prId));
  }

  /** The target's build after the merge, as watched (see prRow.afterMerge). */
  setAfterMerge(repoId, prId, value) {
    this.run('UPDATE cr_pr SET after_merge = ? WHERE repo_id = ? AND pr_id = ?', value ? JSON.stringify(value) : null, repoId, Number(prId));
  }

  /** The pull requests of a repository whose target's build is watched or was seen red after their merge. */
  afterMergeWatched(repoId) {
    return this.all('SELECT * FROM cr_pr WHERE repo_id = ? AND after_merge IS NOT NULL', repoId).map(prRow);
  }

  /** How the build stands on a head, as the forge last said. */
  setChecks(repoId, prId, checks) {
    this.run('UPDATE cr_pr SET checks = ? WHERE repo_id = ? AND pr_id = ?', checks ? JSON.stringify(checks) : null, repoId, Number(prId));
  }

  /**
   * The answer to "does it land", with the two commits it was worked out for.
   *
   * `askedAt` is when the refs it used were read. If the target was seen to
   * move after that (another pull request merged into it), the answer is about
   * the old target: it is kept as a guess but not stamped, so it reads
   * "merges?" and is asked again — before, a sweep that had fetched just
   * before a merge stamped its answer after staleConflictsInto cleared it, and
   * the old answer passed for fresh for ten minutes. Returns whether stamped.
   */
  setConflicts(repoId, prId, paths, { shas = null, askedAt = null } = {}) {
    const target = this.get('SELECT target FROM cr_pr WHERE repo_id = ? AND pr_id = ?', repoId, Number(prId))?.target;
    const moved = target != null ? this.targetMovedAt.get(`${repoId}\0${target}`) : null;
    const stamp = !(askedAt != null && moved != null && moved > askedAt);
    this.run('UPDATE cr_pr SET conflicts = ?, conflicts_at = ?, conflicts_shas = ? WHERE repo_id = ? AND pr_id = ?',
      paths == null ? null : JSON.stringify(paths), stamp ? now() : null, shas ? JSON.stringify(shas) : null, repoId, Number(prId));
    return stamp;
  }

  /**
   * Every open pull request into `target` asks again whether it lands.
   *
   * An answer is trusted for a while when nothing about its own pull request
   * changed — but the target moving is a change too, and the commonest one is
   * another pull request merging into it. The one built on top of a branch
   * just squashed into develop went on reading "merges cleanly" for ten
   * minutes while it had seven conflicts.
   */
  staleConflictsInto(repoId, target, exceptPrId = null) {
    this.targetMovedAt.set(`${repoId}\0${target}`, Date.now());
    this.run("UPDATE cr_pr SET conflicts_at = NULL WHERE repo_id = ? AND target = ? AND state = 'OPEN' AND pr_id IS NOT ?",
      repoId, String(target), exceptPrId == null ? null : Number(exceptPrId));
  }

  // --- migration numbers taken twice ---------------------------------------------

  /** The clashes a repository has now, each with who is in it and what the room was told. */
  migrationClashes(repoId) {
    return this.all('SELECT * FROM cr_migration_clash WHERE repo_id = ? ORDER BY number', repoId).map((row) => ({
      repoId: row.repo_id,
      number: row.number,
      members: JSON.parse(row.members),
      signature: row.signature,
      seenAt: row.seen_at,
      notifiedSignature: row.notified_signature ?? null,
      notifiedAt: row.notified_at ?? null,
      notifyResult: row.notify_result ?? null,
    }));
  }

  /**
   * Replace a repository's clashes with the ones that stand now. A clash that
   * was already known keeps when it was first seen and what the room was told;
   * one that is gone is gone.
   */
  setMigrationClashes(repoId, clashes) {
    this.transaction(() => {
      const keep = new Set(clashes.map((clash) => clash.number));
      for (const row of this.all('SELECT number FROM cr_migration_clash WHERE repo_id = ?', repoId)) {
        if (!keep.has(row.number)) this.run('DELETE FROM cr_migration_clash WHERE repo_id = ? AND number = ?', repoId, row.number);
      }
      for (const clash of clashes) {
        this.run(
          `INSERT INTO cr_migration_clash (repo_id, number, members, signature, seen_at) VALUES (?,?,?,?,?)
           ON CONFLICT(repo_id, number) DO UPDATE SET members = excluded.members, signature = excluded.signature`,
          repoId, clash.number, JSON.stringify(clash.members), clash.signature, now(),
        );
      }
    });
  }

  noteMigrationClashTold(repoId, number, signature, result) {
    this.run('UPDATE cr_migration_clash SET notified_signature = ?, notified_at = ?, notify_result = ? WHERE repo_id = ? AND number = ?',
      signature, now(), result, repoId, number);
  }

  upsertPr(repoId, pr, { fetched = true } = {}) {
    const before = this.get('SELECT first_seen_at, state FROM cr_pr WHERE repo_id = ? AND pr_id = ?', repoId, pr.id);
    const stamp = now();
    this.run(
      `INSERT INTO cr_pr (repo_id, pr_id, title, author, source, target, head_sha, comments, updated_on, created_on, url, is_draft, state, description, first_seen_at, closed_at, fetched_at, author_email)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(repo_id, pr_id) DO UPDATE SET title=excluded.title, author=excluded.author, source=excluded.source, target=excluded.target,
         head_sha=CASE WHEN excluded.head_sha <> '' THEN excluded.head_sha ELSE cr_pr.head_sha END, comments=excluded.comments,
         updated_on=excluded.updated_on, created_on=CASE WHEN excluded.created_on <> '' THEN excluded.created_on ELSE cr_pr.created_on END,
         url=excluded.url, is_draft=excluded.is_draft, state=excluded.state,
         description=COALESCE(NULLIF(excluded.description, ''), cr_pr.description),
         closed_at=CASE WHEN excluded.state <> 'OPEN' THEN COALESCE(cr_pr.closed_at, excluded.closed_at) ELSE NULL END,
         fetched_at=excluded.fetched_at, author_email=COALESCE(excluded.author_email, cr_pr.author_email)`,
      repoId,
      pr.id,
      pr.title ?? '',
      pr.author ?? '',
      pr.sourceBranch ?? '',
      pr.targetBranch ?? '',
      pr.headSha ?? '',
      Number(pr.commentCount ?? 0),
      pr.updatedOn ?? '',
      pr.createdOn ?? '',
      pr.url ?? '',
      bool(pr.isDraft),
      pr.state ?? 'OPEN',
      pr.description ?? '',
      stamp,
      pr.state && pr.state !== 'OPEN' ? stamp : null,
      fetched ? stamp : null,
      pr.authorEmail || null,
    );
    return !before;
  }

  /**
   * A PR known as open that is missing from a fresh, non-empty open list was
   * closed somewhere else. How it ended is unknown, so it is declined unless the
   * forge said otherwise: "merged" by default would be a happy ending that may
   * not have happened. An empty list counts: the forge client throws on every
   * failure, so an empty answer here is a successful "nothing is open", never a
   * failure dressed as one. (The original ignored empty lists because its loader
   * could not tell the two apart, and a repository whose last PR closed kept it
   * open forever.) A 304 never reaches this — it carries no list at all.
   */
  reconcileOpen(repoId, openIds) {
    const known = this.all("SELECT pr_id FROM cr_pr WHERE repo_id = ? AND state = 'OPEN'", repoId).map((row) => Number(row.pr_id));
    const gone = known.filter((prId) => !openIds.includes(prId));
    for (const prId of gone) {
      this.run("UPDATE cr_pr SET state = 'DECLINED', closed_at = COALESCE(closed_at, ?) WHERE repo_id = ? AND pr_id = ?", now(), repoId, prId);
      // Gone from the open list, most likely merged: what it targeted has moved.
      const target = this.get('SELECT target FROM cr_pr WHERE repo_id = ? AND pr_id = ?', repoId, prId)?.target;
      if (target) this.staleConflictsInto(repoId, target, prId);
    }
    return gone;
  }

  setPrMeta(repoId, { etag, fetchedAt, sweptAt } = {}) {
    const current = this.prMeta(repoId) ?? {};
    this.run(
      'INSERT INTO cr_pr_meta (repo_id, etag, fetched_at, swept_at) VALUES (?,?,?,?) ON CONFLICT(repo_id) DO UPDATE SET etag=excluded.etag, fetched_at=excluded.fetched_at, swept_at=excluded.swept_at',
      repoId,
      etag === undefined ? current.etag ?? null : etag,
      fetchedAt === undefined ? current.fetched_at ?? null : fetchedAt,
      sweptAt === undefined ? current.swept_at ?? null : sweptAt,
    );
  }

  /**
   * Why the last read of a repository failed, or null once one worked. Kept on
   * the repository rather than thrown at whoever pressed Refresh: a toast that
   * truncates an HTTP body and goes away tells nobody which repository, or what
   * to do about it.
   */
  setReadError(repoId, message) {
    if (!this.prMeta(repoId)) this.setPrMeta(repoId, {});
    this.run('UPDATE cr_pr_meta SET error = ?, error_at = ? WHERE repo_id = ?', message ? String(message).slice(0, 2000) : null, message ? new Date().toISOString() : null, repoId);
  }

  // --- approvals ------------------------------------------------------------

  syncApprovals(repoId, prId, pr) {
    this.transaction(() => {
      const stances = [
        ...(pr.approvedBy ?? []).map((who) => [who, 'APPROVED']),
        ...(pr.changesRequestedBy ?? []).map((who) => [who, 'CHANGES_REQUESTED']),
      ];
      const before = this.all('SELECT approved_by, by_us, approved_at, state FROM cr_pr_approval WHERE repo_id = ? AND pr_id = ?', repoId, prId);
      /*
       * Which of these is us, matched the way people are matched everywhere
       * else: without regard to case.
       *
       * Our own row is written under the "your name on the forge" setting,
       * which is free text and defaults to empty — stored as the literal "us" —
       * while the forge reports a display name. An exact byte match therefore
       * failed for almost everybody, and the next refresh, ten minutes later,
       * quietly rebuilt the row with `by_us = 0`. "Changes requested by us"
       * vanished from the board, and the rule that chases a branch nobody has
       * pushed to could never fire again on that pull request.
       */
      const fold = (who) => String(who ?? '').trim().toLowerCase();
      const me = fold(this.pref('me.author', ''));
      const ours = new Set(before.filter((row) => row.by_us).map((row) => fold(row.approved_by)));
      if (me) ours.add(me);
      const isUs = (who) => ours.has(fold(who));
      /*
       * When somebody took this position, not when we last looked.
       *
       * Every sync rewrote the whole table with the current moment, so a stance
       * held for a week always read as taken seconds ago — which made "changes
       * requested five days ago and nothing has moved" a question nobody could
       * answer. The stamp now moves only when the position itself changes.
       */
      const since = new Map(before.map((row) => [`${row.approved_by}\u0000${row.state}`, row.approved_at]));
      this.run('DELETE FROM cr_pr_approval WHERE repo_id = ? AND pr_id = ?', repoId, prId);
      for (const [who, state] of stances) {
        this.run('INSERT OR REPLACE INTO cr_pr_approval (repo_id, pr_id, approved_by, by_us, approved_at, state) VALUES (?,?,?,?,?,?)',
          repoId, prId, who, bool(isUs(who)), since.get(`${who}\u0000${state}`) ?? now(), state);
      }
    });
  }

  /**
   * How long each author has kept a pull request waiting, and on which ones.
   *
   * Measured from the moment we asked for changes to the moment a commit
   * arrived — or to now, for the ones still waiting. Only pull requests where
   * *we* asked: "how long do they take" is a question about an answer somebody
   * owes, and a pull request nobody asked anything of owes nothing.
   *
   * Read rather than kept. Every part of it is already written down, and a
   * second copy of a number is a second thing to get wrong.
   */
  fixClocks({ since = null } = {}) {
    const rows = this.all(
      `SELECT p.repo_id, p.pr_id, p.author, p.title, p.state, p.head_sha, p.updated_on,
              a.approved_at AS asked_at,
              (SELECT r.head_sha FROM cr_review r
                WHERE r.repo_id = p.repo_id AND r.pr_id = p.pr_id AND r.status = 'DONE'
                ORDER BY r.created_at DESC LIMIT 1) AS reviewed_sha
         FROM cr_pr p
         JOIN cr_pr_approval a
           ON a.repo_id = p.repo_id AND a.pr_id = p.pr_id
          AND a.state = 'CHANGES_REQUESTED' AND a.by_us = 1
        WHERE (?1 IS NULL OR a.approved_at >= ?1)`,
      since,
    );
    return rows.map((row) => {
      /*
       * A branch that has moved since we looked is a branch somebody worked on,
       * and that is where the clock stops — whatever the calendar says. The
       * ones still on the same commit are still running, so their number is
       * measured to now and grows while nobody does anything.
       */
      const moved = Boolean(row.reviewed_sha && row.head_sha && row.reviewed_sha !== row.head_sha);
      const from = Date.parse(row.asked_at ?? '');
      const to = moved ? Date.parse(row.updated_on ?? '') : Date.now();
      const days = Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, (to - from) / 86400000) : null;
      return {
        repoId: row.repo_id,
        prId: row.pr_id,
        author: row.author ?? '',
        title: row.title ?? '',
        open: row.state === 'OPEN',
        askedAt: row.asked_at ?? null,
        answered: moved,
        days: days === null ? null : Math.round(days * 10) / 10,
      };
    });
  }

  recordStance(repoId, prId, who, state) {
    this.run('DELETE FROM cr_pr_approval WHERE repo_id = ? AND pr_id = ? AND by_us = 1', repoId, prId);
    this.run('INSERT OR REPLACE INTO cr_pr_approval (repo_id, pr_id, approved_by, by_us, approved_at, state) VALUES (?,?,?,1,?,?)', repoId, prId, who || 'us', now(), state);
  }

  clearOurStance(repoId, prId) {
    this.run('DELETE FROM cr_pr_approval WHERE repo_id = ? AND pr_id = ? AND by_us = 1', repoId, prId);
  }

  approvals(repoId, prId) {
    return this.all('SELECT * FROM cr_pr_approval WHERE repo_id = ? AND pr_id = ?', repoId, prId).map((row) => ({ who: row.approved_by, byUs: Boolean(row.by_us), state: row.state, at: row.approved_at }));
  }

  // --- reviews -------------------------------------------------------------

  review(reviewId) {
    return reviewRow(this.get('SELECT * FROM cr_review WHERE id = ?', reviewId));
  }

  reviewsFor(repoId, prId) {
    return this.all('SELECT * FROM cr_review WHERE repo_id = ? AND pr_id = ? ORDER BY created_at DESC', repoId, prId).map(reviewRow);
  }

  latestDone(repoId, prId) {
    return reviewRow(this.get("SELECT * FROM cr_review WHERE repo_id = ? AND pr_id = ? AND status = 'DONE' ORDER BY created_at DESC LIMIT 1", repoId, prId));
  }

  /** The review a PR's screen is about: the latest finished one, or failing that the latest of any kind. */
  currentReview(repoId, prId) {
    return this.latestDone(repoId, prId) ?? reviewRow(this.get('SELECT * FROM cr_review WHERE repo_id = ? AND pr_id = ? ORDER BY created_at DESC LIMIT 1', repoId, prId));
  }

  /**
   * Whether this head was reviewed already. On a repository that moved forge,
   * the same commit reviewed there counts too, whatever number it had: the
   * branch did not change by moving, and the watch would otherwise pay for
   * every open pull request again the first time it looks.
   */
  existsForHead(repoId, prId, headSha) {
    if (this.get('SELECT 1 FROM cr_review WHERE repo_id = ? AND pr_id = ? AND head_sha = ? LIMIT 1', repoId, prId, headSha)) return true;
    return Boolean(headSha && this.get('SELECT 1 FROM cr_review WHERE head_sha = ? AND repo_id IN (SELECT id FROM cr_repo WHERE moved_to = ?) LIMIT 1', headSha, repoId));
  }

  doneForHead(repoId, prId, headSha) {
    return reviewRow(this.get("SELECT * FROM cr_review WHERE repo_id = ? AND pr_id = ? AND head_sha = ? AND status = 'DONE' ORDER BY created_at DESC LIMIT 1", repoId, prId, headSha));
  }

  startReview({ repoId, prId, prTitle, headSha, depth, kind, model, auto, previousReviewId, sinceSha, prAuthor, planReason }) {
    const reviewId = id();
    this.run(
      `INSERT INTO cr_review (id, repo_id, pr_id, pr_title, head_sha, status, created_at, depth, project_kind, model, trigger_kind, previous_review_id, since_sha, pr_author, plan_reason)
       VALUES (?,?,?,?,?,'RUNNING',?,?,?,?,?,?,?,?,?)`,
      reviewId,
      repoId,
      prId,
      prTitle ?? '',
      headSha ?? '',
      now(),
      depth ?? null,
      kind ?? null,
      model ?? null,
      auto ? 'AUTO' : 'MANUAL',
      previousReviewId ?? null,
      sinceSha ?? null,
      prAuthor ?? null,
      planReason ?? null,
    );
    return reviewId;
  }

  failReview(reviewId, message, status = 'FAILED') {
    this.run('UPDATE cr_review SET status = ?, error = ?, finished_at = ? WHERE id = ?', status, String(message ?? '').slice(0, 4000), now(), reviewId);
  }

  finishReview(reviewId, { body, sessionId, costUsd, tokensIn, tokensOut, cacheRead, cacheWrite, deniedTools, accountName }) {
    this.run(
      `UPDATE cr_review SET status = 'DONE', body = ?, session_id = ?, cost_usd = ?, tokens_in = ?, tokens_out = ?, tokens_cache_read = ?,
         tokens_cache_write = ?, denied_tools = ?, account_name = ?, finished_at = ?, error = NULL WHERE id = ?`,
      body,
      sessionId ?? null,
      costUsd ?? 0,
      tokensIn ?? 0,
      tokensOut ?? 0,
      cacheRead ?? 0,
      cacheWrite ?? 0,
      nul(deniedTools),
      accountName ?? null,
      now(),
      reviewId,
    );
  }

  saveReviewBody(reviewId, body) {
    this.run('UPDATE cr_review SET body = ? WHERE id = ?', body, reviewId);
  }

  markReviewPublished(reviewId, url) {
    this.run('UPDATE cr_review SET published_url = ? WHERE id = ?', url, reviewId);
  }

  /** The last inline comment went out: the review counts as published, or the PR keeps saying "to publish". */
  markPublishedIfComplete(reviewId, url) {
    const pending = this.get('SELECT COUNT(*) AS n FROM cr_finding WHERE review_id = ? AND published_id IS NULL AND dismissed_at IS NULL AND closed_at IS NULL', reviewId).n;
    if (pending === 0) this.run('UPDATE cr_review SET published_url = COALESCE(published_url, ?) WHERE id = ?', url, reviewId);
  }

  setResolutionSummary(reviewId, text, head) {
    this.run('UPDATE cr_review SET resolution_summary = ?, resolution_at = ?, resolution_head = ? WHERE id = ?', text, now(), head, reviewId);
  }

  setFinalPass(reviewId, head, summary, blockers) {
    this.run('UPDATE cr_review SET final_pass_head = ?, final_pass_summary = ?, final_pass_blockers = ? WHERE id = ?', head, summary, blockers, reviewId);
  }

  /** Reviews left RUNNING by a process that is gone: queued to resume, and marked failed so nothing waits on them. */
  orphanedRuns() {
    const rows = this.all("SELECT * FROM cr_review WHERE status = 'RUNNING'").map(reviewRow);
    for (const review of rows) {
      this.run(
        'INSERT INTO cr_pending_job (id, repo_id, pr_id, depth, kind, model, auto, attempts, created_at) VALUES (?,?,?,?,?,?,?,0,?) ON CONFLICT(repo_id, pr_id) DO NOTHING',
        id(),
        review.repoId,
        review.prId,
        review.depth,
        review.projectKind,
        review.model,
        bool(review.trigger === 'AUTO'),
        now(),
      );
      this.failReview(review.id, 'Smart Terminal closed while this review was running. It will be resumed.', 'FAILED');
    }
    return rows.length;
  }

  pendingJobs() {
    return this.all('SELECT * FROM cr_pending_job ORDER BY created_at');
  }

  bumpPendingJob(jobId) {
    this.run('UPDATE cr_pending_job SET attempts = attempts + 1 WHERE id = ?', jobId);
  }

  dropPendingJob(jobId) {
    this.run('DELETE FROM cr_pending_job WHERE id = ?', jobId);
  }

  // --- findings ------------------------------------------------------------

  finding(findingId) {
    return findingRow(this.get('SELECT * FROM cr_finding WHERE id = ?', findingId));
  }

  findingsForReview(reviewId) {
    return this.all('SELECT * FROM cr_finding WHERE review_id = ? ORDER BY CASE severity WHEN \'blocker\' THEN 0 WHEN \'major\' THEN 1 ELSE 2 END, file_path, line_no', reviewId).map(findingRow);
  }

  findingsForPr(repoId, prId) {
    return this.all('SELECT * FROM cr_finding WHERE repo_id = ? AND pr_id = ? ORDER BY created_at', repoId, prId).map(findingRow);
  }

  /** A rerun replaces what that run found — but never what somebody else asked for. */
  replaceFindings(reviewId, repoId, prId, findings) {
    this.transaction(() => {
      this.run('DELETE FROM cr_finding WHERE review_id = ? AND asked_by IS NULL', reviewId);
      for (const finding of findings) {
        this.run(
          'INSERT INTO cr_finding (id, review_id, repo_id, pr_id, file_path, line_no, severity, title, body, created_at, suggestion, category) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          id(),
          reviewId,
          repoId,
          prId,
          finding.filePath,
          finding.lineNo ?? null,
          finding.severity,
          finding.title,
          finding.body,
          now(),
          finding.suggestion ?? null,
          finding.category ?? null,
        );
      }
    });
  }

  /** Moves a still-open finding to the new review, re-anchored when its line moved. */
  carryForward(findingId, reviewId, line) {
    this.run('UPDATE cr_finding SET review_id = ?, line_no = COALESCE(?, line_no) WHERE id = ?', reviewId, line ?? null, findingId);
  }

  /**
   * Earlier published comments that are still open, moved onto this review.
   *
   * An incremental review carries its predecessor's open findings itself. A
   * full one — the first after a rebase or a force push, when the reviewed
   * commit is no longer in the branch — carried nothing, so every comment
   * already on the pull request fell off the screen: the review read "found
   * nothing, 100%" while the author's answers to those comments sat there
   * unanswered, and nothing would ever verify them again. They are threads on
   * the pull request whatever happened to the history, so they belong to
   * whatever review is current. Only published, still-open ones: a draft
   * nobody published is that review's own business, and a settled one has
   * nothing left to ask.
   *
   * Returns how many moved.
   */
  adoptLiveFindings(repoId, prId, reviewId) {
    return Number(this.run(
      `UPDATE cr_finding SET review_id = ? WHERE repo_id = ? AND pr_id = ? AND review_id <> ?
         AND published_id IS NOT NULL AND dismissed_at IS NULL AND closed_at IS NULL
         AND (resolution IS NULL OR resolution NOT IN ('RESOLVED', 'WONT_FIX'))`,
      reviewId, repoId, prId, reviewId,
    ).changes ?? 0);
  }

  /**
   * The same, for every pull request whose comments were left behind before
   * this existed. Each one's latest finished review adopts them; asking twice
   * moves nothing the second time.
   */
  adoptAllLiveFindings() {
    const latest = this.all(
      `SELECT r.id, r.repo_id, r.pr_id FROM cr_review r JOIN (SELECT repo_id, pr_id, MAX(created_at) AS at FROM cr_review WHERE status = 'DONE' GROUP BY repo_id, pr_id) m
         ON m.repo_id = r.repo_id AND m.pr_id = r.pr_id AND m.at = r.created_at WHERE r.status = 'DONE'`,
    );
    let moved = 0;
    for (const row of latest) moved += this.adoptLiveFindings(row.repo_id, row.pr_id, row.id);
    return moved;
  }

  setResolution(findingId, resolution, note, by = 'VERIFY', commit = null) {
    // A commit is only kept for a fix: "still open, as of abc" names no fixing commit.
    const fixedIn = resolution === 'RESOLVED' && commit && /^[0-9a-f]{7,40}$/i.test(String(commit)) ? String(commit).toLowerCase() : null;
    this.run('UPDATE cr_finding SET resolution = ?, resolution_note = ?, resolution_by = ?, resolution_commit = ? WHERE id = ?', resolution, note ?? null, by, fixedIn, findingId);
  }

  /**
   * A finding the author argued away, settled by hand.
   *
   * Three things at once because they are one decision: it will not be fixed,
   * why not, and that the thread is over. Written together so a finding can
   * never be left closed without a reason or resolved without being closed —
   * and undone the same way, since "I settled that too early" is a thing that
   * happens the moment somebody pushes a commit that proves it.
   */
  settleFinding(findingId, { settled = true, note = null } = {}) {
    if (!settled) {
      this.run('UPDATE cr_finding SET resolution = NULL, resolution_note = NULL, resolution_by = NULL, closed_at = NULL WHERE id = ?', findingId);
      return;
    }
    this.run(
      'UPDATE cr_finding SET resolution = ?, resolution_note = ?, resolution_by = ?, closed_at = COALESCE(closed_at, ?) WHERE id = ?',
      'WONT_FIX', nul(note), 'YOU', now(), findingId,
    );
  }

  closeFinding(findingId, closedFlag) {
    this.run('UPDATE cr_finding SET closed_at = ? WHERE id = ?', closedFlag ? now() : null, findingId);
  }

  dismissFinding(findingId, dismissed) {
    this.run('UPDATE cr_finding SET dismissed_at = ? WHERE id = ?', dismissed ? now() : null, findingId);
  }

  markFindingPublished(findingId, publishedId, url) {
    this.run('UPDATE cr_finding SET published_id = ?, published_url = ?, publish_error = NULL WHERE id = ?', publishedId, url, findingId);
  }

  failFindingPublish(findingId, message) {
    this.run('UPDATE cr_finding SET publish_error = ? WHERE id = ?', String(message).slice(0, 1000), findingId);
  }

  markFollowedUp(findingId) {
    this.run('UPDATE cr_finding SET followed_up_at = ? WHERE id = ?', now(), findingId);
  }

  updateFinding(findingId, { title, body, suggestion, severity }) {
    const current = this.finding(findingId);
    if (!current) return null;
    this.run(
      'UPDATE cr_finding SET title = ?, body = ?, suggestion = ?, severity = ? WHERE id = ?',
      title ?? current.title,
      body ?? current.body,
      suggestion === undefined ? current.suggestion : nul(suggestion),
      severity ?? current.severity,
      findingId,
    );
    return this.finding(findingId);
  }

  /**
   * Someone else's comment, taken on as a finding. Idempotent on the comment:
   * adopting twice gives back the first one. `published_id` points at *their*
   * comment, so the fix's reply lands in the thread where it was asked.
   */
  adoptComment(repoId, prId, reviewId, comment) {
    const existing = this.get('SELECT * FROM cr_finding WHERE repo_id = ? AND pr_id = ? AND published_id = ? AND asked_by IS NOT NULL', repoId, prId, comment.commentId);
    if (existing) return findingRow(existing);
    const title = (String(comment.body).split('\n').find((line) => line.trim()) ?? 'Request').trim().slice(0, 120);
    const findingId = id();
    this.run(
      'INSERT INTO cr_finding (id, review_id, repo_id, pr_id, file_path, line_no, severity, title, body, published_id, created_at, asked_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      findingId,
      reviewId,
      repoId,
      prId,
      comment.inlinePath ?? '',
      comment.inlineLine ?? null,
      'major',
      title,
      comment.body,
      comment.commentId,
      now(),
      comment.author,
    );
    return this.finding(findingId);
  }

  // --- publications, comments, notes -----------------------------------------

  recordPublication(reviewId, repoId, prId, commentId, url, body) {
    this.run('INSERT INTO cr_publication (id, review_id, repo_id, pr_id, comment_id, url, body, published_at) VALUES (?,?,?,?,?,?,?,?)', id(), reviewId, repoId, prId, commentId, url, body, now());
  }

  publications(repoId, prId) {
    return this.all('SELECT * FROM cr_publication WHERE repo_id = ? AND pr_id = ? ORDER BY published_at', repoId, prId).map((row) => ({ id: row.id, reviewId: row.review_id, commentId: row.comment_id, url: row.url, body: row.body, publishedAt: row.published_at }));
  }

  comments(repoId, prId) {
    return this.all('SELECT * FROM cr_pr_comment WHERE repo_id = ? AND pr_id = ? ORDER BY created_on', repoId, prId).map(commentRow);
  }

  /** Every id we published by any of the four roads: the general comment, a finding, a reply, a fix's notice. */
  ourCommentIds(repoId, prId) {
    const ids = new Set();
    for (const row of this.all('SELECT comment_id FROM cr_publication WHERE repo_id = ? AND pr_id = ? AND comment_id IS NOT NULL', repoId, prId)) ids.add(row.comment_id);
    for (const row of this.all('SELECT published_id FROM cr_finding WHERE repo_id = ? AND pr_id = ? AND published_id IS NOT NULL AND asked_by IS NULL', repoId, prId)) ids.add(row.published_id);
    for (const row of this.all('SELECT published_id FROM cr_local_note WHERE repo_id = ? AND pr_id = ? AND published_id IS NOT NULL', repoId, prId)) ids.add(row.published_id);
    for (const row of this.all('SELECT published_id FROM cr_reply_draft WHERE repo_id = ? AND pr_id = ? AND published_id IS NOT NULL', repoId, prId)) ids.add(row.published_id);
    for (const row of this.fixReplyIds(repoId, prId)) ids.add(row);
    return ids;
  }

  markCommentOurs(repoId, prId, commentId) {
    this.run('UPDATE cr_pr_comment SET is_ours = 1 WHERE repo_id = ? AND pr_id = ? AND comment_id = ?', repoId, prId, commentId);
  }

  syncComments(repoId, prId, fetched, ours) {
    this.transaction(() => {
      const stamp = now();
      for (const comment of fetched) {
        this.run(
          `INSERT INTO cr_pr_comment (id, repo_id, pr_id, comment_id, author, body, inline_path, inline_line, is_deleted, is_ours, created_on, synced_at, parent_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(repo_id, pr_id, comment_id) DO UPDATE SET author=excluded.author, body=excluded.body, inline_path=excluded.inline_path,
             inline_line=excluded.inline_line, is_deleted=excluded.is_deleted, is_ours=MAX(cr_pr_comment.is_ours, excluded.is_ours),
             created_on=excluded.created_on, synced_at=excluded.synced_at, parent_id=excluded.parent_id`,
          id(),
          repoId,
          prId,
          comment.commentId,
          comment.author,
          comment.body,
          comment.inlinePath ?? null,
          comment.inlineLine ?? null,
          bool(comment.deleted),
          bool(ours.has(comment.commentId)),
          comment.createdOn ?? '',
          stamp,
          comment.parentId ?? null,
        );
      }
    });
  }

  notes(repoId, prId) {
    return this.all('SELECT * FROM cr_local_note WHERE repo_id = ? AND pr_id = ? ORDER BY file_path, line_no', repoId, prId).map(noteRow);
  }

  addNote(repoId, prId, filePath, lineNo, body) {
    const noteId = id();
    this.run('INSERT INTO cr_local_note (id, repo_id, pr_id, file_path, line_no, body, created_at) VALUES (?,?,?,?,?,?,?)', noteId, repoId, prId, filePath, lineNo ?? null, body, now());
    return noteRow(this.get('SELECT * FROM cr_local_note WHERE id = ?', noteId));
  }

  note(noteId) {
    const row = this.get('SELECT * FROM cr_local_note WHERE id = ?', noteId);
    return row ? noteRow(row) : null;
  }

  updateNote(noteId, body) {
    this.run('UPDATE cr_local_note SET body = ? WHERE id = ? AND published_id IS NULL', body, noteId);
  }

  deleteNote(noteId) {
    this.run('DELETE FROM cr_local_note WHERE id = ? AND published_id IS NULL', noteId);
  }

  markNotePublished(noteId, publishedId, url) {
    this.run('UPDATE cr_local_note SET published_id = ?, published_url = ? WHERE id = ?', publishedId, url, noteId);
  }

  // --- reply drafts ----------------------------------------------------------

  /**
   * Drafts answering a comment that sits under one of ours, dismissed together.
   *
   * Used when a comment is settled: the decision is that the thread is over,
   * and a draft left pending under it goes on counting as an answer somebody
   * owes — so settling would not settle anything. Published ones are history
   * and are left alone.
   */
  /**
   * Everything owed under these comments, however deep it sits.
   *
   * A thread is not two levels. An answer to our answer is registered as a
   * draft too — "or the conversation would stop at its first turn" — and it
   * hangs off our reply's id, not the finding's. Matching only direct children
   * left those drafts owed after the finding was settled, so the pull request
   * read as fully ready and refused to merge in the same breath, with a blocker
   * naming a reply nobody could see was outstanding.
   */
  dismissDraftsUnder(repoId, prId, ourCommentIds) {
    const roots = [...new Set(ourCommentIds.filter(Boolean).map(String))];
    if (!roots.length) return 0;

    // Walk down from the roots: their children, their children's children, and
    // so on. A thread is a handful of comments, so this is a few small steps.
    const under = new Set(roots);
    let frontier = roots;
    while (frontier.length) {
      const marks = frontier.map(() => '?').join(',');
      const next = this.all(
        `SELECT comment_id FROM cr_pr_comment
          WHERE repo_id = ? AND pr_id = ? AND parent_id IN (${marks})`,
        repoId, Number(prId), ...frontier,
      )
        .map((row) => String(row.comment_id))
        .filter((id) => !under.has(id));
      next.forEach((id) => under.add(id));
      frontier = next;
    }

    const marks = [...under].map(() => '?').join(',');
    const rows = this.all(
      `SELECT r.id FROM cr_reply_draft r
         JOIN cr_pr_comment c ON c.comment_id = r.their_comment_id AND c.repo_id = r.repo_id AND c.pr_id = r.pr_id
        WHERE r.repo_id = ? AND r.pr_id = ? AND r.status <> 'PUBLISHED' AND r.dismissed_at IS NULL
          AND c.parent_id IN (${marks})`,
      repoId, Number(prId), ...under,
    );
    for (const row of rows) this.dismissReply(row.id, true);
    return rows.length;
  }

  replies(repoId, prId) {
    return this.all('SELECT * FROM cr_reply_draft WHERE repo_id = ? AND pr_id = ? ORDER BY created_at', repoId, prId).map(replyRow);
  }

  reply(replyId) {
    return replyRow(this.get('SELECT * FROM cr_reply_draft WHERE id = ?', replyId));
  }

  registerReply(repoId, prId, entry) {
    const result = this.run(
      `INSERT INTO cr_reply_draft (id, repo_id, pr_id, their_comment_id, their_author, their_body, our_comment_id, our_body, file_path, line_no, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(repo_id, pr_id, their_comment_id) DO NOTHING`,
      id(),
      repoId,
      prId,
      entry.theirCommentId,
      entry.theirAuthor,
      entry.theirBody,
      entry.ourCommentId ?? null,
      entry.ourBody ?? null,
      entry.filePath ?? null,
      entry.lineNo ?? null,
      now(),
    );
    return Number(result.changes) > 0;
  }

  saveReplyDraft(replyId, body, costUsd) {
    this.run("UPDATE cr_reply_draft SET body = ?, status = 'DRAFTED', error = NULL, cost_usd = COALESCE(?, cost_usd) WHERE id = ?", body, costUsd ?? null, replyId);
  }

  failReply(replyId, message) {
    this.run("UPDATE cr_reply_draft SET status = 'FAILED', error = ? WHERE id = ?", String(message).slice(0, 1000), replyId);
  }

  markReplyPublished(replyId, publishedId, url) {
    this.run("UPDATE cr_reply_draft SET status = 'PUBLISHED', published_id = ?, published_url = ? WHERE id = ?", publishedId, url, replyId);
  }

  dismissReply(replyId, dismissed) {
    this.run('UPDATE cr_reply_draft SET dismissed_at = ? WHERE id = ?', dismissed ? now() : null, replyId);
  }

  /** Replies registered against comments that turned out to be ours — a fix's own notice — are closed. */
  dismissRepliesTo(repoId, prId, commentIds) {
    for (const commentId of commentIds) {
      this.run('UPDATE cr_reply_draft SET dismissed_at = COALESCE(dismissed_at, ?) WHERE repo_id = ? AND pr_id = ? AND their_comment_id = ?', now(), repoId, prId, commentId);
    }
  }

  pendingReplies() {
    return this.all("SELECT * FROM cr_reply_draft WHERE status IN ('PENDING','FAILED') AND dismissed_at IS NULL ORDER BY created_at").map(replyRow);
  }

  // --- fixes -------------------------------------------------------------------

  fix(fixId) {
    return fixRow(this.get('SELECT * FROM cr_finding_fix WHERE id = ?', fixId));
  }

  /** Every attempt on one finding, newest first. */
  fixesForFinding(findingId) {
    return this.all('SELECT * FROM cr_finding_fix WHERE finding_id = ? ORDER BY created_at DESC', findingId).map(fixRow);
  }

  /** The PRs of a repository with a fix committed and not taken out: the ones whose branch is worth a look. */
  prsWithFixes(repoId) {
    return new Set(this.all("SELECT DISTINCT pr_id FROM cr_finding_fix WHERE repo_id = ? AND state = 'COMMITTED' AND sha IS NOT NULL AND dropped_at IS NULL", repoId).map((row) => Number(row.pr_id)));
  }

  fixesForPr(repoId, prId) {
    return this.all('SELECT * FROM cr_finding_fix WHERE repo_id = ? AND pr_id = ? ORDER BY created_at DESC', repoId, prId).map(fixRow);
  }

  startFix({ findingId, reviewId, repoId, prId, branch, workspace, note = null, depth = null, prompt = null, automatic = false }) {
    const fixId = id();
    this.run("INSERT INTO cr_finding_fix (id, finding_id, review_id, repo_id, pr_id, branch, state, workspace, created_at, note, depth, prompt, automatic) VALUES (?,?,?,?,?,?,'RUNNING',?,?,?,?,?,?)", fixId, findingId, reviewId, repoId, prId, branch, workspace, now(), nul(note), nul(depth), nul(prompt), automatic ? 1 : null);
    return fixId;
  }

  /**
   * A pushed fix the author's force-push took off the branch. Not "handed
   * back" any more in any sense that matters — the pull request has not got it
   * — so it reads as lost, with why, and its finding is opened by the caller.
   */
  fixLost(fixId, message) {
    this.run("UPDATE cr_finding_fix SET lost_at = ?, state = 'LOST', error = ? WHERE id = ?", now(), String(message ?? '').slice(0, 1000), fixId);
  }

  /** What automatic mode spent on one pull request, and how many fixes it started there. */
  automaticFixSpend(repoId, prId) {
    const row = this.get('SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd FROM cr_finding_fix WHERE repo_id = ? AND pr_id = ? AND automatic = 1', repoId, prId);
    return { count: Number(row?.n ?? 0), usd: Number(row?.usd ?? 0) };
  }

  /** What the fix did while it ran, kept for after. */
  setFixLog(fixId, lines) {
    this.run('UPDATE cr_finding_fix SET log = ? WHERE id = ?', (lines ?? []).map(String).join('\n').slice(-60000) || null, fixId);
  }

  /** The ways it offered, the ways it weighed, and the other findings its change settled. */
  setFixChoices(fixId, { options = [], alternatives = '', alsoResolves = [] } = {}) {
    this.run('UPDATE cr_finding_fix SET options = ?, alternatives = ?, also_resolves = ? WHERE id = ?',
      options.length ? JSON.stringify(options) : null, String(alternatives ?? '').trim() || null, alsoResolves.length ? JSON.stringify(alsoResolves) : null, fixId);
  }

  /** Its commit no longer applies on the moved branch: out of the workshop, with why. */
  fixStuck(fixId, message) {
    this.run("UPDATE cr_finding_fix SET dropped_at = ?, stuck_at = ?, state = 'DROPPED', error = ? WHERE id = ?", now(), now(), String(message ?? '').slice(0, 1000), fixId);
  }

  /**
   * Something the person saw by hand and wants the workshop to do. A finding
   * like any other, so it is fixed, listed and re-fixed the same way — asked by
   * "you" and never published: it was not said on the pull request.
   */
  addTask(repoId, prId, { title, body, filePath = '', lineNo = null }) {
    const review = this.reviewsFor(repoId, prId)[0];
    if (!review) throw new Error('Run a review of this pull request first: a task hangs off it.');
    const findingId = id();
    const text = String(body ?? '').trim();
    if (!text) throw new Error('Say what you want done.');
    const heading = String(title ?? '').trim() || (text.split('\n').find((line) => line.trim()) ?? 'Task').trim();
    this.run(
      'INSERT INTO cr_finding (id, review_id, repo_id, pr_id, file_path, line_no, severity, title, body, created_at, asked_by, category) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      findingId, review.id, repoId, prId, String(filePath ?? '').trim(), lineNo == null || lineNo === '' ? null : Number(lineNo), 'major', heading.slice(0, 120), text.slice(0, 8000), now(), TASK_ASKER, null,
    );
    return this.finding(findingId);
  }

  /** What the repository's own check said about this commit, in the workshop. */
  fixChecked(fixId, { state, output, seconds }) {
    this.run('UPDATE cr_finding_fix SET check_state = ?, check_output = ?, check_seconds = ? WHERE id = ?',
      state, String(output ?? '').slice(-4000), Number.isFinite(seconds) ? Math.round(seconds) : null, fixId);
  }

  /** Taken back out of the workshop: the row stays, the commit is no longer waiting. */
  dropFix(fixId) {
    this.run("UPDATE cr_finding_fix SET dropped_at = ?, state = 'DROPPED' WHERE id = ?", now(), fixId);
  }

  fixCommitted(fixId, sha, summary, sessionId, costUsd) {
    this.run("UPDATE cr_finding_fix SET state = 'COMMITTED', sha = ?, summary = ?, session_id = ?, cost_usd = ?, finished_at = ? WHERE id = ?", sha, summary, sessionId ?? null, costUsd ?? 0, now(), fixId);
  }

  /** What the fix said has to change in other repositories, as `[{ repo, change }]`. */
  setFixElsewhere(fixId, elsewhere) {
    this.run('UPDATE cr_finding_fix SET elsewhere = ? WHERE id = ?', elsewhere && elsewhere.length ? JSON.stringify(elsewhere) : null, fixId);
  }

  fixNothing(fixId, reason, sessionId, costUsd) {
    this.run("UPDATE cr_finding_fix SET state = 'NOTHING', summary = ?, session_id = ?, cost_usd = ?, finished_at = ? WHERE id = ?", reason, sessionId ?? null, costUsd ?? 0, now(), fixId);
  }

  fixFailed(fixId, message, sessionId, costUsd) {
    this.run("UPDATE cr_finding_fix SET state = 'FAILED', error = ?, session_id = COALESCE(?, session_id), cost_usd = COALESCE(?, cost_usd), finished_at = ? WHERE id = ?", String(message).slice(0, 2000), sessionId ?? null, costUsd ?? null, now(), fixId);
  }

  fixReplied(fixId, replyId, url) {
    this.run('UPDATE cr_finding_fix SET reply_id = ?, reply_url = ?, reply_error = NULL WHERE id = ?', replyId, url, fixId);
  }

  fixReplyFailed(fixId, message) {
    this.run('UPDATE cr_finding_fix SET reply_error = ? WHERE id = ?', String(message).slice(0, 1000), fixId);
  }

  fixCorrected(fixId, correctionId) {
    this.run('UPDATE cr_finding_fix SET correction_id = ?, correction_error = NULL WHERE id = ?', String(correctionId), fixId);
  }

  fixCorrectionFailed(fixId, message) {
    this.run('UPDATE cr_finding_fix SET correction_error = ? WHERE id = ?', String(message).slice(0, 1000), fixId);
  }

  /**
   * Claims the "now on the branch" follow-up of a fix: true for the one caller
   * that may post it, false when it was said (or is being said) already.
   * `pending` until the post's id is known; a failed post gives the claim back.
   */
  claimLanded(fixId) {
    return this.run('UPDATE cr_finding_fix SET landed_id = ? WHERE id = ? AND landed_id IS NULL', 'pending', fixId).changes === 1;
  }

  fixLanded(fixId, landedId) {
    this.run('UPDATE cr_finding_fix SET landed_id = ? WHERE id = ?', landedId == null ? null : String(landedId), fixId);
  }

  /** Committed, still in the workshop, not dropped — oldest first, which is the order they sit in the branch. */
  pendingReturn(repoId, prId) {
    return this.all("SELECT * FROM cr_finding_fix WHERE repo_id = ? AND pr_id = ? AND state = 'COMMITTED' AND returned_at IS NULL AND dropped_at IS NULL ORDER BY created_at", repoId, prId).map(fixRow);
  }

  /**
   * The pull requests whose fixes may still want something of somebody: an
   * open one with any fix, or any — merged, declined — with a fix still
   * waiting in its workshop. Every fix of each, newest first, keyed
   * `repoId#prId`: the board's "Fixes" list reads them in one go.
   */
  fixesInFlight() {
    const rows = this.all(`SELECT f.* FROM cr_finding_fix f JOIN cr_pr p ON p.repo_id = f.repo_id AND p.pr_id = f.pr_id
      WHERE p.state = 'OPEN' OR EXISTS (SELECT 1 FROM cr_finding_fix w WHERE w.repo_id = f.repo_id AND w.pr_id = f.pr_id AND w.state = 'COMMITTED' AND w.returned_at IS NULL AND w.dropped_at IS NULL)
      ORDER BY f.created_at DESC`);
    const out = new Map();
    for (const row of rows) {
      const fix = fixRow(row);
      const key = `${fix.repoId}#${fix.prId}`;
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(fix);
    }
    return out;
  }

  /**
   * Handed back — all of them, or only those up to and including one commit.
   *
   * Only a prefix can be chosen, and that is not a limitation of this function
   * but of what handing back *is*: it pushes a branch, so everything under the
   * commit you choose goes with it. Offering to hand back the third and not the
   * first would be a promise git cannot keep.
   */
  /**
   * Stamp exactly the fixes that were handed back.
   *
   * By id, never by asking the question again. It used to re-run "what is
   * waiting to be handed back" at this moment instead, so a fix that committed
   * in the seconds between the push and this line was marked as delivered
   * although it never left the workshop: its finding already read as resolved,
   * its thread already said the commit existed, and the workshop was then free
   * to be discarded — or reset out from under it by the next fix run — taking
   * the only copy with it.
   */
  /** A fix's commit replayed on a newer tip of its branch: same change, new id. */
  moveFix(fixId, sha) {
    this.run('UPDATE cr_finding_fix SET sha = ? WHERE id = ?', sha, fixId);
  }

  markReturned(fixIds = []) {
    const stamp = now();
    for (const id of fixIds) this.run('UPDATE cr_finding_fix SET returned_at = ? WHERE id = ? AND returned_at IS NULL', stamp, id);
  }

  fixReplyIds(repoId, prId) {
    // The correction under a lost fix's answer is ours as much as the answer is: never read as a reply waiting on us.
    return this.all('SELECT reply_id, correction_id, landed_id FROM cr_finding_fix WHERE repo_id = ? AND pr_id = ? AND (reply_id IS NOT NULL OR correction_id IS NOT NULL OR landed_id IS NOT NULL)', repoId, prId)
      .flatMap((row) => [row.reply_id, row.correction_id, row.landed_id]).filter((one) => one && one !== 'before' && one !== 'pending');
  }

  /**
   * The reviews whose automatic fixing the app went away under: one per pull
   * request, read before orphanedFixes fails those rows, so the rest of each
   * review's findings can be taken up again (FixEngine.resumeAutomatic).
   */
  orphanedAutomatic() {
    return this.all("SELECT DISTINCT repo_id, pr_id, review_id FROM cr_finding_fix WHERE state = 'RUNNING' AND automatic = 1 AND review_id IS NOT NULL")
      .map((row) => ({ repoId: row.repo_id, prId: row.pr_id, reviewId: row.review_id }));
  }

  /** Fixes that were running when the app went away never finish; they are failed so they can be retried. */
  orphanedFixes() {
    /*
     * A check running when the app went away never answered: marked as
     * interrupted — not passed, not failed — so the files it left in the
     * workshop are known to be its and set aside before the next fix, instead
     * of refusing it as "changes no fix made".
     */
    this.run("UPDATE cr_finding_fix SET check_state = 'INTERRUPTED', check_output = 'Smart Terminal closed while the check was running.' WHERE check_state = 'RUNNING'");
    /*
     * A "now on the branch" follow-up claimed and never settled: the app went
     * away mid-post. Given back, so the next look at the branch says it — held,
     * it was never said at all. (Twice only if the forge took the post in the
     * instant before the app went: the lesser harm.)
     */
    this.run("UPDATE cr_finding_fix SET landed_id = NULL WHERE landed_id = 'pending'");
    return Number(this.run("UPDATE cr_finding_fix SET state = 'FAILED', error = 'Smart Terminal closed while this fix was running.', finished_at = ? WHERE state = 'RUNNING'", now()).changes);
  }

  // --- guidelines --------------------------------------------------------------

  guidelines(repoId) {
    return this.all('SELECT * FROM cr_guideline WHERE repo_id IS ? ORDER BY created_at', repoId ?? null).map(guidelineRow);
  }

  /** Global first, then the repository's: the last read wins, so a repository can overrule the general rule. */
  guidelinesForReview(repoId) {
    return [...this.guidelines(null), ...this.guidelines(repoId)].filter((doc) => doc.enabled && doc.content.trim());
  }

  saveGuideline({ id: guidelineId, repoId, name, content, enabled = true, source = 'TYPED', linkedPath = null, linkedHash = null }) {
    if (guidelineId && this.get('SELECT 1 FROM cr_guideline WHERE id = ?', guidelineId)) {
      this.run('UPDATE cr_guideline SET name = ?, content = ?, enabled = ?, source = ?, linked_path = ?, linked_hash = ? WHERE id = ?', name, content, bool(enabled), source, linkedPath, linkedHash, guidelineId);
      return guidelineId;
    }
    const newId = guidelineId || id();
    this.run('INSERT INTO cr_guideline (id, repo_id, name, content, enabled, source, created_at, linked_path, linked_hash) VALUES (?,?,?,?,?,?,?,?,?)', newId, repoId ?? null, name, content, bool(enabled), source, now(), linkedPath, linkedHash);
    return newId;
  }

  deleteGuideline(guidelineId) {
    this.run('DELETE FROM cr_guideline WHERE id = ?', guidelineId);
  }

  // --- usage -----------------------------------------------------------------------

  recordUsage(entry) {
    this.run(
      'INSERT INTO cr_cli_usage (id, at, kind, model, session_id, ok, seconds, tokens_in, tokens_out, cache_read, cache_write, cost_usd, account_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id(),
      entry.at ?? now(),
      entry.kind ?? 'other',
      entry.model ?? null,
      entry.sessionId ?? null,
      bool(entry.ok),
      entry.seconds ?? 0,
      entry.tokensIn ?? 0,
      entry.tokensOut ?? 0,
      entry.cacheRead ?? 0,
      entry.cacheWrite ?? 0,
      entry.costUsd ?? 0,
      entry.accountId ?? null,
    );
  }

  /** The last five hours and the last seven days, by kind. "Billable" is input plus output; cache is shown apart. */
  usageSummary(at = Date.now()) {
    const windows = { fiveHours: new Date(at - 5 * 3600 * 1000).toISOString(), week: new Date(at - 7 * 86400 * 1000).toISOString() };
    const out = {};
    for (const [name, since] of Object.entries(windows)) {
      const rows = this.all(
        'SELECT kind, COUNT(*) AS runs, SUM(tokens_in) AS tin, SUM(tokens_out) AS tout, SUM(cache_read) AS cr, SUM(cache_write) AS cw, SUM(cost_usd) AS cost FROM cr_cli_usage WHERE at >= ? GROUP BY kind',
        since,
      );
      out[name] = rows.map((row) => ({ kind: row.kind, runs: row.runs, billable: (row.tin ?? 0) + (row.tout ?? 0), cache: (row.cr ?? 0) + (row.cw ?? 0), costUsd: row.cost ?? 0 }));
    }
    return out;
  }

  // --- what the board and the lists need, in few queries -----------------------------

  /**
   * Everything a list of PRs shows without loading each PR: per PR, the latest
   * finished review's head, finding counts, unresolved published ones, pending
   * replies, stances. One pass over a handful of grouped queries.
   */
  boardFacts(repoId = null) {
    /*
     * Kept until the next write: every window's sidebar and the open dashboard ask
     * after each reviewer event, and the answer is the same until something is
     * stored. A minute at most, for a write that did not go through run().
     */
    const k = repoId ?? '*';
    const kept = this.factsKept?.get(k);
    if (kept && Date.now() - kept.at < 60_000) return kept.facts;
    const facts = this.#boardFacts(repoId);
    this.factsKept ??= new Map();
    this.factsKept.set(k, { at: Date.now(), facts });
    return facts;
  }

  #boardFacts(repoId) {
    const where = repoId ? 'WHERE repo_id = ?' : '';
    const params = repoId ? [repoId] : [];
    const key = (row) => `${row.repo_id}#${row.pr_id}`;
    const facts = new Map();
    const factFor = (row) => {
      const k = key(row);
      if (!facts.has(k)) facts.set(k, { reviewedSha: null, reviewId: null, reviewCost: 0, reviewAt: null, lastStatus: null, findingCount: 0, publishedCount: 0, toPublish: false, unresolved: 0, replied: false, approved: false, changesRequested: false, approvedByUs: false, changesRequestedByUs: false, changesRequestedAt: null, pendingFindings: 0, pendingNotes: 0, pendingReplies: 0, notVerified: 0, notResolved: 0, publishedLive: 0, finalPassHead: null, finalPassBlockers: 0, totalCost: 0, pendingReturn: 0 });
      return facts.get(k);
    };
    for (const row of this.all(`SELECT repo_id, pr_id, SUM(cost_usd) AS cost, MAX(created_at) AS at FROM cr_review ${where} GROUP BY repo_id, pr_id`, ...params)) {
      const fact = factFor(row);
      fact.totalCost = row.cost ?? 0;
    }
    const latestDone = this.all(
      `SELECT r.* FROM cr_review r JOIN (SELECT repo_id, pr_id, MAX(created_at) AS at FROM cr_review WHERE status = 'DONE' ${repoId ? 'AND repo_id = ?' : ''} GROUP BY repo_id, pr_id) m
         ON m.repo_id = r.repo_id AND m.pr_id = r.pr_id AND m.at = r.created_at WHERE r.status = 'DONE'`,
      ...params,
    );
    const reviewIds = [];
    for (const row of latestDone) {
      const fact = factFor(row);
      fact.reviewedSha = row.head_sha;
      fact.reviewId = row.id;
      fact.reviewAt = row.created_at;
      fact.reviewCost = row.cost_usd ?? 0;
      fact.finalPassHead = row.final_pass_head;
      fact.finalPassBlockers = row.final_pass_blockers ?? 0;
      reviewIds.push(row.id);
    }
    const latestAny = this.all(
      `SELECT r.repo_id, r.pr_id, r.status FROM cr_review r JOIN (SELECT repo_id, pr_id, MAX(created_at) AS at FROM cr_review ${where} GROUP BY repo_id, pr_id) m
         ON m.repo_id = r.repo_id AND m.pr_id = r.pr_id AND m.at = r.created_at`,
      ...params,
    );
    for (const row of latestAny) factFor(row).lastStatus = row.status;
    if (reviewIds.length) {
      const doneSet = new Set(reviewIds);
      // Only the findings of the reviews that count, not every finding ever written.
      const found = this.all(
        `SELECT f.* FROM cr_finding f WHERE f.review_id IN (
           SELECT r.id FROM cr_review r JOIN (SELECT repo_id, pr_id, MAX(created_at) AS at FROM cr_review WHERE status = 'DONE' ${repoId ? 'AND repo_id = ?' : ''} GROUP BY repo_id, pr_id) m
             ON m.repo_id = r.repo_id AND m.pr_id = r.pr_id AND m.at = r.created_at WHERE r.status = 'DONE')`,
        ...params,
      );
      for (const row of found) {
        const fact = factFor(row);
        const finding = findingRow(row);
        if (!doneSet.has(row.review_id)) continue;
        if (finding.askedBy) continue;
        fact.findingCount++;
        if (finding.publishedId) fact.publishedCount++;
        if (!rules.settled(finding)) {
          fact.pendingFindings++;
          fact.toPublish = true;
        }
        const live = finding.publishedId && !finding.dismissedAt && !finding.closedAt;
        if (live) {
          fact.publishedLive++;
          if (!finding.resolution) fact.notVerified++;
          else if (!rules.resolutionClosed(finding.resolution)) fact.notResolved++;
          if (!rules.resolutionClosed(finding.resolution)) fact.unresolved++;
        }
      }
    }
    for (const row of this.all(`SELECT repo_id, pr_id, COUNT(*) AS n FROM cr_local_note ${repoId ? 'WHERE repo_id = ? AND' : 'WHERE'} published_id IS NULL GROUP BY repo_id, pr_id`, ...params)) {
      factFor(row).pendingNotes = row.n;
    }
    for (const row of this.all(`SELECT repo_id, pr_id, COUNT(*) AS n FROM cr_reply_draft ${repoId ? 'WHERE repo_id = ? AND' : 'WHERE'} status <> 'PUBLISHED' AND dismissed_at IS NULL GROUP BY repo_id, pr_id`, ...params)) {
      const fact = factFor(row);
      fact.pendingReplies = row.n;
      fact.replied = row.n > 0;
    }
    for (const row of this.all(`SELECT * FROM cr_pr_approval ${where}`, ...params)) {
      const fact = factFor(row);
      if (row.state === 'APPROVED') {
        fact.approved = true;
        if (row.by_us) fact.approvedByUs = true;
      }
      if (row.state === 'CHANGES_REQUESTED') {
        fact.changesRequested = true;
        if (row.by_us) {
          fact.changesRequestedByUs = true;
          fact.changesRequestedAt = row.approved_at ?? null;
        }
      }
    }
    for (const row of this.all(`SELECT repo_id, pr_id, COUNT(*) AS n FROM cr_finding_fix ${repoId ? 'WHERE repo_id = ? AND' : 'WHERE'} state = 'COMMITTED' AND returned_at IS NULL AND dropped_at IS NULL GROUP BY repo_id, pr_id`, ...params)) {
      factFor(row).pendingReturn = row.n;
    }
    return facts;
  }

  recentActivity(limit = 30) {
    const reviews = this.all('SELECT r.id, r.repo_id, r.pr_id, r.pr_title, r.status, r.created_at, r.finished_at, r.cost_usd, r.trigger_kind, r.error, p.name AS repo_name FROM cr_review r JOIN cr_repo p ON p.id = r.repo_id ORDER BY r.created_at DESC LIMIT ?', limit);
    return reviews.map((row) => ({ kind: 'review', repoId: row.repo_id, repoName: row.repo_name, prId: Number(row.pr_id), title: row.pr_title, status: row.status, at: row.finished_at ?? row.created_at, costUsd: row.cost_usd, trigger: row.trigger_kind, error: row.error ?? null }));
  }
}

module.exports = { ReviewStore, TASK_ASKER, MIGRATIONS, cleanFolder, cleanBaseUrl, repoRow, reviewRow, findingRow, commentRow, replyRow, prRow, fixRow };
