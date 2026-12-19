'use strict';

/*
 * Project Structure, IntelliJ's ⌘; — kept per folder on this machine.
 *
 * What a person sets: the project's SDK (the JDK runs use when a service has
 * not chosen its own), a module's own SDK, the language level, and folders
 * marked as Sources, Test Sources, Resources, Test Resources or Excluded.
 * What is read from the build: the modules (each pom.xml under the folder),
 * the Java version each asks for, and their dependencies.
 *
 * Machine-local on purpose: JDK paths and folder paths are this machine's.
 */

const fs = require('fs');
const path = require('path');

const MARKS = new Set(['sources', 'tests', 'resources', 'test-resources', 'excluded']);
const SKIP = new Set(['node_modules', 'target', 'build', '.git', '.idea', '.gradle', 'out', 'dist']);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The parts of a pom.xml this needs, comments taken out first. */
function readPom(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const xml = text.replace(/<!--[\s\S]*?-->/g, '');
  const tag = (name, source = xml) => {
    const m = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(source);
    return m ? m[1] : null;
  };
  const withoutBlocks = xml.replace(/<parent>[\s\S]*?<\/parent>/, '').replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '').replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '').replace(/<build>[\s\S]*?<\/build>/g, '').replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
  const parentBlock = /<parent>([\s\S]*?)<\/parent>/.exec(xml)?.[1] ?? null;
  const properties = /<properties>([\s\S]*?)<\/properties>/.exec(xml)?.[1] ?? '';
  const javaVersion = tag('maven.compiler.release', properties) ?? tag('java.version', properties) ?? tag('maven.compiler.source', properties) ?? tag('maven.compiler.target', properties);
  const dependencies = [];
  const depsBlock = xml.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '');
  for (const block of depsBlock.match(/<dependency>[\s\S]*?<\/dependency>/g) ?? []) {
    dependencies.push({
      groupId: tag('groupId', block) ?? '',
      artifactId: tag('artifactId', block) ?? '',
      version: tag('version', block),
      scope: tag('scope', block) ?? 'compile',
    });
  }
  const modules = (/<modules>([\s\S]*?)<\/modules>/.exec(xml)?.[1] ?? '').match(/<module>\s*([^<]+?)\s*<\/module>/g)?.map((m) => m.replace(/<\/?module>/g, '').trim()) ?? [];
  // What the rest of the project needs to resolve a version: the properties, and what dependencyManagement pins.
  const props = {};
  for (const m of properties.matchAll(/<([A-Za-z0-9_.-]+)>\s*([^<]*?)\s*<\/\1>/g)) props[m[1]] = m[2];
  const managed = [];
  for (const block of (/<dependencyManagement>([\s\S]*?)<\/dependencyManagement>/.exec(xml)?.[1] ?? '').match(/<dependency>[\s\S]*?<\/dependency>/g) ?? []) {
    managed.push({ groupId: tag('groupId', block) ?? '', artifactId: tag('artifactId', block) ?? '', version: tag('version', block), scope: tag('scope', block), type: tag('type', block) });
  }
  const buildBlock = /<build>([\s\S]*?)<\/build>/.exec(xml)?.[1] ?? '';
  return {
    groupId: tag('groupId', withoutBlocks) ?? (parentBlock ? tag('groupId', parentBlock) : null),
    artifactId: tag('artifactId', withoutBlocks),
    version: tag('version', withoutBlocks) ?? (parentBlock ? tag('version', parentBlock) : null),
    packaging: tag('packaging', withoutBlocks) ?? 'jar',
    parent: parentBlock ? `${tag('groupId', parentBlock) ?? ''}:${tag('artifactId', parentBlock) ?? ''}:${tag('version', parentBlock) ?? ''}` : null,
    javaVersion,
    dependencies,
    modules,
    properties: props,
    managed,
    parentRelativePath: parentBlock ? tag('relativePath', parentBlock) : null,
    finalName: tag('finalName', buildBlock),
    buildDirectory: tag('directory', buildBlock),
    name: tag('name', withoutBlocks),
    description: tag('description', withoutBlocks),
  };
}

/** `${a}` replaced from the properties given, as far as they go; what is left stays as written. */
function interpolate(value, props) {
  if (typeof value !== 'string') return value;
  let out = value;
  for (let round = 0; round < 5 && /\$\{[^}]+\}/.test(out); round += 1) {
    out = out.replace(/\$\{([^}]+)\}/g, (whole, key) => (props[key] != null ? String(props[key]) : whole));
  }
  return out;
}

/**
 * Each module with what IntelliJ's Project Structure shows of it, and that
 * reading one pom alone cannot give: the versions its properties and its
 * parents' dependencyManagement fill in, which of its dependencies are other
 * modules of the project, and what it builds into.
 */
function resolveModules(list) {
  const byCoords = new Map(list.map((m) => [`${m.groupId}:${m.artifactId}`, m]));
  const parentOf = (m) => {
    if (!m.parent) return null;
    const [groupId, artifactId] = m.parent.split(':');
    return byCoords.get(`${groupId}:${artifactId}`) ?? null;
  };
  const chain = (m) => {
    const out = [];
    const seen = new Set();
    for (let at = m; at && !seen.has(at); at = parentOf(at)) {
      seen.add(at);
      out.push(at);
    }
    return out;
  };
  for (const m of list) {
    const parents = chain(m);
    // The nearest wins, as Maven reads them: the module's own, then its parent's, and so on up.
    const props = {};
    for (const one of [...parents].reverse()) Object.assign(props, one.properties ?? {});
    Object.assign(props, {
      'project.version': m.version ?? '',
      'project.groupId': m.groupId ?? '',
      'project.artifactId': m.artifactId ?? '',
      'project.parent.version': (m.parent ?? '').split(':')[2] ?? '',
    });
    const pinned = new Map();
    for (const one of [...parents].reverse()) for (const dep of one.managed ?? []) pinned.set(`${dep.groupId}:${dep.artifactId}`, { version: dep.version, from: one.name });
    const bootParent = /^org\.springframework\.boot:spring-boot-starter-parent:/.test(m.parent ?? '') ? m.parent.split(':')[2] : null;
    m.springBoot = bootParent ?? parents.map((one) => (/^org\.springframework\.boot:spring-boot-starter-parent:/.test(one.parent ?? '') ? one.parent.split(':')[2] : null)).find(Boolean) ?? null;
    m.javaVersion = interpolate(m.javaVersion, props) ?? parents.map((one) => interpolate(one.javaVersion, props)).find(Boolean) ?? null;
    m.libraries = m.dependencies.map((dep) => {
      const key = `${interpolate(dep.groupId, props)}:${interpolate(dep.artifactId, props)}`;
      const pin = pinned.get(key);
      const declared = dep.version ? interpolate(dep.version, props) : null;
      const version = declared ?? (pin?.version ? interpolate(pin.version, props) : null);
      const inProject = byCoords.get(key);
      return {
        groupId: interpolate(dep.groupId, props),
        artifactId: interpolate(dep.artifactId, props),
        version: version && !/\$\{/.test(version) ? version : version,
        scope: dep.scope,
        // Pinned somewhere above rather than here, and where: "managed by timelog-build".
        managedBy: declared ? null : pin ? pin.from : m.springBoot ? 'spring-boot' : null,
        module: inProject && inProject !== m ? inProject.relative : null,
      };
    });
    const target = interpolate(m.buildDirectory, props) || 'target';
    m.output = m.packaging === 'pom' ? null : {
      classes: `${target}/classes`,
      testClasses: `${target}/test-classes`,
      artifact: `${target}/${interpolate(m.finalName, props) || `${m.artifactId}-${m.version ?? ''}`}.${m.packaging === 'war' ? 'war' : 'jar'}`,
    };
    m.parentModule = parentOf(m)?.relative ?? null;
  }
  return list;
}

/** Where Maven keeps what it downloads: `localRepository` in ~/.m2/settings.xml, else ~/.m2/repository. */
function localRepository() {
  const home = require('os').homedir();
  try {
    const settings = fs.readFileSync(path.join(home, '.m2', 'settings.xml'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const found = /<localRepository>\s*([^<]+?)\s*<\/localRepository>/.exec(settings)?.[1];
    if (found) return found.replace(/^~(?=\/|$)/, home).replace(/\$\{user\.home\}/g, home);
  } catch {
    /* no settings.xml: the default */
  }
  return path.join(home, '.m2', 'repository');
}

/** A library's files in the local repository: its classes, sources and javadoc, and whether each is there. */
function libraryFiles(repo, { groupId, artifactId, version }) {
  if (!groupId || !artifactId || !version || /\$\{/.test(version)) return null;
  const dir = path.join(repo, ...groupId.split('.'), artifactId, version);
  const file = (suffix) => {
    const full = path.join(dir, `${artifactId}-${version}${suffix}.jar`);
    return { path: full, exists: fs.existsSync(full) };
  };
  return { classes: file(''), sources: file('-sources'), javadoc: file('-javadoc') };
}

/**
 * Libraries, IntelliJ's list: every dependency the modules declare that is
 * not another module of the project, once per version, with the modules that
 * use it and where its jars are. Only what the poms declare — what those bring
 * in turn is Maven's to resolve, not this.
 */
function librariesOf(modules) {
  const repo = localRepository();
  const byKey = new Map();
  for (const m of modules) {
    for (const lib of m.libraries ?? []) {
      if (lib.module) continue;
      const key = `${lib.groupId}:${lib.artifactId}:${lib.version ?? ''}`;
      const entry = byKey.get(key) ?? { key, groupId: lib.groupId, artifactId: lib.artifactId, version: lib.version, scopes: [], modules: [], managedBy: lib.managedBy, files: libraryFiles(repo, lib) };
      if (!entry.scopes.includes(lib.scope)) entry.scopes.push(lib.scope);
      if (!entry.modules.includes(m.relative)) entry.modules.push(m.relative);
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Facets, as IntelliJ detects them from what a module depends on: Spring, Web, JPA. */
function facetsOf(modules) {
  const out = [];
  for (const m of modules) {
    const libs = (m.libraries ?? []).map((lib) => `${lib.groupId}:${lib.artifactId}`);
    const has = (test) => libs.some((one) => test.test(one));
    if (m.springBoot || has(/^org\.springframework/)) out.push({ kind: 'Spring', module: m.relative });
    if (m.packaging === 'war' || has(/spring-boot-starter-web(flux)?$|:spring-web(mvc)?$|jakarta\.servlet/)) out.push({ kind: 'Web', module: m.relative });
    if (has(/spring-boot-starter-data-jpa$|hibernate-core$|jakarta\.persistence/)) out.push({ kind: 'JPA', module: m.relative });
  }
  return out;
}

/** Artifacts: what each module with code builds, and whether it has been built. */
function artifactsOf(modules) {
  const out = [];
  for (const m of modules) {
    if (!m.output) continue;
    const full = path.join(m.dir, m.output.artifact);
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch {
      stat = null;
    }
    out.push({ module: m.relative, name: `${m.artifactId}:${m.packaging === 'war' ? 'war' : 'jar'}`, path: full, built: Boolean(stat), size: stat?.size ?? null, builtAt: stat?.mtimeMs ?? null });
  }
  return out;
}

/** A module's folders as Maven lays them out, the ones that exist. */
function conventionalRoots(dir) {
  const out = {};
  const add = (rel, mark) => {
    if (fs.existsSync(path.join(dir, rel))) out[rel] = mark;
  };
  add('src/main/java', 'sources');
  add('src/main/kotlin', 'sources');
  add('src/main/resources', 'resources');
  add('src/test/java', 'tests');
  add('src/test/kotlin', 'tests');
  add('src/test/resources', 'test-resources');
  add('target', 'excluded');
  return out;
}

class ProjectStructure {
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'project-structure.json');
    this.data = readJson(this.file) ?? { roots: {}, sdks: [] };
    this.data.roots ??= {};
    this.data.sdks ??= [];
    this.data.recents ??= [];
  }

  /** Open Recent: the projects opened (a build file), newest first, the ones still on disk. */
  recents() {
    return this.data.recents.filter((one) => fs.existsSync(one.file));
  }

  remember(file, name) {
    if (!file || !fs.existsSync(file)) return this.recents();
    const entry = { file, name: name || path.basename(path.dirname(file)), openedAt: Date.now() };
    this.data.recents = [entry, ...this.data.recents.filter((one) => one.file !== file)].slice(0, 20);
    this.save();
    return this.recents();
  }

  forget(file) {
    this.data.recents = this.data.recents.filter((one) => one.file !== file);
    this.save();
    return this.recents();
  }

  /** The build file a folder is a project of, if it has one. */
  buildFileIn(dir) {
    for (const name of ['pom.xml', 'build.gradle.kts', 'build.gradle', 'settings.gradle.kts', 'settings.gradle']) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return file;
    }
    return null;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  get(root) {
    const own = this.data.roots[root] ?? {};
    return { sdk: own.sdk ?? null, languageLevel: own.languageLevel ?? null, marks: own.marks ?? {}, moduleSdk: own.moduleSdk ?? {}, moduleLevel: own.moduleLevel ?? {}, excludeFiles: own.excludeFiles ?? {}, compilerOutput: own.compilerOutput ?? null, name: own.name ?? null };
  }

  set(root, patch) {
    const current = this.data.roots[root] ?? {};
    const next = { ...current };
    if ('sdk' in patch) next.sdk = typeof patch.sdk === 'string' && patch.sdk ? patch.sdk : null;
    if ('languageLevel' in patch) next.languageLevel = typeof patch.languageLevel === 'string' && patch.languageLevel ? patch.languageLevel : null;
    if ('name' in patch) next.name = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : null;
    if (patch.moduleSdk && typeof patch.moduleSdk === 'object') {
      next.moduleSdk = { ...(current.moduleSdk ?? {}) };
      for (const [mod, home] of Object.entries(patch.moduleSdk)) {
        if (typeof home === 'string' && home) next.moduleSdk[mod] = home;
        else delete next.moduleSdk[mod];
      }
    }
    if ('compilerOutput' in patch) next.compilerOutput = typeof patch.compilerOutput === 'string' && patch.compilerOutput.trim() ? patch.compilerOutput.trim() : null;
    if (patch.excludeFiles && typeof patch.excludeFiles === 'object') {
      next.excludeFiles = { ...(current.excludeFiles ?? {}) };
      for (const [mod, patterns] of Object.entries(patch.excludeFiles)) {
        if (typeof patterns === 'string' && patterns.trim()) next.excludeFiles[mod] = patterns.trim().slice(0, 2000);
        else delete next.excludeFiles[mod];
      }
    }
    if (patch.moduleLevel && typeof patch.moduleLevel === 'object') {
      next.moduleLevel = { ...(current.moduleLevel ?? {}) };
      for (const [mod, level] of Object.entries(patch.moduleLevel)) {
        if (typeof level === 'string' && /^\d{1,2}$/.test(level)) next.moduleLevel[mod] = level;
        else delete next.moduleLevel[mod];
      }
    }
    if (patch.marks && typeof patch.marks === 'object') {
      let siblings = null;
      next.marks = { ...(current.marks ?? {}) };
      for (const [rel, mark] of Object.entries(patch.marks)) {
        const clean = path.posix.normalize(String(rel).replace(/^\/+|\/+$/g, ''));
        if (!clean || clean === '.') continue;
        // Outside the folder only inside a module the project names beside it (`../agent-ms/generated`), nowhere else.
        if (clean.split('/').includes('..') && !(siblings ??= this.#siblingModules(root)).some((one) => clean.startsWith(`${one}/`))) continue;
        if (mark && MARKS.has(mark)) next.marks[clean] = mark;
        else delete next.marks[clean];
      }
    }
    this.data.roots[root] = next;
    this.save();
    return this.get(root);
  }

  /** The modules of a project that live beside its folder, as `../name`. */
  #siblingModules(root) {
    try {
      return this.project(root).modules.map((one) => one.relative).filter((rel) => rel.startsWith('../') && !rel.split('/').slice(1).includes('..'));
    } catch {
      return [];
    }
  }

  sdks() {
    return this.data.sdks;
  }

  addSdk(home, name) {
    if (!home || !fs.existsSync(path.join(home, 'bin', 'java'))) return { ok: false, error: 'No bin/java under that folder: it is not a JDK home.' };
    if (!this.data.sdks.some((one) => one.home === home)) this.data.sdks.push({ home, name: name || path.basename(home) });
    this.save();
    return { ok: true, sdks: this.data.sdks };
  }

  removeSdk(home) {
    this.data.sdks = this.data.sdks.filter((one) => one.home !== home);
    this.save();
    return { ok: true, sdks: this.data.sdks };
  }

  /**
   * The modules of a project: the folder's own pom, every pom up to three
   * levels down, and every module a pom names — `<module>../agent-ms</module>`
   * beside the folder included, which is how a build-configs project lists
   * services that are checkouts of their own. A module named and not there is
   * said, in `missing`.
   */
  modules(root) {
    return this.project(root).modules;
  }

  project(root) {
    const out = [];
    const seen = new Set();
    const missing = [];
    const add = (dir) => {
      if (seen.has(dir)) return null;
      const pom = path.join(dir, 'pom.xml');
      if (!fs.existsSync(pom)) return null;
      const read = readPom(pom);
      if (!read) return null;
      seen.add(dir);
      const { name: displayName, ...rest } = read;
      const one = { dir, relative: path.relative(root, dir) || '.', name: read.artifactId ?? path.basename(dir), displayName: displayName ?? null, ...rest, roots: conventionalRoots(dir) };
      out.push(one);
      return one;
    };
    const visit = (dir, depth) => {
      add(dir);
      if (depth >= 3) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
        visit(path.join(dir, entry.name), depth + 1);
      }
    };
    visit(root, 0);
    // What the poms name, followed wherever it points, a few rounds deep: an aggregator of aggregators.
    for (let at = 0; at < out.length && out.length < 400; at += 1) {
      const from = out[at];
      for (const name of from.modules ?? []) {
        const dir = path.resolve(from.dir, name);
        if (seen.has(dir)) continue;
        if (!add(dir)) missing.push({ from: from.relative, name, dir });
      }
    }
    const modules = resolveModules(out);
    return { modules, missing, libraries: librariesOf(modules), facets: facetsOf(modules), artifacts: artifactsOf(modules) };
  }

  /** The JDK a run in `dir` should use: the module's own, else the project's, else none (the run decides). */
  sdkFor(root, dir) {
    const own = this.data.roots[root];
    if (!own) return null;
    const relative = path.relative(root, dir) || '.';
    return own.moduleSdk?.[relative] ?? own.sdk ?? null;
  }

  /** Every configured root that contains `dir`, the closest first. */
  rootOf(dir) {
    return Object.keys(this.data.roots)
      .filter((root) => dir === root || dir.startsWith(root + path.sep))
      .sort((a, b) => b.length - a.length)[0] ?? null;
  }
}

module.exports = { ProjectStructure, readPom, conventionalRoots, resolveModules, interpolate, librariesOf, facetsOf };
