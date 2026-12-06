'use strict';

/*
 * The conflicts card, as the panel ships it: after a resolution whose check
 * failed there is a way forward other than pushing it or throwing the
 * proposal away, and a proposal about an older branch says so up front.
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
  const context = {
    state: { busy: {}, folds: {}, edits: {}, repoId: 'r1', prId: 7 },
    md: (text) => String(text),
    edit: () => '',
    shortName: (name) => String(name),
  };
  vm.createContext(context);
  vm.runInContext(pieces.join('\n'), context);
  return context;
}

const P = fromPanel(['esc', 'busyAttr', 'isOpen', 'sha7', 'prKey', 'mergeState', 'conflictState', 'APPROACHES', 'plainDiffHtml', 'baseName', 'renumberedHtml', 'conflictReviewHtml', 'drawConflictCard']);

const view = (job) => ({
  pr: { id: 7, state: 'OPEN', sourceBranch: 'feature', targetBranch: 'main', author: 'Ana', conflicts: ['a.txt'], conflictsAt: '2026-12-01T10:00:00Z' },
  conflictJob: job,
  running: [],
  settings: {},
});
const plan = { cause: 'c', summary: 's', files: [{ path: 'a.txt', approach: 'COMBINE', what: '', proposal: 'p' }] };

test('a resolution whose check failed offers to resolve again, not only push or discard', () => {
  const out = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, check: { state: 'FAILED', output: 'boom' } }));
  assert.match(out, /data-act="conflicts-resolve"[^>]*>Resolve again so the check passes</);
  assert.match(out, /data-edit="conflicts-note"/);
  assert.match(out, /data-act="conflicts-push"/, 'pushing anyway stays possible');
});

test('a resolution that passed keeps resolving again one click away, folded', () => {
  const out = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, check: { state: 'PASSED', output: '' } }));
  assert.match(out, /data-key="conflicts-redo"[^>]*>Not right\? Resolve again…</);
  assert.doesNotMatch(out, /data-act="conflicts-resolve"/);
});

test('a proposal about an older branch says so before anybody resolves it', () => {
  const out = P.drawConflictCard(view({ state: 'PROPOSED', head: 'abc', plan, moved: true }));
  assert.match(out, /banner warn[^]*new commits since this was analyzed/);
  const resolved = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, moved: true }));
  assert.match(resolved, /this merge can no longer be pushed/);
});

test('a refused push leaves the reason and the way forward on the card', () => {
  const out = P.drawConflictCard(view({ state: 'FAILED', step: 'push', error: 'feature moved since it was read (somebody pushed); nothing was pushed. Analyze again on the branch as it is now.' }));
  assert.match(out, /banner bad[^>]*>feature moved since it was read/);
  assert.match(out, /data-act="conflicts-analyze"/);
});

test('a resolution is shown file by file, with each side\'s diff a click away and a way to send one file back', () => {
  const files = [
    { path: 'a.txt', kind: 'text', by: 'model', did: 'Kept both lines', sameAs: null, vsOurs: '@@ -1 +1 @@\n-feature\n+merged', vsTheirs: '@@ -1 +1 @@\n-main\n+merged', lines: { ours: { added: 1, removed: 1 }, theirs: { added: 1, removed: 1 } } },
    { path: 'logo.png', kind: 'binary', by: 'tool', side: 'THEIRS', sameAs: 'theirs', vsOurs: 'Binary files differ', vsTheirs: '', lines: { ours: { added: 0, removed: 0 }, theirs: { added: 0, removed: 0 } }, redone: 'take main' },
  ];
  const job = { state: 'RESOLVED', sha: 'abcdef1234', plan, files, check: { state: 'PASSED', output: '' } };
  const out = P.drawConflictCard(view(job));
  assert.match(out, /File by file/);
  assert.match(out, /Kept both lines/);
  assert.match(out, /kept main's side/);
  assert.match(out, /same as main/);
  assert.match(out, />redone</);
  assert.match(out, /data-key="cc-a\.txt:ours"[^>]*>against feature/);
  assert.match(out, /data-key="cc-a\.txt:theirs"[^>]*>against main/);
  assert.match(out, /Send back to Claude…/);
  P.state.folds['cc-a.txt:theirs'] = true;
  P.state.folds['cc-a.txt:redo'] = true;
  const open = P.drawConflictCard(view(job));
  P.state.folds = {};
  assert.match(open, /<span class="dd">-main<\/span>/);
  assert.match(open, /data-edit="conflicts-redo:a\.txt"/);
  assert.match(open, /data-act="conflicts-redo-file" data-path="a\.txt"/);
});

test('while one file is redone the card says which', () => {
  const out = P.drawConflictCard({ ...view({ state: 'RESOLVED', sha: 'abcdef1234', plan, redoing: 'a.txt' }), running: [{ kind: 'conflicts' }] });
  assert.match(out, /Redoing a\.txt as you asked/);
});

test('while the merge commit is pushed the card says so, with no Cancel that could only pretend', () => {
  const out = P.drawConflictCard({ ...view({ state: 'RESOLVED', sha: 'abcdef1234', plan, pushing: true }), running: [{ kind: 'conflicts' }] });
  assert.match(out, /Pushing merge commit abcdef1 to feature/);
  assert.doesNotMatch(out, /conflicts-cancel/);
});

test('the forge saying it merges: telling the author is offered as "anyway", knowing it', () => {
  const v = { ...view(null), settings: { delivery: { person: true } }, forgeMerge: { forge: 'GitHub', said: 'clean', at: 'x', disagreement: { kind: 'forge-clean', said: 'clean', message: 'GitHub says it merges' } } };
  const out = P.drawConflictCard(v);
  assert.match(out, /data-act="conflicts-tell" data-anyway="1"[^>]*GitHub says it merges: look there first">Tell Ana anyway</);
  const plain = P.drawConflictCard({ ...view(null), settings: { delivery: { person: true } } });
  assert.match(plain, /data-act="conflicts-tell" [^>]*>Tell Ana on Teams</);
  assert.doesNotMatch(plain, /data-anyway/);
});

test('a job stored by an older version, with no plan files, kinds, files or check, still draws', () => {
  assert.doesNotThrow(() => P.drawConflictCard(view({ state: 'PROPOSED', head: 'abc', plan: { cause: 'c' } })));
  assert.match(P.drawConflictCard(view({ state: 'PROPOSED', head: 'abc' })), /Resolve as proposed/);
  const resolved = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234' }));
  assert.match(resolved, /Push to feature/);
  assert.match(resolved, /no check command/);
});

test('a cancelled check is not a failure: the card offers to run it again, not to resolve again', () => {
  const out = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, check: { state: 'CANCELLED', output: '' } }));
  assert.match(out, /cancelled before it finished/);
  assert.match(out, /data-act="conflicts-recheck"[^>]*>Run the check again</);
  assert.doesNotMatch(out, /Resolve again so the check passes/);
  assert.match(out, /data-act="conflicts-push"/);
  const late = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, check: { state: 'TIMEOUT', output: '' } }));
  assert.match(late, /did not finish in time/);
  assert.match(late, /data-act="conflicts-recheck"/, 'a timeout can be run again too');
  assert.match(late, /Resolve again so the check passes/);
  const failed = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, check: { state: 'FAILED', output: 'boom' } }));
  assert.doesNotMatch(failed, /data-act="conflicts-recheck"/, 'a real failure is fixed by resolving, not by running it again');
});

test('while the check runs again the card says so, with Cancel', () => {
  const v = view({ state: 'RESOLVED', sha: 'abcdef1234', plan, checking: true });
  v.running = [{ kind: 'conflicts' }];
  const out = P.drawConflictCard(v);
  assert.match(out, /Running the check on merge commit abcdef1/);
  assert.match(out, /data-act="conflicts-cancel"/);
});

test('what a proposal loses from one side is shown beside the file, escaped', () => {
  const losing = { cause: 'c', summary: 's', files: [{ path: 'a.txt', approach: 'THEIRS', what: '', proposal: 'p', loses: 'the <retry> from the branch' }, { path: 'b.txt', approach: 'COMBINE', what: '', proposal: 'p', loses: '' }] };
  const out = P.drawConflictCard(view({ state: 'PROPOSED', head: 'abc', plan: losing }));
  assert.match(out, /class="cc-loses"><strong>Lost from one side:<\/strong> the &lt;retry&gt; from the branch</);
  assert.strictEqual((out.match(/cc-loses/g) || []).length, 1, 'nothing said for a file that keeps both');
});

test('a branch that moved: Resolve and Push are not offered as if they could work, and "Analyze again" is offered once', () => {
  const proposed = P.drawConflictCard(view({ state: 'PROPOSED', plan, head: 'aaa', moved: true }));
  assert.strictEqual(proposed.match(/data-act="conflicts-analyze"/g).length, 1);
  assert.match(proposed, /class="btn primary" data-act="conflicts-analyze"/);
  assert.match(proposed, /data-act="conflicts-resolve" disabled/);
  assert.match(proposed, /the proposal may no longer fit/);
  const resolved = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, head: 'aaa', moved: true, check: { state: 'FAILED', output: 'boom' } }));
  assert.strictEqual(resolved.match(/data-act="conflicts-analyze"/g).length, 1);
  assert.match(resolved, /data-act="conflicts-push" disabled/);
  assert.doesNotMatch(resolved, /data-act="conflicts-resolve"/, 'resolving again starts from the analysed branch: refused too');
  // Not moved: as before.
  const fine = P.drawConflictCard(view({ state: 'PROPOSED', plan, head: 'aaa' }));
  assert.match(fine, /class="btn primary" data-act="conflicts-resolve"/);
  assert.doesNotMatch(fine, /disabled/);
  // After a failed analysis the button is a second try.
  assert.match(P.drawConflictCard(view({ state: 'FAILED', step: 'analyze', error: 'interrupted' })), />Analyze again</);
});

test('redoing a file of a merge with a renumbering on it says the renumbering is undone', () => {
  const files = [{ path: 'a.txt', by: 'model', lines: null }];
  P.state.folds = { 'cc-a.txt:redo': true };
  try {
    const out = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, paths: ['a.txt'], files, renumbered: { merge: true, renames: [] } }));
    assert.match(out, /The renumbering on top is undone; renumber again after/);
    assert.doesNotMatch(P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, paths: ['a.txt'], files })), /renumbering on top/);
  } finally {
    P.state.folds = {};
  }
});

test('a resolved card heads with what pushing does, not "Does not merge" above "Resolved"', () => {
  const resolved = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, head: 'aaa', paths: ['a.txt'] }));
  assert.match(resolved, /Merges once pushed/);
  assert.match(resolved, /1 file conflicted with main — resolved here, not pushed yet/);
  assert.doesNotMatch(resolved, /Does not merge/);
  // Before a resolution the conflict is still the headline.
  assert.match(P.drawConflictCard(view({ state: 'PROPOSED', plan, head: 'aaa' })), /✗ Does not merge.*1 file conflict with main/);
});

test('the forge showing an older head (a lagging list or a force-push back) leaves Push up, with a word', () => {
  const resolved = P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, head: 'bbbbbbbbbb', behind: 'aaaaaaaaaa', paths: ['a.txt'] }));
  assert.match(resolved, /cc-behind[^>]*>The pull request shows feature at aaaaaaa, older than bbbbbbb/);
  assert.match(resolved, /Pushing puts the commits after aaaaaaa back on it/);
  assert.doesNotMatch(resolved, /data-act="conflicts-push" disabled/);
  assert.doesNotMatch(P.drawConflictCard(view({ state: 'RESOLVED', sha: 'abcdef1234', plan, head: 'bbb', paths: ['a.txt'] })), /cc-behind/);
});
