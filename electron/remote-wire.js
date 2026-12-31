'use strict';

/**
 * What crosses a control link, both ways: values as the app's IPC carries them
 * (structured clone), turned into JSON and back. Bytes, dates, maps, sets,
 * errors and undefined survive the trip; functions and the like never cross
 * IPC either, so they are not missed.
 *
 * And which channels a window on another computer may use there: some only
 * ever act where the person is (their screen, their clipboard, their browser),
 * and some never act from somewhere else at all (updates, quitting, pairing,
 * letting itself be controlled, sending work, moving a setup and its secrets).
 */

const TAG = '$st';

function encode(value, depth = 0) {
  if (depth > 64) return null;
  if (value === undefined) return { [TAG]: 'u' };
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : { [TAG]: 'n', v: String(value) };
  if (typeof value === 'bigint') return { [TAG]: 'big', v: value.toString() };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { [TAG]: 'b', v: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  if (value instanceof ArrayBuffer) return { [TAG]: 'ab', v: Buffer.from(value).toString('base64') };
  if (value instanceof Date) return { [TAG]: 'd', v: value.toISOString() };
  if (value instanceof Map) return { [TAG]: 'm', v: [...value].map(([k, x]) => [encode(k, depth + 1), encode(x, depth + 1)]) };
  if (value instanceof Set) return { [TAG]: 's', v: [...value].map((x) => encode(x, depth + 1)) };
  if (value instanceof Error) return { [TAG]: 'e', message: value.message, name: value.name };
  if (Array.isArray(value)) return value.map((x) => encode(x, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(value)) {
      if (typeof x === 'function' || typeof x === 'symbol') continue;
      out[k] = encode(x, depth + 1);
    }
    // An object of the app's own that happens to use the tag is kept apart from ours.
    return Object.prototype.hasOwnProperty.call(out, TAG) ? { [TAG]: 'o', v: out } : out;
  }
  return null;
}

function decode(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decode);
  const tag = value[TAG];
  if (typeof tag === 'string') {
    switch (tag) {
      case 'u': return undefined;
      case 'n': return Number(value.v);
      case 'big': return BigInt(value.v);
      case 'b': return new Uint8Array(Buffer.from(value.v, 'base64'));
      case 'ab': { const b = Buffer.from(value.v, 'base64'); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
      case 'd': return new Date(value.v);
      case 'm': return new Map(value.v.map(([k, x]) => [decode(k), decode(x)]));
      case 's': return new Set(value.v.map(decode));
      case 'e': return Object.assign(new Error(value.message), { name: value.name });
      case 'o': return Object.fromEntries(Object.entries(value.v).map(([k, x]) => [k, decode(x)]));
      default: break;
    }
  }
  const out = {};
  for (const [k, x] of Object.entries(value)) out[k] = decode(x);
  return out;
}

/** Done in the window on the person's own computer, never sent to the other. */
const HERE = new Set([
  'system:open-external',
  'system:save-image',
  'system:save-text',
  'app:set-badge',
  'window:focus',
  // A panel's document is staged where its frame loads it: in this window, here. It came from over there.
  'extensions:stage-panel',
]);

/**
 * Never acted on from another computer: refused by the computer controlled,
 * whatever the window asks, and answered with nothing in the window.
 */
const NEVER = new Set([
  // The app itself: its versions, its windows, quitting it.
  'updates:state', 'updates:check', 'updates:download', 'updates:install', 'updates:skip', 'updates:configure', 'updates:cancel', 'updates:open-log',
  'window:new', 'window:reopen', 'window:open-ide', 'window:return-ide',
  'system:unsaved', 'system:saved-all', 'system:groups',
  // Who this computer lets in, and what it lets them do: only ever from in front of it.
  'computers:call', 'remote:call', 'rc:call', 'org:call',
  // A window of another computer opened from here: never a chain through this one.
  'remote-machine:invoke', 'remote-machine:send', 'remote-machine:call',
  // Moving a setup carries secrets; sending work has its own door and rules.
  'setup:apply', 'setup:export', 'setup:inventory', 'setup:pick', 'setup:unlock', 'setup:forget',
  'remote-work:call',
  // Signing in to services opens a browser on that computer for nobody to see.
  'kubrik:call', 'timelogbook:call',
  // A native folder picker there would open on a screen nobody is looking at.
  'system:pick-directory', 'project:pick',
]);

/**
 * Whole families, so a channel added to them later is covered before anybody
 * remembers to list it: the app's own updates, and moving a setup, which seals
 * every token, password and key of a computer, uploads it, or writes ~/.ssh.
 */
const NEVER_PREFIXES = ['updates:', 'setup:'];

/** Whether a channel is never acted on from another computer. */
const never = (channel) => NEVER.has(channel) || NEVER_PREFIXES.some((prefix) => String(channel).startsWith(prefix));

module.exports = { encode, decode, HERE, NEVER, never };
