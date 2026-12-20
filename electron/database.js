'use strict';
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { app } = require('electron');
const { worthSampling, normsFrom } = require('./history');

/**
 * Durable record of every session this app has ever run.
 *
 * The conversation itself stays where Claude Code writes it — a JSONL file — and
 * this database indexes it. That keeps the file small and avoids duplicating
 * megabytes, while still answering the questions a file tree cannot: when did this
 * session run, how long for, which account paid for it, where did it move to, and
 * which of the ones I closed can I pick back up.
 *
 * A session can opt in to having its transcript text stored here as well, which is
 * what makes searching *inside* past conversations possible.
 */
function parseTasks(raw) {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function parseFindings(raw) {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/** What a statement does once the database is closed: nothing, and nothing found. */
const CLOSED_STATEMENT = Object.freeze({
  run: () => ({ changes: 0, lastInsertRowid: 0 }),
  get: () => undefined,
  all: () => [],
  iterate: () => [][Symbol.iterator](),
});

class Database {
  constructor(file = path.join(app.getPath('userData'), 'smart-terminal.db')) {
    this.file = file;
    this.db = new DatabaseSync(file);
    // WAL means an abrupt exit loses at most the last transaction, not the file.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    // The retention pass writes from a worker, briefly: a write here waits for it rather than failing.
    this.db.exec('PRAGMA busy_timeout = 3000;');
    this.#migrate();
    this.#cacheStatements();
  }

  /*
   * Every query here is written as `this.db.prepare(sql).run(…)`, which
   * compiled the same SQL again on each call — for the ones on the hot paths,
   * several times a second. Statements are kept by their text instead, a
   * bounded number of them, so a hot query is compiled once.
   */
  #cacheStatements() {
    const raw = this.db;
    const compile = raw.prepare.bind(raw);
    const run = raw.exec.bind(raw);
    const kept = new Map();
    // After the quit closed the file, a late write — a window saying goodbye, a
    // service still stopping — is dropped rather than thrown from an IPC listener.
    raw.exec = (sql) => (this.closed ? undefined : run(sql));
    raw.prepare = (sql) => {
      if (this.closed) return CLOSED_STATEMENT;
      let statement = kept.get(sql);
      if (statement) {
        kept.delete(sql);
        kept.set(sql, statement);
        return statement;
      }
      statement = compile(sql);
      kept.set(sql, statement);
      if (kept.size > 256) kept.delete(kept.keys().next().value);
      return statement;
    };
  }

  /**
   * Run `work` in one transaction, or inside the one already open.
   *
   * For loops that write a little for many sessions: one commit for the lot
   * rather than one each.
   */
  transaction(work) {
    if (this.db.isTransaction === true || this.inTransaction) return work();
    this.db.exec('BEGIN');
    this.inTransaction = true;
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id                TEXT PRIMARY KEY,
        profile_id        TEXT NOT NULL,
        profile_name      TEXT,
        claude_session_id TEXT,
        kind              TEXT NOT NULL,
        title             TEXT,
        start_cwd         TEXT NOT NULL,
        last_cwd          TEXT,
        started_at        INTEGER NOT NULL,
        ended_at          INTEGER,
        last_active_at    INTEGER,
        exit_code         INTEGER,
        resumed_from      TEXT,
        window_id         TEXT,
        group_id          TEXT,
        store_transcript  INTEGER NOT NULL DEFAULT 0,
        transcript_bytes  INTEGER
      );
      CREATE INDEX IF NOT EXISTS sessions_started  ON sessions (started_at DESC);
      CREATE INDEX IF NOT EXISTS sessions_profile  ON sessions (profile_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS sessions_open     ON sessions (ended_at);

      CREATE TABLE IF NOT EXISTS extensions (
        id           TEXT PRIMARY KEY,
        name         TEXT,
        version      TEXT NOT NULL,
        installed_at INTEGER NOT NULL,
        updated_at   INTEGER,
        enabled      INTEGER NOT NULL DEFAULT 1
      );

      -- Built-ins that have been put in front of this install once: the first
      -- run's, and any a later version installed. Never again after that.
      CREATE TABLE IF NOT EXISTS extension_arrivals (
        id         TEXT PRIMARY KEY,
        arrived_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_compactions (
        session_id      TEXT NOT NULL,
        at              INTEGER NOT NULL,
        conversation_id TEXT,
        trigger         TEXT,
        pre_tokens      INTEGER NOT NULL DEFAULT 0,
        post_tokens     INTEGER NOT NULL DEFAULT 0,
        dropped_tokens  INTEGER NOT NULL DEFAULT 0,
        duration_ms     INTEGER NOT NULL DEFAULT 0,
        context_before  INTEGER NOT NULL DEFAULT 0,
        requests_before INTEGER NOT NULL DEFAULT 0,
        title           TEXT,
        last_prompt     TEXT,
        open_tasks      TEXT,
        PRIMARY KEY (session_id, at)
      );
      CREATE INDEX IF NOT EXISTS session_compactions_session ON session_compactions (session_id, at DESC);

      CREATE TABLE IF NOT EXISTS session_history (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id      TEXT NOT NULL,
        conversation_id TEXT,
        at              INTEGER NOT NULL,
        requests        INTEGER NOT NULL DEFAULT 0,
        context_last    INTEGER NOT NULL DEFAULT 0,
        context_window  INTEGER NOT NULL DEFAULT 0,
        context_peak    INTEGER NOT NULL DEFAULT 0,
        output_tokens   INTEGER NOT NULL DEFAULT 0,
        effective_input INTEGER NOT NULL DEFAULT 0,
        compactions     INTEGER NOT NULL DEFAULT 0,
        auto_compactions INTEGER NOT NULL DEFAULT 0,
        latency_p50     INTEGER NOT NULL DEFAULT 0,
        latency_p95     INTEGER NOT NULL DEFAULT 0,
        errors          INTEGER NOT NULL DEFAULT 0,
        worst           TEXT
      );
      CREATE INDEX IF NOT EXISTS session_history_session ON session_history (session_id, at DESC);
      CREATE INDEX IF NOT EXISTS session_history_at ON session_history (at DESC);

      CREATE TABLE IF NOT EXISTS session_briefs (
        session_id  TEXT PRIMARY KEY,
        at          INTEGER NOT NULL,
        title       TEXT,
        last_prompt TEXT,
        cwd         TEXT,
        branch      TEXT,
        turns       INTEGER NOT NULL DEFAULT 0,
        open_tasks  TEXT,
        done_tasks  TEXT
      );

      CREATE TABLE IF NOT EXISTS session_stats (
        session_id      TEXT PRIMARY KEY,
        measured_at     INTEGER NOT NULL,
        requests        INTEGER NOT NULL DEFAULT 0,
        span_ms         INTEGER NOT NULL DEFAULT 0,
        context_window  INTEGER NOT NULL DEFAULT 0,
        context_peak    INTEGER NOT NULL DEFAULT 0,
        context_last    INTEGER NOT NULL DEFAULT 0,
        context_mean    INTEGER NOT NULL DEFAULT 0,
        turns_above     INTEGER NOT NULL DEFAULT 0,
        input_tokens    INTEGER NOT NULL DEFAULT 0,
        output_tokens   INTEGER NOT NULL DEFAULT 0,
        cache_write     INTEGER NOT NULL DEFAULT 0,
        cache_read      INTEGER NOT NULL DEFAULT 0,
        effective_input INTEGER NOT NULL DEFAULT 0,
        compactions     INTEGER NOT NULL DEFAULT 0,
        auto_compactions INTEGER NOT NULL DEFAULT 0,
        dropped_tokens  INTEGER NOT NULL DEFAULT 0,
        reprimed_tokens INTEGER NOT NULL DEFAULT 0,
        latency_p50     INTEGER NOT NULL DEFAULT 0,
        latency_p95     INTEGER NOT NULL DEFAULT 0,
        errors          INTEGER NOT NULL DEFAULT 0,
        worst           TEXT,
        findings        TEXT
      );
      CREATE INDEX IF NOT EXISTS session_stats_measured ON session_stats (measured_at DESC);

      CREATE TABLE IF NOT EXISTS groups (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        color       TEXT,
        font_size   INTEGER,
        arrangement TEXT,
        window_id   TEXT,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER
      );
      CREATE TABLE IF NOT EXISTS handoffs (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        at                INTEGER NOT NULL,
        reason            TEXT NOT NULL,
        claude_session_id TEXT,
        from_session_id   TEXT,
        to_session_id     TEXT,
        from_profile_id   TEXT,
        from_profile_name TEXT,
        to_profile_id     TEXT,
        to_profile_name   TEXT
      );
      CREATE INDEX IF NOT EXISTS handoffs_at ON handoffs (at DESC);

      CREATE TABLE IF NOT EXISTS transcript_chunks (
        id         INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        at         INTEGER,
        role       TEXT,
        text       TEXT,
        -- This is the index on (session_id, seq) as well as the constraint:
        -- SQLite builds one for every UNIQUE. A second index named
        -- chunks_session sat beside it for years, on the same two columns in
        -- the same order, so every row written maintained the same B-tree
        -- twice and carried a second copy of it on disk.
        UNIQUE (session_id, seq)
      );

      -- How far each session's transcript has been read into transcript_chunks:
      -- the byte offset and the rows written by then. Without it every launch
      -- read and parsed every transcript from its first byte to find the four
      -- rows that were new — seconds of the main process for one long session.
      CREATE TABLE IF NOT EXISTS transcript_progress (
        session_id    TEXT PRIMARY KEY,
        file          TEXT NOT NULL,
        offset        INTEGER NOT NULL,
        rows          INTEGER NOT NULL,
        with_commands INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_messages (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        from_session  TEXT NOT NULL,
        to_session    TEXT NOT NULL,
        from_name     TEXT,
        body          TEXT NOT NULL,
        at            INTEGER NOT NULL,
        delivered_at  INTEGER,
        read_at       INTEGER
      );
      CREATE INDEX IF NOT EXISTS session_messages_to ON session_messages (to_session);
      -- The message sweep asks for what is still undelivered every few seconds;
      -- without this that was a scan of every message ever sent.
      CREATE INDEX IF NOT EXISTS session_messages_pending ON session_messages (to_session, at) WHERE delivered_at IS NULL;

      CREATE TABLE IF NOT EXISTS windows (
        id          TEXT PRIMARY KEY,
        layout      TEXT,
        settings    TEXT,
        active_leaf TEXT,
        bounds      TEXT,
        groups      TEXT,
        minimized   TEXT,
        opened_at   INTEGER NOT NULL,
        closed_at   INTEGER,
        updated_at  INTEGER
      );
    `);
    this.#addSessionColumns();
    this.#migrateSingleWindow();
    this.#migrateChunkTable();
    this.#migrateSearchIndex();
  }

  /** Columns added after the first release; ALTER is the cheap path. */
  #addSessionColumns() {
    const present = new Set(
      this.db.prepare('PRAGMA table_info(sessions)').all().map((column) => column.name),
    );
    if (!present.has('window_id')) this.db.exec('ALTER TABLE sessions ADD COLUMN window_id TEXT');
    if (!present.has('group_id')) this.db.exec('ALTER TABLE sessions ADD COLUMN group_id TEXT');
    /*
     * What this session was running, and whether it should be started again.
     * Two columns because they answer different questions: the command is a
     * fact about the session, and bringing it back is a decision about it.
     */
    if (!present.has('last_command')) this.db.exec('ALTER TABLE sessions ADD COLUMN last_command TEXT');
    if (!present.has('resume_command')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN resume_command INTEGER DEFAULT 0');
    }
    /*
     * Put down on purpose, rather than over.
     *
     * A column of its own instead of reading it off `ended_at`, because they
     * answer different questions and the answers differ: a session that ended
     * is history, and one that was paused is a tab still on the workspace that
     * nobody has picked up yet. Restoring treats them completely differently.
     */
    if (!present.has('paused')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN paused INTEGER DEFAULT 0');
    }
    /*
     * How a session looks: its own text size and colour, set from its menu.
     *
     * The renderer sent them with every save and nothing kept them, so every
     * restart — an update included — put every session back to the app's
     * default size and no colour.
     */
    if (!present.has('font_size')) this.db.exec('ALTER TABLE sessions ADD COLUMN font_size REAL');
    if (!present.has('color')) this.db.exec('ALTER TABLE sessions ADD COLUMN color TEXT');
    /*
     * When something last *happened* here, which is not when the row was last
     * written to.
     *
     * `last_active_at` moves whenever anything about a session is recorded — a
     * title, a working directory, the conversation id found on adoption. That
     * makes it a fine record of bookkeeping and a terrible answer to "when did
     * I last work on this", because restoring thirty-nine tabs at startup
     * writes to all thirty-nine rows and they all come to read as touched this
     * minute. Measured on a real database: every open session said 14:02 today,
     * while the last thing actually said in them ranged from that morning back
     * to nine days earlier.
     *
     * So this is a column of its own, written only by work: a turn landing in
     * the conversation, or somebody typing into the terminal.
     */
    if (!present.has('last_worked_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN last_worked_at INTEGER');
      this.#backfillWork();
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS sessions_worked ON sessions (last_worked_at DESC)');
    this.db.exec('CREATE INDEX IF NOT EXISTS sessions_group ON sessions (group_id)');
    /*
     * The same index, built twice.
     *
     * `UNIQUE (session_id, seq)` on transcript_chunks is already an index on
     * those two columns, and `chunks_session` was the same columns in the same
     * order again — fourteen megabytes of duplicate B-tree, maintained on every
     * row of every conversation as it was written. Nothing changes plan: the
     * planner is free to use the unique index, and does.
     */
    this.db.exec('DROP INDEX IF EXISTS chunks_session');

    const windowColumns = new Set(
      this.db.prepare('PRAGMA table_info(windows)').all().map((column) => column.name),
    );
    if (windowColumns.size && !windowColumns.has('groups')) {
      this.db.exec('ALTER TABLE windows ADD COLUMN groups TEXT');
    }

    // The tabs a window set aside. They are not in its layout — that is the point
    // of minimizing — so without a column of their own they would be lost on the
    // next launch, which is the one failure this whole area exists to prevent.
    if (windowColumns.size && !windowColumns.has('minimized')) {
      this.db.exec('ALTER TABLE windows ADD COLUMN minimized TEXT');
    }

    /*
     * What each tab that is not a session actually is.
     *
     * A layout is a tree of tab ids. For a session that is enough — the session
     * is a row of its own and can be looked up. A folder tab, the monitor, the
     * extensions gallery and a panel an extension brought are not sessions and
     * have no row anywhere, so an id is all that survived: the layout came back
     * naming tabs with nothing behind them, and they were dropped as dead.
     *
     * The renderer has always sent these and always expected them back. The
     * columns to put them in were simply never added, so every folder tab in
     * every window was quietly lost on restart.
     */
    if (windowColumns.size && !windowColumns.has('panels')) {
      this.db.exec('ALTER TABLE windows ADD COLUMN panels TEXT');
    }
    // And the sections set aside whole, which hold tabs that are in neither the
    // layout nor the dock — so nothing else names them at all.
    if (windowColumns.size && !windowColumns.has('sections')) {
      this.db.exec('ALTER TABLE windows ADD COLUMN sections TEXT');
    }
    // What the window is: the whole workbench, or one project taken out into an IDE window of its own.
    if (windowColumns.size && !windowColumns.has('kind')) {
      this.db.exec('ALTER TABLE windows ADD COLUMN kind TEXT');
    }

    // How a group was laid out, so closing it and bringing it back is not the same
    // as bringing back a pile of tabs that happen to share a name.
    const groupColumns = new Set(
      this.db.prepare('PRAGMA table_info(groups)').all().map((column) => column.name),
    );
    if (groupColumns.size && !groupColumns.has('pause_on_minimize')) {
      // null = follow the app's setting; 1 / 0 = this group's own answer.
      this.db.exec('ALTER TABLE groups ADD COLUMN pause_on_minimize INTEGER');
    }
    if (groupColumns.size && !groupColumns.has('arrangement')) {
      this.db.exec('ALTER TABLE groups ADD COLUMN arrangement TEXT');
    }
  }

  /**
   * The app used to have exactly one window, so its workspace lived in a single
   * row. That row becomes the first window, keeping the layout someone left open.
   */
  #migrateSingleWindow() {
    const legacy = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace'")
      .get();
    if (!legacy) return;

    const row = this.db.prepare('SELECT * FROM workspace WHERE id = 1').get();
    if (row) {
      const already = this.db.prepare('SELECT COUNT(*) AS n FROM windows').get().n;
      if (!already) {
        this.db
          .prepare(
            `INSERT INTO windows (id, layout, settings, active_leaf, opened_at, updated_at)
             VALUES ('main', ?, ?, ?, ?, ?)`,
          )
          .run(row.layout, row.settings, row.active_leaf, Date.now(), Date.now());
        this.db.prepare("UPDATE sessions SET window_id = 'main' WHERE window_id IS NULL").run();
      }
    }
    this.db.exec('DROP TABLE workspace');
  }

  /**
   * The first version of this table had no rowid alias, which an external-content
   * search index needs to point at. `CREATE TABLE IF NOT EXISTS` cannot change a
   * table that already exists, so an old one is rebuilt in place, keeping its rows.
   */
  #migrateChunkTable() {
    const columns = this.db.prepare('PRAGMA table_info(transcript_chunks)').all();
    if (columns.some((column) => column.name === 'id')) return;

    this.db.exec(`
      DROP TRIGGER IF EXISTS chunks_after_insert;
      DROP TRIGGER IF EXISTS chunks_after_delete;
      DROP TRIGGER IF EXISTS chunks_after_update;
      DROP TABLE IF EXISTS transcript_fts;

      ALTER TABLE transcript_chunks RENAME TO transcript_chunks_old;
      CREATE TABLE transcript_chunks (
        id         INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        at         INTEGER,
        role       TEXT,
        text       TEXT,
        UNIQUE (session_id, seq)
      );
      INSERT INTO transcript_chunks (session_id, seq, at, role, text)
        SELECT session_id, seq, at, role, text FROM transcript_chunks_old;
      DROP TABLE transcript_chunks_old;
      PRAGMA user_version = 1;
    `);
  }

  /**
   * What every session that was here before this column was.
   *
   * The conversations were already stored with a time on every message, so the
   * history does not have to start empty: the last message of a conversation is
   * the last thing that happened in it. Sessions with nothing stored — a shell,
   * or a conversation somebody chose not to keep — fall back to when they ended,
   * which is what the list used before and is right for anything finished.
   *
   * Sessions with nothing stored — a shell, or a conversation somebody chose not
   * to keep — are deliberately left empty rather than filled in from `ended_at`.
   * The list falls back to `ended_at` for them anyway, so the order is the same
   * either way; what differs is the claim. Most of those ended in the same
   * second as each other, because that is what quitting the app does to every
   * open tab at once, and writing that into a column called "last worked" would
   * dress up the hour the app closed as the hour somebody was working. Empty is
   * the truthful answer to a question the app cannot answer, and it is what lets
   * the panel say "closed" instead of "last worked on".
   *
   * Once, when the column appears. The index on `(session_id, seq)` does not
   * serve `MAX(at)`, so one is added for it first — with 221,000 messages the
   * difference is a scan against a lookup.
   */
  #backfillWork() {
    this.db.exec('CREATE INDEX IF NOT EXISTS chunks_session_at ON transcript_chunks (session_id, at)');
    this.db.exec(`
      UPDATE sessions SET last_worked_at = (
        SELECT MAX(c.at) FROM transcript_chunks c WHERE c.session_id = sessions.id
      ) WHERE last_worked_at IS NULL;
    `);
  }

  /**
   * The search index stores no text of its own: it points at `transcript_chunks`.
   *
   * The first shape kept a second copy of every message, which doubled what the
   * conversations cost on disk, and deleting one session's rows meant scanning the
   * whole index because FTS5 cannot index an UNINDEXED column. With external
   * content the text is stored once and triggers keep the two in step, so removing
   * a session is an indexed delete.
   */
  #migrateSearchIndex() {
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (version >= 2) return;

    this.db.exec(`
      DROP TRIGGER IF EXISTS chunks_after_insert;
      DROP TRIGGER IF EXISTS chunks_after_delete;
      DROP TRIGGER IF EXISTS chunks_after_update;
      DROP TABLE IF EXISTS transcript_fts;

      CREATE VIRTUAL TABLE transcript_fts USING fts5(
        text,
        content = 'transcript_chunks',
        content_rowid = 'id',
        tokenize = 'porter'
      );

      CREATE TRIGGER chunks_after_insert AFTER INSERT ON transcript_chunks BEGIN
        INSERT INTO transcript_fts (rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER chunks_after_delete AFTER DELETE ON transcript_chunks BEGIN
        INSERT INTO transcript_fts (transcript_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
      CREATE TRIGGER chunks_after_update AFTER UPDATE ON transcript_chunks BEGIN
        INSERT INTO transcript_fts (transcript_fts, rowid, text) VALUES ('delete', old.id, old.text);
        INSERT INTO transcript_fts (rowid, text) VALUES (new.id, new.text);
      END;

      INSERT INTO transcript_fts (rowid, text) SELECT id, text FROM transcript_chunks;
      PRAGMA user_version = 2;
    `);
  }

  // --- sessions ------------------------------------------------------------

  /** Record a session as it starts. Re-running is harmless: the row is upserted. */
  openSession(session) {
    this.db
      .prepare(
        `INSERT INTO sessions
           (id, profile_id, profile_name, claude_session_id, kind, title,
            start_cwd, last_cwd, started_at, last_active_at, resumed_from, window_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           profile_id        = excluded.profile_id,
           profile_name      = excluded.profile_name,
           -- Not overwritten with nothing. A shell tab somebody started Claude
           -- in by hand is adopted onto its conversation after the fact, and a
           -- plain restart passes none — so a straight assignment forgot which
           -- conversation that tab held: it could no longer be resumed,
           -- recording stopped, and the adoption sweep was free to bind it to
           -- whatever transcript in that folder happened to be newest.
           claude_session_id = COALESCE(excluded.claude_session_id, sessions.claude_session_id),
           last_active_at    = excluded.last_active_at,
           window_id         = COALESCE(excluded.window_id, sessions.window_id),
           ended_at          = NULL,
           exit_code         = NULL,
           -- Picking a session back up is what un-pauses it. The method that
           -- did this existed and nothing ever called it, so every session ever
           -- paused came back as a dead paused tab on every launch after.
           paused            = 0`,
      )
      .run(
        session.id,
        session.profileId,
        session.profileName ?? null,
        session.claudeSessionId ?? null,
        session.kind,
        session.title ?? null,
        session.startCwd,
        session.lastCwd ?? session.startCwd,
        session.startedAt ?? Date.now(),
        Date.now(),
        session.resumedFrom ?? null,
        session.windowId ?? null,
      );
  }

  /**
   * `touch: false` leaves `last_active_at` alone: for writes that only keep
   * the session's look (its group, size, colour) in step with the window,
   * which say nothing about anyone having used it.
   */
  updateSession(id, patch = {}, { touch = true } = {}) {
    const columns = {
      title: 'title',
      lastCwd: 'last_cwd',
      claudeSessionId: 'claude_session_id',
      profileId: 'profile_id',
      profileName: 'profile_name',
      storeTranscript: 'store_transcript',
      transcriptBytes: 'transcript_bytes',
      windowId: 'window_id',
      groupId: 'group_id',
      fontSize: 'font_size',
      color: 'color',
      lastCommand: 'last_command',
      resumeCommand: 'resume_command',
    };
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(columns)) {
      if (patch[key] === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(typeof patch[key] === 'boolean' ? Number(patch[key]) : patch[key]);
    }
    if (touch) {
      sets.push('last_active_at = ?');
      values.push(Date.now());
    }
    if (!sets.length) return;
    values.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  /** Mark a session finished. The row and its saved conversation are kept. */
  endSession(id, exitCode = null) {
    this.db
      .prepare('UPDATE sessions SET ended_at = ?, exit_code = ?, last_active_at = ? WHERE id = ? AND ended_at IS NULL')
      .run(Date.now(), exitCode, Date.now(), id);
  }

  /**
   * A session put down on purpose, which is not the same as one that ended.
   *
   * Ended is what happened; paused is a decision, and the difference matters on
   * the next launch: an ended session is history, a paused one is a tab that is
   * still there and still yours, waiting to be picked up. The conversation id
   * stays on the row either way — that is what makes picking it up possible.
   */
  pauseSession(id) {
    this.db
      .prepare('UPDATE sessions SET paused = 1, ended_at = ?, last_active_at = ? WHERE id = ?')
      .run(Date.now(), Date.now(), id);
  }

  /** Picked up again: no longer waiting, and open once more. */
  unpauseSession(id) {
    this.db.prepare('UPDATE sessions SET paused = 0 WHERE id = ?').run(id);
  }

  /** Anything still marked open at startup died with the previous run. */
  closeStaleSessions() {
    const stale = this.db
      .prepare('SELECT id FROM sessions WHERE ended_at IS NULL')
      .all()
      .map((row) => row.id);
    if (stale.length) {
      this.db
        .prepare('UPDATE sessions SET ended_at = COALESCE(last_active_at, started_at) WHERE ended_at IS NULL')
        .run();
    }
    return stale;
  }

  getSession(id) {
    return decorate(this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id));
  }

  /**
   * History, newest first. `query` matches the name, folder or account; when
   * transcript search is on it also matches what was said inside stored sessions.
   */
  /**
   * The rows a window needs to come back: the sessions its layout names, plus
   * anything still filed under it. Asked for by id and uncapped on purpose —
   * `listSessions` hands back a page of recent history, and once history is
   * longer than that page an older session simply stops being offered, which the
   * renderer reads as "that pane is gone".
   */
  sessionsForRestore(ids = [], windowId = null) {
    const clauses = [];
    const values = [];
    if (ids.length) {
      clauses.push(`id IN (${ids.map(() => '?').join(',')})`);
      values.push(...ids);
    }
    if (windowId) {
      clauses.push('window_id = ?');
      values.push(windowId);
    }
    if (!clauses.length) return [];
    return this.db
      .prepare(`SELECT * FROM sessions WHERE ${clauses.join(' OR ')} ORDER BY started_at`)
      .all(...values)
      .map(decorate);
  }

  // --- extensions ------------------------------------------------------------

  /** What the person has decided about each extension. */
  installedExtensions() {
    return this.db
      .prepare('SELECT * FROM extensions ORDER BY id')
      .all()
      .map((row) => ({
        id: row.id,
        name: row.name,
        version: row.version,
        installedAt: row.installed_at,
        updatedAt: row.updated_at,
        enabled: row.enabled !== 0,
      }));
  }

  /** Install one, or move an installed one to a new version. */
  installExtension({ id, name, version }) {
    const at = Date.now();
    this.db
      .prepare(
        `INSERT INTO extensions (id, name, version, installed_at, updated_at, enabled)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, version = excluded.version, updated_at = excluded.updated_at`,
      )
      .run(id, name ?? id, version, at, at);
  }

  removeExtension(id) {
    this.db.prepare('DELETE FROM extensions WHERE id = ?').run(id);
  }

  /** On without removing: the record of the decision stays either way. */
  enableExtension(id, on) {
    this.db.prepare('UPDATE extensions SET enabled = ? WHERE id = ?').run(on ? 1 : 0, id);
  }

  /**
   * What ships with the app, put in place.
   *
   * On the first run everything that shipped starts installed, because it was
   * working yesterday and an upgrade that quietly switches features off is an
   * upgrade that broke them. After that the table is the record of decisions,
   * and something new arriving in a later version is an offer rather than a
   * change made on somebody's behalf — unless its manifest says
   * `installOnUpgrade`, and then only the once.
   */
  seedExtensions(builtIns) {
    const already = this.db.prepare('SELECT COUNT(*) AS n FROM extensions').get().n ?? 0;
    const arrived = new Set(this.db.prepare('SELECT id FROM extension_arrivals').all().map((row) => row.id));
    const note = this.db.prepare('INSERT OR IGNORE INTO extension_arrivals (id, arrived_at) VALUES (?, ?)');
    const installed = [];
    for (const manifest of builtIns) {
      if (arrived.has(manifest.id)) continue;
      /*
       * A later version may bring a built-in that is part of how the app
       * works rather than an add-on — the Terminal extension is one — and
       * says so with `installOnUpgrade`. It is installed once, on the first
       * run that sees it; removed or switched off after that, it stays so.
       */
      if (already === 0 || manifest.installOnUpgrade === true) {
        if (!this.installedExtensions().some((row) => row.id === manifest.id)) {
          this.installExtension(manifest);
          installed.push(manifest.id);
        }
        note.run(manifest.id, Date.now());
      }
    }
    return installed.length > 0;
  }

  /**
   * A session by any of the addresses the app hands out: its own id, the
   * conversation behind it, or its name — whether or not it is still running.
   *
   * The last part is the point. A session that has ended is not a session that
   * never existed, and telling those two apart is the difference between "that
   * is gone, open it again" and "there is no such thing", which sends whoever
   * asked round in circles.
   */
  findSession(query) {
    const wanted = String(query ?? '').trim();
    if (!wanted) return null;
    const row =
      this.db.prepare('SELECT * FROM sessions WHERE id = ? OR claude_session_id = ?').get(wanted, wanted) ??
      this.db
        .prepare('SELECT * FROM sessions WHERE LOWER(title) = LOWER(?) ORDER BY started_at DESC LIMIT 1')
        .get(wanted);
    return row ? decorate(row) : null;
  }

  listSessions({ query = '', profileId = null, includeOpen = true, limit = 200 } = {}) {
    const where = [];
    const values = [];

    if (!includeOpen) where.push('s.ended_at IS NOT NULL');
    if (profileId) {
      where.push('s.profile_id = ?');
      values.push(profileId);
    }

    let matchedIds = null;
    const wanted = query.trim();
    if (wanted) {
      const like = `%${wanted}%`;
      matchedIds = this.#searchTranscriptIds(wanted);
      const clause = ['s.title LIKE ?', 's.start_cwd LIKE ?', 's.last_cwd LIKE ?', 's.profile_name LIKE ?'];
      values.push(like, like, like, like);
      if (matchedIds.length) {
        clause.push(`s.id IN (${matchedIds.map(() => '?').join(',')})`);
        values.push(...matchedIds);
      }
      where.push(`(${clause.join(' OR ')})`);
    }

    /*
     * A name beats a mention.
     *
     * The search looks inside conversations as well, which is most of what makes
     * it worth having — and is also why typing a session's name returned a
     * hundred rows with the one you meant somewhere in the middle. Measured on a
     * real history: "ausencias" gave 118 results with the session actually named
     * that at position 2, and "user-permissions" gave 65 with it at position 4.
     * From the other side of the screen that is a search that does not search by
     * name.
     *
     * So the results are banded before they are dated. The name exactly, then a
     * name that starts with it, then a name that contains it, then where it was
     * or whose account it was on — and last, the ones that matched only because
     * the words appear somewhere in what was said. Inside each band the order is
     * the list's own: whatever was worked on most recently.
     */
    const ranking = wanted
      ? `CASE
             WHEN LOWER(s.title) = LOWER(?) THEN 0
             WHEN s.title LIKE ? THEN 1
             WHEN s.title LIKE ? THEN 2
             WHEN s.start_cwd LIKE ? OR s.last_cwd LIKE ? OR s.profile_name LIKE ? THEN 3
             ELSE 4
           END,`
      : '';
    const rankValues = wanted
      ? [wanted, `${wanted}%`, `%${wanted}%`, `%${wanted}%`, `%${wanted}%`, `%${wanted}%`]
      : [];

    /*
     * Newest first means whatever was worked on most recently.
     *
     * Not when it started — a long-running session can have started days ago —
     * and not whether it is open. Open used to sort above everything, and that
     * is the version of this that was wrong: a tab left open five days ago and
     * never touched since outranked the one you were talking to until last
     * night, purely for being open. What somebody scans this list for is the
     * thing they were last doing, so that is the order.
     *
     * `last_worked_at` is written by work alone. `ended_at` catches anything
     * from before the column existed with nothing stored to backfill from, and
     * `started_at` is the floor.
     *
     * The stats ride along rather than being fetched per row: they were
     * measured while the session ran, and a list that shows how long something
     * took should not need a second query per line to say so.
     */
    const rows = this.db
      .prepare(
        `SELECT s.*,
                t.requests      AS stat_requests,
                t.span_ms       AS stat_span_ms,
                t.input_tokens  AS stat_input,
                t.output_tokens AS stat_output,
                t.cache_read    AS stat_cache_read,
                t.cache_write   AS stat_cache_write,
                t.context_peak  AS stat_context_peak,
                t.context_window AS stat_context_window,
                t.compactions   AS stat_compactions,
                t.auto_compactions AS stat_auto_compactions
           FROM sessions s
           LEFT JOIN session_stats t ON t.session_id = s.id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY ${ranking} COALESCE(s.last_worked_at, s.ended_at, s.started_at) DESC LIMIT ?`,
      )
      .all(...values, ...rankValues, limit);

    const matched = new Set(matchedIds ?? []);
    return rows.map((row) => ({ ...decorate(row), matchedTranscript: matched.has(row.id) }));
  }

  /**
   * How big each open session's conversation is, and nothing else.
   *
   * Its own query because the tab strip asks for this every twenty seconds for
   * as long as the app is open, and it used to be answered with `listSessions`
   * — every column of every one of a hundred and seventy-seven rows, a hundred
   * kilobytes across the bridge, to read one number per session that is
   * actually on screen. This asks for the number.
   */
  sessionSizes(ids = []) {
    if (!ids.length) return {};
    const rows = this.db
      .prepare(
        `SELECT id, transcript_bytes FROM sessions
         WHERE id IN (${ids.map(() => '?').join(',')}) AND transcript_bytes IS NOT NULL`,
      )
      .all(...ids);
    const out = {};
    for (const row of rows) out[row.id] = row.transcript_bytes;
    return out;
  }

  #searchTranscriptIds(query) {
    try {
      return this.db
        .prepare(
          `SELECT DISTINCT c.session_id
           FROM transcript_fts f
           JOIN transcript_chunks c ON c.id = f.rowid
           WHERE f.transcript_fts MATCH ? LIMIT 400`,
        )
        .all(ftsQuery(query))
        .map((row) => row.session_id);
    } catch {
      return []; // a query FTS cannot parse just means no transcript hits
    }
  }

  /** Passages across every stored conversation that match, newest first: what a session searches the others with. */
  searchTranscripts(query, { limit = 100 } = {}) {
    try {
      return this.db
        .prepare(
          `SELECT c.session_id AS sessionId, c.seq AS seq, c.role AS role, c.at AS at,
                  snippet(transcript_fts, 0, '[', ']', '…', 16) AS excerpt
           FROM transcript_fts f
           JOIN transcript_chunks c ON c.id = f.rowid
           WHERE f.transcript_fts MATCH ?
           ORDER BY c.at DESC LIMIT ?`,
        )
        .all(ftsQuery(query), limit);
    } catch {
      return [];
    }
  }

  /** Passages inside a stored conversation that match, for the history panel. */
  searchInSession(sessionId, query, limit = 5) {
    try {
      return this.db
        .prepare(
          `SELECT snippet(transcript_fts, 0, '[', ']', '…', 12) AS excerpt
           FROM transcript_fts f
           JOIN transcript_chunks c ON c.id = f.rowid
           WHERE f.transcript_fts MATCH ? AND c.session_id = ? LIMIT ?`,
        )
        .all(ftsQuery(query), sessionId, limit)
        .map((row) => row.excerpt);
    } catch {
      return [];
    }
  }

  // --- opt-in transcript storage -------------------------------------------

  /**
   * Store a session's conversation text so it can be searched later. Only rows
   * past what was already ingested are written, so this stays cheap as it grows.
   *
   * `from` is the sequence number of `lines[0]`, which is how a caller that read
   * only the end of a transcript says where the end began. It used to be handed
   * the whole conversation every time and left to find the new rows in it, which
   * meant re-reading and re-parsing the entire file to write four rows.
   *
   * @returns {number} rows written, or -1 when `from` is past what is stored —
   *   a gap, which only the caller can close, by reading from the start again.
   */
  ingestTranscript(sessionId, lines, { from = 0 } = {}) {
    const next =
      this.db.prepare('SELECT COALESCE(MAX(seq), -1) AS seq FROM transcript_chunks WHERE session_id = ?').get(sessionId)
        .seq + 1;
    // Rows before `from` were never offered, so writing these would leave a hole
    // in the sequence that nothing later would ever fill.
    if (from > next) return -1;
    const start = next - from;
    if (start >= lines.length) return 0;

    // The trigger mirrors each row into the search index, so this writes once.
    const insertChunk = this.db.prepare(
      'INSERT OR REPLACE INTO transcript_chunks (session_id, seq, at, role, text) VALUES (?, ?, ?, ?, ?)',
    );

    /*
     * The conversation's size moves by what these rows add, less what any row
     * they replace held — read from these rows alone. It used to be summed over
     * the whole conversation after every write: every chunk of a 25 MB session
     * read again, on the main thread, every eight seconds, for each session
     * that had said anything — 26 ms each, over two hundred with eleven open.
     */
    const lo = from + start;
    const hi = from + lines.length - 1;
    const sizeOf = this.db.prepare('SELECT COALESCE(SUM(LENGTH(text)), 0) AS bytes FROM transcript_chunks WHERE session_id = ? AND seq BETWEEN ? AND ?');
    // A savepoint, so this nests inside a caller's transaction (see `transaction`) and still undoes only itself.
    this.db.exec('SAVEPOINT ingest');
    try {
      const replaced = sizeOf.get(sessionId, lo, hi).bytes;
      for (let i = start; i < lines.length; i += 1) {
        const entry = lines[i];
        if (!entry) continue;
        insertChunk.run(sessionId, from + i, entry.at ?? null, entry.role ?? null, entry.text);
      }
      const added = sizeOf.get(sessionId, lo, hi).bytes;
      this.db
        .prepare('UPDATE sessions SET transcript_bytes = MAX(0, COALESCE(transcript_bytes, 0) + ?) WHERE id = ?')
        .run(added - replaced, sessionId);
      this.db.exec('RELEASE ingest');
    } catch (error) {
      this.db.exec('ROLLBACK TO ingest');
      this.db.exec('RELEASE ingest');
      throw error;
    }
    /*
     * The conversation just grew, so this is work — and the message carries the
     * time it happened rather than the time it was read, which matters because
     * a conversation is ingested minutes after the fact and, on adoption, days
     * after it.
     */
    const last = lines[lines.length - 1]?.at;
    if (Number.isFinite(last)) this.noteWork(sessionId, last);
    return lines.length - start;
  }

  /**
   * Something happened in this session, at this moment.
   *
   * Only ever forwards. A conversation is ingested out of order often enough —
   * an old transcript adopted, a snapshot catching up after a restart — and a
   * session that had been used an hour ago must not be dragged back to last
   * week by a late reading of something older.
   */
  noteWork(id, at = Date.now()) {
    if (!Number.isFinite(at)) return;
    this.db
      .prepare('UPDATE sessions SET last_worked_at = ? WHERE id = ? AND COALESCE(last_worked_at, 0) < ?')
      .run(at, id, at);
  }

  /** The stored conversation, in order, for reading a past session back. */
  readTranscript(sessionId, limit = 2000) {
    return this.db
      .prepare('SELECT seq, at, role, text FROM transcript_chunks WHERE session_id = ? ORDER BY seq LIMIT ?')
      .all(sessionId, limit);
  }

  /**
   * Keep each session's size on its own row. Working it out on demand would mean
   * aggregating the transcript table every time the history is listed; maintaining
   * it here costs one indexed sum per ingest and makes the listing free.
   */
  /**
   * Empty a session's stored conversation, without turning recording off.
   *
   * For a transcript that was replaced rather than appended to — a session
   * restarted without its conversation gets a new, shorter file under a new
   * name. `forgetTranscript` is the other thing: somebody asked for the copy
   * to stop existing, so it also clears the switch.
   */
  /** Where reading this session's transcript got to, or null to start from the top. */
  ingestProgress(sessionId) {
    const row = this.db
      .prepare('SELECT file, offset, rows, with_commands AS withCommands FROM transcript_progress WHERE session_id = ?')
      .get(sessionId);
    return row ? { file: row.file, offset: row.offset, rows: row.rows, withCommands: Boolean(row.withCommands) } : null;
  }

  saveIngestProgress(sessionId, { file, offset, rows, withCommands }) {
    this.db
      .prepare(
        `INSERT INTO transcript_progress (session_id, file, offset, rows, with_commands) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET file = excluded.file, offset = excluded.offset, rows = excluded.rows, with_commands = excluded.with_commands`,
      )
      .run(sessionId, file, offset, rows, withCommands ? 1 : 0);
  }

  forgetIngestProgress(sessionId) {
    this.db.prepare('DELETE FROM transcript_progress WHERE session_id = ?').run(sessionId);
  }

  resetTranscript(sessionId) {
    this.forgetIngestProgress(sessionId);
    this.db.prepare('DELETE FROM transcript_chunks WHERE session_id = ?').run(sessionId);
    this.db.prepare('UPDATE sessions SET transcript_bytes = 0 WHERE id = ?').run(sessionId);
  }

  forgetTranscript(sessionId) {
    this.forgetIngestProgress(sessionId);
    // Indexed by (session_id, seq); the trigger clears the search index with it.
    this.db.prepare('DELETE FROM transcript_chunks WHERE session_id = ?').run(sessionId);
    this.db
      .prepare('UPDATE sessions SET store_transcript = 0, transcript_bytes = 0 WHERE id = ?')
      .run(sessionId);
  }

  /** How much room the kept conversations take, for the warning to be concrete. */
  storageStats() {
    const chunks = this.db
      .prepare(
        `SELECT COUNT(*) AS entries,
                COALESCE(SUM(LENGTH(text)), 0) AS textBytes,
                COUNT(DISTINCT session_id) AS sessions,
                COALESCE(SUM(CASE WHEN role IN ('tool','result') THEN LENGTH(text) ELSE 0 END), 0) AS commandBytes
         FROM transcript_chunks`,
      )
      .get();
    const recording = this.db
      .prepare('SELECT COUNT(*) AS n FROM sessions WHERE store_transcript = 1')
      .get().n;
    return { ...chunks, recording };
  }

  /** Drop every stored conversation, keeping the session index itself. */
  forgetAllTranscripts() {
    const { entries } = this.storageStats();
    this.db.exec('DELETE FROM transcript_chunks; DELETE FROM transcript_progress;');
    this.db.prepare('UPDATE sessions SET store_transcript = 0, transcript_bytes = 0').run();
    this.reclaim();
    return entries;
  }

  // --- handoffs ------------------------------------------------------------

  recordHandoff(entry) {
    this.db
      .prepare(
        `INSERT INTO handoffs
           (at, reason, claude_session_id, from_session_id, to_session_id,
            from_profile_id, from_profile_name, to_profile_id, to_profile_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Date.now(),
        entry.reason ?? 'manual',
        entry.claudeSessionId ?? null,
        entry.fromSessionId ?? null,
        entry.toSessionId ?? null,
        entry.fromProfileId ?? null,
        entry.fromProfileName ?? null,
        entry.toProfileId ?? null,
        entry.toProfileName ?? null,
      );
  }

  listHandoffs(limit = 100) {
    return this.db.prepare('SELECT * FROM handoffs ORDER BY at DESC LIMIT ?').all(limit);
  }

  // --- how a session is behaving ---------------------------------------------

  /**
   * Keep the headline figures of one analysis.
   *
   * The transcript it was read from is the truth and stays on disk, so this is a
   * cache, not a record — one row per session, overwritten each time. What it
   * buys is comparison: a number is only alarming next to the others, and the
   * transcripts of finished sessions get archived or deleted while this does not.
   */
  saveStats(sessionId, verdict) {
    const auto = verdict.compactions.filter((c) => c.trigger === 'auto');
    this.db
      .prepare(
        `INSERT INTO session_stats
           (session_id, measured_at, requests, span_ms, context_window, context_peak,
            context_last, context_mean, turns_above, input_tokens, output_tokens,
            cache_write, cache_read, effective_input, compactions, auto_compactions,
            dropped_tokens, reprimed_tokens, latency_p50, latency_p95, errors, worst, findings)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           measured_at = excluded.measured_at, requests = excluded.requests,
           span_ms = excluded.span_ms, context_window = excluded.context_window,
           context_peak = excluded.context_peak, context_last = excluded.context_last,
           context_mean = excluded.context_mean, turns_above = excluded.turns_above,
           input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
           cache_write = excluded.cache_write, cache_read = excluded.cache_read,
           effective_input = excluded.effective_input, compactions = excluded.compactions,
           auto_compactions = excluded.auto_compactions, dropped_tokens = excluded.dropped_tokens,
           reprimed_tokens = excluded.reprimed_tokens, latency_p50 = excluded.latency_p50,
           latency_p95 = excluded.latency_p95, errors = excluded.errors,
           worst = excluded.worst, findings = excluded.findings`,
      )
      .run(
        sessionId,
        Date.now(),
        verdict.requests,
        verdict.spanMs,
        verdict.context.window,
        verdict.context.peak,
        verdict.context.last,
        verdict.context.mean,
        verdict.context.turnsAbove,
        verdict.totals.input,
        verdict.totals.output,
        verdict.totals.cacheWrite,
        verdict.totals.cacheRead,
        verdict.effectiveInput,
        verdict.compactions.length,
        auto.length,
        auto.reduce((sum, c) => sum + c.droppedTokens, 0),
        verdict.reprimes.tokens,
        verdict.latency.p50,
        verdict.latency.p95,
        verdict.errors.length,
        verdict.findings[0]?.severity ?? null,
        JSON.stringify(verdict.findings.map((f) => ({ id: f.id, severity: f.severity, title: f.title }))),
      );
  }

  /**
   * Keep what a session would need to be told if it had to start over.
   *
   * Written continuously rather than at the moment somebody restarts, because
   * the cases this exists for are exactly the ones where nothing can be read at
   * that moment: the app was killed, the transcript was deleted, the account was
   * signed out. A brief that is only made on demand is not there when it is
   * needed. One row per session, overwritten — this is the current state of a
   * session, not a history of it.
   */
  saveBrief(sessionId, entry) {
    this.db
      .prepare(
        `INSERT INTO session_briefs (session_id, at, title, last_prompt, cwd, branch, turns, open_tasks, done_tasks)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           at = excluded.at, title = excluded.title, last_prompt = excluded.last_prompt,
           cwd = excluded.cwd, branch = excluded.branch, turns = excluded.turns,
           open_tasks = excluded.open_tasks, done_tasks = excluded.done_tasks`,
      )
      .run(
        sessionId,
        Date.now(),
        entry.title ?? null,
        entry.lastPrompt ?? null,
        entry.cwd ?? null,
        entry.branch ?? null,
        entry.turns ?? 0,
        JSON.stringify(entry.open ?? []),
        JSON.stringify(entry.done ?? []),
      );
  }

  /**
   * Keep a sample of how a session was doing, if this one is worth keeping.
   *
   * `session_stats` answers "how is it now" and is overwritten; this answers "how
   * has it been", which is the only way to compare anything. The two are separate
   * because they are asked at completely different rates and the first would be
   * useless as a log.
   *
   * Not every sweep: a session read three times a minute for a week is a quarter
   * of a million rows that all say the same thing. A sample is kept when the
   * conversation changed, when the verdict changed, or when enough time has
   * passed — which is `worthSampling` below, kept pure so the rule can be
   * argued with in a test rather than in production.
   */
  noteHistory(sessionId, verdict, conversationId = null) {
    const last = this.db
      .prepare('SELECT at, worst, conversation_id FROM session_history WHERE session_id = ? ORDER BY at DESC LIMIT 1')
      .get(sessionId);
    if (!worthSampling(last, { worst: verdict.findings[0]?.severity ?? null, conversationId }, Date.now())) return false;

    const auto = verdict.compactions.filter((c) => c.trigger === 'auto');
    this.db
      .prepare(
        `INSERT INTO session_history
           (session_id, conversation_id, at, requests, context_last, context_window, context_peak,
            output_tokens, effective_input, compactions, auto_compactions, latency_p50, latency_p95, errors, worst)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        conversationId ?? null,
        Date.now(),
        verdict.requests,
        verdict.context.last,
        verdict.context.window,
        verdict.context.peak,
        verdict.totals.output,
        verdict.effectiveInput,
        verdict.compactions.length,
        auto.length,
        verdict.latency.p50,
        verdict.latency.p95,
        verdict.errors.length,
        verdict.findings[0]?.severity ?? null,
      );
    return true;
  }

  /**
   * Keep what a compaction threw away, as it stood just before it happened.
   *
   * A compaction is the one thing in a session's life that removes rather than
   * adds, and the transcript afterwards has no memory of what was there — that
   * is the point of it. The pre/post token counts survive in the metadata, but
   * *what it was doing* does not, and that is the part somebody actually wants
   * when they ask what was lost.
   *
   * Written once. `OR IGNORE` on (session, when) because the transcript is read
   * again on every sweep and every read sees the same compactions.
   */
  noteCompaction(sessionId, entry, before = null, conversationId = null) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO session_compactions
           (session_id, at, conversation_id, trigger, pre_tokens, post_tokens, dropped_tokens,
            duration_ms, context_before, requests_before, title, last_prompt, open_tasks)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        entry.at ?? 0,
        conversationId ?? null,
        entry.trigger ?? null,
        entry.preTokens ?? 0,
        entry.postTokens ?? 0,
        entry.droppedTokens ?? 0,
        entry.durationMs ?? 0,
        entry.contextBefore ?? 0,
        entry.requestsBefore ?? 0,
        before?.title ?? null,
        before?.lastPrompt ?? null,
        JSON.stringify(before?.open ?? []),
      );
  }

  /** When this session has compacted, so the same one is not written twice. */
  compactionTimes(sessionId) {
    return this.db
      .prepare('SELECT at FROM session_compactions WHERE session_id = ?')
      .all(sessionId)
      .map((row) => row.at);
  }

  /** Every compaction of a session, oldest first, with what it was doing at the time. */
  compactions(sessionId) {
    return this.db
      .prepare('SELECT * FROM session_compactions WHERE session_id = ? ORDER BY at ASC')
      .all(sessionId)
      .map((row) => ({ ...row, open_tasks: parseTasks(row.open_tasks) }));
  }

  /** How one session has been doing over time, oldest first — the shape of a chart. */
  history(sessionId, limit = 400) {
    return this.db
      .prepare('SELECT * FROM session_history WHERE session_id = ? ORDER BY at DESC LIMIT ?')
      .all(sessionId, limit)
      .reverse();
  }

  /**
   * What normal looks like across everything measured.
   *
   * Medians rather than averages: one session that ran for a week at nine
   * hundred thousand tokens would drag every average with it and make the rest
   * look fine by comparison, which is the opposite of useful.
   */
  norms() {
    const rows = this.db
      .prepare(
        `SELECT context_last, context_window, effective_input, output_tokens, requests, auto_compactions
           FROM session_stats WHERE requests > 0`,
      )
      .all();
    return normsFrom(rows);
  }

  /** What was last known about a session, in the shape the brief was built in. */
  getBrief(sessionId) {
    const row = this.db.prepare('SELECT * FROM session_briefs WHERE session_id = ?').get(sessionId);
    if (!row) return null;
    return {
      at: row.at,
      title: row.title,
      lastPrompt: row.last_prompt,
      cwd: row.cwd,
      branch: row.branch,
      turns: row.turns,
      open: parseTasks(row.open_tasks),
      done: parseTasks(row.done_tasks),
    };
  }

  /**
   * Every session measured so far, newest first — what "compared to the others"
   * is computed from, and what the fleet view lists.
   */
  listStats(limit = 200) {
    return this.db
      .prepare(
        `SELECT s.*, x.title, x.profile_name, x.start_cwd, x.started_at, x.ended_at
           FROM session_stats s LEFT JOIN sessions x ON x.id = s.session_id
          ORDER BY s.measured_at DESC LIMIT ?`,
      )
      .all(limit)
      .map((row) => ({ ...row, findings: parseFindings(row.findings) }));
  }

  // --- messages between sessions -------------------------------------------

  /**
   * A message waiting for its recipient.
   *
   * Queued before any attempt to deliver it, never after: a message typed into a
   * terminal and only then recorded is a message lost to any crash in between,
   * and the sender was already told it was sent.
   */
  queueMessage({ from, to, fromName, body }) {
    const at = Date.now();
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO session_messages (from_session, to_session, from_name, body, at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(from, to, fromName ?? null, body, at);
    return Number(lastInsertRowid);
  }

  /**
   * Messages for one session, or for every session when `to` is null.
   *
   * `undeliveredOnly` is the delivery queue — what has not yet been typed into a
   * terminal. `unreadOnly` is the inbox as the session sees it: delivered counts
   * as read, because it is already in the conversation.
   */
  messagesFor(to = null, { undeliveredOnly = false, unreadOnly = false, limit = 200 } = {}) {
    const where = [];
    const values = [];
    if (to) {
      where.push('to_session = ?');
      values.push(to);
    }
    if (undeliveredOnly) where.push('delivered_at IS NULL');
    if (unreadOnly) where.push('read_at IS NULL AND delivered_at IS NULL');
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM session_messages ${clause} ORDER BY at LIMIT ?`)
      .all(...values, limit)
      .map((row) => ({
        id: row.id,
        from: row.from_session,
        to: row.to_session,
        fromName: row.from_name,
        body: row.body,
        at: row.at,
        deliveredAt: row.delivered_at,
        readAt: row.read_at,
      }));
  }

  markMessagesDelivered(ids = []) {
    if (!ids.length) return;
    const now = Date.now();
    const statement = this.db.prepare(
      'UPDATE session_messages SET delivered_at = ?, read_at = COALESCE(read_at, ?) WHERE id = ?',
    );
    for (const id of ids) statement.run(now, now, id);
  }

  markMessagesRead(ids = []) {
    if (!ids.length) return;
    const now = Date.now();
    const statement = this.db.prepare('UPDATE session_messages SET read_at = ? WHERE id = ?');
    for (const id of ids) statement.run(now, id);
  }

  /** Anything still queued for a session that is gone would be delivered to nobody. */
  dropMessagesFor(sessionId) {
    this.db
      .prepare('DELETE FROM session_messages WHERE to_session = ? AND delivered_at IS NULL')
      .run(sessionId);
  }

  // --- workspace -----------------------------------------------------------

  saveWorkspace(windowId, { layout, settings, activeLeaf, bounds, groups, minimized, panels, sections }) {
    // An empty list still has to be written — closing the last folder tab is a
    // change that must be recorded — while an absent one leaves what was there.
    const list = (value) => (value === undefined || value === null ? null : JSON.stringify(value));
    this.db
      .prepare(
        `INSERT INTO windows (id, layout, settings, active_leaf, bounds, groups, minimized, panels, sections, opened_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           layout = excluded.layout, settings = excluded.settings,
           active_leaf = excluded.active_leaf,
           bounds = COALESCE(excluded.bounds, windows.bounds),
           groups = COALESCE(excluded.groups, windows.groups),
           minimized = COALESCE(excluded.minimized, windows.minimized),
           panels = COALESCE(excluded.panels, windows.panels),
           sections = COALESCE(excluded.sections, windows.sections),
           closed_at = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(
        windowId,
        JSON.stringify(layout ?? null),
        JSON.stringify(settings ?? {}),
        activeLeaf ?? null,
        bounds ? JSON.stringify(bounds) : null,
        groups ? JSON.stringify(groups) : null,
        list(minimized),
        list(panels),
        list(sections),
        Date.now(),
        Date.now(),
      );
  }

  /**
   * Groups get a table of their own rather than living inside a window's saved
   * state. A group outlives the window that made it — that is what lets the whole
   * set be brought back from history after everything was closed.
   */
  saveGroups(windowId, groups) {
    const upsert = this.db.prepare(
      `INSERT INTO groups (id, name, color, font_size, arrangement, pause_on_minimize, window_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, color = excluded.color,
         font_size = excluded.font_size, arrangement = excluded.arrangement,
         pause_on_minimize = excluded.pause_on_minimize,
         window_id = excluded.window_id, updated_at = excluded.updated_at`,
    );
    for (const group of groups ?? []) {
      upsert.run(
        group.id,
        group.name,
        group.color ?? null,
        group.fontSize ?? null,
        group.arrangement ?? null,
        group.pauseOnMinimize === null || group.pauseOnMinimize === undefined ? null : group.pauseOnMinimize ? 1 : 0,
        windowId,
        Date.now(),
        Date.now(),
      );
    }
  }

  /**
   * Folders worked in lately, so opening somewhere familiar is a click. Ordered by
   * how recently, not how often: the last few places are what people reach for.
   */
  recentFolders(limit = 8) {
    return this.db
      .prepare(
        `SELECT COALESCE(last_cwd, start_cwd) AS cwd, MAX(COALESCE(last_active_at, started_at)) AS at
         FROM sessions
         WHERE cwd IS NOT NULL
         GROUP BY cwd
         ORDER BY at DESC
         LIMIT ?`,
      )
      .all(limit)
      .map((row) => row.cwd);
  }

  /** Every group, for the windows that all share them. */
  allGroups() {
    return this.db
      .prepare(
        'SELECT id, name, color, font_size AS fontSize, arrangement, pause_on_minimize AS pauseOnMinimize FROM groups ORDER BY created_at',
      )
      .all()
      .map((row) => ({ ...row, pauseOnMinimize: row.pauseOnMinimize === null || row.pauseOnMinimize === undefined ? null : Boolean(row.pauseOnMinimize), collapsed: false }));
  }

  /** Groups with what is left of them, newest activity first. */
  listGroups({ limit = 100 } = {}) {
    return this.db
      .prepare(
        `SELECT g.id, g.name, g.color, g.font_size AS fontSize, g.arrangement,
                COUNT(s.id)                                        AS members,
                SUM(CASE WHEN s.ended_at IS NULL THEN 1 ELSE 0 END) AS open,
                SUM(CASE WHEN s.claude_session_id IS NOT NULL THEN 1 ELSE 0 END) AS resumable,
                MAX(COALESCE(s.last_active_at, s.started_at))       AS lastActiveAt
         FROM groups g
         LEFT JOIN sessions s ON s.group_id = g.id
         GROUP BY g.id
         HAVING members > 0
         ORDER BY lastActiveAt DESC
         LIMIT ?`,
      )
      .all(limit);
  }

  /** Everything that belonged to a group, in the order it was started. */
  groupMembers(groupId) {
    return this.db
      .prepare('SELECT * FROM sessions WHERE group_id = ? ORDER BY started_at')
      .all(groupId)
      .map(decorate);
  }

  deleteGroup(groupId) {
    this.db.prepare('UPDATE sessions SET group_id = NULL WHERE group_id = ?').run(groupId);
    this.db.prepare('DELETE FROM groups WHERE id = ?').run(groupId);
  }

  closeWindow(windowId) {
    this.db.prepare('UPDATE windows SET closed_at = ? WHERE id = ?').run(Date.now(), windowId);
  }

  /**
   * The last window that was closed on purpose, so it can be opened again.
   *
   * Its whole record is still there — layout, panels, sections, bounds — because
   * closing a window only writes a time against it. What was missing was any way
   * to ask for it back, which is the difference between a window you closed and
   * a window you lost.
   *
   * Only windows that are not open right now: reopening one that is already on
   * screen would be a second window fighting the first for the same sessions.
   */
  lastClosedWindow(openIds = []) {
    const rows = this.db
      .prepare('SELECT id, bounds, kind FROM windows WHERE closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 20')
      .all();
    const open = new Set(openIds);
    const found = rows.find((row) => !open.has(row.id));
    return found ? { id: found.id, bounds: safeParse(found.bounds), kind: found.kind || 'main' } : null;
  }

  /** A window that is not coming back in any form: an IDE window whose project went back to the workbench. */
  forgetWindow(windowId) {
    this.db.prepare('DELETE FROM windows WHERE id = ?').run(windowId);
  }

  /** Say what a window is. Written once, when an IDE window is made; a row with none is the workbench. */
  setWindowKind(windowId, kind) {
    this.db.prepare('UPDATE windows SET kind = ? WHERE id = ?').run(kind === 'ide' || kind === 'panel' ? kind : null, windowId);
  }

  /** Windows that were open last time, so a launch brings them all back. */
  openWindows() {
    return this.db
      .prepare('SELECT id, bounds, kind FROM windows WHERE closed_at IS NULL ORDER BY opened_at')
      .all()
      .map((row) => ({ id: row.id, bounds: safeParse(row.bounds), kind: row.kind || 'main' }));
  }

  loadWorkspace(windowId) {
    const row = this.db.prepare('SELECT * FROM windows WHERE id = ?').get(windowId);
    if (!row) return null;
    const parse = (value, fallback) => {
      try {
        return JSON.parse(value);
      } catch {
        return fallback;
      }
    };
    return {
      layout: parse(row.layout, null),
      settings: parse(row.settings, {}),
      activeLeaf: row.active_leaf,
      groups: parse(row.groups, []),
      minimized: parse(row.minimized, []) ?? [],
      // The tabs that are not sessions, and the sections set aside whole. The
      // renderer puts these back before anything prunes the layout, which is
      // what stops their tabs looking like sessions that died.
      panels: parse(row.panels, []) ?? [],
      sections: parse(row.sections, []) ?? [],
      kind: row.kind || 'main',
      updatedAt: row.updated_at,
    };
  }

  /** Every folder the sessions in history worked in, but these: what a worktree is still used by. */
  sessionCwds(exceptIds = []) {
    const skip = new Set(exceptIds);
    const dirs = [];
    for (const row of this.db.prepare('SELECT id, start_cwd, last_cwd FROM sessions').all()) {
      if (skip.has(row.id)) continue;
      if (row.start_cwd) dirs.push(row.start_cwd);
      if (row.last_cwd) dirs.push(row.last_cwd);
    }
    return dirs;
  }

  /**
   * Remove one session and everything attached to it. A running session is refused:
   * its row is the live record of a tab that is still on screen.
   */
  deleteSession(id) {
    const row = this.db.prepare('SELECT ended_at FROM sessions WHERE id = ?').get(id);
    if (!row) return false;
    if (row.ended_at === null) throw new Error('That session is still running');

    this.forgetTranscript(id);
    this.db.prepare('DELETE FROM handoffs WHERE from_session_id = ? OR to_session_id = ?').run(id, id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return true;
  }

  /**
   * Erase history. Running sessions are never touched — their rows are the live
   * record of what is on screen. Returns the ids removed so their saved
   * conversations can be cleaned up too.
   */
  /** The sessions `clearHistory` with the same options would erase. */
  finishedSessionIds({ before = null } = {}) {
    return this.db
      .prepare(`SELECT id FROM sessions WHERE ended_at IS NOT NULL ${before ? 'AND started_at < ?' : ''}`)
      .all(...(before ? [before] : []))
      .map((row) => row.id);
  }

  clearHistory({ before = null } = {}) {
    const doomed = this.db
      .prepare(
        `SELECT id FROM sessions
         WHERE ended_at IS NOT NULL ${before ? 'AND started_at < ?' : ''}`,
      )
      .all(...(before ? [before] : []))
      .map((row) => row.id);

    for (const id of doomed) this.#eraseSession(id);
    this.reclaim();
    return doomed;
  }

  /**
   * Keep history from growing without bound.
   *
   * `keep` is the sessions this launch has no business erasing — the ones
   * `closeStaleSessions` just stamped, which are tabs carried across a restart
   * rather than history. Without it, a tab you keep open is stamped closed at
   * launch and erased by the very next line once it is old enough or has fallen
   * out of the newest rows: the tab, its conversation and its snapshot all gone
   * in one launch, with a single console line as the only trace.
   *
   * Recency is when a session was last worked in, not when it was first opened.
   * A tab that has been open for three months is the last thing anybody wants
   * dropped for being old.
   */
  prune({ keepDays = 90, keepRows = 1000, keep = [] } = {}) {
    const cutoff = Date.now() - keepDays * 86400000;
    const immune = new Set(keep);
    const doomed = this.db
      .prepare(
        `SELECT id FROM sessions
         WHERE ended_at IS NOT NULL AND (COALESCE(last_worked_at, last_active_at, started_at) < ?
           OR id NOT IN (SELECT id FROM sessions
                         ORDER BY COALESCE(last_worked_at, last_active_at, started_at) DESC LIMIT ?))`,
      )
      .all(cutoff, keepRows)
      .map((row) => row.id)
      .filter((id) => !immune.has(id));

    if (!doomed.length) return doomed;

    /*
     * One transaction, not a few thousand.
     *
     * This runs before the first window exists, and each session erased is seven
     * statements plus a row per chunk, every one of them firing the search
     * index's delete trigger. Left loose, each is its own write to the log, and
     * the launch that finally has ninety days of sessions to clear would open on
     * a black screen for as long as that took. In one transaction it is a single
     * commit, and a failure halfway leaves nothing half-deleted.
     */
    this.db.exec('BEGIN');
    try {
      for (const id of doomed) this.#eraseSession(id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return doomed;
  }

  /**
   * Every session with what it weighs and when it was last alive — the rows the
   * housekeeping panel lists. Open sessions are included and marked, because
   * the number on the panel should be what is there; they are refused on
   * deletion, not hidden from the count.
   */
  sessionFootprints() {
    return this.db
      .prepare(
        `SELECT id, profile_name AS profileName, title, kind, start_cwd AS startCwd, last_cwd AS lastCwd,
                claude_session_id AS claudeSessionId,
                started_at AS startedAt, ended_at AS endedAt,
                COALESCE(last_worked_at, last_active_at, ended_at, started_at) AS lastActivityAt,
                COALESCE(transcript_bytes, 0) AS transcriptBytes, store_transcript AS recording
         FROM sessions
         ORDER BY COALESCE(last_worked_at, last_active_at, ended_at, started_at) DESC`,
      )
      .all();
  }

  /**
   * Remove many sessions in one transaction, skipping any still running.
   *
   * Many, because clearing a month of history one `deleteSession` at a time is
   * a commit per session and a search-index trigger per chunk; in one
   * transaction it is one commit, and a failure halfway leaves nothing half
   * deleted. Returns the ids that went, so the saved copies can follow.
   */
  deleteSessions(ids = []) {
    const wanted = [...new Set(ids)];
    if (!wanted.length) return [];
    const placeholders = wanted.map(() => '?').join(',');
    const ended = this.db
      .prepare(`SELECT id FROM sessions WHERE id IN (${placeholders}) AND ended_at IS NOT NULL`)
      .all(...wanted)
      .map((row) => row.id);
    if (!ended.length) return [];
    this.db.exec('BEGIN');
    try {
      for (const id of ended) this.#eraseSession(id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    return ended;
  }

  /**
   * Everything belonging to one session, gone.
   *
   * In one place because it is the thing most easily got wrong: every table
   * added later — the messages, the monitor's readings, the brief — is another
   * row that outlives the session unless deleting remembers it, and orphans are
   * invisible until the database is twice the size it should be.
   */
  #eraseSession(id) {
    this.forgetTranscript(id);
    this.db.prepare('DELETE FROM handoffs WHERE from_session_id = ? OR to_session_id = ?').run(id, id);
    this.db.prepare('DELETE FROM session_messages WHERE from_session = ? OR to_session = ?').run(id, id);
    this.db.prepare('DELETE FROM session_stats WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM session_briefs WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM session_history WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM session_compactions WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  /**
   * How the database is doing.
   *
   * Three separate questions, and they are worth keeping apart. **Size** is what
   * it weighs and which tables account for it. **Waste** is the part of that
   * weight holding nothing — deleting rows only marks their pages reusable, so a
   * database that has had a lot deleted stays exactly as large as it was, and
   * that gap is the closest thing to "degraded" that SQLite has. **Rot** is rows
   * that outlived what they belonged to: a session deleted before this file knew
   * about a table leaves its readings behind, invisible until they are counted.
   *
   * `deep` runs SQLite's own integrity check, which reads every page — a second
   * or two on a large file, so it is asked for rather than assumed.
   */
  health({ deep = false } = {}) {
    const pageSize = this.db.prepare('PRAGMA page_size').get().page_size;
    const pageCount = this.db.prepare('PRAGMA page_count').get().page_count;
    const freelist = this.db.prepare('PRAGMA freelist_count').get().freelist_count;

    const count = (sql) => this.db.prepare(sql).get().n ?? 0;
    const tables = [
      { name: 'transcript_chunks', rows: count('SELECT COUNT(*) AS n FROM transcript_chunks'),
        bytes: this.db.prepare('SELECT COALESCE(SUM(LENGTH(text)), 0) AS n FROM transcript_chunks').get().n },
      { name: 'sessions', rows: count('SELECT COUNT(*) AS n FROM sessions'), bytes: null },
      { name: 'session_messages', rows: count('SELECT COUNT(*) AS n FROM session_messages'),
        bytes: this.db.prepare('SELECT COALESCE(SUM(LENGTH(body)), 0) AS n FROM session_messages').get().n },
      { name: 'session_history', rows: count('SELECT COUNT(*) AS n FROM session_history'), bytes: null },
      { name: 'session_compactions', rows: count('SELECT COUNT(*) AS n FROM session_compactions'), bytes: null },
      { name: 'session_stats', rows: count('SELECT COUNT(*) AS n FROM session_stats'), bytes: null },
      { name: 'session_briefs', rows: count('SELECT COUNT(*) AS n FROM session_briefs'), bytes: null },
      { name: 'handoffs', rows: count('SELECT COUNT(*) AS n FROM handoffs'), bytes: null },
      { name: 'groups', rows: count('SELECT COUNT(*) AS n FROM groups'), bytes: null },
      { name: 'windows', rows: count('SELECT COUNT(*) AS n FROM windows'), bytes: null },
    ].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0) || b.rows - a.rows);

    const orphans = {
      chunks: count('SELECT COUNT(*) AS n FROM transcript_chunks WHERE session_id NOT IN (SELECT id FROM sessions)'),
      stats: count('SELECT COUNT(*) AS n FROM session_stats WHERE session_id NOT IN (SELECT id FROM sessions)'),
      briefs: count('SELECT COUNT(*) AS n FROM session_briefs WHERE session_id NOT IN (SELECT id FROM sessions)'),
      history: count('SELECT COUNT(*) AS n FROM session_history WHERE session_id NOT IN (SELECT id FROM sessions)'),
      messages: count(
        `SELECT COUNT(*) AS n FROM session_messages
          WHERE to_session NOT IN (SELECT id FROM sessions)`,
      ),
    };

    const day = 86400000;
    const sessions = {
      total: count('SELECT COUNT(*) AS n FROM sessions'),
      open: count('SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NULL'),
      ended: count('SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NOT NULL'),
      olderThan30: this.db
        .prepare('SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NOT NULL AND started_at < ?')
        .get(Date.now() - 30 * day).n,
      olderThan90: this.db
        .prepare('SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NOT NULL AND started_at < ?')
        .get(Date.now() - 90 * day).n,
      oldest: this.db.prepare('SELECT MIN(started_at) AS n FROM sessions').get().n ?? null,
    };

    let integrity = null;
    if (deep) {
      const answer = this.db.prepare('PRAGMA integrity_check').get();
      integrity = Object.values(answer ?? {})[0] ?? 'unknown';
    }

    // Off (0), the file never gives pages back on its own; incremental (2), it does a little at a time.
    const autoVacuum = this.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum ?? 0;

    return {
      pageSize,
      autoVacuum,
      bytes: pageSize * pageCount,
      wasted: pageSize * freelist,
      pages: pageCount,
      freePages: freelist,
      tables,
      orphans,
      sessions,
      integrity,
      readAt: Date.now(),
    };
  }

  /**
   * Every table, with how many rows it holds and roughly what it weighs.
   *
   * The weight is the summed length of every value cast to text, which is an
   * estimate and not the page count — SQLite will not say what a table costs
   * without the `dbstat` module, which is not always compiled in. It is right
   * about which table is the big one, which is the question being asked.
   */
  tables() {
    const names = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all()
      .map((row) => row.name);

    return names.map((name) => {
      const columns = this.db.prepare(`PRAGMA table_info("${name}")`).all().map((row) => row.name);
      let rows = 0;
      let bytes = null;
      try {
        rows = this.db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n ?? 0;
        if (columns.length && rows) {
          const sum = columns.map((column) => `COALESCE(LENGTH(CAST("${column}" AS TEXT)), 0)`).join(' + ');
          bytes = this.db.prepare(`SELECT COALESCE(SUM(${sum}), 0) AS n FROM "${name}"`).get().n ?? 0;
        }
      } catch {
        // A virtual table can refuse to be counted; it still belongs in the list.
      }
      return { name, rows, bytes, columns };
    });
  }

  /**
   * The rows of one table, a page at a time.
   *
   * The caller names a table and never writes SQL. That is not ceremony: an app
   * that will run a string from its own interface is one prompt injection away
   * from running a string from somewhere else, and there is no version of
   * "browse the database" that needs arbitrary statements. The name is checked
   * against the ones that actually exist, values go in as parameters, and the
   * only thing built by hand is a quoted identifier.
   */
  tableRows(name, { limit = 50, offset = 0, search = '', orderBy = null, descending = true } = {}) {
    const known = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name);
    if (!known) return { ok: false, error: `No table called ${name}.` };

    const columns = this.db.prepare(`PRAGMA table_info("${name}")`).all();
    const names = columns.map((row) => row.name);
    if (!names.length) return { ok: false, error: `${name} has no columns.` };

    // Sorting by whatever was asked for, but only if it is a real column.
    const order = orderBy && names.includes(orderBy) ? orderBy : null;
    const sort = order ? ` ORDER BY "${order}" ${descending ? 'DESC' : 'ASC'}` : '';

    const term = String(search ?? '').trim();
    const where = term
      ? ` WHERE ${names.map((column) => `COALESCE(CAST("${column}" AS TEXT), '') LIKE ?`).join(' OR ')}`
      : '';
    const params = term ? names.map(() => `%${term}%`) : [];

    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM "${name}"${where}`).get(...params).n ?? 0;
    const page = this.db
      .prepare(`SELECT * FROM "${name}"${where}${sort} LIMIT ? OFFSET ?`)
      .all(...params, Math.min(200, Math.max(1, limit)), Math.max(0, offset));

    // Long values are cut here rather than in the interface: a transcript chunk
    // can be tens of kilobytes and there is no reason to move that across the
    // boundary to show forty characters of it.
    const rows = page.map((row) => {
      const out = {};
      for (const column of names) {
        const value = row[column];
        if (typeof value === 'string' && value.length > 300) {
          out[column] = { cut: true, text: value.slice(0, 300), length: value.length };
        } else {
          out[column] = value ?? null;
        }
      }
      return out;
    });

    return { ok: true, name, columns: names, rows, total, offset, limit };
  }

  /** One value in full, for when the cut-down version is not enough. */
  tableValue(name, column, rowid) {
    const known = this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
    if (!known) return null;
    const columns = this.db.prepare(`PRAGMA table_info("${name}")`).all().map((row) => row.name);
    if (!columns.includes(column)) return null;
    try {
      const row = this.db.prepare(`SELECT "${column}" AS value FROM "${name}" WHERE rowid = ?`).get(rowid);
      return row?.value ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Do the tidying that was asked for, and say what it cost.
   *
   * Every operation is named by the caller. Nothing here runs on a timer or as a
   * side effect of looking: deleting somebody's history because a panel was
   * opened would be indefensible, however old the history.
   */
  /**
   * What a clean-up older than `days` would take, before anybody asks for it:
   * the button says the number, and the number is what makes it a decision.
   */
  retentionPreview(days) {
    const cutoff = Date.now() - Math.max(1, Number(days) || 0) * 86400000;
    const one = (sql, ...params) => this.db.prepare(sql).get(...params) ?? {};
    const messages = one(
      'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(body)), 0) AS bytes FROM session_messages WHERE delivered_at IS NOT NULL AND at < ?',
      cutoff,
    );
    return {
      days: Number(days),
      sessions: one('SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NOT NULL AND started_at < ?', cutoff).n ?? 0,
      transcripts: one('SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NOT NULL AND started_at < ? AND store_transcript = 1', cutoff).n ?? 0,
      history: one('SELECT COUNT(*) AS n FROM session_history WHERE at < ?', cutoff).n ?? 0,
      messages: { rows: messages.n ?? 0, bytes: messages.bytes ?? 0 },
    };
  }

  maintain({
    messagesOlderThanDays = null,
    orphans = false,
    olderThanDays = null,
    transcriptsOlderThanDays = null,
    historyOlderThanDays = null,
    checkpoint = false,
    optimize = false,
    rebuildSearch = false,
    reclaim = false,
  } = {}) {
    const before = this.health();
    const done = [];

    if (orphans) {
      const gone =
        this.db.prepare('DELETE FROM transcript_chunks WHERE session_id NOT IN (SELECT id FROM sessions)').run().changes +
        this.db.prepare('DELETE FROM session_stats WHERE session_id NOT IN (SELECT id FROM sessions)').run().changes +
        this.db.prepare('DELETE FROM session_briefs WHERE session_id NOT IN (SELECT id FROM sessions)').run().changes +
        this.db.prepare('DELETE FROM session_messages WHERE to_session NOT IN (SELECT id FROM sessions)').run().changes +
        this.db.prepare('DELETE FROM session_history WHERE session_id NOT IN (SELECT id FROM sessions)').run().changes +
        this.db.prepare('DELETE FROM transcript_progress WHERE session_id NOT IN (SELECT id FROM sessions)').run().changes;
      done.push({ op: 'orphans', rows: gone });
    }

    // Only conversations, keeping the sessions themselves: the index of what ran
    // when is small and worth keeping long after the transcripts are not.
    if (Number.isFinite(transcriptsOlderThanDays)) {
      const cutoff = Date.now() - transcriptsOlderThanDays * 86400000;
      const ids = this.db
        .prepare('SELECT id FROM sessions WHERE ended_at IS NOT NULL AND started_at < ? AND store_transcript = 1')
        .all(cutoff)
        .map((row) => row.id);
      for (const id of ids) this.forgetTranscript(id);
      done.push({ op: 'transcripts', rows: ids.length });
    }

    // Old readings, keeping the sessions themselves. A year of history is worth
    // having; three is a chart nobody scrolls to the start of.
    if (Number.isFinite(historyOlderThanDays)) {
      const cutoff = Date.now() - historyOlderThanDays * 86400000;
      const gone = this.db.prepare('DELETE FROM session_history WHERE at < ?').run(cutoff).changes;
      done.push({ op: 'history', rows: gone });
    }

    // Messages between sessions that were delivered long ago: read, acted on, and
    // the largest thing the sessions keep. Undelivered ones are never touched.
    if (Number.isFinite(messagesOlderThanDays)) {
      const cutoff = Date.now() - messagesOlderThanDays * 86400000;
      const gone = this.db.prepare('DELETE FROM session_messages WHERE delivered_at IS NOT NULL AND at < ?').run(cutoff).changes;
      done.push({ op: 'messages', rows: gone });
    }

    if (Number.isFinite(olderThanDays)) {
      const cutoff = Date.now() - olderThanDays * 86400000;
      const ids = this.db
        .prepare('SELECT id FROM sessions WHERE ended_at IS NOT NULL AND started_at < ?')
        .all(cutoff)
        .map((row) => row.id);
      for (const id of ids) this.#eraseSession(id);
      done.push({ op: 'sessions', rows: ids.length });
    }

    // Fold the write-ahead log back into the file. It grows while the app is
    // running and is only checkpointed when SQLite feels like it; a session left
    // open for days can carry a log larger than the database.
    if (checkpoint) {
      const before = this.#walBytes();
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      done.push({ op: 'checkpoint', rows: 0, bytes: Math.max(0, before - this.#walBytes()) });
    }

    // Let SQLite re-measure its own indexes. Cheap, and the thing that stops a
    // query plan chosen when the database was empty from being used on a
    // database that no longer is.
    if (optimize) {
      this.db.exec('ANALYZE');
      this.db.exec('PRAGMA optimize');
      done.push({ op: 'optimize', rows: 0 });
    }

    // The search index is derived, so it can always be thrown away and rebuilt —
    // which is the answer when searching stops finding things it should.
    if (rebuildSearch) {
      try {
        this.db.exec(`INSERT INTO transcript_fts (transcript_fts) VALUES ('rebuild')`);
        done.push({ op: 'search', rows: 0 });
      } catch (error) {
        done.push({ op: 'search', rows: 0, error: String(error?.message ?? error) });
      }
    }

    // Last, and only if asked: VACUUM rewrites the whole file, so it is the one
    // operation here whose cost is measured in seconds rather than milliseconds.
    if (reclaim) this.reclaim();

    const after = this.health();
    return { done, freed: Math.max(0, before.bytes - after.bytes), before, after };
  }

  /** The write-ahead log's size, which the database itself will not report. */
  #walBytes() {
    try {
      return require('node:fs').statSync(`${this.file}-wal`).size;
    } catch {
      return 0;
    }
  }

  /**
   * Hand freed pages back to the filesystem. Deleting rows only marks them reusable;
   * without this the file never shrinks, which reads as the deletion not working.
   */
  reclaim() {
    /*
     * Incremental from here on: the one VACUUM that switches the mode is this
     * one, which somebody asked for, and after it freed pages can be handed
     * back a few at a time (see `freeSomePages`) instead of piling up — half
     * of a real 1.6 GB database was pages freed by retention and never returned.
     */
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    this.db.exec('VACUUM');
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  /**
   * Hand back up to `pages` free pages, if the file is in incremental mode.
   * A few megabytes a call, so it never holds the database for long.
   */
  freeSomePages(pages = 2048) {
    try {
      if (this.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum !== 2) return 0;
      const before = this.db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0;
      if (!before) return 0;
      this.db.exec(`PRAGMA incremental_vacuum(${Math.max(1, Math.floor(pages))})`);
      const after = this.db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0;
      return Math.max(0, before - after);
    } catch {
      return 0;
    }
  }

  allSessionIds() {
    return this.db.prepare('SELECT id FROM sessions').all().map((row) => row.id);
  }

  close() {
    if (this.closed) return;
    try {
      // Lets SQLite refresh its query plans from the statistics it gathered.
      this.db.exec('PRAGMA optimize');
      this.db.close();
    } catch {
      /* already closed */
    }
    this.closed = true;
  }
}

function safeParse(value) {
  try {
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

/** Longevity is derived, so a running session reports its age so far. */
function decorate(row) {
  if (!row) return null;
  const endedAt = row.ended_at ?? null;
  return {
    id: row.id,
    profileId: row.profile_id,
    profileName: row.profile_name,
    claudeSessionId: row.claude_session_id,
    kind: row.kind,
    title: row.title,
    startCwd: row.start_cwd,
    lastCwd: row.last_cwd,
    startedAt: row.started_at,
    endedAt,
    lastActiveAt: row.last_active_at,
    lastWorkedAt: row.last_worked_at ?? null,
    exitCode: row.exit_code,
    resumedFrom: row.resumed_from,
    windowId: row.window_id,
    groupId: row.group_id,
    fontSize: row.font_size ?? null,
    color: row.color ?? null,
    lastCommand: row.last_command ?? null,
    resumeCommand: Boolean(row.resume_command),
    /** Put down on purpose. It comes back as a tab, not as a running session. */
    paused: Boolean(row.paused),
    storeTranscript: Boolean(row.store_transcript),
    transcriptBytes: row.transcript_bytes,
    open: endedAt === null,
    durationMs: (endedAt ?? Date.now()) - row.started_at,
    /*
     * What was measured while it ran, when anything was.
     *
     * Only for a session that did some work: a shell tab has no requests and no
     * tokens, and a row of zeros says less than no row at all. `null` is the
     * honest answer for "nothing was measured here".
     */
    stats:
      row.stat_requests == null
        ? null
        : {
            requests: row.stat_requests,
            spanMs: row.stat_span_ms ?? 0,
            inputTokens: row.stat_input ?? 0,
            outputTokens: row.stat_output ?? 0,
            cacheRead: row.stat_cache_read ?? 0,
            cacheWrite: row.stat_cache_write ?? 0,
            contextPeak: row.stat_context_peak ?? 0,
            contextWindow: row.stat_context_window ?? 0,
            compactions: (row.stat_compactions ?? 0) + (row.stat_auto_compactions ?? 0),
          },
  };
}

/** Make a plain phrase safe for FTS5, which treats punctuation as syntax. */
function ftsQuery(text) {
  const terms = text
    .split(/\s+/)
    .map((term) => term.replace(/["*]/g, ''))
    .filter(Boolean)
    .map((term) => `"${term}"*`);
  return terms.length ? terms.join(' AND ') : '""';
}

module.exports = { Database };
