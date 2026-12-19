'use strict';

/*
 * The session monitor's reading, off the main thread.
 *
 * A conversation's transcript can be hundreds of megabytes — 471 MB and
 * 107,000 rows on a real machine — and reading it is parsing it, then
 * `analyze` and `brief` over every row: 2.9 s the first time and some 400 ms
 * each time it grows, on the thread that also answers every click in the app.
 * Here, the rows are kept parsed between readings (appended to, never parsed
 * twice), and the main thread is sent only the answers.
 */

const { parentPort } = require('node:worker_threads');
const { analyze } = require('./session-analysis');
const { rowsSince } = require('./jsonl-tail');
const { slimRow, SLIM_ROW_BYTES } = require('./transcript-slim');
const { brief } = require('./session-brief');

/** sessionId -> { file, offset, rows, bytes, readAt } */
const parsed = new Map();
let keepBytes = 128 * 1024 * 1024;

function rowsOf(sessionId, file) {
  const held = parsed.get(sessionId);
  const known = held?.file === file ? held : { file, offset: 0, rows: [], bytes: 0 };
  const found = rowsSince(file, known.offset);
  if (!found) return known.rows;
  const fresh = found.rows.map(slimRow);
  if (found.restarted) known.rows = fresh;
  else if (fresh.length) {
    for (const row of fresh) known.rows.push(row);
  }
  known.offset = found.offset;
  known.bytes = known.rows.length * SLIM_ROW_BYTES;
  known.readAt = Date.now();
  parsed.set(sessionId, known);
  trim(sessionId);
  return known.rows;
}

/** The ceiling on parsed rows, the least recently read dropped first — never the one just read. */
function trim(keep) {
  let total = 0;
  for (const held of parsed.values()) total += held.bytes;
  if (total <= keepBytes) return;
  const order = [...parsed.entries()].filter(([sessionId]) => sessionId !== keep).sort((a, b) => (a[1].readAt ?? 0) - (b[1].readAt ?? 0));
  for (const [sessionId, held] of order) {
    parsed.delete(sessionId);
    total -= held.bytes;
    if (total <= keepBytes) return;
  }
}

/**
 * One reading: the verdict, the brief, and for each compaction not yet filed
 * the brief of the conversation as it stood just before it.
 */
function read({ sessionId, file, filed = [] }) {
  const rows = rowsOf(sessionId, file);
  if (!rows.length) return { empty: true };
  const verdict = analyze(rows);
  const carry = brief(rows);
  const known = new Set(filed);
  const compactions = (verdict.compactions ?? [])
    .filter((entry) => !known.has(entry.at ?? 0))
    .map((entry) => ({ entry, before: entry.index > 0 ? brief(rows.slice(0, entry.index)) : null }));
  return { verdict, carry, compactions };
}

if (parentPort) {
  parentPort.on('message', (message) => {
    if (message?.type === 'forget') {
      parsed.delete(message.sessionId);
      return;
    }
    if (message?.type === 'ceiling') {
      keepBytes = Number(message.bytes) || keepBytes;
      return;
    }
    if (message?.type !== 'read') return;
    let answer;
    try {
      answer = { id: message.id, ok: true, ...read(message) };
    } catch (error) {
      answer = { id: message.id, ok: false, error: String(error?.message ?? error) };
    }
    parentPort.postMessage(answer);
  });
}

module.exports = { read, rowsOf };
