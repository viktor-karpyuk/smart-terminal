'use strict';

/**
 * The main process's end of Remote Control's engine.
 *
 * The engine does its work in a process of its own, so that reading and
 * unpacking another computer's screen is never done on the thread that keeps
 * every window of the app answering. This is the thin thing left on the main
 * side: it starts that process when it is first needed, passes what it is told
 * across, and says so if the process dies.
 *
 * It has the engine's own shape — `connect`, `attach`, `disconnect`, `set`,
 * `clipboard`, `type`, `stop` — so whoever holds it does not care that there
 * is a process boundary underneath.
 */
class RcEngineHost {
  /**
   * `fork` starts the process and returns something with `postMessage(message,
   * ports)`, `on('message' | 'exit', fn)` and `kill()` — Electron's
   * `utilityProcess.fork`, in the app.
   */
  constructor({ fork, onEvent = () => {} }) {
    this.fork = fork;
    this.onEvent = onEvent;
    this.child = null;
    this.waiting = new Map();
    this.next = 0;
  }

  #process() {
    if (this.child) return this.child;
    const child = this.fork();
    this.child = child;
    child.on('message', (message) => {
      if (message?.event) return this.onEvent(message.event);
      const waiting = this.waiting.get(message?.reply);
      if (!waiting) return;
      this.waiting.delete(message.reply);
      waiting(message.result);
    });
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      // Whoever was waiting for an answer gets one: it is not coming.
      for (const waiting of this.waiting.values()) waiting({ ok: false, code: 'engine', error: 'Remote Control stopped unexpectedly. Connect again.' });
      this.waiting.clear();
      this.onEvent({ type: 'down' });
    });
    return child;
  }

  #say(message, ports) {
    // Nothing to tell a process that is not running: only a connection, or a session across the internet, starts it.
    if (!this.child && message.op !== 'connect' && message.op !== 'tunnel') return;
    this.#process().postMessage(message, ports);
  }

  connect(spec) {
    return new Promise((resolve) => {
      const n = ++this.next;
      this.waiting.set(n, resolve);
      this.#say({ op: 'connect', n, spec });
    });
  }

  attach(id, port) {
    if (!this.child) {
      try { port?.close?.(); } catch { /* already closed */ }
      return;
    }
    this.#say({ op: 'attach', id }, [port]);
  }

  disconnect(id) { this.#say({ op: 'disconnect', id }); }

  set(id, what) { this.#say({ op: 'set', id, what }); }

  clipboard(id, text) { this.#say({ op: 'clipboard', id, text }); }

  type(id, text) { this.#say({ op: 'type', id, text }); }

  tunnel(spec) { this.#say({ op: 'tunnel', spec }); }

  tunnelStop(key) { this.#say({ op: 'tunnelStop', key }); }

  stop() {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.waiting.clear();
    try { child.postMessage({ op: 'stop' }); } catch { /* already gone */ }
    // Asked first, so its helpers are closed properly; stopped a moment later if it is still there.
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, 1500);
    timer.unref?.();
  }
}

module.exports = { RcEngineHost };
