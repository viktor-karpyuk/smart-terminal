'use strict';
const path = require('node:path');

/**
 * The features the tables belong to, by name. A person asking "what is taking
 * the room" means the Code Reviewer or the search index, not `cr_finding_fix`.
 */
const GROUPS = [
  ['conversations', 'Conversations and search', /^(transcript_|chunks_)/],
  ['sessions', 'Sessions and messages', /^(session_|sessions$|handoffs$|groups$|windows$|messages_)/],
  ['reviewer', 'Code Reviewer', /^cr_/],
  ['housekeeping', 'Housekeeping readings', /^hk_/],
  ['jenkins', 'Jenkins', /^(jk_|jenkins_)/],
  ['databases', 'Databases extension', /^rdb_/],
  ['forwarding', 'Port forwarding', /^pf_/],
  ['timelogbook', 'Timelogbook', /^(tm_|tlb_|kio_)/],
  ['extensions', 'Extensions', /^extension/],
];

function groupOf(name) {
  for (const [id, label, re] of GROUPS) if (re.test(name)) return { id, label };
  return { id: 'other', label: 'Other' };
}

/**
 * Every table with its rows, the bytes it and its indexes take on disk, and
 * the feature it belongs to. Shadow tables of a full-text index carry the
 * index's weight; the virtual table itself has none of its own and is left
 * out, since counting its rows would read the whole index.
 */
function tableSizes(file, { DatabaseSync = require('node:sqlite').DatabaseSync } = {}) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // Every b-tree, autoindexes included, to say which table each one belongs to.
    const all = db.prepare('SELECT name, tbl_name AS owner, type, sql FROM sqlite_master').all();
    const schema = all.filter((row) => !row.name.startsWith('sqlite_'));
    const treeOf = new Map(all.map((row) => [row.name, row]));
    const bytes = new Map();
    const indexBytes = new Map();
    let measured = true;
    try {
      for (const row of db.prepare('SELECT name, pgsize FROM dbstat WHERE aggregate = TRUE').all()) {
        const tree = treeOf.get(row.name);
        const owner = tree?.owner ?? row.name;
        const into = tree?.type === 'index' ? indexBytes : bytes;
        into.set(owner, (into.get(owner) ?? 0) + row.pgsize);
      }
    } catch {
      measured = false; // built without dbstat: rows only
    }
    const tables = [];
    for (const row of schema) {
      if (row.type !== 'table') continue;
      if (/^CREATE VIRTUAL/i.test(row.sql ?? '')) continue;
      let rows = 0;
      try {
        rows = db.prepare(`SELECT COUNT(*) AS n FROM "${row.name.replace(/"/g, '""')}"`).get().n ?? 0;
      } catch {
        // a table that refuses to be counted still belongs in the list
      }
      const columns = db.prepare(`PRAGMA table_info("${row.name.replace(/"/g, '""')}")`).all().map((c) => c.name);
      const group = groupOf(row.name);
      tables.push({
        name: row.name,
        rows,
        bytes: measured ? bytes.get(row.name) ?? 0 : null,
        indexBytes: measured ? indexBytes.get(row.name) ?? 0 : null,
        columns,
        group: group.id,
        groupLabel: group.label,
      });
    }
    return tables.sort((a, b) => (b.bytes ?? 0) + (b.indexBytes ?? 0) - ((a.bytes ?? 0) + (a.indexBytes ?? 0)) || b.rows - a.rows);
  } finally {
    db.close();
  }
}

/** The worker's path, outside the archive when packaged: Node cannot start a worker from inside one. */
function workerFile() {
  return path.join(__dirname, 'db-sizes-worker.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

/**
 * Table sizes from a worker, one reading at a time and kept for a while: the
 * figures move slowly and a read of a large file takes seconds.
 */
function sizeReader(file, { keepMs = 5 * 60 * 1000, now = Date.now, start = () => new (require('node:worker_threads').Worker)(workerFile()) } = {}) {
  let worker = null;
  let kept = null;
  let pending = null;
  let seq = 0;
  const ask = () => {
    if (!worker) {
      worker = start();
      worker.unref?.();
      worker.on('error', () => { worker = null; });
      worker.on('exit', () => { worker = null; });
    }
    const id = (seq += 1);
    return new Promise((resolve, reject) => {
      const onMessage = (answer) => {
        if (answer?.id !== id) return;
        worker?.off('message', onMessage);
        if (answer.ok) resolve(answer.tables);
        else reject(new Error(answer.error));
      };
      worker.on('message', onMessage);
      worker.postMessage({ type: 'sizes', id, file });
    });
  };
  return {
    async read({ fresh = false } = {}) {
      if (!fresh && kept && now() - kept.at < keepMs) return kept.tables;
      if (!pending) pending = ask().then((tables) => { kept = { at: now(), tables }; return tables; }).finally(() => { pending = null; });
      return pending;
    },
    forget() { kept = null; },
    close() { worker?.terminate(); worker = null; },
  };
}

module.exports = { tableSizes, groupOf, sizeReader, GROUPS };
