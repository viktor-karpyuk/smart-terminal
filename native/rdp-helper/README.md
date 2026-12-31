# Remote Control's RDP helper

Remote Control speaks VNC in the app's own JavaScript (`electron/rc-rfb.js`).
Remote Desktop (RDP) is a login negotiated inside TLS and pictures in codecs
nobody should write twice, so that side is [FreeRDP](https://www.freerdp.com/),
compiled into one small program the app starts for each connection and talks to
over a pipe (`electron/rc-rdp.js` is the app's end of it).

## Building it

```sh
npm run build:rdp          # native/rdp-helper/build.sh
```

It fetches FreeRDP's source at a pinned version (checked against a hash),
builds it static with nothing but its codecs and OpenSSL — no window system, no
audio, no video libraries — and links `helper.c` on top. The result is
`out/rc-rdp-helper`: one executable that depends only on the system.

On a Mac H.264 is one of those codecs, decoded by the system itself
(VideoToolbox): against GNOME's server a scrolling screen came to a third of the
bytes and more than twice the pictures a second. Starting the app with
`RC_RDP_NO_H264=1` connects without it, to tell whether a wrong picture is the
decoder's doing.

- **Mac:** `brew install cmake openssl@3`.
- **Linux:** `cmake`, a C compiler, `libssl-dev`, `zlib1g-dev`.

It is built on the machine that packages: a Mac cannot build the Linux one.
`electron-builder` copies `out/rc-rdp-helper` beside the app (`Resources/rdp`). A Mac package made without it is refused, because it would
come out without Remote Desktop and say nothing: build it first, or set `SMART_TERMINAL_WITHOUT_RDP=1` to leave it out on purpose.
A build without it still does VNC, and says so when a Remote Desktop computer
is connected to.

## What it does and does not do

It draws no window. The screen lives in FreeRDP's buffer and the app is sent
the rectangles that changed — only when it asks, and only the 64-pixel squares
that differ from what it was last sent.

It carries a screen, a pointer, keys and text on the clipboard. No sound, no
drives, no printers, no smart cards.

A server's certificate is almost always self-signed, so it is not checked
against an authority: the app remembers the fingerprint a computer showed the
first time and refuses a different one until somebody says to trust it.

The password arrives on the pipe, never on the command line.

The message format is at the top of `helper.c`.
