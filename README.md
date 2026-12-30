# Smart Terminal

> **Beta.** Usable day to day, but the shape of things is still moving.

A VS Code–style workbench for running many **Claude Code** sessions at once, where each
session can belong to a **different Claude account**.

Two problems it solves:

1. **Multiple accounts side by side.** A *profile* points at its own `CLAUDE_CONFIG_DIR`
   — the directory where Claude Code keeps that account's credentials and state. Every
   terminal is launched with the profile's config dir, so a pane running as *user X* and a
   pane running as *user Y* never see each other's login.
2. **A layout you can actually rearrange.** Panes split horizontally and vertically to any
   depth, dividers drag to resize, and any session can be dragged to any edge of any pane
   to re-split the workspace around it.

## Running it

```bash
npm install     # also rebuilds node-pty against Electron
npm run dev     # Vite + Electron with hot reload
npm start       # production build, then launch
npm run dist    # package a .dmg (unsigned unless the Apple variables are set)
npm test        # split-tree engine, transcript reading, autopilot's stop/go rules
npm run typecheck
```

`npm install` runs `electron-rebuild` for `node-pty`, which needs Xcode Command Line Tools
on macOS. If the native module ever mismatches after an Electron upgrade, run `npm run rebuild`.

## Accounts

Open **Accounts** (⌘,) to manage them. On first launch the app seeds a `Default` account
and auto-detects any per-account config dirs it finds under:

- `~/Library/Application Support/AICodeReviewer/accounts/*`
- `~/.claude-accounts/*`
- `~/.config/claude-accounts/*`

A directory counts as an account if it contains `.claude.json`, `settings.json`, or `projects/`.

### Adding one

**+ Add account** asks for a name and proposes where to keep that login's credentials,
derived from the name:

| Option | Path | When |
| --- | --- | --- |
| Managed by Smart Terminal *(suggested)* | `~/Library/Application Support/Smart Terminal/accounts/<slug>` | Normal use — kept with the app, invisible to every other tool. |
| Shared account folder | `~/.claude-accounts/<slug>` | You also want `CLAUDE_CONFIG_DIR=…` to work from your own shell. |

Any other path works too; existing logins found on the machine are offered as chips.
A folder that already holds a login is flagged, so you do not silently reuse one account
for two profiles. (The flag reads `oauthAccount` out of the folder's `.claude.json` —
merely existing is not enough, because the CLI writes a bare config into any folder it is
pointed at, including when this app only asks it for status.)

**Sign in…** creates the folder, saves the account, and opens a session running
`claude auth login` against it. Complete the browser handshake in that terminal; the app
polls until the account reports itself signed in, then shows the email everywhere that
account appears — the tab, the sidebar group, the title-bar chip, the account list.

**Check** asks `claude auth status --json` who a folder is currently signed in as, without
touching anything.

Each account carries:

| Field | Purpose |
| --- | --- |
| `CLAUDE_CONFIG_DIR` | Which account the session logs in as. Empty = the default `~/.claude`. |
| Starting folder | Where sessions from this account *open*. Only a starting point — see below. |
| Claude command | Binary to run (default `claude`). |
| Extra arguments | Appended to every launch, e.g. `--model opus`. |
| Environment | Extra `KEY=value` pairs for the session. |
| Colour | Identifies the account on every tab, sidebar row, and title-bar chip. |

A session starts an interactive login shell (so your `PATH`, nvm, and prompt load normally)
and then types the launch line into it. When a profile sets a config dir the line is
prefixed with `command `, which bypasses any user-defined `claude` shell function — on this
machine one such function rewrites `CLAUDE_CONFIG_DIR` based on the current directory and
would otherwise override the profile.

Inherited `CLAUDE_*`, `ANTHROPIC_API_KEY`, and stale `TERM_PROGRAM*` variables are stripped
before the shell starts, so a session's environment depends only on its profile.

## Layout

- **`+`** on a pane's tab strip opens another tab right there, reusing the account and
  folder of the tab in front (double-clicking empty tab-strip space does the same).
  **`⌄`** next to it opens the picker for starting a session as a *different* account.
- **Split** the focused pane with ⌘D (right) / ⇧⌘D (down), or the title-bar buttons.
- **Drag a tab** (from the tab strip or the sidebar) onto another pane. Dropping near an
  edge splits that pane along the matching axis; dropping in the middle adds it as a tab.
- **Drag a divider** to resize. ⌥⌘0 evens everything out.
- **⌥⌘⏎** maximizes the focused pane; press again to restore.
- Dropping onto a pane whose parent already splits along the same axis joins that split as
  a sibling rather than nesting a new one, so dividers stay aligned.

Terminals are owned by a registry outside the React tree and re-parented into whichever
pane holds them, so moving a session never restarts the process or loses its scrollback.

## Shortcuts

| | |
| --- | --- |
| ⌘T / ⇧⌘T | New Claude session / new shell |
| ⇧⌘K | Duplicate the focused session |
| ⌘W | Close session |
| ⌘R | Restart session (same profile, same folder) |
| ⌘E | Rename tab (double-click also works) |
| ⌘D / ⇧⌘D | Split right / split down |
| ⌥⌘← ↑ → ↓ | Move focus between panes |
| ⌃Tab / ⌃⇧Tab | Next / previous tab in the pane |
| ⌥⌘0 / ⌥⌘⏎ | Even out splits / maximize pane |
| ⌘B | Toggle sidebar |
| ⌘F / ⌘K | Find in terminal / clear terminal |
| ⌘+ / ⌘- / ⌘0 | Font size |
| ⌘, | Accounts |

## Naming and folders

A session's **folder is its own**, and it is read from the running shell rather than
assumed: `cd` anywhere in a terminal and that session follows, alone. The account's
starting folder only decides where a new session opens; the folder shown in the tab, the
sidebar, and the status bar is wherever that shell actually is right now (polled from the
OS every 2.5s — one `lsof` call covers every session).

Because of that, a tab is labelled with its **folder**, not with the program running in
it — three panes all reading "claude" tell you nothing. Give a session a name of your own
with **⌘E**, a double-click on its tab, or **right-click → Rename**; the name sticks and
survives restarts. Right-click also offers Duplicate, Restart, Split, and Close, on both
tabs and sidebar rows.

The status bar keeps the volatile part: account, live folder, and whatever the running
program currently calls itself.

## Running out of usage

An account with no usage left stops being useful mid-conversation, and starting over on
another account throws the whole thread away. So conversations are saved continuously and
can be carried between accounts.

**How it works.** Claude Code stores a conversation as one JSONL file per session, under
the account's config dir, in a folder named after the working directory. That file holds
no account or organisation — which is what makes the move possible: drop the same file
into another account's config dir and `claude --resume <id>` picks the conversation up
exactly where it stopped. The app pins each conversation's id at launch
(`claude --session-id <uuid>`) so the transcript's path is known rather than guessed.

**Auto context save.** Every Claude session's transcript is copied into
`~/Library/Application Support/Smart Terminal/context-snapshots/<session>/` every 8
seconds when it changes, and once more on quit. The snapshot is the safety net: it
survives the account's config dir being rotated or deleted.

**Moving a session.** Right-click a tab → *Move conversation to* → an account. The app
takes a final snapshot, copies the transcript into that account's config dir, opens a
session there resuming it, and retires the original. The new tab is marked `↷` and its
terminal says which account it came from.

**Automatically.** Session output is watched for an account reporting it is out of usage.
When that happens the session is carried over on its own, to the account set in
*Carry sessions over to*, or else any other signed-in account that has not also run out.
Turn it off with the *auto* box on the banner, or in the account editor.

The detection is a regular expression over terminal output, not an API signal, so it is a
heuristic — the pattern is editable (`limitPattern` in `workspace.json`) and an
unrecognised notice just means the banner does not appear and you move the session by
hand. Restarting a session (⌘R) also resumes its conversation rather than starting over.

## Session state

Every tab is labelled with the account it runs as, in that account's colour, so two panes
belonging to different Claude logins are never confused. The same colour underlines the
selected tab, marks the pane's status bar, and appears as a chip in the title bar.

The sidebar groups every session by account and shows a dot per session:

- green — running, blue — starting, red — exited
- pulsing — output is arriving right now (a rough "Claude is working" light)
- a small blue dot — output arrived while the tab was hidden

## Groups

Tabs can be gathered into a named group, the way a browser folds related tabs together. A
group has a name, a colour and a text size, and it owns those for every session in it — a
tab standing on its own carries the same two settings for itself, and joining a group
hides them rather than discarding them, so leaving one brings them back.

A group also remembers how it was arranged — as tabs, side by side, stacked or in a grid.
**Close these sessions** puts the whole group away at once; the group record outlives its
sessions, so History can bring the whole thing back later with the same colour, text size,
arrangement, folders, accounts and conversations.

## Working on its own

A Claude session spends a lot of its life stopped at a prompt with nothing left to say —
the plan is clear, the next step is obvious, and it is only waiting to be told to go on.
**Keep working on its own**, a checkbox in the tab's menu, removes that waiting.

What it deliberately does *not* remove is the other kind of stop: the one where a person
has to decide something. Those are the stops worth having.

The difference is read from Claude's own transcript, not from the screen. A finished turn
is an assistant message with `stop_reason: end_turn`; a pending decision is a tool request
with no result after it. Some questions, though, live only on the screen — trusting a
folder, approving a plan, Claude Code's own setup prompts — and leave no trace in the
transcript. So the screen gets a veto, consulted first: if it looks like a menu awaiting a
choice, nothing is typed. The veto is only ever used to refuse, because a false positive
costs a pause the user ends with one keystroke, while a false negative would answer a
question on their behalf.

It stops on its own too: Claude is asked to reply `AUTOPILOT-DONE` when there is nothing
left, and two nudges that produce no work end the run regardless. The title bar counts the
sessions stopped on a question, since decisions are what actually halt a run.

## Moving a conversation between accounts

Transcripts carry no account of their own, which is what makes this possible: a copy filed
under another account's config dir can be resumed there. **Move conversation to** does that
for a live session; in History, the caret beside **Continue** does it for a closed one, so
reopening a session and changing accounts is a single step — which is the point when the
reason it closed was that account running out.

## Which build is this

The sidebar footer shows the version and build number, and clicking it copies the full
build line. The same details are in the macOS About panel. Each `npm run dist` stamps
`electron/build-info.json` with the version, an incrementing build number and a timestamp,
so two builds of the same version are still tellable apart.

## Updates

The app knows which version it is and asks GitHub which ones exist. When there is a newer
one the sidebar footer says so, quietly — an update is never urgent enough to take the
screen away from a session — and **Smart Terminal → Check for Updates…** opens the panel
with the release notes in it.

Taking the update downloads the file for this machine, checks it against the SHA-256 GitHub
recorded for it, and replaces the installed app:

- **macOS** — the disk image is mounted, the app is copied in *beside* the installed one and
  moved over it in a single step, the quarantine flag is cleared, and it relaunches. A
  failure halfway leaves a working app rather than none.
- **Linux, AppImage** — the one file is replaced and relaunched.
- **Linux, `.deb`** — the package manager owns it, so the download is verified and handed
  over rather than installed.

Nothing is replaced while the app is running: the swap is done by a small script that waits
for this process to exit. The install therefore *is* the quit, which means the usual
confirmation appears when sessions are live — and keeping them cancels the update too. The
app says so on its way back, and the script reads that and leaves; failing everything else
it gives up after five minutes. Either way the installed app is untouched.

Auto-checking, pre-releases, and skipping a version are all in the same panel. A skipped
version stays skipped until something newer than it is published.

The checks are unauthenticated GETs against the public releases API; nothing is sent.

## Persistence

`~/Library/Application Support/Smart Terminal/` holds `profiles.json`, `workspace.json`
and `smart-terminal.db` — a SQLite database (via `node:sqlite`) with the session index,
group records, handoff history and, for sessions that opt in, stored transcripts.
On quit the layout, tab order, and each session's account, folder and conversation id are
saved. On launch the panes come back and each Claude session **resumes its own
conversation** in the same folder under the same account. The processes themselves cannot
survive a restart, but what was said does.

What all of that weighs — kept conversations and their copies, the build caches inside
your worktrees, the Code Reviewer's clones, old installers and backups — is listed under
**Session › Housekeeping…**, with the idle time of each and the buttons that give the
space back. Caches and installers go behind one button; sessions and clones are picked
row by row. See [docs/housekeeping.md](docs/housekeeping.md).

## Your sessions on your phone

The **Remote** panel (in the launcher) makes this computer the server: turn it on, and
it serves a small page on your network with the sessions open here and a terminal for
the one you tap, sized to the phone, with A−/A+ for the text and a bar for the keys a
phone keyboard lacks. Pair a phone once: type the six-character code the panel shows,
open the panel's link with the code in it, or point the phone's camera at the QR code.
On an iPhone, add the page to the home screen first and pair from there: it opens like
an app. On the same Wi-Fi the phone reaches the computer directly, over plain HTTP, so
only on a Wi-Fi you trust; away from home, install Tailscale on both and the panel shows
the address that works from anywhere, encrypted, as long as the computer is on — and
can be told to listen through Tailscale only. Nothing goes through anybody else's server.
A phone may take a session's width while it has it open; the session here says so, with
a button to take the size back. A phone that loses its connection comes back on its own
with the same size; a phone stays paired for a year, or until you forget it in the panel,
or until a month goes by without it. The panel lists every phone that is paired and every
session one has open, and can forget or close either; the port must be free, and a page
on the home screen keeps the old address if the port changes.

## Moving to another computer

**Settings → Move** writes one `.stsetup` file with what makes the app yours:
the accounts, the repositories you have worked in and where each was cloned
from, the Code Reviewer (its repositories with their tokens, its settings and
its guidelines), the Jenkins servers, the database connections, the saved port
forwards and the settings. You can also tick files from your home folder that
the rest leans on — SSH keys, `~/.gitconfig`, `~/.kube/config`; none is ticked
for you.

Tokens and passwords are kept under the system keychain, which does not leave
the machine, so the file carries them sealed with a passphrase you choose
(scrypt, AES-256-GCM). Nothing in it is readable without the passphrase, and a
file that was edited does not open.

Opening it on the other computer — the same section, **Bring a setup here** —
shows what it holds before anything is written, then clones the repositories
into the same place under your home folder and adds the rest. It only adds:
whatever is already there under the same name is left as it is, and no file is
written over. Three things arrive switched off on purpose: automatic reviews,
announcements, and port forwards marked to start by themselves — two computers
answering the same pull request is everything said twice. Each account signs in
to Claude once on the new computer; a login does not travel.

Signed in to your company's server, the same file can be **kept there** instead
of carried: *Keep on …* seals it here first, with your passphrase, and the
server stores something it cannot read. Sign in on the new computer and Settings
opens on **Bring it from …**; the passphrase opens it there. There is one per
person, the latest, and *Remove it* takes it off the server.

## The Code Reviewer's plan on more than one computer

Signed in to your company's server, the plan page offers to **keep the plan
there**. It says what goes: the plan — which pull requests, the step each is at,
what was decided — and the consoles of its runs, which can include code. Off
unless you turn it on.

Kept there, **one computer runs it**. On that one every change is saved to the
server a few seconds later. On any other of yours the plan is shown as the
running one left it and nothing moves, until you press **Take it here** — which
stops the computer that had it, even one that was offline at the time: its
changes are refused when it comes back. Repositories travel by name, so the same
repository under another folder on another computer is the same repository; a
pull request of a repository that computer does not have set up is left on the
server untouched.

What does not travel is what only a computer has: its reviews, its findings and
any fix not yet pushed. So a pull request the plan had already reviewed on one
computer **stops and asks** when the plan is taken on another, rather than
acting on findings that are not there; going on reviews it again and may repeat
comments. What it cost before still counts against the budget.


```
electron/
  main.js         app lifecycle, BrowserWindow, IPC wiring
  preload.js      the only bridge exposed to the renderer (contextIsolation on)
  pty-manager.js  node-pty spawn/write/resize/kill + per-profile environment
  profiles.js     account store and auto-discovery
  auth.js         `claude auth status` probing, credential-folder suggestions
  setup-bundle.js   the setup file's envelope: scrypt + AES-256-GCM, and paths that travel
  setup-transfer.js what goes into a setup file, and what opening one does
  cwd-watcher.js  polls each shell's real working directory
  context-store.js  transcript snapshots, cross-account carry-over, turn state
  autopilot.js    keeps a session moving, and knows when not to
  database.js     SQLite: sessions, groups, handoffs, transcript search
  usage.js        weekly and session limits, via `claude -p /usage`
  menu.js         accelerators (defined here so they fire while xterm has focus)
  restore.js      which sessions a window brings back after a restart
  store.js        atomic JSON files under userData
  extensions.js   what an extension is, and which are installed
  updates.js      which version is published, and replacing this one with it
  kube.js         Kubernetes, through kubectl; helm.js for Helm
  jenkins-*.js    Jenkins: the client, the poller that tells panels what changed, the servers kept
  rc-*.js         Remote Control: another computer's screen, seen and driven. The connections run in a
                  process of their own (engine, engine-process, engine-host) and a panel holds a port straight
                  into it, so no picture crosses the app's main thread. VNC is spoken here (rfb); Remote
                  Desktop through a helper built on FreeRDP (rdp, and native/rdp-helper). Across the internet
                  two apps meet through the company's server and encrypt everything between themselves
                  (tunnel). The main process keeps what is small: the computers saved (store), the decisions
                  (service), and setting up this computer's own screen sharing (host)
  pf-*.js         Port Forward: saved `kubectl port-forward`s the app keeps running — the engine that
                  starts them again when they drop, the groups and profiles, and what K8S Port Forward saved
  rdb-*.js        Databases: PostgreSQL, MySQL and SQLite behind one set of calls — the SQL that is
                  read and written (sql), the three engines (drivers), saved connections (store),
                  and the verbs a panel may ask for (service)
  spring.js       Spring Boot applications: found, run, debugged, read
  review-*.js     Code Reviewer: GitHub/Bitbucket/Forgejo PRs reviewed with your own Claude Code
                  (rules, prompts, forge, CLI runner, git, store, engine, fixes, sweep, import;
                  conflicts resolves a PR's merge conflicts in a scratch copy, crossfix fixes in another
                  repository, aftermerge watches the target's build after a merge and prepares a fix or revert)
  conflict-merge.js  what both conflict resolvers share; git-conflicts.js is the one for your own
                  checkout, behind the Git panel
src/
  state/layout.ts    the split tree: split, drop, prune, resize, collapse
  state/store.ts     zustand store: sessions, layout, settings, pty plumbing
  terminals/registry.ts  persistent xterm instances, re-parented across panes
  components/        Pane, LayoutView (splits + dividers), Sidebar, ProfileEditor,
                     Popover (viewport-clamped, portalled), SessionContextMenu,
                     HandoffBanner…
```

## Building a release

`npm run dist` puts an unsigned `.dmg` in `release/`. Unsigned means macOS asks for
right-click → Open the first time, once per machine.

Removing that prompt takes a notarised build, which takes a paid Apple Developer account and
a **Developer ID Application** certificate. With one in the keychain the same command signs
and notarises:

```bash
APPLE_TEAM_ID=XXXXXXXXXX APPLE_ID=you@example.com \
  APPLE_APP_SPECIFIC_PASSWORD=abcd-efgh-ijkl-mnop npm run dist
```

`npm run dist` builds all three packages — DMG, AppImage and `.deb` — from one stamp, so a
release is one build and not three that happen to share a version. Linux is built inside a
container, since `node-pty` is native and a Mac cannot compile a Linux binary.

Then publish it, which is what makes running copies aware of it:

```bash
npm run release          # tags, uploads all three, publishes; --draft and --pre too
```

A version that is tagged but never released is a version nobody is offered — the app reads
the releases API, not the tags. `npm run release` refuses to publish a partial set for the
same reason: a release with only the DMG leaves every Linux copy with an update it cannot
take.

To rehearse the whole sequence — offer, download, verify, swap — without cutting a release,
start the app claiming to be older than it is:

```bash
SMART_TERMINAL_UPDATE_AS_VERSION=0.1.0 npm start
```

## Working on it

[CONTRIBUTING.md](CONTRIBUTING.md) is the other half of this file: how to run a development
copy without disturbing a real one, how to see inside a running instance, what had to be
learned about Claude Code by experiment, and the handful of rules in this codebase that are
load-bearing.

## License

[MIT](LICENSE) © Viktor Karpyuk
