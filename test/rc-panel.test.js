'use strict';

/**
 * The parts of the Remote Control panel that decide something, lifted out of
 * the page and run on their own: which key a key press is to the other
 * computer, which buttons are held, and where on its screen the pointer is.
 *
 * The panel is one script in one file with no modules, by design — so the
 * functions are cut out of its source by name. A function that is renamed or
 * removed fails here, loudly, rather than passing by testing nothing.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'extensions', 'remote-control', 'panel.html'), 'utf8');
const script = /<script>([\s\S]*)<\/script>/.exec(source)[1];

function cut(name) {
  const found = new RegExp(`\\n  function ${name}\\([\\s\\S]*?\\n  }\\n`).exec(script);
  assert.ok(found, `the panel still has a function called ${name}`);
  return found[0];
}
function value(name) {
  const found = new RegExp(`\\n  var ${name} = [\\s\\S]*?;\\n`).exec(script);
  assert.ok(found, `the panel still has ${name}`);
  return found[0];
}

test('the whole page is one script that parses, and it asks only for what the app offers', () => {
  assert.doesNotThrow(() => new Function(script));
  const { allowed } = require('../.test-build/lib/extensionHost.js');
  const asked = new Set([...script.matchAll(/\bcall\('([a-z]+)'/gi)].map((found) => found[1]));
  assert.ok(asked.size >= 8, 'the calls were found');
  for (const name of asked) assert.equal(allowed(`rc.${name}`), true, `rc.${name} is a call the app knows`);
});

const keyAction = new Function(`${value('KEYSYMS')}${value('MODIFIERS')}${cut('charKeysym')}${cut('keyAction')}; return keyAction;`)();
const key = (event, mac = false) => keyAction({ altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...event }, mac);

test('a key press is the key the other computer should see', () => {
  assert.deepEqual(key({ key: 'a', code: 'KeyA' }), { keysym: 0x61, dropAlt: false });
  assert.deepEqual(key({ key: 'A', code: 'KeyA', shiftKey: true }), { keysym: 0x41, dropAlt: false });
  assert.deepEqual(key({ key: 'ñ', code: 'Semicolon' }), { keysym: 0xf1, dropAlt: false });
  assert.deepEqual(key({ key: '€', code: 'KeyE' }), { keysym: 0x010020ac, dropAlt: false });
  assert.deepEqual(key({ key: ' ', code: 'Space' }), { keysym: 0x20, dropAlt: false });
  assert.equal(key({ key: 'Enter', code: 'Enter' }).keysym, 0xff0d);
  assert.equal(key({ key: 'ArrowLeft', code: 'ArrowLeft' }).keysym, 0xff51);
  assert.equal(key({ key: 'F12', code: 'F12' }).keysym, 0xffc9);
  assert.equal(key({ key: 'Delete', code: 'Delete' }).keysym, 0xffff);
  // Left and right of each modifier are different keys; Command is the other computer's Command, or its Windows key.
  assert.equal(key({ key: 'Shift', code: 'ShiftLeft' }).keysym, 0xffe1);
  assert.equal(key({ key: 'Shift', code: 'ShiftRight' }).keysym, 0xffe2);
  assert.equal(key({ key: 'Control', code: 'ControlLeft' }).keysym, 0xffe3);
  assert.equal(key({ key: 'Alt', code: 'AltRight' }).keysym, 0xffea);
  assert.equal(key({ key: 'Meta', code: 'MetaLeft' }).keysym, 0xffeb);
  // With Control or Command held, the letter is still the letter.
  assert.equal(key({ key: 'c', code: 'KeyC', metaKey: true }, true).keysym, 0x63);
});

test('a key that is not one yet, or not one at all, sends nothing', () => {
  assert.equal(key({ key: 'Dead', code: 'BracketLeft' }), null);
  assert.equal(key({ key: 'Unidentified', code: '' }), null);
  assert.equal(key({ key: '', code: '' }), null);
  assert.equal(key({ key: 'MediaPlayPause', code: 'MediaPlayPause' }), null);
});

test("on a Mac, Option typing a plain character is that character; Option held as Alt is Alt and the key", () => {
  // A Spanish keyboard: Option+2 is @. It is sent as @, with Option let go, so it arrives as @ whatever the other keyboard is.
  assert.deepEqual(key({ key: '@', code: 'Digit2', altKey: true }, true), { keysym: 0x40, dropAlt: true });
  assert.deepEqual(key({ key: '{', code: 'Quote', altKey: true }, true), { keysym: 0x7b, dropAlt: true });
  // Option+F comes out as ƒ, which nobody meant to type: it was Alt+F.
  assert.deepEqual(key({ key: 'ƒ', code: 'KeyF', altKey: true }, true), { keysym: 0x66, dropAlt: false });
  assert.deepEqual(key({ key: '™', code: 'Digit2', altKey: true }, true), { keysym: 0x32, dropAlt: false });
  // Anywhere else Alt does not change what a key types, and nothing is rewritten.
  assert.deepEqual(key({ key: 'f', code: 'KeyF', altKey: true }, false), { keysym: 0x66, dropAlt: false });
  assert.deepEqual(key({ key: '@', code: 'Digit2', altKey: true }, false), { keysym: 0x40, dropAlt: false });
});

const buttonMask = new Function(`${cut('buttonMask')}; return buttonMask;`)();
const screenPoint = new Function(`${cut('screenPoint')}; return screenPoint;`)();
const fitSize = new Function(`${cut('fitSize')}; return fitSize;`)();

test("the browser's right button is the protocol's third, and its middle the second", () => {
  assert.equal(buttonMask(0), 0);
  assert.equal(buttonMask(1), 1);
  assert.equal(buttonMask(2), 4);
  assert.equal(buttonMask(4), 2);
  assert.equal(buttonMask(7), 7);
});

test('a place on the canvas is a place on the other screen, however small the canvas is drawn', () => {
  const rect = { left: 100, top: 50, width: 960, height: 540 };
  assert.deepEqual(screenPoint(100, 50, rect, 1920, 1080), { x: 0, y: 0 });
  assert.deepEqual(screenPoint(580, 320, rect, 1920, 1080), { x: 960, y: 540 });
  assert.deepEqual(screenPoint(5000, 5000, rect, 1920, 1080), { x: 1919, y: 1079 }, 'dragged off the edge is the edge');
  assert.deepEqual(screenPoint(0, 0, rect, 1920, 1080), { x: 0, y: 0 });
  assert.deepEqual(screenPoint(10, 10, { left: 0, top: 0, width: 0, height: 0 }, 1920, 1080), { x: 0, y: 0 });
});

test('a screen is drawn to fit, to fill, or pixel for pixel', () => {
  assert.deepEqual(fitSize(1920, 1080, 960, 800, 'fit'), { width: 960, height: 540 });
  assert.deepEqual(fitSize(1920, 1080, 3000, 540, 'fit'), { width: 960, height: 540 });
  assert.deepEqual(fitSize(800, 600, 3000, 2000, 'fit'), { width: 800, height: 600 }, 'never larger than it is');
  assert.deepEqual(fitSize(800, 600, 1600, 2000, 'fill'), { width: 1600, height: 1200 }, 'unless asked to fill');
  assert.deepEqual(fitSize(1920, 1080, 960, 800, 'fill'), { width: 960, height: 540 });
  assert.deepEqual(fitSize(1920, 1080, 300, 200, 'real'), { width: 1920, height: 1080 });
  assert.deepEqual(fitSize(800, 600, 0, 0, 'fit'), { width: 800, height: 600 });
});

const wheelSteps = new Function(`${cut('wheelSteps')}; return wheelSteps;`)();

test("a trackpad's pixels are counted into wheel notches, and what is left over is kept", () => {
  assert.deepEqual(wheelSteps(0, 120, 0), { steps: 3, left: 0 });
  assert.deepEqual(wheelSteps(0, 10, 0), { steps: 0, left: 0.25 });
  assert.deepEqual(wheelSteps(0.75, 10, 0), { steps: 1, left: 0 });
  assert.deepEqual(wheelSteps(0, -50, 0), { steps: -1, left: -0.25 });
  assert.deepEqual(wheelSteps(0, 3, 1), { steps: 3, left: 0 }, 'a mouse that counts in lines');
  assert.deepEqual(wheelSteps(0, 100000, 0), { steps: 10, left: 0 }, 'a flick is not three hundred lines');
});

const ago = new Function(`${cut('ago')}; return ago;`)();
const matches = new Function(`${cut('matches')}; return matches;`)();
const guessProtocol = new Function(`${cut('guessProtocol')}; return guessProtocol;`)();

test('when a computer was last used is said in the fewest words', () => {
  const now = 1_000_000_000_000;
  assert.equal(ago(0, now), 'Never connected');
  assert.equal(ago(now - 30_000, now), 'Just now');
  assert.equal(ago(now - 5 * 60_000, now), '5 min ago');
  assert.equal(ago(now - 60 * 60_000, now), '1 hour ago');
  assert.equal(ago(now - 3 * 24 * 3600_000, now), '3 days ago');
  assert.equal(ago(now - 70 * 24 * 3600_000, now), '2 months ago');
  assert.equal(ago(now - 800 * 24 * 3600_000, now), 'Over a year ago');
});

test('a search finds a computer by any of what it is', () => {
  const linux = { name: 'Linux box', host: '192.168.1.99', username: 'ana', protocol: 'rdp' };
  assert.equal(matches(linux, ''), true);
  assert.equal(matches(linux, 'LINUX'), true);
  assert.equal(matches(linux, '1.99 rdp'), true);
  assert.equal(matches(linux, 'remote desktop'), true);
  assert.equal(matches(linux, 'vnc'), false);
  assert.equal(matches(linux, 'linux mac'), false);
});

test('an address that names its protocol chooses it', () => {
  assert.equal(guessProtocol('rdp://10.0.0.4', ''), 'rdp');
  assert.equal(guessProtocol('VNC://studio.local', ''), 'vnc');
  assert.equal(guessProtocol('10.0.0.4:3389', ''), 'rdp');
  assert.equal(guessProtocol('10.0.0.4', '5901'), 'vnc');
  assert.equal(guessProtocol('10.0.0.4', ''), '');
  assert.equal(guessProtocol('10.0.0.4', '22'), '');
});
