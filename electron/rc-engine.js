'use strict';

const net = require('node:net');

const { RfbClient, RfbError } = require('./rc-rfb');
const { RdpClient } = require('./rc-rdp');
const { Tunnel } = require('./rc-tunnel');

/**
 * Remote Control's engine: the connections themselves.
 *
 * Everything here is work that must never be done on the app's main thread —
 * megabytes of pixels a second read off a socket, unpacked, and handed on.
 * So it does not run there. The app starts this in a process of its own
 * (rc-engine-process.js), and a panel showing a screen is given a port
 * straight into it: pictures go from here to the panel, and the pointer and
 * keys come from the panel to here, without the main process or the app's
 * window touching any of it. A screen that is busy cannot make the rest of
 * the app wait.
 *
 * What stays in the main process (rc-service.js) is what is small and needs
 * the app: the computers saved, their passwords, the clipboard, and deciding
 * whether an address may be connected to at all. This file is told where to
 * connect and with what; it never reads a setting or a secret for itself.
 *
 * A picture is fetched only while somebody is keeping up. Each viewer says
 * "drawn" for every picture it draws, and no more than two are ever on their
 * way to the one furthest ahead. A viewer that stops saying so — its tab is
 * hidden — stops being sent pictures, and is given the whole screen when it
 * comes back. With nobody watching at all, nothing is asked for; with nobody
 * attached for a while, the connection is closed.
 */

/** No more pictures than sixty a second: past it nobody sees the difference and both computers pay for it. */
const FRAME_GAP_MS = 16;
/**
 * How many pictures may be on their way to a viewer that has not said it drew
 * them. One, and every picture waits for the last to cross to the panel and
 * come back as "drawn"; two, and the next is already being fetched while that
 * happens. Never more: a viewer that has stopped drawing is not fed.
 */
const FRAMES_AHEAD = 2;
/** Pictures a viewer may be sent without having drawn any. Past this it is hidden, or gone, and is left alone. */
const MAX_UNDRAWN = 4;
const CONNECT_TIMEOUT_MS = 8000;
const HANDSHAKE_TIMEOUT_MS = 20000;
/**
 * A VNC server introduces itself the moment it is connected to. One that has
 * said nothing after this long is something else — most often Remote Desktop
 * (RDP), which waits for the caller to speak first.
 */
const HELLO_TIMEOUT_MS = 4000;
/** A connection no panel has had open for this long is one whose panels are gone. */
const IDLE_MS = 90_000;
const REAP_EVERY_MS = 30_000;
const MAX_INPUT_EVENTS = 512;
/** Text typed out key by key. Past this it is a document, and the clipboard is the way. */
const MAX_TYPED = 5000;

function silentMessage(port) {
  return port === 3389
    ? 'Port 3389 is Remote Desktop (RDP), and this computer is saved as VNC. Edit it and choose Remote Desktop.'
    : 'Something is listening at that address, but it did not introduce itself the way a VNC server does. If it is Remote Desktop, edit this computer and choose Remote Desktop.';
}

function withTimeout(promise, ms, message, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer = null;
  const late = new Promise((_, reject) => {
    timer = setTimer(() => reject(new RfbError('timeout', message)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimer(timer));
}

/** A socket to an address, or a sentence about why there is none. */
function openSocket(address, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    const failed = (error) => {
      socket.destroy();
      const code = error?.code;
      reject(new RfbError('network',
        code === 'ECONNREFUSED' ? 'That computer is there, but nothing is sharing its screen on that port. Screen sharing has to be switched on there first.'
          : code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EHOSTDOWN' ? 'That computer cannot be reached from this network.'
            : code === 'ETIMEDOUT' ? 'That computer did not answer.'
              : String(error?.message ?? error)));
    };
    socket.once('error', failed);
    socket.once('connect', () => {
      socket.off('error', failed);
      socket.setNoDelay(true);
      // A computer that was switched off, or a laptop that changed network, says nothing — it just stops answering. This is what notices.
      socket.setKeepAlive(true, 15_000);
      resolve(socket);
    });
  });
}

class RcEngine {
  constructor({ notify = () => {}, open = openSocket, spawnProcess, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, makeTunnel = (options) => new Tunnel(options) } = {}) {
    /** Told what the main process has to know: a connection ended, text was copied, a screen changed size. */
    this.notify = notify;
    this.open = open;
    this.spawnProcess = spawnProcess;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    /** One connection a computer, by the computer's id. */
    this.sessions = new Map();
    /** Pipes across the internet, through the company's relay: by the name the main process gave each. */
    this.tunnels = new Map();
    this.makeTunnel = makeTunnel;
    this.reaper = null;
  }

  start() {
    this.#reapLater();
  }

  /** The app is quitting, or this process is: nothing is left connected. */
  stop() {
    this.clearTimer(this.reaper);
    this.reaper = null;
    for (const session of [...this.sessions.values()]) this.#close(session);
    this.sessions.clear();
    for (const tunnel of [...this.tunnels.values()]) tunnel.stop();
    this.tunnels.clear();
  }

  /**
   * One end of a session across the internet (rc-tunnel.js): the computer
   * being helped, or the person helping. It is bytes being carried and
   * encrypted, megabytes a second of them — work for this process, not the
   * app's. What happens to it is told to the main process as it happens:
   * `paired`, `ready` with the local port to connect to, and `ended`.
   */
  tunnel(spec) {
    const key = String(spec?.key ?? '');
    this.tunnels.get(key)?.stop();
    const tell = (state, more = {}) => this.notify({ type: 'tunnel', key, state, ...more });
    const tunnel = this.makeTunnel({
      role: spec.role,
      server: spec.server,
      room: spec.room,
      secret: spec.secret,
      token: spec.token,
      target: spec.target,
      info: spec.info,
      on: {
        paired: () => tell('paired'),
        ready: ({ port, info }) => tell('ready', { port, info }),
        ended: (error) => {
          if (this.tunnels.get(key) === tunnel) this.tunnels.delete(key);
          tell('ended', { code: error?.code ?? '', error: error ? String(error.message ?? error) : '' });
        },
      },
    });
    this.tunnels.set(key, tunnel);
    tunnel.start();
    return true;
  }

  tunnelStop(key) {
    this.tunnels.get(String(key ?? ''))?.stop();
  }

  #reapLater() {
    this.reaper = this.setTimer(() => {
      const now = this.now();
      for (const session of [...this.sessions.values()]) {
        if (session.state === 'connected' && session.viewers.size === 0 && now - session.watched > IDLE_MS) this.#end(session, null);
      }
      this.#reapLater();
    }, REAP_EVERY_MS);
    this.reaper?.unref?.();
  }

  /**
   * Connect to one computer.
   *
   * `spec` is everything the main process decided: `{ id, protocol, address,
   * port, username, domain, password, fingerprint, width, height, viewOnly,
   * helper }`. Resolves to `{ ok: true, width, height, name, fingerprint }` or
   * to `{ ok: false, code, error, needs, fingerprint, stopped }` — never
   * throws, because the other end of this is a message.
   */
  async connect(spec) {
    const id = String(spec?.id ?? '');
    const going = this.sessions.get(id);
    if (going?.state === 'connected') return { ok: true, width: going.width, height: going.height, name: going.name, fingerprint: going.fingerprint };
    if (going) return { ok: false, code: 'busy', error: 'Already connecting to it.' };

    const rdp = spec.protocol === 'rdp';
    const session = {
      id, state: 'connecting', protocol: rdp ? 'rdp' : 'vnc', viewOnly: spec.viewOnly === true,
      client: null, socket: null, width: 0, height: 0, name: '', fingerprint: '', cursor: null,
      seq: 0, asking: false, full: true, requestedAt: 0, timer: null, hello: null,
      viewers: new Set(), watched: this.now(), gone: false, silent: false,
    };
    this.sessions.set(id, session);
    const timers = { setTimer: this.setTimer, clearTimer: this.clearTimer };
    let opening = null;
    const handlers = {
      frame: (rects) => this.#frame(session, rects),
      size: (size) => {
        session.width = size.width;
        session.height = size.height;
        // Whatever was drawn before belongs to a screen that is gone.
        session.full = true;
        this.#tell(session, { type: 'size', width: size.width, height: size.height });
        this.notify({ type: 'size', id, width: size.width, height: size.height });
      },
      cursor: (cursor) => {
        session.cursor = cursor;
        this.#tell(session, { type: 'cursor', cursor });
      },
      clipboard: (text) => this.notify({ type: 'clipboard', id, text }),
      hello: () => { this.clearTimer(session.hello); session.hello = null; },
    };
    try {
      let client;
      if (rdp) {
        client = new RdpClient({
          helper: spec.helper,
          host: spec.address,
          port: spec.port,
          username: spec.username,
          domain: spec.domain,
          password: spec.password,
          fingerprint: spec.fingerprint,
          width: spec.width,
          height: spec.height,
          handlers,
          spawnProcess: this.spawnProcess,
        });
        session.client = client;
      } else {
        opening = this.open(spec.address, spec.port);
        const socket = await withTimeout(opening, CONNECT_TIMEOUT_MS, 'That computer did not answer.', timers);
        session.socket = socket;
        // Somebody pressed Disconnect, or removed it, while the socket was opening.
        if (session.gone) throw new RfbError('closed', 'Stopped.');
        client = new RfbClient({ socket, username: spec.username, password: spec.password, handlers });
        session.client = client;
        session.hello = this.setTimer(() => {
          session.silent = true;
          client.close();
        }, HELLO_TIMEOUT_MS);
      }
      if (session.gone) throw new RfbError('closed', 'Stopped.');
      const screen = await withTimeout(client.handshake(), HANDSHAKE_TIMEOUT_MS, 'That computer answered and then went quiet.', timers);
      if (session.gone) throw new RfbError('closed', 'Stopped.');
      session.state = 'connected';
      session.width = screen.width;
      session.height = screen.height;
      session.name = screen.name;
      session.fingerprint = screen.fingerprint ?? '';
      session.watched = this.now();
      client.listen().then(() => null, (error) => error).then((error) => this.#end(session, error));
      // Nothing is asked for yet: a picture is fetched when there is somebody to show it to.
      return { ok: true, width: session.width, height: session.height, name: session.name, fingerprint: session.fingerprint };
    } catch (caught) {
      const stopped = session.gone && !session.silent;
      const error = session.silent ? new RfbError('not-vnc', silentMessage(spec.port)) : caught;
      this.#close(session);
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      // A socket that opened after everybody stopped waiting for it is closed, not left open.
      opening?.then((late) => { if (late !== session.socket) late.destroy(); }, () => {});
      if (stopped) return { ok: false, code: 'stopped', error: 'Stopped.', stopped: true };
      return {
        ok: false,
        code: String(error?.code ?? 'failed'),
        error: String(error?.message ?? error),
        needs: Array.isArray(error?.needs) ? error.needs : null,
        // The identity a Remote Desktop server showed instead of the one remembered: for the person deciding whether to trust it.
        fingerprint: error?.code === 'certificate' ? String(error.fingerprint ?? '') : undefined,
      };
    }
  }

  /** Stop a connection, made or still being made. */
  disconnect(id) {
    const session = this.sessions.get(String(id ?? ''));
    if (!session) return;
    session.asked = true;
    if (session.state === 'connecting') this.#close(session);
    else this.#end(session, null);
  }

  /**
   * A panel's port: from now on that screen's pictures go down it, and the
   * pointer and keys come up it. Told the size first, then sent the whole
   * screen. Returns false — and closes the port — when there is no such
   * connection to watch.
   */
  attach(id, port) {
    const session = this.sessions.get(String(id ?? ''));
    if (!session || session.state !== 'connected') {
      try { port?.close?.(); } catch { /* already closed */ }
      return false;
    }
    const viewer = { port, drawn: session.seq, behind: false };
    session.viewers.add(viewer);
    session.watched = this.now();
    port.on('message', (event) => this.#said(session, viewer, event?.data));
    port.on('close', () => this.#detach(session, viewer));
    port.start?.();
    this.#post(viewer, { type: 'hello', id: session.id, width: session.width, height: session.height, cursor: session.cursor, viewOnly: session.viewOnly });
    session.full = true;
    this.#request(session);
    return true;
  }

  /** Something about a connection changed in the main process while it was up. */
  set(id, { viewOnly } = {}) {
    const session = this.sessions.get(String(id ?? ''));
    if (!session) return;
    if (typeof viewOnly === 'boolean' && viewOnly !== session.viewOnly) {
      session.viewOnly = viewOnly;
      this.#tell(session, { type: 'viewOnly', viewOnly });
    }
  }

  /** This computer's clipboard, for the other to paste. Whether it may be sent at all was decided before this was called. */
  clipboard(id, text) {
    const session = this.sessions.get(String(id ?? ''));
    if (!session || session.state !== 'connected' || session.viewOnly) return false;
    session.client.clipboard(String(text ?? ''));
    return true;
  }

  /** Text typed where the other computer's cursor is. */
  type(id, text) {
    const session = this.sessions.get(String(id ?? ''));
    if (!session || session.state !== 'connected' || session.viewOnly) return false;
    session.client.type(String(text ?? '').slice(0, MAX_TYPED));
    return true;
  }

  #post(viewer, message) {
    try {
      viewer.port.postMessage(message);
    } catch {
      /* a port that closed between being asked and being answered */
    }
  }

  /** Said to every panel that has the screen open. */
  #tell(session, message) {
    for (const viewer of session.viewers) this.#post(viewer, message);
  }

  #detach(session, viewer) {
    if (!session.viewers.delete(viewer)) return;
    session.watched = this.now();
  }

  #close(session) {
    session.gone = true;
    this.clearTimer(session.timer);
    session.timer = null;
    this.clearTimer(session.hello);
    session.hello = null;
    for (const viewer of session.viewers) {
      try { viewer.port.close?.(); } catch { /* already closed */ }
    }
    session.viewers.clear();
    if (session.client) session.client.close();
    else session.socket?.destroy();
  }

  /** The connection is over: because somebody said so, or because it broke. */
  #end(session, error) {
    if (this.sessions.get(session.id) !== session) return;
    const asked = session.asked === true;
    // A connection still being made reports its own ending, from where it is waiting.
    if (session.state === 'connecting') return this.#close(session);
    this.#close(session);
    this.sessions.delete(session.id);
    const broke = error && !asked;
    this.notify({ type: 'ended', id: session.id, code: broke ? String(error?.code ?? 'failed') : '', error: broke ? String(error?.message ?? error) : '' });
  }

  #frame(session, rects) {
    if (session.gone) return;
    session.asking = false;
    // Nobody to show it to: it is dropped, and the whole screen is fetched when somebody comes.
    if (session.viewers.size === 0) {
      session.full = true;
      return;
    }
    session.seq += 1;
    const message = { type: 'frame', seq: session.seq, width: session.width, height: session.height, rects };
    for (const viewer of session.viewers) {
      /*
       * A viewer that has not drawn the last few is hidden, or stuck. It is
       * not sent more — pictures would only pile up in its process — and when
       * it speaks again it is given the whole screen.
       */
      if (viewer.behind || session.seq - viewer.drawn > MAX_UNDRAWN) {
        viewer.behind = true;
        continue;
      }
      this.#post(viewer, message);
    }
    this.#more(session);
  }

  #request(session) {
    this.clearTimer(session.timer);
    session.timer = null;
    if (session.gone || session.state !== 'connected' || session.viewers.size === 0) return;
    session.client.request(!session.full);
    session.full = false;
    session.asking = true;
    session.requestedAt = this.now();
  }

  /** The next picture is asked for, if somebody is keeping up and none is being fetched already — and no sooner than the eye needs it. */
  #more(session) {
    if (session.asking || session.timer || session.gone || session.state !== 'connected') return;
    let ahead = Infinity;
    for (const viewer of session.viewers) if (!viewer.behind) ahead = Math.min(ahead, session.seq - viewer.drawn);
    if (ahead >= FRAMES_AHEAD) return;
    const wait = FRAME_GAP_MS - (this.now() - session.requestedAt);
    if (wait <= 0) this.#request(session);
    else session.timer = this.setTimer(() => this.#request(session), wait);
  }

  /**
   * What a panel says down its port. `['d', seq]` — it drew that picture.
   * `['i', events]` — the pointer, the wheel and keys: `['p', x, y, buttons]`,
   * `['w', x, y, right, down]` and `['k', keysym, down, code]`. `['f']` — send the whole screen again.
   * `['n', seq]` — "I am here, I have drawn up to that one, and nothing has
   * come for a while": whatever was lost on the way — a request, a "drawn" —
   * the screen is asked for again, so a picture can never stay stuck.
   */
  #said(session, viewer, data) {
    if (session.gone || !Array.isArray(data) || !session.viewers.has(viewer)) return;
    session.watched = this.now();
    const [kind, value] = data;
    if (kind === 'd') {
      const seq = Number(value);
      if (!Number.isInteger(seq) || seq <= viewer.drawn || seq > session.seq) return;
      viewer.drawn = seq;
      if (viewer.behind) return this.#caughtUp(session, viewer);
      this.#more(session);
    } else if (kind === 'n') {
      const seq = Number(value);
      if (Number.isInteger(seq) && seq > viewer.drawn && seq <= session.seq) viewer.drawn = seq;
      if (viewer.behind) return this.#caughtUp(session, viewer);
      // Only what changed: on a screen that is simply still, this costs one small message and nothing comes back.
      this.#request(session);
    } else if (kind === 'f') {
      this.#caughtUp(session, viewer);
    } else if (kind === 'i') {
      if (session.viewOnly || !Array.isArray(value)) return;
      const client = session.client;
      for (const event of value.slice(0, MAX_INPUT_EVENTS)) {
        if (!Array.isArray(event)) continue;
        if (event[0] === 'p') client.pointer(event[1], event[2], event[3]);
        // The wheel, in 120ths of a notch: a client that cannot turn one by parts turns it by whole notches.
        else if (event[0] === 'w') client.wheel?.(event[1], event[2], event[3], event[4]);
        // The physical key, when the panel knows it: Remote Desktop is told keys, not only characters.
        else if (event[0] === 'k') client.key(event[1], event[2] === true || event[2] === 1, typeof event[3] === 'string' ? event[3].slice(0, 32) : '');
      }
    }
  }

  /** A viewer that was left behind is looking again: it starts over from a whole screen. */
  #caughtUp(session, viewer) {
    viewer.behind = false;
    viewer.drawn = session.seq;
    session.full = true;
    this.#request(session);
  }
}

module.exports = { RcEngine, openSocket, withTimeout, FRAME_GAP_MS, FRAMES_AHEAD, MAX_UNDRAWN, IDLE_MS, REAP_EVERY_MS, HELLO_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, MAX_TYPED };
