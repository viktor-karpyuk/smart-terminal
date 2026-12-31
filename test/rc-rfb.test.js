'use strict';

/**
 * Remote Control's protocol, against a server played by the test.
 *
 * What is held here is what cannot be seen by looking at a screen that works:
 * that the password check is the one a real server computes, that a Mac's
 * sign-in never sends the password in the clear, that every way a server packs
 * a picture comes out as the same pixels — and that a server which lies about
 * sizes is stopped by a sentence rather than by running out of memory.
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { RfbClient, ENCODING, desEncryptBlock, vncResponse, decodeZrle, keysymOf } = require('../electron/rc-rfb');
const { wire, fakeServer, deflater, rectHead, update, u16, u32 } = require('./rc-fake');

function connect(options = {}, credentials = {}, wireOptions = {}) {
  const { client: socket, server: far } = wire(wireOptions);
  const server = fakeServer(far, options);
  const events = { frames: [], sizes: [], cursors: [], clipboard: [], bells: 0 };
  const client = new RfbClient({
    socket,
    ...credentials,
    handlers: {
      frame: (rects) => { events.frames.push(rects); events.onFrame?.(rects); },
      size: (size) => events.sizes.push(size),
      cursor: (cursor) => events.cursors.push(cursor),
      clipboard: (text) => events.clipboard.push(text),
      bell: () => { events.bells += 1; },
    },
  });
  const frame = () => new Promise((resolve) => { events.onFrame = resolve; });
  return { client, server, events, socket, frame };
}

/** Pixels as the client asks for them: red, green, blue and a spare byte. */
function pixels(width, height, colour) {
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = colour(x, y);
      out.set([r, g, b, 0], (y * width + x) * 4);
    }
  }
  return out;
}
const shown = (data) => { const out = Buffer.from(data); for (let at = 3; at < out.length; at += 4) out[at] = 255; return out; };

test('DES is the published DES', () => {
  const out = desEncryptBlock(Buffer.from('133457799BBCDFF1', 'hex'), Buffer.from('0123456789ABCDEF', 'hex'));
  assert.equal(out.toString('hex').toUpperCase(), '85E813540F0AB405');
  // Where this Node still has single DES, the two agree on anything.
  if (crypto.getCiphers().includes('des-ecb')) {
    const key = crypto.randomBytes(8);
    const block = crypto.randomBytes(8);
    const cipher = crypto.createCipheriv('des-ecb', key, null);
    cipher.setAutoPadding(false);
    assert.deepEqual(desEncryptBlock(key, block), Buffer.concat([cipher.update(block), cipher.final()]));
  }
});

test("a VNC password answers the challenge the way every server expects: eight characters, bits turned round", () => {
  const challenge = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  // The key for "password" with each byte's bits reversed is 0e86ceceeef64e26.
  const turned = Buffer.from('0e86ceceeef64e26', 'hex');
  const expected = Buffer.concat([desEncryptBlock(turned, challenge.subarray(0, 8)), desEncryptBlock(turned, challenge.subarray(8))]);
  assert.deepEqual(vncResponse('password', challenge), expected);
  assert.deepEqual(vncResponse('passwordAndMore', challenge), expected, 'only the first eight count');
});

test('with nothing to sign in to, it learns the screen and asks for pixels a canvas can take as they come', async () => {
  const { client, server } = connect({ width: 1280, height: 800, name: 'studio' });
  assert.deepEqual(await client.handshake(), { width: 1280, height: 800, name: 'studio' });
  await server.next('encodings', { fresh: false });
  assert.equal(server.state.version, 'RFB 003.008');
  assert.equal(server.state.shared, 1, 'whoever else is looking is left looking');
  // 32 bits, 24 deep, little-endian, true colour, 255 a channel, red first.
  assert.equal(server.state.format.toString('hex'), '20180001' + '00ff00ff00ff' + '000810' + '000000');
  assert.deepEqual(server.state.encodings, [16, 5, 1, 0, -239, -223, -224]);
  client.close();
});

test('a server from before 3.8, and Apple\'s own version number, are both spoken to', async () => {
  const old = connect({ version: '003.003' });
  await old.client.handshake();
  assert.equal(old.server.state.version, 'RFB 003.003');
  const apple = connect({ version: '003.889' });
  await apple.client.handshake();
  assert.equal(apple.server.state.version, 'RFB 003.008');
});

test('a VNC password gets in, a wrong one is said to be wrong, and none at all is asked for', async () => {
  const good = connect({ security: [2], password: 'sesame' }, { password: 'sesame' });
  await good.client.handshake();

  const bad = connect({ security: [2], password: 'sesame' }, { password: 'guess' });
  await assert.rejects(bad.client.handshake(), (error) => error.code === 'auth' && /not accepted/.test(error.message) && error.needs.join() === 'password');

  const none = connect({ security: [2], password: 'sesame' });
  await assert.rejects(none.client.handshake(), (error) => error.code === 'needs' && error.needs.join() === 'password');
});

test("a Mac's own accounts: the name and password arrive, and neither crossed in the clear", async () => {
  const seen = [];
  const mac = connect({ security: [30, 33, 36], username: 'ana', password: 'c0rrect horse' }, { username: 'ana', password: 'c0rrect horse' });
  mac.socket.write = ((write) => (bytes) => { seen.push(Buffer.from(bytes)); write(bytes); })(mac.socket.write);
  await mac.client.handshake();
  assert.equal(mac.server.state.chosen, 30);
  assert.deepEqual(mac.server.state.credentials, { username: 'ana', password: 'c0rrect horse' });
  const sent = Buffer.concat(seen).toString('latin1');
  assert.ok(!sent.includes('c0rrect horse') && !sent.includes('ana'));

  const wrong = connect({ security: [30], username: 'ana', password: 'right' }, { username: 'ana', password: 'wrong' });
  await assert.rejects(wrong.client.handshake(), (error) => error.code === 'auth' && error.needs.join() === 'username,password');

  const nameless = connect({ security: [30], username: 'ana', password: 'right' }, { password: 'right' });
  await assert.rejects(nameless.client.handshake(), (error) => error.code === 'needs' && error.needs.join() === 'username,password');
});

test('with both on offer, a user name chooses the Mac sign-in and none chooses the VNC password', async () => {
  const named = connect({ security: [2, 30], username: 'ana', password: 'pw' }, { username: 'ana', password: 'pw' });
  await named.client.handshake();
  assert.equal(named.server.state.chosen, 30);
  const plain = connect({ security: [30, 2], password: 'pw' }, { password: 'pw' });
  await plain.client.handshake();
  assert.equal(plain.server.state.chosen, 2);
});

test('something that is not VNC, a server that refuses, and one with only unknown sign-ins each say which', async () => {
  const { client: socket, server: far } = wire();
  const client = new RfbClient({ socket });
  far.write('SSH-2.0-OpenSSH_9.6\r\n');
  await assert.rejects(client.handshake(), (error) => error.code === 'not-vnc');

  const refused = connect({ security: [] });
  await assert.rejects(refused.client.handshake(), (error) => error.code === 'refused' && error.message === 'not for you');

  const strange = connect({ security: [19, 33] });
  await assert.rejects(strange.client.handshake(), (error) => error.code === 'unsupported' && /19, 33/.test(error.message));
});

test('a raw rectangle, a copied one, a new pointer and a resized screen all arrive as what they are', async () => {
  const { client, server, events, frame } = connect({ width: 8, height: 6 });
  await client.handshake();
  client.listen().catch(() => {});
  client.request(false);
  assert.deepEqual(await server.next('request'), { type: 'request', incremental: false, width: 8, height: 6 });

  const raw = pixels(3, 2, (x, y) => [x * 10, y * 20, 200]);
  const cursorPixels = pixels(2, 2, () => [255, 255, 255]);
  let waiting = frame();
  server.send(update(
    Buffer.concat([rectHead(1, 1, 3, 2, ENCODING.raw), raw]),
    Buffer.concat([rectHead(4, 3, 2, 2, ENCODING.copyRect), u16(0, 0)]),
    // A 2×2 pointer whose mask shows the top-left and bottom-right pixels only.
    Buffer.concat([rectHead(1, 0, 2, 2, ENCODING.cursor), cursorPixels, Buffer.from([0b10000000, 0b01000000])]),
  ));
  const rects = await waiting;
  assert.equal(rects.length, 2, 'the pointer is not part of the picture');
  assert.deepEqual({ ...rects[0], data: null }, { x: 1, y: 1, width: 3, height: 2, data: null });
  assert.deepEqual(rects[0].data, shown(raw), 'the spare byte says opaque, and nothing else changed');
  assert.deepEqual(rects[1], { x: 4, y: 3, width: 2, height: 2, copy: { x: 0, y: 0 } });
  assert.equal(events.cursors.length, 1);
  assert.deepEqual([events.cursors[0].x, events.cursors[0].y, events.cursors[0].width], [1, 0, 2]);
  assert.deepEqual([...events.cursors[0].data].filter((_, at) => at % 4 === 3), [255, 0, 0, 255]);

  waiting = frame();
  server.send(update(rectHead(0, 0, 20, 10, ENCODING.desktopSize), Buffer.concat([rectHead(18, 8, 2, 2, ENCODING.raw), pixels(2, 2, () => [1, 2, 3])])));
  await waiting;
  assert.deepEqual(events.sizes, [{ width: 20, height: 10 }]);
  client.request(true);
  assert.deepEqual(await server.next('request'), { type: 'request', incremental: true, width: 20, height: 10 }, 'the next request is for the new size');

  // The bell and the other computer's clipboard.
  server.send(Buffer.concat([Buffer.from([2]), Buffer.from([3, 0, 0, 0]), u32(5), Buffer.from('hello')]));
  waiting = frame();
  server.send(update());
  await waiting;
  assert.equal(events.bells, 1);
  assert.deepEqual(events.clipboard, ['hello']);
  client.close();
});

test('hextile: a background, boxes in one colour, boxes in their own, and a tile sent raw', async () => {
  const { client, server, frame } = connect({ width: 40, height: 20 });
  await client.handshake();
  client.listen().catch(() => {});
  // 20×18 is four tiles: 16×16, 4×16, 16×2, 4×2.
  const expected = pixels(20, 18, () => [9, 9, 9]);
  const paint = (x, y, w, h, colour) => { for (let yy = y; yy < y + h; yy += 1) for (let xx = x; xx < x + w; xx += 1) expected.set(colour, (yy * 20 + xx) * 4); };
  const body = [];
  // Tile 1: background and foreground named, two boxes in the foreground.
  body.push(Buffer.from([2 | 4 | 8, 9, 9, 9, 0, 200, 0, 0, 0, 2, (1 << 4) | 2, (2 << 4) | 0, (10 << 4) | 10, (5 << 4) | 5]));
  paint(1, 2, 3, 1, [200, 0, 0]);
  paint(10, 10, 6, 6, [200, 0, 0]);
  // Tile 2: the same background, one box with a colour of its own.
  body.push(Buffer.from([8 | 16, 1, 0, 50, 60, 0, (0 << 4) | 0, (1 << 4) | 1]));
  paint(16, 0, 2, 2, [0, 50, 60]);
  // Tile 3: raw.
  const rawTile = pixels(16, 2, (x, y) => [x, y, 77]);
  body.push(Buffer.from([1]), rawTile);
  for (let y = 0; y < 2; y += 1) for (let x = 0; x < 16; x += 1) expected.set([x, y, 77], ((16 + y) * 20 + x) * 4);
  // Tile 4: nothing said, so the background it already knows.
  body.push(Buffer.from([0]));
  const waiting = frame();
  server.send(update(Buffer.concat([rectHead(5, 1, 20, 18, ENCODING.hextile), ...body])));
  const [rect] = await waiting;
  assert.deepEqual(rect.data, shown(expected));
  client.close();
});

/** One ZRLE tile, packed the way the test says, from the pixels it should come out as. */
function zrleTile(source, width, left, top, tw, th, how) {
  const at = (x, y) => { const o = ((top + y) * width + left + x) * 4; return [source[o], source[o + 1], source[o + 2]]; };
  const all = [];
  for (let y = 0; y < th; y += 1) for (let x = 0; x < tw; x += 1) all.push(at(x, y));
  const key = (c) => c.join(',');
  const palette = [...new Map(all.map((c) => [key(c), c])).values()];
  const index = (c) => palette.findIndex((p) => key(p) === key(c));
  const run = (length) => { const out = []; let left2 = length - 1; while (left2 >= 255) { out.push(255); left2 -= 255; } out.push(left2); return out; };
  const runs = [];
  for (const c of all) {
    const last = runs[runs.length - 1];
    if (last && key(last.c) === key(c)) last.n += 1;
    else runs.push({ c, n: 1 });
  }
  if (how === 'raw') return Buffer.from([0, ...all.flat()]);
  if (how === 'solid') return Buffer.from([1, ...all[0]]);
  if (how === 'packed') {
    const bits = palette.length === 2 ? 1 : palette.length <= 4 ? 2 : 4;
    const out = [palette.length, ...palette.flat()];
    for (let y = 0; y < th; y += 1) {
      const row = new Array(Math.ceil((tw * bits) / 8)).fill(0);
      for (let x = 0; x < tw; x += 1) row[(x * bits) >> 3] |= index(at(x, y)) << (8 - bits - ((x * bits) & 7));
      out.push(...row);
    }
    return Buffer.from(out);
  }
  if (how === 'rle') return Buffer.from([128, ...runs.flatMap((r) => [...r.c, ...run(r.n)])]);
  // Palette runs: a lone pixel is its index, a run is the index with the top bit and a length.
  return Buffer.from([128 + palette.length, ...palette.flat(), ...runs.flatMap((r) => (r.n === 1 ? [index(r.c)] : [index(r.c) | 128, ...run(r.n)]))]);
}

test('ZRLE: every way a tile can be packed comes out as the same pixels, over one stream that carries on', async () => {
  const { client, server, frame } = connect({ width: 200, height: 100 }, {}, { chunk: 7 });
  await client.handshake();
  client.listen().catch(() => {});
  const pack = deflater();
  // 70×66 is four tiles: 64×64, 6×64, 64×2, 6×2.
  const first = pixels(70, 66, (x, y) => {
    if (x < 64 && y < 64) return [x * 3, y * 3, (x ^ y) & 255];           // raw: every pixel its own
    if (x >= 64 && y < 64) return [5, 6, 7];                               // one colour
    if (x < 64) return [[0, 0, 0], [255, 255, 255], [255, 0, 0]][(x + y) % 3]; // three colours: two bits each
    return y === 64 ? [1, 2, 3] : [4, 5, 6];                               // runs
  });
  const tiles = [
    zrleTile(first, 70, 0, 0, 64, 64, 'raw'), zrleTile(first, 70, 64, 0, 6, 64, 'solid'),
    zrleTile(first, 70, 0, 64, 64, 2, 'packed'), zrleTile(first, 70, 64, 64, 6, 2, 'rle'),
  ];
  const packed = await pack(Buffer.concat(tiles));
  let waiting = frame();
  server.send(update(Buffer.concat([rectHead(10, 20, 70, 66, ENCODING.zrle), u32(packed.length), packed])));
  assert.deepEqual((await waiting)[0].data, shown(first));

  // A second rectangle on the same stream: long runs out of a palette, and two colours a bit each.
  const second = pixels(64, 64, (x, y) => (y < 40 ? [10, 20, 30] : x === 3 ? [9, 9, 9] : [200, 100, 50]));
  const third = pixels(13, 3, (x, y) => ((x + y) % 2 ? [0, 0, 0] : [255, 255, 255]));
  const two = await pack(zrleTile(second, 64, 0, 0, 64, 64, 'palette-rle'));
  const three = await pack(zrleTile(third, 13, 0, 0, 13, 3, 'packed'));
  waiting = frame();
  server.send(update(
    Buffer.concat([rectHead(0, 0, 64, 64, ENCODING.zrle), u32(two.length), two]),
    Buffer.concat([rectHead(100, 90, 13, 3, ENCODING.zrle), u32(three.length), three]),
  ));
  const rects = await waiting;
  assert.deepEqual(rects[0].data, shown(second));
  assert.deepEqual(rects[1].data, shown(third));
  client.close();
});

test('a server that lies about sizes is stopped with a sentence', async () => {
  const huge = connect({ width: 40000, height: 40000 });
  await assert.rejects(huge.client.handshake(), (error) => error.code === 'protocol' && /40000×40000/.test(error.message));

  const outside = connect({ width: 8, height: 6 });
  await outside.client.handshake();
  const ended = outside.client.listen();
  outside.server.send(update(Buffer.concat([rectHead(6, 0, 4, 2, ENCODING.raw), pixels(4, 2, () => [0, 0, 0])])));
  await assert.rejects(ended, (error) => error.code === 'protocol' && /outside its own screen/.test(error.message));

  // A tile that says it is one colour and then stops, and a run that goes past its tile's edge.
  assert.throws(() => decodeZrle(Buffer.from([1, 9]), 4, 4), /ended before it was whole/);
  assert.throws(() => decodeZrle(Buffer.from([128, 1, 2, 3, 200]), 4, 4), /ran past its own edge/);
  assert.throws(() => decodeZrle(Buffer.from([2, 0, 0, 0, 1, 1, 1]), 4, 4), /ended before it was whole/);
  assert.throws(() => decodeZrle(Buffer.from([50]), 4, 4), /does not know/);

  // A compressed rectangle that unpacks to far more than its pixels could be.
  const bomb = connect({ width: 8, height: 6 });
  await bomb.client.handshake();
  const over = bomb.client.listen();
  const packed = await deflater()(Buffer.alloc(4 * 1024 * 1024));
  bomb.server.send(update(Buffer.concat([rectHead(0, 0, 8, 6, ENCODING.zrle), u32(packed.length), packed])));
  await assert.rejects(over, (error) => error.code === 'protocol');

  const unknown = connect({ width: 8, height: 6 });
  await unknown.client.handshake();
  const stopped = unknown.client.listen();
  unknown.server.send(update(rectHead(0, 0, 2, 2, 7)));
  await assert.rejects(stopped, /did not ask for \(encoding 7\)/);
});

test('the pointer, keys, typed text and the clipboard go out as the protocol writes them', async () => {
  const { client, server } = connect({ width: 100, height: 50 });
  await client.handshake();
  client.pointer(10.4, 20, 1);
  client.pointer(5000, -3, 4);
  client.wheel(30, 40, 0, 240);
  client.wheel(30, 40, -120, 60);
  client.key(0xff0d, true);
  client.key(0xff0d, false);
  client.key(-1, true);
  client.key('nonsense', true);
  client.type('añ€\n');
  client.clipboard('café ✓\r\nline');
  await server.next('clipboard', { fresh: false });
  assert.deepEqual(server.of('pointer'), [
    { type: 'pointer', buttons: 1, x: 10, y: 20 },
    { type: 'pointer', buttons: 4, x: 99, y: 0 },
    // The wheel: a click of a button for each whole notch, with the right button still held, and nothing for a part of one.
    { type: 'pointer', buttons: 4 | 16, x: 30, y: 40 }, { type: 'pointer', buttons: 4, x: 30, y: 40 },
    { type: 'pointer', buttons: 4 | 16, x: 30, y: 40 }, { type: 'pointer', buttons: 4, x: 30, y: 40 },
    { type: 'pointer', buttons: 4 | 32, x: 30, y: 40 }, { type: 'pointer', buttons: 4, x: 30, y: 40 },
  ], 'a place off the screen is its nearest edge');
  assert.deepEqual(server.of('key').map((key) => [key.keysym, key.down]), [
    [0xff0d, true], [0xff0d, false],
    [0x61, true], [0x61, false], [0xf1, true], [0xf1, false], [0x010020ac, true], [0x010020ac, false], [0xff0d, true], [0xff0d, false],
  ]);
  assert.deepEqual(server.of('clipboard'), [{ type: 'clipboard', text: 'café ?\nline' }]);
  assert.equal(keysymOf(0x7f), 0, 'what is not a character is not typed');
  client.close();
});

test('the other end hanging up ends the listening, once, with a reason', async () => {
  const { client, server } = connect();
  await client.handshake();
  const ended = client.listen();
  server.close();
  await assert.rejects(ended, (error) => error.code === 'closed');
});
