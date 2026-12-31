'use strict';

/**
 * This computer's links to its person's other computers: one DeviceLinks for
 * the whole app, the computers it paired with, and who answers what arrives.
 *
 * Kept in the user data folder:
 *   device-link-key.json  this computer's own key pair (readable by this user only)
 *   device-links.json     the computers paired with this one, and whether they may control it
 *
 * Pairing trusts both ways for everything but control: either computer may
 * send the other work and hear back. Control of this computer is separate,
 * off until the person turns it on here, and can be turned off at any time:
 * the links open for it then close.
 *
 * Every link carries one app, named by its first message ({ app: 'control' }
 * or { app: 'work' }); register(app, handler) says who takes it, and the
 * handler gets the Link and that first message.
 */

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DeviceLinks, loadIdentity } = require('./device-link');

/** How long this computer waits to be paired once the person asks. */
const PAIRING_WINDOW_MS = 3 * 60_000;
/** A link that says nothing about what it is for, in this long, is closed. */
const FIRST_MESSAGE_MS = 20_000;
const APP = /^[a-z][a-z0-9-]{0,30}$/;

class DeviceLinksService extends EventEmitter {
  /**
   * @param dir   the user data folder
   * @param log   (line) => void
   * @param now   () => ms
   */
  constructor({ dir, log = () => {}, now = Date.now }) {
    super();
    Object.assign(this, { dir, log, now });
    this.file = path.join(dir, 'device-links.json');
    this.identity = loadIdentity(path.join(dir, 'device-link-key.json'));
    this.state = this.#read();
    this.handlers = new Map();
    this.pairingUntil = 0;
    this.pairingTimer = null;
    /** Pairings under way, by an id the page uses: { id, peer, code, direction, pairing }. */
    this.pairings = new Map();
    this.pairingIds = 0;
    /** Links open now, for the page to show: by ch. */
    this.live = new Map();
    this.relaySend = null;
    this.links = new DeviceLinks({
      identity: this.identity,
      send: (m) => this.relaySend?.(m),
      // A paired key only. Control is decided once the link says it is for control.
      accepts: (key) => this.isPaired(key),
      pairingOpen: () => this.pairingUntil > this.now(),
      log: (line) => this.log(line),
    });
    this.links.on('peers', () => this.emit('changed'));
    this.links.on('link', (link) => this.#incoming(link));
    this.links.on('pairing', (pairing) => this.#track(pairing, 'in'));
  }

  get key() {
    return this.identity.publicKey;
  }

  /** Wire to the relay: what to send through, and every message it gets. */
  attach(send) {
    this.relaySend = send;
  }

  handle(m) {
    this.links.handle(m);
  }

  // ── who is paired ──────────────────────────────────────────────────────────
  paired() {
    return this.state.paired.map((p) => ({ ...p }));
  }

  isPaired(key) {
    return this.state.paired.some((p) => p.key === key);
  }

  /** Whether the person lets their other computers control this one. */
  allowsControl() {
    return this.state.allowControl === true;
  }

  setAllowControl(on) {
    this.state.allowControl = Boolean(on);
    this.#write();
    if (!this.state.allowControl) {
      for (const one of [...this.live.values()]) if (one.app === 'control' && one.incoming) one.link.close('Control of this computer was turned off there.');
    }
    this.emit('changed');
  }

  forget(key) {
    const before = this.state.paired.length;
    this.state.paired = this.state.paired.filter((p) => p.key !== key);
    if (this.state.paired.length === before) return false;
    this.#write();
    for (const one of [...this.live.values()]) if (one.link.peer.key === key) one.link.close('This computer is not paired any more.');
    this.emit('changed');
    return true;
  }

  rename(key, label) {
    const p = this.state.paired.find((x) => x.key === key);
    if (!p) return false;
    p.label = String(label ?? '').trim().slice(0, 60) || p.label;
    this.#write();
    this.emit('changed');
    return true;
  }

  // ── pairing ────────────────────────────────────────────────────────────────
  /** This computer waits to be paired, for a few minutes. */
  waitForPairing(ms = PAIRING_WINDOW_MS) {
    this.pairingUntil = this.now() + ms;
    clearTimeout(this.pairingTimer);
    this.pairingTimer = setTimeout(() => this.stopWaiting(), ms);
    this.pairingTimer.unref?.();
    this.emit('changed');
  }

  stopWaiting() {
    this.pairingUntil = 0;
    clearTimeout(this.pairingTimer);
    this.emit('changed');
  }

  /** Ask one of the person's connected computers to pair: the codes show on both. */
  async pair(peerId) {
    const pairing = await this.links.pair(peerId);
    return this.#track(pairing, 'out');
  }

  confirmPairing(id) {
    this.pairings.get(id)?.pairing.confirm();
  }

  cancelPairing(id) {
    this.pairings.get(id)?.pairing.cancel('The codes did not match, or it was cancelled.');
  }

  #track(pairing, direction) {
    const id = `p${(this.pairingIds += 1)}`;
    const entry = { id, direction, code: pairing.code, peer: { id: pairing.peer.id, label: pairing.peer.label }, pairing };
    this.pairings.set(id, entry);
    pairing.once('paired', ({ key, label }) => {
      this.pairings.delete(id);
      const known = this.state.paired.find((p) => p.key === key);
      if (known) known.label = label || known.label;
      else this.state.paired.push({ key, label: label || 'A computer', pairedAt: this.now() });
      this.#write();
      // Paired once is enough: this computer stops waiting.
      if (direction === 'in') this.stopWaiting();
      this.emit('paired', { key, label });
      this.emit('changed');
    });
    pairing.once('failed', (reason) => {
      this.pairings.delete(id);
      this.emit('pairing-failed', { id, reason });
      this.emit('changed');
    });
    this.emit('changed');
    return { id, code: entry.code, peer: entry.peer, direction };
  }

  // ── links ──────────────────────────────────────────────────────────────────
  /** Who takes the links that arrive for this app: handler(link, firstMessage). */
  register(app, handler) {
    if (!APP.test(app)) throw new Error(`Not an app name: ${app}`);
    this.handlers.set(app, handler);
  }

  /** Open a link to a paired computer for one app; its first message names the app. */
  async open(peerId, key, app, first = {}) {
    if (!this.isPaired(key)) throw new Error('That computer is not paired with this one.');
    const link = await this.links.open(peerId, { key });
    this.#keep(link, app, false);
    link.send({ ...first, app });
    return link;
  }

  #incoming(link) {
    const timer = setTimeout(() => link.close('Nothing said what this link is for.'), FIRST_MESSAGE_MS);
    timer.unref?.();
    link.once('close', () => clearTimeout(timer));
    link.once('message', (first) => {
      clearTimeout(timer);
      const app = String(first?.app ?? '');
      const handler = this.handlers.get(app);
      if (!handler) return link.close('This computer does not take that.');
      if (app === 'control' && !this.allowsControl()) return link.close('This computer does not let others control it. Turn it on there, in Computers.');
      this.#keep(link, app, true);
      try {
        handler(link, first);
      } catch (error) {
        this.log(`links: ${app}: ${error.message}`);
        link.close('Something went wrong on that computer.');
      }
    });
  }

  #keep(link, app, incoming) {
    const entry = { link, app, incoming, at: this.now() };
    this.live.set(link.ch, entry);
    link.once('close', () => {
      this.live.delete(link.ch);
      this.emit('changed');
    });
    this.emit('changed');
  }

  // ── for the page ───────────────────────────────────────────────────────────
  status() {
    const peers = this.links.peers();
    const online = new Map(peers.filter((p) => p.linkKey).map((p) => [p.linkKey, p]));
    return {
      key: this.key,
      allowControl: this.allowsControl(),
      waiting: this.pairingUntil > this.now() ? this.pairingUntil : 0,
      paired: this.state.paired.map((p) => {
        const peer = online.get(p.key);
        return { key: p.key, label: p.label, pairedAt: p.pairedAt, online: Boolean(peer), peerId: peer?.id ?? null, presence: peer?.presence ?? null };
      }),
      // Connected and signed in as the same person, but not paired yet.
      unpaired: peers.filter((p) => !this.isPaired(p.linkKey)).map((p) => ({ peerId: p.id, label: p.label, presence: p.presence })),
      pairings: [...this.pairings.values()].map(({ id, direction, code, peer }) => ({ id, direction, code, peer })),
      links: [...this.live.values()].map(({ link, app, incoming, at }) => ({ ch: link.ch, app, incoming, at, label: link.peer.label, key: link.peer.key })),
    };
  }

  // ── on disk ────────────────────────────────────────────────────────────────
  #read() {
    try {
      const held = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        allowControl: held.allowControl === true,
        paired: (Array.isArray(held.paired) ? held.paired : [])
          .filter((p) => /^[A-Za-z0-9_-]{43}$/.test(String(p?.key ?? '')))
          .map((p) => ({ key: p.key, label: String(p.label ?? '').slice(0, 60) || 'A computer', pairedAt: Number(p.pairedAt) || 0 })),
      };
    } catch {
      return { allowControl: false, paired: [] };
    }
  }

  #write() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      this.log(`links: could not save ${this.file}: ${error.message}`);
    }
  }
}

module.exports = { DeviceLinksService, PAIRING_WINDOW_MS };
