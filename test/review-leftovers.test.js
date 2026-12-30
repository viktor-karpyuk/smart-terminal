'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { FixEngine } = require('../electron/review-fix');
const { ReviewGit } = require('../electron/review-git');

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

/*
 * A pull request merged with its migration renumbered at its turn (V0999_1 →
 * V1041 on the target), while a fix in its workshop had renamed the same file
 * to V1031: the target already has it, so the fix is dropped. A second fix
 * that changes something the target lacks stays.
 */
test('fixes left in a merged workshop that the target already has are dropped; the rest stay', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leftovers-'));
  const forge = path.join(root, 'forge.git');
  const clone = path.join(root, 'clone');
  const shop = path.join(root, 'shop');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', forge]);
  execFileSync('git', ['clone', '-q', forge, clone]);
  const sql = 'CREATE INDEX ix_sku ON core_sku_presentation (sku_id, tenant_id);\n';
  write(clone, 'db/V1037__core_sku_presentation.sql', 'CREATE TABLE core_sku_presentation (id int);\n');
  write(clone, 'db/V0999_1__index.sql', sql);
  write(clone, 'src/a.txt', 'one\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-qm', 'base');
  git(clone, 'checkout', '-qb', 'feature');
  git(clone, 'push', '-q', 'origin', 'develop', 'feature');
  execFileSync('git', ['clone', '-q', '-b', 'feature', clone, shop]);
  // The workshop: a rename the target will have, then a change it will not.
  git(shop, 'mv', 'db/V0999_1__index.sql', 'db/V1031__index.sql');
  git(shop, 'commit', '-qm', 'fix: rename');
  const renamed = git(shop, 'rev-parse', 'HEAD').trim();
  write(shop, 'src/a.txt', 'two\n');
  git(shop, 'commit', '-qam', 'fix: other');
  const other = git(shop, 'rev-parse', 'HEAD').trim();
  // Merged without them, the migration renumbered at its turn.
  git(clone, 'checkout', '-q', 'develop');
  git(clone, 'mv', 'db/V0999_1__index.sql', 'db/V1041__index.sql');
  git(clone, 'commit', '-qm', 'Merged in feature (renumbered)');
  git(clone, 'push', '-q', 'origin', 'develop');

  let pending = [{ id: 'x1', sha: renamed, findingId: 'f1' }, { id: 'x2', sha: other, findingId: 'f2' }];
  const droppedIds = [];
  let discarded = 0;
  const repo = { id: 'r1', localPath: clone };
  const fake = {
    git: new ReviewGit({ resolvePath: async () => process.env.PATH }),
    engine: {
      requireRepo: () => repo,
      inClone: (_dir, fn) => fn(),
      fetchLive: async (_repo, ...branches) => ({ ...(await fake.git.fetch(clone, ...branches)), remote: 'origin' }),
      changed: () => {},
    },
    store: {
      pr: () => ({ id: 119, state: 'MERGED', targetBranch: 'develop' }),
      pendingReturn: () => pending,
      dropFix: (id) => { droppedIds.push(id); pending = pending.filter((fix) => fix.id !== id); },
    },
    dirFor: () => shop,
    busyWith: () => null,
    discard: async () => { discarded += 1; },
  };
  const out = await FixEngine.prototype.dropSettledLeftovers.call(fake, 'r1', 119);
  assert.deepEqual(droppedIds, ['x1'], 'the rename the target already has is dropped');
  assert.equal(out.kept, 1, 'the change the target lacks stays');
  assert.equal(discarded, 0, 'the workshop stays while something is left in it');

  // Once the target has the other change too, nothing is left: the workshop goes.
  write(clone, 'src/a.txt', 'two\n');
  git(clone, 'commit', '-qam', 'same change by hand');
  git(clone, 'push', '-q', 'origin', 'develop');
  const again = await FixEngine.prototype.dropSettledLeftovers.call(fake, 'r1', 119);
  assert.deepEqual(droppedIds, ['x1', 'x2']);
  assert.equal(again.kept, 0);
  assert.equal(discarded, 1);
  fs.rmSync(root, { recursive: true, force: true });
});
