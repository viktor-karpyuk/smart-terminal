'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionMonitor, worthAnnouncing } = require('../electron/session-monitor.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-test-'));

/** A transcript of `count` ordinary requests, each carrying its token accounting. */
function transcript(name, count, { read = 1000, output = 100 } = {}) {
  const file = path.join(dir, `${name}.jsonl`);
  const lines = [];
  for (let i = 0; i < count; i += 1) {
    lines.push(
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(Date.parse('2026-09-01T10:00:00Z') + i * 60000).toISOString(),
        message: {
          model: 'claude-opus-5',
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: read,
            output_tokens: output,
            // padding, so growth crosses the threshold the way a real turn does
            note: 'x'.repeat(400),
          },
          content: [],
        },
      }),
    );
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/** Stands in for the context store: which sessions exist, and where each one is. */
function fakeContext(map) {
  return {
    trackedIds: () => [...Object.keys(map)],
    transcriptFor: (id) => map[id] ?? null,
  };
}

test('a session with no transcript reads as such, and is not announced', () => {
  const monitor = new SessionMonitor({ context: fakeContext({}) });
  assert.deepEqual(monitor.read('nobody'), { sessionId: 'nobody', ok: false, reason: 'no-transcript' });
  assert.equal(monitor.peek('nobody'), null);
  assert.equal(worthAnnouncing(null, { ok: false }), false);
});

test('reading a session gives a verdict and remembers it', () => {
  const file = transcript('a', 5);
  const monitor = new SessionMonitor({ context: fakeContext({ a: file }) });
  const verdict = monitor.read('a');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.sessionId, 'a');
  assert.equal(verdict.requests, 5);
  assert.equal(monitor.peek('a'), verdict);
});

test('a transcript that has not grown is not parsed again', () => {
  const file = transcript('b', 5);
  const monitor = new SessionMonitor({ context: fakeContext({ b: file }) });
  const first = monitor.read('b');
  assert.equal(monitor.read('b'), first, 'expected the very same object back');
});

test('Refresh re-reads regardless', () => {
  const file = transcript('c', 5);
  const monitor = new SessionMonitor({ context: fakeContext({ c: file }) });
  const first = monitor.read('c');
  const again = monitor.read('c', { force: true });
  assert.notEqual(again, first);
  assert.deepEqual(again.findings, first.findings);
});

test('a session that grows is read again', () => {
  const file = transcript('d', 5);
  const monitor = new SessionMonitor({ context: fakeContext({ d: file }) });
  assert.equal(monitor.read('d').requests, 5);
  fs.appendFileSync(file, fs.readFileSync(transcript('d-more', 40), 'utf8'));
  assert.equal(monitor.read('d').requests, 45);
});

test('a sweep announces a session the first time it sees it', () => {
  const seen = [];
  const monitor = new SessionMonitor({
    context: fakeContext({ e: transcript('e', 4) }),
    emit: (id, verdict) => seen.push([id, verdict.ok]),
  });
  monitor.sweep();
  assert.deepEqual(seen, [['e', true]]);
});

test('a steady session is not announced over and over', () => {
  let announcements = 0;
  const monitor = new SessionMonitor({
    context: fakeContext({ f: transcript('f', 4) }),
    emit: () => { announcements += 1; },
  });
  monitor.sweep();
  monitor.sweep();
  monitor.sweep();
  assert.equal(announcements, 1);
});

test('a sweep parses at most a few transcripts, and moves on next time', () => {
  const map = {};
  for (const name of ['g1', 'g2', 'g3', 'g4', 'g5']) map[name] = transcript(name, 4);
  const seen = new Set();
  const monitor = new SessionMonitor({ context: fakeContext(map), emit: (id) => seen.add(id) });
  monitor.sweep();
  assert.equal(seen.size, 3, 'one sweep should cap its work');
  monitor.sweep();
  assert.equal(seen.size, 5, 'the next sweep should cover the rest');
});

test('a session going bad is announced; the same trouble again is not', () => {
  const file = transcript('h', 4);
  const announced = [];
  const monitor = new SessionMonitor({
    context: fakeContext({ h: file }),
    emit: (_id, verdict) => announced.push(verdict.worst),
  });
  monitor.sweep();
  assert.deepEqual(announced, [null]);

  // Now the same session, but running against the top of its window.
  fs.appendFileSync(file, fs.readFileSync(transcript('h-heavy', 30, { read: 900000 }), 'utf8'));
  monitor.sweep();
  assert.deepEqual(announced, [null, 'high']);

  fs.appendFileSync(file, fs.readFileSync(transcript('h-more', 30, { read: 900000 }), 'utf8'));
  monitor.sweep();
  assert.equal(announced.length, 2, 'the same verdict should not be announced twice');
});

test('worthAnnouncing turns on the verdict, not the numbers', () => {
  const quiet = { ok: true, worst: null, findings: [] };
  const same = { ok: true, worst: null, findings: [] };
  assert.equal(worthAnnouncing(quiet, same), false);
  assert.equal(worthAnnouncing(quiet, { ok: true, worst: 'low', findings: [{ id: 'x', severity: 'low' }] }), true);
  assert.equal(
    worthAnnouncing(
      { ok: true, worst: 'low', findings: [{ id: 'x', severity: 'low' }] },
      { ok: true, worst: 'low', findings: [{ id: 'y', severity: 'low' }] },
    ),
    true,
    'a different finding at the same severity still counts',
  );
});

test('forgetting a session drops what was read for it', () => {
  const monitor = new SessionMonitor({ context: fakeContext({ i: transcript('i', 4) }) });
  monitor.read('i');
  monitor.forget('i');
  assert.equal(monitor.peek('i'), null);
});

test('the timer starts once and stops cleanly', () => {
  const monitor = new SessionMonitor({ context: fakeContext({}), intervalMs: 60000 });
  monitor.start();
  const timer = monitor.timer;
  monitor.start();
  assert.equal(monitor.timer, timer, 'start should be idempotent');
  monitor.stop();
  assert.equal(monitor.timer, null);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a session that starts over on a new conversation is not answered from the old one', () => {
  // A long conversation, then the same session pointed at a fresh, much shorter
  // one — which is exactly what restarting without resuming does.
  const heavy = transcript('r-old', 60, { read: 900000 });
  const map = { r: heavy };
  const monitor = new SessionMonitor({ context: fakeContext(map) });
  const before = monitor.read('r');
  assert.equal(before.requests, 60);

  map.r = transcript('r-new', 2);
  const after = monitor.read('r');
  assert.equal(after.requests, 2, 'the new conversation, not the one it replaced');
});

test('a transcript that shrinks is read again rather than trusted', () => {
  const file = transcript('s', 40);
  const monitor = new SessionMonitor({ context: fakeContext({ s: file }) });
  assert.equal(monitor.read('s').requests, 40);

  // The same path, rewritten shorter: a truncation, or a file replaced in place.
  fs.writeFileSync(file, fs.readFileSync(transcript('s-short', 3), 'utf8'));
  assert.equal(monitor.read('s').requests, 3);
});

test('growth is still enough to skip a re-read', () => {
  const file = transcript('t', 20);
  const monitor = new SessionMonitor({ context: fakeContext({ t: file }) });
  const first = monitor.read('t');
  assert.equal(monitor.read('t'), first, 'a file that has barely grown gives the same object back');
});

/*
 * The two things the panel puts in the largest type on the page, and the reason
 * they were going stale.
 *
 * `worthAnnouncing` decided on the finding list alone, and the finding list is
 * blind to a compaction that happens below the high-context threshold: the
 * severity and the titles read the same either side of it. Measured on a real
 * ten-day transcript, two of six compactions were never announced — one of them
 * took the context from 552,000 tokens to 68,000, and the panel went on saying
 * 552,000 for as long as anybody looked at it.
 */
const verdict = (extra) => ({
  ok: true,
  worst: 'low',
  findings: [{ id: 'high-context', severity: 'low' }],
  compactions: [],
  context: { window: 1000000, last: 552461 },
  ...extra,
});

test('a compaction is announced even when the findings read the same', () => {
  const before = verdict({ compactions: [{ at: 1 }] });
  const after = verdict({ compactions: [{ at: 1 }, { at: 2 }], context: { window: 1000000, last: 68355 } });

  const ids = (v) => v.findings.map((f) => `${f.id}:${f.severity}`).join('|');
  assert.equal(ids(before), ids(after), 'the findings are identical — which is what used to silence it');
  assert.equal(before.worst, after.worst);
  assert.equal(worthAnnouncing(before, after), true);
});

test('the context on screen is never far from the context there is', () => {
  const at = (last) => verdict({ context: { window: 1000000, last } });
  // A turn's worth of growth is not news, and redrawing on every one of them is
  // what this rule exists to avoid.
  assert.equal(worthAnnouncing(at(400000), at(408000)), false);
  // Half the window later, what is on screen is a different answer.
  assert.equal(worthAnnouncing(at(400000), at(460000)), true);
  // And a small window is a smaller number of tokens, because the question that
  // figure answers is always "how close to the ceiling".
  const small = (last) => verdict({ context: { window: 200000, last } });
  assert.equal(worthAnnouncing(small(100000), small(108000)), false);
  assert.equal(worthAnnouncing(small(100000), small(112000)), true);
});

test('a verdict with no context at all is still judged on its findings', () => {
  const bare = { ok: true, worst: null, findings: [] };
  assert.equal(worthAnnouncing(bare, { ...bare }), false);
  assert.equal(worthAnnouncing(bare, { ...bare, findings: [{ id: 'x', severity: 'low' }] }), true);
});

// ------------------------------------------------- reading a growing transcript

/*
 * The sweep used to read and parse the whole transcript every time it had grown,
 * so following a conversation cost the conversation, every twenty seconds, for
 * as long as it lived. It keeps the rows now — which is only safe if a verdict
 * built from a dozen partial reads is the verdict a single full read would have
 * given. Everything below is that one property, from a different angle each time.
 */

/** Append `count` more turns to a transcript that already exists. */
function grow(file, from, count, { read = 1000, output = 100 } = {}) {
  const lines = [];
  for (let i = from; i < from + count; i += 1) {
    lines.push(
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(Date.parse('2026-09-01T10:00:00Z') + i * 60000).toISOString(),
        message: {
          model: 'claude-opus-5',
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: read + i,
            output_tokens: output,
            note: 'x'.repeat(400),
          },
          content: [],
        },
      }),
    );
  }
  fs.appendFileSync(file, `${lines.join('\n')}\n`);
}

test('a verdict built up in pieces matches one read in a single go', () => {
  const file = transcript('grown', 20);
  const monitor = new SessionMonitor({ context: fakeContext({ a: file }) });
  monitor.read('a', { force: true });
  for (let round = 0; round < 6; round += 1) {
    grow(file, 20 + round * 10, 10);
    monitor.read('a', { force: true });
  }
  const built = monitor.read('a', { force: true });

  const fresh = new SessionMonitor({ context: fakeContext({ a: file }) }).read('a', { force: true });
  assert.equal(built.requests, fresh.requests);
  assert.deepEqual(built.context, fresh.context);
  assert.deepEqual(built.totals, fresh.totals);
  assert.deepEqual(
    built.findings.map((one) => one.id),
    fresh.findings.map((one) => one.id),
  );
});

test('a sweep that follows one only reads what was added to it', () => {
  const file = transcript('tail', 40);
  const monitor = new SessionMonitor({ context: fakeContext({ a: file }) });
  monitor.read('a', { force: true });
  const first = monitor.parsed.get('a');
  assert.equal(first.rows.length, 40);
  assert.equal(first.offset, fs.statSync(file).size, 'it read to the end');

  grow(file, 40, 3);
  monitor.read('a', { force: true });
  assert.equal(monitor.parsed.get('a').rows.length, 43, 'three more rows, not forty-three read again');
  assert.equal(monitor.parsed.get('a').offset, fs.statSync(file).size);
});

/*
 * A session restarted without its conversation gets a new, shorter file. Reading
 * on from the old offset would staple the new conversation onto the old one and
 * report the two of them as a single enormous session.
 */
test('a transcript replaced by a shorter one is read from the start', () => {
  const file = transcript('replaced', 30);
  const monitor = new SessionMonitor({ context: fakeContext({ a: file }) });
  monitor.read('a', { force: true });
  assert.equal(monitor.parsed.get('a').rows.length, 30);

  fs.writeFileSync(file, '');
  grow(file, 0, 4);
  const after = monitor.read('a', { force: true });
  assert.equal(monitor.parsed.get('a').rows.length, 4, 'the old conversation is not carried into the new one');
  assert.equal(after.requests, 4);
});

test('a half-written turn is not counted until it is whole', () => {
  const file = transcript('midwrite', 10);
  const monitor = new SessionMonitor({ context: fakeContext({ a: file }) });
  assert.equal(monitor.read('a', { force: true }).requests, 10);

  fs.appendFileSync(file, '{"type":"assistant","message":{"usage":{"output');
  assert.equal(monitor.read('a', { force: true }).requests, 10, 'half a turn is not a turn');
});

test('what a session had read is dropped when the session goes', () => {
  const file = transcript('gone', 5);
  const monitor = new SessionMonitor({ context: fakeContext({ a: file }) });
  monitor.read('a', { force: true });
  assert.ok(monitor.parsed.has('a'));
  monitor.forget('a');
  assert.equal(monitor.parsed.has('a'), false);
});

/*
 * Parsed rows weigh more than the file they came from, so a workbench following
 * a dozen conversations cannot keep all of them. The ceiling is a decision, not
 * an accident, and the session just read is never the one given up.
 */
test('the rows kept have a ceiling, and the busiest session is not what goes', () => {
  const files = { a: transcript('cap-a', 30), b: transcript('cap-b', 30), c: transcript('cap-c', 30) };
  // What one conversation is counted as once kept (rows are kept slimmed, so not its file size).
  const probe = new SessionMonitor({ context: fakeContext(files) });
  probe.read('a', { force: true });
  const one = probe.parsed.get('a').bytes;
  // Room for two conversations, not three.
  const monitor = new SessionMonitor({ context: fakeContext(files), keepBytes: one * 2.5 });

  monitor.read('a', { force: true });
  monitor.read('b', { force: true });
  assert.deepEqual([...monitor.parsed.keys()].sort(), ['a', 'b']);

  monitor.read('c', { force: true });
  assert.equal(monitor.parsed.has('c'), true, 'the one just read is kept');
  assert.equal(monitor.parsed.has('a'), false, 'the one looked at least recently is dropped');
  assert.equal(monitor.parsed.has('b'), true);
});

test('a conversation dropped for space is read again, whole, and reads the same', () => {
  const files = { a: transcript('evict-a', 25), b: transcript('evict-b', 25) };
  const monitor = new SessionMonitor({ context: fakeContext(files), keepBytes: 1 });
  const first = monitor.read('a', { force: true });
  monitor.read('b', { force: true });
  const again = monitor.read('a', { force: true });
  assert.equal(again.requests, first.requests);
  assert.deepEqual(again.totals, first.totals);
});

/*
 * Closing a tab releases the conversation but sends nothing the monitor's way,
 * so the rows kept for it stayed held — and when the last tab went, the sweep
 * returned before the ceiling was ever checked again, pinning all of them until
 * the app quit. The sweep lets go of what nobody is following any more.
 */
test('a session nobody follows any more is let go of, even when it was the last one', () => {
  const files = { a: transcript('drop-a', 20), b: transcript('drop-b', 20) };
  const following = { ...files };
  const monitor = new SessionMonitor({ context: fakeContext(following) });
  monitor.sweep();
  assert.deepEqual([...monitor.parsed.keys()].sort(), ['a', 'b']);

  delete following.a;
  monitor.sweep();
  assert.deepEqual([...monitor.parsed.keys()], ['b'], 'the released one is dropped');

  delete following.b;
  monitor.sweep();
  assert.deepEqual([...monitor.parsed.keys()], [], 'and so is the last one, which used to pin everything');
});

/*
 * Read on a worker thread: the same verdict as read here, the same things
 * filed, and the main thread given only the answers.
 */
test('on a worker thread the verdict, the brief and the filing are the same as read here', async () => {
  const { workerReader } = require('../electron/session-monitor.js');
  const file = transcript('worker', 60, { read: 50000 });
  const filed = (kind) => {
    const calls = [];
    return { calls, saveStats: (id, v) => calls.push(['stats', id, v.requests]), noteHistory: () => calls.push(['history']), saveBrief: () => calls.push(['brief']), compactionTimes: () => [], noteCompaction: () => calls.push(['compaction']) };
  };
  const hereDb = filed();
  const here = new SessionMonitor({ context: fakeContext({ s: file }), db: hereDb });
  const there = filed();
  const reader = workerReader(path.join(__dirname, '..', 'electron', 'session-monitor-worker.js'));
  const away = new SessionMonitor({ context: fakeContext({ s: file }), db: there, reader });
  try {
    const a = here.read('s', { force: true });
    const b = await away.readAsync('s', { force: true });
    assert.equal(b.ok, true);
    const strip = (v) => { const { readAt, ...rest } = v; return JSON.parse(JSON.stringify(rest)); };
    assert.deepEqual(strip(b), strip(a), 'the same verdict');
    assert.deepEqual(there.calls.map((c) => c[0]), hereDb.calls.map((c) => c[0]), 'the same things filed');
    // read() itself does not wait: the last verdict now.
    assert.equal(away.read('s'), away.peek('s'));
    // Two asks at once are one reading.
    const [x, y] = await Promise.all([away.readAsync('s', { force: true }), away.readAsync('s', { force: true })]);
    assert.equal(x, y);
  } finally {
    away.stop();
  }
});

test('rows are kept slimmed, and read the same as whole ones', () => {
  const { slimRow } = require('../electron/transcript-slim');
  const { analyze } = require('../electron/session-analysis');
  const { brief } = require('../electron/session-brief');
  const rows = [
    { type: 'user', timestamp: '2026-01-01T00:00:00Z', cwd: '/w', gitBranch: 'main', message: { content: 'hello' } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { model: 'm', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000 }, content: [{ type: 'text', text: 'x'.repeat(5000) }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/w/a' } }] } },
    { type: 'user', timestamp: '2026-01-01T00:00:02Z', toolUseResult: { content: 'y'.repeat(9000) }, message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'y'.repeat(9000) }] } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:03Z', message: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2000 }, content: [{ type: 'tool_use', id: 't2', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }] } },
    { type: 'system', subtype: 'turn_duration', durationMs: 900, messageCount: 4, timestamp: '2026-01-01T00:00:04Z' },
  ];
  const slim = rows.map(slimRow);
  assert.deepEqual(analyze(slim), analyze(rows));
  assert.deepEqual(brief(slim), brief(rows));
  assert.ok(JSON.stringify(slim).length < JSON.stringify(rows).length / 10);
});
