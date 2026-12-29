'use strict';

/*
 * The Code Reviewer panel's Markdown: what reviews, colleagues and models wrote
 * is drawn in a frame that holds the app's bridge, so nothing in it may become
 * markup. Extracted from the panel as it ships, as the other panel tests do.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'extensions', 'code-review', 'panel.html'), 'utf8');
const source = /<script>([\s\S]*)<\/script>/.exec(html)[1];

function fromPanel(names) {
  const pieces = names.map((name) => {
    const at = source.search(new RegExp(`\\n  (?:var|function) ${name}\\b`));
    assert.ok(at >= 0, `the panel no longer defines ${name}`);
    const rest = source.slice(at + 1);
    const end = rest.slice(1).search(/\n  (?:var|function|\/\*\*|\/\*|\/\/|\$\(|host\.|draw\(\)|[A-Za-z$_][\w$]*\s*(?:=|\())/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  });
  const context = {};
  vm.createContext(context);
  vm.runInContext(pieces.join('\n'), context);
  return context;
}

const P = fromPanel(['esc', 'forgeLink', 'md', 'ageMark']);

test('the panel script parses', () => {
  assert.doesNotThrow(() => new vm.Script(source));
});

test('nothing written by someone else becomes markup', () => {
  const out = P.md('<img src=x onerror=alert(1)> **bold** `<b>`\n\n```\n<script>alert(1)</script>\n```');
  assert.ok(!/<img|<script|<b>/.test(out), out);
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(out, /<strong>bold<\/strong>/);
  assert.match(out, /<code>&lt;b&gt;<\/code>/);
  assert.match(out, /<pre><code>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/code><\/pre>/);
});

test('with no Forgejo repository, only GitHub and Bitbucket links open, and never as a real link', () => {
  const out = P.md('[pr](https://github.com/me/x/pull/1) [evil](javascript:alert(1)) [other](https://evil.test/x)');
  assert.match(out, /<button class="link" data-act="open-url" data-url="https:\/\/github\.com\/me\/x\/pull\/1">pr<\/button>/);
  assert.ok(!/href=|javascript:alert\(1\)"/.test(out));
  assert.match(out, /\[other\]\(https:\/\/evil\.test\/x\)/);
});

test('a link to the Forgejo of a repository here opens too, and one to another server on it does not', () => {
  P.state = { overview: { repos: [{ provider: 'FORGEJO', baseUrl: 'https://git.example.com' }] } };
  try {
    const out = P.md('[pr](https://git.example.com/team/app/pulls/3) [lookalike](https://git.example.com.evil.test/x)');
    assert.match(out, /data-url="https:\/\/git\.example\.com\/team\/app\/pulls\/3">pr<\/button>/);
    assert.match(out, /\[lookalike\]\(https:\/\/git\.example\.com\.evil\.test\/x\)/);
  } finally {
    delete P.state;
  }
});

test('lists, quotes and headings', () => {
  const out = P.md('### Code review\n\n1. **one** _(major · bug)_\n2. two\n\n> ⚠️ careful\n- a\n- b');
  assert.match(out, /<h4>Code review<\/h4>/);
  assert.match(out, /<ol><li><strong>one<\/strong> <em>\(major · bug\)<\/em><\/li><li>two<\/li><\/ol>/);
  assert.match(out, /<blockquote>⚠️ careful<\/blockquote>/);
  assert.match(out, /<ul><li>a<\/li><li>b<\/li><\/ul>/);
});

test('age marks', () => {
  assert.deepEqual([1, 3, 7, 14, 90].map(P.ageMark), ['', '•', '▲', '▲▲', '▲▲▲']);
});

const V = fromPanel(['esc', 'words', 'KW_CLIKE', 'KW_JS', 'KW_PY', 'KW_SQL', 'KW_SH', 'LANGS', 'EXT_LANG', 'langOf', 'tokenize', 'changedRange', 'paint', 'intraline', 'parseHunk']);
const classes = (tokens) => tokens.filter((t) => t.c).map((t) => `${t.c}:${t.t}`);

test('code is coloured by what it is, per language, and everything stays escaped', () => {
  const java = V.langOf('src/main/java/App.java');
  assert.deepEqual(classes(V.tokenize('@Override public String name() { return "x<y"; } // done', java, { block: false })), ['tk-a:@Override', 'tk-k:public', 'tk-t:String', 'tk-f:name', 'tk-k:return', 'tk-s:"x<y"', 'tk-c:// done']);
  assert.equal(V.paint(V.tokenize('return "<b>";', java, { block: false })), '<span class="tk-k">return</span> <span class="tk-s">&quot;&lt;b&gt;&quot;</span>;');
  const sql = V.langOf('db/migration/V0552__x.sql');
  assert.deepEqual(classes(V.tokenize('ALTER TABLE foo ADD COLUMN bar int; -- why', sql, { block: false })), ['tk-k:ALTER', 'tk-k:TABLE', 'tk-k:ADD', 'tk-k:COLUMN', 'tk-k:int', 'tk-c:-- why']);
  const yaml = V.langOf('application.yml');
  assert.deepEqual(classes(V.tokenize('  datasource: "jdbc" # local', yaml, { block: false })), ['tk-t:datasource', 'tk-s:"jdbc"', 'tk-c:# local']);
  assert.equal(V.langOf('README.unknown'), V.LANGS.plain);
});

test('a block comment carries across lines, and a hunk that starts inside one is guessed from the star', () => {
  const ts = V.langOf('a.ts');
  const st = { block: false };
  assert.deepEqual(classes(V.tokenize('const a = 1; /* start', ts, st)), ['tk-k:const', 'tk-n:1', 'tk-c:/* start']);
  assert.equal(st.block, true);
  assert.deepEqual(classes(V.tokenize('still inside */ let b', ts, st)), ['tk-c:still inside */', 'tk-k:let']);
  assert.deepEqual(classes(V.tokenize(' * a javadoc line', ts, { block: false })), ['tk-c: * a javadoc line']);
});

test('only the stretch that changed inside a line is marked, and a rewritten line is not', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(V.changedRange('return a - b;', 'return a + b;'))), { a: [9, 10], b: [9, 10] });
  assert.equal(V.changedRange('int x = 1;', 'String name = computeSomethingElse();'), null);
  const lines = [{ kind: 'CONTEXT', text: 'x' }, { kind: 'REMOVED', text: 'foo(1)' }, { kind: 'REMOVED', text: 'bar(2)' }, { kind: 'ADDED', text: 'foo(10)' }, { kind: 'ADDED', text: 'totally new' }];
  const ranges = V.intraline(lines);
  assert.deepEqual(JSON.parse(JSON.stringify(ranges)), { 1: [5, 5], 3: [5, 6] });
  assert.equal(V.paint([{ t: 'foo(10)', c: '' }], [4, 6]), 'foo(<span class="chg">10</span>)');
});

test('a hunk header is read with its lengths, defaulting to one', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(V.parseHunk('@@ -10,3 +12,4 @@ public class A {'))), { oldStart: 10, oldLen: 3, newStart: 12, newLen: 4, label: 'public class A {' });
  assert.deepEqual(JSON.parse(JSON.stringify(V.parseHunk('@@ -1 +1 @@'))), { oldStart: 1, oldLen: 1, newStart: 1, newLen: 1, label: '' });
});

test('a published finding does not repeat its title under the title', () => {
  const T = fromPanel(['withoutTitle']);
  assert.equal(T.withoutTitle('**`switchMode` changes the mode**\n\nThe body.', '`switchMode` changes the mode'), 'The body.');
  assert.equal(T.withoutTitle('### A title\nBody', 'A title'), 'Body');
  assert.equal(T.withoutTitle('**Another title**\n\nBody', 'A title'), '**Another title**\n\nBody');
  assert.equal(T.withoutTitle('Just a body', 'A title'), 'Just a body');
});

test('unchanged stretches fold into gaps that open from either end, without losing or repeating a line', () => {
  const D = fromPanel(['diffMetaWorthShowing', 'diffMetaWords', 'parseHunk', 'diffItems']);
  const total = 30;
  const fileLines = Array.from({ length: total }, (_, i) => `line ${i + 1}`);
  const hunk = [{ kind: 'HUNK', text: '@@ -10,3 +10,5 @@' }, { kind: 'CONTEXT', oldNo: 10, newNo: 10, text: 'line 10' }, { kind: 'ADDED', oldNo: null, newNo: 11, text: 'new a' }, { kind: 'ADDED', oldNo: null, newNo: 12, text: 'new b' }, { kind: 'CONTEXT', oldNo: 11, newNo: 13, text: 'line 13' }, { kind: 'CONTEXT', oldNo: 12, newNo: 14, text: 'line 14' }];
  const shape = (items) => items.map((it) => (it.type === 'gap' ? `gap:${it.key}:${it.hidden}` : it.type === 'hunk' ? 'hunk' : `${it.l.oldNo}/${it.l.newNo}`));
  D.state = { code: { fileText: { 'a.js': { lines: fileLines, total } }, reveal: {} } };
  assert.deepEqual(shape(D.diffItems(hunk, 'a.js')), ['gap:g0:9', 'hunk', '10/10', 'null/11', 'null/12', '11/13', '12/14', 'gap:end:16']);

  // Five lines above the change, and every line after it: the old side's numbers follow the lines the hunk added.
  D.state.code.reveal = { 'a.js': { g0: { top: 0, bottom: 5 }, end: { top: 99, bottom: 0 } } };
  const opened = shape(D.diffItems(hunk, 'a.js'));
  assert.deepEqual(opened.slice(0, 7), ['gap:g0:4', '5/5', '6/6', '7/7', '8/8', '9/9', 'hunk']);
  assert.equal(opened[opened.length - 1], '28/30');
  assert.ok(!opened.some((item) => item.startsWith('gap:end')), 'fully opened: no gap left');
  const newNumbers = opened.filter((item) => /\/\d+$/.test(item)).map((item) => Number(item.split('/')[1]));
  assert.equal(new Set(newNumbers).size, newNumbers.length, 'no line twice');

  // Without the file's text, the tail is unknown and still offered.
  D.state = { code: { fileText: {}, reveal: {} } };
  assert.deepEqual(shape(D.diffItems(hunk, 'a.js')).slice(-1), ['gap:end:null']);
});

test('only the first line after a hunk may be guessed into a block comment', () => {
  const sql = V.langOf('q.sql');
  const st = { block: false, fresh: true };
  V.tokenize('SELECT', sql, st);
  const star = V.tokenize('  *', sql, st);
  assert.equal(st.block, false, 'a select list star is not a comment');
  assert.ok(!star.some((t) => t.c === 'tk-c'));
  const java = V.langOf('A.java');
  const first = { block: false, fresh: true };
  V.tokenize('   * continues a javadoc', java, first);
  assert.equal(first.block, true, 'at the top of a hunk it is taken as a comment');
});

test('a title shows its backticked code as code, and nothing else as markup', () => {
  const T = fromPanel(['esc', 'titleHtml']);
  assert.equal(T.titleHtml('`switchMode` changes <b>'), '<code>switchMode</code> changes &lt;b&gt;');
  assert.equal(T.titleHtml('`<img onerror=x>`'), '<code>&lt;img onerror=x&gt;</code>');
});

test('the title line is dropped as the reviewer posts it, with its category in front', () => {
  const T = fromPanel(['withoutTitle']);
  assert.equal(T.withoutTitle('_diseño_ · **El bridge paga una query**\n\nEl cuerpo.', 'El bridge paga una query'), 'El cuerpo.');
});

// ---------------------------------------------------------------- one at a time, per what?

/*
 * `act(key, …)` refuses a second run under the same key and draws its button as
 * busy meanwhile. That is right. What was wrong is that the keys were bare
 * words — `verify`, `merge`, `publish-all` — and since those calls resolve only
 * when the work has *finished*, verifying one pull request greyed out Verify on
 * every pull request. A panel that can happily do two at once looked like one
 * that cannot do two at all.
 *
 * It was fixed for `review` and left in fourteen other places, which is what a
 * fix applied to a case rather than to a class looks like. This is the guard
 * for the class: an action that acts on one pull request is busy for that pull
 * request, and nothing else.
 */

/** What the panel does to one pull request, all of which take `prArgs()`. */
const PER_PR = [
  'verify', 'final-pass', 'stance', 'decline', 'merge', 'publish-all', 'publish-review',
  'fix-all', 'give-back', 'pr-load', 'recheck-conflicts', 'push', 'draft-all', 'discard',
];
/** And what it does to one repository: two of those must not block each other. */
const PER_REPO = ['prs-refresh', 'prs-history'];

test('an action on one pull request does not mark every pull request busy', () => {
  const offenders = [];
  for (const name of PER_PR) {
    // `act('verify', …)` and `busyAttr('verify')` — the bare key, either side.
    if (source.includes(`act('${name}', `)) offenders.push(`act('${name}', …) is keyed on nothing`);
    if (source.includes(`busyAttr('${name}')`)) offenders.push(`busyAttr('${name}') is keyed on nothing`);
  }
  assert.deepStrictEqual(
    offenders,
    [],
    `These act on the open pull request but mark the whole panel busy:\n  ${offenders.join('\n  ')}\n\n` +
      'Key them with prKey(name), so the button greys out on that pull request and no other.',
  );
});

test('an action on one repository does not mark every repository busy', () => {
  const offenders = PER_REPO.filter(
    (name) => source.includes(`act('${name}', `) || source.includes(`busyAttr('${name}')`),
  );
  assert.deepStrictEqual(offenders, [], 'Key these with repoKey(name).');
});

test('the keys are built from what is being acted on, and differ between two of them', () => {
  /*
   * `prKey` reads the panel's `state`, which is a closure variable — so the two
   * functions are lifted into a context of their own with a `state` this test
   * can move, rather than pretending the panel's is reachable.
   */
  const context = vm.createContext({ state: {} });
  const grab = (name) => {
    const at = source.search(new RegExp(`\\n  function ${name}\\b`));
    assert.ok(at >= 0, `the panel no longer defines ${name}`);
    const end = source.indexOf('\n', at + 1);
    return source.slice(at, end);
  };
  vm.runInContext(`${grab('prKey')}\n${grab('repoKey')}`, context);
  const keyFor = (state, expr) => {
    context.state = state;
    return vm.runInContext(expr, context);
  };

  const here = { repoId: 'kubrik-erp-be', prId: 191 };
  const nextDoor = { repoId: 'kubrik-erp-be', prId: 192 };
  const elsewhere = { repoId: 'pds-be', prId: 191 };

  assert.notStrictEqual(
    keyFor(here, "prKey('verify')"),
    keyFor(nextDoor, "prKey('verify')"),
    'two pull requests in one repository are two keys',
  );
  assert.notStrictEqual(
    keyFor(here, "prKey('verify')"),
    keyFor(elsewhere, "prKey('verify')"),
    'the same number in another repository is another key',
  );
  assert.notStrictEqual(
    keyFor(here, "prKey('verify')"),
    keyFor(here, "prKey('merge')"),
    'and two actions on one pull request still differ',
  );
  assert.notStrictEqual(
    keyFor(here, "repoKey('prs-refresh')"),
    keyFor(here, "prKey('prs-refresh')"),
    'a repository key is not a pull request key',
  );
  assert.strictEqual(
    keyFor(here, "prKey('verify')"),
    keyFor({ repoId: 'kubrik-erp-be', prId: 191 }, "prKey('verify')"),
    'and the same pull request is the same key, or the button would never come back',
  );
});

// ---------------------------------------------------------------- one word, two meanings

/*
 * `.empty` meant two things a screen apart in this stylesheet: the placeholder
 * shown when a list has nothing in it, and — in a split diff — the side of a row
 * that has no line. An unqualified rule for the first gave every cell of the
 * second a 180px floor, which in a table is a minimum *row* height. A file's
 * diff came out with rows of six and nine hundred pixels, and it only showed on
 * a view somebody has to open to see.
 *
 * So: the styles meant for a page's own blocks say which element they are for.
 */
test('a rule written for a page block cannot reach into a table cell', () => {
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];

  // The words the diff also uses as cell classes. A bare rule for any of these
  // lands on `td.empty`, `td.add`, `td.del`, `td.n`, `td.c`, `td.m`.
  const shared = ['empty', 'loading', 'add', 'del'];
  const offenders = [];
  for (const word of shared) {
    // A selector that is only the class, at the start of a rule: `.empty {` or
    // `.empty, .loading {`. Qualified ones — `div.empty`, `table.diff td.empty`
    // — are exactly what this is asking for.
    const bare = new RegExp(`(^|[,{}\\n])\\s*\\.${word}\\s*[,{]`, 'm');
    if (bare.test(style)) offenders.push(`.${word}`);
  }

  assert.deepStrictEqual(
    offenders,
    [],
    `These are styled by class alone, and the diff uses the same words on its cells:\n  ${offenders.join(
      ', ',
    )}\n\nQualify them — div.empty, not .empty — so a page's placeholder cannot set a row's height.`,
  );
});

// ---------------------------------------------------------------- which one is running

/*
 * A run in flight is matched to the thing on screen it belongs to. Fixes do it
 * by `findingId` and that was always right; replies did it by asking whether the
 * run's *title* contained the author's name — and a reply's title is "Reply to
 * Braian Chavez". Two threads with the same person on one pull request are two
 * runs with the same title, so drafting an answer to one showed both as drafting
 * and replaced both buttons with a spinner. From the other side of the screen
 * that is the panel refusing to draft the second until the first has finished.
 *
 * So: a run is identified by the id of the thing it is working on, never by
 * words a human might share with somebody else.
 */
test('a run in flight is matched by id, not by what its title happens to say', () => {
  const runs = /var (?:drafting|fixing|reviewing) = [^;]+;/g;
  const matchers = source.match(runs) ?? [];
  assert.ok(matchers.length >= 3, 'the three kinds of run are still matched somewhere');

  const byTitle = matchers.filter((line) => /title\s*\.\s*indexOf|title\s*===|title\s*\.\s*includes/.test(line));
  assert.deepStrictEqual(
    byTitle,
    [],
    `These decide what is running from a run's title:\n  ${byTitle.join('\n  ')}\n\n` +
      'Two people can share a name and one person can have two threads. Match on the id.',
  );
});

test('the engine says which reply a drafting run is for', () => {
  const engine = fs.readFileSync(path.join(__dirname, '..', 'electron', 'review-engine.js'), 'utf8');
  const start = /this\.activity\.start\(key, \{[\s\S]{0,400}?kind: 'reply'[\s\S]{0,400?}?\}\)/.exec(engine);
  assert.ok(/kind: 'reply'/.test(engine), 'there is still a reply run');
  // The panel can only match on an id the engine actually puts there.
  assert.match(
    engine,
    /kind: 'reply',[\s\S]{0,200}replyId/,
    'a reply run carries the id of the reply it is drafting',
  );
  void start;
});

// ---------------------------------------------------------------- Enter in the Code tab

/*
 * Reading a review is look, nod, next. Enter is the nod: it marks the file in
 * front as viewed and opens the next one nobody has looked at. It never unmarks
 * — leaning on it from the first file to the last must not undo a mark on the
 * way — and on a file already seen it just moves on.
 */
function codeTab({ files, viewed, file }) {
  const V = fromPanel(['viewedAndOn']);
  const log = [];
  V.state = { repoId: 'r', prId: 1, code: { files: files.map((path) => ({ path })), viewed: viewed.slice(), file } };
  V.call = (name, args) => {
    log.push([name, args.file, args.viewed]);
    const now = V.state.code.viewed.filter((p) => p !== args.file).concat(args.viewed ? [args.file] : []);
    return Promise.resolve({ files: now });
  };
  V.openFile = (path) => log.push(['open', path]);
  V.draw = () => log.push(['draw']);
  V.$ = () => ({});
  // Back to the top of the body under the tabs; nothing to scroll here.
  V.toTop = () => {};
  V.fail = (error) => { throw error; };
  return { V, log };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('Enter marks the file in front as viewed and opens the next one not viewed', async () => {
  const { V, log } = codeTab({ files: ['a', 'b', 'c'], viewed: [], file: 'a' });
  V.viewedAndOn('a');
  await tick();
  assert.deepStrictEqual(log, [['setViewed', 'a', true], ['open', 'b']]);
});

test('Enter skips files already viewed, wrapping round to the start', async () => {
  const { V, log } = codeTab({ files: ['a', 'b', 'c'], viewed: ['a', 'c'], file: 'b' });
  V.viewedAndOn('b');
  await tick();
  // b was the last one; nothing is left to open, and the list redraws to say so.
  assert.deepStrictEqual(log, [['setViewed', 'b', true], ['draw']]);
  assert.deepStrictEqual(V.state.code.viewed.slice().sort(), ['a', 'b', 'c']);
});

test('Enter on a file already viewed moves on and does not unmark it', async () => {
  const { V, log } = codeTab({ files: ['a', 'b', 'c'], viewed: ['a', 'b'], file: 'b' });
  V.viewedAndOn('b');
  await tick();
  assert.deepStrictEqual(log, [['open', 'c']], 'no setViewed call at all — the mark stays');
});

test('Enter is wired to the Code tab and leaves a focused button its own Enter', () => {
  assert.match(source, /event\.key === 'Enter' && state\.code\.file[\s\S]{0,200}viewedAndOn\(state\.code\.file\)/);
  assert.match(source, /event\.key === 'Enter'[^\n]*tagName === 'BUTTON'/, 'a focused button keeps Enter for itself');
});

// ---------------------------------------------------------------- does it merge

/*
 * Three answers, three chips. There used to be one chip, for conflicts, and no
 * chip for anything else — which made "nobody has checked" look exactly like
 * "it merges", on the one column people read before pressing Merge.
 */
const M = fromPanel(['esc', 'parseTime', 'when', 'mergeState', 'staleWords', 'conflictChip']);

test('conflicts, clean and not-checked are three different chips', () => {
  const row = (pr) => ({ pr: { updatedOn: '2026-09-20T10:00:00.000Z', ...pr } });
  assert.match(M.conflictChip(row({ conflicts: ['a.js', 'b.js'], conflictsAt: '2026-09-21T10:00:00.000Z' })), /badc[^>]*>Conflicts 2</);
  assert.match(M.conflictChip(row({ conflicts: [], conflictsAt: '2026-09-21T10:00:00.000Z' })), /okc[^>]*>✓ merges</);
  assert.match(M.conflictChip(row({ conflicts: null, conflictsAt: null })), />merge \?</);
  assert.doesNotMatch(M.conflictChip(row({ conflicts: null, conflictsAt: null })), /okc|badc/, 'not knowing is not green and not red');
});

test('an answer older than the newest commits is a question, whichever way it went', () => {
  const row = (pr) => ({ pr: { updatedOn: '2026-09-21T12:00:00.000Z', conflictsAt: '2026-09-21T10:00:00.000Z', ...pr } });
  assert.match(M.conflictChip(row({ conflicts: ['a.js'] })), />Conflicts\? 1</);
  assert.match(M.conflictChip(row({ conflicts: [] })), />merges\?</);
  assert.strictEqual(M.mergeState(row({ conflicts: [] })).stale, true);
});

/*
 * Another pull request merged into the target: the answers of every other one
 * into it lose their time (staleConflictsInto) and are asked again. Until then
 * they read "✓ merges" with no time at all, as if just checked.
 */
test('an answer the target moved under is a question too, and says why', () => {
  const row = (pr) => ({ pr: { updatedOn: '2026-09-20T10:00:00.000Z', targetBranch: 'develop', conflictsAt: null, ...pr } });
  assert.match(M.conflictChip(row({ conflicts: [] })), /before develop moved[^>]*>merges\?</);
  assert.match(M.conflictChip(row({ conflicts: ['a.js'] })), />Conflicts\? 1</);
  assert.strictEqual(M.mergeState(row({ conflicts: [] })).why, 'target');
  assert.match(M.conflictChip(row({ conflicts: null })), />merge \?</, 'never answered is still not known');
});

test('the forge disagreeing with the merge here is said on the chip, not hidden under either answer', () => {
  const row = (pr, said, extra = {}) => ({ pr: { updatedOn: '2026-09-20T10:00:00.000Z', conflictsAt: '2026-09-21T10:00:00.000Z', headSha: 'abc', ...pr }, forgeMerge: { forge: 'GitHub', said, at: '2026-09-21T10:00:00.000Z', disagreement: extra } });
  const ghDirty = row({ conflicts: [] }, 'conflicts', { kind: 'forge-conflicts', said: 'conflicts', blocks: true, message: 'GitHub says it has conflicts with develop, but merging it here found none.' });
  assert.match(M.conflictChip(ghDirty), /chip badc" title="GitHub says it has conflicts[^>]*>GitHub: conflicts</);
  assert.doesNotMatch(M.conflictChip(ghDirty), /✓ merges/, 'not green over a forge that refuses');
  const fjFalse = row({ conflicts: [] }, 'conflicts-or-checking', { kind: 'forge-conflicts', said: 'conflicts-or-checking', blocks: false, message: 'm' });
  assert.match(M.conflictChip(fjFalse), /<span class="chip" title="m">GitHub: won't merge</);
  const theirsClean = row({ conflicts: ['a.js'] }, 'clean', { kind: 'forge-clean', said: 'clean', message: 'GitHub says it merges' });
  assert.match(M.conflictChip(theirsClean), /a\.js\n\nGitHub says it merges[^>]*>Conflicts\? 1</);
  const notHere = row({ conflicts: null, conflictsAt: null }, 'clean', { kind: 'forge-only', said: 'clean', message: 'x' });
  assert.match(M.conflictChip(notHere), /okc[^>]*>GitHub: merges</);
  assert.strictEqual(M.mergeState(ghDirty).forge.forge, 'GitHub');
});

test('an answer about a head the branch has moved past is a question, even before updatedOn says so', () => {
  const row = (pr) => ({ pr: { updatedOn: '2026-09-20T10:00:00.000Z', conflictsAt: '2026-09-21T10:00:00.000Z', conflictsShas: { target: 'a'.repeat(40), source: 'b'.repeat(40) }, ...pr } });
  assert.match(M.conflictChip(row({ conflicts: [], headSha: 'c'.repeat(40) })), />merges\?</, 'force-pushed: another head');
  assert.match(M.conflictChip(row({ conflicts: [], headSha: 'b'.repeat(12) })), /okc[^>]*>✓ merges</, 'a short hash of the same head');
});

// ---------------------------------------------------------------- a comment argued away

/*
 * A comment the author refuted and the person settled is not the verifier's
 * "won't fix": one is a judgement about the code, the other is somebody taking
 * responsibility for a decision, and the panel must not draw them alike.
 */
const S = fromPanel(['esc', 'RESOLUTION_LABELS', 'settledByYou', 'findingStatus']);

test('settled by you reads as settled, not as the verifier deciding not to fix', () => {
  const mine = { publishedId: 'c1', resolution: 'WONT_FIX', resolutionBy: 'YOU', resolutionNote: 'Deliberate: callers negate b.', closedAt: 'x' };
  const theirs = { publishedId: 'c1', resolution: 'WONT_FIX', resolutionBy: 'VERIFY', resolutionNote: 'out of scope' };
  assert.strictEqual(S.settledByYou(mine), true);
  assert.strictEqual(S.settledByYou(theirs), false);
  assert.match(S.findingStatus(mine), /✓ settled/);
  assert.match(S.findingStatus(mine), /Deliberate: callers negate b\./, 'the reason is on it, for whoever reads this later');
  assert.doesNotMatch(S.findingStatus(mine), /closed/, 'one decision, said once');
  assert.match(S.findingStatus(theirs), /Won&#39;t fix|Won't fix/);
});

test('settling is offered on a published comment and never on an unpublished one', () => {
  // The card offers it only where there is a thread to have been argued in.
  assert.match(source, /f\.publishedId && !f\.dismissedAt && !findingDone\(f\)\) html \+= settleBox\(f\.id\)/);
  assert.match(source, /settleFinding'[\s\S]{0,120}settled: on/, 'and it can be undone');
});

/*
 * The fixes table is drawn newest first; the branch holds them oldest first.
 * Reason about "what sits under this commit" in the table's order and "hand
 * back to here" hands back the lot — which is what it did, measured against a
 * real workshop: picking the first commit pushed both.
 */
test('the workshop reasons about its commits in the order the branch holds them', () => {
  const at = source.indexOf('function workshopBody');
  assert.ok(at > 0, 'workshopBody is still there');
  const body = source.slice(at, at + 600);
  assert.match(
    body,
    /filter\(pendingFix\)[\s\S]{0,200}sort\([\s\S]{0,200}createdAt/,
    'the pending fixes are sorted by when they were made before anything counts positions in them',
  );
});

/*
 * A field drawn on the repository form and left out of what Save sends is a
 * field that silently does nothing — which is how `checkCommand` first shipped
 * in this panel, saving nothing while looking saved.
 */
test('every field on the repository form is in what Save sends', () => {
  const at = source.indexOf('function formPayload');
  assert.ok(at > 0, 'formPayload is still there');
  const payload = source.slice(at, source.indexOf('\n  }', at));
  const drawn = [...source.matchAll(/data-form="([A-Za-z][\w]*)"/g)].map((m) => m[1]);
  const named = [...source.matchAll(/(?:radio|input|select|check)\('([A-Za-z][\w]*)'/g)].map((m) => m[1]);
  const missing = [...new Set([...drawn, ...named])]
    .filter((field) => !field.startsWith('dash-') && field !== 'import-pick')
    .filter((field) => !new RegExp(`\\b${field}:`).test(payload));
  assert.deepStrictEqual(missing, [], `Drawn on the form and never sent:\n  ${missing.join('\n  ')}`);
});

// ---------------------------------------------------------------- tables stay in their panel

/*
 * `table.list` was written for the board, where every column but the title is
 * a number or a date, so nowrap was imposed on all of them. The Fix workshop
 * reuses that table with a column of prose — a finding's title, the summary of
 * a fix, the words of an error — and a two-hundred-character cell that cannot
 * wrap makes the table wider than the panel holding it. Measured: a 1146px
 * panel around a 1563px table, and the horizontal scroll went to the page.
 */
test('a table cell holding prose is allowed to wrap', () => {
  // The rules live in the <style> block; `source` is only the script.
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  assert.match(style, /table\.list td\.wrap \{[^}]*white-space: normal/, 'there is a way to say "this cell is prose"');
  assert.match(
    style,
    /table\.list td:not\(\.title-cell\):not\(\.wrap\) \{ white-space: nowrap/,
    'and nowrap no longer reaches it',
  );
});

test('every cell that carries a summary or an error says it wraps', () => {
  // For each place prose is put in a row, the cell it lands in is the nearest <td before it.
  const fields = [...source.matchAll(/fix\.summary|fix\.error|e\.message/g)];
  const bare = [];
  let found = 0;
  for (const field of fields) {
    const opens = source.lastIndexOf('<td', field.index);
    const closes = source.lastIndexOf('</td>', field.index);
    // Outside a row — a chip's title, a card — is not this test's business.
    if (opens < 0 || closes > opens) continue;
    found++;
    const tag = source.slice(opens, source.indexOf('>', opens) + 1);
    if (!/class="[^"]*\bwrap\b/.test(tag)) bare.push(`${field[0]} in ${tag}`);
  }
  assert.ok(found >= 2, 'the workshop and the read errors are both still drawn as table cells');
  assert.deepStrictEqual(bare, [], 'a prose cell without the wrap class grows the table past its panel');
});

// ---------------------------------------------------------------- reminders

/*
 * The reviewer's half of a reminder is *when*. Where a message goes once it
 * leaves the pull request is a delivery extension's business, and this panel
 * must not learn an address, a tenant or a channel — swap the delivery
 * extension for a Slack one and none of this screen changes.
 */
/*
 * The reviewer knows there is something that delivers, and nothing about what.
 *
 * `channel` used to be on this list and has come off it, deliberately. A room
 * and a person are the two destinations the delivery contract itself is written
 * in — every extension that carries a message takes one or the other — so
 * naming a room is naming the contract, not the extension behind it. A webhook,
 * a tenant, Graph and the word Teams are still none of the reviewer's business,
 * and that is the half this test is for.
 */
test('the reminder screen names no delivery extension at all', () => {
  const at = source.indexOf('function remindersSection');
  assert.ok(at > 0, 'the section is still there');
  const section = source.slice(at, at + 3600).toLowerCase();
  for (const word of ['teams', 'slack', 'webhook', 'tenant', 'graph.', 'incoming']) {
    assert.ok(!section.includes(word), `the reviewer must not know about ${word}`);
  }
  // What it does say is which of the two destinations can be reached.
  assert.match(source.slice(at, at + 3600), /delivery\.person/);
  assert.match(source.slice(at, at + 3600), /delivery\.channel/);
  assert.match(source.slice(at, at + 3600), /nothing installed that can deliver/);
});

/*
 * A button that cannot do anything is worse than no button: the one that
 * reaches somebody outside the pull request only exists when something is set
 * up to carry it.
 */
/*
 * "When it can" is two things, and this only ever checked one. Pressing the
 * button asks the reviewer what is due on this pull request, and nothing is
 * ever due while every rule is off — the default on a fresh install — so a
 * green button on a twelve-day-old thread answered "nothing on that pull
 * request is waiting long enough".
 */
/*
 * "When it can" is three things, and this checked one of them at a time.
 *
 * Pressing it asks the reviewer what is due, and nothing is ever due while every
 * rule is off — the default on a fresh install. And it sends somebody a *direct
 * message*, so a delivery extension that can only reach a room cannot carry it:
 * `ready` meaning "one of the two ways works" drew a green button that answered
 * "the app registration is not filled in".
 */
test('the button that reaches somebody outside appears only when it can', () => {
  assert.match(source, /if \(delivery\.person && anyRuleOn\) \{[\s\S]{0,400}data-act="remind-out"/);
  assert.match(source, /rule\.mode !== 'OFF'/, 'a rule has to be on');
});

test('every answer the delivery gives is said in words, not swallowed', () => {
  const at = source.indexOf("'remind-out': function");
  const handler = source.slice(at, at + 2400);
  for (const why of ['asks-first', 'no-address', 'already-sent', 'quiet-hours']) {
    assert.ok(handler.includes(why), `${why} is explained rather than ignored`);
  }
  // And the thread is told first, whatever happens outside it.
  assert.match(handler, /Posted in the thread/);
});

// ---------------------------------------------------- choosing several at once

/*
 * Every verb the panel calls has to be in the router's allow-list, which has no
 * default channel — a name that is not there fails silently and the button
 * simply does nothing. That has already shipped once.
 */
test('the verb for reviewing several is one the router lets through', () => {
  const host = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'extensionHost.ts'), 'utf8');
  assert.match(source, /call\('reviewMany'/, 'the panel asks for it');
  assert.match(host, /'reviewMany'/, 'and the router knows it');
});

test('a tick does not open the row it sits in', () => {
  assert.match(
    source,
    /data-act-change'\) === 'pick-pr'\) event\.stopPropagation\(\)/,
    'choosing several must not take you away from the list you are choosing them in',
  );
});

/*
 * Handed over means acted on. Leaving the ticks would invite a second press
 * that reviews all of them again, and a review is a paid run.
 */
test('the ticks are cleared once they have been sent', () => {
  const at = source.indexOf("'review-chosen': function");
  const handler = source.slice(at, at + 900);
  assert.match(handler, /state\.chosen = \{\}/);
  assert.match(handler, /r\.failed/, 'and what failed is said rather than swallowed');
});

// ------------------------------------------------- the room, and the clock

/*
 * A field drawn on a form and missing from the payload looks saved and saves
 * nothing. That has shipped here before, so every field this section draws is
 * checked against what the save sends.
 */
test('every field the channel settings draw is in what gets saved', () => {
  const at = source.indexOf("'rules-save': function");
  const handler = source.slice(at, at + 1400);
  for (const field of ['announceChannel', 'announceEnabled', 'escalateDays']) {
    assert.ok(handler.includes(field), `${field} is drawn, so it has to be sent`);
  }
});

test('the verbs the new screens call are ones the router lets through', () => {
  const host = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'extensionHost.ts'), 'utf8');
  for (const verb of ['fixTimes', 'escalateNow']) {
    assert.match(source, new RegExp(`call\\('${verb}'`), `the panel asks for ${verb}`);
    assert.ok(host.includes(`'${verb}'`), `and the router knows ${verb}`);
  }
});

/*
 * Zero days means never say it in the room, so it must not be floored at one
 * the way the intervals are — a ceiling of one day would turn "off" into
 * "every day", which is the loudest possible reading of "off".
 */
test('zero days is a real answer for the escalation', () => {
  const service = fs.readFileSync(path.join(__dirname, '..', 'electron', 'review-service.js'), 'utf8');
  assert.match(service, /escalate\.days[^\n]*Math\.max\(0,/, 'floored at zero, not at one');
});

/*
 * The dial says how often each repository is looked at, and the line under it
 * works out what that costs. A field drawn and not sent looks saved and saves
 * nothing, which is why this is checked rather than assumed.
 */
test('the watch dial is drawn, sent, and its cost is worked out', () => {
  assert.match(source, /data-edit="watch-seconds"/, 'the dial is drawn');
  const at = source.indexOf("'rules-save': function");
  const handler = source.slice(at, at + 1600);
  assert.ok(handler.includes('watchSeconds') && handler.includes('watchEnabled'), 'and both are sent');
  assert.match(source, /watch\.requestsPerHour/, 'the cost is the number, not a promise');
});

/*
 * A room and a person are reached differently, and the reviewer is told about
 * each separately. `ready` alone meant "one of the two works", which is not a
 * question anything actually asks.
 */
test('the app tells the reviewer about each destination on its own', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const at = main.indexOf('deliveryState:');
  const block = main.slice(at, at + 900);
  assert.match(block, /channel: Boolean\(/);
  assert.match(block, /person: Boolean\(/);
});

/*
 * Said once, from the moment the engine records the run — not from the three
 * places that ask for one. Three copies were three things to keep in step, and
 * each said it before the engine had agreed to anything: a review refused for
 * an expired token announced itself and then never happened.
 */
test('the room is told from one place, when a review really begins', () => {
  const service = fs.readFileSync(path.join(__dirname, '..', 'electron', 'review-service.js'), 'utf8');
  const hooks = service.match(/announceReview\(/g) ?? [];
  assert.equal(hooks.length, 2, 'the definition and the one hook that calls it');
  assert.match(service, /event\?\.type === 'activity' && event\.run\?\.kind === 'review'/);

  const auto = fs.readFileSync(path.join(__dirname, '..', 'electron', 'review-auto.js'), 'utf8');
  assert.ok(!auto.includes('announce'), 'the sweep does not carry its own copy');
});

// ------------------------------------------------------ speaking as yourself

/*
 * Three destinations because they are three different acts, and each is only
 * offered when it can actually carry anything — the same rule the reminder
 * button needed, for the same reason.
 */
test('your own words can go to the thread, the room, or the author', () => {
  const at = source.indexOf('function sayBox');
  assert.ok(at > 0, 'the box is drawn');
  const box = source.slice(at, at + 2600);
  for (const where of ['thread', 'channel', 'person']) {
    assert.ok(box.includes(`data-where="${where}"`), `${where} is one of the choices`);
  }
  assert.match(box, /delivery\.channel \? '' : ' disabled'/, 'a room that cannot be reached is not offered');
  assert.match(box, /delivery\.person \? '' : ' disabled'/, 'nor a person');
});

test('the verb it calls is one the router lets through', () => {
  const host = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'extensionHost.ts'), 'utf8');
  assert.match(source, /call\('speak'/);
  assert.ok(host.includes("'speak'"));
});

/*
 * Said where it cannot be taken back from. Nothing is sent with nowhere chosen,
 * and what was typed survives a destination that failed — retyping a paragraph
 * because a channel was down is the worst possible answer to a channel being
 * down.
 */
test('nothing is sent with nowhere chosen, and a failure keeps the text', () => {
  const box = source.slice(source.indexOf('function sayBox'), source.indexOf('function sayBox') + 2600);
  assert.match(box, /text\.trim\(\) && anywhere \? busyAttr/, 'the button is dead until there is somewhere and something');

  const at = source.indexOf('    say: function ()');
  const handler = source.slice(at, at + 2400);
  assert.match(handler, /if \(!failed\.length\) \{[\s\S]{0,120}delete state\.edits\['say-text'\]/, 'cleared only when everything landed');
});

// ---------------------------------------------------------------- the findings list in the Review tab

/*
 * The case the list exists for: the latest review found nothing new, and the
 * findings that matter are earlier ones, fixed by the author. A note about
 * exactly that was once drawn *instead of* the list — "Done 2" over nothing.
 */
function reviewTab(v, filter = null) {
  const R = fromPanel(['esc', 'findingDone', 'drawReviewTab']);
  Object.assign(R, {
    state: { wide: false, findingFilter: filter, folds: {}, busy: {}, reviewProfile: { depth: 'AUTO', kind: 'AUTO' }, depths: null, edits: {} },
    drawNextStep: () => '', drawActions: () => '', drawRuns: () => '', drawConflictCard: () => '', remindHtml: () => '', afterMergeHtml: () => '',
    fold: (key, head, summary, body) => `<fold ${key}>`, md: (text) => String(text), clamped: (key, text) => text,
    busyAttr: () => '', prKey: (key) => key, reviewKey: () => 'review', isOpen: () => false, when: () => 'now',
    findingCard: (f) => `<card ${f.id}>`,
    sha7: () => '',
    statusChip: () => '',
  });
  return R.drawReviewTab(v);
}

test('when the latest review found nothing new, the earlier findings are still drawn', () => {
  const resolved = { id: 'a', title: 'fixed', publishedId: '1', resolution: 'RESOLVED' };
  const open = { id: 'b', title: 'still open', publishedId: '2', resolution: 'UNRESOLVED' };
  const v = {
    pr: { state: 'OPEN', description: '' }, repo: { fixMode: 'MANUAL' }, done: { id: 'r2' }, review: { id: 'r2' },
    findings: [], earlierFindings: [resolved, open], notes: [], running: [], foreign: [],
  };
  const first = reviewTab(v);
  assert.match(first, /The last review found nothing new/);
  assert.ok(first.includes('<card b>'), 'the open one is drawn, not only the note about it');
  assert.ok(!first.includes('<card a>'), 'Open, by default, while something is open');

  const all = reviewTab(v, 'all');
  assert.ok(all.includes('<card a>') && all.includes('<card b>'));
  assert.ok(all.indexOf('<card b>') < all.indexOf('<card a>'), 'open first, then done');

  const onlyDone = reviewTab({ ...v, earlierFindings: [resolved] });
  assert.ok(onlyDone.includes('<card a>'), 'with nothing open, everything — the case that showed "Done 2" over nothing');
});

test('verification says first whether the code is fixed, in words and colour', () => {
  const V = fromPanel(['esc', 'md', 'verdictHtml', 'VERDICT_WORDS']);
  const fixed = V.verdictHtml('The guard now covers 404.', 'RESOLVED');
  assert.match(fixed, /class="verdict is-ok"/);
  assert.match(fixed, /Fixed in the code/);
  assert.match(V.verdictHtml('Still returns early.', 'UNRESOLVED'), /class="verdict is-bad"[\s\S]*Not fixed/);
  assert.match(V.verdictHtml('Half of it.', 'PARTIAL'), /is-part[\s\S]*Partly fixed/);
  // A note with no ruling yet is still shown, without claiming either way.
  const plain = V.verdictHtml('Read, not judged.', null);
  assert.doesNotMatch(plain, /Fixed|Not fixed/);
  assert.equal(V.verdictHtml('', 'RESOLVED'), '');
});

// ---------------------------------------------------------------- conflicts

function conflictCard(v, extra = {}) {
  const R = fromPanel(['esc', 'drawConflictCard', 'conflictReviewHtml', 'APPROACHES', 'plainDiffHtml']);
  Object.assign(R, {
    state: { folds: {}, busy: {}, edits: {} },
    md: (text) => String(text), busyAttr: () => '', prKey: (key) => key, isOpen: () => false, edit: () => '',
    sha7: (sha) => String(sha || '').slice(0, 7),
    conflictState: (view) => (view.pr.conflicts && view.pr.conflicts.length ? { kind: 'conflicts', paths: view.pr.conflicts, stale: false } : null),
    ...extra,
  });
  return R.drawConflictCard(v);
}

test('a branch that does not merge offers to analyze first, and says nothing changes until approved', () => {
  const pr = { sourceBranch: 'POS-289', targetBranch: 'develop', conflicts: ['a.ts', 'b.ts'] };
  const html = conflictCard({ pr, conflictJob: null, running: [] });
  assert.match(html, /2 files conflict with develop/);
  assert.match(html, /data-act="conflicts-analyze"/);
  assert.match(html, /Nothing is changed until you approve it/);
  assert.doesNotMatch(html, /conflicts-push/);
  assert.equal(conflictCard({ pr: { ...pr, conflicts: [] }, conflictJob: null, running: [] }), '', 'nothing when it merges');
});

test('a proposal says what happened and what each file becomes, before the resolve button', () => {
  const pr = { sourceBranch: 'POS-289', targetBranch: 'develop', conflicts: ['a.ts'] };
  const plan = { cause: 'POS-288 was squashed into develop.', summary: 'Keep develop where they overlap.', files: [{ path: 'a.ts', approach: 'THEIRS', what: 'both', proposal: 'take develop' }, { path: 'b.ts', approach: 'MANUAL', what: '', proposal: '?' }], risks: '' };
  const html = conflictCard({ pr, conflictJob: { state: 'PROPOSED', plan }, running: [] });
  assert.match(html, /What happened[\s\S]*POS-288 was squashed/);
  assert.match(html, /Keep the target/);
  assert.match(html, /1 file needs a decision/);
  assert.ok(html.indexOf('POS-288 was squashed') < html.indexOf('conflicts-resolve'), 'the explanation comes before the button');
});

test('a resolved merge is pushed only from its own card, and a failed check is said', () => {
  const pr = { sourceBranch: 'POS-289', targetBranch: 'develop', conflicts: ['a.ts'] };
  const html = conflictCard({ pr, conflictJob: { state: 'RESOLVED', sha: 'abcdef123', check: { state: 'FAILED', output: 'boom' }, stat: ' a.ts | 2 +-', diff: '+x' }, running: [] });
  assert.match(html, /data-act="conflicts-push"[^>]*>Push to POS-289/);
  assert.match(html, /The check did not pass/);
  assert.match(html, /never forced/);
});

test('the merge button cannot be pressed on a branch that does not merge', () => {
  const R = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'mergeSurelyRefused', 'FORGE_ENFORCED', 'mergeLabel', 'mergeButton']);
  R.conflictState = () => ({ kind: 'conflicts', paths: ['a'] });
  assert.match(R.mergeButton({ mergeBlocker: '1 file(s) conflict' }), /disabled[^>]*>Can't merge/);
  R.conflictState = () => null;
  assert.match(R.mergeButton({ mergeBlocker: null }), /data-act="merge-open"/);
});

test('the commits list is read again when a review or a verdict changes what it marks', () => {
  const C = fromPanel(['commitsStamp']);
  const before = { reviews: [{ id: 'r1', status: 'DONE' }], findings: [{ id: 'f', resolution: null }], earlierFindings: [] };
  const reviewed = { ...before, reviews: [{ id: 'r2', status: 'DONE' }, { id: 'r1', status: 'DONE' }] };
  const running = { ...before, reviews: [{ id: 'r2', status: 'RUNNING' }, { id: 'r1', status: 'DONE' }] };
  const fixed = { ...before, findings: [{ id: 'f', resolution: 'RESOLVED', resolutionCommit: 'abc1234' }] };
  assert.equal(C.commitsStamp(before), C.commitsStamp({ ...before }));
  assert.equal(C.commitsStamp(before), C.commitsStamp(running), 'a review still running changes nothing yet');
  assert.notEqual(C.commitsStamp(before), C.commitsStamp(reviewed));
  assert.notEqual(C.commitsStamp(before), C.commitsStamp(fixed));
  const handler = source.slice(source.indexOf('function loadPrView'), source.indexOf('function loadPrView') + 1800);
  assert.match(handler, /commitsStamp\(state\.pr\) !== commitsStamp\(r\)/);
});

test('a redraw keeps the file list where it was, not only the first column that scrolls', () => {
  const draw = source.slice(source.indexOf('\n  function draw()'), source.indexOf('\n  function cssEscape('));
  assert.match(draw, /querySelectorAll\('aside'\)[\s\S]*querySelectorAll\('aside'\)/, 'every aside is saved and restored');
  assert.doesNotMatch(draw, /querySelector\('aside'\)/, 'the side column of a pull request is an aside too, and comes first');
});

// A fake of the little DOM the scroll keeper touches: sections with a key and a scrollTop.
function scrollers(entries) {
  const els = entries.map(([key, top]) => ({ scrollTop: top, getAttribute: (name) => (name === 'data-scroll-key' ? key : null) }));
  return { els, root: { querySelectorAll: (sel) => (sel === '[data-scroll-key]' ? els : []) } };
}

test('a redraw keeps the place in the file being read, and a new file starts at its top', () => {
  const S = fromPanel(['keptPlaces', 'putPlacesBack']);
  const before = scrollers([['code:src/app/shared/topbar.component.ts', 1840], ['commit:abc', 0]]);
  const places = S.keptPlaces(before.root);
  // The redraw builds fresh elements, at the top.
  const same = scrollers([['code:src/app/shared/topbar.component.ts', 0]]);
  S.putPlacesBack(same.root, places);
  assert.equal(same.els[0].scrollTop, 1840, 'the same file comes back where it was');
  const other = scrollers([['code:src/app/app.routes.ts', 0]]);
  S.putPlacesBack(other.root, places);
  assert.equal(other.els[0].scrollTop, 0, 'another file starts at its top');
});

test('a fix\'s prompt and its steps keep their place while the fix runs and the panel redraws', () => {
  assert.match(source, /<pre class="mono ws-log" data-scroll-key="ws-sent-' \+ esc\(fix\.id\)/);
  assert.match(source, /<pre class="mono ws-log" data-scroll-key="ws-log-' \+ esc\(fix\.id\)/);
});

test('the code and commit diffs are keyed by what they show', () => {
  assert.match(source, /<section data-scroll-key="' \+ esc\('code:' \+ \(c\.lines \? c\.file : ''\)\)/);
  assert.match(source, /<section data-scroll-key="' \+ esc\('commit:' \+ \(c\.sha \|\| ''\)\)/);
  assert.match(source, /var sectionScrolls = keptPlaces\(main\);[\s\S]*main\.innerHTML = html;[\s\S]*putPlacesBack\(main, sectionScrolls\);/);
});

/*
 * "Who is … on Teams?" sits outside `main`, so nothing puts the focus back after
 * a redraw: rebuilding it on each one took the box away from whoever was typing.
 */
test('asking for an address leaves the field alone while somebody types in it', () => {
  const at = html.indexOf('function drawAddressAsk()');
  assert.ok(at >= 0, 'the panel no longer defines drawAddressAsk');
  const source = html.slice(at, html.indexOf('\n  }\n', at) + 5);
  const box = {
    attributes: {}, hidden: true, writes: 0,
    save: { disabled: false },
    getAttribute(name) { return this.attributes[name] ?? null; },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    querySelector() { return this.save; },
    set innerHTML(_) { this.writes += 1; },
  };
  const state = { busy: {}, needAddress: { repoId: 'r', prId: 7, author: 'Inés Núñez' } };
  const draw = new Function('document', 'state', 'esc', 'edit', 'busyAttr', `${source}; return drawAddressAsk;`)(
    { getElementById: () => box }, state, String, () => '', () => '',
  );

  draw();
  assert.equal(box.writes, 1, 'drawn once when it opens');
  state.busy['address-save'] = true;
  draw();
  assert.equal(box.writes, 1, 'and not again while it is up');
  assert.equal(box.save.disabled, true, 'though its button still says it is busy');

  state.needAddress = null;
  draw();
  assert.equal(box.hidden, true);
  state.needAddress = { repoId: 'r', prId: 8, author: 'Ana' };
  draw();
  assert.equal(box.hidden, false);
  assert.equal(box.writes, 3, 'cleared when it closes, drawn anew for the next person');
});

/*
 * Telling somebody from the list of pull requests, and not only from inside one.
 * The channel button used to need a room by name, so a working default webhook
 * offered nowhere to post.
 */
test('a row in the list offers both ways to tell its author', () => {
  const at = html.indexOf('function remindCell(row)');
  assert.ok(at >= 0, 'the panel no longer defines remindCell');
  const source = html.slice(at, html.indexOf('\n  }\n', at) + 5);
  const named = (name) => {
    const from = html.indexOf(`function ${name}(`);
    return html.slice(from, html.indexOf('\n  }\n', from) + 5);
  };
  const cell = (delivery, row, { alertChannel = null, announceChannel = '', teamsPeople = [] } = {}) => {
    const state = { busy: {}, teamsPeople, overview: { settings: { delivery, announceChannel }, repos: [{ id: 'r', alertChannel }] } };
    return new Function('state', 'esc', 'busyAttr', 'when', `${source}${named('isMe')}${named('repoOfRow')}${named('roomFor')}${named('authorOnTeams')}${named('connectedDot')}${named('connectedTitle')}; function refreshTeamsPeople() {}; return remindCell;`)(state, String, () => '', String)(row);
  };
  const row = { repoId: 'r', mine: false, flags: [], findings: { unresolved: 0 }, pr: { id: 7, state: 'OPEN', author: 'Inés Núñez' } };
  const all = { person: true, channel: true, defaultChannel: true };

  const both = cell(all, row);
  assert.match(both, /data-to="person"[^>]*>Tell</, 'with nothing waiting on them, it is still there');
  assert.match(both, /data-to="channel"[^>]*>Channel</);
  assert.match(both, /Posted in the default Teams channel/, 'the webhook there always was is enough');
  assert.match(cell(all, { ...row, flags: ['AWAITING_THEM'] }), />Remind</);
  assert.match(cell(all, row, { alertChannel: 'pos', announceChannel: 'other' }), /Posted in pos/, 'the repository\'s own room first');
  assert.doesNotMatch(cell({ person: true, channel: false }, row), /data-to="channel"/);
  assert.doesNotMatch(cell({ person: false, channel: true, defaultChannel: false }, row), /data-to=/, 'nowhere to post, nobody to tell');
  assert.match(cell(all, { ...row, mine: true }), /data-to="person"/, '"mine" is waiting on you, and those are the rows to tell somebody from');
  assert.match(cell({ ...all, signedInName: 'Otra Persona' }, row), /data-to="person"/, 'somebody else signed in, it is still theirs to be told');
  assert.equal(cell({ ...all, signedInName: 'ana lópez' }, { ...row, pr: { ...row.pr, author: 'Ana López' } }), '', 'not on your own, known from who signed in');
  const notSignedIn = cell({ installed: true, person: false, channel: true, defaultChannel: true }, row);
  assert.match(notSignedIn, /data-act="tell-sign-in"[^>]*data-to="person"[^>]*>Tell</, 'not signed in, the button stays and signs you in');
  assert.match(notSignedIn, /data-to="channel"/);
  assert.doesNotMatch(cell(all, row), /●/, 'nobody has given an address yet');
  assert.match(cell(all, row), /The first time, it asks for their address/);
  const known = cell(all, row, { teamsPeople: [{ handle: '', address: 'x@example.com' }].map((one) => ({ ...one, handle: 'bitbucket:' + row.pr.author.toLowerCase() })) });
  assert.match(known, /●/, 'from then on they show as connected');
  assert.match(known, /Connected: x@example\.com/);
  assert.equal(cell(all, { ...row, pr: { ...row.pr, state: 'MERGED' } }), '');
});

/*
 * The Workshop tab, drawn from a pull request with a bit of everything in it:
 * a fix running, one waiting with its details open and choices left to the
 * person, one taken out because the branch moved, and a finding being fixed
 * with the prompt open for editing.
 */
test('a finding found again while a fix for it waits says so beside Fix; a lost fix whose thread was not told offers to tell it', () => {
  const at = source.search(/\n  function findingCard\b/);
  const rest = source.slice(at + 1);
  const piece = rest.slice(0, rest.slice(1).search(/\n  (?:function|\/\*\*|\/\*|\/\/ )/) + 1);
  const context = {
    esc: (text) => String(text ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]),
    sha7: (sha) => String(sha ?? '').slice(0, 7), busyAttr: () => '', edit: (key, value) => value, isOpen: () => false,
    findingDone: () => false, titleHtml: (t) => t, findingStatus: () => '', md: (t) => t, clamped: (k, t) => t, verdictHtml: () => '', anchor: () => '',
    settleBox: () => '', settledByYou: () => false, recheckButton: () => '', notifyButtons: () => '', crossfixHtml: () => '',
    fixAgain: (id, label) => `<again ${label}>`,
    state: { edits: {}, busy: {} },
  };
  vm.createContext(context);
  vm.runInContext(piece, context);
  const f = { id: 'n1', severity: 'major', title: 'add() subtracts', body: 'b', filePath: 'app.js', lineNo: 3, closedAt: null };
  const v = { pr: { state: 'OPEN' }, repo: { fixMode: 'MANUAL' }, fixes: [], running: [], fixCovers: { n1: { fixId: 'x', sha: 'abcdef1234', title: 'add <subtracts>', waiting: true } } };
  const out = context.findingCard(f, v);
  assert.match(out, /a fix waiting in the workshop \(abcdef1\) looks like this one/);
  assert.match(out, /title="Looks like &quot;add &lt;subtracts&gt;&quot;"/);
  assert.match(out, /data-act="fix" data-id="n1"[^>]*>Fix anyway/);
  v.fixCovers = {};
  assert.match(context.findingCard(f, v), /data-act="fix" data-id="n1"[^>]*>Fix</);
  assert.doesNotMatch(context.findingCard(f, v), /looks like/);
  // Lost, the thread told "fixed", and telling it otherwise failed: the way to say it again.
  v.fixes = [{ id: 'L', findingId: 'n1', state: 'LOST', sha: '9999999aaa', replyId: '55', correctionId: null, correctionError: 'forge down', error: 'taken off' }];
  assert.match(context.findingCard(f, v), /data-act="retry-fix-reply" data-id="L"[^>]*>Tell the thread it is open again/);
  v.fixes[0].correctionId = '56';
  assert.doesNotMatch(context.findingCard(f, v), /Tell the thread/);
});

test('the Workshop tab draws what is running, what it decided, and the prompt to edit', () => {
  const names = ['esc', 'edit', 'isOpen', 'fold', 'pendingFix', 'checkFailed', 'checkChip', 'statusChip', 'findingDone', 'settledByYou',
    'workshopErrorBanner', 'setAsideButton', 'branchGone', 'workshopMovedNote', 'workshopBanners', 'autoFixNote', 'newBranchForm', 'workshopBody', 'fixRowActions', 'wsDepths', 'depthLabel', 'depthPicker', 'presetChips', 'fixComposer', 'wsRunning', 'fixDetails', 'duration', 'drawWorkshopTab'];
  const pieces = names.map((name) => {
    const at = source.search(new RegExp(`\\n  function ${name}\\b`));
    assert.ok(at >= 0, `the panel no longer defines ${name}`);
    const rest = source.slice(at + 1);
    const end = rest.slice(1).search(/\n  (?:function|\/\*\*|\/\*|\/\/ )/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  });
  const fix = (extra) => ({ id: 'x', findingId: 'f1', state: 'COMMITTED', sha: 'abcdef1234', createdAt: '2026-11-09T10:00:00Z', finishedAt: '2026-11-09T10:03:00Z', returnedAt: null, droppedAt: null, check: null, log: [], options: [], alsoResolves: [], ...extra });
  const pr = {
    pr: { state: 'OPEN', sourceBranch: 'feature/x', id: 7 },
    repo: { name: 'erp', fixMode: 'MANUAL', checkCommand: '' },
    findings: [
      { id: 'f1', severity: 'major', title: 'last-admin guard races', filePath: 'A.java', lineNo: 3 },
      { id: 'f2', severity: 'minor', title: 'typed by hand', askedBy: 'you', filePath: '' },
      { id: 'f3', severity: 'minor', title: 'sibling guard' },
    ],
    fixes: [
      fix({ id: 'a', depth: 'IMPROVE', summary: 'Took the advisory lock.', alternatives: 'A unique index.', alsoResolves: ['f3'], log: ['· Read: A.java', 'Committed abcdef1 in the workshop.'], prompt: 'Sos el mismo revisor <script>', options: [] }),
      fix({ id: 'b', findingId: 'f2', state: 'NOTHING', sha: null, summary: 'Needs a decision.', options: [{ title: 'Lock per tenant', plan: 'Use pg_advisory_xact_lock.' }] }),
      fix({ id: 'c', findingId: 'f1', state: 'DROPPED', droppedAt: '2026-11-09T11:00:00Z', stuckAt: '2026-11-09T11:00:00Z', error: 'It no longer applies on feature/x at 1234567: CONFLICT (content)' }),
    ],
    running: [{ key: 'fix:f3', kind: 'fix', findingId: 'f3', title: 'sibling guard', depth: 'FIX', model: 'sonnet', startedAt: Date.now(), lines: ['Session 1 · model sonnet', '· Read: B.java', '· Edit: B.java'] }],
    workshop: { dir: '/w', exists: true, pendingReturn: 1, brief: 'same lock', depth: 'FIX', presets: [{ label: 'Add a test', text: 'Agregá un test.' }],
      depths: [{ key: 'FIX', label: 'Just the fix', blurb: 'b', model: 'sonnet' }, { key: 'IMPROVE', label: 'Improve', blurb: 'b', model: 'opus' }, { key: 'REWRITE', label: 'Rewrite', blurb: 'b', model: 'opus' }] },
  };
  const context = {
    state: { edits: { 'fixprompt-f1': 'EL PROMPT <b>', 'fixdepth-f1': 'REWRITE' }, folds: { 'ws-fix-a': true, 'ws-fix-b': true, 'ws-fix-c': true }, busy: {}, wsCompose: { f1: true }, wsPreviewModel: { f1: 'opus' }, pr: null },
    md: (text) => `<p>${String(text).replace(/</g, '&lt;')}</p>`,
    when: () => 'just now', titleHtml: (t) => String(t).replace(/</g, '&lt;'), anchor: (f, l) => f + (l ? ':' + l : ''), sha7: (s) => String(s || '').slice(0, 7),
    busyAttr: () => '', prKey: (k) => 'pr:' + k, diffPanel: () => '', RESOLUTION_LABELS: {},
  };
  context.state.pr = pr;
  vm.createContext(context);
  vm.runInContext(pieces.join('\n'), context);
  const out = context.drawWorkshopTab(pr);
  assert.match(out, /Working now[\s\S]*· Edit: B\.java/, 'the steps of the run in progress');
  assert.match(out, /Took the advisory lock[\s\S]*A unique index[\s\S]*✔ sibling guard/, 'what it did, weighed, and settled too');
  assert.match(out, /What it did, step by step/);
  assert.match(out, /The prompt it was given/);
  assert.match(out, /It left the choice to you[\s\S]*Lock per tenant[\s\S]*data-act="fix-option"/);
  assert.match(out, /no longer fit the branch[\s\S]*CONFLICT/);
  assert.match(out, /EL PROMPT &lt;b&gt;/, 'the prompt is shown escaped, ready to edit');
  assert.match(out, /Fix with this prompt/);
  assert.match(out, /data-depth="REWRITE"[^>]*title="b · opus"|on primary" data-act="ws-depth" data-key="fixdepth-f1" data-depth="REWRITE"/);
  assert.match(out, /by hand/);
  assert.match(out, /For every fix in this PR[\s\S]*same lock/);
  assert.match(out, /Ask for something by hand/);
  assert.doesNotMatch(out, /<script>/, 'nothing it wrote becomes markup');
  assert.doesNotMatch(out, /Fix again for the check/, 'no check failed, so nothing to write again for it');
  // While a fix runs in the workshop, nothing that moves its branch is offered: it would only be refused.
  assert.match(out, /A fix is running in the workshop: the 1 waiting can be pushed when it is done/);
  assert.doesNotMatch(out, /data-act="give-back"|data-act="drop-open"/);
  pr.running = [];
  assert.match(context.drawWorkshopTab(pr), /data-act="give-back" data-push="1"[\s\S]*data-act="drop-open" data-id="a"/);

  // A red fix offers to be written again for its check; a refusal offers the button that settles it.
  pr.fixes[0].check = { state: 'FAILED', output: 'boom', seconds: 3 };
  context.state.workshopError = { key: 'pr:', action: 'start the fix', message: 'The workshop has uncommitted changes that no fix made.' };
  const red = context.drawWorkshopTab(pr);
  assert.match(red, /data-act="refix-check" data-id="a"[^>]*>Fix again for the check/);
  assert.match(red, /Could not start the fix[\s\S]*data-act="ws-set-aside"/);
  assert.equal((red.match(/data-act="discard-workshop"/g) || []).length, 1, 'the banner adds no second Discard');
  context.state.workshopError = { key: 'pr:', action: 'discard the workshop', message: '1 fix(es) have not been handed back.' };
  const refused = context.drawWorkshopTab(pr);
  // One Discard, and it is the one that takes the waiting fixes along: no second button for the same thing in the banner.
  assert.equal((refused.match(/data-act="discard-workshop"/g) || []).length, 1);
  assert.match(refused, /data-act="discard-workshop" data-force="1"[^>]*>Discard…/);
  assert.doesNotMatch(refused, /ws-set-aside/);

  // A check can be run again on the newest fix; a cancelled one is not "failed", so not rewritten for it.
  pr.repo.checkCommand = 'npm test';
  pr.fixes[0].check = { state: 'CANCELLED', output: '', seconds: 4 };
  context.state.workshopError = null;
  const cancelled = context.drawWorkshopTab(pr);
  assert.match(cancelled, /check cancelled/);
  assert.match(cancelled, /data-act="recheck-fix" data-id="a"[^>]*>Run the check again/);
  assert.doesNotMatch(cancelled, /Fix again for the check/);

  // Merged while the fixes waited: no push to its branch, a new branch instead.
  pr.pr.state = 'MERGED';
  pr.pr.targetBranch = 'main';
  const merged = context.drawWorkshopTab(pr);
  assert.match(merged, /PR #7 is merged, and 1 fix\(es\) are still in the workshop/);
  assert.match(merged, /data-edit="ws-new-branch" value="feature\/x-review-fixes"/);
  assert.match(merged, /data-act="give-back-branch" data-push="1"[^>]*>Push 1 on a new branch/);
  assert.doesNotMatch(merged, /Push 1 to the PR/);
  pr.pr.state = 'OPEN';
  context.state.workshopError = { key: 'pr:', action: 'push the fixes to the PR', message: 'PR #7 was merged, so the fixes cannot go to it. Put them on a new branch instead and open a pull request for it.' };
  assert.match(context.drawWorkshopTab(pr), /Could not push the fixes[\s\S]*data-act="give-back-branch"/);
  context.state.workshopError = null;

  // A check cut off by the app quitting, or outdated by a fix taken out under it, is not a red build.
  pr.fixes[0].check = { state: 'INTERRUPTED', output: 'Smart Terminal closed while the check was running.', seconds: null };
  const cut = context.drawWorkshopTab(pr);
  assert.match(cut, /check cut off/);
  assert.doesNotMatch(cut, /failed the check|Fix again for the check/);
  pr.fixes[0].check = { state: 'OUTDATED', output: 'It passed with abc under it', seconds: 3 };
  assert.match(context.drawWorkshopTab(pr), /check outdated/);
  pr.fixes[0].check = null;

  // A pushed fix a force-push took off the PR: said on its row, with the way on.
  pr.fixes.push(fix({ id: 'd', findingId: 'f3', state: 'LOST', sha: '9999999aaa', returnedAt: '2026-11-09T12:00:00Z', lostAt: '2026-11-10T09:00:00Z', error: 'Pushed as 9999999, then taken off feature/x by a force-push' }));
  const lost = context.drawWorkshopTab(pr);
  assert.match(lost, /taken off the PR by a force-push/);
  assert.match(lost, /data-act="refix-lost" data-id="d"[^>]*>Fix again/);
  assert.doesNotMatch(lost, /thread (not )?told/, 'nothing said when the thread was never told');
  pr.fixes[pr.fixes.length - 1].replyId = '55';
  pr.fixes[pr.fixes.length - 1].correctionError = 'forge <down>';
  assert.match(context.drawWorkshopTab(pr), /<span class="bad" title="forge &lt;down&gt;">thread not told<\/span>/);
  pr.fixes[pr.fixes.length - 1].correctionId = '56';
  assert.match(context.drawWorkshopTab(pr), / · thread told/);
  pr.fixes.pop();

  // What automatic mode left, and where it stopped, with the way to do the rest by hand.
  pr.workshop.auto = { at: '2026-11-10T09:00:00Z', head: 'abcdef1234', committed: 1, failed: 0, spent: 5.2, budget: 5,
    skipped: [{ id: 'f2', title: 'typed by hand', why: 'the last attempt changed nothing' }],
    stopped: { reason: 'its fixes on this pull request have cost $5.20, and the limit is $5.00', left: [{ id: 'f3', title: 'sibling <b>guard</b>', why: 'not reached' }] } };
  const auto = context.drawWorkshopTab(pr);
  assert.match(auto, /Automatic fixes after the review of abcdef1[\s\S]*1 committed, 1 left alone/);
  assert.match(auto, /Stopped:<\/strong> its fixes on this pull request have cost \$5\.20/);
  assert.match(auto, /typed by hand <span class="faint">— the last attempt changed nothing/);
  assert.match(auto, /sibling &lt;b&gt;guard/);
  assert.match(auto, /data-act="fix-all" data-ids="f2,f3"[^>]*>Fix these 2 now/);
  assert.match(auto, /data-act="auto-fix-clear"/);
  delete pr.workshop.auto;
});

/*
 * Nine passes each added a banner or a button to the Workshop; drawn together,
 * some said the same thing twice (two new-branch forms with one input, two
 * Discards, two "Set the changes aside", two "a fix is running") or offered a
 * push that could only be refused again. Every state the panel can be in says
 * each thing once and only offers what can work.
 */
test('the Workshop says each thing once, in every state it can be in', () => {
  const names = ['esc', 'edit', 'isOpen', 'pendingFix', 'checkFailed', 'checkChip', 'statusChip', 'findingDone',
    'workshopErrorBanner', 'setAsideButton', 'branchGone', 'workshopMovedNote', 'workshopBanners', 'autoFixNote', 'newBranchForm', 'workshopBody', 'fixRowActions'];
  const pieces = names.map((name) => {
    const at = source.search(new RegExp(`\\n  function ${name}\\b`));
    assert.ok(at >= 0, `the panel no longer defines ${name}`);
    const rest = source.slice(at + 1);
    const end = rest.slice(1).search(/\n  (?:function|\/\*\*|\/\*|\/\/ )/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  });
  const context = { when: () => 'now', sha7: (x) => String(x || '').slice(0, 7), busyAttr: () => '', prKey: (k) => 'pr:' + k, diffPanel: () => '', state: { edits: {}, folds: {}, busy: {} } };
  vm.createContext(context);
  vm.runInContext(pieces.join('\n'), context);
  const fix = (extra) => ({ id: 'a', findingId: 'f1', state: 'COMMITTED', sha: 'abcdef1234', createdAt: '2026-11-09T10:00:00Z', returnedAt: null, droppedAt: null, check: null, ...extra });
  const draw = (setup) => {
    const v = { pr: { state: 'OPEN', id: 7, sourceBranch: 'feature/x', targetBranch: 'main' }, repo: { fixMode: 'MANUAL', checkCommand: 'npm test' },
      fixes: [fix({ id: 'b', findingId: 'f2', createdAt: '2026-11-09T11:00:00Z' }), fix({})], running: [], workshop: { dir: '/w', exists: true, pendingReturn: 2 } };
    context.state.workshopError = null;
    setup(v);
    context.state.pr = v;
    return context.workshopBody(v, v.workshop, [{ id: 'f1', title: 'one' }, { id: 'f2', title: 'two' }]);
  };
  const count = (html, re) => (html.match(re) || []).length;
  const gone = { key: 'pr:', action: 'push the fixes to the PR', message: 'PR #7 was merged. Put them on a new branch instead and open a pull request for it.' };
  const dirty = { key: 'pr:', action: 'fix them all', message: 'The workshop has uncommitted changes that no fix made.' };

  // Merged, and the push was refused for it: the closed-PR banner says it, with the one form.
  const merged = draw((v) => { v.pr.state = 'MERGED'; context.state.workshopError = gone; });
  assert.equal(count(merged, /data-edit="ws-new-branch"/g), 1, 'one new-branch form, not one per banner');
  assert.doesNotMatch(merged, /Could not push/, 'the closed-PR banner already says why');

  // The store still says open, the branch is gone from origin: the form in the error, and no push to the PR that would be refused again.
  const deleted = draw(() => { context.state.workshopError = gone; });
  assert.equal(count(deleted, /data-edit="ws-new-branch"/g), 1);
  assert.doesNotMatch(deleted, /data-act="give-back" /, 'neither Push to the PR nor Push up to here');
  assert.match(deleted, /feature\/x takes no more fixes: the new branch above is the way on/);

  // Automatic mode stopped on uncommitted changes: Set aside is offered there — once, even when the error banner says it too.
  const autoStop = (v) => { v.workshop.auto = { at: 'x', committed: 0, failed: 0, skipped: [], stopped: { reason: dirty.message, left: [{ id: 'f2', title: 'two', why: 'not reached' }] } }; };
  assert.equal(count(draw(autoStop), /data-act="ws-set-aside"/g), 1, 'the way out of the stop is beside it');
  assert.equal(count(draw((v) => { autoStop(v); context.state.workshopError = dirty; }), /data-act="ws-set-aside"/g), 1);

  // One banner at a time, the most pressing first; the rest behind one "n more" line.
  const crowded = (v) => { autoStop(v); context.state.workshopError = dirty; v.workshop.moved = { tip: '1234567', rewritten: 1 }; v.workshop.unpushed = 1; };
  const folded = draw(crowded);
  assert.equal(count(folded, /class="banner /g), 1, 'one banner, not four stacked');
  assert.match(folded, /Could not fix them all[\s\S]*data-act="fold" data-key="ws-more-7">3 more notes about this workshop/);
  assert.doesNotMatch(folded, /Automatic fixes after the review|force-pushed|handed back to your clone/);
  context.state.folds['ws-more-7'] = true;
  const unfolded = draw(crowded);
  assert.equal(count(unfolded, /class="banner /g), 4);
  assert.ok(unfolded.indexOf('Could not fix') < unfolded.indexOf('force-pushed') && unfolded.indexOf('force-pushed') < unfolded.indexOf('handed back to your clone') && unfolded.indexOf('handed back to your clone') < unfolded.indexOf('Automatic fixes'), 'in order of what to do first');
  // "Fix these now" would be refused for the same uncommitted changes: not offered while that refusal stands.
  assert.doesNotMatch(unfolded, /data-act="fix-all"/);
  context.state.folds = {};
  assert.match(draw(autoStop), /data-act="fix-all"[^>]*>Fix it now/, 'offered again once the refusal is gone');
  // Merged with fixes waiting: the closed-PR banner (with its form) comes before the automatic note.
  const closed = draw((v) => { autoStop(v); v.pr.state = 'MERGED'; });
  assert.equal(count(closed, /class="banner /g), 1);
  assert.match(closed, /PR #7 is merged[\s\S]*data-edit="ws-new-branch"[\s\S]*1 more note about this workshop/);

  // A fix running while the branch moved: said once, and nothing that moves the branch is offered.
  const busy = draw((v) => { v.workshop.moved = { tip: '1234567', rewritten: 0 }; v.running = [{ kind: 'fix', findingId: 'f3' }]; });
  assert.equal(count(busy, /A fix is running/g), 1);
  assert.doesNotMatch(busy, /data-act="(?:replay-workshop|give-back|drop-open)"/);

  // One Discard, which says what goes with it; with nothing waiting it asks nothing extra.
  const idle = draw(() => {});
  assert.equal(count(idle, /data-act="discard-workshop"/g), 1);
  assert.match(idle, /data-act="discard-workshop" data-force="1" title="The workshop goes with the 2 fix\(es\) waiting/);
  assert.doesNotMatch(draw((v) => { v.fixes = [fix({ returnedAt: 'x' })]; v.workshop.pendingReturn = 0; }), /data-force/);

  // "Not checked" says why truthfully: no command at all, or written before one was set.
  assert.match(idle, /title="Written before a check command was set, so nothing was run on it">not checked/);
  assert.match(draw((v) => { v.repo.checkCommand = ''; }), /title="No check command is set for this repository, so nothing was run">not checked/);
  // A workshop already deleted does not show its folder as if it were there.
  assert.doesNotMatch(draw((v) => { v.workshop = { dir: '/w', exists: false, pendingReturn: 0 }; v.fixes = [fix({ returnedAt: 'x' })]; }), />\/w</);
});

test('a finding whose fix no longer fit the moved branch says so, with the same "Write it again" as its row', () => {
  const at = source.search(/\n  function findingCard\b/);
  const rest = source.slice(at + 1);
  const piece = rest.slice(0, rest.slice(1).search(/\n  (?:function|\/\*\*|\/\*|\/\/ )/) + 1);
  const context = {
    esc: (text) => String(text ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]),
    sha7: (sha) => String(sha ?? '').slice(0, 7), busyAttr: () => '', edit: (key, value) => value, isOpen: () => false,
    findingDone: () => false, titleHtml: (t) => t, findingStatus: () => '', md: (t) => t, clamped: (k, t) => t, verdictHtml: () => '', anchor: () => '',
    settleBox: () => '', settledByYou: () => false, recheckButton: () => '', notifyButtons: () => '', crossfixHtml: () => '',
    fixAgain: (id, label) => `<again ${label}>`, state: { edits: {}, busy: {} },
  };
  vm.createContext(context);
  vm.runInContext(piece, context);
  const f = { id: 'n1', severity: 'major', title: 't', body: 'b', closedAt: null };
  const v = { pr: { state: 'OPEN' }, repo: { fixMode: 'MANUAL' }, running: [], fixes: [{ id: 'S', findingId: 'n1', state: 'DROPPED', sha: 'abcdef1234', droppedAt: 'x', stuckAt: 'x', error: 'CONFLICT' }] };
  const out = context.findingCard(f, v);
  assert.match(out, /fix abcdef1 no longer fit the moved branch/);
  assert.match(out, /data-act="refix-lost" data-id="S"[^>]*>Write it again/);
  assert.doesNotMatch(out, /data-act="fix" data-id="n1"/, 'not a plain Fix that forgets why the last one went');
  // Never answered, never published: the button says where the answer goes.
  v.fixes = [{ id: 'C', findingId: 'n1', state: 'COMMITTED', sha: 'abcdef1234', replyId: null }];
  assert.match(context.findingCard(f, v), /title="Say on the pull request that abcdef1 fixes it, on its line">Answer the thread/);
});

const MG = fromPanel(['esc', 'when', 'parseTime', 'keyLabel', 'baseName', 'busyAttr', 'prKey', 'mergeState', 'conflictState', 'renumberHereButton', 'migChip', 'migKey', 'migTitle', 'drawPrMigrations', 'drawMigrations']);
MG.busyAttr = () => '';
MG.prKey = (key) => key;
MG.state = { edits: {}, busy: {}, migOnlyClash: false, renumber: null, overview: { repos: [{ id: 'r1', name: 'erp' }, { id: 'r2', name: 'web' }] } };

const file = (name, number, position, of, extra = {}) => ({ path: `db/${name}`, name, number, folder: 'db', position, of, clashKey: null, onTarget: false, with: [], ...extra });

test('migrations: every one in flight, duplicates side by side, each with its place in its pull request', () => {
  MG.state.migrations = { repos: [{
    repoId: 'r1', repoName: 'erp', folders: ['db'], checkedAt: null, unread: [7], error: null, clashes: [{ key: '12' }],
    prs: [
      { prId: 331, title: '<img src=x onerror=1>', author: 'ana', sourceBranch: 'f/a', targetBranch: 'develop', folder: 'db',
        files: [file('V11__a.sql', '11', 1, 2), file('V12__b.sql', '12', 2, 2, { clashKey: '12', with: [{ prId: 333, name: 'V12__c.sql', path: 'db/V12__c.sql', branch: 'f/c' }] })] },
      { prId: 333, title: 'other', author: 'bo', sourceBranch: 'f/c', targetBranch: 'develop', folder: 'db',
        files: [file('V12__c.sql', '12', 1, 1, { clashKey: '12', with: [{ prId: 331, name: 'V12__b.sql', path: 'db/V12__b.sql', branch: 'f/a' }] })] },
    ],
  }] };
  const out = MG.drawMigrations();
  assert.ok(!/<img/.test(out), 'a title is text');
  assert.match(out, /2 of 2/);
  assert.equal((out.match(/data-act="mig-fix" data-repo="r1" data-key="12"/g) || []).length, 1, 'one quick fix per clashing number');
  assert.match(out, /Resolve all 1/);
  assert.match(out, /Not read: #7/);
  assert.match(out, /Not watched: .*web/);
  assert.ok(out.indexOf('V11__a.sql') < out.indexOf('V12__b.sql') && out.indexOf('V12__b.sql') < out.indexOf('V12__c.sql'), 'in number order');
  MG.state.migOnlyClash = true;
  assert.ok(!/V11__a\.sql/.test(MG.drawMigrations()), 'only clashes hides the free ones');
  MG.state.migOnlyClash = false;
  MG.state.edits['mig-q'] = '#333';
  const filtered = MG.drawMigrations();
  assert.ok(/V12__c\.sql/.test(filtered) && !/V11__a\.sql/.test(filtered));
  MG.state.edits['mig-q'] = '';
});

test('a pull request shows its migrations as soon as it has one, and a clash carries its fix', () => {
  const v = { repo: { id: 'r1' }, pr: { id: 331, targetBranch: 'develop' }, migrationClash: { onTarget: false, keys: ['12'] },
    migrations: { folders: ['db'], checkedAt: null, files: [file('V11__a.sql', '11', 1, 2), file('V12__b.sql', '12', 2, 2, { clashKey: '12', with: [{ prId: 333, name: 'V12__c.sql', path: 'db/V12__c.sql' }] })] } };
  const out = MG.drawPrMigrations(v);
  assert.match(out, /Migrations in this pull request/);
  assert.match(out, /1 of 2/);
  assert.match(out, /also #333/);
  assert.match(out, /data-act="mig-fix" data-repo="r1" data-key="12"/);
  assert.equal(MG.drawPrMigrations({ ...v, migrations: { folders: ['db'], files: [] } }), '');
  assert.equal(MG.drawPrMigrations({ ...v, migrations: null }), '');
  assert.match(MG.migChip({ migrations: { count: 2, numbers: ['11', '12'], clashing: 1, folders: ['db'] } }), /badc.*mig 11, 12/);
  assert.equal(MG.keyLabel('svc/db|12'), '12 (svc/db)');
});

test('a commit\'s time is shown to the second, and a bare date stays one', () => {
  const T = fromPanel(['parseTime', 'exactTime']);
  const local = new Date(2026, 10, 3, 15, 22, 10);
  assert.equal(T.exactTime(local.toISOString()), '2026-11-03 15:22:10');
  assert.equal(T.exactTime('2026-09-01'), '2026-09-01', 'a stored answer from before');
  assert.equal(T.exactTime(''), '');
  assert.equal(T.exactTime('nonsense'), 'nonsense');
});

test('a refused merge says why and offers the step past it', () => {
  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'AUTHOR_FIXES', 'mergeRefusalHtml']);
  Object.assign(M, { busyAttr: () => '', prKey: (key) => key, isMe: () => false, shortName: (name) => String(name).split(' ')[0], when: () => 'now' });
  const view = (refusal) => ({ repo: { provider: 'FORGEJO' }, pr: { author: 'Ana Gómez', url: 'https://git.example.com/pr/3' }, mergeRefusal: refusal });
  const red = M.mergeRefusalHtml(view({ reason: 'checks-failed', message: 'The build failed: <ci>.', checks: [{ name: 'ci/build', url: 'https://ci/9' }] }));
  assert.match(red, /Not merged: The build failed\./);
  assert.match(red, /data-act="merge-ignore-checks"/);
  assert.match(red, /data-act="merge-refusal-tell"[^>]*>Tell Ana</);
  assert.match(red, /data-url="https:\/\/ci\/9">ci\/build/);
  assert.match(red, /Open on Forgejo/);
  assert.ok(!red.includes('<ci>'), 'the forge\'s words are text');
  const busy = M.mergeRefusalHtml(view({ reason: 'busy', message: 'later' }));
  assert.match(busy, /data-act="merge-open-retry"[^>]*>Try again/);
  assert.ok(!/merge-refusal-tell/.test(busy), 'nothing for the author to fix');
  assert.match(M.mergeRefusalHtml(view({ reason: 'head-moved', message: 'new' })), /data-act="pr-load"[^>]*>Refresh/);
  assert.match(M.mergeRefusalHtml(view({ reason: 'conflicts', message: 'c' })), /data-act="conflicts-open"/);
  // A red build has a way forward here too: the workshop, unless fixes are off or the pull request is not open.
  const fixView = (repo, pr) => ({ repo: { provider: 'GITHUB', fixMode: 'MANUAL', ...repo }, pr: { author: 'Ana', state: 'OPEN', ...pr }, mergeRefusal: { reason: 'checks-failed', message: 'red' } });
  assert.match(M.mergeRefusalHtml(fixView()), /data-act="fix-build"[^>]*>Fix the build</);
  assert.ok(!/fix-build/.test(M.mergeRefusalHtml(fixView({ fixMode: 'OFF' }))), 'fixes off');
  assert.ok(!/fix-build/.test(M.mergeRefusalHtml(fixView({}, { state: 'MERGED' }))));
  assert.ok(!/fix-build/.test(M.mergeRefusalHtml({ ...fixView(), mergeRefusal: { reason: 'checks-pending', message: 'running' } })), 'a running build has nothing to fix yet');
  // Re-run only where the server said something can be re-run (an Actions job, a known Jenkins); once asked, it says so.
  assert.ok(!/rerun-build/.test(M.mergeRefusalHtml(fixView())), 'nothing re-runnable: no button');
  const rerun = M.mergeRefusalHtml({ ...fixView(), buildRerun: { names: ['jenkins/<pr>'], at: null } });
  assert.match(rerun, /data-act="rerun-build"[^>]*>Re-run</);
  assert.ok(!rerun.includes('jenkins/<pr>'), 'check names are text');
  assert.match(M.mergeRefusalHtml({ ...fixView(), buildRerun: { names: ['ci'], at: new Date().toISOString() } }), /waiting for it to start[^>]*>Re-run again</);
  assert.ok(!/rerun-build/.test(M.mergeRefusalHtml({ ...fixView(), buildRerun: { names: ['ci'], at: null }, mergeRefusal: { reason: 'checks-pending', message: 'running' } })), 'a running build is not re-run');
  assert.match(M.mergeRefusalHtml(view({ reason: 'migrations', message: 'V7 twice' })), /merge-refusal-tell/, 'a migration clash is the author\'s to renumber');
  assert.ok(!/merge-refusal-tell/.test(M.mergeRefusalHtml(view({ reason: 'rights', message: 'not you' }))), 'our token\'s rights are not the author\'s');
});

test('the board row says a red build and a refused merge, while they are about the current head', () => {
  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'mergeHoldChips']);
  const row = (pr) => ({ pr: { state: 'OPEN', headSha: 'h1', ...pr } });
  const red = M.mergeHoldChips(row({ checks: { state: 'FAILED', headSha: 'h1', failed: [{ name: 'ci/<x>' }] } }));
  assert.match(red, /chip badc[^>]*>Build failed</);
  assert.ok(!red.includes('<x>'), 'check names are text');
  assert.match(M.mergeHoldChips(row({ checks: { state: 'PENDING', headSha: 'h1' } })), />Build running</);
  assert.match(M.mergeHoldChips(row({ checks: { state: 'SUCCESS', headSha: 'h1' } })), /✓ build/);
  assert.equal(M.mergeHoldChips(row({ checks: { state: 'FAILED', headSha: 'old' } })), '', 'a build of an older head says nothing');
  const refused = M.mergeHoldChips(row({ mergeRefusal: { reason: 'approvals', message: 'Needs 2 approvals.', headSha: 'h1' } }));
  assert.match(refused, /merge-refused[^>]*title="Needs 2 approvals\.">Merge refused: Approvals missing</);
  assert.equal(M.mergeHoldChips(row({ mergeRefusal: { reason: 'conflicts', message: 'c', headSha: 'h1' } })), '', 'the conflicts chip says that one');
  assert.match(M.mergeHoldChips(row({ mergeRefusal: { reason: 'checks-failed', message: 'x', headSha: 'h1', checks: [{ name: 'ci' }] } })), />Build failed</);
  assert.equal(M.mergeHoldChips(row({ state: 'MERGED', mergeRefusal: { reason: 'approvals', message: 'x', headSha: 'h1' } })), '');
});

test('a merge the forge will hold is said in the card before the click, and Forgejo can be asked to merge when the build passes', () => {
  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'AUTHOR_FIXES', 'mergeRefusalHtml', 'autoMergeHtml', 'mergeHoldChips']);
  Object.assign(M, { busyAttr: () => '', prKey: (key) => key, isMe: () => false, shortName: (name) => String(name).split(' ')[0], when: () => 'now' });
  const view = (provider, extra = {}) => ({ repo: { provider }, pr: { author: 'Ana Gómez', url: 'https://x/pr/3', headSha: 'abcdef1234' }, mergeRefusal: null, ...extra });
  const pending = { reason: 'checks-pending', message: 'The build has not finished.', predicted: true, checks: [{ name: 'ci/build', url: '' }] };
  const fj = M.mergeRefusalHtml(view('FORGEJO'), pending);
  assert.match(fj, /merge-hold/);
  assert.match(fj, /Will not merge yet: The build has not finished\./);
  assert.match(fj, /data-act="merge-when-green"[^>]*>Merge when the build passes</);
  assert.match(fj, /data-act="merge-ignore-checks"/);
  assert.ok(!/merge-open-retry/.test(fj), 'nothing was tried, so nothing to try again');
  assert.ok(!/merge-when-green/.test(M.mergeRefusalHtml(view('GITHUB'), pending)), 'only Forgejo can be asked');
  assert.ok(!/merge-when-green/.test(M.mergeRefusalHtml(view('FORGEJO', { autoMerge: { headSha: 'abcdef1234' } }), pending)), 'not twice');
  const soft = M.mergeRefusalHtml(view('BITBUCKET'), { reason: 'approvals', message: 'main requires 2 approvals.', predicted: true, soft: true });
  assert.match(soft, /banner warn merge-hold[^>]*><strong>May not merge: Approvals missing/);
  assert.match(soft, /data-act="merge-refusal-tell"[^>]*>Tell Ana</);
  // Scheduled: said, with the head it was asked on, and a way to take it back.
  const auto = M.autoMergeHtml(view('FORGEJO', { autoMerge: { headSha: 'abcdef1234', at: 't' } }));
  assert.match(auto, /Merges by itself when the build passes[\s\S]*on abcdef1/);
  assert.match(auto, /data-act="cancel-auto-merge"/);
  assert.ok(!/New commits arrived/.test(auto));
  assert.match(M.autoMergeHtml(view('FORGEJO', { autoMerge: { headSha: 'older000' } })), /New commits arrived since/);
  // On the board: the promise, and what the target requires that it lacks.
  const row = (pr, hold) => ({ pr: { state: 'OPEN', headSha: 'h1', ...pr }, mergeHold: hold || null });
  assert.match(M.mergeHoldChips(row({ autoMerge: { headSha: 'h1' } })), /chip okc[^>]*>Auto-merge</);
  assert.match(M.mergeHoldChips(row({}, { reason: 'rights', message: 'This token may not merge.' })), /chip badc merge-hold" title="This token may not merge\.">Won't merge: Not allowed to merge</);
  assert.match(M.mergeHoldChips(row({}, { reason: 'approvals', message: 'm', soft: true })), /class="chip merge-hold"[^>]*>May not merge: Approvals missing</);
  assert.equal(M.mergeHoldChips(row({}, { reason: 'checks-failed', message: 'm' })), '', 'the build chip says that one');
  assert.ok(!/merge-hold/.test(M.mergeHoldChips(row({ mergeRefusal: { reason: 'approvals', message: 'x', headSha: 'h1' } }, { reason: 'approvals', message: 'm' }))), 'a refusal already says it');
  // Approvals against what the target requires: a count, and as of when.
  const counted = (approvals) => M.mergeHoldChips({ pr: { state: 'OPEN', headSha: 'h1', targetBranch: 'main' }, approvals });
  assert.match(counted({ have: 1, need: 2, at: 't' }), /class="chip approvals-count" title="main requires 2 approvals; 1 counted as of now\.[^"]*">1\/2 approvals</);
  assert.match(counted({ have: 2, need: 2, at: 't' }), /class="chip okc approvals-count"[^>]*>✓ 2\/2 approvals</);
  assert.ok(!/approvals-count/.test(counted(null)));
  // Held on approvals and counted short: the count says it, not a second "Won't merge" chip; a review request (count met) still has its chip.
  const both = (have, need) => M.mergeHoldChips({ pr: { state: 'OPEN', headSha: 'h1', targetBranch: 'main' }, approvals: { have, need, at: 't' }, mergeHold: { reason: 'approvals', message: 'm' } });
  assert.ok(!/merge-hold/.test(both(1, 2)));
  assert.match(both(2, 2), /merge-hold[^>]*>Won't merge: Approvals missing</);
});

/*
 * A change in another repository, as the PR page draws it: a red check offers
 * to prepare it again told the failure; an opened pull request says how it
 * stands — merged lets this side be fixed, declined offers to prepare again,
 * closed asks to be checked — and can be read again.
 */
test('a change elsewhere draws its check, and the state of its pull request with the way on', () => {
  const names = ['esc', 'edit', 'isOpen', 'findingDone', 'settledByYou', 'wsDepths', 'depthPicker', 'presetChips', 'plainDiffHtml', 'crossfixHeadline', 'crossfixHtml'];
  const pieces = names.map((name) => {
    const at = source.search(new RegExp(`\\n  function ${name}\\b`));
    assert.ok(at >= 0, `the panel no longer defines ${name}`);
    const rest = source.slice(at + 1);
    const end = rest.slice(1).search(/\n  (?:function|\/\*\*|\/\*|\/\/ )/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  });
  const context = {
    state: { edits: {}, folds: {}, busy: {} },
    md: (text) => `<p>${String(text).replace(/</g, '&lt;')}</p>`,
    when: () => 'just now', sha7: (s) => String(s || '').slice(0, 7), busyAttr: () => '',
  };
  vm.createContext(context);
  vm.runInContext(pieces.join('\n'), context);
  const f = { id: 'f1', title: 't' };
  const fix = { id: 'x' };
  const view = (job) => ({ pr: { state: 'OPEN' }, repo: { fixMode: 'MANUAL' }, workshop: { depth: 'FIX', depths: [], presets: [] }, crossfixes: { x: [{ repo: 'Backend', change: 'Add it.', known: true, job }] } });
  const draw = (job) => context.crossfixHtml(view(job), f, fix);

  const red = draw({ state: 'PREPARED', branch: 'b', base: 'main', sha: 'abcdef1', check: { state: 'FAILED', output: 'boom' } });
  assert.match(red, /The check failed[\s\S]*data-act="crossfix-prepare"[^>]*>Prepare it again for the check/);
  assert.match(red, /Push and open the PR anyway/);
  assert.doesNotMatch(draw({ state: 'PREPARED', branch: 'b', base: 'main', sha: 'abcdef1', check: { state: 'PASSED' } }), /for the check|anyway/);
  // Pushed, its pull request not open: only opening it again or Discard (which takes the branch back) — preparing again is refused.
  const pushedOut = draw({ state: 'PREPARED', branch: 'b', base: 'main', sha: 'abcdef1', check: { state: 'FAILED', output: 'boom' }, pushed: { branch: 'b', sha: 'abcdef1' }, error: 'b is pushed to Backend, but the pull request did not open: 502' });
  assert.match(pushedOut, /banner bad[^>]*>b is pushed to Backend/);
  assert.match(pushedOut, /is on Backend's forge already; only its pull request is missing/);
  assert.match(pushedOut, /data-act="crossfix-publish"[^>]*>Open the PR again</);
  assert.match(pushedOut, /data-act="crossfix-discard"[^>]*title="Also deletes b from the forge/);
  assert.doesNotMatch(pushedOut, /crossfix-prepare|crossfix-redo|Prepare it differently/);

  const opened = (remote) => draw({ state: 'OPENED', prId: 501, url: 'https://x/501', branch: 'b', base: 'main', checkedAt: '2026-12-01T10:00:00Z', remote: { state: remote } });
  assert.match(opened('OPEN'), /chip okc">open<[\s\S]*data-act="crossfix-track"[\s\S]*Fix this side with it[\s\S]*or wait until it is merged/);
  assert.match(opened('MERGED'), /Merged in Backend[\s\S]*It is merged: fix this side now/);
  const declined = opened('DECLINED');
  assert.match(declined, /Declined in Backend[\s\S]*data-edit="crossnote-x-0"[\s\S]*Prepare it again/);
  assert.doesNotMatch(declined, /crossfix-front/, 'a declined other half is not built on');
  assert.match(opened('CLOSED'), /no longer open\. Check it/);
  // The fix here changed what it could and closed the finding: the rest can still be written once the other half is merged.
  const merged = { state: 'OPENED', prId: 501, branch: 'b', base: 'main', remote: { state: 'MERGED' } };
  const partly = context.crossfixHtml(view(merged), { id: 'f1', title: 't', closedAt: '2026-12-01', resolution: 'RESOLVED' }, { id: 'x', sha: 'abcdef1234' });
  assert.match(partly, /data-act="crossfix-front"[^>]*title="The fix here \(abcdef1\) changed what it could[^>]*>It is merged: fix this side now/);
  assert.doesNotMatch(context.crossfixHtml(view(merged), { id: 'f1', title: 't', resolution: 'WONT_FIX', closedAt: 'x' }, fix), /crossfix-front/, 'settled as not to be fixed: not offered');
  assert.doesNotMatch(context.crossfixHtml({ ...view(merged), pr: { state: 'MERGED' } }, f, fix), /crossfix-front/, 'nothing is fixed on a PR that is over');
});

test('a branch behind its target offers "Update the branch" (and "Rebase it" on Forgejo), held on it or not', () => {
  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'AUTHOR_FIXES', 'mergeRefusalHtml', 'branchUpdateButtons', 'syncWords', 'branchSyncHtml', 'refreshButtons', 'branchUpdateHtml']);
  Object.assign(M, { busyAttr: () => '', prKey: (key) => key, isMe: () => false, shortName: (name) => String(name).split(' ')[0], when: () => 'now' });
  const view = (provider, update, refusal) => ({ repo: { provider }, pr: { author: 'Ana', state: 'OPEN', sourceBranch: 'feat/<x>', targetBranch: 'main', url: 'u' }, branchUpdate: update, mergeRefusal: refusal ?? null });
  const held = M.mergeRefusalHtml(view('GITHUB', { behind: true, required: true, how: 'forge', styles: ['merge'] }), { reason: 'behind', message: 'behind main', predicted: true });
  assert.match(held, /data-act="update-branch" data-style="merge"[^>]*>Update the branch</);
  assert.ok(!/data-style="rebase"/.test(held), 'GitHub updates by merge only from here');
  assert.match(held, /merge-refusal-tell/, 'telling the author is still there');
  assert.ok(!held.includes('feat/<x>'), 'branch names are text');
  const forgejo = M.mergeRefusalHtml(view('FORGEJO', { behind: true, required: true, how: 'forge', styles: ['merge', 'rebase'] }, { reason: 'behind', message: 'outdated' }));
  assert.match(forgejo, /data-style="rebase"[^>]*>Rebase it</);
  // Bitbucket: done in a copy, said so in the button's title.
  assert.match(M.mergeRefusalHtml(view('BITBUCKET', { behind: true, required: true, how: 'clone', styles: ['merge'] }, { reason: 'behind', message: 'x' })), /in a separate copy and pushed, only if it goes in without conflicts/);
  // Nothing to do it with (a fork's branch, no clone): no button.
  assert.ok(!/update-branch/.test(M.mergeRefusalHtml(view('BITBUCKET', { behind: true, required: true, how: null }, { reason: 'behind', message: 'x' }))));
  // Behind without being held on it: a quiet banner; held, the refusal banner says it instead.
  assert.match(M.branchUpdateHtml(view('FORGEJO', { behind: true, required: false, how: 'forge', styles: ['merge', 'rebase'] })), /Behind main\..*Update the branch.*Rebase it/);
  assert.equal(M.branchUpdateHtml(view('FORGEJO', { behind: true, required: true, how: 'forge', styles: ['merge'] })), '');
  assert.equal(M.branchUpdateHtml(view('FORGEJO', null)), '');
  assert.equal(M.branchUpdateHtml({ ...view('FORGEJO', { behind: true, required: false, how: 'forge', styles: ['merge'] }), pr: { state: 'MERGED' } }), '');
});

test('"Can\'t merge" lists every stuck pull request with its reason and one step, the one-click ones first; rows say how far behind', () => {
  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'mergeHoldChips', 'prKeyOf', 'BLOCKED_STEPS', 'blockedStep', 'drawBlocked']);
  Object.assign(M, { busyAttr: () => '', isMe: (name) => name === 'Me', shortName: (name) => String(name).split(' ')[0], when: () => 'now', forgeName: () => 'GitHub' });
  const row = (id, blocked, extra = {}) => ({ repoId: 'r', repoName: 'Repo', provider: 'GITHUB', pr: { id, title: 'T<' + id + '>', author: 'Ana Q', state: 'OPEN', headSha: 'h', sourceBranch: 'f', targetBranch: 'main', url: 'https://x/' + id }, blocked, ...extra });
  const html = M.drawBlocked([
    row(1, { reason: 'checks-pending', title: 'Build running', message: 'running', step: 'wait', order: 6 }),
    row(2, { reason: 'behind', title: 'Behind main', message: 'up to date <please>', step: 'update-branch', order: 0 }),
    row(3, { reason: 'draft', title: 'Draft', message: 'draft', step: 'tell', order: 5 }),
    row(4, { reason: 'rights', title: 'Not allowed to merge', message: 'no', step: 'forge', order: 7 }),
    { ...row(5, { reason: 'draft', title: 'Draft', message: 'd', step: 'tell', order: 5 }), pr: { ...row(5).pr, author: 'Me' } },
  ]);
  const order = [...html.matchAll(/data-act="open-pr" data-repo="r" data-pr="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(order, [2, 3, 5, 1, 4], 'one click first, what nobody here can do last');
  assert.match(html, /data-act="blocked-step" data-step="update-branch" data-repo="r" data-pr="2">Update the branch</);
  assert.match(html, /data-step="tell"[^>]*data-pr="3">Tell Ana</);
  assert.match(html, /data-step="open"[^>]*data-pr="5">Open…</, 'your own: opened, not told');
  assert.match(html, /data-step="forge"[^>]*data-pr="4">Open on GitHub</);
  assert.ok(!html.includes('<please>') && !html.includes('T<2>'), 'their words are text');
  assert.match(M.drawBlocked([]), /Nothing is stuck/);
  assert.match(M.drawBlocked([], true), /Clear the filters/);
  // The clone's count of how far behind, on the board row.
  const chips = M.mergeHoldChips({ pr: { state: 'OPEN', headSha: 'h', targetBranch: 'main' }, behind: { count: 4, at: 'x' } });
  assert.match(chips, /behind-count" title="main has 4 commits the branch has not \(counted now\)[^"]*">4 behind</);
  assert.ok(!/behind-count/.test(M.mergeHoldChips({ pr: { state: 'OPEN', headSha: 'h' }, behind: { count: 0 } })));
});

test('"Fix the build" and "Resolve the conflicts" from the board start on the opened pull request, judged on it as it is then', () => {
  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'mergeHoldChips', 'prKeyOf', 'BLOCKED_STEPS', 'blockedStep', 'stepOnOpen']);
  Object.assign(M, { busyAttr: () => '', isMe: () => false, shortName: (name) => name, forgeName: () => 'GitHub' });
  const row = { repoId: 'r', repoName: 'Repo', provider: 'GITHUB', pr: { id: 4, author: 'Ana', url: 'u' }, blocked: { reason: 'checks-failed', step: 'fix-build', order: 1.5 } };
  assert.match(M.blockedStep(row), /data-step="fix-build"[^>]*>Fix the build</, 'it does it, it does not only open');
  const v = (extra = {}) => ({ repo: { name: 'Repo', fixMode: 'MANUAL' }, pr: { state: 'OPEN', headSha: 'abcdef123' }, mergeHold: { reason: 'checks-failed' }, mergeRefusal: null, ...extra });
  assert.deepEqual({ ...M.stepOnOpen('fix-build', v()) }, { act: 'fix-build' });
  assert.deepEqual({ ...M.stepOnOpen('fix-build', v({ mergeHold: null, mergeRefusal: { reason: 'checks-failed' } })) }, { act: 'fix-build' }, 'a refusal the forge gave counts too');
  assert.match(M.stepOnOpen('fix-build', v({ mergeHold: null })).say, /not failing on abcdef1 any more/, 'gone green meanwhile: nothing started');
  assert.equal(M.stepOnOpen('fix-build', v({ repo: { name: 'Repo', fixMode: 'OFF' } })).loud, true);
  assert.deepEqual({ ...M.stepOnOpen('resolve', v()) }, { act: 'conflicts-open' });
  assert.match(M.stepOnOpen('resolve', v({ pr: { state: 'MERGED' } })).say, /not open any more/);
});

test('"Fixes" lists every pull request with a fix still wanting something, the most urgent first, with one step each; the workshop says the branch moved under its fixes', () => {
  const M = fromPanel(['esc', 'prKeyOf', 'fixBoardStep', 'drawFixBoard']);
  Object.assign(M, { busyAttr: () => '' });
  const entry = (id, items, extra = {}) => ({ key: 'r#' + id, repoId: 'r', repoName: 'Repo', provider: 'GITHUB', pr: { id, title: 'T<' + id + '>', author: 'Ana Q', state: 'OPEN', sourceBranch: 'f', targetBranch: 'main' }, items, order: items[0].order, ...extra });
  const list = [
    entry(1, [{ kind: 'lost', order: 0, loud: true, count: 1, title: 'Taken off by a force-push', message: 'gone <x>', step: 'refix-lost', label: 'Fix again', fixId: 'L1' }, { kind: 'waiting', order: 5, count: 2, title: 'Waiting to be handed back', message: 'two', step: 'workshop', label: 'Hand back…' }]),
    entry(2, [{ kind: 'closed', order: 1, loud: true, count: 1, title: 'PR merged, fixes left', message: 'nowhere', step: 'workshop', label: 'Put them on a new branch…' }], { pr: { id: 2, title: 'Two', author: 'Bo', state: 'MERGED', sourceBranch: 'g' } }),
    entry(3, [{ kind: 'unpushed', order: 6, count: 1, title: 'In your clone, not pushed', message: 'not on the forge', step: 'commits', label: 'Push from your clone…' }]),
  ];
  const html = M.drawFixBoard(list, { text: '', authors: [] });
  assert.deepEqual([...html.matchAll(/data-act="open-pr" data-repo="r" data-pr="(\d+)"/g)].map((m) => Number(m[1])), [1, 2, 3]);
  assert.match(html, /data-act="fixes-step" data-step="refix-lost" data-repo="r" data-pr="1" data-id="L1">Fix again</, 'the first, most urgent step is the button');
  assert.match(html, /Taken off by a force-push[\s\S]*Waiting to be handed back · 2/, 'every loose end of the PR is said');
  assert.match(html, /#2 Two <span class="chip">merged<\/span>/);
  assert.match(html, /data-step="commits"[^>]*>Push from your clone…</);
  assert.ok(!html.includes('<x>') && !html.includes('T<1>'), 'their words are text');
  assert.deepEqual([...M.drawFixBoard(list, { text: 'bo', authors: [] }).matchAll(/data-pr="(\d+)"/g)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i), ['2']);
  assert.match(M.drawFixBoard(list, { text: 'nobody', authors: [] }), /Clear the filters/);
  assert.match(M.drawFixBoard([], { text: '', authors: [] }), /Nothing is left in a workshop/);

  const W = fromPanel(['esc', 'workshopMovedNote']);
  Object.assign(W, { busyAttr: () => '', prKey: (k) => 'pr:' + k, sha7: (s) => String(s || '').slice(0, 7) });
  const v = { pr: { state: 'OPEN', sourceBranch: 'feature' } };
  const forced = W.workshopMovedNote(v, { pendingReturn: 2, moved: { tip: 'abcdef12345', rewritten: 1 }, unpushed: 0 }, false);
  assert.match(forced, /banner bad[\s\S]*force-pushed[\s\S]*now abcdef1[\s\S]*1 commit\(s\) under them are gone[\s\S]*data-act="replay-workshop"[^>]*>Put them on the new code</);
  assert.match(W.workshopMovedNote(v, { pendingReturn: 2, moved: { tip: 'abcdef12345', rewritten: 0 }, unpushed: 0 }, true), /banner warn[\s\S]*pushed to[\s\S]*the fix running now does that first/, 'not offered while a fix runs');
  assert.match(W.workshopMovedNote(v, { pendingReturn: 0, moved: null, unpushed: 3 }, false), /3 fix\(es\) handed back to your clone[\s\S]*data-tab="commits"/);
  assert.equal(W.workshopMovedNote({ pr: { state: 'MERGED' } }, { pendingReturn: 2, moved: { tip: 'a', rewritten: 1 }, unpushed: 1 }, false), '');

  // A fix taken out because it no longer fit: "Write it again" on its row, and the replay's answer says nothing was rewritten.
  const R = fromPanel(['esc', 'fixRowActions', 'stuckSaid', 'replaySaid']);
  Object.assign(R, { busyAttr: () => '', isOpen: () => false, sha7: (s) => String(s || '').slice(0, 7), state: {} });
  const stuck = { id: 'S1', sha: 'abc1234', droppedAt: 'x', stuckAt: 'x', state: 'DROPPED' };
  assert.match(R.fixRowActions(stuck, [], true, true), /data-act="refix-lost" data-id="S1"[^>]*>Write it again</);
  assert.doesNotMatch(R.fixRowActions(stuck, [], true, false), /Write it again/, 'not when written again since or settled');
  assert.doesNotMatch(R.fixRowActions(stuck, [], false, true), /Write it again/, 'not while a fix runs or the PR is closed');
  assert.match(R.replaySaid({ waiting: 0, tip: 'abcdef12', stuck: [{ id: 'S1' }], already: 0 }), /1 no longer applied and was taken out: its finding is open again[\s\S]*Nothing was rewritten[\s\S]*Write it again/);
  // A hand-back says the same: what no longer fit is never rewritten by itself.
  assert.match(R.stuckSaid(2), /2 no longer applied and were taken out: their findings are open again[\s\S]*"Write it again" on each row/);
  assert.doesNotMatch(R.replaySaid({ waiting: 2, tip: 'abcdef12', stuck: [], already: 0 }), /no longer applied/);
});

/*
 * The merge area of a pull request drawn whole, for the states the server
 * gives: each reason said once, with its way past it, and the Merge button
 * never offered where the merge can only be refused.
 */
test('the merge card merges the head it was opened on: new commits while it is open take its Merge away', () => {
  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'AUTHOR_FIXES', 'mergeRefusalHtml', 'branchUpdateButtons', 'syncWords', 'branchSyncHtml', 'refreshButtons', 'branchUpdateHtml', 'autoMergeHtml', 'heldBanner', 'buildHolds', 'pendingWords', 'mergeSurelyRefused', 'FORGE_ENFORCED', 'mergeLabel', 'mergeButton', 'drawActionsRest', 'mergeHoldChips', 'mergeRefused']);
  Object.assign(M, {
    busyAttr: () => '', prKey: (k) => k, isMe: () => false, shortName: (n) => String(n).split(' ')[0], when: () => 'now',
    isOpen: () => false, edit: (k, d) => d, drawPrMigrations: () => '', forgeMergeHtml: () => '', foreseenHtml: () => '', afterHtml: () => '',
    mergeState: () => ({ kind: 'clean' }), conflictState: () => null,
  });
  const view = (headSha) => ({ repo: { provider: 'BITBUCKET', fixMode: 'MANUAL', id: 'r' }, pr: { id: 3, state: 'OPEN', author: 'Ana Q', url: 'u', headSha, sourceBranch: 'f', targetBranch: 'main', title: 't' }, settings: {}, mergeRefusal: null, mergeHold: null, mergeBlocker: null, mergeGate: null });
  M.state = { merge: true, decline: null, renumber: null };
  let html = M.drawActionsRest(view('a'.repeat(40)), null);
  assert.equal(M.state.mergeHead, 'a'.repeat(40), 'taken when the card opens');
  assert.match(html, /at aaaaaaa/);
  assert.match(html, /data-act="merge"[^>]*>Merge</);
  // A background refresh brings a new head while the card is open: no Merge, and why.
  html = M.drawActionsRest(view('b'.repeat(40)), null);
  assert.equal(M.state.mergeHead, 'a'.repeat(40), 'still the head that was looked at');
  assert.match(html, /New commits arrived since you opened this<\/strong> \(aaaaaaa → bbbbbbb\)/);
  assert.ok(!/data-act="merge(-ignore-checks)?"/.test(html), 'nothing to press that would merge the new head');
  // Closed and opened again: the new head.
  M.state.merge = null;
  M.drawActionsRest(view('b'.repeat(40)), null);
  assert.equal(M.state.mergeHead, null);
  M.state.merge = true;
  html = M.drawActionsRest(view('b'.repeat(40)), null);
  assert.equal(M.state.mergeHead, 'b'.repeat(40));
  assert.match(html, /data-act="merge"[^>]*>Merge</);
  // Refused for new commits: the card closes, so the next one is opened on the new head; other refusals keep it open.
  let loads = 0;
  M.load = () => { loads++; };
  M.mergeRefused({ refusal: { reason: 'head-moved' } });
  assert.deepEqual([M.state.merge, M.state.mergeHead, loads], [null, null, 1]);
  M.mergeRefused({ refusal: { reason: 'behind' } });
  assert.equal(M.state.merge, true);
  // The panel sends it.
  const source = fs.readFileSync(path.join(__dirname, '..', 'extensions', 'code-review', 'panel.html'), 'utf8');
  assert.equal((source.match(/headSha: state\.mergeHead \|\| v\.pr\.headSha/g) || []).length, 2, 'Merge and merge-when-green both send the head');
});

test('the merge area says each hold once, with its way out, and never offers a merge that can only be refused', () => {
  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'AUTHOR_FIXES', 'mergeRefusalHtml', 'branchUpdateButtons', 'syncWords', 'branchSyncHtml', 'refreshButtons', 'branchUpdateHtml', 'autoMergeHtml', 'heldBanner', 'buildHolds', 'pendingWords', 'mergeSurelyRefused', 'FORGE_ENFORCED', 'mergeLabel', 'mergeButton', 'drawActionsRest', 'mergeHoldChips']);
  Object.assign(M, {
    busyAttr: () => '', prKey: (k) => k, isMe: () => false, shortName: (n) => String(n).split(' ')[0], when: () => 'now',
    isOpen: () => false, edit: (k, d) => d, drawPrMigrations: () => '', forgeMergeHtml: () => '', foreseenHtml: () => '', afterHtml: () => '',
    mergeState: () => ({ kind: 'clean' }), conflictState: () => null,
  });
  const view = (extra = {}) => ({ repo: { provider: 'GITHUB', fixMode: 'MANUAL', id: 'r' }, pr: { id: 3, state: 'OPEN', author: 'Ana Q', url: 'u', headSha: 'abcdef1', sourceBranch: 'f', targetBranch: 'main', title: 't' }, settings: {}, mergeRefusal: null, mergeHold: null, mergeBlocker: null, mergeGate: null, ...extra });
  const draw = (v, open) => { M.state = { merge: open, decline: null, renumber: null }; return M.drawActionsRest(v, null); };
  const count = (html, re) => (html.match(re) || []).length;
  const red = { reason: 'checks-failed', message: 'The build failed on abcdef1: ci.', checks: [{ name: 'ci', url: 'https://ci/1' }] };
  const redView = view({ mergeHold: red, mergeBlocker: red.message, mergeGate: { source: 'hold', held: true, message: red.message } });

  // Card closed: one banner, its steps; "Merge anyway…" only opens the card.
  let html = draw(redView, false);
  assert.equal(count(html, /merge-hold/g), 1);
  assert.match(html, /data-act="merge-ignore-checks"[^>]*title="Opens the merge card[^>]*>Merge anyway…</);
  // Card open: the banner moves into it, the card's own button is "Merge anyway", and "something still pending" does not repeat the build.
  html = draw(redView, true);
  assert.equal(count(html, /merge-hold/g), 1);
  assert.equal(count(html, /data-act="merge-ignore-checks"/g), 1, 'one way to merge past the build, the confirmation itself');
  assert.match(html, /btn go solid" data-act="merge-ignore-checks"[^>]*>Merge anyway</);
  assert.ok(!/data-act="merge"/.test(html), 'no plain Merge the app would refuse');
  assert.ok(!/still pending/.test(html));
  assert.equal(count(html, /The build failed on abcdef1/g), 1, 'said once');

  // Only the review still wants something: that is what the card warns about, with a plain Merge.
  html = draw(view({ mergeBlocker: '2 finding(s) not published', mergeGate: { source: 'review', held: false, message: '2 finding(s) not published' } }), true);
  assert.match(html, /Merging with something still pending: 2 finding/);
  assert.match(html, /data-act="merge"[^>]*>Merge</);

  // Approvals held: said before the card is opened, not only in it.
  const approvals = { reason: 'approvals', message: 'main requires 2 approvals; it has 1.' };
  assert.match(draw(view({ mergeHold: approvals }), false), /Will not merge yet: Approvals missing[\s\S]*Tell Ana/);
  // Behind with no way to update from here: still said, with Tell.
  assert.match(draw(view({ mergeHold: { reason: 'behind', message: 'behind' } }), false), /Will not merge yet: The branch is behind its target[\s\S]*Tell Ana/);
  // A soft hold is the card's to say; a running build Forgejo merges on is the auto-merge banner's.
  assert.ok(!/merge-hold/.test(draw(view({ mergeHold: { ...approvals, soft: true } }), false)));
  const auto = draw(view({ repo: { provider: 'FORGEJO', fixMode: 'MANUAL' }, mergeHold: { reason: 'checks-pending', message: 'running' }, autoMerge: { headSha: 'abcdef1', at: 't' } }), false);
  assert.ok(!/merge-hold/.test(auto) && /auto-merge/.test(auto));
  // Refused for conflicts while the conflict banner is up: that banner says it, with Resolve.
  M.conflictState = () => ({ kind: 'conflicts', paths: ['a.js'] });
  html = draw(view({ mergeRefusal: { reason: 'conflicts', message: 'GitHub: conflicts' }, pr: { ...view().pr, conflicts: ['a.js'] } }), false);
  assert.ok(!/merge-refusal/.test(html));
  assert.equal(count(html, /data-act="conflicts-open"/g), 1);
  M.conflictState = () => null;
  // A refusal the conflict check here did not see still shows.
  assert.match(draw(view({ mergeRefusal: { reason: 'conflicts', message: 'GitHub: conflicts' } }), false), /Not merged: It does not merge cleanly/);

  // The Merge button: disabled where the merge can only be refused, with why.
  assert.match(M.mergeButton(view({ mergeHold: { reason: 'draft', message: 'It is still a draft.' }, mergeBlocker: 'x' })), /disabled title="It is still a draft\.">Can't merge/);
  assert.match(M.mergeButton(view({ mergeHold: { reason: 'rights', message: 'This token may not merge.' } })), /disabled[^>]*>Can't merge/);
  assert.match(M.mergeButton(view({ migrationClash: { onTarget: true, numbers: ['7'] } })), /disabled title="Migration 7 is already on main[^>]*>Can't merge/);
  assert.match(M.mergeButton(view({ migrationClash: { onTarget: false, numbers: ['7'] }, mergeBlocker: 'clash' })), /data-act="merge-open"/, 'a clash with another open PR does not stop this one');
  assert.match(M.mergeButton(view({ mergeHold: { reason: 'rights', message: 'm', soft: true } })), /data-act="merge-open"/);
  // "Anyway" only where this app can keep it: past the review or the build, not past what the forge enforces.
  M.state = { merge: false };
  assert.match(M.mergeButton(view({ mergeHold: approvals, mergeBlocker: approvals.message })), /title="main requires 2 approvals; it has 1\. The forge enforces this[^"]*">Try to merge…</);
  assert.match(M.mergeButton(view({ mergeRefusal: { reason: 'behind', message: 'behind' }, mergeBlocker: 'behind' })), />Try to merge…</);
  assert.match(M.mergeButton(view({ mergeRefusal: { reason: 'busy', message: 'still busy' }, mergeBlocker: 'still busy' })), />Try again…</);
  assert.match(M.mergeButton(redView), />Merge anyway…</);
  assert.match(M.mergeButton(view({ mergeBlocker: '2 finding(s) not published', mergeGate: { source: 'review' } })), />Merge anyway…</);
  assert.match(M.mergeButton(view({ mergeHold: { ...approvals, soft: true }, mergeBlocker: 'x' })), />Merge anyway…</);
  // Held on somebody else's step on the forge: Refresh beside it, primary for a draft.
  assert.match(draw(view({ mergeHold: { reason: 'draft', message: 'It is still a draft.' } }), false), /btn small primary" data-act="pr-load"[^>]*title="Read it again from GitHub: once it is marked ready for review[^>]*>Refresh</);
  assert.match(draw(view({ mergeHold: approvals }), false), /data-act="pr-load"[^>]*>Refresh</);
  assert.ok(!/data-act="pr-load"/.test(draw(redView, false)), 'a red build has its own steps');

  // Board row: behind held is one chip with the forge's sentence; an open review request is not "approvals missing" beside "✓ 2/2".
  const chips = M.mergeHoldChips({ pr: { state: 'OPEN', headSha: 'h', targetBranch: 'main' }, behind: { count: 3 }, mergeHold: { reason: 'behind', message: 'main requires it up to date.' } });
  assert.match(chips, /chip badc behind-count" title="[^"]*main requires it up to date\.">3 behind</);
  assert.ok(!/merge-hold/.test(chips));
  const requested = M.mergeHoldChips({ pr: { state: 'OPEN', headSha: 'h', targetBranch: 'main' }, approvals: { have: 2, need: 2, at: 't' }, mergeHold: { reason: 'approvals', message: 'Bo was asked', requested: ['Bo'] } });
  assert.match(requested, /Won't merge: A review is still requested</);
});

test('Read remote: the clone\'s remotes on a forge, the one taken marked, the archive named, the rest one click away', () => {
  const P2 = fromPanel(['esc', 'forgeName', 'formRemotesLine']);
  const remotes = { picked: 'forgejo', why: 'origin is on Bitbucket, but forgejo is on a Forgejo.', list: [
    { remote: 'origin', provider: 'BITBUCKET', owner: 'team', slug: 'app', archive: true },
    { remote: 'forgejo', provider: 'FORGEJO', owner: 'team', slug: 'app', archive: false },
  ] };
  const html = P2.formRemotesLine(remotes, false);
  assert.match(html, /<strong>forgejo <span class="faint">\(Forgejo · team\/app\)<\/span><\/strong> ✓/);
  assert.match(html, /origin <span class="faint">\(Bitbucket · team\/app · moved, an archive\)<\/span> <button class="btn small" data-act="form-use-remote" data-remote="origin">Use this<\/button>/);
  assert.match(html, /Took forgejo: origin is on Bitbucket/);
  assert.equal((html.match(/form-use-remote/g) || []).length, 1, 'no button on the one taken');
  assert.equal(P2.formRemotesLine(remotes, true), '', 'not when editing: provider, owner and slug are fixed');
  assert.equal(P2.formRemotesLine({ picked: 'origin', list: [remotes.list[0]] }, false), '', 'one remote: nothing to choose');
});

test('a Forgejo build that passed with a warning is not a plain tick; "behind" with no way to update it here says why', () => {
  const C = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'mergeHoldChips']);
  C.when = () => 'now';
  const row = (pr, extra = {}) => ({ pr: { state: 'OPEN', headSha: 'h1', targetBranch: 'main', ...pr }, ...extra });
  const warned = C.mergeHoldChips(row({ checks: { state: 'SUCCESS', headSha: 'h1', warned: [{ name: 'ci/<lint>' }] } }));
  assert.match(warned, /build-warned[^>]*>Build warned</);
  assert.ok(!/✓ build/.test(warned));
  assert.ok(!warned.includes('<lint>'), 'names are text');

  const M = fromPanel(['esc', 'MERGE_REFUSAL_TITLES', 'heldTitle', 'AUTHOR_FIXES', 'mergeRefusalHtml', 'branchUpdateButtons']);
  Object.assign(M, { busyAttr: () => '', prKey: (key) => key, isMe: () => false, shortName: (name) => String(name).split(' ')[0], when: () => 'now' });
  const behind = (repo, branchUpdate = null) => M.mergeRefusalHtml({ repo, pr: { state: 'OPEN', author: 'Ana', targetBranch: 'main', sourceBranch: 'feature' }, branchUpdate, mergeRefusal: { reason: 'behind', message: 'Behind.' } });
  assert.match(behind({ provider: 'BITBUCKET', localPath: '' }), /no-branch-update[^>]*>Not available on Bitbucket without the repository's clone/);
  assert.match(behind({ provider: 'GITHUB' }), /cannot be updated from here[\s\S]*the author brings main in/);
  const offered = behind({ provider: 'BITBUCKET', localPath: '/c' }, { how: 'clone', styles: ['merge'] });
  assert.match(offered, /data-act="update-branch"/);
  assert.ok(!/no-branch-update/.test(offered));
});

test('repositories are a list: one row each, its problem under its name, its actions at the end', () => {
  const R = fromPanel(['esc', 'forgeName', 'money', 'parseTime', 'when', 'busyAttr', 'repoPageOf', 'repoPager', 'repoTable', 'repoSortValue', 'sortRepos', 'repoRow']);
  R.state = { repoSort: { key: 'name', dir: 1 }, repoPage: { shown: 0, hidden: 0 }, repoPageSize: 25, busy: {} };
  const base = { id: 'r1', name: 'kubrik-erp-be', provider: 'FORGEJO', baseUrl: 'https://git.example.com', owner: 'kubrik', slug: 'kubrik-erp-be', localPath: '/Users/me/dev/erp', hasToken: true, cloneOk: true, open: 3, reviewed: 2, findingsPerPr: 1.5, costPerPr: 0.4, debt: { pendingReplies: 1, unverified: 0, unpublished: 2 }, oldestDays: 20, fetchedAt: null, hidden: false };
  const html = R.repoTable([base, { ...base, id: 'r2', name: 'pds-be', open: 0, reviewed: 0, debt: { pendingReplies: 0, unverified: 0, unpublished: 0 }, oldestDays: null, readError: { message: 'Not found — pull requests are turned off', detail: 'HTTP 404' } }]);
  assert.equal((html.match(/<tr class="click/g) || []).length, 2, 'a row per repository');
  assert.doesNotMatch(html, /class="card/, 'no cards');
  assert.match(html, /data-act="open-prs" data-repo="r1"/, 'the row opens its pull requests');
  assert.match(html, /1 to answer<\/span>.*2 to publish/);
  assert.match(html, /~\/dev\/erp/);
  assert.match(html, /<tr class="click repo-bad" data-act="open-prs" data-repo="r2">[\s\S]*pull requests are turned off/);
  assert.match(html, /data-act="repo-edit" data-repo="r2">Edit<\/button><button class="btn small" data-act="repo-hide" data-repo="r2" data-hidden="1">Hide/);
});

test('the repository list sorts by a column, the ones that cannot be read first by Read, and offers to read a failing one again', () => {
  const R = fromPanel(['esc', 'forgeName', 'money', 'parseTime', 'when', 'busyAttr', 'repoPageOf', 'repoPager', 'repoTable', 'repoSortValue', 'sortRepos', 'repoRow']);
  const one = (name, extra) => ({ id: name, name, provider: 'GITHUB', owner: 'o', slug: name, localPath: '/x', hasToken: true, cloneOk: true, open: 0, reviewed: 0, findingsPerPr: 0, costPerPr: 0, debt: { pendingReplies: 0, unverified: 0, unpublished: 0 }, oldestDays: null, fetchedAt: '2026-12-01T10:00:00Z', ...extra });
  const repos = [one('beta', { open: 5 }), one('Alpha', { open: 1, oldestDays: 3 }), one('gamma', { open: 9, readError: { message: 'Not found', at: '2026-12-01T09:00:00Z' } }), one('delta', { fetchedAt: null })];
  R.state = { repoSort: { key: 'name', dir: 1 }, repoPage: { shown: 0, hidden: 0 }, repoPageSize: 25, busy: {} };
  assert.deepEqual(R.sortRepos(repos).map((r) => r.name), ['Alpha', 'beta', 'delta', 'gamma'], 'by name, case aside');
  R.state.repoSort = { key: 'open', dir: -1 };
  assert.deepEqual(R.sortRepos(repos).map((r) => r.name), ['gamma', 'beta', 'Alpha', 'delta']);
  R.state.repoSort = { key: 'oldest', dir: -1 };
  assert.equal(R.sortRepos(repos)[0].name, 'Alpha', 'one with no open pull request has no age, and goes last');
  R.state.repoSort = { key: 'read', dir: 1 };
  assert.deepEqual(R.sortRepos(repos).map((r) => r.name), ['gamma', 'Alpha', 'beta', 'delta'], 'failing first, never read last');
  const html = R.repoTable(repos);
  assert.match(html, /data-act="repo-sort" data-key="read"[^>]*>Read ▴/);
  assert.match(html, /<td class="nowrap bad"[^>]*>failed /, 'when it failed, instead of when it was read');
  assert.equal((html.match(/data-act="repo-read"/g) || []).length, 1, 'Read now only on the failing one');
});

test('a long repository list is paged, and a page past the end comes back inside it', () => {
  const R = fromPanel(['esc', 'forgeName', 'money', 'parseTime', 'when', 'busyAttr', 'repoPageOf', 'repoPager', 'repoTable', 'repoSortValue', 'sortRepos', 'repoRow']);
  const repos = Array.from({ length: 23 }, (_, i) => ({ id: `r${i}`, name: `repo-${String(i).padStart(2, '0')}`, provider: 'GITHUB', owner: 'o', slug: `s${i}`, localPath: '/x', hasToken: true, cloneOk: true, open: 0, reviewed: 0, findingsPerPr: 0, costPerPr: 0, debt: { pendingReplies: 0, unverified: 0, unpublished: 0 }, oldestDays: null, fetchedAt: null }));
  R.state = { repoSort: { key: 'name', dir: 1 }, repoPage: { shown: 1, hidden: 0 }, repoPageSize: 10, busy: {} };
  let html = R.repoTable(repos);
  assert.equal((html.match(/<tr class="click/g) || []).length, 10);
  assert.match(html, /repo-10/);
  assert.doesNotMatch(html, /repo-09|repo-20/);
  assert.match(html, /11–20 of 23/);
  assert.match(html, /Page 2 of 3/);
  R.state.repoPage.shown = 9;
  html = R.repoTable(repos);
  assert.match(html, /21–23 of 23/, 'a page that no longer exists shows the last one');
  assert.match(html, /data-page="3"[^>]*disabled[^>]*>Next/);
  R.state.repoPageSize = 25;
  assert.doesNotMatch(R.repoTable(repos), /Page \d of/, 'one page: no page buttons');
  assert.equal(R.repoTable(repos.slice(0, 5)).includes('repo-pager'), false, 'a short list has no pager at all');
});

test('the terminal button follows the pull request in front, and says what the app told it', async () => {
  const T = fromPanel(['termKey', 'termHere', 'termButton', 'tellTermAt', 'noteTerm']);
  const calls = [];
  let answer = { ok: true, has: false, open: false };
  T.host = { call: (name, args) => { calls.push([name, args]); return Promise.resolve(answer); } };
  T.document = { querySelector: () => null };
  T.state = { view: 'dashboard' };

  // Off a pull request there is nothing to show, and the app is told so once.
  T.tellTermAt();
  T.tellTermAt();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['review.terminalAt', {}]]);

  // On one: named by repository and number; the button offers to open a session.
  Object.assign(T.state, { view: 'pr', repoId: 'r1', prId: 8 });
  T.tellTermAt();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), ['review.terminalAt', { repoId: 'r1', prId: 8 }]);
  assert.match(T.termButton(), /data-act="terminal"/);
  assert.match(T.termButton(), /Open a Claude session on this pull request/);
  assert.doesNotMatch(T.termButton(), / on"/);

  // The app says it is open, then hidden with the session still there.
  T.noteTerm({ key: 'r1#8', has: true, open: true });
  assert.match(T.termButton(), /term-btn on"/);
  T.noteTerm({ key: 'r1#8', has: true, open: false });
  assert.match(T.termButton(), /still running/);

  // Another pull request does not inherit it, even before the app has answered.
  T.state.prId = 9;
  assert.match(T.termButton(), /Open a Claude session/);
  answer = { ok: true, has: true, open: true };
  T.tellTermAt();
  await new Promise((done) => setImmediate(done));
  assert.match(T.termButton(), /term-btn on"/);
  // An answer that arrives after moving on is not taken for the pull request now in front.
  T.noteTerm({ key: 'r1#8', has: true, open: true });
  T.state.prId = 10;
  assert.doesNotMatch(T.termButton(), / on"/);
});

test('an order found in the clone: the ones that must wait go after what they wait for, the rest by number', () => {
  const M = fromPanel(['esc', 'afterWhy', 'afterChip', 'suggestedOrder']);
  const row = (id, after = []) => ({ pr: { id, state: 'OPEN' }, after });
  assert.equal(M.suggestedOrder([row(18), row(17), row(20)]), null, 'nothing has to follow anything: no suggestion');
  assert.deepEqual(M.suggestedOrder([row(17, [{ prId: 20, why: 'built' }]), row(18), row(20), row(19)]), [18, 19, 20, 17]);
  assert.deepEqual(M.suggestedOrder([row(5, [{ prId: 6, why: 'clash' }]), row(6, [{ prId: 5, why: 'clash' }])]), [5, 6], 'a cycle is broken by the lowest number');
  assert.match(M.afterChip(row(17, [{ prId: 20, title: 'base', why: 'built' }])), /after #20/);
  assert.equal(M.afterChip({ pr: { id: 1, state: 'MERGED' }, after: [{ prId: 2, why: 'clash' }] }), '');
});

test('the branch can always take its target in again: up to date or not known, Update and Rebase are offered', () => {
  const M = fromPanel(['esc', 'syncWords', 'branchSyncHtml', 'refreshButtons']);
  Object.assign(M, { busyAttr: () => '', prKey: (k) => k, when: () => 'now' });
  const v = (extra) => Object.assign({ repo: { provider: 'GITHUB' }, pr: { id: 3, state: 'OPEN', sourceBranch: 'f', targetBranch: 'develop' }, branchSync: { count: 0 }, branchRefresh: { how: 'clone', styles: ['merge', 'rebase'] } }, extra);
  let html = M.branchSyncHtml(v({}));
  assert.match(html, /Up to date with develop/);
  assert.match(html, /data-style="merge"[^>]*>.*Update from develop/);
  assert.match(html, /data-style="rebase"[^>]*>.*Rebase on develop/);
  html = M.branchSyncHtml(v({ branchSync: null }));
  assert.match(html, /Not known yet/);
  assert.match(html, /Update from develop/);
  assert.doesNotMatch(M.branchSyncHtml(v({ branchRefresh: null })), /data-act="update-branch"/, 'no way from here: nothing offered');
  assert.equal(M.branchSyncHtml(v({ pr: { id: 3, state: 'MERGED', targetBranch: 'develop' } })), '');
});

test('running now is a strip of one height: one line a run, the steps behind a switch, folded to its heading', () => {
  const M = fromPanel(['esc', 'runLabel', 'drawRuns', 'drawRunsStrip']);
  Object.assign(M, { when: () => '1 min ago', state: {} });
  const run = (prId, kind) => ({ key: `k${prId}`, kind, repoId: 'r', repoName: 'shop', prId, title: `PR ${prId}`, startedAt: 0, lines: ['· Read: a.js', '· Grep: x'] });
  let html = M.drawRunsStrip([run(1, 'fix'), run(2, 'review')]);
  assert.equal((html.match(/class="run-line"/g) || []).length, 2);
  assert.match(html, /Grep: x/, 'the last step on the line');
  assert.doesNotMatch(html, /class="lines"/, 'no step lists until asked');
  assert.match(M.drawRunsStrip([]), /Nothing running/, 'the strip stays, empty');
  M.state.runsSteps = true;
  assert.match(M.drawRunsStrip([run(1, 'fix')]), /is-steps[\s\S]*class="lines"/);
  M.state.runsFolded = true;
  html = M.drawRunsStrip([run(1, 'fix')]);
  assert.match(html, /is-folded/);
  assert.doesNotMatch(html, /runs-body/);
});
