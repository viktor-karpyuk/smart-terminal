'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ResourceGovernor, parseTable, measure, cleanLimits } = require('../electron/resource-governor');
const { governResources } = require('../.test-build/lib/housekeeping.js');

const GB = 1024 ** 3;
const MB_KB = 1024; // ps says kilobytes

test('the process table is read, and a tree is weighed once from its shell down', () => {
  const table = parseTable(`  10  1  ${100 * MB_KB}  5.0\n  11 10 ${900 * MB_KB} 150,5\n  12 11 ${24 * MB_KB} 0.0\n  20  1 ${50 * MB_KB} 1.0\n garbage\n`);
  assert.equal(table.length, 4);
  const [a, b, gone] = measure(table, [10, 20, 99]);
  assert.equal(a.rss, 1024 * 1024 * 1024);
  assert.equal(a.cpu, 155.5, 'a comma for the decimal is a decimal');
  assert.deepEqual(a.pids.sort(), [10, 11, 12]);
  assert.equal(b.rss, 50 * 1024 * 1024);
  assert.deepEqual(gone, { pid: 99, rss: 0, cpu: 0, pids: [] });
});

test('limits are kept inside what the machine has, and nothing is no limit', () => {
  const machine = { cores: 8, memoryBytes: 16 * GB };
  assert.deepEqual(cleanLimits({}, machine), { cores: 0, memoryBytes: 0 });
  assert.deepEqual(cleanLimits({ cores: 64, memoryGb: 999 }, machine), { cores: 8, memoryBytes: 16 * GB });
  assert.deepEqual(cleanLimits({ cores: 2, memoryGb: 4 }, machine), { cores: 2, memoryBytes: 4 * GB });
  assert.deepEqual(cleanLimits({ cores: -1, memoryGb: 'x' }, machine), { cores: 0, memoryBytes: 0 });
});

function world(table) {
  const said = [];
  const moves = [];
  const governor = new ResourceGovernor({
    ptys: () => [{ id: 'a', pid: 10 }, { id: 'b', pid: 20 }],
    emit: (payload) => said.push(payload),
    sys: { cores: 8, memoryBytes: 16 * GB, table: async () => table.rows, demote: async (pids) => moves.push(['in', [...pids].sort()]), promote: async (pids) => moves.push(['out', [...pids].sort()]) },
  });
  governor.limits = cleanLimits({ cores: 2, memoryGb: 1 }, governor.machine);
  return { governor, said, moves };
}

test('what is measured is said against the limits, and only what a window asked for is held', async () => {
  const table = { rows: parseTable(`10 1 ${600 * MB_KB} 180\n11 10 ${600 * MB_KB} 90\n20 1 ${100 * MB_KB} 10\n`) };
  const { governor, said, moves } = world(table);
  let usage = await governor.tick();
  assert.equal(usage.used.cores, 2.8);
  assert.deepEqual(usage.over, { cores: true, memory: true });
  assert.deepEqual(moves, [], 'measuring is not acting');

  governor.hold('w1', ['a', 'nobody']);
  usage = await governor.tick();
  assert.deepEqual(moves, [['in', [10, 11]]]);
  assert.equal(usage.sessions.find((one) => one.ptyId === 'a').held, true);
  await governor.tick();
  assert.equal(moves.length, 1, 'not done again to what is already there');

  // A child born under a held session joins it; letting go takes all of them out.
  table.rows = parseTable(`10 1 ${100 * MB_KB} 10\n11 10 ${100 * MB_KB} 10\n13 11 ${10 * MB_KB} 5\n20 1 ${100 * MB_KB} 10\n`);
  await governor.tick();
  assert.deepEqual(moves[1], ['in', [13]]);
  governor.hold('w1', []);
  usage = await governor.tick();
  assert.deepEqual(moves[2], ['out', [10, 11, 13]]);
  assert.deepEqual(usage.over, { cores: false, memory: false });
  assert.equal(said.length, 5);
});

test('taking the limits off, or quitting, leaves nothing in the background', async () => {
  const table = { rows: parseTable(`10 1 ${100 * MB_KB} 300\n20 1 ${100 * MB_KB} 10\n`) };
  const { governor, moves } = world(table);
  governor.hold('w1', ['a']);
  await governor.tick();
  governor.setLimits({ cores: 0, memoryGb: 0 });
  assert.deepEqual(moves, [['in', [10]], ['out', [10]]]);
  assert.equal(governor.timer, null);
});

const usage = (over) => ({
  machine: { cores: 8, memoryBytes: 16 * GB },
  limits: { cores: 2, memoryBytes: 2 * GB },
  used: { cores: 1, memoryBytes: 1 * GB },
  over: { cores: false, memory: false },
  sessions: [
    { ptyId: 'p1', rss: 1.5 * GB, cpu: 10, held: false },
    { ptyId: 'p2', rss: 0.9 * GB, cpu: 10, held: false },
    { ptyId: 'p3', rss: 0.8 * GB, cpu: 10, held: false },
    { ptyId: 'p4', rss: 0.2 * GB, cpu: 10, held: false },
  ],
  ...over,
});
const sessions = [
  { id: 's1', ptyId: 'p1', kind: 'claude', running: true, visible: true, busy: false },
  { id: 's2', ptyId: 'p2', kind: 'claude', running: true, visible: false, busy: false },
  { id: 's3', ptyId: 'p3', kind: 'claude', running: true, visible: false, busy: true },
  { id: 's4', ptyId: 'p4', kind: 'shell', running: true, visible: false, busy: false },
];

test('over the memory line, Claude sessions nobody is looking at are paused, the heaviest first, and no more than it takes', () => {
  const calm = governResources(usage(), sessions, false);
  assert.deepEqual(calm, { pause: [], hold: [], holding: false, stuck: false });

  const tight = governResources(usage({ used: { cores: 1, memoryBytes: 2.5 * GB }, over: { cores: false, memory: true } }), sessions, false);
  assert.deepEqual(tight.pause, ['s2'], 'not the one on screen, not the one mid-turn, not a shell');
  assert.equal(tight.stuck, false);

  const stuck = governResources(usage({ used: { cores: 1, memoryBytes: 3.4 * GB }, over: { cores: false, memory: true } }), sessions, false);
  assert.deepEqual(stuck.pause, ['s2']);
  assert.equal(stuck.stuck, true, 'what is left is on screen or working: it is said, not forced');
});

test('over the CPU line, what is not on screen is held, and stays held until the load is well under', () => {
  const over = governResources(usage({ used: { cores: 3, memoryBytes: 1 * GB }, over: { cores: true, memory: false } }), sessions, false);
  assert.deepEqual(over.hold, ['p2', 'p3', 'p4']);
  assert.equal(over.holding, true);
  const justUnder = governResources(usage({ used: { cores: 1.8, memoryBytes: 1 * GB } }), sessions, true);
  assert.deepEqual(justUnder.hold, ['p2', 'p3', 'p4'], 'just under the line is not yet let go');
  const wellUnder = governResources(usage({ used: { cores: 1.2, memoryBytes: 1 * GB } }), sessions, true);
  assert.deepEqual(wellUnder.hold, []);
  assert.equal(wellUnder.holding, false);
  const never = governResources(usage({ used: { cores: 1.8, memoryBytes: 1 * GB } }), sessions, false);
  assert.deepEqual(never.hold, [], 'under the line and not holding: nothing is held');
});

test('the default is three tenths of the machine, in whole cores and GB, and never nothing', () => {
  const { defaultLimits } = require('../.test-build/lib/housekeeping.js');
  assert.deepEqual(defaultLimits({ cores: 16, memoryBytes: 64 * GB }), { limitCores: 5, limitMemoryGb: 19 });
  assert.deepEqual(defaultLimits({ cores: 8, memoryBytes: 16 * GB }), { limitCores: 2, limitMemoryGb: 5 });
  assert.deepEqual(defaultLimits({ cores: 2, memoryBytes: 2 * GB }), { limitCores: 1, limitMemoryGb: 1 });
});
