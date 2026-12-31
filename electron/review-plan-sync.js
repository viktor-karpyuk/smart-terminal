'use strict';

/**
 * The plan, kept on the company's server so another of the person's machines
 * can take it up.
 *
 * **One machine runs it.** The server names a holder, and only the holder's
 * changes land there. Here that means: holding it, every change is sent (a few
 * seconds after the last, a burst as one); not holding it, the plan is shown as
 * the holder left it and nothing moves — no tick, no step, no button that
 * changes it — until someone presses "Take it here", which stops the machine
 * that had it. Two machines advancing the same pull requests is every review
 * and every comment twice, and that is what this exists to make impossible.
 *
 * **It travels by name, not by id.** A plan here speaks of repositories by this
 * database's ids, which mean nothing anywhere else. On its way out each becomes
 * `PROVIDER:owner/slug`; on its way in each becomes whatever id that repository
 * has here. A pull request of a repository this machine does not have set up is
 * not dropped: it is kept aside and sent back as it came, so a machine that
 * knows fewer repositories never erases the others' work from the server.
 *
 * **What does not travel** is what only this machine has: the reviews, the
 * findings and the fixes not yet pushed live in this database and this disk.
 * So a pull request the plan had already reviewed elsewhere is not carried on
 * blind when it is taken here — it stops and says so, and going on is a
 * person's choice (it will be reviewed again, and may repeat comments).
 *
 * Off unless the person turns it on, where it says what goes: the plan, and
 * the consoles of its runs, which can include code.
 */

const PREF_ON = 'plan.sync';
const PREF_REVISION = 'plan.sync.revision';
const PREF_ASIDE = 'plan.sync.aside';
const PREF_MINE = 'plan.sync.mine';
const PREF_BACKUP = 'plan.sync.backup';
/** A burst of saves is one upload. */
const PUSH_MS = 3000;
const RUNS_MS = 5000;
/** Not reached: tried again this often while there is something to send. */
const RETRY_MS = 60 * 1000;
/** A machine that only shows the plan asks for it again when someone looks, no more often than this. */
const LOOK_MS = 15 * 1000;
/** What only makes sense on the machine that wrote it. */
const LOCAL_ONLY = ['resolver', 'orderTried', 'pushAgain'];
const ACTIVE = new Set(['queued', 'working', 'waiting']);

/** A repository as any machine would name it. A self-hosted forge is part of the name: two servers can both have `acme/api`. */
function repoRef(repo) {
  let host = '';
  if (repo.baseUrl) {
    try {
      host = `@${new URL(repo.baseUrl).host}`;
    } catch {
      host = '';
    }
  }
  return `${repo.provider}:${String(repo.owner).toLowerCase()}/${String(repo.slug).toLowerCase()}${host}`;
}

const prKey = (ref, prId) => `${ref}#${Number(prId)}`;

/** `{ id: value }` under other names; what has no name on the other side is left out. */
function rekey(map, name) {
  const out = {};
  for (const [key, value] of Object.entries(map && typeof map === 'object' ? map : {})) {
    const to = name(key);
    if (to) out[to] = value;
  }
  return out;
}

/**
 * The plan as it leaves: repositories by name, nothing of this machine in it.
 *
 * @param {object} plan the stored plan
 * @param {Array} repos this machine's repositories
 * @param {{ spent?: (item) => number, aside?: object }} extra what each item cost here, and what is kept for repositories unknown here
 */
function toPortable(plan, repos, { spent = () => 0, aside = null } = {}) {
  const refOf = new Map(repos.filter((repo) => !repo.movedTo).map((repo) => [repo.id, repoRef(repo)]));
  const ref = (id) => refOf.get(id) ?? null;
  const keyOut = (key) => {
    const at = String(key).lastIndexOf('#');
    const name = at > 0 ? ref(String(key).slice(0, at)) : null;
    return name ? prKey(name, String(key).slice(at + 1)) : null;
  };
  const items = [];
  for (const item of plan.items ?? []) {
    const name = ref(item.repoId);
    if (!name) continue;
    const { repoId: _repoId, key: _key, carriedUsd: _carried, ...rest } = item;
    for (const field of LOCAL_ONLY) delete rest[field];
    items.push({
      ...rest,
      repo: name,
      key: prKey(name, item.prId),
      // In another machine's hands it is not being resolved by a session on this one.
      ...(item.resolver ? { wasResolving: true } : {}),
      ...(Array.isArray(item.companions) ? { companions: item.companions.map((one) => ({ repo: ref(one.repoId), prId: one.prId })).filter((one) => one.repo) } : {}),
      spentUsd: Math.round((Number(spent(item)) || 0) * 10000) / 10000,
    });
  }
  const kept = aside && typeof aside === 'object' ? aside : {};
  return {
    v: 1,
    status: plan.status,
    createdAt: plan.createdAt ?? null,
    announcedDone: Boolean(plan.announcedDone),
    settings: {
      ...plan.settings,
      repoReviews: { ...(kept.repoReviews ?? {}), ...rekey(plan.settings?.repoReviews, ref) },
      repoParallel: { ...(kept.repoParallel ?? {}), ...rekey(plan.settings?.repoParallel, ref) },
    },
    scope: { all: Boolean(plan.scope?.all), repos: [...new Set([...(kept.scopeRepos ?? []), ...(plan.scope?.repos ?? []).map(ref).filter(Boolean)])] },
    removed: [...new Set([...(kept.removed ?? []), ...(plan.removed ?? []).map(keyOut).filter(Boolean)])],
    holds: { ...(kept.holds ?? {}), ...rekey(plan.holds, ref) },
    holdInfo: { ...(kept.holdInfo ?? {}), ...rekey(plan.holdInfo, ref) },
    items: [...(kept.items ?? []), ...items],
  };
}

/**
 * The plan as it arrives: repositories by the ids they have here.
 *
 * Answers with the plan to run and with `aside`: everything about repositories
 * this machine does not have, as it came, to be sent back untouched.
 *
 * @param {object} state what the server holds
 * @param {Array} repos this machine's repositories
 * @param {{ now?: number, spentHere?: (repoId, prId, addedAt) => number }} extra
 */
function fromPortable(state, repos, { now = Date.now(), spentHere = () => 0 } = {}) {
  const idOf = new Map(repos.filter((repo) => !repo.movedTo).map((repo) => [repoRef(repo), repo.id]));
  const id = (ref) => idOf.get(String(ref)) ?? null;
  const given = state && typeof state === 'object' ? state : {};
  const split = (map) => {
    const here = {};
    const away = {};
    for (const [ref, value] of Object.entries(map && typeof map === 'object' ? map : {})) {
      const to = id(ref);
      if (to) here[to] = value;
      else away[ref] = value;
    }
    return [here, away];
  };
  const keyIn = (key) => {
    const at = String(key).lastIndexOf('#');
    const to = at > 0 ? id(String(key).slice(0, at)) : null;
    return to ? `${to}#${Number(String(key).slice(at + 1))}` : null;
  };
  const aside = { items: [], removed: [], scopeRepos: [] };
  const items = [];
  for (const item of Array.isArray(given.items) ? given.items : []) {
    if (!item || typeof item !== 'object') continue;
    const repoId = id(item.repo);
    if (!repoId) {
      aside.items.push(item);
      continue;
    }
    const { repo: _repo, key: _key, wasResolving, spentUsd, companions, ...rest } = item;
    for (const field of LOCAL_ONLY) delete rest[field];
    const mine = {
      ...rest,
      repoId,
      key: `${repoId}#${Number(item.prId)}`,
      ...(Array.isArray(companions) ? { companions: companions.map((one) => ({ repoId: id(one.repo), prId: one.prId })).filter((one) => one.repoId) } : {}),
      // What it cost on the machines before this one. What this one already has in its own rows is not counted twice.
      carriedUsd: Math.max(0, (Number(spentUsd) || 0) - (Number(spentHere(repoId, item.prId, item.addedAt)) || 0)),
    };
    // A step cut short by changing hands is taken up again, as after a restart; a session that was resolving it stayed behind.
    if (mine.state === 'working') mine.state = 'queued';
    if (wasResolving) mine.nextAt = now;
    items.push(mine);
  }
  for (const key of Array.isArray(given.removed) ? given.removed : []) {
    const to = keyIn(key);
    if (to) (aside.removedHere ??= []).push(to);
    else aside.removed.push(key);
  }
  const removed = aside.removedHere ?? [];
  delete aside.removedHere;
  const scopeRepos = [];
  for (const ref of Array.isArray(given.scope?.repos) ? given.scope.repos : []) {
    const to = id(ref);
    if (to) scopeRepos.push(to);
    else aside.scopeRepos.push(ref);
  }
  const [holds, holdsAway] = split(given.holds);
  const [holdInfo, holdInfoAway] = split(given.holdInfo);
  const [repoReviews, reviewsAway] = split(given.settings?.repoReviews);
  const [repoParallel, parallelAway] = split(given.settings?.repoParallel);
  Object.assign(aside, { holds: holdsAway, holdInfo: holdInfoAway, repoReviews: reviewsAway, repoParallel: parallelAway });
  const plan = {
    status: ['idle', 'running', 'paused'].includes(given.status) ? given.status : 'idle',
    createdAt: given.createdAt ?? null,
    announcedDone: Boolean(given.announcedDone),
    settings: { ...(given.settings ?? {}), repoReviews, repoParallel },
    scope: { all: Boolean(given.scope?.all), repos: scopeRepos },
    removed,
    holds,
    holdInfo,
    items,
  };
  return { plan, aside };
}

class PlanSync {
  /**
   * @param {object} deps
   * @param {object} deps.plan the ReviewPlan
   * @param {object} deps.store the ReviewStore
   * @param {{ signedIn(): boolean, name(): string, api(method, route, body?): Promise<object> } | null} deps.org the company's server, or null when the app has none
   */
  constructor({ plan, store, org = null, emit = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), log = () => {} }) {
    Object.assign(this, { plan, store, org, emit, setTimer, clearTimer, now, log });
    /**
     * Whether this machine holds the plan. Remembered across a restart: a
     * holder that starts with no network goes on with its plan, and a machine
     * that did not hold it stays still until the server says otherwise.
     */
    this.mine = store.pref(PREF_MINE, 'false') === 'true';
    /** Who holds it, when it is not this machine: `{ label, at }`, or `{ label: null }` when nobody does. */
    this.held = null;
    this.revision = Number(store.pref(PREF_REVISION, '0')) || 0;
    this.aside = this.readAside();
    this.error = null;
    this.syncedAt = null;
    this.dirty = false;
    this.pushing = false;
    this.pushTimer = null;
    this.runsTimers = new Map();
    this.asked = false;
  }

  readAside() {
    try {
      const value = JSON.parse(this.store.pref(PREF_ASIDE, '') || 'null');
      return value && typeof value === 'object' ? value : null;
    } catch {
      return null;
    }
  }

  on() {
    return this.store.pref(PREF_ON, 'false') === 'true';
  }

  available() {
    return Boolean(this.org && this.org.signedIn());
  }

  /** Synced and reachable: the plan obeys the server about who runs it. */
  active() {
    return this.on() && this.available();
  }

  /** What the panel shows about it. */
  status() {
    return {
      on: this.on(),
      available: this.available(),
      server: this.available() ? this.org.name() : '',
      mine: this.mine,
      held: this.held,
      asked: this.asked,
      revision: this.revision,
      syncedAt: this.syncedAt,
      error: this.error,
      aside: this.aside?.items?.length ?? 0,
    };
  }

  repos() {
    return this.store.repos();
  }

  tell() {
    this.emit({ type: 'plan', plan: this.plan.summary() });
  }

  /** The plan may not move: synced, and this machine is not the one holding it. */
  frozen() {
    return this.active() && !this.mine;
  }

  // --- turning it on and off ---------------------------------------------------------------

  /**
   * On, or off. Turning it on where there is a plan here *and* one on the
   * server is a choice only the person can make, so it is asked for
   * (`keep: 'here' | 'server'`) rather than guessed: guessing wrong erases one.
   */
  async setOn(on, { keep = null } = {}) {
    if (!on) {
      this.store.setPref(PREF_ON, 'false');
      this.release();
      this.tell();
      return { ok: true, sync: this.status() };
    }
    if (!this.available()) throw new Error('Sign in to your company\'s server first: that is where the plan is kept.');
    const there = (await this.org.api('GET', '/api/app/plan')).plan;
    const hereHasOne = this.plan.plan.items.length > 0;
    const thereHasOne = Boolean(there && Array.isArray(there.state?.items) && there.state.items.length > 0);
    if (hereHasOne && thereHasOne && !there.holder?.mine && !['here', 'server'].includes(keep)) {
      // Not an error: a question, and the panel asks it.
      return { ok: true, choose: true, holder: there.holder?.label ?? null, sync: this.status() };
    }
    this.store.setPref(PREF_ON, 'true');
    if (hereHasOne && (!thereHasOne || keep === 'here' || there.holder?.mine)) {
      // This one is the plan: this machine holds it, and the server's is replaced by it.
      const taken = (await this.org.api('POST', '/api/app/plan/take')).plan;
      this.setRevision(taken.revision);
      this.hold();
      this.aside = null;
      this.store.setPref(PREF_ASIDE, null);
      await this.push();
    } else if (thereHasOne) {
      this.adopt(there);
    } else {
      // Nothing anywhere yet: the first plan made here is kept there, with this machine holding it.
      this.setRevision(there?.revision ?? 0);
      this.hold();
    }
    this.tell();
    return { ok: true, sync: this.status() };
  }

  hold() {
    this.mine = true;
    this.store.setPref(PREF_MINE, 'true');
    this.held = null;
    this.asked = true;
    this.error = null;
    this.plan.wake();
  }

  /** No longer synced: the plan is this machine's own again, as it stands. */
  release() {
    this.mine = false;
    this.store.setPref(PREF_MINE, null);
    this.held = null;
    this.asked = false;
    if (this.pushTimer) this.clearTimer(this.pushTimer);
    this.pushTimer = null;
    for (const timer of this.runsTimers.values()) this.clearTimer(timer);
    this.runsTimers.clear();
    this.plan.wake();
  }

  setRevision(revision) {
    this.revision = Number(revision) || 0;
    this.store.setPref(PREF_REVISION, String(this.revision));
  }

  // --- reading what the server has -----------------------------------------------------------

  /** Called when the app starts, when the server says the plan moved, and when it comes back within reach. */
  async pull() {
    if (!this.active()) return;
    let there;
    try {
      there = (await this.org.api('GET', '/api/app/plan')).plan;
    } catch (error) {
      // Not reached: this machine goes on as it was. A holder keeps running; the others stay still.
      this.error = this.words(error);
      this.tell();
      return;
    }
    this.error = null;
    this.asked = true;
    if (!there) {
      // Cleared from another machine, or never kept: what is here is this machine's to keep there.
      this.setRevision(0);
      this.hold();
      if (this.plan.plan.items.length) this.touch();
    } else if (there.holder?.mine) {
      this.setRevision(there.revision);
      this.hold();
      if (this.dirty) this.touch();
    } else {
      this.adopt(there);
    }
    this.tell();
  }

  /**
   * Someone is looking at the plan on a machine that does not run it. What the
   * holder did since is fetched then — not on a clock: a plan nobody is looking
   * at costs this machine nothing. The answer is not waited for; it arrives as
   * a plan event like any other change.
   */
  looked() {
    if (!this.frozen() || this.looking || this.now() - (this.lookedAt ?? 0) < LOOK_MS) return;
    this.lookedAt = this.now();
    this.looking = true;
    void this.pull().finally(() => { this.looking = false; });
  }

  /** The server's plan becomes what is shown here, and it does not move: another machine has it, or nobody does. */
  adopt(there) {
    const local = this.plan.plan;
    // What was here is not thrown away the first time it is replaced by the server's.
    if (this.mine || !this.asked) {
      if (local.items.length) this.store.setPref(PREF_BACKUP, JSON.stringify({ at: new Date(this.now()).toISOString(), plan: local }));
    }
    this.mine = false;
    this.store.setPref(PREF_MINE, 'false');
    this.asked = true;
    this.held = there.holder ? { label: there.holder.label, at: there.holder.at } : { label: null, at: null };
    this.setRevision(there.revision);
    this.install(there.state, { taking: false });
  }

  install(state, { taking }) {
    const { plan, aside } = fromPortable(state, this.repos(), {
      now: this.now(),
      spentHere: (repoId, prId, addedAt) => this.plan.spentHere({ repoId, prId, addedAt }),
    });
    this.aside = aside;
    this.store.setPref(PREF_ASIDE, aside.items.length || aside.removed.length || aside.scopeRepos.length ? JSON.stringify(aside) : null);
    if (taking) {
      for (const item of plan.items) {
        // Reviewed on another machine, and its findings are there: carrying on from here would act on findings this machine does not have.
        if (ACTIVE.has(item.state) && (item.reviews > 0 || item.step !== 'review') && !this.store.latestDone(item.repoId, item.prId)) {
          item.state = 'needs-you';
          item.why = `Its reviews and findings are on ${this.held?.label ?? 'the computer that ran it'}, not here. Finish it there — or Retry to go on here: it is reviewed again, and comments already published may be repeated.`;
          item.step = 'review';
          item.reviews = 0;
          this.plan.log(item, `Taken on another computer: stopped, because what was found on ${this.held?.label ?? 'the other one'} is not here.`);
        }
      }
    }
    this.plan.replace(plan);
  }

  /** "Take it here": this machine holds it from now on, and the one that had it is told to stop. */
  async take() {
    if (!this.active()) throw new Error('The plan is not kept on a server.');
    if (this.plan.running.size) throw new Error('A step is still running here: wait for it to end, then take the plan.');
    const taken = (await this.org.api('POST', '/api/app/plan/take')).plan;
    this.setRevision(taken.revision);
    this.install(taken.state, { taking: true });
    this.hold();
    // What was just installed — with what had to stop — is what the server should hold.
    this.touch();
    this.tell();
    return { ok: true, plan: this.plan.summary() };
  }

  /** The server said the plan changed hands, or was cleared. */
  onPush(message) {
    if (message?.t === 'plan' && this.active()) void this.pull();
  }

  // --- sending what this machine does --------------------------------------------------------

  /** The plan was saved here. Sent soon, when this machine holds it. */
  touch() {
    if (!this.active() || !this.mine) return;
    this.dirty = true;
    if (this.pushTimer) return;
    this.pushTimer = this.setTimer(() => {
      this.pushTimer = null;
      void this.push();
    }, PUSH_MS);
    this.pushTimer?.unref?.();
  }

  async push() {
    if (!this.active() || !this.mine || this.pushing) return;
    this.pushing = true;
    this.dirty = false;
    try {
      const state = toPortable(this.plan.plan, this.repos(), { spent: (item) => this.plan.spentOn(item), aside: this.aside });
      const answer = await this.org.api('PUT', '/api/app/plan', { revision: this.revision, state });
      this.setRevision(answer.revision);
      this.syncedAt = new Date(this.now()).toISOString();
      this.error = null;
    } catch (error) {
      if (error?.status === 409) {
        // Another machine took it while this one was not looking: what the server has is the plan now.
        this.pushing = false;
        await this.pull();
        return;
      }
      this.error = this.words(error);
      this.dirty = true;
      this.retryLater();
    } finally {
      this.pushing = false;
    }
    if (this.dirty && !this.pushTimer && !this.error) this.touch();
    this.tell();
  }

  retryLater() {
    if (this.pushTimer) return;
    this.pushTimer = this.setTimer(() => {
      this.pushTimer = null;
      void this.push();
    }, RETRY_MS);
    this.pushTimer?.unref?.();
  }

  /** A run on one of its pull requests ended: its console goes too, that pull request's alone. */
  touchRuns(key) {
    if (!this.active() || !this.mine || this.runsTimers.has(key)) return;
    const timer = this.setTimer(() => {
      this.runsTimers.delete(key);
      void this.pushRuns(key);
    }, RUNS_MS);
    timer?.unref?.();
    this.runsTimers.set(key, timer);
  }

  portableKey(key) {
    const item = this.plan.item(key);
    const repo = item ? this.repos().find((one) => one.id === item.repoId) : null;
    return repo ? prKey(repoRef(repo), item.prId) : null;
  }

  async pushRuns(key) {
    const pr = this.portableKey(key);
    if (!pr || !this.active() || !this.mine) return;
    try {
      await this.org.api('PUT', '/api/app/plan/runs', { pr, runs: this.plan.runsOf(key) });
    } catch (error) {
      // A console is not worth a retry clock of its own: the next run on that pull request sends it again.
      this.log(`plan console not sent: ${this.words(error)}`);
    }
  }

  /** The console of a pull request: this machine's, or — when another ran it — the one kept on the server. */
  async runsFor(key) {
    const local = this.plan.runsOf(key);
    if (local.length || !this.frozen()) return local;
    const pr = this.portableKey(key);
    if (!pr) return local;
    try {
      const answer = await this.org.api('GET', `/api/app/plan/runs?pr=${encodeURIComponent(pr)}`);
      return Array.isArray(answer.runs) ? answer.runs : [];
    } catch {
      return local;
    }
  }

  words(error) {
    return String(error?.message ?? error ?? 'The server could not be reached.').split('\n')[0].slice(0, 200);
  }

  start() {
    if (this.on()) void this.pull();
  }

  stop() {
    if (this.pushTimer) this.clearTimer(this.pushTimer);
    this.pushTimer = null;
    for (const timer of this.runsTimers.values()) this.clearTimer(timer);
    this.runsTimers.clear();
  }
}

module.exports = { PlanSync, toPortable, fromPortable, repoRef };
