'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { tableSizes, groupOf, sizeReader } = require('../electron/db-sizes');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-sizes-'));
  const file = path.join(dir, 'x.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session_messages (id INTEGER PRIMARY KEY, body TEXT);
           CREATE INDEX session_messages_body ON session_messages(body);
           CREATE TABLE cr_pr (k TEXT PRIMARY KEY, v TEXT);
           CREATE TABLE empty_one (a);
           CREATE VIRTUAL TABLE transcript_fts USING fts5(text);`);
  const put = db.prepare('INSERT INTO session_messages (body) VALUES (?)');
  for (let i = 0; i < 400; i++) put.run('x'.repeat(500) + i);
  db.prepare('INSERT INTO cr_pr VALUES (?, ?)').run('a', 'b');
  db.prepare('INSERT INTO transcript_fts (text) VALUES (?)').run('hello world');
  db.close();
  return file;
}

test('table sizes come from the pages each table and its indexes take, grouped by feature', () => {
  const tables = tableSizes(fixture());
  const messages = tables.find((t) => t.name === 'session_messages');
  assert.equal(messages.rows, 400);
  assert.ok(messages.bytes > 100000, `data bytes ${messages.bytes}`);
  assert.ok(messages.indexBytes > 100000, `index bytes ${messages.indexBytes}`);
  assert.equal(messages.group, 'sessions');
  // the primary-key autoindex of a TEXT key is the table's index, not a table
  assert.ok(tables.find((t) => t.name === 'cr_pr').indexBytes > 0);
  assert.ok(!tables.some((t) => t.name.startsWith('sqlite_')));
  // the virtual table is left out; its shadow tables carry the weight
  assert.ok(!tables.some((t) => t.name === 'transcript_fts'));
  assert.equal(tables.find((t) => t.name === 'transcript_fts_data').group, 'conversations');
  assert.equal(tables[0].name, 'session_messages');
  assert.deepEqual(tables.find((t) => t.name === 'empty_one').columns, ['a']);
});

test('the feature of a table is read from its name', () => {
  assert.equal(groupOf('cr_finding_fix').id, 'reviewer');
  assert.equal(groupOf('hk_reading').id, 'housekeeping');
  assert.equal(groupOf('sessions').id, 'sessions');
  assert.equal(groupOf('rdb_saved').id, 'databases');
  assert.equal(groupOf('whatever').id, 'other');
});

test('the worker answers, and a second reading inside the window is the kept one', async () => {
  const file = fixture();
  const reader = sizeReader(file);
  try {
    const first = await reader.read();
    assert.ok(first.find((t) => t.name === 'session_messages').bytes > 0);
    const second = await reader.read();
    assert.strictEqual(second, first);
    const fresh = await reader.read({ fresh: true });
    assert.notStrictEqual(fresh, first);
  } finally {
    reader.close();
  }
});

test('a clean-up by age says what it would take first, and only delivered messages go', () => {
  const { Database } = require('../electron/database');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-retention-'));
  const db = new Database(path.join(dir, 'st.db'));
  try {
    const day = 86400000;
    const put = db.db.prepare('INSERT INTO session_messages (from_session, to_session, body, at, delivered_at) VALUES (?, ?, ?, ?, ?)');
    put.run('a', 'b', 'old and delivered', Date.now() - 40 * day, Date.now() - 40 * day);
    put.run('a', 'b', 'old, never delivered', Date.now() - 40 * day, null);
    put.run('a', 'b', 'recent', Date.now() - day, Date.now() - day);
    const preview = db.retentionPreview(30);
    assert.equal(preview.messages.rows, 1);
    assert.equal(preview.messages.bytes, 'old and delivered'.length);
    const result = db.maintain({ messagesOlderThanDays: 30 });
    assert.equal(result.done.find((d) => d.op === 'messages').rows, 1);
    const left = db.db.prepare('SELECT body FROM session_messages ORDER BY id').all().map((r) => r.body);
    assert.deepEqual(left, ['old, never delivered', 'recent']);
    assert.ok([0, 1, 2].includes(db.health().autoVacuum));
  } finally {
    db.close?.();
  }
});
