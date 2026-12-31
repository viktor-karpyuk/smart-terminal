'use strict';

/**
 * Remote Control's Remote Desktop side, with a helper that is not one.
 *
 * The helper itself is FreeRDP and is tried against real servers by hand. What
 * is held here is everything this app decides around it: which key events a
 * key press becomes, what the pointer's buttons turn into, what is said when
 * the helper says it failed — and that the password goes down the pipe and
 * nowhere else.
 */

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const { RdpClient, keyEvents, pointerEvents, wheelEvents, connectMessage, helperError, codeForKeysym, usKey, SCANCODES, frame } = require('../electron/rc-rdp');

const down = (keysym, code, held = new Set(), sent = new Map(), unicode = true) => keyEvents({ keysym, down: true, code }, held, sent, unicode);
const brief = (events) => events.map((one) => `${one.kind[0]}${one.flags ? `/${one.flags.toString(16)}` : ''}:${one.code.toString(16)}`).join(' ');

test('a key pressed on the keyboard is that key, whatever it types', () => {
  // The physical key: what every Remote Desktop server takes, read there in its own layout.
  assert.equal(brief(down(0x61, 'KeyA')), 's:1e');
  assert.equal(brief(down(0xf1, 'Semicolon')), 's:27', 'the key right of L, which is ñ on a Spanish keyboard at both ends');
  assert.equal(brief(down(0x20, 'Space')), 's:39');
  assert.equal(brief(down(0xff0d, 'Enter')), 's:1c');
  // The keys beside the main block are marked extended.
  assert.equal(brief(down(0xff51, 'ArrowLeft')), 's/100:4b');
  assert.equal(brief(down(0xffff, 'Delete')), 's/100:53');
  assert.equal(brief(down(0xffe2, 'ShiftRight')), 's:36');
  // A shortcut is its keys, and each comes up the way it went down, in any order.
  const held = new Set();
  const sent = new Map();
  assert.equal(brief(down(0xffe3, 'ControlLeft', held, sent)), 's:1d');
  assert.equal(brief(down(0x63, 'KeyC', held, sent)), 's:2e');
  assert.equal(brief(keyEvents({ keysym: 0xffe3, down: false, code: 'ControlLeft' }, held, sent)), 's/8000:1d');
  assert.equal(brief(keyEvents({ keysym: 0x63, down: false, code: 'KeyC' }, held, sent)), 's/8000:2e');
  assert.equal(held.size, 0);
  assert.deepEqual(keyEvents({ keysym: 0x7a, down: false, code: 'KeyZ' }, held, sent), [], 'a key that never went down does not come up');
});

test('text with no key to name — pasted, or composed with Option — goes as characters', () => {
  assert.equal(brief(down(0x40, '')), 'u:40', '@ from Option+2 arrives as @ whatever the other keyboard is');
  assert.equal(brief(down(0xf1, '')), 'u:f1');
  assert.equal(brief(down(0x010020ac, '')), 'u:20ac');
  assert.equal(brief(down(0x0101f600, '')), 'u:d83d u:de00', 'past the first plane it is two units');
  const sent = new Map();
  down(0x41, '', new Set(), sent);
  assert.equal(brief(keyEvents({ keysym: 0x41, down: false, code: '' }, new Set(), sent)), 'u/8000:41');
});

test('a key from a menu, with no physical key named, is the key it would be', () => {
  assert.equal(codeForKeysym(0xffe9), 'AltLeft');
  assert.equal(codeForKeysym(0x74), 'KeyT');
  assert.equal(codeForKeysym(0xffc1), 'F4');
  // Ctrl+Alt+T, as the Keys menu sends it: with a command key held, the letter is its key and not text.
  const held = new Set();
  const sent = new Map();
  const all = [0xffe3, 0xffe9, 0x74].map((keysym) => brief(down(keysym, '', held, sent)));
  assert.deepEqual(all, ['s:1d', 's:38', 's:14']);
  keyEvents({ keysym: 0xffe3, down: false, code: '' }, held, sent);
  keyEvents({ keysym: 0xffe9, down: false, code: '' }, held, sent);
  assert.equal(held.size, 0);
  assert.equal(brief(down(0xffeb, '')), 's/100:5b');
  assert.equal(brief(down(0xff1b, '')), 's:1');
});

test('a server that takes no characters is sent the US key that types one', () => {
  const sent = new Map();
  assert.equal(brief(down(0x40, '', new Set(), sent, false)), 's:2a s:3', 'Shift held for it');
  assert.equal(brief(keyEvents({ keysym: 0x40, down: false, code: '' }, new Set(), sent, false)), 's/8000:3 s/8000:2a', 'and let go after');
  assert.equal(brief(down(0x61, '', new Set(), new Map(), false)), 's:1e');
  assert.deepEqual(usKey(0x7b), { code: 'BracketLeft', shift: true });
  assert.equal(usKey(0xf1), null);
  assert.deepEqual(down(0xf1, '', new Set(), new Map(), false), [], 'what no US key types is not typed, rather than typed wrong');
  for (const code of Object.keys(SCANCODES)) assert.ok(SCANCODES[code] > 0 && SCANCODES[code] < 0x200, code);
});

test("the pointer's buttons and wheel become Remote Desktop's own", () => {
  const flags = (events) => events.map((one) => one.flags.toString(16));
  assert.deepEqual(flags(pointerEvents(10, 20, 0, 0)), ['800'], 'a move');
  assert.deepEqual(flags(pointerEvents(10, 20, 1, 0)), ['800', '9000'], 'left down');
  assert.deepEqual(flags(pointerEvents(10, 20, 0, 1)), ['800', '1000'], 'left up');
  assert.deepEqual(flags(pointerEvents(10, 20, 4, 0)), ['800', 'a000'], "VNC's third button is the right one");
  assert.deepEqual(flags(pointerEvents(10, 20, 2, 0)), ['800', 'c000'], 'and its second the middle');
  assert.deepEqual(flags(pointerEvents(10, 20, 8, 0)), ['800', '278'], 'a notch up');
  assert.deepEqual(flags(pointerEvents(10, 20, 16, 0)), ['800', '388'], 'a notch down');
  assert.deepEqual(flags(pointerEvents(10, 20, 0, 8)), ['800'], "the wheel's button coming up is nothing");
  assert.deepEqual(pointerEvents(7, 9, 1, 0)[1], { flags: 0x9000, x: 7, y: 9 });
});

test('a wheel turned by parts of a notch is told in parts, never more than a notch to an event', () => {
  const flags = (events) => events.map((one) => one.flags.toString(16));
  assert.deepEqual(flags(wheelEvents(1, 2, 0, 120)), ['388'], 'a notch down, as the buttons said it');
  assert.deepEqual(flags(wheelEvents(1, 2, 0, -120)), ['278'], 'and up');
  assert.deepEqual(flags(wheelEvents(1, 2, 120, 0)), ['478'], 'to the right');
  assert.deepEqual(flags(wheelEvents(1, 2, -120, 0)), ['588'], 'to the left');
  assert.deepEqual(flags(wheelEvents(1, 2, 0, 12)), ['3f4'], 'a tenth of a notch down');
  assert.deepEqual(flags(wheelEvents(1, 2, 0, -1)), ['201'], 'the smallest turn there is');
  assert.deepEqual(flags(wheelEvents(1, 2, 0, 300)), ['388', '388', '3c4'], 'two notches and a half');
  assert.deepEqual(flags(wheelEvents(1, 2, 30, -30)), ['21e', '41e'], 'both ways at once');
  assert.equal(wheelEvents(1, 2, 0, 1e9).length, 10, 'no more than ten notches, whatever is asked');
  assert.deepEqual(wheelEvents(1, 2, 'x', NaN), []);
  assert.deepEqual(wheelEvents(7, 9, 0, 120)[0], { flags: 0x388, x: 7, y: 9 });
});

test('what the helper says went wrong is said in words somebody can act on', () => {
  assert.deepEqual([helperError('AUTHENTICATION_FAILED', '').code, helperError('ERRCONNECT_LOGON_FAILURE', 'x').needs], ['auth', ['username', 'password']]);
  assert.match(helperError('ERRCONNECT_PASSWORD_EXPIRED', '').message, /expired/);
  assert.match(helperError('ERRCONNECT_ACCOUNT_LOCKED_OUT', '').message, /locked/);
  const changed = helperError('CERTIFICATE_CHANGED', 'aa:bb');
  assert.deepEqual([changed.code, changed.fingerprint], ['certificate', 'aa:bb']);
  assert.match(helperError('ERRCONNECT_CONNECT_TRANSPORT_FAILED', '').message, /switched on there/);
  assert.match(helperError('ERRCONNECT_DNS_NAME_NOT_FOUND', '').message, /No computer/);
  assert.equal(helperError('DISCONNECTED', '').code, 'closed');
  const taken = helperError('ERRINFO_DISCONNECTED_BY_OTHER_CONNECTION', '');
  assert.match(taken.message, /Somebody else/);
  assert.equal(taken.code, 'taken', 'not "dropped": trying again would only take it back');
  assert.equal(helperError('SOMETHING_NEW', 'It  said\nthis.').message, 'It said this.');
});

/** A helper that says what the test tells it to, and keeps what it was told. */
function fakeHelper() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.writable = true;
  child.told = [];
  child.stdin.write = (bytes) => {
    let at = 0;
    while (at < bytes.length) {
      const length = bytes.readUInt32LE(at + 1);
      child.told.push({ type: String.fromCharCode(bytes[at]), payload: bytes.subarray(at + 5, at + 5 + length) });
      at += 5 + length;
    }
  };
  child.stdin.end = () => { child.stdin.writable = false; setImmediate(() => child.emit('close', 0)); };
  child.kill = () => child.emit('close', 9);
  child.say = (type, payload = Buffer.alloc(0)) => setImmediate(() => child.stdout.emit('data', frame(type, payload)));
  const spawned = [];
  return { child, spawned, spawnProcess: (file, args, options) => { spawned.push({ file, args, options }); return child; } };
}

function ready(width, height, flags, fingerprint) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(width, 0);
  head.writeUInt16LE(height, 2);
  head.writeUInt16LE(flags, 4);
  return Buffer.concat([head, Buffer.from(fingerprint)]);
}

test('a connection is one helper: told where and who on the pipe, never on the command line', async () => {
  const { child, spawned, spawnProcess } = fakeHelper();
  const frames = [];
  const sizes = [];
  const client = new RdpClient({
    helper: '/somewhere/rc-rdp-helper', host: '192.168.1.99', port: 3389, username: 'ana', password: 'hunter2', domain: 'OFFICE',
    fingerprint: 'aa:bb', width: 1600, height: 900, spawnProcess, handlers: { frame: (rects) => frames.push(rects), size: (size) => sizes.push(size) },
  });
  const shaking = client.handshake();
  child.say('R', ready(1920, 1080, 1, 'aa:bb'));
  assert.deepEqual(await shaking, { width: 1920, height: 1080, name: '', fingerprint: 'aa:bb' });
  assert.deepEqual([spawned[0].file, spawned[0].args], ['/somewhere/rc-rdp-helper', []], 'nothing about the connection is an argument');
  assert.equal(child.told[0].type, 'c');
  assert.deepEqual(child.told[0].payload, connectMessage({ host: '192.168.1.99', port: 3389, username: 'ana', domain: 'OFFICE', password: 'hunter2', fingerprint: 'aa:bb', width: 1600, height: 900 }).subarray(5));
  assert.equal(client.target.password, '', 'and once handed over it is not kept');

  const ended = client.listen();
  const pixels = Buffer.alloc(2 * 1 * 4, 7);
  const head = Buffer.alloc(2 + 8);
  head.writeUInt16LE(1, 0);
  head.writeUInt16LE(10, 2);
  head.writeUInt16LE(20, 4);
  head.writeUInt16LE(2, 6);
  head.writeUInt16LE(1, 8);
  child.say('F', Buffer.concat([head, pixels]));
  const size = Buffer.alloc(4);
  size.writeUInt16LE(1280, 0);
  size.writeUInt16LE(720, 2);
  child.say('S', size);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(frames, [[{ x: 10, y: 20, width: 2, height: 1, data: pixels }]]);
  assert.deepEqual(sizes, [{ width: 1280, height: 720 }]);

  child.told.length = 0;
  client.request(true);
  client.pointer(5000, -4, 1);
  client.key(0x61, true, 'KeyA');
  client.type('é\n');
  assert.deepEqual(child.told.map((one) => `${one.type}:${one.payload.toString('hex')}`), [
    'r:01',
    'm:0008ff040000', 'm:0090ff040000',
    's:00001e',
    'u:0000e900', 'u:0080e900', 's:00001c', 's:00801c',
  ], 'a place off the screen is its nearest edge');

  child.say('E', Buffer.from('ERRINFO_LOGOFF_BY_USER\nbye'));
  await assert.rejects(ended, (error) => error.code === 'closed');
  client.close();
  assert.equal(child.told.at(-1).type, 'q');
});

test('a refusal while connecting says which kind, and a build with no helper says that', async () => {
  const wrong = fakeHelper();
  const client = new RdpClient({ helper: '/x', host: 'h', port: 3389, username: 'u', password: 'p', spawnProcess: wrong.spawnProcess });
  const shaking = client.handshake();
  wrong.child.say('E', Buffer.from('AUTHENTICATION_FAILED\nno'));
  await assert.rejects(shaking, (error) => error.code === 'auth' && error.needs.join() === 'username,password');

  await assert.rejects(new RdpClient({ helper: null, host: 'h', port: 1 }).handshake(), (error) => error.code === 'unavailable');

  const gone = fakeHelper();
  const dying = new RdpClient({ helper: '/x', host: 'h', port: 3389, username: 'u', password: 'p', spawnProcess: gone.spawnProcess }).handshake();
  setImmediate(() => gone.child.emit('close', 1));
  await assert.rejects(dying, (error) => error.code === 'closed');

  const picture = fakeHelper();
  const lying = new RdpClient({ helper: '/x', host: 'h', port: 3389, username: 'u', password: 'p', spawnProcess: picture.spawnProcess });
  const up = lying.handshake();
  picture.child.say('R', ready(8, 6, 0, ''));
  await up;
  assert.equal(lying.unicode, false);
  const listening = lying.listen();
  const head = Buffer.alloc(10);
  head.writeUInt16LE(1, 0);
  head.writeUInt16LE(6, 2);
  head.writeUInt16LE(0, 4);
  head.writeUInt16LE(4, 6);
  head.writeUInt16LE(1, 8);
  picture.child.say('F', Buffer.concat([head, Buffer.alloc(16)]));
  await assert.rejects(listening, (error) => error.code === 'protocol', 'a rectangle past the edge of the screen is not drawn');
});
