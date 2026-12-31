'use strict';

const crypto = require('node:crypto');

/**
 * What Remote Control remembers: the computers somebody saved.
 *
 * Its own table in the app's database, prefixed `rc_`, created if it is not
 * there — the same way Port Forward, Databases and Jenkins keep theirs.
 *
 * A password goes in encrypted and never comes back out to a panel: what a
 * panel is shown says only whether there is one.
 */

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS rc_computer (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     host TEXT NOT NULL,
     port INTEGER NOT NULL DEFAULT 5900,
     username TEXT NOT NULL DEFAULT '',
     password TEXT NOT NULL DEFAULT '',
     view_only INTEGER NOT NULL DEFAULT 0,
     position INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     last_used INTEGER NOT NULL DEFAULT 0
   );`,
  // Remote Desktop beside VNC: which of the two a computer speaks, and the identity it showed the first time.
  `ALTER TABLE rc_computer ADD COLUMN protocol TEXT NOT NULL DEFAULT 'vnc';
   ALTER TABLE rc_computer ADD COLUMN fingerprint TEXT NOT NULL DEFAULT '';
   ALTER TABLE rc_computer ADD COLUMN share_clipboard INTEGER NOT NULL DEFAULT 0;
   -- Saved before there was a choice, on the port only Remote Desktop uses: that is what it was meant to be.
   UPDATE rc_computer SET protocol = 'rdp' WHERE port = 3389;`,
  // What runs on the other computer, as somebody said it: the keys that move between its virtual desktops depend on it.
  `ALTER TABLE rc_computer ADD COLUMN system TEXT NOT NULL DEFAULT '';`,
];

/** The systems whose keys for moving between virtual desktops are known. Empty is "nobody has said". */
const SYSTEMS = ['gnome', 'kde', 'mac', 'windows'];

/** The two ways of reaching a screen, and the port each is usually on. */
const PROTOCOLS = { vnc: 5900, rdp: 3389 };

const MAX_COMPUTERS = 200;

/**
 * An address somebody typed: a name or an IP, and nothing that is neither.
 * `host:port` and `vnc://host:port` are read too, because that is how an
 * address is usually handed over.
 */
function readAddress(value, portValue, protocol = 'vnc') {
  let text = String(value ?? '').trim().replace(/^(vnc|rdp):\/\//i, '').replace(/\/+$/, '');
  let port = portValue === '' || portValue == null ? null : Number(portValue);
  const bracketed = /^\[([0-9a-f:.%a-z]+)\](?::(\d+))?$/i.exec(text);
  if (bracketed) {
    text = bracketed[1];
    if (bracketed[2] && port === null) port = Number(bracketed[2]);
  } else {
    const withPort = /^([^:]+):(\d+)$/.exec(text);
    if (withPort) {
      text = withPort[1];
      // A display number, the way VNC addresses used to be written: `host:1` is port 5901.
      if (port === null) port = protocol === 'vnc' && Number(withPort[2]) < 100 ? Number(withPort[2]) + 5900 : Number(withPort[2]);
    }
  }
  if (!text) throw new Error('The address of the computer is missing');
  if (text.length > 253 || !/^[a-z0-9]([a-z0-9._:%-]*[a-z0-9])?$/i.test(text)) throw new Error('The address is a name or an IP address, like 192.168.1.20 or studio.local');
  if (port === null) port = PROTOCOLS[protocol] ?? 5900;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`The port is a number between 1 and 65535 — ${PROTOCOLS[protocol] ?? 5900} unless that computer says otherwise`);
  return { host: text.toLowerCase(), port };
}

/** What a form sent, checked and made regular. Throws with a sentence when it is not a computer. */
function cleanComputer(input) {
  const given = input && typeof input === 'object' ? input : {};
  const protocol = String(given.protocol ?? 'vnc').toLowerCase();
  if (!Object.hasOwn(PROTOCOLS, protocol)) throw new Error('A computer is reached by VNC or by Remote Desktop (RDP)');
  const { host, port } = readAddress(given.host, given.port, protocol);
  return {
    protocol,
    name: String(given.name ?? '').trim().slice(0, 120) || host,
    host,
    port,
    username: String(given.username ?? '').trim().slice(0, 120),
    viewOnly: given.viewOnly === true,
    shareClipboard: given.shareClipboard === true,
  };
}

class RcStore {
  constructor(db, secrets) {
    this.db = db;
    this.secrets = secrets;
    db.exec('CREATE TABLE IF NOT EXISTS rc_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    const row = db.prepare("SELECT v FROM rc_meta WHERE k = 'version'").get();
    let version = Number(row?.v ?? 0);
    for (; version < MIGRATIONS.length; version += 1) {
      db.exec(MIGRATIONS[version]);
      db.prepare("INSERT INTO rc_meta (k, v) VALUES ('version', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(String(version + 1));
    }
  }

  #shown(row) {
    return {
      id: row.id,
      protocol: row.protocol === 'rdp' ? 'rdp' : 'vnc',
      name: row.name,
      host: row.host,
      port: row.port,
      username: row.username,
      hasPassword: row.password !== '',
      viewOnly: row.view_only === 1,
      shareClipboard: row.share_clipboard === 1,
      system: SYSTEMS.includes(row.system) ? row.system : '',
      lastUsed: row.last_used,
    };
  }

  computers() {
    return this.db.prepare('SELECT * FROM rc_computer ORDER BY position, name COLLATE NOCASE').all().map((row) => this.#shown(row));
  }

  computer(id) {
    const row = this.db.prepare('SELECT * FROM rc_computer WHERE id = ?').get(String(id ?? ''));
    return row ? this.#shown(row) : null;
  }

  /**
   * One computer with its password, for the connection and nobody else. A
   * password the system can no longer decrypt — the keychain was reset — reads
   * as none, and the connection asks for it again.
   */
  secret(id) {
    const row = this.db.prepare('SELECT * FROM rc_computer WHERE id = ?').get(String(id ?? ''));
    if (!row) return null;
    let password = '';
    if (row.password) {
      try { password = this.secrets.decrypt(row.password); } catch { password = ''; }
    }
    return { ...this.#shown(row), password, fingerprint: row.fingerprint ?? '' };
  }

  /** Add a computer, or change the one whose id this carries. An empty password keeps the one there is. */
  save(input) {
    const clean = cleanComputer(input);
    const id = input?.id ? String(input.id) : null;
    const typed = typeof input?.password === 'string' && input.password !== '' ? this.secrets.encrypt(input.password) : null;
    if (id) {
      const existing = this.db.prepare('SELECT password, host, port, protocol, fingerprint FROM rc_computer WHERE id = ?').get(id);
      if (!existing) throw new Error('That computer is not here any more');
      const password = input?.forgetPassword === true ? '' : typed ?? existing.password;
      // The identity remembered is of what was at that address: somewhere else is somebody else.
      const moved = existing.host !== clean.host || existing.port !== clean.port || existing.protocol !== clean.protocol;
      this.db
        .prepare('UPDATE rc_computer SET name = ?, host = ?, port = ?, username = ?, password = ?, view_only = ?, protocol = ?, fingerprint = ?, share_clipboard = ? WHERE id = ?')
        .run(clean.name, clean.host, clean.port, clean.username, password, clean.viewOnly ? 1 : 0, clean.protocol, moved ? '' : existing.fingerprint, clean.shareClipboard ? 1 : 0, id);
      return this.computer(id);
    }
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM rc_computer').get().n;
    if (count >= MAX_COMPUTERS) throw new Error(`There are already ${MAX_COMPUTERS} computers. Remove one first.`);
    const fresh = crypto.randomUUID();
    this.db
      .prepare('INSERT INTO rc_computer (id, name, host, port, username, password, view_only, position, created_at, protocol, share_clipboard) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(fresh, clean.name, clean.host, clean.port, clean.username, typed ?? '', clean.viewOnly ? 1 : 0, count, Date.now(), clean.protocol, clean.shareClipboard ? 1 : 0);
    return this.computer(fresh);
  }

  /** The credentials that just worked, kept because somebody ticked "remember". */
  remember(id, { username, password }) {
    if (typeof username === 'string' && username) this.db.prepare('UPDATE rc_computer SET username = ? WHERE id = ?').run(username.trim().slice(0, 120), String(id));
    if (typeof password === 'string' && password) this.db.prepare('UPDATE rc_computer SET password = ? WHERE id = ?').run(this.secrets.encrypt(password), String(id));
  }

  /** The identity a Remote Desktop server showed, kept so a different one next time is noticed. */
  setFingerprint(id, fingerprint) {
    this.db.prepare('UPDATE rc_computer SET fingerprint = ? WHERE id = ?').run(String(fingerprint ?? '').slice(0, 200), String(id));
  }

  /** What runs on that computer, or '' to forget it. Anything else is not written. */
  setSystem(id, system) {
    const value = String(system ?? '');
    if (value !== '' && !SYSTEMS.includes(value)) return;
    this.db.prepare('UPDATE rc_computer SET system = ? WHERE id = ?').run(value, String(id));
  }

  setShareClipboard(id, on) {
    this.db.prepare('UPDATE rc_computer SET share_clipboard = ? WHERE id = ?').run(on ? 1 : 0, String(id));
  }

  /** A name somebody will know the computer by. Emptied, it goes back to being called by its address. */
  rename(id, name) {
    const row = this.db.prepare('SELECT host FROM rc_computer WHERE id = ?').get(String(id ?? ''));
    if (!row) return;
    this.db.prepare('UPDATE rc_computer SET name = ? WHERE id = ?').run(String(name ?? '').trim().slice(0, 120) || row.host, String(id));
  }

  /**
   * A computer that is only a session across the internet: it is in the list
   * while the session lasts, and must not be there the next time the app
   * starts — the port it names is gone with the session.
   */
  markTemporary(id) {
    const ids = this.#temporary();
    if (!ids.includes(String(id))) ids.push(String(id));
    this.db.prepare("INSERT INTO rc_meta (k, v) VALUES ('temporary', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(JSON.stringify(ids));
  }

  #temporary() {
    try {
      const list = JSON.parse(this.db.prepare("SELECT v FROM rc_meta WHERE k = 'temporary'").get()?.v ?? '[]');
      return Array.isArray(list) ? list.map(String) : [];
    } catch {
      return [];
    }
  }

  /** What was left by sessions that ended without saying so — the app was quit, or crashed. */
  clearTemporary() {
    for (const id of this.#temporary()) this.remove(id);
    this.db.prepare("DELETE FROM rc_meta WHERE k = 'temporary'").run();
  }

  used(id) {
    this.db.prepare('UPDATE rc_computer SET last_used = ? WHERE id = ?').run(Date.now(), String(id));
  }

  remove(id) {
    this.db.prepare('DELETE FROM rc_computer WHERE id = ?').run(String(id ?? ''));
  }
}

module.exports = { RcStore, cleanComputer, readAddress, PROTOCOLS, SYSTEMS };
