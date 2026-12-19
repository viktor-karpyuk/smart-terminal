'use strict';

/** What a session can read of the others: only its project's unless the person widened it, and read, never changed. */

const test = require('node:test');
const assert = require('node:assert');
const { answer, within } = require('../electron/session-history');

function fakeDb() {
  const sessions = [
    { id: 'aaaa1111', title: 'billing fix', kind: 'claude', startCwd: '/work/shop/billing', lastCwd: '/work/shop/billing', startedAt: 1, lastWorkedAt: 30, endedAt: 40, profileName: 'Work' },
    { id: 'bbbb2222', title: 'shop build', kind: 'claude', startCwd: '/work/shop', lastCwd: '/work/shop', startedAt: 2, lastWorkedAt: 20, endedAt: null, profileName: 'Work' },
    { id: 'cccc3333', title: 'personal blog', kind: 'claude', startCwd: '/home/me/blog', lastCwd: '/home/me/blog', startedAt: 3, lastWorkedAt: 10, endedAt: 12, profileName: 'Me' },
  ];
  const chunks = {
    aaaa1111: [
      { seq: 0, at: 5, role: 'user', text: 'the invoice total is wrong' },
      { seq: 1, at: 6, role: 'assistant', text: 'Fixed the rounding in InvoiceService.' },
    ],
    cccc3333: [{ seq: 0, at: 11, role: 'user', text: 'write about invoices' }],
  };
  return {
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id) ?? null,
    getBrief: (id) => (id === 'aaaa1111' ? { lastPrompt: 'the invoice total is wrong', branch: 'fix/rounding', open: [], done: [1] } : null),
    readTranscript: (id) => chunks[id] ?? [],
    searchTranscripts: (query) =>
      Object.entries(chunks).flatMap(([sessionId, list]) => list.filter((c) => c.text.includes(query.replace(/\*$/, ''))).map((c) => ({ sessionId, seq: c.seq, role: c.role, at: c.at, excerpt: c.text }))),
  };
}

const asker = { id: 'me', root: '/work/shop' };

test('within: the project and what is under it, nothing beside it', () => {
  assert.ok(within('/work/shop', '/work/shop'));
  assert.ok(within('/work/shop/billing', '/work/shop'));
  assert.ok(!within('/work/shopping', '/work/shop'));
});

test("the project's sessions only, unless every session was allowed", () => {
  const db = fakeDb();
  const mine = answer(db, asker, 'project', { action: 'sessions' }).text;
  assert.match(mine, /billing fix/);
  assert.match(mine, /shop build/);
  assert.doesNotMatch(mine, /personal blog/);
  assert.match(answer(db, asker, 'all', { action: 'sessions' }).text, /personal blog/);
});

test('a search finds what was said, inside the reach', () => {
  const db = fakeDb();
  const hits = answer(db, asker, 'project', { action: 'search', query: 'invoice' }).text;
  assert.match(hits, /billing fix \[aaaa1111\] #0/);
  assert.doesNotMatch(hits, /personal blog/);
  assert.match(answer(db, asker, 'all', { action: 'search', query: 'invoice' }).text, /personal blog/);
});

test('reading a session: by id prefix or name, and never one out of reach', () => {
  const db = fakeDb();
  assert.match(answer(db, asker, 'project', { action: 'read', session: 'aaaa' }).text, /Fixed the rounding/);
  assert.match(answer(db, asker, 'project', { action: 'read', session: 'billing fix', from: 1 }).text, /#1 assistant/);
  const refused = answer(db, asker, 'project', { action: 'read', session: 'cccc' });
  assert.equal(refused.ok, false);
});
