'use strict';

/**
 * Another of the person's computers, in a window on this one.
 *
 * The window is the app's own page; its preload sends every call over the
 * control link (remote-host.js on the other side) except the few that only
 * make sense here (remote-wire.js HERE). What the other computer tells the
 * window comes back the same way and is given to it as if this app had said
 * it. The window is not one of this app's windows: nothing this computer
 * says to its own windows reaches it.
 *
 * When the link drops, the window says so and connects again by itself; once
 * it is back, the page starts again and picks its sessions up where they are,
 * still running over there.
 */

const { EventEmitter } = require('node:events');
const { encode, decode, never, HERE } = require('./remote-wire');

const WELCOME_MS = 20_000;
const CALL_MS = 120_000;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30_000;

class RemoteClient extends EventEmitter {
  /**
   * @param service      device-links-service.js
   * @param makeWindow   ({ windowId, label, key }) => BrowserWindow
   * @param label        () => this computer's name, as the other will show it
   */
  constructor({ service, makeWindow, label = () => 'Another computer', log = () => {} }) {
    super();
    Object.assign(this, { service, makeWindow, label, log });
    /** webContents id → session; and by the other computer's key. */
    this.byContents = new Map();
    this.byKey = new Map();
    this.calls = 0;
  }

  /** Open the window for a paired computer, or bring it to the front if it is open. */
  async open(key) {
    const held = this.byKey.get(key);
    if (held && !held.win.isDestroyed()) {
      held.win.show();
      held.win.focus();
      return { ok: true, windowId: held.windowId };
    }
    const s = { key, link: null, win: null, windowId: null, pending: new Map(), retryMs: RETRY_MIN_MS, retry: null, label: '', closed: false };
    const welcome = await this.#connect(s);
    s.windowId = welcome.windowId;
    s.label = String(welcome.label || this.#paired(key)?.label || 'Another computer');
    s.win = this.makeWindow({ windowId: s.windowId, label: s.label, key, platform: welcome.platform });
    const contentsId = s.win.webContents.id;
    this.byContents.set(contentsId, s);
    this.byKey.set(key, s);
    s.win.on('closed', () => {
      s.closed = true;
      clearTimeout(s.retry);
      this.byContents.delete(contentsId);
      if (this.byKey.get(key) === s) this.byKey.delete(key);
      s.link?.close('The window was closed.');
      this.emit('changed');
    });
    this.emit('changed');
    return { ok: true, windowId: s.windowId };
  }

  #paired(key) {
    return this.service.status().paired.find((p) => p.key === key) ?? null;
  }

  async #connect(s) {
    const peer = this.#paired(s.key);
    if (!peer) throw new Error('That computer is not paired with this one.');
    if (!peer.online || !peer.peerId) throw new Error(`${peer.label} is not connected right now.`);
    const link = await this.service.open(peer.peerId, s.key, 'control', { op: 'hello', label: this.label() });
    const welcome = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${peer.label} did not answer.`)), WELCOME_MS);
      link.once('close', (reason) => {
        clearTimeout(timer);
        reject(new Error(reason));
      });
      link.once('message', (m) => {
        clearTimeout(timer);
        if (m?.op !== 'welcome' || !m.windowId) return reject(new Error(`${peer.label} answered something else.`));
        resolve(m);
      });
    });
    s.link = link;
    s.retryMs = RETRY_MIN_MS;
    link.on('message', (m) => this.#message(s, m));
    link.once('close', (reason) => this.#dropped(s, link, reason));
    return welcome;
  }

  #message(s, m) {
    if (m?.op === 'result') {
      const call = s.pending.get(m.id);
      if (!call) return;
      s.pending.delete(m.id);
      clearTimeout(call.timer);
      if (m.ok) call.resolve(decode(m.value));
      else call.reject(new Error(String(m.error ?? 'It did not work there.')));
      return;
    }
    if (m?.op === 'events' && Array.isArray(m.list) && s.win && !s.win.isDestroyed()) {
      for (const [channel, payload] of m.list) s.win.webContents.send(String(channel), decode(payload));
    }
  }

  #dropped(s, link, reason) {
    if (s.link !== link) return;
    s.link = null;
    for (const call of s.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error(`The connection to ${s.label} was lost.`));
    }
    s.pending.clear();
    if (s.closed || !s.win || s.win.isDestroyed()) return;
    this.#state(s, { connected: false, reason });
    this.emit('changed');
    const again = () => {
      s.retry = null;
      if (s.closed || s.win.isDestroyed()) return;
      this.#connect(s).then(() => {
        this.#state(s, { connected: true });
        // What the other computer printed meanwhile never reached this page: it starts again, and takes every session up as it is there.
        s.win.webContents.reload();
        this.emit('changed');
      }, (error) => {
        this.#state(s, { connected: false, reason: error.message });
        s.retryMs = Math.min(RETRY_MAX_MS, s.retryMs * 2);
        s.retry = setTimeout(again, s.retryMs);
      });
    };
    s.retry = setTimeout(again, s.retryMs);
  }

  #state(s, state) {
    if (s.win && !s.win.isDestroyed()) s.win.webContents.send('remote-machine:state', { label: s.label, ...state });
  }

  /** Whether this webContents is one of these windows. */
  owns(contentsId) {
    return this.byContents.has(contentsId);
  }

  /** A call from the window, answered over there. */
  invoke(contentsId, channel, args) {
    const s = this.byContents.get(contentsId);
    if (!s) return Promise.reject(new Error('Not a window of another computer.'));
    if (never(channel) || HERE.has(channel)) return Promise.resolve(null);
    return this.#call(s, channel, args);
  }

  /**
   * A picture or a video the window shows, from the other computer: its media
   * protocol asks here (main.js), and gets what that computer read.
   */
  async media(key, request) {
    const s = this.byKey.get(key);
    if (!s?.link) return new Response('not connected', { status: 503 });
    try {
      const answer = await this.#call(s, 'media:fetch', [{ url: request.url, range: request.headers.get('range') }]);
      return new Response(answer?.body ?? null, { status: answer?.status ?? 500, headers: answer?.headers ?? {} });
    } catch (error) {
      return new Response(String(error.message), { status: 502 });
    }
  }

  #call(s, channel, args) {
    if (!s.link) return Promise.reject(new Error(`Not connected to ${s.label} right now.`));
    const id = (this.calls += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        s.pending.delete(id);
        reject(new Error(`${s.label} took too long to answer.`));
      }, CALL_MS);
      s.pending.set(id, { resolve, reject, timer });
      s.link.send({ op: 'invoke', id, channel, args: (args ?? []).map((a) => encode(a)) });
    });
  }

  send(contentsId, channel, args) {
    const s = this.byContents.get(contentsId);
    if (!s?.link || never(channel) || HERE.has(channel)) return;
    s.link.send({ op: 'send', channel, args: (args ?? []).map((a) => encode(a)) });
  }

  /** Which computers have a window open here, for the page. */
  list() {
    return [...this.byKey.values()].map((s) => ({ key: s.key, label: s.label, connected: Boolean(s.link) }));
  }
}

module.exports = { RemoteClient };
