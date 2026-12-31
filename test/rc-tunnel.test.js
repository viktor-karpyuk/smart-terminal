'use strict';

/**
 * Remote Control across the internet: two apps joined through a relay that
 * is not trusted.
 *
 * The relay here is the test's own, so it can do what a hostile one would:
 * read everything, change a byte, play a message twice, hand one side a hello
 * of its own making. What is held is that none of that gets it anything —
 * the bytes it sees are not the screen, and anything it alters ends the
 * session instead of being believed — and that with an honest relay a
 * connection made to the local port comes out, byte for byte, at the other
 * computer's screen-sharing port.
 */

const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');

const { Tunnel, SecureChannel, makeSecret, writeCode, readCode, relayUrl, RECORD } = require('../electron/rc-tunnel');

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, message) {
  for (let n = 0; n < 400; n += 1) {
    if (what()) return;
    await tick();
  }
  assert.fail(message);
}

/**
 * A relay: joins a host and a viewer, tells both, and passes binary across.
 * `meddle(from, data)` may return something else to deliver, or null to drop.
 */
function relay({ meddle = (from, data) => data } = {}) {
  const ends = {};
  const seen = [];
  const said = [];
  const connect = (url) => {
    const role = /\/api\/rc\/(host|viewer)\?/.exec(url)[1];
    const wire = { onOpen: () => {}, onText: () => {}, onBinary: () => {}, onClose: () => {}, waiting: 0, open: true, url };
    wire.send = (data) => {
      if (!wire.open) return;
      if (typeof data === 'string') return said.push([role, data]);
      const other = ends[role === 'host' ? 'viewer' : 'host'];
      seen.push(Buffer.from(data));
      const out = meddle(role, Buffer.from(data));
      if (out && other?.open) setImmediate(() => other.open && other.onBinary(out));
    };
    wire.close = () => {
      if (!wire.open) return;
      wire.open = false;
      setImmediate(() => wire.onClose(1000));
      const other = ends[role === 'host' ? 'viewer' : 'host'];
      if (other?.open) { other.open = false; setImmediate(() => other.onClose(4000)); }
    };
    ends[role] = wire;
    setImmediate(() => {
      wire.onOpen();
      if (ends.host && ends.viewer) for (const end of [ends.host, ends.viewer]) end.onText(JSON.stringify({ t: 'paired' }));
    });
    return wire;
  };
  return { connect, seen, said, ends };
}

/** Something sharing its screen on this computer: it answers whatever it is sent, in capitals. */
function screenServer() {
  return new Promise((resolve) => {
    const got = [];
    const server = net.createServer((socket) => {
      socket.on('data', (data) => { got.push(data); socket.write(Buffer.from(data.toString('latin1').toUpperCase(), 'latin1')); });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, got, close: () => server.close() }));
  });
}

function pair({ secret = makeSecret(), viewerSecret = secret, meddle, target, info = { protocol: 'rdp', name: 'anas-laptop' } } = {}) {
  const between = relay({ meddle });
  const log = { host: [], viewer: [], ready: null };
  const make = (role, s) => new Tunnel({
    role, server: 'https://team.example.com', room: 'abcdefghjkmnpqrs', secret: s, token: 'device.token', target, info, connect: between.connect,
    on: { paired: () => log[role].push('paired'), ready: (what) => { log.ready = what; }, ended: (error) => log[role].push(error ? `ended:${error.code}` : 'ended') },
  });
  const host = make('host', secret).start();
  const viewer = make('viewer', viewerSecret).start();
  return { host, viewer, log, between };
}

test('a code is where the relay is, the room, and a secret the relay is never told', () => {
  const secret = makeSecret();
  assert.match(secret, /^[a-km-z2-9]{20}$/);
  assert.notEqual(secret, makeSecret());
  const code = writeCode('https://team.timelogbook.com', 'abcdefghjkmnpqrs', secret);
  assert.equal(code, `team.timelogbook.com/abcdefghjkmnpqrs#${secret}`);
  assert.deepEqual(readCode(`  st-rc://${code}\n`), { server: 'https://team.timelogbook.com', room: 'abcdefghjkmnpqrs', secret });
  assert.deepEqual(readCode(code.toUpperCase()).secret, secret, 'however it was pasted');
  assert.equal(readCode(writeCode('http://127.0.0.1:8080', 'abcdefghjkmnpqrs', secret)).server, 'http://127.0.0.1:8080', 'somebody trying it on their own computer');
  assert.equal(relayUrl('https://team.timelogbook.com', 'host', 'abcdefghjkmnpqrs'), 'wss://team.timelogbook.com/api/rc/host?room=abcdefghjkmnpqrs');
  assert.ok(!relayUrl('https://team.timelogbook.com', 'viewer', 'abcdefghjkmnpqrs').includes(secret));
  for (const wrong of ['', 'hello', 'team.example.com/abcdefghjkmnpqrs', `team.example.com/short#${secret}`, 'team.example.com/abcdefghjkmnpqrs#short', `http://evil.example.com/abcdefghjkmnpqrs#${secret}`, `team.example.com/../abcdefghjkmnpqrs#${secret}`]) {
    assert.throws(() => readCode(wrong), (error) => error.code === 'code', wrong);
  }
});

test('what one side seals only the other can open, once, in order — and only with the same secret', () => {
  const host = new SecureChannel('host', 'the-same-secret');
  const viewer = new SecureChannel('viewer', 'the-same-secret');
  host.greet(viewer.hello());
  viewer.greet(host.hello());
  const first = host.seal(RECORD.data, Buffer.from('a picture'));
  const second = host.seal(RECORD.data, Buffer.from('another'));
  assert.ok(!first.toString('latin1').includes('a picture'));
  assert.deepEqual(viewer.open(first), { type: RECORD.data, payload: Buffer.from('a picture') });
  assert.throws(() => viewer.open(first), (error) => error.code === 'code', 'the same message twice');
  const changed = Buffer.from(second);
  changed[3] ^= 1;
  assert.throws(() => viewer.open(changed), (error) => error.code === 'code', 'one bit changed');
  assert.deepEqual(viewer.open(second).payload, Buffer.from('another'), 'and the real one still opens after the forgery was refused');
  assert.throws(() => host.open(host.seal(RECORD.data, Buffer.from('x'))), (error) => error.code === 'code', 'what a side sent is not something it can be sent');

  const stranger = new SecureChannel('viewer', 'another-secret');
  stranger.greet(host.hello());
  assert.throws(() => stranger.open(host.seal(RECORD.data, Buffer.from('x'))), (error) => error.code === 'code');
  assert.throws(() => new SecureChannel('host', 's').greet(new SecureChannel('host', 's').hello()), /same kind/);
  assert.throws(() => new SecureChannel('host', 's').greet(Buffer.from([9, 2, 0])), /version/);
});

test('a connection to the local port comes out at the other computer\'s screen, byte for byte, and the relay sees none of it', async () => {
  const screen = await screenServer();
  const { host, viewer, log, between } = pair({ target: screen.port, info: { protocol: 'rdp', port: 3389, name: 'anas-laptop', username: 'ana', password: 'made-for-this' } });
  await until(() => log.ready, 'the viewer has a port to connect to');
  assert.deepEqual(log.ready.info, { protocol: 'rdp', port: 3389, name: 'anas-laptop', username: 'ana', password: 'made-for-this' });
  assert.deepEqual([log.host, log.viewer], [['paired'], ['paired']]);
  assert.deepEqual(between.said, [['viewer', JSON.stringify({ t: 'hello', token: 'device.token' })]], 'only the viewer says who it is to the relay');

  const client = net.connect({ host: '127.0.0.1', port: log.ready.port });
  const back = [];
  client.on('data', (data) => back.push(data));
  const big = Buffer.from('abcdefghij'.repeat(30_000), 'latin1');
  client.write('hello there ');
  client.write(big);
  await until(() => Buffer.concat(back).length === 12 + big.length, 'everything came back');
  assert.equal(Buffer.concat(screen.got).toString('latin1'), `hello there ${big.toString('latin1')}`, 'in order, across records');
  assert.equal(Buffer.concat(back).subarray(0, 12).toString(), 'HELLO THERE ');

  // Everything the relay carried, searched for anything it should not have been able to read.
  const carried = Buffer.concat(between.seen).toString('latin1');
  for (const secret of ['hello there', 'HELLO THERE', 'abcdefghij', 'made-for-this', 'anas-laptop', 'ana']) assert.ok(!carried.includes(secret), secret);

  // A second caller on the local port while the first is connected is turned away.
  const second = net.connect({ host: '127.0.0.1', port: log.ready.port });
  second.on('error', () => {});
  await new Promise((resolve) => second.once('close', resolve));

  // The first hangs up; the next connection is carried too, to a fresh one at the other end.
  client.destroy();
  await tick(40);
  const again = net.connect({ host: '127.0.0.1', port: log.ready.port });
  const echoed = [];
  again.on('data', (data) => echoed.push(data));
  again.write('once more');
  await until(() => Buffer.concat(echoed).toString() === 'ONCE MORE', 'the tunnel carries a second connection');

  viewer.stop();
  await until(() => log.host.includes('ended:left') && log.viewer.includes('ended'), 'both ends know it is over');
  again.destroy();
  host.stop();
  screen.close();
});

test('two sides with different codes never get as far as saying anything about either computer', async () => {
  const { log, between } = pair({ viewerSecret: makeSecret(), target: 1 });
  await until(() => log.host.length && log.viewer.length, 'both gave up');
  assert.deepEqual([log.host, log.viewer], [['ended:code'], ['ended:code']]);
  assert.equal(log.ready, null);
  assert.ok(!Buffer.concat(between.seen).toString('latin1').includes('anas-laptop'));
});

test('a relay that changes, replays or invents a message ends the session instead of being believed', async () => {
  // One byte of the first encrypted message from the host is flipped on its way.
  let count = 0;
  const flipped = pair({ target: 1, meddle: (from, data) => { if (from === 'host' && (count += 1) === 2) { const out = Buffer.from(data); out[0] ^= 0x80; return out; } return data; } });
  await until(() => flipped.log.viewer.some((line) => line.startsWith('ended')), 'the viewer noticed');
  assert.ok(flipped.log.viewer.includes('ended:code'));
  assert.equal(flipped.log.ready, null);

  // The viewer's proof is delivered twice.
  let sent = 0;
  const twice = pair({ target: 1, meddle: (from, data) => { if (from === 'viewer' && (sent += 1) === 2) { setImmediate(() => twice.between.ends.host.open && twice.between.ends.host.onBinary(Buffer.from(data))); } return data; } });
  await until(() => twice.log.host.some((line) => line.startsWith('ended')), 'the host noticed');
  assert.ok(twice.log.host.includes('ended:code'), JSON.stringify(twice.log));

  // The relay answers the viewer's hello itself, with a hello of its own: it does not know the secret, so nothing it says next opens.
  const own = new SecureChannel('host', makeSecret());
  const posing = pair({ target: 1, meddle: (from, data) => (from === 'host' ? (data.length === 18 ? own.hello() : own.ready ? own.seal(RECORD.confirm, Buffer.from('ok')) : null) : (own.ready || own.greet(data), data)) });
  await until(() => posing.log.viewer.some((line) => line.startsWith('ended')), 'the viewer refused it');
  assert.ok(posing.log.viewer.includes('ended:code'));
  assert.equal(posing.log.ready, null);
});
