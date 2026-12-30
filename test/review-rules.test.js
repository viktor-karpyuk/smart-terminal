'use strict';

/*
 * The Code Reviewer's rules, each one held still. Most of them are here
 * because the app they were ported from got them wrong once, and the test
 * names say how.
 */

const test = require('node:test');
const assert = require('node:assert');
const R = require('../electron/review-rules');
const P = require('../electron/review-prompts');

const file = (path, added = 1, deleted = 0) => ({ path, added, deleted });

test('risk words are words, not substrings', () => {
  assert.equal(R.isRisky('src/auth/Session.kt'), true);
  assert.equal(R.isRisky('db/migrations/V12__x.sql'), true);
  assert.equal(R.isRisky('src/PaymentService.java'), true, 'camelCase is split');
  // The ones `contains` used to send to the expensive model.
  assert.equal(R.isRisky('src/Author.kt'), false);
  assert.equal(R.isRisky('ui/SyntaxHighlighter.ts'), false);
  assert.equal(R.isRisky('text/Acronym.kt'), false);
  assert.equal(R.isRisky('yarn.lock'), false);
  assert.equal(R.isRisky('package-lock.json'), false);
});

test('depth: risk beats size, size decides the rest', () => {
  assert.equal(R.plan([file('db/migration/V1.sql', 2)], null, null).depth, 'HEAVY');
  assert.equal(R.plan([file('a.ts', 10), file('b.ts', 10)], null, null).depth, 'LIGHT');
  assert.equal(R.plan(Array.from({ length: 15 }, (_, i) => file(`f${i}.ts`)), null, null).depth, 'HEAVY');
  assert.equal(R.plan([file('a.ts', 700)], null, null).depth, 'HEAVY');
  assert.equal(R.plan([file('a.ts', 50), file('b.ts', 50), file('c.ts', 10), file('d.ts', 1)], null, null).depth, 'INTERMEDIATE');
  assert.equal(R.plan([], null, null).depth, 'INTERMEDIATE');
});

test('kind: by the weight of what was touched', () => {
  assert.equal(R.plan([file('src/App.tsx', 100)], null, null).kind, 'FRONTEND_WEB');
  assert.equal(R.plan([file('src/Api.kt', 100)], null, null).kind, 'BACKEND');
  assert.equal(R.plan([file('src/Api.kt', 50), file('web/App.tsx', 50)], null, null).kind, 'FULLSTACK');
  assert.equal(R.plan([file('ios/App.swift', 50), file('src/Api.kt', 10)], null, null).kind, 'MOBILE');
  // build.gradle is every JVM project, not a hint of mobile.
  assert.equal(R.plan([file('build.gradle', 5), file('src/Main.kt', 20)], null, null).kind, 'BACKEND');
  assert.equal(R.plan([file('README.md', 5)], null, null).kind, 'GENERIC');
});

test('a profile set by hand is kept, and automatic says why', () => {
  const hand = R.plan([file('a.ts')], 'HEAVY', 'BACKEND');
  assert.deepEqual([hand.depth, hand.kind, hand.reason], ['HEAVY', 'BACKEND', 'profile set by hand']);
  assert.match(R.plan([file('src/auth/x.ts')], null, null).reason, /^auto: depth deep \(touches 1 sensitive file/);
});

test('every depth denies writing and the network, and allows more git as it deepens', () => {
  assert.deepEqual(R.REVIEW_DENIED, ['Edit', 'Write', 'WebFetch', 'WebSearch', 'Bash(git *--output*)', 'Bash(git grep *)']);
  // Neither of these is read-only: grep -O runs a command, --output writes a file.
  for (const depth of Object.values(R.DEPTHS)) assert.ok(!depth.tools.includes('Bash(git grep *)'));
  assert.ok(!R.DEPTHS.LIGHT.tools.includes('Bash(git log *)'));
  assert.ok(R.DEPTHS.HEAVY.tools.includes('Bash(git blame *)'));
  for (const depth of Object.values(R.DEPTHS)) assert.ok(!depth.tools.some((tool) => /Edit|Write|push/.test(tool)));
  assert.ok(R.FIX_DENIED.includes('Bash(git push*)') && R.FIX_DENIED.includes('Bash(git commit*)'));
});

/*
 * The workshop's origin is the person's own clone, so its path is one allowed
 * `git remote get-url` away — and `git -C <that path> reset` reaches into the
 * working copy the workshop exists to keep out of. These three are how git is
 * pointed somewhere other than where it is running, and a fix never needs any
 * of them.
 */
test('a fix cannot point git at another repository', () => {
  for (const flag of ['Bash(git -C *)', 'Bash(git --git-dir*)', 'Bash(git --work-tree*)']) {
    assert.ok(R.FIX_DENIED.includes(flag), `${flag} is how a fix reaches out of the workshop`);
  }
});

/*
 * Prefix patterns, so a pattern that carries a trailing space only denies the
 * form with an argument: `git push` on its own, and `git reset --keep`, both
 * walked past the old list.
 */
test('the denials are not written so that the bare command slips past', () => {
  for (const denied of R.FIX_DENIED) {
    if (!denied.startsWith('Bash(git ')) continue;
    const verb = denied.slice('Bash(git '.length).replace(/\*?\)$/, '');
    if (verb.endsWith(' ')) continue; // deliberately argument-only, like -C
    assert.ok(!verb.endsWith(' '), `${denied} would let the bare command through`);
  }
  assert.ok(R.FIX_DENIED.includes('Bash(git reset*)'), 'reset --keep and reset --merge lose a fix just as well as --hard');
});

test('numstat resolves renames to the path that exists now', () => {
  assert.equal(R.resolveRenamed('src/{old => new}/File.kt'), 'src/new/File.kt');
  assert.equal(R.resolveRenamed('src/{ => sub}/File.kt'), 'src/sub/File.kt');
  assert.equal(R.resolveRenamed('old.kt => new.kt'), 'new.kt');
  assert.deepEqual(R.parseNumstat('3\t1\ta.ts\n-\t-\timg.png\n'), [file('a.ts', 3, 1), { path: 'img.png', added: 0, deleted: 0 }]);
});

test('scope: full the first time, forced, on the same commit, and after rewritten history', async () => {
  const yes = async () => true;
  const no = async () => false;
  const previous = { id: 'r1', headSha: 'aaa' };
  assert.equal((await R.decideScope({ previous: null, headSha: 'bbb', isAncestor: yes })).reason, 'FIRST_REVIEW');
  assert.equal((await R.decideScope({ previous, headSha: 'bbb', forceFull: true, isAncestor: yes })).reason, 'FORCED');
  assert.equal((await R.decideScope({ previous, headSha: 'aaa', isAncestor: yes })).reason, 'SAME_COMMIT');
  assert.equal((await R.decideScope({ previous, headSha: 'bbb', isAncestor: no })).reason, 'REWRITTEN_HISTORY');
  // A git error is a doubt, and a doubt reviews everything.
  const broken = async () => { throw new Error('bad object'); };
  assert.equal((await R.decideScope({ previous, headSha: 'bbb', isAncestor: broken })).scope, 'FULL');
  assert.deepEqual(await R.decideScope({ previous, headSha: 'bbb', isAncestor: yes }), { scope: 'INCREMENTAL', reason: 'NEW_COMMITS', sinceSha: 'aaa', previousReviewId: 'r1' });
});

test('findings are read defensively', () => {
  const raw = '```json\n' + JSON.stringify({
    summary: 'S',
    findings: [
      { file: 'a.ts', line: 3, severity: 'major', category: 'BUG', title: 'T', body: 'B', suggestion: '' },
      { file: '', severity: 'major', title: 'no file' },
      { file: 'b.ts', line: null, severity: 'weird', category: 'NOPE', title: 'T2', body: 'B2' },
    ],
  }) + '\n```';
  const parsed = R.parseFindings(raw);
  assert.equal(parsed.summary, 'S');
  assert.equal(parsed.findings.length, 2, 'a finding with no file cannot be anchored and is dropped');
  assert.deepEqual(parsed.findings[0], { filePath: 'a.ts', lineNo: 3, severity: 'major', category: 'BUG', title: 'T', body: 'B', suggestion: null });
  assert.equal(parsed.findings[1].severity, 'minor');
  assert.equal(parsed.findings[1].category, null, 'an unknown category is not invented');
  assert.deepEqual(R.parseFindings('not json'), { summary: '', findings: [] });
  assert.equal(R.parseFindings({ summary: 'obj', findings: [] }).summary, 'obj', 'structured output arrives as an object');
});

test('carried rulings: only ids that were sent, unknown verdicts stay open, the forgotten are carried', () => {
  const ids = new Set(['f1', 'f2', 'f3']);
  const rulings = R.parseCarried({ carried: [
    { id: 'f1', verdict: 'FIXED', evidence: 'e' },
    { id: 'zz', verdict: 'FIXED', evidence: 'invented' },
    { id: 'f2', verdict: 'MAYBE', evidence: 'x', line: '12' },
    { id: 'f1', verdict: 'OBSOLETE', evidence: 'dup' },
  ] }, ids);
  assert.deepEqual(rulings.map((r) => [r.id, r.verdict, r.line]), [['f1', 'FIXED', null], ['f2', 'STILL_OPEN', 12]]);
  const plan = R.carryPlan([{ id: 'f1' }, { id: 'f2' }, { id: 'f3' }], rulings);
  assert.deepEqual(plan.map((step) => [step.finding.id, step.verdict]), [['f1', 'FIXED'], ['f2', 'STILL_OPEN'], ['f3', 'STILL_OPEN']]);
});

test('verification ignores ids it did not send and reads unknown verdicts as unresolved', () => {
  const parsed = R.parseResolution({ summary: 's', mergeable: true, items: [{ id: 'a', resolution: 'resolved', evidence: 'x' }, { id: 'b', resolution: '??' }, { id: 'nope', resolution: 'RESOLVED' }] }, new Set(['a', 'b']));
  assert.deepEqual(parsed.items.map((i) => [i.id, i.resolution]), [['a', 'RESOLVED'], ['b', 'UNRESOLVED']]);
  assert.equal(parsed.mergeable, true);
});

test('what a finding is waiting for', () => {
  const published = { publishedId: 'c1' };
  assert.equal(R.settled({}), false);
  assert.equal(R.settled(published), true);
  assert.equal(R.settled({ dismissedAt: 'x' }), true);
  assert.equal(R.needsVerdict(published), true);
  assert.equal(R.needsVerdict({ ...published, resolution: 'PARTIAL' }), true);
  assert.equal(R.needsVerdict({ ...published, resolution: 'WONT_FIX' }), false);
  assert.equal(R.needsVerdict({ ...published, closedAt: 'x' }), false);
  assert.equal(R.closed({ ...published, resolution: 'RESOLVED' }), true);
  assert.equal(R.closed({ resolution: 'RESOLVED' }), false, 'resolved but never published is not closed');
});

test('the merge gate, in order', () => {
  const base = { prHeadSha: 'new', reviewHeadSha: 'old', hasReview: true, pendingFindings: 0, pendingNotes: 0, pendingReplies: 0, published: 0, notResolved: 0, notVerified: 0 };
  assert.match(R.mergeBlocker({ ...base, prHeadSha: null }), /not loaded/);
  assert.match(R.mergeBlocker({ ...base, hasReview: false }), /not been reviewed/);
  assert.match(R.mergeBlocker({ ...base, pendingFindings: 2 }), /2 finding/);
  assert.match(R.mergeBlocker({ ...base, pendingNotes: 1 }), /note/);
  assert.match(R.mergeBlocker({ ...base, pendingReplies: 1 }), /repl/);
  assert.match(R.mergeBlocker({ ...base, published: 1, reviewHeadSha: 'new' }), /No new commits/);
  // Every comment already verified settled at this head: no commit is owed either.
  assert.equal(R.mergeBlocker({ ...base, published: 1, stillOpen: 0, reviewHeadSha: 'new' }), null);
  assert.match(R.mergeBlocker({ ...base, published: 2, stillOpen: 1, reviewHeadSha: 'new' }), /No new commits/);
  // A review that published nothing asked for nothing: no commit is owed.
  assert.equal(R.mergeBlocker({ ...base, published: 0, reviewHeadSha: 'new' }), null);
  assert.match(R.mergeBlocker({ ...base, published: 1, notResolved: 1 }), /not resolved/);
  assert.match(R.mergeBlocker({ ...base, published: 1, notVerified: 1 }), /not verified/);
  assert.equal(R.mergeBlocker({ ...base, published: 1 }), null);
});

test('readiness counts closed items as done, and never shows 99.6% as 100', () => {
  const pr = { headSha: 'h2', state: 'OPEN' };
  const review = { headSha: 'h1' };
  const allFixed = R.readiness({ pr, review: { headSha: 'h2' }, threads: [], findings: [{ publishedId: 'c', filePath: 'a.ts', closedAt: 'x' }], finalPassDone: false, finalPassBlockers: 0 });
  assert.ok(allFixed.percent > 0, 'fixing everything must not read 0%');
  const done = R.readiness({ pr, review, threads: [], findings: [{ publishedId: 'c', filePath: 'a.ts', resolution: 'RESOLVED' }], finalPassDone: true, finalPassBlockers: 0 });
  assert.equal(done.percent, 100);
  const blocked = R.readiness({ pr, review, threads: [], findings: [], finalPassDone: true, finalPassBlockers: 2 });
  assert.equal(blocked.percent, 0);
  assert.equal(R.readiness({ pr: null, review, threads: [], findings: [] }).percent, 0);
  assert.equal(R.readiness({ pr: { state: 'MERGED' }, review, threads: [], findings: [] }).percent, 100);
});

test('board flags: nothing claims work on a closed PR, and the ball is yours when they replied', () => {
  const open = { state: 'OPEN', headSha: 'h2' };
  assert.deepEqual(R.prFlags(open, {}), ['UNREVIEWED']);
  assert.deepEqual(R.prFlags(open, { reviewing: true }), ['REVIEWING']);
  assert.deepEqual(R.prFlags(open, { reviewedSha: 'h1' }), ['STALE']);
  assert.deepEqual(R.prFlags(open, { reviewedSha: 'h2', toPublish: true, publishedCount: 1, findingCount: 3 }), ['PARTIAL']);
  assert.deepEqual(R.prFlags(open, { reviewedSha: 'h2', unresolved: 1 }), ['AWAITING_THEM']);
  assert.deepEqual(R.prFlags(open, { reviewedSha: 'h2', unresolved: 1, replied: true }), ['REPLIED', 'TO_VERIFY']);
  assert.deepEqual(R.prFlags(open, { reviewedSha: 'h1', unresolved: 1 }), ['STALE', 'AWAITING_THEM', 'TO_VERIFY']);
  assert.deepEqual(R.prFlags({ state: 'MERGED', headSha: 'h' }, { toPublish: true, replied: true }), ['MERGED']);
  assert.equal(R.rowRank(['MERGED']), 3);
  assert.equal(R.rowRank(['TO_PUBLISH', 'REVIEWING']), 0);
  // It used to be 1, a band of its own — which is how pressing Review took the
  // pull request out of the list you pressed it in. See the test below.
  assert.equal(R.rowRank(['REVIEWING']), 0);
});

test('conversation: states and their order', () => {
  const findings = [
    { id: 'a', publishedId: 'c1', filePath: 'a.ts', title: 'A', body: 'a' },
    { id: 'b', publishedId: 'c2', filePath: 'b.ts', title: 'B', body: 'b' },
    { id: 'c', filePath: 'c.ts', title: 'C', body: 'c' },
    { id: 'd', publishedId: 'c4', filePath: 'd.ts', title: 'D', body: 'd', resolution: 'UNRESOLVED' },
    { id: 'e', publishedId: 'c5', filePath: 'e.ts', title: 'E', body: 'e', dismissedAt: 'x' },
  ];
  const comments = [
    { commentId: 'c1', author: 'me', body: 'A', ours: true, createdOn: '2026-01-01' },
    { commentId: 'r1', author: 'them', body: 'no', ours: false, createdOn: '2026-01-02', parentId: 'c1' },
    { commentId: 'c2', author: 'me', body: 'B', ours: true, createdOn: '2026-01-01' },
    { commentId: 'r2', author: 'them', body: 'done', ours: false, createdOn: '2026-01-02', parentId: 'c2' },
  ];
  const replies = [{ id: 'd2', theirCommentId: 'r2', body: 'drafted', status: 'DRAFTED' }];
  const threads = R.buildConversation({ findings, comments, replies, today: new Date('2026-01-10') });
  assert.deepEqual(threads.map((t) => [t.findingId, t.state]), [['a', 'NEEDS_ANSWER'], ['b', 'DRAFT_READY'], ['d', 'NOT_FIXED'], ['c', 'UNPUBLISHED'], ['e', 'OK']]);
  assert.equal(threads.find((t) => t.findingId === 'd').waitingDays, null, 'no comment of ours stored: nothing to wait from');
  assert.equal(threads.find((t) => t.findingId === 'a').entries.length, 1);
});

test('a reply is detected under any of our comments, and never under our own replies to ourselves', () => {
  const thread = [
    { commentId: '1', author: 'me', body: 'finding', ours: true },
    { commentId: '2', author: 'dev', body: 'fixed', ours: false, parentId: '1' },
    { commentId: '3', author: 'me', body: 'thanks', ours: true, parentId: '2' },
    { commentId: '4', author: 'dev', body: 'np', ours: false, parentId: '3' },
    { commentId: '5', author: 'dev', body: 'unrelated', ours: false },
    { commentId: '6', author: 'x', body: 'to someone else', ours: false, parentId: '5' },
  ];
  assert.deepEqual(R.repliesToUs(thread, new Set()).map((r) => r.theirCommentId), ['2', '4']);
  assert.deepEqual(R.repliesToUs([], new Set(['1'])), []);
});

test('requests from others: not ours, not our published findings, not by our own name', () => {
  const comments = [
    { commentId: 'x1', author: 'Ana', body: 'please rename', ours: false, createdOn: '2026-01-02' },
    { commentId: 'x2', author: 'Me Myself', body: 'self', ours: false, createdOn: '2026-01-02' },
    { commentId: 'p1', author: 'bot', body: 'finding', ours: false, createdOn: '2026-01-01' },
    { commentId: 'x3', author: 'Ana', body: 'deleted', ours: false, deleted: true },
  ];
  const requests = R.foreignRequests({ findings: [{ id: 'f', publishedId: 'p1' }, { id: 'g', publishedId: 'x1', askedBy: 'Ana' }], comments, ourName: 'me myself' });
  assert.deepEqual(requests.map((r) => [r.commentId, r.adoptedFindingId]), [['x1', 'g']]);
});

test('readiness: a request from somebody else weighs what one of ours does, and counts once', () => {
  const pr = { state: 'OPEN', headSha: 'h' };
  const review = { headSha: 'h' };
  const base = { pr, review, threads: [], finalPassDone: true, finalPassBlockers: 0 };
  const adopted = { id: 'g', publishedId: 'x1', askedBy: 'Ana', filePath: 'a.ts' };
  const open = R.readiness({ ...base, findings: [adopted], foreign: [{ author: 'Ana', filePath: 'src/a.ts', lineNo: 3, closed: false }] });
  assert.deepEqual(open.items.map((item) => item.key), ['foreign', 'finalPass']);
  assert.equal(open.percent, 57);
  const done = R.readiness({ ...base, findings: [adopted], foreign: [{ author: 'Ana', filePath: 'src/a.ts', closed: true }] });
  assert.equal(done.percent, 100);
  const requests = R.foreignRequests({ findings: [{ ...adopted, closedAt: 'x' }], comments: [{ commentId: 'x1', author: 'Ana', body: 'b', ours: false, createdOn: '1' }], ourName: '' });
  assert.equal(requests[0].closed, true);
});

test('verification is worth a run only when something changed, and always when someone answered', () => {
  const pr = { state: 'OPEN', headSha: 'h2' };
  const findings = [{ publishedId: 'c' }];
  const done = { status: 'DONE', headSha: 'h1' };
  assert.equal(R.verificationNeed({ pr, review: null, findings }).needed, false);
  assert.equal(R.verificationNeed({ pr, review: done, findings: [] }).needed, false);
  assert.equal(R.verificationNeed({ pr, review: done, findings }).needed, true);
  assert.equal(R.verificationNeed({ pr: { ...pr, headSha: 'h1' }, review: done, findings }).why, 'no new commits');
  assert.equal(R.verificationNeed({ pr, review: { ...done, resolutionHead: 'h2' }, findings }).why, 'already verified on this commit');
  assert.equal(R.verificationNeed({ pr: { ...pr, headSha: 'h1' }, review: done, findings, repliesPending: 1 }).becauseOfReplies, true);
  assert.equal(R.verificationNeed({ pr: { ...pr, state: 'MERGED' }, review: done, findings }).needed, false);
});

test('diff numbering: new side for anchors, nothing numbered before a hunk', () => {
  const lines = R.parseDiff('diff --git a/x b/x\nBinary files differ\n@@ -10,3 +10,4 @@ fn\n ctx\n-old\n+new\n+more\n\\ No newline at end of file\n');
  assert.deepEqual(lines.slice(0, 2).map((l) => [l.kind, l.newNo]), [['META', null], ['META', null]]);
  assert.deepEqual(lines.slice(3).map((l) => [l.kind, l.oldNo, l.newNo]), [['CONTEXT', 10, 10], ['REMOVED', 11, null], ['ADDED', null, 11], ['ADDED', null, 12]]);
});

test('skip rules for the automatic sweep', () => {
  const repo = { skipDrafts: true, skipTitles: 'DO NOT MERGE, wip', skipAuthors: 'Bot', onlyTargets: 'main,develop' };
  const pr = { title: 'Feature', author: 'ana', targetBranch: 'main', isDraft: false };
  assert.equal(R.skipReason(repo, pr), null);
  assert.equal(R.skipReason(repo, { ...pr, isDraft: true }), 'draft');
  assert.match(R.skipReason(repo, { ...pr, title: '[WIP] thing' }), /wip/);
  assert.match(R.skipReason(repo, { ...pr, author: 'bot' }), /skipped/);
  assert.match(R.skipReason(repo, { ...pr, targetBranch: 'release' }), /release/);
});

test('what is published: the fix notice always says the commit is not on the branch', () => {
  const finding = { title: 'Null check', severity: 'major', filePath: 'a.ts', lineNo: 4, category: 'BUG', body: 'b', suggestion: 'do x' };
  assert.match(R.fixReply(finding, 'Added the check', 'abcdef1234', 'español'), /Arreglado[\s\S]*abcdef1[\s\S]*Todavía no está en la rama/);
  assert.match(R.fixReply(finding, '', 'abcdef1234', 'English'), /Fixed\*\*\n\nNull check[\s\S]*Not on the branch yet/);
  assert.match(R.fixReplyStandalone(finding, 's', 'abcdef1234', 'es'), /^\*\*Null check\*\*/);
  assert.match(R.fixCommitMessage(finding, 'sum'), /^fix: Null check\n\nsum\n\nHallazgo major en a\.ts:4\n/);
  assert.equal(R.findingComment(finding, 'español'), '_bug_ · **Null check**\n\nb\n\n**Cómo se resolvería**\n\ndo x');
  assert.match(R.renderMarkdown('', [finding], 'español'), /Encontré 1 problema:\n\n1\. \*\*Null check\*\* _\(major · bug\)_\n\n`a\.ts:4`/);
  assert.match(R.renderMarkdown('', [], 'English'), /No findings/);
});

test('fetch advice for the HTTPS remote Bitbucket stopped accepting', () => {
  assert.match(R.fetchAdvice('remote: CHANGE-3222 App passwords', { localPath: '/r', owner: 'o', slug: 's' }), /git@bitbucket\.org:o\/s\.git/);
  assert.equal(R.fetchAdvice('fatal: other', {}), '');
});

test('prompts carry the range, the depth and the rules, and schemas are strict about what matters', () => {
  const pr = { title: 'T', author: 'A', sourceBranch: 'feat', targetBranch: 'main', headSha: 'h' };
  const full = P.reviewPrompt({ pr, language: 'English', depth: 'LIGHT', kind: 'BACKEND', existing: [{ author: 'x', body: 'said\nthis', inlinePath: 'a.ts', inlineLine: 3 }], guidelines: [{ name: 'G', content: 'rule', repoId: 'r' }] });
  assert.match(full, /Rango del diff: origin\/main\.\.\.origin\/feat/);
  assert.match(full, /PROFUNDIDAD: LIVIANA/);
  assert.match(full, /TIPO DE PROYECTO: BACKEND/);
  assert.match(full, /- x \[a\.ts:3\]: said this/);
  assert.match(full, /### G \(este repositorio\)/);
  assert.match(full, /2-4 oraciones en English/);
  const inc = P.incrementalPrompt({ pr, language: 'es', depth: 'HEAVY', kind: 'GENERIC', sinceSha: 's', carried: [{ id: 'f1', filePath: 'a.ts', lineNo: 1, severity: 'minor', title: 't', body: 'b', publishedId: 'c' }] });
  assert.match(inc, /Commits nuevos a revisar: s\.\.h/);
  assert.match(inc, /- id: f1[\s\S]*ya publicado/);
  assert.deepEqual(P.INCREMENTAL_SCHEMA.required, ['summary', 'findings', 'carried']);
  const big = P.guidelinesSection([{ name: 'a', content: 'x'.repeat(P.MAX_GUIDELINES_CHARS + 10) }, { name: 'b', content: 'y' }]);
  assert.match(big, /Se recortaron 2 documento/);
  const { items, thread } = P.resolutionItems([{ id: 'f1', publishedId: 'c1', filePath: 'a.ts', lineNo: 2, severity: 'major', title: 'T', body: 'B' }], [
    { commentId: 'r', author: 'dev', body: 'no aplica', ours: false, parentId: 'c1' },
    { commentId: 'z', author: 'pm', body: 'loose', ours: false },
  ]);
  assert.match(items, /id=f1 \[a\.ts:2\] \(major\) T: B\n    ↳ RESPUESTA de dev: no aplica/);
  assert.match(thread, /OTROS COMENTARIOS DEL HILO[\s\S]*pm: loose/);
  assert.match(P.fixPrompt({ finding: { filePath: 'a.ts', lineNo: 1, severity: 'major', title: 't', body: 'b', askedBy: 'Ana' }, prTitle: 'T', branch: 'feat', language: 'es' }), /Lo pidió: Ana[\s\S]*No hagas commit ni push/);
});

test('a failed read is said in words a person can act on', () => {
  assert.match(R.readableError('[billing-ms · vkarp/billing-ms] HTTP 404 — {"type":"error"}'), /^Not found: the repository does not exist, or the token cannot see it\.$/);
  assert.equal(R.readableError('[x] HTTP 404 — {}\nWhy: The repository is there, but its pull requests are turned off: enable them in its Settings → Units.'), 'Not found — The repository is there, but its pull requests are turned off: enable them in its Settings → Units.', 'the reason the forge gave for a 404, when it was asked');
  assert.match(R.readableError('[x] HTTP 401 after 10 attempts — nope'), /rate-limits, so retry before replacing the token/);
  assert.match(R.readableError('[x] HTTP 401 — bad token\n\nThe token was refused'), /wrong, expired or revoked/);
  assert.match(R.readableError('[x] HTTP 403 — API rate limit exceeded'), /Rate limited/);
  assert.match(R.readableError('[x] HTTP 403 — forbidden'), /not allowed/);
  assert.match(R.readableError('[x] HTTP 502 — bad gateway'), /HTTP 502\)\. Usually temporary/);
  assert.match(R.readableError('[x] fetch failed'), /Could not reach/);
  assert.equal(R.readableError('[repo] something odd\nstack'), 'something odd');
});

test('the next step on a PR, in the order people are waiting', () => {
  const pr = { state: 'OPEN', headSha: 'h2' };
  const review = { headSha: 'h2' };
  const step = (extra) => R.nextStep({ pr, review, ...extra });
  assert.equal(R.nextStep({ pr: null }).action, 'load');
  assert.equal(R.nextStep({ pr: { state: 'MERGED' } }).kind, 'done');
  assert.equal(step({ running: [{ kind: 'review' }] }).kind, 'wait');
  assert.equal(R.nextStep({ pr, review: null }).action, 'run-review');
  assert.equal(step({ findings: [{ id: 'a' }, { id: 'b', askedBy: 'Ana' }], notes: [{}] }).title, 'Publish 2 findings', 'an adopted request is not ours to publish');
  assert.equal(step({ findings: [{ publishedId: 'c' }], threads: [{ state: 'DRAFT_READY' }] }).action, 'tab-conversation');
  assert.equal(R.nextStep({ pr, review: { headSha: 'h1' }, findings: [{ publishedId: 'c' }] }).action, 'verify');
  assert.equal(R.nextStep({ pr, review: { headSha: 'h1' }, findings: [] }).title, 'Review what is new');
  assert.equal(step({ findings: [{ publishedId: 'c' }] }).title, 'Waiting for the author');
  assert.equal(step({ findings: [{ publishedId: 'c', resolution: 'RESOLVED' }] }).action, 'final-pass');
  assert.equal(step({ finalPassDone: true, finalPassBlockers: 2 }).kind, 'warn');
  assert.equal(step({ finalPassDone: true, mergeBlocker: 'x' }).title, 'Almost ready to merge');
  assert.equal(step({ finalPassDone: true }).title, 'Ready to merge');
});

test('a forge time with its zone trimmed off is UTC', () => {
  const now = new Date('2026-09-14T17:30:00Z');
  assert.equal(R.daysBetween('2026-09-10 17:40', now), 3, 'not shifted by the local zone');
  assert.equal(R.daysBetween('2026-09-11T17:30:00Z', now), 3);
});

test('a finding already on the PR is recognised, whoever published it', () => {
  const finding = { title: 'Null check', filePath: 'src/a.ts', lineNo: 12 };
  const comments = [
    { commentId: '1', body: '_bug_ · **Null check**\n\nbody', inlinePath: 'src/other.ts', inlineLine: 12 },
    { commentId: '2', body: 'I agree about **Null check**', inlinePath: 'src/a.ts', inlineLine: 12, parentId: '9' },
    { commentId: '3', body: '_bug_ · **Null check**\n\nbody', inlinePath: 'src/a.ts', inlineLine: 14, deleted: true },
    { commentId: '4', body: '_bug_ · **Null check**\n\nbody', inlinePath: 'src/a.ts', inlineLine: 15 },
  ];
  assert.equal(R.matchPublished(finding, comments).commentId, '4', 'same file and title; a re-anchored line is still the comment');
  assert.equal(R.matchPublished({ ...finding, title: 'Other' }, comments), null);
  const wholeFile = { title: 'Naming', filePath: 'src/a.ts', lineNo: null };
  assert.equal(R.matchPublished(wholeFile, [{ commentId: '5', body: '`src/a.ts`\n\n_diseño_ · **Naming**\n\nx', inlinePath: null }]).commentId, '5');
  assert.equal(R.matchPublished(finding, [{ commentId: '6', body: '`src/a.ts`\n\n**Null check**', inlinePath: null }]), null, 'a finding with a line is not a general comment');
});

// ---------------------------------------------------------------- a comment argued away

/*
 * The case this exists for: the reviewer said something, the author answered
 * "no, and here is why", and the answer is right. That comment is finished —
 * it waits for no change in the code — and a review whose published comments
 * can only be closed by a fix is one that never reaches 100% and so never
 * means anything.
 */
const settled = (extra = {}) => ({ publishedId: 'c1', filePath: 'src/a.ts', lineNo: 4, resolution: 'WONT_FIX', resolutionBy: 'YOU', closedAt: '2026-09-22T10:00:00.000Z', ...extra });
const openOne = (extra = {}) => ({ publishedId: 'c2', filePath: 'src/b.ts', lineNo: 9, ...extra });

test('settling a comment the author argued away raises the readiness', () => {
  const pr = { state: 'OPEN', headSha: 'h1' };
  const review = { headSha: 'h1' };
  const base = { pr, review, threads: [], finalPassDone: true, finalPassBlockers: 0 };

  const before = R.readiness({ ...base, findings: [openOne(), openOne({ publishedId: 'c3' })] });
  const after = R.readiness({ ...base, findings: [settled({ publishedId: 'c2' }), openOne({ publishedId: 'c3' })] });
  assert.ok(after.percent > before.percent, `${after.percent}% should be above ${before.percent}%`);

  const all = R.readiness({ ...base, findings: [settled(), settled({ publishedId: 'c3' })] });
  assert.strictEqual(all.percent, 100, 'every comment answered, one way or the other, is a finished review');
});

test('a settled comment is not sent to be verified again', () => {
  assert.strictEqual(R.needsVerdict(openOne()), true);
  assert.strictEqual(R.needsVerdict(settled()), false, 'the person already decided; a run must not overwrite them');
  assert.strictEqual(R.closed(settled()), true);
  assert.strictEqual(R.openForCarry(settled()), false, 'and it is not carried into the next review');
});

// ---------------------------------------------------------------- a run does not move the row

/*
 * Pressing Review used to take the pull request out of the list you pressed it
 * in. The first review drops the "not reviewed" flag, and with nothing else
 * claiming the row it fell to a band called "In progress" — so the one pull
 * request you had just set to work on left "Needs you" and appeared somewhere
 * you were not looking. Work this app is doing on your say-so is still yours.
 */
test('a pull request being reviewed stays where the work is', () => {
  const pr = { state: 'OPEN', headSha: 'h1' };

  const idle = R.prFlags(pr, { reviewedSha: null });
  assert.ok(idle.includes('UNREVIEWED'));
  assert.strictEqual(R.rowRank(idle), 0, 'not reviewed is yours to do');

  const running = R.prFlags(pr, { reviewedSha: null, reviewing: true });
  assert.ok(running.includes('REVIEWING'));
  assert.strictEqual(R.rowRank(running), 0, 'and it does not move while the review runs');

  const fixing = R.prFlags(pr, { reviewedSha: 'h1', fixing: true });
  assert.strictEqual(R.rowRank(fixing), 0);
});

test('a run on somebody else’s waiting pull request is still work of yours', () => {
  const pr = { state: 'OPEN', headSha: 'h1' };
  // Published comments, nothing of ours pending: it was waiting on them.
  const waiting = R.prFlags(pr, { reviewedSha: 'h1', unresolved: 2 });
  assert.strictEqual(R.rowRank(waiting), 2);
  const swept = R.prFlags(pr, { reviewedSha: 'h1', unresolved: 2, reviewing: true });
  assert.strictEqual(R.rowRank(swept), 0, 'while a review runs on it, it is in front of you');
});

test('a closed pull request is last, run or no run', () => {
  assert.strictEqual(R.rowRank(R.prFlags({ state: 'MERGED' }, {})), 3);
  assert.strictEqual(R.rowRank(R.prFlags({ state: 'DECLINED' }, { reviewing: true })), 3);
});

test('an author\'s answer in a thread verified as fixed holds up neither the readiness nor the next step', () => {
  const pr = { headSha: 'h2', state: 'OPEN' };
  const review = { headSha: 'h1' };
  const findings = [{ publishedId: 'c', filePath: 'a.ts', resolution: 'RESOLVED' }];
  const fixed = [{ state: 'NEEDS_ANSWER', resolution: 'RESOLVED' }];
  const done = R.readiness({ pr, review, threads: fixed, findings, finalPassDone: true, finalPassBlockers: 0 });
  assert.equal(done.percent, 100);
  assert.ok(!done.items.some((item) => item.key === 'replies'));
  assert.notEqual(R.nextStep({ pr, review, findings, threads: fixed, finalPassDone: true }).action, 'tab-conversation');
  // Still open, or ruled not fixed: the answer is wanted.
  for (const resolution of [null, 'UNRESOLVED', 'PARTIAL']) {
    const open = [{ state: 'NEEDS_ANSWER', resolution }];
    assert.ok(R.readiness({ pr, review, threads: open, findings, finalPassDone: true, finalPassBlockers: 0 }).items.some((item) => item.key === 'replies'), String(resolution));
    assert.equal(R.nextStep({ pr, review, findings, threads: open, finalPassDone: true }).action, 'tab-conversation');
  }
});

test('a branch that does not merge is not ready, is the next step, and blocks the merge', () => {
  const pr = { headSha: 'h2', state: 'OPEN', targetBranch: 'develop', conflicts: ['a.ts', 'b.ts'] };
  const review = { headSha: 'h1' };
  const findings = [{ publishedId: 'c', filePath: 'a.ts', resolution: 'RESOLVED' }];
  const ready = R.readiness({ pr, review, threads: [], findings, finalPassDone: true, finalPassBlockers: 0 });
  assert.ok(ready.percent < 100);
  assert.deepEqual(ready.items.filter((item) => item.key === 'conflicts').map((item) => [item.done, item.detail]), [[false, '2 in conflict']]);
  const step = R.nextStep({ pr, review, findings, threads: [], finalPassDone: true });
  assert.equal(step.action, 'conflicts-open');
  assert.match(step.title, /2 files in conflict with develop/);
  assert.match(R.mergeBlocker({ ...R.mergeCounts({ pr, review, findings, notes: [], replies: [] }), hasReview: true }), /2 file\(s\) conflict with develop/);
  // Clean, or not known: nothing about conflicts anywhere.
  for (const conflicts of [[], null]) {
    const calm = { ...pr, conflicts };
    assert.ok(!R.readiness({ pr: calm, review, threads: [], findings, finalPassDone: true, finalPassBlockers: 0 }).items.some((item) => item.key === 'conflicts'));
    assert.notEqual(R.nextStep({ pr: calm, review, findings, threads: [], finalPassDone: true }).action, 'conflicts-open');
  }
});

test('a run whose every git command was refused read nothing, and says so', () => {
  assert.equal(R.gitRefused({ bashUses: 0, denials: [] }), null, 'no shell at all is a different question');
  assert.equal(R.gitRefused({ bashUses: 3, denials: ['Bash(git fetch; git diff)'] }), null, 'some got through');
  assert.match(R.gitRefused({ bashUses: 2, denials: ['Bash(git fetch -q origin 2>&1 | tail -2; git diff --stat a...b)', 'Bash(git -C /x diff --stat a...b)'] }), /Every git command it tried was refused \(2\)/);
});

test('a recheck answer is read carefully: anything unclear keeps the finding', () => {
  assert.deepEqual(R.parseRecheck({ verdict: 'FIXED', evidence: 'renamed to V0669', commit: 'ABC1234' }), { verdict: 'FIXED', evidence: 'renamed to V0669', commit: 'abc1234' });
  assert.equal(R.parseRecheck({ verdict: 'FIXED', evidence: 'e', commit: 'the last one' }).commit, null, 'only a sha is a commit');
  assert.equal(R.parseRecheck({ verdict: 'maybe' }).verdict, 'STILL');
  assert.equal(R.parseRecheck('not json').verdict, 'STILL');
  assert.equal(R.parseRecheck('```json\n{"verdict":"NOT_APPLICABLE","evidence":"gone"}\n```').verdict, 'NOT_APPLICABLE');
});

test('a branch or a title names its task the way teams write them', () => {
  assert.equal(R.taskKey('feature/KS-830-access', ''), 'KS-830');
  assert.equal(R.taskKey('fix/pos-297-hold', ''), 'POS-297');
  assert.equal(R.taskKey('main', 'BO-59: tenant applications'), 'BO-59');
  assert.equal(R.taskKey('feature/KS-1', 'BO-2'), 'KS-1', 'the branch first');
  assert.equal(R.taskKey('release-1.2', 'v-12 UTF-8'), null);
  assert.equal(R.taskKey('feature/no-task-here', 'Nothing'), null);
});

test('versions and parts are not tasks, and a key in capitals wins wherever it is', () => {
  assert.equal(R.taskKey('feature/node-18-upgrade', ''), null);
  assert.equal(R.taskKey('dependabot/npm_and_yarn/lodash-4.17.21', ''), null);
  assert.equal(R.taskKey('renovate/react-18.x', ''), null);
  assert.equal(R.taskKey('feature/step-2-KS-830', ''), 'KS-830');
  assert.equal(R.taskKey('feature/cleanup-3', 'KS-9: tidy'), 'KS-9');
  assert.deepEqual(R.taskKey('fix/pos-297-hold', '', { withStrength: true }), { key: 'POS-297', strong: false });
});

test('a moved repository\'s folders say so; what it left behind keeps the old ones', () => {
  assert.equal(R.workshopName({ name: 'Kubrik ERP', provider: 'FORGEJO' }), 'kubrik-erp-forgejo');
  assert.equal(R.workshopName({ name: 'Kubrik ERP (Bitbucket)', provider: 'BITBUCKET', hidden: true, movedTo: 'r1' }), 'kubrik-erp');
  assert.equal(R.workshopName({ name: 'Kubrik ERP (Bitbucket)', provider: 'BITBUCKET' }), 'kubrik-erp-bitbucket', 'one named so by hand keeps its folders');
  assert.equal(R.workshopName({ name: 'Kubrik ERP (Bitbucket)', provider: 'BITBUCKET', hidden: true }), 'kubrik-erp-bitbucket', 'and so does one hidden by hand');
  assert.equal(R.workshopName({ name: 'Kubrik ERP', provider: 'BITBUCKET' }), 'kubrik-erp');
});

test('an answer after ours in somebody else\'s conversation is an answer to ours', () => {
  const thread = [
    { commentId: 'a', author: 'X', body: 'question', parentId: null, createdOn: '2026-12-01T10:00:00Z' },
    { commentId: 'b', author: 'Me', body: 'fixed', parentId: 'a', ours: true, createdOn: '2026-12-01T11:00:00Z' },
    { commentId: 'c', author: 'X', body: 'not quite', parentId: 'a', createdOn: '2026-12-01T12:00:00Z' },
    { commentId: 'd', author: 'Y', body: 'before us', parentId: 'a', createdOn: '2026-12-01T10:30:00Z' },
  ];
  const got = R.repliesToUs(thread, [], { flat: true });
  assert.deepEqual(got.map((one) => [one.theirCommentId, one.ourCommentId]), [['c', 'b']]);
  assert.deepEqual(R.repliesToUs(thread, []), [], 'where answers nest (Bitbucket), an answer to somebody else is theirs');
  const answered = [...thread, { commentId: 'e', author: 'Me', body: 'ok', parentId: 'a', ours: true, createdOn: '2026-12-01T13:00:00Z' }];
  assert.deepEqual(R.repliesToUs(answered, [], { flat: true }), [], 'answered already: not waiting on us');
});

test('mergeHold weighs the rest of a protection: up to date, approvals the forge will not count, open review requests', () => {
  const pr = { state: 'OPEN', headSha: 'abcdef123', targetBranch: 'main', isDraft: false, checks: null };
  const rules = (extra = {}) => ({ requiredApprovals: 0, requiredChecks: [], checksRequired: false, canMerge: null, blockOnChangesRequested: null, enforced: true, ...extra });
  // Behind holds only where the branch requires it up to date; behind elsewhere is not a hold.
  assert.equal(R.mergeHold({ pr, rules: rules({ requireUpToDate: true }), behind: true }).reason, 'behind');
  assert.equal(R.mergeHold({ pr, rules: rules({ requireUpToDate: true }), behind: false }), null);
  assert.equal(R.mergeHold({ pr, rules: rules(), behind: true }), null, 'not known to be required: not held');
  // Behind and short of approvals: the branch first — an approval given before the update goes stale with it.
  assert.equal(R.mergeHold({ pr, rules: rules({ requireUpToDate: true, requiredApprovals: 1, blockOnChangesRequested: true }), behind: true, approvals: [{ who: 'Bo', state: 'CHANGES_REQUESTED' }] }).reason, 'behind');
  // Forgejo does not count an approval from outside the approvers, nor (when the branch says so) one of an older head.
  const approvals = [{ who: 'Ana', state: 'APPROVED' }, { who: 'Bo', state: 'APPROVED' }];
  const notes = { unofficial: ['Bo'], stale: ['Ana'], requested: [] };
  const two = R.mergeHold({ pr, rules: rules({ requiredApprovals: 2 }), approvals, approvalNotes: notes });
  assert.equal(two.reason, 'approvals');
  assert.match(two.message, /it has 1 \(Ana\)\. Not counted: Bo: not one of the approvers\./);
  assert.match(R.mergeHold({ pr, rules: rules({ requiredApprovals: 1, ignoreStaleApprovals: true }), approvals, approvalNotes: notes }).message, /it has 0\. Not counted: Ana: given on an older commit; Bo: not one of the approvers/);
  assert.equal(R.mergeHold({ pr, rules: rules({ requiredApprovals: 1 }), approvals, approvalNotes: notes }), null, 'a stale approval counts unless the branch says otherwise');
  // An official review request still open holds a branch that blocks on them.
  const asked = R.mergeHold({ pr, rules: rules({ blockOnReviewRequests: true }), approvals, approvalNotes: { requested: ['Cy', 'team core'] } });
  assert.equal(asked.reason, 'approvals');
  assert.match(asked.message, /Cy, team core were asked to review, and main does not merge while an official review request is open/);
  assert.equal(R.mergeHold({ pr, rules: rules({ blockOnReviewRequests: false }), approvals, approvalNotes: { requested: ['Cy'] } }), null);
  // The author is asked the same way wherever it is said.
  assert.match(R.authorAsk('behind', 'main'), /Traé `main` a tu rama/);
  assert.match(R.authorAsk('nothing-known'), /Fijate qué falta/);
});

test('mergeHold: what the forge will hold a pull request on, foreseen before the click', () => {
  const pr = (extra = {}) => ({ state: 'OPEN', headSha: 'abcdef123', targetBranch: 'main', isDraft: false, checks: null, ...extra });
  const build = (state, extra = {}) => ({ state, headSha: 'abcdef123', failed: [], pending: [], names: [], ...extra });
  const rules = (extra = {}) => ({ requiredApprovals: 0, requiredChecks: [], checksRequired: false, canMerge: null, blockOnChangesRequested: null, enforced: true, ...extra });
  assert.equal(R.mergeHold({ pr: pr() }), null, 'nothing known, nothing held');
  assert.equal(R.mergeHold({ pr: pr({ state: 'MERGED', checks: build('FAILED') }) }), null);
  const red = R.mergeHold({ pr: pr({ checks: build('FAILED', { failed: [{ name: 'ci/test', url: 'u' }] }) }) });
  assert.deepEqual([red.reason, red.predicted, red.soft, red.checks.length], ['checks-failed', true, false, 1]);
  assert.match(red.message, /The build failed on abcdef1: ci\/test/);
  assert.equal(R.mergeHold({ pr: pr({ checks: build('FAILED', { headSha: 'older' }) }) }), null, 'a build of an older head says nothing');
  assert.equal(R.mergeHold({ pr: pr({ checks: build('PENDING', { pending: [{ name: 'ci' }] }) }) }).reason, 'checks-pending');
  assert.equal(R.mergeHold({ pr: pr(), rules: rules({ canMerge: false }), forge: 'Forgejo' }).reason, 'rights');
  assert.equal(R.mergeHold({ pr: pr({ isDraft: true }) }).reason, 'draft');
  // A required check that never reported holds it like a red one; one that passed does not.
  const required = rules({ checksRequired: true, requiredChecks: ['ci/test', 'e2e'] });
  const missing = R.mergeHold({ pr: pr({ checks: build('SUCCESS', { names: ['ci/test'] }) }), rules: required });
  assert.equal(missing.reason, 'checks');
  assert.match(missing.message, /main requires e2e to pass, and it has not reported on abcdef1/);
  assert.equal(R.mergeHold({ pr: pr({ checks: build('SUCCESS', { names: ['ci/test', 'e2e'] }) }), rules: required }), null);
  assert.equal(R.mergeHold({ pr: pr({ checks: build('NONE') }), rules: rules({ checksRequired: true }) }).reason, 'checks', 'no build at all on a branch that wants one');
  assert.equal(R.mergeHold({ pr: pr(), rules: required }), null, 'a build not read yet is not judged');
  // Approvals: counted only when the stances are known.
  const two = rules({ requiredApprovals: 2 });
  const short = R.mergeHold({ pr: pr(), rules: two, approvals: [{ who: 'Bo', state: 'APPROVED' }, { who: 'Cy', state: 'CHANGES_REQUESTED' }] });
  assert.equal(short.reason, 'approvals');
  assert.match(short.message, /main requires 2 approvals; it has 1 \(Bo\)/);
  assert.equal(R.mergeHold({ pr: pr(), rules: two, approvals: null }), null, 'the board does not count stances');
  assert.equal(R.mergeHold({ pr: pr(), rules: two, approvals: [{ who: 'Bo', state: 'APPROVED' }, { who: 'Di', state: 'APPROVED' }] }), null);
  assert.equal(R.mergeHold({ pr: pr(), rules: rules({ blockOnChangesRequested: true }), approvals: [{ who: 'Cy', state: 'CHANGES_REQUESTED' }] }).reason, 'changes-requested');
  // Bitbucket without enforced merge checks only warns: said so, and marked soft.
  const soft = R.mergeHold({ pr: pr(), rules: rules({ requiredApprovals: 1, enforced: false }), approvals: [], forge: 'Bitbucket' });
  assert.equal(soft.soft, true);
  assert.match(soft.message, /Bitbucket shows this as a merge check but does not enforce it/);
  // GitHub's own word, when nothing more precise is known.
  assert.equal(R.mergeHold({ pr: pr(), mergeableState: 'behind' }).reason, 'behind');
  assert.equal(R.mergeHold({ pr: pr(), mergeableState: 'blocked', forge: 'GitHub' }).reason, 'blocked');
  assert.equal(R.mergeHold({ pr: pr(), mergeableState: 'clean' }), null);
});

test('the merge gate and the readiness take the build into account', () => {
  const base = { prHeadSha: 'h', hasReview: true, pendingFindings: 0, pendingNotes: 0, pendingReplies: 0, published: 0, notResolved: 0, notVerified: 0 };
  assert.equal(R.mergeBlocker(base), null);
  assert.match(R.mergeBlocker({ ...base, mergeHold: 'The build failed on h: ci.' }), /The build failed/);
  assert.match(R.mergeBlocker({ ...base, mergeHold: 'x', conflicts: 2 }), /2 file\(s\) conflict/, 'conflicts first');
  const pr = { state: 'OPEN', headSha: 'h', targetBranch: 'main' };
  const review = { headSha: 'h' };
  const ready = (checks) => R.readiness({ pr: { ...pr, checks }, review, threads: [], findings: [], finalPassDone: true, finalPassBlockers: 0 });
  assert.equal(ready(null).percent, 100, 'no build known: nothing added');
  assert.equal(ready({ state: 'NONE', headSha: 'h' }).percent, 100, 'a repository without CI');
  const red = ready({ state: 'FAILED', headSha: 'h', failed: [{ name: 'ci' }] });
  assert.ok(red.percent < 100);
  assert.deepEqual(red.items.find((item) => item.key === 'build'), { key: 'build', label: 'Build passes', weight: 4, done: false, detail: '1 failed' });
  assert.equal(ready({ state: 'FAILED', headSha: 'older' }).percent, 100, 'an older head\'s build is not this one');
  assert.equal(ready({ state: 'SUCCESS', headSha: 'h' }).percent, 100);
  const next = R.nextStep({ pr: { ...pr }, review, findings: [], finalPassDone: true, mergeBlocker: R.mergeBlocker({ ...base, mergeHold: 'The build failed on h: ci.' }) });
  assert.deepEqual([next.title, next.detail], ['Almost ready to merge', 'The build failed on h: ci.']);
});

test('refusalStands: a kept refusal goes once something read after it says otherwise', () => {
  const at = Date.parse('2026-12-01T12:00:00Z');
  const refusal = (reason, extra = {}) => ({ reason, message: 'm', headSha: 'h1', at: '2026-12-01T11:00:00Z', ...extra });
  const pr = (extra = {}) => ({ state: 'OPEN', headSha: 'h1', ...extra });
  const build = (state, when = '2026-12-01T11:30:00Z', headSha = 'h1') => ({ state, headSha, at: when });
  assert.equal(R.refusalStands(pr(), refusal('approvals'), at), true);
  assert.equal(R.refusalStands(pr({ headSha: 'h2' }), refusal('approvals'), at), false, 'new commits');
  // "New commits arrived": said of the head they brought, over once a review of that head finished after it.
  assert.equal(R.refusalStands(pr(), refusal('head-moved'), at), true);
  assert.equal(R.refusalStands(pr(), refusal('head-moved'), at, { reviewed: { headSha: 'h1', finishedAt: '2026-12-01T10:00:00Z' } }), true, 'a review from before it');
  assert.equal(R.refusalStands(pr(), refusal('head-moved'), at, { reviewed: { headSha: 'h0', finishedAt: '2026-12-01T11:30:00Z' } }), true, 'a review of another head');
  assert.equal(R.refusalStands(pr(), refusal('head-moved'), at, { reviewed: { headSha: 'h1', finishedAt: '2026-12-01T11:30:00Z' } }), false, 'reviewed since');
  assert.equal(R.refusalStands(pr({ state: 'MERGED' }), refusal('approvals'), at), false);
  // The build: green since, finished since, or still the same.
  assert.equal(R.refusalStands(pr({ checks: build('SUCCESS') }), refusal('checks-failed'), at), false, 're-run and green');
  assert.equal(R.refusalStands(pr({ checks: build('FAILED') }), refusal('checks-pending'), at), false, 'finished: the build chip says how');
  assert.equal(R.refusalStands(pr({ checks: build('PENDING') }), refusal('checks-pending'), at), true);
  assert.equal(R.refusalStands(pr({ checks: build('FAILED') }), refusal('checks-failed'), at), true);
  assert.equal(R.refusalStands(pr({ checks: build('SUCCESS', '2026-12-01T10:00:00Z') }), refusal('checks-failed'), at), true, 'a read from before the refusal says nothing');
  assert.equal(R.refusalStands(pr({ checks: build('SUCCESS', '2026-12-01T11:30:00Z', 'h0') }), refusal('checks-failed'), at), true, 'nor a build of another head');
  // Conflicts asked again and gone.
  assert.equal(R.refusalStands(pr({ conflicts: [], conflictsAt: '2026-12-01T11:30:00Z' }), refusal('conflicts'), at), false);
  assert.equal(R.refusalStands(pr({ conflicts: ['a.js'], conflictsAt: '2026-12-01T11:30:00Z' }), refusal('conflicts'), at), true);
  assert.equal(R.refusalStands(pr({ conflicts: null }), refusal('conflicts'), at), true, 'not asked is not answered');
  // About the moment only.
  assert.equal(R.refusalStands(pr(), refusal('busy'), at), false, 'an hour later, "try again in a minute" is old news');
  assert.equal(R.refusalStands(pr(), refusal('network', { at: '2026-12-01T11:55:00Z' }), at), true);
});

test('refusalStands: approvals and requested changes go once the stances read since say otherwise', () => {
  const at = Date.parse('2026-12-01T12:00:00Z');
  const pr = { state: 'OPEN', headSha: 'h1' };
  const refusal = (reason, stances) => ({ reason, message: 'm', headSha: 'h1', at: '2026-12-01T11:00:00Z', ...(stances ? { stances } : {}) });
  const seen = (approved, changes, need = 0, when = '2026-12-01T11:30:00Z') => ({ stances: { at: when, approved, changes, need } });
  assert.equal(R.refusalStands(pr, refusal('approvals', { approved: 1, changes: 0 }), at, seen(1, 0)), true, 'the same approvals');
  assert.equal(R.refusalStands(pr, refusal('approvals', { approved: 1, changes: 0 }), at, seen(2, 0)), false, 'one more since');
  assert.equal(R.refusalStands(pr, refusal('approvals', { approved: 0, changes: 0 }), at, seen(3, 0, 3, '2026-12-01T10:00:00Z')), true, 'read before the refusal says nothing');
  assert.equal(R.refusalStands(pr, refusal('approvals'), at, seen(2, 0, 2)), false, 'not counted then: enough for the target now');
  assert.equal(R.refusalStands(pr, refusal('approvals'), at, seen(1, 0, 2)), true);
  assert.equal(R.refusalStands(pr, refusal('approvals'), at), true, 'stances never read');
  assert.equal(R.refusalStands(pr, refusal('changes-requested'), at, seen(0, 1)), true);
  assert.equal(R.refusalStands(pr, refusal('changes-requested'), at, seen(0, 0)), false, 'withdrawn');
});

test('the author is told only about what the author can get past', () => {
  for (const reason of ['checks-failed', 'behind', 'conflicts', 'approvals', 'draft', 'migrations']) assert.equal(R.authorCanFix({ reason }), true, reason);
  for (const reason of ['rights', 'busy', 'network', 'strategy', 'head-moved', 'closed', 'unknown']) assert.equal(R.authorCanFix({ reason }), false, reason);
  assert.equal(R.authorCanFix(null), false);
});

test('a build log is cut to what a fix needs: no colours or timestamps, the error lines, and the end', () => {
  const log = ['2026-12-01T10:00:00.1234567Z \u001b[32mInstalling\u001b[0m', 'src/a.ts(3,1): error TS2304: Cannot find name x', ...Array.from({ length: 300 }, (_, i) => `step ${i}`), 'Tests: 1 failed', '##[error]Process completed with exit code 1.', ''].join('\r\n');
  const cut = R.logTail(log, 600);
  assert.ok(cut.length <= 600, String(cut.length));
  assert.match(cut, /^src\/a\.ts\(3,1\): error TS2304/, 'the error line, from far above the end');
  assert.match(cut, /… \(\d+ earlier line\(s\), the ones naming an error kept above\)/);
  assert.match(cut, /Tests: 1 failed\n##\[error\]Process completed with exit code 1\.$/);
  assert.ok(!/\u001b|2026-12-01T/.test(cut));
  assert.equal(R.logTail('short\nlog\n', 600), 'short\nlog');
  assert.equal(R.logTail('', 600), '');
  const text = R.buildTaskText({ headSha: 'abcdef123', sourceBranch: 'feature', targetBranch: 'main', failed: [{ name: 'ci', url: 'https://ci/1', log: 'boom' }, { name: 'jenkins', url: 'https://j/2', log: '' }], more: 2 });
  assert.match(text, /The build of `feature` failed on abcdef1 \(pull request into `main`\)/);
  assert.match(text, /- jenkins — https:\/\/j\/2 \(log not readable from here: only the link\)\n- and 2 more/);
  assert.match(text, /Log of ci [^\n]*\n```\nboom\n```/);
  assert.match(text, /change nothing and say so/);
});

test('conflictsDisagreement: the forge and the merge here are both said when they differ, neither hidden', () => {
  const pr = (extra) => ({ state: 'OPEN', headSha: 'abc123', targetBranch: 'develop', conflicts: [], ...extra });
  const forge = (said, extra) => ({ said, headSha: 'abc123', ...extra });
  const clean = R.conflictsDisagreement({ pr: pr(), forge: forge('conflicts'), forgeName: 'GitHub' });
  assert.strictEqual(clean.kind, 'forge-conflicts');
  assert.strictEqual(clean.blocks, true, 'GitHub dirty is sure: the board does not say ready');
  assert.match(clean.message, /GitHub says it has conflicts with develop, but merging it here found none/);
  const unsure = R.conflictsDisagreement({ pr: pr(), forge: forge('conflicts-or-checking'), forgeName: 'Forgejo' });
  assert.strictEqual(unsure.blocks, false, 'Forgejo false may be "still checking"');
  assert.match(unsure.message, /or it is still checking/);
  const theirsClean = R.conflictsDisagreement({ pr: pr({ conflicts: ['a.js'] }), forge: forge('clean'), forgeName: 'GitHub' });
  assert.strictEqual(theirsClean.kind, 'forge-clean');
  assert.match(theirsClean.message, /1 file\(s\) in conflict/);
  assert.strictEqual(R.conflictsDisagreement({ pr: pr(), forge: forge('clean') }), null, 'agreeing is nothing to say');
  assert.strictEqual(R.conflictsDisagreement({ pr: pr({ conflicts: ['a'] }), forge: forge('conflicts') }), null);
  assert.strictEqual(R.conflictsDisagreement({ pr: pr(), forge: forge('conflicts', { headSha: 'fff999' }) }), null, 'about other commits');
  assert.strictEqual(R.conflictsDisagreement({ pr: pr({ state: 'MERGED' }), forge: forge('conflicts') }), null);
  const only = R.conflictsDisagreement({ pr: pr({ conflicts: null }), forge: forge('conflicts'), forgeName: 'GitHub' });
  assert.strictEqual(only.kind, 'forge-only');
  assert.match(only.message, /not been checked here yet/);
  assert.match(R.mergeBlocker({ prHeadSha: 'abc', conflicts: 0, forgeConflicts: clean.message, hasReview: true }), /GitHub says it has conflicts/);
});

test('a check link on a Jenkins the app knows is its job path and build number; any other address is not', () => {
  const servers = [{ id: 'a', url: 'https://ci.example.com' }, { id: 'b', url: 'https://tools.example.com/jenkins' }];
  assert.deepEqual(R.jenkinsBuildOf('https://ci.example.com/job/team/job/app/job/PR-12/7/display/redirect', servers), { server: 'a', path: 'team/app/PR-12', number: 7 });
  assert.deepEqual(R.jenkinsBuildOf('https://ci.example.com/job/app/job/feature%252Fx/3/', servers), { server: 'a', path: 'app/feature%2Fx', number: 3 });
  assert.deepEqual(R.jenkinsBuildOf('https://tools.example.com/jenkins/job/app/9/console', servers), { server: 'b', path: 'app', number: 9 });
  assert.deepEqual(R.jenkinsBuildOf('https://ci.example.com/blue/organizations/jenkins/team%2Fapp/detail/PR-12/7/pipeline', servers), { server: 'a', path: 'team/app/PR-12', number: 7 });
  // Not a build, or not a Jenkins set up here: nothing (a token goes only where it was saved for).
  assert.equal(R.jenkinsBuildOf('https://ci.example.com/job/app/lastBuild/', servers), null);
  assert.equal(R.jenkinsBuildOf('https://ci.example.com/job/app/', servers), null);
  assert.equal(R.jenkinsBuildOf('https://tools.example.com/other/job/app/9/', servers), null);
  assert.equal(R.jenkinsBuildOf('https://tools.example.com/jenkinsX/job/app/9/', servers), null);
  assert.equal(R.jenkinsBuildOf('https://evil.example.com/job/app/9/', servers), null);
  assert.equal(R.jenkinsBuildOf('http://ci.example.com/job/app/9/', servers), null, 'another scheme is another origin');
  assert.equal(R.jenkinsBuildOf('not a url', servers), null);
  assert.equal(R.jenkinsBuildOf('https://ci.example.com/job/app/9/', []), null);
});

test('blockedOf: one main reason a pull request cannot merge, and the step that moves it, ranked by what can be done from here', () => {
  const pr = { state: 'OPEN', headSha: 'h1', targetBranch: 'main' };
  assert.equal(R.blockedOf({ pr }), null, 'nothing known in the way');
  assert.equal(R.blockedOf({ pr: { ...pr, state: 'MERGED' }, conflicts: 3 }), null, 'only open ones');
  // Conflicts first, whatever else holds it.
  const conflicts = R.blockedOf({ pr, conflicts: 2, hold: { reason: 'checks-failed', message: 'red' } });
  assert.deepEqual([conflicts.reason, conflicts.step, conflicts.order], ['conflicts', 'resolve', 2]);
  assert.match(conflicts.message, /2 files in conflict with main/);
  assert.equal(R.blockedOf({ pr, conflicts: 1, conflictsStale: true }).title, 'Conflicts?');
  assert.equal(R.blockedOf({ pr, forgeConflicts: 'GitHub says it conflicts.' }).step, 'open');
  // A red build: re-run when it can be, else the workshop, else the author.
  const red = { reason: 'checks-failed', message: 'The build failed on h1: ci.' };
  assert.deepEqual([R.blockedOf({ pr, hold: red, canRerun: true, canFixBuild: true }).step, R.blockedOf({ pr, hold: red, canRerun: true }).order], ['rerun-build', 1]);
  assert.equal(R.blockedOf({ pr, hold: red, canFixBuild: true }).step, 'fix-build');
  assert.deepEqual([R.blockedOf({ pr, refusal: red }).step, R.blockedOf({ pr, refusal: red }).order], ['tell', 4]);
  // Behind, held on it: updated from here first of all; the clone's count said.
  const behind = R.blockedOf({ pr, refusal: { reason: 'behind', message: 'main requires it up to date.' }, behind: { count: 3 }, update: 'clone' });
  assert.deepEqual([behind.reason, behind.step, behind.order], ['behind', 'update-branch', 0]);
  assert.match(behind.message, /\(3 commits\)/);
  assert.equal(R.blockedOf({ pr, hold: { reason: 'behind', message: 'x' }, update: null }).step, 'tell', 'no way to update it from here');
  // Behind without being held on it is not "can't merge".
  assert.equal(R.blockedOf({ pr, behind: { count: 9 }, update: 'forge' }), null);
  assert.equal(R.blockedOf({ pr: { ...pr, isDraft: true } }).reason, 'draft');
  assert.deepEqual([R.blockedOf({ pr, refusal: { reason: 'busy', message: 'busy' } }).step, R.blockedOf({ pr, refusal: { reason: 'busy', message: 'b' } }).order], ['open', 3]);
  assert.equal(R.blockedOf({ pr, hold: { reason: 'approvals', message: 'needs 2' } }).reason, 'approvals');
  assert.equal(R.blockedOf({ pr, hold: { reason: 'approvals', message: 'needs 2', soft: true } }), null, 'a check the forge does not enforce is not "can\'t"');
  assert.deepEqual([R.blockedOf({ pr, hold: { reason: 'checks-pending', message: 'running' } }).step, R.blockedOf({ pr, hold: { reason: 'checks-pending', message: 'r' } }).order], ['wait', 6]);
  assert.equal(R.blockedOf({ pr: { ...pr, autoMerge: { headSha: 'h1' } }, hold: { reason: 'checks-pending', message: 'r' } }), null, 'Forgejo merges it by itself');
  assert.deepEqual([R.blockedOf({ pr, hold: { reason: 'rights', message: 'no' } }).step, R.blockedOf({ pr, hold: { reason: 'rights', message: 'no' } }).order], ['forge', 7]);
  assert.equal(R.blockedOf({ pr, migrationClash: 'V12 is taken.' }).reason, 'migrations');
});

test('the merge gate says where it stops: a held merge is never "ready" or "almost ready" with a Merge button, nor 100%', () => {
  const base = { prHeadSha: 'h', hasReview: true, pendingFindings: 0, pendingNotes: 0, pendingReplies: 0, published: 0, notResolved: 0, notVerified: 0 };
  assert.equal(R.mergeGate(base), null);
  assert.deepEqual({ ...R.mergeGate({ ...base, pendingFindings: 1 }) }, { source: 'review', message: '1 finding(s) not published or dismissed.', held: false, title: null });
  const approvals = { reason: 'approvals', message: 'main requires 2 approvals; it has 1.', have: 1, need: 2 };
  const gate = R.mergeGate({ ...base, hasReview: false, mergeHeld: approvals });
  assert.deepEqual([gate.source, gate.held, gate.message, gate.title], ['hold', true, approvals.message, 'approvals missing'], 'before "not reviewed"');
  assert.equal(R.mergeBlocker({ ...base, mergeHeld: approvals }), approvals.message, 'mergeBlocker is the same gate');
  // A soft hold (Bitbucket not enforcing) or a refusal about the moment: pressing Merge is still the way.
  assert.equal(R.mergeGate({ ...base, mergeHeld: { ...approvals, soft: true } }).held, false);
  assert.equal(R.mergeGate({ ...base, mergeHeld: { reason: 'busy', message: 'later' } }).held, false);
  assert.equal(R.mergeGate({ ...base, mergeHeld: approvals, conflicts: 1 }).source, 'conflicts');
  assert.equal(R.mergeGate({ ...base, migrationClash: 'V7 twice' }).held, true);
  assert.equal(R.mergeGate({ ...base, mergeHeld: { reason: 'approvals', message: 'Bo was asked', requested: ['Bo'] } }).title, 'a review is still requested');

  const pr = { state: 'OPEN', headSha: 'h', targetBranch: 'main' };
  const review = { headSha: 'h' };
  const held = R.nextStep({ pr, review, findings: [], finalPassDone: true, mergeBlocker: gate.message, mergeGate: gate });
  assert.deepEqual([held.kind, held.title, held.action], ['warn', 'Can\'t merge yet: approvals missing', undefined], 'no Merge… over a merge the forge will refuse');
  assert.ok(!held.detail.includes(approvals.message), 'the banner under Merge says the reason; not twice');
  const soft = R.mergeGate({ ...base, mergeHeld: { ...approvals, soft: true } });
  assert.deepEqual([R.nextStep({ pr, review, findings: [], finalPassDone: true, mergeBlocker: soft.message, mergeGate: soft }).title], ['Almost ready to merge']);

  const ready = (heldBy, checks = null, conflicts = []) => R.readiness({ pr: { ...pr, checks, conflicts }, review, threads: [], findings: [], finalPassDone: true, finalPassBlockers: 0, held: heldBy });
  assert.equal(ready(null).percent, 100);
  const short = ready(approvals);
  assert.ok(short.percent < 100, '"100% ready" beside "Will not merge yet" was a contradiction');
  assert.deepEqual(short.items.find((item) => item.key === 'held'), { key: 'held', label: 'Nothing on the forge holds the merge', weight: 6, done: false, detail: 'Approvals missing' });
  assert.equal(ready({ ...approvals, soft: true }).percent, 100, 'a soft hold may still go through');
  assert.equal(ready({ reason: 'network', message: 'x' }).percent, 100, 'about the moment, not the pull request');
  const red = ready({ reason: 'checks-failed', message: 'x' }, { state: 'FAILED', headSha: 'h', failed: [] });
  assert.equal(red.items.filter((item) => !item.done).length, 1, 'the red build is the build item: not counted twice');
  assert.equal(ready({ reason: 'checks-failed', message: 'x' }).items.some((item) => item.key === 'held'), true, 'refused for a build not read here: still counted');
});

test('the "Can\'t merge" reason in Spanish, from the facts, with the forge\'s words after it', () => {
  const pr = { state: 'OPEN', headSha: 'abcdef1234', targetBranch: 'main' };
  const es = (input) => R.blockedOf({ pr, ...input }).es;
  assert.equal(es({ conflicts: 2 }), '2 archivos en conflicto con `main`.');
  assert.equal(es({ conflicts: 1, conflictsStale: true }), '1 archivo en conflicto con `main` (según el último chequeo).');
  assert.equal(es({ forgeConflicts: 'GitHub says it has conflicts.' }), 'El servidor dice que tiene conflictos con `main`.');
  assert.equal(es({ hold: { reason: 'checks-failed', message: 'm', checks: [{ name: 'ci/test' }, { name: 'lint' }] } }), 'El build falló en abcdef1: ci/test, lint.');
  assert.equal(es({ hold: { reason: 'behind', message: 'm' }, behind: { count: 3 } }), 'La rama está atrás de `main` por 3 commits, y `main` pide que esté al día.');
  assert.equal(es({ hold: { reason: 'approvals', message: 'm', have: 0, need: 1 } }), '`main` pide 1 aprobación; tiene 0.');
  assert.equal(es({ hold: { reason: 'approvals', message: 'm', requested: ['Bo'] } }), 'Hay una revisión pedida a Bo sin responder, y `main` no mergea mientras siga abierta.');
  assert.equal(R.blockedOf({ pr, hold: { reason: 'approvals', message: 'm', requested: ['Bo'] } }).title, 'Review requested', 'not "approvals missing" beside 2/2');
  assert.equal(es({ hold: { reason: 'changes-requested', message: 'm', who: ['Bo'] } }), 'Bo pidió cambios, y `main` no mergea mientras eso siga.');
  assert.equal(es({ hold: { reason: 'checks', message: 'm', missing: ['ci/e2e'] } }), '`main` pide que pase ci/e2e, y no reportó en abcdef1.');
  assert.equal(es({ hold: { reason: 'rights', message: 'm' } }), 'El Code Reviewer no tiene permiso para mergear en `main`.');
  assert.equal(es({ refusal: { reason: 'branch-gone', message: 'A branch of it is gone. GitHub said: "Head branch does not exist"' } }), 'Una de las ramas ya no está en el servidor. El servidor dijo: "Head branch does not exist"');
  assert.equal(es({ refusal: { reason: 'busy', message: 'GitHub was not ready.' } }), 'El servidor estaba ocupado cuando se intentó mergear.');
  // A refusal for conflicts our own check did not see is still stuck, and listed.
  assert.deepEqual([R.blockedOf({ pr, refusal: { reason: 'conflicts', message: 'c' } }).reason, R.blockedOf({ pr, refusal: { reason: 'conflicts', message: 'c' } }).step], ['conflicts', 'open']);
  // The facts the sentences are built from, kept on the hold.
  const hold = R.mergeHold({ pr: { ...pr, checks: { state: 'SUCCESS', headSha: 'abcdef1234', names: [] } }, rules: { requiredApprovals: 2, enforced: true, blockOnChangesRequested: true }, approvals: [{ who: 'Ana', state: 'APPROVED' }] });
  assert.deepEqual([hold.have, hold.need], [1, 2]);
});

/*
 * Forgejo's `warning` is a pass to look at, but its required-checks gate
 * takes only `success`; and its required checks are glob patterns. Neither
 * holds where nothing is required.
 */
test('mergeHold: a check that passed with a warning holds a target that requires it; required checks match as Forgejo globs', () => {
  const pr = { id: 7, state: 'OPEN', headSha: 'abc1234def', targetBranch: 'main' };
  const rules = (extra = {}) => ({ requiredApprovals: 0, requiredChecks: [], checksRequired: true, canMerge: true, enforced: true, ...extra });
  const build = (extra = {}) => ({ state: 'SUCCESS', headSha: pr.headSha, names: ['ci/build', 'ci/lint'], failed: [], pending: [], ...extra });
  const warned = [{ name: 'ci/lint', url: 'https://ci/3' }];

  const held = R.mergeHold({ pr: { ...pr, checks: build({ warned }) }, rules: rules({ requiredChecks: ['ci/*'] }), forge: 'Forgejo' });
  assert.equal(held.reason, 'checks');
  assert.equal(held.warned, true);
  assert.deepEqual(held.checks, warned);
  assert.match(held.message, /ci\/lint ended with a warning on abc1234: Forgejo takes only a check that passed/);
  assert.equal(R.mergeHold({ pr: { ...pr, checks: build({ warned }) }, rules: rules() }).reason, 'checks', 'the build required without naming checks: every one counts');
  assert.equal(R.mergeHold({ pr: { ...pr, checks: build({ warned }) }, rules: rules({ requiredChecks: ['ci/build'] }) }), null, 'the warning is not on a required check');
  assert.equal(R.mergeHold({ pr: { ...pr, checks: build({ warned }) }, rules: rules({ checksRequired: false }) }), null, 'nothing required: Forgejo merges over a warning');
  assert.equal(R.mergeHold({ pr: { ...pr, checks: build({ warned }) }, rules: null }), null);

  // A pattern is not a check that "never reported".
  assert.equal(R.mergeHold({ pr: { ...pr, checks: build() }, rules: rules({ requiredChecks: ['ci/*', 'ci/?uild'] }) }), null);
  assert.deepEqual(R.mergeHold({ pr: { ...pr, checks: build() }, rules: rules({ requiredChecks: ['deploy/*'] }) }).missing, ['deploy/*']);
  assert.equal(R.checkMatches('ci/build', 'ci/build'), true);
  assert.equal(R.checkMatches('ci.build', 'ciXbuild'), false, 'a dot is a dot');
  assert.equal(R.checkMatches('ci/*', 'ci/a/b'), true, 'across slashes, as Forgejo compiles it');

  // The refusal Forgejo gave for it stands while the build is green with that warning, and goes when it is plainly green.
  const refusal = { reason: 'checks', headSha: pr.headSha, at: '2026-12-01T10:00:00Z' };
  assert.equal(R.refusalStands({ ...pr, checks: build({ warned, at: '2026-12-01T10:05:00Z' }) }, refusal), true);
  assert.equal(R.refusalStands({ ...pr, checks: build({ at: '2026-12-01T10:05:00Z' }) }, refusal), false);

  // Said in Spanish from its facts.
  const es = R.blockedSpanish({ reason: 'checks' }, { pr, hold: held });
  assert.match(es, /ci\/lint terminó con advertencia en abc1234, y `main` solo acepta checks que pasen/);
});
