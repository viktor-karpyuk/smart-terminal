'use strict';

/** A project in an IDE window of its own: the window says what it is, comes back as one, and can be forgotten. */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {
  sqlite = null;
}
const skip = sqlite ? false : 'node:sqlite needs Node 22 or newer';
const { Database } = sqlite ? require('../electron/database') : {};

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ide-'));
  return new Database(path.join(dir, 't.db'));
}

const leaf = { type: 'leaf', id: 'l1', tabs: ['p1'], active: 'p1' };
const panel = { id: 'p1', kind: 'files', root: '/work/agent-ms', open: [] };

test('a window is the workbench unless it was made an IDE window', { skip }, () => {
  const db = fresh();
  db.saveWorkspace('main-1', { layout: leaf, settings: {}, panels: [] });
  db.saveWorkspace('ide-1', { layout: leaf, settings: {}, panels: [panel] });
  db.setWindowKind('ide-1', 'ide');
  const kinds = Object.fromEntries(db.openWindows().map((one) => [one.id, one.kind]));
  assert.deepStrictEqual(kinds, { 'main-1': 'main', 'ide-1': 'ide' });
  assert.strictEqual(db.loadWorkspace('ide-1').kind, 'ide');
  assert.deepStrictEqual(db.loadWorkspace('ide-1').panels, [panel]);
  db.close();
});

test('saving an IDE window again keeps it one', { skip }, () => {
  const db = fresh();
  db.saveWorkspace('ide-1', { layout: leaf, settings: {}, panels: [panel] });
  db.setWindowKind('ide-1', 'ide');
  db.saveWorkspace('ide-1', { layout: leaf, settings: { theme: 'dark' }, panels: [panel] });
  assert.strictEqual(db.loadWorkspace('ide-1').kind, 'ide');
  db.close();
});

test('a closed IDE window reopens as an IDE window', { skip }, () => {
  const db = fresh();
  db.saveWorkspace('ide-1', { layout: leaf, settings: {}, panels: [panel] });
  db.setWindowKind('ide-1', 'ide');
  db.closeWindow('ide-1');
  assert.strictEqual(db.lastClosedWindow([]).kind, 'ide');
  db.close();
});

test('a project moved back leaves no window behind to reopen', { skip }, () => {
  const db = fresh();
  db.saveWorkspace('ide-1', { layout: leaf, settings: {}, panels: [panel] });
  db.setWindowKind('ide-1', 'ide');
  db.forgetWindow('ide-1');
  assert.strictEqual(db.loadWorkspace('ide-1'), null);
  assert.strictEqual(db.lastClosedWindow([]), null);
  assert.deepStrictEqual(db.openWindows(), []);
  db.close();
});
