'use strict';

/*
 * Which session a tool is being asked for.
 *
 * Run as a process of its own, one per session, the session's MCP server was
 * told who it served through its environment. Run inside the app — one server
 * for every session, over HTTP — the same code serves many sessions at once,
 * so the answer travels with each request instead: the HTTP server runs the
 * request inside `identityStore.run(...)`, and everything it calls, however
 * asynchronously, reads the identity of the session that asked.
 */

const { AsyncLocalStorage } = require('node:async_hooks');

const identityStore = new AsyncLocalStorage();

/** The asking session: { sessionId, secret, bridge, busToken }. */
function identity() {
  const inside = identityStore.getStore();
  if (inside) return inside;
  return {
    sessionId: process.env.SMART_TERMINAL_SESSION_ID || '',
    secret: process.env.SMART_TERMINAL_SESSION_SECRET || '',
    bridge: process.env.SMART_TERMINAL_BRIDGE || '',
    busToken: process.env.SMART_TERMINAL_BUS_TOKEN || '',
  };
}

module.exports = { identity, identityStore };
