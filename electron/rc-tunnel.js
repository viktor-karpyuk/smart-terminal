'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

/**
 * Remote Control over the internet: a pipe between two Smart Terminals on
 * different networks, through the company's server.
 *
 * Inside the network the app connects straight to a computer. Across the
 * internet neither side can reach the other — each is behind a router — so
 * both connect *out*, to a relay on the company's server, and it joins them.
 * To everything else in the app nothing changes: on the side of the person
 * helping, this opens a port on this computer that behaves exactly like the
 * other computer's screen-sharing port, and the usual connection is made to it.
 *
 * The relay is not trusted with what crosses it. The code two people share
 * has two halves: a room, which the relay is told, and a secret, which it
 * never is. Both apps make their keys from the secret, and every byte between
 * them is encrypted and authenticated before it leaves — the relay passes on
 * what it cannot read, and cannot alter without being caught. A code typed
 * wrong, or guessed, fails at the first message instead of connecting.
 *
 * Nothing new is invented for that: HKDF-SHA256 to make the keys, AES-256-GCM
 * for each record, a counter for the nonce. The secret has about a hundred
 * bits in it, which is why a code is something to paste, not to read aloud.
 */

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const ROOM_LENGTH = 16;
const SECRET_LENGTH = 20;
/** Bytes of the screen in one record. The relay takes messages up to a megabyte; this is well inside it. */
const CHUNK = 60 * 1024;
/** Bytes waiting to go out before the local side is asked to stop reading. */
const HIGH_WATER = 4 * 1024 * 1024;

const RECORD = { confirm: 0x10, info: 0x11, open: 0x20, data: 0x21, close: 0x22 };

class TunnelError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function letters(length, random = crypto.randomBytes) {
  let out = '';
  while (out.length < length) {
    for (const byte of random(64)) {
      // Bytes past the last whole multiple are skipped, so every letter is as likely as any other.
      if (byte >= Math.floor(256 / ALPHABET.length) * ALPHABET.length) continue;
      out += ALPHABET[byte % ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** The half of a code the relay never sees. */
const makeSecret = (random) => letters(SECRET_LENGTH, random);

/**
 * A code, as it is handed over: where the relay is, the room, and the secret.
 * `team.example.com/abcd…#efgh…` — the part after `#` is this side's alone.
 */
function writeCode(server, room, secret) {
  const url = new URL(server);
  const plain = url.protocol === 'http:' ? 'http://' : '';
  return `${plain}${url.host}/${room}#${secret}`;
}

/** A code somebody pasted, checked. Throws with a sentence when it is not one. */
function readCode(text) {
  const given = String(text ?? '').trim().replace(/^st-rc:\/\//i, '').replace(/\s+/g, '');
  const found = /^(https?:\/\/)?([a-z0-9.-]+(?::\d{1,5})?)\/([a-z0-9]+)#([a-z0-9]+)$/i.exec(given);
  if (!found) throw new TunnelError('code', 'That is not a support code. It looks like team.example.com/…#… — paste all of it.');
  const [, scheme, host, room, secret] = found;
  if (room.length !== ROOM_LENGTH || secret.length !== SECRET_LENGTH) throw new TunnelError('code', 'That support code is not complete. Paste all of it.');
  // Encrypted to the relay unless somebody is trying this on their own computer.
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  if (scheme?.toLowerCase() === 'http://' && !local) throw new TunnelError('code', 'A support code names a server reached securely. This one does not.');
  return { server: `${scheme?.toLowerCase() === 'http://' ? 'http' : 'https'}://${host.toLowerCase()}`, room: room.toLowerCase(), secret: secret.toLowerCase() };
}

/** The relay's address for one side of a room. */
function relayUrl(server, role, room) {
  const url = new URL(server);
  return `${url.protocol === 'http:' ? 'ws' : 'wss'}://${url.host}/api/rc/${role === 'host' ? 'host' : 'viewer'}?room=${encodeURIComponent(room)}`;
}

/**
 * The encryption between the two apps.
 *
 * Each says hello with a random number; the keys come from the secret and
 * both numbers, one key for each direction, so a session's keys are its own
 * and nothing recorded from one can be played into another.
 */
class SecureChannel {
  constructor(role, secret, random = crypto.randomBytes) {
    this.role = role === 'host' ? 'host' : 'viewer';
    this.secret = Buffer.from(String(secret), 'utf8');
    this.mine = Buffer.from(random(16));
    this.sendKey = null;
    this.receiveKey = null;
    this.sent = 0n;
    this.received = 0n;
  }

  hello() {
    return Buffer.concat([Buffer.from([1, this.role === 'host' ? 1 : 2]), this.mine]);
  }

  /** The other side's hello: from here on both can encrypt. */
  greet(message) {
    if (message.length !== 18 || message[0] !== 1) throw new TunnelError('protocol', 'The other side speaks a version of this that this app does not.');
    const theirs = message[1] === 1 ? 'host' : 'viewer';
    if (theirs === this.role) throw new TunnelError('protocol', 'Both sides of this code are the same kind: one has to be the computer being helped.');
    const nonce = message.subarray(2);
    const salt = this.role === 'host' ? Buffer.concat([this.mine, nonce]) : Buffer.concat([nonce, this.mine]);
    const key = (info) => Buffer.from(crypto.hkdfSync('sha256', this.secret, salt, Buffer.from(`smart-terminal remote control v1 ${info}`), 32));
    const down = key('host to viewer');
    const up = key('viewer to host');
    this.sendKey = this.role === 'host' ? down : up;
    this.receiveKey = this.role === 'host' ? up : down;
  }

  get ready() {
    return this.sendKey !== null;
  }

  #nonce(counter) {
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(counter, 4);
    return nonce;
  }

  seal(type, payload = Buffer.alloc(0)) {
    const cipher = crypto.createCipheriv('aes-256-gcm', this.sendKey, this.#nonce(this.sent));
    this.sent += 1n;
    return Buffer.concat([cipher.update(Buffer.from([type])), cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
  }

  /** One record, or a refusal: anything altered, replayed, out of order or made with another secret does not open. */
  open(message) {
    if (message.length < 17) throw new TunnelError('code', 'The two sides do not have the same code.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.receiveKey, this.#nonce(this.received));
    decipher.setAuthTag(message.subarray(message.length - 16));
    let plain;
    try {
      plain = Buffer.concat([decipher.update(message.subarray(0, message.length - 16)), decipher.final()]);
    } catch {
      throw new TunnelError('code', 'The two sides do not have the same code.');
    }
    this.received += 1n;
    return { type: plain[0], payload: plain.subarray(1) };
  }
}

/** A WebSocket to the relay, as the three things a tunnel does with one. */
function openWebSocket(url) {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const wire = {
    onOpen: () => {}, onText: () => {}, onBinary: () => {}, onClose: () => {},
    send: (data) => { if (socket.readyState === 1) socket.send(data); },
    close: () => { try { socket.close(); } catch { /* already closed */ } },
    get waiting() { return socket.bufferedAmount; },
  };
  socket.onopen = () => wire.onOpen();
  socket.onmessage = (event) => {
    if (typeof event.data === 'string') wire.onText(event.data);
    else wire.onBinary(Buffer.from(event.data));
  };
  let closed = false;
  const gone = (code) => { if (!closed) { closed = true; wire.onClose(code); } };
  socket.onclose = (event) => gone(event.code);
  socket.onerror = () => gone(1006);
  return wire;
}

/** Why a session ended, in words, from the relay's own reasons. */
function endedBecause(code, paired) {
  // Gone before either had proved anything: that is what a code that does not match looks like from the side that was slower to notice.
  if (code === 4000 && !paired) return new TunnelError('code', 'The two sides do not have the same code, or the other side gave up before the session began.');
  if (code === 4000) return new TunnelError('left', 'The other side closed the session.');
  if (code === 4001) return new TunnelError('auth', 'This app is not signed in to the company\'s server any more. Sign in again.');
  if (code === 4002) return new TunnelError('expired', paired ? 'The session was closed after being left unused.' : 'Nobody joined in time. Make a new code.');
  if (!paired && (code === 1006 || code === 1002 || code === 1005)) return new TunnelError('code', 'That code is not valid any more, or the server could not be reached. Ask for a new one.');
  return new TunnelError('network', 'The connection to the server was lost.');
}

/**
 * One end of a session.
 *
 * `role: 'host'` is the computer being helped: it is given `target`, the port
 * on this computer its screen is shared on, and `info`, what the other side
 * needs to know to use it. `role: 'viewer'` is the person helping: it is
 * given its `token` for the relay, and ends up with a port on this computer
 * that is the other one's screen.
 *
 * `on.paired()` when the other side arrived and proved it has the same code;
 * `on.ready({ port, info })` for a viewer, when there is something to connect
 * to; `on.ended(error | null)` once, however it ends.
 */
class Tunnel {
  constructor({ role, server, room, secret, token = '', target = null, info = {}, on = {}, connect = openWebSocket, dial = (port) => net.connect({ host: '127.0.0.1', port }), listen = () => net.createServer(), random = crypto.randomBytes }) {
    this.role = role === 'host' ? 'host' : 'viewer';
    this.url = relayUrl(server, this.role, room);
    this.token = token;
    this.target = target;
    this.info = info;
    this.on = on;
    this.connect = connect;
    this.dial = dial;
    this.listen = listen;
    this.channel = new SecureChannel(this.role, secret, random);
    this.wire = null;
    this.paired = false;
    this.confirmed = false;
    this.over = false;
    /** The one connection being carried: the local screen-sharing socket on a host, the app's own on a viewer. */
    this.stream = null;
    this.server = null;
    this.drain = null;
  }

  start() {
    const wire = this.connect(this.url);
    this.wire = wire;
    wire.onOpen = () => { if (this.role === 'viewer') wire.send(JSON.stringify({ t: 'hello', token: this.token })); };
    wire.onText = (text) => {
      let message = null;
      try { message = JSON.parse(text); } catch { message = null; }
      // The relay's one word that matters: both sides are here. Each then says hello to the other, through it.
      if (message?.t === 'paired' && !this.paired) {
        this.paired = true;
        wire.send(this.channel.hello());
      }
    };
    wire.onBinary = (data) => {
      try {
        this.#received(data);
      } catch (error) {
        this.#end(error instanceof TunnelError ? error : new TunnelError('protocol', String(error?.message ?? error)));
      }
    };
    wire.onClose = (code) => this.#end(this.over ? null : endedBecause(code, this.confirmed));
    return this;
  }

  stop() {
    this.#end(null);
  }

  #send(type, payload) {
    if (!this.over && this.channel.ready) this.wire.send(this.channel.seal(type, payload));
  }

  #received(data) {
    if (!this.channel.ready) {
      this.channel.greet(data);
      // Proof, both ways, that the two have the same secret — before anything about either computer is said.
      this.#send(RECORD.confirm, Buffer.from('ok'));
      return;
    }
    const { type, payload } = this.channel.open(data);
    if (type === RECORD.confirm) {
      if (this.confirmed) return;
      this.confirmed = true;
      this.on.paired?.();
      if (this.role === 'host') this.#send(RECORD.info, Buffer.from(JSON.stringify(this.info), 'utf8'));
      return;
    }
    if (!this.confirmed) throw new TunnelError('protocol', 'The other side spoke out of turn.');
    if (type === RECORD.info && this.role === 'viewer') return this.#serve(JSON.parse(payload.toString('utf8')));
    if (type === RECORD.open && this.role === 'host') return this.#dialTarget();
    if (type === RECORD.data) { this.stream?.write(payload); return; }
    if (type === RECORD.close) this.#drop(false);
  }

  /** What a local socket says goes across, in pieces; and it is told to wait when the way out is full. */
  #carry(socket) {
    this.stream = socket;
    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => {
      if (this.stream !== socket) return;
      for (let at = 0; at < chunk.length; at += CHUNK) this.#send(RECORD.data, chunk.subarray(at, at + CHUNK));
      if (this.wire.waiting > HIGH_WATER && !this.drain) {
        socket.pause();
        this.drain = setInterval(() => {
          if (this.over || this.stream !== socket || this.wire.waiting < HIGH_WATER / 4) {
            clearInterval(this.drain);
            this.drain = null;
            if (this.stream === socket) socket.resume();
          }
        }, 20);
        this.drain.unref?.();
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => { if (this.stream === socket) this.#drop(true); });
  }

  /** The connection being carried is over at one end: the other is told, and may start another. */
  #drop(tell) {
    const socket = this.stream;
    this.stream = null;
    clearInterval(this.drain);
    this.drain = null;
    if (!socket) return;
    if (tell) this.#send(RECORD.close);
    socket.destroy();
  }

  /** Host: the other side opened a connection, so one is opened to this computer's own screen sharing. */
  #dialTarget() {
    this.#drop(false);
    this.#carry(this.dial(this.target));
  }

  /** Viewer: a port on this computer that is the other computer's screen. */
  #serve(info) {
    if (this.server) return;
    const server = this.listen();
    this.server = server;
    server.on('connection', (socket) => {
      // One at a time: the app's own connection. Anything else knocking on this port is turned away.
      if (this.stream || this.over) return socket.destroy();
      this.#send(RECORD.open);
      this.#carry(socket);
    });
    server.on('error', (error) => this.#end(new TunnelError('network', `A local port could not be opened: ${error?.message ?? error}`)));
    // This computer only: the port is the other one's screen, and nobody else on this network is offered it.
    server.listen(0, '127.0.0.1', () => {
      if (this.over) return;
      this.on.ready?.({ port: server.address().port, info: info && typeof info === 'object' ? info : {} });
    });
  }

  #end(error) {
    if (this.over) return;
    this.over = true;
    this.#drop(false);
    try { this.server?.close(); } catch { /* already closed */ }
    this.wire?.close();
    this.on.ended?.(error ?? null);
  }
}

module.exports = { Tunnel, SecureChannel, TunnelError, makeSecret, writeCode, readCode, relayUrl, RECORD, CHUNK, ROOM_LENGTH, SECRET_LENGTH };
