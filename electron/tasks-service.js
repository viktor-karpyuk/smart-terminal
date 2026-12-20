'use strict';

/**
 * Tasks: a person's Timelogbook boards, worked from this app.
 *
 * Everything Timelogbook knows is asked through the Timelogbook connection the
 * person already made (one API key, kept by the app); this service adds what
 * only this app can know:
 *
 *  - which repository a project's work happens in, set beforehand or asked the
 *    first time and remembered;
 *  - which task a session works on: Start makes a branch and a worktree for the
 *    task, and the session opened there is linked to it;
 *  - what happened to that branch's pull request, so the task follows it —
 *    opened, merged, closed — when the person said so for that project;
 *  - how much effective time went into each task: minutes at the computer with
 *    the task's session working or being typed into, never more than the minute
 *    itself when several task sessions work at once.
 *
 * A move the person makes on the board, or a Start, is the person's own click
 * and runs at once. A move the app makes by itself — a pull request opened — runs
 * only for a project where the person switched that on, and leaves a comment on
 * the task saying why it moved. Otherwise the board offers the move instead.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { weekOf, weekMinutes, planLoads, resolveTargets, loadDrafts } = require('./hours-sync');

const MINUTE = 60_000;
/** Longer than this without touching the computer is away, and not counted. */
const AWAY_AFTER_SECONDS = 5 * 60;
/** A session typed into this recently is being worked on. */
const TYPED_WITHIN_MS = 5 * MINUTE;
/** A session that printed this recently is working. */
const WORKED_WITHIN_MS = MINUTE;
/** How often the pull requests of the started tasks are looked at. */
const PR_EVERY_MS = 2 * MINUTE;
/** Days of measured minutes kept per task. */
const KEEP_DAYS = 60;
const PERSONAL = /^T-\d+$/i;
/** The events a task follows, in the order they happen. */
const STAGES = ['start', 'pr', 'merged', 'closed'];
const WHO = 'Tasks';

const isPersonal = (key) => PERSONAL.test(String(key ?? ''));
const dayOf = (at) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A branch name for a task: its key and a few words of its title. */
function branchFor(key, title = '') {
  const words = String(title)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean);
  let slug = '';
  for (const word of words) {
    if ((slug ? slug.length + 1 : 0) + word.length > 40) break;
    slug = slug ? `${slug}-${word}` : word;
  }
  return slug ? `${String(key).toUpperCase()}-${slug}` : String(key).toUpperCase();
}

/**
 * Where a task goes on an event, by the board's own order of columns.
 *
 * What the person set for the project wins: a status id, or `none` for "do not
 * move it". Otherwise a start, a pull request opened and a merge each move it one
 * column on from where it is, and a pull request closed without merging takes it
 * back to the column a start would have put it in. The server still decides
 * whether the move is allowed by the workflow; this only proposes it.
 *
 * @returns {string|null} the status id to move to, or null for no move
 */
function targetFor(columns, statusId, stage, configured = {}) {
  const set = configured?.[stage];
  if (set === 'none') return null;
  if (set) return set === statusId ? null : set;
  const cols = (columns ?? []).filter((c) => (c.statuses ?? []).length);
  const at = cols.findIndex((c) => c.statuses.some((s) => s.id === statusId));
  if (stage === 'closed') {
    const back = configured?.start || cols[1]?.statuses[0]?.id || null;
    return back && back !== statusId ? back : null;
  }
  // A status the board does not show: nothing to count on from.
  if (at < 0) return null;
  const next = cols[at + 1];
  return next ? next.statuses[0].id : null;
}

/** Split each minute among the task sessions active in it, so no minute is counted twice. */
function shareMinute(active) {
  const keys = [...new Set(active)];
  if (!keys.length) return {};
  const share = 1 / keys.length;
  return Object.fromEntries(keys.map((key) => [key, share]));
}

function git(args, cwd, timeout = 60_000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim() });
    });
  });
}

/** A small JSON file written whole through a temporary file, so a crash never leaves half of it. */
function fileStore(file) {
  let data = null;
  const read = () => {
    if (data) return data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      data = {};
    }
    data.projects ??= {};
    data.links ??= {};
    return data;
  };
  return {
    get: () => read(),
    save: () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(read(), null, 1));
      fs.renameSync(temp, file);
    },
  };
}

class TasksService {
  /**
   * @param {object} deps
   * @param {object} deps.timelogbook     the Timelogbook connection: connection(), run(name, args, who, { unasked }), tools(), site(base), call(name, args)
   * @param {{get():object, save():void}} deps.store
   * @param {(root:string, branch:string) => Promise<{prs:any[]}|null>} deps.pulls   a branch's pull requests
   * @param {() => Array<{id:string, lastOutputAt?:number|null, lastTypedAt?:number|null}>} deps.sessions  live sessions
   * @param {() => number} deps.idleSeconds  how long the computer has not been touched
   * @param {() => boolean} [deps.locked]
   * @param {(event:object) => void} [deps.emit]
   * @param {(options:object) => Promise<string|null>} [deps.chooseFolder]
   * @param {typeof git} [deps.git]
   */
  constructor({ timelogbook, store, pulls, sessions = () => [], idleSeconds = () => 0, locked = () => false, emit = () => {}, chooseFolder = async () => null, git: runGit = git, now = () => Date.now(), log = () => {} }) {
    this.tl = timelogbook;
    this.store = store;
    this.pulls = pulls;
    this.sessions = sessions;
    this.idleSeconds = idleSeconds;
    this.locked = locked;
    this.emit = emit;
    this.chooseFolder = chooseFolder;
    this.git = runGit;
    this.now = now;
    this.log = log;
    this.people = new Map();
    this.timers = [];
    this.checking = false;
  }

  start() {
    if (this.timers.length) return;
    const every = (ms, work) => {
      const timer = setInterval(() => {
        Promise.resolve()
          .then(work)
          .catch((error) => this.log(`[tasks] ${error?.message ?? error}`));
      }, ms);
      timer.unref?.();
      this.timers.push(timer);
    };
    every(MINUTE, () => this.measure());
    every(PR_EVERY_MS, () => this.checkPulls());
  }

  stop() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  // --- Timelogbook ----------------------------------------------------------------------------------------

  connected() {
    const conn = this.tl?.connection?.();
    return Boolean(conn && !conn.keyError);
  }

  /** A tool's answer as data; a refusal as an error with Timelogbook's own words. */
  async ask(name, args = {}, { write = false } = {}) {
    if (!this.connected()) throw Object.assign(new Error('Timelogbook is not connected: connect it in the Timelogbook extension.'), { code: 'NOT_CONNECTED' });
    const result = await this.tl.run(name, args, WHO, { unasked: write });
    if (result?.isError) {
      const data = result.data ?? {};
      throw Object.assign(new Error(String(data.message ?? result.text ?? `${name} failed`).slice(0, 500)), { code: data.code ?? null, data });
    }
    return result?.data ?? {};
  }

  hasTool(name) {
    return (this.tl?.tools?.() ?? []).some((tool) => tool.name === name);
  }

  // --- what the panel reads -------------------------------------------------------------------------------

  state() {
    const data = this.store.get();
    return { connected: this.connected(), projects: data.projects, links: this.linksView() };
  }

  /** Every task this app started, with what is known of its session and pull request. */
  linksView() {
    const live = new Set(this.sessions().map((s) => s.id));
    return Object.values(this.store.get().links).map((link) => ({
      ...link,
      live: Boolean(link.sessionId && live.has(link.sessionId)),
      minutes: Math.round(Object.values(link.minutes ?? {}).reduce((a, b) => a + b, 0)),
    }));
  }

  /** The person's task spaces: every project they are on, and the spaces without a project they were added to. */
  async spaces() {
    const rows = [];
    for (let page = 0; page < 10; page += 1) {
      const answer = await this.ask('tasks_list_spaces', { page, size: 20 });
      rows.push(...(answer.items ?? answer.rows ?? []));
      if (!answer.page?.hasMore && !(answer.page && (page + 1) * 20 < (answer.page.totalElements ?? 0))) break;
    }
    return { spaces: rows, personal: this.hasTool('me_search_my_tasks') };
  }

  /** One space's board: its columns in order, and the tasks in each. */
  async board({ projectId, spaceId = null, kanban = false, mine = false, q = '' } = {}) {
    if (!projectId) throw new Error('Which project?');
    const where = { projectId, ...(spaceId ? { spaceId } : {}) };
    const board = await this.ask('tasks_get_board', { ...where, kanban });
    const columns = board.columns ?? [];
    const sprintId = board.sprint?.id ?? null;
    const filled = await Promise.all(
      columns.map(async (column) => {
        const statusId = (column.statuses ?? []).map((s) => s.id);
        if (!statusId.length) return { ...column, tasks: [] };
        const args = { ...where, statusId, size: 50, ...(sprintId && !kanban ? { sprintId } : {}), ...(mine ? { mine: true } : {}), ...(q ? { q } : {}) };
        try {
          const found = await this.ask('tasks_search_tasks', args);
          return { ...column, tasks: (found.items ?? []).map((task) => this.decorate(task)), more: Boolean(found.page?.hasMore) };
        } catch (error) {
          return { ...column, tasks: [], error: error.message };
        }
      }),
    );
    this.remember(projectId, columns);
    return { ...board, columns: filled, settings: this.settingsOf(projectId) };
  }

  /** The person's own to-dos (T-42): open, and done lately. */
  async personal({ q = '' } = {}) {
    const open = await this.ask('me_search_my_tasks', { kind: 'TODO', ...(q ? { q } : {}) });
    let done = { items: [] };
    if (!q) done = await this.ask('me_search_my_tasks', { kind: 'TODO', group: 'DONE' }).catch(() => ({ items: [] }));
    const items = (open.items ?? []).filter((t) => !t.closed);
    return {
      columns: [
        { id: 'open', name: 'To do', tasks: items.filter((t) => !this.link(t.key)).map((t) => this.decorate(t)) },
        { id: 'doing', name: 'In progress', tasks: items.filter((t) => this.link(t.key)).map((t) => this.decorate(t)) },
        { id: 'done', name: 'Done', tasks: (done.items ?? []).slice(0, 30).map((t) => this.decorate(t)) },
      ],
      settings: this.settingsOf('personal'),
    };
  }

  async task({ key } = {}) {
    const found = await this.ask(isPersonal(key) ? 'me_get_task' : 'tasks_get_task', { key });
    return { task: this.decorate(found) };
  }

  decorate(task) {
    const link = this.link(task?.key);
    if (!link) return task;
    const live = this.sessions().some((s) => s.id === link.sessionId);
    return { ...task, link: { sessionId: link.sessionId, live, branch: link.branch, stage: link.stage, pr: link.pr ?? null, minutes: Math.round(Object.values(link.minutes ?? {}).reduce((a, b) => a + b, 0)), suggest: link.suggest ?? null } };
  }

  link(key) {
    return key ? this.store.get().links[String(key).toUpperCase()] ?? null : null;
  }

  // --- settings per project -------------------------------------------------------------------------------

  settingsOf(projectId) {
    const kept = this.store.get().projects[projectId] ?? {};
    return { repo: kept.repo ?? null, base: kept.base ?? null, autoMove: Boolean(kept.autoMove), stages: kept.stages ?? {}, columns: kept.columns ?? [] };
  }

  /** The columns last seen, so a move made with no board open can still go "one column on". */
  remember(projectId, columns) {
    const data = this.store.get();
    const kept = (data.projects[projectId] ??= {});
    const slim = columns.map((c) => ({ id: c.id, name: c.name, statuses: (c.statuses ?? []).map((s) => ({ id: s.id, label: s.label })) }));
    if (JSON.stringify(kept.columns ?? []) === JSON.stringify(slim)) return;
    kept.columns = slim;
    this.store.save();
  }

  async configure({ projectId, repo, base, autoMove, stages, name } = {}) {
    if (!projectId) throw new Error('Which project?');
    const data = this.store.get();
    const kept = (data.projects[projectId] ??= {});
    if (repo !== undefined) {
      if (repo) {
        const root = await this.git(['rev-parse', '--show-toplevel'], repo, 10_000);
        if (!root.ok) throw new Error(`${repo} is not a git repository.`);
        kept.repo = root.stdout;
      } else kept.repo = null;
    }
    if (base !== undefined) kept.base = base || null;
    if (autoMove !== undefined) kept.autoMove = Boolean(autoMove);
    if (name !== undefined) kept.name = name;
    if (stages !== undefined) {
      kept.stages = {};
      for (const stage of STAGES) if (stages?.[stage]) kept.stages[stage] = String(stages[stage]);
    }
    this.store.save();
    this.emit({ type: 'settings', projectId });
    return { settings: this.settingsOf(projectId) };
  }

  /** The folder a project's work happens in, picked by the person. */
  async pickRepo({ projectId, name = '' } = {}) {
    const folder = await this.chooseFolder({ title: `The repository for ${name || 'this project'}` });
    if (!folder) return { picked: false };
    const result = await this.configure({ projectId, repo: folder, name });
    return { picked: true, ...result };
  }

  // --- moving ---------------------------------------------------------------------------------------------

  /** The person moved a card. */
  async move({ key, statusId }) {
    if (!key || !statusId) throw new Error('Which task, and where to?');
    const task = await this.ask('tasks_get_task', { key });
    if (task.status?.id === statusId) return { task };
    const moved = await this.ask('tasks_change_status', { key, statusId, version: task.version }, { write: true });
    this.clearSuggest(key);
    return { moved };
  }

  /** A personal to-do done or open again. */
  async setDone({ key, done }) {
    await this.ask(done ? 'me_complete_todo' : 'me_reopen_todo', { key }, { write: true });
    return { done: Boolean(done) };
  }

  /** The caller's own person id in a project, from a task already assigned to them. */
  async me(projectId) {
    if (this.people.has(projectId)) return this.people.get(projectId);
    let id = null;
    try {
      const mine = await this.ask('tasks_search_tasks', { projectId, mine: true, size: 1 });
      id = mine.items?.[0]?.assignee?.id ?? null;
      if (!id) {
        const done = await this.ask('tasks_search_tasks', { projectId, mine: true, done: true, size: 1 });
        id = done.items?.[0]?.assignee?.id ?? null;
      }
    } catch {
      /* not known: the task stays as it is */
    }
    if (id) this.people.set(projectId, id);
    return id;
  }

  /**
   * Move a task for an event, as configured for its project.
   * @returns {Promise<{moved:boolean, to?:string, why?:string}>}
   */
  async follow(key, stage, { comment = null, unasked = false } = {}) {
    if (isPersonal(key)) {
      if (stage !== 'merged') return { moved: false };
      await this.ask('me_complete_todo', { key }, { write: true });
      return { moved: true, to: 'done' };
    }
    const task = await this.ask('tasks_get_task', { key });
    const settings = this.settingsOf(task.projectId);
    const to = targetFor(settings.columns, task.status?.id, stage, settings.stages);
    if (!to) return { moved: false, why: 'no-target' };
    if (!unasked && !settings.autoMove) return { moved: false, why: 'ask', to, label: this.labelOf(settings.columns, to) };
    try {
      await this.ask('tasks_change_status', { key, statusId: to, version: task.version }, { write: true });
    } catch (error) {
      return { moved: false, why: error.code === 'TRANSITION_NOT_ALLOWED' ? 'not-allowed' : 'failed', error: error.message };
    }
    if (comment) await this.ask('tasks_add_comment', { key, text: comment }, { write: true }).catch((error) => this.log(`[tasks] comment on ${key}: ${error.message}`));
    return { moved: true, to, label: this.labelOf(settings.columns, to) };
  }

  labelOf(columns, statusId) {
    for (const column of columns ?? []) for (const status of column.statuses ?? []) if (status.id === statusId) return status.label || column.name;
    return statusId;
  }

  /** The person accepted a move the board offered. */
  async acceptSuggest({ key }) {
    const link = this.link(key);
    if (!link?.suggest) return { moved: false };
    const { stage, comment } = link.suggest;
    const result = await this.follow(link.key, stage, { comment, unasked: true });
    this.clearSuggest(key);
    return result;
  }

  clearSuggest(key) {
    const link = this.link(key);
    if (!link?.suggest) return;
    delete link.suggest;
    this.store.save();
    this.emit({ type: 'links' });
  }

  // --- start ----------------------------------------------------------------------------------------------

  /**
   * Begin a task: on the person, in its first working column, on a branch of its
   * own in a worktree, with a brief for the session about to open there.
   *
   * A project with no repository yet answers `needsRepo`, and the panel asks for
   * one and tries again. A task already started with its session still open
   * answers that session, for the panel to bring to the front.
   */
  async begin({ key }) {
    key = String(key ?? '').trim().toUpperCase();
    if (!key) throw new Error('Which task?');
    const known = this.link(key);
    if (known?.sessionId && this.sessions().some((s) => s.id === known.sessionId)) return { sessionId: known.sessionId, already: true };

    const personal = isPersonal(key);
    const task = await this.ask(personal ? 'me_get_task' : 'tasks_get_task', { key });
    const projectId = personal ? 'personal' : task.projectId;
    const settings = this.settingsOf(projectId);
    if (!settings.repo) return { needsRepo: true, projectId, project: task.project?.name ?? task.projectName ?? '' };

    const notes = [];
    if (!personal) {
      if (!task.assignee?.id) {
        const me = await this.me(projectId);
        if (me) {
          await this.ask('tasks_assign_task', { key, assigneeId: me, version: task.version }, { write: true })
            .then((saved) => { task.version = saved.version ?? task.version; })
            .catch((error) => notes.push(`It could not be assigned to you: ${error.message}`));
        } else notes.push('It has nobody assigned, and this app could not tell which person you are in that project: assign it in Timelogbook.');
      }
      if (task.status?.category === 'TODO') {
        const to = targetFor(settings.columns, task.status?.id, 'start', settings.stages);
        if (to) {
          await this.ask('tasks_change_status', { key, statusId: to, version: task.version }, { write: true }).catch((error) =>
            notes.push(`It could not be moved to ${this.labelOf(settings.columns, to)}: ${error.message}`),
          );
        }
      }
    }

    const branch = known?.branch ?? branchFor(key, task.title);
    const worktree = await this.worktreeFor(settings, branch);
    const brief = await this.brief(key, task.title, branch);

    const data = this.store.get();
    data.links[key] = {
      ...(known ?? {}),
      key,
      title: task.title ?? '',
      projectId,
      repo: settings.repo,
      worktree,
      branch,
      stage: known?.stage === 'pr' ? 'pr' : 'started',
      startedAt: known?.startedAt ?? this.now(),
      minutes: known?.minutes ?? {},
    };
    this.store.save();
    this.emit({ type: 'links' });
    return { cwd: worktree, branch, title: key, brief, notes };
  }

  /** The worktree a task's branch is checked out in, made if there is none. */
  async worktreeFor(settings, branch) {
    const repo = settings.repo;
    const listed = await this.git(['worktree', 'list', '--porcelain'], repo, 15_000);
    if (!listed.ok) throw new Error(`${repo} is not a git repository any more: ${listed.stderr}`);
    let current = null;
    for (const line of listed.stdout.split('\n')) {
      if (line.startsWith('worktree ')) current = line.slice(9);
      if (line === `branch refs/heads/${branch}` && current && fs.existsSync(current)) return current;
    }
    const target = path.join(path.dirname(repo), `${path.basename(repo)}.worktrees`, branch);
    const exists = (await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo, 10_000)).ok;
    let added;
    if (exists) added = await this.git(['worktree', 'add', target, branch], repo);
    else {
      const base = settings.base || (await this.defaultBase(repo));
      // The newest of the base, if it can be had; offline, the one there is.
      if (base.startsWith('origin/')) await this.git(['fetch', 'origin', base.slice(7)], repo, 30_000);
      added = await this.git(['worktree', 'add', '-b', branch, target, base], repo);
    }
    if (!added.ok) throw new Error(`The worktree for ${branch} could not be made: ${added.stderr}`);
    return target;
  }

  async defaultBase(repo) {
    const head = await this.git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], repo, 10_000);
    if (head.ok && head.stdout) return head.stdout;
    for (const name of ['origin/develop', 'origin/main', 'origin/master']) {
      if ((await this.git(['rev-parse', '--verify', '--quiet', name], repo, 10_000)).ok) return name;
    }
    return 'HEAD';
  }

  async brief(key, title, branch) {
    let text = `I am working on the Timelogbook task ${key}${title ? ` — ${title}` : ''}.`;
    try {
      const made = await this.tl.brief({ key, title });
      if (made?.text) text = made.text;
    } catch (error) {
      this.log(`[tasks] brief for ${key}: ${error.message}`);
    }
    return [
      text,
      '',
      `This session is in a worktree of its own, on the branch ${branch}, made for this task. Commit here. When the work is ready, push the branch and open the pull request from it, with ${key} in its title: the task moves on the board when the pull request is opened and when it is merged.`,
    ].join('\n');
  }

  /** The session opened for a started task. */
  linkSession({ key, sessionId }) {
    const link = this.link(key);
    if (!link) throw new Error(`${key} was not started here.`);
    link.sessionId = sessionId;
    this.store.save();
    this.emit({ type: 'links' });
    return { linked: true };
  }

  /** Forget a started task: the worktree and the branch stay where they are. */
  forget({ key }) {
    const data = this.store.get();
    delete data.links[String(key ?? '').toUpperCase()];
    this.store.save();
    this.emit({ type: 'links' });
    return { forgotten: true };
  }

  /** The task a session works on, if any. */
  taskOfSession(sessionId) {
    if (!sessionId) return null;
    return Object.values(this.store.get().links).find((link) => link.sessionId === sessionId)?.key ?? null;
  }

  // --- effective time -------------------------------------------------------------------------------------

  /** One minute of the clock, shared among the task sessions that were worked on in it. */
  measure() {
    const at = this.now();
    if (this.locked() || this.idleSeconds() > AWAY_AFTER_SECONDS) return {};
    const links = Object.values(this.store.get().links).filter((link) => link.sessionId && link.stage !== 'merged');
    if (!links.length) return {};
    const byId = new Map(this.sessions().map((s) => [s.id, s]));
    const active = [];
    for (const link of links) {
      const s = byId.get(link.sessionId);
      if (!s) continue;
      const working = s.lastOutputAt && at - s.lastOutputAt < WORKED_WITHIN_MS;
      const typed = s.lastTypedAt && at - s.lastTypedAt < TYPED_WITHIN_MS;
      if (working || typed) active.push(link.key);
    }
    const shares = shareMinute(active);
    if (!Object.keys(shares).length) return shares;
    const day = dayOf(at);
    const oldest = dayOf(at - KEEP_DAYS * 24 * 60 * MINUTE);
    for (const [key, share] of Object.entries(shares)) {
      const link = this.link(key);
      link.minutes ??= {};
      link.minutes[day] = Math.round(((link.minutes[day] ?? 0) + share) * 100) / 100;
      for (const d of Object.keys(link.minutes)) if (d < oldest) delete link.minutes[d];
    }
    this.store.save();
    return shares;
  }

  /** The week's effective minutes, by day and task, and what is already in the draft. */
  week({ date = dayOf(this.now()) } = {}) {
    const days = weekOf(date);
    const rows = [];
    for (const link of Object.values(this.store.get().links)) {
      for (const day of days) {
        const minutes = Math.round(link.minutes?.[day] ?? 0);
        if (minutes) rows.push({ day, task: link.key, title: link.title, human: minutes, loaded: Math.round(link.loaded?.[day] ?? 0) });
      }
    }
    return { days, rows };
  }

  /**
   * The week's effective minutes, loaded into Timelogbook's hours draft — the
   * person's own, which nobody else sees and which they send from Timelogbook.
   * What cannot be placed on a timesheet comes back as a question.
   */
  async loadWeek({ date = dayOf(this.now()), picked = {} } = {}) {
    const { days, rows } = this.week({ date });
    const { byDay } = weekMinutes(rows.map((row) => ({ day: row.day, task: row.task, human: row.human })));
    const mcp = async (_app, tool, args) => {
      const result = await this.tl.run(tool, args, WHO, { unasked: true });
      return { isError: Boolean(result?.isError), content: [{ text: result?.text ?? JSON.stringify(result?.data ?? {}) }] };
    };
    const tasks = [...new Set(rows.map((row) => row.task))];
    const data = this.store.get();
    const remembered = { ...(data.timesheets ?? {}), ...picked };
    const { targets, questions } = await resolveTargets(tasks, { mcp, date: days[0], remembered });
    const { loads, missing } = planLoads(byDay, targets);
    const results = await loadDrafts(loads, { mcp, date: days[0] });
    data.timesheets = { ...(data.timesheets ?? {}), ...picked };
    for (const result of results) {
      if (result.status === 'refused') continue;
      for (const [day, entry] of Object.entries(result.days)) {
        const split = entry.tasks ?? null;
        for (const row of rows.filter((r) => r.day === day && targets[r.task]?.timesheetId === result.timesheetId)) {
          if (split && !split.some((t) => t.key === row.task)) continue;
          const link = this.link(row.task);
          if (link) (link.loaded ??= {})[day] = row.human;
        }
      }
    }
    this.store.save();
    return { results, questions, missing };
  }

  // --- pull requests --------------------------------------------------------------------------------------

  /** What became of the pull request of every task started here, and the moves that follow from it. */
  async checkPulls() {
    if (this.checking || !this.connected()) return [];
    this.checking = true;
    const changed = [];
    try {
      const links = Object.values(this.store.get().links).filter((link) => link.branch && link.stage !== 'merged');
      for (const link of links) {
        let found;
        try {
          found = await this.pulls(link.worktree && fs.existsSync(link.worktree) ? link.worktree : link.repo, link.branch);
        } catch (error) {
          this.log(`[tasks] pull requests of ${link.branch}: ${error.message}`);
          continue;
        }
        const prs = found?.prs ?? [];
        if (!prs.length) continue;
        const merged = prs.find((pr) => pr.state === 'MERGED');
        const open = prs.find((pr) => pr.state === 'OPEN');
        const stage = merged ? 'merged' : open ? 'pr' : link.stage === 'pr' ? 'closed' : link.stage;
        const pr = merged ?? open ?? prs[0];
        link.pr = { number: pr.number ?? pr.id ?? null, url: pr.url ?? null, state: pr.state };
        if (stage === link.stage) continue;
        const comment =
          stage === 'pr' ? `Pull request opened: ${pr.url ?? `#${pr.number}`} (from ${link.branch}).`
          : stage === 'merged' ? `Pull request merged: ${pr.url ?? `#${pr.number}`}.`
          : `Pull request closed without merging: ${pr.url ?? `#${pr.number}`}.`;
        link.stage = stage === 'closed' ? 'started' : stage;
        let result = { moved: false };
        try {
          result = await this.follow(link.key, stage, { comment });
        } catch (error) {
          result = { moved: false, why: 'failed', error: error.message };
        }
        if (result.why === 'ask') link.suggest = { stage, comment, to: result.to, label: result.label };
        else delete link.suggest;
        changed.push({ key: link.key, stage, ...result });
        this.emit({ type: 'followed', key: link.key, stage, ...result });
      }
      this.store.save();
      if (changed.length) this.emit({ type: 'links' });
      return changed;
    } finally {
      this.checking = false;
    }
  }

  // --- the panel's door -----------------------------------------------------------------------------------

  async call(name, args = {}) {
    const verbs = {
      state: () => this.state(),
      spaces: () => this.spaces(),
      board: () => this.board(args),
      personal: () => this.personal(args),
      task: () => this.task(args),
      configure: () => this.configure(args),
      pickRepo: () => this.pickRepo(args),
      move: () => this.move(args),
      setDone: () => this.setDone(args),
      begin: () => this.begin(args),
      link: () => this.linkSession(args),
      forget: () => this.forget(args),
      accept: () => this.acceptSuggest(args),
      dismiss: () => (this.clearSuggest(args.key), { dismissed: true }),
      week: () => this.week(args),
      loadWeek: () => this.loadWeek(args),
      checkNow: () => this.checkPulls().then((changed) => ({ changed })),
    };
    const verb = verbs[name];
    if (!verb) return { ok: false, error: `Tasks has no ${String(name)}.` };
    try {
      return { ok: true, ...(await verb()) };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), code: error?.code ?? null };
    }
  }
}

module.exports = { TasksService, fileStore, branchFor, targetFor, shareMinute, STAGES, isPersonal, AWAY_AFTER_SECONDS };
