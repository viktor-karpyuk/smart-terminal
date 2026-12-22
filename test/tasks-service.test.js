'use strict';

/**
 * Tasks: a task begun from the board, followed through its pull request, and its
 * effective time counted — against a fake Timelogbook and a real git repository.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { TasksService, fileStore, branchFor, targetFor, shareMinute } = require('../electron/tasks-service');

const COLUMNS = [
  { id: 'c1', name: 'To do', statuses: [{ id: 'todo', label: 'To do' }] },
  { id: 'c2', name: 'In progress', statuses: [{ id: 'doing', label: 'In progress' }] },
  { id: 'c3', name: 'In review', statuses: [{ id: 'review', label: 'In review' }] },
  { id: 'c4', name: 'Done', statuses: [{ id: 'done', label: 'Done' }] },
];

/** Timelogbook as the tools answer it, with every call written down. */
function fakeTimelogbook() {
  const tasks = {
    'KBK-12': { key: 'KBK-12', title: 'Fix the login page', projectId: 'p1', version: 1, status: { id: 'todo', category: 'OPEN' }, assignee: null },
  };
  const calls = [];
  const answer = (data) => ({ isError: false, data, text: JSON.stringify(data) });
  return {
    tasks,
    calls,
    connection: () => ({ base: 'https://dev.example', keyError: null }),
    tools: () => [{ name: 'tasks_get_task' }, { name: 'me_search_my_tasks' }],
    brief: async ({ key }) => ({ text: `Brief of ${key}` }),
    async run(name, args, who, options) {
      calls.push({ name, args, unasked: Boolean(options?.unasked) });
      const task = tasks[args.key];
      switch (name) {
        case 'tasks_get_task':
          return answer({ ...task });
        case 'tasks_get_board':
          return answer({ columns: COLUMNS });
        case 'tasks_search_tasks':
          if (args.mine) return answer({ items: [{ key: 'KBK-1', assignee: { id: 'person-me', name: 'Me' } }] });
          return answer({ items: Object.values(tasks).filter((t) => args.statusId.includes(t.status.id)) });
        case 'tasks_assign_task':
          task.assignee = { id: args.assigneeId };
          task.version += 1;
          return answer({ key: args.key, version: task.version });
        case 'tasks_change_status':
          if (args.version !== task.version) return { isError: true, data: { code: 'CONFLICT', message: 'stale version' } };
          task.status = { id: args.statusId, category: args.statusId === 'done' ? 'DONE' : 'IN_PROGRESS' };
          task.version += 1;
          return answer({ key: args.key, version: task.version });
        case 'tasks_add_comment':
          return answer({ ok: true });
        default:
          return { isError: true, data: { message: `no ${name}` } };
      }
    },
  };
}

function repository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tasks-'));
  const repo = path.join(dir, 'shop');
  fs.mkdirSync(repo);
  const run = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  run('init', '-q', '-b', 'develop');
  run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first');
  return { dir, repo: fs.realpathSync(repo) };
}

function service({ prs = () => [], sessions = () => [], idle = 0, timelogbook = fakeTimelogbook(), now = () => Date.now() } = {}) {
  const { dir, repo } = repository();
  const events = [];
  const tasks = new TasksService({
    timelogbook,
    store: fileStore(path.join(dir, 'tasks.json')),
    pulls: async (_root, branch) => ({ prs: prs(branch) }),
    sessions,
    idleSeconds: () => idle,
    emit: (event) => events.push(event),
    now,
  });
  return { tasks, timelogbook, repo, dir, events };
}

test('a branch is the key and a few words of the title', () => {
  assert.strictEqual(branchFor('kbk-12', 'Fix the login page — ñandú & co.'), 'KBK-12-fix-the-login-page-nandu-co');
  assert.strictEqual(branchFor('T-7', ''), 'T-7');
  assert.ok(branchFor('KBK-1', 'a very long title that goes on and on and on for many words indeed').length <= 47);
});

test('each event moves a task one column on, unless the project says where', () => {
  assert.strictEqual(targetFor(COLUMNS, 'todo', 'start'), 'doing');
  assert.strictEqual(targetFor(COLUMNS, 'doing', 'pr'), 'review');
  assert.strictEqual(targetFor(COLUMNS, 'review', 'merged'), 'done');
  assert.strictEqual(targetFor(COLUMNS, 'done', 'merged'), null);
  // Closed without merging: back to where a start puts it.
  assert.strictEqual(targetFor(COLUMNS, 'review', 'closed'), 'doing');
  // Configured: a QA column after the merge, or no move at all.
  assert.strictEqual(targetFor(COLUMNS, 'review', 'merged', { merged: 'qa' }), 'qa');
  assert.strictEqual(targetFor(COLUMNS, 'doing', 'pr', { pr: 'none' }), null);
  assert.strictEqual(targetFor(COLUMNS, 'nowhere', 'pr'), null);
});

test('by default a task follows the workflow it is in, as Timelogbook allows it', () => {
  // The Kubrik OS board, as it is: a BLOCKED beside To Do, a QA_BLOCKED after review.
  const board = ['To Do', 'BLOCKED', 'In Progress', 'IN_REVIEW', 'Ready To Deploy', 'QA_BLOCKED', 'QA/Testing', 'Done'].map((name, i) => ({ id: `c${i}`, name, statuses: [{ id: `s${i}`, label: name }] }));
  const category = { s0: 'OPEN', s1: 'OPEN', s7: 'DONE' };
  const allowedFrom = (from) => board.map((c) => c.statuses[0]).filter((st) => st.id !== from).map((st) => ({ ...st, category: category[st.id] ?? 'IN_PROGRESS' }));
  assert.strictEqual(targetFor(board, 's0', 'start', {}, allowedFrom('s0')), 's2');
  assert.strictEqual(targetFor(board, 's2', 'pr', {}, allowedFrom('s2')), 's3');
  assert.strictEqual(targetFor(board, 's3', 'merged', {}, allowedFrom('s3')), 's4');
  assert.strictEqual(targetFor(board, 's3', 'closed', {}, allowedFrom('s3')), 's2');
  // A move the workflow does not allow from here is not proposed.
  assert.strictEqual(targetFor(board, 's2', 'pr', {}, allowedFrom('s2').filter((a) => a.id !== 's3')), 's4');
});

test('a minute is shared among the task sessions worked on in it', () => {
  assert.deepStrictEqual(shareMinute(['A', 'B']), { A: 0.5, B: 0.5 });
  assert.deepStrictEqual(shareMinute(['A', 'A']), { A: 1 });
  assert.deepStrictEqual(shareMinute([]), {});
});

test('a project with no repository is asked for one first', async () => {
  const { tasks } = service();
  const r = await tasks.call('begin', { key: 'KBK-12' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.needsRepo, true);
  assert.strictEqual(r.projectId, 'p1');
});

test('Start puts the task on the person, in progress, on a worktree of its own', async () => {
  const { tasks, timelogbook, repo } = service();
  await tasks.board({ projectId: 'p1' });
  await tasks.configure({ projectId: 'p1', repo });
  const r = await tasks.call('begin', { key: 'KBK-12' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.branch, 'KBK-12-fix-the-login-page');
  assert.ok(fs.existsSync(r.cwd));
  assert.strictEqual(execFileSync('git', ['branch', '--show-current'], { cwd: r.cwd }).toString().trim(), r.branch);
  assert.match(r.brief, /task KBK-12 — Fix the login page/);
  assert.doesNotMatch(r.brief, /"version"|allowedStatuses/);
  assert.match(r.brief, /KBK-12-fix-the-login-page/);
  assert.deepStrictEqual(timelogbook.tasks['KBK-12'].assignee, { id: 'person-me' });
  assert.strictEqual(timelogbook.tasks['KBK-12'].status.id, 'doing');
  // The person's click: no dialog for these.
  assert.ok(timelogbook.calls.filter((c) => c.name !== 'tasks_get_task' && c.name.includes('_change_') ).every((c) => c.unasked));

  // Started again with its session open: that session, not a second worktree.
  tasks.linkSession({ key: 'KBK-12', sessionId: 's1' });
  tasks.sessions = () => [{ id: 's1' }];
  const again = await tasks.call('begin', { key: 'KBK-12' });
  assert.strictEqual(again.already, true);
  assert.strictEqual(again.sessionId, 's1');
  // Its session closed: the same worktree, opened again.
  tasks.sessions = () => [];
  const reopened = await tasks.call('begin', { key: 'KBK-12' });
  assert.strictEqual(reopened.cwd, r.cwd);
});

test('a pull request opened moves the task by itself only where the project said so', async () => {
  let state = null;
  const { tasks, timelogbook, repo, events } = service({ prs: () => (state ? [{ number: 7, url: 'https://forge/pr/7', state }] : []) });
  await tasks.board({ projectId: 'p1' });
  await tasks.configure({ projectId: 'p1', repo });
  await tasks.call('begin', { key: 'KBK-12' });

  // Not switched on: the board offers the move.
  state = 'OPEN';
  await tasks.checkPulls();
  assert.strictEqual(timelogbook.tasks['KBK-12'].status.id, 'doing');
  assert.deepStrictEqual(tasks.link('KBK-12').suggest.to, 'review');
  assert.ok(events.some((e) => e.type === 'followed' && e.why === 'ask'));
  const accepted = await tasks.call('accept', { key: 'KBK-12' });
  assert.strictEqual(accepted.moved, true);
  assert.strictEqual(timelogbook.tasks['KBK-12'].status.id, 'review');
  assert.ok(timelogbook.calls.some((c) => c.name === 'tasks_add_comment' && /https:\/\/forge\/pr\/7/.test(c.args.text)));

  // Switched on: the merge moves it, with a comment, and nobody is asked.
  await tasks.configure({ projectId: 'p1', autoMove: true });
  state = 'MERGED';
  const changed = await tasks.checkPulls();
  assert.strictEqual(changed[0].moved, true);
  assert.strictEqual(timelogbook.tasks['KBK-12'].status.id, 'done');
  assert.strictEqual(tasks.link('KBK-12').stage, 'merged');
  // Nothing happens twice.
  assert.deepStrictEqual(await tasks.checkPulls(), []);
});

test('a pull request closed without merging takes the task back', async () => {
  let state = 'OPEN';
  const { tasks, timelogbook, repo } = service({ prs: () => [{ number: 3, url: 'u', state }] });
  await tasks.board({ projectId: 'p1' });
  await tasks.configure({ projectId: 'p1', repo, autoMove: true });
  await tasks.call('begin', { key: 'KBK-12' });
  await tasks.checkPulls();
  assert.strictEqual(timelogbook.tasks['KBK-12'].status.id, 'review');
  state = 'CLOSED';
  await tasks.checkPulls();
  assert.strictEqual(timelogbook.tasks['KBK-12'].status.id, 'doing');
  assert.strictEqual(tasks.link('KBK-12').stage, 'started');
});

test('effective minutes: at the computer, with the task session working or typed into', async () => {
  let at = new Date('2026-12-21T10:00:00').getTime();
  const live = { s1: {}, s2: {} };
  const { tasks, repo, timelogbook } = service({ now: () => at, sessions: () => Object.entries(live).map(([id, s]) => ({ id, ...s })) });
  timelogbook.tasks['KBK-13'] = { key: 'KBK-13', title: 'Second', projectId: 'p1', version: 1, status: { id: 'doing', category: 'IN_PROGRESS' }, assignee: { id: 'x' } };
  await tasks.board({ projectId: 'p1' });
  await tasks.configure({ projectId: 'p1', repo });
  await tasks.begin({ key: 'KBK-12' });
  await tasks.begin({ key: 'KBK-13' });
  tasks.linkSession({ key: 'KBK-12', sessionId: 's1' });
  tasks.linkSession({ key: 'KBK-13', sessionId: 's2' });

  // Neither working: nothing counts.
  assert.deepStrictEqual(tasks.measure(), {});
  // One printing, one typed into a while ago: half a minute each.
  live.s1.lastOutputAt = at - 10_000;
  live.s2.lastTypedAt = at - 60_000;
  assert.deepStrictEqual(tasks.measure(), { 'KBK-12': 0.5, 'KBK-13': 0.5 });
  // Away from the computer: nothing, whatever the sessions do.
  tasks.idleSeconds = () => 600;
  assert.deepStrictEqual(tasks.measure(), {});
  tasks.idleSeconds = () => 0;
  live.s2.lastTypedAt = null;
  at += 60_000;
  live.s1.lastOutputAt = at - 1000;
  tasks.measure();
  const week = tasks.week({ date: '2026-12-21' });
  const row = week.rows.find((r) => r.task === 'KBK-12');
  assert.strictEqual(row.day, '2026-12-21');
  assert.strictEqual(row.human, 2);
});

test('the board asks for pages Timelogbook accepts, and still shows more than one page of tasks', async () => {
  const timelogbook = fakeTimelogbook();
  for (let n = 100; n < 220; n += 1) {
    timelogbook.tasks[`KBK-${n}`] = { key: `KBK-${n}`, title: `Task ${n}`, projectId: 'p1', version: 1, status: { id: 'todo', category: 'OPEN' }, assignee: null };
  }
  const run = timelogbook.run.bind(timelogbook);
  timelogbook.run = async (name, args, who, options) => {
    if (name !== 'tasks_search_tasks' || args.mine) return run(name, args, who, options);
    timelogbook.calls.push({ name, args });
    if (!Number.isInteger(args.size) || args.size < 1 || args.size > 50) {
      return { isError: true, data: { code: 'INVALID_ARGUMENT', message: 'Invalid argument «size»: expected an integer from 1 to 50' } };
    }
    const all = Object.values(timelogbook.tasks).filter((t) => args.statusId.includes(t.status.id));
    const items = all.slice(args.page * args.size, (args.page + 1) * args.size);
    const data = { items, page: { hasMore: (args.page + 1) * args.size < all.length } };
    return { isError: false, data, text: JSON.stringify(data) };
  };
  const { tasks } = service({ timelogbook });
  const board = await tasks.board({ projectId: 'p1' });
  const todo = board.columns.find((column) => column.id === 'c1');
  assert.equal(todo.tasks.length, 121);
  const searches = timelogbook.calls.filter((call) => call.name === 'tasks_search_tasks');
  assert.ok(searches.every((call) => call.args.size <= 50));
  assert.equal(searches.length, 3);
});
