'use strict';

/**
 * Remote Control's other side: this computer as the one being reached.
 *
 * What is held here is that the app knows what kind of computer it is on,
 * says truthfully whether its screen is shared, and — on the one desktop where
 * a program is allowed to — switches sharing on by exactly the steps GNOME's
 * own documentation gives, with a password that is never an argument on a
 * command line when it does not have to be. No real setting is touched: every
 * command is a line in a list.
 */

const test = require('node:test');
const assert = require('node:assert');

const { RcHost, localAddresses, kindOf, readGrdStatus, makePassword } = require('../electron/rc-host');

const STATUS_OFF = `Overall:
\tUnit status: inactive
RDP:
\tStatus: disabled
\tPort: 3389
\tTLS certificate: 
\tTLS fingerprint: 
\tTLS key: 
\tView-only: yes
\tNegotiate port: yes
\tUsername: (empty)
\tPassword: (empty)
VNC:
\tStatus: disabled
\tPort: 5900
\tAuth method: prompt
\tView-only: yes
\tNegotiate port: yes
\tPassword: (empty)
`;
const STATUS_ON = STATUS_OFF
  .replace('Unit status: inactive', 'Unit status: active')
  .replace('RDP:\n\tStatus: disabled', 'RDP:\n\tStatus: enabled')
  .replace('TLS certificate: ', 'TLS certificate: /home/ana/.local/share/gnome-remote-desktop/rdp-tls.crt')
  .replace('RDP:\n\tStatus: enabled\n\tPort: 3389', 'RDP:\n\tStatus: enabled\n\tPort: 3390')
  .replace('View-only: yes\n\tNegotiate port: yes\n\tUsername', 'View-only: no\n\tNegotiate port: yes\n\tUsername');

/** A computer made of a list: every command it is asked to run is kept, and answered as the test says. */
function computer({ platform = 'linux', env = { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', XDG_SESSION_TYPE: 'wayland', HOME: '/home/ana' }, answers = {}, open = [] } = {}) {
  const ran = [];
  const opened = [];
  const made = [];
  let status = answers.status ?? STATUS_OFF;
  const host = new RcHost({
    platform,
    env,
    run: async (file, args, options = {}) => {
      ran.push({ file, args, input: options.input });
      const line = `${file} ${args.join(' ')}`;
      for (const [starts, answer] of Object.entries(answers.commands ?? {})) if (line.startsWith(starts)) return { ok: false, missing: false, stdout: '', stderr: '', error: '', ...answer };
      if (line === 'grdctl status') return { ok: true, missing: false, stdout: status, stderr: '', error: '' };
      if (line === 'grdctl rdp enable') status = STATUS_ON;
      if (line === 'grdctl rdp disable') status = STATUS_OFF;
      return { ok: true, missing: false, stdout: '', stderr: '', error: '' };
    },
    probe: async (port) => open.includes(port) || (status === STATUS_ON && port === 3390),
    files: { mkdirSync: (folder, options) => made.push([folder, options.mode]), chmodSync: (file, mode) => made.push([file, mode]) },
    system: {
      hostname: () => 'anas-laptop.local',
      homedir: () => '/home/ana',
      userInfo: () => ({ username: 'ana' }),
      networkInterfaces: () => ({
        lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
        docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
        wlp3s0: [{ address: 'fe80::1', family: 'IPv6', internal: false }, { address: '192.168.1.99', family: 'IPv4', internal: false }],
        eth9: [{ address: '169.254.7.7', family: 'IPv4', internal: false }],
      }),
    },
    openExternal: async (url) => { opened.push(url); },
    randomBytes: (n) => Buffer.alloc(n, 7),
  });
  return { host, ran, opened, made, lines: () => ran.map((one) => `${one.file} ${one.args.join(' ')}`) };
}

test('what kind of computer this is', () => {
  assert.equal(kindOf('darwin', {}), 'macos');
  assert.equal(kindOf('win32', {}), 'windows');
  assert.equal(kindOf('linux', { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }), 'gnome');
  assert.equal(kindOf('linux', { XDG_CURRENT_DESKTOP: 'GNOME' }), 'gnome');
  assert.equal(kindOf('linux', { XDG_CURRENT_DESKTOP: 'KDE' }), 'kde');
  assert.equal(kindOf('linux', { DESKTOP_SESSION: 'plasma' }), 'kde');
  assert.equal(kindOf('linux', { XDG_CURRENT_DESKTOP: 'sway' }), 'linux');
  assert.equal(kindOf('linux', {}), 'linux');
});

test('where it can be reached: the network it is really on, before bridges and tunnels', () => {
  const found = localAddresses({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    bridge100: [{ address: '192.168.64.1', family: 'IPv4', internal: false }],
    utun4: [{ address: '100.101.5.9', family: 'IPv4', internal: false }],
    en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
    en7: [{ address: '169.254.3.3', family: 'IPv4', internal: false }],
  });
  assert.deepEqual(found.map((one) => one.address), ['192.168.1.20', '100.101.5.9', '192.168.64.1']);
  assert.deepEqual(localAddresses(undefined), []);
});

test("GNOME's own account of its Remote Desktop is read as it is written", () => {
  assert.deepEqual(readGrdStatus(STATUS_OFF), { rdp: { enabled: false, port: 3389, viewOnly: true, hasCertificate: false }, vnc: { enabled: false, port: 5900, viewOnly: true }, active: false });
  assert.deepEqual(readGrdStatus(STATUS_ON).rdp, { enabled: true, port: 3390, viewOnly: false, hasCertificate: true });
  assert.equal(readGrdStatus(STATUS_ON).active, true);
  assert.equal(readGrdStatus('').rdp.enabled, false);
  assert.equal(readGrdStatus('nonsense\n\tStatus: enabled').rdp.enabled, false, 'a line under no heading it knows is not believed');
});

test('a password made for this: sixteen letters nobody will mishear, in fours', () => {
  const one = makePassword();
  assert.match(one, /^[a-km-zA-HJ-NP-Z2-9]{4}(-[a-km-zA-HJ-NP-Z2-9]{4}){3}$/);
  assert.notEqual(one, makePassword());
  assert.ok(!/[0O1lI]/.test(Array.from({ length: 200 }, () => makePassword()).join('')));
});

test('a Mac: said to be one, with whether Screen Sharing is on — and switched on only by a person, in the settings the app opens', async () => {
  const off = computer({ platform: 'darwin', env: {} });
  const status = await off.host.status();
  assert.deepEqual([status.kind, status.system, status.sharing, status.protocol, status.port, status.can], ['macos', 'macOS', false, 'vnc', 5900, 'guided']);
  assert.deepEqual([status.name, status.user, status.addresses[0].address], ['anas-laptop', 'ana', '192.168.1.99']);
  assert.equal(status.steps.length, 3);
  assert.deepEqual(await off.host.turnOn(), { ok: true, opened: true });
  assert.deepEqual(off.opened, ['x-apple.systempreferences:com.apple.Sharing-Settings.extension']);
  assert.deepEqual(off.ran, [], 'no command is run on a Mac: there is none that would be allowed to');
  assert.match((await off.host.turnOff()).error, /its own settings/);

  const on = computer({ platform: 'darwin', env: {}, open: [5900] });
  assert.equal((await on.host.status()).sharing, true);
});

test('GNOME: sharing is switched on by the steps its documentation gives, and what to hand over comes back once', async () => {
  const { host, ran, lines, made } = computer();
  const before = await host.status();
  assert.deepEqual([before.kind, before.system, before.sharing, before.can, before.protocol], ['gnome', 'GNOME on Wayland', false, 'auto', 'rdp']);

  const result = await host.turnOn();
  assert.equal(result.ok, true);
  assert.deepEqual(lines(), [
    'grdctl status',
    'grdctl status',
    'openssl req -new -newkey rsa:4096 -days 720 -nodes -x509 -subj /C=XX/O=Smart Terminal/CN=anas-laptop.local -out /home/ana/.local/share/gnome-remote-desktop/rdp-tls.crt -keyout /home/ana/.local/share/gnome-remote-desktop/rdp-tls.key',
    'grdctl rdp set-tls-key /home/ana/.local/share/gnome-remote-desktop/rdp-tls.key',
    'grdctl rdp set-tls-cert /home/ana/.local/share/gnome-remote-desktop/rdp-tls.crt',
    'grdctl rdp set-credentials',
    'grdctl rdp disable-view-only',
    'grdctl rdp enable',
    'systemctl --user enable --now gnome-remote-desktop.service',
    'grdctl status',
  ]);
  assert.deepEqual(made, [['/home/ana/.local/share/gnome-remote-desktop', 0o700], ['/home/ana/.local/share/gnome-remote-desktop/rdp-tls.key', 0o600]], 'the key is its owner\'s alone');
  const { password } = result.details;
  assert.deepEqual(result.details, { protocol: 'rdp', port: 3390, username: 'ana', password, addresses: ['192.168.1.99', '172.17.0.1'], name: 'anas-laptop.local' });
  assert.match(password, /^\w{4}-\w{4}-\w{4}-\w{4}$/);
  assert.equal(result.answering, true);
  // The password went in on standard input, where no other program can read it, and was not an argument to anything.
  assert.equal(ran.find((one) => one.args.join(' ') === 'rdp set-credentials').input, `ana\n${password}\n`);
  assert.ok(!lines().join('\n').includes(password));

  const after = await host.status();
  assert.deepEqual([after.sharing, after.port, after.viewOnly], [true, 3390, false]);
  assert.equal((await host.turnOff()).ok, true);
  assert.equal((await host.status()).sharing, false);
});

test('GNOME: a certificate that is already there is kept, and an older grdctl is given the password the only way it takes it', async () => {
  const withCertificate = STATUS_OFF.replace('TLS certificate: ', 'TLS certificate: /somewhere/rdp-tls.crt');
  const { host, lines } = computer({ answers: { status: withCertificate, commands: { 'grdctl rdp set-credentials': { ok: false, stderr: 'usage' } } } });
  const failed = await host.turnOn();
  assert.equal(failed.ok, false, 'when both ways of setting it fail, that is said');
  assert.match(failed.error, /user name and password: usage/);
  assert.ok(!lines().some((line) => line.startsWith('openssl')), 'no new certificate over one that is set');
  assert.equal(lines().filter((line) => line.startsWith('grdctl rdp set-credentials')).length, 2, 'standard input first, then as arguments');
  assert.ok(!lines().includes('grdctl rdp enable'), 'and it is not switched on with nobody able to sign in');
});

test('GNOME without its Remote Desktop, a KDE desktop, and one the app knows nothing about each say what they are', async () => {
  const bare = computer({ answers: { commands: { 'grdctl': { missing: true } } } });
  const status = await bare.host.status();
  assert.deepEqual([status.kind, status.can, status.sharing], ['gnome', 'manual', false]);
  assert.match(status.note, /not installed/);
  assert.match((await bare.host.turnOn()).error, /not installed/);

  const kde = computer({ env: { XDG_CURRENT_DESKTOP: 'KDE' }, open: [5900] });
  const plasma = await kde.host.status();
  assert.deepEqual([plasma.kind, plasma.system, plasma.sharing, plasma.can, plasma.protocol], ['kde', 'KDE Plasma', true, 'guided', 'vnc']);
  assert.deepEqual(await kde.host.turnOn(), { ok: true, opened: true });
  assert.deepEqual(kde.lines(), ['krfb ']);

  const other = computer({ env: { XDG_CURRENT_DESKTOP: 'sway' }, open: [3389] });
  const sway = await other.host.status();
  assert.deepEqual([sway.kind, sway.can, sway.sharing, sway.protocol, sway.port], ['linux', 'manual', true, 'rdp', 3389]);
  assert.match((await other.host.turnOn()).error, /cannot switch screen sharing on/);
});
