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

const { execFile } = require('node:child_process');
const fs = require('node:fs');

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

/**
 * Every process, at most `maxAgeMs` old. Rejects when `ps` could not be read:
 * an empty table would look like every process had exited.
 */
function sample({ maxAgeMs = 2000 } = {}) {
  if (last && Date.now() - last.at <= maxAgeMs) return Promise.resolve(last.rows);
  if (pending) return pending;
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
}

module.exports = { sample, parse, forget };
