'use strict';

/*
 * The debugger behind the editor's breakpoints.
 *
 * A JVM started with Debug listens on a JDWP port (Spring Boot's runs do).
 * When one is listening, a session attaches to it with the JDK's own `jdb`,
 * run as a child process and read line by line: the editor's breakpoints are
 * set in it, a stop is reported (thread, class, method, line), and the Debug
 * window drives it: resume, step over, into and out, the stack, the
 * variables, an expression to evaluate.
 *
 * jdb prints a prompt after everything it does: `> ` when nothing is
 * stopped, `thread-name[1] ` when a thread is. What came before a prompt is
 * the answer to the last command, or an event that happened on its own (a
 * breakpoint hit).
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// `main[1] `, `worker [pool-1][1] `, an unnamed virtual thread's `[1] `, or a bare `> `.
const PROMPT = /(?:^|\n)(> |[^\n]*\[\d+\] )$/;
const STOP = /(Breakpoint hit|Step completed|Method entered|Method exited): "thread=([^"]+)", ([\w$.<>]+)\.([\w$<>]+)\(\), line=(\d+)/;

class Session {
  constructor({ runId, name, port, jdkHome, onEvent }) {
    this.runId = runId;
    this.name = name;
    this.port = port;
    this.onEvent = onEvent;
    this.buffer = '';
    this.queue = [];
    this.waiting = null;
    this.set = new Set(); // "Class:line" set in jdb
    this.paused = null;
    const exe = process.platform === 'win32' ? 'jdb.exe' : 'jdb';
    const jdb = jdkHome && fs.existsSync(path.join(jdkHome, 'bin', exe)) ? path.join(jdkHome, 'bin', exe) : 'jdb';
    this.syncing = Promise.resolve();
    this.child = spawn(jdb, ['-attach', `localhost:${port}`], { stdio: ['pipe', 'pipe', 'pipe'] });
    // A command written to a jdb that has just died is an EPIPE; its exit is handled below.
    this.child.stdin.on('error', () => {});
    this.child.stdout.on('data', (chunk) => this.read(String(chunk)));
    this.child.stderr.on('data', (chunk) => this.onEvent({ type: 'output', runId, text: String(chunk) }));
    /*
     * Gone, however it went: an exit, or a jdb that never started (no JDK on
     * the machine sends `error` and `close`, never `exit`). Whatever was
     * waiting is answered, so nothing hangs on a debugger that is not there.
     */
    const gone = () => {
      if (this.closed) return;
      this.closed = true;
      for (const one of [this.waiting, ...this.queue]) one?.resolve({ ok: false, text: 'The debugger has detached.' });
      this.waiting = null;
      this.queue = [];
      this.onEvent({ type: 'detached', runId });
    };
    this.child.on('exit', gone);
    this.child.on('close', gone);
    this.child.on('error', (error) => {
      this.onEvent({ type: 'error', runId, message: error.code === 'ENOENT' ? 'jdb was not found: the run\'s JDK has none, and there is none on PATH.' : String(error.message) });
      gone();
    });
  }

  read(text) {
    this.buffer += text.replace(/\r/g, '');
    // Only the last line can be a prompt: looking at it alone keeps a long answer, arriving in many pieces, from being scanned again and again.
    const lastBreak = this.buffer.lastIndexOf('\n');
    if (!/^(> |[^\n]*\[\d+\] )$/.test(this.buffer.slice(lastBreak + 1))) return;
    const prompt = PROMPT.exec(this.buffer.slice(Math.max(0, lastBreak)));
    if (prompt) prompt.index += Math.max(0, lastBreak);
    if (!prompt) return;
    const block = this.buffer.slice(0, prompt.index).replace(/^\n+/, '');
    this.buffer = '';
    const stopped = prompt[1] !== '> ';
    const stop = STOP.exec(block);
    if (stop) {
      this.paused = { thread: stop[2], className: stop[3], method: stop[4], line: Number(stop[5]), reason: stop[1] };
      this.onEvent({ type: 'paused', runId: this.runId, ...this.paused });
    } else if (!stopped && this.paused) {
      this.paused = null;
      this.onEvent({ type: 'resumed', runId: this.runId });
    }
    if (!this.ready) {
      this.ready = true;
      // Started with "suspend until a debugger attaches": let go once the breakpoints are in, as IntelliJ does.
      this.startedSuspended = /VM Started/.test(block);
      this.onEvent({ type: 'attached', runId: this.runId, name: this.name, port: this.port });
    }
    if (this.waiting) {
      const done = this.waiting;
      this.waiting = null;
      clearTimeout(done.timer);
      done.resolve({ ok: true, text: block });
    } else if (block.trim() && !stop) {
      this.onEvent({ type: 'output', runId: this.runId, text: block });
    }
    this.next();
  }

  next() {
    if (this.waiting || !this.queue.length || !this.ready || this.closed) return;
    const one = this.queue.shift();
    this.waiting = one;
    // An answer that never comes (a jdb wedged on something) frees the queue rather than holding every later command.
    one.timer = setTimeout(() => {
      if (this.waiting !== one) return;
      this.waiting = null;
      one.resolve({ ok: false, text: 'The debugger did not answer.' });
      this.next();
    }, 15_000);
    this.child.stdin.write(`${one.command}\n`);
  }

  /** Send a command and wait for what it prints before the next prompt. */
  ask(command) {
    if (this.closed) return Promise.resolve({ ok: false, text: 'The debugger has detached.' });
    return new Promise((resolve) => {
      this.queue.push({ command, resolve });
      this.next();
    });
  }

  /** Commands that let the program run: what they print comes later, as a stop. */
  go(command) {
    if (this.closed) return { ok: false };
    this.paused = null;
    this.onEvent({ type: 'resumed', runId: this.runId });
    // In the queue like any other: written while frames or locals were still being read, its answer was taken for theirs.
    void this.ask(command);
    return { ok: true };
  }

  /** One sync at a time, each against the latest list: two at once could leave a removed breakpoint set. */
  breakpoints(list) {
    this.latest = list;
    this.syncing = this.syncing.then(() => this.syncBreakpoints(this.latest)).catch(() => {});
    return this.syncing;
  }

  async syncBreakpoints(list) {
    const wanted = new Set(list.map((bp) => `${bp.className}:${bp.line}`));
    for (const one of [...this.set]) {
      if (wanted.has(one)) continue;
      await this.ask(`clear ${one}`);
      this.set.delete(one);
    }
    for (const one of wanted) {
      if (this.set.has(one)) continue;
      const answer = await this.ask(`stop at ${one}`);
      // jdb answers "Set breakpoint …" or "Deferring breakpoint …"; anything else ("Unable to set …") is tried again next time.
      if (answer.ok && /(^|\n)\s*(Set|Deferring) breakpoint/.test(answer.text)) this.set.add(one);
    }
  }

  detach() {
    if (this.closed) return;
    // Leaves the program running: jdb's quit on an attached VM only lets go of it.
    this.child.stdin.write('clear\nquit\n');
    setTimeout(() => this.child.kill(), 1500);
  }
}

/** One line of `where`: `  [1] com.acme.Thing.go (Thing.java:41)`. */
function parseFrames(text) {
  return text
    .split('\n')
    .map((line) => /^\s*\[(\d+)\]\s+([\w$.<>]+)\.([\w$<>]+)\s+\(([^:)]*)(?::(\d+))?\)/.exec(line))
    .filter(Boolean)
    .map((m) => ({ index: Number(m[1]), className: m[2], method: m[3], file: m[4], line: m[5] ? Number(m[5]) : null }));
}

/** `locals`: the method's arguments and its local variables, name = value. */
function parseLocals(text) {
  const out = [];
  let section = 'local';
  for (const line of text.split('\n')) {
    if (/^Method arguments:/.test(line)) section = 'argument';
    else if (/^Local variables:/.test(line)) section = 'local';
    else {
      const m = /^\s*([\w$]+) = (.*)$/.exec(line);
      if (m) out.push({ name: m[1], value: m[2], kind: section });
    }
  }
  if (!out.length && /No local variables|not available|compiled without/i.test(text)) return { variables: [], note: text.trim() };
  return { variables: out, note: null };
}

/** `dump x`: an object's fields, one per line between braces. */
function parseDump(text) {
  const fields = [];
  for (const line of text.split('\n')) {
    const m = /^\s+([\w$.]+): (.*)$/.exec(line);
    if (m) fields.push({ name: m[1].split('.').pop(), value: m[2] });
  }
  return fields;
}

class Debuggers {
  constructor({ send }) {
    this.send = send;
    this.sessions = new Map();
    this.breakpointList = [];
  }

  event(payload) {
    this.send('debug:event', payload);
  }

  /** Spring Boot's run states: attach to what starts listening, let go of what ends. */
  onRunState(run) {
    if (!run || !run.id) return;
    const current = this.sessions.get(run.id);
    if (run.endedAt || run.code != null) {
      if (current) current.detach();
      this.sessions.delete(run.id);
      return;
    }
    if (current || !run.debugPort || !run.debugListening) return;
    this.attach({ runId: run.id, name: run.name || path.basename(run.dir || '') || 'JVM', port: run.debugPort, jdkHome: run.jdk?.home ?? null, dir: run.dir ?? null });
  }

  attach({ runId, name, port, jdkHome, dir = null }) {
    const session = new Session({
      runId,
      name,
      port,
      jdkHome,
      onEvent: (payload) => {
        if (payload.type === 'attached') {
          void session.breakpoints(this.breakpointList).then(() => {
            if (session.startedSuspended) session.go('resume');
          });
        }
        if (payload.type === 'detached') this.sessions.delete(runId);
        // The run's folder goes with every event: two projects can both have a com.acme.Application.
        this.event({ ...payload, name, dir });
      },
    });
    session.dir = dir;
    this.sessions.set(runId, session);
    return { ok: true };
  }

  async setBreakpoints(list) {
    this.breakpointList = (Array.isArray(list) ? list : [])
      .filter((bp) => bp && /^[\w$.]+$/.test(String(bp.className)) && Number.isInteger(bp.line) && bp.line > 0)
      .map((bp) => ({ className: String(bp.className), line: bp.line }));
    for (const session of this.sessions.values()) await session.breakpoints(this.breakpointList);
    return { ok: true, sessions: this.sessions.size };
  }

  list() {
    return [...this.sessions.values()].map((s) => ({ runId: s.runId, name: s.name, port: s.port, paused: s.paused, dir: s.dir ?? null }));
  }

  async command({ runId, action, expr, count }) {
    // A run named and not found is an error, not the first JVM at hand: resume or evaluate must not reach another program.
    const session = runId ? this.sessions.get(runId) : [...this.sessions.values()][0];
    if (!session) return { ok: false, error: 'No debugger is attached. Run a service with Debug.' };
    const safe = (value) => String(value ?? '').replace(/[\n\r]/g, ' ').slice(0, 500);
    switch (action) {
      case 'resume':
        return session.go('cont');
      case 'over':
        return session.go('next');
      case 'into':
        return session.go('step');
      case 'out':
        return session.go('step up');
      case 'frames': {
        const answer = await session.ask('where');
        return { ok: answer.ok, frames: parseFrames(answer.text), text: answer.text };
      }
      case 'locals': {
        const answer = await session.ask('locals');
        return { ok: answer.ok, ...parseLocals(answer.text) };
      }
      case 'up':
      case 'down': {
        const answer = await session.ask(`${action} ${Math.max(1, Number(count) || 1)}`);
        return { ok: answer.ok, text: answer.text };
      }
      case 'eval': {
        const answer = await session.ask(`print ${safe(expr)}`);
        const value = /^\s*\S.*? = ([\s\S]*)$/.exec(answer.text.trim());
        return { ok: answer.ok, value: value ? value[1].trim() : answer.text.trim() };
      }
      case 'dump': {
        const answer = await session.ask(`dump ${safe(expr)}`);
        return { ok: answer.ok, fields: parseDump(answer.text), text: answer.text };
      }
      case 'detach':
        session.detach();
        return { ok: true };
      default:
        return { ok: false, error: `Unknown action: ${action}` };
    }
  }

  closeAll() {
    for (const session of this.sessions.values()) session.detach();
  }
}

module.exports = { Debuggers, parseFrames, parseLocals, parseDump, PROMPT, STOP };
