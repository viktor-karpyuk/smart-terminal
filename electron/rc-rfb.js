'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');

/**
 * The remote framebuffer protocol — VNC — spoken from this side.
 *
 * Remote Control looks at and drives another computer's screen, and RFB is the
 * one way of doing that which every system already has a server for: Screen
 * Sharing on a Mac, the desktop sharing of GNOME and KDE, TightVNC or UltraVNC
 * on Windows. So nothing is installed on the other computer beyond switching
 * that on.
 *
 * This file is the protocol and nothing else: bytes in, rectangles of pixels
 * out; pointer and key events in, bytes out. It never opens a socket — it is
 * handed one — which is what lets a test play the server.
 *
 * Everything the other end says is treated as hostile until it has been
 * measured: a size is checked before it is allocated, a rectangle before it is
 * drawn, and a compressed stream is stopped when it grows past what the
 * rectangle it claims to be could hold.
 */

class RfbError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

/** The widest and tallest screen this will draw. Past it is a mistake or an attack, not a monitor. */
const MAX_SIDE = 16384;
const MAX_PIXELS = 64 * 1024 * 1024;
/** Text the other computer copied. More than this is dropped rather than kept. */
const MAX_CLIPBOARD = 1024 * 1024;

const ENCODING = { raw: 0, copyRect: 1, hextile: 5, zrle: 16, cursor: -239, desktopSize: -223, lastRect: -224 };

// ── DES, for the one thing VNC still uses it for ───────────────────────────
/*
 * VNC's own password check encrypts a challenge with DES. Node's OpenSSL no
 * longer offers single DES outside its legacy provider, and what Electron
 * ships differs again — so the sixteen bytes it takes are done here, in the
 * open, where a test holds them to the published vector.
 */
const PC1 = [57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4];
const PC2 = [14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const IP = [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const FP = [40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25];
const EXPAND = [32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1];
const PBOX = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const SBOX = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];

function bitsOf(bytes) {
  const out = [];
  for (const byte of bytes) for (let bit = 7; bit >= 0; bit -= 1) out.push((byte >> bit) & 1);
  return out;
}
const permute = (bits, table) => table.map((place) => bits[place - 1]);

/** One 8-byte block under an 8-byte key: plain DES, encrypting. */
function desEncryptBlock(key, block) {
  const mixed = permute(bitsOf(key), PC1);
  let c = mixed.slice(0, 28);
  let d = mixed.slice(28);
  let state = permute(bitsOf(block), IP);
  let left = state.slice(0, 32);
  let right = state.slice(32);
  for (const shift of SHIFTS) {
    c = c.slice(shift).concat(c.slice(0, shift));
    d = d.slice(shift).concat(d.slice(0, shift));
    const subkey = permute(c.concat(d), PC2);
    const widened = permute(right, EXPAND).map((bit, at) => bit ^ subkey[at]);
    const boxed = [];
    for (let box = 0; box < 8; box += 1) {
      const six = widened.slice(box * 6, box * 6 + 6);
      const row = (six[0] << 1) | six[5];
      const column = (six[1] << 3) | (six[2] << 2) | (six[3] << 1) | six[4];
      const value = SBOX[box][row * 16 + column];
      boxed.push((value >> 3) & 1, (value >> 2) & 1, (value >> 1) & 1, value & 1);
    }
    const scrambled = permute(boxed, PBOX);
    const next = left.map((bit, at) => bit ^ scrambled[at]);
    left = right;
    right = next;
  }
  state = permute(right.concat(left), FP);
  const out = Buffer.alloc(8);
  for (let at = 0; at < 64; at += 1) out[at >> 3] |= state[at] << (7 - (at & 7));
  return out;
}

/**
 * The answer to VNC's challenge: both halves encrypted with the password.
 *
 * Two oddities that are the protocol's and not this file's: only the first
 * eight characters of the password count, and each byte of the key is used
 * with its bits in the opposite order.
 */
function vncResponse(password, challenge) {
  const key = Buffer.alloc(8);
  Buffer.from(String(password), 'latin1').copy(key, 0, 0, 8);
  for (let at = 0; at < 8; at += 1) {
    let byte = key[at];
    let turned = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      turned = (turned << 1) | (byte & 1);
      byte >>= 1;
    }
    key[at] = turned;
  }
  return Buffer.concat([desEncryptBlock(key, challenge.subarray(0, 8)), desEncryptBlock(key, challenge.subarray(8, 16))]);
}

// ── Apple's sign-in: the Mac's own user name and password ──────────────────
function toBig(buffer) {
  return buffer.length ? BigInt(`0x${buffer.toString('hex')}`) : 0n;
}
function fromBig(value, length) {
  const hex = value.toString(16).padStart(length * 2, '0');
  return Buffer.from(hex.slice(-length * 2), 'hex');
}
function modPow(base, exponent, modulus) {
  if (modulus <= 1n) return 0n;
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

/**
 * What a Mac's Screen Sharing asks for when no VNC password was set on it: a
 * key agreed by Diffie-Hellman, and the account's name and password encrypted
 * under it. The password never crosses the network in the clear — which is
 * more than VNC's own check can say for the session that follows.
 */
function ardResponse({ generator, prime, serverPublic, username, password, randomBytes = crypto.randomBytes }) {
  const length = prime.length;
  const p = toBig(prime);
  if (p < 3n) throw new RfbError('protocol', 'The other computer offered a sign-in this app cannot trust.');
  const secret = toBig(randomBytes(length)) % (p - 2n) + 1n;
  const mine = modPow(BigInt(generator), secret, p);
  const shared = modPow(toBig(serverPublic), secret, p);
  const key = crypto.createHash('md5').update(fromBig(shared, length)).digest();
  // Both fields are padded with noise, not zeros, so the ciphertext says nothing of their lengths.
  const credentials = Buffer.from(randomBytes(128));
  const name = Buffer.from(String(username), 'utf8').subarray(0, 63);
  const word = Buffer.from(String(password), 'utf8').subarray(0, 63);
  name.copy(credentials, 0);
  credentials[name.length] = 0;
  word.copy(credentials, 64);
  credentials[64 + word.length] = 0;
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(credentials), cipher.final(), fromBig(mine, length)]);
}

// ── bytes as they arrive ───────────────────────────────────────────────────
/** What the socket said, handed out in the sizes the protocol asks for. */
class Reader {
  constructor() {
    this.chunks = [];
    this.offset = 0;
    this.length = 0;
    this.waiting = null;
    this.error = null;
  }

  push(chunk) {
    if (!chunk?.length) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
    const waiting = this.waiting;
    if (waiting && this.length >= waiting.size) {
      this.waiting = null;
      waiting.resolve();
    }
  }

  fail(error) {
    if (this.error) return;
    this.error = error;
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(error);
  }

  async read(size) {
    if (this.length < size) {
      if (this.error) throw this.error;
      await new Promise((resolve, reject) => { this.waiting = { size, resolve, reject }; });
    }
    return this.#take(size);
  }

  #take(size) {
    this.length -= size;
    const head = this.chunks[0];
    const left = head.length - this.offset;
    if (left > size) {
      const out = head.subarray(this.offset, this.offset + size);
      this.offset += size;
      return out;
    }
    if (left === size) {
      const out = this.offset ? head.subarray(this.offset) : head;
      this.chunks.shift();
      this.offset = 0;
      return out;
    }
    const out = Buffer.allocUnsafe(size);
    let filled = 0;
    while (filled < size) {
      const chunk = this.chunks[0];
      const take = Math.min(chunk.length - this.offset, size - filled);
      chunk.copy(out, filled, this.offset, this.offset + take);
      filled += take;
      this.offset += take;
      if (this.offset === chunk.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return out;
  }
}

/**
 * One zlib stream for the life of the connection, which is how ZRLE sends:
 * every rectangle continues the stream the last one left off.
 */
class Inflater {
  constructor() {
    this.stream = zlib.createInflate();
    this.parts = [];
    this.size = 0;
    this.limit = 0;
    this.pending = null;
    this.stream.on('data', (part) => {
      this.size += part.length;
      // More than the rectangle could hold is not a picture; stop before it is memory.
      if (this.size > this.limit) return this.stream.destroy(new RfbError('protocol', 'The other computer sent a picture larger than it said it would.'));
      this.parts.push(part);
    });
    this.stream.on('error', (error) => {
      const pending = this.pending;
      this.pending = null;
      this.failed = error;
      pending?.reject(error instanceof RfbError ? error : new RfbError('protocol', 'The picture the other computer sent could not be unpacked.'));
    });
  }

  inflate(data, limit) {
    if (this.failed) return Promise.reject(this.failed);
    this.parts = [];
    this.size = 0;
    this.limit = limit;
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.stream.write(data, () => {
        if (!this.pending) return;
        this.pending = null;
        resolve(this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.size));
      });
    });
  }

  close() {
    this.stream.destroy();
  }
}

// ── rectangles ─────────────────────────────────────────────────────────────
/*
 * Pixels are asked for as red, green, blue and a spare byte, in that order —
 * which is exactly what a canvas wants once the spare byte says "opaque". So a
 * raw rectangle is drawn from the bytes that arrived, with nothing converted.
 */
/**
 * Memory for a rectangle's pixels that is that rectangle's alone.
 *
 * Node hands small buffers out of a shared block, and what is sent to a window
 * is copied together with the whole block it sits in — so a hundred small
 * rectangles would each drag eight kilobytes along. These are exactly their
 * own size.
 */
function pixelBuffer(size) {
  return Buffer.allocUnsafeSlow(size);
}

function ownPixels(bytes) {
  const out = pixelBuffer(bytes.length);
  bytes.copy(out);
  return out;
}

function opaque(pixels) {
  for (let at = 3; at < pixels.length; at += 4) pixels[at] = 255;
  return pixels;
}

/** ZRLE: 64-pixel tiles, each plain, one colour, a palette, or runs — already inflated. */
function decodeZrle(data, width, height) {
  const out = pixelBuffer(width * height * 4);
  const short = () => new RfbError('protocol', 'A picture from the other computer ended before it was whole.');
  const palette = new Uint8Array(127 * 3);
  let at = 0;
  for (let top = 0; top < height; top += 64) {
    const th = Math.min(64, height - top);
    for (let left = 0; left < width; left += 64) {
      const tw = Math.min(64, width - left);
      const total = tw * th;
      if (at >= data.length) throw short();
      const kind = data[at++];
      if (kind === 0) {
        if (at + total * 3 > data.length) throw short();
        for (let y = 0; y < th; y += 1) {
          let to = ((top + y) * width + left) * 4;
          for (let x = 0; x < tw; x += 1) {
            out[to] = data[at];
            out[to + 1] = data[at + 1];
            out[to + 2] = data[at + 2];
            out[to + 3] = 255;
            to += 4;
            at += 3;
          }
        }
      } else if (kind === 1) {
        if (at + 3 > data.length) throw short();
        const r = data[at];
        const g = data[at + 1];
        const b = data[at + 2];
        at += 3;
        for (let y = 0; y < th; y += 1) {
          let to = ((top + y) * width + left) * 4;
          for (let x = 0; x < tw; x += 1) {
            out[to] = r;
            out[to + 1] = g;
            out[to + 2] = b;
            out[to + 3] = 255;
            to += 4;
          }
        }
      } else if (kind <= 16) {
        if (at + kind * 3 > data.length) throw short();
        for (let n = 0; n < kind * 3; n += 1) palette[n] = data[at + n];
        at += kind * 3;
        const bits = kind === 2 ? 1 : kind <= 4 ? 2 : 4;
        const rowBytes = Math.ceil((tw * bits) / 8);
        if (at + rowBytes * th > data.length) throw short();
        const mask = (1 << bits) - 1;
        for (let y = 0; y < th; y += 1) {
          let to = ((top + y) * width + left) * 4;
          for (let x = 0; x < tw; x += 1) {
            const place = x * bits;
            const index = (data[at + (place >> 3)] >> (8 - bits - (place & 7))) & mask;
            if (index >= kind) throw new RfbError('protocol', 'A picture from the other computer named a colour it never sent.');
            out[to] = palette[index * 3];
            out[to + 1] = palette[index * 3 + 1];
            out[to + 2] = palette[index * 3 + 2];
            out[to + 3] = 255;
            to += 4;
          }
          at += rowBytes;
        }
      } else if (kind === 128 || kind >= 130) {
        const colours = kind === 128 ? 0 : kind - 128;
        if (colours) {
          if (at + colours * 3 > data.length) throw short();
          for (let n = 0; n < colours * 3; n += 1) palette[n] = data[at + n];
          at += colours * 3;
        }
        let done = 0;
        while (done < total) {
          let r;
          let g;
          let b;
          let run = 1;
          let more = true;
          if (colours) {
            if (at >= data.length) throw short();
            const byte = data[at++];
            const index = byte & 127;
            if (index >= colours) throw new RfbError('protocol', 'A picture from the other computer named a colour it never sent.');
            r = palette[index * 3];
            g = palette[index * 3 + 1];
            b = palette[index * 3 + 2];
            more = (byte & 128) !== 0;
          } else {
            if (at + 3 > data.length) throw short();
            r = data[at];
            g = data[at + 1];
            b = data[at + 2];
            at += 3;
          }
          while (more) {
            if (at >= data.length) throw short();
            const byte = data[at++];
            run += byte;
            more = byte === 255;
          }
          if (done + run > total) throw new RfbError('protocol', 'A picture from the other computer ran past its own edge.');
          for (let n = 0; n < run; n += 1) {
            const pixel = done + n;
            const to = ((top + Math.floor(pixel / tw)) * width + left + (pixel % tw)) * 4;
            out[to] = r;
            out[to + 1] = g;
            out[to + 2] = b;
            out[to + 3] = 255;
          }
          done += run;
        }
      } else {
        throw new RfbError('protocol', 'The other computer sent a kind of picture this app does not know.');
      }
    }
  }
  return out;
}

/** A pointer as a cursor image: its colours, with the mask turned into transparency. */
function cursorImage(pixels, mask, width, height) {
  const out = pixelBuffer(width * height * 4);
  const maskRow = Math.floor((width + 7) / 8);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      out[at] = pixels[at];
      out[at + 1] = pixels[at + 1];
      out[at + 2] = pixels[at + 2];
      out[at + 3] = (mask[y * maskRow + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
    }
  }
  return out;
}

function checkScreen(width, height) {
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    throw new RfbError('protocol', `The other computer says its screen is ${width}×${height}, which this app will not draw.`);
  }
}

// ── what this side says ────────────────────────────────────────────────────
const clampCoordinate = (value, max) => Math.max(0, Math.min(Math.max(0, max - 1), Math.round(Number(value) || 0)));

function pointerMessage(x, y, buttons) {
  const out = Buffer.alloc(6);
  out[0] = 5;
  out[1] = Number(buttons) & 0xff;
  out.writeUInt16BE(x, 2);
  out.writeUInt16BE(y, 4);
  return out;
}

function keyMessage(keysym, down) {
  const out = Buffer.alloc(8);
  out[0] = 4;
  out[1] = down ? 1 : 0;
  out.writeUInt32BE(keysym >>> 0, 4);
  return out;
}

/** The clipboard, as the protocol carries it: Latin-1 and nothing wider. */
function cutTextMessage(text) {
  // What Latin-1 cannot say is sent as a question mark rather than as whatever its low byte happens to be.
  const body = Buffer.from(String(text).replace(/\r\n/g, '\n').replace(/[^\u0000-\u00ff]/g, '?'), 'latin1');
  const out = Buffer.alloc(8 + body.length);
  out[0] = 6;
  out.writeUInt32BE(body.length, 4);
  body.copy(out, 8);
  return out;
}

function updateRequest(incremental, width, height) {
  const out = Buffer.alloc(10);
  out[0] = 3;
  out[1] = incremental ? 1 : 0;
  out.writeUInt16BE(width, 6);
  out.writeUInt16BE(height, 8);
  return out;
}

/** The keysym a character is typed as: Latin-1 is itself, the rest of Unicode is offset. */
function keysymOf(codePoint) {
  if (codePoint === 10 || codePoint === 13) return 0xff0d;
  if (codePoint === 9) return 0xff09;
  if (codePoint >= 0x20 && codePoint <= 0x7e) return codePoint;
  if (codePoint >= 0xa0 && codePoint <= 0xff) return codePoint;
  if (codePoint >= 0x100 && codePoint <= 0x10ffff) return 0x01000000 + codePoint;
  return 0;
}

/**
 * One connection to one screen.
 *
 * `handshake()` agrees a version, signs in and learns the screen's size;
 * `listen()` then reads what the server sends until the socket closes, and
 * resolves or throws exactly once. Nothing is requested on its own: whoever
 * holds this decides when the next picture is wanted, which is what keeps a
 * screen nobody is looking at from costing anything.
 */
class RfbClient {
  constructor({ socket, username = '', password = '', handlers = {}, randomBytes = crypto.randomBytes }) {
    this.socket = socket;
    this.username = String(username ?? '');
    this.password = String(password ?? '');
    this.handlers = handlers;
    this.randomBytes = randomBytes;
    this.reader = new Reader();
    this.inflater = null;
    this.width = 0;
    this.height = 0;
    this.name = '';
    this.closed = false;
    socket.on('data', (chunk) => this.reader.push(chunk));
    socket.on('error', (error) => this.reader.fail(new RfbError('network', String(error?.message ?? error))));
    socket.on('close', () => this.reader.fail(new RfbError('closed', 'The other computer closed the connection.')));
  }

  #send(bytes) {
    if (!this.closed) this.socket.write(bytes);
  }

  async #reason() {
    const length = (await this.reader.read(4)).readUInt32BE(0);
    if (length > 4096) return '';
    return (await this.reader.read(length)).toString('utf8').replace(/\s+/g, ' ').trim();
  }

  async handshake() {
    const hello = (await this.reader.read(12)).toString('latin1');
    const version = /^RFB (\d{3})\.(\d{3})\n$/.exec(hello);
    if (!version) throw new RfbError('not-vnc', 'Something answered at that address, but it is not a screen-sharing (VNC) server.');
    // Said before anything else is decided: a VNC server speaks first, and whoever is waiting can stop wondering whether this is one.
    this.handlers.hello?.();
    const major = Number(version[1]);
    const minor = Number(version[2]);
    // Apple answers 003.889, others invent their own: anything from 3.8 up is spoken to as 3.8.
    const speak = major > 3 || minor >= 8 ? 8 : minor === 7 ? 7 : 3;
    this.#send(Buffer.from(`RFB 003.00${speak}\n`, 'latin1'));

    let offered;
    if (speak === 3) {
      const one = (await this.reader.read(4)).readUInt32BE(0);
      if (one === 0) throw new RfbError('refused', (await this.#reason()) || 'The other computer refused the connection.');
      offered = [one];
    } else {
      const count = (await this.reader.read(1))[0];
      if (count === 0) throw new RfbError('refused', (await this.#reason()) || 'The other computer refused the connection.');
      offered = [...(await this.reader.read(count))];
    }

    /*
     * No sign-in if none is asked. Otherwise the Mac's own accounts when a
     * user name was given and that is on offer, and a VNC password when not.
     */
    let chosen = null;
    if (offered.includes(1)) chosen = 1;
    else if (offered.includes(30) && (this.username || !offered.includes(2))) chosen = 30;
    else if (offered.includes(2)) chosen = 2;
    if (chosen === null) {
      throw new RfbError('unsupported', `The other computer only offers ways of signing in this app does not know (${offered.join(', ')}). On a Mac, turn on "VNC viewers may control screen with password" in Screen Sharing; elsewhere, set a VNC password.`);
    }
    if (chosen === 2 && !this.password) throw new RfbError('needs', 'It asks for its VNC password.', { needs: ['password'] });
    if (chosen === 30 && (!this.username || !this.password)) {
      throw new RfbError('needs', 'It asks for a user name and password of that computer.', { needs: ['username', 'password'] });
    }
    if (speak !== 3) this.#send(Buffer.from([chosen]));

    if (chosen === 2) {
      this.#send(vncResponse(this.password, await this.reader.read(16)));
    } else if (chosen === 30) {
      const head = await this.reader.read(4);
      const generator = head.readUInt16BE(0);
      const length = head.readUInt16BE(2);
      if (length < 16 || length > 1024) throw new RfbError('protocol', 'The other computer offered a sign-in this app cannot trust.');
      const prime = await this.reader.read(length);
      const serverPublic = await this.reader.read(length);
      this.#send(ardResponse({ generator, prime, serverPublic, username: this.username, password: this.password, randomBytes: this.randomBytes }));
    }
    // Before 3.8 a server that asked for nothing says nothing about how it went.
    if (chosen !== 1 || speak === 8) {
      const result = (await this.reader.read(4)).readUInt32BE(0);
      if (result !== 0) {
        const said = speak === 8 ? await this.#reason() : '';
        const needs = chosen === 30 ? ['username', 'password'] : ['password'];
        if (chosen === 1) throw new RfbError('refused', said || 'The other computer refused the connection.');
        throw new RfbError('auth', /too many/i.test(said) ? `The other computer is refusing sign-ins for now: ${said}` : 'The password was not accepted.', { needs });
      }
    }

    // Shared: whoever is already looking at that screen is left looking at it.
    this.#send(Buffer.from([1]));
    const init = await this.reader.read(24);
    this.width = init.readUInt16BE(0);
    this.height = init.readUInt16BE(2);
    checkScreen(this.width, this.height);
    const nameLength = init.readUInt32BE(20);
    if (nameLength > 4096) throw new RfbError('protocol', 'The other computer sent a name too long to be one.');
    this.name = (await this.reader.read(nameLength)).toString('utf8').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);

    // 32 bits a pixel, laid out as red, green, blue, spare: what a canvas takes as it comes.
    const format = Buffer.alloc(20);
    format[0] = 0;
    format[4] = 32;
    format[5] = 24;
    format[6] = 0;
    format[7] = 1;
    format.writeUInt16BE(255, 8);
    format.writeUInt16BE(255, 10);
    format.writeUInt16BE(255, 12);
    format[14] = 0;
    format[15] = 8;
    format[16] = 16;
    this.#send(format);

    const wanted = [ENCODING.zrle, ENCODING.hextile, ENCODING.copyRect, ENCODING.raw, ENCODING.cursor, ENCODING.desktopSize, ENCODING.lastRect];
    const encodings = Buffer.alloc(4 + wanted.length * 4);
    encodings[0] = 2;
    encodings.writeUInt16BE(wanted.length, 2);
    wanted.forEach((encoding, at) => encodings.writeInt32BE(encoding, 4 + at * 4));
    this.#send(encodings);
    return { width: this.width, height: this.height, name: this.name };
  }

  /** Ask for the screen: only what changed, or all of it. */
  request(incremental) {
    this.#send(updateRequest(incremental, this.width, this.height));
  }

  pointer(x, y, buttons) {
    this.buttons = Number(buttons) & 0x07;
    this.#send(pointerMessage(clampCoordinate(x, this.width), clampCoordinate(y, this.height), buttons));
  }

  /**
   * A wheel turned, in 120ths of a notch, down and to the right positive. VNC
   * has no wheel, only four more buttons: each whole notch is one of them
   * clicked, with whatever is really held still held.
   */
  wheel(x, y, right, down) {
    const px = clampCoordinate(x, this.width);
    const py = clampCoordinate(y, this.height);
    const held = this.buttons ?? 0;
    for (const [value, back, forth] of [[down, 8, 16], [right, 32, 64]]) {
      const notches = Math.min(10, Math.trunc(Math.abs(Number(value) || 0) / 120));
      for (let n = 0; n < notches; n += 1) {
        this.#send(pointerMessage(px, py, held | (value < 0 ? back : forth)));
        this.#send(pointerMessage(px, py, held));
      }
    }
  }

  key(keysym, down) {
    const value = Number(keysym);
    if (!Number.isInteger(value) || value <= 0 || value > 0x1fffffff) return;
    this.#send(keyMessage(value, down));
  }

  /** Text typed out key by key, for what the clipboard cannot carry. */
  type(text) {
    for (const character of String(text)) {
      const keysym = keysymOf(character.codePointAt(0));
      if (!keysym) continue;
      this.#send(Buffer.concat([keyMessage(keysym, true), keyMessage(keysym, false)]));
    }
  }

  clipboard(text) {
    this.#send(cutTextMessage(String(text).slice(0, MAX_CLIPBOARD)));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.inflater?.close();
    this.socket.destroy();
  }

  async listen() {
    for (;;) {
      const type = (await this.reader.read(1))[0];
      if (type === 0) await this.#update();
      else if (type === 1) {
        // A colour map, which only a palette screen has and this never asks for: stepped over.
        const head = await this.reader.read(5);
        await this.reader.read(head.readUInt16BE(3) * 6);
      } else if (type === 2) this.handlers.bell?.();
      else if (type === 3) {
        const head = await this.reader.read(7);
        let left = head.readUInt32BE(3);
        const keep = left <= MAX_CLIPBOARD;
        const parts = [];
        while (left > 0) {
          const part = await this.reader.read(Math.min(left, 65536));
          if (keep) parts.push(part);
          left -= part.length;
        }
        if (keep) this.handlers.clipboard?.(Buffer.concat(parts).toString('latin1'));
      } else {
        throw new RfbError('protocol', `The other computer sent something this app does not understand (message ${type}).`);
      }
    }
  }

  #inside(x, y, width, height) {
    if (x + width > this.width || y + height > this.height) {
      throw new RfbError('protocol', 'The other computer drew outside its own screen.');
    }
  }

  async #update() {
    const count = (await this.reader.read(3)).readUInt16BE(1);
    const rects = [];
    for (let n = 0; n < count; n += 1) {
      const head = await this.reader.read(12);
      const x = head.readUInt16BE(0);
      const y = head.readUInt16BE(2);
      const width = head.readUInt16BE(4);
      const height = head.readUInt16BE(6);
      const encoding = head.readInt32BE(8);
      if (encoding === ENCODING.lastRect) break;
      if (encoding === ENCODING.desktopSize) {
        checkScreen(width, height);
        this.width = width;
        this.height = height;
        // Whatever was drawn before belongs to a screen that is gone.
        rects.length = 0;
        this.handlers.size?.({ width, height });
        continue;
      }
      if (encoding === ENCODING.cursor) {
        if (width > 256 || height > 256) throw new RfbError('protocol', 'The other computer sent a pointer larger than a pointer is.');
        const pixels = await this.reader.read(width * height * 4);
        const mask = await this.reader.read(Math.floor((width + 7) / 8) * height);
        this.handlers.cursor?.({ width, height, x, y, data: width && height ? cursorImage(pixels, mask, width, height) : null });
        continue;
      }
      this.#inside(x, y, width, height);
      if (!width || !height) {
        // Nothing to draw, but an encoding may still have bytes to step over.
        if (encoding === ENCODING.copyRect) await this.reader.read(4);
        else if (encoding === ENCODING.zrle) await this.reader.read((await this.reader.read(4)).readUInt32BE(0));
        continue;
      }
      if (encoding === ENCODING.raw) {
        // Copied out of the socket's buffer: what is handed on must not be a window onto bytes still arriving.
        rects.push({ x, y, width, height, data: opaque(ownPixels(await this.reader.read(width * height * 4))) });
      } else if (encoding === ENCODING.copyRect) {
        const from = await this.reader.read(4);
        const sx = from.readUInt16BE(0);
        const sy = from.readUInt16BE(2);
        this.#inside(sx, sy, width, height);
        rects.push({ x, y, width, height, copy: { x: sx, y: sy } });
      } else if (encoding === ENCODING.hextile) {
        rects.push({ x, y, width, height, data: await this.#hextile(width, height) });
      } else if (encoding === ENCODING.zrle) {
        const length = (await this.reader.read(4)).readUInt32BE(0);
        if (length > width * height * 4 + 65536) throw new RfbError('protocol', 'The other computer sent a picture larger than it said it would.');
        const packed = await this.reader.read(length);
        this.inflater ??= new Inflater();
        // Three bytes a pixel at most, plus one byte for each tile's kind.
        const limit = width * height * 3 + Math.ceil(width / 64) * Math.ceil(height / 64) + 1024;
        rects.push({ x, y, width, height, data: decodeZrle(await this.inflater.inflate(packed, limit), width, height) });
      } else {
        throw new RfbError('protocol', `The other computer sent a kind of picture this app did not ask for (encoding ${encoding}).`);
      }
    }
    this.handlers.frame?.(rects);
  }

  /** Hextile: 16-pixel tiles, each raw or a background with a few coloured boxes on it. */
  async #hextile(width, height) {
    const out = pixelBuffer(width * height * 4);
    const background = [0, 0, 0];
    const foreground = [0, 0, 0];
    for (let top = 0; top < height; top += 16) {
      const th = Math.min(16, height - top);
      for (let left = 0; left < width; left += 16) {
        const tw = Math.min(16, width - left);
        const kind = (await this.reader.read(1))[0];
        if (kind & 1) {
          const raw = await this.reader.read(tw * th * 4);
          for (let y = 0; y < th; y += 1) {
            let to = ((top + y) * width + left) * 4;
            let from = y * tw * 4;
            for (let x = 0; x < tw; x += 1) {
              out[to] = raw[from];
              out[to + 1] = raw[from + 1];
              out[to + 2] = raw[from + 2];
              out[to + 3] = 255;
              to += 4;
              from += 4;
            }
          }
          continue;
        }
        if (kind & 2) {
          const colour = await this.reader.read(4);
          background[0] = colour[0];
          background[1] = colour[1];
          background[2] = colour[2];
        }
        for (let y = 0; y < th; y += 1) {
          let to = ((top + y) * width + left) * 4;
          for (let x = 0; x < tw; x += 1) {
            out[to] = background[0];
            out[to + 1] = background[1];
            out[to + 2] = background[2];
            out[to + 3] = 255;
            to += 4;
          }
        }
        if (kind & 4) {
          const colour = await this.reader.read(4);
          foreground[0] = colour[0];
          foreground[1] = colour[1];
          foreground[2] = colour[2];
        }
        if (!(kind & 8)) continue;
        const boxes = (await this.reader.read(1))[0];
        const coloured = (kind & 16) !== 0;
        const each = coloured ? 6 : 2;
        const list = await this.reader.read(boxes * each);
        for (let n = 0; n < boxes; n += 1) {
          let at = n * each;
          let r = foreground[0];
          let g = foreground[1];
          let b = foreground[2];
          if (coloured) {
            r = list[at];
            g = list[at + 1];
            b = list[at + 2];
            at += 4;
          }
          const bx = list[at] >> 4;
          const by = list[at] & 15;
          const bw = (list[at + 1] >> 4) + 1;
          const bh = (list[at + 1] & 15) + 1;
          if (bx + bw > tw || by + bh > th) throw new RfbError('protocol', 'The other computer drew outside its own screen.');
          for (let y = 0; y < bh; y += 1) {
            let to = ((top + by + y) * width + left + bx) * 4;
            for (let x = 0; x < bw; x += 1) {
              out[to] = r;
              out[to + 1] = g;
              out[to + 2] = b;
              to += 4;
            }
          }
        }
      }
    }
    return out;
  }
}

module.exports = {
  RfbClient,
  RfbError,
  Reader,
  ENCODING,
  desEncryptBlock,
  vncResponse,
  ardResponse,
  decodeZrle,
  cursorImage,
  keysymOf,
  modPow,
  MAX_CLIPBOARD,
};
