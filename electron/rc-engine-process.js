'use strict';

/**
 * Remote Control's engine, as the process it runs in.
 *
 * Started by the main process (rc-engine-host.js) the first time a computer is
 * connected to, and not before. Everything it is told arrives as a message
 * from its parent; the ports panels hold arrive the same way, and from then on
 * a panel and this process talk to each other directly.
 */

const { RcEngine } = require('./rc-engine');

const parent = process.parentPort;
const engine = new RcEngine({ notify: (event) => parent.postMessage({ event }) });
engine.start();

parent.on('message', (message) => {
  const data = message?.data ?? {};
  switch (data.op) {
    case 'connect':
      engine.connect(data.spec).then(
        (result) => parent.postMessage({ reply: data.n, result }),
        (error) => parent.postMessage({ reply: data.n, result: { ok: false, code: 'engine', error: String(error?.message ?? error) } }),
      );
      break;
    case 'attach':
      engine.attach(data.id, message.ports?.[0]);
      break;
    case 'disconnect':
      engine.disconnect(data.id);
      break;
    case 'set':
      engine.set(data.id, data.what);
      break;
    case 'clipboard':
      engine.clipboard(data.id, data.text);
      break;
    case 'type':
      engine.type(data.id, data.text);
      break;
    case 'tunnel':
      engine.tunnel(data.spec);
      break;
    case 'tunnelStop':
      engine.tunnelStop(data.key);
      break;
    case 'stop':
      engine.stop();
      process.exit(0);
      break;
    default:
      break;
  }
});

// The app went away without saying so: nothing here outlives it.
process.on('disconnect', () => { engine.stop(); process.exit(0); });
