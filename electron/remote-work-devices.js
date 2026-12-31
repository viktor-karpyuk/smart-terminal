'use strict';

/**
 * The person's paired computers, as remote-work.js asks for them, over the
 * links of device-link.js.
 *
 * A computer is known here by the key it was paired with, never by what the
 * server calls it: the server's list says who is connected, and the key says
 * which of those is one this computer paired. A link is opened to that key, and
 * the handshake fails for anything that does not hold it.
 *
 * @param {object} deps
 * @param {object} deps.links a DeviceLinks
 * @param {() => Array<{ key: string, label: string }>} deps.paired the computers paired with this one, as stored when they paired
 * @param {(peerId, key, app, first) => Promise<object>} [deps.open] how the app opens a link when it keeps a record of them: it sends `first` itself, under the app's name
 */
function workDevicesOver({ links, paired, open = null }) {
  const connected = (key) => links.peers().find((peer) => peer.linkKey === key) ?? null;
  return {
    list: () => paired().map((one) => {
      const peer = connected(one.key);
      // The name it goes by now, when it is there to say; the one it had when it was paired otherwise.
      return { key: one.key, label: peer?.label || one.label || 'A computer', online: Boolean(peer) };
    }),
    /** A link to that computer, with `first` sent as its first message — once, by whichever of the two ways opened it. */
    connect: async (key, first) => {
      if (!paired().some((one) => one.key === key)) throw new Error('That computer is not paired with this one.');
      const peer = connected(key);
      if (!peer) throw new Error('That computer is not connected right now.');
      if (open) return open(peer.id, key, 'work', first);
      const link = await links.open(peer.id, { key });
      link.send(first);
      return link;
    },
  };
}

module.exports = { workDevicesOver };
