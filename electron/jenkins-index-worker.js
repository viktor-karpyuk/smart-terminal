'use strict';

/**
 * Where consoles are made ready for the search index: stripped, redacted, cut
 * to their errors and their end, and signed. Text in, text out; the index
 * itself is written by the main thread (see IndexThread in jenkins-extras.js).
 */

const { parentPort } = require('node:worker_threads');
const { prepareConsole } = require('./jenkins-extras');

parentPort.on('message', ({ id, text, signature }) => {
  try {
    const { text: kept, full, sig } = prepareConsole(text, { signature });
    parentPort.postMessage({ id, value: { text: kept, full, sig: sig ?? null } });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
  }
});
