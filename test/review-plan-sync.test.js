'use strict';

/**
 * The plan kept on the company's server: one machine runs it, any of the
 * person's machines can take it, and it means the same thing on each.
 *
 * The two ways this goes wrong are the two things tested hardest. Two machines
 * advancing the same pull requests — so a machine that does not hold the plan
 * must not move it, send it, or change it, however it came to think it could.
 * And a plan that loses work on the way — so a machine that knows fewer
 * repositories must send back what it could not read exactly as it came.
 */

const test = require('node:test');
const assert = require('node:assert');

const { PlanSync, toPortable, fromPortable, repoRef } = require('../electron/review-plan-sync');

const API = { id: 'r-api', provider: 'GITHUB', owner: 'Acme', slug: 'API', movedTo: null };
const WEB = { id: 'r-web', provider: 'GITHUB', owner: 'acme', slug: 'web', movedTo: null };
const GIT = { id: 'r-git', provider: 'FORGEJO', owner: 'kubrik', slug: 'pos', baseUrl: 'https://git.example.com/', movedTo: null };

const item = (repoId, prId, extra = {}) => ({ key: `${repoId}#${prId}`, repoId, repoName: 'a repository', prId, title: `PR ${prId}`, state: 'queued', step: 'review', reviews: 0, addedAt: '2026-12-01T00:00:00Z', log: [], directives: [], ...extra });
const plan = (items, extra = {}) => ({ status: 'running', createdAt: '2026-12-01T00:00:00Z', settings: { concurrency: 2, repoReviews: {}, repoParallel: {} }, scope: { all: false, repos: [] }, removed: [], items, holds: {}, holdInfo: {}, announcedDone: false, ...extra });

/** The server's part, as smart-terminal-team does it: a holder, a revision, and writes that land only from both. */
function server() {
  const s = { plan: null, runs: new Map(), devices: new Map(), calls: [] };
  s.api = (device) => async (method, route, body) => {
    s.calls.push(`${device} ${method} ${route}`);
    const view = (withState) => (s.plan ? { revision: s.plan.revision, updatedAt: 1, holder: s.plan.holder ? { label: s.plan.holder, at: 5, mine: s.plan.holder === device } : null, ...(withState ? { state: s.plan.state } : {}) } : null);
    const refuse = () => { const error = new Error('Another machine has the plan.'); error.status = 409; throw error; };
    const tell = () => { for (const [name, sync] of s.devices) if (name !== device) queueMicrotask(() => sync.onPush({ t: 'plan' })); };
    if (route === '/api/app/plan' && method === 'GET') return { ok: true, plan: view(true) };
    if (route === '/api/app/plan' && method === 'PUT') {
      if (!s.plan) s.plan = { revision: 1, holder: device, state: structuredClone(body.state) };
      else if (s.plan.holder !== device || s.plan.revision !== body.revision) refuse();
      else Object.assign(s.plan, { revision: s.plan.revision + 1, state: structuredClone(body.state) });
      return { ok: true, revision: s.plan.revision };
    }
    if (route === '/api/app/plan/take') {
      s.plan = s.plan ? { ...s.plan, holder: device, revision: s.plan.revision + 1 } : { revision: 0, holder: device, state: {} };
      tell();
      return { ok: true, plan: view(true) };
    }
    if (route === '/api/app/plan/runs' && method === 'PUT') {
      if (s.plan?.holder !== device) refuse();
      s.runs.set(body.pr, structuredClone(body.runs));
      return { ok: true };
    }
    if (route.startsWith('/api/app/plan/runs?pr=')) return { ok: true, runs: s.runs.get(decodeURIComponent(route.split('=')[1])) ?? [] };
    throw new Error(`unexpected ${method} ${route}`);
  };
  return s;
}

/** A computer: its repositories, its preferences, a plan that records what is done to it, and a clock that is run by hand. */
function computer(name, srv, repos, { reviewed = [], signedIn = true } = {}) {
  const prefs = new Map();
  const timers = [];
  const store = {
    pref: (key, fallback = null) => (prefs.has(key) ? prefs.get(key) : fallback),
    setPref: (key, value) => { if (value === null || value === undefined) prefs.delete(key); else prefs.set(key, String(value)); },
    repos: () => repos,
    latestDone: (repoId, prId) => (reviewed.includes(`${repoId}#${prId}`) ? { id: 'rv' } : null),
  };
  const fake = {
    plan: plan([]),
    running: new Set(),
    woken: 0,
    consoles: new Map(),
    spend: new Map(),
    item: (key) => fake.plan.items.find((one) => one.key === key) ?? null,
    runsOf: (key) => fake.consoles.get(key) ?? [],
    spentHere: (one) => fake.spend.get(`${one.repoId}#${one.prId}`) ?? 0,
    spentOn: (one) => fake.spentHere(one) + (Number(one.carriedUsd) || 0),
    summary: () => ({ status: fake.plan.status, items: fake.plan.items }),
    log: (one, text) => { one.log = [...(one.log ?? []), { text }]; },
    wake: () => { fake.woken += 1; },
    replace: (next) => { fake.plan = next; },
    /** What the engine does on every change. */
    save: () => sync.touch(),
  };
  const sync = new PlanSync({
    plan: fake,
    store,
    org: { signedIn: () => signedIn, name: () => 'team.example.com', api: srv.api(name) },
    setTimer: (fn) => { const timer = { fn }; timers.push(timer); return timer; },
    clearTimer: (timer) => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); },
    now: () => 1_000_000,
  });
  srv.devices.set(name, sync);
  /** Every pending upload, done: what the debounce would do in a few seconds. */
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      for (const timer of timers.splice(0)) await timer.fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { name, sync, plan: fake, store, prefs, settle, timers };
}

test('a repository is named the way any machine would name it, a self-hosted forge included', () => {
  assert.equal(repoRef(API), 'GITHUB:acme/api', 'owner and name in one case: forges do not tell them apart');
  assert.equal(repoRef(GIT), 'FORGEJO:kubrik/pos@git.example.com');
});

test('a plan leaves with repositories by name and nothing of this machine, and arrives with the ids it has there', () => {
  const here = plan([
    item('r-api', 7, { state: 'working', step: 'fix', reviews: 1, resolver: { dir: '/Users/ana/fixes/api-pr7', sessionId: 's1', claimed: true }, orderTried: ['f1'], pushAgain: { remote: 'origin', output: 'To github.com…' }, companions: [{ repoId: 'r-web', prId: 3 }] }),
    item('r-web', 3),
  ], { removed: ['r-api#9'], holds: { 'r-api': 'The target is red.' }, holdInfo: { 'r-api': { prId: 7 } }, scope: { all: false, repos: ['r-web'] }, settings: { concurrency: 3, repoReviews: { 'r-api': 4 }, repoParallel: { 'r-web': 1 } } });
  const out = toPortable(here, [API, WEB], { spent: (one) => (one.prId === 7 ? 1.25 : 0) });
  const text = JSON.stringify(out);
  for (const local of ['r-api', 'r-web', '/Users/ana', 'sessionId', 'orderTried', 'pushAgain']) assert.equal(text.includes(local), false, local);
  assert.deepEqual(out.items.map((one) => [one.key, one.repo, one.spentUsd, one.wasResolving ?? false]), [['GITHUB:acme/api#7', 'GITHUB:acme/api', 1.25, true], ['GITHUB:acme/web#3', 'GITHUB:acme/web', 0, false]]);
  assert.deepEqual(out.items[0].companions, [{ repo: 'GITHUB:acme/web', prId: 3 }]);
  assert.deepEqual([out.removed, out.holds, out.scope.repos, out.settings.repoReviews, out.settings.concurrency], [['GITHUB:acme/api#9'], { 'GITHUB:acme/api': 'The target is red.' }, ['GITHUB:acme/web'], { 'GITHUB:acme/api': 4 }, 3]);

  // Another machine, where the same repositories have other ids.
  const there = [{ ...API, id: 'x1' }, { ...WEB, id: 'x2' }];
  const { plan: arrived, aside } = fromPortable(out, there, { now: 500, spentHere: () => 0.25 });
  assert.deepEqual(arrived.items.map((one) => [one.key, one.repoId, one.state, one.step]), [['x1#7', 'x1', 'queued', 'fix'], ['x2#3', 'x2', 'queued', 'review']], 'a step cut short is taken up again');
  assert.equal(arrived.items[0].resolver, undefined, 'the session that was resolving it stayed on the other machine');
  assert.equal(arrived.items[0].nextAt, 500, 'so it is looked at again now, not in a year');
  assert.equal(arrived.items[0].carriedUsd, 1, 'what it cost before, less what this machine already counts in its own rows');
  assert.deepEqual([arrived.removed, arrived.holds, arrived.scope.repos, arrived.settings.repoParallel], [['x1#9'], { x1: 'The target is red.' }, ['x2'], { x2: 1 }]);
  assert.deepEqual(aside.items, []);
});

test('what a machine cannot read it sends back as it came', () => {
  const full = toPortable(plan([item('r-api', 7), item('r-git', 12, { step: 'gate' })], { removed: ['r-git#4'], holds: { 'r-git': 'Red.' }, scope: { all: false, repos: ['r-git'] } }), [API, GIT]);
  // A machine with only one of the two repositories set up.
  const { plan: arrived, aside } = fromPortable(full, [{ ...API, id: 'x1' }]);
  assert.deepEqual(arrived.items.map((one) => one.key), ['x1#7']);
  assert.equal(aside.items.length, 1);
  arrived.items[0].step = 'publish';
  const back = toPortable(arrived, [{ ...API, id: 'x1' }], { aside });
  const kept = back.items.find((one) => one.repo === 'FORGEJO:kubrik/pos@git.example.com');
  assert.deepEqual(kept, full.items[1], 'untouched');
  assert.equal(back.items.find((one) => one.repo === 'GITHUB:acme/api').step, 'publish');
  assert.deepEqual([back.removed, back.holds, back.scope.repos], [['FORGEJO:kubrik/pos@git.example.com#4'], { 'FORGEJO:kubrik/pos@git.example.com': 'Red.' }, ['FORGEJO:kubrik/pos@git.example.com']]);
});

test('off, or with no server, the plan is this machine\'s own: nothing is asked, sent or held back', async () => {
  const srv = server();
  const mac = computer('Mac', srv, [API]);
  mac.plan.plan = plan([item('r-api', 7)]);
  mac.plan.save();
  await mac.settle();
  assert.equal(mac.sync.frozen(), false);
  assert.deepEqual(srv.calls, []);
  const offline = computer('Solo', srv, [API], { signedIn: false });
  await assert.rejects(offline.sync.setOn(true), /Sign in/);
  assert.equal(offline.sync.status().available, false);
});

test('turned on, the machine that has the plan keeps it on the server as it changes: a burst as one upload', async () => {
  const srv = server();
  const mac = computer('Mac', srv, [API, WEB]);
  mac.plan.plan = plan([item('r-api', 7)]);
  assert.equal((await mac.sync.setOn(true)).ok, true);
  assert.deepEqual([mac.sync.mine, mac.sync.frozen()], [true, false]);
  assert.equal(srv.plan.holder, 'Mac');
  assert.equal(srv.plan.state.items[0].key, 'GITHUB:acme/api#7');

  const before = srv.calls.length;
  for (const step of ['publish', 'fix', 'push']) { mac.plan.plan.items[0].step = step; mac.plan.save(); }
  await mac.settle();
  assert.deepEqual(srv.calls.slice(before), ['Mac PUT /api/app/plan'], 'three saves, one upload');
  assert.equal(srv.plan.state.items[0].step, 'push');

  // The console of a run goes too, that pull request's alone.
  mac.plan.consoles.set('r-api#7', [{ kind: 'review', lines: ['read the diff'] }]);
  mac.sync.touchRuns('r-api#7');
  await mac.settle();
  assert.deepEqual(srv.runs.get('GITHUB:acme/api#7'), [{ kind: 'review', lines: ['read the diff'] }]);
});

test('another machine sees the plan and cannot move it; taking it stops the first, and what was reviewed elsewhere does not go on blind', async () => {
  const srv = server();
  const mac = computer('Mac', srv, [API, WEB], { reviewed: ['r-api#7'] });
  mac.plan.plan = plan([item('r-api', 7, { step: 'fix', reviews: 1 }), item('r-web', 3)]);
  mac.plan.spend.set('r-api#7', 2);
  await mac.sync.setOn(true);
  mac.plan.consoles.set('r-api#7', [{ kind: 'review', lines: ['on the Mac'] }]);
  mac.sync.touchRuns('r-api#7');
  await mac.settle();

  // The second machine: the same repositories under other ids, none of the reviews.
  const linux = computer('Alienware', srv, [{ ...API, id: 'x1' }, { ...WEB, id: 'x2' }]);
  await linux.sync.setOn(true);
  assert.deepEqual([linux.sync.mine, linux.sync.frozen(), linux.sync.held.label], [false, true, 'Mac']);
  assert.deepEqual(linux.plan.plan.items.map((one) => [one.key, one.step]), [['x1#7', 'fix'], ['x2#3', 'review']], 'shown as the Mac left it');
  // It does not send what it shows, however the engine saves it.
  const before = srv.calls.length;
  linux.plan.plan.items[0].step = 'merge';
  linux.plan.save();
  await linux.settle();
  assert.deepEqual(srv.calls.slice(before), []);
  assert.equal(srv.plan.state.items[0].step, 'fix');
  // The console it shows is the one the Mac kept there.
  assert.deepEqual(await linux.sync.runsFor('x1#7'), [{ kind: 'review', lines: ['on the Mac'] }]);

  // Take it here.
  await linux.sync.take();
  await linux.settle();
  await mac.settle();
  assert.deepEqual([linux.sync.mine, linux.sync.frozen()], [true, false]);
  assert.equal(srv.plan.holder, 'Alienware');
  const [seven, three] = linux.plan.plan.items;
  assert.equal(seven.state, 'needs-you', 'reviewed on the Mac, whose findings are not here');
  assert.match(seven.why, /Mac/);
  assert.equal(seven.step, 'review');
  assert.equal(seven.carriedUsd, 2, 'what it cost on the Mac still counts against the budget');
  assert.equal(three.state, 'queued', 'one nobody had touched goes on as it is');
  // The Mac was told, and stopped: it shows the plan, and its saves go nowhere.
  assert.deepEqual([mac.sync.mine, mac.sync.frozen(), mac.sync.held.label], [false, true, 'Alienware']);
  // What the Alienware did after taking it reaches the Mac when someone looks at the plan there — and not twice in a row.
  assert.equal(mac.plan.plan.items[0].state, 'queued');
  let at = 2_000_000;
  mac.sync.now = () => at;
  mac.sync.looked();
  await mac.settle();
  assert.equal(mac.plan.plan.items[0].state, 'needs-you', 'as the Alienware now has it');
  const asked = srv.calls.length;
  mac.sync.looked();
  await mac.settle();
  assert.equal(srv.calls.length, asked, 'looking again a moment later asks nothing');
  at += 20_000;
  mac.sync.looked();
  await mac.settle();
  assert.equal(srv.calls.length, asked + 1);
  const calls = srv.calls.length;
  mac.plan.save();
  await mac.settle();
  assert.equal(srv.calls.length, calls);
  // What the Mac had before the server's replaced it is not thrown away.
  assert.match(mac.prefs.get('plan.sync.backup'), /r-api#7/);
});

test('a machine that was away while another took the plan cannot put the old one back', async () => {
  const srv = server();
  const mac = computer('Mac', srv, [API]);
  mac.plan.plan = plan([item('r-api', 7)]);
  await mac.sync.setOn(true);
  // Taken elsewhere while the Mac heard nothing of it.
  srv.devices.delete('Mac');
  const linux = computer('Alienware', srv, [{ ...API, id: 'x1' }]);
  await linux.sync.setOn(true);
  await linux.sync.take();
  linux.plan.plan.items[0].step = 'gate';
  linux.plan.save();
  await linux.settle();
  // The Mac still thinks it holds it, and goes on.
  assert.equal(mac.sync.mine, true);
  mac.plan.plan.items[0].step = 'publish';
  mac.plan.save();
  await mac.settle();
  assert.equal(srv.plan.state.items[0].step, 'gate', 'its write did not land');
  assert.deepEqual([mac.sync.mine, mac.sync.frozen(), mac.sync.held.label], [false, true, 'Alienware'], 'and being refused is how it learned');
  assert.equal(mac.plan.plan.items[0].step, 'gate');
});

test('a plan here and another on the server is a choice the person makes, not one made for them', async () => {
  const srv = server();
  const mac = computer('Mac', srv, [API]);
  mac.plan.plan = plan([item('r-api', 7)]);
  await mac.sync.setOn(true);
  const linux = computer('Alienware', srv, [{ ...API, id: 'x1' }, { ...WEB, id: 'x2' }]);
  linux.plan.plan = plan([item('x2', 3)]);
  const asked = await linux.sync.setOn(true);
  assert.deepEqual([asked.choose, asked.holder, linux.sync.on()], [true, 'Mac', false], 'nothing is turned on, nothing replaced');
  assert.equal(linux.plan.plan.items[0].key, 'x2#3');

  await linux.sync.setOn(true, { keep: 'here' });
  await linux.settle();
  await mac.settle();
  assert.equal(srv.plan.holder, 'Alienware');
  assert.deepEqual(srv.plan.state.items.map((one) => one.key), ['GITHUB:acme/web#3'], 'this one is the plan now');
  assert.equal(mac.sync.frozen(), true);
});

test('holding the plan survives a restart with no network, and a machine that did not hold it stays still', async () => {
  const srv = server();
  const mac = computer('Mac', srv, [API]);
  mac.plan.plan = plan([item('r-api', 7)]);
  await mac.sync.setOn(true);
  // The app starts again, and the server cannot be reached.
  const down = { ...srv, api: () => async () => { throw new Error('fetch failed'); }, devices: new Map() };
  const again = new PlanSync({ plan: mac.plan, store: mac.store, org: { signedIn: () => true, name: () => 'team.example.com', api: down.api('Mac') }, setTimer: () => ({}), clearTimer: () => {} });
  assert.equal(again.frozen(), false, 'it held the plan when it closed');
  await again.pull();
  assert.equal(again.frozen(), false);
  assert.match(again.status().error, /fetch failed/);

  const linux = computer('Alienware', srv, [{ ...API, id: 'x1' }]);
  await linux.sync.setOn(true);
  const idle = new PlanSync({ plan: linux.plan, store: linux.store, org: { signedIn: () => true, name: () => 'team.example.com', api: down.api('Alienware') }, setTimer: () => ({}), clearTimer: () => {} });
  await idle.pull();
  assert.equal(idle.frozen(), true);
});

test('turning it off gives the plan back to this machine as it stands, and leaves the server\'s alone', async () => {
  const srv = server();
  const mac = computer('Mac', srv, [API]);
  mac.plan.plan = plan([item('r-api', 7)]);
  await mac.sync.setOn(true);
  const linux = computer('Alienware', srv, [{ ...API, id: 'x1' }]);
  await linux.sync.setOn(true);
  assert.equal(linux.sync.frozen(), true);
  const revision = srv.plan.revision;
  await linux.sync.setOn(false);
  assert.deepEqual([linux.sync.on(), linux.sync.frozen()], [false, false]);
  assert.deepEqual([srv.plan.holder, srv.plan.revision], ['Mac', revision]);
});
