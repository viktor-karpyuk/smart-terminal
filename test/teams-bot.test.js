'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const brain = require('../electron/teams-bot-brain');
const { TeamsBot, NoRoute, parseQueue } = require('../electron/teams-bot');

const NOW = Date.parse('2026-09-25T15:00:00Z');
const SERVICE = 'https://smba.trafficmanager.net/amer/';
const MATEO = { aad: 'aad-mateo', id: '29:mateo', email: 'mateo@kubrik.com', name: 'Mateo' };
const SANTI = { aad: 'aad-santi', id: '29:santi', email: 'santi@kubrik.com', name: 'Santiago' };

// ── the brain ───────────────────────────────────────────────────────────────
test('buttons are read exactly; words only when they are one of the few it knows', () => {
  const about = { repoId: 'r1', prId: 43 };
  assert.deepEqual(
    brain.readCommand({ value: { action: 'fix', repoId: 'r1', prId: '43', findingId: 'f1' } }),
    { action: 'fix', repoId: 'r1', prId: 43, findingId: 'f1', days: 1, issuedAt: null, from: 'button' },
  );
  assert.equal(brain.readCommand({ text: '<at>Code Reviewer</at> volvé a revisar' }, about).action, 'rereview');
  assert.equal(brain.readCommand({ text: 'posponelo 30 dias' }, about).days, 7, 'at most a week');
  assert.equal(brain.readCommand({ text: 'arreglalo' }, about).action, 'findings', 'words never pick a finding to fix');
  assert.equal(brain.readCommand({ text: 'borrá la rama' }, about).action, 'unknown');
  assert.equal(brain.readCommand({ value: { action: 'merge' }, text: '' }), null, 'a button for something not allowed is nothing');
});

test('only the author, joined through the Teams people list, counts as the author', () => {
  const people = [{ handle: 'bitbucket:Mateo Perano', address: 'mateo@kubrik.com' }];
  assert.equal(brain.isAuthor({ senderAddress: 'MATEO@kubrik.com', people, provider: 'Bitbucket', author: 'Mateo Perano' }), true);
  assert.equal(brain.isAuthor({ senderAddress: 'santi@kubrik.com', people, provider: 'bitbucket', author: 'Mateo Perano' }), false);
  assert.equal(brain.isAuthor({ senderAddress: 'mateo@kubrik.com', people, provider: 'github', author: 'Mateo Perano' }), false);
  assert.equal(brain.isAuthor({ senderAddress: null, people, provider: 'bitbucket', author: 'Mateo Perano' }), false);
});

test('there is a ceiling on fixes and reviews per pull request per day', () => {
  const counts = {};
  const key = { conversation: 'c', pr: 'r1#43', action: 'fix' };
  for (let i = 0; i < brain.CAPS.fixesPerPr; i += 1) {
    assert.equal(brain.withinCaps(counts, key, NOW), null);
    brain.countIn(counts, key, NOW);
  }
  assert.match(brain.withinCaps(counts, key, NOW), /arreglos/);
  assert.equal(brain.withinCaps(counts, key, NOW + 24 * 3600 * 1000), null, 'a new day starts over');
});

// ── the bot, against fakes that say no when the real thing would ────────────
function world({ pr = { id: 43, title: 'Add totals', author: 'Mateo Perano', sourceBranch: 'feature/totals', targetBranch: 'main' } } = {}) {
  const settings = new Map();
  const secrets = new Map();
  const store = {
    setting: (k, d) => (settings.has(k) ? settings.get(k) : d),
    setSetting: (k, v) => settings.set(k, v),
    secret: (k) => secrets.get(k) ?? null,
    setSecret: (k, v) => secrets.set(k, v),
    people: () => [{ handle: 'bitbucket:Mateo Perano', address: MATEO.email }, { handle: 'bitbucket:Santiago', address: SANTI.email }],
  };
  const queue = [];
  const sent = [];
  const deleted = [];
  const verbs = [];
  const findings = [
    { id: 'f1', title: 'Null check missing', path: 'a.js', line: 3 },
    { id: 'f2', title: 'Already closed', closedAt: '2026-09-20' },
  ];
  const review = {
    async call(name, args) {
      verbs.push([name, args]);
      if (name === 'pr') return args.repoId === 'r1' && args.prId === 43 ? { ok: true, repo: { id: 'r1', provider: 'bitbucket' }, pr, findings } : { ok: false, error: 'gone' };
      if (name === 'fix') return { ok: true, fix: { id: 'x1', state: 'COMMITTED', sha: 'abcdef1234567' } };
      if (name === 'giveBack' || name === 'push' || name === 'closeFinding' || name === 'review') return { ok: true };
      return { ok: false, error: `unexpected ${name}` };
    },
  };
  const fetch = async (url, init = {}) => {
    const reply = (status, body) => ({ ok: status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body });
    if (url.includes('/oauth2/v2.0/token')) {
      assert.match(String(init.body), /scope=https%3A%2F%2Fapi.botframework.com%2F.default/);
      return reply(200, { access_token: 'tok', expires_in: 3600 });
    }
    if (url.startsWith('https://acct.queue.core.windows.net/teams-inbound/messages')) {
      assert.match(url, /sv=2021/, 'every queue call carries its key');
      if (init.method === 'DELETE') { deleted.push(url); return reply(204, ''); }
      const xml = queue.splice(0).map((m, i) => `<QueueMessage><MessageId>m${i}</MessageId><PopReceipt>p${i}</PopReceipt><DequeueCount>1</DequeueCount><MessageText>${Buffer.from(JSON.stringify({ activity: m })).toString('base64')}</MessageText></QueueMessage>`).join('');
      return reply(200, `<QueueMessagesList>${xml}</QueueMessagesList>`);
    }
    if (url.startsWith(SERVICE.replace(/\/$/, ''))) {
      assert.equal(init.headers?.authorization, 'Bearer tok');
      const member = /\/members\/([^/]+)$/.exec(url);
      if (member) {
        const who = [MATEO, SANTI].find((p) => p.id === decodeURIComponent(member[1]));
        return who ? reply(200, { id: who.id, email: who.email, name: who.name }) : reply(404, {});
      }
      if (init.method === 'POST') { sent.push({ url, body: JSON.parse(init.body) }); return reply(201, { id: 'a1' }); }
    }
    return reply(404, {});
  };
  const bot = new TeamsBot({ store, review, fetch, now: () => NOW });
  bot.save({ tenantId: 't1', appId: 'app1', secret: 's3cret', queueUrl: 'https://acct.queue.core.windows.net/teams-inbound', queueSas: '?sv=2021-12-02&sig=x' });
  bot.stop();
  const from = (who, over = {}) => ({
    type: 'message', id: `act-${Math.random()}`, serviceUrl: SERVICE, channelId: 'msteams',
    from: { id: who.id, aadObjectId: who.aad, name: who.name },
    conversation: { id: `a:${who.aad}`, conversationType: 'personal', tenantId: 't1' }, ...over,
  });
  const texts = () => sent.map((s) => s.body.text ?? '[card]');
  return { bot, queue, sent, deleted, verbs, from, texts, settle: () => new Promise((r) => setTimeout(r, 20)) };
}

test('installing the bot is when it learns how to write to somebody first', async () => {
  const w = world();
  assert.equal(w.bot.canReach(MATEO.email), false);
  w.queue.push(w.from(MATEO, { type: 'conversationUpdate', membersAdded: [{ id: MATEO.id }] }));
  assert.equal(await w.bot.tick(), 1);
  assert.equal(w.deleted.length, 1, 'handled messages leave the queue');
  assert.equal(w.bot.canReach(MATEO.email), true);
  await assert.rejects(w.bot.sendTo(SANTI.email, { title: 'x', facts: [], links: [] }), NoRoute);
});

test('a reminder from the bot carries buttons about its pull request, and words then mean that one', async () => {
  const w = world();
  w.queue.push(w.from(MATEO, { type: 'conversationUpdate' }));
  await w.bot.tick();
  await w.bot.sendTo(MATEO.email, { title: 'Waiting on you', body: '', facts: [], links: [], about: { repoId: 'r1', prId: 43 } });
  const card = w.sent.at(-1).body.attachments[0].content;
  assert.deepEqual(card.actions.filter((a) => a.type === 'Action.Submit').map((a) => a.data.action), ['findings', 'mergestatus', 'rereview', 'snooze']);
  assert.ok(card.actions.every((a) => a.type !== 'Action.Submit' || (a.data.repoId === 'r1' && a.data.prId === 43)));

  w.queue.push(w.from(MATEO, { text: 'posponer 2' }));
  await w.bot.tick();
  assert.equal(w.bot.snoozed('r1', 43), true);
  assert.match(w.texts().at(-1), /no te recuerdo nada de #43/);
});

/*
 * "Why does it not merge?" is answered with the Code Reviewer's own judgement
 * (service.mergeStatus — the board's "Can't merge" reason), not a reason of
 * the bot's own; the steps it offers are the ones the reviewer offers, and
 * each is checked again when pressed.
 */
test('asked why it does not merge, the bot says the reviewer\'s reason, and updates the branch or re-runs the build only when offered', async () => {
  const w = world();
  let status = { open: true, headSha: 'h1', blocked: { reason: 'behind', title: 'Behind main', message: 'The branch is behind main, and main requires it to be up to date.', step: 'update-branch', order: 0 }, update: { behind: true, required: true, how: 'forge' }, rerun: null };
  const asked = [];
  const real = w.bot.review;
  w.bot.review = {
    async call(name, args) {
      if (name === 'mergeStatus') { asked.push(name); return { ok: true, status }; }
      if (name === 'updateBranch') { asked.push([name, args]); return { ok: true, message: 'main was merged into feature/totals.' }; }
      if (name === 'rerunBuild') { asked.push([name, args]); return { ok: true, message: 'Re-running ci/test.' }; }
      return real.call(name, args);
    },
  };
  assert.equal(brain.readCommand({ text: '¿por qué no se mergea?' }, { repoId: 'r1', prId: 43 }).action, 'mergestatus');
  assert.equal(brain.readCommand({ text: 'actualizá la rama' }, { repoId: 'r1', prId: 43 }).action, 'update');
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'mergestatus', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  const card = w.sent.at(-1).body.attachments[0].content;
  const words = JSON.stringify(card.body);
  assert.match(words, /La rama está atrás/);
  assert.match(words, /main requires it to be up to date/, 'the reviewer\'s own sentence');
  assert.deepEqual(card.actions.filter((a) => a.type === 'Action.Submit').map((a) => [a.data.action, a.data.prId]), [['update', 43]]);

  // Pressed: checked again, then done through the reviewer's verb, as a merge (never forced).
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'update', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  await w.settle();
  assert.deepEqual(asked.filter((one) => Array.isArray(one)), [['updateBranch', { repoId: 'r1', prId: 43, style: 'merge' }]]);
  assert.match(w.texts().at(-1), /Listo: main was merged/);

  // Not offered any more (somebody pushed, it is up to date): nothing is done.
  status = { open: true, headSha: 'h2', blocked: null, update: null, rerun: null };
  w.queue.push(w.from(MATEO, { text: 'actualizá la rama' }));
  await w.bot.tick();
  assert.match(w.texts().at(-1), /no hay nada que actualizar/);
  w.queue.push(w.from(MATEO, { text: 'volvé a correr' }));
  await w.bot.tick();
  assert.match(w.texts().at(-1), /No hay un build fallado/);
  assert.equal(asked.filter((one) => Array.isArray(one)).length, 1, 'nothing more asked of the forge');

  // Nothing known holds it: said so, with what the review left open.
  w.queue.push(w.from(MATEO, { text: 'se puede mergear' }));
  await w.bot.tick();
  assert.match(JSON.stringify(w.sent.at(-1).body.attachments[0].content.body), /nada lo frena[\s\S]*Quedan 1 hallazgo abierto/);

  // A red build that can run again: the button, and the failed checks linked.
  status = { open: true, headSha: 'h2', blocked: { reason: 'checks-failed', title: 'Build failed', message: 'The build failed on h2: ci/test.', step: 'rerun-build', order: 1 }, hold: { reason: 'checks-failed', checks: [{ name: 'ci/test', url: 'https://ci/1' }] }, update: null, rerun: { names: ['ci/test'], at: null } };
  w.queue.push(w.from(MATEO, { text: 'estado' }));
  await w.bot.tick();
  const red = w.sent.at(-1).body.attachments[0].content;
  assert.deepEqual(red.actions.map((a) => a.data?.action ?? a.url), ['rerun', 'https://ci/1']);
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'rerun', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  await w.settle();
  assert.match(w.texts().at(-1), /Listo: Re-running ci\/test/);

  // Somebody else asking is refused like every other action.
  w.queue.push(w.from(SANTI, { text: '', value: { action: 'update', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  assert.match(w.texts().at(-1), /sólo el autor/);
});

test('the merge status is read fresh, says what is not the author\'s as such, offers Re-run only for the red build, and a second press is not counted', async () => {
  const w = world();
  const real = w.bot.review;
  const statusArgs = [];
  let status = { open: true, headSha: 'h1', blocked: { reason: 'busy', title: 'Merge refused', message: 'GitHub was busy.', step: 'open', order: 3 }, update: null, rerun: null };
  let release;
  const updating = new Promise((resolve) => { release = resolve; });
  let updates = 0;
  w.bot.review = {
    async call(name, args) {
      if (name === 'mergeStatus') { statusArgs.push(args); return { ok: true, status }; }
      if (name === 'updateBranch') { updates += 1; await updating; return { ok: true, message: 'done' }; }
      return real.call(name, args);
    },
  };
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'mergestatus', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  assert.equal(statusArgs[0].fresh, true, 'the pull request is read again before answering');
  let words = JSON.stringify(w.sent.at(-1).body.attachments[0].content.body);
  assert.match(words, /El servidor estaba ocupado/);
  assert.match(words, /Esto no depende de vos/);
  assert.ok(!/Fijate qué falta/.test(words), 'the author is not sent looking for a busy server');
  // A red build that could run again, but the branch conflicts first: no Re-run button.
  status = { open: true, headSha: 'h1', blocked: { reason: 'conflicts', title: 'Conflicts', message: '2 files.', step: 'resolve', order: 2 }, update: null, rerun: { names: ['ci'], at: null } };
  w.queue.push(w.from(MATEO, { text: 'estado' }));
  await w.bot.tick();
  const card = w.sent.at(-1).body.attachments[0].content;
  assert.ok(!card.actions.some((a) => a.data?.action === 'rerun'));
  words = JSON.stringify(card.body);
  assert.match(words, /resolvé los conflictos/);
  // Update pressed twice while the first runs: one update, one count.
  status = { open: true, headSha: 'h1', blocked: { reason: 'behind', title: 'b', message: 'm', step: 'update-branch', order: 0 }, update: { behind: true, required: true, how: 'forge' }, rerun: null };
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'update', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'update', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  assert.match(w.texts().at(-1), /ya está en marcha/);
  release();
  await w.settle();
  assert.equal(updates, 1);
  const today = Math.floor(NOW / (24 * 3600 * 1000));
  assert.deepEqual(w.bot.counts['branch:r1#43'], { day: today, n: 1 }, 'the refused second press is not counted');
});

test('updating the branch from Teams stops at a conflict and says so, without pushing', async () => {
  const w = world();
  const real = w.bot.review;
  w.bot.review = {
    async call(name, args) {
      if (name === 'mergeStatus') return { ok: true, status: { open: true, blocked: { reason: 'behind', step: 'update-branch', title: 'b', message: 'm' }, update: { behind: true, required: true, how: 'clone' }, rerun: null } };
      if (name === 'updateBranch') return { ok: false, error: '2 files conflict with main.', refusal: { reason: 'conflicts' } };
      return real.call(name, args);
    },
  };
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'update', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  await w.settle();
  assert.match(w.texts().at(-1), /hay conflictos con `main`[\s\S]*resolvé los conflictos[\s\S]*2 files conflict/);
});

test('somebody who is not the author is told so, and nothing happens', async () => {
  const w = world();
  w.queue.push(w.from(SANTI, { text: '', value: { action: 'fix', repoId: 'r1', prId: 43, findingId: 'f1' } }));
  await w.bot.tick();
  assert.match(w.texts().at(-1), /sólo el autor del PR #43/);
  assert.deepEqual(w.verbs.map(([name]) => name), ['pr']);
});

test('fix and push: fixed in the workshop, handed back, pushed, and reported with the commit', async () => {
  const w = world();
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'fix', repoId: 'r1', prId: 43, findingId: 'f1' } }));
  await w.bot.tick();
  await w.settle();
  assert.deepEqual(w.verbs.map(([name]) => name), ['pr', 'fix', 'giveBack', 'push']);
  assert.deepEqual(w.verbs[2][1], { repoId: 'r1', prId: 43, upToFixId: 'x1' }, 'hands back exactly the fix it made');
  assert.match(w.texts()[0], /Arreglo \*\*Null check missing\*\*/);
  assert.match(w.texts().at(-1), /Subí el arreglo.*feature\/totals.*abcdef12/);
});

test('a finding that is not in that pull request is refused, whatever the button says', async () => {
  const w = world();
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'resolve', repoId: 'r1', prId: 43, findingId: 'f-from-another-pr' } }));
  await w.bot.tick();
  assert.match(w.texts().at(-1), /ya no está en este PR/);
  assert.ok(!w.verbs.some(([name]) => name === 'closeFinding'));
});

test('asking for the findings lists only the open ones, each with its two buttons', async () => {
  const w = world();
  w.queue.push(w.from(MATEO, { text: 'hallazgos' }));
  w.queue.push(w.from(MATEO, { text: '', value: { action: 'findings', repoId: 'r1', prId: 43 } }));
  await w.bot.tick();
  assert.match(w.texts()[0], /Sobre qué PR/, 'words with nothing to be about ask which');
  const card = w.sent.at(-1).body.attachments[0].content;
  const containers = card.body.filter((b) => b.type === 'Container');
  assert.equal(containers.length, 1);
  assert.deepEqual(containers[0].items.at(-1).actions.map((a) => a.data.action), ['fix', 'resolve']);
});

test('the queue XML is read as the Queue service writes it', () => {
  const [m] = parseQueue('<QueueMessagesList><QueueMessage><MessageId>a</MessageId><PopReceipt>b&amp;c</PopReceipt><DequeueCount>3</DequeueCount><MessageText>e30=</MessageText></QueueMessage></QueueMessagesList>');
  assert.deepEqual(m, { id: 'a', popReceipt: 'b&c', text: 'e30=', dequeueCount: 3 });
});

// ── the Teams service: who speaks, and who may say what ─────────────────────
let sqlite = null;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }

test('your own words go from your account; the app\'s go as the bot; an extension cannot claim either', { skip: sqlite ? false : 'node:sqlite needs Node 22 or newer' }, async () => {
  const { TeamsService } = require('../electron/teams-service');
  const graph = [];
  const fetch = async (url, init = {}) => {
    graph.push(url);
    const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    if (url.includes('/oauth2/')) return ok({ access_token: 't', expires_in: 3600 });
    if (url.endsWith('/me')) return ok({ id: 'me', userPrincipalName: 'viktor@kubrik.com' });
    if (url.includes('/users/')) return ok({ id: url.split('/users/')[1] });
    if (url.endsWith('/chats')) return ok({ id: 'chat1' });
    return ok({});
  };
  const service = new TeamsService({ db: new sqlite.DatabaseSync(':memory:'), secrets: { encrypt: (t) => t, decrypt: (t) => t }, fetch, now: () => Date.parse('2026-09-23T10:00:00') });
  service.saveConnection({ tenantId: 't', clientId: 'c' });
  service.store.setSecret('graph.refreshToken', 'r');
  service.store.setSetting('graph.me.address', 'viktor@kubrik.com');
  service.store.matchPerson('bitbucket:mateo perano', MATEO.email);
  service.store.matchPerson('bitbucket:santiago', SANTI.email);
  const viaBot = [];
  service.setBot({ ready: () => true, state: () => ({}), canReach: () => true, sendTo: async (address, message) => { viaBot.push(message); return { ok: true, how: 'bot' }; } });
  service.store.setAppStance('code-review', 'ALLOW');
  const to = { handle: 'bitbucket:Mateo Perano', display: 'Mateo' };

  const first = await service.send('code-review', 'Code Reviewer', { to, title: 'Reminder', key: 'k1', level: 'urgent', about: { repoId: 'r1', prId: 43 } });
  assert.equal(viaBot.length, 1, JSON.stringify(first));
  assert.deepEqual(viaBot[0].about, { repoId: 'r1', prId: 43 });

  const graphBefore = graph.length;
  // Somebody else: one message per person per day holds whatever comes second.
  const mine = await service.send('code-review', 'Code Reviewer', { to: { handle: 'bitbucket:Santiago', display: 'Santiago' }, title: 'From me', key: 'k2', level: 'urgent', voice: 'me' });
  assert.equal(viaBot.length, 1, 'you speaking never goes through the bot');
  assert.ok(graph.length > graphBefore, `it went through Graph, from your account: ${JSON.stringify(mine)}`);

  service.store.setAppStance('some-extension', 'ALLOW');
  service.store.matchPerson('bitbucket:tercero', 'tercero@kubrik.com');
  const theirs = await service.send('some-extension', 'Some extension', { to: { handle: 'bitbucket:tercero' }, title: 'Hi', key: 'k3', level: 'urgent', voice: 'me', about: { repoId: 'r1', prId: 43 } });
  assert.equal(theirs.ok, true, JSON.stringify(theirs));
  const last = viaBot.at(-1);
  assert.equal(last.title, 'Hi', 'it went, and through the bot, because it did not get to speak as you');
  assert.equal(last.about, null, 'no buttons that act on a PR from an extension');
  assert.equal(last.voice, null);
});

// ── the chats and channels it is added to ───────────────────────────────────
const chatWith = (w, over = {}) => w.from(MATEO, {
  type: 'conversationUpdate',
  recipient: { id: '28:app1' },
  membersAdded: [{ id: '28:app1' }],
  conversation: { id: '19:abc@thread.v2', conversationType: 'groupChat', name: 'POS devs', tenantId: 't1' },
  ...over,
});

test('being added to a chat is when it learns how to write there first', async () => {
  const w = world();
  w.queue.push(chatWith(w));
  await w.bot.tick();
  assert.deepEqual(w.bot.state().rooms, [{ id: '19:abc@thread.v2', name: 'POS devs', kind: 'chat' }]);
  assert.equal(w.bot.canReach(MATEO.email), false, 'a chat is not a way to reach one person privately');

  const room = w.bot.roomNamed('#pos DEVS');
  assert.ok(room, 'asked for the way a person writes it');
  await w.bot.sendToRoom(room, { title: 'Comments to resolve', facts: [], links: [] }, { address: MATEO.email, name: 'Mateo Perano' });
  assert.match(w.sent[0].url, /19%3Aabc%40thread\.v2\/activities$/);
  const content = w.sent[0].body.attachments[0].content;
  assert.deepEqual(content.msteams.entities, [{ type: 'mention', text: '<at>Mateo Perano</at>', mentioned: { id: MATEO.email, name: 'Mateo Perano' } }]);
  assert.ok(content.body.some((block) => block.text === '<at>Mateo Perano</at>'), 'the name in the card is the one in the entity, or Teams shows no tag');
});

test('a channel is the channel, whichever thread it was spoken in', async () => {
  const w = world();
  const conversation = { id: '19:chan@thread.tacv2;messageid=123', conversationType: 'channel', tenantId: 't1' };
  w.queue.push(chatWith(w, { conversation, channelData: { team: { name: 'Kubrik' }, channel: { name: 'POS' } } }));
  await w.bot.tick();
  assert.deepEqual(w.bot.state().rooms, [{ id: '19:chan@thread.tacv2', name: 'Kubrik / POS', kind: 'channel' }]);
});

test('a chat Teams gave no name can be told apart and renamed, and the name stays', async () => {
  const w = world();
  const conversation = { id: '19:nameless@thread.v2', conversationType: 'groupChat', tenantId: 't1' };
  w.queue.push(chatWith(w, { conversation }));
  w.queue.push(chatWith(w));
  await w.bot.tick();
  assert.equal(w.bot.rooms()[conversation.id].name, 'Group chat ead.v2');

  assert.throws(() => w.bot.renameRoom(conversation.id, 'pos devs'), /already a chat/);
  assert.throws(() => w.bot.renameRoom(conversation.id, '  '), /needs a name/);
  w.bot.renameRoom(conversation.id, '#equipo');
  w.queue.push(chatWith(w, { conversation: { ...conversation, name: 'Whatever Teams says' } }));
  await w.bot.tick();
  assert.equal(w.bot.rooms()[conversation.id].name, 'equipo');
});

test('removed from a chat, it stops offering it', async () => {
  const w = world();
  w.queue.push(chatWith(w));
  await w.bot.tick();
  w.queue.push(chatWith(w, { membersAdded: undefined, membersRemoved: [{ id: '29:somebody' }] }));
  await w.bot.tick();
  assert.equal(w.bot.state().rooms.length, 1, 'somebody else leaving changes nothing');
  w.queue.push(chatWith(w, { membersAdded: undefined, membersRemoved: [{ id: '28:app1' }] }));
  await w.bot.tick();
  assert.deepEqual(w.bot.state().rooms, []);
  assert.equal(w.bot.roomNamed('POS devs'), null);
});

test('in a chat, words mean the pull request it last posted about, and only its author may act', async () => {
  const w = world();
  w.queue.push(chatWith(w));
  await w.bot.tick();
  await w.bot.sendToRoom(w.bot.roomNamed('POS devs'), { title: 'x', facts: [], links: [], about: { repoId: 'r1', prId: 43 } });
  assert.ok(w.sent[0].body.attachments[0].content.actions.some((one) => one.data?.action === 'rereview'), 'its buttons come with it');

  const conversation = { id: '19:abc@thread.v2', conversationType: 'groupChat', tenantId: 't1' };
  w.queue.push(w.from(SANTI, { text: '<at>Code Reviewer</at> volvé a revisar', conversation }));
  await w.bot.tick();
  assert.match(w.texts().at(-1), /sólo el autor/);
  assert.ok(!w.verbs.some(([name]) => name === 'review'), 'and nothing happened');

  w.queue.push(w.from(MATEO, { text: '<at>Code Reviewer</at> volvé a revisar', conversation }));
  await w.bot.tick();
  await w.settle();
  assert.ok(w.verbs.some(([name, args]) => name === 'review' && args.prId === 43), 'the author is obeyed');
});

test('a button on a card from before its repository moved forge names another pull request, and is refused', () => {
  const at = brain.readCommand({ value: { action: 'rereview', repoId: 'r1', prId: '12', issuedAt: 1000 } });
  assert.equal(at.issuedAt, 1000);
  assert.equal(brain.readCommand({ value: { action: 'rereview', repoId: 'r1', prId: '12' } }).issuedAt, null, 'an old card says no time');
});

test('the "can it merge" card gives the reason in Spanish, and an open review request is not "faltan aprobaciones"', () => {
  const { mergeStatusCard: card } = require('../electron/teams-bot');
  const view = { repo: { id: 'r' }, pr: { id: 7, title: 'Totals', url: 'https://x/7', targetBranch: 'main' } };
  const texts = (status) => card(view, status).body.map((one) => one.text);
  const es = texts({ open: true, blocked: { reason: 'approvals', title: 'Approvals missing', message: 'main requires 2 approvals; it has 1.', es: '`main` pide 2 aprobaciones; tiene 1.', step: 'open', order: 4 } });
  assert.ok(es.includes('`main` pide 2 aprobaciones; tiene 1.'));
  assert.ok(!es.some((one) => /requires/.test(one)), 'not the panel\'s English');
  assert.ok(texts({ open: true, blocked: { reason: 'approvals', title: 'Review requested', message: 'm', es: 'x', step: 'open', order: 4 } }).includes('Hay una revisión pedida sin responder'));
  assert.ok(texts({ open: true, blocked: { reason: 'unknown', title: 'Merge refused', message: 'GitHub refused the merge.', step: 'open', order: 3 } }).includes('GitHub refused the merge.'), 'no Spanish sentence: the English one rather than nothing');
});

test('the "can it merge" card of a merged PR says when its target went red after it, with the build links', () => {
  const { mergeStatusCard: card } = require('../electron/teams-bot');
  const view = { repo: { id: 'r' }, pr: { id: 7, title: 'Totals', url: 'https://x/7', targetBranch: 'main' } };
  const red = card(view, { open: false, state: 'MERGED', afterMerge: { state: 'RED', targetBranch: 'main', mergeCommit: 'abc1234ff', failed: [{ name: 'ci', url: 'https://ci/1' }] } });
  const texts = red.body.map((one) => one.text);
  assert.ok(texts.includes('Ya está mergeado.'));
  assert.ok(texts.includes('Pero el build de `main` quedó en rojo después del merge (abc1234): ci.'));
  assert.ok(texts.some((one) => /arreglar en una rama nueva o revertir el merge/.test(one)));
  assert.deepEqual(red.actions.map((one) => one.title), ['Build: ci', 'Abrir el PR']);
  const was = card(view, { open: false, state: 'MERGED', afterMerge: { state: 'RED', alreadyRed: { sha: 'b' }, failed: [] } }).body.map((one) => one.text);
  assert.ok(was.some((one) => /ya lo estaba antes de este merge/.test(one)));
  assert.equal(card(view, { open: false, state: 'MERGED', afterMerge: null }).body.length, 2);
  // A revert already opened for it: said, linked, and no second one suggested.
  const opened = card(view, { open: false, state: 'MERGED', afterMerge: { state: 'RED', targetBranch: 'main', failed: [{ name: 'ci', url: 'https://ci/1' }], opened: { kind: 'revert', prId: 900, url: 'https://x/900', branch: 'revert-pr-7' } } });
  assert.ok(opened.body.some((one) => one.text === 'Ya hay un PR abierto para revertirlo: #900 (rama `revert-pr-7`).'));
  assert.ok(!opened.body.some((one) => /se puede arreglar/.test(one.text)));
  assert.ok(opened.actions.some((one) => one.title === 'Ver #900' && one.url === 'https://x/900'));
  assert.ok(card(view, { open: false, state: 'MERGED', afterMerge: { state: 'UNKNOWN', targetBranch: 'main' } }).body.some((one) => /No sé cómo quedó el build de `main`/.test(one.text)));
});
