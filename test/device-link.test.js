'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DeviceLinks, loadIdentity, CHUNK, WINDOW } = require('../electron/device-link');

/**
 * The server, as far as links go: it passes messages between devices, and a
 * test may stand in its place to read, change or replace what passes.
 */
function fakeRelay() {
  const devices = new Map();
  let n = 0;
  const relay = {
    /** (fromId, message) => message | null — what the server does to each message in passing. */
    tamper: null,
    seen: [],
    add(id, label, makeOptions) {
      const holder = {};
      const links = new DeviceLinks({ ...makeOptions, send: (m) => queueMicrotask(() => relay.fromDevice(id, m)) });
      holder.links = links;
      holder.label = label;
      devices.set(id, holder);
      return links;
    },
    peersFor(id) {
      return [...devices.entries()].filter(([other]) => other !== id).map(([other, d]) => ({ id: other, label: d.label, linkKey: d.links.key }));
    },
    welcome() {
      for (const [id, d] of devices) d.links.handle({ t: 'welcome', deviceLinks: true, peers: relay.peersFor(id) });
    },
    chans: new Map(),
    to(id, m) {
      queueMicrotask(() => devices.get(id)?.links.handle(m));
    },
    fromDevice(from, raw) {
      relay.seen.push(raw);
      const m = relay.tamper ? relay.tamper(from, raw) : raw;
      if (!m) return;
      if (m.t === 'link-open') {
        if (!devices.has(m.to) || m.to === from) return relay.to(from, { t: 'link-error', ref: m.ref, error: 'That computer is not connected.' });
        const ch = `ch${(n += 1)}`;
        relay.chans.set(ch, { a: from, b: m.to });
        relay.to(from, { t: 'link-opening', ref: m.ref, ch });
        relay.to(m.to, { t: 'link', ch, from: { id: from, label: devices.get(from).label, linkKey: devices.get(from).links.key } });
        return;
      }
      const c = relay.chans.get(m.ch);
      if (!c) return;
      const other = c.a === from ? c.b : c.a;
      if (m.t === 'link-accept') relay.to(c.a, { t: 'link-accepted', ch: m.ch });
      else if (m.t === 'link-refuse') { relay.chans.delete(m.ch); relay.to(c.a, { t: 'link-ended', ch: m.ch, reason: m.error }); }
      else if (m.t === 'link-data') relay.to(other, { t: 'link-data', ch: m.ch, data: m.data });
      else if (m.t === 'link-close') { relay.chans.delete(m.ch); relay.to(other, { t: 'link-ended', ch: m.ch, reason: m.reason }); }
    },
  };
  return relay;
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'links-'));

/** Two computers of one person: a Mac that controls, a PC it controls, each with what it trusts. */
function twoComputers({ pcPairing = true } = {}) {
  const dir = tmp();
  const relay = fakeRelay();
  const trust = { mac: new Set(), pc: new Set() };
  const state = { pcPairing };
  const mac = relay.add('mac', 'Mac', { identity: loadIdentity(path.join(dir, 'mac.json')), accepts: (key) => trust.mac.has(key) });
  const pc = relay.add('pc', 'PC', { identity: loadIdentity(path.join(dir, 'pc.json')), accepts: (key) => trust.pc.has(key), pairingOpen: () => state.pcPairing });
  relay.welcome();
  return { relay, mac, pc, trust, state, dir };
}

const once = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve));

async function pairBoth({ mac, pc, trust }) {
  const asked = once(pc, 'pairing');
  const mine = await mac.pair('pc');
  const theirs = await asked;
  assert.match(mine.code, /^\d{6}$/);
  assert.equal(mine.code, theirs.code, 'both screens show the same code');
  const done = Promise.all([once(mine, 'paired'), once(theirs, 'paired')]);
  mine.confirm();
  theirs.confirm();
  const [macSaw, pcSaw] = await done;
  trust.mac.add(macSaw.key);
  trust.pc.add(pcSaw.key);
  return { macSaw, pcSaw };
}

test('a computer\'s own key is made once and kept, readable only by its user', () => {
  const file = path.join(tmp(), 'deep', 'identity.json');
  const first = loadIdentity(file);
  const again = loadIdentity(file);
  assert.equal(first.publicKey, again.publicKey);
  assert.match(first.publicKey, /^[A-Za-z0-9_-]{43}$/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('two computers pair with matching codes, and each keeps the other\'s real key', async () => {
  const both = twoComputers();
  const { macSaw, pcSaw } = await pairBoth(both);
  assert.equal(macSaw.key, both.pc.key);
  assert.equal(pcSaw.key, both.mac.key);
  assert.equal(macSaw.label, 'PC');
});

test('pairing is refused while the other computer is not waiting to be paired', async () => {
  const both = twoComputers({ pcPairing: false });
  await assert.rejects(both.mac.pair('pc'), /does not take links|did not answer|not waiting/);
});

test('one side saying no ends the pairing on both', async () => {
  const both = twoComputers();
  const asked = once(both.pc, 'pairing');
  const mine = await both.mac.pair('pc');
  const theirs = await asked;
  const failed = once(mine, 'failed');
  theirs.cancel('The codes did not match.');
  assert.equal(await failed, 'The codes did not match.');
});

test('a server that changes the keys it passes while pairing is caught', async () => {
  const both = twoComputers();
  const evil = loadIdentity(path.join(tmp(), 'evil.json'));
  both.relay.tamper = (from, m) => {
    if (m.t !== 'link-data' || !m.data.startsWith('{')) return m;
    const v = JSON.parse(m.data);
    if (v.hs === 'pair-1' || v.hs === 'pair-2') v.key = evil.publicKey;
    return { ...m, data: JSON.stringify(v) };
  };
  const mine = await both.mac.pair('pc');
  // The Mac's commitment was made with its own key: with another key in its place, the PC sees the change.
  assert.match(await once(mine, 'failed'), /tampered/);
});

test('a server that pairs with each computer itself, in the middle, shows two different codes', async () => {
  const both = twoComputers();
  const dir = tmp();
  // Two devices of the server's own: one answers the Mac as if it were the PC, the other asks the PC as if it were the Mac.
  const asPc = both.relay.add('as-pc', 'PC', { identity: loadIdentity(path.join(dir, 'a.json')), pairingOpen: () => true });
  const asMac = both.relay.add('as-mac', 'Mac', { identity: loadIdentity(path.join(dir, 'b.json')) });
  both.relay.welcome();
  const original = both.relay.fromDevice;
  both.relay.fromDevice = (from, m) => original(from, from === 'mac' && m.t === 'link-open' ? { ...m, to: 'as-pc' } : m);
  const toMac = once(asPc, 'pairing');
  const toPc = once(both.pc, 'pairing');
  const mine = await both.mac.pair('pc');
  const middle = await asMac.pair('pc');
  const theirs = await toPc;
  await toMac;
  assert.equal(middle.code, theirs.code);
  assert.notEqual(mine.code, theirs.code, 'the person sees the codes differ, and says no');
});

test('a paired computer opens a link, and what passes both ways is sealed', async () => {
  const both = twoComputers();
  await pairBoth(both);
  both.relay.seen.length = 0;
  const incoming = once(both.pc, 'link');
  const link = await both.mac.open('pc', { key: both.pc.key });
  const there = await incoming;
  assert.equal(there.peer.key, both.mac.key);

  const got = once(there, 'message');
  link.send({ app: 'control', invoke: 'git:status', args: ['/secret/repo'] });
  assert.deepEqual(await got, { app: 'control', invoke: 'git:status', args: ['/secret/repo'] });
  const back = once(link, 'message');
  there.send({ app: 'control', out: 'top secret output' });
  assert.deepEqual(await back, { app: 'control', out: 'top secret output' });

  const onTheWire = JSON.stringify(both.relay.seen);
  assert.ok(!onTheWire.includes('secret'), 'the server never sees what the two say');

  // A message bigger than a frame goes in pieces, and comes back whole.
  const big = 'x'.repeat(CHUNK * 3 + 17);
  const whole = once(there, 'message');
  link.send({ big });
  assert.equal((await whole).big.length, big.length);
  assert.ok(both.relay.seen.filter((m) => m.t === 'link-data').every((m) => m.data.length <= 768 * 1024));

  const closed = once(there, 'close');
  link.close('Done.');
  assert.equal(await closed, 'Done.');
});

test('a link to a key that is not the paired one does not open', async () => {
  const both = twoComputers();
  await pairBoth(both);
  const other = loadIdentity(path.join(tmp(), 'other.json'));
  await assert.rejects(both.mac.open('pc', { key: other.publicKey }), /not the computer you paired with/);
  await assert.rejects(both.mac.open('pc'), /not paired/);
});

test('a computer nobody paired cannot open a link, even naming a paired one\'s key', async () => {
  const both = twoComputers({ pcPairing: false });
  await assert.rejects(both.mac.open('pc', { key: both.pc.key }), /does not take links/);

  // The server says a stranger is the paired Mac: the hint gets it past the door, the handshake does not.
  const { mac, pc, relay, trust } = both;
  trust.pc.add(mac.key);
  const stranger = relay.add('stranger', 'Stranger', { identity: loadIdentity(path.join(tmp(), 's.json')) });
  relay.welcome();
  const deliver = relay.to;
  relay.to = (id, m) => deliver(id, id === 'pc' && m.t === 'link' && m.from.id === 'stranger' ? { ...m, from: { ...m.from, linkKey: mac.key } } : m);
  await assert.rejects(stranger.open('pc', { key: pc.key }), /does not take links/);
});

test('what was changed or replayed on the way ends the link', async () => {
  const both = twoComputers();
  await pairBoth(both);
  const incoming = once(both.pc, 'link');
  const link = await both.mac.open('pc', { key: both.pc.key });
  const there = await incoming;

  let held = null;
  both.relay.tamper = (from, m) => {
    if (m.t === 'link-data' && from === 'mac') held = m;
    return m;
  };
  const first = once(there, 'message');
  link.send({ n: 1 });
  await first;
  both.relay.tamper = null;
  const closed = once(there, 'close');
  // The same frame again: the counter has moved on, so it does not open.
  both.relay.fromDevice('mac', held);
  assert.match(await closed, /not from the other computer/);
});

test('a company that turns links off ends them, and offers nobody', async () => {
  const both = twoComputers();
  await pairBoth(both);
  const link = await both.mac.open('pc', { key: both.pc.key });
  const closed = once(link, 'close');
  both.mac.handle({ t: 'policy', webTerminal: true, deviceLinks: false });
  assert.match(await closed, /turned off/);
  assert.deepEqual(both.mac.peers(), []);
  await assert.rejects(both.mac.open('pc', { key: both.pc.key }), /turned off/);
});

test('a large message waits for the reader: never more than the window is on the way', async () => {
  const both = twoComputers();
  await pairBoth(both);
  const incoming = once(both.pc, 'link');
  const link = await both.mac.open('pc', { key: both.pc.key });
  const there = await incoming;
  // The server holds what the PC has not read yet, and measures how much that is.
  let held = [];
  let release = false;
  let most = 0;
  const deliver = both.relay.to;
  both.relay.to = (id, m) => {
    if (id !== 'pc' || m.t !== 'link-data' || release) return deliver(id, m);
    held.push(m);
    most = Math.max(most, held.reduce((n, one) => n + one.data.length, 0));
  };
  const got = once(there, 'message');
  link.send({ big: 'z'.repeat(20 * 1024 * 1024) });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(link.queued > 0, 'the rest waits on this side');
  assert.ok(most <= (WINDOW + CHUNK) * 1.4, `at most a window on the way, sealed (${most})`);
  release = true;
  for (const m of held) deliver('pc', m);
  held = [];
  const drained = once(link, 'drain');
  assert.equal((await got).big.length, 20 * 1024 * 1024);
  await drained;
  assert.equal(link.queued, 0);
});
