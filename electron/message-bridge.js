'use strict';

/**
 * The app's side of the session-to-session channel.
 *
 * Every MCP server spawned beside a Claude session connects here over a unix
 * socket in the app's own data directory — local, unreachable from the network,
 * and gone when the app is. It answers three questions: who can I reach, say
 * this to them, and what has been said to me.
 *
 * **Delivery is the part worth being careful about.** A message is typed into the
 * recipient's terminal, which is the same act as the user typing it, so it is
 * only ever done to a session that is genuinely idle at its prompt. A session
 * that is mid-turn, or sitting on a dialog, is left alone and the message waits.
 * Typing into a dialog does not deliver a message — it answers a question on the
 * user's behalf, and `looksLikeADecision` is the veto that already knows what
 * that looks like.
 *
 * Nothing is dropped. A message that cannot be delivered now is in the database,
 * and it is delivered when the session is next free or read on demand.
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { tightenDir, lockSocket } = require('./socket-guard');
const { audienceFor, normalizeReach, resolveRecipient, formatMessage, formatNote } = require('./messaging');

/**
 * Who a message from the app itself is from.
 *
 * Not a session, and not null: the column is `NOT NULL` and should stay that
 * way, since a sender is the one thing a message cannot be missing. A reserved
 * id says the same thing without loosening the schema — and no session can
 * collide with it, because session ids are UUIDs.
 */
const APP_SENDER = 'smart-terminal';

/** The longest request the channel will wait for the end of. */
const MAX_REQUEST = 2_000_000;

/** How often the queue is retried against sessions that were busy. */
const SWEEP_MS = 4000;

/**
 * Claude's input box does not submit when the text and the Return arrive in the
 * same write. The same 700ms autopilot learned the hard way applies here, for the
 * same reason — and getting it wrong means the message is typed and never sent.
 */
const SUBMIT_DELAY_MS = 700;

class MessageBridge {
  /**
   * @param {object} deps
   * @param {string} deps.socketPath          where the MCP servers connect
   * @param {() => string} deps.reach         'off' | 'group' | 'all'
   * @param {() => Array} deps.roster         live sessions, with group and state
   * @param {(id: string, text: string) => boolean} deps.write   type into a session
   * @param {(id: string) => boolean} deps.isFree   idle at a Claude prompt, no dialog up
   * @param {object} deps.store               the queue: queue/pending/markDelivered/markRead
   */
  constructor({ socketPath, reach, roster, write, isFree, store, health = null, lookup = null, onHook = null, onBus = null, onJenkins = null, onForge = null, onTimelogbook = null, onKubrik = null, onTeam = null, onHistory = null, onWork = null, onIde = null, verifySession = null }) {
    this.socketPath = socketPath;
    this.reach = reach;
    this.roster = roster;
    this.write = write;
    this.isFree = isFree;
    this.store = store;
    /** How a session is behaving, asked of the monitor. Optional: without it the
     *  channel still carries messages, it just cannot answer for anyone. */
    this.health = health;
    /** Sessions the app knows but is not running, so "gone" can be told from
     *  "never existed" — two answers that need completely different replies. */
    this.lookup = lookup;
    /** What to do when Claude reports one of its own moments. Optional: without
     *  it the channel still carries messages, it just hears nothing. */
    this.onHook = onHook;
    /** The Code Reviewer's bus. Optional: without it the channel carries messages and nothing else. */
    this.onBus = onBus;
    /** Jenkins, read-only, for any session. Optional: without it the tools are simply not offered. */
    this.onJenkins = onJenkins;
    this.onForge = onForge;
    /** Timelogbook, through the key the app holds. Optional, like Jenkins. */
    this.onTimelogbook = onTimelogbook;
    this.onTeam = onTeam;
    this.onWork = onWork;
    /** Kubrik OS, the same way. */
    this.onKubrik = onKubrik;
    /**
     * Whether a session can prove it is the session it says it is: `(id, secret) => boolean`. Optional, and asked only
     * for what must not be done in another session's name; without it the id alone is believed, as it always was.
     */
    this.verifySession = verifySession;
    /** The other sessions, read from the database, as far as the person lets a session see. */
    this.onHistory = onHistory;
    /** What the IDE is showing a session's project: the open file, the open tabs. */
    this.onIde = onIde;
    this.server = null;
    this.sweep = null;
  }

  start() {
    // A socket file left by a crash would refuse the bind; it names nothing that
    // can still be listening, since the listener died with the app that made it.
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      /* not there, which is the normal case */
    }
    this.server = net.createServer((socket) => this.#serve(socket));
    this.server.on('error', (error) => {
      console.log(`[messages] the channel could not open: ${error.message}`);
    });
    // The directory is the app's own and is made private; the socket is locked as soon as it exists, whatever the umask said.
    try {
      fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    } catch {
      /* it is there already, or it cannot be made and listen will say so */
    }
    tightenDir(path.dirname(this.socketPath));
    /*
     * Made with a umask that leaves it to its owner, so there is no moment when it exists and anybody can open it: the bind
     * is synchronous, and the umask is put back straight after. The lock below is for the platform where that does not hold.
     */
    const before = process.platform === 'win32' ? null : process.umask(0o177);
    try {
      this.server.listen(this.socketPath, () => {
        try {
          lockSocket(this.socketPath);
        } catch (error) {
          console.log(`[messages] could not lock the channel to its owner: ${error.message}`);
        }
      });
    } finally {
      if (before !== null) process.umask(before);
    }
    this.sweep = setInterval(() => this.flush(), SWEEP_MS);
    this.sweep.unref?.();
  }

  stop() {
    if (this.sweep) clearInterval(this.sweep);
    this.sweep = null;
    try {
      this.server?.close();
    } catch {
      /* already down */
    }
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      /* already gone */
    }
  }

  #serve(socket) {
    let buffer = '';
    socket.on('error', () => socket.destroy());
    socket.on('data', async (chunk) => {
      buffer += chunk.toString('utf8');
      const cut = buffer.indexOf('\n');
      // A request is a line, and the longest is a few kilobytes: a peer that never ends one is not the app's own, and is cut off.
      if (cut === -1) {
        if (buffer.length > MAX_REQUEST) socket.destroy();
        return;
      }
      const line = buffer.slice(0, cut);
      buffer = '';
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        socket.end(`${JSON.stringify({ ok: false, error: 'unreadable request' })}\n`);
        return;
      }
      let answer;
      try {
        answer = await this.handle(request);
      } catch (error) {
        answer = { ok: false, error: String(error?.message ?? error) };
      }
      socket.end(`${JSON.stringify(answer)}\n`);
    });
  }

  /**
   * Put a note from the app itself into a session's conversation.
   *
   * Not a message from anybody: it queues through the same store so it obeys the
   * same rule that makes any of this bearable — it is delivered when the session
   * is next waiting at its prompt, never onto work in progress and never onto a
   * question it is asking the user.
   */
  note(sessionId, body, { subject = null, fromName = 'monitor' } = {}) {
    const text = String(body ?? '').trim();
    if (!sessionId || !text) return { ok: false, error: 'A note needs a session and something to say.' };
    this.store.queue({ from: APP_SENDER, to: sessionId, fromName, body: formatNote({ text, subject }) });
    const delivered = this.flush();
    return {
      ok: true,
      delivered: delivered.includes(sessionId),
      detail: delivered.includes(sessionId)
        ? 'It arrived in the session.'
        : 'The session is busy; it is waiting and arrives the moment it is free.',
    };
  }

  /**
   * Hand a fresh session its brief.
   *
   * Unlike a note, this is not wrapped in anything: it *is* the first thing said
   * to that session, and a header explaining who it came from would only invite
   * an answer about the header. It rides the same queue, so it arrives when the
   * session is at its prompt and not before — which for a session that has just
   * been started means once Claude has finished coming up.
   */
  handOver(sessionId, text) {
    const body = String(text ?? '').trim();
    if (!sessionId || !body) return { ok: false, error: 'A handover needs a session and something to say.' };
    this.store.queue({ from: APP_SENDER, to: sessionId, fromName: 'handover', body });
    const delivered = this.flush();
    return { ok: true, delivered: delivered.includes(sessionId) };
  }

  /**
   * Why a message could not be addressed — which is three different answers.
   *
   * Collapsing them into "no session called that" is what sends a session round
   * in circles: it is told something false about a session that plainly exists,
   * has nothing to act on, and tries again. Each of these leaves somebody
   * something to do.
   */
  #whyNot(target, from, roster, reach) {
    const wanted = String(target ?? '').trim();

    // Running, but the reach does not include it.
    const beyond = resolveRecipient(wanted, roster.filter((entry) => entry.id !== from));
    if (beyond && !beyond.ambiguous) {
      return (
        `"${beyond.name}" is running, but it is outside your reach: you can talk to ` +
        `${reach === 'group' ? 'the other sessions in your own group' : 'every session'}, and it is ` +
        `${beyond.groupName ? `in group ${beyond.groupName}` : 'in no group'}. ` +
        'Tell the user: they can put you both in one group, or widen the reach to every session.'
      );
    }
    if (beyond?.ambiguous) {
      return `More than one session is called that: ${beyond.ambiguous.map((s) => `${s.name} (${s.id.slice(0, 8)})`).join(', ')}. Use an id.`;
    }

    // Known to the app, but not running — the case that reads as "does not
    // exist" and is nothing of the sort.
    const past = this.lookup?.(wanted) ?? null;
    if (past) {
      return (
        `"${past.title ?? wanted}" is a session the app knows, but it is not running` +
        `${past.endedAt ? ` — it ended ${new Date(past.endedAt).toLocaleString()}` : ''}. ` +
        'Nothing can be delivered to it. Its conversation is still on disk, so the user can open it again, ' +
        'and then it can be reached like any other.'
      );
    }

    return `Nothing running or on record matches "${wanted}". Call list_sessions to see who is there.`;
  }

  /** Every request, resolved against the live roster. Kept separate so it is testable. */
  async handle(request) {
    const { op, from } = request ?? {};

    /*
      A hook is not a session asking for something, so it does not go through
      any of what follows. It has no `from`, it is not in the roster, and it is
      not subject to reach — it is Claude telling the app what it is doing, on
      the app's own socket, about a session the app started. It is answered
      first and separately for exactly that reason.
    */
    if (op === 'hook') {
      if (!this.onHook) return { ok: false, error: 'Smart Terminal is not listening for hooks.' };
      return this.onHook(request);
    }

    /*
      The Code Reviewer's bus has its own idea of who is asking — a fix run
      carries a token the app made, a session its own id — and its own rules
      about who hears what, so it is answered apart from the reach of messaging.
    */
    if (op === 'bus') {
      if (!this.onBus) return { ok: false, error: 'The Code Reviewer is not running.' };
      return this.onBus(request);
    }

    if (!from) return { ok: false, error: 'This session did not identify itself.' };

    const reach = normalizeReach(this.reach());
    const roster = this.roster();
    const me = roster.find((entry) => entry.id === from);
    if (!me) return { ok: false, error: 'Smart Terminal does not have this session as running.' };

    /*
      Jenkins is a window onto the CI servers the app is connected to, not a
      conversation, so reach — who may talk to whom — does not apply. What does
      is knowing who is asking, which the roster check above just did: a call
      from something that is not a running session never gets here.
    */
    if (op === 'jenkins') {
      if (!this.onJenkins) return { ok: false, error: 'Jenkins is not available.' };
      // The id is in every roster; the secret is in no one's. Only a session that has it is that session.
      if (this.verifySession && !this.verifySession(me.id, request.secret)) {
        return { ok: false, error: 'This session could not prove who it is, so Smart Terminal will not act on its behalf.' };
      }
      const { secret, ...rest } = request;
      void secret;
      return this.onJenkins({ ...rest, session: { id: me.id, name: me.name } });
    }
    // Timelogbook, like Jenkins: the app holds the key, and answers only a session that proved who it is.
    if (op === 'timelogbook') {
      if (!this.onTimelogbook) return { ok: false, error: 'Timelogbook is not available.' };
      if (this.verifySession && !this.verifySession(me.id, request.secret)) {
        return { ok: false, error: 'This session could not prove who it is, so Smart Terminal will not act on its behalf.' };
      }
      const { secret, ...rest } = request;
      void secret;
      return this.onTimelogbook({ ...rest, session: { id: me.id, name: me.name } });
    }
    // Kubrik OS, like Timelogbook.
    if (op === 'kubrik') {
      if (!this.onKubrik) return { ok: false, error: 'Kubrik OS is not available.' };
      if (this.verifySession && !this.verifySession(me.id, request.secret)) {
        return { ok: false, error: 'This session could not prove who it is, so Smart Terminal will not act on its behalf.' };
      }
      const { secret, ...rest } = request;
      void secret;
      return this.onKubrik({ ...rest, session: { id: me.id, name: me.name } });
    }
    // The team through the company's server, like Timelogbook: only for a session that proved who it is.
    // Reading what other sessions said is reading their whole conversations: only for a session that proves it is itself.
    if (op === 'history' || op === 'ide') {
      const handler = op === 'history' ? this.onHistory : this.onIde;
      if (!handler) return { ok: false, error: 'Smart Terminal cannot answer that here.' };
      if (this.verifySession && !this.verifySession(me.id, request.secret)) {
        return { ok: false, error: 'This session could not prove who it is, so Smart Terminal will not read other sessions for it.' };
      }
      const { secret, ...rest } = request;
      void secret;
      return handler({ ...rest, session: { id: me.id, name: me.name } });
    }

    // Work on another of the person's computers: it runs code there, so only for a session that proved who it is.
    if (op === 'work') {
      if (!this.onWork) return { ok: false, error: 'Work on other computers is not available.' };
      if (this.verifySession && !this.verifySession(me.id, request.secret)) {
        return { ok: false, error: 'This session could not prove who it is, so Smart Terminal will not act on its behalf.' };
      }
      const { secret, ...rest } = request;
      void secret;
      return this.onWork({ ...rest, session: { id: me.id, name: me.name } });
    }
    if (op === 'team') {
      if (!this.onTeam) return { ok: false, error: 'This app is not signed in to a company\'s team server.' };
      if (this.verifySession && !this.verifySession(me.id, request.secret)) {
        return { ok: false, error: 'This session could not prove who it is, so Smart Terminal will not act on its behalf.' };
      }
      const { secret, ...rest } = request;
      void secret;
      return this.onTeam({ ...rest, session: { id: me.id, name: me.name } });
    }
    // Pull requests, like Jenkins: a window onto the forges, answered for a session that proved who it is.
    if (op === 'forge') {
      if (!this.onForge) return { ok: false, error: 'Bitbucket is not available.' };
      if (this.verifySession && !this.verifySession(me.id, request.secret)) {
        return { ok: false, error: 'This session could not prove who it is, so Smart Terminal will not act on its behalf.' };
      }
      const { secret, ...rest } = request;
      void secret;
      return this.onForge({ ...rest, session: { id: me.id, name: me.name }, cwd: me.cwd ?? null });
    }

    const audience = audienceFor(from, roster, reach);

    if (op === 'roster') {
      const reachable = new Set(audience.map((entry) => entry.id));
      return {
        ok: true,
        reach,
        group: me.groupName ?? null,
        // Who you are, which a session cannot otherwise tell: it knows its own
        // id and nothing else about how the app has it listed.
        you: { id: me.id, name: me.name, conversation: me.conversation ?? null, group: me.groupName ?? null },
        sessions: audience.map((entry) => ({
          id: entry.id,
          name: entry.name,
          profile: entry.profile,
          cwd: entry.cwd,
          conversation: entry.conversation ?? null,
          group: entry.groupName ?? null,
          state: entry.state,
        })),
        // The ones that exist but are out of reach. Naming them turns "there is
        // no session called that" — which is false and unhelpable — into "it is
        // there, and here is why you cannot reach it".
        beyond: roster
          .filter((entry) => entry.id !== from && !reachable.has(entry.id))
          .map((entry) => ({ name: entry.name, group: entry.groupName ?? null })),
      };
    }

    // Asking how you are going is not messaging, so reach does not gate it for
    // yourself — only for asking about anybody else.
    if (op === 'health') {
      if (!this.health) return { ok: false, error: 'Smart Terminal is not measuring sessions.' };
      const scope = request.scope === 'reach' ? 'reach' : 'me';
      if (scope === 'me') {
        return { ok: true, scope, me: this.health(from), name: me.name };
      }
      if (reach === 'off') {
        return { ok: false, error: 'Session messaging is turned off, so you cannot ask about others.' };
      }
      return {
        ok: true,
        scope,
        reach,
        me: this.health(from),
        name: me.name,
        others: audience
          .map((entry) => ({ name: entry.name, verdict: this.health(entry.id, { brief: true }) }))
          .filter((entry) => entry.verdict),
      };
    }

    if (op === 'inbox') {
      const waiting = this.store.pending(from, { unreadOnly: true });
      if (request.peek !== true && waiting.length) {
        this.store.markRead(waiting.map((m) => m.id));
      }
      return {
        ok: true,
        messages: waiting.map((m) => ({ from: m.fromName, at: m.at, text: m.body })),
      };
    }

    if (op === 'send' || op === 'broadcast') {
      if (reach === 'off') {
        return { ok: false, error: 'Session messaging is turned off in Smart Terminal.' };
      }
      const body = String(request.message ?? '').trim();
      if (!body) return { ok: false, error: 'A message needs something in it.' };

      let targets;
      if (op === 'broadcast') {
        targets = audience;
      } else {
        const found = resolveRecipient(request.to, audience);
        if (found?.ambiguous) {
          return {
            ok: false,
            error:
              `More than one session you can reach is called that: ` +
              `${found.ambiguous.map((s) => `${s.name} (${s.id.slice(0, 8)})`).join(', ')}. ` +
              'Use the id.',
          };
        }
        if (!found) {
          return { ok: false, error: this.#whyNot(request.to, from, roster, reach) };
        }
        targets = [found];
      }

      if (!targets.length) {
        return {
          ok: false,
          error:
            reach === 'group'
              ? 'There is nobody else in your group to tell.'
              : 'There are no other sessions running.',
        };
      }

      const text = formatMessage({
        fromName: me.name,
        fromProfile: me.profile,
        groupName: me.groupName,
        text: body,
        broadcast: op === 'broadcast',
      });
      for (const target of targets) {
        this.store.queue({ from, to: target.id, fromName: me.name, body: text });
      }
      const delivered = this.flush();

      const who =
        op === 'broadcast'
          ? `${targets.length} session${targets.length === 1 ? '' : 's'}`
          : targets[0].name;
      const waiting = targets.length - delivered.filter((id) => targets.some((t) => t.id === id)).length;
      return {
        ok: true,
        detail:
          `Sent to ${who}.` +
          (waiting > 0
            ? ` ${waiting === targets.length ? (targets.length === 1 ? 'It is' : 'They are') : `${waiting} of them are`} ` +
              'not free to take it right now — working, or stopped on a question — so it is ' +
              'waiting in their inbox and arrives the moment they are.'
            : ' It arrived in their conversation.'),
      };
    }

    return { ok: false, error: `Unknown request: ${op}` };
  }

  /**
   * Deliver everything queued for a session that is free to receive it.
   *
   * Returns the sessions written to, so a caller can tell the sender whether the
   * message landed or is waiting.
   */
  flush() {
    const landed = [];
    /*
     * One message per session per pass.
     *
     * The body is written now and the Return follows seven hundred
     * milliseconds later, so two messages for the same session in one pass both
     * went into the same input box with nothing between them: the two bodies
     * were typed one after the other, the first Return submitted the pair as a
     * single mangled prompt, and the second submitted an empty line. Both were
     * marked delivered. Anything else queued for that session waits for the
     * next sweep, by which time its Return has landed and it is either free
     * again or busy with the answer.
     */
    const written = new Set();
    for (const message of this.store.pending(null, { undeliveredOnly: true })) {
      if (written.has(message.to)) continue;
      if (!this.isFree(message.to)) continue;
      if (!this.write(message.to, message.body)) continue;
      written.add(message.to);
      // The Return goes separately, or Claude's input box takes the text and
      // never submits it — the message would sit in the box looking delivered.
      setTimeout(() => this.write(message.to, '\r'), SUBMIT_DELAY_MS);
      this.store.markDelivered([message.id]);
      landed.push(message.to);
    }
    return landed;
  }
}

module.exports = { APP_SENDER, MessageBridge, SUBMIT_DELAY_MS };
