'use strict';

/**
 * Where the big reads of a cluster are answered: kubectl is run from here, and
 * its JSON — tens of megabytes for every pod of a large cluster — is parsed and
 * shaped here, so the main thread only receives the rows (see `offload` in kube.js).
 */

const { parentPort } = require('node:worker_threads');
const kube = require('./kube');

parentPort.on('message', async ({ id, name, args, env }) => {
  try {
    if (!kube.OFFLOADED.has(name)) throw new Error('That is not a question this thread answers');
    // The PATH the main process already worked out: no second login shell to find kubectl.
    if (env) kube.useEnvironment(env);
    const value = await kube[name](args ?? {});
    parentPort.postMessage({ id, value });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
  }
});
