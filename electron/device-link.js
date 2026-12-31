'use strict';

/**
 * Links between one person's own computers, through the company's server,
 * encrypted end to end.
 *
 * The server only passes strings between two devices of the same person
 * (see the relay in smart-terminal-team). What makes a link safe is here:
 *
 * - Every computer has its own key pair (X25519), kept in its user data. The
 *   public half is its link key.
 * - Two computers pair once, with the person in front of both: each shows a
 *   six-digit code and they say it matches on both. The code is drawn from
 *   both keys and from two random values, one committed to before the other
 *   is seen, so a server in the middle gets a single one-in-a-million guess,
 *   and a wrong guess shows as codes that do not match.
 * - Every link after that starts with a handshake that mixes both paired keys
 *   with fresh ones (X25519 three ways, HKDF-SHA256): only the two paired
 *   computers can finish it, and what one link sent cannot be read later even
 *   with the keys. Then every message is sealed with AES-256-GCM, a key per
 *   direction and a counter per message, so nothing can be read, changed,
 *   replayed or reordered on the way.
 *
 * The server's word is never taken for who a computer is: the key a link
 * must reach is the one stored when the two paired, given by the caller.
 *
 * Relay messages in (handle): welcome, peers, policy, link, link-opening,
 * link-error, link-accepted, link-data, link-ended. Out (send): link-open,
 * link-accept, link-refuse, link-data, link-close.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

/** The most plain text one relay frame carries: sealed and in base64url it stays under the server's 768 KB. */
const CHUNK = 512 * 1024;
/** A message pieced together from chunks may not grow past this. */
const MAX_MESSAGE = 64 * 1024 * 1024;
/**
 * How much may be on the way, sent and not yet said received: the other side
 * says how far it has read, and nothing more goes until it has. Sealed and in
 * base64url it stays well under what the server lets fall behind (8 MB).
 */
const WINDOW = 4 * 1024 * 1024;
/** The reader says how far it got at least this often, and at the end of every message. */
const ACK_EVERY = 1024 * 1024;
const MORE = 0;
const LAST = 1;
const ACK = 2;
const HANDSHAKE_MS = 20_000;
/** How long the person has to compare the codes and say yes. */
const PAIR_MS = 3 * 60_000;
const KEY = /^[A-Za-z0-9_-]{43}$/;

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (text) => Buffer.from(String(text ?? ''), 'base64url');
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();

// ── keys ──────────────────────────────────────────────────────────────────────
function newKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  return { privateKey, publicKey: publicKey.export({ format: 'jwk' }).x };
}

const publicKeyOf = (raw) => crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw }, format: 'jwk' });

function dh(privateKey, rawPublic) {
  return crypto.diffieHellman({ privateKey, publicKey: publicKeyOf(rawPublic) });
}

/**
 * This computer's own key pair, made the first time and kept in `file`
 * (readable only by this user).
 */
function loadIdentity(file) {
  try {
    const held = JSON.parse(fs.readFileSync(file, 'utf8'));
    const privateKey = crypto.createPrivateKey({ key: unb64(held.private), format: 'der', type: 'pkcs8' });
    const publicKey = crypto.createPublicKey(privateKey).export({ format: 'jwk' }).x;
    if (publicKey === held.public) return { privateKey, publicKey };
  } catch { /* none yet, or unreadable: a new one */ }
  const made = newKeyPair();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ public: made.publicKey, private: b64(made.privateKey.export({ format: 'der', type: 'pkcs8' })) }), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return made;
}

/** Six digits both screens show while pairing; the same on both only if nobody stood in between. */
function pairingCode(opener, answerer, openerNonce, answererNonce) {
  const h = sha256('smart-terminal pair v1', unb64(opener), unb64(answerer), unb64(openerNonce), unb64(answererNonce));
  return String(h.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

/** Both directions' keys, from the three exchanges, bound to this link and to every key in it. */
function sessionKeys({ ch, opener, answerer, openerEphemeral, answererEphemeral, secrets }) {
  const salt = sha256('smart-terminal link v1', Buffer.from(String(ch)), unb64(opener), unb64(answerer), unb64(openerEphemeral), unb64(answererEphemeral));
  const okm = Buffer.from(crypto.hkdfSync('sha256', Buffer.concat(secrets), salt, 'keys', 64));
  return { openerToAnswerer: okm.subarray(0, 32), answererToOpener: okm.subarray(32) };
}

// ── sealing ───────────────────────────────────────────────────────────────────
/** One direction of a link: its key, and the count of what went that way. */
class Seal {
  constructor(key, ch) {
    this.key = key;
    this.aad = Buffer.from(String(ch));
    this.count = 0n;
  }

  #nonce() {
    const n = Buffer.alloc(12);
    n.writeBigUInt64BE(this.count, 4);
    this.count += 1n;
    return n;
  }

  /** kind: LAST (or true) for the final piece of a message, MORE (or false) for one with more to come, ACK for how far the reader got. */
  seal(plain, kind) {
    const flag = kind === true ? LAST : kind === false ? MORE : kind;
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, this.#nonce());
    cipher.setAAD(this.aad);
    const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from([flag]), plain])), cipher.final(), cipher.getAuthTag()]);
    return b64(body);
  }

  /** The piece and whether it is the last, or throws: changed, replayed, reordered or not for this link. */
  open(text) {
    const body = unb64(text);
    if (body.length < 17) throw new Error('Too short.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, this.#nonce());
    decipher.setAAD(this.aad);
    decipher.setAuthTag(body.subarray(body.length - 16));
    const plain = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
    return { flag: plain[0], last: plain[0] === LAST, piece: plain.subarray(1) };
  }
}

// ── a link ────────────────────────────────────────────────────────────────────
/**
 * One open link to another of the person's computers. `send` takes anything
 * JSON; 'message' gives it back on the other side. 'close' when it ends,
 * from either side, with the reason.
 */
class Link extends EventEmitter {
  constructor({ ch, peer, out, inn, relaySend }) {
    super();
    Object.assign(this, { ch, peer, out, inn, relaySend });
    this.open = true;
    this.parts = [];
    this.partsSize = 0;
    /** Pieces waiting for room on the way: [{ piece, kind }]. */
    this.queue = [];
    this.queuedBytes = 0;
    /** Bytes sent so far, and how many of them the other side said it read. */
    this.sentBytes = 0;
    this.ackedBytes = 0;
    /** Bytes read so far, and how far this side last said it got. */
    this.readBytes = 0;
    this.toldBytes = 0;
  }

  /** What is waiting to be sent, in bytes: 'drain' when it is back to nothing. */
  get queued() {
    return this.queuedBytes;
  }

  /**
   * Anything JSON, in order, however large (up to 64 MB): it goes in pieces,
   * as fast as the other side reads. False once the link has closed.
   */
  send(value) {
    if (!this.open) return false;
    const whole = Buffer.from(JSON.stringify(value ?? null), 'utf8');
    let at = 0;
    do {
      const piece = whole.subarray(at, at + CHUNK);
      at += CHUNK;
      this.queue.push({ piece, kind: at >= whole.length ? LAST : MORE });
      this.queuedBytes += piece.length;
    } while (at < whole.length);
    this.#pump();
    return true;
  }

  #pump() {
    while (this.open && this.queue.length) {
      const next = this.queue[0];
      // One piece always goes, so a piece bigger than the window cannot stall it.
      const onTheWay = this.sentBytes - this.ackedBytes;
      if (onTheWay > 0 && onTheWay + next.piece.length > WINDOW) return;
      this.queue.shift();
      this.queuedBytes -= next.piece.length;
      this.sentBytes += next.piece.length;
      this.relaySend({ t: 'link-data', ch: this.ch, data: this.out.seal(next.piece, next.kind) });
    }
    if (this.open && !this.queue.length) this.emit('drain');
  }

  close(reason = 'Closed.') {
    if (!this.open) return;
    this.relaySend({ t: 'link-close', ch: this.ch, reason });
    this.ended(reason);
  }

  /** @internal from the manager */
  received(data) {
    let opened;
    try {
      opened = this.inn.open(data);
    } catch {
      return this.close('Something that was not from the other computer arrived.');
    }
    if (opened.flag === ACK) {
      if (opened.piece.length !== 8) return this.close('Something that was not from the other computer arrived.');
      const read = Number(opened.piece.readBigUInt64BE(0));
      if (read > this.sentBytes || read < this.ackedBytes) return this.close('Something that was not from the other computer arrived.');
      this.ackedBytes = read;
      return this.#pump();
    }
    if (opened.flag !== MORE && opened.flag !== LAST) return this.close('Something that was not from the other computer arrived.');
    this.readBytes += opened.piece.length;
    if (opened.last || this.readBytes - this.toldBytes >= ACK_EVERY) this.#ack();
    this.parts.push(opened.piece);
    this.partsSize += opened.piece.length;
    if (this.partsSize > MAX_MESSAGE) return this.close('A message was too large.');
    if (!opened.last) return;
    const whole = Buffer.concat(this.parts);
    this.parts = [];
    this.partsSize = 0;
    let value;
    try { value = JSON.parse(whole.toString('utf8')); } catch { return this.close('A message could not be read.'); }
    this.emit('message', value);
  }

  #ack() {
    if (!this.open) return;
    this.toldBytes = this.readBytes;
    const n = Buffer.alloc(8);
    n.writeBigUInt64BE(BigInt(this.readBytes), 0);
    this.relaySend({ t: 'link-data', ch: this.ch, data: this.out.seal(n, ACK) });
  }

  /** @internal */
  ended(reason) {
    if (!this.open) return;
    this.open = false;
    this.queue = [];
    this.queuedBytes = 0;
    this.emit('close', reason);
  }
}

// ── pairing ───────────────────────────────────────────────────────────────────
/**
 * Two computers being paired. 'code' gives the six digits to show; the
 * person compares them and calls confirm() (or cancel()) on each side.
 * 'paired' with the other's { key, label } once both said yes; 'failed'
 * with a reason otherwise.
 */
class Pairing extends EventEmitter {
  constructor({ peer, relaySend, ch = null }) {
    super();
    Object.assign(this, { peer, relaySend, ch });
    this.code = null;
    this.mine = false;
    this.theirs = false;
    this.done = false;
    this.timer = setTimeout(() => this.fail('Nobody confirmed the code in time.'), PAIR_MS);
    this.timer.unref?.();
  }

  confirm() {
    if (this.done || !this.code || this.mine) return;
    this.mine = true;
    this.#say({ hs: 'pair-ok' });
    this.#finish();
  }

  cancel(reason = 'Pairing was cancelled.') {
    if (this.done) return;
    this.#say({ hs: 'pair-no', reason });
    this.fail(reason);
  }

  #say(value) {
    if (this.ch) this.relaySend({ t: 'link-data', ch: this.ch, data: JSON.stringify(value) });
  }

  /** @internal */
  theyConfirmed() {
    this.theirs = true;
    this.#finish();
  }

  #finish() {
    if (!this.mine || !this.theirs || this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    this.emit('paired', { key: this.peer.key, label: this.peer.label });
    if (this.ch) this.relaySend({ t: 'link-close', ch: this.ch, reason: 'Paired.' });
  }

  /** @internal */
  fail(reason) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    if (this.ch) this.relaySend({ t: 'link-close', ch: this.ch, reason });
    this.emit('failed', reason);
  }
}

// ── the manager ───────────────────────────────────────────────────────────────
/**
 * @param identity   { publicKey, privateKey } — loadIdentity()
 * @param send       (relayMessage) => void — out through the relay socket
 * @param accepts    (key, peer) => boolean — whether a link from this paired key may open here
 * @param pairingOpen () => boolean — whether this computer is waiting to be paired right now
 *
 * Events: 'peers' (list), 'link' (Link, opened to here by a paired computer),
 * 'pairing' (Pairing, asked of this computer while it waits to be paired).
 */
class DeviceLinks extends EventEmitter {
  constructor({ identity, send, accepts = () => false, pairingOpen = () => false, log = () => {} }) {
    super();
    Object.assign(this, { identity, relaySend: send, accepts, pairingOpen, log });
    this.peerList = [];
    this.allowed = true;
    /** ref → { resolve, reject, mode, key, timer } — asked for, waiting for the server's ch. */
    this.asking = new Map();
    /** ch → state of a link being set up or open */
    this.chans = new Map();
    this.refs = 0;
  }

  get key() {
    return this.identity.publicKey;
  }

  peers() {
    return this.allowed ? this.peerList : [];
  }

  /** Feed every relay message here; those that are not about links are ignored. */
  handle(m) {
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'welcome' || m.t === 'policy') {
      if (m.deviceLinks !== undefined) this.allowed = m.deviceLinks !== false;
      if (Array.isArray(m.peers)) this.#peers(m.peers);
      if (!this.allowed) this.#endAll('Your company has turned off links between computers.');
      return;
    }
    if (m.t === 'gone') return this.disconnected();
    if (m.t === 'peers') return this.#peers(Array.isArray(m.list) ? m.list : []);
    if (m.t === 'link-opening' || m.t === 'link-error') {
      const a = this.asking.get(String(m.ref ?? ''));
      if (!a) return;
      this.asking.delete(m.ref);
      if (m.t === 'link-error') {
        clearTimeout(a.timer);
        return a.reject(new Error(String(m.error ?? 'The link could not be opened.')));
      }
      this.chans.set(m.ch, { ch: m.ch, opener: true, state: 'waiting', ...a });
      return;
    }
    if (m.t === 'link') return this.#asked(m);
    const c = this.chans.get(String(m.ch ?? ''));
    if (!c) return;
    if (m.t === 'link-accepted' && c.opener && c.state === 'waiting') return this.#start(c);
    if (m.t === 'link-ended') return this.#ended(c, String(m.reason ?? 'The link ended.'));
    if (m.t === 'link-data' && typeof m.data === 'string') return this.#data(c, m.data);
  }

  /** The relay socket went away: every link with it. */
  disconnected() {
    this.#endAll('The connection to the server was lost.');
    this.peerList = [];
    this.emit('peers', []);
  }

  /**
   * Open a link to one of the person's computers, already paired: `key` is
   * the key stored when they paired. Resolves with the Link once the other
   * proved it holds that key.
   */
  open(peerId, { key, timeoutMs = HANDSHAKE_MS } = {}) {
    if (!KEY.test(String(key ?? ''))) return Promise.reject(new Error('That computer is not paired.'));
    return this.#ask(peerId, { mode: 'link', key, timeoutMs });
  }

  /** Start pairing with one of the person's computers. Resolves with the Pairing once the codes are ready. */
  pair(peerId, { timeoutMs = HANDSHAKE_MS } = {}) {
    return this.#ask(peerId, { mode: 'pair', timeoutMs });
  }

  #ask(peerId, { mode, key = null, timeoutMs }) {
    if (!this.allowed) return Promise.reject(new Error('Your company has turned off links between computers.'));
    return new Promise((resolve, reject) => {
      const ref = `r${(this.refs += 1)}`;
      const timer = setTimeout(() => {
        this.asking.delete(ref);
        const c = [...this.chans.values()].find((x) => x.ref === ref);
        if (c) this.#abort(c, 'The other computer did not answer.');
        reject(new Error('The other computer did not answer.'));
      }, timeoutMs);
      timer.unref?.();
      const peer = this.peerList.find((p) => p.id === peerId);
      this.asking.set(ref, { ref, resolve, reject, mode, key, timer, peer: { id: peerId, label: peer?.label ?? '' } });
      this.relaySend({ t: 'link-open', ref, to: peerId });
    });
  }

  #peers(list) {
    this.peerList = list.map((p) => ({ id: String(p.id ?? ''), label: String(p.label ?? ''), since: p.since, presence: p.presence, linkKey: KEY.test(String(p.linkKey ?? '')) ? p.linkKey : '' })).filter((p) => p.id);
    this.emit('peers', this.peers());
  }

  // ── the opener's side ──
  #start(c) {
    c.state = 'hello';
    if (c.mode === 'pair') {
      c.nonce = b64(crypto.randomBytes(32));
      this.#plain(c, { hs: 'pair-1', key: this.key, commit: b64(sha256(unb64(this.key), unb64(c.nonce))) });
      return;
    }
    c.eph = newKeyPair();
    this.#plain(c, { hs: 'link-1', key: this.key, eph: c.eph.publicKey });
  }

  // ── the answerer's side ──
  #asked(m) {
    const from = m.from ?? {};
    const peer = { id: String(from.id ?? ''), label: String(from.label ?? '') };
    if (!this.allowed) return this.relaySend({ t: 'link-refuse', ch: m.ch, error: 'Links between computers are off here.' });
    // A key the server names is only a hint: the handshake decides. A computer nobody paired is turned away early unless pairing is open.
    const hinted = String(from.linkKey ?? '');
    if (!this.pairingOpen() && !(KEY.test(hinted) && this.accepts(hinted, peer))) {
      return this.relaySend({ t: 'link-refuse', ch: m.ch, error: 'This computer does not take links from that one.' });
    }
    const timer = setTimeout(() => this.#abort(this.chans.get(m.ch), 'The other computer did not finish in time.'), HANDSHAKE_MS);
    timer.unref?.();
    this.chans.set(m.ch, { ch: m.ch, opener: false, state: 'hello', peer, timer });
    this.relaySend({ t: 'link-accept', ch: m.ch });
  }

  #data(c, data) {
    if (c.state === 'open') return c.link.received(data);
    if (c.state === 'confirm') {
      // Both sides have one more to say, still in the clear: the frame that proves the keys, or the pairing answer.
      if (c.mode === 'pair' || c.pairing) return this.#pairData(c, data);
      return this.#confirm(c, data);
    }
    let m;
    try { m = JSON.parse(data); } catch { return this.#abort(c, 'The other computer said something unreadable.'); }
    if (!m || typeof m !== 'object') return this.#abort(c, 'The other computer said something unreadable.');
    try {
      if (c.opener) this.#openerStep(c, m);
      else this.#answererStep(c, m);
    } catch (error) {
      this.#abort(c, error.message);
    }
  }

  #openerStep(c, m) {
    if (c.mode === 'link' && m.hs === 'link-2') {
      if (m.key !== c.key) throw new Error('That is not the computer you paired with.');
      if (!KEY.test(String(m.eph ?? ''))) throw new Error('The other computer said something unreadable.');
      const keys = sessionKeys({
        ch: c.ch, opener: this.key, answerer: m.key, openerEphemeral: c.eph.publicKey, answererEphemeral: m.eph,
        secrets: [dh(c.eph.privateKey, m.eph), dh(this.identity.privateKey, m.eph), dh(c.eph.privateKey, m.key)],
      });
      c.out = new Seal(keys.openerToAnswerer, c.ch);
      c.inn = new Seal(keys.answererToOpener, c.ch);
      c.state = 'confirm';
      this.relaySend({ t: 'link-data', ch: c.ch, data: c.out.seal(Buffer.from('ready-opener'), true) });
      return;
    }
    if (c.mode === 'pair' && m.hs === 'pair-2') {
      if (!KEY.test(String(m.key ?? '')) || unb64(m.nonce).length !== 32) throw new Error('The other computer said something unreadable.');
      if (m.key === this.key) throw new Error('That is this computer.');
      c.state = 'confirm';
      const pairing = new Pairing({ peer: { ...c.peer, key: m.key }, relaySend: this.relaySend, ch: c.ch });
      pairing.code = pairingCode(this.key, m.key, c.nonce, m.nonce);
      c.pairing = pairing;
      this.#plain(c, { hs: 'pair-3', nonce: c.nonce });
      clearTimeout(c.timer);
      pairing.once('paired', () => this.chans.delete(c.ch));
      pairing.once('failed', () => this.chans.delete(c.ch));
      c.resolve(pairing);
      pairing.emit('code', pairing.code);
      return;
    }
    throw new Error('The other computer answered out of turn.');
  }

  #answererStep(c, m) {
    if (m.hs === 'link-1') {
      if (!KEY.test(String(m.key ?? '')) || !KEY.test(String(m.eph ?? ''))) throw new Error('The other computer said something unreadable.');
      if (!this.accepts(m.key, c.peer)) throw new Error('This computer does not take links from that one.');
      const eph = newKeyPair();
      const keys = sessionKeys({
        ch: c.ch, opener: m.key, answerer: this.key, openerEphemeral: m.eph, answererEphemeral: eph.publicKey,
        secrets: [dh(eph.privateKey, m.eph), dh(eph.privateKey, m.key), dh(this.identity.privateKey, m.eph)],
      });
      c.mode = 'link';
      c.peer = { ...c.peer, key: m.key };
      c.out = new Seal(keys.answererToOpener, c.ch);
      c.inn = new Seal(keys.openerToAnswerer, c.ch);
      c.state = 'confirm';
      this.#plain(c, { hs: 'link-2', key: this.key, eph: eph.publicKey });
      return;
    }
    if (m.hs === 'pair-1') {
      if (!this.pairingOpen()) throw new Error('This computer is not waiting to be paired.');
      if (!KEY.test(String(m.key ?? '')) || unb64(m.commit).length !== 32) throw new Error('The other computer said something unreadable.');
      if (m.key === this.key) throw new Error('That is this computer.');
      c.mode = 'pair';
      c.peer = { ...c.peer, key: m.key };
      c.commit = m.commit;
      c.nonce = b64(crypto.randomBytes(32));
      c.state = 'reveal';
      this.#plain(c, { hs: 'pair-2', key: this.key, nonce: c.nonce });
      return;
    }
    if (m.hs === 'pair-3' && c.state === 'reveal') {
      // The opener committed to its value before it saw ours: one that does not match the commitment is somebody in between.
      if (!crypto.timingSafeEqual(sha256(unb64(c.peer.key), unb64(m.nonce)), unb64(c.commit))) throw new Error('The pairing was tampered with on the way.');
      c.state = 'confirm';
      clearTimeout(c.timer);
      const pairing = new Pairing({ peer: c.peer, relaySend: this.relaySend, ch: c.ch });
      pairing.code = pairingCode(c.peer.key, this.key, m.nonce, c.nonce);
      c.pairing = pairing;
      pairing.once('paired', () => this.chans.delete(c.ch));
      pairing.once('failed', () => this.chans.delete(c.ch));
      this.emit('pairing', pairing);
      pairing.emit('code', pairing.code);
      return;
    }
    throw new Error('The other computer spoke out of turn.');
  }

  #pairData(c, data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m?.hs === 'pair-ok') c.pairing?.theyConfirmed();
    else if (m?.hs === 'pair-no') c.pairing?.fail(String(m.reason ?? 'The other computer said no.').slice(0, 200));
  }

  #confirm(c, data) {
    let opened;
    try { opened = c.inn.open(data); } catch { return this.#abort(c, 'That is not the computer you paired with.'); }
    const expect = c.opener ? 'ready-answerer' : 'ready-opener';
    if (opened.piece.toString() !== expect) return this.#abort(c, 'That is not the computer you paired with.');
    if (!c.opener) this.relaySend({ t: 'link-data', ch: c.ch, data: c.out.seal(Buffer.from('ready-answerer'), true) });
    clearTimeout(c.timer);
    c.state = 'open';
    c.link = new Link({ ch: c.ch, peer: c.peer, out: c.out, inn: c.inn, relaySend: this.relaySend });
    c.link.once('close', () => this.chans.delete(c.ch));
    if (c.opener) c.resolve(c.link);
    else this.emit('link', c.link);
  }

  #plain(c, value) {
    this.relaySend({ t: 'link-data', ch: c.ch, data: JSON.stringify(value) });
  }

  #abort(c, reason) {
    if (!c) return;
    this.log(`link: ${reason}`);
    this.relaySend({ t: 'link-close', ch: c.ch, reason });
    this.#ended(c, reason);
  }

  #ended(c, reason) {
    this.chans.delete(c.ch);
    clearTimeout(c.timer);
    if (c.link) return c.link.ended(reason);
    if (c.pairing) return c.pairing.fail(reason);
    if (c.opener) c.reject?.(new Error(reason));
  }

  #endAll(reason) {
    for (const c of [...this.chans.values()]) this.#ended(c, reason);
    for (const a of this.asking.values()) {
      clearTimeout(a.timer);
      a.reject(new Error(reason));
    }
    this.asking.clear();
  }
}

module.exports = { DeviceLinks, Link, Pairing, loadIdentity, pairingCode, sessionKeys, Seal, CHUNK, WINDOW };
