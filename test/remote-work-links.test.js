'use strict';

/**
 * Work sent between two computers over the real links (device-link.js): its
 * keys, its handshake and its sealing, with a stand-in for the server that
 * only passes strings — and may try not to.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DeviceLinks, loadIdentity } = require('../electron/device-link');
const { RemoteWork } = require('../electron/remote-work');
const { workDevicesOver } = require('../electron/remote-work-devices');

/** The server, as far as links go: it passes what it is given, between the devices it knows. */
function relay() {
  const devices = new Map();
  const chans = new Map();
  let n = 0;
  const self = {
    passed: [],
    add(id, label, options) {
      const links = new DeviceLinks({ ...options, send: (m) => queueMicrotask(() => self.from(id, m)) });
      devices.set(id, { links, label });
      return links;
    },
    welcome() {
      for (const [id, device] of devices) {
        device.links.handle({ t: 'welcome', deviceLinks: true, peers: [...devices].filter(([other]) => other !== id).map(([other, d]) => ({ id: other, label: d.label, linkKey: d.links.key })) });
      }
    },
    to: (id, m) => queueMicrotask(() => devices.get(id)?.links.handle(m)),
    from(from, m) {
      self.passed.push(m);
      if (m.t === 'link-open') {
        const ch = `ch${(n += 1)}`;
        chans.set(ch, { a: from, b: m.to });
        self.to(from, { t: 'link-opening', ref: m.ref, ch });
        return self.to(m.to, { t: 'link', ch, from: { id: from, label: devices.get(from).label, linkKey: devices.get(from).links.key } });
      }
      const c = chans.get(m.ch);
      if (!c) return;
      const other = c.a === from ? c.b : c.a;
      if (m.t === 'link-accept') self.to(c.a, { t: 'link-accepted', ch: m.ch });
      else if (m.t === 'link-refuse') self.to(c.a, { t: 'link-ended', ch: m.ch, reason: m.error });
      else if (m.t === 'link-data') self.to(other, { t: 'link-data', ch: m.ch, data: m.data });
      else if (m.t === 'link-close') self.to(other, { t: 'link-ended', ch: m.ch, reason: m.reason });
    },
  };
  return self;
}

const once = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve));
const settle = async () => { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-work-links-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = relay();
  const paired = { mac: [], x: [], third: [] };
  const computer = (id, label) => {
    const links = server.add(id, label, { identity: loadIdentity(path.join(dir, `${id}.json`)), accepts: (key) => paired[id].some((one) => one.key === key), pairingOpen: () => true });
    let kept = {};
    const did = [];
    const work = new RemoteWork({
      store: { get: () => kept, set: (next) => { kept = next; } },
      devices: { ...workDevicesOver({ links, paired: () => paired[id] }), label: () => label },
      files: {
        describe: async (folder) => ({ root: folder, repo: { remote: 'git@github.com:acme/api.git', branch: 'feature/x', head: 'abc1234' } }),
        patch: async () => Buffer.from('the patch'),
        conversation: async () => ({ claudeSessionId: 'c1', cwd: '/a', data: Buffer.alloc(3 * 1024 * 1024, 5) }),
        prepare: async () => ({ folder: `/work/${id}`, branch: 'feature/x' }),
        applyPatch: async (folder, patch) => { did.push(`patch ${patch}`); },
        placeConversation: async ({ data }) => { did.push(`conversation ${data.length} ${data.every((byte) => byte === 5)}`); return { id: 'c1', cwd: `/work/${id}` }; },
      },
      sessions: { isFree: async () => true, folderOf: async () => '/a', titleOf: async () => 'the session', open: async () => `session-on-${id}`, tell: async (sessionId, text) => { did.push(`tell ${text.split('\n')[0]}`); }, close: async (sessionId) => { did.push(`close ${sessionId}`); }, note: async () => {} },
    });
    links.on('link', (link) => work.onLink(link));
    return { id, label, links, work, did, jobs: () => kept.jobs ?? [] };
  };
  const pair = async (a, b) => {
    const asked = once(b.links, 'pairing');
    const mine = await a.links.pair(b.id);
    const theirs = await asked;
    const done = Promise.all([once(mine, 'paired'), once(theirs, 'paired')]);
    mine.confirm();
    theirs.confirm();
    const [aSaw, bSaw] = await done;
    paired[a.id].push({ key: aSaw.key, label: b.label });
    paired[b.id].push({ key: bSaw.key, label: a.label });
  };
  const mac = computer('mac', 'Mac');
  const x = computer('x', 'Alienware');
  const third = computer('third', 'Third');
  server.welcome();
  return { server, mac, x, third, pair, paired };
}

test('a session handed over between two paired computers arrives whole, and nothing of it is readable on the way', async (t) => {
  const { server, mac, x, pair } = setup(t);
  assert.deepEqual(mac.work.computers(), [], 'connected is not paired');
  await assert.rejects(mac.work.send({ to: 'Alienware', prompt: 'x', folder: '/a' }), /Pair them first/);
  await pair(mac, x);
  assert.deepEqual(mac.work.computers().map((one) => [one.label, one.online]), [['Alienware', true]]);

  const sent = await mac.work.handOver({ to: 'Alienware', sessionId: 'sess-a', note: 'SECRET-NOTE go on with the totals' });
  assert.equal(sent.state, 'working');
  assert.deepEqual(x.did, ['patch the patch', `conversation ${3 * 1024 * 1024} true`, 'tell This conversation was handed over from Mac: you are now on another computer, in /work/x, on branch feature/x. The changes that were not committed there came with it.']);
  assert.ok(mac.did.includes('close sess-a'));
  // What the server passed: sealed strings. Neither the note, the patch, the repository nor the kind of request shows.
  const wire = JSON.stringify(server.passed);
  for (const plain of ['SECRET-NOTE', 'the patch', 'acme/api', 'handover', 'offer']) assert.equal(wire.includes(plain), false, plain);

  // And how it went comes back the same way, on a link the other computer opens.
  x.work.sessionStopped('session-on-x', { state: 'turn-finished', said: 'REMOTE-WORK: done — totals fixed' });
  await settle();
  assert.deepEqual([mac.jobs()[0].state, mac.jobs()[0].summary], ['done', 'totals fixed']);
});

test('a computer that is connected but was never paired cannot send work here, whatever the server says about it', async (t) => {
  const { mac, x, third, pair } = setup(t);
  await pair(mac, x);
  // The third computer is the same person's and connected, and knows X's key from the server's list.
  const key = x.links.key;
  await assert.rejects(third.links.open('x', { key }), /does not take links|not the computer|paired/i);
  assert.equal(x.jobs().length, 0);
  await assert.rejects(third.work.send({ to: 'Alienware', prompt: 'x', folder: '/a' }), /Pair them first/);
});

test('where the app opens the links itself, the request is the first message it sends, and it is sent once', async (t) => {
  const { mac, x, pair, paired } = setup(t);
  await pair(mac, x);
  // The app's own way of opening a link: it keeps a record of it, and sends the first message under the app's name.
  const opened = [];
  const viaService = workDevicesOver({
    links: mac.links,
    paired: () => paired.mac,
    open: async (peerId, key, app, first) => {
      opened.push([peerId, app, first.t]);
      const link = await mac.links.open(peerId, { key });
      link.send({ ...first, app });
      return link;
    },
  });
  mac.work.devices.connect = viaService.connect;
  const offers = [];
  x.links.on('link', (link) => link.on('message', (m) => { if (m.t === 'offer') offers.push(m.id); }));
  const sent = await mac.work.send({ to: 'Alienware', prompt: 'Do it.', folder: '/a' });
  assert.equal(sent.state, 'working');
  assert.deepEqual(opened, [['x', 'work', 'offer']]);
  assert.deepEqual(offers, [sent.id], 'once, not once by each');
  // A key that was never paired is not even tried.
  await assert.rejects(viaService.connect('not-a-paired-key', { t: 'offer' }), /not paired/);
});
