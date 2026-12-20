'use strict';

/**
 * Where a session's transcript is.
 *
 * A conversation filed under another folder than the session's own came back as
 * the search's `{ file, cwd }` record instead of a path, so the session monitor
 * and the worktree cleanup were handed something they could not open, and that
 * session was never analysed. And a session with no transcript yet was searched
 * for across every project folder of the account, on every call.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ContextStore, transcriptPath } = require('../electron/context-store');

const CONV = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function account() {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-transcript-for-'));
  fs.mkdirSync(path.join(configDir, 'projects'));
  return configDir;
}

function fileUnder(configDir, folder) {
  const dir = path.join(configDir, 'projects', folder);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${CONV}.jsonl`);
  fs.writeFileSync(file, '{"type":"user","cwd":"/elsewhere"}\n');
  return file;
}

test('a transcript filed under another folder comes back as its path', () => {
  const configDir = account();
  const file = fileUnder(configDir, '-elsewhere');
  const store = new ContextStore();
  store.track('s1', { claudeSessionId: CONV, cwd: '/where/the/shell/is', configDir });
  assert.strictEqual(store.transcriptFor('s1'), file);
  // And again, from what the first search found.
  assert.strictEqual(store.transcriptFor('s1'), file);
});

test('a session with no transcript is not searched for on every call', () => {
  const configDir = account();
  const store = new ContextStore();
  store.track('s1', { claudeSessionId: CONV, cwd: '/project', configDir });
  assert.strictEqual(store.transcriptFor('s1'), null);
  fileUnder(configDir, '-elsewhere');
  const reads = fs.readdirSync;
  let searched = 0;
  fs.readdirSync = (...args) => ((searched += 1), reads(...args));
  try {
    assert.strictEqual(store.transcriptFor('s1'), null);
  } finally {
    fs.readdirSync = reads;
  }
  assert.strictEqual(searched, 0);
});

test('its own folder is looked at every time', () => {
  const configDir = account();
  const store = new ContextStore();
  const coords = { claudeSessionId: CONV, cwd: '/project', configDir };
  store.track('s1', coords);
  assert.strictEqual(store.transcriptFor('s1'), null);
  const own = transcriptPath(coords);
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, '{}\n');
  assert.strictEqual(store.transcriptFor('s1'), own);
});
