'use strict';

/**
 * Code Reviewer: every rule that decides something, and nothing that does anything.
 *
 * This is the part of the reviewer that was ported rule for rule from AI Code
 * Reviewer, the desktop app it clones. Each rule there cost a real mistake to
 * learn — a review that ran blind, a merge button that could never be pressed, a
 * PR reviewed twenty-five times end to end — and the comments say which. Keeping
 * them in one file with no process, no network and no database is what lets
 * `test/review-rules.test.js` hold every one of them still.
 */

// ---------------------------------------------------------------------------
// Depth and project kind
// ---------------------------------------------------------------------------

/**
 * How deep a review goes. The three levels do not only change the prompt: they
 * change which tools the subprocess is allowed and which model runs, because a
 * level that asks for depth without giving access to history deepens nothing.
 */
const DEPTHS = {
  LIGHT: {
    label: 'Light',
    blurb: 'Only the diff. Obvious blockers. Fast and cheap.',
    model: 'haiku',
    // Read-only git subcommands the model tries anyway are included: each denial
    // costs tokens retrying and buys no safety, because none of them writes.
    tools: ['Read', 'Grep', 'Glob', 'Bash(git diff *)', 'Bash(git rev-parse *)', 'Bash(git status *)', 'Bash(git ls-files *)'],
    instructions: [
      'PROFUNDIDAD: LIVIANA',
      'Mirá únicamente el diff. No abras el historial ni leas archivos completos, salvo que',
      'una parte del diff sea incomprensible sin ese contexto. Reportá sólo lo que frenaría',
      'el merge: bugs claros, agujeros de seguridad y violaciones explícitas de un CLAUDE.md.',
      'Máximo 3 hallazgos. Ante la duda, no lo reportes.',
    ].join('\n'),
  },
  INTERMEDIATE: {
    label: 'Intermediate',
    blurb: 'Diff plus whole files where needed. The default balance.',
    model: 'sonnet',
    tools: [
      'Read', 'Grep', 'Glob',
      'Bash(git diff *)', 'Bash(git show *)', 'Bash(git ls-tree *)', 'Bash(git rev-parse *)',
      'Bash(git status *)', 'Bash(git ls-files *)', 'Bash(git cat-file *)',
    ],
    instructions: [
      'PROFUNDIDAD: INTERMEDIA',
      'Leé el diff completo y, para lo que sea sutil, abrí el archivo entero en la rama del PR',
      'para ver el contexto que el diff recorta. Sumá a los bloqueantes: manejo de errores,',
      'casos borde, y consistencia con el código vecino. Hasta 6 hallazgos, priorizados.',
    ].join('\n'),
  },
  HEAVY: {
    label: 'Deep',
    blurb: 'Adds history, regressions and adversarial checking of every finding.',
    model: 'opus',
    tools: [
      'Read', 'Grep', 'Glob',
      'Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)',
      'Bash(git blame *)', 'Bash(git ls-tree *)', 'Bash(git rev-parse *)',
      'Bash(git status *)', 'Bash(git ls-files *)', 'Bash(git cat-file *)',
      'Bash(git merge-base *)', 'Bash(git describe *)',
    ],
    instructions: [
      'PROFUNDIDAD: PROFUNDA',
      'Además de todo lo anterior:',
      '- Mirá el historial del código tocado (`git log`, `git blame`) y detectá si el cambio',
      '  revierte un fix anterior o rompe una invariante que un commit previo estableció.',
      '- Buscá interacciones que el diff no muestra: quién más llama a lo que cambió.',
      '- Si hay migraciones, compará su numeración contra la rama destino.',
      '- Antes de escribir cada hallazgo, intentá refutarlo. Si no resiste, descartalo.',
      'Sin tope de hallazgos, pero cada uno verificado contra el código, no inferido.',
    ].join('\n'),
  },
};

const KINDS = {
  BACKEND: {
    label: 'Backend / API',
    focus: [
      'TIPO DE PROYECTO: BACKEND / API',
      'Prestá atención especialmente a:',
      '- Transacciones e idempotencia: reintentos que duplican efectos, escrituras sin rollback.',
      '- Concurrencia: condiciones de carrera, locks, actualizaciones perdidas.',
      '- Aislamiento multi-tenant: consultas, índices y claves de caché sin el tenant.',
      '- Consultas: N+1, falta de índice, paginación hecha en memoria en vez de en SQL.',
      '- Migraciones: colisión de numeración contra la rama destino, cambios destructivos,',
      '  edición de una migración ya aplicada.',
      '- Dinero: precisión decimal, redondeo, monedas mezcladas.',
      '- Contratos de API: cambios incompatibles, códigos de estado, forma del error.',
      '- Llamadas externas: timeouts, reintentos, y qué pasa si el tercero responde a medias.',
    ].join('\n'),
  },
  FRONTEND_WEB: {
    label: 'Frontend web',
    focus: [
      'TIPO DE PROYECTO: FRONTEND WEB',
      'Prestá atención especialmente a:',
      '- Estado y renders: efectos que se disparan de más, dependencias mal declaradas, fugas.',
      '- Datos: paginación, filtrado y búsqueda hechos en el cliente sobre una colección',
      '  completa en vez de pedirlos al backend.',
      '- Errores de red: qué ve el usuario cuando falla, y si el estado queda consistente.',
      '- i18n: textos visibles hardcodeados en vez de pasar por el diccionario.',
      '- Accesibilidad: foco, roles, contraste, navegación por teclado.',
      '- Seguridad: HTML inyectado sin sanitizar, datos sensibles en el cliente.',
      '- Peso: imports que engordan el bundle, imágenes sin optimizar.',
    ].join('\n'),
  },
  MOBILE: {
    label: 'Mobile app',
    focus: [
      'TIPO DE PROYECTO: APP MOBILE',
      'Prestá atención especialmente a:',
      '- Offline: qué pasa sin conexión, si la mutación se encola y si se reintenta sola.',
      '- Ciclo de vida: trabajo que sigue tras salir de la pantalla, listeners sin soltar.',
      '- Permisos: pedidos en el momento correcto y con el camino de rechazo resuelto.',
      '- Recursos: batería, red y memoria; imágenes a resolución de pantalla, no la original.',
      '- Navegación y estados de carga: pantallas que quedan en blanco o en spinner infinito.',
      '- Almacenamiento local: qué se guarda en el dispositivo y si algo de eso es sensible.',
    ].join('\n'),
  },
  FULLSTACK: {
    label: 'Fullstack',
    focus: [
      'TIPO DE PROYECTO: FULLSTACK',
      'Cubrí backend y frontend, y sobre todo la costura entre los dos: contratos que cambian',
      'de un lado y no del otro, validación que existe sólo en el cliente, formas de error que',
      'el frontend no sabe interpretar, y estados que las dos capas modelan distinto.',
    ].join('\n'),
  },
  GENERIC: { label: 'Generic', focus: '' },
};

/**
 * Reading-only or network is out of scope for a review at every level. The git
 * reads allowed above are not all read-only on every flag: `--output=<file>` on
 * diff, show and log writes wherever it is pointed, so it is denied by name.
 * `git grep` is not offered at all (the Grep tool does the same job): its `-O`
 * runs whatever command it is given.
 */
const REVIEW_DENIED = ['Edit', 'Write', 'WebFetch', 'WebSearch', 'Bash(git *--output*)', 'Bash(git grep *)'];

/**
 * A fix writes and reads, nothing more. `Task` is out on purpose: a finding is
 * small and subagents multiply the cost. `Bash` is in because compiling or
 * running a test is the only way the model can tell whether what it wrote holds.
 */
const FIX_TOOLS = ['Read', 'Write', 'Edit', 'Grep', 'Glob', 'Bash', 'TodoWrite'];

/**
 * How far a fix goes, chosen by the person: the change that settles the finding
 * and nothing else, the finding settled properly with the code around it left
 * better, or the part it lives in written again. Each says it in the prompt,
 * and the deeper ones get a stronger model and more time, because they need it.
 */
const FIX_DEPTHS = {
  FIX: {
    label: 'Just the fix',
    blurb: 'The smallest change that really settles it.',
    model: 'sonnet',
    timeout: 30 * 60 * 1000,
    instructions: [
      'ALCANCE: SÓLO EL ARREGLO',
      'Hacé el cambio más chico que resuelva el problema de verdad (no un parche que lo esconda).',
      'Tocá otros archivos sólo si el arreglo lo exige.',
    ],
  },
  IMPROVE: {
    label: 'Improve',
    blurb: 'Settle it properly: the cause, the code around it, a test.',
    model: 'opus',
    timeout: 45 * 60 * 1000,
    instructions: [
      'ALCANCE: MEJORA',
      'Resolvé la causa, no sólo el síntoma. Podés reorganizar el código involucrado, extraer o',
      'unificar lógica repetida, endurecer validaciones y agregar o ajustar tests que cubran el caso.',
      'Si hay casos hermanos del mismo problema cerca (la misma guarda en otro lugar, el mismo patrón),',
      'arreglalos también. Mantené el cambio enfocado en esta zona del código.',
    ],
  },
  REWRITE: {
    label: 'Rewrite',
    blurb: 'Write the part it lives in again, when patching it is the wrong answer.',
    model: 'opus',
    timeout: 60 * 60 * 1000,
    instructions: [
      'ALCANCE: REHACER COMPLETO',
      'Si el diseño de la parte afectada es lo que produce el problema, rehacela: reescribí la',
      'función, la clase o el flujo como debería ser, con sus tests. Conservá el comportamiento',
      'público que otros usan salvo que el hallazgo sea justamente sobre ese contrato; si lo',
      'cambiás, actualizá a quienes lo usan dentro de este repositorio y decilo en el resumen.',
    ],
  },
};

/** The depth a fix runs at: the one asked for, else the repository's, else just the fix. */
function fixDepth(asked, repoDefault) {
  const key = String(asked || repoDefault || 'FIX').toUpperCase();
  return FIX_DEPTHS[key] ? key : 'FIX';
}

/**
 * Instructions a person reaches for often, one click away. They are only text:
 * a click adds it to the note, where it can be changed before the fix runs.
 * The person's own list replaces this one when they save it.
 */
const FIX_PRESETS = [
  { label: 'Add a test', text: 'Agregá un test que falle sin el arreglo y pase con él.' },
  { label: 'Keep the API', text: 'No cambies firmas públicas, endpoints ni DTOs: el arreglo va por dentro.' },
  { label: 'Follow existing style', text: 'Seguí el estilo y los patrones que ya usa este código; no introduzcas uno nuevo.' },
  { label: 'Fix siblings too', text: 'Buscá el mismo problema en el resto del PR y arreglalo en todos los lugares.' },
  { label: 'No migrations', text: 'No crees ni modifiques migraciones de base de datos.' },
  { label: 'Explain the choice', text: 'En el resumen, explicá por qué elegiste este enfoque y qué otros descartaste.' },
];

/** The preset list as saved, or the default one: only entries with both a label and a text. */
function fixPresets(saved) {
  let list = null;
  try {
    list = saved ? JSON.parse(saved) : null;
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) return FIX_PRESETS;
  return list
    .filter((item) => item && String(item.label ?? '').trim() && String(item.text ?? '').trim())
    .map((item) => ({ label: String(item.label).trim().slice(0, 40), text: String(item.text).trim().slice(0, 1000) }))
    .slice(0, 20);
}

/**
 * What a fix cannot do even while fixing.
 *
 * Pushing is a person's decision; a reset in a workshop holding the only copy of
 * a fix is how it is lost; and committing is the tool's job, because a clean
 * tree is how the app decides whether anything changed at all.
 *
 * The three at the end are the ones that matter most and were missing. The
 * workshop's `origin` *is* the person's own clone, so its path is one allowed
 * `git remote get-url` away — and from there `git -C <their repo> checkout -- .`
 * or `cd <their repo> && git reset` reaches straight into the working copy this
 * whole design exists to keep out of. `-C`, `--git-dir` and `--work-tree` are
 * the three ways git is pointed somewhere else, and a fix never needs any of
 * them: it runs in the workshop, which is already where it should be writing.
 *
 * Worth being plain about the limit: this is a list of command prefixes, not a
 * sandbox. It closes the paths a model actually takes and it is not a proof.
 * What does the real work is that `prepareWorkshop` no longer writes to the
 * clone either, so nothing in the ordinary path teaches the model that reaching
 * over there is something this app does.
 */
const FIX_DENIED = [
  'Bash(git push*)',
  'Bash(git commit*)',
  'Bash(git reset*)',
  'Bash(git clean*)',
  'Bash(git remote*)',
  'Bash(git -C *)',
  'Bash(git --git-dir*)',
  'Bash(git --work-tree*)',
  /*
   * The same three that lose or publish work, however they are wrapped: a
   * pattern is matched against each command of a `&&`/`;` chain from its
   * start, so `sh -c "git push"`, `FOO=1 git push`, `/usr/bin/git push`,
   * `git -c k=v push` and `git --no-pager reset` walked past the ones above.
   * `-c` is denied outright too (config set for one command). Still a list:
   * a push cannot get anywhere anyway (review-claude noPushEnv).
   */
  'Bash(git -c *)',
  'Bash(*git push*)',
  'Bash(*git * push*)',
  'Bash(*git commit*)',
  'Bash(*git * commit*)',
  'Bash(*git reset*)',
  'Bash(*git * reset*)',
  'WebFetch',
  'WebSearch',
];

const WEB_EXT = new Set(['ts', 'tsx', 'js', 'jsx', 'vue', 'svelte', 'css', 'scss', 'less', 'html']);
const BACKEND_EXT = new Set(['java', 'kt', 'go', 'rs', 'py', 'rb', 'cs', 'php', 'scala', 'sql']);
const MOBILE_EXT = new Set(['swift', 'dart', 'm', 'mm']);

/**
 * Paths that give mobile away even when the extension is shared. Deliberately
 * not `build.gradle` (every JVM project) nor `info.plist` (desktop packaging):
 * with those a dependency bump was classified as mobile.
 */
const MOBILE_HINTS = ['android/', '/ios/', 'androidmanifest.xml', 'pubspec.yaml', 'podfile', 'xcodeproj', 'react-native', 'capacitor', '/mobile/'];

/**
 * Words that earn the expensive review however small the change. Matched as
 * words, not substrings: `contains` sent `Author.kt` ("auth"), `SyntaxHighlighter`
 * ("tax"), `Acronym` ("cron") and `yarn.lock` ("lock") to Opus.
 */
const RISK_WORDS = new Set([
  'migration', 'migrations', 'schema', 'flyway', 'liquibase',
  'auth', 'authentication', 'authorization', 'security', 'password', 'token',
  'credential', 'credentials', 'crypto', 'secret', 'secrets',
  'payment', 'payments', 'invoice', 'billing', 'money', 'price', 'pricing', 'tax', 'fiscal',
  'concurrency', 'concurrent', 'transaction', 'transactional', 'lock', 'locking',
  'scheduler', 'cron', 'queue',
]);

const LOCKFILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock', 'gemfile.lock', 'poetry.lock', 'composer.lock', 'go.sum']);

/** A path split into words, camelCase included: AuthorService → author, service. */
function pathWords(path) {
  const words = new Set();
  for (const segment of String(path).split(/[/.\-_ ]/)) {
    for (const match of segment.matchAll(/[A-Za-z][a-z0-9]*|[0-9]+/g)) words.add(match[0].toLowerCase());
  }
  return words;
}

function isRisky(path) {
  const name = String(path).split('/').pop().toLowerCase();
  if (LOCKFILES.has(name)) return false;
  for (const word of pathWords(path)) if (RISK_WORDS.has(word)) return true;
  return false;
}

function extOf(path) {
  const name = String(path).split('/').pop();
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function detectKind(files) {
  if (!files.length) return 'GENERIC';
  let web = 0;
  let backend = 0;
  let mobile = 0;
  for (const file of files) {
    const lower = file.path.toLowerCase();
    const ext = extOf(lower);
    const weight = Math.max(1, file.added + file.deleted);
    if (MOBILE_EXT.has(ext) || MOBILE_HINTS.some((hint) => lower.includes(hint))) mobile += weight;
    else if (WEB_EXT.has(ext)) web += weight;
    else if (BACKEND_EXT.has(ext)) backend += weight;
  }
  const total = web + backend + mobile;
  if (total === 0) return 'GENERIC';
  const webShare = web / total;
  const backendShare = backend / total;
  if (mobile / total >= 0.4) return 'MOBILE';
  // Fullstack only when both sides really weigh; one stray file does not count.
  if (webShare >= 0.25 && backendShare >= 0.25) return 'FULLSTACK';
  if (webShare > backendShare) return 'FRONTEND_WEB';
  if (backendShare > 0) return 'BACKEND';
  return 'GENERIC';
}

function detectDepth(files) {
  if (!files.length) return { depth: 'INTERMEDIATE', why: 'could not read the diff' };
  const lines = files.reduce((sum, file) => sum + file.added + file.deleted, 0);
  const risky = files.filter((file) => isRisky(file.path));
  // Risk beats size: a three-line migration can take a deploy down.
  if (risky.length) {
    return { depth: 'HEAVY', why: `touches ${risky.length} sensitive file(s), e.g. ${risky[0].path.split('/').pop()}` };
  }
  if (files.length >= 15 || lines >= 600) return { depth: 'HEAVY', why: `${files.length} files, ${lines} lines` };
  if (files.length <= 3 && lines <= 80) return { depth: 'LIGHT', why: `${files.length} files, ${lines} lines` };
  return { depth: 'INTERMEDIATE', why: `${files.length} files, ${lines} lines` };
}

function kindReason(files) {
  if (!files.length) return 'no files in the diff';
  const counts = new Map();
  for (const file of files) {
    const ext = extOf(file.path);
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([ext]) => `.${ext}`);
  return top.length ? top.join(', ') : `${files.length} files`;
}

/**
 * Depth and kind when the person left them on automatic. Everything comes from
 * the files the PR touches — a monorepo changes nature from PR to PR — and the
 * decision always carries its reason, so automatic is auditable, not magic.
 */
function plan(files, requestedDepth, requestedKind) {
  const auto = detectDepth(files);
  const kind = requestedKind || detectKind(files);
  const depth = requestedDepth || auto.depth;
  const parts = [];
  if (!requestedDepth) parts.push(`depth ${DEPTHS[depth].label.toLowerCase()} (${auto.why})`);
  if (!requestedKind) parts.push(`kind ${KINDS[kind].label} (${kindReason(files)})`);
  return { depth, kind, reason: parts.length ? `auto: ${parts.join(' · ')}` : 'profile set by hand' };
}

/** `git diff --numstat` output, with renames resolved to their new path. */
function parseNumstat(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const parts = line.trim().split('\t');
    if (parts.length < 3) continue;
    out.push({ path: resolveRenamed(parts[2]), added: Number.parseInt(parts[0], 10) || 0, deleted: Number.parseInt(parts[1], 10) || 0 });
  }
  return out;
}

/** `src/{old => new}/File.kt` and `old.kt => new.kt`, as the path that exists now. */
function resolveRenamed(raw) {
  if (!raw.includes(' => ')) return raw;
  const brace = /[{]([^{}]*) => ([^{}]*)[}]/.exec(raw);
  if (brace) return (raw.slice(0, brace.index) + brace[2] + raw.slice(brace.index + brace[0].length)).replace(/\/\//g, '/');
  return raw.slice(raw.indexOf(' => ') + 4);
}

// ---------------------------------------------------------------------------
// Scope: the whole branch, or only what arrived since the last review
// ---------------------------------------------------------------------------

/**
 * Whether this run can look only at what is new.
 *
 * Until AI Code Reviewer 37 every review read the whole branch, and one PR of
 * 23 commits was reviewed 25 times end to end — 60% of everything it spent.
 * `isAncestor` is `git merge-base --is-ancestor`: after a rebase or a force push
 * the reviewed commit is no longer in the history, `old..new` is garbage, and
 * the run falls back to full. When in doubt — the command fails — full as well:
 * a full review too many costs money, an incremental one over rewritten history
 * reviews the wrong code.
 */
async function decideScope({ previous, headSha, forceFull, isAncestor }) {
  if (forceFull) return { scope: 'FULL', reason: 'FORCED' };
  if (!previous) return { scope: 'FULL', reason: 'FIRST_REVIEW' };
  const since = previous.headSha;
  if (since === headSha) return { scope: 'FULL', reason: 'SAME_COMMIT' };
  if (!since || !headSha) return { scope: 'FULL', reason: 'FIRST_REVIEW' };
  let chains = false;
  try {
    chains = Boolean(await isAncestor(since, headSha));
  } catch {
    chains = false;
  }
  if (!chains) return { scope: 'FULL', reason: 'REWRITTEN_HISTORY' };
  return { scope: 'INCREMENTAL', reason: 'NEW_COMMITS', sinceSha: since, previousReviewId: previous.id };
}

// ---------------------------------------------------------------------------
// Reading what the model returned
// ---------------------------------------------------------------------------

const SEVERITIES = ['blocker', 'major', 'minor'];
const CATEGORIES = ['FUNCTIONAL', 'BUG', 'DESIGN', 'CONVENTION'];
const RESOLUTIONS = ['RESOLVED', 'PARTIAL', 'UNRESOLVED', 'WONT_FIX'];

/** The CLI validates against the schema, but a fenced block must not cost a whole review. */
function parseJsonLoose(raw) {
  if (raw && typeof raw === 'object') return raw;
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^```json/, '')
    .replace(/^```/, '')
    .replace(/```$/, '')
    .trim();
  try {
    const value = JSON.parse(cleaned);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function intOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number.parseInt(String(value), 10);
  return Number.isFinite(number) ? number : null;
}

/**
 * Findings from a review's output. A finding with no file is dropped — it could
 * not be anchored anywhere — a missing severity is minor, and a category that is
 * not understood is null rather than invented: a made-up label reads as data.
 */
function parseFindings(raw) {
  const object = parseJsonLoose(raw);
  if (!object) return { summary: '', findings: [] };
  const findings = [];
  for (const item of Array.isArray(object.findings) ? object.findings : []) {
    if (!item || typeof item !== 'object') continue;
    const file = typeof item.file === 'string' ? item.file.trim() : '';
    if (!file) continue;
    const severity = SEVERITIES.includes(String(item.severity)) ? String(item.severity) : 'minor';
    const category = CATEGORIES.includes(String(item.category ?? '').toUpperCase()) ? String(item.category).toUpperCase() : null;
    const suggestion = typeof item.suggestion === 'string' && item.suggestion.trim() ? item.suggestion : null;
    findings.push({
      filePath: file,
      lineNo: intOrNull(item.line),
      severity,
      category,
      title: String(item.title ?? ''),
      body: String(item.body ?? ''),
      suggestion,
    });
  }
  return { summary: String(object.summary ?? ''), findings };
}

/**
 * The model's ruling on each earlier finding. Only ids that were sent count — an
 * invented id would move or close a finding nobody looked at — and a verdict that
 * is not understood is STILL_OPEN: open too long is fixed by looking, closed while
 * broken is found in production.
 */
/** A commit as the model names it: hex, seven to forty characters, or nothing. */
function shaOrNull(value) {
  const text = String(value ?? '').trim();
  return /^[0-9a-f]{7,40}$/i.test(text) ? text.toLowerCase() : null;
}

function parseCarried(raw, validIds) {
  const object = parseJsonLoose(raw);
  if (!object) return [];
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(object.carried) ? object.carried : []) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '');
    if (!validIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    const verdict = ['STILL_OPEN', 'FIXED', 'OBSOLETE'].includes(item.verdict) ? item.verdict : 'STILL_OPEN';
    out.push({ id, verdict, line: intOrNull(item.line), evidence: String(item.evidence ?? ''), commit: shaOrNull(item.commit) });
  }
  return out;
}

/**
 * What happens to each earlier finding. The ones the model did not rule on are
 * carried forward open: if it forgets one, leaving it behind would make it vanish
 * from the screen with nobody having fixed it or decided to drop it.
 */
function carryPlan(previous, rulings) {
  const byId = new Map(rulings.map((ruling) => [ruling.id, ruling]));
  return previous.map((finding) => {
    const ruling = byId.get(finding.id);
    return { finding, verdict: ruling?.verdict ?? 'STILL_OPEN', line: ruling?.line ?? null, evidence: ruling?.evidence ?? null, commit: ruling?.commit ?? null };
  });
}

function resolutionFrom(value) {
  const wanted = String(value ?? '').trim().toUpperCase();
  return RESOLUTIONS.includes(wanted) ? wanted : 'UNRESOLVED';
}

/** Verdicts on pending findings; ids that were not sent are ignored. */
function parseResolution(raw, pendingIds) {
  const object = parseJsonLoose(raw);
  if (!object) return { summary: '', mergeable: false, items: [] };
  const items = [];
  const seen = new Set();
  for (const item of Array.isArray(object.items) ? object.items : []) {
    const id = String(item?.id ?? '');
    if (!pendingIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, resolution: resolutionFrom(item.resolution), evidence: String(item.evidence ?? ''), commit: shaOrNull(item.commit) });
  }
  return { summary: String(object.summary ?? ''), mergeable: object.mergeable === true, items };
}

function parseFinalPass(raw) {
  const object = parseJsonLoose(raw);
  if (!object) return { summary: '', mergeable: false, blockers: [] };
  const blockers = (Array.isArray(object.blockers) ? object.blockers : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ file: String(item.file ?? ''), line: intOrNull(item.line), title: String(item.title ?? ''), body: String(item.body ?? '') }));
  return { summary: String(object.summary ?? ''), mergeable: object.mergeable === true, blockers };
}

function finalPassText(parsed) {
  let text = parsed.summary;
  for (const blocker of parsed.blockers) {
    text += `\n\n• ${blocker.file}${blocker.line !== null ? `:${blocker.line}` : ''} — ${blocker.title}\n  ${blocker.body}`;
  }
  return text;
}

function parseFix(raw) {
  const object = parseJsonLoose(raw);
  if (!object) return { fixed: false, declined: false, summary: '', reason: '', files: [], elsewhere: [], options: [], alternatives: '', alsoResolves: [] };
  // What has to change in another repository: named, and described well enough to be done there.
  const elsewhere = (Array.isArray(object.elsewhere) ? object.elsewhere : [])
    .filter((item) => item && String(item.repo ?? '').trim() && String(item.change ?? '').trim())
    .map((item) => ({ repo: String(item.repo).trim(), change: String(item.change).trim().slice(0, 4000) }))
    .slice(0, 3);
  // The ways it offers when choosing is not its call: a title and a plan the next run can be told to follow.
  const options = (Array.isArray(object.options) ? object.options : [])
    .filter((item) => item && String(item.title ?? '').trim() && String(item.plan ?? '').trim())
    .map((item) => ({ title: String(item.title).trim().slice(0, 160), plan: String(item.plan).trim().slice(0, 3000) }))
    .slice(0, 4);
  const alsoResolves = (Array.isArray(object.alsoResolves) ? object.alsoResolves : []).map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 10);
  return {
    fixed: object.fixed === true,
    // Said in so many words, as opposed to an answer that could not be read: only this one is believed over a changed tree.
    declined: object.fixed === false,
    summary: String(object.summary ?? ''),
    reason: String(object.reason ?? ''),
    // What it says it changed on purpose: anything else a test run or build left is kept out of the commit.
    files: (Array.isArray(object.files) ? object.files : []).map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 500),
    elsewhere,
    options,
    alternatives: String(object.alternatives ?? '').slice(0, 3000),
    alsoResolves,
  };
}

// ---------------------------------------------------------------------------
// Words that get published
// ---------------------------------------------------------------------------

function isSpanish(language) {
  const lower = String(language ?? '').trim().toLowerCase();
  return !lower || lower.startsWith('es') || lower.startsWith('spa') || lower.startsWith('cast');
}

/** How a category is named in a published comment: a person reads it, not the app. */
function categoryWord(category, language) {
  const spanish = { FUNCTIONAL: 'funcional', BUG: 'bug', DESIGN: 'diseño', CONVENTION: 'convención' };
  const english = { FUNCTIONAL: 'functional', BUG: 'bug', DESIGN: 'design', CONVENTION: 'convention' };
  return (isSpanish(language) ? spanish : english)[category] ?? null;
}

/** The general comment, derived from the same findings that are anchored to the code. */
function renderMarkdown(summary, findings, language) {
  const spanish = isSpanish(language);
  if (!findings.length) {
    return `### Code review\n\n${summary || (spanish ? 'Sin observaciones. Revisé bugs y cumplimiento de CLAUDE.md.' : 'No findings. Checked for bugs and CLAUDE.md compliance.')}`;
  }
  let out = '### Code review\n\n';
  if (summary) out += `${summary}\n\n`;
  out += spanish
    ? `Encontré ${findings.length} ${findings.length === 1 ? 'problema' : 'problemas'}:\n\n`
    : `Found ${findings.length} ${findings.length === 1 ? 'issue' : 'issues'}:\n\n`;
  findings.forEach((finding, index) => {
    const anchor = finding.filePath + (finding.lineNo !== null && finding.lineNo !== undefined ? `:${finding.lineNo}` : '');
    const labels = [finding.severity, finding.category ? categoryWord(finding.category, language) : null].filter(Boolean);
    out += `${index + 1}. **${finding.title}** _(${labels.join(' · ')})_\n\n\`${anchor}\`\n\n${finding.body}\n\n`;
  });
  return out.trimEnd();
}

/** One finding as an inline comment. The suggestion travels with it: that is who has to fix it. */
function findingComment(finding, language) {
  let body = '';
  if (finding.category) body += `_${categoryWord(finding.category, language)}_ · `;
  body += `**${finding.title}**\n\n${finding.body}`;
  if (finding.suggestion && finding.suggestion.trim()) {
    body += `\n\n**${isSpanish(language) ? 'Cómo se resolvería' : 'How it could be fixed'}**\n\n${finding.suggestion}`;
  }
  return body;
}

/**
 * What is said in a finding's thread when its fix was written.
 *
 * The summary is the model's — what changed and why — and everything else is a
 * template, because it states the tool's facts: the commit, and above all that
 * the commit is not on the branch yet. "Fixed" must never read as "pushed".
 */
function fixReply(finding, summary, sha, language) {
  const spanish = isSpanish(language);
  const detail = (String(summary ?? '').trim() || finding.title || '').slice(0, 2000);
  let body = `✅ **${spanish ? 'Arreglado' : 'Fixed'}**`;
  if (detail) body += `\n\n${detail}`;
  body += spanish
    ? `\n\n_Commit \`${sha.slice(0, 7)}\`, escrito por la review. Todavía no está en la rama: subirlo lo decide una persona._`
    : `\n\n_Commit \`${sha.slice(0, 7)}\`, written by the review. Not on the branch yet: pushing it is a person's call._`;
  return body;
}

/** The same notice with no thread to hang from: it has to stand on its own. */
function fixReplyStandalone(finding, summary, sha, language) {
  return `**${finding.title}**\n\n${fixReply(finding, summary, sha, language)}`;
}

/**
 * The thread was told "fixed in abc1234" and a force-push of the author's took
 * that commit off the branch: said under the same thread, so whoever read the
 * first answer is not left believing it.
 */
function fixLostReply(finding, sha, branch, language) {
  const short = String(sha ?? '').slice(0, 7);
  return isSpanish(language)
    ? `⚠️ **Ya no está arreglado**\n\nEl commit \`${short}\` que lo arreglaba salió de \`${branch}\` con un force-push, así que esta observación vuelve a estar abierta. Si el cambio de la rama ya lo resuelve de otra forma, decilo acá.`
    : `⚠️ **No longer fixed**\n\nCommit \`${short}\`, which fixed this, was taken off \`${branch}\` by a force-push, so this is open again. If the branch now settles it another way, say so here.`;
}

/**
 * The thread was told "fixed, not on the branch yet"; now it is. One line,
 * once, under the same thread: whoever read the first answer knows they can
 * pull it. `tip` is the branch's head where it was seen (the commit may sit
 * there under another id, when it went in rebased or cherry-picked).
 */
function fixLandedReply(sha, branch, tip, language) {
  const short = String(sha ?? '').slice(0, 7);
  const at = tip && !String(tip).startsWith(short) ? ` (${String(tip).slice(0, 7)})` : '';
  return isSpanish(language)
    ? `⬆️ **Ya está en la rama**: el arreglo \`${short}\` está en \`${branch}\`${at}.`
    : `⬆️ **Now on the branch**: fix \`${short}\` is on \`${branch}\`${at}.`;
}

/**
 * Whether two findings — from different reviews of one pull request — are
 * about the same thing. A full review reads the PR's branch, which does not
 * have the fixes still waiting in the workshop, and finds their findings
 * again under new ids and slightly other words. Same file, and either the
 * same title, or a nearby line with a title that shares most of its words.
 */
function sameConcern(a, b) {
  if (!a || !b || !a.filePath || a.filePath !== b.filePath) return false;
  const words = (text) => new Set(String(text ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9_]+/).filter((word) => word.length > 2));
  const x = words(a.title);
  const y = words(b.title);
  if (!x.size || !y.size) return false;
  if ([...x].join(' ') === [...y].join(' ')) return true;
  const shared = [...x].filter((word) => y.has(word)).length;
  const overlap = shared / Math.min(x.size, y.size);
  const near = a.lineNo != null && b.lineNo != null && Math.abs(Number(a.lineNo) - Number(b.lineNo)) <= 5;
  return overlap >= 0.8 || (near && overlap >= 0.5);
}

function fixCommitMessage(finding, summary) {
  let message = `fix: ${finding.title.slice(0, 72)}\n\n`;
  if (summary && summary.trim()) message += `${summary.slice(0, 1000)}\n\n`;
  message += `Hallazgo ${finding.severity} en ${finding.filePath}${finding.lineNo ? `:${finding.lineNo}` : ''}\n`;
  message += 'Arreglado por la review, sin publicar. Revisá el diff antes de subirlo.';
  return message;
}

function fixResolutionNote(sha, summary) {
  const extra = String(summary ?? '').trim();
  return `Arreglado por la review en el commit ${sha.slice(0, 7)}.${extra ? ` ${extra}` : ''}`;
}

/** A follow-up is a template the person edits; paying a run to write "could you look?" makes no sense. */
function followUpText(finding, language) {
  return isSpanish(language)
    ? `Hola, ¿pudiste mirar esto? Sigue abierto: **${finding.title}**.`
    : `Hi, did you get a chance to look at this? It is still open: **${finding.title}**.`;
}

/** Bitbucket retired app passwords: an HTTPS origin cannot fetch any more, and the fix is one command. */
function fetchAdvice(output, repo) {
  if (!/CHANGE-3222|App passwords/.test(String(output))) return '';
  return (
    '\n\nThis clone\'s remote uses HTTPS with an app password, which Bitbucket retired. Switch it to SSH:\n' +
    `  git -C ${repo.localPath} remote set-url origin git@bitbucket.org:${repo.owner}/${repo.slug}.git`
  );
}

// ---------------------------------------------------------------------------
// What a finding, a reply and a PR are waiting for
// ---------------------------------------------------------------------------

/** No longer waiting on anything of ours: published, or dropped on purpose. */
function settled(finding) {
  return Boolean(finding.publishedId || finding.dismissedAt || finding.closedAt);
}

function resolutionClosed(resolution) {
  return resolution === 'RESOLVED' || resolution === 'WONT_FIX';
}

/** Closed for good: dismissed, closed in conversation, or verified as fixed. */
function closed(finding) {
  return Boolean(finding.dismissedAt || finding.closedAt || (finding.publishedId && finding.resolution === 'RESOLVED'));
}

/** Published, alive, and without a verdict that already closes it. */
function needsVerdict(finding) {
  return Boolean(finding.publishedId && !finding.dismissedAt && !finding.closedAt && !resolutionClosed(finding.resolution));
}

/**
 * A thread that still wants an answer from us.
 *
 * Not one whose comment verification has already ruled fixed (or won't-fix):
 * there the author's "done" was checked against the code and found true, and
 * holding the readiness, the next step and the merge on a thank-you kept a
 * pull request with everything fixed at half-ready.
 */
function wantsAnswer(thread) {
  return (thread.state === 'NEEDS_ANSWER' || thread.state === 'DRAFT_READY') && !resolutionClosed(thread.resolution);
}

function replySettled(reply) {
  return reply.status === 'PUBLISHED' || Boolean(reply.dismissedAt);
}

/** Open for carrying into the next review: not dismissed, not closed, not resolved. */
function openForCarry(finding) {
  return !finding.dismissedAt && !finding.closedAt && finding.resolution !== 'RESOLVED';
}

/**
 * Why a PR cannot be merged yet, or null.
 *
 * Merging is the one action that changes the repository with no way back, so
 * the conditions are explicit and shown. It takes counters, not lists, because
 * the PR list has counts and the PR screen has rows — and two rules for enabling
 * a merge would drift, and the one that relaxes cannot be undone.
 */
function mergeBlocker(counts) {
  return mergeGate(counts)?.message ?? null;
}

/**
 * The same gate, saying where it stops: `{ source, message, title, held }`.
 * `source` is 'loading', 'migrations', 'conflicts', 'forge-conflicts',
 * 'hold' (the forge will hold it, or refused it: `counts.mergeHeld`) or
 * 'review' (only what the review still wants). The panel needs it so the
 * same reason is not said twice — a held merge already has a banner of its
 * own — and so "ready" is never said over something the forge will refuse.
 * `held` is true when the forge (or this app) will refuse the merge for it;
 * false when pressing Merge is still the way (review items, a soft hold, a
 * busy forge).
 */
function mergeGate(counts) {
  const gate = (source, message, held, title = null) => ({ source, message, held, title });
  if (!counts.prHeadSha) return gate('loading', 'The pull request is not loaded.', false);
  // Before everything the review says: a migration number taken twice breaks the deploy, whatever the code is like.
  if (counts.migrationClash) return gate('migrations', counts.migrationClash, true, 'a migration number clashes');
  // The forge refuses these anyway; saying so here is saying it before the click.
  if (counts.conflicts > 0) return gate('conflicts', `${counts.conflicts} file(s) conflict with ${counts.targetBranch || 'the target'}: resolve them first.`, true, 'it has conflicts');
  // Our merge found none, but the forge says it will not merge it automatically: it is the forge that merges.
  if (counts.forgeConflicts) return gate('forge-conflicts', counts.forgeConflicts, true, 'the forge says it has conflicts');
  // What the forge itself will hold it on (a red build, approvals the branch requires), known before the click — or the refusal it gave.
  const held = counts.mergeHeld ?? null;
  if (held?.message) return gate('hold', held.message, mergeIsHeld(held), heldTitle(held).toLowerCase());
  if (counts.mergeHold) return gate('hold', counts.mergeHold, true);
  const review = (message) => gate('review', message, false);
  if (!counts.hasReview) return review('It has not been reviewed.');
  if (counts.pendingFindings > 0) return review(`${counts.pendingFindings} finding(s) not published or dismissed.`);
  if (counts.pendingNotes > 0) return review(`${counts.pendingNotes} note(s) not published.`);
  if (counts.pendingReplies > 0) return review(`${counts.pendingReplies} reply(ies) waiting for an answer.`);
  // New commits are required only when we asked for a change. A review that
  // published nothing asked for nothing, and demanding a commit would leave that
  // PR unmergeable forever.
  // Every one of them already verified as settled at this head (fixed before the review, or not holding): nothing is left to commit.
  if (counts.published > 0 && (counts.stillOpen ?? counts.published) > 0 && counts.reviewHeadSha && counts.reviewHeadSha === counts.prHeadSha) {
    return review('No new commits since the review.');
  }
  // Published is not resolved: merging unverified is trusting that someone fixed it because they said so.
  if (counts.notResolved > 0) return review(`${counts.notResolved} published comment(s) not resolved.`);
  if (counts.notVerified > 0) return review(`${counts.notVerified} published comment(s) not verified.`);
  return null;
}

/** Refusals that were about the moment, not the pull request: pressing Merge again is the way past them. */
const PASSING_REASONS = ['busy', 'network', 'unknown', 'strategy'];

/** Whether a hold (or a standing refusal) will stop the merge: not a soft one, not one about the moment. */
function mergeIsHeld(held) {
  return Boolean(held && !held.soft && !PASSING_REASONS.includes(held.reason));
}

/** The short name of what holds a merge, the same on the board, the merge card and the next step. */
const HELD_TITLES = {
  'checks-failed': 'The build failed', 'checks-pending': 'The build has not finished', checks: 'A required check has not passed',
  'head-moved': 'New commits arrived', conflicts: 'It does not merge cleanly', behind: 'The branch is behind its target',
  approvals: 'Approvals missing', 'changes-requested': 'Changes requested', blocked: 'Blocked by branch protection',
  'branch-gone': 'A branch is gone', draft: 'Still a draft', rights: 'Not allowed to merge', strategy: 'That strategy is not possible',
  busy: 'Not ready yet', network: 'No answer', closed: 'Closed', gone: 'Not found', migrations: 'A migration number clashes', unknown: 'Refused',
};

function heldTitle(held) {
  if (held?.reason === 'approvals' && held.requested?.length) return 'A review is still requested';
  return HELD_TITLES[held?.reason] ?? HELD_TITLES.unknown;
}

/**
 * What the forge will hold this pull request on when Merge is pressed, worked
 * out before it is: the build of its head, what its target branch requires
 * (approvals, checks, who may merge) and what GitHub says about it. Null when
 * nothing is known to be in the way.
 *
 * The same reasons and sentences as a refusal (`mergeRefusal` in the forge),
 * so the panel offers the same next steps; `predicted` marks it as foreseen,
 * and `soft` as something the forge only warns about (Bitbucket without
 * enforced merge checks) — the merge may still go through, and is not stopped
 * here for it. Every input is optional: `approvals` null means "not known",
 * and an approval count is not judged on it.
 *
 * @param {object} input
 * @param {object} input.pr the stored pull request (headSha, state, targetBranch, isDraft, checks)
 * @param {object} [input.rules] what the target branch requires, from the forge's `mergeRules`
 * @param {{who: string, state: string}[]|null} [input.approvals] the stances on it
 * @param {string|null} [input.mergeableState] GitHub's word for it
 * @param {{unofficial?: string[], stale?: string[], requested?: string[]}|null} [input.approvalNotes]
 *   Forgejo's word on the stances: approvals it does not count (not an
 *   approver; given on an older head) and official review requests still open
 * @param {boolean} [input.behind] the branch is known to be behind its target (for this head)
 * @param {string} [input.forge] how the forge is called in a sentence
 */
/**
 * Whether a required check (as the target names it) is this reported one:
 * the same name, or — Forgejo's required status checks are glob patterns,
 * `ci/*` — one the pattern matches (`*` and `?` across slashes too, as
 * Forgejo compiles them). GitHub and Bitbucket name checks literally.
 */
function checkMatches(required, reported) {
  const want = String(required ?? '');
  const name = String(reported ?? '');
  if (want === name) return true;
  if (!/[*?]/.test(want)) return false;
  const source = want.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${source}$`).test(name);
}

function mergeHold({ pr, rules = null, approvals = null, approvalNotes = null, mergeableState = null, behind = false, forge = 'the forge' } = {}) {
  if (!pr || (pr.state && pr.state !== 'OPEN') || !pr.headSha) return null;
  const target = pr.targetBranch || 'the target';
  const short = String(pr.headSha).slice(0, 7);
  const build = pr.checks && !(pr.checks.headSha && pr.checks.headSha !== pr.headSha) ? pr.checks : null;
  const names = (items) => items.slice(0, 5).map((one) => (typeof one === 'string' ? one : one.name)).join(', ') + (items.length > 5 ? ` and ${items.length - 5} more` : '');
  const soft = rules ? rules.enforced === false : false;
  const hold = (reason, message, extra = {}) => ({
    reason,
    message: soft ? `${message} ${forge} shows this as a merge check but does not enforce it here, so the merge may still go through.` : message,
    headSha: pr.headSha,
    predicted: true,
    soft,
    ...extra,
  });
  if (rules?.canMerge === false) return { ...hold('rights', `This token may not merge into ${target}: the branch only lets certain people merge. Merge it on ${forge}, or ask somebody who may.`), soft: false };
  if (pr.isDraft) return { ...hold('draft', 'It is still a draft. The author marks it ready, then it can merge.'), soft: false };
  if (build?.state === 'FAILED') return { ...hold('checks-failed', `The build failed on ${short}: ${names(build.failed ?? [])}.`, { checks: build.failed ?? [] }), soft: false };
  if (build?.state === 'PENDING') return { ...hold('checks-pending', `The build has not finished on ${short}: ${names(build.pending ?? [])} still running.`, { checks: build.pending ?? [] }), soft: false };
  // A required check that never reported holds the merge as surely as a red one. Judged only on a build that was read.
  if (rules?.checksRequired && build) {
    const required = rules.requiredChecks ?? [];
    const missing = build.state === 'NONE' ? (required.length ? required : ['the build']) : Array.isArray(build.names) ? required.filter((name) => !build.names.some((one) => checkMatches(name, one))) : [];
    if (missing.length) return hold('checks', `${target} requires ${names(missing)} to pass, and ${missing.length === 1 ? 'it has' : 'they have'} not reported on ${short}.`, { missing });
    /*
     * Forgejo draws a check that ended with a `warning` as passed, and merges
     * over it where nothing is required — but its required-checks gate counts
     * only `success`, so a warning among what the target requires (or any,
     * when it requires the build without naming checks) holds the merge as a
     * red one would. Only Forgejo reports warnings.
     */
    if (build.state === 'SUCCESS' && build.warned?.length) {
      const warned = build.warned.filter((one) => !required.length || required.some((name) => checkMatches(name, one.name)));
      if (warned.length) return hold('checks', `${target} requires its checks to pass, and ${names(warned)} ended with a warning on ${short}: ${forge} takes only a check that passed. Fix what it warns about, or have the check pass.`, { checks: warned, warned: true });
    }
  }
  /*
   * Behind before the approvals: bringing the target in makes a new head, and
   * a target that dismisses stale approvals drops any approval given before
   * it — asked for first, it would have to be asked for twice. And it is one
   * click here, where approvals wait on other people.
   */
  if (mergeableState === 'behind' || (behind && rules?.requireUpToDate)) return hold('behind', `The branch is behind ${target}, and ${target} requires it to be up to date. Merge ${target} into it (or rebase) first.`);
  if (approvals && rules?.requiredApprovals > 0) {
    const { counted: approvedBy, uncounted } = countedApprovals({ approvals, approvalNotes, rules });
    if (approvedBy.length < rules.requiredApprovals) {
      const notCounted = uncounted.map((one) => `${one.who}: ${one.why}`);
      return hold('approvals', `${target} requires ${rules.requiredApprovals} approval${rules.requiredApprovals === 1 ? '' : 's'}; it has ${approvedBy.length}${approvedBy.length ? ` (${approvedBy.join(', ')})` : ''}.${notCounted.length ? ` Not counted: ${notCounted.join('; ')}.` : ''}`, { have: approvedBy.length, need: rules.requiredApprovals });
    }
  }
  if (approvals && rules?.blockOnReviewRequests && approvalNotes?.requested?.length) {
    const asked = approvalNotes.requested;
    // Approvals may be enough here: `requested` lets the panel and the bot say "a review is requested", not "approvals missing" beside "2/2".
    return hold('approvals', `${asked.join(', ')} ${asked.length === 1 ? 'was' : 'were'} asked to review, and ${target} does not merge while an official review request is open. They review it, or the request is taken back.`, { requested: asked });
  }
  if (approvals && rules?.blockOnChangesRequested) {
    const against = approvals.filter((one) => one.state === 'CHANGES_REQUESTED').map((one) => one.who);
    if (against.length) return hold('changes-requested', `${against.join(', ')} requested changes, and ${target} does not merge while that stands. They approve it or withdraw the request.`, { who: against });
  }
  if (mergeableState === 'blocked') return hold('blocked', `The protection of ${target} blocks it: a required approval or check is missing. Look at the pull request on ${forge} to see which.`);
  return null;
}

/**
 * The approvals the forge will count, and the ones it will not with why:
 * somebody outside the approvers, or (where the branch says so) one given on
 * an older head. One place, so the board's "1/2 approvals" and the hold's
 * "requires 2; it has 1" never count differently.
 */
function countedApprovals({ approvals = [], approvalNotes = null, rules = null } = {}) {
  const notCounted = new Map();
  for (const who of approvalNotes?.unofficial ?? []) notCounted.set(who, 'not one of the approvers');
  if (rules?.ignoreStaleApprovals) for (const who of approvalNotes?.stale ?? []) if (!notCounted.has(who)) notCounted.set(who, 'given on an older commit');
  const given = (approvals ?? []).filter((one) => one.state === 'APPROVED').map((one) => one.who);
  return {
    counted: given.filter((who) => !notCounted.has(who)),
    uncounted: given.filter((who) => notCounted.has(who)).map((who) => ({ who, why: notCounted.get(who) })),
  };
}

/** How long "the forge was busy" or "it did not answer" is worth saying: it is about that moment, not the pull request. */
const PASSING_REFUSAL_TTL = 15 * 60 * 1000;

/**
 * Whether a refusal kept with a pull request still says something true.
 *
 * Kept per head, it outlived what it was about on the same head: "the build
 * has not finished" stayed on the merge card and the board row after the
 * build went green, "it conflicts" after the conflicts were resolved by
 * merging the target in the other direction, and "GitHub was busy" for days.
 * Each goes once something read after it says otherwise: a build read later
 * that is no longer what was refused, a conflict check later that finds none,
 * or simply time for a refusal that was only about the moment.
 */
function refusalStands(pr, refusal, at = Date.now(), { stances = null, reviewed = null } = {}) {
  if (!pr || !refusal || (pr.state && pr.state !== 'OPEN')) return false;
  if (refusal.headSha && pr.headSha && refusal.headSha !== pr.headSha) return false;
  const since = Date.parse(refusal.at ?? '');
  if (!Number.isFinite(since)) return true;
  const later = (stamp) => Number.isFinite(Date.parse(stamp ?? '')) && Date.parse(stamp) > since;
  const build = pr.checks && !(pr.checks.headSha && pr.headSha && pr.checks.headSha !== pr.headSha) ? pr.checks : null;
  if (['checks-failed', 'checks-pending', 'checks'].includes(refusal.reason) && build && later(build.at)) {
    // Green with a warning is still what Forgejo refused a required check for.
    if (build.state === 'SUCCESS' && !(refusal.reason === 'checks' && build.warned?.length)) return false;
    if (refusal.reason === 'checks-pending' && build.state !== 'PENDING') return false;
    if (refusal.reason === 'checks-failed' && build.state !== 'FAILED') return false;
  }
  // "New commits arrived, review them first": said of the head they brought, so it is over once a review of that head finished after it.
  if (refusal.reason === 'head-moved' && reviewed?.headSha && pr.headSha && reviewed.headSha === pr.headSha && later(reviewed.finishedAt ?? reviewed.createdAt)) return false;
  if (refusal.reason === 'conflicts' && Array.isArray(pr.conflicts) && !pr.conflicts.length && later(pr.conflictsAt)) return false;
  if (['busy', 'network'].includes(refusal.reason) && at - since > PASSING_REFUSAL_TTL) return false;
  /*
   * Approvals and requested changes are people's stances, read when the pull
   * request is opened or given from here (`stances`: `{ at, approved,
   * changes }`). "Approvals missing" goes once more approvals stand than when
   * it was refused (or as many as the target needs, for a refusal that did
   * not count them); "changes requested" once nobody's request stands.
   */
  if (stances && later(stances.at)) {
    if (refusal.reason === 'approvals') {
      const had = refusal.stances?.approved;
      if (Number.isFinite(had) ? stances.approved > had : stances.need > 0 && stances.approved >= stances.need) return false;
    }
    if (refusal.reason === 'changes-requested' && stances.changes === 0) return false;
  }
  return true;
}

/**
 * The refusals and holds the author can get past and we cannot: a red or
 * unfinished build, a branch behind, conflicting or gone, a draft, stances
 * to settle. "Not allowed to merge" (our token), "busy", "no answer" or a
 * strategy the target refuses are ours to deal with — telling the author
 * about those only sends them looking for a problem they cannot fix.
 */
const AUTHOR_CAN_FIX = ['checks-failed', 'checks-pending', 'checks', 'behind', 'branch-gone', 'draft', 'changes-requested', 'approvals', 'blocked', 'conflicts', 'migrations'];

function authorCanFix(refusal) {
  return Boolean(refusal && AUTHOR_CAN_FIX.includes(refusal.reason));
}

/**
 * What the author is asked to do about a held merge, in the words the team
 * speaks (Spanish): one sentence per reason, the same whether it is said by
 * "Tell the author" from the panel or by the Teams bot when they ask why
 * their pull request does not merge.
 */
function authorAsk(reason, target = 'el destino') {
  return {
    'checks-failed': 'Mirá el build, arreglalo (o confirmame que no tiene que ver con tu cambio) y subí la rama.',
    'checks-pending': 'Avisame cuando termine el build.',
    checks: 'Mirá el build, arreglalo y subí la rama.',
    behind: `Traé \`${target}\` a tu rama (merge o rebase) y subila.`,
    conflicts: `Traé \`${target}\` a tu rama, resolvé los conflictos y subila.`,
    'branch-gone': 'La rama no está en el servidor: subila de nuevo (o decime si el PR ya no va).',
    migrations: 'Choca un número de migración con lo que ya está en el destino: renumerá la tuya y subí la rama.',
    draft: 'Sigue marcado como borrador: marcalo listo cuando lo esté.',
    'changes-requested': 'Tiene cambios pedidos sin resolver: resolvelos con quien los pidió.',
    approvals: 'Le faltan aprobaciones (o una revisión pedida): pedíselas a quien corresponda.',
    blocked: 'La protección de la rama lo bloquea (aprobación o check requerido): fijate qué falta.',
  }[reason] ?? 'Fijate qué falta y avisame.';
}

/** How long a target left red by a merge stays on the board with nothing newer read about it: the watch stopped long before. */
const RED_TARGET_TTL = 24 * 60 * 60 * 1000;

/**
 * Each target branch of one repository that the last merge read into it left
 * red, from the after-merge watches of its merged pull requests (`afterMerge`).
 * Walked newest merge first: a green build ends it (the target is green
 * again), one still watched or never reported says nothing either way, one red
 * the same way before is passed over to find the merge that did it, one
 * dismissed ends it (dealt with elsewhere). One entry per target, so the board
 * says a red `main` once, not under every pull request merged since.
 */
function redTargets(prs, at = Date.now()) {
  const byTarget = new Map();
  for (const pr of prs ?? []) {
    const watch = pr?.afterMerge;
    if (!watch?.targetBranch) continue;
    if (!byTarget.has(watch.targetBranch)) byTarget.set(watch.targetBranch, []);
    byTarget.get(watch.targetBranch).push(pr);
  }
  const out = [];
  for (const [targetBranch, list] of byTarget) {
    list.sort((a, b) => String(b.afterMerge.mergedAt ?? '').localeCompare(String(a.afterMerge.mergedAt ?? '')));
    for (const pr of list) {
      const watch = pr.afterMerge;
      if (!(at - (Date.parse(watch.mergedAt ?? '') || 0) <= RED_TARGET_TTL) || watch.state === 'GREEN') break;
      if (watch.state !== 'RED') continue;
      if (watch.dismissedAt) break;
      if (watch.alreadyRed) continue;
      out.push({ targetBranch, prId: pr.id, title: pr.title ?? '', mergeCommit: watch.mergeCommit ?? null, failed: (watch.failed ?? []).slice(0, 5), mergedAt: watch.mergedAt ?? null });
      break;
    }
  }
  return out;
}

/**
 * Why an open pull request cannot merge right now, said once, with the one
 * step that moves it — for the board's "Can't merge" list, which is the
 * owner's overview of everything stuck. Null when nothing is known to be in
 * the way (a running build with an auto-merge waiting on it is not stuck).
 *
 * One reason, not all of them: the one the merge stops at first (conflicts
 * before a build before being behind, …), from what is already known —
 * nothing is asked of the forge. `order` ranks the list by what can be done
 * about it from here: one click that fixes it first (update the branch,
 * re-run a build), then work that starts here (fix the build, resolve the
 * conflicts), then what others have to do, then waiting, then what this
 * token cannot do at all.
 *
 * @param {object} input
 * @param {object} input.pr the stored pull request (state, headSha, isDraft, targetBranch, autoMerge)
 * @param {number} [input.conflicts] files in conflict, as last checked
 * @param {boolean} [input.conflictsStale] that answer may be old
 * @param {string|null} [input.forgeConflicts] the forge's own sure "conflicts", when ours did not say so
 * @param {object|null} [input.hold] what the forge will hold it on (mergeHold)
 * @param {object|null} [input.refusal] the last merge refusal that still stands
 * @param {{count:number}|null} [input.behind] how far behind its target, from the clone
 * @param {string|null} [input.update] how "Update the branch" can be done from here ('forge' | 'clone' | null)
 * @param {boolean} [input.canRerun] the failed checks can be run again from here
 * @param {boolean} [input.canFixBuild] the workshop can take the red build
 * @param {string|null} [input.migrationClash] a sentence about a clashing migration
 */
function blockedOf(input = {}) {
  const blocked = blockedReason(input);
  if (blocked) blocked.es = blockedSpanish(blocked, input);
  return blocked;
}

function blockedReason({ pr, conflicts = 0, conflictsStale = false, forgeConflicts = null, hold = null, refusal = null, behind = null, update = null, canRerun = false, canFixBuild = false, migrationClash = null } = {}) {
  if (!pr || (pr.state && pr.state !== 'OPEN')) return null;
  const target = pr.targetBranch || 'its target';
  const out = (reason, title, message, step, order) => ({ reason, title, message, step, order });
  if (conflicts > 0) {
    return out('conflicts', conflictsStale ? 'Conflicts?' : 'Conflicts', `${conflicts} file${conflicts === 1 ? '' : 's'} in conflict with ${target}${conflictsStale ? ' (as last checked)' : ''}.`, 'resolve', 2);
  }
  if (forgeConflicts) return out('conflicts', 'Conflicts', forgeConflicts, 'open', 2);
  if (migrationClash) return out('migrations', 'Migration clash', migrationClash, 'open', 3);
  // What the forge said at the merge outranks what was foreseen: it is its own word.
  const said = refusal ?? hold;
  const reasonOf = (one) => one?.reason ?? null;
  const failed = [refusal, hold].find((one) => reasonOf(one) === 'checks-failed');
  if (failed) {
    const step = canRerun ? 'rerun-build' : canFixBuild ? 'fix-build' : 'tell';
    return out('checks-failed', 'Build failed', failed.message || 'The build failed.', step, step === 'rerun-build' ? 1 : step === 'fix-build' ? 1.5 : 4);
  }
  const behindHeld = [refusal, hold].find((one) => reasonOf(one) === 'behind');
  if (behindHeld) {
    const count = behind?.count > 0 ? ` (${behind.count} commit${behind.count === 1 ? '' : 's'})` : '';
    return out('behind', `Behind ${target}`, `${behindHeld.message || `${target} requires the branch to be up to date.`}${count}`, update ? 'update-branch' : 'tell', update ? 0 : 4);
  }
  if (pr.isDraft || reasonOf(said) === 'draft') return out('draft', 'Draft', 'Still a draft: the author marks it ready.', 'tell', 5);
  if (refusal && ['busy', 'network', 'unknown', 'strategy', 'head-moved', 'branch-gone', 'gone'].includes(refusal.reason)) {
    return out(refusal.reason, 'Merge refused', refusal.message || 'The last merge was refused.', 'open', 3);
  }
  // The forge refused it for conflicts our own check has not seen (or not yet): still the forge's word, and still stuck.
  if (refusal && ['conflicts', 'migrations'].includes(refusal.reason)) return out(refusal.reason, refusal.reason === 'conflicts' ? 'Conflicts' : 'Migration clash', refusal.message, 'open', refusal.reason === 'conflicts' ? 2 : 3);
  if (said && ['approvals', 'changes-requested', 'blocked', 'checks'].includes(said.reason)) {
    if (said.soft) return null;
    const titles = { approvals: said.requested?.length ? 'Review requested' : 'Approvals missing', 'changes-requested': 'Changes requested', blocked: 'Blocked by protection', checks: 'Required check missing' };
    return out(said.reason, titles[said.reason], said.message, 'open', 4);
  }
  if (reasonOf(said) === 'checks-pending') {
    // Forgejo was asked to merge it when the build passes: nothing for anybody to do.
    if (pr.autoMerge && (!pr.autoMerge.headSha || pr.autoMerge.headSha === pr.headSha)) return null;
    return out('checks-pending', 'Build running', said.message || 'The build has not finished.', 'wait', 6);
  }
  if (reasonOf(said) === 'rights') return out('rights', 'Not allowed to merge', said.message, 'forge', 7);
  return null;
}

/**
 * The "Can't merge" reason in Spanish, for the people the Teams bot and
 * "Tell the author" speak to. Built from the facts (counts, names, the
 * target), not translated from the English sentence; the forge's own words,
 * when it refused, follow as it said them. Null when there is nothing better
 * than the English sentence.
 */
function blockedSpanish(blocked, { pr = {}, conflicts = 0, conflictsStale = false, hold = null, refusal = null, behind = null } = {}) {
  const target = `\`${pr.targetBranch || 'el destino'}\``;
  const short = String(pr.headSha ?? '').slice(0, 7);
  const said = [refusal, hold].find((one) => one?.reason === blocked.reason) ?? refusal ?? hold ?? null;
  const list = (items) => (items ?? []).slice(0, 5).map((one) => (typeof one === 'string' ? one : one?.name)).filter(Boolean).join(', ');
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const quote = /said: "([\s\S]*)"$/.exec(String(refusal?.message ?? ''))?.[1];
  const forgeWords = refusal && said === refusal && quote ? ` El servidor dijo: "${quote}"` : '';
  const sentence = (() => {
    switch (blocked.reason) {
      case 'conflicts':
        return conflicts > 0
          ? `${plural(conflicts, 'archivo', 'archivos')} en conflicto con ${target}${conflictsStale ? ' (según el último chequeo)' : ''}.`
          : `El servidor dice que tiene conflictos con ${target}.`;
      case 'migrations': return `Agrega una migración con un número que ya está tomado en ${target} o en otro PR.`;
      case 'checks-failed': {
        const names = list(said?.checks);
        return `El build falló${short ? ` en ${short}` : ''}${names ? `: ${names}` : ''}.`;
      }
      case 'checks-pending': return `El build todavía no terminó${short ? ` en ${short}` : ''}.`;
      case 'checks': {
        if (said?.warned) return `${list(said.checks) || 'Un check'} terminó con advertencia${short ? ` en ${short}` : ''}, y ${target} solo acepta checks que pasen.`;
        const names = list(said?.missing);
        return names ? `${target} pide que pase ${names}, y no reportó${short ? ` en ${short}` : ''}.` : 'Falta que pase un check requerido.';
      }
      case 'behind': {
        const count = behind?.count > 0 ? ` por ${plural(behind.count, 'commit', 'commits')}` : '';
        return `La rama está atrás de ${target}${count}, y ${target} pide que esté al día.`;
      }
      case 'draft': return 'Está marcado como borrador.';
      case 'approvals':
        if (said?.requested?.length) return `Hay una revisión pedida a ${said.requested.join(', ')} sin responder, y ${target} no mergea mientras siga abierta.`;
        if (Number.isFinite(said?.need) && Number.isFinite(said?.have)) return `${target} pide ${plural(said.need, 'aprobación', 'aprobaciones')}; tiene ${said.have}.`;
        return `Le faltan las aprobaciones que pide ${target}.`;
      case 'changes-requested':
        return said?.who?.length ? `${said.who.join(', ')} pidió cambios, y ${target} no mergea mientras eso siga.` : `Hay cambios pedidos sin resolver, y ${target} no mergea mientras sigan.`;
      case 'blocked': return `La protección de ${target} lo bloquea: falta una aprobación o un check requerido.`;
      case 'rights': return `El Code Reviewer no tiene permiso para mergear en ${target}.`;
      case 'busy': return 'El servidor estaba ocupado cuando se intentó mergear.';
      case 'network': return 'El servidor no respondió cuando se intentó mergear.';
      case 'strategy': return 'La forma de mergear elegida no está permitida en este repositorio.';
      case 'head-moved': return 'Llegaron commits nuevos después de cargarlo: no se mergeó nada.';
      case 'branch-gone': return 'Una de las ramas ya no está en el servidor.';
      case 'gone': return 'El servidor ya no encuentra el PR.';
      case 'unknown': return 'El servidor rechazó el último merge.';
      default: return null;
    }
  })();
  return sentence ? sentence + forgeWords : null;
}

/**
 * A build log cut to what a fix needs: colour codes and the per-line
 * timestamps CI adds taken out, the lines that name an error kept wherever
 * they are, and the end of the log — where a build says why it stopped —
 * up to `max` characters in all.
 */
function logTail(text, max = 4000) {
  const lines = String(text ?? '')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z\s?/, '').replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  if (!lines.length || max <= 0) return '';
  const tail = [];
  let used = 0;
  const budget = Math.floor(max * 0.7);
  for (let i = lines.length - 1; i >= 0 && used + lines[i].length + 1 <= budget; i--) {
    tail.unshift(lines[i]);
    used += lines[i].length + 1;
  }
  if (!tail.length) return lines[lines.length - 1].slice(-max);
  const before = lines.slice(0, lines.length - tail.length);
  const marked = [];
  let room = max - used - 40;
  for (const line of before) {
    if (!/\b(error|errors|failed|failure|fatal|exception|panic|cannot|undefined reference|not found)\b|##\[error\]|✗|✖/i.test(line)) continue;
    const cut = line.slice(0, 400);
    if (cut.length + 1 > room) break;
    marked.push(cut);
    room -= cut.length + 1;
  }
  const skipped = before.length ? [`… (${before.length} earlier line(s)${marked.length ? ', the ones naming an error kept above' : ''})`] : [];
  return [...marked, ...skipped, ...tail].join('\n');
}

/**
 * What the workshop is asked when the build of a pull request is red: which
 * checks failed, where to see them, and the end of each log that could be
 * read. The fix is to make the build pass on this branch — and to change
 * nothing when the failure is not the branch's (a flaky test, the CI itself).
 */
function buildTaskText({ headSha, failed = [], more = 0, sourceBranch = '', targetBranch = '' }) {
  const short = String(headSha ?? '').slice(0, 7);
  const lines = [
    `The build of ${sourceBranch ? `\`${sourceBranch}\`` : 'this branch'} failed on ${short}${targetBranch ? ` (pull request into \`${targetBranch}\`)` : ''}, so it cannot be merged. Make it pass.`,
    '',
    'Failed checks:',
    ...failed.map((one) => `- ${one.name}${one.url ? ` — ${one.url}` : ''}${one.log ? '' : ' (log not readable from here: only the link)'}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ];
  for (const one of failed.filter((item) => item.log)) lines.push('', `Log of ${one.name} (the end, and the lines naming an error):`, '```', one.log, '```');
  lines.push(
    '',
    'Find why it fails in this branch and fix it in the code (or in the build configuration, when that is what the branch broke). Run what reproduces it locally when you can.',
    'If the failure has nothing to do with this branch — a flaky test, the CI machine, something already red on the target — change nothing and say so, with what points to it.',
  );
  return lines.join('\n');
}

/**
 * The Jenkins build a check's link points at, when it is on a Jenkins this
 * app already knows (`servers`: `[{ id, url }]`, as the Jenkins extension
 * keeps them): `{ server, path, number }`, `path` the way that extension
 * names jobs (`team/app/PR-12`). Both link shapes Jenkins reports with —
 * the classic `…/job/a/job/b/12/display/redirect` and Blue Ocean's
 * `…/blue/organizations/jenkins/a%2Fb/detail/PR-12/12/pipeline`. Null for
 * any other address: a token is only ever used on the server it was saved for.
 */
function jenkinsBuildOf(url, servers = []) {
  let link;
  try {
    link = new URL(String(url ?? ''));
  } catch {
    return null;
  }
  for (const server of servers ?? []) {
    let base;
    try {
      base = new URL(String(server?.url ?? ''));
    } catch {
      continue;
    }
    if (base.origin !== link.origin) continue;
    const root = base.pathname.replace(/\/+$/, '');
    if (root && !(link.pathname === root || link.pathname.startsWith(`${root}/`))) continue;
    const parts = link.pathname.slice(root.length).split('/').filter(Boolean);
    let decoded;
    try {
      decoded = parts.map((one) => decodeURIComponent(one));
    } catch {
      continue;
    }
    const number = (value) => (/^\d{1,9}$/.test(value ?? '') && Number(value) > 0 ? Number(value) : null);
    if (decoded[0] === 'job') {
      const names = [];
      let i = 0;
      while (decoded[i] === 'job' && decoded[i + 1]) {
        names.push(decoded[i + 1]);
        i += 2;
      }
      const n = number(decoded[i]);
      if (names.length && n && !names.some((one) => one.includes('/'))) return { server: server.id, path: names.join('/'), number: n };
      continue;
    }
    if (decoded[0] === 'blue' && decoded[1] === 'organizations' && decoded[3] && decoded[4] === 'detail') {
      const n = number(decoded[6]);
      if (n && decoded[5]) return { server: server.id, path: `${decoded[3]}/${decoded[5]}`, number: n };
    }
  }
  return null;
}

function mergeCounts({ pr, review, findings, notes, replies }) {
  const live = findings.filter((finding) => finding.publishedId && !finding.dismissedAt && !finding.closedAt);
  return {
    prHeadSha: pr?.headSha ?? null,
    conflicts: conflictCount(pr),
    targetBranch: pr?.targetBranch ?? null,
    reviewHeadSha: review?.headSha ?? null,
    hasReview: Boolean(review),
    pendingFindings: findings.filter((finding) => !settled(finding)).length,
    pendingNotes: notes.filter((note) => !note.publishedId).length,
    pendingReplies: replies.filter((reply) => !replySettled(reply)).length,
    published: live.length,
    notVerified: live.filter((finding) => !finding.resolution).length,
    notResolved: live.filter((finding) => finding.resolution && !resolutionClosed(finding.resolution)).length,
    // Still asking for something: not verified fixed, nor settled as not holding.
    stillOpen: live.filter((finding) => !resolutionClosed(finding.resolution)).length,
  };
}

// ---------------------------------------------------------------------------
// Conversation
// ---------------------------------------------------------------------------

const THREAD_ORDER = ['NEEDS_ANSWER', 'DRAFT_READY', 'NOT_FIXED', 'UNPUBLISHED', 'UNVERIFIED', 'OK'];

function descendants(rootId, children) {
  const out = [];
  const queue = [...(children.get(rootId) ?? [])];
  while (queue.length) {
    const comment = queue.shift();
    out.push(comment);
    queue.push(...(children.get(comment.commentId) ?? []));
  }
  return out.sort((a, b) => String(a.createdOn).localeCompare(String(b.createdOn)));
}

function childrenOf(comments) {
  const children = new Map();
  for (const comment of comments) {
    if (!comment.parentId) continue;
    if (!children.has(comment.parentId)) children.set(comment.parentId, []);
    children.get(comment.parentId).push(comment);
  }
  return children;
}

function daysBetween(from, today) {
  // "2026-09-14 14:20", as the forge rows are stored, is UTC with its zone trimmed off.
  const text = String(from);
  const start = Date.parse(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text.replace(' ', 'T'));
  if (!Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((today.getTime() - start) / 86400000));
}

/** One thread per finding: what we said, what they answered, what was prepared, where it stands. */
function buildConversation({ findings, comments, replies, today = new Date() }) {
  const byId = new Map(comments.map((comment) => [comment.commentId, comment]));
  const children = childrenOf(comments);
  const draftFor = new Map(replies.map((reply) => [reply.theirCommentId, reply]));

  const threads = findings.map((finding) => {
    const root = finding.publishedId ? byId.get(finding.publishedId) : null;
    const chain = finding.publishedId ? descendants(finding.publishedId, children) : [];
    const theirs = chain.filter((comment) => !comment.ours);
    const lastTheirs = theirs[theirs.length - 1] ?? null;
    let draft = lastTheirs ? draftFor.get(lastTheirs.commentId) : null;
    if (!draft) draft = theirs.map((comment) => draftFor.get(comment.commentId)).filter((reply) => reply && reply.status !== 'PUBLISHED').pop() ?? null;

    const unanswered = Boolean(lastTheirs) && (!draft || !replySettled(draft)) &&
      !chain.some((comment) => comment.ours && String(comment.createdOn) > String(lastTheirs.createdOn));

    let state;
    if (finding.dismissedAt || finding.closedAt) state = 'OK';
    else if (!finding.publishedId) state = 'UNPUBLISHED';
    else if (unanswered && !(draft?.body ?? '').trim()) state = 'NEEDS_ANSWER';
    else if (unanswered) state = 'DRAFT_READY';
    else if (finding.resolution && !resolutionClosed(finding.resolution)) state = 'NOT_FIXED';
    else if (!finding.resolution) state = 'UNVERIFIED';
    else state = 'OK';

    const lastOurs = [root, ...chain].filter((comment) => comment && comment.ours).map((comment) => String(comment.createdOn)).sort().pop();
    const waitingSince = unanswered || state === 'OK' ? null : [finding.followedUpAt, lastOurs].filter(Boolean).sort().pop() ?? null;

    return {
      findingId: finding.id,
      filePath: finding.filePath,
      lineNo: finding.lineNo,
      title: finding.title,
      severity: finding.severity,
      category: finding.category,
      question: root?.body ?? finding.body,
      suggestion: finding.suggestion,
      askedBy: finding.askedBy,
      entries: chain.map((comment) => ({ id: comment.commentId, author: comment.author, body: comment.body, ours: comment.ours, at: comment.createdOn })),
      draft,
      resolution: finding.resolution,
      resolutionNote: finding.resolutionNote,
      resolutionBy: finding.resolutionBy ?? null,
      resolutionCommit: finding.resolutionCommit ?? null,
      publishedUrl: finding.publishedUrl,
      state,
      waitingDays: waitingSince ? daysBetween(waitingSince, today) : null,
      followedUpAt: finding.followedUpAt,
    };
  });
  return threads.sort(
    (a, b) =>
      THREAD_ORDER.indexOf(a.state) - THREAD_ORDER.indexOf(b.state) ||
      String(a.filePath).localeCompare(String(b.filePath)) ||
      (a.lineNo ?? 0) - (b.lineNo ?? 0),
  );
}

/**
 * Root comments somebody else wrote that are not threads of ours. Each can be
 * adopted as a finding and fixed; nothing is adopted while syncing, or every
 * "nice work" would count as pending before a merge.
 */
function foreignRequests({ findings, comments, ourName }) {
  const ourPublished = new Set(findings.filter((finding) => !finding.askedBy).map((finding) => finding.publishedId).filter(Boolean));
  const adopted = new Map(findings.filter((finding) => finding.askedBy && finding.publishedId).map((finding) => [finding.publishedId, finding]));
  const children = childrenOf(comments);
  const name = String(ourName ?? '').trim().toLowerCase();
  return comments
    .filter((comment) => !comment.parentId && !comment.ours && !comment.deleted && !ourPublished.has(comment.commentId) && !(name && comment.author.toLowerCase() === name))
    .map((comment) => {
      const entries = descendants(comment.commentId, children).map((reply) => ({ id: reply.commentId, author: reply.author, body: reply.body, ours: reply.ours, at: reply.createdOn }));
      const finding = adopted.get(comment.commentId) ?? null;
      return {
        commentId: comment.commentId,
        author: comment.author,
        filePath: comment.inlinePath,
        lineNo: comment.inlineLine,
        body: comment.body,
        at: comment.createdOn,
        entries,
        adoptedFindingId: finding?.id ?? null,
        // Where it stands, the way one of ours would: verified, settled or closed by hand.
        closed: Boolean(finding && (resolutionClosed(finding.resolution) || finding.closedAt)),
        resolution: finding?.resolution ?? null,
        resolutionNote: finding?.resolutionNote ?? null,
        resolutionCommit: finding?.resolutionCommit ?? null,
        needsAnswer: entries.length === 0 || !entries[entries.length - 1].ours,
      };
    })
    .sort((a, b) => Number(b.needsAnswer) - Number(a.needsAnswer) || String(b.at).localeCompare(String(a.at)));
}

/**
 * Which new comments are answers to ours. "Ours" is every id we published — the
 * general comment, an inline finding, a note, our own replies — plus anything the
 * sync already marked ours. An answer to an answer counts, or the conversation
 * would stop at its first turn.
 */
function repliesToUs(thread, ourIds, { flat = false } = {}) {
  const ids = new Set(ourIds);
  for (const comment of thread) if (comment.ours) ids.add(comment.commentId);
  if (!ids.size) return [];
  const byId = new Map(thread.map((comment) => [comment.commentId, comment]));
  /*
   * What a comment answers, as far as we are concerned: its parent when that
   * is ours; otherwise, where every answer hangs from the conversation's
   * first comment (`flat`: Forgejo), the latest of ours before it under the
   * same first comment — they answered us, in somebody else's conversation.
   * GitHub threads the same way but is not passed `flat`: turned on there, a
   * first sync would draft answers to every such comment already read.
   */
  const answered = (comment) => {
    if (ids.has(comment.parentId)) return comment.parentId;
    // Only where answers do not nest (Forgejo): on Bitbucket an answer to us hangs from us, and anything else is somebody else's.
    if (!flat) return null;
    const siblings = thread.filter((one) => one.parentId === comment.parentId);
    // Answered already by one of ours after it: not waiting on us.
    if (siblings.some((one) => ids.has(one.commentId) && String(one.createdOn) > String(comment.createdOn))) return null;
    const before = thread
      .filter((one) => one.parentId === comment.parentId && ids.has(one.commentId) && String(one.createdOn) < String(comment.createdOn))
      .sort((a, b) => String(a.createdOn).localeCompare(String(b.createdOn)));
    return before.length ? before[before.length - 1].commentId : null;
  };
  return thread
    .filter((comment) => comment.parentId && !comment.ours && answered(comment))
    .map((comment) => {
      const ourId = answered(comment);
      const ours = byId.get(ourId);
      return {
        theirCommentId: comment.commentId,
        theirAuthor: comment.author,
        theirBody: comment.body,
        ourCommentId: ourId,
        ourBody: ours?.body ?? null,
        filePath: comment.inlinePath ?? ours?.inlinePath ?? null,
        lineNo: comment.inlineLine ?? ours?.inlineLine ?? null,
      };
    });
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

/**
 * How ready a PR is, as a number that can be taken apart. Closed items count as
 * done rather than disappearing: removing them made a PR with every finding fixed
 * read 0%, because the final pass was the only item left.
 */
function readiness({ pr, review, threads, findings, foreign = [], finalPassDone, finalPassBlockers, held = null }) {
  if (!pr || !review) return { percent: 0, items: [{ key: 'noReview', label: 'No review yet', weight: 1, done: false }] };
  if (pr.state && pr.state !== 'OPEN') return { percent: 100, items: [{ key: 'notOpen', label: 'Not open', weight: 1, done: true }] };
  const items = [];
  const shut = (finding) => resolutionClosed(finding.resolution) || Boolean(finding.closedAt);
  // Somebody else's request is counted below, from what they asked, whether or not it was taken on yet.
  const own = findings.filter((finding) => !finding.askedBy);
  const published = own.filter((finding) => finding.publishedId && !finding.dismissedAt);
  for (const finding of published) {
    items.push({ key: 'finding', label: 'Published comment resolved', weight: 3, done: shut(finding), detail: `${finding.filePath.split('/').pop()}${finding.lineNo ? `:${finding.lineNo}` : ''}` });
  }
  /*
   * Requests from others weigh what ours do. A reviewer's comment on the pull
   * request is something to resolve before the merge whoever wrote it; leaving
   * them out read a PR with three open requests from a colleague as ready.
   */
  for (const request of foreign) {
    items.push({ key: 'foreign', label: `Request from ${request.author} resolved`, weight: 3, done: Boolean(request.closed), detail: request.filePath ? `${request.filePath.split('/').pop()}${request.lineNo ? `:${request.lineNo}` : ''}` : 'general comment' });
  }
  for (const finding of own.filter((item) => !item.publishedId && !item.dismissedAt)) {
    items.push({ key: 'unpublished', label: 'Finding published or dismissed', weight: 1, done: shut(finding), detail: finding.filePath.split('/').pop() });
  }
  const unanswered = threads.filter(wantsAnswer).length;
  if (unanswered > 0) items.push({ key: 'replies', label: 'Replies answered', weight: 2 * unanswered, done: false, detail: String(unanswered) });
  if (published.length) {
    items.push({
      key: 'newCommits',
      label: 'New commits after the comments',
      weight: 3,
      // With every comment closed the question is answered: the app's fixes live in
      // your clone until somebody pushes them.
      done: published.every(shut) || !review.headSha || review.headSha !== pr.headSha,
    });
  }
  // Last in the list, first in weight: a pull request that does not merge is not ready at any percentage.
  const conflicting = conflictCount(pr);
  if (conflicting) items.push({ key: 'conflicts', label: `Merges into ${pr.targetBranch || 'its target'}`, weight: 6, done: false, detail: `${conflicting} in conflict` });
  /*
   * The build of this head, when there is one: a red build is a pull request
   * the forge (or the team) will not take, at any percentage. A repository
   * without CI, or a build not read yet, adds nothing rather than a guess.
   */
  const build = pr.checks && pr.headSha && pr.checks.headSha === pr.headSha ? pr.checks : null;
  if (build && ['SUCCESS', 'FAILED', 'PENDING'].includes(build.state)) {
    items.push({ key: 'build', label: build.state === 'PENDING' ? 'Build finished' : 'Build passes', weight: 4, done: build.state === 'SUCCESS', detail: build.state === 'FAILED' ? `${(build.failed ?? []).length} failed` : build.state === 'PENDING' ? 'running' : '' });
  }
  /*
   * What the forge will hold it on beyond the build and conflicts (approvals,
   * a draft, a branch behind, a token that may not merge) or the refusal it
   * gave: "100% ready" in green beside "Will not merge yet" was a
   * contradiction. Not for a soft hold or a refusal about the moment.
   */
  const counted = (held?.reason === 'conflicts' && conflicting) || (['checks-failed', 'checks-pending'].includes(held?.reason) && items.some((item) => item.key === 'build'));
  if (mergeIsHeld(held) && !counted) items.push({ key: 'held', label: 'Nothing on the forge holds the merge', weight: 6, done: false, detail: heldTitle(held) });
  items.push({
    key: finalPassBlockers > 0 ? 'finalPassBlockers' : 'finalPass',
    label: finalPassBlockers > 0 ? 'Final pass found blockers' : 'Final pass on this commit',
    weight: 4,
    done: Boolean(finalPassDone) && finalPassBlockers === 0,
    detail: finalPassBlockers > 0 ? String(finalPassBlockers) : '',
  });
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  const done = items.filter((item) => item.done).reduce((sum, item) => sum + item.weight, 0);
  // Rounded down unless everything is done: 99.6% cannot show as 100.
  const percent = total === 0 || done === total ? 100 : Math.floor((done * 100) / total);
  return { percent, items };
}

// ---------------------------------------------------------------------------
// The board: what each PR is waiting for
// ---------------------------------------------------------------------------

const FLAGS = {
  REVIEWING: { label: 'Reviewing', mine: true },
  FIXING: { label: 'Fixing', mine: true },
  UNREVIEWED: { label: 'Not reviewed', mine: true },
  STALE: { label: 'New commits', mine: true },
  TO_PUBLISH: { label: 'To publish', mine: true },
  PARTIAL: { label: 'Partly published', mine: true },
  AWAITING_THEM: { label: 'Waiting on them', mine: false },
  REPLIED: { label: 'Replied', mine: true },
  TO_VERIFY: { label: 'To verify', mine: true },
  APPROVED: { label: 'Approved', mine: false },
  CHANGES_REQUESTED: { label: 'Changes requested', mine: false },
  DRAFT: { label: 'Draft', mine: false },
  MIGRATION_CLASH: { label: 'Migration number taken', mine: true },
  MERGED: { label: 'Merged', mine: false },
  DECLINED: { label: 'Declined', mine: false },
};

/**
 * One PR's flags. Nothing that claims work applies to a closed PR — nobody can
 * publish there or wait for an answer — which is where half the noise of a board
 * that ignored it came from.
 */
function prFlags(pr, facts) {
  const flags = [];
  const isClosed = pr.state && pr.state !== 'OPEN';
  if (pr.state === 'MERGED') flags.push('MERGED');
  // Open when its repository moved to Forgejo: what became of it is on the forge it left.
  else if (pr.state === 'MOVED') flags.push('MOVED');
  else if (isClosed) flags.push('DECLINED');
  if (pr.isDraft) flags.push('DRAFT');
  if (facts.approved) flags.push('APPROVED');
  if (facts.changesRequested) flags.push('CHANGES_REQUESTED');
  if (facts.reviewing) flags.push('REVIEWING');
  if (facts.fixing) flags.push('FIXING');
  if (!isClosed) {
    if (facts.migrationClash) flags.push('MIGRATION_CLASH');
    const newCode = Boolean(facts.reviewedSha && pr.headSha && facts.reviewedSha !== pr.headSha);
    if (!facts.reviewedSha && !facts.reviewing) flags.push('UNREVIEWED');
    else if (newCode) flags.push('STALE');
    if (facts.toPublish) flags.push(facts.publishedCount > 0 && facts.publishedCount < facts.findingCount ? 'PARTIAL' : 'TO_PUBLISH');
    if (facts.replied) flags.push('REPLIED');
    if (facts.unresolved > 0) {
      // Waiting on them only if nothing of yours is pending: with unanswered replies the ball is yours.
      if (!facts.replied) flags.push('AWAITING_THEM');
      if (newCode || facts.replied) flags.push('TO_VERIFY');
    }
  }
  return flags;
}

/**
 * Which band of the board a pull request sits in.
 *
 * A run does not move it. Starting a review used to drop the "not reviewed"
 * flag and rank the row below everything waiting on you — so the pull request
 * you had just set to work on left the list you were looking at, for a group
 * called "In progress" that you were not. Work happening in this app, on your
 * say-so, is still yours: it ranks with the rest of what you are doing, and the
 * row itself says what the run is up to.
 */
function rowRank(flags) {
  if (flags.includes('MERGED') || flags.includes('DECLINED')) return 3;
  if (flags.some((flag) => FLAGS[flag]?.mine)) return 0;
  if (flags.includes('REVIEWING') || flags.includes('FIXING')) return 0;
  return 2;
}

/** Whether an automatic sweep skips a PR, and why. */
function skipReason(repo, pr) {
  if (repo.skipDrafts && pr.isDraft) return 'draft';
  const title = String(pr.title ?? '').toLowerCase();
  for (const word of csv(repo.skipTitles)) if (title.includes(word.toLowerCase())) return `title contains "${word}"`;
  const author = String(pr.author ?? '').toLowerCase();
  if (csv(repo.skipAuthors).some((name) => name.toLowerCase() === author)) return `author ${pr.author} is skipped`;
  const targets = csv(repo.onlyTargets);
  if (targets.length && !targets.includes(pr.targetBranch)) return `target ${pr.targetBranch} is not reviewed automatically`;
  return null;
}

function csv(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Whether verifying is worth a run now, and why not when it is not. The sweep
 * comes round every few minutes and each verification costs a run, so the real
 * question is when *not* to: never on the same code twice, but always when
 * somebody answered.
 */
function verificationNeed({ pr, review, findings, repliesPending = 0 }) {
  if (pr.state && pr.state !== 'OPEN') return { needed: false, why: 'not open' };
  if (!review || review.status !== 'DONE') return { needed: false, why: 'no finished review' };
  const pending = findings.filter(needsVerdict).length;
  if (pending === 0) return { needed: false, why: 'nothing pending' };
  const noNewCode = !pr.headSha || pr.headSha === review.headSha;
  const alreadyHere = review.resolutionHead === pr.headSha;
  if (repliesPending > 0 && (noNewCode || alreadyHere)) return { needed: true, pending, becauseOfReplies: true };
  if (noNewCode) return { needed: false, why: 'no new commits' };
  if (alreadyHere) return { needed: false, why: 'already verified on this commit' };
  return { needed: true, pending, becauseOfReplies: repliesPending > 0 };
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

/**
 * One file's unified diff as numbered lines. Numbering matters more than it
 * looks: an inline comment anchors on the new side, and a wrong number puts it
 * on another line of the PR. Lines before any hunk get no number at all.
 */
function parseDiff(raw) {
  const out = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const rows = String(raw ?? '').split('\n');
  // The newline that ends the last line is not a line of context of its own.
  if (rows.length && rows[rows.length - 1] === '') rows.pop();
  for (const line of rows) {
    if (line.startsWith('@@')) {
      inHunk = true;
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
      }
      out.push({ kind: 'HUNK', oldNo: null, newNo: null, text: line });
    } else if (/^(diff |index |--- |\+\+\+ |new file|deleted file|similarity |rename )/.test(line) || !inHunk) {
      out.push({ kind: 'META', oldNo: null, newNo: null, text: line });
    } else if (line.startsWith('+')) {
      out.push({ kind: 'ADDED', oldNo: null, newNo: newNo++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      out.push({ kind: 'REMOVED', oldNo: oldNo++, newNo: null, text: line.slice(1) });
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
    } else {
      out.push({ kind: 'CONTEXT', oldNo: oldNo++, newNo: newNo++, text: line.startsWith(' ') ? line.slice(1) : line });
    }
  }
  return out;
}

/** `git log` records split on the unit and record separators. */
function parseLog(text) {
  return String(text ?? '')
    .split('\u001e')
    .map((record) => record.replace(/^[\n\r ]+|[\n\r ]+$/g, ''))
    .filter(Boolean)
    .map((record) => record.split('\u001f'))
    .filter((fields) => fields.length >= 4)
    .map((fields) => ({ sha: fields[0], author: fields[1], date: fields[2], subject: fields[3], body: (fields[4] ?? '').trim(), committed: fields[5] ?? null }));
}

/**
 * The task a branch or a title names, the way a team writes them: a project
 * key and a number — `KS-830`, `POS-297`, `BO-59`.
 *
 * Every candidate is weighed, not the first: one written in capitals wins
 * (that is how a key is written), the branch before the title. A lower-case
 * one counts only when there is no other, and comes back weak — `node-18`,
 * `react-18.x` and `step-2` are versions and parts, and the caller checks a
 * weak one with Timelogbook before showing it. A number followed by a dot or
 * an `x` is a version.
 */
function taskKey(branch, title, { withStrength = false } = {}) {
  const found = [];
  for (const [where, text] of [[0, branch], [1, title]]) {
    const re = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,7})(?![A-Za-z0-9]|\.\d|x\b)/g;
    let match;
    while ((match = re.exec(String(text ?? '')))) {
      const word = match[1];
      // Standards and ciphers are never tasks; ordinary words are not, unless written in capitals as a key is (`GO-12`).
      if (/^(utf|iso|sha|md|tls|ssl|http|cve|cwe|ghsa|rfc|ecma|aes|rsa|p|v\d*)$/i.test(word)) continue;
      if (word !== word.toUpperCase() && /^(rc|release|hotfix|fix|feat|x|pr|node|react|python|es|step|part|phase|java|jdk|php|ruby|go|net)$/i.test(word)) continue;
      found.push({ key: `${word.toUpperCase()}-${match[2]}`, strong: word === word.toUpperCase(), where });
    }
  }
  if (!found.length) return null;
  const best = found.slice().sort((a, b) => Number(b.strong) - Number(a.strong) || a.where - b.where)[0];
  return withStrength ? { key: best.key, strong: best.strong } : best.key;
}

/**
 * The name of a pull request's folders on disk. A repository moved to Forgejo
 * numbers its pull requests from one again, so its folders say so: #12 there
 * must not open the workshop of #12 on the forge it left. The repository kept
 * for what it had there — "app (Bitbucket)" — keeps the folders it had.
 */
function workshopName(repo) {
  if (repo?.provider === 'FORGEJO') return `${slug(repo.name)}-forgejo`;
  // Only the copy a move leaves goes back to the old name; a repository someone named "X (GitHub)" keeps its folders.
  return slug(repo?.movedTo ? String(repo.name ?? '').replace(/\s*\((?:Bitbucket|GitHub)\)$/, '') : repo?.name);
}

/** A filesystem-safe name for a workshop folder. */
function slug(name) {
  return (
    String(name ?? '')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'repo'
  );
}

/**
 * A forge or git failure, in words a person can act on. The raw text — status,
 * body, the long 401 explanation — stays available as the detail; this is the
 * one line that goes on a card.
 */
function readableError(message) {
  const text = String(message ?? '');
  const status = /HTTP (\d{3})/.exec(text)?.[1];
  if (status === '404') {
    // The forge's own account of a 404, when it was asked for one (see Forgejo.notFoundReason).
    const why = /\nWhy: (.+)/.exec(text)?.[1];
    return why ? `Not found — ${why}` : 'Not found: the repository does not exist, or the token cannot see it.';
  }
  if (status === '401') return /Bitbucket does not necessarily|after \d+ attempts/.test(text) ? 'Authentication failed. Bitbucket also answers 401 when it rate-limits, so retry before replacing the token.' : 'Authentication failed: the token is wrong, expired or revoked.';
  if (status === '403') return /rate limit/i.test(text) ? 'Rate limited by the provider. Try again in a few minutes.' : 'The token is not allowed to do that.';
  if (status === '429') return 'Rate limited by the provider. Try again in a few minutes.';
  if (status && status.startsWith('5')) return `The provider failed (HTTP ${status}). Usually temporary.`;
  if (/ENOTFOUND|ERR_NAME_NOT_RESOLVED/i.test(text)) return 'The server\'s name does not resolve: check its address in the repository, or the VPN it needs.';
  if (/ERR_CERT_|CERT_HAS_EXPIRED|SELF_SIGNED|UNABLE_TO_VERIFY_LEAF|ERR_TLS_CERT/i.test(text)) return 'The server\'s certificate is not trusted (expired, self-signed or for another name): nothing was sent to it.';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network|timeout|net::ERR_/i.test(text)) return 'Could not reach the provider. Check the connection.';
  return text.replace(/^\[[^\]]*\]\s*/, '').split('\n')[0].slice(0, 200) || 'It failed without saying why.';
}

/**
 * The one thing to do next on a PR, so a person does not have to read the
 * readiness list and the merge gate and work it out. In order of who is waiting:
 * a review that is running, a PR nobody reviewed, new commits, findings not yet
 * published, answers owed, verdicts owed, the author's turn, the final pass, and
 * then the merge.
 */
/**
 * Why a run's answer cannot be about the code: every shell command it tried
 * was refused, so it never read the diff — git is the only way to read a
 * branch that is not checked out. Null when it did get to read.
 *
 * Not hypothetical: chained commands (`git fetch …; git diff …`, `git -C …`)
 * do not match the read-only allowlist, and a final pass whose every command
 * was refused still came back saying "nothing blocks".
 */
function gitRefused(result) {
  const bash = Number(result?.bashUses ?? 0);
  const refused = (result?.denials ?? []).filter((denial) => String(denial).startsWith('Bash(')).length;
  if (!bash || refused < bash) return null;
  return `Every git command it tried was refused (${refused}), so it never read the code and its answer was not kept. Run it again.`;
}

/** A recheck's answer, shaped; anything unreadable is "still", because dismissing on a misread is the worse mistake. */
function parseRecheck(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      value = { verdict: 'STILL', evidence: String(raw).slice(0, 600) };
    }
  }
  const verdict = ['STILL', 'FIXED', 'NOT_APPLICABLE'].includes(value?.verdict) ? value.verdict : 'STILL';
  return { verdict, evidence: String(value?.evidence ?? '').trim().slice(0, 2000) || 'No reason given.', commit: shaOrNull(value?.commit) };
}

/** How many files stand in the way of this branch merging, as last checked; 0 when clean or not known. */
/**
 * The forge's own answer to "does it merge" beside ours, and what to say when
 * they differ. Ours is a merge in the clone (`pr.conflicts`); the forge's is
 * GitHub's `mergeable_state` ('dirty' is conflicts) or Forgejo's `mergeable`
 * (false is a conflict, or still being checked, or an error there). Each can
 * be the one that is behind — the clone not fetched since a push, the forge
 * still working the merge out after the target moved — so neither is shown
 * as the truth over the other: the disagreement is said, with what to do.
 *
 * @param {object} input
 * @param {object} input.pr the stored pull request (conflicts, conflictsAt, headSha, targetBranch, isDraft)
 * @param {{ said: 'conflicts'|'conflicts-or-checking'|'clean', headSha?: string, at?: string }|null} input.forge
 * @param {string} [input.forgeName]
 * @returns {{ kind: 'forge-conflicts'|'forge-clean'|'forge-only', said: string, tone: 'bad'|'warn'|'ok', message: string, blocks: boolean }|null}
 */
function conflictsDisagreement({ pr, forge, forgeName = 'The forge' } = {}) {
  if (!pr || !forge || !forge.said || (pr.state && pr.state !== 'OPEN')) return null;
  // An answer about another head is about other commits.
  const head = String(pr.headSha ?? '');
  const then = String(forge.headSha ?? '');
  if (head && then && !head.startsWith(then) && !then.startsWith(head)) return null;
  const target = pr.targetBranch || 'the target';
  const ours = Array.isArray(pr.conflicts) ? pr.conflicts : null;
  const forgeSays = forge.said === 'clean' ? 'clean' : 'conflicts';
  const sure = forge.said !== 'conflicts-or-checking';
  const theirWords = forge.said === 'conflicts'
    ? `${forgeName} says it has conflicts with ${target}`
    : `${forgeName} says it cannot merge it automatically (a conflict with ${target}, or it is still checking)`;
  if (ours === null) {
    if (forgeSays === 'clean') return { kind: 'forge-only', said: 'clean', tone: 'ok', message: `${forgeName} says it merges into ${target} without conflicts (not checked here yet).`, blocks: false };
    return { kind: 'forge-only', said: forge.said, tone: sure ? 'bad' : 'warn', message: `${theirWords}; it has not been checked here yet.`, blocks: sure };
  }
  if (forgeSays === 'conflicts' && !ours.length) {
    return {
      kind: 'forge-conflicts',
      said: forge.said,
      tone: 'warn',
      message: `${theirWords}, but merging it here found none. One of the two is behind: ${forgeName} may still be working the merge out after ${target} moved, or the copy here has not seen the latest push. Check again; if it stays, look at the pull request on ${forgeName} — it is ${forgeName} that merges.`,
      blocks: sure,
    };
  }
  if (forgeSays === 'clean' && ours.length) {
    return {
      kind: 'forge-clean',
      said: 'clean',
      tone: 'warn',
      message: `${forgeName} says it merges into ${target} without conflicts, but merging it here leaves ${ours.length} file(s) in conflict. The answer here may be about older commits — check again. If it stays, the merge ${forgeName} tries is not the one done here (another merge base, or a target ${forgeName} has not caught up with).`,
      blocks: false,
    };
  }
  return null;
}

function conflictCount(pr) {
  return Array.isArray(pr?.conflicts) ? pr.conflicts.length : 0;
}

function nextStep({ pr, review, findings = [], notes = [], threads = [], running = [], finalPassDone = false, finalPassBlockers = 0, mergeBlocker = null, mergeGate = null }) {
  if (!pr) return { kind: 'act', action: 'load', title: 'Load the pull request', detail: 'It is not in the local copy yet.' };
  if (pr.state && pr.state !== 'OPEN') return { kind: 'done', title: `This pull request is ${String(pr.state).toLowerCase()}`, detail: 'Nothing is waiting here.' };
  const busy = running.find((run) => run.kind === 'review' || run.kind === 'verify' || run.kind === 'final' || run.kind === 'conflicts');
  if (busy) return { kind: 'wait', title: { review: 'A review is running', verify: 'Verifying the comments', final: 'The final pass is running', conflicts: 'Working on the conflicts' }[busy.kind], detail: 'This page updates when it ends.' };
  /*
   * A branch that does not merge cannot be merged however good it is, so this
   * comes before everything that is only about getting to "ready" — even
   * the review: resolving changes the code a review would have read.
   */
  const conflicting = conflictCount(pr);
  if (conflicting) return { kind: 'warn', action: 'conflicts-open', title: `${conflicting} file${conflicting === 1 ? '' : 's'} in conflict with ${pr.targetBranch || 'its target'}`, detail: 'It cannot be merged until they are resolved. Analyze them, read the proposal, then resolve.' };
  if (!review) return { kind: 'act', action: 'run-review', title: 'Review this pull request', detail: 'Nobody has reviewed it yet.' };
  const own = findings.filter((finding) => !finding.askedBy);
  const unpublished = own.filter((finding) => !settled(finding)).length + notes.filter((note) => !note.publishedId).length;
  const newCode = Boolean(review.headSha && pr.headSha && review.headSha !== pr.headSha);
  if (unpublished) return { kind: 'act', action: 'publish-all', title: `Publish ${unpublished} finding${unpublished === 1 ? '' : 's'}`, detail: 'Or dismiss the ones that should not go out. The author sees nothing until then.' };
  const answers = threads.filter(wantsAnswer).length;
  if (answers) return { kind: 'act', action: 'tab-conversation', title: `Answer ${answers} repl${answers === 1 ? 'y' : 'ies'}`, detail: 'Someone answered your comments.' };
  const pending = own.filter(needsVerdict).length;
  if (newCode && pending) return { kind: 'act', action: 'verify', title: 'Verify the new commits', detail: `${pending} published comment${pending === 1 ? '' : 's'} may be addressed by them.` };
  if (newCode) return { kind: 'act', action: 'run-review', title: 'Review what is new', detail: 'Commits arrived since the last review.' };
  if (pending) return { kind: 'wait', title: 'Waiting for the author', detail: `${pending} published comment${pending === 1 ? ' is' : 's are'} open and no new commits arrived.` };
  if (finalPassBlockers > 0 && finalPassDone) return { kind: 'warn', action: 'final-pass', title: `The final pass found ${finalPassBlockers} blocker${finalPassBlockers === 1 ? '' : 's'}`, detail: 'Read them before merging, or run it again after the fix.' };
  if (!finalPassDone) return { kind: 'act', action: 'final-pass', title: 'Run the final pass', detail: 'The last look before merging, on this exact commit.' };
  /*
   * Done here, and the forge (or a clashing migration) will refuse it: not
   * "almost ready" with a Merge button that only gets a refusal. The reason
   * and the way past it are in their own banner under Merge, so here it is
   * named, not said a second time.
   */
  if (mergeGate?.held) return { kind: 'warn', title: `Can't merge yet: ${mergeGate.title || 'the forge will refuse it'}`, detail: 'The review is done. What holds the merge, and the way past it, are under Merge.' };
  if (mergeBlocker) return { kind: 'warn', action: 'merge-open', title: 'Almost ready to merge', detail: mergeBlocker };
  return { kind: 'act', action: 'merge-open', title: 'Ready to merge', detail: 'Everything is published, answered and verified.' };
}

/**
 * The comment on the PR that is this finding, published — by this app before
 * it lost track, or by AI Code Reviewer running beside it. Recognised by what
 * every road that publishes a finding writes: a root comment on the same file
 * whose text carries the title in bold. The line is not required to match: a
 * comment Bitbucket re-anchored after a push is still the same comment.
 *
 * Without this the finding reads as unpublished, the Code tab offers to publish
 * it, and pressing the button posts the same comment a second time.
 */
function matchPublished(finding, comments) {
  const title = String(finding.title ?? '').trim();
  if (!title) return null;
  const bold = `**${title}**`;
  return (
    comments.find((comment) => {
      if (comment.parentId || comment.deleted) return false;
      const body = String(comment.body ?? '');
      if (!body.includes(bold)) return false;
      // An inline comment on the file, or — for a finding with no line — the general comment that names it.
      if (comment.inlinePath) return comment.inlinePath === finding.filePath;
      return !finding.lineNo && body.startsWith(`\`${finding.filePath}\``);
    }) ?? null
  );
}

/** Age urgency marks, as the PR list shows them. */
function ageMark(days) {
  if (days >= 90) return '▲▲▲';
  if (days >= 14) return '▲▲';
  if (days >= 7) return '▲';
  if (days >= 3) return '•';
  return '';
}

module.exports = {
  conflictsDisagreement,
  taskKey,
  workshopName,
  gitRefused,
  parseRecheck,
  wantsAnswer,
  conflictCount,
  DEPTHS,
  KINDS,
  REVIEW_DENIED,
  FIX_TOOLS,
  FIX_DENIED,
  FIX_DEPTHS,
  FIX_PRESETS,
  fixDepth,
  fixPresets,
  FLAGS,
  THREAD_ORDER,
  pathWords,
  isRisky,
  detectKind,
  detectDepth,
  plan,
  parseNumstat,
  resolveRenamed,
  decideScope,
  parseJsonLoose,
  parseFindings,
  parseCarried,
  carryPlan,
  parseResolution,
  parseFinalPass,
  finalPassText,
  parseFix,
  isSpanish,
  categoryWord,
  renderMarkdown,
  findingComment,
  fixReply,
  fixReplyStandalone,
  fixLostReply,
  fixLandedReply,
  sameConcern,
  fixCommitMessage,
  fixResolutionNote,
  followUpText,
  fetchAdvice,
  settled,
  closed,
  needsVerdict,
  replySettled,
  openForCarry,
  resolutionClosed,
  mergeBlocker,
  mergeGate,
  mergeIsHeld,
  heldTitle,
  HELD_TITLES,
  blockedSpanish,
  mergeCounts,
  mergeHold,
  checkMatches,
  countedApprovals,
  refusalStands,
  blockedOf,
  redTargets,
  RED_TARGET_TTL,
  AUTHOR_CAN_FIX,
  authorCanFix,
  authorAsk,
  logTail,
  buildTaskText,
  jenkinsBuildOf,
  buildConversation,
  foreignRequests,
  repliesToUs,
  readiness,
  prFlags,
  rowRank,
  skipReason,
  csv,
  verificationNeed,
  parseDiff,
  parseLog,
  slug,
  ageMark,
  daysBetween,
  readableError,
  nextStep,
  matchPublished,
};
