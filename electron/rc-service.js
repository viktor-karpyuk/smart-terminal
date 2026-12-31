'use strict';

const net = require('node:net');
const dns = require('node:dns');

const { RcStore } = require('./rc-store');
const { RfbError } = require('./rc-rfb');
const { MAX_TYPED } = require('./rc-engine');
const { makeSecret, writeCode, readCode } = require('./rc-tunnel');

/**
 * Remote Control: another computer's screen, looked at and driven from a panel.
 *
 * Two halves, and this is the small one.
 *
 * The connections themselves — sockets, the Remote Desktop helper, megabytes
 * of pixels a second — live in an engine that runs in a process of its own
 * (rc-engine.js), so none of that work is ever done on the app's main thread.
 * A panel showing a screen holds a port straight into the engine: pictures,
 * the pointer and keys never pass through here.
 *
 * What is here is what needs the app and costs nothing: the computers saved,
 * their passwords in the keychain, this computer's clipboard, and the
 * decisions. Three of those are made here rather than left to whoever calls:
 *
 * It only connects inside the network. A VNC session is not encrypted — every
 * key typed crosses the wire as it is — so an address that resolves to
 * somewhere on the internet is refused, in words, instead of being reached.
 *
 * A panel names a computer by id. The address, the password and the socket
 * are never a panel's; what it gets back is a port that carries that one
 * screen and nothing else.
 *
 * The clipboard crosses only for a computer somebody chose to share it with.
 *
 * And across the internet, where neither computer can reach the other, the
 * two meet through the company's server (rc-tunnel.js). The person helping is
 * signed in there and asks it for a room; the code they hand over carries the
 * room and a secret the server is never told. To the rest of this file the
 * result is one more computer in the list — at a port on this machine — for
 * as long as the session lasts.
 */

const SUPPORT = 'support';
const HOSTING = 'hosting';

function v4Internal(text) {
  const parts = text.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    // The range carriers and overlay networks hand out: Tailscale and the like.
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Whether an address is on this network — or this computer — rather than out on the internet. */
function internalAddress(address) {
  const text = String(address ?? '').toLowerCase().split('%')[0];
  if (net.isIPv4(text)) return v4Internal(text);
  if (!net.isIPv6(text)) return false;
  if (text === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (mapped) return v4Internal(mapped[1]);
  // Link-local and the private range: fe80::/10 and fc00::/7.
  return /^fe[89ab]/.test(text) || /^f[cd]/.test(text);
}

class RcService {
  /**
   * `engine` is where connections are made: `connect(spec)`, `disconnect(id)`,
   * `attach(id, port)`, `set(id, what)`, `clipboard(id, text)`, `type(id,
   * text)`, `stop()`. In the app it is a process of its own; a test hands in
   * the engine itself.
   *
   * `channel(from, tag, id)` makes the pipe between a panel and the engine:
   * it gives one end to the window that asked, labelled so the window knows
   * which panel it is for, and returns the other for the engine.
   */
  constructor({ db, secrets, engine, channel = () => null, emit = () => {}, readClipboard = () => '', writeClipboard = () => {}, lookup = dns.promises.lookup, rdpHelper = () => null, host = null, org = null } = {}) {
    this.store = new RcStore(db, secrets);
    this.engine = engine;
    this.channel = channel;
    this.emit = emit;
    this.readClipboard = readClipboard;
    this.writeClipboard = writeClipboard;
    this.lookup = lookup;
    /** Where the Remote Desktop helper is on this computer, or null when this build has none. */
    this.rdpHelper = rdpHelper;
    /** This computer as the one being reached: what it is, and switching its own screen sharing on (rc-host.js). */
    this.host = host;
    /**
     * This app's sign-in to the company's server, for whoever gives support:
     * `{ signedIn(), server(), token(), call(method, route, { token, body }) }`, or null in a build without one.
     */
    this.org = org;
    /** The session this person is giving support in, if one: its code, where it stands, and the computer it became. */
    this.support = null;
    /** The session this computer is being helped in, if one. */
    this.hosting = null;
    /** Where each computer's connection stands, by the computer's id. The connection itself is the engine's. */
    this.sessions = new Map();
    this.verbs = {
      overview: () => ({ ok: true, computers: this.#computers(), support: this.#supportShown(), hosting: this.#hostingShown(), signedIn: Boolean(this.org?.signedIn()) }),
      save: (args) => this.#save(args),
      remove: (args) => this.#remove(args),
      connect: (args, from) => this.#connect(args, from),
      attach: (args, from) => this.#attach(args, from),
      disconnect: (args) => this.#disconnect(args),
      paste: (args) => this.#paste(args),
      options: (args) => this.#options(args),
      host: () => this.#host(),
      share: (args) => this.#share(args),
      support: (args) => this.#support(args),
    };
  }

  start() {
    // A session that ended without saying so — the app was quit in the middle of one — left a computer in the list that leads nowhere.
    this.store.clearTemporary();
  }

  /** Quitting, or the app going away: nothing is left connected. */
  stop() {
    this.sessions.clear();
    try { this.engine?.stop?.(); } catch { /* it was already gone */ }
  }

  async call(name, args = {}, from = null) {
    // Own keys only: `constructor` and `toString` are on every object and are not verbs.
    const verb = Object.hasOwn(this.verbs, name) ? this.verbs[name] : null;
    if (!verb) return { ok: false, error: `No such Remote Control action: ${String(name).slice(0, 60)}` };
    try {
      const given = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      return (await verb(given, from)) ?? { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  /** What the engine has to say to the app: a connection ended, text was copied there, a screen changed size. */
  engineEvent(event) {
    const id = String(event?.id ?? '');
    if (event?.type === 'tunnel') return this.#tunnelEvent(event);
    if (event?.type === 'down') {
      if (this.support) this.#supportOver('Remote Control stopped unexpectedly.');
      if (this.hosting) { this.hosting = null; this.emit({ type: 'hosting', hosting: null }); }
      // The engine's process is gone, and every connection with it.
      for (const session of this.sessions.values()) {
        if (session.state === 'failed') continue;
        session.state = 'failed';
        session.code = 'engine';
        session.error = 'Remote Control stopped unexpectedly. Connect again.';
        this.#changed(session.id);
      }
      return;
    }
    const session = this.sessions.get(id);
    if (!session) return;
    if (event.type === 'ended') {
      if (session.state !== 'connected') return;
      if (event.error) {
        session.state = 'failed';
        session.error = String(event.error);
        session.code = String(event.code || 'failed');
      } else {
        this.sessions.delete(id);
      }
      this.#changed(id);
    } else if (event.type === 'size') {
      session.width = Number(event.width) || 0;
      session.height = Number(event.height) || 0;
      this.emit({ type: 'size', id, width: session.width, height: session.height });
    } else if (event.type === 'clipboard') {
      /*
       * What was copied on the other computer. With the clipboard shared it is
       * put on this one's at once — and remembered, so it is not sent straight
       * back as if it were news. Without, the panel is told, and somebody
       * decides.
       */
      const text = String(event.text ?? '');
      if (!text) return;
      if (session.shareClipboard) {
        session.clip = text;
        this.writeClipboard(text);
      }
      this.emit({ type: 'clipboard', id, text, shared: session.shareClipboard });
    }
  }

  /** A saved computer and where its connection stands, as a panel is shown it. */
  #shown(computer) {
    const session = this.sessions.get(computer.id);
    return {
      ...computer,
      state: session?.state ?? 'off',
      error: session?.error ?? '',
      // What kind of ending it was, for a panel deciding whether trying again makes sense.
      errorCode: session?.code ?? '',
      width: session?.width ?? 0,
      height: session?.height ?? 0,
      desktopName: session?.name ?? '',
    };
  }

  #computers() {
    return this.store.computers().map((computer) => this.#shown(computer));
  }

  #changed(id) {
    const computer = this.store.computer(id);
    if (computer) this.emit({ type: 'state', computer: this.#shown(computer) });
  }

  #save(args) {
    const saved = this.store.save(args.computer);
    const session = this.sessions.get(saved.id);
    if (session) {
      session.viewOnly = saved.viewOnly;
      session.shareClipboard = saved.shareClipboard;
      // A connection to where it used to be is not a connection to this computer any more.
      if (session.state !== 'failed' && (session.host !== saved.host || session.port !== saved.port || session.protocol !== saved.protocol)) {
        this.#drop(saved.id);
      } else if (session.state === 'connected') {
        this.engine.set(saved.id, { viewOnly: saved.viewOnly });
      }
    }
    this.emit({ type: 'saved' });
    return { ok: true, computer: this.#shown(saved) };
  }

  #remove(args) {
    const id = String(args.id ?? '');
    this.#drop(id);
    this.store.remove(id);
    this.emit({ type: 'saved' });
    return { ok: true };
  }

  /** A connection is over because somebody here said so: forgotten at once, and the engine told. */
  #drop(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    if (session.state !== 'failed') this.engine.disconnect(id);
  }

  /** The address a name stands for, refused when it is not on this network. */
  async #resolve(host) {
    let address = host;
    if (!net.isIP(host.split('%')[0])) {
      try {
        address = (await this.lookup(host)).address;
      } catch {
        throw new RfbError('network', `No computer called ${host} was found on this network.`);
      }
    }
    if (!internalAddress(address)) {
      throw new RfbError('outside', `${host} is not on your internal network. A screen-sharing connection is not encrypted, so this app only makes one inside the network — or over a VPN.`);
    }
    return address;
  }

  /** The pipe between the panel that asked and the engine, for one screen. */
  #pipe(id, from, tag) {
    const port = this.channel(from, String(tag ?? '').slice(0, 80), id);
    if (port) this.engine.attach(id, port);
  }

  async #connect(args, from = null) {
    const id = String(args.id ?? '');
    const computer = this.store.secret(id);
    if (!computer) return { ok: false, error: 'That computer is not here any more' };
    const going = this.sessions.get(id);
    if (going?.state === 'connected') return this.#attach(args, from);
    if (going?.state === 'connecting') return { ok: false, error: 'Already connecting to it.' };

    const rdp = computer.protocol === 'rdp';
    const session = {
      id, state: 'connecting', error: '', code: '', host: computer.host, port: computer.port, protocol: computer.protocol,
      viewOnly: computer.viewOnly, shareClipboard: computer.shareClipboard, clip: '', width: 0, height: 0, name: '',
    };
    this.sessions.set(id, session);
    this.#changed(id);
    const username = typeof args.username === 'string' && args.username ? args.username : computer.username;
    const password = typeof args.password === 'string' && args.password ? args.password : computer.password;
    const failed = (error) => {
      // Somebody removed it, or connected again, while this attempt was being made: it is not this attempt's to report.
      if (this.sessions.get(id) !== session) return { ok: false, error: 'Stopped.', stopped: true };
      if (error.stopped) {
        this.sessions.delete(id);
        this.#changed(id);
        return { ok: false, error: 'Stopped.', stopped: true };
      }
      session.state = 'failed';
      // Being asked for a password is a question, not a failure to show in red on the list.
      session.error = error.code === 'needs' ? '' : String(error.error ?? '');
      session.code = String(error.code ?? 'failed');
      if (error.code === 'needs') this.sessions.delete(id);
      this.#changed(id);
      return { ok: false, error: String(error.error ?? 'It could not be connected to.'), code: session.code, needs: error.needs ?? null, fingerprint: error.fingerprint };
    };
    let spec;
    try {
      const address = await this.#resolve(computer.host);
      spec = { id, protocol: computer.protocol, address, port: computer.port, username, domain: '', password, viewOnly: computer.viewOnly };
      if (rdp) {
        // Remote Desktop signs in before it shows anything: without both, there is nothing to try.
        if (!username || !password) throw new RfbError('needs', 'It asks for a user name and password of that computer.', { needs: ['username', 'password'] });
        spec.helper = this.rdpHelper();
        if (!spec.helper) throw new RfbError('unavailable', 'Remote Desktop support is not part of this build of the app. In a development copy, run native/rdp-helper/build.sh once.');
        // `DOMAIN\user` is how a Windows account in a domain is written.
        const split = /^([^\\]+)\\(.+)$/.exec(username);
        if (split) {
          spec.domain = split[1];
          spec.username = split[2];
        }
        const side = (value, fallback) => { const number = Math.round(Number(value)); return Number.isInteger(number) && number >= 640 && number <= 8192 ? number - (number % 2) : fallback; };
        spec.width = side(args.width, 1920);
        spec.height = side(args.height, 1080);
        // Trusting a new identity is forgetting the old one for this attempt; it is remembered again when the connection is made.
        spec.fingerprint = args.trust === true ? '' : computer.fingerprint;
      }
    } catch (error) {
      return failed({ code: error?.code ?? 'failed', error: String(error?.message ?? error), needs: Array.isArray(error?.needs) ? error.needs : null });
    }
    let result;
    try {
      result = await this.engine.connect(spec);
    } catch (error) {
      result = { ok: false, code: 'engine', error: String(error?.message ?? 'Remote Control could not be started.') };
    }
    if (!result?.ok) return failed(result ?? { code: 'engine', error: 'Remote Control did not answer.' });
    // Removed, or dropped, while the engine was connecting: the connection it made is nobody's.
    if (this.sessions.get(id) !== session) {
      this.engine.disconnect(id);
      return { ok: false, error: 'Stopped.', stopped: true };
    }
    session.state = 'connected';
    session.width = result.width;
    session.height = result.height;
    session.name = result.name ?? '';
    if (rdp && result.fingerprint && (args.trust === true || !computer.fingerprint)) this.store.setFingerprint(id, result.fingerprint);
    if (args.remember === true) this.store.remember(id, { username: args.username, password: args.password });
    this.store.used(id);
    this.#pipe(id, from, args.tag);
    this.#changed(id);
    return { ok: true, computer: this.#shown(this.store.computer(id)) };
  }

  /** A panel that came late to a screen already connected: given a pipe to it, down which the whole screen comes first. */
  #attach(args, from = null) {
    const id = String(args.id ?? '');
    const session = this.sessions.get(id);
    if (!session || session.state !== 'connected') return { ok: false, error: 'Not connected to it.' };
    this.#pipe(id, from, args.tag);
    return { ok: true, computer: this.#shown(this.store.computer(id)) };
  }

  #disconnect(args) {
    const id = String(args.id ?? '');
    const session = this.sessions.get(id);
    if (!session) return { ok: true };
    if (session.state === 'connecting') {
      // The attempt reports its own ending, from where it is waiting.
      this.engine.disconnect(id);
      return { ok: true };
    }
    this.#drop(id);
    this.#changed(id);
    return { ok: true };
  }

  // ── across the internet ─────────────────────────────────────────────────
  #supportShown() {
    const s = this.support;
    return s ? { code: s.code, state: s.state, error: s.error, computerId: s.computerId, name: s.name, expiresAt: s.expiresAt } : null;
  }

  #hostingShown() {
    const h = this.hosting;
    return h ? { state: h.state, error: h.error } : null;
  }

  #supportOver(error) {
    const s = this.support;
    if (!s) return;
    this.support = error ? { ...s, state: 'ended', error, computerId: null } : null;
    if (s.computerId) {
      // The computer it was is gone with it: the port it named is closed.
      this.#drop(s.computerId);
      this.store.remove(s.computerId);
      this.emit({ type: 'saved' });
    }
    this.emit({ type: 'support', support: this.#supportShown() });
  }

  #tunnelEvent(event) {
    if (event.key === HOSTING && this.hosting) {
      if (event.state === 'paired') this.hosting.state = 'connected';
      else if (event.state === 'ended') this.hosting = event.error ? { state: 'ended', error: String(event.error) } : null;
      return this.emit({ type: 'hosting', hosting: this.#hostingShown() });
    }
    if (event.key !== SUPPORT || !this.support) return undefined;
    const s = this.support;
    if (event.state === 'paired') {
      s.state = 'paired';
    } else if (event.state === 'ready') {
      /*
       * The other computer's screen is now a port on this one. It goes into
       * the list as a computer like any other, with what the other side said
       * about itself — and, where its app made them for this, the user name
       * and password, so nobody has to read them out.
       */
      const info = event.info && typeof event.info === 'object' ? event.info : {};
      const name = String(info.name ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
      const saved = this.store.save({
        protocol: info.protocol === 'rdp' ? 'rdp' : 'vnc',
        name: name ? `${name} · support` : 'Support session',
        host: '127.0.0.1',
        port: Number(event.port),
        username: typeof info.username === 'string' ? info.username : '',
        password: typeof info.password === 'string' ? info.password : '',
      });
      this.store.markTemporary(saved.id);
      s.state = 'ready';
      s.computerId = saved.id;
      s.name = name;
      this.emit({ type: 'saved' });
    } else if (event.state === 'ended') {
      return this.#supportOver(event.error ? String(event.error) : '');
    }
    return this.emit({ type: 'support', support: this.#supportShown() });
  }

  /**
   * Giving support. `start` asks the company's server for a room and answers
   * with the code to hand over; `stop` ends the session.
   */
  async #support(args) {
    if (args.action === 'stop') {
      this.engine.tunnelStop(SUPPORT);
      this.#supportOver('');
      return { ok: true };
    }
    if (!this.org?.signedIn()) return { ok: false, code: 'signin', error: 'Sign in to your company\'s server first, in Organization. Support over the internet goes through it.' };
    if (this.support && this.support.state !== 'ended') return { ok: true, support: this.#supportShown() };
    const server = this.org.server();
    const token = this.org.token();
    let made;
    try {
      made = await this.org.call('POST', '/api/app/rc/sessions', { token, body: {} });
    } catch (error) {
      return { ok: false, error: `Your company's server would not start a session: ${String(error?.message ?? error)}` };
    }
    if (!made?.room) return { ok: false, error: String(made?.error ?? 'Your company\'s server does not offer Remote Control over the internet yet.') };
    // The half of the code the server is never told is made here, and goes nowhere but into the code.
    const secret = makeSecret();
    this.support = { code: writeCode(server, made.room, secret), state: 'waiting', error: '', computerId: null, name: '', expiresAt: Date.now() + (Number(made.joinSeconds) || 900) * 1000 };
    this.engine.tunnel({ key: SUPPORT, role: 'viewer', server, room: made.room, secret, token });
    this.emit({ type: 'support', support: this.#supportShown() });
    return { ok: true, support: this.#supportShown() };
  }

  /** Being helped: this computer joins the session a code names, and its screen sharing is what the other side is given. */
  async #join(args) {
    if (!this.host) return { ok: false, error: 'This build of the app cannot share this computer\'s screen.' };
    let code;
    try {
      code = readCode(args.code);
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
    let status = await this.host.status();
    const info = { protocol: status.protocol, name: status.name, system: status.system };
    if (status.can === 'auto') {
      // Where the app can switch sharing on it does, with a user name and password made for this session — which go to the other side inside the session, not through anybody's hands.
      const on = await this.host.turnOn();
      if (!on.ok) return on;
      info.protocol = on.details.protocol;
      info.username = on.details.username;
      info.password = on.details.password;
      status = await this.host.status();
    } else if (!status.sharing) {
      return { ok: false, code: 'sharing', error: 'Switch on this computer\'s screen sharing first — the steps are above — and then paste the code again.' };
    }
    if (!status.port || !info.protocol) return { ok: false, error: 'This computer\'s screen sharing could not be found.' };
    this.hosting = { state: 'waiting', error: '' };
    this.engine.tunnel({ key: HOSTING, role: 'host', server: code.server, room: code.room, secret: code.secret, target: status.port, info });
    this.emit({ type: 'hosting', hosting: this.#hostingShown() });
    return { ok: true, hosting: this.#hostingShown(), host: status };
  }

  /** This computer, as somebody else would reach it: what it is, its addresses, and whether its screen is shared now. */
  async #host() {
    if (!this.host) return { ok: false, error: 'This build of the app cannot look at this computer\'s own screen sharing.' };
    return { ok: true, host: await this.host.status(), hosting: this.#hostingShown() };
  }

  /**
   * Switch this computer's own screen sharing on or off. On, where the app
   * can do it, the answer carries what to give the person connecting — once,
   * and it is not kept.
   */
  async #share(args) {
    if (typeof args.code === 'string') return this.#join(args);
    if (args.leave === true) {
      this.engine.tunnelStop(HOSTING);
      this.hosting = null;
      this.emit({ type: 'hosting', hosting: null });
      return { ok: true };
    }
    if (!this.host) return { ok: false, error: 'This build of the app cannot change this computer\'s own screen sharing.' };
    // `open` is only ever "show me the system's settings": on a desktop the app could switch on itself, that is not what was agreed to.
    if (args.open === true && (await this.host.status()).can !== 'guided') return { ok: false, error: 'This computer\'s sharing is not switched on in its settings.' };
    const result = args.on === false ? await this.host.turnOff() : await this.host.turnOn();
    if (!result.ok) return result;
    return { ...result, host: await this.host.status() };
  }

  /** Something about a saved computer that is changed from its toolbar rather than its form: its name, whether its clipboard is shared, or what runs on it. */
  #options(args) {
    const id = String(args.id ?? '');
    if (!this.store.computer(id)) return { ok: false, error: 'That computer is not here any more' };
    if (typeof args.shareClipboard === 'boolean') {
      this.store.setShareClipboard(id, args.shareClipboard);
      const session = this.sessions.get(id);
      if (session) session.shareClipboard = args.shareClipboard;
    }
    if (typeof args.name === 'string') this.store.rename(id, args.name);
    // What runs there: the store keeps only a system it knows, or none.
    if (typeof args.system === 'string') this.store.setSystem(id, args.system);
    this.#changed(id);
    return { ok: true, computer: this.#shown(this.store.computer(id)) };
  }

  /**
   * What is on this computer's clipboard, given to the other one: put on its
   * clipboard, or typed where its cursor is. The text is read here — a panel
   * asks for it to be sent and never sees it.
   */
  #paste(args) {
    const id = String(args.id ?? '');
    const session = this.sessions.get(id);
    if (!session || session.state !== 'connected') return { ok: false, error: 'Not connected to it.' };
    if (session.viewOnly) return { ok: false, error: 'That computer is saved as view only.' };
    const text = String(this.readClipboard() ?? '');
    /*
     * `sync` is the panel saying the screen was just clicked into: with the
     * clipboard shared, what is on this computer's goes across, once, and
     * quietly. Not at all when it is not shared — a clipboard is where
     * passwords pass through, and what crosses is somebody's to decide.
     */
    if (args.how === 'sync') {
      if (!session.shareClipboard || !text || text === session.clip) return { ok: true, sent: false };
      session.clip = text;
      this.engine.clipboard(id, text);
      return { ok: true, sent: true };
    }
    if (!text) return { ok: false, error: 'There is no text on the clipboard.' };
    if (args.how === 'type') {
      if (text.length > MAX_TYPED) return { ok: false, error: `That is ${text.length} characters — too much to type out. Send it as the clipboard instead.` };
      this.engine.type(id, text);
    } else {
      this.engine.clipboard(id, text);
    }
    return { ok: true, length: text.length };
  }
}

module.exports = { RcService, internalAddress };
