'use strict';

/**
 * Remote Control's two halves together — the service that decides and the
 * engine that connects — with servers that are not servers.
 *
 * What is held here is what a person relies on without looking: that nothing
 * is reached outside the network, that a password goes in and never comes back
 * out, that a screen is fetched only while somebody is drawing it, that a
 * computer saved as view only is sent nothing, that a different identity is
 * not trusted silently, and that a tab which was closed does not leave a
 * connection behind it.
 *
 * In the app the engine runs in a process of its own and a panel holds a port
 * into it. Here both are in this one, and a port is two emitters tied
 * together: what is tested is what each side says to the other.
 *
 * Needs `node:sqlite` (Node 22+) and skips itself without it.
 */

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
const skip = sqlite ? false : 'node:sqlite needs Node 22 or newer';

const { RcService, internalAddress } = require('../electron/rc-service');
const { RcEngine, FRAME_GAP_MS, FRAMES_AHEAD, IDLE_MS, MAX_UNDRAWN } = require('../electron/rc-engine');
const { RcEngineHost } = require('../electron/rc-engine-host');
const { cleanComputer, readAddress } = require('../electron/rc-store');
const { ENCODING } = require('../electron/rc-rfb');
const { frame: rdpFrame } = require('../electron/rc-rdp');
const { wire, fakeServer, rectHead, update, u32 } = require('./rc-fake');

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(what, message) {
  for (let n = 0; n < 300; n += 1) {
    if (what()) return;
    await tick();
  }
  assert.fail(message);
}

/** Both ends of a pipe between a panel and the engine. */
function pipe() {
  const make = () => { const end = new EventEmitter(); end.open = true; end.start = () => {}; return end; };
  const engineEnd = make();
  const panelEnd = make();
  const join = (from, to) => {
    from.postMessage = (message) => { if (from.open && to.open) setImmediate(() => to.open && to.emit('message', { data: message })); };
    from.close = () => {
      if (!from.open) return;
      from.open = false;
      setImmediate(() => { if (to.open) { to.open = false; to.emit('close'); } });
    };
  };
  join(engineEnd, panelEnd);
  join(panelEnd, engineEnd);
  return { engineEnd, panelEnd };
}

/** What the Remote Desktop helper says when it is in: the screen's size, whether it takes characters, and the identity it saw. */
function rdpReady(width, height, fingerprint) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(width, 0);
  head.writeUInt16LE(height, 2);
  head.writeUInt16LE(1, 4);
  return Buffer.concat([head, Buffer.from(fingerprint)]);
}

function service({ server = {}, addresses = {}, clipboard = '', helper = '/built/rc-rdp-helper', org = null, host = null, db = null } = {}) {
  const events = [];
  const servers = [];
  const opened = [];
  const timers = [];
  const written = [];
  const helpers = [];
  const panels = [];
  let now = 1_000_000;
  let made = null;
  /** Pipes across the internet that are not ones: what each was asked to be, and a way to say what happens to it. */
  const tunnels = [];
  const engine = new RcEngine({
    makeTunnel: (options) => {
      const tunnel = { options, started: false, stopped: false, start() { tunnel.started = true; }, stop() { if (!tunnel.stopped) { tunnel.stopped = true; options.on.ended(null); } } };
      tunnels.push(tunnel);
      return tunnel;
    },
    notify: (event) => made.engineEvent(event),
    open: async (address, port) => {
      opened.push(`${address}:${port}`);
      const { client, server: far } = wire();
      servers.push(fakeServer(far, server));
      return client;
    },
    spawnProcess: (file) => {
      const child = new EventEmitter();
      child.file = file;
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
      child.say = (type, payload = Buffer.alloc(0)) => setImmediate(() => child.stdout.emit('data', rdpFrame(type, payload)));
      helpers.push(child);
      return child;
    },
    setTimer: (fn, ms) => { const timer = { fn, ms, on: true }; timers.push(timer); return timer; },
    clearTimer: (timer) => { if (timer) timer.on = false; },
    now: () => now,
  });
  made = new RcService({
    db: db ?? new sqlite.DatabaseSync(':memory:'),
    org,
    host,
    // Not encryption — only something a test can tell from the password itself.
    secrets: { encrypt: (text) => `sealed:${Buffer.from(text).toString('base64')}`, decrypt: (cipher) => Buffer.from(cipher.slice(7), 'base64').toString() },
    engine,
    // A panel's end of the pipe is kept, with everything that came down it.
    channel: (from, tag, id) => {
      const { engineEnd, panelEnd } = pipe();
      const panel = { from, tag, id, port: panelEnd, got: [], closed: false };
      panelEnd.on('message', (event) => panel.got.push(event.data));
      panelEnd.on('close', () => { panel.closed = true; });
      panel.of = (type) => panel.got.filter((message) => message.type === type);
      panel.say = (message) => panelEnd.postMessage(message);
      panels.push(panel);
      return engineEnd;
    },
    emit: (event) => events.push(event),
    readClipboard: () => clipboard,
    writeClipboard: (text) => written.push(text),
    lookup: async (host) => {
      if (!addresses[host]) throw new Error('ENOTFOUND');
      return { address: addresses[host] };
    },
    rdpHelper: () => helper,
  });
  engine.start();
  return {
    made, engine, events, servers, opened, timers, written, helpers, panels, tunnels,
    pass: (ms) => { now += ms; },
    fire: (pick) => {
      const timer = timers.find((one) => one.on && pick(one));
      assert.ok(timer, 'a timer was waiting');
      timer.on = false;
      timer.fn();
    },
    of: (type) => events.filter((event) => event.type === type),
    states: async () => Object.fromEntries((await made.call('overview')).computers.map((computer) => [computer.name, computer.state])),
  };
}

const black = (x, y, width, height) => Buffer.concat([rectHead(x, y, width, height, ENCODING.raw), Buffer.alloc(width * height * 4)]);
const short = (timer) => timer.ms < 1000;

test('an address is on the network or it is not', () => {
  for (const inside of ['10.0.0.5', '192.168.1.20', '172.16.0.1', '172.31.255.254', '127.0.0.1', '169.254.10.1', '100.100.1.2', '::1', 'fe80::1c2:3ff:fe04:506', 'fd12:3456::1', '::ffff:192.168.0.9', 'fe80::1%en0']) {
    assert.equal(internalAddress(inside), true, inside);
  }
  for (const outside of ['8.8.8.8', '172.32.0.1', '192.169.1.1', '100.128.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', 'example.com', '', '999.1.1.1']) {
    assert.equal(internalAddress(outside), false, outside);
  }
});

test('an address is read however it was handed over, and nothing that is not one is taken', () => {
  assert.deepEqual(readAddress('192.168.1.20'), { host: '192.168.1.20', port: 5900 });
  assert.deepEqual(readAddress(' Studio.local:5901 '), { host: 'studio.local', port: 5901 });
  assert.deepEqual(readAddress('vnc://10.0.0.4:5902/'), { host: '10.0.0.4', port: 5902 });
  assert.deepEqual(readAddress('mini:1'), { host: 'mini', port: 5901 }, 'a display number');
  assert.deepEqual(readAddress('mini:1', '5999'), { host: 'mini', port: 5999 }, 'the port field wins');
  assert.deepEqual(readAddress('[fe80::1]:5900'), { host: 'fe80::1', port: 5900 });
  assert.deepEqual(readAddress('fd12:3456::1'), { host: 'fd12:3456::1', port: 5900 });
  assert.deepEqual(readAddress('rdp://10.0.0.4', '', 'rdp'), { host: '10.0.0.4', port: 3389 }, 'Remote Desktop has its own usual port');
  assert.deepEqual(readAddress('gnome:1', '', 'rdp'), { host: 'gnome', port: 1 }, 'and no display numbers');
  assert.throws(() => readAddress(''), /missing/);
  assert.throws(() => readAddress('studio.local; rm -rf'), /name or an IP/);
  assert.throws(() => readAddress('-oProxyCommand=x'), /name or an IP/);
  assert.throws(() => readAddress('mini', '70000'), /port/);
  assert.equal(cleanComputer({ host: '10.0.0.4', name: '  ' }).name, '10.0.0.4');
});

test('a computer is saved and named, and its password goes in and does not come back out', { skip }, async () => {
  const { made } = service();
  const saved = await made.call('save', { computer: { name: 'Studio', host: 'studio.local', username: 'ana', password: 'hunter2' } });
  assert.equal(saved.ok, true);
  assert.deepEqual({ ...saved.computer, id: null }, {
    id: null, protocol: 'vnc', name: 'Studio', host: 'studio.local', port: 5900, username: 'ana', hasPassword: true, viewOnly: false, shareClipboard: false, system: '', lastUsed: 0,
    state: 'off', error: '', errorCode: '', width: 0, height: 0, desktopName: '',
  });
  const overview = await made.call('overview');
  assert.ok(!JSON.stringify(overview).includes('hunter2'));
  assert.ok(!JSON.stringify(made.store.db.prepare('SELECT * FROM rc_computer').all()).includes('hunter2'), 'nor is it in the table as it was typed');
  assert.equal(made.store.secret(saved.computer.id).password, 'hunter2');

  // Saved again with the field left empty: the password stays. Asked to forget it: it goes.
  await made.call('save', { computer: { id: saved.computer.id, name: 'Studio', host: 'studio.local', password: '' } });
  assert.equal(made.store.secret(saved.computer.id).password, 'hunter2');
  const forgotten = await made.call('save', { computer: { id: saved.computer.id, name: 'Studio', host: 'studio.local', forgetPassword: true } });
  assert.equal(forgotten.computer.hasPassword, false);

  // Named from its toolbar, which changes nothing else about it; emptied, it is called by its address again.
  const named = await made.call('options', { id: saved.computer.id, name: '  The Linux box under the desk  ' });
  assert.deepEqual([named.computer.name, named.computer.host], ['The Linux box under the desk', 'studio.local']);
  assert.equal((await made.call('options', { id: saved.computer.id, name: '' })).computer.name, 'studio.local');

  assert.match((await made.call('save', { computer: { name: 'x', host: 'not a host' } })).error, /name or an IP/);
  assert.match((await made.call('save', { computer: { protocol: 'telnet', host: '10.0.0.4' } })).error, /VNC or by Remote Desktop/);
  assert.match((await made.call('constructor', {})).error, /No such Remote Control action/);
  for (const gone of ['drawn', 'input', 'alive']) assert.match((await made.call(gone, {})).error, /No such Remote Control action/, `${gone} goes down the panel's port now, not through the app`);
  await made.call('remove', { id: saved.computer.id });
  assert.deepEqual((await made.call('overview')).computers, []);
});

test('nothing is reached outside the network, by address or by name', { skip }, async () => {
  const { made, opened } = service({ addresses: { 'office.example.com': '203.0.113.9', 'studio.local': '192.168.1.20' } });
  const out = (await made.call('save', { computer: { host: '8.8.8.8' } })).computer;
  const named = (await made.call('save', { computer: { host: 'office.example.com' } })).computer;
  const lost = (await made.call('save', { computer: { host: 'nowhere.local' } })).computer;
  for (const id of [out.id, named.id]) {
    const answer = await made.call('connect', { id });
    assert.equal(answer.ok, false);
    assert.equal(answer.code, 'outside');
    assert.match(answer.error, /not on your internal network/);
  }
  assert.match((await made.call('connect', { id: lost.id })).error, /No computer called nowhere.local/);
  assert.deepEqual(opened, [], 'no socket was opened to find that out');

  // A name on the network is connected to at the address it was checked at, not looked up a second time.
  const studio = (await made.call('save', { computer: { host: 'studio.local', port: 5901 } })).computer;
  assert.equal((await made.call('connect', { id: studio.id })).ok, true);
  assert.deepEqual(opened, ['192.168.1.20:5901']);
  made.stop();
});

test('a panel is given a port for the screen it asked for, and pictures are fetched while it keeps up: never more than two ahead', { skip }, async () => {
  const { made, servers, panels, events, pass, fire, timers } = service({ server: { width: 8, height: 6, name: 'desk' } });
  const { computer } = await made.call('save', { computer: { name: 'Mini', host: '10.0.0.4' } });
  const answer = await made.call('connect', { id: computer.id, tag: 'panel-1' }, 7);
  assert.equal(answer.ok, true);
  assert.deepEqual([answer.computer.state, answer.computer.width, answer.computer.height, answer.computer.desktopName], ['connected', 8, 6, 'desk']);
  const [panel] = panels;
  assert.deepEqual([panel.from, panel.tag, panel.id], [7, 'panel-1', computer.id], 'the pipe goes to the window that asked, labelled for its panel');
  const [server] = servers;
  const asked = () => server.of('request').length;
  await until(() => asked() === 1 && panel.of('hello').length === 1, 'the panel was told the size and the whole screen was asked for');
  assert.deepEqual(panel.of('hello')[0], { type: 'hello', id: computer.id, width: 8, height: 6, cursor: null, viewOnly: false });
  assert.equal(server.of('request')[0].incremental, false);

  // The first picture goes down the port — and nowhere else — and the second is already being fetched while the panel draws the first.
  pass(5);
  server.send(update(black(0, 0, 8, 6)));
  await until(() => panel.of('frame').length === 1, 'the picture reached the panel');
  const [frame] = panel.of('frame');
  assert.deepEqual([frame.seq, frame.width, frame.height, frame.rects.length, frame.rects[0].data.length], [1, 8, 6, 1, 8 * 6 * 4]);
  assert.equal(events.some((event) => event.type === 'frame'), false, 'no picture is ever an event for the app\'s windows');
  assert.equal(asked(), 1, 'but not before a frame\'s worth of time has passed');
  assert.equal(timers.find((timer) => timer.on && short(timer)).ms, FRAME_GAP_MS - 5);
  fire(short);
  await until(() => asked() === 2, 'the next picture was asked for');
  assert.equal(server.of('request')[1].incremental, true, 'only what changed');

  // Two on their way and none drawn: nothing more is asked for, however long it takes.
  assert.equal(FRAMES_AHEAD, 2);
  pass(100);
  server.send(update(black(0, 0, 2, 2)));
  await until(() => panel.of('frame').length === 2, 'the second picture reached the panel');
  for (let n = 0; n < 10; n += 1) await tick();
  assert.equal(asked(), 2);
  assert.equal(timers.some((timer) => timer.on && short(timer)), false);

  // One is drawn: there is room for one more.
  panel.say(['d', 1]);
  await until(() => asked() === 3, 'a third was asked for');
  // Saying "drawn" twice, about a picture that was never sent, or with nonsense, asks for nothing.
  for (const nonsense of [['d', 1], ['d', 99], ['d', 'two'], ['z'], 'hello', null]) panel.say(nonsense);
  for (let n = 0; n < 10; n += 1) await tick();
  assert.equal(asked(), 3);
  made.stop();
});

test('a second panel on the same screen gets its own port and the whole screen, and a hidden one does not hold the other back', { skip }, async () => {
  const { made, servers, panels, pass, timers } = service({ server: { width: 8, height: 6 } });
  // The engine waits out the rest of a frame's time before asking again: here that wait is over as soon as it is set.
  const hurry = () => { for (const timer of timers) if (timer.on && short(timer)) { timer.on = false; timer.fn(); } };
  const { computer } = await made.call('save', { computer: { host: '10.0.0.4' } });
  await made.call('connect', { id: computer.id, tag: 'a' }, 7);
  const [server] = servers;
  const [first] = panels;
  await until(() => server.of('request').length === 1, 'the screen was asked for');
  server.send(update(black(0, 0, 8, 6)));
  await until(() => first.of('frame').length === 1, 'the first panel has it');
  first.say(['d', 1]);

  // Connecting to what is connected joins it.
  pass(100);
  const joined = await made.call('connect', { id: computer.id, tag: 'b' }, 9);
  assert.equal(joined.ok, true);
  const second = panels[1];
  assert.deepEqual([second.from, second.tag], [9, 'b']);
  await until(() => { hurry(); return server.of('request').filter((request) => !request.incremental).length === 2; }, 'the whole screen was asked for again, for the newcomer');
  server.send(update(black(0, 0, 8, 6)));
  await until(() => second.of('frame').length === 1 && first.of('frame').length === 2, 'both were sent it');

  // The second is hidden and stops drawing. The first goes on being fed; the second is left alone once it is too far behind.
  for (let round = 0; round < MAX_UNDRAWN + 3; round += 1) {
    const requests = server.of('request').length;
    first.say(['d', first.of('frame').at(-1).seq]);
    pass(100);
    await until(() => { hurry(); return server.of('request').length > requests; }, 'the next picture was asked for');
    const want = first.of('frame').length + 1;
    server.send(update(black(0, 0, 2, 2)));
    await until(() => first.of('frame').length === want, 'the first panel keeps being sent pictures');
  }
  const stopped = second.of('frame').length;
  assert.ok(stopped <= MAX_UNDRAWN + 1 && stopped < first.of('frame').length - 1, `the hidden panel was sent ${stopped} of ${first.of('frame').length}`);

  // It comes back and says so: it starts again from a whole screen.
  const full = server.of('request').filter((request) => !request.incremental).length;
  pass(100);
  second.say(['d', second.of('frame').at(-1).seq]);
  await until(() => { hurry(); return server.of('request').filter((request) => !request.incremental).length === full + 1; }, 'the whole screen was asked for when it came back');
  server.send(update(black(0, 0, 8, 6)));
  await until(() => second.of('frame').length === stopped + 1, 'and it is sent pictures again');
  assert.match((await made.call('attach', { id: 'nothing' }, 7)).error, /Not connected/);
  made.stop();
});

test('a picture can never stay stuck: a panel that has heard nothing says so, and the screen is asked for again', { skip }, async () => {
  const { made, servers, panels, pass } = service({ server: { width: 8, height: 6 } });
  const { computer } = await made.call('save', { computer: { host: '10.0.0.4' } });
  await made.call('connect', { id: computer.id }, 7);
  const [server] = servers;
  const [panel] = panels;
  await until(() => server.of('request').length === 1, 'the screen was asked for');
  // Two pictures reach the panel; its "drawn" for them is lost on the way, so the engine believes it is two behind and asks for nothing.
  server.send(update(black(0, 0, 8, 6)));
  await until(() => panel.of('frame').length === 1, 'the first picture arrived');
  pass(100);
  const before = server.of('request').length;
  for (let n = 0; n < 10; n += 1) await tick();

  // The panel says where it is. It is believed, and the screen is asked for — only what changed.
  pass(3000);
  panel.say(['n', 1]);
  await until(() => server.of('request').length > before, 'the screen was asked for again');
  assert.equal(server.of('request').at(-1).incremental, true);
  // Nonsense in its place changes nothing about what the panel is believed to have drawn, and breaks nothing.
  panel.say(['n', 99]);
  panel.say(['n', 'x']);
  for (let n = 0; n < 5; n += 1) await tick();
  server.send(update(black(0, 0, 2, 2)));
  await until(() => panel.of('frame').length >= 2, 'and pictures flow again');
  made.stop();
});

test('with nobody watching, nothing is fetched — and a picture nobody asked for is not kept', { skip }, async () => {
  const { made, servers, panels, pass } = service({ server: { width: 8, height: 6 } });
  const { computer } = await made.call('save', { computer: { host: '10.0.0.4' } });
  assert.equal((await made.call('connect', { id: computer.id }, 7)).ok, true);
  const [server] = servers;
  const [panel] = panels;
  await until(() => panel.of('hello').length === 1 && server.of('request').length === 1, 'the port was attached');

  // The panel closes its port: nothing more is asked for, and what the server sends unasked goes nowhere.
  panel.port.close();
  for (let n = 0; n < 5; n += 1) await tick();
  pass(100);
  server.send(update(black(0, 0, 8, 6)));
  for (let n = 0; n < 10; n += 1) await tick();
  assert.equal(panel.of('frame').length, 0);
  assert.equal(server.of('request').length, 1);
  made.stop();
});

test('a password that is wanted is asked for, not shown as a failure — and kept only when asked to', { skip }, async () => {
  const { made, of } = service({ server: { security: [2], password: 'sesame' } });
  const { computer } = await made.call('save', { computer: { host: '10.0.0.4' } });
  const asked = await made.call('connect', { id: computer.id });
  assert.deepEqual([asked.ok, asked.code, asked.needs], [false, 'needs', ['password']]);
  assert.equal((await made.call('overview')).computers[0].state, 'off');

  const wrong = await made.call('connect', { id: computer.id, password: 'guess', remember: true });
  assert.deepEqual([wrong.code, wrong.needs], ['auth', ['password']]);
  assert.equal(made.store.secret(computer.id).password, '', 'a password that did not work is not remembered');
  const after = (await made.call('overview')).computers[0];
  assert.deepEqual([after.state, after.errorCode], ['failed', 'auth']);

  const once = await made.call('connect', { id: computer.id, password: 'sesame' });
  assert.equal(once.ok, true);
  assert.equal(made.store.secret(computer.id).password, '', 'nor one that worked, unless somebody said to');
  await made.call('disconnect', { id: computer.id });
  assert.equal(of('state').at(-1).computer.state, 'off');

  assert.equal((await made.call('connect', { id: computer.id, password: 'sesame', remember: true })).ok, true);
  assert.equal(made.store.secret(computer.id).password, 'sesame');
  assert.ok(!JSON.stringify(of('state')).includes('sesame'));
  made.stop();
});

test('the pointer and keys go up the port — and nothing does to a computer saved as view only', { skip }, async () => {
  const { made, servers, panels } = service({ server: { width: 100, height: 50 }, clipboard: 'from here' });
  const { computer } = await made.call('save', { computer: { host: '10.0.0.4' } });
  await made.call('connect', { id: computer.id }, 7);
  const [server] = servers;
  const [panel] = panels;
  panel.say(['i', [['p', 10, 20, 1], ['w', 10, 20, 0, 120], ['k', 0x61, 1, 'KeyA'], ['k', 0x61, 0, 'KeyA'], 'nonsense', ['x', 1]]]);
  await until(() => server.of('key').length === 2, 'the keys crossed');
  assert.deepEqual(server.of('pointer'), [{ type: 'pointer', buttons: 1, x: 10, y: 20 }, { type: 'pointer', buttons: 1 | 16, x: 10, y: 20 }, { type: 'pointer', buttons: 1, x: 10, y: 20 }], 'the pointer, then a notch of the wheel with the button still held');
  assert.deepEqual(server.of('key').map((key) => [key.keysym, key.down]), [[0x61, true], [0x61, false]]);

  assert.equal((await made.call('paste', { id: computer.id })).length, 9);
  await until(() => server.of('clipboard').length === 1, 'the clipboard crossed');
  assert.equal(server.of('clipboard')[0].text, 'from here');
  await made.call('paste', { id: computer.id, how: 'type' });
  await until(() => server.of('key').length === 2 + 18, 'it was typed out');

  // Made view only while connected: the panel is told, and from that moment nothing is sent.
  await made.call('save', { computer: { id: computer.id, host: '10.0.0.4', viewOnly: true } });
  await until(() => panel.of('viewOnly').length === 1, 'the panel was told');
  panel.say(['i', [['p', 1, 1, 1], ['w', 1, 1, 0, 120], ['k', 0x62, 1, 'KeyB']]]);
  assert.match((await made.call('paste', { id: computer.id })).error, /view only/);
  for (let n = 0; n < 10; n += 1) await tick();
  assert.equal(server.of('pointer').length, 3);
  assert.equal(server.of('key').length, 20);
  made.stop();
});

test('a connection ends when it is told to, when nobody has it open, and when the app quits', { skip }, async () => {
  const { made, servers, panels, of, pass, fire, states } = service();
  const one = (await made.call('save', { computer: { name: 'one', host: '10.0.0.1' } })).computer;
  const two = (await made.call('save', { computer: { name: 'two', host: '10.0.0.2' } })).computer;
  const three = (await made.call('save', { computer: { name: 'three', host: '10.0.0.3' } })).computer;
  for (const { id } of [one, two, three]) assert.equal((await made.call('connect', { id }, 7)).ok, true);
  await until(() => panels.every((panel) => panel.of('hello').length === 1), 'every panel has its port');

  // The panel showing "two" is closed. Its port closing is the goodbye: after a while with nobody, the connection goes too.
  panels[1].port.close();
  for (let n = 0; n < 5; n += 1) await tick();
  pass(IDLE_MS + 1000);
  fire((timer) => timer.ms >= 1000);
  await until(() => of('state').some((event) => event.computer.id === two.id && event.computer.state === 'off'), 'the abandoned connection was closed');
  assert.deepEqual(await states(), { one: 'connected', two: 'off', three: 'connected' }, 'and the ones somebody has open are left alone, however long');

  // The other computer hangs up: that is said, as a failure, with its reason — and the panel's port is closed.
  servers[2].close();
  await until(() => of('state').some((event) => event.computer.id === three.id && event.computer.state === 'failed'), 'the drop was told');
  const dropped = (await made.call('overview')).computers.find((computer) => computer.id === three.id);
  assert.match(dropped.error, /closed the connection/);
  assert.equal(dropped.errorCode, 'closed');
  await until(() => panels[2].closed, 'its panel knows there is nothing more coming');

  // Changing where a computer is ends the connection to where it was.
  await made.call('save', { computer: { id: one.id, name: 'one', host: '10.0.0.9' } });
  assert.equal((await states()).one, 'off');
  await until(() => panels[0].closed, 'and its panel\'s port is closed');

  assert.equal((await made.call('connect', { id: one.id }, 7)).ok, true);
  made.stop();
  await tick();
  assert.equal((await states()).one, 'off');
  assert.match((await made.call('paste', { id: one.id })).error, /Not connected/);
});

test('a computer that says nothing is told apart from a slow one, and stopping while connecting stops', { skip }, async () => {
  const quiet = service();
  // A socket that opens and then says nothing at all.
  quiet.engine.open = async () => wire().client;
  const { computer } = await quiet.made.call('save', { computer: { host: '10.0.0.4' } });
  const waiting = quiet.made.call('connect', { id: computer.id });
  await until(() => quiet.timers.some((timer) => timer.on && timer.ms === 4000), 'it is waiting for the server to speak');
  assert.equal((await quiet.made.call('overview')).computers[0].state, 'connecting');
  assert.match((await quiet.made.call('connect', { id: computer.id })).error, /Already connecting/);
  // A VNC server speaks first. One that has not, a few seconds in, is something else — and it is said what, not "timed out".
  quiet.fire((timer) => timer.ms === 4000);
  const gaveUp = await waiting;
  assert.deepEqual([gaveUp.ok, gaveUp.code], [false, 'not-vnc']);
  assert.match(gaveUp.error, /did not introduce itself/);
  assert.equal((await quiet.made.call('overview')).computers[0].state, 'failed');

  // On the port Remote Desktop uses, it is named.
  const rdp = (await quiet.made.call('save', { computer: { host: '10.0.0.5', port: 3389 } })).computer;
  const asked = quiet.made.call('connect', { id: rdp.id });
  await until(() => quiet.timers.some((timer) => timer.on && timer.ms === 4000), 'it is waiting for that one to speak');
  quiet.fire((timer) => timer.ms === 4000);
  assert.match((await asked).error, /Port 3389 is Remote Desktop \(RDP\)/);

  const again = quiet.made.call('connect', { id: computer.id });
  await until(() => quiet.timers.some((timer) => timer.on && timer.ms === 4000), 'it is waiting again');
  await quiet.made.call('disconnect', { id: computer.id });
  assert.equal((await again).stopped, true);
  assert.equal((await quiet.made.call('overview')).computers[0].state, 'off');

  // Removed while connecting: the attempt ends, and reports to nobody.
  const doomed = quiet.made.call('connect', { id: computer.id });
  await until(() => quiet.timers.some((timer) => timer.on && timer.ms === 4000), 'it is waiting once more');
  await quiet.made.call('remove', { id: computer.id });
  assert.equal((await doomed).stopped, true);
});

test('Remote Desktop: a helper for each connection, signed in before anything is tried', { skip }, async () => {
  const { made, helpers, opened, panels, of } = service({ addresses: { 'gnome.local': '192.168.1.99' }, clipboard: 'something copied' });
  const { computer } = await made.call('save', { computer: { protocol: 'rdp', name: 'Linux', host: 'gnome.local' } });
  assert.deepEqual([computer.protocol, computer.port], ['rdp', 3389], 'its own usual port');

  // Without a name and a password there is nothing to try: asked for, and no helper started.
  const asked = await made.call('connect', { id: computer.id });
  assert.deepEqual([asked.code, asked.needs], ['needs', ['username', 'password']]);
  assert.equal(helpers.length, 0);

  const connecting = made.call('connect', { id: computer.id, username: 'OFFICE\\ana', password: 'hunter2', remember: true, width: 1601, height: 900 }, 7);
  await until(() => helpers.length === 1 && helpers[0].told.length === 1, 'the helper was started and told where');
  const [helper] = helpers;
  assert.equal(helper.file, '/built/rc-rdp-helper');
  const told = helper.told[0].payload.toString('latin1');
  assert.ok(told.includes('192.168.1.99') && told.includes('ana') && told.includes('OFFICE') && told.includes('hunter2'));
  assert.ok(!told.includes('gnome.local'), 'it is given the address that was checked, not a name to look up again');
  assert.deepEqual([helper.told[0].payload.readUInt16LE(helper.told[0].payload.length - 4), helper.told[0].payload.readUInt16LE(helper.told[0].payload.length - 2)], [1600, 900], 'an even width');
  helper.say('R', rdpReady(1920, 1080, 'aa:bb:cc'));
  const answer = await connecting;
  assert.equal(answer.ok, true);
  assert.deepEqual([answer.computer.state, answer.computer.width, answer.computer.protocol], ['connected', 1920, 'rdp']);
  assert.deepEqual(opened, [], 'no socket of its own: the helper makes the connection');
  assert.equal(made.store.secret(computer.id).fingerprint, 'aa:bb:cc', 'the identity it showed is remembered');
  assert.equal(made.store.secret(computer.id).password, 'hunter2');
  assert.ok(!JSON.stringify(of('state')).includes('hunter2'));
  await until(() => helper.told.some((one) => one.type === 'r'), 'the screen was asked for, once a panel was there to show it');

  // Keys go with the physical key beside them, up the panel's port; the clipboard goes down the same pipe as text.
  panels[0].say(['i', [['k', 0xffe3, 1, 'ControlLeft'], ['k', 0x63, 1, 'KeyC'], ['p', 5, 6, 1]]]);
  await until(() => helper.told.filter((one) => one.type === 's').length === 2, 'the keys reached the helper');
  assert.deepEqual(helper.told.filter((one) => one.type === 's').map((one) => one.payload.toString('hex')), ['00001d', '00002e']);
  assert.equal(helper.told.filter((one) => one.type === 'm').length, 2);
  assert.equal((await made.call('paste', { id: computer.id })).ok, true);
  assert.equal(helper.told.find((one) => one.type === 'x').payload.toString('utf8'), 'something copied');

  // The server changes the screen's size: the panel is told down its port, and the app's list knows too.
  const size = Buffer.alloc(4);
  size.writeUInt16LE(1280, 0);
  size.writeUInt16LE(720, 2);
  helper.say('S', size);
  await until(() => panels[0].of('size').length === 1 && of('size').length === 1, 'the new size was told');
  const resized = (await made.call('overview')).computers[0];
  assert.deepEqual([resized.width, resized.height], [1280, 720]);

  await made.call('disconnect', { id: computer.id });
  assert.equal(helper.told.at(-1).type, 'q');
  assert.equal((await made.call('overview')).computers[0].state, 'off');
  made.stop();
});

test('Remote Desktop: a computer showing a different identity is not connected to until somebody says so', { skip }, async () => {
  const { made, helpers } = service();
  const { computer } = await made.call('save', { computer: { protocol: 'rdp', host: '10.0.0.7', username: 'u', password: 'p' } });
  made.store.setFingerprint(computer.id, 'old:one');

  const first = made.call('connect', { id: computer.id });
  await until(() => helpers.length === 1 && helpers[0].told.length === 1, 'the helper was started');
  assert.ok(helpers[0].told[0].payload.toString('latin1').includes('old:one'), 'it is told which identity to expect');
  helpers[0].say('E', Buffer.from('CERTIFICATE_CHANGED\nnew:one'));
  const refused = await first;
  assert.deepEqual([refused.ok, refused.code, refused.fingerprint], [false, 'certificate', 'new:one']);
  assert.equal(made.store.secret(computer.id).fingerprint, 'old:one', 'and what is remembered is not changed by being refused');

  const trusted = made.call('connect', { id: computer.id, trust: true });
  await until(() => helpers.length === 2 && helpers[1].told.length === 1, 'a second helper was started');
  assert.ok(!helpers[1].told[0].payload.toString('latin1').includes('old:one'));
  helpers[1].say('R', rdpReady(800, 600, 'new:one'));
  assert.equal((await trusted).ok, true);
  assert.equal(made.store.secret(computer.id).fingerprint, 'new:one');

  // Somebody else connects to it and this connection is closed: said as that, so nobody tries to take it back.
  helpers[1].say('E', Buffer.from('ERRINFO_DISCONNECTED_BY_OTHER_CONNECTION\n'));
  await until(() => made.sessions.get(computer.id)?.state === 'failed', 'the ending was told');
  assert.equal((await made.call('overview')).computers[0].errorCode, 'taken');

  // Moved to another address, it is somebody else: nothing is remembered about who that is.
  await made.call('save', { computer: { id: computer.id, protocol: 'rdp', host: '10.0.0.8', username: 'u' } });
  assert.equal(made.store.secret(computer.id).fingerprint, '');
  made.stop();
});

test('Remote Desktop: a build with no helper says so, and VNC does not need one', { skip }, async () => {
  const { made } = service({ helper: null });
  const rdp = (await made.call('save', { computer: { protocol: 'rdp', host: '10.0.0.7', username: 'u', password: 'p' } })).computer;
  const answer = await made.call('connect', { id: rdp.id });
  assert.deepEqual([answer.ok, answer.code], [false, 'unavailable']);
  const vnc = (await made.call('save', { computer: { host: '10.0.0.4' } })).computer;
  assert.equal((await made.call('connect', { id: vnc.id })).ok, true);
  made.stop();
});

test('the clipboard is shared only for a computer somebody chose to share it with', { skip }, async () => {
  const { made, servers, written, of } = service({ clipboard: 'copied here' });
  const { computer } = await made.call('save', { computer: { host: '10.0.0.4' } });
  await made.call('connect', { id: computer.id }, 7);
  const [server] = servers;
  const copied = (text) => server.send(Buffer.concat([Buffer.from([3, 0, 0, 0]), u32(text.length), Buffer.from(text)]));

  // Not shared: clicking into the screen sends nothing, and what is copied there is offered, not taken.
  assert.deepEqual(await made.call('paste', { id: computer.id, how: 'sync' }), { ok: true, sent: false });
  copied('from there');
  await until(() => of('clipboard').length === 1, 'the panel was told');
  assert.deepEqual([of('clipboard')[0].shared, written], [false, []]);
  await tick();
  assert.equal(server.of('clipboard').length, 0);

  const shared = await made.call('options', { id: computer.id, shareClipboard: true });
  assert.equal(shared.computer.shareClipboard, true);
  assert.equal((await made.call('paste', { id: computer.id, how: 'sync' })).sent, true);
  await until(() => server.of('clipboard').length === 1, 'this computer\'s clipboard crossed');
  assert.equal((await made.call('paste', { id: computer.id, how: 'sync' })).sent, false, 'the same text is not sent twice');
  copied('second thing');
  await until(() => written.length === 1, 'what was copied there is on this clipboard');
  assert.deepEqual(written, ['second thing']);
  assert.equal(made.store.computer(computer.id).shareClipboard, true, 'and the choice is the computer\'s, kept');
  made.stop();
});

test('what runs on the other computer is said once and kept, and only a system that is known', { skip }, async () => {
  const { made } = service();
  const { computer } = await made.call('save', { computer: { name: 'Linux box', host: '192.168.1.40', protocol: 'rdp' } });
  assert.equal(computer.system, '', 'nobody has said');
  assert.equal((await made.call('options', { id: computer.id, system: 'gnome' })).computer.system, 'gnome');
  assert.equal((await made.call('options', { id: computer.id, system: 'amiga; DROP TABLE' })).computer.system, 'gnome', 'something else changes nothing');
  assert.equal(made.store.computer(computer.id).system, 'gnome', 'kept with the computer');
  // Renaming it, or saving its form again, does not forget it.
  await made.call('options', { id: computer.id, name: 'Office' });
  await made.call('save', { computer: { id: computer.id, name: 'Office', host: '192.168.1.40', protocol: 'rdp' } });
  assert.equal(made.store.computer(computer.id).system, 'gnome');
  assert.equal((await made.call('options', { id: computer.id, system: '' })).computer.system, '', 'and it can be forgotten');
  made.stop();
});

// ── the engine as a process of its own ────────────────────────────────────

/** A process that is not one: what it was sent is kept, and the test says what it answers. */
function fakeProcess() {
  const child = new EventEmitter();
  child.sent = [];
  child.postMessage = (message, ports) => child.sent.push({ message, ports });
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

test('the engine\'s process is started by the first connection, and not before', async () => {
  const forked = [];
  const events = [];
  const host = new RcEngineHost({ fork: () => { const child = fakeProcess(); forked.push(child); return child; }, onEvent: (event) => events.push(event) });
  // Nothing to tell a process that is not running.
  host.disconnect('x');
  host.set('x', { viewOnly: true });
  host.clipboard('x', 'text');
  const orphan = pipe().engineEnd;
  host.attach('x', orphan);
  assert.equal(forked.length, 0);
  assert.equal(orphan.open, false, 'and a port for it is closed rather than left dangling');

  const connecting = host.connect({ id: 'a', address: '10.0.0.4' });
  assert.equal(forked.length, 1);
  const [child] = forked;
  assert.deepEqual(child.sent[0].message, { op: 'connect', n: 1, spec: { id: 'a', address: '10.0.0.4' } });
  child.emit('message', { reply: 1, result: { ok: true, width: 8, height: 6 } });
  assert.deepEqual(await connecting, { ok: true, width: 8, height: 6 });

  // A panel's port is handed across as a port; everything else is words.
  const port = pipe().engineEnd;
  host.attach('a', port);
  assert.deepEqual([child.sent[1].message, child.sent[1].ports], [{ op: 'attach', id: 'a' }, [port]]);
  host.type('a', 'hola');
  assert.deepEqual(child.sent[2].message, { op: 'type', id: 'a', text: 'hola' });
  child.emit('message', { event: { type: 'ended', id: 'a', code: 'closed', error: 'gone' } });
  assert.deepEqual(events, [{ type: 'ended', id: 'a', code: 'closed', error: 'gone' }]);
  assert.equal(forked.length, 1, 'one process for every connection');
});

test('if the engine\'s process dies, whoever was waiting is answered and every connection is said to be over', { skip }, async () => {
  const forked = [];
  let made = null;
  const host = new RcEngineHost({ fork: () => { const child = fakeProcess(); forked.push(child); return child; }, onEvent: (event) => made.engineEvent(event) });
  made = new RcService({
    db: new sqlite.DatabaseSync(':memory:'),
    secrets: { encrypt: (text) => text, decrypt: (text) => text },
    engine: host,
  });
  const one = (await made.call('save', { computer: { name: 'one', host: '10.0.0.1' } })).computer;
  const two = (await made.call('save', { computer: { name: 'two', host: '10.0.0.2' } })).computer;
  const first = made.call('connect', { id: one.id });
  await until(() => forked.length === 1 && forked[0].sent.length === 1, 'the process was asked to connect');
  forked[0].emit('message', { reply: forked[0].sent[0].message.n, result: { ok: true, width: 8, height: 6, name: '' } });
  assert.equal((await first).ok, true);
  const second = made.call('connect', { id: two.id });
  await until(() => forked[0].sent.some((sent) => sent.message.op === 'connect' && sent.message.spec.id === two.id), 'and to connect to the second');

  forked[0].emit('exit', 1);
  const answer = await second;
  assert.deepEqual([answer.ok, answer.code], [false, 'engine']);
  const states = Object.fromEntries((await made.call('overview')).computers.map((computer) => [computer.name, `${computer.state}:${computer.errorCode}`]));
  assert.deepEqual(states, { one: 'failed:engine', two: 'failed:engine' });

  // The next connection starts it again.
  const again = made.call('connect', { id: one.id });
  await until(() => forked.length === 2, 'a new process was started');
  forked[1].emit('message', { reply: forked[1].sent[0].message.n, result: { ok: true, width: 8, height: 6, name: '' } });
  assert.equal((await again).ok, true);
  made.stop();
  assert.deepEqual(forked[1].sent.at(-1).message, { op: 'stop' });
});

// ── across the internet ───────────────────────────────────────────────────

/** A sign-in to the company's server that is not one: what it was asked is kept. */
function company({ signedIn = true, answer = { ok: true, room: 'abcdefghjkmnpqrs', joinSeconds: 900 } } = {}) {
  const asked = [];
  return {
    asked,
    signedIn: () => signedIn,
    server: () => 'https://team.acme.com',
    token: () => 'device.token',
    call: async (method, route, options) => {
      asked.push({ method, route, options });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

test('helping somebody across the internet: a code is made, and their screen becomes a computer in the list for as long as it lasts', { skip }, async () => {
  const org = company();
  const { made, tunnels, of } = service({ org });
  const started = await made.call('support', { action: 'start' });
  assert.equal(started.ok, true);
  const { code } = started.support;
  assert.match(code, /^team\.acme\.com\/abcdefghjkmnpqrs#[a-km-z2-9]{20}$/);
  assert.deepEqual(org.asked, [{ method: 'POST', route: '/api/app/rc/sessions', options: { token: 'device.token', body: {} } }]);
  const secret = code.split('#')[1];
  assert.ok(!JSON.stringify(org.asked).includes(secret), 'the server is asked for a room and told nothing of the secret');
  const [tunnel] = tunnels;
  assert.deepEqual({ ...tunnel.options, on: null }, { role: 'viewer', server: 'https://team.acme.com', room: 'abcdefghjkmnpqrs', secret, token: 'device.token', target: undefined, info: undefined, on: null });
  assert.equal(tunnel.started, true);
  assert.equal((await made.call('overview')).support.state, 'waiting');
  assert.equal((await made.call('support', { action: 'start' })).support.code, code, 'asking again while one is open gives the same one');
  assert.equal(org.asked.length, 1);

  // They pasted it, and proved they have the same code.
  tunnel.options.on.paired();
  assert.equal(of('support').at(-1).support.state, 'paired');
  // Their screen is now a port on this computer; their app made a user name and password for this and sent them inside the session.
  tunnel.options.on.ready({ port: 50123, info: { protocol: 'rdp', name: 'anas-laptop', system: 'GNOME on Wayland', username: 'ana', password: 'made-for-this' } });
  const ready = of('support').at(-1).support;
  assert.equal(ready.state, 'ready');
  const computer = (await made.call('overview')).computers.find((one) => one.id === ready.computerId);
  assert.deepEqual([computer.name, computer.protocol, computer.host, computer.port, computer.username, computer.hasPassword], ['anas-laptop · support', 'rdp', '127.0.0.1', 50123, 'ana', true]);
  assert.equal(made.store.secret(computer.id).password, 'made-for-this');
  assert.ok(!JSON.stringify(of('support')).includes('made-for-this'), 'the password goes to the keychain, not to a panel');

  // The other side leaves: the computer it was goes with it.
  tunnel.options.on.ended(Object.assign(new Error('The other side closed the session.'), { code: 'left' }));
  assert.equal((await made.call('overview')).computers.length, 0);
  const over = (await made.call('overview')).support;
  assert.deepEqual([over.state, over.error, over.computerId], ['ended', 'The other side closed the session.', null]);

  // A new one can be started; stopping it is quiet.
  assert.equal((await made.call('support', { action: 'start' })).ok, true);
  assert.equal(tunnels.length, 2);
  await made.call('support', { action: 'stop' });
  assert.equal(tunnels[1].stopped, true);
  assert.equal((await made.call('overview')).support, null);
});

test('helping needs a sign-in to the company\'s server, and says so; a server that will not start one is quoted', { skip }, async () => {
  const out = service({ org: company({ signedIn: false }) });
  const refused = await out.made.call('support', { action: 'start' });
  assert.deepEqual([refused.ok, refused.code], [false, 'signin']);
  assert.equal(out.tunnels.length, 0);
  assert.equal((await service().made.call('support', { action: 'start' })).code, 'signin', 'a build with no sign-in at all says the same');

  const off = service({ org: company({ answer: new Error('Your company has turned off Remote Control over the internet.') }) });
  assert.match((await off.made.call('support', { action: 'start' })).error, /turned off/);
  const old = service({ org: company({ answer: { ok: true } }) });
  assert.match((await old.made.call('support', { action: 'start' })).error, /does not offer/);
});

test('a session that ended without saying so leaves no computer behind the next time the app starts', { skip }, async () => {
  const db = new sqlite.DatabaseSync(':memory:');
  const first = service({ org: company(), db });
  const kept = (await first.made.call('save', { computer: { name: 'Studio', host: '10.0.0.4' } })).computer;
  await first.made.call('support', { action: 'start' });
  first.tunnels[0].options.on.ready({ port: 50123, info: { protocol: 'vnc', name: 'pc' } });
  assert.equal((await first.made.call('overview')).computers.length, 2);
  // The app is quit here, with the session open. The next one starts on the same database.
  const second = service({ db });
  second.made.start();
  assert.deepEqual((await second.made.call('overview')).computers.map((one) => one.id), [kept.id]);
});

test('being helped: a pasted code joins the session, and this computer\'s screen sharing is what the other side is given', { skip }, async () => {
  const calls = [];
  const host = {
    status: async () => ({ kind: 'gnome', can: 'auto', sharing: calls.includes('on'), protocol: 'rdp', port: 3389, name: 'anas-laptop', system: 'GNOME on Wayland' }),
    turnOn: async () => { calls.push('on'); return { ok: true, details: { protocol: 'rdp', port: 3389, username: 'ana', password: 'made-for-this', addresses: [] } }; },
    turnOff: async () => { calls.push('off'); return { ok: true }; },
  };
  const { made, tunnels, of } = service({ host });
  assert.match((await made.call('share', { code: 'not a code' })).error, /not a support code/);
  assert.deepEqual(calls, [], 'nothing about this computer is changed for a code that is not one');

  const code = 'team.acme.com/abcdefghjkmnpqrs#abcdefghjkmnpqrstuvw';
  const joined = await made.call('share', { code });
  assert.equal(joined.ok, true);
  assert.deepEqual(calls, ['on'], 'sharing is switched on, with a password made for this session');
  const [tunnel] = tunnels;
  assert.deepEqual({ ...tunnel.options, on: null }, {
    role: 'host', server: 'https://team.acme.com', room: 'abcdefghjkmnpqrs', secret: 'abcdefghjkmnpqrstuvw', token: undefined, target: 3389,
    info: { protocol: 'rdp', name: 'anas-laptop', system: 'GNOME on Wayland', username: 'ana', password: 'made-for-this' }, on: null,
  });
  assert.equal(joined.hosting.state, 'waiting');
  tunnel.options.on.paired();
  assert.equal(of('hosting').at(-1).hosting.state, 'connected');
  assert.equal((await made.call('host')).hosting.state, 'connected');
  assert.ok(!JSON.stringify(of('hosting')).includes('made-for-this'));

  // The person being helped stops it, whenever they like.
  await made.call('share', { leave: true });
  assert.equal(tunnel.stopped, true);
  assert.equal(of('hosting').at(-1).hosting, null);
});

test('being helped on a computer whose sharing only a person can switch on: said, and nothing is joined until it is on', { skip }, async () => {
  let sharing = false;
  const host = { status: async () => ({ kind: 'macos', can: 'guided', sharing, protocol: 'vnc', port: 5900, name: 'mac', system: 'macOS' }), turnOn: async () => ({ ok: true, opened: true }) };
  const { made, tunnels } = service({ host });
  const code = 'team.acme.com/abcdefghjkmnpqrs#abcdefghjkmnpqrstuvw';
  const early = await made.call('share', { code });
  assert.deepEqual([early.ok, early.code], [false, 'sharing']);
  assert.equal(tunnels.length, 0);
  sharing = true;
  assert.equal((await made.call('share', { code })).ok, true);
  assert.deepEqual(tunnels[0].options.info, { protocol: 'vnc', name: 'mac', system: 'macOS' }, 'a Mac\'s own password is not the app\'s to know or send');
  assert.equal(tunnels[0].options.target, 5900);
});
