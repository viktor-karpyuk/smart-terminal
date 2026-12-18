'use strict';

/*
 * A performance profile of the app as it is, without restarting it.
 *
 * Fifteen seconds of CPU sampled at once in the main process (through
 * node:inspector) and in every window (through its debugger), with every
 * process's CPU and memory over the same span. Written to Downloads as
 * .cpuprofile files — Chrome DevTools opens them, Performance → Load — and a
 * summary.txt with where the time went, function by function, that can be
 * read as it is or handed over.
 *
 * Why it is needed: a slow app is slow with eleven sessions, three extension
 * panels and a day of history open, and none of that survives a restart into a
 * debug build.
 */

const fs = require('node:fs');
const path = require('node:path');

/** Where a profile's time went, by function, heaviest first. */
function summarizeProfile(profile, top = 30) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const spent = new Map();
  profile.samples.forEach((sample, index) => spent.set(sample, (spent.get(sample) ?? 0) + (profile.timeDeltas[index] ?? 0)));
  const self = new Map();
  let total = 0;
  let idle = 0;
  for (const [id, micros] of spent) {
    const frame = byId.get(id)?.callFrame;
    if (!frame) continue;
    total += micros;
    if (frame.functionName === '(idle)') {
      idle += micros;
      continue;
    }
    const where = String(frame.url || '').replace(/^.*\/(app\.asar|src|electron|node_modules|assets)\//, '$1/').split('?')[0];
    const key = `${frame.functionName || '(anonymous)'}  ${where}${where ? `:${frame.lineNumber + 1}` : ''}`;
    self.set(key, (self.get(key) ?? 0) + micros);
  }
  const busy = total - idle;
  const rows = [...self]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([key, micros]) => ({ key, ms: micros / 1000, share: busy ? micros / busy : 0 }));
  return { totalMs: total / 1000, busyMs: busy / 1000, busyShare: total ? busy / total : 0, rows };
}

function formatSummary(name, summary) {
  const lines = [`${name}: busy ${summary.busyMs.toFixed(0)} ms of ${summary.totalMs.toFixed(0)} ms (${(summary.busyShare * 100).toFixed(1)}% of one core)`];
  for (const row of summary.rows) lines.push(`  ${row.ms.toFixed(1).padStart(8)} ms  ${(row.share * 100).toFixed(1).padStart(5)}%  ${row.key}`);
  return lines.join('\n');
}

/** The main process, sampled through its own inspector. */
function profileMain(seconds) {
  const inspector = require('node:inspector');
  const session = new inspector.Session();
  session.connect();
  const post = (method, params = {}) => new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));
  return (async () => {
    await post('Profiler.enable');
    await post('Profiler.setSamplingInterval', { interval: 500 });
    await post('Profiler.start');
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    const { profile } = await post('Profiler.stop');
    session.disconnect();
    return profile;
  })();
}

/** A window, sampled through its debugger; null when somebody else (DevTools) already holds it. */
async function profileWindow(win, seconds) {
  const dbg = win.webContents.debugger;
  let attachedHere = false;
  try {
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      attachedHere = true;
    }
    await dbg.sendCommand('Profiler.enable');
    await dbg.sendCommand('Profiler.setSamplingInterval', { interval: 500 });
    await dbg.sendCommand('Profiler.start');
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    const { profile } = await dbg.sendCommand('Profiler.stop');
    return profile;
  } catch {
    return null;
  } finally {
    if (attachedHere) {
      try {
        dbg.detach();
      } catch {
        /* the window went */
      }
    }
  }
}

/**
 * Record, write and summarise. `windows` is [{ id, kind, title, win }].
 * Answers the folder it wrote to and the summary text.
 */
async function recordPerformanceProfile({ app, windows, seconds = 15, dir }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = path.join(dir, `smart-terminal-${stamp}-profile`);
  fs.mkdirSync(out, { recursive: true });
  // CPU per process is "since the last time it was asked": asked once now, so the reading at the end covers the span.
  app.getAppMetrics();
  const [main, ...perWindow] = await Promise.all([
    profileMain(seconds).catch(() => null),
    ...windows.map((one) => profileWindow(one.win, seconds)),
  ]);
  const metrics = app.getAppMetrics();
  const parts = [`Smart Terminal ${app.getVersion()} — ${seconds} s profile, ${new Date().toISOString()}`, ''];
  parts.push('Processes over the span (CPU % of one core, working set):');
  for (const one of [...metrics].sort((a, b) => (b.cpu?.percentCPUUsage ?? 0) - (a.cpu?.percentCPUUsage ?? 0))) {
    parts.push(`  ${String(one.pid).padStart(6)}  ${(one.type + (one.serviceName ? `/${one.serviceName}` : '')).padEnd(24)} ${(one.cpu?.percentCPUUsage ?? 0).toFixed(1).padStart(6)}%  ${Math.round((one.memory?.workingSetSize ?? 0) / 1024)} MB`);
  }
  parts.push('');
  if (main) {
    fs.writeFileSync(path.join(out, 'main.cpuprofile'), JSON.stringify(main));
    parts.push(formatSummary('Main process', summarizeProfile(main)), '');
  }
  windows.forEach((one, index) => {
    const profile = perWindow[index];
    const label = `Window ${index + 1} (${one.kind}${one.title ? `, ${one.title}` : ''}, pid ${one.win.webContents.getOSProcessId()})`;
    if (!profile) {
      parts.push(`${label}: not sampled — its DevTools may be open.`, '');
      return;
    }
    fs.writeFileSync(path.join(out, `window-${index + 1}.cpuprofile`), JSON.stringify(profile));
    parts.push(formatSummary(label, summarizeProfile(profile)), '');
  });
  const summary = parts.join('\n');
  fs.writeFileSync(path.join(out, 'summary.txt'), summary);
  return { dir: out, summary };
}

module.exports = { recordPerformanceProfile, summarizeProfile, formatSummary };
