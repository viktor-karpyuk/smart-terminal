'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { prepareConsole, indexWorkerPath } = require('../electron/jenkins-extras');

function inThread(text, signature) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '..', 'electron', 'jenkins-index-worker.js'));
    worker.once('message', (m) => {
      void worker.terminate();
      if (m.error) reject(new Error(m.error));
      else resolve(m.value);
    });
    worker.once('error', reject);
    worker.postMessage({ id: 1, text, signature });
  });
}

test('the index thread prepares a console exactly as the main thread would', async () => {
  const noise = Array.from({ length: 20_000 }, (_, i) => `[INFO] step ${i} at /var/lib/jenkins/w/${i}`).join('\n');
  const text = `${noise}\nERROR: could not connect to db:5432 after 3 tries\npassword=hunter2hunter2\n${noise}\nFinished: FAILURE\n`;
  const here = prepareConsole(text, { signature: true });
  const there = await inThread(text, true);
  assert.equal(there.text, here.text);
  assert.equal(there.full, here.full);
  assert.deepEqual(there.sig, here.sig);
  assert.equal(here.full, false);
  assert.ok(here.sig);
});

test('in a packaged app the thread is loaded from the unpacked folder', () => {
  assert.equal(indexWorkerPath('/A/app.asar/electron', '/'), '/A/app.asar.unpacked/electron/jenkins-index-worker.js');
});
