'use strict';

/**
 * The MCP server a Claude session talks to its neighbours through.
 *
 * It is spawned by the Claude CLI, one per session, and it is deliberately thin:
 * it knows who it is and where the app is listening, and every question it is
 * asked goes over a socket to the app, which is the only thing that knows the
 * roster, the groups and how to reach a terminal. Nothing here decides who may
 * speak to whom — that lives in `messaging.js`, on the app's side of the socket,
 * because a rule enforced in a process the model can see is not a rule.
 *
 * The protocol is spoken by hand rather than through an SDK. The subset that
 * matters is `initialize`, `tools/list` and `tools/call` over newline-delimited
 * JSON-RPC on stdin/stdout, which is a page of code — and this app ships with
 * seven runtime dependencies, none of which it could have avoided.
 *
 * One rule holds the whole thing up: **stdout is the protocol**. A stray
 * `console.log` anywhere in this file corrupts the stream and the session loses
 * its tools with no error worth reading. Diagnostics go to stderr.
 */

const net = require('node:net');
const readline = require('node:readline');

const { identity } = require('./mcp-identity');

/** The app is local and answering from memory; a request that hangs is a bug, not slow. */
const TIMEOUT_MS = 10000;

const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

const TOOLS = [
  {
    name: 'list_peers',
    description:
      'List the other people of your company on its Smart Terminal team server: whether each is at their computer ' +
      '(active, in another app, idle, away, offline) and how many sessions they show. These are other people\'s ' +
      'machines, not sessions of this app: for those, use list_sessions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_peer_sessions',
    description:
      'List the sessions one person of your company shows right now: title, repository, branch, whether it is working, ' +
      'and the id to send to. Sessions in folders they never share are not shown, and cannot be reached.',
    inputSchema: {
      type: 'object',
      properties: { peer: { type: 'string', description: 'Their name or e-mail, as list_peers shows it.' } },
      required: ['peer'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_to_peer_session',
    description:
      'Send a short message (8 KB at most) to one session of another person of your company, through its team server. ' +
      'It does not go in at once: it waits until that person lets it in, and expires after 24 hours; you are told what ' +
      'became of it. At most 20 an hour to the same person. Use it for a notice or a request to a colleague\'s agent ' +
      '("the totals endpoint now returns cents"), never for files or long output. Only when your user asked you to.',
    inputSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Their name or e-mail.' },
        session: { type: 'string', description: 'The session id from list_peer_sessions, or its exact title.' },
        message: { type: 'string', description: 'What to tell it.' },
      },
      required: ['peer', 'session', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_sessions',
    description:
      'List the other Smart Terminal sessions you can talk to right now, with what each is ' +
      'working on, whether it is busy, and the id of the conversation behind it. Also tells you ' +
      'who you are, and names any session that is running but out of your reach. Reach is set by ' +
      'the user: normally the other sessions in your own group, optionally every session in the ' +
      'app. Call this before sending anything, so you address a session that is actually there — ' +
      'and when the user asks you to tell another session something, this is how you find it.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'send_message',
    description:
      'Send a message to one other session you can reach. Give the name or id from list_sessions. ' +
      'The message arrives in that session as a labelled note saying it came from you — it is ' +
      'delivered when that session is next waiting at its prompt, and waits in its inbox until ' +
      'then. Use it to hand over a finding, ask for something, or answer what was asked of you.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description:
            'Which session: its name, its id, or the id of its conversation — all three work, and ' +
            'list_sessions gives you all three. If it cannot be reached you are told why, and ' +
            '"not running" is a different answer from "no such session": pass that on rather than ' +
            'retrying.',
        },
        message: { type: 'string', description: 'What to say. Plain text.' },
      },
      required: ['to', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'broadcast_message',
    description:
      'Send a message to every session you can reach at once — your whole group, or every ' +
      'session, depending on what the user has set. Use it for something they all need; prefer ' +
      'send_message when it concerns one of them.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: 'What to say. Plain text.' } },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_health',
    description:
      'Find out how your own session is going: how much of the context window you are using, ' +
      'what you have spent, whether you have been compacted automatically, and anything that is ' +
      'going wrong — each with what usually helps. Costs nothing: it is read from the ' +
      'conversation already written to disk, with no request and no tokens. Ask about yourself ' +
      'when a task ends, before starting something long, or when answers start feeling slow. ' +
      'Set scope to "reach" to also get a line about each session you can reach.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['me', 'reach'],
          description: 'Yourself, or yourself plus the sessions you can reach. Defaults to "me".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_messages',
    description:
      'Read the messages other sessions have sent you that you have not seen yet. Messages are ' +
      'normally delivered into your conversation on their own, so this is for catching up after ' +
      'you have been busy, or for checking deliberately before you act.',
    inputSchema: {
      type: 'object',
      properties: {
        peek: {
          type: 'boolean',
          description: 'Read without marking them seen. Defaults to false.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'history_sessions',
    description:
      'List the sessions Smart Terminal has kept — yours and the others — most recently worked first: ' +
      'name, id, folder, when, the account, the branch, what was last asked and the tasks done and open. ' +
      'How far you see is the person\'s setting: the sessions of your project, or every session on this machine. ' +
      'Use it to find what has been done before, by whom, before you redo it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Only sessions whose name, folder, account or conversation mention this.' },
        limit: { type: 'number', description: 'How many, at most. Defaults to 30.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'history_search',
    description:
      'Search what was said in every session you can see — prompts, answers, commands and their output, ' +
      'as recorded — and get the matching passages with the session and the entry number (#) they are at. ' +
      'Full-text: words, "a phrase", prefix*.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for.' },
        limit: { type: 'number', description: 'How many passages, at most. Defaults to 25.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'history_read',
    description:
      'Read a session\'s conversation as it was recorded: the last entries by default, or from an entry number ' +
      '(the # history_search gives). Give the session by its id, the first characters of it, or its name.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'The session: id, id prefix or name.' },
        from: { type: 'number', description: 'Start at this entry number. Leave out for the last entries.' },
        count: { type: 'number', description: 'How many entries. Defaults to 40.' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'ide_context',
    description:
      'What the IDE is showing for your project right now: its folder, the file in front, the files open, ' +
      'and how you are meant to work here (on demand, or as an agent). Ask before acting on "this file" or "the open one".',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  // Work on another of the person's own computers. Only paired computers, only when the user asked.
  {
    name: 'list_computers',
    description:
      'The user\'s other computers that are paired with this one, and whether each is connected right now. ' +
      'Call it before send_work or hand_over_session, so you name a computer that is there.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'send_work',
    description:
      'Have a piece of work done on another of the user\'s computers: a Claude session is opened there, in a copy of ' +
      'this folder\'s repository made for it, and given what you write. You do not wait for it: you are told here ' +
      'when that computer took it, and again when it finished or stopped on something the user has to decide. ' +
      'Write the work so that a session with none of this conversation can do it: what to do, in which files or for ' +
      'which issue, and what done means. Only when your user asked for it to be done on that computer.',
    inputSchema: {
      type: 'object',
      properties: {
        computer: { type: 'string', description: 'Its name, from list_computers.' },
        work: { type: 'string', description: 'What to do there, in full.' },
        title: { type: 'string', description: 'A few words for its tab, like "POS-9999 totals".' },
      },
      required: ['computer', 'work'],
      additionalProperties: false,
    },
  },
  {
    name: 'hand_over_session',
    description:
      'Move THIS session to another of the user\'s computers: your conversation, the branch and the changes not ' +
      'committed yet go on there, and this tab closes here once that computer has it. It happens when you stop, not ' +
      'now — so say what you are doing and end your turn. The commits on this branch must be pushed first; if they are ' +
      'not, you are told how many. Only when your user asked to move this session.',
    inputSchema: {
      type: 'object',
      properties: {
        computer: { type: 'string', description: 'Its name, from list_computers.' },
        note: { type: 'string', description: 'What to go on with there, if the user said. Optional.' },
      },
      required: ['computer'],
      additionalProperties: false,
    },
  },
  {
    name: 'remote_work',
    description: 'The work sent to the user\'s other computers and taken from them, newest first, with how each stands: working, done, needs the user, ended, refused.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'tell_remote_work',
    description:
      'Say something to the session doing a piece of work this computer sent to another one: the answer to what it ' +
      'stopped on, or a change of mind. It arrives there as the user\'s own words, so only say what your user said.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The id of the work, from remote_work or from the note that said it needs the user.' },
        message: { type: 'string', description: 'What to tell it.' },
      },
      required: ['id', 'message'],
      additionalProperties: false,
    },
  },
];

/** One round trip to the app. A fresh connection per call: these are rare and small. */
function ask(op, payload = {}) {
  return new Promise((resolve) => {
    if (!identity().bridge || !identity().sessionId) {
      resolve({ ok: false, error: 'This session is not connected to Smart Terminal.' });
      return;
    }
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
      resolve(value);
    };

    const socket = net.createConnection(identity().bridge);
    const timer = setTimeout(() => done({ ok: false, error: 'Smart Terminal did not answer.' }), TIMEOUT_MS);
    timer.unref?.();

    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ op, from: identity().sessionId, ...payload })}\n`);
    });
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.indexOf('\n');
      if (line === -1) return;
      clearTimeout(timer);
      try {
        done(JSON.parse(buffer.slice(0, line)));
      } catch {
        done({ ok: false, error: 'Smart Terminal sent something unreadable.' });
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      done({ ok: false, error: `Could not reach Smart Terminal: ${error.message}` });
    });
    socket.on('close', () => {
      clearTimeout(timer);
      done({ ok: false, error: 'Smart Terminal closed the connection.' });
    });
  });
}

/** A tool result. `isError` is how a tool says "that did not work" without failing the call. */
const text = (body, isError = false) => ({
  content: [{ type: 'text', text: String(body) }],
  ...(isError ? { isError: true } : {}),
});

async function callTool(name, args = {}) {
  if (name === 'list_sessions') {
    const reply = await ask('roster');
    if (!reply.ok) return text(reply.error, true);
    if (!reply.sessions.length) {
      return text(
        reply.reach === 'off'
          ? 'Session messaging is turned off in Smart Terminal, so you cannot reach anyone.'
          : reply.reach === 'group'
            ? 'There is nobody else to talk to: you reach only the other sessions in your own ' +
              'group, and right now there are none. The user can widen this to every session in ' +
              "Smart Terminal's settings."
            : 'There are no other sessions running.',
      );
    }
    const lines = reply.sessions.map(
      (s) =>
        `- ${s.name} (${s.id.slice(0, 8)}) — ${s.profile}, in ${s.cwd}` +
        `${s.group ? `, group ${s.group}` : ''} — ${s.state}` +
        `${s.conversation ? `\n    conversation ${s.conversation}` : ''}`,
    );
    const parts = [
      `You are "${reply.you?.name ?? 'this session'}"` +
        `${reply.you?.conversation ? `, conversation ${reply.you.conversation}` : ''}` +
        `${reply.you?.group ? `, in group ${reply.you.group}` : ''}.`,
      '',
      `You can reach ${reply.sessions.length} session${reply.sessions.length === 1 ? '' : 's'} ` +
        `(${reply.reach === 'all' ? 'every session in the app' : `your group, ${reply.group ?? 'unnamed'}`}):`,
      ...lines,
    ];
    // Saying which sessions exist but are out of reach turns "there is no
    // session called that" — which is false, and leaves nobody anything to do —
    // into something the person asking can actually act on.
    if (reply.beyond?.length) {
      parts.push(
        '',
        `Also running, but outside your reach: ${reply.beyond.map((s) => s.name + (s.group ? ` (group ${s.group})` : '')).join(', ')}.`,
        'If you were asked to talk to one of those, say so: the user can widen the reach to every session in Settings → Sessions, or put both sessions in the same group.',
      );
    }
    return text(parts.join('\n'));
  }

  if (name === 'list_peers' || name === 'list_peer_sessions' || name === 'send_to_peer_session') {
    const action = name === 'list_peers' ? 'peers' : name === 'list_peer_sessions' ? 'sessions' : 'send';
    const reply = await ask('team', { secret: identity().secret, action, peer: args.peer, target: args.session, message: args.message });
    if (!reply.ok) return text(reply.error, true);
    return text(reply.detail);
  }

  if (['list_computers', 'send_work', 'hand_over_session', 'remote_work', 'tell_remote_work'].includes(name)) {
    const action = { list_computers: 'computers', send_work: 'send', hand_over_session: 'handOver', remote_work: 'list', tell_remote_work: 'say' }[name];
    const reply = await ask('work', { secret: identity().secret, action, computer: args.computer, work: args.work, title: args.title, note: args.note, id: args.id, message: args.message });
    if (!reply.ok) return text(reply.error, true);
    return text(reply.detail);
  }

  if (name === 'history_sessions' || name === 'history_search' || name === 'history_read') {
    const action = name.slice('history_'.length);
    const reply = await ask('history', { secret: identity().secret, action, query: args.query, limit: args.limit, session: args.session, from: args.from, count: args.count });
    if (!reply.ok) return text(reply.error, true);
    return text(reply.text);
  }

  if (name === 'ide_context') {
    const reply = await ask('ide', { secret: identity().secret });
    if (!reply.ok) return text(reply.error, true);
    return text(reply.text);
  }

  if (name === 'send_message') {
    const reply = await ask('send', { to: args.to, message: args.message });
    if (!reply.ok) return text(reply.error, true);
    return text(reply.detail);
  }

  if (name === 'broadcast_message') {
    const reply = await ask('broadcast', { message: args.message });
    if (!reply.ok) return text(reply.error, true);
    return text(reply.detail);
  }

  if (name === 'session_health') {
    const scope = args.scope === 'reach' ? 'reach' : 'me';
    const reply = await ask('health', { scope });
    if (!reply.ok) return text(reply.error, true);
    const parts = [reply.me || 'Nothing measured for you yet.'];
    if (scope === 'reach') {
      const others = reply.others ?? [];
      parts.push(
        '',
        others.length
          ? `The ${others.length} session${others.length === 1 ? '' : 's'} you can reach:`
          : 'There is nobody else within your reach.',
        ...others.map((entry) => `- ${entry.verdict}`),
      );
    }
    return text(parts.join('\n'));
  }

  if (name === 'read_messages') {
    const reply = await ask('inbox', { peek: args.peek === true });
    if (!reply.ok) return text(reply.error, true);
    if (!reply.messages.length) return text('No messages waiting.');
    return text(
      reply.messages
        .map((m) => `From ${m.from} at ${new Date(m.at).toLocaleTimeString()}:\n${m.text}`)
        .join('\n\n'),
    );
  }

  return text(`No such tool: ${name}`, true);
}

// --- the JSON-RPC plumbing --------------------------------------------------

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(message) {
  const { id, method, params } = message;
  // A notification has no id and takes no answer — replying to one is a protocol
  // error, and `notifications/initialized` arrives on every single startup.
  const isRequest = id !== undefined && id !== null;

  if (method === 'initialize') {
    const asked = params?.protocolVersion;
    return reply(id, {
      protocolVersion: SUPPORTED_PROTOCOLS.has(asked) ? asked : PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'smart-terminal-sessions', version: '1.0.0' },
    });
  }
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const result = await callTool(params?.name, params?.arguments || {});
    return reply(id, result);
  }
  // Servers that declare neither capability are still asked for both by some
  // clients; an empty list is the honest answer and keeps the session quiet.
  if (method === 'resources/list') return reply(id, { resources: [] });
  if (method === 'prompts/list') return reply(id, { prompts: [] });
  if (method === 'ping') return reply(id, {});
  if (!isRequest) return undefined;
  return fail(id, -32601, `Method not found: ${method}`);
}

if (require.main === module) {
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return fail(null, -32700, 'Parse error');
  }
  Promise.resolve(handle(message)).catch((error) => {
    if (message.id !== undefined && message.id !== null) {
      fail(message.id, -32603, String(error?.message ?? error));
    }
  });
});
lines.on('close', () => process.exit(0));
}

module.exports = { TOOLS, callTool };
