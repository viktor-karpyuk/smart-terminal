'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parentOf } = require('../electron/remote-window-ui');

test('the folder above, on a Mac or Linux path and on a Windows one', () => {
  assert.equal(parentOf('/Users/ana/dev/api'), '/Users/ana/dev');
  assert.equal(parentOf('/Users/ana/dev/api/'), '/Users/ana/dev');
  assert.equal(parentOf('/Users'), '/');
  assert.equal(parentOf('/'), '/');
  assert.equal(parentOf('C:\\Users\\ana\\dev'), 'C:\\Users\\ana');
  assert.equal(parentOf('C:\\Users'), 'C:\\');
});
