'use strict';

/*
 * Removing a big folder without stopping the app.
 *
 * A Code Reviewer copy is a whole clone — tens of thousands of files, more
 * with a build in it — and fs.rmSync of one held the main process for seconds:
 * every window froze while a finished pull request's copy was tidied away.
 *
 * Here the folder is first renamed into `<root>/.removing`, which is instant and
 * leaves its name free at once (a caller may clone into it again right after),
 * and the files are then deleted in the background, one folder at a time so
 * that a sweep of many copies does not flood the disk. A rename that cannot be
 * done (another volume, a missing root) falls back to deleting in place, as before.
 * What a quit leaves in `.removing` is deleted the first time that root is used again.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const BIN = '.removing';
const pending = [];
const known = new Set();
const sweptBins = new Set();
let draining = null;

/** Takes `dir` (inside `root`) out of the way now; its files go in the background. */
function removeLater(dir, root) {
  try {
    fs.lstatSync(dir);
  } catch {
    return; // nothing there; no bin is made for it
  }
  const bin = path.join(root, BIN);
  const inside = path.relative(bin, dir);
  // The bin itself, or something already in it, is only queued.
  if (!inside.startsWith('..') && !path.isAbsolute(inside)) {
    queue(dir);
    return;
  }
  try {
    fs.mkdirSync(bin, { recursive: true });
    const to = path.join(bin, `${path.basename(dir)}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`);
    fs.renameSync(dir, to);
    queue(to);
  } catch {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  sweepOnce(bin);
}

/** What an earlier run left half deleted, queued the first time its root is used. */
function sweepOnce(bin) {
  if (sweptBins.has(bin)) return;
  sweptBins.add(bin);
  let names = [];
  try {
    names = fs.readdirSync(bin);
  } catch {
    return;
  }
  for (const name of names) queue(path.join(bin, name));
}

function queue(target) {
  if (target && !known.has(target)) {
    known.add(target);
    pending.push(target);
  }
  if (!draining) draining = drain();
}

async function drain() {
  try {
    while (pending.length) {
      const target = pending.shift();
      try {
        await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        /* left for the next start, which sweeps the bin again */
      }
      known.delete(target);
    }
  } finally {
    draining = null;
  }
}

/** Resolves once everything queued so far is gone (for tests and for a quit that wants to wait). */
function settled() {
  return draining ?? Promise.resolve();
}

module.exports = { removeLater, settled, BIN };
