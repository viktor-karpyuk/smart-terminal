'use strict';

/**
 * This computer, controlled from another of its person's computers.
 *
 * The other computer opens a window of this app's own: the same page, whose
 * every call comes here over the link (app 'control') and is answered by the
 * very handlers that answer this computer's own windows (ipc-registry.js).
 * To them it is one more window, with its own id: one per computer that
 * controls this one, kept like any other window, so its layout and its
 * sessions are still there when it connects again. Its sessions run here, and
 * go on running when the link drops.
 *
 * Link messages, after { app: 'control', op: 'hello', label }:
 *   ← welcome {windowId, label, platform}
 *   → invoke {id, channel, args}        ← result {id, ok, value | error}
 *   → send {channel, args}
 *   ← events {list: [[channel, payload], …]}  what the app tells that window, batched per turn
 */

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { encode, decode, NEVER } = require('./remote-wire');

const PREFIX = 'remote-';
/** A link this far behind on what it was told is closed: the window connects again and catches up from the sessions' recent output. */
const MAX_BACKLOG = 32 * 1024 * 1024;
let senderIds = 0;

/** The window's id here, for the computer controlling it: the same every time it connects. */
function windowIdFor(key) {
  return PREFIX + crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 24);
}

const isRemoteWindow = (windowId) => typeof windowId === 'string' && windowId.startsWith(PREFIX);

/**
 * What a handler sees as `event.sender`: enough of a webContents for the app's
 * handlers, which send to it, ask its id, and hear when it goes.
 */
class RemoteSender extends EventEmitter {
  constructor(windowId, deliver) {
    super();
    // Below zero: never the id of a real webContents.
    this.id = -1 - (senderIds += 1);
    this.windowId = windowId;
    this.deliver = deliver;
    this.destroyed = false;
  }

  send(channel, payload) {
    if (!this.destroyed) this.deliver(channel, payload);
  }

  isDestroyed() {
    return this.destroyed;
  }

  getURL() {
    return '';
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class RemoteHost extends EventEmitter {
  /**
   * @param registry   ipc-registry.js
   * @param info       () => ({ label, platform }) — said to the window when it connects
   * @param log        (line) => void
   */
  constructor({ registry, info = () => ({}), log = () => {}, now = Date.now }) {
    super();
    Object.assign(this, { registry, info, log, now });
    /** windowId → { windowId, link, sender, queue, flushing, label, at } */
    this.viewers = new Map();
  }

  /** A control link, opened by a paired computer that this one lets control it. */
  accept(link, first) {
    if (first?.op !== 'hello') return link.close('A control link starts by saying hello.');
    const windowId = windowIdFor(link.peer.key);
    // The same computer again: the newer link wins.
    this.viewers.get(windowId)?.link.close('Opened again from there.');
    const viewer = { windowId, link, queue: [], flushing: false, label: String(first.label || link.peer.label || 'Another computer').slice(0, 60), at: this.now() };
    viewer.sender = new RemoteSender(windowId, (channel, payload) => this.#queue(viewer, channel, payload));
    this.viewers.set(windowId, viewer);
    link.on('message', (m) => this.#message(viewer, m));
    link.once('close', (reason) => {
      if (this.viewers.get(windowId) === viewer) this.viewers.delete(windowId);
      viewer.sender.destroy();
      this.log(`${viewer.label} stopped controlling this computer: ${reason}`);
      this.emit('changed');
    });
    link.send({ op: 'welcome', windowId, ...this.info() });
    this.log(`${viewer.label} is controlling this computer`);
    this.emit('changed');
  }

  #event(viewer) {
    const { sender } = viewer;
    return {
      sender,
      remoteWindowId: viewer.windowId,
      senderFrame: null,
      processId: 0,
      frameId: 0,
      returnValue: undefined,
      reply: (channel, payload) => sender.send(channel, payload),
      preventDefault() {},
    };
  }

  async #message(viewer, m) {
    if (!m || typeof m !== 'object') return;
    const channel = String(m.channel ?? '');
    if (m.op === 'invoke') {
      const id = m.id;
      if (NEVER.has(channel)) return viewer.link.send({ op: 'result', id, ok: false, error: 'That is only done in front of this computer.' });
      try {
        const value = await this.registry.invoke(channel, this.#event(viewer), Array.isArray(m.args) ? m.args.map(decode) : []);
        viewer.link.send({ op: 'result', id, ok: true, value: encode(value) });
      } catch (error) {
        viewer.link.send({ op: 'result', id, ok: false, error: String(error?.message ?? error) });
      }
      return;
    }
    if (m.op === 'send') {
      if (NEVER.has(channel)) return;
      this.registry.emit(channel, this.#event(viewer), Array.isArray(m.args) ? m.args.map(decode) : []);
    }
  }

  /**
   * What the app tells that window, gathered for one turn and sent together.
   * A terminal's output that comes in many small pieces goes as one.
   */
  #queue(viewer, channel, payload) {
    const last = viewer.queue[viewer.queue.length - 1];
    if (channel === 'pty:data' && last?.[0] === 'pty:data' && last[1]?.id === payload?.id && typeof payload?.data === 'string') {
      last[1] = { ...last[1], data: last[1].data + payload.data };
    } else viewer.queue.push([channel, payload]);
    if (viewer.flushing) return;
    viewer.flushing = true;
    setImmediate(() => {
      viewer.flushing = false;
      const list = viewer.queue;
      viewer.queue = [];
      if (!viewer.link.open || !list.length) return;
      if (viewer.link.queued > MAX_BACKLOG) return viewer.link.close('That computer is not keeping up.');
      viewer.link.send({ op: 'events', list: list.map(([c, p]) => [c, encode(p)]) });
    });
  }

  // ── for main.js ────────────────────────────────────────────────────────────
  /** To one remote window, if it is connected: true when it was taken. */
  deliver(windowId, channel, payload) {
    const viewer = this.viewers.get(windowId);
    if (!viewer) return false;
    viewer.sender.send(channel, payload);
    return true;
  }

  /** To every connected remote window: what the app says to all its windows. */
  broadcast(channel, payload) {
    for (const viewer of this.viewers.values()) viewer.sender.send(channel, payload);
  }

  connected(windowId) {
    return this.viewers.has(windowId);
  }

  /** The computers controlling this one now, for the page and the notice. */
  list() {
    return [...this.viewers.values()].map(({ windowId, label, at }) => ({ windowId, label, at }));
  }

  /** Stop every one of them (control was turned off here). */
  closeAll(reason = 'Control of this computer was turned off there.') {
    for (const viewer of [...this.viewers.values()]) viewer.link.close(reason);
  }
}

module.exports = { RemoteHost, RemoteSender, windowIdFor, isRemoteWindow, PREFIX };
