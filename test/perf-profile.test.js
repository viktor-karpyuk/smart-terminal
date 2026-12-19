'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { summarizeProfile, formatSummary } = require('../electron/perf-profile');

test('a profile summarised: busy time, idle left out, functions by self time', () => {
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 } },
      { id: 2, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
      { id: 3, callFrame: { functionName: 'render', url: 'file:///x/app.asar/dist/assets/index.js', lineNumber: 41 } },
      { id: 4, callFrame: { functionName: 'parse', url: 'file:///x/app.asar/electron/main.js', lineNumber: 9 } },
    ],
    samples: [2, 2, 3, 3, 3, 4],
    timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000],
  };
  const summary = summarizeProfile(profile);
  assert.equal(summary.totalMs, 6);
  assert.equal(summary.busyMs, 4);
  assert.equal(summary.rows[0].key, 'render  assets/index.js:42');
  assert.equal(summary.rows[0].ms, 3);
  assert.match(formatSummary('Main', summary), /Main: busy 4 ms of 6 ms \(66\.7% of one core\)/);
});
