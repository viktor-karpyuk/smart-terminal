'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

/** Every accelerator the menu registers on a platform, with the items that hold it. */
function acceleratorsOn(platform) {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  const load = Module._load;
  let template = null;
  Object.defineProperty(process, 'platform', { value: platform });
  Module._load = (request, ...rest) =>
    request === 'electron'
      ? { Menu: { buildFromTemplate: (t) => (template = t), setApplicationMenu() {} }, app: { name: 'Smart Terminal' }, shell: {}, BrowserWindow: {}, dialog: {} }
      : load(request, ...rest);
  try {
    delete require.cache[require.resolve('../electron/menu.js')];
    require('../electron/menu.js').buildMenu(() => {}, () => {});
  } finally {
    Module._load = load;
    Object.defineProperty(process, 'platform', real);
  }
  const held = new Map();
  const walk = (items) => items.forEach((item) => {
    if (item.submenu) walk(item.submenu);
    if (item.accelerator) held.set(item.accelerator, [...(held.get(item.accelerator) ?? []), item.label ?? item.role]);
  });
  walk(template);
  return held;
}

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`no two menu items share a key on ${platform}`, () => {
    const clashes = [...acceleratorsOn(platform)].filter(([, items]) => new Set(items).size > 1);
    assert.deepStrictEqual(clashes, []);
  });
}

test('off macOS no app shortcut is a bare Ctrl+letter, which the terminal reads as the shell\'s', () => {
  for (const platform of ['linux', 'win32']) {
    const bare = [...acceleratorsOn(platform).keys()].filter((key) => /^(CmdOr)?Ctrl\+([A-Z]|Return)$/.test(key));
    assert.deepStrictEqual(bare, [], platform);
  }
});
