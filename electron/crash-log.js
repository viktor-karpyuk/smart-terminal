'use strict';
const fs = require('node:fs');
const path = require('node:path');

/** The log is cut back to its newer half past this, so a loop of errors cannot fill the disk. */
const MAX_BYTES = 1024 * 1024;

/**
 * Errors nobody caught in the main process, written down instead of lost.
 *
 * Without a handler, a throw in an IPC listener puts up Electron's modal "A
 * JavaScript error occurred" box over an app that then carries on in a state
 * nobody knows, and a rejected promise leaves a line on a console nobody reads.
 * Both go to `logs/main-errors.log` under the app's data folder, with the stack,
 * and the app keeps running: the error has already happened, and quitting would
 * take every session with it.
 */
function installCrashLog(dir, { stderr = process.stderr } = {}) {
  const file = path.join(dir, 'logs', 'main-errors.log');
  const write = (kind, error) => {
    const text = error instanceof Error ? error.stack || String(error) : String(error);
    const entry = `${new Date().toISOString()} ${kind}: ${text}\n`;
    try { stderr.write(entry); } catch { /* no console */ }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let size = 0;
      try { size = fs.statSync(file).size; } catch { /* not there yet */ }
      if (size > MAX_BYTES) {
        const kept = fs.readFileSync(file, 'utf8').slice(-MAX_BYTES / 2);
        fs.writeFileSync(file, kept.slice(kept.indexOf('\n') + 1));
      }
      fs.appendFileSync(file, entry);
    } catch {
      /* a log that cannot be written is not worth a second error */
    }
  };
  const onException = (error) => write('uncaught exception', error);
  const onRejection = (reason) => write('unhandled rejection', reason);
  process.on('uncaughtException', onException);
  process.on('unhandledRejection', onRejection);
  return {
    file,
    write,
    uninstall() {
      process.off('uncaughtException', onException);
      process.off('unhandledRejection', onRejection);
    },
  };
}

module.exports = { installCrashLog, MAX_BYTES };
