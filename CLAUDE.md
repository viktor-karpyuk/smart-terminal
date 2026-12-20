# Smart Terminal — rules for Claude

Read CONTRIBUTING.md first: how to run an isolated copy, and never to test against the app
you are using.

## Performance comes first

The person using this app runs a dozen Claude sessions or more at once, every day. The app
slowing down under that load is the problem it has to never have. Performance must be
optimal in everything that is added or changed — not fixed afterwards.

Before writing a feature, decide what it costs and keep that cost as small as it can be:

- **Nothing heavy on the main process thread.** It routes every terminal's output. No
  synchronous reads of many files, no `execSync`/`spawnSync`, no big `JSON.parse` or regex
  over whole logs, no `node:sqlite` loops on hot paths. Long or large work goes to a worker
  thread (see `kube-worker.js`, `jenkins-index-worker.js`, `session-monitor-worker.js`).
- **No call per item.** Batch requests to the network, to git and to the database: one
  search for a whole board, not one per column; one query, not one per row.
- **Cache what changes slowly**, with a bounded size and a clear way to forget it.
- **Poll only while somebody is looking, and slowly.** A hidden panel or window asks
  nothing. Back off on errors and when told to slow down (HTTP 429).
- **External services have limits.** Timelogbook's agent door allows 60 calls a minute and
  5,000 a day per API key, shared with every Claude session using it. Count the calls a
  feature makes.
- **Renderer:** narrow zustand selectors (`useShallow` for objects), no selector that walks
  every session on every store change, no state update per keystroke or per output chunk
  that fans out to many components. Debounce what follows typing.
- **Measure when it matters**: profile the isolated copy with busy sessions (CPU profile of
  the main process and of the window) before and after, and say the numbers.

## Commits

- Author: `Viktor Karpyuk <viktor@kubriksoftware.com>`.
- Never add `Co-Authored-By: Claude …` or any mention of Claude or Anthropic to commits,
  merge messages, tags or pull request descriptions.
