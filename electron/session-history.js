'use strict';

/*
 * What a session can read of the others, from the database: which sessions
 * there were, what was said in them, and how each one ended.
 *
 * Any session can ask — it is a normal session with more to go on, not a
 * different kind of thing. How far it sees is the person's choice (Settings →
 * Sessions): the sessions of its own project, or every session this machine
 * has kept. "Its project" is the folder it is working for: the project it was
 * opened from in the IDE when it was, else the folder it was started in.
 *
 * Everything here reads. Nothing is changed, and nothing leaves the machine
 * except as the answer the session itself asked for.
 */

const path = require('node:path');

const MAX_TEXT = 60_000;
const clip = (value, max) => (value.length > max ? `${value.slice(0, max)}…` : value);

/** Whether a folder is the project or inside it. */
function within(dir, root) {
  if (!dir || !root) return false;
  const a = path.resolve(dir);
  const b = path.resolve(root);
  return a === b || a.startsWith(b + path.sep);
}

/**
 * The sessions one session may read, by the reach the person chose.
 *
 * @param {object} db         the app's database
 * @param {object} asker      { id, root } — the session asking, and its project
 * @param {'project'|'all'} reach
 */
function visibleSessions(db, asker, reach, { query = '', limit = 200 } = {}) {
  const rows = db.listSessions({ query, limit: reach === 'all' ? limit : Math.max(limit, 1000) });
  const mine = rows.filter((row) => reach === 'all' || within(row.startCwd, asker.root) || within(row.lastCwd, asker.root));
  return mine.slice(0, limit);
}

function describe(row, db) {
  const brief = db.getBrief?.(row.id) ?? null;
  return {
    id: row.id,
    title: row.title ?? null,
    kind: row.kind,
    folder: row.lastCwd || row.startCwd,
    startedAt: row.startedAt ?? null,
    lastWorkedAt: row.lastWorkedAt ?? row.endedAt ?? row.startedAt ?? null,
    open: !row.endedAt,
    account: row.profileName ?? null,
    lastPrompt: brief?.lastPrompt ?? null,
    branch: brief?.branch ?? null,
    openTasks: brief?.open?.length ?? 0,
    doneTasks: brief?.done?.length ?? 0,
    tokens: row.stats ? (row.stats.inputTokens ?? 0) + (row.stats.outputTokens ?? 0) : null,
  };
}

const when = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : '—');

/** The answer to one question, as text a model reads well. */
function answer(db, asker, reach, request) {
  const scopeLine = reach === 'all' ? 'every session kept on this machine' : `the sessions of ${asker.root}`;
  const action = request.action;

  if (action === 'sessions') {
    const limit = Math.min(Math.max(Number(request.limit) || 30, 1), 200);
    const rows = visibleSessions(db, asker, reach, { query: String(request.query ?? ''), limit });
    if (!rows.length) return { ok: true, text: `No sessions found among ${scopeLine}${request.query ? ` matching "${request.query}"` : ''}.` };
    const lines = rows.map((row) => {
      const one = describe(row, db);
      return (
        `- ${one.title ?? '(untitled)'} [${one.id.slice(0, 8)}] ${one.kind}${one.open ? ', open' : ''} — ${one.folder}` +
        `\n    last worked ${when(one.lastWorkedAt)}, started ${when(one.startedAt)}${one.account ? `, account ${one.account}` : ''}${one.branch ? `, branch ${one.branch}` : ''}` +
        `${one.lastPrompt ? `\n    last asked: ${clip(one.lastPrompt.replace(/\s+/g, ' '), 200)}` : ''}` +
        `${one.openTasks || one.doneTasks ? `\n    tasks: ${one.doneTasks} done, ${one.openTasks} open` : ''}`
      );
    });
    return { ok: true, text: `${rows.length} session${rows.length === 1 ? '' : 's'} from ${scopeLine}, most recently worked first:\n${lines.join('\n')}` };
  }

  if (action === 'search') {
    const query = String(request.query ?? '').trim();
    if (!query) return { ok: false, error: 'Say what to look for.' };
    const allowed = new Set(visibleSessions(db, asker, reach, { limit: 5000 }).map((row) => row.id));
    const hits = db.searchTranscripts(query, { limit: 200 }).filter((hit) => allowed.has(hit.sessionId)).slice(0, Math.min(Number(request.limit) || 25, 100));
    if (!hits.length) return { ok: true, text: `Nothing said in ${scopeLine} matches "${query}".` };
    const titles = new Map();
    const lines = hits.map((hit) => {
      if (!titles.has(hit.sessionId)) titles.set(hit.sessionId, db.getSession(hit.sessionId)?.title ?? '(untitled)');
      return `- ${titles.get(hit.sessionId)} [${hit.sessionId.slice(0, 8)}] #${hit.seq} ${hit.role} ${when(hit.at)}: ${hit.excerpt.replace(/\s+/g, ' ')}`;
    });
    return { ok: true, text: `${hits.length} passage${hits.length === 1 ? '' : 's'} matching "${query}" in ${scopeLine} (read one with history_read and its id, from the # shown):\n${lines.join('\n')}` };
  }

  if (action === 'read') {
    const wanted = String(request.session ?? '').trim();
    if (!wanted) return { ok: false, error: 'Say which session: its id, the first characters of it, or its name.' };
    const visible = visibleSessions(db, asker, reach, { limit: 5000 });
    const row = visible.find((one) => one.id === wanted || one.id.startsWith(wanted)) ?? visible.find((one) => (one.title ?? '').toLowerCase() === wanted.toLowerCase());
    if (!row) return { ok: false, error: `No session "${wanted}" among ${scopeLine}.` };
    const all = db.readTranscript(row.id, 100_000);
    if (!all.length) return { ok: true, text: `${row.title ?? row.id} has no stored conversation — recording may have been off for it.` };
    const from = Number.isFinite(Number(request.from)) ? Number(request.from) : null;
    const count = Math.min(Math.max(Number(request.count) || 40, 1), 400);
    const slice = from === null ? all.slice(-count) : all.filter((chunk) => chunk.seq >= from).slice(0, count);
    let body = slice.map((chunk) => `#${chunk.seq} ${chunk.role} ${when(chunk.at)}\n${chunk.text}`).join('\n\n');
    body = clip(body, MAX_TEXT);
    const one = describe(row, db);
    const head = `${one.title ?? '(untitled)'} [${row.id}] — ${one.folder}, ${one.open ? 'open' : `ended`}, ${all.length} entries; showing #${slice[0]?.seq}–#${slice[slice.length - 1]?.seq}.`;
    return { ok: true, text: `${head}\n\n${body}` };
  }

  return { ok: false, error: `Unknown history question "${action}".` };
}

module.exports = { answer, visibleSessions, within };
