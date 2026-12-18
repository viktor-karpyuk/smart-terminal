'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('the process table is parsed whole, arguments with spaces included', () => {
  const { parse } = require('../electron/process-table');
  const rows = parse('  12     1  2048  3,5 /bin/zsh -i -l\n  40    12   100  0.0 claude --resume abc\nbad line\n');
  assert.deepEqual(rows, [
    { pid: 12, ppid: 1, rss: 2048 * 1024, cpu: 3.5, args: '/bin/zsh -i -l' },
    { pid: 40, ppid: 12, rss: 100 * 1024, cpu: 0, args: 'claude --resume abc' },
  ]);
});

test('a hidden terminal is sent in longer frames, and catches up when shown', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { PtyManager } = require('../electron/pty-manager.js');
  const sent = [];
  const ptys = new PtyManager((channel, payload) => channel === 'pty:data' && sent.push(payload.data));
  let feed = null;
  ptys.sessions.set('p1', { id: 'p1', pending: '', flushTimer: null, proc: {} });
  // The private queue is reached the way output reaches it: through the session's data handler.
  feed = (chunk) => ptys._queueForTest(ptys.sessions.get('p1'), chunk);
  feed('a');
  t.mock.timers.tick(16);
  assert.deepEqual(sent, ['a'], 'shown: one frame');

  ptys.shown('p1', false);
  feed('b');
  t.mock.timers.tick(16);
  assert.deepEqual(sent, ['a'], 'hidden: still waiting after one frame');
  feed('c');
  ptys.shown('p1', true);
  assert.deepEqual(sent, ['a', 'bc'], 'shown again: sent at once');
});

test('the after-list round is skipped when no open pull request moved', () => {
  const { ReviewEngine } = require('../electron/review-engine');
  let prs = [{ id: 1, headSha: 'a', targetBranch: 'main', sourceBranch: 'f', conflictsShas: { target: 't1' }, conflicts: [] }];
  const engine = Object.create(ReviewEngine.prototype);
  engine.store = { prs: () => prs };
  assert.equal(engine.branchesMoved('r'), true, 'the first time');
  assert.equal(engine.branchesMoved('r'), false, 'nothing moved');
  prs = [{ ...prs[0], conflictsShas: { target: 't2' } }];
  assert.equal(engine.branchesMoved('r'), true, 'the target moved under it');
  prs = [{ ...prs[0], headSha: 'b' }];
  assert.equal(engine.branchesMoved('r'), true, 'a new head');
});

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }

test('a workspace save of the same look writes nothing, and nests in one transaction', { skip: !sqlite }, () => {
  const { Database } = require('../electron/database');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-db-'));
  const db = new Database(path.join(dir, 'st.db'));
  db.openSession({ id: 's1', profileId: 'p', kind: 'shell', startCwd: dir });
  const before = db.getSession('s1').lastActiveAt;
  db.transaction(() => {
    db.transaction(() => db.updateSession('s1', { color: 'red' }, { touch: false }));
  });
  const row = db.getSession('s1');
  assert.equal(row.color, 'red');
  assert.equal(row.lastActiveAt, before, 'a look-only write is not use');
  assert.throws(() => db.transaction(() => { db.updateSession('s1', { color: 'blue' }, { touch: false }); throw new Error('x'); }));
  assert.equal(db.getSession('s1').color, 'red', 'rolled back');
  assert.equal(db.freeSomePages(), 0, 'not in incremental mode until compacted');
  db.reclaim();
  assert.equal(db.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
