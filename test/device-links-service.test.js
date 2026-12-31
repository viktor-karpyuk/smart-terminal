'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DeviceLinksService } = require('../electron/device-links-service');

/** The server, for two of one person's computers: it passes the links between them. */
function relayFor(services) {
  let n = 0;
  const chans = new Map();
  const to = (id, m) => queueMicrotask(() => services[id].handle(m));
  const ids = Object.keys(services);
  for (const id of ids) {
    services[id].attach((m) => queueMicrotask(() => {
      if (m.t === 'link-open') {
        if (!services[m.to] || m.to === id) return to(id, { t: 'link-error', ref: m.ref, error: 'That computer is not connected.' });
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
  for (const id of ids) {
    services[id].handle({ t: 'welcome', deviceLinks: true, peers: ids.filter((o) => o !== id).map((o) => ({ id: o, label: o, linkKey: services[o].key })) });
  }
}

const once = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve));

function setUp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'links-svc-'));
  const dirs = { mac: path.join(root, 'mac'), pc: path.join(root, 'pc') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  const make = () => {
    const services = { mac: new DeviceLinksService({ dir: dirs.mac }), pc: new DeviceLinksService({ dir: dirs.pc }) };
    relayFor(services);
    return services;
  };
  return { dirs, make };
}

async function pair({ mac, pc }) {
  pc.waitForPairing();
  const asked = once(pc.links, 'pairing');
  const started = await mac.pair('pc');
  await asked;
  const theirs = pc.status().pairings[0];
  assert.equal(started.code, theirs.code);
  const done = Promise.all([once(mac, 'paired'), once(pc, 'paired')]);
  mac.confirmPairing(started.id);
  pc.confirmPairing(theirs.id);
  await done;
}

test('paired computers are remembered across launches, and each knows the other is there', async () => {
  const { make } = setUp();
  const first = make();
  assert.deepEqual(first.mac.status().unpaired.map((p) => p.peerId), ['pc']);
  await pair(first);
  assert.equal(first.pc.status().waiting, 0, 'once paired, it stops waiting');
  assert.deepEqual(first.mac.paired().map((p) => p.key), [first.pc.key]);
  assert.equal(first.mac.status().paired[0].online, true);
  assert.deepEqual(first.mac.status().unpaired, []);

  const again = make();
  assert.equal(again.mac.key, first.mac.key, 'the same key after a restart');
  assert.deepEqual(again.mac.paired().map((p) => p.key), [first.pc.key]);
  assert.equal(again.pc.allowsControl(), false, 'control is off until the person turns it on');
  if (process.platform !== 'win32') assert.equal(fs.statSync(again.mac.file).mode & 0o777, 0o600);
});

test('a link goes to the app its first message names; control only while this computer allows it', async () => {
  const { make } = setUp();
  const s = make();
  await pair(s);
  const got = [];
  s.pc.register('work', (link, first) => {
    got.push(first);
    link.on('message', (m) => link.send({ app: 'work', echo: m.n }));
  });
  s.pc.register('control', (link, first) => got.push(first));

  const work = await s.mac.open('pc', s.pc.key, 'work', { hello: 1 });
  const echo = once(work, 'message');
  await new Promise((r) => setTimeout(r, 20));
  work.send({ n: 7 });
  assert.deepEqual(await echo, { app: 'work', echo: 7 });
  assert.deepEqual(got, [{ hello: 1, app: 'work' }]);
  assert.equal(s.pc.status().links.length, 1);

  const refused = await s.mac.open('pc', s.pc.key, 'control');
  assert.match(await once(refused, 'close'), /does not let others control it/);

  s.pc.setAllowControl(true);
  const control = await s.mac.open('pc', s.pc.key, 'control');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(got.at(-1).app, 'control');
  const cut = once(control, 'close');
  s.pc.setAllowControl(false);
  assert.match(await cut, /turned off/);
  assert.equal(work.open, true, 'work goes on');

  const unknown = await s.mac.open('pc', s.pc.key, 'nothing');
  assert.match(await once(unknown, 'close'), /does not take that/);
});

test('a computer forgotten loses its links, and cannot open new ones', async () => {
  const { make } = setUp();
  const s = make();
  await pair(s);
  s.pc.register('work', () => {});
  const link = await s.mac.open('pc', s.pc.key, 'work');
  await new Promise((r) => setTimeout(r, 20));
  const closed = once(link, 'close');
  assert.equal(s.pc.forget(s.mac.key), true);
  await closed;
  await assert.rejects(s.mac.open('pc', s.pc.key, 'work'), /does not take links/);
  await assert.rejects(s.pc.open('mac', s.mac.key, 'work'), /not paired/);
});

test('pairing needs this computer to be waiting for it', async () => {
  const { make } = setUp();
  const s = make();
  await assert.rejects(s.mac.pair('pc'), /does not take links|not waiting/);
});
