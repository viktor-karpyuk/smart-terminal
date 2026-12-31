'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { menuTemplate } = require('../electron/menu');

const flat = (items) => items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flat(item.submenu) : [])]);
const labels = (menu) => menu.submenu.filter((i) => i.type !== 'separator').map((i) => i.label ?? i.role);

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`menu on ${platform}: the app menu comes first, with restart and quit`, () => {
    const template = menuTemplate({ send() {}, platform });
    assert.deepStrictEqual(template.map((m) => m.label ?? m.role), ['Smart Terminal', 'Edit', 'Session', 'Groups', 'Layout', 'View', 'Housekeeping', 'Window', 'help']);
    const first = labels(template[0]);
    assert.ok(first.includes('Settings…') && first.includes('Accounts…') && first.includes('Check for Updates…'));
    assert.ok(first.includes('Restart Smart Terminal'));
    assert.strictEqual(first.at(-1), 'Quit Smart Terminal');
  });

  test(`menu on ${platform}: no accelerator is taken twice`, () => {
    const seen = new Map();
    for (const item of flat(menuTemplate({ send() {}, platform }))) {
      if (!item.accelerator) continue;
      const key = item.accelerator.replace('CmdOrCtrl', platform === 'darwin' ? 'Cmd' : 'Ctrl');
      if (seen.has(key)) assert.strictEqual(seen.get(key), item.click?.toString(), `${key} is ${item.label} and another item`);
      seen.set(key, item.click?.toString());
    }
  });
}

test('menu: the window items call what main gave them', () => {
  const called = [];
  const ops = Object.fromEntries(['restart', 'reloadWindow', 'closeWindow', 'closeOtherWindows', 'closeAllWindows'].map((n) => [n, () => called.push(n)]));
  const items = flat(menuTemplate({ send() {}, ops, platform: 'darwin' }));
  for (const label of ['Restart Smart Terminal', 'Reload Window', 'Close Window', 'Close Other Windows', 'Close All Windows']) items.find((i) => i.label === label).click();
  assert.deepStrictEqual(called, ['restart', 'reloadWindow', 'closeWindow', 'closeOtherWindows', 'closeAllWindows']);
  const window = menuTemplate({ send() {}, platform: 'darwin' }).find((m) => m.label === 'Window');
  assert.strictEqual(window.role, 'window');
  assert.ok(labels(window).includes('New Window') && labels(window).includes('Reopen Closed Window'));
});

test('menu: session items send their action to the window in front', () => {
  const sent = [];
  const items = flat(menuTemplate({ send: (channel, payload) => sent.push([channel, payload.id]), platform: 'linux' }));
  items.find((i) => i.label === 'Close Session').click();
  items.find((i) => i.label === 'Settings…').click();
  assert.deepStrictEqual(sent, [['menu:action', 'close'], ['menu:action', 'appearance']]);
});
