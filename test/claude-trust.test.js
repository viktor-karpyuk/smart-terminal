'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { trustFolder } = require('../electron/claude-trust');

test('a workshop is marked trusted in each account, keeping the rest of its config; nothing outside the workshops', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-'));
  const workshops = path.join(root, 'fixes');
  const account = path.join(root, 'account');
  fs.mkdirSync(account, { recursive: true });
  const file = path.join(account, '.claude.json');
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', projects: { '/elsewhere': { hasTrustDialogAccepted: false } } }));
  const dir = path.join(workshops, 'shop-pr32');
  assert.deepEqual(trustFolder(dir, { root: workshops, profiles: [{ configDir: account }] }), [file]);
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(config.theme, 'dark');
  assert.equal(config.projects[dir].hasTrustDialogAccepted, true);
  assert.equal(config.projects['/elsewhere'].hasTrustDialogAccepted, false, 'other folders are left as they were');
  assert.deepEqual(trustFolder(dir, { root: workshops, profiles: [{ configDir: account }] }), [], 'once is enough');
  assert.throws(() => trustFolder(path.join(root, 'clone'), { root: workshops, profiles: [{ configDir: account }] }), /Only the Code Reviewer's own workshops/);
  assert.throws(() => trustFolder(path.join(workshops, '..', 'x'), { root: workshops, profiles: [{ configDir: account }] }), /Only/);
  assert.throws(() => trustFolder(workshops, { root: workshops, profiles: [{ configDir: account }] }), /Only/, 'not the folder of all of them');
  assert.deepEqual(fs.readdirSync(account), ['.claude.json'], 'no temporary file left behind');
});
