'use strict';

/**
 * One reading of the process table, shared.
 *
 * Two clocks in the main process asked the system the same question: the
 * resource governor ran `ps` over every process each five seconds, and the
 * folder watcher ran `pgrep` and another `ps` for the shells' children each
 * two and a half. Three spawns where one does, so both now read this, and a
 * reading a moment old serves whichever asks next.
 */

const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PS = ['/bin/ps', '/usr/bin/ps'].find((place) => fs.existsSync(place)) ?? 'ps';

let last = null;
let pending = null;

/** `pid ppid rss(KB) %cpu args…`, one process a line. */
function parse(text) {
  const rows = [];
  for (const line of String(text ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.,]+)\s?(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!(pid > 0)) continue;
    rows.push({
      pid,
      ppid: Number(match[2]),
      rss: Number(match[3]) * 1024,
      cpu: Number(match[4].replace(',', '.')) || 0,
      args: match[5].trim(),
    });
  }
  return rows;
}

/*
 * On Linux `ps` gives the wrong %cpu for this: procps prints a process's CPU
 * time over its whole life, so a session that has been open an hour and is
 * busy now reads as nearly idle. /proc has the CPU time spent so far, and the
 * difference between two readings is what a process is using now. Reading
 * /proc also saves spawning `ps`.
 */
const HZ = 100; // /proc counts in USER_HZ, which Linux keeps at 100 everywhere.
let pageSize = null;
let ticksBefore = new Map(); // pid → { ticks, start, at }

function linuxPageSize() {
  if (pageSize) return pageSize;
  try {
    pageSize = Number(execFileSync('getconf', ['PAGESIZE'], { encoding: 'utf8', timeout: 2000 }).trim()) || 4096;
  } catch {
    pageSize = 4096;
  }
  return pageSize;
}

/** `/proc/<pid>/stat`: the command name is in parentheses and may hold spaces or parentheses itself. */
function parseStat(text) {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const rest = text.slice(close + 2).split(' ');
  return {
    comm: text.slice(open + 1, close),
    ppid: Number(rest[1]),
    ticks: Number(rest[11]) + Number(rest[12]),
    start: Number(rest[19]),
    rssPages: Number(rest[21]),
  };
}

/** Every process from `root` (/proc), with %cpu over the time since the reading before. */
async function readProc(root = '/proc', { now = Date.now(), uptime = null, page = null } = {}) {
  const names = await fs.promises.readdir(root);
  const pids = names.filter((name) => /^\d+$/.test(name));
  const bytes = page ?? linuxPageSize();
  let upSeconds = uptime;
  if (upSeconds === null) {
    try {
      upSeconds = Number((await fs.promises.readFile(path.join(root, 'uptime'), 'utf8')).split(' ')[0]);
    } catch {
      upSeconds = 0;
    }
  }
  const seen = new Map();
  const rows = await Promise.all(pids.map(async (name) => {
    try {
      const [stat, cmdline] = await Promise.all([
        fs.promises.readFile(path.join(root, name, 'stat'), 'utf8'),
        fs.promises.readFile(path.join(root, name, 'cmdline'), 'utf8').catch(() => ''),
      ]);
      const one = parseStat(stat);
      if (!one) return null;
      const pid = Number(name);
      seen.set(pid, { ticks: one.ticks, start: one.start, at: now });
      const before = ticksBefore.get(pid);
      let cpu = 0;
      if (before && before.start === one.start && now > before.at) {
        cpu = ((one.ticks - before.ticks) / HZ) / ((now - before.at) / 1000) * 100;
      } else if (upSeconds > 0) {
        // Not seen before: its average since it started, as `ps` would say.
        const alive = upSeconds - one.start / HZ;
        if (alive > 0) cpu = (one.ticks / HZ / alive) * 100;
      }
      const args = cmdline.split('\0').filter(Boolean).join(' ') || `[${one.comm}]`;
      return { pid, ppid: one.ppid, rss: one.rssPages * bytes, cpu: Math.max(0, Math.round(cpu * 10) / 10), args };
    } catch {
      return null; // It exited between the listing and the reading.
    }
  }));
  ticksBefore = seen;
  return rows.filter(Boolean).sort((a, b) => a.pid - b.pid);
}

/**
 * Every process, at most `maxAgeMs` old. Rejects when `ps` could not be read:
 * an empty table would look like every process had exited.
 */
function sample({ maxAgeMs = 2000 } = {}) {
  if (last && Date.now() - last.at <= maxAgeMs) return Promise.resolve(last.rows);
  if (pending) return pending;
  if (process.platform === 'linux') {
    pending = readProc().then((rows) => {
      pending = null;
      if (!rows.length) throw new Error('/proc listed nothing');
      last = { at: Date.now(), rows };
      return rows;
    }, (error) => {
      pending = null;
      throw error;
    });
    return pending;
  }
  pending = new Promise((resolve, reject) => {
    const child = execFile(PS, ['-axww', '-o', 'pid=,ppid=,rss=,%cpu=,args='], { encoding: 'utf8', timeout: 4000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      pending = null;
      if (error && !stdout) return reject(error);
      // Without the `ps` that printed it: it is a child of this process, and would read as one of ours running.
      const rows = parse(stdout).filter((row) => row.pid !== child.pid);
      if (!rows.length) return reject(new Error('ps printed nothing'));
      last = { at: Date.now(), rows };
      resolve(rows);
    });
  });
  return pending;
}

/** For tests: forget the last reading. */
function forget() {
  last = null;
  ticksBefore = new Map();
}

module.exports = { sample, parse, parseStat, readProc, forget };
