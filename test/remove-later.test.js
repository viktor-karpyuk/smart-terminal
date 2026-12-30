'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { removeLater, settled, BIN } = require('../electron/remove-later');

function tree(dir, files = 50) {
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  for (let i = 0; i < files; i += 1) fs.writeFileSync(path.join(dir, 'a', 'b', `f${i}.txt`), 'x');
}

test('the folder leaves its place at once and its files go in the background', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rml-'));
  const dir = path.join(root, 'demo-pr7');
  tree(dir);
  removeLater(dir, root);
  assert.ok(!fs.existsSync(dir), 'gone from its place before anything is awaited');
  // The name is free again at once: a new copy can be made there right away and is not touched.
  tree(dir, 3);
  await settled();
  assert.deepEqual(fs.readdirSync(path.join(root, BIN)), [], 'the moved copy was deleted');
  assert.equal(fs.readdirSync(path.join(dir, 'a', 'b')).length, 3, 'the new copy in the same place is still there');
  fs.rmSync(root, { recursive: true, force: true });
});

test('what an earlier run left half deleted goes the first time that root is used', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rml-'));
  tree(path.join(root, BIN, 'old-pr1-x'));
  tree(path.join(root, BIN, 'old-pr2-y'));
  const dir = path.join(root, 'demo-pr8');
  tree(dir);
  removeLater(dir, root);
  await settled();
  assert.deepEqual(fs.readdirSync(path.join(root, BIN)), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a folder that is not there is no error, and one that cannot be moved is deleted in place', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rml-'));
  assert.doesNotThrow(() => removeLater(path.join(root, 'never-made'), root));
  // A bin that cannot be made (a file is in its way): deleted where it is, as before.
  fs.writeFileSync(path.join(root, BIN), 'in the way');
  const dir = path.join(root, 'demo-pr9');
  tree(dir);
  removeLater(dir, root);
  assert.ok(!fs.existsSync(dir));
  await settled();
  fs.rmSync(root, { recursive: true, force: true });
});

test('a link is moved and deleted as a link: what it points at stays', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rml-'));
  const target = path.join(root, 'elsewhere');
  tree(target, 2);
  const link = path.join(root, 'link-pr3');
  fs.symlinkSync(target, link);
  removeLater(link, root);
  await settled();
  assert.ok(!fs.existsSync(link));
  assert.equal(fs.readdirSync(path.join(target, 'a', 'b')).length, 2);
  fs.rmSync(root, { recursive: true, force: true });
});
