'use strict';

/**
 * Work on another of the person's computers.
 *
 * Two things, and they are the same thing underneath. **Sending work**: from
 * here, "do this on that computer" — it opens a Claude session there, in a
 * copy of the repository of its own, with what was asked. **Handing a session
 * over**: the session that is here goes on there — its conversation, the
 * branch it was on, and the changes not committed yet — and closes here once
 * the other computer has it. Either way the other computer says how it went:
 * working, finished, or stopped on something only the person can decide, and
 * what was decided can be said back from here.
 *
 * **Only between paired computers.** A request here runs code there. It
 * travels on a link (device-link.js) that only two computers the person
 * paired by hand can open, sealed end to end, so the company's server carries
 * it and can neither read it nor write one of its own. Who a request is from
 * is the key that link proved, never anything the request says about itself.
 *
 * **Nothing of theirs is touched.** The work runs in a worktree the app makes
 * for it, not in the folder the person works in on that computer; nothing is
 * committed or pushed by the app; what was already there is never written
 * over.
 *
 * Links are short: one to deliver a request, one each time there is news.
 * Hours pass between them and either computer may sleep, so what has not been
 * acknowledged is kept and said again when the other one is back.
 *
 * Everything it touches — the links, git and the disk, the sessions — is
 * handed to it, so the whole exchange runs in a test with two of these and
 * nothing else.
 */

const crypto = require('node:crypto');

const APP = 'work';
/**
 * A conversation or a patch goes in pieces, and the next piece waits for the
 * other computer to say it has the last. The server lets go of a link whose
 * far end has fallen megabytes behind, so nothing is sent faster than it is
 * taken; a megabyte at a time is well inside that once it is sealed and
 * written as text.
 */
const PART_BYTES = 1024 * 1024;
/** Past this, compacting the conversation is the answer, not sending it. */
const MAX_TRANSFER_BYTES = 256 * 1024 * 1024;
const PROMPT_MAX = 60000;
const SUMMARY_MAX = 2000;
/** How long the other computer has to prepare the folder and open the session before this one stops waiting. */
const ACCEPT_MS = 5 * 60 * 1000;
const ACK_MS = 30 * 1000;
const JOBS_KEEP = 200;
const STATES = ['sending', 'working', 'needs-you', 'done', 'ended', 'refused', 'failed'];

/**
 * What the session there is told beside the work itself: the person is not in
 * front of that computer, so how it ended has to be said in a line this app
 * can read and carry back.
 */
const REPORT_RULE = [
  'The person who asked for this is at another computer and will only be told how it ended.',
  'When you stop, make the last line of your message exactly one of:',
  'REMOTE-WORK: done — <one sentence on what was done>',
  'REMOTE-WORK: needs-you — <what has to be decided, so they can answer in a sentence>',
  'Do not commit or push unless the work says to.',
].join('\n');

/** How a turn ended, read from what the session last said: the line asked for above, or — without one — that it stopped. */
function readReport(said) {
  const text = String(said ?? '');
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  for (let at = lines.length - 1; at >= 0 && at >= lines.length - 6; at -= 1) {
    const found = /^REMOTE-WORK:\s*(done|needs-you)\b\s*[—:-]*\s*(.*)$/i.exec(lines[at]);
    if (found) return { state: found[1].toLowerCase(), summary: found[2].trim().slice(0, SUMMARY_MAX) };
  }
  // It stopped without saying which: a person has to look, and its last words are what there is to go on.
  return { state: 'needs-you', summary: (lines.slice(-3).join(' ') || 'It stopped without saying how it went.').slice(0, SUMMARY_MAX) };
}

function split(buffer) {
  const parts = [];
  for (let at = 0; at < buffer.length; at += PART_BYTES) parts.push(buffer.subarray(at, at + PART_BYTES));
  return parts;
}

/**
 * What has arrived on a link for this app and nobody has taken yet. A link is
 * listened to from the moment it is had, so an answer that comes back before
 * the code that wants it has asked is waiting for it rather than lost.
 */
function inboxOf(link) {
  if (!link.workInbox) {
    link.workInbox = [];
    link.on('message', (message) => {
      if (message?.app !== APP) return;
      link.workInbox.push(message);
      if (link.workInbox.length > 64) link.workInbox.shift();
    });
  }
  return link.workInbox;
}

/** One answer on a link, or the reason there was none. */
function reply(link, accept, ms, setTimer, clearTimer) {
  return new Promise((resolve, reject) => {
    const inbox = inboxOf(link);
    const waiting = inbox.findIndex((message) => accept(message));
    if (waiting >= 0) return resolve(inbox.splice(waiting, 1)[0]);
    let timer = null;
    const done = (fn, value) => {
      if (timer) clearTimer(timer);
      link.off?.('message', onMessage);
      link.off?.('close', onClose);
      fn(value);
    };
    const onMessage = (message) => {
      if (message?.app !== APP || !accept(message)) return;
      const at = inbox.indexOf(message);
      if (at >= 0) inbox.splice(at, 1);
      done(resolve, message);
    };
    const onClose = (reason) => done(reject, new Error(String(reason || 'The link to the other computer closed.')));
    timer = setTimer(() => done(reject, new Error('The other computer did not answer in time.')), ms);
    timer?.unref?.();
    link.on('message', onMessage);
    link.on('close', onClose);
  });
}

class RemoteWork {
  /**
   * @param {object} deps
   * @param {{ get(): object, set(next: object): void }} deps.store where the jobs are kept
   * @param {{ list(): Array<{key, label, online}>, connect(key, first): Promise<object>, label(): string }} deps.devices the paired computers; `connect` opens a link and sends `first` as its first message
   * @param {object} deps.files git and the disk: describe, patch, conversation (here); prepare, applyPatch, placeConversation (there)
   * @param {object} deps.sessions isFree, folderOf, titleOf, open, tell, close, note
   * @param {() => boolean} deps.accepts whether this computer takes work from its paired ones
   */
  constructor({ store, devices, files, sessions, accepts = () => true, notify = () => {}, emit = () => {}, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, log = () => {} }) {
    Object.assign(this, { store, devices, files, sessions, accepts, notify, emit, now, setTimer, clearTimer, log });
    /** Jobs being received right now, by id: their pieces, until the request is whole. */
    this.arriving = new Map();
    this.flushing = false;
  }

  // --- what is kept --------------------------------------------------------------------------

  jobs() {
    const kept = this.store.get()?.jobs;
    return Array.isArray(kept) ? kept : [];
  }

  job(id) {
    return this.jobs().find((one) => one.id === id) ?? null;
  }

  put(job) {
    const others = this.jobs().filter((one) => one.id !== job.id);
    this.store.set({ ...this.store.get(), jobs: [...others, job].slice(-JOBS_KEEP) });
    this.emit({ type: 'job', job: this.shown(job) });
    return job;
  }

  /** A job as a window may see it: everything but the conversation and the patch, which were never kept. */
  shown(job) {
    const { outbox: _outbox, ...rest } = job;
    return rest;
  }

  list() {
    return [...this.jobs()].sort((a, b) => String(b.at).localeCompare(String(a.at))).map((job) => this.shown(job));
  }

  computers() {
    return this.devices.list().map((one) => ({ key: one.key, label: one.label, online: Boolean(one.online) }));
  }

  computer(to) {
    const text = String(to ?? '').trim().toLowerCase();
    const all = this.devices.list();
    const found = all.find((one) => one.key === to) ?? all.find((one) => String(one.label).toLowerCase() === text) ?? all.filter((one) => String(one.label).toLowerCase().includes(text));
    const one = Array.isArray(found) ? (found.length === 1 ? found[0] : null) : found;
    if (!one) {
      const names = all.map((each) => each.label).join(', ');
      throw new Error(all.length ? `Which computer? Yours are: ${names}.` : 'No other computer of yours is paired with this one. Pair them first.');
    }
    if (!one.online) throw new Error(`${one.label} is not connected right now.`);
    return one;
  }

  // --- sending, from this computer -------------------------------------------------------------

  /**
   * Work for another computer: a session there, in a copy of this folder's
   * repository, with `prompt`. `askedBy` is the session here that asked, which
   * is told how it went.
   */
  async send({ to, prompt, title = '', folder, askedBy = null }) {
    const text = String(prompt ?? '').trim();
    if (!text) throw new Error('Say what the work is.');
    if (text.length > PROMPT_MAX) throw new Error('That is too long to send as one request.');
    const computer = this.computer(to);
    const here = await this.files.describe(folder, { needsPushed: false });
    const job = this.put({
      id: crypto.randomUUID(), direction: 'out', kind: 'new', to: { key: computer.key, label: computer.label },
      title: String(title || text.split('\n')[0]).slice(0, 80), repo: here.repo.ref ?? here.repo.remote, branch: here.repo.branch,
      state: 'sending', summary: '', askedBy, at: new Date(this.now()).toISOString(),
    });
    return this.deliver(job, { kind: 'new', title: job.title, prompt: text, repo: here.repo }, []);
  }

  /**
   * The session here goes on there. It has to be at its prompt — a
   * conversation cut in the middle of a turn is not one to continue — and
   * what it committed has to be on the remote, since the other computer gets
   * the branch from there. What is not committed travels with it.
   */
  async handOver({ to, sessionId, note = '' }) {
    const computer = this.computer(to);
    if (!(await this.sessions.isFree(sessionId))) throw new Error('That session is in the middle of something. Hand it over when it is back at its prompt.');
    const folder = await this.sessions.folderOf(sessionId);
    const here = await this.files.describe(folder, { needsPushed: true });
    const conversation = await this.files.conversation({ sessionId });
    if (!conversation) throw new Error('That session has no conversation to hand over yet.');
    const patch = await this.files.patch(here.root);
    const title = String((await this.sessions.titleOf(sessionId)) || 'session').slice(0, 80);
    const job = this.put({
      id: crypto.randomUUID(), direction: 'out', kind: 'handover', to: { key: computer.key, label: computer.label },
      title, repo: here.repo.ref ?? here.repo.remote, branch: here.repo.branch, state: 'sending', summary: '', askedBy: null,
      sessionId, at: new Date(this.now()).toISOString(),
    });
    const blobs = [{ what: 'conversation', data: conversation.data }, ...(patch ? [{ what: 'patch', data: patch }] : [])];
    const sent = await this.deliver(job, {
      kind: 'handover', title, prompt: String(note ?? '').trim().slice(0, PROMPT_MAX), repo: here.repo,
      conversation: { claudeSessionId: conversation.claudeSessionId, cwd: conversation.cwd, root: here.root },
    }, blobs);
    // It is there now: closed here, so two computers do not go on with the same work.
    if (sent.state === 'working') await this.sessions.close(sessionId);
    return sent;
  }

  async deliver(job, offer, blobs) {
    const total = blobs.reduce((sum, blob) => sum + blob.data.length, 0);
    let link = null;
    try {
      if (total > MAX_TRANSFER_BYTES) throw new Error('That conversation is too large to send. Compact it first, then hand it over.');
      const pieces = blobs.flatMap((blob) => split(blob.data).map((piece, seq) => ({ what: blob.what, seq, piece })));
      // The request is the link's first message: it is what says whose link this is, and it is sent as the link is opened.
      link = await this.devices.connect(job.to.key, { app: APP, t: 'offer', id: job.id, ...offer, from: { label: this.devices.label() }, parts: pieces.length, bytes: total });
      inboxOf(link);
      let refused = null;
      for (const [n, one] of pieces.entries()) {
        // One at a time: the next goes when this one is there. A refusal in the middle ends it.
        const got = reply(link, (m) => m.id === job.id && ((m.t === 'part-ack' && m.n === n) || m.t === 'refused'), ACK_MS, this.setTimer, this.clearTimer);
        link.send({ app: APP, t: 'part', id: job.id, n, what: one.what, seq: one.seq, data: one.piece.toString('base64') });
        const said = await got;
        if (said.t === 'refused') {
          refused = said;
          break;
        }
      }
      let answer = refused;
      if (!answer) {
        const answered = reply(link, (m) => m.id === job.id && (m.t === 'accepted' || m.t === 'refused'), ACCEPT_MS, this.setTimer, this.clearTimer);
        link.send({ app: APP, t: 'commit', id: job.id });
        answer = await answered;
      }
      if (answer.t === 'refused') return this.put({ ...job, state: 'refused', summary: String(answer.reason ?? 'It was refused.').slice(0, SUMMARY_MAX) });
      return this.put({ ...job, state: 'working', summary: '', folder: String(answer.folder ?? '') });
    } catch (error) {
      return this.put({ ...job, state: 'failed', summary: this.words(error) });
    } finally {
      link?.close();
    }
  }

  /** Something said from here to the session there: an answer to what it stopped on, or a change of mind. */
  async say({ id, text }) {
    const job = this.job(id);
    if (!job || job.direction !== 'out') throw new Error('That is not work this computer sent.');
    const words = String(text ?? '').trim().slice(0, PROMPT_MAX);
    if (!words) throw new Error('Say something.');
    const link = await this.devices.connect(job.to.key, { app: APP, t: 'say', id, text: words });
    try {
      const answer = await reply(link, (m) => m.id === id && (m.t === 'ack' || m.t === 'refused'), ACK_MS, this.setTimer, this.clearTimer);
      if (answer.t === 'refused') throw new Error(String(answer.reason ?? 'It could not be told.'));
    } finally {
      link.close();
    }
    return this.put({ ...job, state: 'working', summary: '' });
  }

  // --- receiving, on this computer -----------------------------------------------------------

  /**
   * A link another paired computer opened to here. Whatever is said on it
   * under this app's name is handled; the rest is not this module's. `first`
   * is a message that was already read off it — by whatever looked at it to
   * know the link was for this app — and is handled as the first one.
   */
  onLink(link, first = null) {
    // The key the link's handshake proved. What the server says a computer's key is authorises nothing.
    const from = { key: String(link.peer?.key ?? ''), label: String(link.peer?.label ?? 'another computer') };
    const take = (message) => {
      if (message?.app !== APP) return;
      void this.received(link, from, message).catch((error) => this.log(`remote work: ${this.words(error)}`));
    };
    link.on('message', take);
    if (first) take(first);
    link.on('close', () => {
      for (const [id, arriving] of this.arriving) if (arriving.link === link) this.arriving.delete(id);
    });
  }

  async received(link, from, message) {
    const id = String(message.id ?? '');
    if (!id || !from.key) return;
    if (message.t === 'offer') {
      if (!this.accepts()) return link.send({ app: APP, t: 'refused', id, reason: 'That computer is set not to take work from others.' });
      if (this.job(id)) return link.send({ app: APP, t: 'refused', id, reason: 'That request was already taken.' });
      if (Number(message.bytes) > MAX_TRANSFER_BYTES) return link.send({ app: APP, t: 'refused', id, reason: 'That is too large to take.' });
      this.arriving.set(id, { link, offer: message, parts: new Map(), bytes: 0 });
      return;
    }
    if (message.t === 'part') {
      const arriving = this.arriving.get(id);
      if (!arriving || arriving.link !== link) return;
      const piece = Buffer.from(String(message.data ?? ''), 'base64');
      arriving.bytes += piece.length;
      if (arriving.bytes > MAX_TRANSFER_BYTES) {
        this.arriving.delete(id);
        return link.send({ app: APP, t: 'refused', id, reason: 'That is too large to take.' });
      }
      const what = message.what === 'patch' ? 'patch' : 'conversation';
      if (!arriving.parts.has(what)) arriving.parts.set(what, []);
      arriving.parts.get(what)[Number(message.seq) || 0] = piece;
      // It is here: the next one may come.
      link.send({ app: APP, t: 'part-ack', id, n: message.n });
      return;
    }
    if (message.t === 'commit') {
      const arriving = this.arriving.get(id);
      if (!arriving || arriving.link !== link) return;
      this.arriving.delete(id);
      return this.take(link, from, id, arriving);
    }
    if (message.t === 'say') {
      const job = this.job(id);
      // Only the computer that sent the work may speak to its session.
      if (!job || job.direction !== 'in' || job.from.key !== from.key || !job.sessionId) return link.send({ app: APP, t: 'refused', id, reason: 'That work is not running there any more.' });
      await this.sessions.tell(job.sessionId, String(message.text ?? '').slice(0, PROMPT_MAX));
      this.put({ ...job, state: 'working', summary: '' });
      return link.send({ app: APP, t: 'ack', id });
    }
    if (message.t === 'status') {
      const job = this.job(id);
      if (!job || job.direction !== 'out' || job.to.key !== from.key) return;
      link.send({ app: APP, t: 'ack', id, seq: message.seq });
      return this.news(job, message);
    }
  }

  /** The request is whole: the folder is made, the session opened, and only then is it accepted. */
  async take(link, from, id, arriving) {
    const offer = arriving.offer;
    const kind = offer.kind === 'handover' ? 'handover' : 'new';
    const whole = (what) => (arriving.parts.has(what) ? Buffer.concat(arriving.parts.get(what).filter(Boolean)) : null);
    let job = { id, direction: 'in', kind, from, title: String(offer.title ?? 'work').slice(0, 80), repo: String(offer.repo?.ref ?? offer.repo?.remote ?? ''), branch: String(offer.repo?.branch ?? ''), state: 'sending', summary: '', sessionId: null, folder: '', outbox: [], seq: 0, at: new Date(this.now()).toISOString() };
    try {
      const made = await this.files.prepare({ id, kind, repo: offer.repo ?? {} });
      job.folder = made.folder;
      job.branch = made.branch ?? job.branch;
      const patch = whole('patch');
      if (patch) await this.files.applyPatch(made.folder, patch);
      let resume = null;
      let opensIn = made.folder;
      if (kind === 'handover') {
        const data = whole('conversation');
        if (!data) throw new Error('The conversation did not arrive.');
        const placed = await this.files.placeConversation({ folder: made.folder, conversation: offer.conversation ?? {}, data });
        resume = placed.id;
        // In the subfolder it was in there: a conversation is resumed from the folder it is filed under.
        opensIn = placed.cwd ?? made.folder;
      }
      job.sessionId = await this.sessions.open({ id, folder: opensIn, title: job.title, resume });
      const asked = String(offer.prompt ?? '').trim();
      const told = kind === 'handover'
        ? [`This conversation was handed over from ${from.label}: you are now on another computer, in ${made.folder}, on branch ${job.branch}. The changes that were not committed there came with it.`, asked, REPORT_RULE]
        : [`Work sent from ${from.label}, to do in ${made.folder} (branch ${job.branch}, a copy of the repository made for this).`, asked, REPORT_RULE];
      await this.sessions.tell(job.sessionId, told.filter(Boolean).join('\n\n'));
      job = this.put({ ...job, state: 'working' });
      link.send({ app: APP, t: 'accepted', id, folder: made.folder });
      this.notify(kind === 'handover' ? `A session came from ${from.label}` : `Work from ${from.label}`, job.title);
    } catch (error) {
      const reason = this.words(error);
      this.put({ ...job, state: 'failed', summary: reason });
      link.send({ app: APP, t: 'refused', id, reason });
    }
  }

  // --- how it went, from there to here -----------------------------------------------------

  jobOfSession(sessionId) {
    return this.jobs().find((one) => one.direction === 'in' && one.sessionId === sessionId && !['ended', 'failed'].includes(one.state)) ?? null;
  }

  /** The session of a job stopped: `turn` is how its last turn ended, as the transcript has it. */
  sessionStopped(sessionId, turn) {
    const job = this.jobOfSession(sessionId);
    if (!job) return;
    const report = turn?.state === 'awaiting-decision'
      ? { state: 'needs-you', summary: `It is waiting for an answer on that computer${turn.asking ? ` (${turn.asking})` : ''}.` }
      : readReport(turn?.said);
    this.report(job, report);
  }

  /** Its session is gone: closed, or the app quit. Whatever it had said last stands. */
  sessionEnded(sessionId) {
    const job = this.jobOfSession(sessionId);
    if (job) this.report(job, { state: 'ended', summary: job.state === 'done' ? job.summary : 'Its session was closed before it said it was done.' });
  }

  report(job, { state, summary }) {
    const seq = (job.seq ?? 0) + 1;
    const status = { seq, state, summary: String(summary ?? '').slice(0, SUMMARY_MAX), at: new Date(this.now()).toISOString() };
    // Only the latest matters to someone who was away: older news that never got through is dropped for it.
    this.put({ ...job, state, summary: status.summary, seq, outbox: [status] });
    void this.flush();
  }

  /** Say what has not been acknowledged yet. Called when there is news, and whenever a computer comes back. */
  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const job of this.jobs().filter((one) => one.direction === 'in' && one.outbox?.length)) {
        const online = this.devices.list().find((one) => one.key === job.from.key && one.online);
        if (!online) continue;
        let link = null;
        try {
          for (const status of job.outbox) {
            const news = { app: APP, t: 'status', id: job.id, ...status };
            // The first piece of news opens the link; any other goes on it.
            if (link) link.send(news);
            else link = await this.devices.connect(job.from.key, news);
            await reply(link, (m) => m.id === job.id && m.t === 'ack' && m.seq === status.seq, ACK_MS, this.setTimer, this.clearTimer);
          }
          const now = this.job(job.id);
          if (now) this.put({ ...now, outbox: (now.outbox ?? []).filter((one) => !job.outbox.some((sent) => sent.seq === one.seq)) });
        } catch (error) {
          this.log(`remote work: ${job.from.label} was not told (${this.words(error)}); it is kept for when it is back`);
        } finally {
          link?.close();
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /** News of work this computer sent: kept, shown, and told to the session that asked for it. */
  news(job, status) {
    if ((status.seq ?? 0) <= (job.seenSeq ?? 0)) return;
    const state = STATES.includes(status.state) ? status.state : 'working';
    const summary = String(status.summary ?? '').slice(0, SUMMARY_MAX);
    this.put({ ...job, state, summary, seenSeq: status.seq });
    if (state === 'working') return;
    const said = state === 'done' ? `finished: ${summary}` : state === 'needs-you' ? `needs you: ${summary}` : `ended: ${summary}`;
    this.notify(`${job.to.label} · ${job.title}`, said);
    if (job.askedBy) {
      void Promise.resolve(this.sessions.note(job.askedBy, `[Smart Terminal · from your computer ${job.to.label}] "${job.title}" ${said}${state === 'needs-you' ? `\nTo answer it there, use tell_remote_work with id ${job.id}.` : ''}`)).catch(() => {});
    }
  }

  words(error) {
    return String(error?.message ?? error ?? 'It did not work.').split('\n')[0].slice(0, 300);
  }
}

module.exports = { RemoteWork, readReport, REPORT_RULE, APP };
