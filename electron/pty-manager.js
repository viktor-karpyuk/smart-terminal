'use strict';
const os = require('node:os');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const pty = require('node-pty');

const DEFAULT_SHELL = process.env.SHELL || (process.platform === 'win32' ? 'powershell.exe' : '/bin/zsh');

/** One screen refresh. Output is batched into frames; see `#queue`. */
const FRAME_MS = 16;
/**
 * The frame for a terminal nobody can see. Its output still reaches the
 * renderer — the screen has to be right the moment it is shown — but a few
 * times a second is plenty for that, and it spares IPC and xterm's parser the
 * sixty trips a second that only a visible terminal can use. Half a second:
 * fifteen busy sessions behind tabs were still forty messages a second, each one
 * parsed and each one a chance to flip a title. Still short enough that a
 * program asking the terminal a question (a cursor report, a colour query) is
 * answered without noticing.
 */
const HIDDEN_FRAME_MS = 500;
/** Past this much waiting output a hidden terminal is flushed anyway, so no frame grows without bound. */
const HIDDEN_FLUSH_BYTES = 256 * 1024;
/** The longest a program's output stays paused without the terminal asking again. */
const PAUSE_LAPSE_MS = 3000;

/** Interactive login shell so the user's PATH, nvm, aliases and prompt all load normally. */
function shellArgs(shell) {
  if (process.platform === 'win32') return [];
  const name = shell.split('/').pop();
  if (name === 'fish') return ['-l', '-i'];
  return ['-i', '-l'];
}

/**
 * Environment for a session. The profile's CLAUDE_CONFIG_DIR is what makes one
 * terminal "user X" and another "user Y" — each config dir holds its own credentials.
 */
function buildEnv(profile, extra = {}) {
  const env = { ...process.env };
  // Drop anything Claude-related inherited from the process that launched the app,
  // so a profile always starts from a known state.
  for (const key of Object.keys(env)) {
    if (key.startsWith('CLAUDE_')) delete env[key];
  }
  delete env.ANTHROPIC_API_KEY;
  // These describe whatever terminal launched the app, not this one; a stale
  // TERM_PROGRAM makes TUIs negotiate the wrong keyboard protocol.
  delete env.TERM_PROGRAM;
  delete env.TERM_PROGRAM_VERSION;
  delete env.TERM_SESSION_ID;

  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.LANG = env.LANG || 'en_US.UTF-8';
  // Marker so shell rc files (and the user) can tell they are inside this app.
  env.SMART_TERMINAL = '1';
  env.SMART_TERMINAL_PROFILE = profile.name;

  if (profile.configDir) env.CLAUDE_CONFIG_DIR = profile.configDir;
  for (const [k, v] of Object.entries(profile.env || {})) {
    if (v === null || v === undefined) delete env[k];
    else env[k] = String(v);
  }
  /*
   * Who this session is, and where the app is listening.
   *
   * The MCP server that lets sessions talk to each other is a grandchild of this
   * shell — the shell runs Claude, Claude spawns the server — and it learns which
   * session it belongs to by inheriting it from here. That is why the MCP config
   * itself can be one static file shared by every session: the identity travels
   * in the environment, not in the config.
   */
  for (const [k, v] of Object.entries(extra)) {
    if (v === null || v === undefined || v === '') continue;
    env[k] = String(v);
  }
  return env;
}

function quoteArg(arg) {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

/**
 * The command typed into the fresh shell for a Claude session.
 * `command` bypasses user-defined `claude` shell functions, which on this machine
 * rewrite CLAUDE_CONFIG_DIR based on the current directory and would defeat the profile.
 */
function claudeLaunchLine(profile, extraArgs = [], { useProfileArgs = true } = {}) {
  const bin = profile.claudeCommand || 'claude';
  const args = [...(useProfileArgs ? profile.claudeArgs || [] : []), ...extraArgs]
    .map(quoteArg)
    .join(' ');
  const prefix = bin.includes('/') ? '' : 'command ';
  /*
   * The path to Claude is quoted like everything else on the line.
   *
   * Every argument went through `quoteArg` and the binary was spliced in raw —
   * so an account whose "Claude command" is a real path with a space in it,
   * which on this machine is an ordinary thing to have, was word-split by the
   * shell and reported as "no such file or directory". Meanwhile the same value
   * is handed to `execFile` elsewhere, where a space is nothing at all, so the
   * account checked out as signed in and healthy while no session could start.
   */
  return `${prefix}${quoteArg(bin)}${args ? ` ${args}` : ''}`;
}

/** What gets typed into the shell for each kind of session. */
function bootstrapFor(kind, profile, extraArgs) {
  if (kind === 'login') return claudeLaunchLine(profile, ['auth', 'login'], { useProfileArgs: false });
  if (kind === 'claude') return claudeLaunchLine(profile, extraArgs);
  return null;
}

class PtyManager {
  /** @param {(channel: string, payload: any) => void} emit */
  constructor(emit) {
    this.emit = emit;
    this.sessions = new Map();
  }

  create({
    profile,
    cwd,
    kind = 'claude',
    cols = 80,
    rows = 24,
    extraArgs = [],
    command = null,
    env: extraEnv = {},
  }) {
    const id = randomUUID();
    const shell = profile.shell || DEFAULT_SHELL;
    // Landing somewhere other than where you asked is worth saying out loud: a
    // silent fall back to the account's home folder looks exactly like the app
    // moving your session for no reason.
    const wanted = cwd || '';
    const workdir = fs.existsSync(wanted) ? wanted : profile.cwd || os.homedir();
    const relocated = wanted && workdir !== wanted ? wanted : null;

    const proc = pty.spawn(shell, shellArgs(shell), {
      name: 'xterm-256color',
      cwd: workdir,
      env: buildEnv(profile, extraEnv),
      cols,
      rows,
      encoding: 'utf8',
      /*
       * Not `handleFlowControl`: with it node-pty reads every write for
       * Ctrl+S and Ctrl+Q, pauses on the first and passes neither on. One
       * Ctrl+S froze a terminal until a Ctrl+Q, and no program ever saw either
       * key. `pause()` and `resume()`, which the backlog control uses, do not need it.
       */
    });

    const session = {
      id,
      proc,
      profileId: profile.id,
      cwd: workdir,
      kind,
      // The size it was given, kept so a phone showing it later can start at the same one.
      cols,
      rows,
      pending: '',
      flushTimer: null,
      bootstrapped: false,
      bootstrapLine: command ?? bootstrapFor(kind, profile, extraArgs),
      bornAt: Date.now(),
      notice: relocated
        ? `\r\n\x1b[38;5;214m${relocated} is not there any more — opened in ${workdir} instead.\x1b[0m\r\n`
        : null,
    };
    this.sessions.set(id, session);
    if (process.env.SMART_TERMINAL_DEV === '1') {
      console.log(`[pty ${id.slice(0, 8)}] ${shell} in ${workdir}\n          $ ${session.bootstrapLine ?? '(no launch line)'}`);
    }

    proc.onData((chunk) => {
      // The first byte of output means the shell has drawn its prompt and is
      // ready to accept the launch line.
      if (!session.bootstrapped) {
        session.bootstrapped = true;
        if (session.notice) this.emit('pty:data', { id, data: session.notice });
        if (session.bootstrapLine) {
          setTimeout(() => {
            if (this.sessions.has(id)) proc.write(`${session.bootstrapLine}\r`);
          }, 120);
        }
      }
      this.#queue(session, chunk);
    });

    proc.onExit(({ exitCode, signal }) => {
      this.#flush(session);
      this.sessions.delete(id);
      this.emit('pty:exit', { id, exitCode, signal });
    });

    return { id, pid: proc.pid, cwd: workdir, shell, kind, profileId: profile.id };
  }

  /**
   * Coalesce PTY output into one frame's worth so a chatty process cannot flood IPC.
   *
   * 16ms rather than 8: the screen is redrawn sixty times a second, so two
   * messages inside one frame arrive in time for the same paint. The second one
   * buys nothing anybody can see and costs a trip through IPC, the renderer and
   * xterm's parser — halved here, per session, for as long as the app is open.
   */
  #queue(session, chunk) {
    session.pending += chunk;
    if (session.hidden && session.pending.length >= HIDDEN_FLUSH_BYTES) {
      this.#flush(session);
      return;
    }
    if (session.flushTimer) return;
    session.flushTimer = setTimeout(() => this.#flush(session), session.hidden ? HIDDEN_FRAME_MS : FRAME_MS);
  }

  /** For tests: the same path output takes from a process. */
  _queueForTest(session, chunk) {
    this.#queue(session, chunk);
  }

  /**
   * Whether anybody can see the terminal. Hidden, its output is batched into
   * longer frames; shown again, whatever is waiting goes at once so the screen
   * is current when it appears.
   */
  shown(id, visible) {
    const session = this.sessions.get(id);
    if (!session) return;
    const hidden = !visible;
    if (Boolean(session.hidden) === hidden) return;
    session.hidden = hidden;
    if (!hidden) this.#flush(session);
  }

  #flush(session) {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    if (!session.pending) return;
    const data = session.pending;
    session.pending = '';
    this.emit('pty:data', { id: session.id, data });
  }

  /** Live sessions and the pid of their shell, for the cwd watcher — and what kind and how old each is. */
  list() {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      pid: session.proc.pid,
      kind: session.kind,
      bornAt: session.bornAt,
    }));
  }

  /** The size the app last gave it: a phone showing it too has to use the same. */
  size(id) {
    const session = this.sessions.get(id);
    return session ? { cols: session.cols, rows: session.rows, kind: session.kind } : null;
  }

  write(id, data) {
    this.sessions.get(id)?.proc.write(data);
  }

  /**
   * Stop reading a program's output for a while, or start again.
   *
   * Asked for by the terminal when it is further behind than it can draw: a
   * program that writes faster than the screen can paint otherwise piles
   * megabytes into the renderer and the whole window stops answering. Paused,
   * the program blocks on its next write — which is what a real terminal does to
   * it — and nothing is lost.
   */
  flow(id, paused) {
    const session = this.sessions.get(id);
    if (!session || Boolean(session.paused) === Boolean(paused)) return;
    session.paused = Boolean(paused);
    // A pause is never left to whoever asked for it to undo: a window that
    // reloads or closes mid-pause would leave the program blocked for good. So
    // it lapses on its own, and a terminal still behind simply asks again.
    clearTimeout(session.pauseLapse);
    session.pauseLapse = paused ? setTimeout(() => this.flow(id, false), PAUSE_LAPSE_MS) : null;
    try {
      if (paused) session.proc.pause();
      else session.proc.resume();
    } catch {
      /* the process may have exited in between */
    }
  }

  resize(id, cols, rows) {
    const session = this.sessions.get(id);
    if (!session) return;
    try {
      session.proc.resize(Math.max(2, cols | 0), Math.max(1, rows | 0));
      session.cols = Math.max(2, cols | 0);
      session.rows = Math.max(1, rows | 0);
    } catch {
      /* the process may have exited between the resize and this call */
    }
  }

  kill(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    try {
      session.proc.kill();
    } catch {
      /* already gone */
    }
  }

  killAll() {
    for (const id of [...this.sessions.keys()]) this.kill(id);
  }
}

module.exports = { quoteArg, PtyManager, claudeLaunchLine, buildEnv, DEFAULT_SHELL };
