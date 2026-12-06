'use strict';

/**
 * The Code Reviewer's bot, the half that runs on this machine.
 *
 * Teams cannot reach a laptop, so it talks to a small Function in Azure that
 * leaves every message on a queue (azure/bot-relay). This reads that queue,
 * decides what each message asks for (teams-bot-brain.js), does it through the
 * Code Reviewer's own verbs, and answers through the Bot Connector — as the bot,
 * which is what makes a direct message arrive from the Code Reviewer and not
 * from a person.
 *
 * It also writes first. Once somebody has the bot installed, Teams tells it so
 * and the conversation is remembered; from then on anything the app wants to
 * say to that person privately goes through the bot, with buttons that act on
 * the pull request it is about. Somebody the bot has never met is still reached
 * the old way, through Graph, and the screen says which is which.
 */

const brain = require('./teams-bot-brain');
const { card, tagged } = require('./teams-send');
const { closed, authorAsk, authorCanFix } = require('./review-rules');

const LOGIN = 'https://login.microsoftonline.com';
const QUIET_AFTER_MS = 10 * 60 * 1000;
const FAST_MS = 5000;
const SLOW_MS = 20000;
const BACKOFF_MS = 60000;
const MAX_DEQUEUE = 5;

class NoRoute extends Error {}

// ── the queue ───────────────────────────────────────────────────────────────

const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function parseQueue(xml) {
  const out = [];
  for (const [, block] of String(xml).matchAll(/<QueueMessage>([\s\S]*?)<\/QueueMessage>/g)) {
    const field = (name) => unxml((new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block) || [])[1] ?? '');
    out.push({ id: field('MessageId'), popReceipt: field('PopReceipt'), text: field('MessageText'), dequeueCount: Number(field('DequeueCount')) || 1 });
  }
  return out;
}

/** The Functions runtime writes base64 by default; plain JSON is accepted too. */
function decode(text) {
  const trimmed = String(text).trim();
  return JSON.parse(trimmed.startsWith('{') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8'));
}

// ── the bot ─────────────────────────────────────────────────────────────────

class TeamsBot {
  /**
   * @param store   the Teams extension's store: settings, secrets and its people
   * @param review  { call(name, args) } — the Code Reviewer's verbs
   */
  constructor({ store, review, fetch, now = Date.now, log = () => {}, changed = () => {} }) {
    this.store = store;
    this.review = review;
    this.fetch = fetch;
    this.now = now;
    this.log = log;
    this.changed = changed;
    this.timer = null;
    this.running = false;
    this.token = null;
    this.lastHeard = 0;
    this.lastError = null;
    this.counts = {};
    this.inFlight = new Set();
  }

  // --- configuration ---------------------------------------------------------

  config() {
    return {
      tenantId: this.store.setting('bot.tenantId', ''),
      appId: this.store.setting('bot.appId', ''),
      secret: this.store.secret('bot.secret') ?? '',
      queueUrl: this.store.setting('bot.queueUrl', ''),
      queueSas: this.store.secret('bot.queueSas') ?? '',
    };
  }

  ready() {
    const c = this.config();
    return Boolean(c.tenantId && c.appId && c.secret && c.queueUrl && c.queueSas);
  }

  /** For the screen. Never a secret. */
  state() {
    const c = this.config();
    return {
      ready: this.ready(),
      running: this.running,
      tenantId: c.tenantId,
      appId: c.appId,
      queueUrl: c.queueUrl,
      hasSecret: Boolean(c.secret),
      hasQueueKey: Boolean(c.queueSas),
      people: Object.values(this.people()).map((p) => ({ name: p.name ?? null, address: p.address ?? null, since: p.since ?? null })),
      rooms: Object.entries(this.rooms()).map(([id, room]) => ({ id, name: room.name, kind: room.kind })),
      lastHeard: this.lastHeard || null,
      lastError: this.lastError,
    };
  }

  save({ tenantId, appId, secret, queueUrl, queueSas } = {}) {
    const text = (value) => (typeof value === 'string' ? value.trim() : null);
    if (text(queueUrl) && !/^https:\/\/[a-z0-9]+\.queue\.core\.windows\.net\/[a-z0-9-]+\/?$/i.test(text(queueUrl))) {
      throw new Error('The queue address looks like https://<account>.queue.core.windows.net/<queue>.');
    }
    if (text(tenantId) !== null) this.store.setSetting('bot.tenantId', text(tenantId));
    if (text(appId) !== null) this.store.setSetting('bot.appId', text(appId));
    if (text(queueUrl) !== null) this.store.setSetting('bot.queueUrl', text(queueUrl).replace(/\/+$/, ''));
    // A blank secret field means "keep the one you have", never "forget it".
    if (text(secret)) this.store.setSecret('bot.secret', text(secret));
    if (text(queueSas)) this.store.setSecret('bot.queueSas', text(queueSas).replace(/^\?/, ''));
    this.token = null;
    if (this.ready()) this.start();
    this.changed();
    return this.state();
  }

  // --- who it knows ------------------------------------------------------------

  people() {
    try {
      return JSON.parse(this.store.setting('bot.people', '{}')) ?? {};
    } catch {
      return {};
    }
  }

  remember(aadObjectId, patch) {
    if (!aadObjectId) return null;
    const all = this.people();
    const had = all[aadObjectId] ?? { since: this.now() };
    all[aadObjectId] = { ...had, ...patch, updatedAt: this.now() };
    this.store.setSetting('bot.people', JSON.stringify(all));
    return all[aadObjectId];
  }

  personByAddress(address) {
    const wanted = String(address ?? '').toLowerCase();
    if (!wanted) return null;
    return Object.entries(this.people()).find(([, p]) => String(p.address ?? '').toLowerCase() === wanted) ?? null;
  }

  /** Whether a private message to this address can go through the bot. */
  canReach(address) {
    return this.ready() && Boolean(this.personByAddress(address));
  }

  // --- the chats and channels it was added to ------------------------------------

  rooms() {
    try {
      return JSON.parse(this.store.setting('bot.rooms', '{}')) ?? {};
    } catch {
      return {};
    }
  }

  #saveRooms(all) {
    this.store.setSetting('bot.rooms', JSON.stringify(all));
    this.changed();
  }

  /**
   * A chat or a channel, kept the moment the bot is added to it or spoken to there.
   *
   * Being added is the only time it learns how to write there first. A name
   * somebody gave it here outlasts whatever Teams calls it; a group chat often has
   * no name at all, so it starts as one that can be told apart and renamed.
   */
  rememberRoom(activity, ref) {
    const all = this.rooms();
    const channel = activity.conversation.conversationType === 'channel';
    // A channel's id carries the thread it was spoken in; the room is the channel.
    const id = String(ref.conversationId).split(';messageid=')[0];
    const data = activity.channelData ?? {};
    const told = channel
      ? [data.team?.name, data.channel?.name].filter(Boolean).join(' / ')
      : activity.conversation.name;
    const had = all[id];
    const name = had?.named ? had.name : (String(told ?? '').trim() || had?.name || `${channel ? 'Channel' : 'Group chat'} ${id.slice(-6)}`);
    if (had && had.name === name && had.serviceUrl === ref.serviceUrl) return had;
    all[id] = { ...had, name, kind: channel ? 'channel' : 'chat', serviceUrl: ref.serviceUrl, tenantId: ref.tenantId };
    this.#saveRooms(all);
    return all[id];
  }

  forgetRoom(id) {
    const all = this.rooms();
    delete all[id];
    this.#saveRooms(all);
    return this.state();
  }

  renameRoom(id, name) {
    const clean = String(name ?? '').trim().replace(/^#+/, '').trim().slice(0, 80);
    if (!clean) throw new Error('A chat needs a name — the one a sender will ask for it by.');
    const all = this.rooms();
    if (!all[id]) throw new Error('The bot is not in that chat any more.');
    if (Object.entries(all).some(([other, room]) => other !== id && room.name.toLowerCase() === clean.toLowerCase())) {
      throw new Error(`There is already a chat called “${clean}”.`);
    }
    all[id] = { ...all[id], name: clean, named: true };
    this.#saveRooms(all);
    return this.state();
  }

  /** A chat or channel by the name a sender asks for it by. */
  roomNamed(name) {
    const wanted = String(name ?? '').trim().replace(/^#+/, '').trim().toLowerCase();
    if (!wanted || !this.ready()) return null;
    const found = Object.entries(this.rooms()).find(([, room]) => room.name.toLowerCase() === wanted);
    return found ? { id: found[0], ...found[1] } : null;
  }

  /** Into a chat or channel, as the bot, somebody tagged if somebody is meant. */
  async sendToRoom(room, message, tag = null) {
    await this.post({ conversationId: room.id, serviceUrl: room.serviceUrl }, {
      type: 'message',
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: tagged(this.cardFor(message), tag) }],
    });
    if (message.about?.repoId) {
      const all = this.rooms();
      if (all[room.id]) {
        all[room.id].about = { repoId: message.about.repoId, prId: message.about.prId };
        this.store.setSetting('bot.rooms', JSON.stringify(all));
      }
    }
    return { ok: true, how: 'bot' };
  }

  // --- snoozed reminders ---------------------------------------------------------

  snoozes() {
    try {
      return JSON.parse(this.store.setting('bot.snoozes', '{}')) ?? {};
    } catch {
      return {};
    }
  }

  /** Whether the reminders about this pull request are put off right now. */
  snoozed(repoId, prId) {
    const until = this.snoozes()[`${repoId}#${prId}`];
    return Boolean(until && until > this.now());
  }

  /**
   * A repository moved to another forge: its numbers mean other pull requests
   * now. What was snoozed by number, what a chat or a person was last talking
   * about, and the buttons on cards sent before — none of it is about the new
   * pull request with that number.
   */
  forgetRepo(repoId) {
    const snoozes = this.snoozes();
    for (const key of Object.keys(snoozes)) if (key.startsWith(`${repoId}#`)) delete snoozes[key];
    this.store.setSetting('bot.snoozes', JSON.stringify(snoozes));
    for (const [setting, all] of [['bot.people', this.people()], ['bot.rooms', this.rooms()]]) {
      for (const one of Object.values(all)) if (one?.about?.repoId === repoId) delete one.about;
      this.store.setSetting(setting, JSON.stringify(all));
    }
    const moved = this.movedAt();
    moved[repoId] = this.now();
    this.store.setSetting('bot.moved', JSON.stringify(moved));
  }

  movedAt() {
    try {
      return JSON.parse(this.store.setting('bot.moved', '{}')) ?? {};
    } catch {
      return {};
    }
  }

  snooze(repoId, prId, days) {
    const all = this.snoozes();
    for (const [key, until] of Object.entries(all)) if (until <= this.now()) delete all[key];
    const until = this.now() + days * 24 * 60 * 60 * 1000;
    all[`${repoId}#${prId}`] = until;
    this.store.setSetting('bot.snoozes', JSON.stringify(all));
    return until;
  }

  // --- the Bot Connector -----------------------------------------------------------

  async accessToken() {
    if (this.token && this.token.expires > this.now() + 60_000) return this.token.value;
    const { tenantId, appId, secret } = this.config();
    const response = await this.fetch(`${LOGIN}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: appId, client_secret: secret, scope: 'https://api.botframework.com/.default' }).toString(),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) throw new Error(data.error_description || `signing the bot in answered ${response.status}`);
    this.token = { value: data.access_token, expires: this.now() + (Number(data.expires_in) || 3600) * 1000 };
    return this.token.value;
  }

  async connector(serviceUrl, path, { method = 'GET', body } = {}) {
    const base = String(serviceUrl).replace(/\/+$/, '');
    if (!/^https:\/\//.test(base)) throw new Error('The conversation has no service to answer through');
    const response = await this.fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error(`Teams answered ${response.status}`);
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  }

  /** Who is writing, as an address the people list knows. */
  async addressOf(activity) {
    const known = this.people()[activity.from?.aadObjectId];
    if (known?.address) return known.address;
    try {
      const member = await this.connector(
        activity.serviceUrl,
        `/v3/conversations/${encodeURIComponent(activity.conversation.id)}/members/${encodeURIComponent(activity.from.id)}`,
      );
      return String(member.email || member.userPrincipalName || '').toLowerCase() || null;
    } catch (error) {
      this.log(`teams bot: could not read who wrote: ${error.message}`);
      return null;
    }
  }

  async post(ref, activity) {
    return this.connector(ref.serviceUrl, `/v3/conversations/${encodeURIComponent(ref.conversationId)}/activities`, { method: 'POST', body: activity });
  }

  // --- saying things -----------------------------------------------------------------

  /** The same card the rest of Teams gets, with buttons that act when it is about a pull request. */
  cardFor(message) {
    const base = card(message);
    const about = message.about;
    if (!about?.repoId || !about?.prId) return base;
    const submit = (title, data) => ({ type: 'Action.Submit', title, data: { ...data, repoId: about.repoId, prId: about.prId, issuedAt: this.now() } });
    return {
      ...base,
      actions: [
        ...base.actions,
        submit('Ver hallazgos', { action: 'findings' }),
        submit('¿Se puede mergear?', { action: 'mergestatus' }),
        submit('Volver a revisar', { action: 'rereview' }),
        submit('Posponer 1 día', { action: 'snooze', days: 1 }),
      ],
    };
  }

  /**
   * A private message from the bot. Throws NoRoute when this person has never
   * had the bot installed, so the caller can reach them another way.
   */
  async sendTo(address, message) {
    const found = this.personByAddress(address);
    if (!this.ready() || !found) throw new NoRoute('The bot has not met them yet.');
    const [aad, ref] = found;
    await this.post(ref, {
      type: 'message',
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: this.cardFor(message) }],
    });
    if (message.about?.repoId) this.remember(aad, { about: { repoId: message.about.repoId, prId: message.about.prId } });
    return { ok: true, how: 'bot' };
  }

  async say(ref, text, extra = {}) {
    return this.post(ref, { type: 'message', text, textFormat: 'markdown', ...extra });
  }

  // --- listening ----------------------------------------------------------------------

  start() {
    if (this.timer || !this.ready()) return;
    this.running = true;
    const loop = async () => {
      let wait = this.now() - this.lastHeard < QUIET_AFTER_MS ? FAST_MS : SLOW_MS;
      try {
        await this.tick();
        if (this.lastError) {
          this.lastError = null;
          this.changed();
        }
      } catch (error) {
        const said = String(error?.message ?? error);
        if (said !== this.lastError) {
          this.lastError = said;
          this.changed();
        }
        wait = BACKOFF_MS;
      }
      if (this.running) this.timer = setTimeout(loop, wait);
    };
    this.timer = setTimeout(loop, 0);
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  queueCall(path, init = {}) {
    const { queueUrl, queueSas } = this.config();
    const join = path.includes('?') ? '&' : '?';
    return this.fetch(`${queueUrl}${path}${join}${queueSas}`, { ...init, headers: { 'x-ms-version': '2021-12-02', ...(init.headers ?? {}) } });
  }

  async tick() {
    if (!this.ready()) return 0;
    const response = await this.queueCall('/messages?numofmessages=16&visibilitytimeout=90');
    if (!response.ok) throw new Error(response.status === 403 ? 'The queue key was refused; it may have expired.' : `Reading the queue answered ${response.status}`);
    const messages = parseQueue(await response.text());
    for (const message of messages) {
      let handled = false;
      try {
        const { activity } = decode(message.text);
        await this.handle(activity);
        handled = true;
      } catch (error) {
        this.log(`teams bot: ${error.message}`);
      }
      // Answered, or tried too often to be worth trying again: either way it is done.
      if (handled || message.dequeueCount >= MAX_DEQUEUE) {
        await this.queueCall(`/messages/${encodeURIComponent(message.id)}?popreceipt=${encodeURIComponent(message.popReceipt)}`, { method: 'DELETE' });
      }
    }
    if (messages.length) {
      this.lastHeard = this.now();
      this.changed();
    }
    return messages.length;
  }

  /** One thing Teams said. */
  async handle(activity) {
    if (!activity?.conversation?.id || !activity.serviceUrl) return;
    const personal = activity.conversation.conversationType === 'personal' || !activity.conversation.conversationType;
    const aad = activity.from?.aadObjectId;
    const ref = { conversationId: activity.conversation.id, serviceUrl: activity.serviceUrl, tenantId: activity.conversation.tenantId ?? activity.channelData?.tenant?.id ?? null };

    // Installed, or added to a chat: the one moment the bot learns how to write to somebody first.
    if (activity.type === 'conversationUpdate' || activity.type === 'installationUpdate') {
      if (personal && aad) {
        const address = await this.addressOf(activity);
        this.remember(aad, { ...ref, address, name: activity.from?.name ?? null });
        this.changed();
      }
      if (!personal) {
        const bot = activity.recipient?.id;
        const removed = activity.action === 'remove' || (activity.membersRemoved ?? []).some((member) => member.id === bot);
        if (removed) this.forgetRoom(ref.conversationId.split(';messageid=')[0]);
        else this.rememberRoom(activity, ref);
      }
      return;
    }
    if (activity.type !== 'message') return;

    const address = await this.addressOf(activity);
    const known = personal && aad ? this.remember(aad, { ...ref, address, name: activity.from?.name ?? null }) : null;
    const room = personal ? null : this.rememberRoom(activity, ref);
    const command = brain.readCommand(activity, known?.about ?? room?.about ?? null);
    if (!command) return;
    const reply = (text, extra) => this.say(ref, text, extra);

    if (command.action === 'help') return reply(brain.HELP);
    if (command.action === 'unknown') return reply(`No entendí eso.\n\n${brain.HELP}`);
    if (!command.repoId || !command.prId) {
      return reply('¿Sobre qué PR? Usá los botones de uno de mis mensajes, o respondé a uno de ellos.');
    }
    // A button on a card from before the repository moved names a pull request of the forge it left.
    const movedAt = this.movedAt()[command.repoId];
    if (movedAt && command.from === 'button' && (!command.issuedAt || command.issuedAt < movedAt)) {
      return reply('Ese mensaje es de antes de que el repositorio se mudara a otro servidor: ese número ya es otro PR. Usá los botones de un mensaje nuevo.');
    }

    const view = await this.review.call('pr', { repoId: command.repoId, prId: command.prId });
    if (!view || view.ok === false || !view.pr) return reply('Ese PR ya no está entre los que sigo.');
    const author = brain.isAuthor({
      senderAddress: address,
      people: this.store.people(),
      provider: view.repo?.provider,
      author: view.pr.author,
    });
    if (!author) return reply(`Eso lo puede pedir sólo el autor del PR #${view.pr.id}.`);

    const key = { conversation: ref.conversationId, pr: `${command.repoId}#${command.prId}`, action: command.action };
    // Looking costs nothing and changes nothing: only what acts is counted.
    if (command.action !== 'findings' && command.action !== 'mergestatus') {
      const refused = brain.withinCaps(this.counts, key, this.now());
      if (refused) return reply(refused);
      // Updating the branch and re-running are counted when they start: one the reviewer does not offer did nothing.
      if (command.action !== 'update' && command.action !== 'rerun') brain.countIn(this.counts, key, this.now());
    }
    if (aad) this.remember(aad, { about: { repoId: command.repoId, prId: command.prId } });
    return this.act(command, view, ref);
  }

  /** Doing it. The slow ones answer at once and again when they are done. */
  async act(command, view, ref) {
    const pr = view.pr;
    const label = `#${pr.id} ${pr.title}`;
    // Open the way the Code Reviewer means it, not a guess at its fields.
    const open = (view.findings ?? []).filter((f) => !closed(f));
    const finding = command.findingId ? (view.findings ?? []).find((f) => f.id === command.findingId) : null;
    if (command.findingId && !finding) return this.say(ref, 'Ese hallazgo ya no está en este PR.');

    switch (command.action) {
      case 'findings': {
        if (!open.length) return this.say(ref, `No hay hallazgos abiertos en ${label}.`);
        return this.post(ref, {
          type: 'message',
          attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: findingsCard(view, open, this.now()) }],
        });
      }
      case 'mergestatus': {
        const status = await this.mergeStatusOf(command);
        if (!status) return this.say(ref, `No sé cómo está ${label}: abrilo en el Code Reviewer.`);
        return this.post(ref, {
          type: 'message',
          attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: mergeStatusCard(view, status, this.now(), open.length) }],
        });
      }
      case 'update': {
        // Only when the Code Reviewer offers it for this head: held on being behind (or behind), and a way to do it from here.
        const status = await this.mergeStatusOf(command);
        if (!status?.open) return this.say(ref, `${label} ya no está abierto.`);
        if (!status.update) return this.say(ref, `No veo que \`${pr.sourceBranch}\` esté atrás de \`${pr.targetBranch}\`: no hay nada que actualizar.`);
        if (!status.update.how) return this.say(ref, `La rama está atrás de \`${pr.targetBranch}\`, pero desde acá no se puede actualizar (es de un fork, o no hay copia del repositorio). ${authorAsk('behind', pr.targetBranch)}`);
        return this.slow(ref, `update:${command.repoId}#${command.prId}`, `Traigo \`${pr.targetBranch}\` a \`${pr.sourceBranch}\` (merge, nunca forzado). Te aviso.`, async () => {
          const out = await this.review.call('updateBranch', { repoId: command.repoId, prId: command.prId, style: 'merge' });
          if (out?.ok === false) {
            return out.refusal?.reason === 'conflicts'
              ? `No se pudo: hay conflictos con \`${pr.targetBranch}\`, así que no subí nada. ${authorAsk('conflicts', pr.targetBranch)}\n\n${out.error}`
              : `No pude actualizar la rama: ${out.error}`;
          }
          return `Listo: ${out?.message ?? 'la rama está al día.'}`;
        }, () => this.countStep(ref, command));
      }
      case 'rerun': {
        const status = await this.mergeStatusOf(command);
        if (!status?.open) return this.say(ref, `${label} ya no está abierto.`);
        if (!status.rerun) return this.say(ref, 'No hay un build fallado que pueda volver a correr desde acá (o el servidor de CI no lo permite). Mirá el link del build en el PR.');
        return this.slow(ref, `rerun:${command.repoId}#${command.prId}`, `Vuelvo a correr ${status.rerun.names.join(', ')}. Te aviso.`, async () => {
          const out = await this.review.call('rerunBuild', { repoId: command.repoId, prId: command.prId });
          return out?.ok === false ? `No pude volver a correrlo: ${out.error}` : `Listo: ${out?.message ?? 'lo volví a correr.'}`;
        }, () => this.countStep(ref, command));
      }
      case 'snooze': {
        const until = this.snooze(command.repoId, command.prId, command.days);
        return this.say(ref, `Listo: no te recuerdo nada de ${label} hasta el ${new Date(until).toLocaleDateString('es')}.`);
      }
      case 'resolve': {
        const out = await this.review.call('closeFinding', { findingId: finding.id, closed: true });
        return this.say(ref, out?.ok === false ? `No pude marcarlo: ${out.error}` : `Marqué como resuelto: **${finding.title}**.`);
      }
      case 'rereview':
        return this.slow(ref, `rereview:${command.repoId}#${command.prId}`, `Arranco a revisar ${label} de nuevo. Te aviso cuando termine.`, async () => {
          const out = await this.review.call('review', { repoId: command.repoId, prId: command.prId });
          if (out?.ok === false) return `No pude revisar ${label}: ${out.error}`;
          const after = await this.review.call('pr', { repoId: command.repoId, prId: command.prId });
          const left = (after?.findings ?? []).filter((f) => !closed(f)).length;
          return `Terminé de revisar ${label}. ${left ? `Quedan ${left} hallazgos abiertos.` : 'No quedan hallazgos abiertos.'}`;
        });
      case 'fix':
        return this.slow(ref, `fix:${finding.id}`, `Arreglo **${finding.title}** y subo el commit a \`${pr.sourceBranch}\`. Te aviso.`, async () => {
          const fixed = await this.review.call('fix', { findingId: finding.id, note: 'Asked for by the author of the pull request, from Teams.' });
          if (fixed?.ok === false) return `No pude arreglarlo: ${fixed.error}`;
          const fix = fixed?.fix;
          if (!fix || fix.state !== 'COMMITTED' || !fix.sha) return 'Lo intenté pero no quedó un commit. Conviene mirarlo con una persona.';
          const back = await this.review.call('giveBack', { repoId: command.repoId, prId: command.prId, upToFixId: fix.id });
          if (back?.ok === false) return `El arreglo quedó hecho pero no pude pasarlo al repositorio: ${back.error}`;
          // Never forced, and only the pull request's own branch: the reviewer's push refuses anything else.
          const pushed = await this.review.call('push', { repoId: command.repoId, prId: command.prId });
          if (pushed?.ok === false) return `El arreglo está commiteado pero no pude subirlo: ${pushed.error}`;
          return `Subí el arreglo de **${finding.title}** a \`${pr.sourceBranch}\` (commit \`${String(fix.sha).slice(0, 8)}\`). Si no te convence, se puede deshacer desde el Code Reviewer.`;
        });
      default:
        return this.say(ref, brain.HELP);
    }
  }

  countStep(ref, command) {
    brain.countIn(this.counts, { conversation: ref.conversationId, pr: `${command.repoId}#${command.prId}`, action: command.action }, this.now());
  }

  /**
   * The Code Reviewer's own judgement of whether it merges (service.mergeStatus,
   * the same as its board row), or null when it would not say. Read fresh —
   * the pull request, its build, its target's rules (at most once a minute
   * per pull request) — so a build that went green since is not reported red.
   */
  async mergeStatusOf(command) {
    const out = await Promise.resolve().then(() => this.review.call('mergeStatus', { repoId: command.repoId, prId: command.prId, fresh: true })).catch(() => null);
    return out && out.ok !== false ? out.status ?? null : null;
  }

  /** Answer now, do it without holding the queue, and answer again with how it went. `started` runs only when it does start (a second press does not count). */
  async slow(ref, key, starting, work, started = null) {
    if (this.inFlight.has(key)) return this.say(ref, 'Eso ya está en marcha.');
    this.inFlight.add(key);
    started?.();
    await this.say(ref, starting);
    void work()
      .then((text) => this.say(ref, text))
      .catch((error) => this.say(ref, `Algo salió mal: ${String(error?.message ?? error)}`))
      .catch((error) => this.log(`teams bot: could not report back: ${error.message}`))
      .finally(() => this.inFlight.delete(key));
    return null;
  }
}

/** The heading of each reason a merge is held on, in the bot's words. */
const HELD = {
  conflicts: 'Tiene conflictos', 'checks-failed': 'El build falló', 'checks-pending': 'El build no terminó', checks: 'Falta un check requerido',
  behind: 'La rama está atrás', draft: 'Es un borrador', approvals: 'Faltan aprobaciones', 'changes-requested': 'Hay cambios pedidos',
  blocked: 'Lo bloquea la protección de la rama', migrations: 'Choca un número de migración', rights: 'No tengo permiso para mergearlo',
  // The refusals of the last merge tried from here.
  busy: 'El servidor estaba ocupado', network: 'El servidor no respondió', strategy: 'Esa forma de mergear no está permitida',
  'head-moved': 'Llegaron commits nuevos', 'branch-gone': 'La rama no está en el servidor', gone: 'El PR ya no está en el servidor', unknown: 'El último merge fue rechazado',
};

/**
 * Whether it merges, as the Code Reviewer judges it (the board's "Can't
 * merge" reason, in its words), what the author can do, and the step the
 * bot can take for them: update the branch, run the build again.
 */
function mergeStatusCard(view, status, now = Date.now(), openFindings = 0) {
  const pr = view.pr;
  const data = (action) => ({ action, repoId: view.repo?.id ?? pr.repoId, prId: pr.id, issuedAt: now });
  const body = [{ type: 'TextBlock', text: `#${pr.id} ${pr.title}`, weight: 'Bolder', size: 'Medium', wrap: true }];
  const actions = [];
  const blocked = status.open ? status.blocked : null;
  if (!status.open) {
    body.push({ type: 'TextBlock', text: status.state === 'MERGED' ? 'Ya está mergeado.' : 'Ya no está abierto.', wrap: true });
    // After the merge: the target's build of the merge commit, as the Code Reviewer watched it.
    const after = status.state === 'MERGED' ? status.afterMerge : null;
    const target = `\`${after?.targetBranch || pr.targetBranch || 'el destino'}\``;
    const sha = after?.mergeCommit ? ` (${String(after.mergeCommit).slice(0, 7)})` : '';
    if (after?.state === 'RED' && after.alreadyRed) {
      body.push({ type: 'TextBlock', text: `${target} está en rojo, pero ya lo estaba antes de este merge: no lo rompió esto.`, wrap: true, isSubtle: true });
    } else if (after?.state === 'RED') {
      const names = (after.failed ?? []).map((one) => one.name).slice(0, 5).join(', ');
      body.push({ type: 'TextBlock', text: `Pero el build de ${target} quedó en rojo después del merge${sha}${names ? `: ${names}` : ''}.`, weight: 'Bolder', color: 'Attention', wrap: true });
      const opened = after.opened;
      body.push({
        type: 'TextBlock',
        text: opened
          ? `Ya hay un PR abierto para ${opened.kind === 'revert' ? 'revertirlo' : 'arreglarlo'}: #${opened.prId} (rama \`${opened.branch}\`).`
          : 'Desde el Code Reviewer se puede arreglar en una rama nueva o revertir el merge, siempre como un PR nuevo.',
        wrap: true,
        isSubtle: true,
      });
      if (opened?.url) actions.push({ type: 'Action.OpenUrl', title: `Ver #${opened.prId}`, url: opened.url });
      actions.push(...(after.failed ?? []).filter((one) => one?.url).slice(0, 5).map((one) => ({ type: 'Action.OpenUrl', title: `Build: ${String(one.name).slice(0, 40)}`, url: one.url })));
    } else if (after?.state === 'GREEN') {
      body.push({ type: 'TextBlock', text: `Y el build de ${target} pasó después del merge${sha}.`, wrap: true, isSubtle: true });
    } else if (after?.state === 'WATCHING') {
      body.push({ type: 'TextBlock', text: `Estoy mirando el build de ${target} después del merge${sha}.`, wrap: true, isSubtle: true });
    } else if (after?.state === 'UNKNOWN') {
      body.push({ type: 'TextBlock', text: `No sé cómo quedó el build de ${target} después del merge${sha}: no informó nada mientras lo miraba.`, wrap: true, isSubtle: true });
    }
  } else if (!blocked) {
    body.push({ type: 'TextBlock', text: 'Por lo último que sé, nada lo frena en el servidor: ni conflictos, ni el build, ni la rama, ni las aprobaciones.', wrap: true });
    if (openFindings) body.push({ type: 'TextBlock', text: `Quedan ${openFindings} hallazgo${openFindings === 1 ? '' : 's'} abierto${openFindings === 1 ? '' : 's'} de la revisión.`, isSubtle: true, wrap: true });
  } else {
    body.push({ type: 'TextBlock', text: (blocked.title === 'Review requested' ? 'Hay una revisión pedida sin responder' : HELD[blocked.reason]) ?? 'No se puede mergear todavía', weight: 'Bolder', color: 'Attention', wrap: true });
    // The reason in the author's language, built from the facts (the forge's own words after it); the English sentence only when there is none.
    body.push({ type: 'TextBlock', text: blocked.es || blocked.message, wrap: true, isSubtle: true, spacing: 'None' });
    const failed = (status.hold?.checks ?? status.refusal?.checks ?? []).filter((one) => one?.url).slice(0, 5);
    if (blocked.reason === 'checks-failed' && failed.length) actions.push(...failed.map((one) => ({ type: 'Action.OpenUrl', title: `Build: ${String(one.name).slice(0, 40)}`, url: one.url })));
    // What is only ours to get past (our token's rights, a busy server, a strategy) is not sent to the author to chase.
    body.push({ type: 'TextBlock', text: authorCanFix(blocked) ? authorAsk(blocked.reason, pr.targetBranch) : 'Esto no depende de vos: lo vemos desde el Code Reviewer.', wrap: true });
    if (blocked.step === 'update-branch') actions.unshift({ type: 'Action.Submit', title: 'Actualizar la rama', data: data('update') });
    // Only for the red build it is about: offered beside conflicts it would only spend a run.
    if (status.rerun && blocked.reason === 'checks-failed') actions.unshift({ type: 'Action.Submit', title: 'Volver a correr el build', data: data('rerun') });
  }
  if (pr.url) actions.push({ type: 'Action.OpenUrl', title: 'Abrir el PR', url: pr.url });
  return { type: 'AdaptiveCard', $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', version: '1.4', body, actions };
}

/** Every open finding with its two buttons. */
function findingsCard(view, open, now = Date.now()) {
  const pr = view.pr;
  const shown = open.slice(0, 8);
  const button = (title, action, finding) => ({
    type: 'Action.Submit',
    title,
    data: { action, repoId: view.repo?.id ?? pr.repoId, prId: pr.id, findingId: finding.id, issuedAt: now },
  });
  return {
    type: 'AdaptiveCard',
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    version: '1.4',
    body: [
      { type: 'TextBlock', text: `#${pr.id} ${pr.title}`, weight: 'Bolder', size: 'Medium', wrap: true },
      { type: 'TextBlock', text: `${open.length} hallazgo${open.length === 1 ? '' : 's'} abierto${open.length === 1 ? '' : 's'}`, isSubtle: true, spacing: 'None' },
      ...shown.map((finding) => ({
        type: 'Container',
        separator: true,
        spacing: 'Medium',
        items: [
          { type: 'TextBlock', text: finding.title, weight: 'Bolder', wrap: true },
          finding.path ? { type: 'TextBlock', text: `${finding.path}${finding.line ? `:${finding.line}` : ''}`, isSubtle: true, spacing: 'None', wrap: true } : null,
          { type: 'ActionSet', actions: [button('Arreglar y subir', 'fix', finding), button('Marcar resuelto', 'resolve', finding)] },
        ].filter(Boolean),
      })),
      open.length > shown.length ? { type: 'TextBlock', text: `Y ${open.length - shown.length} más en el Code Reviewer.`, isSubtle: true } : null,
    ].filter(Boolean),
  };
}

module.exports = { TeamsBot, NoRoute, parseQueue, decode, findingsCard, mergeStatusCard };
