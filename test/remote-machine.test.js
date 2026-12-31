'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { DeviceLinksService } = require('../electron/device-links-service');
const { RemoteHost, windowIdFor, isRemoteWindow } = require('../electron/remote-host');
const { RemoteClient } = require('../electron/remote-client');
const { encode, decode, never } = require('../electron/remote-wire');

/** The server between two of one person's computers; it can drop every link at once, as a lost connection does. */
function relayFor(services) {
  let n = 0;
  const chans = new Map();
  const to = (id, m) => queueMicrotask(() => services[id].handle(m));
  const ids = Object.keys(services);
  const relay = {
    dropAll() {
      for (const [ch, c] of chans) for (const side of [c.a, c.b]) to(side, { t: 'link-ended', ch, reason: 'The connection to the server was lost.' });
      chans.clear();
    },
  };
  for (const id of ids) {
    services[id].attach((m) => queueMicrotask(() => {
      if (m.t === 'link-open') {
        const ch = `ch${(n += 1)}`;
        chans.set(ch, { a: id, b: m.to });
        to(id, { t: 'link-opening', ref: m.ref, ch });
        to(m.to, { t: 'link', ch, from: { id, label: id, linkKey: services[id].key } });
        return;
      }
      const c = chans.get(m.ch);
      if (!c) return;
      const other = c.a === id ? c.b : c.a;
      if (m.t === 'link-accept') to(c.a, { t: 'link-accepted', ch: m.ch });
      else if (m.t === 'link-refuse') { chans.delete(m.ch); to(c.a, { t: 'link-ended', ch: m.ch, reason: m.error }); }
      else if (m.t === 'link-data') to(other, m);
      else if (m.t === 'link-close') { chans.delete(m.ch); to(other, { t: 'link-ended', ch: m.ch, reason: m.reason }); }
    }));
  }
  for (const id of ids) services[id].handle({ t: 'welcome', deviceLinks: true, peers: ids.filter((o) => o !== id).map((o) => ({ id: o, label: o, linkKey: services[o].key })) });
  return relay;
}

const once = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve));
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** What the app answers on the computer controlled: a few handlers, as ipc-registry.js keeps them. */
function fakeRegistry() {
  const seen = [];
  const handlers = {
    'echo:it': (event, ...args) => ({ args, windowId: event.remoteWindowId }),
    'files:read': () => new Uint8Array([1, 2, 255]),
    'fail:it': () => { throw new Error('No such file.'); },
    'pty:create': (event) => {
      // The app answers to the window that asked, and later tells it what the session prints.
      setTimeout(() => {
        event.sender.send('pty:data', { id: 'p1', data: 'hel' });
        event.sender.send('pty:data', { id: 'p1', data: 'lo' });
      }, 5);
      return { id: 'p1', pid: 42 };
    },
  };
  return {
    seen,
    invoke: async (channel, event, args) => {
      seen.push(['invoke', channel, args]);
      if (!handlers[channel]) throw new Error(`Nothing answers ${channel} here.`);
      return handlers[channel](event, ...args);
    },
    emit: (channel, event, args) => seen.push(['send', channel, args, event.remoteWindowId]),
  };
}

/** A window, as far as the client sees one. */
function fakeWindow() {
  const win = new EventEmitter();
  win.got = [];
  win.reloads = 0;
  win.destroyed = false;
  win.webContents = { id: 7, send: (channel, payload) => win.got.push([channel, payload]), reload: () => { win.reloads += 1; } };
  win.isDestroyed = () => win.destroyed;
  win.show = () => {};
  win.focus = () => {};
  win.close = () => { win.destroyed = true; win.emit('closed'); };
  return win;
}

async function setUp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-machine-'));
  const services = {};
  for (const name of ['mac', 'pc']) {
    fs.mkdirSync(path.join(root, name));
    services[name] = new DeviceLinksService({ dir: path.join(root, name) });
  }
  const relay = relayFor(services);
  // Paired, in front of both.
  services.pc.waitForPairing();
  const asked = once(services.pc.links, 'pairing');
  const started = await services.mac.pair('pc');
  await asked;
  const done = Promise.all([once(services.mac, 'paired'), once(services.pc, 'paired')]);
  services.mac.confirmPairing(started.id);
  services.pc.confirmPairing(services.pc.status().pairings[0].id);
  await done;

  const registry = fakeRegistry();
  const host = new RemoteHost({ registry, info: () => ({ label: 'Office PC', platform: 'linux' }) });
  services.pc.register('control', (link, first) => host.accept(link, first));
  let win = null;
  const client = new RemoteClient({ service: services.mac, makeWindow: () => (win = fakeWindow()), label: () => 'Mac' });
  return { services, relay, registry, host, client, window: () => win };
}

test('what crosses a control link comes back as it went: bytes, dates, maps, undefined', () => {
  const value = { a: new Uint8Array([0, 1, 254]), d: new Date('2026-12-30T12:00:00Z'), m: new Map([['k', 1]]), s: new Set([2]), u: undefined, list: [undefined, NaN], $st: 'mine' };
  const back = decode(JSON.parse(JSON.stringify(encode(value))));
  assert.deepEqual([...back.a], [0, 1, 254]);
  assert.equal(back.d.toISOString(), '2026-12-30T12:00:00.000Z');
  assert.equal(back.m.get('k'), 1);
  assert.ok(back.s.has(2));
  assert.ok('u' in back && back.u === undefined);
  assert.equal(back.list[0], undefined);
  assert.ok(Number.isNaN(back.list[1]));
  assert.equal(back.$st, 'mine');
});

test('one window per computer that controls this one, the same every time', () => {
  assert.equal(windowIdFor('k1'), windowIdFor('k1'));
  assert.notEqual(windowIdFor('k1'), windowIdFor('k2'));
  assert.ok(isRemoteWindow(windowIdFor('k1')));
  assert.ok(!isRemoteWindow('3c3a6c0e-0000-4000-8000-000000000000'));
});

test('control is refused until the computer controlled allows it', async () => {
  const s = await setUp();
  await assert.rejects(s.client.open(s.services.pc.key), /does not let others control it/);
});

test('a window of the other computer is answered there, by the same handlers, and hears what they tell it', async () => {
  const s = await setUp();
  s.services.pc.setAllowControl(true);
  const opened = await s.client.open(s.services.pc.key);
  assert.equal(opened.windowId, windowIdFor(s.services.mac.key));
  assert.deepEqual(s.host.list().map((v) => v.label), ['Mac']);

  const echoed = await s.client.invoke(7, 'echo:it', ['/home/ana', { n: 1 }]);
  assert.deepEqual(echoed, { args: ['/home/ana', { n: 1 }], windowId: opened.windowId }, 'the handler sees the remote window as the one asking');
  assert.deepEqual([...(await s.client.invoke(7, 'files:read', []))], [1, 2, 255]);
  await assert.rejects(s.client.invoke(7, 'fail:it', []), /No such file/);

  s.client.send(7, 'pty:write', [{ id: 'p1', data: 'ls\r' }]);
  await tick();
  assert.deepEqual(s.registry.seen.at(-1), ['send', 'pty:write', [{ id: 'p1', data: 'ls\r' }], opened.windowId]);

  // A session's output in pieces arrives together, as one.
  assert.deepEqual(await s.client.invoke(7, 'pty:create', [{}]), { id: 'p1', pid: 42 });
  await tick(40);
  assert.deepEqual(s.window().got.filter(([c]) => c === 'pty:data'), [['pty:data', { id: 'p1', data: 'hello' }]]);

  // What the app says to every window reaches this one too; to one window, only if it is this one.
  s.host.broadcast('org:changed', { n: 1 });
  assert.equal(s.host.deliver(opened.windowId, 'pty:exit', { id: 'p1' }), true);
  assert.equal(s.host.deliver('remote-somebody-else', 'pty:exit', { id: 'p9' }), false);
  await tick();
  assert.deepEqual(s.window().got.slice(-2), [['org:changed', { n: 1 }], ['pty:exit', { id: 'p1' }]]);
});

test('what only the person in front of a computer may do is never done from another', async () => {
  const s = await setUp();
  s.services.pc.setAllowControl(true);
  await s.client.open(s.services.pc.key);
  // setup:keep is not in the app yet: its family is refused already.
  for (const channel of ['computers:call', 'updates:install', 'setup:export', 'setup:keep', 'remote-work:call', 'system:pick-directory']) {
    assert.ok(never(channel));
    assert.equal(await s.client.invoke(7, channel, [{ name: 'allowControl', args: { on: true } }]), null);
  }
  // Even asked for directly over the link, the computer controlled says no.
  const link = [...s.services.mac.live.values()].find((one) => one.app === 'control').link;
  const answer = new Promise((resolve) => link.on('message', (m) => m.op === 'result' && m.id === 'x' && resolve(m)));
  link.send({ op: 'invoke', id: 'x', channel: 'computers:call', args: [] });
  assert.match((await answer).error, /only done in front of this computer/);
  assert.ok(!s.registry.seen.some(([, channel]) => never(channel)));
});

test('a dropped link says so, connects again by itself, and the page starts again to pick its sessions up', async () => {
  const s = await setUp();
  s.services.pc.setAllowControl(true);
  await s.client.open(s.services.pc.key);
  s.relay.dropAll();
  await tick();
  assert.deepEqual(s.window().got.at(-1)[0], 'remote-machine:state');
  assert.equal(s.window().got.at(-1)[1].connected, false);
  await assert.rejects(s.client.invoke(7, 'echo:it', []), /Not connected/);
  await tick(2300);
  assert.equal(s.window().got.at(-1)[1].connected, true);
  assert.equal(s.window().reloads, 1);
  assert.deepEqual((await s.client.invoke(7, 'echo:it', [1])).args, [1]);
});

test('turning control off there closes the window\'s link at once', async () => {
  const s = await setUp();
  s.services.pc.setAllowControl(true);
  await s.client.open(s.services.pc.key);
  s.services.pc.setAllowControl(false);
  await tick();
  assert.deepEqual(s.host.list(), []);
  assert.equal(s.window().got.at(-1)[1].connected, false);
  s.window().close();
});
