'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { liveForgeRemote } = require('./review-git');
const { removeLater } = require('./remove-later');

/**
 * Code Reviewer: one migration number, taken twice.
 *
 * Two branches each add the next migration, each take the next number, and
 * each is right on its own. Git sees two different files and merges both
 * without a word; the database sees two migrations claiming the same place in
 * the sequence and refuses to start — on the deploy, which is the most
 * expensive moment there is to find out. The bus already hands out numbers so
 * the writers *in this app* do not collide; this is for everybody else: the
 * pull requests people opened from their own machines.
 *
 * A repository names the folder its migrations are created in, and from then
 * on every open pull request's branch is read for the migrations it *adds*
 * there. Two different files with the same number is a clash; so is a pull
 * request adding a number its target branch already has.
 *
 * What it does about one:
 * - the pull requests in it are flagged on the board and in their own screen,
 *   and the merge gate says why;
 * - a pull request whose number is **already on its target** is not merged
 *   from here at all: that merge is the duplicate. Two open pull requests
 *   sharing one are not refused — neither merge creates the duplicate on its
 *   own, and refusing both would leave nothing mergeable — but the moment one
 *   of them lands, the other is in the first case;
 * - the repository's room is told once, and again only if somebody else joins
 *   the clash. The same two still clashing ten minutes later is not news.
 *
 * Read from real branches with git, like `who_touched`: the answer is what the
 * branches say, not what anybody reported.
 */

/**
 * The number a migration file claims, normalised, or `null` for a file that
 * claims none.
 *
 * - Flyway: `V12__add_orders.sql`, `V012__…`, `V1_2__…` and `V1.2__…` (a
 *   dotted version is a version: `1.2`, not `1`).
 * - A leading sequence: `0012_add_orders.sql`, `12-add-orders.xml`, `012.sql`.
 *
 * Leading zeros are not part of the number: `V012` and `V12` are the same
 * place in the sequence, which is exactly the collision a zero-padded folder
 * hides from a person reading file names. A repeatable Flyway migration
 * (`R__…`) has no number and never clashes.
 */
function migrationNumber(fileName) {
  const name = path.posix.basename(String(fileName ?? '').replace(/\\/g, '/'));
  const flyway = /^[Vv](\d+(?:[._]\d+)*)__/.exec(name);
  if (flyway) return normalise(flyway[1]);
  const leading = /^(\d+)(?=[_\-.]|$)/.exec(name);
  if (leading) return normalise(leading[1]);
  return null;
}

function normalise(version) {
  return version
    .split(/[._]/)
    .map((part) => part.replace(/^0+(?=\d)/, ''))
    .join('.');
}

/**
 * The folders a repository keeps numbered migrations in. Each is its own
 * sequence — a service with two databases has `V12` in both and that is not a
 * clash — so every folder is read, numbered and resolved on its own. Written
 * one per line (commas work too).
 */
function foldersOf(repo) {
  const out = [];
  for (const one of String(repo?.migrationsPath ?? '').split(/[\n,;]+/)) {
    const clean = one.trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/** What a clash is stored and chosen under: the number, and the folder too when there is more than one. */
const clashKey = (folder, number, keyed) => (keyed && folder ? `${folder}|${number}` : String(number));

/** Whether a path is inside the migrations folder (at any depth: Flyway reads subfolders too). */
function inFolder(file, folder) {
  const clean = String(folder ?? '').replace(/\/+$/, '');
  return Boolean(clean) && String(file).startsWith(`${clean}/`);
}

/**
 * Every clash among what the open pull requests add and what their targets
 * already have.
 *
 * `prs` is `[{prId, title, author, url, sourceBranch, targetBranch, added: [path]}]`
 * — `added` being only files the branch adds, already limited to the folder.
 * `targets` maps a target branch to the migration paths it has.
 *
 * The same *path* on two branches is one migration, not two: a pull request
 * stacked on another carries its parent's migration in its own diff, and
 * calling that a clash would flag every stacked pull request there is. A clash
 * is two different files claiming one number.
 */
function findClashes({ prs = [], targets = new Map(), folder = null, keyed = false }) {
  const byNumber = new Map();
  const add = (number, member) => {
    if (!byNumber.has(number)) byNumber.set(number, []);
    const list = byNumber.get(number);
    if (!list.some((one) => one.prId === member.prId && one.path === member.path && one.branch === member.branch)) list.push(member);
  };
  for (const pr of prs) {
    for (const file of pr.added ?? []) {
      const number = migrationNumber(file);
      if (number === null) continue;
      add(number, { prId: pr.prId, title: pr.title ?? '', author: pr.author ?? '', url: pr.url ?? null, branch: pr.sourceBranch ?? '', target: pr.targetBranch ?? '', path: file });
    }
  }
  // What the targets already have, for the numbers some pull request is adding.
  for (const [number, members] of byNumber) {
    for (const target of new Set(members.map((member) => member.target).filter(Boolean))) {
      for (const file of targets.get(target) ?? []) {
        if (migrationNumber(file) === number) add(number, { prId: null, title: '', author: '', url: null, branch: target, target, path: file });
      }
    }
  }
  const out = [];
  for (const [number, members] of byNumber) {
    const paths = new Set(members.map((member) => member.path));
    if (paths.size < 2) continue;
    const sorted = members.slice().sort((a, b) => (a.prId ?? -1) - (b.prId ?? -1) || a.path.localeCompare(b.path));
    out.push({ number, folder, key: clashKey(folder, number, keyed), members: sorted, signature: signatureOf(sorted) });
  }
  return out.sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
}

function signatureOf(members) {
  return members.map((member) => `${member.prId ?? `@${member.branch}`}:${member.path}`).sort().join('|');
}

/**
 * The clash as far as one pull request is concerned: `null` when it is not in
 * one, otherwise what it clashes with and whether merging it is the duplicate.
 */
function clashFor(prId, clashes = []) {
  const mine = clashes.filter((clash) => clash.members.some((member) => member.prId === prId));
  if (!mine.length) return null;
  return {
    numbers: mine.map((clash) => clash.number),
    keys: mine.map((clash) => clash.key ?? clash.number),
    folders: [...new Set(mine.map((clash) => clash.folder).filter(Boolean))],
    // Its own number is on the branch it merges into: merging it *is* the duplicate.
    onTarget: mine.some((clash) => {
      const own = clash.members.filter((member) => member.prId === prId);
      return clash.members.some((member) => member.prId === null && own.some((one) => one.target === member.branch && one.path !== member.path));
    }),
    with: mine.flatMap((clash) =>
      clash.members
        .filter((member) => member.prId !== prId)
        .map((member) => ({ number: clash.number, key: clash.key ?? clash.number, folder: clash.folder ?? null, prId: member.prId, branch: member.branch, path: member.path })),
    ),
  };
}

/** One sentence, for the merge gate and the board. */
function clashSentence(clash) {
  if (!clash) return null;
  const others = clash.with.map((one) => (one.prId === null ? `${one.branch} already has ${path.posix.basename(one.path)}` : `#${one.prId} adds ${path.posix.basename(one.path)}`));
  const numbers = clash.numbers.join(', ');
  return clash.onTarget
    ? `Migration ${numbers} is already taken on the target branch (${others.join('; ')}). Renumber it before merging.`
    : `Migration ${numbers} is also taken by another pull request (${others.join('; ')}). One of them has to be renumbered.`;
}

/** The message for the room, as the delivery extension's contract wants it. */
function clashMessage(repo, clash) {
  const prs = clash.members.filter((member) => member.prId !== null);
  const onTarget = clash.members.filter((member) => member.prId === null);
  const who = prs.map((member) => `#${member.prId}`);
  const body = onTarget.length
    ? `${who.join(' and ')} ${prs.length === 1 ? 'adds' : 'add'} a migration numbered ${clash.number}, and ${onTarget[0].branch} already has one. Whichever is not on ${onTarget[0].branch} has to be renumbered before it is merged.`
    : `${who.join(' and ')} each add a migration numbered ${clash.number}. Git will merge both without complaint and the database will refuse the second: one of them has to be renumbered before either is merged.`;
  return {
    title: `${repo.name}: two migrations numbered ${clash.number}${clash.folder && clash.key !== clash.number ? ` in ${clash.folder}` : ''}`,
    body,
    facts: clash.members.slice(0, 8).map((member) => ({
      label: member.prId === null ? member.branch : `#${member.prId}`,
      value: member.prId === null
        ? `${path.posix.basename(member.path)} (already merged)`
        : `${path.posix.basename(member.path)} · ${member.branch}${member.author ? ` · ${member.author}` : ''}`,
    })),
    links: prs.filter((member) => member.url).slice(0, 5).map((member) => ({ text: `Open #${member.prId}`, url: member.url })),
    // Who is in it, not when: the same clash is said once, somebody new joining it is said again.
    key: `code-review:migration:${repo.id}:${clash.key ?? clash.number}:${createHash('sha1').update(clash.signature).digest('hex').slice(0, 12)}`,
    // Somebody may be about to press Merge; this does not wait for the morning.
    level: 'urgent',
  };
}

/**
 * Every migration the open pull requests add, whether it clashes or not: what
 * a person reads to know which numbers are in flight before anything goes
 * wrong. Each file says where it sits in its own pull request — "V13, 2 of 3"
 * — because a pull request that adds three migrations is renumbered from the
 * one that clashed onwards, and seeing the order is seeing what moves.
 */
function inventoryOf({ prs = [], targets = new Map(), clashes = [], folder = null }) {
  const byNumber = new Map(clashes.map((clash) => [clash.number, clash]));
  return prs.map((pr) => {
    const files = (pr.added ?? [])
      .map((file) => ({ path: file, name: path.posix.basename(file), number: migrationNumber(file) }))
      .filter((one) => one.number !== null)
      .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }) || a.path.localeCompare(b.path));
    const have = targets.get(pr.targetBranch) ?? [];
    return {
      prId: pr.prId,
      title: pr.title ?? '',
      author: pr.author ?? '',
      url: pr.url ?? null,
      sourceBranch: pr.sourceBranch ?? '',
      targetBranch: pr.targetBranch ?? '',
      head: pr.head ?? null,
      folder,
      files: files.map((one, index) => {
        const clash = byNumber.get(one.number);
        const inClash = Boolean(clash && clash.members.some((member) => member.prId === pr.prId && member.path === one.path));
        return {
          ...one,
          folder,
          position: index + 1,
          of: files.length,
          clashKey: inClash ? clash.key ?? clash.number : null,
          onTarget: have.some((file) => file !== one.path && migrationNumber(file) === one.number),
          with: inClash ? clash.members.filter((member) => !(member.prId === pr.prId && member.path === one.path))
            .map((member) => ({ prId: member.prId, branch: member.branch, path: member.path, name: path.posix.basename(member.path) })) : [],
        };
      }),
    };
  }).filter((pr) => pr.files.length);
}

/** The highest plain number a folder already uses, on any target or in any open pull request. */
function highestIn({ prs = [], targets = new Map() }) {
  let top = 0;
  for (const pr of prs) for (const file of pr.added ?? []) top = Math.max(top, plain(migrationNumber(file)) ?? 0);
  for (const files of targets.values()) for (const file of files ?? []) top = Math.max(top, plain(migrationNumber(file)) ?? 0);
  return top;
}

// ---------------------------------------------------------------------------
// Resolving a clash: who keeps the number, and what everybody else becomes
// ---------------------------------------------------------------------------

/**
 * The same file under another number: its prefix, its zero padding and the
 * rest of its name are kept, so `V003__invoices.sql` becomes `V004__invoices.sql`
 * and not `V4__invoices.sql` in a folder where every other file has three
 * digits. `null` for a file whose number cannot simply be replaced — a dotted
 * Flyway version (`V1_2__…`) is a version, not a place in a count.
 */
function renamedTo(file, number) {
  const clean = String(file ?? '').replace(/\\/g, '/');
  const dir = path.posix.dirname(clean);
  const name = path.posix.basename(clean);
  const flyway = /^([Vv])(\d+)(__.*)$/.exec(name);
  const leading = /^(\d+)((?:[_\-.].*)?)$/.exec(name);
  let next = null;
  if (flyway) next = `${flyway[1]}${String(number).padStart(flyway[2].length, '0')}${flyway[3]}`;
  else if (leading && !/^[._]\d/.test(leading[2])) next = `${String(number).padStart(leading[1].length, '0')}${leading[2]}`;
  if (!next) return null;
  return dir === '.' ? next : `${dir}/${next}`;
}

/** A number that is a plain count (`12`), as an integer; `null` for a dotted version. */
const plain = (number) => (/^\d+$/.test(String(number ?? '')) ? Number(number) : null);

/**
 * What to do about every clash, as a plan a person can read before anything
 * happens.
 *
 * Who keeps a number:
 * - the target branch, when it already has it — what is merged is not moved;
 * - otherwise whoever `keep` names for that number, if it is in the clash;
 * - otherwise the pull request opened first. It was there first, and the
 *   other author is the one more likely to be still working on theirs.
 *
 * What the others become: the next numbers nobody uses — not on any target,
 * not in any open pull request, not reserved by the bus — in the order the
 * pull requests are numbered, so the same clash always gets the same plan.
 *
 * A pull request that loses a number is renumbered **from that migration
 * onwards**, all of its later ones with it. Moving only the one that clashed
 * would put it after the migrations its own pull request meant to run after
 * it, which turns one broken deploy into a subtler one.
 *
 * `prs` is what `findClashes` takes, each with `opened` (an ISO date) for the
 * tie-break; `targets` the same map; `reserved` the highest number the bus has
 * handed out.
 */
function renumberPlan({ clashes = [], prs = [], targets = new Map(), reserved = 0, slots = [], keep = {}, overrides = {}, folder = null }) {
  const byId = new Map(prs.map((pr) => [pr.prId, pr]));
  // Every number the folder uses anywhere: a number typed by hand has to be free of all of them.
  const taken = new Set();
  for (const pr of prs) for (const file of pr.added ?? []) { const n = plain(migrationNumber(file)); if (n !== null) taken.add(n); }
  for (const files of targets.values()) for (const file of files ?? []) { const n = plain(migrationNumber(file)); if (n !== null) taken.add(n); }
  let next = Math.max(0, reserved, highestIn({ prs, targets })) + 1;
  const given = new Set();
  const nextFree = () => {
    while (taken.has(next) || given.has(next)) next += 1;
    const out = next;
    next += 1;
    return out;
  };

  /*
   * A file several pull requests add under the same path is one migration
   * carried by stacked branches — a branch cut from another brings that one's
   * files along. It belongs to the pull request opened first among them, and
   * is renumbered there only: the others receive the new name when it merges
   * and they are brought up to date. Renumbering it in each of them made the
   * same migration three times under three numbers.
   */
  const ownerOf = new Map();
  for (const pr of prs.slice().sort((a, b) => String(a.opened ?? '9999').localeCompare(String(b.opened ?? '9999')) || a.prId - b.prId)) {
    for (const file of pr.added ?? []) if (!ownerOf.has(file)) ownerOf.set(file, pr.prId);
  }
  const carried = (prId, file) => ownerOf.has(file) && ownerOf.get(file) !== prId;

  const decisions = [];
  const problems = [];
  // The lowest number each losing pull request has to give up: it is renumbered from there.
  const losesFrom = new Map();
  const because = new Map();
  for (const clash of clashes) {
    const prMembers = clash.members.filter((member) => member.prId !== null);
    const onTarget = clash.members.find((member) => member.prId === null);
    let keeper = null;
    if (onTarget) keeper = { prId: null, branch: onTarget.branch, path: onTarget.path };
    else {
      const asked = keep[clash.key ?? clash.number] ?? keep[clash.number];
      const named = prMembers.find((member) => String(member.prId) === String(asked));
      const first = prMembers.slice().sort((a, b) =>
        String(byId.get(a.prId)?.opened ?? '9999').localeCompare(String(byId.get(b.prId)?.opened ?? '9999')) || a.prId - b.prId)[0];
      const chosen = named ?? first;
      keeper = { prId: chosen.prId, branch: chosen.branch, path: chosen.path };
    }
    decisions.push({ number: clash.number, key: clash.key ?? clash.number, folder, keeper, choices: prMembers.map((member) => member.prId), fixed: Boolean(onTarget) });
    for (const member of prMembers) {
      if (member.prId === keeper.prId) continue;
      // The same file the keeper has is not a second migration (a stacked pull request carries its parent's).
      if (member.path === keeper.path) continue;
      // Nor is a file this one carries from the branch it was cut from: that one renumbers it.
      if (carried(member.prId, member.path)) continue;
      const at = plain(clash.number);
      if (at === null) {
        problems.push(`${path.posix.basename(member.path)} in #${member.prId} has the dotted version ${clash.number}, which cannot be renumbered automatically.`);
        continue;
      }
      losesFrom.set(member.prId, Math.min(losesFrom.get(member.prId) ?? Infinity, at));
      if (!because.has(member.prId)) because.set(member.prId, []);
      because.get(member.prId).push(keeper.prId === null ? `${keeper.branch} already has ${clash.number}` : `#${keeper.prId} keeps ${clash.number}`);
    }
  }

  const steps = [];
  for (const prId of [...losesFrom.keys()].sort((a, b) => a - b)) {
    const pr = byId.get(prId);
    if (!pr) continue;
    /*
     * A number the bus handed to somebody (a session about to write that
     * migration, another renumbering not pushed yet) is not in any branch yet,
     * so `taken` does not have it, and a number typed below the reserved floor
     * went through — then INSERT OR IGNORE kept the other's reservation and
     * both ended up with it. This pull request's own renumbering is its own.
     */
    const heldByOther = (n) => slots.find((slot) => Number(slot.number) === n && !(slot.token === 'renumber' && Number(slot.prId) === prId)) ?? null;
    const from = losesFrom.get(prId);
    const files = (pr.added ?? [])
      .map((file) => ({ file, number: plain(migrationNumber(file)) }))
      .filter((one) => one.number !== null && one.number >= from && !carried(prId, one.file))
      .sort((a, b) => a.number - b.number || a.file.localeCompare(b.file));
    const renames = [];
    for (const one of files) {
      // A number typed for this file: used when it is a plain number nobody has, otherwise said and the next free one is used.
      const wanted = overrides[one.file];
      let number = null;
      let manual = false;
      if (wanted !== undefined && wanted !== null && wanted !== '') {
        const n = /^\d+$/.test(String(wanted).trim()) ? Number(String(wanted).trim()) : NaN;
        if (!Number.isSafeInteger(n) || n < 1) problems.push(`${path.posix.basename(one.file)}: "${String(wanted).slice(0, 20)}" is not a number it can be given.`);
        else if (taken.has(n) || given.has(n)) problems.push(`${path.posix.basename(one.file)}: ${n} is already used${folder ? ` in ${folder}` : ''}; the next free number is used instead.`);
        else if (heldByOther(n)) problems.push(`${path.posix.basename(one.file)}: ${n} is reserved (${heldByOther(n).label || 'by the bus'}) for a migration nobody has pushed yet; the next free number is used instead.`);
        else { number = n; manual = true; }
      }
      if (number === null) number = nextFree();
      const to = renamedTo(one.file, number);
      if (!to) {
        problems.push(`${path.posix.basename(one.file)} in #${prId} cannot be renamed automatically.`);
        continue;
      }
      given.add(number);
      renames.push({ from: one.file, to, fromNumber: String(one.number), toNumber: String(number), manual, folder });
    }
    if (renames.length) steps.push({ prId, title: pr.title ?? '', branch: pr.sourceBranch ?? '', target: pr.targetBranch ?? '', renames, why: because.get(prId) ?? [] });
  }
  return { decisions, steps, problems };
}

/** The commit message for one pull request's renumbering. */
function renumberMessage(step) {
  const lines = step.renames.map((one) => `- ${path.posix.basename(one.from)} -> ${path.posix.basename(one.to)}`);
  return `Renumber migration${step.renames.length === 1 ? '' : 's'} so ${step.renames.length === 1 ? 'it does' : 'they do'} not clash (${step.why.join('; ')})\n\n${lines.join('\n')}`;
}

/** What the pull request's thread is told, so the author is not surprised by a commit on their branch. */
function renumberComment(step, sha) {
  const list = step.renames.map((one) => `\`${path.posix.basename(one.from)}\` → \`${path.posix.basename(one.to)}\``).join(', ');
  return `Renumbered ${list} so the migration numbers do not clash (${step.why.join('; ')}). ` +
    `Commit ${String(sha ?? '').slice(0, 7)} is on \`${step.branch}\` — pull before pushing again.\n\n${appliedNote(step.renames)}`;
}

/**
 * What a database that already ran the old name makes of the new one — a
 * shared dev or staging database deployed from this branch. Nothing here can
 * see such a database, so it is said wherever a renumbering is shown and in
 * the thread, in the terms of the tool the names belong to.
 */
function appliedNote(renames = []) {
  const one = renames.find((rename) => /^[Vv]\d+__/.test(path.posix.basename(rename.from))) ?? renames[0];
  if (!one) return '';
  const from = path.posix.basename(one.from);
  const to = path.posix.basename(one.to);
  if (/^[Vv]\d+__/.test(from)) {
    return `If a shared database (dev, staging) already ran \`${from}\` from this branch, its \`flyway_schema_history\` has version ${one.fromNumber} for it: ` +
      `there \`flyway validate\` fails (that version is now somebody else's migration, or missing) and \`${to}\` would run the same SQL again. ` +
      `Before deploying there, move the row: \`UPDATE flyway_schema_history SET version = '${one.toNumber}', script = '${to}' WHERE version = '${one.fromNumber}' AND script = '${from}'\`` +
      `${renames.length > 1 ? ' (one per renamed file)' : ''}, then \`flyway repair\` if the file's text changed. ` +
      `The other migration with ${one.fromNumber} is then older than what that database has and needs \`outOfOrder\` there. A database that never ran it needs nothing.`;
  }
  return `If a shared database (dev, staging) already ran \`${from}\` from this branch, it records it by file name (Liquibase: DATABASECHANGELOG.FILENAME) ` +
    `and would run \`${to}\` as a new migration. Update that record before deploying there. A database that never ran it needs nothing.`;
}

/** A fork's branch is `owner:branch` and the forge's remote does not have it. */
const readable = (pr) => pr.sourceBranch && pr.targetBranch && !/^[-+]|:/.test(pr.sourceBranch) && !/^[-+]|:/.test(pr.targetBranch);

class MigrationWatch {
  /**
   * @param {object} deps
   * @param {import('./review-store').ReviewStore} deps.store
   * @param {import('./review-git').ReviewGit} deps.git
   * @param {(message: object) => Promise<{ok: boolean, why?: string}>} deps.deliver
   * @param {(repo: object) => string} deps.channelFor the room a repository's alerts go to, '' for none
   */
  constructor({ store, git, deliver, channelFor, notify = () => {}, emit = () => {}, forge = null, scratch = null, activity = null }) {
    this.store = store;
    this.git = git;
    /** The engine's runs: a repository-wide renumbering is one, so its checks can be followed and cancelled. */
    this.activity = activity;
    /** Posting the note on a renumbered pull request. */
    this.forge = forge;
    /** Where a renumbering is written: a fresh copy each time, thrown away after. */
    this.scratch = scratch;
    this.deliver = deliver;
    this.channelFor = channelFor;
    this.notify = notify;
    this.emit = emit;
    /** What a branch adds, by `repo#pr@head:targetTip`: git is asked again only when either end moves. */
    this.added = new Map();
    /** What a target has, by `repo@target:tip`. */
    this.listed = new Map();
    this.running = new Map();
    /** Every migration the open pull requests add, by repository, as the last check read it. Not kept across restarts: read again. */
    this.inventories = new Map();
  }

  /**
   * What the last check found in a repository: every folder, every open pull
   * request that adds a migration, and each file with its number, its place
   * in its pull request and what it clashes with. `null` before the first check.
   */
  inventory(repoId) {
    return this.inventories.get(repoId) ?? null;
  }

  /** The migrations one pull request adds, across the folders, from the last check. */
  inventoryFor(repoId, prId) {
    const all = this.inventories.get(repoId);
    if (!all) return null;
    const mine = all.prs.filter((pr) => pr.prId === prId);
    return { checkedAt: all.checkedAt, folders: all.folders, head: mine[0]?.head ?? null, unread: all.unread.includes(prId), files: mine.flatMap((pr) => pr.files) };
  }

  /** One repository, now. A second call while one runs gets the first one's answer. */
  check(repoId) {
    const running = this.running.get(repoId);
    if (running) return running;
    const work = this.#check(repoId).finally(() => this.running.delete(repoId));
    this.running.set(repoId, work);
    return work;
  }

  async #check(repoId) {
    const repo = this.store.repo(repoId);
    if (!repo) return [];
    const folders = foldersOf(repo);
    if (!folders.length || !repo.localPath) {
      // Switched off: whatever it said before stops being said.
      this.inventories.delete(repoId);
      if (this.store.migrationClashes(repoId).length) {
        this.store.setMigrationClashes(repoId, []);
        this.emit({ type: 'changed', repoId, prId: null });
      }
      return [];
    }
    const before = new Map(this.store.migrationClashes(repoId).map((clash) => [clash.number, clash.signature]));
    const clashes = [];
    const prs = [];
    const unread = new Set();
    const keyed = folders.length > 1;
    for (const folder of folders) {
      const got = await this.gather(repo, folder);
      for (const prId of got.unread) unread.add(prId);
      const found = findClashes({ prs: got.prs, targets: got.targets, folder, keyed });
      clashes.push(...found);
      prs.push(...inventoryOf({ prs: got.prs, targets: got.targets, clashes: found, folder }));
    }
    // Stored under the key, which is the number alone when there is one folder: what earlier versions stored, so nobody is told twice.
    this.store.setMigrationClashes(repoId, clashes.map((clash) => ({ ...clash, number: clash.key })));
    const moved = clashes.length !== before.size || clashes.some((clash) => before.get(clash.key) !== clash.signature);
    for (const stored of this.store.migrationClashes(repoId)) {
      const clash = clashes.find((one) => one.key === stored.number);
      if (clash && stored.notifiedSignature !== clash.signature) await this.tell(repo, { ...clash, notifiedSignature: stored.notifiedSignature });
    }
    // A pull request that starts adding a migration is shown at once, not only when it clashes.
    const signature = JSON.stringify(prs.map((pr) => [pr.prId, pr.folder, pr.files.map((file) => file.path + (file.clashKey ? '!' : ''))]));
    const was = this.inventories.get(repoId);
    this.inventories.set(repoId, { repoId, checkedAt: new Date().toISOString(), folders, prs, unread: [...unread], signature });
    if (moved || !was || was.signature !== signature) this.emit({ type: 'changed', repoId, prId: null });
    return clashes;
  }

  /** What every open pull request adds in one folder, and what their targets already have there — read from the branches. */
  async gather(repo, folder = foldersOf(repo)[0]) {
    const open = this.store.prs(repo.id, { states: ['OPEN'] }).filter(readable);
    const prs = [];
    const targets = new Map();
    const unread = [];
    for (const pr of open) {
      const read = await this.addedBy(repo, pr, folder);
      // A branch never fetched into the clone says nothing, rather than "adds nothing".
      if (read === null) { unread.push(pr.id); continue; }
      prs.push({ prId: pr.id, title: pr.title, author: pr.author, url: pr.url, sourceBranch: pr.sourceBranch, targetBranch: pr.targetBranch, opened: pr.createdOn || pr.firstSeenAt || '', added: read.files, head: read.head });
      if (!targets.has(pr.targetBranch)) targets.set(pr.targetBranch, (await this.onTarget(repo, pr.targetBranch, folder)) ?? []);
    }
    return { prs, targets, unread };
  }

  /** The highest number the bus has reserved in this repository: never handed out twice. */
  reservedFloor(repo) {
    return Number(this.store.get('SELECT MAX(number) AS n FROM cr_migration_slot WHERE scope = ?', `r:${repo.id}`)?.n ?? 0);
  }

  /** Each number the bus has reserved in this repository, and for whom: a number typed by hand is checked against them. */
  reservedSlots(repo) {
    if (typeof this.store.all !== 'function') return [];
    return this.store.all('SELECT number, token, pr_id, label FROM cr_migration_slot WHERE scope = ?', `r:${repo.id}`)
      .map((row) => ({ number: Number(row.number), token: row.token, prId: row.pr_id, label: row.label }));
  }

  /**
   * The plan for every clash in a repository, as it stands now.
   *
   * Asked of fresh branches: the open pull requests are fetched first, because
   * a plan made from what the board saw two minutes ago could hand out a
   * number somebody pushed in the meantime.
   */
  async plan(repoId, { keep = {}, overrides = {}, keys = null, fetch = true } = {}) {
    const repo = this.store.repo(repoId);
    if (!repo) throw new Error('That repository is gone.');
    const folders = foldersOf(repo);
    if (!folders.length) throw new Error('This repository does not name a migrations folder.');
    if (fetch) {
      const branches = [...new Set(this.store.prs(repoId, { states: ['OPEN'] }).filter(readable).flatMap((pr) => [pr.targetBranch, pr.sourceBranch]))];
      if (branches.length) await this.fetchBranches(repo, ...branches);
    }
    const keyed = folders.length > 1;
    const out = { clashes: [], decisions: [], steps: [], problems: [], folders };
    const byPr = new Map();
    for (const [index, folder] of folders.entries()) {
      const { prs, targets } = await this.gather(repo, folder);
      const all = findClashes({ prs, targets, folder, keyed });
      // Only the clashes asked about, when some were named: the quick fix on one number leaves the others as they are.
      const clashes = keys ? all.filter((clash) => keys.includes(clash.key)) : all;
      out.clashes.push(...clashes);
      // The bus hands out numbers for the first folder only; another folder's sequence is its own.
      const made = renumberPlan({ clashes, prs, targets, reserved: index === 0 ? this.reservedFloor(repo) : 0, slots: index === 0 ? this.reservedSlots(repo) : [], keep, overrides, folder });
      out.decisions.push(...made.decisions);
      out.problems.push(...made.problems);
      // One commit per pull request, whatever folders it renumbers in.
      for (const step of made.steps) {
        const had = byPr.get(step.prId);
        if (had) { had.renames.push(...step.renames); had.why.push(...step.why.filter((one) => !had.why.includes(one))); }
        else { const copy = { ...step, renames: [...step.renames], why: [...step.why] }; byPr.set(step.prId, copy); out.steps.push(copy); }
      }
    }
    return out;
  }

  /**
   * Carry the plan out: one commit on each pull request that gives up a number,
   * pushed to its branch.
   *
   * Written in a copy made for the purpose and thrown away after — not in the
   * person's clone, which may have that branch checked out with work of their
   * own, and not in the fix workshop, which may hold fixes nobody has handed
   * back yet and which a push of its branch would publish along with this.
   *
   * Never forced: if somebody pushed to the branch since it was read, git
   * refuses and that pull request is reported as not done. The plan is made
   * again, from fresh branches, at the moment it is carried out, and the
   * numbers it hands out are reserved so the bus never gives them to anyone.
   */
  async renumber(repoId, { keep = {}, overrides = {}, keys = null, comment = true, only = null } = {}) {
    const repo = this.store.repo(repoId);
    if (!repo) throw new Error('That repository is gone.');
    if (!this.scratch) throw new Error('There is nowhere to write a renumbering.');
    const plan = await this.plan(repoId, { keep, overrides, keys });
    const steps = only ? plan.steps.filter((step) => only.includes(step.prId)) : plan.steps;
    // Asked before any copy is made: a clone with only the archive is told which remote to add, and nothing is pushed.
    const forge = await this.forgeRemote(repo);
    const remote = forge.url;
    if (!remote) throw new Error(`The clone has no ${forge.name} to push to.`);
    /*
     * A run of its own, like the conflict copy's: each branch's check can take
     * up to fifteen minutes, one after another, and there was no way to stop
     * them short of quitting the app. Cancel stops the check that is running
     * (that branch is not pushed) and every branch not started yet.
     */
    const activity = this.activity;
    const key = renumberKey(repo.id);
    if (activity?.has(key)) throw new Error(`The migrations of ${repo.name} are already being renumbered.`);
    activity?.start(key, { kind: 'renumber', repoId: repo.id, prId: null, repoName: repo.name, title: `Renumbering the migrations of ${repo.name}` });
    const done = [];
    try {
      for (const step of steps) {
        if (activity?.cancelled(key)) {
          done.push({ prId: step.prId, ok: false, cancelled: true, error: `Cancelled before it started; nothing was done to ${step.branch}.`, renames: step.renames });
          continue;
        }
        activity?.line(key, `#${step.prId} (${step.branch}): ${step.renames.map((one) => `${path.posix.basename(one.from)} → ${path.posix.basename(one.to)}`).join(', ')}`);
        const dir = path.join(this.scratch, `renumber-${repo.id.slice(0, 8)}-pr${step.prId}-${Date.now()}`);
        try {
          await this.git.prepareWorkshop({ origin: repo.localPath, dir, branch: step.branch, hasPendingReturn: async () => false, remote: forge.name });
          const own = step.renames.flatMap((one) => [one.from, one.to]);
          const kept = [];
          for (const one of step.renames) {
            const moved = await this.git.run(dir, ['mv', '--', one.from, one.to]);
            if (!moved.ok) throw new Error(`git mv ${one.from}: ${moved.output.slice(0, 200)}`);
            await this.rewriteReferences(dir, path.posix.basename(one.from), path.posix.basename(one.to), { own, folders: foldersOf(repo), kept });
          }
          const sha = await this.git.commitAll(dir, renumberMessage(step));
          /*
           * The repository's check before anything leaves: a renumbering that
           * breaks the build (a class named after its file, a test that loads
           * the old name) went straight to the author's branch.
           */
          const command = String(repo.checkCommand ?? '').trim();
          if (command) {
            activity?.line(key, `Checking #${step.prId}: ${command}`);
            const register = activity ? (handle) => activity.patch(key, { handle }) : null;
            const checked = await this.git.shell(dir, command, register ? { register } : undefined).catch((error) => ({ ok: false, output: String(error?.message ?? error) }));
            if (checked.cancelled || activity?.cancelled(key)) throw Object.assign(new Error(`Cancelled during the check; nothing was pushed to ${step.branch}.`), { cancelled: true });
            if (!checked.ok) {
              throw new Error(`The check failed on the renumbered branch (\`${command}\`${checked.timedOut ? ', timed out' : ''}); nothing was pushed to ${step.branch}. It ended with: ${String(checked.output ?? '').trim().slice(-600)}`);
            }
          }
          // The branch, by name, to the real remote — what the clone itself pushes to. Not forced.
          const pushed = await this.git.run(dir, ['push', remote, `refs/heads/${step.branch}:refs/heads/${step.branch}`]);
          if (!pushed.ok) throw new Error(/rejected|non-fast-forward|fetch first/i.test(pushed.output)
            ? `${step.branch} moved since it was read; nothing was pushed. Try again.`
            : pushed.output.slice(-300));
          this.reserve(repo, step);
          let commented = null;
          if (comment && this.forge) {
            commented = await this.forge.of(repo).comment(step.prId, renumberComment(step, sha)).then(() => true, (error) => String(error?.message ?? error));
          }
          done.push({ prId: step.prId, ok: true, sha, renames: step.renames, commented, ...(kept.length ? { kept } : {}) });
          activity?.line(key, `#${step.prId} pushed (${String(sha).slice(0, 7)}).`);
        } catch (error) {
          done.push({ prId: step.prId, ok: false, error: String(error?.message ?? error), renames: step.renames, ...(error?.cancelled ? { cancelled: true } : {}) });
        } finally {
          // A whole clone: out of the way now, its files deleted in the background.
          removeLater(dir, this.scratch);
        }
      }
    } finally {
      activity?.end(key);
    }
    // What the branches look like now, so the board stops saying it.
    await this.fetchBranches(repo, ...new Set(steps.map((step) => step.branch))).catch(() => null);
    await this.check(repoId).catch(() => null);
    return { done, problems: plan.problems };
  }

  /**
   * Anything in the branch that names the old file by name now names the new
   * one: a Liquibase changelog that includes it, a test that loads it. Only
   * whole file names are replaced, so `V3__a.sql` never touches `V31__a.sql`.
   *
   * A Flyway name is also replaced without its extension: a Java migration's
   * class is called what its file is (`class V3__a` in `V3__a.java`), and a
   * renamed file around an unrenamed class does not compile.
   *
   * Never inside another migration (`own` lists the paths this renumbering
   * moves, old and new, which may be edited): Flyway checksums a migration's
   * whole text, comments too, so a changed word in one that already ran fails
   * `flyway validate` on every database that ran it. Those are left as they
   * are and pushed to `kept`, to be said. Binary files are not read.
   * Returns the files changed.
   */
  async rewriteReferences(dir, from, to, { own = [], folders = [], kept = null } = {}) {
    const stem = (name) => name.replace(/\.[^.]+$/, '');
    const flyway = /^[Vv]\d+__./.test(from) && stem(from) !== from;
    const sought = flyway ? stem(from) : from;
    const found = await this.git.run(dir, ['grep', '-I', '-l', '-F', '-z', '--', sought]);
    if (!found.ok) return [];
    const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const whole = new RegExp(`(^|[^A-Za-z0-9_.-])${escape(from)}(?![A-Za-z0-9_.-])`, 'g');
    const bare = flyway ? new RegExp(`(^|[^A-Za-z0-9_$])${escape(stem(from))}(?![A-Za-z0-9_$])`, 'g') : null;
    const changed = [];
    for (const file of found.stdout.split('\0').filter(Boolean)) {
      const full = path.join(dir, file);
      const text = fs.readFileSync(full, 'utf8');
      let next = text.replace(whole, (_all, before) => `${before}${to}`);
      if (bare) next = next.replace(bare, (_all, before) => `${before}${stem(to)}`);
      if (next === text) continue;
      if (!own.includes(file) && migrationNumber(file) !== null && folders.some((folder) => inFolder(file, folder))) {
        if (kept && !kept.includes(file)) kept.push(file);
        continue;
      }
      fs.writeFileSync(full, next);
      changed.push(file);
    }
    return changed;
  }

  /** The numbers a renumbering took, reserved like the bus reserves its own. */
  reserve(repo, step) {
    const now = new Date().toISOString();
    const first = foldersOf(repo)[0];
    for (const one of step.renames) {
      if (one.folder && one.folder !== first) continue;
      this.store.run(
        'INSERT OR IGNORE INTO cr_migration_slot (scope, number, token, repo_id, pr_id, label, created_at, code) VALUES (?,?,?,?,?,?,?,?)',
        `r:${repo.id}`, Number(one.toNumber), 'renumber', repo.id, step.prId, `renumber #${step.prId}`, now, path.posix.basename(one.to).split(/__|[_\-.]/)[0],
      );
    }
  }

  /**
   * A renumbering's numbers given back: one that was never pushed, and is
   * discarded or made again. Kept, every "Renumber again" climbed one number
   * past its own last try.
   */
  release(repo, prId, renames = []) {
    for (const one of renames) {
      this.store.run('DELETE FROM cr_migration_slot WHERE scope = ? AND number = ? AND token = ? AND pr_id = ?', `r:${repo.id}`, Number(one.toNumber), 'renumber', prId);
    }
  }

  /**
   * The clone's remote for the repository's forge (review-git pickRemote):
   * the branches are read from it and the renumbering pushed to it. A clone
   * moved to Forgejo often keeps the archived Bitbucket remote as origin —
   * read there, the numbers were the ones of the day of the move, and the
   * renumbered branch went to the archive. Throws, naming the remote to add,
   * when there is none; a git with no `remotes` (a stub) is origin.
   */
  async forgeRemote(repo) {
    if (typeof this.git.remotes !== 'function') return { name: 'origin', url: await this.git.remoteUrl?.(repo.localPath) };
    return liveForgeRemote(this.git, repo);
  }

  /** forgeRemote's name, or null: then nothing read here is the pull request's, and git "cannot say". */
  async remoteName(repo) {
    return (await this.forgeRemote(repo).catch(() => null))?.name ?? null;
  }

  /** The named branches fetched from the forge's remote; `{ ok: false }` with why when the clone has none. */
  async fetchBranches(repo, ...branches) {
    let remote;
    try {
      remote = (await this.forgeRemote(repo)).name;
    } catch (caught) {
      return { ok: false, output: String(caught?.message ?? caught) };
    }
    return remote === 'origin' || typeof this.git.fetchFrom !== 'function' ? this.git.fetch(repo.localPath, ...branches) : this.git.fetchFrom(repo.localPath, remote, ...branches);
  }

  /** The migrations a pull request's branch adds in a folder, with the head it was read at, or `null` when git cannot say. */
  async addedBy(repo, pr, folder = foldersOf(repo)[0]) {
    /*
     * Keyed by what the clone's branches point at, not by the head the pull
     * request row remembers: the row can be a list-read behind a fetch, and
     * an answer cached under a stale head is an answer about old code.
     */
    const remote = await this.remoteName(repo);
    if (!remote) return null;
    const tip = await this.git.revParse(repo.localPath, `${remote}/${pr.targetBranch}`);
    const head = await this.git.revParse(repo.localPath, `${remote}/${pr.sourceBranch}`);
    if (!tip || !head || !folder) return null;
    const key = `${repo.id}#${pr.id}@${head}:${tip}:${folder}`;
    if (this.added.has(key)) return { files: this.added.get(key), head };
    const result = await this.git.run(repo.localPath, ['diff', '--name-only', '--diff-filter=A', `${tip}...${head}`, '--', folder]);
    if (!result.ok) return null;
    const files = result.stdout.split('\n').map((line) => line.trim()).filter((file) => inFolder(file, folder));
    this.added.set(key, files);
    return { files, head };
  }

  /** The migrations a branch already has in a folder, or `null` when git cannot say. */
  async onTarget(repo, branch, folder = foldersOf(repo)[0]) {
    const remote = await this.remoteName(repo);
    const tip = remote ? await this.git.revParse(repo.localPath, `${remote}/${branch}`) : null;
    if (!tip || !folder) return null;
    const key = `${repo.id}@${branch}:${tip}:${folder}`;
    if (this.listed.has(key)) return this.listed.get(key);
    const result = await this.git.run(repo.localPath, ['ls-tree', '-r', '--name-only', tip, '--', folder]);
    if (!result.ok) return null;
    const files = result.stdout.split('\n').map((line) => line.trim()).filter((file) => inFolder(file, folder));
    this.listed.set(key, files);
    return files;
  }

  /**
   * Tell the room, and remember having told it — whatever the answer was.
   *
   * A delivery that could not happen (no room named, nothing installed) is
   * written down and shown, not retried every two minutes: the delivery
   * extension keeps its own record of a failure and its own Retry.
   */
  async tell(repo, clash) {
    const channel = String(this.channelFor(repo) ?? '').trim();
    const message = clashMessage(repo, clash);
    this.notify(message.title, message.body);
    let result = 'no-channel';
    if (channel) {
      const sent = await Promise.resolve(this.deliver({ ...message, to: { channel } })).catch((error) => ({ ok: false, why: 'failed', detail: String(error?.message ?? error) }));
      result = sent?.ok ? `sent to ${channel}` : `${sent?.why ?? 'failed'}${sent?.detail ? `: ${sent.detail}` : ''}`;
    }
    this.store.noteMigrationClashTold(repo.id, clash.key ?? clash.number, clash.signature, result.slice(0, 300));
    return result;
  }

  /**
   * Just before a merge, asked of the branches as they are this second.
   *
   * The board's answer can be two minutes old, and a merge is the one moment
   * that cannot be taken back, so both branches are fetched and read again.
   * Returns the sentence that stops it, or `null`.
   */
  async blockMerge(repo, pr) {
    const folders = foldersOf(repo);
    if (!folders.length || !repo.localPath || !readable(pr)) return null;
    await this.fetchBranches(repo, pr.targetBranch, pr.sourceBranch);
    for (const folder of folders) {
      const read = await this.addedBy(repo, pr, folder);
      const have = await this.onTarget(repo, pr.targetBranch, folder);
      if (!read?.files.length || !have) continue;
      const clashes = findClashes({ prs: [{ prId: pr.id, sourceBranch: pr.sourceBranch, targetBranch: pr.targetBranch, added: read.files }], targets: new Map([[pr.targetBranch, have]]), folder, keyed: folders.length > 1 });
      const mine = clashFor(pr.id, clashes);
      if (mine?.onTarget) return clashSentence(mine);
    }
    return null;
  }
}

/** The run key of a repository-wide renumbering (Activity): what Cancel names. */
function renumberKey(repoId) {
  return `renumber:${repoId}`;
}

module.exports = { renumberKey, migrationNumber, foldersOf, clashKey, inventoryOf, findClashes, clashFor, clashSentence, clashMessage, inFolder, renamedTo, renumberPlan, renumberMessage, renumberComment, appliedNote, MigrationWatch };
