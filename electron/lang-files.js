'use strict';

/**
 * What language extensions need to know about the disk, asked for by the
 * renderer on their behalf.
 *
 * A language provider runs in a worker with no filesystem, on purpose: it is
 * handed text and answers questions about it. So the explorer asks here for the
 * things a provider cannot fetch for itself — the opening of a file it is
 * going to describe, whether a folder holds a build file, the list of sources
 * under a project — and passes the answers in.
 *
 * Everything here is bounded, because the folders it is pointed at are real
 * repositories: tens of thousands of files, build output, node_modules. A walk
 * that is not capped is a walk that freezes a window on somebody's home folder.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

/** Folders no language view wants to look inside. */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'target', 'build', 'out', 'dist', '.gradle', '.idea', '.vscode', '.mvn',
  '.next', '__pycache__', 'bin', '.settings', '.DS_Store',
]);

/** Enough of a file to describe it: the package, the imports, the type declarations. */
const HEAD_BYTES = 96 * 1024;
/** A build file larger than this is not a build file anybody wrote by hand. */
const BUILD_FILE_BYTES = 512 * 1024;

function mustBeAbsolute(value) {
  const text = String(value ?? '');
  if (!path.isAbsolute(text)) throw new Error('A full path is needed.');
  return path.resolve(text);
}

/**
 * The opening of each file, for describing it in the explorer.
 *
 * Each item may say the modification time the caller already knows; when the
 * file has not changed since, nothing is read and `same` comes back instead, so
 * a tree being redrawn costs a `stat` per row and nothing more.
 */
async function heads(items, { maxBytes = HEAD_BYTES } = {}) {
  const list = Array.isArray(items) ? items.slice(0, 400) : [];
  return Promise.all(
    list.map(async (item) => {
      const file = String(item?.path ?? '');
      try {
        const at = mustBeAbsolute(file);
        const stat = await fsp.stat(at);
        if (!stat.isFile()) return { path: file, error: 'not a file' };
        if (item.mtimeMs && Number(item.mtimeMs) === stat.mtimeMs) return { path: file, mtimeMs: stat.mtimeMs, same: true };
        const handle = await fsp.open(at, 'r');
        try {
          const size = Math.min(stat.size, maxBytes);
          const buffer = Buffer.alloc(size);
          await handle.read(buffer, 0, size, 0);
          return { path: file, mtimeMs: stat.mtimeMs, text: buffer.toString('utf8'), cut: stat.size > maxBytes };
        } finally {
          await handle.close();
        }
      } catch (error) {
        return { path: file, error: String(error?.code ?? error?.message ?? error) };
      }
    }),
  );
}

/** How much of a marker file is read to see whether it says what a marker asks for. */
const MARKER_BYTES = 64 * 1024;

/** The key a content check is reported under: the file, then what it had to contain. */
function checkKey(file, contains) {
  return `${file}?${contains}`;
}

/**
 * Which of these names each folder holds. One `readdir` per folder, nothing recursive.
 *
 * `checks` ask more of a name than being there: `package.json` that mentions
 * `@angular/core`. The opening of such a file is read (once per folder, however
 * many checks name it) and each check that matches is reported as
 * `file?pattern` beside the plain names.
 */
async function probe(dirs, names, checks = []) {
  const tests = (Array.isArray(checks) ? checks : [])
    .slice(0, 40)
    .map((check) => {
      try {
        return { file: String(check.file), contains: String(check.contains), re: new RegExp(String(check.contains)) };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const wanted = new Set([...(Array.isArray(names) ? names : []).map(String), ...tests.map((t) => t.file)]);
  const out = {};
  const list = Array.isArray(dirs) ? dirs.slice(0, 400) : [];
  await Promise.all(
    list.map(async (dir) => {
      const key = String(dir ?? '');
      try {
        const at = mustBeAbsolute(key);
        const entries = await fsp.readdir(at);
        const found = entries.filter((name) => wanted.has(name));
        const texts = new Map();
        for (const test of tests) {
          if (!found.includes(test.file)) continue;
          if (!texts.has(test.file)) {
            let text = '';
            try {
              const handle = await fsp.open(path.join(at, test.file), 'r');
              try {
                const buffer = Buffer.alloc(MARKER_BYTES);
                const { bytesRead } = await handle.read(buffer, 0, MARKER_BYTES, 0);
                text = buffer.subarray(0, bytesRead).toString('utf8');
              } finally {
                await handle.close();
              }
            } catch {
              // unreadable: it says nothing
            }
            texts.set(test.file, text);
          }
          if (test.re.test(texts.get(test.file))) found.push(checkKey(test.file, test.contains));
        }
        out[key] = found;
      } catch {
        out[key] = [];
      }
    }),
  );
  return out;
}

/**
 * Every file under a root that a project view cares about, relative to it.
 *
 * `extensions` and `names` say which files; `read` names the build files whose
 * text comes back too. Stops at `maxFiles` or `maxMs`, and says so with `cut`.
 */
async function walk(rootValue, { extensions = [], names = [], read = [], maxFiles = 60000, maxMs = 8000, now = Date.now } = {}) {
  const root = mustBeAbsolute(rootValue);
  const exts = new Set(extensions.map((e) => String(e).toLowerCase().replace(/^\./, '')));
  const wantedNames = new Set(names.map(String));
  const readNames = new Set(read.map(String).filter((name) => !name.startsWith('*')));
  // `*.routes.ts`: every file whose name ends so, up to a few hundred of them.
  const readSuffixes = read.map(String).filter((name) => name.startsWith('*') && name.length > 2).map((name) => name.slice(1));
  let readBySuffix = 0;
  const started = now();
  const files = [];
  const buildFiles = {};
  let cut = false;
  let seen = 0;
  const queue = [''];
  // An index, not shift(): shifting a queue of thousands of folders copies it each time.
  let next = 0;
  while (next < queue.length) {
    // Time, and everything looked at — a tree of a million build artefacts is still a long walk.
    if (now() - started > maxMs || seen > Math.max(maxFiles * 4, 400000)) {
      cut = true;
      break;
    }
    const rel = queue[next];
    next += 1;
    let entries;
    try {
      entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      const name = entry.name;
      const childRel = rel ? `${rel}/${name}` : name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
        queue.push(childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
      if (!exts.has(ext) && !wantedNames.has(name)) continue;
      files.push(childRel);
      const bySuffix = !readNames.has(name) && readSuffixes.some((suffix) => name.endsWith(suffix)) && readBySuffix < 400;
      if (bySuffix) readBySuffix += 1;
      if (readNames.has(name) || bySuffix) {
        try {
          const full = path.join(root, childRel);
          // Read without holding the main thread: hundreds of build files in a monorepo.
          const stat = await fsp.stat(full);
          if (stat.size <= BUILD_FILE_BYTES) buildFiles[childRel] = await fsp.readFile(full, 'utf8');
        } catch {
          // unreadable: listed, not read
        }
      }
      if (files.length >= maxFiles) {
        cut = true;
        queue.length = 0;
        break;
      }
    }
  }
  return { ok: true, root, files, buildFiles, cut, ms: now() - started };
}

/**
 * Where a file with one of these relative tails lives under a root: what
 * "go to definition" needs to open `com/acme/Foo.java` without knowing which
 * module or source root it is in. Walks once per root and keeps the answer
 * for a short while, because the second jump is usually seconds after the first.
 */
const indexes = new Map();
const INDEX_TTL_MS = 30_000;

async function locate(rootValue, tails, { extensions = [] } = {}) {
  const root = mustBeAbsolute(rootValue);
  const wanted = (Array.isArray(tails) ? tails : []).map(String).filter(Boolean).slice(0, 40);
  if (!wanted.length) return { ok: true, paths: [] };
  const exts = extensions.length ? extensions : [...new Set(wanted.map((t) => t.split('.').pop()))];
  const key = `${root}\0${exts.sort().join(',')}`;
  let index = indexes.get(key);
  if (!index || Date.now() - index.at > INDEX_TTL_MS) {
    const result = await walk(root, { extensions: exts, maxFiles: 120000, maxMs: 6000 });
    index = { at: Date.now(), files: result.files };
    indexes.set(key, index);
  }
  const paths = [];
  for (const tail of wanted) {
    const hits = index.files.filter((rel) => rel === tail || rel.endsWith(`/${tail}`));
    // main sources before tests, shallower before deeper
    hits.sort((a, b) => rank(a) - rank(b) || a.length - b.length);
    for (const hit of hits) {
      const full = path.join(root, hit);
      if (!paths.includes(full)) paths.push(full);
    }
  }
  return { ok: true, paths };
}

function rank(rel) {
  if (/\/src\/main\//.test(`/${rel}`)) return 0;
  if (/\/src\/test\//.test(`/${rel}`)) return 1;
  return 2;
}

/** Forget what was learned about a root: a file was created, renamed or removed. */
function forget(rootValue) {
  const root = String(rootValue ?? '');
  for (const key of [...indexes.keys()]) if (key.startsWith(`${root}\0`) || root.startsWith(key.split('\0')[0])) indexes.delete(key);
}

module.exports = { heads, probe, walk, locate, forget, checkKey, SKIP_DIRS, HEAD_BYTES };
