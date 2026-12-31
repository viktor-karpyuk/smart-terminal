/**
 * Packaging, in JavaScript rather than in package.json, because the build has to
 * be two builds:
 *
 *   - **Unsigned**, which is what `npm run dist` has always produced and what
 *     anyone can run without an Apple account. macOS then asks for
 *     right-click → Open on first launch, once, per machine.
 *   - **Signed and notarised**, which is the only thing that makes that prompt
 *     go away for someone who downloaded the DMG. It needs a paid Apple
 *     Developer account and a *Developer ID Application* certificate; there is
 *     no free path to it, and an ad-hoc signature does not count.
 *
 * Which one you get is decided by the environment, so neither build needs a
 * different command or a different file to be edited:
 *
 *   APPLE_TEAM_ID=XXXXXXXXXX \
 *   APPLE_KEYCHAIN_PROFILE=smart-terminal \
 *   npm run dist
 *
 * The profile is made once per machine, by the person who holds the password, with
 * `xcrun notarytool store-credentials smart-terminal --apple-id … --team-id …`: the
 * password goes into the login keychain and never into a shell or a file. An App
 * Store Connect key (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER) or
 * APPLE_ID with APPLE_APP_SPECIFIC_PASSWORD work too.
 *
 * With none of those set the result is exactly the unsigned DMG as before.
 *
 * Windows is packaged the same way as Linux, in a container (`scripts/dist-windows.sh`), because
 * the installer's executable metadata is written by a tool that needs wine on a Mac. `node-pty`
 * ships Windows binaries, so nothing is compiled for it.
 *
 * Linux is packaged from the same configuration, but not from the same machine:
 * `node-pty` is native, and a Mac cannot compile a Linux binary. So `npm run
 * dist:linux` runs this very file inside a Linux container — see
 * `scripts/dist-linux.sh` — and `npm run dist` does both, from one stamp, so the
 * DMG and the AppImage that come out of a release are the same build number and
 * not two builds that happen to share a version.
 */

const teamId = process.env.APPLE_TEAM_ID;
const env = process.env;

// Signing needs the certificate; notarising needs an Apple ID on top of it, so
// the two are decided separately. Signing without notarising is still useful —
// it is what a self-distributed build inside one team looks like.
const signing = Boolean(teamId);
// electron-builder reads these itself; this only decides whether to ask it to.
const notarising =
  signing &&
  Boolean(
    env.APPLE_KEYCHAIN_PROFILE ||
      (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD) ||
      (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER),
  );

if (signing) {
  console.log(
    `[build] signing for team ${teamId}${notarising ? ' and notarising' : ' (not notarising: no APPLE_KEYCHAIN_PROFILE, Apple ID or API key)'}`,
  );
} else {
  console.log('[build] unsigned build — first launch will need right-click → Open');
}

/*
 * A second copy, for working on this app rather than in it.
 *
 * Its own identifier and its own name, which is the whole trick: Electron takes
 * the data directory from the product name, so a copy called something else
 * gets its own database, its own sessions and its own single-instance lock
 * without anything being passed to it at launch. Double-clicked from the dock
 * it simply is a different app, and reinstalling it cannot disturb the one
 * being worked in.
 *
 * `extraMetadata` is what makes it true at runtime as well as on the tin: the
 * packaged `package.json` is what `app.getName()` reads, and without it the
 * copy would wear a different name and still open the same database.
 */
const path = require('node:path');

const isDevCopy = process.env.SMART_TERMINAL_VARIANT === 'dev';

/*
 * A Mac package without Remote Control's helper is refused, rather than made.
 *
 * The helper is built, not kept in the repository, and electron-builder leaves out an extra resource that is not
 * there with one line among hundreds. So a build from a fresh checkout came out without Remote Desktop and said
 * nothing. `npm run build:rdp` makes it; SMART_TERMINAL_WITHOUT_RDP=1 packages without it on purpose.
 */
const rdpHelper = path.join(__dirname, 'native', 'rdp-helper', 'out', 'rc-rdp-helper');
if (process.platform === 'darwin' && !require('node:fs').existsSync(rdpHelper) && process.env.SMART_TERMINAL_WITHOUT_RDP !== '1') {
  throw new Error(
    `Remote Control's Remote Desktop helper is not built (${rdpHelper}). Run "npm run build:rdp" once, or copy it from another checkout; ` +
      'SMART_TERMINAL_WITHOUT_RDP=1 packages without Remote Desktop.',
  );
}
const productName = isDevCopy ? 'Smart Terminal Dev' : 'Smart Terminal';

module.exports = {
  appId: isDevCopy ? 'com.kubrik.smart-terminal-dev' : 'com.kubrik.smart-terminal',
  productName,
  ...(isDevCopy
    ? { extraMetadata: { name: 'smart-terminal-dev', productName: 'Smart Terminal Dev' } }
    : {}),
  directories: {
    output: 'release',
    buildResources: 'resources',
  },
  // `extensions/**` is not optional: the manifests in it are what the gallery
  // lists and what decides which files the app offers to open. Left out, the
  // app ships with every reader switched off and nothing saying why.
  files: ['dist/**', 'electron/**', 'extensions/**', 'plugin/**', 'package.json'],
  // node-pty is native; the MCP server has to be a real file on disk because the
  // Claude CLI spawns it as a plain-node child, and plain node cannot read an asar.
  // Unpacked because a plain `node` runs it: a hook is a child of Claude, not of
  // Electron, and it cannot read a file inside an asar.
  asarUnpack: ['**/node_modules/node-pty/**', 'electron/group-mcp.js', 'electron/review-bus-mcp.js', 'electron/jenkins-mcp-stdio.js', 'electron/jenkins-mcp-tools.js', 'electron/forge-mcp-stdio.js', 'electron/forge-mcp-tools.js', 'electron/key-mcp-stdio.js', 'electron/session-mcp.js', 'electron/session-monitor-worker.js', 'electron/transcript-retention.js', 'electron/session-analysis.js', 'electron/session-brief.js', 'electron/jsonl-tail.js', 'plugin/**',
    // The dashboard's heavy reads run in a worker thread, which Node loads itself and cannot read from inside the archive.
    'electron/jenkins-metrics-worker.js', 'electron/disk-usage-worker.js', 'electron/db-sizes-worker.js', 'electron/db-sizes.js', 'electron/jenkins-metrics.js', 'electron/jenkins-board.js', 'electron/jenkins-insights.js', 'electron/jenkins-api.js',
    // Consoles are redacted and cut for the index in a thread of their own.
    'electron/jenkins-index-worker.js', 'electron/jenkins-extras.js', 'electron/jenkins-redact.js',
    // A cluster's big reads are run and shaped in a thread of their own.
    'electron/kube-worker.js', 'electron/kube.js', 'electron/kube-map.js', 'electron/kube-edit.js', 'electron/cli-env.js'],
  mac: {
    // Remote Control's Remote Desktop helper (native/rdp-helper/build.sh): started as a program, so it sits beside the
    // archive. Under `mac` because the one a Mac builds is a Mac program: the Linux and Windows packages are made from
    // this same folder, and would otherwise carry a helper they cannot run. Absent when it was not built.
    extraResources: [{ from: 'native/rdp-helper/out', to: 'rdp', filter: ['rc-rdp-helper'] }],
    target: [
      { target: 'dmg', arch: ['arm64'] },
      { target: 'dir', arch: ['arm64'] },
    ],
    category: 'public.app-category.developer-tools',
    icon: 'resources/icon.icns',
    darkModeSupport: true,
    // The hardened runtime is a precondition of notarisation and a nuisance
    // without it, so it follows the certificate.
    hardenedRuntime: signing,
    gatekeeperAssess: false,
    // `null` means "do not sign at all". Anything else lets electron-builder
    // pick the Developer ID certificate out of the keychain itself.
    identity: signing ? undefined : null,
    ...(signing
      ? {
          entitlements: 'resources/entitlements.mac.plist',
          entitlementsInherit: 'resources/entitlements.mac.plist',
        }
      : {}),
    // A boolean since electron-builder 25: the credentials come from the
    // environment. An object here fails the configuration check.
    notarize: notarising,
  },
  linux: {
    // AppImage runs on anything without being installed, which is the closest
    // thing Linux has to the DMG; the .deb is for the machines that would rather
    // the package manager knew about it.
    target: [
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
    ],
    category: 'Development',
    /*
     * One PNG per size the hicolor theme knows, 16 to 512. A single 2048 px icon
     * was installed under hicolor/2048x2048, a size the theme does not list, so
     * no launcher or software centre could find it and every one of them showed
     * a blank.
     */
    icon: 'resources/icons',
    // A desktop environment links a window to its launcher entry by matching the
    // window's class against the .desktop file's name. Left to default, the
    // entry is named after the product — "Smart Terminal", with a space — and
    // never matches, so the running app shows up as a nameless generic icon
    // beside the one it was started from.
    executableName: 'smart-terminal',
    syncDesktopName: true,
    // A .deb without one is refused outright, and `author` carries no address.
    maintainer: 'Viktor Karpyuk <viktor@kubriksoftware.com>',
    synopsis: 'Many Claude Code sessions at once, in one window.',
    desktop: {
      entry: {
        // Without this the launcher hands the app a name of its own choosing.
        Name: 'Smart Terminal',
        Comment: 'A workbench for running many Claude Code sessions at once.',
        Keywords: 'claude;terminal;development;',
      },
    },
  },
  deb: {
    // What a software centre reads to show the app: name, icon, description.
    fpm: [`${path.join(__dirname, 'resources/linux/com.kubrik.smart_terminal.metainfo.xml')}=/usr/share/metainfo/com.kubrik.smart_terminal.metainfo.xml`],
  },
  win: {
    // One portable executable, unsigned: a certificate is a purchase, so SmartScreen will say
    // "unknown publisher" once. An installer (nsis) is not offered from here because it is
    // finished by running it under wine, and wine does not run in the emulated container a Mac
    // builds in; it can come back from a Windows machine or runner.
    // Every size Windows draws, 16 to 256, made from icon.png rather than left to a resize at build time.
    target: [{ target: 'portable', arch: ['x64'] }],
    icon: 'resources/icon.ico',
  },
  portable: {
    artifactName: 'Smart Terminal-${version}-portable.${ext}',
  },
  dmg: {
    title: 'Smart Terminal',
  },
};
