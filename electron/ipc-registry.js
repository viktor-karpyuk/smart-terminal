'use strict';

/**
 * What the app's main process answers, by channel, so a window on another of
 * the person's computers can be answered by the very same code (remote-host.js).
 *
 * Installed on ipcMain before anything registers: every handle() and on() is
 * kept here as well as given to Electron, which goes on doing exactly what it
 * did. Nothing is changed for the app's own windows.
 */

const handlers = new Map();
const listeners = new Map();
let installed = false;

function install(ipcMain) {
  if (installed) return;
  installed = true;
  const handle = ipcMain.handle.bind(ipcMain);
  const removeHandler = ipcMain.removeHandler.bind(ipcMain);
  const on = ipcMain.on.bind(ipcMain);
  const off = ipcMain.removeListener.bind(ipcMain);
  ipcMain.handle = (channel, fn) => {
    handlers.set(channel, fn);
    return handle(channel, fn);
  };
  ipcMain.removeHandler = (channel) => {
    handlers.delete(channel);
    return removeHandler(channel);
  };
  ipcMain.on = (channel, fn) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(fn);
    return on(channel, fn);
  };
  ipcMain.removeListener = (channel, fn) => {
    listeners.get(channel)?.delete(fn);
    return off(channel, fn);
  };
  ipcMain.off = ipcMain.removeListener;
}

/** Answer an invoke as the app would: the handler's value, or its error thrown. */
async function invoke(channel, event, args) {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`Nothing answers ${channel} here.`);
  return fn(event, ...args);
}

/** Deliver a send as the app would: to every listener, none waited for. */
function emit(channel, event, args) {
  const set = listeners.get(channel);
  if (!set?.size) return false;
  for (const fn of set) {
    try {
      fn(event, ...args);
    } catch (error) {
      console.error(`[remote] ${channel}:`, error);
    }
  }
  return true;
}

const has = (channel) => handlers.has(channel) || listeners.has(channel);

module.exports = { install, invoke, emit, has, handlers, listeners };
