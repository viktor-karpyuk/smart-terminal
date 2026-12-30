'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const table = require('../electron/process-table');

function stat(pid, comm, ppid, utime, stime, start, rss) {
  // Fields 3… after the name: state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime prio nice threads itreal starttime vsize rss
  return `${pid} (${comm}) S ${ppid} 1 1 0 -1 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 1000 ${rss}\n`;
}

function proc(dir, entries) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'self'), '');
  for (const one of entries) {
    fs.mkdirSync(path.join(dir, String(one.pid)));
    fs.writeFileSync(path.join(dir, String(one.pid), 'stat'), stat(one.pid, one.comm, one.ppid, one.utime, one.stime, one.start, one.rss));
    fs.writeFileSync(path.join(dir, String(one.pid), 'cmdline'), one.cmdline ?? '');
  }
}

test('linux: a name with spaces and parentheses is read whole', () => {
  const one = table.parseStat(stat(7, 'Web Content (x)', 1, 30, 20, 500, 9));
  assert.deepEqual(one, { comm: 'Web Content (x)', ppid: 1, ticks: 50, start: 500, rssPages: 9 });
});

test('linux: %cpu is what the process uses now, not over its life', async () => {
  table.forget();
  const dir = path.join(os.tmpdir(), `proc-${process.pid}`);
  // A shell open for an hour (started at 100 s of uptime, now 3700 s) that used 36 s of CPU: 1 % over its life.
  proc(dir, [
    { pid: 10, comm: 'zsh', ppid: 1, utime: 3000, stime: 600, start: 10000, rss: 100, cmdline: 'zsh\0-l\0' },
    { pid: 11, comm: 'kworker/0:1', ppid: 2, utime: 0, stime: 0, start: 50, rss: 0 },
  ]);
  const first = await table.readProc(dir, { now: 0, uptime: 3700, page: 4096 });
  assert.equal(first[0].cpu, 1);
  assert.equal(first[0].args, 'zsh -l');
  assert.equal(first[0].rss, 100 * 4096);
  assert.equal(first[1].args, '[kworker/0:1]');
  // Five seconds later it has spent 4.5 s more: 90 % of a core.
  proc(dir, [{ pid: 10, comm: 'zsh', ppid: 1, utime: 3400, stime: 650, start: 10000, rss: 120, cmdline: 'zsh\0-l\0' }]);
  const second = await table.readProc(dir, { now: 5000, uptime: 3705, page: 4096 });
  assert.equal(second.length, 1);
  assert.equal(second[0].cpu, 90);
  // A new process under a reused pid is not measured against the old one.
  proc(dir, [{ pid: 10, comm: 'node', ppid: 1, utime: 10, stime: 0, start: 370400, rss: 1, cmdline: 'node\0' }]);
  const third = await table.readProc(dir, { now: 10000, uptime: 3710, page: 4096 });
  assert.equal(third[0].cpu, 1.7);
  fs.rmSync(dir, { recursive: true, force: true });
  table.forget();
});
