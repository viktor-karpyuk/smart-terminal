'use strict';

/**
 * A VNC server that is not one, for the Remote Control tests.
 *
 * Two ends of a wire in memory, and a server on the far one that says what a
 * real one says: a version, the ways of signing in, a screen. What the client
 * writes is kept, message by message, so a test can ask what was sent.
 */

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');

const { Reader, vncResponse, modPow } = require('../electron/rc-rfb');

/** Both ends of a connection. `chunk` cuts what the server says into pieces that small, as a slow network would. */
function wire({ chunk = 0 } = {}) {
  const client = new EventEmitter();
  const server = new EventEmitter();
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    setImmediate(() => {
      client.emit('close');
      server.emit('close');
    });
  };
  client.destroyed = false;
  client.write = (bytes) => { if (open) server.emit('data', Buffer.from(bytes)); };
  client.destroy = () => { client.destroyed = true; close(); };
  client.setNoDelay = () => {};
  server.write = (bytes) => {
    if (!open) return;
    const all = Buffer.from(bytes);
    if (!chunk) return setImmediate(() => open && client.emit('data', all));
    for (let at = 0; at < all.length; at += chunk) {
      const part = all.subarray(at, at + chunk);
      setImmediate(() => open && client.emit('data', part));
    }
  };
  server.destroy = close;
  return { client, server };
}

const big = (buffer) => BigInt(`0x${buffer.toString('hex') || '0'}`);
const bytesOf = (value, length) => Buffer.from(value.toString(16).padStart(length * 2, '0').slice(-length * 2), 'hex');

function u16(...values) {
  const out = Buffer.alloc(values.length * 2);
  values.forEach((value, at) => out.writeUInt16BE(value, at * 2));
  return out;
}
function u32(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}
function s32(value) {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value);
  return out;
}

/** The head of one rectangle in an update. */
const rectHead = (x, y, width, height, encoding) => Buffer.concat([u16(x, y, width, height), s32(encoding)]);
/** An update carrying these rectangles, each already a head and a body. */
const update = (...rects) => Buffer.concat([Buffer.from([0, 0]), u16(rects.length), ...rects]);

/**
 * The server's side of the conversation.
 *
 * `security` is the list of ways in it offers: 1 none, 2 a VNC password, 30 a
 * Mac's own accounts. `received` fills with what the client said once it is in.
 */
function fakeServer(socket, { version = '003.008', security = [1], password = '', username = '', width = 8, height = 6, name = 'fake desk', prime = null } = {}) {
  const reader = new Reader();
  socket.on('data', (data) => reader.push(data));
  socket.on('close', () => reader.fail(new Error('closed')));
  const received = [];
  const waiting = [];
  const got = (message) => {
    received.push(message);
    for (const one of [...waiting]) {
      if (one.pick(message)) {
        waiting.splice(waiting.indexOf(one), 1);
        one.resolve(message);
      }
    }
  };
  const state = { chosen: null, format: null, encodings: [], shared: null, credentials: null };

  const run = (async () => {
    socket.write(`RFB ${version}\n`);
    const said = (await reader.read(12)).toString('latin1');
    state.version = said.trim();
    const old = said.includes('003.003');
    if (old) socket.write(u32(security[0]));
    else {
      socket.write(Buffer.from([security.length, ...security]));
      if (!security.length) return socket.write(Buffer.concat([u32(11), Buffer.from('not for you')]));
    }
    state.chosen = old ? security[0] : (await reader.read(1))[0];
    let fine = true;
    if (state.chosen === 2) {
      const challenge = crypto.randomBytes(16);
      socket.write(challenge);
      fine = (await reader.read(16)).equals(vncResponse(password, challenge));
    } else if (state.chosen === 30) {
      const p = prime ?? Buffer.from(crypto.generatePrimeSync(128));
      const secret = big(crypto.randomBytes(p.length)) % (big(p) - 2n) + 1n;
      socket.write(Buffer.concat([u16(2, p.length), p, bytesOf(modPow(2n, secret, big(p)), p.length)]));
      const sealed = await reader.read(128);
      const theirs = await reader.read(p.length);
      const key = crypto.createHash('md5').update(bytesOf(modPow(big(theirs), secret, big(p)), p.length)).digest();
      const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
      decipher.setAutoPadding(false);
      const plain = Buffer.concat([decipher.update(sealed), decipher.final()]);
      const text = (from) => plain.subarray(from, plain.indexOf(0, from)).toString('utf8');
      state.credentials = { username: text(0), password: text(64) };
      fine = state.credentials.username === username && state.credentials.password === password;
    }
    if (state.chosen !== 1 || said.includes('003.008')) {
      if (!fine) return socket.write(Buffer.concat([u32(1), u32(5), Buffer.from('wrong')]));
      socket.write(u32(0));
    }
    state.shared = (await reader.read(1))[0];
    const label = Buffer.from(name);
    socket.write(Buffer.concat([u16(width, height), Buffer.alloc(16), u32(label.length), label]));
    for (;;) {
      const type = (await reader.read(1))[0];
      if (type === 0) {
        state.format = (await reader.read(19)).subarray(3);
      } else if (type === 2) {
        const count = (await reader.read(3)).readUInt16BE(1);
        const list = await reader.read(count * 4);
        state.encodings = Array.from({ length: count }, (_, at) => list.readInt32BE(at * 4));
        got({ type: 'encodings' });
      } else if (type === 3) {
        const body = await reader.read(9);
        got({ type: 'request', incremental: body[0] === 1, width: body.readUInt16BE(5), height: body.readUInt16BE(7) });
      } else if (type === 4) {
        const body = await reader.read(7);
        got({ type: 'key', down: body[0] === 1, keysym: body.readUInt32BE(3) });
      } else if (type === 5) {
        const body = await reader.read(5);
        got({ type: 'pointer', buttons: body[0], x: body.readUInt16BE(1), y: body.readUInt16BE(3) });
      } else if (type === 6) {
        const length = (await reader.read(7)).readUInt32BE(3);
        got({ type: 'clipboard', text: (await reader.read(length)).toString('latin1') });
      } else {
        throw new Error(`the client sent message ${type}`);
      }
    }
  })().catch((error) => { state.error = error; });

  return {
    state,
    received,
    run,
    send: (bytes) => socket.write(bytes),
    /** The next message of a kind the client sends — or the one it already sent, if `fresh` is not asked for. */
    next: (type, { fresh = true } = {}) => {
      const pick = (message) => message.type === type;
      if (!fresh) {
        const had = received.find(pick);
        if (had) return Promise.resolve(had);
      }
      return new Promise((resolve) => waiting.push({ pick, resolve }));
    },
    of: (type) => received.filter((message) => message.type === type),
    close: () => socket.destroy(),
  };
}

/** A compressor that carries on from rectangle to rectangle, as a ZRLE server's does. */
function deflater() {
  const stream = zlib.createDeflate();
  let parts = [];
  stream.on('data', (part) => parts.push(part));
  return (data) => new Promise((resolve) => {
    parts = [];
    stream.write(data);
    stream.flush(zlib.constants.Z_SYNC_FLUSH, () => resolve(Buffer.concat(parts)));
  });
}

module.exports = { wire, fakeServer, deflater, rectHead, update, u16, u32, s32 };
