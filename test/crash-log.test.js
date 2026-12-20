'use strict';

/** An error nobody caught in the main process is written down, and the log cannot grow without end. */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { installCrashLog, MAX_BYTES } = require('../electron/crash-log');
const { Writable } = require('node:stream');

const quiet = new Writable({ write: (_c, _e, done) => done() });

test('an error is written with its stack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-crash-'));
  const log = installCrashLog(dir, { stderr: quiet });
  try {
    log.write('uncaught exception', new Error('the pipe broke'));
    const text = fs.readFileSync(log.file, 'utf8');
    assert.match(text, /uncaught exception: Error: the pipe broke/);
    assert.match(text, /crash-log\.test\.js/);
  } finally {
    log.uninstall();
  }
});

test('the log is cut back to its newer half', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-crash-'));
  const log = installCrashLog(dir, { stderr: quiet });
  try {
    fs.mkdirSync(path.dirname(log.file), { recursive: true });
    fs.writeFileSync(log.file, 'old line\n'.repeat(MAX_BYTES / 8));
    log.write('unhandled rejection', 'the newest one');
    const text = fs.readFileSync(log.file, 'utf8');
    assert.ok(text.length < MAX_BYTES * 0.6);
    assert.match(text, /^old line\n/);
    assert.match(text, /unhandled rejection: the newest one\n$/);
  } finally {
    log.uninstall();
  }
});


test('a database closed by the quit drops a late write instead of throwing', () => {
  const { Database } = require('../electron/database');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-closed-'));
  const db = new Database(path.join(dir, 'st.db'));
  db.close();
  // A window's last word, after the quit closed the file.
  assert.doesNotThrow(() => db.saveWorkspace('w1', { layout: null, settings: {}, groups: [], minimized: [] }));
  assert.doesNotThrow(() => db.endSession('s1', null));
  assert.strictEqual(db.loadWorkspace('w1') ?? null, null);
  assert.doesNotThrow(() => db.close());
});
