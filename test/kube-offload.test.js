'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kube = require('../electron/kube');

// A kubectl that answers every `get … -o json` with the same few pods.
function fakeKubectl() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kube-offload-'));
  const pods = {
    apiVersion: 'v1',
    kind: 'List',
    items: Array.from({ length: 3 }, (_, i) => ({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: `web-${i}`, namespace: 'shop', creationTimestamp: '2026-01-01T00:00:00Z' },
      spec: { containers: [{ name: 'web', image: 'web:1' }] },
      status: { phase: 'Running', containerStatuses: [{ name: 'web', ready: true, restartCount: i }] },
    })),
  };
  fs.writeFileSync(path.join(dir, 'pods.json'), JSON.stringify(pods));
  fs.writeFileSync(path.join(dir, 'kubectl'), `#!/bin/sh\ncat "${path.join(dir, 'pods.json')}"\n`, { mode: 0o755 });
  return dir;
}

test('a list read in the worker thread is the same answer as one read here', async (t) => {
  const dir = fakeKubectl();
  t.after(() => {
    kube.forgetEnvironment();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  kube.useEnvironment({ PATH: `${dir}:${process.env.PATH}` });
  const here = await kube.list({ kind: 'pods', context: 'test', namespace: 'shop' });
  const there = await kube.offload('list', { kind: 'pods', context: 'test', namespace: 'shop' });
  assert.equal(here.ok, true);
  assert.equal(here.rows.length, 3);
  // Ages are worked out from the clock; the rest must match exactly.
  const strip = (answer) => JSON.parse(JSON.stringify(answer, (key, value) => (key === 'age' ? undefined : value)));
  assert.deepEqual(strip(there), strip(here));
});

test('only the big reads go to the thread', async () => {
  await assert.rejects(kube.offload('remove', {}), /not a read/);
  assert.equal(kube.kubeWorkerPath('/A/app.asar/electron', '/'), '/A/app.asar.unpacked/electron/kube-worker.js');
});
