'use strict';
/**
 * The Code Reviewer's tables, opened by this build from a database a released
 * build left behind (every migration but the newest) and from nothing: both
 * must end with the same columns, keep the rows that were there, and read
 * every new field as "not known yet". Needs `node:sqlite` (Node 22).
 */
const test = require('node:test');
const assert = require('node:assert');

let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {
  sqlite = null;
}
const skip = sqlite ? false : 'node:sqlite is not available in this Node';

/** Every table's column names, sorted: what the two paths must agree on. */
function shape(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  return Object.fromEntries(tables.map((name) => [name, db.prepare(`PRAGMA table_info(${name})`).all().map((col) => col.name).sort()]));
}

/** A row with every NOT NULL column filled, the rest as given: an old row as a released build wrote it. */
function insert(db, table, values) {
  const row = { ...values };
  for (const col of db.prepare(`PRAGMA table_info(${table})`).all()) {
    if (col.name in row || !col.notnull || col.dflt_value != null) continue;
    row[col.name] = /INT|REAL/i.test(col.type) ? 0 : 'x';
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((name) => row[name]));
}

test('a database from the released build migrates to the same tables as a new one, and keeps its rows', { skip }, () => {
  const { ReviewStore, MIGRATIONS } = require('../electron/review-store');
  const old = new sqlite.DatabaseSync(':memory:');
  old.exec('CREATE TABLE cr_schema (version INTEGER NOT NULL)');
  // The schema the released build left: the steps after it are what this run adds.
  const RELEASED = 10;
  for (const step of MIGRATIONS.slice(0, RELEASED)) old.exec(step);
  old.prepare('INSERT INTO cr_schema (version) VALUES (?)').run(RELEASED);
  insert(old, 'cr_repo', { id: 'r1', name: 'app' });
  insert(old, 'cr_pr', { repo_id: 'r1', pr_id: 7, state: 'OPEN' });
  insert(old, 'cr_finding_fix', { id: 'f1', finding_id: 'x1', repo_id: 'r1', pr_id: 7, branch: 'feature', state: 'DONE', created_at: '2026-01-01', returned_at: '2026-01-02' });
  insert(old, 'cr_finding_fix', { id: 'f2', finding_id: 'x2', repo_id: 'r1', pr_id: 7, branch: 'feature', state: 'DONE', created_at: '2026-01-01' });

  const store = new ReviewStore(old);
  const fresh = new sqlite.DatabaseSync(':memory:');
  new ReviewStore(fresh);
  assert.deepStrictEqual(shape(old), shape(fresh), 'the same columns either way');
  assert.strictEqual(old.prepare('SELECT version FROM cr_schema').get().version, MIGRATIONS.length);

  // The old rows are there, every new field "not known yet".
  const repo = store.repo('r1');
  assert.ok(repo);
  assert.strictEqual(repo.baseUrl, null);
  assert.strictEqual(repo.movedTo, null);
  const pr = store.pr('r1', 7);
  assert.strictEqual(pr.state, 'OPEN');
  for (const field of ['conflictsShas', 'mergeRefusal', 'checks', 'autoMerge', 'authorEmail', 'stancesSeenAt']) assert.strictEqual(pr[field] ?? null, null, field);
  // A fix handed back before "landed" existed is taken as told; one not handed back is not.
  assert.strictEqual(store.fix('f1').landedId, 'before');
  assert.strictEqual(store.fix('f2').landedId, null);

  // The new columns take writes after the migration.
  store.setConflicts('r1', 7, ['app.js'], { shas: { target: 'a', source: 'b' }, askedAt: Date.now() });
  store.setMergeRefusal('r1', 7, { reason: 'conflicts', message: 'm', headSha: 'b', at: '2026-01-03' });
  const after = store.pr('r1', 7);
  assert.deepStrictEqual(after.conflictsShas, { target: 'a', source: 'b' });
  assert.strictEqual(after.mergeRefusal.reason, 'conflicts');
  // Opening it again changes nothing.
  new ReviewStore(old);
  assert.deepStrictEqual(shape(old), shape(fresh));
});
