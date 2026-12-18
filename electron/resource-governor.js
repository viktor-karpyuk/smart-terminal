'use strict';
const os = require('node:os');
const { execFile } = require('node:child_process');
const processTable = require('./process-table');

/**
 * A ceiling on what the sessions take of the machine: so many cores, so much
 * memory, set the way a container runtime's resources are.
 *
 * A container runtime can hold that line because everything runs inside a VM
 * it owns. Sessions here are ordinary processes of the person's own, and
 * neither macOS nor an unprivileged Linux user has a hard cap to put on them.
 * So the line is held by what can actually be done to a process tree:
 *
 *  - measured, every few seconds: the resident memory and the CPU of every
 *    process under each session's shell;
 *  - over the memory line, the page is told, and pauses Claude sessions that
 *    nobody is looking at (a pause gives the process back and keeps the
 *    conversation);
 *  - over the CPU line, the sessions the page names — those not on screen —
 *    are put in the system's background class (`taskpolicy -b` on macOS,
 *    a lower priority elsewhere), which yields the cores to whatever is in
 *    front, and taken out of it when the load is back under.
 *
 * What is on screen is never touched: a limit that froze the thing being
 * typed into would be worse than the load it was set against.
 */

/** One row per process: pid, parent, resident bytes, and CPU as a percentage of one core. */
function parseTable(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 4)
    .map(([pid, ppid, rss, cpu]) => ({ pid: Number(pid), ppid: Number(ppid), rss: Number(rss) * 1024, cpu: Number(String(cpu).replace(',', '.')) || 0 }))
    .filter((row) => row.pid > 0);
}

/** What each root's tree holds: `{ pid, rss, cpu, pids }` per root, in the order given. */
function measure(table, roots) {
  const children = new Map();
  for (const row of table) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const seen = new Set();
  return roots.map((root) => {
    const out = { pid: root, rss: 0, cpu: 0, pids: [] };
    const stack = [root];
    while (stack.length) {
      const pid = stack.pop();
      // A process is counted once, under the first session that reaches it.
      if (seen.has(pid) || !byPid.has(pid)) continue;
      seen.add(pid);
      const row = byPid.get(pid);
      out.rss += row.rss;
      out.cpu += row.cpu;
      out.pids.push(pid);
      for (const child of children.get(pid) ?? []) stack.push(child.pid);
    }
    return out;
  });
}

/** Limits as given, kept inside what the machine has: 0 is "no limit". */
function cleanLimits(limits, machine) {
  const cores = Number(limits?.cores) || 0;
  const memoryGb = Number(limits?.memoryGb) || 0;
  return {
    cores: cores > 0 ? Math.min(machine.cores, Math.max(0.5, cores)) : 0,
    memoryBytes: memoryGb > 0 ? Math.min(machine.memoryBytes, Math.max(0.5, memoryGb) * 1024 ** 3) : 0,
  };
}

class ResourceGovernor {
  /**
   * @param {object} deps
   * @param {() => {id: string, pid: number}[]} deps.ptys  every terminal the app runs, by pty id
   * @param {(payload: object) => void} deps.emit          tells the pages what was measured
   * @param {object} [deps.sys]                            overrides for tests: table(), cores, memoryBytes, demote(pids), promote(pids)
   */
  constructor({ ptys, emit, sys = {}, intervalMs = 5000 }) {
    this.ptys = ptys;
    this.emit = emit;
    this.sys = sys;
    this.intervalMs = intervalMs;
    this.machine = { cores: sys.cores ?? os.cpus().length, memoryBytes: sys.memoryBytes ?? os.totalmem() };
    this.limits = { cores: 0, memoryBytes: 0 };
    /** Pty ids each window asked to be held in the background, by window. */
    this.asked = new Map();
    /** Pids that are in the background class now, so they can be taken out of it. */
    this.demoted = new Set();
    this.timer = null;
    this.busy = false;
  }

  setLimits(limits) {
    this.limits = cleanLimits(limits, this.machine);
    // With no limit there is nothing to hold anybody to; the measuring goes on, for the monitor in the title bar.
    if (!this.limits.cores && !this.limits.memoryBytes) this.release();
    return { ...this.limits, machine: this.machine };
  }

  /** Measure on a clock: the limits are held against it, and the title bar draws it. */
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(() => {}), this.intervalMs);
    this.timer.unref?.();
    this.tick().catch(() => {});
  }

  /** Which of a window's terminals are to be held in the background; an empty list lets them all go. */
  hold(windowId, ptyIds) {
    const list = (Array.isArray(ptyIds) ? ptyIds : []).map(String).slice(0, 500);
    if (list.length) this.asked.set(windowId, new Set(list));
    else this.asked.delete(windowId);
  }

  forgetWindow(windowId) {
    this.asked.delete(windowId);
  }

  async table() {
    if (this.sys.table) return this.sys.table();
    // Shared with the folder watcher, which asks the same question more often.
    try {
      return (await processTable.sample({ maxAgeMs: 2500 })).map(({ pid, ppid, rss, cpu }) => ({ pid, ppid, rss, cpu }));
    } catch {
      return [];
    }
  }

  async tick() {
    if (this.busy) return null;
    this.busy = true;
    try {
      const list = this.ptys().filter((one) => one.pid);
      const table = await this.table();
      const trees = measure(table, list.map((one) => one.pid));
      const sessions = list.map((one, index) => ({ ptyId: one.id, rss: trees[index].rss, cpu: trees[index].cpu, held: false }));
      const wanted = new Set();
      for (const set of this.asked.values()) for (const id of set) wanted.add(id);
      const pids = new Set();
      list.forEach((one, index) => {
        if (!wanted.has(one.id)) return;
        sessions[index].held = true;
        for (const pid of trees[index].pids) pids.add(pid);
      });
      await this.apply(pids);
      const usedCores = sessions.reduce((sum, one) => sum + one.cpu, 0) / 100;
      const usedBytes = sessions.reduce((sum, one) => sum + one.rss, 0);
      const payload = {
        machine: this.machine,
        limits: this.limits,
        used: { cores: Math.round(usedCores * 100) / 100, memoryBytes: usedBytes },
        over: {
          cores: Boolean(this.limits.cores) && usedCores > this.limits.cores,
          memory: Boolean(this.limits.memoryBytes) && usedBytes > this.limits.memoryBytes,
        },
        sessions,
      };
      this.emit(payload);
      return payload;
    } finally {
      this.busy = false;
    }
  }

  /** Put these pids in the background class, and take out the ones that are no longer asked for. */
  async apply(pids) {
    const into = [...pids].filter((pid) => !this.demoted.has(pid));
    const outOf = [...this.demoted].filter((pid) => !pids.has(pid));
    if (into.length) await this.demote(into);
    if (outOf.length) await this.promote(outOf);
    this.demoted = new Set(pids);
  }

  demote(pids) {
    if (this.sys.demote) return this.sys.demote(pids);
    return each(pids, (pid) => (process.platform === 'darwin' ? ['taskpolicy', ['-b', '-p', String(pid)]] : ['renice', ['-n', '10', '-p', String(pid)]]));
  }

  promote(pids) {
    if (this.sys.promote) return this.sys.promote(pids);
    // Elsewhere a priority, once lowered, is not an unprivileged user's to raise: it lasts until the process ends.
    if (process.platform !== 'darwin') return Promise.resolve();
    return each(pids, (pid) => ['taskpolicy', ['-B', '-p', String(pid)]]);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.release();
  }

  /** Let go of everything that is held. */
  release() {
    this.asked.clear();
    // Nothing is left behind in the background class when the limit is taken off, or the app is quit.
    const left = [...this.demoted];
    this.demoted = new Set();
    if (left.length) this.promote(left).catch?.(() => {});
  }
}

/** One short command per pid; a pid that has gone is not an error. */
function each(pids, command) {
  return Promise.all(
    pids.map((pid) => new Promise((resolve) => {
      const [file, args] = command(pid);
      execFile(file, args, { timeout: 3000 }, () => resolve());
    })),
  );
}

module.exports = { ResourceGovernor, parseTable, measure, cleanLimits };
