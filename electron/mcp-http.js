'use strict';

/*
 * The sessions' MCP server, inside the app, over HTTP: one for every session.
 *
 * It used to be a process per Claude session — Electron's binary run as node,
 * some forty megabytes each, eleven of them with eleven sessions open — whose
 * only job was to carry each tool call across the app's socket. Now the
 * session's Claude connects to this, on 127.0.0.1, with its own session id and
 * secret in the Authorization header; the same SessionServer answers, inside
 * `identityStore.run`, so every tool knows which session asked exactly as it
 * did when the identity came from the process's environment.
 *
 * MCP's Streamable HTTP, the part a client needs: POST /mcp with JSON-RPC,
 * answered as JSON; GET /mcp for the stream a list_changed notification goes
 * down; DELETE /mcp when the client is done. Nothing listens beyond loopback,
 * and nothing is answered without a secret only that session was given.
 */

const http = require('node:http');
const { identityStore } = require('./mcp-identity');
const { SessionServer } = require('./session-mcp');

const MAX_BODY = 4 * 1024 * 1024;

class McpHttp {
  /**
   * @param {object} deps
   * @param {string} deps.bridge                         the app's socket the tools reach it through
   * @param {(id: string, secret: string) => boolean} deps.verify  whether a secret is that session's
   * @param {() => object[]} [deps.sources]              the tools' parts; the real ones by default
   */
  constructor({ bridge, verify, sources = null }) {
    this.bridge = bridge;
    this.verify = verify;
    this.sources = sources;
    /** By session id: its SessionServer, the replies it is waiting to send, and its notification streams. */
    this.sessions = new Map();
    this.server = null;
    this.port = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this.#serve(req, res).catch((error) => {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(error?.message ?? error) } }));
        });
      });
      // Long-running tool calls (a dialog a person answers) must not be cut off by the server's own timeouts.
      this.server.requestTimeout = 0;
      this.server.headersTimeout = 60_000;
      this.server.keepAliveTimeout = 65_000;
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  url() {
    return this.port ? `http://127.0.0.1:${this.port}/mcp` : null;
  }

  /** A session has ended: its server stops polling, its streams close. */
  forget(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    if (entry.server.timer) clearInterval(entry.server.timer);
    for (const stream of entry.streams) stream.end();
    this.sessions.delete(sessionId);
  }

  stop() {
    for (const id of [...this.sessions.keys()]) this.forget(id);
    this.server?.close();
    this.server = null;
  }

  #identify(req) {
    const header = String(req.headers.authorization ?? '');
    const match = /^Bearer\s+([\w-]+):([\w-]+)$/.exec(header);
    if (!match) return null;
    const [, sessionId, secret] = match;
    return this.verify(sessionId, secret) ? { sessionId, secret } : null;
  }

  #entry(sessionId) {
    let entry = this.sessions.get(sessionId);
    if (entry) return entry;
    const waiting = new Map();
    const streams = new Set();
    const write = (message) => {
      // A reply goes to the request waiting for it; anything else — a notification — down the open streams.
      if (message && message.id !== undefined && message.id !== null && waiting.has(message.id)) {
        const resolve = waiting.get(message.id);
        waiting.delete(message.id);
        resolve(message);
        return;
      }
      for (const stream of streams) stream.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    };
    const server = new SessionServer({ write, ...(this.sources ? { sources: this.sources() } : {}) });
    entry = { server, waiting, streams };
    this.sessions.set(sessionId, entry);
    return entry;
  }

  async #serve(req, res) {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    const who = this.#identify(req);
    if (!who) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Not a Smart Terminal session.' } }));
      return;
    }
    const context = { sessionId: who.sessionId, secret: who.secret, bridge: this.bridge, busToken: '' };

    if (req.method === 'DELETE') {
      this.forget(who.sessionId);
      res.writeHead(200).end();
      return;
    }

    if (req.method === 'GET') {
      // The stream a list_changed notification is sent down.
      const entry = this.#entry(who.sessionId);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': open\n\n');
      entry.streams.add(res);
      req.on('close', () => entry.streams.delete(res));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST, DELETE' }).end();
      return;
    }

    const body = await readBody(req);
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const entry = this.#entry(who.sessionId);
    const answers = await identityStore.run(context, () =>
      Promise.all(
        messages.map((message) => {
          const isRequest = message && message.id !== undefined && message.id !== null && typeof message.method === 'string';
          if (!isRequest) {
            // A notification or a client's reply: taken, nothing to say back.
            void Promise.resolve(entry.server.handle(message ?? {})).catch(() => {});
            return Promise.resolve(null);
          }
          const answered = new Promise((resolve) => entry.waiting.set(message.id, resolve));
          Promise.resolve(entry.server.handle(message)).catch((error) => {
            entry.server.write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message ?? error) } });
          });
          return answered;
        }),
      ),
    );
    const replies = answers.filter(Boolean);
    if (!replies.length) {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('Request too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

module.exports = { McpHttp };
