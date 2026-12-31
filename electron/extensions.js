'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readPermissions, PERMISSIONS } = require('./extension-permissions');

/**
 * Extensions: the parts of the app that ship with it but do not have to be on.
 *
 * An extension is a folder with a manifest in it. The manifest says what the
 * extension adds; the app keeps a record of which ones are installed and at what
 * version. An extension may also bring its own code — a file that turns the text
 * of a document into HTML — and that is what makes it an extension rather than a
 * switch: the app has no idea how to read a delimited file, and the extension
 * that reads one is what teaches it.
 *
 * This file never runs that code. It reads it and hands it over as text, and the
 * renderer runs it in a worker built from a blob: no DOM, no modules, no
 * filesystem, and no way back into the app. What it returns is put in a frame
 * that runs no scripts. So the worst an extension can do to a document is
 * describe it badly.
 *
 * The one thing that is not shut off is the network — a worker can still fetch.
 * Saying so is better than implying a wall that is not there.
 *
 * Two places are looked in. The ones in the repository ship with the app and can
 * be turned off but not removed; the ones under the user's data directory are
 * theirs, and can come and go. Everything below is pure apart from the reading.
 */

/** Everything a manifest must have before it is worth listing. */
function validate(manifest) {
  if (!manifest || typeof manifest !== 'object') return 'not an object';
  if (!manifest.id || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.id)) return 'needs a lowercase id';
  if (!manifest.name) return 'needs a name';
  if (!manifest.version || !/^\d+\.\d+\.\d+/.test(manifest.version)) return 'needs a version like 1.2.3';
  const { error } = readPermissions(manifest.permissions);
  if (error) return error;
  return null;
}

/** Read one folder, or say why it could not be read. */
function readManifest(dir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(dir, 'extension.json'), 'utf8');
  } catch {
    return null; // not an extension folder; not an error
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    return { broken: true, dir, error: `its manifest is not valid JSON — ${String(error?.message ?? error)}` };
  }
  const wrong = validate(manifest);
  if (wrong) return { broken: true, dir, id: manifest.id, error: `its manifest ${wrong}` };

  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    /*
     * What it may ask the app to do. Only enforced for extensions that did not
     * ship with the app; see extension-permissions.js.
     */
    permissions: readPermissions(manifest.permissions).permissions,
    /** Where it was installed from, when it was installed from somewhere: repo and commit. */
    source: readSource(dir),
    author: manifest.author ?? null,
    summary: manifest.summary ?? '',
    description: manifest.description ?? '',
    contributes: manifest.contributes ?? {},
    /** Built-ins only: installed on the first run that sees it, not just offered. See `seedExtensions`. */
    installOnUpgrade: manifest.installOnUpgrade === true,
    /*
     * What it looks like. Only the names travel with the listing — the images
     * themselves are asked for when somebody opens the extension, because a
     * gallery that carried them would be a gallery that costs megabytes to
     * redraw.
     */
    screenshots: pictures(manifest),
    dir,
  };
}

/**
 * The record the installer leaves beside a downloaded extension. Written by the
 * app after unpacking, so an extension cannot bring its own and claim a
 * provenance it does not have.
 */
function readSource(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, '.source.json'), 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.repo) return null;
    return {
      repo: String(raw.repo),
      commit: raw.commit ? String(raw.commit) : null,
      ref: raw.ref ? String(raw.ref) : null,
      reviewed: raw.reviewed === true,
      installedAt: Number(raw.installedAt) || null,
    };
  } catch {
    return null;
  }
}

/** Every extension under a directory, in name order. */
function discover(root, { builtIn = false } = {}) {
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    // Dot-folders are the installer's own: downloads being checked, and the old
    // copy of an extension while a new one takes its place.
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const manifest = readManifest(path.join(root, entry.name));
    if (manifest) found.push({ ...manifest, builtIn });
  }
  return found.sort((a, b) => String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
}

/**
 * Compare two versions, the small way.
 *
 * Numbers separated by dots, and anything after the third is ignored. Not
 * semver: this decides whether a button says "Update", and the answer only has
 * to be right about which of two numbers came later.
 */
function compareVersions(a, b) {
  const parts = (value) => String(value ?? '0').split(/[.\-+]/).slice(0, 3).map((n) => Number(n) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i += 1) {
    if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) > (right[i] ?? 0) ? 1 : -1;
  }
  return 0;
}

/**
 * What the gallery shows: every extension, and where it stands.
 *
 * Four states, and they are different questions. *Not installed* is an offer.
 * *Installed* is done. *An update* is the same extension at a version the app
 * has newer than the one that was installed. And *gone* is an extension that was
 * installed and whose folder is no longer there — which must be shown rather
 * than silently dropped, because something is contributing nothing and the
 * person is entitled to know why.
 */
function gallery(available, installed) {
  const byId = new Map(installed.map((row) => [row.id, row]));
  const rows = available.map((manifest) => {
    const record = byId.get(manifest.id);
    const status = !record
      ? 'available'
      : compareVersions(manifest.version, record.version) > 0
        ? 'update'
        : 'installed';
    return {
      ...manifest,
      status,
      installedVersion: record?.version ?? null,
      installedAt: record?.installedAt ?? null,
      enabled: record ? record.enabled !== false : false,
    };
  });

  const seen = new Set(available.map((manifest) => manifest.id));
  for (const record of installed) {
    if (seen.has(record.id)) continue;
    rows.push({
      id: record.id,
      name: record.name ?? record.id,
      version: record.version,
      installedVersion: record.version,
      installedAt: record.installedAt ?? null,
      summary: '',
      description: '',
      contributes: {},
      builtIn: false,
      permissions: [],
      source: null,
      enabled: record.enabled !== false,
      screenshots: [],
      status: 'gone',
    });
  }
  return rows;
}

/**
 * The preview kinds an installed extension turns on.
 *
 * The app knows how to render each kind; what the extension decides is whether
 * that renderer is offered at all, and for which files. A disabled extension
 * contributes nothing, which is the whole of what "not installed" means here.
 */
function previewRules(rows) {
  const rules = [];
  for (const row of rows) {
    if (row.status === 'available' || row.status === 'gone' || !row.enabled) continue;
    for (const preview of row.contributes?.previews ?? []) {
      if (!preview?.kind) continue;
      rules.push({
        kind: preview.kind,
        extensions: (preview.extensions ?? []).map((value) => String(value).toLowerCase()),
        files: (preview.files ?? []).map((value) => String(value).toLowerCase()),
        prefixes: (preview.prefixes ?? []).map((value) => String(value).toLowerCase()),
        // The file inside the extension that does the rendering, if it brings
        // its own. Without one the kind has to be something the app already
        // knows how to draw.
        render: preview.render ? String(preview.render) : null,
        from: row.id,
        // Shipped with the app: may call anything the host offers. Otherwise only what it asked for.
        trusted: row.builtIn === true,
        permissions: row.permissions ?? [],
        dir: row.dir ?? null,
      });
    }
  }
  return rules;
}

/**
 * The panels an installed extension contributes.
 *
 * A preview turns the text of a file into HTML and stops there. A panel is a
 * different animal: it is a view somebody works in, so it has to react to a
 * click, ask the app a question and get an answer back. That is why a panel
 * brings a whole document rather than a render function — it is shown in a
 * sandboxed frame that runs its scripts in an origin of its own, and talks to
 * the app through messages rather than by reaching into it.
 *
 * `needs` is the panel saying what it cannot work without, so the app can say
 * why it is empty instead of drawing an empty thing. It is a fixed vocabulary
 * rather than free text: the renderer has to know how to satisfy each one, and
 * a panel asking for something nobody implements would be offered in places it
 * cannot possibly work.
 */
const PANEL_NEEDS = [
  /** A git repository, which the panel is opened from and told the root of. */
  'repository',
  /** A cluster in kubeconfig. Nothing about the folder, so it opens from anywhere. */
  'kubernetes',
  /** A folder, any folder: the one a Files tab is on, whether or not it is a repository. */
  'folder',
  /** A Maven or Gradle project: a folder with a pom.xml or a Gradle build at or above it. */
  'build',
];

/**
 * Icons a launcher may ask for. A fixed vocabulary rather than an image the
 * extension brings: the activity bar is the app's own chrome, drawn in its
 * own hand, and an arbitrary picture there would be the one thing on it that
 * looked like somebody else's.
 */
const PANEL_ICONS = ['review', 'send', 'teams', 'jenkins', 'remote', 'timelogbook', 'tasks', 'kubrik', 'database', 'forward', 'org', 'team', 'screen', 'computers'];

/** The things the app pushes that a panel may ask to hear about, beyond its own subject. */
const PANEL_LISTENS = ['spring', 'review', 'teams', 'jenkins', 'remote', 'timelogbook', 'tasks', 'kubrik', 'pf', 'js', 'rc', 'computers'];

function panelViews(rows) {
  const panels = [];
  for (const row of rows) {
    if (row.status === 'available' || row.status === 'gone' || !row.enabled) continue;
    for (const panel of row.contributes?.panels ?? []) {
      if (!panel?.id || !panel.render) continue;
      // A need nobody can satisfy is a panel offered nowhere and failing
      // nowhere; better a sentence on the gallery than silence.
      const needs = panel.needs ? String(panel.needs) : null;
      if (needs && !PANEL_NEEDS.includes(needs)) {
        panels.push({
          id: String(panel.id),
          title: String(panel.title ?? panel.id),
          summary: String(panel.summary ?? ''),
          needs,
          render: String(panel.render),
          from: row.id,
          // Shipped with the app: may call anything the host offers. Otherwise only what it asked for.
          trusted: row.builtIn === true,
          permissions: row.permissions ?? [],
          dir: row.dir ?? null,
          error: `it needs "${needs}", which this app does not know how to provide`,
        });
        continue;
      }
      panels.push({
        id: String(panel.id),
        title: String(panel.title ?? panel.id),
        summary: String(panel.summary ?? ''),
        needs: panel.needs ? String(panel.needs) : null,
        // Only the names the app knows: a panel is told about what it asked
        // for, and a stream it never asked for is a stream it never gets.
        // What the app pushes is data too: a downloaded panel hears only what it has permission to ask for.
        listens: Array.isArray(panel.listens)
          ? panel.listens
            .map(String)
            .filter((name) => PANEL_LISTENS.includes(name))
            .filter((name) => row.builtIn === true || (row.permissions ?? []).some((held) => held === name || held === `${name}.read`))
          : [],
        /*
         * A button of its own in the activity bar, while the extension is
         * installed and on. Only for a view about the app rather than a folder:
         * a panel that needs a repository has nothing to show when opened from
         * a place that is not one, and is started from its folder instead.
         */
        launcher: panel.launcher === true && !needs,
        icon: PANEL_ICONS.includes(String(panel.icon)) ? String(panel.icon) : null,
        render: String(panel.render),
        from: row.id,
        // Shipped with the app: may call anything the host offers. Otherwise only what it asked for.
        trusted: row.builtIn === true,
        permissions: row.permissions ?? [],
        dir: row.dir ?? null,
      });
    }
  }
  return panels;
}

/**
 * What an extension may switch on in the terminal itself.
 *
 * A fixed vocabulary, the way `PANEL_NEEDS` is: the terminal runs in the app's
 * own renderer, where no extension code ever runs, so each of these is
 * something the app already knows how to do and the extension decides whether
 * it is done. A name the app does not know is reported rather than dropped.
 */
const TERMINAL_FEATURES = [
  /** Pause a program that writes faster than the screen can draw, instead of freezing behind it. */
  'flow-control',
  /** Selecting text copies it. */
  'copy-on-select',
  /** `src/app.ts:12:4` in the output opens the file, at the line. */
  'path-links',
  /** A paste of several lines into a plain shell asks first: each line would run. */
  'paste-guard',
  /** Scrolled up while output arrives: say so, and offer the way back down. */
  'jump-to-bottom',
  /** What was on screen comes back after the app restarts. */
  'keep-scrollback',
  /** Find with case, whole word and regular expressions. */
  'find-options',
];

/** A colour a palette may use: hex, nothing that could be read as anything else. */
const HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;

/** The colours a palette is made of. Anything else in its `theme` is ignored. */
const PALETTE_KEYS = [
  'background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
];

/** One palette from a manifest, or the reason it is not one. */
function readPalette(raw, from) {
  if (!raw || typeof raw !== 'object') return { error: 'a palette must be an object' };
  const id = String(raw.id ?? '');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return { error: `palette "${id}" needs a lowercase id` };
  const theme = {};
  for (const key of PALETTE_KEYS) {
    const value = raw.theme?.[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !HEX.test(value)) return { error: `palette "${id}": ${key} is not a hex colour` };
    theme[key] = value;
  }
  if (!theme.background || !theme.foreground) return { error: `palette "${id}" needs a background and a foreground` };
  return {
    palette: {
      // Prefixed, so an extension cannot quietly replace one of the app's own.
      id: `${from}:${id}`,
      name: String(raw.name ?? id).slice(0, 40),
      mode: raw.mode === 'light' ? 'light' : 'dark',
      theme,
      from,
    },
  };
}

/**
 * Everything the installed, switched-on extensions add to the terminal.
 *
 * Palettes are data and come from anywhere; features are the app's own code,
 * named by the extension. Both are off the moment the extension is.
 */
function terminalContributions(rows) {
  const features = new Set();
  const palettes = [];
  const problems = [];
  const from = [];
  for (const row of rows) {
    if (row.status === 'available' || row.status === 'gone' || !row.enabled) continue;
    const terminal = row.contributes?.terminal;
    if (!terminal || typeof terminal !== 'object') continue;
    from.push(row.id);
    for (const name of Array.isArray(terminal.features) ? terminal.features : []) {
      if (TERMINAL_FEATURES.includes(String(name))) features.add(String(name));
      else problems.push({ from: row.id, error: `it asks the terminal for "${name}", which this app does not know` });
    }
    for (const raw of Array.isArray(terminal.palettes) ? terminal.palettes : []) {
      const { palette, error } = readPalette(raw, row.id);
      if (palette) palettes.push(palette);
      else problems.push({ from: row.id, error });
    }
  }
  return { features: TERMINAL_FEATURES.filter((name) => features.has(name)), palettes, problems, from };
}

/**
 * Read a file an extension brought, refusing anything outside its own folder.
 *
 * Shared by previews and panels because it is the same question both times, and
 * a containment check written twice is a containment check that will one day
 * only be right once.
 */
function readInside(dir, relative) {
  const target = path.resolve(dir, relative);
  if (!target.startsWith(path.resolve(dir) + path.sep)) {
    return { source: null, error: 'it points outside the extension folder' };
  }
  try {
    return { source: fs.readFileSync(target, 'utf8'), error: null };
  } catch (error) {
    return { source: null, error: `it could not be read — ${String(error?.message ?? error)}` };
  }
}

/** The image kinds an extension may show of itself, and what a browser calls each. */
const PICTURE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/** No screenshot is worth this much of a message. Well past a real one. */
const PICTURE_LIMIT = 4 * 1024 * 1024;

/**
 * A picture an extension shows of itself, as a data URI.
 *
 * Read on demand rather than sent with the listing: the gallery is broadcast
 * whenever anything is installed or turned off, and putting four screenshots in
 * every one of those means megabytes crossing a bridge for a panel nobody has
 * opened. This is asked for by the one detail pane looking at them.
 *
 * As a data URI rather than a path because the renderer is not served from the
 * filesystem — a `file://` image in a page loaded over http is simply not
 * fetched, silently — and because it keeps the containment check in one place:
 * an extension cannot name `../../../.ssh/id_rsa` and have the app hand it
 * over.
 */
function readPicture(dir, relative) {
  const target = path.resolve(dir, relative);
  if (!target.startsWith(path.resolve(dir) + path.sep)) return null;
  const type = PICTURE_TYPES[path.extname(target).toLowerCase()];
  if (!type) return null;
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > PICTURE_LIMIT) return null;
    return `data:${type};base64,${fs.readFileSync(target).toString('base64')}`;
  } catch {
    return null;
  }
}

/** What a manifest says it looks like: `screenshots`, each with a caption or not. */
function pictures(manifest) {
  const listed = manifest?.contributes?.screenshots ?? manifest?.screenshots ?? [];
  return listed
    .map((entry) => (typeof entry === 'string' ? { file: entry, caption: '' } : entry))
    .filter((entry) => entry?.file)
    .map((entry) => ({ file: String(entry.file), caption: String(entry.caption ?? '') }));
}

/** The panels, with the document each one is. */
function withPanelSources(panels) {
  return panels.map((panel) => {
    if (panel.error) return { ...panel, source: null };
    if (!panel.dir) return { ...panel, source: null, error: 'the extension has no folder' };
    const { source, error } = readInside(panel.dir, panel.render);
    return error ? { ...panel, source: null, error } : { ...panel, source };
  });
}

/**
 * Load the code an extension renders with.
 *
 * Read here and handed over as text rather than imported: it is going to be run
 * in a worker built from a blob, which is the only way to give it no DOM, no
 * modules and no way back into the app. A file that cannot be read is reported
 * on the rule rather than dropped — an extension that says it renders something
 * and then does not is worth a sentence on screen.
 */
/**
 * Run before a downloaded extension's renderer: no way to reach the network.
 *
 * A preview is handed the text of a file, and a renderer that could fetch could
 * send that text anywhere. The packaged app's policy already refuses network to
 * its workers; this does not rely on that. Every door is shut on the object and
 * on each prototype it inherits from, and the constructors that could start a
 * fresh worker with fresh globals go too.
 */
const NO_NETWORK = `;(function () {
  var refuse = function () { throw new Error('an extension renderer has no network'); };
  var names = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'Worker', 'SharedWorker', 'WebTransport', 'BroadcastChannel'];
  for (var o = self; o; o = Object.getPrototypeOf(o)) {
    for (var i = 0; i < names.length; i += 1) {
      try { Object.defineProperty(o, names[i], { value: refuse, writable: false, configurable: false }); } catch (e) {}
    }
  }
})();
`;

function withSources(rules) {
  return rules.map((rule) => {
    if (!rule.render || !rule.dir) return { ...rule, source: null };
    // Nothing outside the extension's own folder, whatever the manifest says.
    const { source, error } = readInside(rule.dir, rule.render);
    if (error) return { ...rule, source: null, error: `its renderer: ${error}` };
    return { ...rule, source: rule.trusted ? source : NO_NETWORK + source };
  });
}

/* ------------------------------------------------------------------------ */
/* Language extensions                                                       */
/* ------------------------------------------------------------------------ */

/**
 * The language contract: what an installed extension teaches the editor and
 * the explorer about a kind of file. See docs/language-extensions.md.
 *
 * The app knows nothing about any language. An extension declares the files
 * it speaks for and brings a provider — code the renderer runs in a worker,
 * like a preview's renderer — that answers questions about a document in the
 * shape the Language Server Protocol asks them. Everything else it may bring
 * is data: a lexical grammar for instant colour, icons, rules for the
 * explorer, menu entries, colour themes and settings. Data cannot do anything,
 * which is why so much of the contract is data.
 */

/** What a provider may say it can do. Anything else in the list is ignored. */
const LANGUAGE_CAPABILITIES = [
  'semanticTokens', 'symbols', 'diagnostics', 'folding', 'completion', 'definition', 'references',
  'hover', 'format', 'describe', 'project', 'projectRoots', 'newFile', 'mavenAction', 'rename', 'context', 'optimizeImports', 'generate', 'qualifiedName', 'locate', 'findSymbol', 'types', 'classify', 'classAt',
];

/**
 * A build an entry asks for, as data: which tool, which goals, which flags,
 * and whether a module its folder imports is run from that reactor. The app
 * resolves the module and checks every word before anything runs.
 */
function cleanBuildAction(action) {
  // Or a service: run, debug, or show the applications of the folder (the Spring Boot extension's Services).
  if (action && typeof action === 'object' && ['run', 'debug', 'open'].includes(action.service)) return { service: action.service };
  const build = action && typeof action === 'object' ? action.build : null;
  if (!build || typeof build !== 'object') return null;
  const tool = build.tool === 'gradle' ? 'gradle' : 'maven';
  const goals = strings(build.goals, 12).filter((goal) => /^[\w.:-]+$/.test(goal));
  if (!goals.length) return null;
  return {
    build: {
      tool,
      goals,
      extra: strings(build.extra, 12),
      fromReactor: build.fromReactor !== false,
      alsoMake: build.alsoMake === true,
      reload: build.reload === true,
    },
  };
}

/** Shapes the app draws an icon in. A fixed vocabulary, for the same reason panel icons are. */
const ICON_SHAPES = ['circle', 'square', 'rounded', 'diamond', 'hexagon', 'file', 'folder', 'package', 'cube', 'stack', 'gear', 'info', 'library', 'spring'];
const ICON_OVERLAYS = ['test', 'main', 'lock', 'dot', 'error', 'sealed', 'final', 'deprecated', 'source', 'resources'];
/** SVG path data and nothing else: no way to smuggle markup in through an icon. */
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9 .,\-eE]{1,2000}$/;
const COLOUR = /^(#[0-9a-fA-F]{3,8}|var\(--[a-z0-9-]+\)|[a-z]+)$/;

function cleanIcon(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const shape = ICON_SHAPES.includes(spec.shape) ? spec.shape : 'file';
  const icon = { shape };
  if (spec.color && COLOUR.test(String(spec.color))) icon.color = String(spec.color);
  if (spec.letter) icon.letter = String(spec.letter).slice(0, 2);
  if (spec.overlay && ICON_OVERLAYS.includes(spec.overlay)) icon.overlay = spec.overlay;
  if (spec.path && PATH_DATA.test(String(spec.path))) icon.path = String(spec.path);
  if (spec.outline === true) icon.outline = true;
  return icon;
}

/** A regular expression from a manifest, or null if it is not one. */
function cleanPattern(source) {
  if (typeof source !== 'string' || source.length > 400) return null;
  try {
    new RegExp(source);
    return source;
  } catch {
    return null;
  }
}

function strings(list, max = 400) {
  return (Array.isArray(list) ? list : []).slice(0, max).map(String);
}

function active(row) {
  return !(row.status === 'available' || row.status === 'gone' || !row.enabled);
}

/** Every language an installed extension speaks, with its provider's code. */
function languageRules(rows) {
  const rules = [];
  for (const row of rows) {
    if (!active(row)) continue;
    for (const language of row.contributes?.languages ?? []) {
      if (!language?.id || !/^[a-z0-9][a-z0-9-]*$/.test(String(language.id))) continue;
      const rule = {
        id: String(language.id),
        name: String(language.name ?? language.id),
        extensions: strings(language.extensions).map((value) => value.toLowerCase().replace(/^\./, '')),
        files: strings(language.files).map((value) => value.toLowerCase()),
        priority: Number.isFinite(Number(language.priority)) ? Number(language.priority) : 0,
        capabilities: strings(language.capabilities).filter((name) => LANGUAGE_CAPABILITIES.includes(name)),
        lexical: language.lexical && typeof language.lexical === 'object' ? language.lexical : null,
        comments: language.comments && typeof language.comments === 'object' ? language.comments : null,
        indent: language.indent && typeof language.indent === 'object' ? language.indent : null,
        brackets: Array.isArray(language.brackets) ? language.brackets.slice(0, 8).map((pair) => strings(pair, 2)) : null,
        provider: language.provider ? String(language.provider) : null,
        from: row.id,
        trusted: row.builtIn === true,
        dir: row.dir ?? null,
      };
      rules.push(rule);
    }
  }
  return rules;
}

/** The provider's code, read from inside the extension; a downloaded one gets no network. */
function withLanguageSources(rules) {
  return rules.map((rule) => {
    if (!rule.provider || !rule.dir) return { ...rule, source: null };
    const { source, error } = readInside(rule.dir, rule.provider);
    if (error) return { ...rule, source: null, error: `its provider: ${error}` };
    return { ...rule, source: rule.trusted ? source : NO_NETWORK + source };
  });
}

/**
 * Everything else a language extension brings that is data: icons, explorer
 * rules, menus, themes and settings. Merged across extensions; where two say
 * something about the same key, the higher priority wins, then the one that
 * shipped with the app.
 */
function workbenchContributions(rows) {
  const out = {
    icons: {},
    fileIcons: { extensions: {}, names: {}, folders: {} },
    describe: [],
    folders: [],
    markers: [],
    nesting: [],
    views: [],
    projectFiles: [],
    sync: [],
    menus: [],
    codeThemes: [],
    configuration: [],
  };
  const ordered = rows.filter(active).sort((a, b) => Number(Boolean(a.builtIn)) - Number(Boolean(b.builtIn)));
  for (const row of ordered) {
    const c = row.contributes ?? {};
    const priority = Number(c.priority ?? 0) || 0;
    for (const [id, spec] of Object.entries(c.icons ?? {})) {
      const icon = cleanIcon(spec);
      if (icon && /^[a-z0-9][a-z0-9-]*$/.test(id)) out.icons[id] = { ...icon, from: row.id };
    }
    const fi = c.fileIcons ?? {};
    for (const [key, icon] of Object.entries(fi.extensions ?? {})) out.fileIcons.extensions[key.toLowerCase()] = String(icon);
    for (const [key, icon] of Object.entries(fi.names ?? {})) out.fileIcons.names[key.toLowerCase()] = String(icon);
    for (const [key, icon] of Object.entries(fi.folders ?? {})) out.fileIcons.folders[key.toLowerCase()] = String(icon);
    const explorer = c.explorer ?? {};
    if (Array.isArray(explorer.describe)) {
      out.describe.push({ extensions: strings(explorer.describe).map((e) => e.toLowerCase()), language: String(explorer.describeWith ?? ''), from: row.id });
    }
    for (const rule of explorer.folders ?? []) {
      const match = cleanPattern(rule?.match);
      if (!match) continue;
      out.folders.push({ match, icon: rule.icon ? String(rule.icon) : null, label: rule.label ? String(rule.label) : '', tint: rule.tint && COLOUR.test(String(rule.tint)) ? String(rule.tint) : null, priority: Number(rule.priority ?? priority) || 0, from: row.id });
    }
    for (const marker of explorer.markers ?? []) {
      if (!marker?.file) continue;
      // `contains`: what the file must say, for a marker as common as package.json to mean one kind of project.
      const contains = marker.contains === undefined ? null : cleanPattern(marker.contains);
      if (marker.contains !== undefined && !contains) continue;
      out.markers.push({
        file: String(marker.file),
        contains,
        icon: marker.icon ? String(marker.icon) : null,
        label: marker.label ? String(marker.label) : '',
        priority: Number(marker.priority ?? 0) || 0,
        from: row.id,
      });
    }
    // Files drawn under another one, the way an IDE nests a component's template under its class.
    for (const rule of explorer.nesting ?? []) {
      const parent = cleanPattern(rule?.parent);
      const children = strings(rule?.children, 16).filter((child) => child && !child.includes('/'));
      if (!parent || !children.length) continue;
      out.nesting.push({ parent, children, setting: rule.setting ? String(rule.setting) : null, from: row.id });
    }
    for (const view of explorer.views ?? []) {
      if (!view?.id || !view?.title) continue;
      out.views.push({ id: String(view.id), title: String(view.title), language: String(view.language ?? ''), from: row.id });
    }
    if (explorer.sync && (explorer.sync.command || cleanBuildAction(explorer.sync.action)) && Array.isArray(explorer.sync.files)) {
      out.sync.push({
        files: strings(explorer.sync.files).map((name) => name.toLowerCase()),
        command: explorer.sync.command ? String(explorer.sync.command) : '',
        action: cleanBuildAction(explorer.sync.action),
        args: explorer.sync.args && typeof explorer.sync.args === 'object' ? explorer.sync.args : {},
        language: String(explorer.sync.language ?? ''),
        title: String(explorer.sync.title ?? 'Load changes'),
        from: row.id,
      });
    }
    if (explorer.projectFiles) {
      const pf = explorer.projectFiles;
      // `detect`: what makes a folder this language's project, when a project file alone does not (package.json).
      const detect = Array.isArray(pf.detect)
        ? pf.detect
            .slice(0, 16)
            .map((d) => (typeof d === 'string' ? { file: d, contains: null } : { file: String(d?.file ?? ''), contains: d?.contains === undefined ? null : cleanPattern(d.contains) }))
            .filter((d) => d.file && !d.file.includes('/'))
        : null;
      out.projectFiles.push({ language: String(pf.language ?? ''), extensions: strings(pf.extensions), names: strings(pf.names), read: strings(pf.read), detect, from: row.id });
    }
    for (const item of c.menus?.explorer ?? []) {
      const action = cleanBuildAction(item?.action);
      if (!item?.id || !item?.title || (!item?.command && !action)) continue;
      out.menus.push({
        id: String(item.id),
        title: String(item.title),
        group: String(item.group ?? ''),
        icon: item.icon ? String(item.icon) : null,
        command: item.command ? String(item.command) : '',
        action,
        language: String(item.language ?? ''),
        args: item.args && typeof item.args === 'object' ? item.args : {},
        ask: item.ask ? String(item.ask) : null,
        when: {
          folder: cleanPattern(item.when?.folder),
          file: cleanPattern(item.when?.file),
          // A file the folder must hold for the entry to apply: `pom.xml` makes it a module's.
          marker: item.when?.marker ? String(item.when.marker).replace(/[^\w.-]/g, '') : null,
          // A badge the file's language gave it when describing it: `main` is a file that can be run.
          badge: item.when?.badge ? String(item.when.badge).replace(/[^\w-]/g, '') : null,
        },
        from: row.id,
      });
    }
    for (const theme of c.codeThemes ?? []) {
      if (!theme?.id || !theme?.name) continue;
      out.codeThemes.push({ ...theme, id: String(theme.id), name: String(theme.name), dark: theme.dark !== false, from: row.id });
    }
    if (c.configuration && typeof c.configuration === 'object') {
      out.configuration.push({ extension: row.id, title: String(c.configuration.title ?? row.name), properties: c.configuration.properties ?? {} });
    }
  }
  out.folders.sort((a, b) => b.priority - a.priority);
  out.markers.sort((a, b) => b.priority - a.priority);
  return out;
}

/**
 * The registry's listing, folded into the gallery.
 *
 * Something listed and not on this machine is an offer, drawn from the listing.
 * Something listed and installed from the registry is an update when the
 * listing is newer. An extension that ships with the app is never replaced from
 * the registry, even under the same id: the app's copy is the one it was built
 * and tested with.
 */
function withCatalog(rows, entries) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const out = rows.map((row) => {
    const entry = entries.find((candidate) => candidate.id === row.id);
    if (!entry || row.builtIn) return row;
    const listed = { repo: entry.repo, commit: entry.commit, version: entry.version, permissions: entry.permissions };
    const newer = row.status !== 'gone' && compareVersions(entry.version, row.version) > 0;
    return { ...row, listed, status: newer ? 'update' : row.status };
  });
  for (const entry of entries) {
    if (byId.has(entry.id)) continue;
    out.push({
      id: entry.id,
      name: entry.name,
      version: entry.version,
      author: entry.author,
      summary: entry.summary,
      description: entry.description,
      contributes: {},
      permissions: entry.permissions,
      source: null,
      listed: { repo: entry.repo, commit: entry.commit, version: entry.version, permissions: entry.permissions },
      remote: true,
      builtIn: false,
      enabled: false,
      screenshots: [],
      installedVersion: null,
      installedAt: null,
      status: 'available',
    });
  }
  return out;
}

module.exports = {
  languageRules,
  withLanguageSources,
  workbenchContributions,
  LANGUAGE_CAPABILITIES,
  cleanIcon,
  withCatalog,
  NO_NETWORK,
  readSource,
  PERMISSIONS,
  PANEL_LISTENS,
  PANEL_ICONS,
  readManifest,
  discover,
  gallery,
  compareVersions,
  previewRules,
  withSources,
  panelViews,
  withPanelSources,
  PANEL_NEEDS,
  TERMINAL_FEATURES,
  terminalContributions,
  validate,
  readPicture,
  pictures,
};
