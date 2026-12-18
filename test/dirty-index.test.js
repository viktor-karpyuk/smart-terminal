'use strict';
const test = require('node:test');
const assert = require('node:assert');

test('the unsaved index counts each buffer at its path and every folder above it, once per buffers object', async () => {
  const { dirtyIndex, dirtyUnder } = await import('../src/lib/dirtyIndex.ts');
  const buffers = {
    '/r/a/x.ts': { text: '1', savedText: '0' },
    '/r/a/b/y.ts': { text: '1', savedText: '0' },
    '/r/c/z.ts': { text: 'same', savedText: 'same' },
  };
  assert.equal(dirtyUnder(buffers, '/r'), 2);
  assert.equal(dirtyUnder(buffers, '/r/a'), 2);
  assert.equal(dirtyUnder(buffers, '/r/a/b'), 1);
  assert.equal(dirtyUnder(buffers, '/r/a/x.ts'), 1);
  assert.equal(dirtyUnder(buffers, '/r/c'), 0);
  assert.equal(dirtyUnder(buffers, '/r/a/'), 2);
  // a sibling whose name only starts the same is not under it
  assert.equal(dirtyUnder({ '/r/ab/q.ts': { text: '1', savedText: '0' } }, '/r/a'), 0);
  assert.strictEqual(dirtyIndex(buffers), dirtyIndex(buffers));
});
