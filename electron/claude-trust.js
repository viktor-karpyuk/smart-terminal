'use strict';

/*
 * A folder Claude Code is told it may work in without asking "Trust this
 * folder?" — written into the global config of each account (`.claude.json`,
 * in the account's CLAUDE_CONFIG_DIR, or the home folder for the default one),
 * the same mark Claude writes when a person answers yes.
 *
 * Only for the Code Reviewer's own workshops: copies of the person's
 * repositories the app made, where the review plan opens sessions nobody is
 * there to answer. Any other folder is refused.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function configFiles(profiles) {
  const files = new Set();
  for (const profile of profiles) {
    if (profile?.configDir) files.add(path.join(profile.configDir, '.claude.json'));
    else {
      files.add(path.join(os.homedir(), '.claude.json'));
      files.add(path.join(os.homedir(), '.claude', '.claude.json'));
    }
  }
  return [...files].filter((file) => fs.existsSync(file));
}

/** Marks `dir` trusted in every account's config that has one; `root` is the only folder it may be inside. */
function trustFolder(dir, { root, profiles = [] }) {
  const resolved = path.resolve(String(dir ?? ''));
  const inside = root ? path.resolve(root) : null;
  if (!inside || resolved === inside || !resolved.startsWith(inside + path.sep)) {
    throw new Error(`Only the Code Reviewer's own workshops are trusted on their own, not ${resolved}.`);
  }
  const marked = [];
  for (const file of configFiles(profiles)) {
    try {
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      config.projects ??= {};
      if (config.projects[resolved]?.hasTrustDialogAccepted === true) continue;
      config.projects[resolved] = { ...(config.projects[resolved] ?? {}), hasTrustDialogAccepted: true };
      // Written next to it and moved over it: a Claude reading it meanwhile never sees half a file.
      const temp = `${file}.st-${process.pid}-${Date.now()}`;
      fs.writeFileSync(temp, JSON.stringify(config, null, 2), { mode: fs.statSync(file).mode & 0o777 });
      fs.renameSync(temp, file);
      marked.push(file);
    } catch {
      // An unreadable config is left as it is: the session then asks, as before.
    }
  }
  return marked;
}

module.exports = { trustFolder, configFiles };
