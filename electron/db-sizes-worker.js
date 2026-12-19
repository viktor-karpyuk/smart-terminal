'use strict';
/**
 * What each table of the app's database really weighs, read off a worker thread.
 *
 * The main process used to work this out itself by summing the length of every
 * value of every column of every table — a read of the whole file, synchronous,
 * on the thread that draws nothing but answers everything. On a 1.6 GB database
 * that held the app still for seconds each time Storage was opened.
 *
 * Here it is SQLite's own `dbstat`, which counts pages rather than reading
 * values: the size each table takes on disk, its indexes apart, and the rows it
 * holds. The file is opened read-only; nothing here can change it.
 */
const { parentPort } = require('node:worker_threads');
const { tableSizes } = require('./db-sizes');

parentPort.on('message', (request) => {
  if (request?.type !== 'sizes') return;
  try {
    parentPort.postMessage({ id: request.id, ok: true, tables: tableSizes(request.file) });
  } catch (error) {
    parentPort.postMessage({ id: request.id, ok: false, error: String(error?.message ?? error) });
  }
});
