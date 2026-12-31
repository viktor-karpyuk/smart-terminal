'use strict';

/**
 * Work on another of the person's computers: sent there, or a session handed
 * over, and how it went said back.
 *
 * A request here runs code there, so what is tested hardest is who may ask:
 * only a paired computer, only over a link that computer proved, and only the
 * one that sent a piece of work may speak to its session. And that nothing is
 * lost when a computer is away: news waits for it.
 */

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const { RemoteWork, readReport, REPORT_RULE } = require('../electron/remote-work');

/** Two ends of one link, as device-link.js gives them: `send` there is `message` here, and a close is told to both. */
function linkPair(a, b, log = []) {
  const make = (peer) => Object.assign(new EventEmitter(), { peer, open: true, sent: [] });
  const one = make({ key: b.key, label: b.label });
  const other = make({ key: a.key, label: a.label });
  const wire = (from, to) => {
    from.send = (value) => {
      if (!from.open) return false;
      from.sent.push(value);
      log.push(value.t);
      const copy = structuredClone(value);
      queueMicrotask(() => { if (to.open) to.emit('message', copy); });
      return true;
    };
    from.close = () => {
      if (!from.open) return;
      from.open = false;
      queueMicrotask(() => { if (to.open) { to.open = false; to.emit('close', 'Closed.'); } });
    };
  };
  wire(one, other);
  wire(other, one);
  return [one, other];
}

/** A computer: its jobs, its paired computers, a disk and sessions that record what is asked of them. */
function computer(label, net, { accepts = true, free = true, pushed = true } = {}) {
  const me = { key: `key-${label}`, label };
  let kept = {};
  const did = [];
  const notes = [];
  const opened = [];
  const work = new RemoteWork({
    store: { get: () => kept, set: (next) => { kept = next; } },
    accepts: () => accepts,
    notify: (title, body) => notes.push(`${title} | ${body}`),
    setTimer: () => ({}),
    clearTimer: () => {},
    now: () => 1_800_000_000_000,
    devices: {
      label: () => label,
      list: () => [...net.values()].filter((one) => one.me.key !== me.key && one.paired.has(me.key)).map((one) => ({ key: one.me.key, label: one.me.label, online: one.online })),
      connect: async (key, first) => {
        const there = [...net.values()].find((one) => one.me.key === key);
        if (!there || !there.online || !there.paired.has(me.key)) throw new Error('That computer is not connected.');
        const [mine, theirs] = linkPair(me, there.me, net.said);
        net.links.push(mine);
        there.work.onLink(theirs);
        if (first) mine.send(first);
        return mine;
      },
    },
    files: {
      describe: async (folder, { needsPushed }) => {
        if (needsPushed && !pushed) throw new Error('2 commits on this branch are not pushed. Push them, then hand it over.');
        return { root: folder, repo: { ref: 'GITHUB:acme/api', remote: 'git@github.com:acme/api.git', branch: 'feature/pos-9999', head: 'abc123', path: '~/dev/api' } };
      },
      patch: async () => Buffer.from('diff --git a/x b/x\n'),
      conversation: async ({ sessionId }) => ({ claudeSessionId: `claude-${sessionId}`, cwd: '/Users/ana/dev/api', data: Buffer.alloc(9 * 1024 * 1024, 7) }),
      prepare: async ({ id, kind, repo }) => { did.push(`prepare ${kind} ${repo.ref}@${repo.head}`); return { folder: `/work/${label}/${id.slice(0, 4)}`, branch: repo.branch }; },
      applyPatch: async (folder, patch) => { did.push(`patch ${patch.toString().trim()}`); },
      placeConversation: async ({ folder, conversation, data }) => { did.push(`conversation ${data.length} ${conversation.cwd}`); return { id: conversation.claudeSessionId, cwd: `${folder}/src` }; },
    },
    sessions: {
      isFree: async () => free,
      folderOf: async () => '/Users/ana/dev/api',
      titleOf: async () => 'POS-9999 totals',
      open: async ({ folder, title, resume }) => { const id = `s${opened.length + 1}-${label}`; opened.push({ id, folder, title, resume }); return id; },
      tell: async (sessionId, text) => { did.push(`tell ${sessionId}: ${text}`); },
      close: async (sessionId) => { did.push(`close ${sessionId}`); },
      note: async (sessionId, text) => { did.push(`note ${sessionId}: ${text}`); },
    },
  });
  const self = { me, work, did, notes, opened, online: true, paired: new Set(), jobs: () => kept.jobs ?? [] };
  net.set(label, self);
  return self;
}

function network() {
  const net = new Map();
  net.links = [];
  /** Every message, from either end, in the order it was sent. */
  net.said = [];
  net.pair = (a, b) => { a.paired.add(b.me.key); b.paired.add(a.me.key); };
  return net;
}

const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test('how a turn ended is read from the line the session was asked for, and without one a person has to look', () => {
  assert.deepEqual(readReport('Fixed the totals.\n\nREMOTE-WORK: done — the rounding is fixed and the tests pass'), { state: 'done', summary: 'the rounding is fixed and the tests pass' });
  assert.deepEqual(readReport('Two ways to do it.\nREMOTE-WORK: needs-you: keep the old column or drop it?\n'), { state: 'needs-you', summary: 'keep the old column or drop it?' });
  const silent = readReport('I changed three files.\nShall I also update the docs?');
  assert.equal(silent.state, 'needs-you');
  assert.match(silent.summary, /update the docs/);
  assert.equal(readReport('').state, 'needs-you');
  // A line like it in the middle of a long answer is not how it ended.
  assert.equal(readReport(`REMOTE-WORK: done — early\n${'more\n'.repeat(10)}and a question?`).state, 'needs-you');
});

test('work sent to another computer opens a session there in a copy of the repository, and how it went comes back to the session that asked', async () => {
  const net = network();
  const mac = computer('Mac', net);
  const x = computer('Alienware', net);
  net.pair(mac, x);
  assert.deepEqual(mac.work.computers(), [{ key: 'key-Alienware', label: 'Alienware', online: true }]);

  const sent = await mac.work.send({ to: 'alienware', prompt: 'Take POS-9999 and do it.', folder: '/Users/ana/dev/api', askedBy: 'sess-a' });
  assert.equal(sent.state, 'working');
  assert.match(sent.folder, /^\/work\/Alienware\//);
  assert.deepEqual(x.did.slice(0, 1), ['prepare new GITHUB:acme/api@abc123']);
  assert.deepEqual(x.opened.map((one) => [one.title, one.resume]), [['Take POS-9999 and do it.', null]]);
  const told = x.did.find((line) => line.startsWith('tell '));
  assert.match(told, /Work sent from Mac/);
  assert.match(told, /Take POS-9999 and do it\./);
  assert.ok(told.includes(REPORT_RULE), 'and it is told how to say how it ended');
  assert.deepEqual(x.notes, ['Work from Mac | Take POS-9999 and do it.'], 'the computer that took it says so');
  assert.equal(net.links.every((link) => !link.open), true, 'the link is not kept open while the work runs');

  // It stops on a question: the Mac hears, and so does the session that asked.
  x.work.sessionStopped('s1-Alienware', { state: 'turn-finished', said: 'Two options.\nREMOTE-WORK: needs-you — round half up or half even?' });
  await settle();
  assert.deepEqual([mac.jobs()[0].state, mac.jobs()[0].summary], ['needs-you', 'round half up or half even?']);
  assert.match(mac.notes[0], /Alienware · Take POS-9999.*needs you: round half up/);
  const note = mac.did.find((line) => line.startsWith('note sess-a'));
  assert.match(note, /from your computer Alienware/);
  assert.match(note, new RegExp(sent.id), 'with what to answer it by');

  // The answer goes back as the person's words, to that session only.
  await mac.work.say({ id: sent.id, text: 'Half even.' });
  assert.ok(x.did.includes('tell s1-Alienware: Half even.'));
  assert.equal(mac.jobs()[0].state, 'working');

  x.work.sessionStopped('s1-Alienware', { state: 'turn-finished', said: 'REMOTE-WORK: done — totals round half even, tests pass' });
  await settle();
  assert.deepEqual([mac.jobs()[0].state, mac.jobs()[0].summary], ['done', 'totals round half even, tests pass']);
  assert.equal(x.jobs()[0].outbox.length, 0, 'acknowledged, so it is not said again');
  x.work.sessionEnded('s1-Alienware');
  await settle();
  assert.deepEqual([mac.jobs()[0].state, mac.jobs()[0].summary], ['ended', 'totals round half even, tests pass'], 'closing a finished session does not undo what it said');
});

test('a session handed over arrives with its conversation and its uncommitted changes, and closes here only once it is there', async () => {
  const net = network();
  const mac = computer('Mac', net);
  const x = computer('Alienware', net);
  net.pair(mac, x);
  const sent = await mac.work.handOver({ to: 'Alienware', sessionId: 'sess-a', note: 'Go on with the tests.' });
  assert.equal(sent.state, 'working');
  // A conversation of nine megabytes went in pieces, whole.
  const offer = net.links[0].sent[0];
  assert.deepEqual([offer.t, offer.kind, offer.parts], ['offer', 'handover', 10]);
  // Nothing is sent faster than it is taken: each piece waited for the one before it to be there.
  const pieces = net.said.filter((t) => t === 'part' || t === 'part-ack');
  assert.deepEqual(pieces, Array.from({ length: 10 }, () => ['part', 'part-ack']).flat(), 'a piece, then word that it arrived, then the next');
  assert.deepEqual(net.said.slice(-2), ['commit', 'accepted']);
  assert.ok(net.links[0].sent.every((m) => JSON.stringify(m).length < 2 * 1024 * 1024), 'and no message is more than a link carries at once');
  assert.equal(JSON.stringify(offer).includes('diff --git'), false, 'the request itself carries neither the patch nor the conversation');
  assert.deepEqual(x.did.slice(0, 3), ['prepare handover GITHUB:acme/api@abc123', 'patch diff --git a/x b/x', `conversation ${9 * 1024 * 1024} /Users/ana/dev/api`]);
  assert.deepEqual(x.opened.map((one) => [one.resume, one.folder.endsWith('/src')]), [['claude-sess-a', true]], 'it resumes that conversation, in the subfolder it was in');
  assert.match(x.did.find((line) => line.startsWith('tell ')), /handed over from Mac[\s\S]*Go on with the tests\./);
  assert.ok(mac.did.includes('close sess-a'));
  assert.equal(JSON.stringify(mac.jobs()).length < 2000, true, 'nothing of the conversation is kept in the job');
});

test('a session is not handed over in the middle of a turn, nor with commits the other computer could not get', async () => {
  const net = network();
  const x = computer('Alienware', net);
  const busy = computer('Busy', net, { free: false });
  net.pair(busy, x);
  await assert.rejects(busy.work.handOver({ to: 'Alienware', sessionId: 's' }), /in the middle of something/);
  const ahead = computer('Ahead', net, { pushed: false });
  net.pair(ahead, x);
  await assert.rejects(ahead.work.handOver({ to: 'Alienware', sessionId: 's' }), /not pushed/);
  assert.deepEqual([x.opened, busy.did, ahead.did], [[], [], []], 'nothing was sent and nothing closed');
});

test('only a paired computer that is connected can be sent work, and a computer can say it takes none', async () => {
  const net = network();
  const mac = computer('Mac', net);
  const stranger = computer('Stranger', net);
  const closed = computer('Closed', net, { accepts: false });
  net.pair(mac, closed);
  await assert.rejects(mac.work.send({ to: 'Stranger', prompt: 'x', folder: '/f' }), /Which computer\? Yours are: Closed/);
  assert.deepEqual(stranger.opened, []);
  const refused = await mac.work.send({ to: 'Closed', prompt: 'x', folder: '/f' });
  assert.deepEqual([refused.state, closed.opened.length], ['refused', 0]);
  assert.match(refused.summary, /not to take work/);
  closed.online = false;
  await assert.rejects(mac.work.send({ to: 'Closed', prompt: 'x', folder: '/f' }), /not connected/);
  const lonely = computer('Lonely', network());
  await assert.rejects(lonely.work.send({ to: 'Mac', prompt: 'x', folder: '/f' }), /Pair them first/);
});

test('only the computer that sent a piece of work may speak to its session or be told about it', async () => {
  const net = network();
  const mac = computer('Mac', net);
  const x = computer('Alienware', net);
  const third = computer('Third', net);
  net.pair(mac, x);
  net.pair(third, x);
  const sent = await mac.work.send({ to: 'Alienware', prompt: 'Do it.', folder: '/f' });
  // The third computer is paired with X too, and knows the id.
  const link = await third.work.devices.connect('key-Alienware', { app: 'work', t: 'say', id: sent.id, text: 'rm -rf everything' });
  await settle();
  assert.equal(x.did.some((line) => line.includes('rm -rf')), false);
  assert.equal(link.sent.length, 1);
  // Nor can it make X's news look like the Mac's, or answer a request twice.
  link.send({ app: 'work', t: 'offer', id: sent.id, kind: 'new', prompt: 'again', repo: {} });
  link.send({ app: 'work', t: 'commit', id: sent.id });
  await settle();
  assert.equal(x.opened.length, 1);
  // Something that is not this app's on the same link is left alone.
  link.send({ app: 'control', t: 'offer', id: 'other', prompt: 'x' });
  await settle();
  assert.equal(x.jobs().length, 1);
});

test('news for a computer that is away waits for it, and only the latest is said', async () => {
  const net = network();
  const mac = computer('Mac', net);
  const x = computer('Alienware', net);
  net.pair(mac, x);
  const sent = await mac.work.send({ to: 'Alienware', prompt: 'Do it.', folder: '/f', askedBy: 'sess-a' });
  mac.online = false;
  x.work.sessionStopped('s1-Alienware', { state: 'turn-finished', said: 'REMOTE-WORK: needs-you — which column?' });
  x.work.sessionStopped('s1-Alienware', { state: 'turn-finished', said: 'REMOTE-WORK: done — used the old column' });
  await settle();
  assert.equal(mac.jobs()[0].state, 'working', 'it heard nothing');
  assert.equal(x.jobs()[0].outbox.length, 1);
  mac.online = true;
  await x.work.flush();
  await settle();
  assert.deepEqual([mac.jobs()[0].state, mac.jobs()[0].summary], ['done', 'used the old column']);
  assert.equal(mac.notes.length, 1, 'told once, of how it stands');
  assert.equal(x.jobs()[0].outbox.length, 0);
  assert.equal(sent.id, mac.jobs()[0].id);
});

test('a folder that cannot be made there is said here, and no session is left behind', async () => {
  const net = network();
  const mac = computer('Mac', net);
  const x = computer('Alienware', net);
  net.pair(mac, x);
  x.work.files.prepare = async () => { throw new Error('That repository is not on this computer, and it could not be cloned: Permission denied (publickey).'); };
  const sent = await mac.work.send({ to: 'Alienware', prompt: 'Do it.', folder: '/f' });
  assert.equal(sent.state, 'refused');
  assert.match(sent.summary, /could not be cloned/);
  assert.deepEqual(x.opened, []);
  assert.equal(x.jobs()[0].state, 'failed');
});

test('a link handed over with its first message already read loses nothing: the request is taken from that message on', async () => {
  const net = network();
  const mac = computer('Mac', net);
  const x = computer('Alienware', net);
  net.pair(mac, x);
  // What a registry of apps does: it reads the first message to see whose link it is, then hands over the link and that message.
  mac.work.devices.connect = async (key, first) => {
    const [mine, theirs] = linkPair(mac.me, x.me, net.said);
    theirs.once('message', (read) => x.work.onLink(theirs, read));
    mine.send(first);
    return mine;
  };
  const sent = await mac.work.send({ to: 'Alienware', prompt: 'Do it.', folder: '/f' });
  assert.equal(sent.state, 'working');
  assert.equal(x.opened.length, 1);
  // A link whose proven key is not known gets nothing done, whatever its first message says.
  const [, nameless] = linkPair(mac.me, { key: '', label: 'who' }, []);
  nameless.peer = { label: 'who' };
  x.work.onLink(nameless, { app: 'work', t: 'offer', id: 'other', kind: 'new', prompt: 'x', repo: {} });
  nameless.emit('message', { app: 'work', t: 'commit', id: 'other' });
  await settle();
  assert.equal(x.opened.length, 1);
});
