'use strict';

/**
 * The setup file: everything it takes to make another computer yours, sealed
 * with a passphrase.
 *
 * What the app keeps secret — a forge token, a Jenkins token, a database
 * password — it keeps under the operating system's keychain, and that is
 * exactly what cannot travel: the key lives in the machine. So a setup file
 * carries those in the clear *inside* an envelope that only a passphrase
 * opens. scrypt turns the passphrase into the key, AES-256-GCM seals the
 * whole payload, and the header that says how it was sealed is authenticated
 * with it, so a file whose parameters were edited does not open at all.
 *
 * Nothing here knows about Electron, the database or the disk beyond what it
 * is handed: it is the envelope and the paths, and it is tested as such.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const zlib = require('node:zlib');

const FORMAT = 'smart-terminal-setup';
const VERSION = 1;
/** A setup file is settings and a few keys. Anything bigger is not one. */
const MAX_FILE_BYTES = 24 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MIN_PASSPHRASE = 8;

/** 2^15 with r=8 is 32 MB and about a tenth of a second: slow for a guesser, unnoticeable once. */
const KDF = { name: 'scrypt', N: 1 << 15, r: 8, p: 1 };
/** What a file may ask of this machine. A file naming more is refused, not obeyed. */
const KDF_LIMITS = { minN: 1 << 14, maxN: 1 << 20, maxR: 16, maxP: 4 };

class SetupError extends Error {}

function deriveKey(passphrase, salt, { N, r, p }) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(passphrase).normalize('NFKC'), salt, 32, { N, r, p, maxmem: 256 * N * r + (1 << 20) }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/** The header, in one fixed order, as the bytes the seal vouches for. */
function headerBytes(header) {
  return Buffer.from(
    JSON.stringify([header.format, header.version, header.createdAt, header.app, header.platform, header.kdf.name, header.kdf.N, header.kdf.r, header.kdf.p, header.kdf.salt, header.cipher.name, header.cipher.iv]),
    'utf8',
  );
}

function checkPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new SetupError(`The passphrase needs at least ${MIN_PASSPHRASE} characters.`);
  }
}

/**
 * Seal a payload. Answers with the text of the file.
 *
 * @param {object} payload what `collect` gathered
 * @param {string} passphrase
 * @param {{ app?: string, platform?: string, now?: () => Date }} about
 */
async function seal(payload, passphrase, { app = '', platform = process.platform, now = () => new Date() } = {}) {
  checkPassphrase(passphrase);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = {
    format: FORMAT,
    version: VERSION,
    createdAt: now().toISOString(),
    app: String(app),
    platform: String(platform),
    kdf: { ...KDF, salt: salt.toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64') },
  };
  const key = await deriveKey(passphrase, salt, KDF);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(headerBytes(header));
  const plain = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  header.cipher.tag = cipher.getAuthTag().toString('base64');
  return `${JSON.stringify({ ...header, data: data.toString('base64') })}\n`;
}

/**
 * Read the outside of a file: that it is a setup file, and one this version
 * can open. Decrypts nothing. Throws a sentence when it is not.
 */
function readHeader(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_FILE_BYTES) throw new SetupError('That file is too big to be a setup file.');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SetupError('That is not a setup file.');
  }
  if (!parsed || typeof parsed !== 'object' || parsed.format !== FORMAT) throw new SetupError('That is not a setup file.');
  if (parsed.version !== VERSION) throw new SetupError('That setup file was made by a newer Smart Terminal. Update this one first.');
  const kdf = parsed.kdf ?? {};
  const cipher = parsed.cipher ?? {};
  const whole = (value) => Number.isInteger(value) && value > 0;
  const sound =
    kdf.name === 'scrypt' &&
    whole(kdf.N) && kdf.N >= KDF_LIMITS.minN && kdf.N <= KDF_LIMITS.maxN && (kdf.N & (kdf.N - 1)) === 0 &&
    whole(kdf.r) && kdf.r <= KDF_LIMITS.maxR &&
    whole(kdf.p) && kdf.p <= KDF_LIMITS.maxP &&
    typeof kdf.salt === 'string' &&
    cipher.name === 'aes-256-gcm' && typeof cipher.iv === 'string' && typeof cipher.tag === 'string' &&
    typeof parsed.data === 'string';
  if (!sound) throw new SetupError('That setup file is damaged.');
  return {
    format: parsed.format,
    version: parsed.version,
    createdAt: String(parsed.createdAt ?? ''),
    app: String(parsed.app ?? ''),
    platform: String(parsed.platform ?? ''),
    kdf: { name: kdf.name, N: kdf.N, r: kdf.r, p: kdf.p, salt: kdf.salt },
    cipher: { name: cipher.name, iv: cipher.iv, tag: cipher.tag },
    data: parsed.data,
  };
}

/** Open a file with its passphrase. A wrong passphrase and a tampered file are the same answer: it does not open. */
async function open(text, passphrase) {
  const header = readHeader(text);
  if (typeof passphrase !== 'string' || !passphrase) throw new SetupError('Type the passphrase this file was saved with.');
  const key = await deriveKey(passphrase, Buffer.from(header.kdf.salt, 'base64'), header.kdf);
  let plain;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(header.cipher.iv, 'base64'));
    decipher.setAAD(headerBytes(header));
    decipher.setAuthTag(Buffer.from(header.cipher.tag, 'base64'));
    plain = Buffer.concat([decipher.update(Buffer.from(header.data, 'base64')), decipher.final()]);
  } catch {
    throw new SetupError('That passphrase does not open this file.');
  }
  let payload;
  try {
    payload = JSON.parse(zlib.gunzipSync(plain, { maxOutputLength: MAX_PAYLOAD_BYTES }).toString('utf8'));
  } catch {
    throw new SetupError('That setup file is damaged.');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new SetupError('That setup file is damaged.');
  return { header: { createdAt: header.createdAt, app: header.app, platform: header.platform }, payload };
}

/* ---------- paths that mean the same thing on another computer ---------- */

/**
 * A path as it travels: under the home folder it becomes `~/…` with forward
 * slashes, so `/Users/ana/dev/x` on a Mac is `/home/ana/dev/x` on Linux.
 * Anything outside home stays as it is — and is treated with suspicion on the
 * way back in.
 */
function toPortable(file, home) {
  const text = String(file ?? '');
  if (!text || !home) return text;
  const from = path.resolve(home);
  const full = path.resolve(text);
  if (full === from) return '~';
  if (full.startsWith(`${from}${path.sep}`)) return `~/${full.slice(from.length + 1).split(path.sep).join('/')}`;
  return text;
}

/** Whether a travelling path lies inside the home folder — and stays there: no `..` walks out of it. */
function isHomePath(portable) {
  const text = String(portable ?? '');
  if (text === '~') return true;
  if (!text.startsWith('~/')) return false;
  const parts = text.slice(2).split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..' && !part.includes('\0') && !part.includes('\\'));
}

/** Where macOS keeps each account's Claude folder, and where the same thing goes on a system with no `~/Library`. */
const MAC_ACCOUNTS = '~/Library/Application Support/AICodeReviewer/accounts/';
const OTHER_ACCOUNTS = '~/.config/claude-accounts/';

/** The travelling path, made real here. A path that is not under home comes back untouched. */
function fromPortable(portable, home, platform = process.platform) {
  let text = String(portable ?? '');
  if (!text) return text;
  if (platform !== 'darwin' && text.startsWith(MAC_ACCOUNTS)) text = `${OTHER_ACCOUNTS}${text.slice(MAC_ACCOUNTS.length)}`;
  if (text === '~') return home;
  if (isHomePath(text)) return path.join(home, ...text.slice(2).split('/'));
  return text;
}

module.exports = { FORMAT, VERSION, MIN_PASSPHRASE, MAX_FILE_BYTES, SetupError, seal, open, readHeader, toPortable, fromPortable, isHomePath };
