'use strict';

/**
 * Signed in to a company's Smart Terminal server, and telling it, every few
 * minutes, what this machine is working on (see org-report.js for exactly
 * what). The panel can read the last report word for word. Signed in, it is
 * always sent: there is no pausing it.
 *
 * Two ways to sign in, as the company set its server up: an e-mail and a
 * password an administrator made, or the company's identity provider —
 * Microsoft, Google or another — in the browser. For the second the app does
 * what native apps should (RFC 8252): it listens on a loopback port for one
 * request, sends the browser to the server with a PKCE challenge, and trades
 * the one-time code that comes back, with its verifier, for a device token.
 * The token is kept encrypted, never shown, and the server can revoke it.
 */
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildReport } = require('./org-report');

const SSO_TIMEOUT_MS = 5 * 60_000;
// Long enough for the restored tabs to be running; short enough that opening the app is being seen online.
const FIRST_REPORT_MS = 5_000;

/** How often the server is asked again who this person is. */
const ME_EVERY_MS = 5 * 60_000;

class OrgService {
  /**
   * @param file        where the non-secret state lives (JSON)
   * @param secrets     { encrypt(text), decrypt(cipher) }
   * @param fetch       network
   * @param openExternal opens the system browser
   * @param gather      async () => { sessions, repos, accounts } from the rest of the app
   * @param appVersion  this build's version
   * @param relay       the terminal relay (org-relay.js), or null
   */
  constructor({ file, secrets, fetch, openExternal, gather, activity = null, appVersion, relay = null, changed = () => {}, now = Date.now, log = () => {} }) {
    /** The meter's settled minutes not yet sent: { unsent(), markSent(upTo) }. */
    this.activity = activity;
    Object.assign(this, { file, secrets, fetch, openExternal, gather, appVersion, relay, changed, now, log });
    this.timer = null;
    this.state = this.load();
  }

  // --- what is kept -------------------------------------------------------------
  load() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return {};
    }
  }
  save(patch) {
    this.state = { ...this.state, ...patch };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    this.syncRelay();
    this.changed();
  }
  token() {
    try {
      return this.state.token ? this.secrets.decrypt(this.state.token) : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether the person has to read and accept what is collected before anything
   * is sent. The server numbers its notice; a server without one asks nothing.
   */
  noticeNeeded() {
    const version = this.state.policy?.noticeVersion;
    if (!this.state.token || version == null) return false;
    return (Number(this.state.noticeAccepted?.[this.state.user?.id ?? '']) || 0) < Number(version);
  }

  /** What the notice says, from what this company collects. */
  noticeItems() {
    const p = this.state.policy ?? {};
    return [
      `Which sessions you have open: whether each is Claude or a terminal, its folder and repository, its branch and the tickets it names${p.shareTitles === false ? '' : ', and its title'}.`,
      'How long your sessions are doing something, counted by repository and by ticket.',
      'Whether you are at your computer: working in Smart Terminal, in another app, idle or away. Never which app.',
      `How much of your Claude session and week is used${p.sharePlans === false ? '' : ', and the plan'}.`,
      ...(p.sharePaths ? ['The full path of each folder.'] : []),
      'Only if you turn it on in the Code Reviewer: its plan — which pull requests, the step each is at, what was decided — and the consoles of its runs, which can include code. Kept so another of your computers can take the plan up.',
      'Otherwise never: what is in your files, what you type, your conversations with Claude, or anything in a folder you mark as never shared.',
      'It is sent for as long as you are signed in here.',
    ];
  }

  /** The person read the notice and accepted it: the server keeps that, then reporting starts. */
  async acceptNotice() {
    const token = this.token();
    if (!token) throw new Error('Sign in first.');
    const version = Number(this.state.policy?.noticeVersion) || 1;
    let answer;
    try {
      answer = await this.call('POST', '/api/app/notice', { token, body: { version } });
    } catch (error) {
      // The company changed it meanwhile: the new one is shown.
      if (error.status === 409 && error.data?.policy) this.save({ policy: error.data.policy });
      throw error;
    }
    this.save({ noticeAccepted: { ...(this.state.noticeAccepted ?? {}), [this.state.user?.id ?? '']: version }, policy: answer.policy ?? this.state.policy });
    this.start();
    void this.sendNow();
    return { ok: true, ...this.overview() };
  }

  /** For the panel. Never the token. */
  overview() {
    const s = this.state;
    return {
      server: s.server ?? '',
      signedIn: Boolean(s.token && s.user),
      notice: this.noticeNeeded() ? { version: Number(s.policy.noticeVersion), items: this.noticeItems() } : null,
      user: s.user ?? null,
      policy: s.policy ?? null,
      privateFolders: s.privateFolders ?? [],
      webTerminal: {
        allowed: Boolean(s.allowWeb),
        companyAllows: s.policy?.webTerminal !== false,
        ...(this.relay?.status() ?? { connected: false, error: null, viewers: [] }),
      },
      lastReport: s.lastReport ?? null,
      lastSentAt: s.lastSentAt ?? null,
      lastError: s.lastError ?? null,
    };
  }

  // --- the server ---------------------------------------------------------------
  serverUrl(value) {
    const text = String(value ?? this.state.server ?? '').trim().replace(/\/+$/, '');
    let url;
    try {
      url = new URL(text);
    } catch {
      throw new Error('That is not a server address. It looks like https://smart-terminal.yourcompany.com');
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      throw new Error('The server has to be https, unless it runs on this machine.');
    }
    return url.origin;
  }

  async call(method, route, { body, token, server } = {}) {
    const base = server ?? this.serverUrl();
    const res = await this.fetch(`${base}${route}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data.error || `The server answered ${res.status}`);
      error.status = res.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  /**
   * Role, team and the teams led are set on the server and can change after the
   * sign-in: asked again when the panel wants them, five minutes apart at most.
   */
  async refreshMe() {
    const token = this.token();
    if (!token || (this.askedMeAt != null && this.now() - this.askedMeAt < ME_EVERY_MS)) return;
    this.askedMeAt = this.now();
    const answer = await this.call('GET', '/api/app/me', { token });
    if (answer.user) this.save({ user: answer.user, policy: answer.policy ?? this.state.policy });
  }

  /** What the sign-in screen offers: the company's name and its identity providers. */
  async providers({ server }) {
    const base = this.serverUrl(server);
    const data = await this.call('GET', '/api/providers', { server: base });
    return { ok: true, server: base, orgName: data.orgName ?? '', providers: data.providers ?? [] };
  }

  signedIn(base, answer) {
    this.save({
      server: base,
      token: this.secrets.encrypt(answer.token),
      user: answer.user,
      policy: answer.policy,
      lastError: null,
      lastSentAt: null,
      lastReport: null,
    });
    this.start();
    void this.sendNow();
    return { ok: true, ...this.overview() };
  }

  async loginWithPassword({ server, email, password }) {
    const base = this.serverUrl(server);
    const answer = await this.call('POST', '/api/app/login', { server: base, body: { email, password, device: this.deviceName() } });
    return this.signedIn(base, answer);
  }

  /** In the browser, through the company's identity provider. Resolves when the person is back. */
  async loginWithProvider({ server, provider }) {
    const base = this.serverUrl(server);
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('base64url');

    const code = await new Promise((resolve, reject) => {
      const listener = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname !== '/callback') {
          res.writeHead(404).end();
          return;
        }
        const ok = url.searchParams.get('state') === state && url.searchParams.get('code');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Smart Terminal</title><body style="font:15px -apple-system,sans-serif;padding:15vh 2em;text-align:center">${ok ? 'Signed in. You can close this tab and go back to Smart Terminal.' : 'This sign-in did not come from Smart Terminal. Start it again from the app.'}</body>`);
        done();
        if (ok) resolve(url.searchParams.get('code'));
        else reject(new Error('The sign-in that came back was not the one this app started.'));
      });
      const timer = setTimeout(() => {
        done();
        reject(new Error('Nobody finished signing in within five minutes.'));
      }, SSO_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        listener.close();
        this.pendingSso = null;
      };
      this.pendingSso = () => {
        done();
        reject(new Error('Cancelled.'));
      };
      // Loopback only, a port the system picks.
      listener.listen(0, '127.0.0.1', () => {
        const redirect = `http://127.0.0.1:${listener.address().port}/callback`;
        const start = new URL(`${base}/auth/${encodeURIComponent(provider)}/start`);
        start.search = new URLSearchParams({ for: 'app', state, challenge, redirect }).toString();
        this.openExternal(start.toString());
      });
      listener.on('error', (error) => {
        done();
        reject(error);
      });
    });

    const answer = await this.call('POST', '/api/app/exchange', { server: base, body: { code, verifier, device: this.deviceName() } });
    return this.signedIn(base, answer);
  }

  /** This person's own numbers, from the company server. Nobody else's. */
  async stats({ days = 7 } = {}) {
    const token = this.token();
    if (!token) throw new Error('Not signed in.');
    return this.call('GET', `/api/app/stats?days=${days === 30 ? 30 : 7}`, { token });
  }

  /** The person's own page on the company server, in the browser. */
  openWeb(page = 'mine') {
    const base = this.serverUrl();
    this.openExternal(page === 'terminal' ? `${base}/terminal` : `${base}/#${page === 'account' ? 'account' : 'mine'}`);
    return { ok: true };
  }

  cancelSignIn() {
    this.pendingSso?.();
    return { ok: true };
  }

  async logout() {
    const token = this.token();
    this.stop();
    if (token) await this.call('POST', '/api/app/logout', { token }).catch(() => {});
    this.save({ token: null, user: null, policy: null, lastReport: null, lastSentAt: null, lastError: null });
    return { ok: true, ...this.overview() };
  }

  // --- the person's own setup: sealed here, kept there ------------------------------
  /*
   * The setup file from Settings → Move, kept on the company's server so a new
   * machine can bring it down after signing in. It is sealed on this machine
   * before it leaves, with a passphrase the server never has — which is the
   * whole reason it may go there at all: what the notice promises never leaves
   * (credentials among it) still never leaves in any form the server can read.
   */
  setupToken() {
    const token = this.token();
    if (!token || !this.state.user) throw new Error('Sign in to your company\'s server first.');
    return token;
  }

  /**
   * A call made as this device, for what the person keeps on the server
   * beside the reports: their setup, and the Code Reviewer's plan.
   */
  api(method, route, body) {
    return this.call(method, route, { token: this.setupToken(), body });
  }

  /** Whether one is kept there, since when and from which machine. Never the file. */
  async setupInfo() {
    const data = await this.call('GET', '/api/app/setup?meta=1', { token: this.setupToken() });
    return data.setup ?? null;
  }

  async putSetup(sealed) {
    const data = await this.call('PUT', '/api/app/setup', { token: this.setupToken(), body: { sealed } });
    return data.setup ?? null;
  }

  /** The sealed text, exactly as it was left. */
  async getSetup() {
    const data = await this.call('GET', '/api/app/setup', { token: this.setupToken() });
    return data.setup ?? null;
  }

  async dropSetup() {
    await this.call('DELETE', '/api/app/setup', { token: this.setupToken() });
  }

  /** Folders whose sessions are only counted, never described. Kept across sign-outs: they are the person's, not the company's. */
  setPrivateFolders(folders) {
    const list = [...new Set((Array.isArray(folders) ? folders : []).map((f) => String(f ?? '').trim().replace(/\/+$/, '')).filter((f) => f.startsWith('/')))].slice(0, 100);
    this.save({ privateFolders: list });
    void this.sendNow();
    return { ok: true, ...this.overview() };
  }

  /**
   * Whether this person lets their own browser open the sessions on this
   * machine. Off until they turn it on; kept across sign-outs, like the folders.
   */
  setAllowWeb(allow) {
    this.save({ allowWeb: Boolean(allow) });
    return { ok: true, ...this.overview() };
  }

  /**
   * The connection to the server runs exactly while someone is signed in: it
   * is how the company sees they are there. Whether it offers this machine's
   * sessions is the relay's to decide, from their allowing it and the company's.
   */
  syncRelay() {
    if (!this.relay) return;
    const token = this.state.token ? this.token() : null;
    // Presence is part of what is collected: nothing goes out before the notice is accepted.
    if (token && !this.noticeNeeded()) {
      this.relay.start(this.serverUrl(), token);
      this.relay.refresh?.();
    } else this.relay.stop();
  }

  deviceName() {
    return `${os.hostname().replace(/\.local$/, '')} (${process.platform === 'darwin' ? 'macOS' : process.platform})`.slice(0, 120);
  }

  // --- reporting ------------------------------------------------------------------
  everyMs() {
    return Math.max(1, Number(this.state.policy?.reportEveryMinutes) || 2) * 60_000;
  }

  start() {
    this.stop();
    this.syncRelay();
    if (!this.token() || this.noticeNeeded()) return;
    const tick = async () => {
      await this.sendNow();
      this.timer = setTimeout(tick, this.everyMs());
    };
    // The first report goes out as soon as the sessions are back, so whoever looks sees this person online
    // when they open the app, not one interval later.
    this.timer = setTimeout(tick, FIRST_REPORT_MS);
  }

  /**
   * The app is quitting or the machine is going to sleep: tell the server, so this
   * device shows as away now. Never holds a quit up for long, and never fails it.
   */
  async goodbye({ timeoutMs = 1500 } = {}) {
    const token = this.token();
    if (!token) return;
    const route = this.call('POST', '/api/app/bye', { token, body: {} }).catch(() => {});
    await Promise.race([route, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * The minutes the meter settled since the last time, oldest first, a batch at
   * a time; what does not go now stays on this machine for next time.
   */
  async sendActivity(token) {
    if (!this.activity) return;
    for (let batch = 0; batch < 10; batch++) {
      const minutes = this.activity.unsent();
      if (!minutes.length) return;
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const answer = await this.call('POST', '/api/app/activity', { token, body: { sentAt: this.now(), tz: zone, minutes } });
      this.activity.markSent(Number(answer.upTo) || minutes.at(-1).m);
      if (minutes.length < 600) return;
    }
  }

  /** Build the report from what the app knows, and send it. */
  async sendNow() {
    const token = this.token();
    if (!token || this.sending || this.noticeNeeded()) return;
    this.sending = true;
    try {
      const policy = this.state.policy ?? { ticketPattern: '', sharePaths: false };
      const gathered = await this.gather();
      const report = buildReport({
        ...gathered,
        policy,
        appVersion: this.appVersion,
        privateFolders: this.state.privateFolders ?? [],
        now: this.now(),
        intervalSeconds: Math.round(this.everyMs() / 1000),
      });
      const answer = await this.call('POST', '/api/app/report', { token, body: report });
      this.save({ lastReport: report, lastSentAt: this.now(), lastError: null, policy: answer.policy ?? policy });
      await this.sendActivity(token);
    } catch (error) {
      if (error.status === 428) {
        // The company collects more now, or this person never accepted here: ask before sending anything.
        this.stop();
        this.save({ policy: error.data?.policy ?? this.state.policy, lastError: null });
      } else if (error.status === 401) {
        // Signed out by the company, or the account was disabled: stop, and say so.
        this.stop();
        this.save({ token: null, lastError: 'The company server signed this device out. Sign in again to keep sharing.' });
      } else {
        this.save({ lastError: String(error?.message ?? error).slice(0, 300) });
      }
    } finally {
      this.sending = false;
    }
  }
}

// Teams are typed by hand on the server: "plataforma" and "Plataforma " are the same team.
const teamKey = (name) => String(name ?? '').trim().toLowerCase();

/**
 * Whom this person is shown in their own panel, out of the company's people:
 * an administrator everyone, a team lead the teams they lead (and their own),
 * anybody else the team they are in. Never themselves.
 */
function peopleFor(user, people = []) {
  const others = people.filter((p) => p.id !== user?.id);
  if (user?.role === 'admin') return { scope: 'everyone', teams: [], people: others };
  const leads = (user?.leads ?? []).filter((t) => teamKey(t));
  const own = teamKey(user?.team) ? [user.team.trim()] : [];
  const teams = [...new Map([...leads, ...own].map((t) => [teamKey(t), t])).values()];
  const keys = new Set(teams.map(teamKey));
  return { scope: leads.length ? 'leads' : own.length ? 'team' : 'none', teams, people: others.filter((p) => keys.has(teamKey(p.team))) };
}

module.exports = { OrgService, peopleFor };
