'use strict';

/** The sessions' MCP server inside the app: one for every session, each call answered as the session that made it. */

const test = require('node:test');
const assert = require('node:assert');
const { McpHttp } = require('../electron/mcp-http');
const { identity } = require('../electron/mcp-identity');

const secrets = { s1: 'aaa111', s2: 'bbb222' };

function serverWith(extra = {}) {
  let offered = ['whoami'];
  const source = {
    key: 'test',
    prefix: '',
    available: async () => ({ tools: offered.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) }),
    // Asked after an await, the way the real tools ask the app over its socket.
    call: async (name) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { content: [{ type: 'text', text: `${name} for ${identity().sessionId} via ${identity().bridge}` }] };
    },
    about: null,
  };
  const server = new McpHttp({ bridge: '/tmp/bridge.sock', verify: (id, secret) => secrets[id] === secret, sources: () => [source], ...extra });
  return { server, offer: (names) => (offered = names) };
}

async function post(url, auth, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

test('nothing is answered without that session\'s secret', async () => {
  const { server } = serverWith();
  await server.start();
  try {
    assert.equal((await post(server.url(), null, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
    assert.equal((await post(server.url(), 'Bearer s1:wrong', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
    assert.equal((await post(server.url(), 'Bearer s1:aaa111', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  } finally {
    server.stop();
  }
});

test('initialize, list and call, each call as the session that made it, two sessions at once', async () => {
  const { server } = serverWith();
  await server.start();
  try {
    const init = await post(server.url(), 'Bearer s1:aaa111', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.equal(init.body.result.serverInfo.name, 'smart-terminal');
    assert.equal((await post(server.url(), 'Bearer s1:aaa111', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const list = await post(server.url(), 'Bearer s1:aaa111', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(list.body.result.tools.map((tool) => tool.name), ['whoami']);
    const [one, two] = await Promise.all([
      post(server.url(), 'Bearer s1:aaa111', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
      post(server.url(), 'Bearer s2:bbb222', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
    ]);
    assert.equal(one.body.result.content[0].text, 'whoami for s1 via /tmp/bridge.sock');
    assert.equal(two.body.result.content[0].text, 'whoami for s2 via /tmp/bridge.sock');
    const batch = await post(server.url(), 'Bearer s2:bbb222', [{ jsonrpc: '2.0', id: 7, method: 'ping' }, { jsonrpc: '2.0', id: 8, method: 'tools/list' }]);
    assert.deepEqual(batch.body.map((reply) => reply.id), [7, 8]);
  } finally {
    server.stop();
  }
});

test('a change in the tools reaches the session down its stream', async () => {
  const { server, offer } = serverWith();
  await server.start();
  try {
    await post(server.url(), 'Bearer s1:aaa111', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const entry = server.sessions.get('s1');
    const res = await fetch(server.url(), { headers: { Authorization: 'Bearer s1:aaa111', Accept: 'text/event-stream' } });
    const reader = res.body.getReader();
    await reader.read(); // the stream's opening comment
    offer(['whoami', 'more']);
    // What the server's own poll does, without waiting twenty seconds for it.
    await entry.server.collect();
    entry.server.write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    const { value } = await reader.read();
    assert.match(Buffer.from(value).toString(), /notifications\/tools\/list_changed/);
    await reader.cancel();
    server.forget('s1');
    assert.equal(server.sessions.has('s1'), false);
  } finally {
    server.stop();
  }
});
