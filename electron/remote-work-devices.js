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
 */
function workDevicesOver({ links, paired }) {
  const connected = (key) => links.peers().find((peer) => peer.linkKey === key) ?? null;
  return {
    list: () => paired().map((one) => {
      const peer = connected(one.key);
      // The name it goes by now, when it is there to say; the one it had when it was paired otherwise.
      return { key: one.key, label: peer?.label || one.label || 'A computer', online: Boolean(peer) };
    }),
    connect: async (key) => {
      if (!paired().some((one) => one.key === key)) throw new Error('That computer is not paired with this one.');
      const peer = connected(key);
      if (!peer) throw new Error('That computer is not connected right now.');
      return links.open(peer.id, { key });
    },
  };
}

module.exports = { workDevicesOver };
