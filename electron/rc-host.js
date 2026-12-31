'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

/**
 * The other side of Remote Control: this computer as the one being reached.
 *
 * Somebody who wants help with their machine should not have to know what
 * "RDP" is or where their desktop hides the switch. So the app works out what
 * this computer is — a Mac, a GNOME desktop, a KDE one, something else — says
 * whether its screen is being shared right now, and turns sharing on itself
 * where a system lets a program do that. Where it does not, it opens the
 * right page of the system's own settings and says which switch to flip.
 *
 * What it can do without anybody's password it does: on GNOME, Remote Desktop
 * is a setting of the person's own session, and `grdctl` changes it. What
 * needs an administrator it does not attempt — a Mac's Screen Sharing is the
 * system's, and macOS will only let it be switched on by a person, in System
 * Settings.
 *
 * Turning sharing on is never quiet: the app asks first, and what comes back
 * is exactly what to give the person connecting — an address, a protocol, a
 * user name and a password made for this and nothing else.
 */

/** The private addresses this computer answers on, most likely first. */
function localAddresses(interfaces) {
  const out = [];
  for (const [name, list] of Object.entries(interfaces ?? {})) {
    for (const one of list ?? []) {
      if (one.internal || one.family !== 'IPv4') continue;
      // Addresses a computer gives itself when nobody gave it one are not where anybody will find it.
      if (one.address.startsWith('169.254.')) continue;
      out.push({ address: one.address, name });
    }
  }
  // Wired and Wi-Fi before the bridges and tunnels that containers and VPNs add.
  const rank = (name) => (/^(en|eth|wl)/.test(name) ? 0 : /^(utun|tun|tap|tailscale|wg)/.test(name) ? 1 : /^(docker|br-|veth|virbr|vmnet|bridge|lo)/.test(name) ? 3 : 2);
  return out.sort((a, b) => rank(a.name) - rank(b.name));
}

/** What kind of computer this is, for the purpose of sharing its screen. */
function kindOf(platform, env) {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  const desktop = String(env?.XDG_CURRENT_DESKTOP ?? env?.DESKTOP_SESSION ?? '').toLowerCase();
  if (/gnome|ubuntu|unity|budgie|pop/.test(desktop)) return 'gnome';
  if (/kde|plasma/.test(desktop)) return 'kde';
  return 'linux';
}

/** What `grdctl status` says, as what the app needs of it. */
function readGrdStatus(text) {
  const out = { rdp: { enabled: false, port: 3389, viewOnly: false, hasCertificate: false }, vnc: { enabled: false, port: 5900 }, active: false };
  let section = '';
  for (const raw of String(text ?? '').split('\n')) {
    const head = /^(\w[\w ]*):\s*$/.exec(raw);
    if (head) {
      section = head[1].toLowerCase();
      continue;
    }
    const line = /^\s+([^:]+):\s*(.*)$/.exec(raw);
    if (!line) continue;
    const key = line[1].trim().toLowerCase();
    const value = line[2].trim();
    if (section === 'overall' && key === 'unit status') out.active = /^active/.test(value);
    const part = section === 'rdp' ? out.rdp : section === 'vnc' ? out.vnc : null;
    if (!part) continue;
    if (key === 'status') part.enabled = value.toLowerCase() === 'enabled';
    else if (key === 'port' && /^\d+$/.test(value)) part.port = Number(value);
    else if (key === 'view-only') part.viewOnly = value.toLowerCase() === 'yes';
    else if (key === 'tls certificate') part.hasCertificate = value !== '' && !/^\(?(empty|none|not set)\)?$/i.test(value);
  }
  return out;
}

/** A password for one purpose: letting somebody in to this screen. Easy to read aloud, hard to guess. */
function makePassword(randomBytes = crypto.randomBytes) {
  // No 0/O, 1/l/I: it will be read out over a call.
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(64);
  let out = '';
  for (const byte of bytes) {
    // Bytes past the last whole multiple are skipped, so every letter is as likely as any other.
    if (byte >= Math.floor(256 / letters.length) * letters.length) continue;
    out += letters[byte % letters.length];
    if (out.length === 16) break;
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

function runProcess(file, args, { input, timeout = 15_000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(file, args, { timeout, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, missing: error?.code === 'ENOENT', stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error: error ? String(error.message ?? error) : '' });
    });
    if (input !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    }
  });
}

/** Whether something on this computer is listening on a port: what "is sharing on" comes down to. */
function listening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(700, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

class RcHost {
  constructor({ platform = process.platform, env = process.env, run = runProcess, probe = listening, files = fs, system = os, openExternal = async () => {}, randomBytes = crypto.randomBytes } = {}) {
    this.platform = platform;
    this.env = env;
    this.run = run;
    this.probe = probe;
    this.files = files;
    this.system = system;
    this.openExternal = openExternal;
    this.randomBytes = randomBytes;
  }

  /**
   * What this computer is, where it can be reached, whether its screen is
   * shared now, and what the app can do about it: `can` is `auto` when it can
   * switch sharing on itself, `guided` when a person has to, in settings the
   * app can open, and `manual` when all it has is instructions.
   */
  async status() {
    const kind = kindOf(this.platform, this.env);
    const out = {
      kind,
      name: String(this.system.hostname?.() ?? '').replace(/\.local$/, ''),
      user: String(this.system.userInfo?.().username ?? ''),
      addresses: localAddresses(this.system.networkInterfaces?.()),
      sharing: false,
      protocol: null,
      port: null,
      viewOnly: false,
      can: 'manual',
      system: '',
      steps: [],
      note: '',
    };
    if (kind === 'macos') {
      out.system = 'macOS';
      out.protocol = 'vnc';
      out.port = 5900;
      out.sharing = await this.probe(5900);
      out.can = 'guided';
      out.steps = out.sharing
        ? ['Screen Sharing is on. Whoever connects signs in with a user name and password of this Mac.']
        : ['Open Sharing in System Settings.', 'Switch on Screen Sharing.', 'Whoever connects signs in with a user name and password of this Mac.'];
      out.note = 'macOS only lets a person switch Screen Sharing on, in System Settings — an app cannot do it for you.';
      return out;
    }
    if (kind === 'gnome') {
      out.system = `GNOME${this.env?.XDG_SESSION_TYPE === 'wayland' ? ' on Wayland' : ''}`;
      const status = await this.run('grdctl', ['status']);
      if (status.missing) {
        out.steps = ['Install GNOME Remote Desktop (the package is called gnome-remote-desktop).', 'Then come back here: the rest can be done for you.'];
        out.note = 'GNOME shares its screen through GNOME Remote Desktop, which is not installed on this computer.';
        return out;
      }
      const read = readGrdStatus(status.stdout);
      out.can = 'auto';
      out.protocol = 'rdp';
      out.port = read.rdp.port;
      out.viewOnly = read.rdp.viewOnly;
      out.sharing = read.rdp.enabled && (await this.probe(read.rdp.port));
      out.enabled = read.rdp.enabled;
      out.steps = out.sharing
        ? ['Remote Desktop is on. Whoever connects uses the user name and password set for it — not your Linux password.']
        : ['Turn on sharing here, and you will be shown what to give the person connecting.'];
      if (read.rdp.enabled && !out.sharing) out.note = 'Remote Desktop is switched on but nothing is answering yet. Turning it on again here usually fixes that; a firewall on this computer can also be the reason.';
      return out;
    }
    if (kind === 'kde') {
      out.system = 'KDE Plasma';
      out.protocol = 'vnc';
      out.port = 5900;
      out.sharing = await this.probe(5900);
      out.can = 'guided';
      out.steps = ['Open Desktop Sharing (Krfb).', 'Switch on "Enable Desktop Sharing" and set a password.', 'Whoever connects uses VNC and that password.'];
      return out;
    }
    if (kind === 'windows') {
      out.system = 'Windows';
      out.protocol = 'rdp';
      out.port = 3389;
      out.sharing = await this.probe(3389);
      out.steps = ['Open Settings → System → Remote Desktop and switch it on.', 'Whoever connects signs in with a Windows account of this computer.'];
      return out;
    }
    out.system = 'Linux';
    const rdp = await this.probe(3389);
    const vnc = !rdp && (await this.probe(5900));
    out.sharing = rdp || vnc;
    out.protocol = rdp ? 'rdp' : vnc ? 'vnc' : null;
    out.port = rdp ? 3389 : vnc ? 5900 : null;
    out.steps = ['This desktop has no screen sharing the app knows how to switch on.', 'With X11, `x11vnc -display :0 -passwd <password> -forever -shared` shares it over VNC.'];
    return out;
  }

  /**
   * Switch sharing on. Where the app can, it does, and answers with what to
   * give the person connecting; where it cannot, it opens the system's own
   * settings at the right page.
   */
  async turnOn() {
    const kind = kindOf(this.platform, this.env);
    if (kind === 'macos') {
      await this.openExternal('x-apple.systempreferences:com.apple.Sharing-Settings.extension');
      return { ok: true, opened: true };
    }
    if (kind === 'kde') {
      const started = await this.run('krfb', [], { timeout: 3000 });
      // It stays open, so "timed out" is it running; only its absence is a failure.
      if (started.missing) return { ok: false, error: 'Desktop Sharing (Krfb) is not installed on this computer.' };
      return { ok: true, opened: true };
    }
    if (kind !== 'gnome') return { ok: false, error: 'The app cannot switch screen sharing on for this kind of desktop.' };
    return this.#gnomeOn();
  }

  async turnOff() {
    if (kindOf(this.platform, this.env) !== 'gnome') return { ok: false, error: 'Screen sharing on this computer is switched off in its own settings.' };
    const off = await this.run('grdctl', ['rdp', 'disable']);
    if (!off.ok) return { ok: false, error: off.missing ? 'GNOME Remote Desktop is not installed on this computer.' : `GNOME would not switch Remote Desktop off: ${off.stderr.trim() || off.error}` };
    return { ok: true };
  }

  /**
   * GNOME, step by step, as its own documentation has it: a certificate if
   * there is none, credentials made for this, control allowed, the switch,
   * and the service that does the sharing.
   */
  async #gnomeOn() {
    const say = (step, result) => ({ ok: false, error: `${step}: ${result.stderr.trim() || result.stdout.trim() || result.error || 'it did not say why'}` });
    const before = await this.run('grdctl', ['status']);
    if (before.missing) return { ok: false, error: 'GNOME Remote Desktop is not installed on this computer (the package is called gnome-remote-desktop).' };
    const read = readGrdStatus(before.stdout);

    // The certificate and key cannot be changed while it is on.
    if (!read.rdp.hasCertificate) {
      if (read.rdp.enabled) await this.run('grdctl', ['rdp', 'disable']);
      const home = String(this.system.homedir?.() ?? this.env?.HOME ?? '');
      const folder = path.join(home, '.local', 'share', 'gnome-remote-desktop');
      const certificate = path.join(folder, 'rdp-tls.crt');
      const key = path.join(folder, 'rdp-tls.key');
      try {
        this.files.mkdirSync(folder, { recursive: true, mode: 0o700 });
      } catch (error) {
        return { ok: false, error: `The folder for its certificate could not be made: ${error?.message ?? error}` };
      }
      const name = String(this.system.hostname?.() ?? 'localhost').replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
      const made = await this.run('openssl', ['req', '-new', '-newkey', 'rsa:4096', '-days', '720', '-nodes', '-x509', '-subj', `/C=XX/O=Smart Terminal/CN=${name}`, '-out', certificate, '-keyout', key], { timeout: 60_000 });
      if (!made.ok) return made.missing ? { ok: false, error: 'openssl is needed to make the certificate Remote Desktop requires, and it is not installed.' } : say('Making its certificate', made);
      try { this.files.chmodSync(key, 0o600); } catch { /* it stays as openssl left it */ }
      const setKey = await this.run('grdctl', ['rdp', 'set-tls-key', key]);
      if (!setKey.ok) return say('Setting its key', setKey);
      const setCertificate = await this.run('grdctl', ['rdp', 'set-tls-cert', certificate]);
      if (!setCertificate.ok) return say('Setting its certificate', setCertificate);
    }

    const username = String(this.system.userInfo?.().username ?? 'user').replace(/[^A-Za-z0-9._-]/g, '') || 'user';
    const password = makePassword(this.randomBytes);
    // On standard input, where no other program on this computer can read it. Older versions only take it as arguments.
    let credentials = await this.run('grdctl', ['rdp', 'set-credentials'], { input: `${username}\n${password}\n` });
    if (!credentials.ok) credentials = await this.run('grdctl', ['rdp', 'set-credentials', username, password]);
    if (!credentials.ok) return say('Setting the user name and password', credentials);

    const control = await this.run('grdctl', ['rdp', 'disable-view-only']);
    if (!control.ok) return say('Allowing control', control);
    const enable = await this.run('grdctl', ['rdp', 'enable']);
    if (!enable.ok) return say('Switching Remote Desktop on', enable);
    // The service that does the sharing: started now, and with every session from here on.
    const service = await this.run('systemctl', ['--user', 'enable', '--now', 'gnome-remote-desktop.service']);
    if (!service.ok && !service.missing) {
      const restart = await this.run('systemctl', ['--user', 'restart', 'gnome-remote-desktop.service']);
      if (!restart.ok) return say('Starting GNOME Remote Desktop', service);
    }

    const after = readGrdStatus((await this.run('grdctl', ['status'])).stdout);
    const port = after.rdp.port || 3389;
    // It takes a moment to start listening.
    let answering = false;
    for (let attempt = 0; attempt < 8 && !answering; attempt += 1) {
      answering = await this.probe(port);
      if (!answering) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return {
      ok: true,
      answering,
      // What to give the person connecting. Shown once: it is not kept by the app.
      details: { protocol: 'rdp', port, username, password, addresses: localAddresses(this.system.networkInterfaces?.()).map((one) => one.address), name: String(this.system.hostname?.() ?? '') },
    };
  }
}

module.exports = { RcHost, localAddresses, kindOf, readGrdStatus, makePassword };
