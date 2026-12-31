'use strict';

const childProcess = require('node:child_process');

const { Reader, RfbError } = require('./rc-rfb');

/**
 * Remote Desktop (RDP), through a helper.
 *
 * VNC is spoken in this app's own JavaScript (rc-rfb.js). Remote Desktop is a
 * login negotiated inside TLS and pictures in codecs nobody should write
 * twice, so that side is FreeRDP — compiled into one small program
 * (native/rdp-helper) that the app starts for each connection and talks to
 * over a pipe.
 *
 * This file is the app's end of that pipe, shaped exactly like the VNC client:
 * `handshake()`, `listen()`, `request()`, `pointer()`, `key()`. Whoever holds a
 * connection does not need to know which of the two it is.
 *
 * What is decided here rather than in the helper is everything about keys. A
 * Remote Desktop server is told which physical key moved (a scancode), and
 * reads it in its own keyboard layout: that is the protocol's way, and the
 * one every server honours. Some also take characters. Those are used only
 * where there is no key to name — text pasted across, or a character a Mac's
 * Option key composed.
 */

const KBD_RELEASE = 0x8000;
const KBD_EXTENDED = 0x0100;

const PTR_MOVE = 0x0800;
const PTR_DOWN = 0x8000;
const PTR_LEFT = 0x1000;
const PTR_RIGHT = 0x2000;
const PTR_MIDDLE = 0x4000;
const PTR_WHEEL = 0x0200;
const PTR_HWHEEL = 0x0400;
const PTR_WHEEL_NEGATIVE = 0x0100;

/** A physical key, by the name a browser gives it, as the scancode Remote Desktop sends. `0x100` marks an extended key. */
const SCANCODES = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07, Digit7: 0x08,
  Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b, Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f,
  KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19,
  BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d,
  KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26,
  Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a, Backslash: 0x2b,
  KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32,
  Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36, NumpadMultiply: 0x37, AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a,
  F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44,
  NumLock: 0x45, ScrollLock: 0x46, Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a,
  Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e, Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51,
  Numpad0: 0x52, NumpadDecimal: 0x53, IntlBackslash: 0x56, F11: 0x57, F12: 0x58,
  NumpadEnter: 0x11c, ControlRight: 0x11d, NumpadDivide: 0x135, PrintScreen: 0x137, AltRight: 0x138,
  Home: 0x147, ArrowUp: 0x148, PageUp: 0x149, ArrowLeft: 0x14b, ArrowRight: 0x14d, End: 0x14f,
  ArrowDown: 0x150, PageDown: 0x151, Insert: 0x152, Delete: 0x153, MetaLeft: 0x15b, MetaRight: 0x15c, ContextMenu: 0x15d,
};

/** A keysym with no physical key named beside it — from a menu, or typed out — as the key it would be. */
const KEYSYM_CODES = {
  0xff08: 'Backspace', 0xff09: 'Tab', 0xff0d: 'Enter', 0xff1b: 'Escape', 0xffff: 'Delete', 0xff63: 'Insert',
  0xff50: 'Home', 0xff51: 'ArrowLeft', 0xff52: 'ArrowUp', 0xff53: 'ArrowRight', 0xff54: 'ArrowDown',
  0xff55: 'PageUp', 0xff56: 'PageDown', 0xff57: 'End', 0xffe5: 'CapsLock', 0xff7f: 'NumLock', 0xff14: 'ScrollLock',
  0xff61: 'PrintScreen', 0xff67: 'ContextMenu', 0x20: 'Space',
  0xffe1: 'ShiftLeft', 0xffe2: 'ShiftRight', 0xffe3: 'ControlLeft', 0xffe4: 'ControlRight',
  0xffe9: 'AltLeft', 0xffea: 'AltRight', 0xfe03: 'AltRight', 0xffeb: 'MetaLeft', 0xffec: 'MetaRight',
  0xffbe: 'F1', 0xffbf: 'F2', 0xffc0: 'F3', 0xffc1: 'F4', 0xffc2: 'F5', 0xffc3: 'F6',
  0xffc4: 'F7', 0xffc5: 'F8', 0xffc6: 'F9', 0xffc7: 'F10', 0xffc8: 'F11', 0xffc9: 'F12',
};

/**
 * For a server that will not take characters: the US key each one is on, and
 * whether Shift is held for it. Only for text that arrives with no physical
 * key named — pasted, or typed from a menu.
 */
const US_PLAIN = "`1234567890-=[]\\;',./";
const US_SHIFTED = '~!@#$%^&*()_+{}|:"<>?';
const US_KEYS = ['Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash'];

function usKey(character) {
  const text = String.fromCodePoint(character);
  if (/^[a-z]$/.test(text)) return { code: `Key${text.toUpperCase()}`, shift: false };
  if (/^[A-Z]$/.test(text)) return { code: `Key${text}`, shift: true };
  if (text === ' ') return { code: 'Space', shift: false };
  const plain = US_PLAIN.indexOf(text);
  if (plain >= 0) return { code: US_KEYS[plain], shift: false };
  const shifted = US_SHIFTED.indexOf(text);
  if (shifted >= 0) return { code: US_KEYS[shifted], shift: true };
  return null;
}

/** The keys that turn a letter into a command. Shift is not one: Shift+a is the character A. */
const COMMAND_KEYS = new Set(['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);

/** The physical key a keysym stands for when nobody said: its named key, or the US key that types it. */
function codeForKeysym(keysym) {
  if (KEYSYM_CODES[keysym]) return KEYSYM_CODES[keysym];
  if (keysym >= 0x61 && keysym <= 0x7a) return `Key${String.fromCharCode(keysym - 32)}`;
  if (keysym >= 0x41 && keysym <= 0x5a) return `Key${String.fromCharCode(keysym)}`;
  if (keysym >= 0x30 && keysym <= 0x39) return `Digit${String.fromCharCode(keysym)}`;
  return '';
}

/** The character a keysym types, or 0 for a key that types none. */
function characterOf(keysym) {
  if (keysym >= 0x20 && keysym <= 0x7e) return keysym;
  if (keysym >= 0xa0 && keysym <= 0xff) return keysym;
  if (keysym >= 0x01000100 && keysym <= 0x0110ffff) return keysym - 0x01000000;
  return 0;
}

/**
 * Which key events a press or release becomes.
 *
 * `held` is the set of command keys down, kept by the caller between calls;
 * `sent` remembers how each key that is down was sent, so it is let go the
 * same way even if a command key moved in between.
 *
 * `unicode` says whether the server takes characters at all. One that does not
 * is sent the physical key, and reads it in its own layout — the way Remote
 * Desktop has always worked.
 *
 * Returns a list of `{ kind: 'scancode' | 'unicode', flags, code }`.
 */
function keyEvents({ keysym, down, code = '' }, held, sent, unicode = true) {
  const named = Object.hasOwn(SCANCODES, code);
  const id = code || `sym:${keysym}`;
  if (!down) {
    const how = sent.get(id);
    sent.delete(id);
    const was = named ? code : codeForKeysym(keysym);
    if (COMMAND_KEYS.has(was)) held.delete(was);
    if (!how) return [];
    // Let go in the opposite order: the key, then the Shift that was held for it.
    return how.map((one) => ({ ...one, flags: one.flags | KBD_RELEASE })).reverse();
  }
  const scan = (name) => ({ kind: 'scancode', flags: SCANCODES[name] & 0x100 ? KBD_EXTENDED : 0, code: SCANCODES[name] & 0xff });
  const character = characterOf(keysym);
  let events = null;
  if (named) {
    /*
     * A key pressed on a keyboard is that key. It is what every Remote Desktop
     * server understands, and what it types is the other computer's to say, in
     * its own layout — a server that claims to take characters and then drops
     * them cannot lose anybody's typing this way.
     */
    if (COMMAND_KEYS.has(code)) held.add(code);
    events = [scan(code)];
  } else {
    // No physical key was named: a menu's shortcut, a character Option composed, or text being typed out.
    const stands = codeForKeysym(keysym);
    const typed = character && character !== 0x20 && held.size === 0;
    if (typed && unicode) {
      const text = String.fromCodePoint(character);
      events = [];
      for (let at = 0; at < text.length; at += 1) events.push({ kind: 'unicode', flags: 0, code: text.charCodeAt(at) });
    } else if (typed && usKey(character)) {
      // The server takes no characters: the US key that types it, with Shift if it needs one.
      const key = usKey(character);
      events = key.shift ? [scan('ShiftLeft'), scan(key.code)] : [scan(key.code)];
    } else if (stands) {
      if (COMMAND_KEYS.has(stands)) held.add(stands);
      events = [scan(stands)];
    }
  }
  if (!events) return [];
  sent.set(id, events);
  return events;
}

/**
 * A pointer, as VNC counts its buttons (left 1, middle 2, right 4, then the
 * wheel's four directions), turned into what Remote Desktop is told: a move,
 * then a press or release for each button that changed, then a wheel notch.
 */
function pointerEvents(x, y, mask, before) {
  const events = [{ flags: PTR_MOVE, x, y }];
  const buttons = [[1, PTR_LEFT], [2, PTR_MIDDLE], [4, PTR_RIGHT]];
  for (const [bit, flag] of buttons) {
    if ((mask & bit) !== (before & bit)) events.push({ flags: flag | (mask & bit ? PTR_DOWN : 0), x, y });
  }
  // A wheel "button" going down is one notch; its coming up is nothing.
  if (mask & 8 && !(before & 8)) events.push({ flags: PTR_WHEEL | 0x78, x, y });
  if (mask & 16 && !(before & 16)) events.push({ flags: PTR_WHEEL | PTR_WHEEL_NEGATIVE | 0x88, x, y });
  if (mask & 32 && !(before & 32)) events.push({ flags: PTR_HWHEEL | PTR_WHEEL_NEGATIVE | 0x88, x, y });
  if (mask & 64 && !(before & 64)) events.push({ flags: PTR_HWHEEL | 0x78, x, y });
  return events;
}

/** No more of a wheel in one message from a panel than ten notches. */
const MAX_WHEEL = 1200;

/**
 * A wheel turned, in 120ths of a notch — down and to the right positive, as a
 * browser counts — as what Remote Desktop is told: up and to the right
 * positive, and no more than a notch to an event. A server that scrolls by
 * the pixel adds the parts up; one that cannot takes each event for a click,
 * which is why whoever sends parts has to know which kind it is talking to.
 */
function wheelEvents(x, y, right, down) {
  const events = [];
  const turn = (flag, value) => {
    let left = Math.max(-MAX_WHEEL, Math.min(MAX_WHEEL, Math.trunc(Number(value) || 0)));
    while (left) {
      const step = Math.max(-120, Math.min(120, left));
      // Nine bits, two's complement: the ninth is the one that says "negative".
      events.push({ flags: flag | (step & 0x1ff), x, y });
      left -= step;
    }
  };
  turn(PTR_WHEEL, -(Number(down) || 0));
  turn(PTR_HWHEEL, right);
  return events;
}

/**
 * Bytes that are the whole of the memory they sit in, copied out if they are
 * a window onto something larger. See `listen`.
 */
function own(bytes) {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes;
  const out = Buffer.allocUnsafeSlow(bytes.length);
  bytes.copy(out);
  return out;
}

/** One message to the helper: a letter, a length, the bytes. */
function frame(type, payload = Buffer.alloc(0)) {
  const out = Buffer.alloc(5 + payload.length);
  out.write(type, 0, 'latin1');
  out.writeUInt32LE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}

function connectMessage({ host, port, username, domain, password, fingerprint, width, height }) {
  const parts = [];
  for (const text of [host, username, domain, password, fingerprint]) {
    const bytes = Buffer.from(String(text ?? ''), 'utf8');
    const length = Buffer.alloc(2);
    length.writeUInt16LE(bytes.length);
    parts.push(length, bytes);
  }
  const tail = Buffer.alloc(6);
  tail.writeUInt16LE(port, 0);
  tail.writeUInt16LE(width, 2);
  tail.writeUInt16LE(height, 4);
  parts.push(tail);
  return frame('c', Buffer.concat(parts));
}

/** What the helper said went wrong, as a sentence somebody can act on. */
function helperError(name, sentence) {
  const code = String(name ?? '');
  if (code === 'CERTIFICATE_CHANGED') {
    return new RfbError('certificate', 'That computer is showing a different identity than the one this app remembers for it. That happens when it was reinstalled — or when something else is answering in its place.', { fingerprint: sentence });
  }
  if (/AUTHENTICATION|LOGON|PASSWORD|ACCOUNT|ACCESS_DENIED/.test(code)) {
    return new RfbError('auth', /EXPIRED/.test(code) ? 'That password has expired on the other computer.' : /LOCKED|DISABLED/.test(code) ? 'That account is locked or disabled on the other computer.' : 'The user name or password was not accepted.', { needs: ['username', 'password'] });
  }
  if (/DNS/.test(code)) return new RfbError('network', 'No computer was found at that address.');
  if (/CONNECT_FAILED|CONNECT_TRANSPORT|TCP_CONNECT|TIMEOUT|ACTIVATION_TIMEOUT/.test(code)) return new RfbError('network', 'That computer did not answer as a Remote Desktop server. Remote Desktop has to be switched on there first.');
  if (/SECURITY_NEGO|TLS/.test(code)) return new RfbError('network', 'That computer and this app could not agree on a secure connection.');
  // Taken over is not dropped: connecting again would only take it back from whoever has it now.
  if (/DISCONNECTED_BY_OTHER|BY_OTHER_CONNECTION/.test(code)) return new RfbError('taken', 'Somebody else connected to that computer, and it closed this connection.');
  if (code === 'DISCONNECTED' || /BY_USER|RPC_INITIATED|LOGOFF|IDLE_TIMEOUT/.test(code)) return new RfbError('closed', 'The other computer closed the connection.');
  return new RfbError('rdp', sentence ? `${sentence}`.replace(/\s+/g, ' ').trim() : 'The Remote Desktop connection failed.');
}

/**
 * One Remote Desktop connection: one helper process.
 *
 * The same shape as RfbClient, so the service holds either without asking
 * which. Closing it — or this app going away, which closes the pipe — ends
 * the helper.
 */
class RdpClient {
  constructor({ helper, host, port, username = '', password = '', domain = '', fingerprint = '', width = 1920, height = 1080, handlers = {}, spawnProcess = childProcess.spawn }) {
    this.helper = helper;
    this.target = { host, port, username, password, domain, fingerprint, width, height };
    this.handlers = handlers;
    this.spawnProcess = spawnProcess;
    this.reader = new Reader();
    this.child = null;
    this.closed = false;
    this.width = 0;
    this.height = 0;
    this.name = '';
    this.fingerprint = '';
    this.unicode = true;
    this.mask = 0;
    this.held = new Set();
    this.sent = new Map();
    this.log = '';
  }

  #send(bytes) {
    if (this.closed || !this.child?.stdin?.writable) return;
    this.child.stdin.write(bytes);
  }

  async #message() {
    const head = await this.reader.read(5);
    const length = head.readUInt32LE(1);
    return { type: String.fromCharCode(head[0]), payload: length ? await this.reader.read(length) : Buffer.alloc(0) };
  }

  #failure(payload) {
    const text = payload.toString('utf8');
    const cut = text.indexOf('\n');
    return helperError(cut < 0 ? text : text.slice(0, cut), cut < 0 ? '' : text.slice(cut + 1));
  }

  async handshake() {
    if (!this.helper) throw new RfbError('unavailable', 'Remote Desktop support is not part of this build of the app.');
    let child;
    try {
      child = this.spawnProcess(this.helper, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      throw new RfbError('unavailable', `Remote Desktop could not be started: ${error?.message ?? error}`);
    }
    this.child = child;
    child.stdout.on('data', (chunk) => this.reader.push(chunk));
    // What FreeRDP logs: kept short, for the sentence when it exits without saying why.
    child.stderr.on('data', (chunk) => { this.log = (this.log + chunk.toString('utf8')).slice(-2000); });
    child.stdin.on('error', () => {});
    child.on('error', (error) => this.reader.fail(new RfbError('unavailable', `Remote Desktop could not be started: ${error?.message ?? error}`)));
    child.on('close', () => this.reader.fail(new RfbError('closed', 'The Remote Desktop connection ended.')));
    this.#send(connectMessage(this.target));
    // The password has been handed over; it is not kept here as well.
    this.target.password = '';
    for (;;) {
      const { type, payload } = await this.#message();
      if (type === 'E') throw this.#failure(payload);
      if (type !== 'R') continue;
      this.width = payload.readUInt16LE(0);
      this.height = payload.readUInt16LE(2);
      this.unicode = (payload.readUInt16LE(4) & 1) === 1;
      this.fingerprint = payload.subarray(6).toString('utf8');
      return { width: this.width, height: this.height, name: '', fingerprint: this.fingerprint };
    }
  }

  async listen() {
    for (;;) {
      const head = await this.reader.read(5);
      const type = String.fromCharCode(head[0]);
      const length = head.readUInt32LE(1);
      if (type === 'F') {
        /*
         * A picture is read a rectangle at a time, and each rectangle is given
         * bytes of its own. Not for tidiness: what is handed to a window is
         * copied together with the whole block of memory it sits in, so sixty
         * rectangles cut out of one nine-megabyte message were sixty copies of
         * nine megabytes — three seconds to deliver one frame.
         */
        const count = (await this.reader.read(2)).readUInt16LE(0);
        const rects = [];
        let left = length - 2;
        for (let n = 0; n < count; n += 1) {
          const where = await this.reader.read(8);
          const x = where.readUInt16LE(0);
          const y = where.readUInt16LE(2);
          const width = where.readUInt16LE(4);
          const height = where.readUInt16LE(6);
          const size = width * height * 4;
          left -= 8 + size;
          if (left < 0 || x + width > this.width || y + height > this.height) throw new RfbError('protocol', 'The Remote Desktop helper sent a picture that does not fit the screen.');
          rects.push({ x, y, width, height, data: own(await this.reader.read(size)) });
        }
        if (left > 0) await this.reader.read(left);
        this.handlers.frame?.(rects);
        continue;
      }
      const payload = length ? await this.reader.read(length) : Buffer.alloc(0);
      if (type === 'S') {
        this.width = payload.readUInt16LE(0);
        this.height = payload.readUInt16LE(2);
        this.handlers.size?.({ width: this.width, height: this.height });
      } else if (type === 'C') {
        this.handlers.clipboard?.(payload.toString('utf8'));
      } else if (type === 'E') {
        throw this.#failure(payload);
      }
    }
  }

  /** What was copied on this computer, for the other to paste: text, and all of Unicode. */
  clipboard(text) {
    this.#send(frame('x', Buffer.from(String(text).slice(0, 256 * 1024), 'utf8')));
  }

  request(incremental) {
    this.#send(frame('r', Buffer.from([incremental ? 1 : 0])));
  }

  pointer(x, y, buttons) {
    const px = Math.max(0, Math.min(Math.max(0, this.width - 1), Math.round(Number(x) || 0)));
    const py = Math.max(0, Math.min(Math.max(0, this.height - 1), Math.round(Number(y) || 0)));
    const mask = Number(buttons) & 0x7f;
    for (const event of pointerEvents(px, py, mask, this.mask)) {
      const body = Buffer.alloc(6);
      body.writeUInt16LE(event.flags, 0);
      body.writeUInt16LE(event.x, 2);
      body.writeUInt16LE(event.y, 4);
      this.#send(frame('m', body));
    }
    this.mask = mask;
  }

  wheel(x, y, right, down) {
    const px = Math.max(0, Math.min(Math.max(0, this.width - 1), Math.round(Number(x) || 0)));
    const py = Math.max(0, Math.min(Math.max(0, this.height - 1), Math.round(Number(y) || 0)));
    for (const event of wheelEvents(px, py, right, down)) {
      const body = Buffer.alloc(6);
      body.writeUInt16LE(event.flags, 0);
      body.writeUInt16LE(event.x, 2);
      body.writeUInt16LE(event.y, 4);
      this.#send(frame('m', body));
    }
  }

  key(keysym, down, code) {
    const value = Number(keysym);
    if (!Number.isInteger(value) || value <= 0 || value > 0x1fffffff) return;
    for (const event of keyEvents({ keysym: value, down: Boolean(down), code: typeof code === 'string' ? code : '' }, this.held, this.sent, this.unicode)) {
      if (event.kind === 'scancode') {
        const body = Buffer.alloc(3);
        body.writeUInt16LE(event.flags, 0);
        body[2] = event.code;
        this.#send(frame('s', body));
      } else {
        const body = Buffer.alloc(4);
        body.writeUInt16LE(event.flags, 0);
        body.writeUInt16LE(event.code, 2);
        this.#send(frame('u', body));
      }
    }
  }

  /** Text typed out, a character at a time: characters as characters, a new line as Enter. */
  type(text) {
    for (const character of String(text)) {
      const point = character.codePointAt(0);
      const keysym = point === 10 || point === 13 ? 0xff0d : point === 9 ? 0xff09 : point <= 0xff ? point : 0x01000000 + point;
      if (point < 0x20 && keysym < 0xff00) continue;
      // Typed with nothing held, whatever happens to be held on the real keyboard.
      const held = new Set();
      const sent = new Map();
      for (const down of [true, false]) {
        for (const event of keyEvents({ keysym, down, code: '' }, held, sent, this.unicode)) {
          const body = Buffer.alloc(event.kind === 'scancode' ? 3 : 4);
          body.writeUInt16LE(event.flags, 0);
          if (event.kind === 'scancode') body[2] = event.code;
          else body.writeUInt16LE(event.code, 2);
          this.#send(frame(event.kind === 'scancode' ? 's' : 'u', body));
        }
      }
    }
  }

  close() {
    if (this.closed) return;
    this.#send(frame('q'));
    this.closed = true;
    const child = this.child;
    if (!child) return;
    try { child.stdin.end(); } catch { /* already gone */ }
    // Asked nicely first; a helper still there a moment later is stopped.
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 1500);
    timer.unref?.();
    child.once('close', () => clearTimeout(timer));
  }
}

module.exports = { RdpClient, own, keyEvents, pointerEvents, wheelEvents, connectMessage, helperError, codeForKeysym, usKey, SCANCODES, frame };
