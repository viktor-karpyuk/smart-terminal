import { showBuild } from '../lib/toolDock';
import { rememberBuild, useModuleBuild } from '../lib/buildStatus';
import { BuildMark } from './BuildMark';
import { treeMetrics } from '../lib/looks';
import { FileIcon } from '../lib/fileIcons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Popover } from './Popover';
import type { BuildAction, DirEntry, GitFile, IconSpec, WorkbenchContributions } from '../global';
import { asFilePanel, useStore } from '../state/store';
import { CodeIcon, badgeOverlay } from './CodeIcon';
import { RepoSync } from './RepoSync';
import { MARK_COLOR, MARK_LABEL, useFolderMark } from '../lib/projectStructure';
import { MkItem, MkSep, MkSub } from './MenuKit';
import {
  describable,
  describedLook,
  gitMarkFor,
  iconById,
  markerFor,
  ruleLook,
  useDescribed,
  useMarkers,
  type DescribedSymbol,
  type EntryLook,
  type GitMark,
  knownMarkers,
  knownDescription,
} from '../lib/languages/explorer';
import { clientFor, hasCapability, languageById, languageFor } from '../lib/languages/host';
import { settingsFor } from '../lib/languages/config';
import { symbolPath, useAnalysis, useProjectEpoch, type OutlineSymbol, pendingReveals } from '../lib/languages/analysisStore';
import { editorActions } from '../lib/languages/editorSupport';
import { buildCommand, shellQuote } from '../lib/extensionHost';
import { resolveBuild } from '../lib/languages/buildActions';
import { moduleOf, openServices, runService } from '../lib/languages/services';

/**
 * The explorer's language-aware parts, kept out of FilesPanel so the panel
 * stays a file tree that happens to ask: what an entry looks like, what git
 * says about it, the views a language contributes, the outline of the open
 * file, and the menu entries extensions add. None of it knows a language.
 */

const NO_FILES: GitFile[] = [];
/** Fixed, for the same reason: a fresh empty list on every read is a store that never settles. */
const NO_VIEWS: WorkbenchContributions['views'] = [];

/* --- git ----------------------------------------------------------------- */

const gitIndexes = new WeakMap<GitFile[], { byPath: Map<string, GitMark>; dirs: Map<string, GitMark['tone']>; deleted: Map<string, GitFile[]> }>();

/** Every changed path, and every folder with something changed under it, once per status. */
function gitIndex(files: GitFile[]) {
  let index = gitIndexes.get(files);
  if (index) return index;
  const byPath = new Map<string, GitMark>();
  const dirs = new Map<string, GitMark['tone']>();
  const deleted = new Map<string, GitFile[]>();
  for (const file of files) {
    const mark = gitMarkFor(file.letter, file.untracked, file.conflicted);
    if (!mark) continue;
    byPath.set(file.absolute, mark);
    if (mark.tone === 'deleted') {
      const parent = file.absolute.slice(0, file.absolute.lastIndexOf('/'));
      deleted.set(parent, [...(deleted.get(parent) ?? []), file]);
    }
    let at = file.absolute.lastIndexOf('/');
    while (at > 0) {
      const dir = file.absolute.slice(0, at);
      const before = dirs.get(dir);
      // a conflict anywhere below outranks everything; then additions show over modifications
      if (!before || mark.tone === 'conflict' || (before !== 'conflict' && mark.tone === 'untracked')) dirs.set(dir, mark.tone);
      at = file.absolute.lastIndexOf('/', at - 1);
    }
  }
  index = { byPath, dirs, deleted };
  gitIndexes.set(files, index);
  return index;
}

function useGitFiles(panelId: string): GitFile[] {
  return useStore((s) => {
    const panel = asFilePanel(s.panels[panelId]);
    const gitRoot = panel?.kind === 'files' ? panel.gitRoot : null;
    return gitRoot ? (s.repos[gitRoot]?.files ?? NO_FILES) : NO_FILES;
  });
}

/** Files git says were deleted from this folder: shown as ghosts, so a deletion is not invisible. */
export function useDeletedIn(panelId: string, dir: string): GitFile[] {
  const files = useGitFiles(panelId);
  const on = useStore((s) => s.settings.codeStyle.explorerGit);
  if (!on || !files.length) return NO_FILES;
  return gitIndex(files).deleted.get(dir) ?? NO_FILES;
}

/* --- what an entry looks like ------------------------------------------- */

export interface RowLook {
  icon: IconSpec | null;
  label: string;
  hint?: string;
  tooltip?: string;
  git: GitMark | null;
  /** For a folder: the strongest change somewhere under it. */
  gitBelow: GitMark['tone'] | null;
  errors: number;
  symbols?: DescribedSymbol[];
  markColor?: string;
  excluded?: boolean;
}

export function useRowLook(panelId: string, entry: DirEntry, expanded: boolean): RowLook {
  const workbench = useStore((s) => s.extensions.workbench);
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const style = useStore((s) => s.settings.codeStyle);
  const languageConfig = useStore((s) => s.settings.languageConfig);
  const files = useGitFiles(panelId);
  const relative = entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.name;

  const markerNames = useMemo(() => [...new Set((workbench?.markers ?? []).map((m) => m.file))], [workbench]);
  const markerChecks = useMemo(
    () => (workbench?.markers ?? []).filter((m) => m.contains).map((m) => ({ file: m.file, contains: String(m.contains) })),
    [workbench],
  );
  const markers = useMarkers(entry.path, entry.isDirectory && Boolean(workbench?.markers.length), markerNames, markerChecks);
  const wantsContent = !entry.isDirectory && style.explorerContent && describable(workbench, entry.name);
  const answer = useDescribed(entry.path, wantsContent);
  void languageConfig;

  let look: EntryLook | null = ruleLook(workbench, entry.name, relative, entry.isDirectory);
  if (entry.isDirectory && markers?.length) {
    const marker = markerFor(workbench, markers);
    if (marker) look = { icon: iconById(workbench, marker.icon), hint: [marker.label, look?.hint].filter(Boolean).join(' · ') };
  }
  const fromContent = wantsContent ? describedLook(workbench, answer) : null;
  if (fromContent?.icon) {
    const overlay = badgeOverlay(fromContent.badges);
    look = { ...fromContent, icon: overlay && !fromContent.icon.overlay ? { ...fromContent.icon, overlay } : fromContent.icon };
  }

  // Marked in Project Structure (Mark Directory as): said beside the name, in its colour.
  const mark = useFolderMark(entry.isDirectory ? root : '', entry.path);
  if (mark) look = { ...(look ?? { icon: null }), hint: [MARK_LABEL[mark].replace(' Root', '').toLowerCase(), look?.hint && !/sources|tests|resources/i.test(look.hint) ? look.hint : null].filter(Boolean).join(' · '), markColor: MARK_COLOR[mark], excluded: mark === 'excluded' };

  let git: GitMark | null = null;
  let gitBelow: GitMark['tone'] | null = null;
  if (style.explorerGit && files.length) {
    const index = gitIndex(files);
    git = index.byPath.get(entry.path) ?? null;
    if (entry.isDirectory && !expanded) gitBelow = index.dirs.get(entry.path) ?? null;
    else if (entry.isDirectory) gitBelow = index.dirs.get(entry.path) ?? null;
  }
  return {
    icon: look?.icon ?? null,
    label: look?.label ?? entry.name,
    hint: look?.hint,
    tooltip: look?.tooltip ? `${look.tooltip}\n${entry.path}` : entry.path,
    git,
    gitBelow,
    errors: look?.errors ?? 0,
    symbols: style.explorerMembers ? look?.symbols : undefined,
    markColor: look?.markColor,
    excluded: look?.excluded,
  };
}

/**
 * What kind of project a folder is, by the markers extensions contribute
 * (angular.json, pom.xml, ...): the icon and the label to show beside its
 * name. Null while unknown, or when no extension claims it.
 */
export function useProjectMarker(dir: string): { icon: IconSpec | null; label: string } | null {
  const workbench = useStore((s) => s.extensions.workbench);
  const names = useMemo(() => [...new Set((workbench?.markers ?? []).map((m) => m.file))], [workbench]);
  const checks = useMemo(
    () => (workbench?.markers ?? []).filter((m) => m.contains).map((m) => ({ file: m.file, contains: String(m.contains) })),
    [workbench],
  );
  const found = useMarkers(dir, Boolean(dir && workbench?.markers.length), names, checks);
  const marker = markerFor(workbench, found);
  if (!marker) return null;
  return { icon: iconById(workbench, marker.icon) ?? null, label: marker.label };
}

/** The letter git gives a row, at its end, in the colour of what happened. */
export function GitLetter({ mark }: { mark: GitMark }) {
  return <span className={`files-git is-${mark.tone}`} title={gitTitle(mark.tone)}>{mark.letter}</span>;
}

function gitTitle(tone: GitMark['tone']) {
  return {
    added: 'Added',
    modified: 'Modified',
    deleted: 'Deleted',
    untracked: 'New — not in git yet',
    conflict: 'In conflict',
    renamed: 'Renamed',
  }[tone];
}

/* --- symbols: the outline, the breadcrumbs, members in the tree --------- */

/** How a kind of symbol is drawn: the same vocabulary for every language (LSP's SymbolKind, roughly). */
const SYMBOL_ICONS: Record<string, IconSpec> = {
  class: { shape: 'circle', letter: 'C', color: '#3d8fd1' },
  interface: { shape: 'circle', letter: 'I', color: '#4fa356' },
  enum: { shape: 'circle', letter: 'E', color: '#c39a1d' },
  record: { shape: 'circle', letter: 'R', color: '#8a63c7' },
  annotation: { shape: 'circle', letter: '@', color: '#2f9e9e' },
  method: { shape: 'circle', letter: 'm', color: '#c2588f' },
  function: { shape: 'circle', letter: 'ƒ', color: '#c2588f' },
  constructor: { shape: 'circle', letter: 'c', color: '#c2588f' },
  field: { shape: 'circle', letter: 'f', color: '#d9822b' },
  property: { shape: 'circle', letter: 'f', color: '#d9822b' },
  constant: { shape: 'circle', letter: 'k', color: '#d9822b' },
  enumMember: { shape: 'circle', letter: 'e', color: '#c39a1d' },
  variable: { shape: 'circle', letter: 'v', color: '#8b94a5' },
  module: { shape: 'cube', color: '#c27c2c' },
  namespace: { shape: 'package', color: '#c9a26b' },
  typeParameter: { shape: 'circle', letter: 'T', color: '#2f9e9e' },
};

export function SymbolIcon({ kind, size = 13 }: { kind: string; size?: number }) {
  return <CodeIcon spec={SYMBOL_ICONS[kind] ?? { shape: 'circle', letter: '·', color: '#8b94a5' }} size={size} />;
}

/** A file's members under it in the tree, when that is switched on. */
export function MemberRows({ symbols, depth, path, panelId }: { symbols: DescribedSymbol[]; depth: number; path: string; panelId: string }) {
  const openFile = useStore((s) => s.openFile);
  return (
    <>
      {symbols.map((symbol, index) => (
        <div key={`${symbol.name}-${index}`}>
          <div
            className={`files-row is-member${symbol.deprecated ? ' is-deprecated' : ''}`}
            style={{ paddingLeft: 6 + depth * 12 }}
            title={`${symbol.name}${symbol.detail ? ` ${symbol.detail}` : ''}`}
            onClick={() => {
              pendingReveals.set(path, { from: symbol.from, to: symbol.to });
              void openFile(panelId, path);
              revealNow(path, symbol.from, symbol.to);
            }}
          >
            <span className="files-chevron" />
            <SymbolIcon kind={symbol.kind} />
            <span className="files-name">{symbol.name}</span>
            {symbol.detail && <span className="files-hint">{symbol.detail}</span>}
          </div>
          {symbol.children?.length > 0 && <MemberRows symbols={symbol.children} depth={depth + 1} path={path} panelId={panelId} />}
        </div>
      ))}
    </>
  );
}

/** Put the caret on a range of an open file now, when its editor is already up. */
let revealHook: ((path: string, from: number, to: number) => boolean) | null = null;
export function setRevealHook(fn: typeof revealHook) {
  revealHook = fn;
}
function revealNow(path: string, from: number, to: number) {
  if (revealHook?.(path, from, to)) pendingReveals.delete(path);
}

/** The structure of the open file, the way IntelliJ's Structure view shows it. */
export function OutlineView({ panelId }: { panelId: string }) {
  const path = useStore((s) => asFilePanel(s.panels[panelId])?.active ?? null);
  /*
   * The symbols, and which of them hold the caret, as two values: the caret
   * moves on every keystroke and click, and the tree is drawn again only when
   * the chain of symbols around it changes, not each time it moves.
   */
  const symbols = useAnalysis((s) => (path ? s.files[path]?.symbols : undefined));
  const activeKeys = useAnalysis((s) => {
    const file = path ? s.files[path] : undefined;
    return file ? symbolPath(file.symbols, file.cursor).map((one) => one.selFrom).join(',') : '';
  });
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  if (!path || path === '__git__') return <p className="files-note" style={{ padding: 12 }}>Open a file to see its structure.</p>;
  if (!symbols) {
    return (
      <p className="files-note" style={{ padding: 12 }}>
        {languageFor(path) ? 'Reading the file…' : 'No installed language extension reads this kind of file.'}
      </p>
    );
  }
  const active = new Set(activeKeys ? activeKeys.split(',') : []);
  const match = (symbol: OutlineSymbol): boolean =>
    !filter || symbol.name.toLowerCase().includes(filter.toLowerCase()) || symbol.children.some(match);
  const rows: React.ReactNode[] = [];
  const walk = (symbols: OutlineSymbol[], depth: number) => {
    for (const symbol of symbols) {
      if (!match(symbol)) continue;
      const key = `${symbol.selFrom}`;
      const has = symbol.children.length > 0;
      const shut = collapsed.has(key) && !filter;
      rows.push(
        <div
          key={key + symbol.name}
          className={`files-row${active.has(key) ? ' is-open' : ''}${symbol.deprecated ? ' is-deprecated' : ''}`}
          style={{ paddingLeft: 6 + depth * 12 }}
          title={symbol.detail ? `${symbol.name} ${symbol.detail}` : symbol.name}
          onClick={() => revealNow(path, symbol.selFrom, symbol.selTo)}
        >
          {has ? (
            <svg
              className={`files-chevron${shut ? '' : ' is-open'}`}
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              onClick={(event) => {
                event.stopPropagation();
                setCollapsed((prev) => {
                  const next = new Set(prev);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                });
              }}
            >
              <path d="M4.5 2.5L8 6l-3.5 3.5" />
            </svg>
          ) : (
            <span className="files-chevron" />
          )}
          <SymbolIcon kind={symbol.kind} />
          <span className="files-name">{symbol.name}</span>
          {symbol.detail && <span className="files-hint">{symbol.detail}</span>}
        </div>,
      );
      if (has && !shut) walk(symbol.children, depth + 1);
    }
  };
  walk(symbols, 0);
  return (
    <div className="files-outline">
      <div className="files-find">
        <input className="files-find-input" type="search" placeholder="Filter members" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="files-tree-scroll">
        {rows.length ? rows : <p className="files-note" style={{ padding: 12 }}>{filter ? 'Nothing is called that.' : 'Nothing declared yet.'}</p>}
      </div>
    </div>
  );
}

const NO_SYMBOLS: OutlineSymbol[] = [];
const NO_STATUS = null;

/** The symbols the caret is inside, after the file's own breadcrumbs. */
export function SymbolCrumbs({ path }: { path: string }) {
  // The chain itself, compared by its symbols: a caret moving inside the same method draws nothing again.
  const chain = useAnalysis(useShallow((s) => {
    const file = s.files[path];
    return file ? symbolPath(file.symbols, file.cursor) : NO_SYMBOLS;
  }));
  if (!chain.length) return null;
  return (
    <>
      {chain.map((symbol) => (
        <span key={`${symbol.selFrom}`} className="file-crumb-symbol" onClick={() => revealNow(path, symbol.selFrom, symbol.selTo)}>
          <i>›</i>
          <SymbolIcon kind={symbol.kind} size={11} />
          {symbol.name}
        </span>
      ))}
    </>
  );
}

/** The language, its problems, and Format, in the status bar under a file. */
export function LanguageStatus({ path }: { path: string }) {
  // Only what it shows: the caret is in the same record and moves on every keystroke.
  const analysis = useAnalysis(
    useShallow((s) => {
      const file = s.files[path];
      return file ? { errors: file.errors, warnings: file.warnings, busy: file.busy, problem: file.problem } : NO_STATUS;
    }),
  );
  const rule = languageFor(path);
  if (!rule) return null;
  return (
    <span className="files-lang-status">
      {analysis && (analysis.errors > 0 || analysis.warnings > 0) ? (
        <span className="files-problems" title="Errors and warnings in this file (F8 goes to the next)">
          {analysis.errors > 0 && <span className="is-error">● {analysis.errors}</span>}
          {analysis.warnings > 0 && <span className="is-warning">▲ {analysis.warnings}</span>}
        </span>
      ) : analysis && !analysis.busy ? (
        <span className="files-problems is-clean" title="No problems found">✓</span>
      ) : null}
      {analysis?.problem && <span className="files-problems is-warning" title={analysis.problem}>provider stopped</span>}
      {hasCapability(rule, 'format') && (
        <button className="link-btn" title="Format the file (⇧⌥F or ⌥⌘L)" onClick={() => void editorActions.get(path)?.format()}>
          Format
        </button>
      )}
      <span className="files-lang-name" title={`Read by the ${rule.name} extension`}>{rule.name}</span>
    </span>
  );
}

/* --- views a language contributes: packages, project --------------------- */

interface ViewNode {
  id: string;
  label: string;
  detail?: string;
  icon: string | null;
  path?: string;
  isDirectory?: boolean;
  describe?: boolean;
  expanded?: boolean;
  children: ViewNode[] | null;
}

/** A row's height, in pixels: the one the tree's density and size settings give (see treeMetrics). */
function useRowHeight() {
  return useStore((s) => treeMetrics(s.settings).rowPx);
}

/** `/ws/build` and `../api` as `/ws/api`. */
function joinPath(root: string, rel: string): string {
  const parts = root.split('/').filter(Boolean);
  for (const part of rel.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/**
 * A view a language contributes, as a virtualised tree: only the rows on
 * screen are in the document, so a project with ten thousand classes scrolls
 * like one with ten. The structure is the provider's, worked out in its worker
 * from a bounded walk the main process did; nothing here knows what a package is.
 */
export function ContributedView({ panelId, viewId }: { panelId: string; viewId: string }) {
  const ROW_HEIGHT = useRowHeight();
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const workbench = useStore((s) => s.extensions.workbench);
  const languageConfig = useStore((s) => s.settings.languageConfig);
  const openFile = useStore((s) => s.openFile);
  const activePath = useStore((s) => asFilePanel(s.panels[panelId])?.active ?? null);
  const view = workbench?.views.find((v) => v.id === viewId);
  const [nodes, setNodes] = useState<ViewNode[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [reload, setReload] = useState(0);
  const epoch = useProjectEpoch((s) => s.epoch);
  const scroller = useRef<HTMLDivElement>(null);
  /** The files this view reads the text of (pom.xml, angular.json, `*.routes.ts`): a save of one of them changes the view. */
  const readList = useRef<string[]>([]);

  useEffect(() => {
    if (!view || !root) return;
    let alive = true;
    const rule = languageById(view.language);
    const files = workbench?.projectFiles.find((pf) => pf.language === view.language);
    readList.current = (files?.read ?? []).map(String);
    if (!rule || !hasCapability(rule, 'project') || !files) {
      setProblem('The extension that adds this view is not on.');
      return;
    }
    setProblem(null);
    void (async () => {
      const walked = await window.api.lang.walk(root, { extensions: files.extensions, names: files.names, read: files.read });
      if (!alive) return;
      if (!walked.ok) {
        setProblem(walked.error ?? 'The folder could not be read.');
        return;
      }
      /*
       * What the build imports from beside the folder — a pom's
       * `<module>../sibling</module>` — walked too, and named relative to the
       * root, so the provider sees one project. Asked again of what came in,
       * a few rounds deep, for an aggregator of aggregators.
       */
      if (hasCapability(rule, 'projectRoots')) {
        const done = new Set<string>();
        for (let round = 0; round < 3; round += 1) {
          const extra = await clientFor(rule).request<string[]>('projectRoots', { root, buildFiles: walked.buildFiles }).catch(() => []);
          const fresh = (extra ?? []).filter((rel) => !done.has(rel));
          if (!fresh.length || !alive) break;
          for (const rel of fresh) {
            done.add(rel);
            const more = await window.api.lang.walk(joinPath(root, rel), { extensions: files.extensions, names: files.names, read: files.read });
            if (!more.ok) continue;
            for (const file of more.files) walked.files.push(`${rel}/${file}`);
            for (const [file, text] of Object.entries(more.buildFiles)) walked.buildFiles[`${rel}/${file}`] = text;
            if (more.cut) walked.cut = true;
          }
        }
      }
      try {
        const answer = await clientFor(rule).request<{ views: Record<string, ViewNode[]> }>('project', {
          root,
          files: walked.files,
          buildFiles: walked.buildFiles,
          settings: settingsFor(rule.from, workbench, languageConfig),
        });
        if (!alive) return;
        const list = answer?.views?.[viewId] ?? [];
        setNodes(list);
        // what the provider wants open to begin with
        const initial = new Set<string>();
        const visit = (items: ViewNode[]) => items.forEach((n) => {
          if (n.expanded) initial.add(n.id);
          if (n.children) visit(n.children);
        });
        visit(list);
        setOpen((prev) => (prev.size ? prev : initial));
        if (walked.cut) setProblem('This folder is very large: the view shows the first part of it.');
      } catch (error) {
        if (alive) setProblem(String((error as Error).message));
      }
    })();
    return () => {
      alive = false;
    };
  }, [root, viewId, view, workbench, languageConfig, reload, epoch]);

  // Something was created, renamed or removed under the folder: read it again, a moment later.
  useEffect(() => {
    let timer: number | null = null;
    const stop = window.api.git.onChanged(({ root: changed, kind, dirs, structural }) => {
      if (kind !== 'tree' || !(root.startsWith(changed) || changed.startsWith(root))) return;
      /*
       * Only what this view shows can change it: a file created, renamed or removed,
       * or a save of a file it reads. A save of any other file — what a session does
       * all day — re-walked the whole project for nothing.
       */
      if (!structural && Array.isArray(dirs)) {
        const read = readList.current;
        const touchesRead = dirs.some((dir) => {
          const name = dir.slice(dir.lastIndexOf('/') + 1);
          return read.some((want) => (want.startsWith('*') ? name.endsWith(want.slice(1)) : name === want));
        });
        if (!touchesRead) return;
      }
      if (timer !== null) window.clearTimeout(timer);
      // Claude creates files in bursts, and each read walks the whole project in the main process.
      timer = window.setTimeout(() => setReload((n) => n + 1), 2000);
    });
    return () => {
      stop();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [root]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.observe(el);
    setHeight(el.clientHeight);
    return () => observer.disconnect();
  }, []);

  // The toolbar over the tree: expand everything, fold everything, find the open file.
  useEffect(() => {
    commandListeners.set(panelId, (command) => {
      if (!nodes) return;
      if (command === 'collapseAll') setOpen(new Set());
      else if (command === 'expandAll') {
        const all = new Set<string>();
        const visit = (items: ViewNode[]) => items.forEach((n) => {
          if (n.children && n.children.length) {
            all.add(n.id);
            visit(n.children);
          }
        });
        visit(nodes);
        setOpen(all);
      } else if (command === 'locate' && activePath) {
        const chain: string[] = [];
        const find = (items: ViewNode[], trail: string[]): boolean => {
          for (const n of items) {
            if (n.path === activePath) {
              chain.push(...trail);
              return true;
            }
            if (n.children && find(n.children, [...trail, n.id])) return true;
          }
          return false;
        };
        if (!find(nodes, [])) return;
        setOpen((prev) => new Set([...prev, ...chain]));
        locating.current = activePath;
      }
    });
    return () => {
      commandListeners.delete(panelId);
    };
  }, [panelId, nodes, activePath]);
  const locating = useRef<string | null>(null);
  const [menu, setMenu] = useState<{ node: ViewNode; at: { x: number; y: number } } | null>(null);

  const flat = useMemo(() => {
    const out: Array<{ node: ViewNode; depth: number }> = [];
    const walk = (items: ViewNode[], depth: number) => {
      for (const node of items) {
        out.push({ node, depth });
        if (node.children && open.has(node.id)) walk(node.children, depth + 1);
      }
    };
    walk(nodes ?? [], 0);
    return out;
  }, [nodes, open]);

  // Once the folders above it are open, scroll the open file's row into the middle.
  useEffect(() => {
    if (!locating.current) return;
    const index = flat.findIndex((row) => row.node.path === locating.current);
    locating.current = null;
    if (index >= 0 && scroller.current) scroller.current.scrollTop = Math.max(0, index * ROW_HEIGHT - height / 2);
  }, [flat, height]);

  if (problem && !nodes) return <p className="files-note" style={{ padding: 12 }}>{problem}</p>;
  if (!nodes) return <p className="files-note" style={{ padding: 12 }}>Reading the project…</p>;

  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 10);
  const last = Math.min(flat.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + 10);
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="files-tree-scroll" ref={scroller} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      {problem && <p className="files-find-note">{problem}</p>}
      {menu && <NodeMenu panelId={panelId} node={menu.node} at={menu.at} onClose={() => setMenu(null)} onProblem={setProblem} />}
      <div style={{ height: flat.length * ROW_HEIGHT, position: 'relative' }}>
        {flat.slice(first, last).map(({ node, depth }, i) => (
          <ViewRow
            key={node.id}
            node={node}
            depth={depth}
            top={(first + i) * ROW_HEIGHT}
            rowHeight={ROW_HEIGHT}
            open={open.has(node.id)}
            selected={Boolean(node.path && node.path === activePath)}
            workbench={workbench}
            onToggle={() => toggle(node.id)}
            onOpen={() => node.path && !node.isDirectory && node.children === null && void openFile(panelId, node.path)}
            onMenu={(at) => node.path && setMenu({ node, at })}
          />
        ))}
      </div>
    </div>
  );
}

function ViewRow({
  node,
  depth,
  top,
  rowHeight,
  open,
  selected,
  workbench,
  onToggle,
  onOpen,
  onMenu,
}: {
  node: ViewNode;
  depth: number;
  top: number;
  rowHeight: number;
  open: boolean;
  selected: boolean;
  workbench: WorkbenchContributions | undefined;
  onToggle(): void;
  onOpen(): void;
  onMenu(at: { x: number; y: number }): void;
}) {
  const markerNames = useMemo(() => [...new Set((workbench?.markers ?? []).map((m) => m.file))], [workbench]);
  // A module row knows it is a module once its build file has been seen: that is what its menu offers.
  useMarkers(node.path ?? '', Boolean(node.path && (node.isDirectory || node.children)), markerNames);
  const style = useStore((s) => s.settings.codeStyle);
  const iconStyle = useStore((s) => s.settings.fileIcons);
  const described = useDescribed(node.path ?? '', Boolean(node.describe && node.path && style.explorerContent));
  const look = node.describe ? describedLook(workbench, described) : null;
  const icon = look?.icon ?? iconById(workbench, node.icon) ?? (node.isDirectory || node.children ? iconById(workbench, 'java-package') ?? iconById(workbench, 'folder') : null);
  const overlay = badgeOverlay(look?.badges);
  const hasChildren = Boolean(node.children && node.children.length);
  // The module's newest build, beside its name: as IntelliJ's Build window tells it, without having to look there.
  const moduleBuild = useModuleBuild(node.isDirectory || node.children ? node.path : null);
  // A module, as IntelliJ's Project view shows one: in bold when asked, and its folder beside it when asked.
  const isModule = node.id.startsWith('module:');
  const showPath = useStore((s) => s.settings.tree?.showPath ?? false);
  const home = useStore((s) => s.homedir);
  const where = isModule && showPath && node.path ? (home && node.path.startsWith(home) ? `~${node.path.slice(home.length)}` : node.path) : null;
  return (
    <div
      className={`files-row is-view-row${selected ? ' is-open' : ''}${isModule ? ' is-module' : ''}`}
      style={{ position: 'absolute', top, left: 0, right: 0, height: rowHeight, paddingLeft: 6 + depth * 12 }}
      title={look?.tooltip ?? node.path ?? node.label}
      onClick={() => (node.children ? onToggle() : onOpen())}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      {hasChildren ? (
        <svg className={`files-chevron${open ? ' is-open' : ''}`} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M4.5 2.5L8 6l-3.5 3.5" />
        </svg>
      ) : (
        <span className="files-chevron" />
      )}
      {icon ? (
        <CodeIcon spec={overlay && !icon.overlay ? { ...icon, overlay } : icon} open={open} />
      ) : !node.children && node.path ? (
        // A plain file: the icon the Files view gives it, so a resource is not a blank in the tree.
        <FileIcon name={node.label} isDirectory={false} style={iconStyle === 'none' ? 'colour' : iconStyle} size={14} />
      ) : (
        <span style={{ width: 14 }} />
      )}
      <span className={`files-name${!node.children && node.path ? ' is-file' : ''}`}>{look?.label ?? node.label}</span>
      {(node.isDirectory || node.children) && <BuildMark task={moduleBuild} />}
      {node.detail && <span className="files-hint">{node.detail}</span>}
      {isModule && node.path && <RepoSync root={node.path} />}
      {where && <span className="files-hint files-where">{where}</span>}
      {look && (look.errors ?? 0) > 0 && <span className="files-errors" title="Errors in this file">{look.errors}</span>}
    </div>
  );
}

const NO_PROJECT_FILES: WorkbenchContributions['projectFiles'] = [];

/**
 * Which languages call this folder one of their projects: a build file they
 * name (`pom.xml`, `build.gradle`…) in the folder itself or in a folder above
 * it, so a module opened on its own still counts. Asked once per folder.
 */
const projectLanguageCache = new Map<string, Set<string>>();
function useProjectLanguages(root: string, projectFiles: WorkbenchContributions['projectFiles']): Set<string> {
  const key = `${root}\0${projectFiles.map((pf) => pf.language + ':' + pf.names.join(',') + ':' + JSON.stringify(pf.detect ?? null)).join('|')}`;
  const [found, setFound] = useState<Set<string>>(() => projectLanguageCache.get(key) ?? new Set());
  useEffect(() => {
    const known = projectLanguageCache.get(key);
    if (known) {
      setFound(known);
      return;
    }
    if (!root || !projectFiles.length) return;
    let alive = true;
    const dirs: string[] = [];
    let at = root;
    for (let i = 0; i < 6 && at && at !== '/'; i += 1) {
      dirs.push(at);
      at = at.slice(0, at.lastIndexOf('/'));
    }
    // What identifies a project: `detect` when the extension says (angular.json, a package.json that
    // depends on @angular/core), otherwise any of its project files.
    const signs = (pf: (typeof projectFiles)[number]) => pf.detect?.map((d) => (d.contains ? `${d.file}?${d.contains}` : d.file)) ?? pf.names;
    const names = [...new Set(projectFiles.flatMap((pf) => pf.detect?.map((d) => d.file) ?? pf.names))];
    const checks = projectFiles.flatMap((pf) => (pf.detect ?? []).filter((d) => d.contains).map((d) => ({ file: d.file, contains: String(d.contains) })));
    void window.api.lang.probe(dirs, names, checks).then((answer) => {
      if (!alive) return;
      const langs = new Set<string>();
      for (const pf of projectFiles) {
        const wanted = signs(pf);
        if (dirs.some((dir) => (answer.found?.[dir] ?? []).some((name) => wanted.includes(name)))) langs.add(pf.language);
      }
      projectLanguageCache.set(key, langs);
      setFound(langs);
    });
    return () => {
      alive = false;
    };
  }, [key, root, projectFiles]);
  return found;
}

/** Whether a folder is a project of any installed language: a build file in it or above it. */
export function useIsBuildProject(root: string, projectFiles: WorkbenchContributions['projectFiles'] | undefined): boolean {
  return useProjectLanguages(root, projectFiles ?? NO_PROJECT_FILES).size > 0;
}

/** The views on offer: the folder as it is, then each one an installed language adds — when it is that language's project. */
export function ExplorerViews({ panelId }: { panelId: string }) {
  const views = useStore((s) => s.extensions.workbench?.views ?? NO_VIEWS);
  const current = useStore((s) => asFilePanel(s.panels[panelId])?.explorerView ?? 'files');
  const patch = useStore((s) => s.patchPanel);
  const off = useStore((s) => s.settings.languagesOff);
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const projectFiles = useStore((s) => s.extensions.workbench?.projectFiles ?? NO_PROJECT_FILES);
  const languages = useProjectLanguages(root, projectFiles);
  // Only for a folder that is a project of that language, or sits inside one: a plain folder is just files.
  const live = views.filter((view) => !off.includes(view.language) && languages.has(view.language));
  useEffect(() => {
    if (current !== 'files' && !live.some((view) => view.id === current)) patch(panelId, { explorerView: 'files' });
  }, [current, live, panelId, patch]);
  if (!live.length) return null;
  return (
    <div className="files-views" role="tablist" aria-label="How to show this folder">
      {[{ id: 'files', title: 'Files' }, ...live].map((view) => (
        <button
          key={view.id}
          role="tab"
          aria-selected={current === view.id}
          className={`files-view-btn${current === view.id ? ' is-on' : ''}`}
          onClick={() => patch(panelId, { explorerView: view.id })}
        >
          <ViewGlyph id={view.id} />
          {view.title}
        </button>
      ))}
    </div>
  );
}

/** A small picture for each way of looking at the folder. */
function ViewGlyph({ id }: { id: string }) {
  const common = { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  if (id === 'files') return <svg {...common}><path d="M1.8 3.6h4.2l1.3 1.6h6.9v7.8H1.8z" /></svg>;
  if (id === 'packages') return <svg {...common}><path d="M1.8 3.6h4.2l1.3 1.6h6.9v7.8H1.8z" /><circle cx="8.6" cy="9.2" r="1.6" /></svg>;
  return <svg {...common}><path d="M8 1.6 14 4.8v6.4L8 14.4 2 11.2V4.8z" /><path d="M2 4.8 8 8l6-3.2M8 8v6.4" /></svg>;
}

/* --- the explorer's toolbar, for a view a language adds ------------------- */

export type ExplorerCommand = 'expandAll' | 'collapseAll' | 'locate';
const commandListeners = new Map<string, (command: ExplorerCommand) => void>();
/** Tell the view a files panel is showing to expand, collapse, or find the open file. */
export function explorerCommand(panelId: string, command: ExplorerCommand) {
  commandListeners.get(panelId)?.(command);
}

/* --- builds extensions ask for ------------------------------------------- */

export interface ContributedBuild {
  tool: 'maven' | 'gradle';
  root: string;
  dir?: string;
  goals: string[];
  extra?: string[];
  title?: string;
  /** The build's shape may have changed: read every project view again. */
  reload?: boolean;
}

/**
 * A build an extension proposed, run the way every build in the app is: the
 * words checked by `buildCommand`, in the terminal docked under the folder —
 * where IntelliJ's Build and Run windows are, and where somebody looks for it.
 */
export async function runContributedBuild(panelId: string, build: ContributedBuild, module?: string): Promise<string | null> {
  let run: { command: string; cwd: string; title: string };
  try {
    run = buildCommand({
      tool: build.tool === 'gradle' ? 'gradle' : 'maven',
      root: build.root,
      dir: build.dir,
      wrapper: false,
      goals: (build.goals ?? []).map(String),
      extra: (build.extra ?? []).map(String),
    });
  } catch (error) {
    return String((error as Error).message);
  }
  void run;
  // Checked above; run in the background, where its progress can be shown and it can be cancelled.
  const started = await window.api.tasks.start({
    tool: build.tool === 'gradle' ? 'gradle' : 'mvn',
    args: [...(build.goals ?? []), ...(build.extra ?? [])].map(String),
    cwd: build.dir ?? build.root,
    title: build.title ?? `${build.tool === 'gradle' ? 'gradle' : 'mvn'} ${(build.goals ?? []).join(' ')}`,
    reload: Boolean(build.reload),
  });
  if (!started.ok) return started.error ?? 'The build could not be started.';
  // Marked on the module it was asked for, green or red when it ends.
  if (started.task) rememberBuild(started.task.id, { panelId, module: module ?? build.dir ?? build.root });
  // In sight, as IntelliJ's Build window: its progress and errors at the foot of the folder.
  showBuild(panelId);
  return null;
}

/** A build an extension declared as data, resolved against the row it was asked on. */
export async function runDeclaredBuild(action: BuildAction, entry: DirEntry, panelId: string, title?: string): Promise<string | null> {
  const root = asFilePanel(useStore.getState().panels[panelId])?.root ?? null;
  const dir = entry.isDirectory ? entry.path : entry.path.slice(0, entry.path.lastIndexOf('/'));
  const read = async (file: string) => {
    const answer = await window.api.files.read(file).catch(() => null);
    return answer && 'text' in answer ? (answer as { text?: string }).text : undefined;
  };
  const file = action.build?.tool === 'gradle' ? 'build.gradle' : 'pom.xml';
  const resolved = resolveBuild(action, {
    dir,
    root,
    pom: await read(`${dir}/${file}`),
    rootPom: root ? await read(`${root}/${file}`) : undefined,
  });
  if ('error' in resolved) return resolved.error;
  return runContributedBuild(panelId, { ...resolved, title: title ?? resolved.title }, dir);
}

/** A line in the terminal docked under a files panel, opening it first when it is shut. */
export async function runInFilesTerminal(panelId: string, cwd: string, command: string): Promise<string | null> {
  const store = useStore.getState();
  let id = asFilePanel(store.panels[panelId])?.terminalId ?? null;
  if (!id) {
    await store.togglePanelTerminal(panelId);
    id = asFilePanel(useStore.getState().panels[panelId])?.terminalId ?? null;
  }
  if (!id) return 'The terminal could not be opened.';
  useStore.getState().runCommandIn(id, `cd ${shellQuote(cwd, 'The folder')} && ${command}`);
  return null;
}

/* --- menu entries extensions add ---------------------------------------- */

type MenuItem = WorkbenchContributions['menus'][number];

/** The entries that apply to this row: a folder pattern for folders, a file pattern for files. */
/** An entry's title with `{name}` made the row's: Run 'AgentMicroService'. */
export function menuTitle(item: MenuItem, entry: DirEntry): string {
  const name = (entry.path.split('/').pop() ?? entry.name).replace(/\.[^.]+$/, '');
  return item.title.replace(/\{name\}/g, name);
}

export function contributedMenu(workbench: WorkbenchContributions | undefined, entry: DirEntry): MenuItem[] {
  if (!workbench) return [];
  const off = useStore.getState().settings.languagesOff;
  const dir = entry.isDirectory ? entry.path : entry.path.slice(0, entry.path.lastIndexOf('/'));
  return workbench.menus.filter((item) => {
    if (item.language && (off.includes(item.language) || !languageById(item.language))) return false;
    if (item.when.badge) {
      if (entry.isDirectory || !(knownDescription(entry.path)?.badges ?? []).includes(item.when.badge)) return false;
    }
    if (item.when.marker) {
      // a module's entry: only on a folder that holds the file, once that is known
      if (!entry.isDirectory || !(knownMarkers(entry.path) ?? []).includes(item.when.marker)) return false;
    }
    if (item.when.file) {
      if (entry.isDirectory) return false;
      try {
        return new RegExp(item.when.file).test(entry.path);
      } catch {
        return false;
      }
    }
    if (item.when.folder) {
      try {
        return new RegExp(item.when.folder).test(dir);
      } catch {
        return false;
      }
    }
    return false;
  });
}

/**
 * Run an entry: ask the provider, then do what it answered — from a fixed
 * vocabulary, so an extension can propose a file or a folder or some text for
 * the clipboard, and the app is the one that does it, the same way it does
 * everything else in the tree.
 */
export async function runContributed(
  item: MenuItem,
  entry: DirEntry,
  panelId: string,
  name: string | null,
): Promise<string | null> {
  if (item.action?.service) {
    // A source file runs as the module it belongs to.
    const dir = entry.isDirectory ? entry.path : (moduleOf(entry.path) ?? entry.path.slice(0, entry.path.lastIndexOf('/')));
    if (item.action.service === 'open') return openServices(panelId);
    return runService(panelId, dir, { debug: item.action.service === 'debug' });
  }
  if (item.action?.build) return runDeclaredBuild(item.action, entry, panelId, menuTitle(item, entry));
  const rule = languageById(item.language) ?? languageFor(entry.path);
  if (!rule) return 'The extension that adds this is not on.';
  const store = useStore.getState();
  const root = asFilePanel(store.panels[panelId])?.root ?? '';
  const dir = entry.isDirectory ? entry.path : entry.path.slice(0, entry.path.lastIndexOf('/'));
  const settings = settingsFor(rule.from, store.extensions.workbench, store.settings.languageConfig);
  let text: string | undefined;
  if (!entry.isDirectory) {
    const read = await window.api.files.read(entry.path);
    text = 'text' in read ? (read as { text?: string }).text : undefined;
  }
  const nearby = await nearbyFiles(item.args.near, dir, root);
  // A module's build file, and the opened folder's, for an entry that is about the build.
  const readText = async (file: string) => {
    const read = await window.api.files.read(file).catch(() => null);
    return read && 'text' in read ? (read as { text?: string }).text : undefined;
  };
  const marker = item.when.marker ?? null;
  const buildFile = marker && entry.isDirectory ? await readText(`${entry.path}/${marker}`) : undefined;
  const rootBuildFile = marker && root ? await readText(`${root}/${marker}`) : undefined;
  let answer: {
    fileName?: string;
    text?: string;
    folder?: string;
    /** Several files at once — a component is a class, a template, styles and a spec — inside `folder` when it is given. */
    files?: Array<{ fileName: string; text: string }>;
    /** Which of `files` to open once they are written. */
    open?: string;
    clipboard?: string;
    error?: string;
    build?: ContributedBuild;
  } | null;
  try {
    answer = await clientFor(rule).request(item.command, {
      ...item.args,
      name,
      path: entry.path,
      dir,
      root,
      dirRelative: dir,
      text,
      nearby,
      buildFile,
      rootBuildFile,
      settings,
    });
  } catch (error) {
    return String((error as Error).message);
  }
  if (!answer) return 'The extension had nothing to do here.';
  if (answer.error) return answer.error;
  if (answer.build) return runContributedBuild(panelId, answer.build, dir);
  if (answer.clipboard !== undefined) {
    await navigator.clipboard.writeText(answer.clipboard);
    return null;
  }
  if (Array.isArray(answer.files) && answer.files.length) {
    let at = dir;
    for (const part of (answer.folder ?? '').split('/').filter(Boolean)) {
      if (part === '..' || part === '.') return 'The extension asked for a folder outside this one.';
      const problem = await store.createEntry(panelId, at, part, 'folder');
      if (problem && !/exists|already/i.test(problem)) return problem;
      at = `${at}/${part}`;
    }
    const files = answer.files.slice(0, 12).map((f) => ({ fileName: String(f.fileName ?? ''), text: String(f.text ?? '') }));
    // Nothing is written until every name is known to be free: half a component is worse than none.
    for (const file of files) {
      if (!file.fileName || /[/\\]/.test(file.fileName) || file.fileName.startsWith('.')) return `"${file.fileName}" is not a file name.`;
      const there = await window.api.lang.heads([{ path: `${at}/${file.fileName}` }]);
      if (there.files[0] && !there.files[0].error) return `${file.fileName} is already there.`;
    }
    let opened: string | null = null;
    for (const file of files) {
      const created = await window.api.files.create(at, file.fileName, 'file');
      if (!created.ok) return created.error ?? `${file.fileName} could not be created.`;
      const target = created.path ?? `${at}/${file.fileName}`;
      const written = await window.api.files.write(target, file.text, { force: true });
      if (!written.ok) return written.error ?? `${file.fileName} could not be written.`;
      if (file.fileName === (answer.open ?? files[0].fileName)) opened = target;
    }
    const state = useStore.getState();
    for (const folder of [dir, at]) {
      const panel = asFilePanel(useStore.getState().panels[panelId]);
      if (panel?.kind === 'files' && !panel.expanded.includes(folder)) state.toggleDir(panelId, folder);
      await state.loadDir(folder);
    }
    if (opened) await state.openFile(panelId, opened);
    return null;
  }
  if (answer.folder) {
    let at = dir;
    for (const part of answer.folder.split('/').filter(Boolean)) {
      const problem = await store.createEntry(panelId, at, part, 'folder');
      // already there is fine: go on into it
      if (problem && !/exists|already/i.test(problem)) return problem;
      at = `${at}/${part}`;
    }
    return null;
  }
  if (answer.fileName && answer.text !== undefined) {
    // Created empty, written, and only then opened: the editor opens on the template, not on nothing.
    const created = await window.api.files.create(dir, answer.fileName, 'file');
    if (!created.ok) return created.error ?? 'It could not be created.';
    const target = created.path ?? `${dir}/${answer.fileName}`;
    const written = await window.api.files.write(target, answer.text, { force: true });
    if (!written.ok) return written.error ?? 'It could not be written.';
    const panel = asFilePanel(useStore.getState().panels[panelId]);
    if (panel?.kind === 'files' && !panel.expanded.includes(dir)) useStore.getState().toggleDir(panelId, dir);
    await useStore.getState().loadDir(dir);
    await useStore.getState().openFile(panelId, target);
    return null;
  }
  return null;
}

/**
 * The files a menu entry asked to see, nearest first: `near: ["angular.json"]`
 * finds the closest one in the folder or above it, up to the panel's root —
 * how a "New Component" knows the project's prefix, style language and
 * whether it is standalone, without the provider touching the disk.
 */
async function nearbyFiles(near: unknown, dir: string, root: string): Promise<Record<string, { path: string; text: string }>> {
  const names = (Array.isArray(near) ? near : []).map(String).filter((n) => n && !n.includes('/')).slice(0, 8);
  const out: Record<string, { path: string; text: string }> = {};
  if (!names.length) return out;
  const dirs: string[] = [];
  for (let at = dir; at && dirs.length < 16; at = at.slice(0, at.lastIndexOf('/'))) {
    dirs.push(at);
    if (at === root || !at.includes('/')) break;
  }
  const answer = await window.api.lang.heads(dirs.flatMap((d) => names.map((n) => ({ path: `${d}/${n}` })))).catch(() => null);
  for (const d of dirs) {
    for (const n of names) {
      if (out[n]) continue;
      const file = answer?.files.find((f) => f.path === `${d}/${n}` && !f.error && f.text !== undefined);
      if (file) out[n] = { path: file.path, text: file.text ?? '' };
    }
  }
  return out;
}

export { iconById };

/* --- "Load Maven changes": the button over a build file ------------------- */

/** What each build file said when it was last loaded, so the button shows only when it says something new. */
const lastLoaded = new Map<string, string>();

/**
 * A small button over a build file the way IntelliJ draws one over a pom.xml:
 * there once the file has changed since it was last loaded, gone again once it
 * is loaded. Which files have one, and what loading means, is the extension's.
 */
export function SyncButton({ panelId, path }: { panelId: string; path: string }) {
  const sync = useStore((s) => s.extensions.workbench?.sync);
  const buffer = useStore((s) => s.buffers[path]);
  const saveBuffer = useStore((s) => s.saveBuffer);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const name = (path.split('/').pop() ?? '').toLowerCase();
  const rule = sync?.find((candidate) => candidate.files.includes(name) && (candidate.action || languageById(candidate.language)));
  const text = buffer?.text ?? '';
  // The first look at a file counts as loaded: the project was read with it as it is.
  useEffect(() => {
    if (buffer && !buffer.loading && !lastLoaded.has(path)) lastLoaded.set(path, buffer.savedText);
  }, [buffer, path]);
  if (!rule || !buffer || buffer.loading) return null;
  const changed = lastLoaded.has(path) && lastLoaded.get(path) !== text;
  if (!changed && !busy) return null;
  const load = async () => {
    setBusy(true);
    setProblem(null);
    if (buffer.text !== buffer.savedText) await saveBuffer(path);
    const dir = path.slice(0, path.lastIndexOf('/'));
    const item = {
      id: `${rule.from}.sync`,
      title: rule.title,
      group: '',
      icon: null,
      command: rule.command,
      action: rule.action ?? null,
      language: rule.language,
      args: rule.args,
      ask: null,
      when: { folder: null, file: null, marker: name },
      from: rule.from,
    };
    const answer = await runContributed(item, { name: dir.split('/').pop() ?? dir, path: dir, isDirectory: true, noise: false } as DirEntry, panelId, null);
    if (answer) setProblem(answer);
    else lastLoaded.set(path, useStore.getState().buffers[path]?.savedText ?? text);
    // the project views read the build again
    useProjectEpoch.getState().bump();
    setBusy(false);
  };
  return (
    <div className="sync-float">
      <button className={`sync-float-btn${busy ? ' is-busy' : ''}`} title={rule.title} onClick={() => void load()} disabled={busy}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M13 8a5 5 0 0 1-8.6 3.5M3 8a5 5 0 0 1 8.6-3.5" />
          <path d="M11.8 1.8v2.9H8.9M4.2 14.2v-2.9h2.9" />
        </svg>
        <span>{busy ? 'Loading…' : rule.title}</span>
      </button>
      {!busy && (
        <button className="sync-float-close" aria-label="Not now" title="Not now" onClick={() => lastLoaded.set(path, text)}>
          ×
        </button>
      )}
      {problem && <span className="sync-float-problem">{problem}</span>}
    </div>
  );
}

/**
 * The explorer's full menu for a row (New, Cut, Copy, Refactor, Git, Diagrams…),
 * handed over by the Files panel so a language's views (Packages, Project) offer
 * the same one, as IntelliJ's Project window does.
 */
type FullEntryMenu = (props: { panelId: string; entry: DirEntry; at: { x: number; y: number }; onClose(): void; onProblem(text: string): void }) => React.ReactElement | null;
let fullEntryMenu: FullEntryMenu | null = null;
export function registerEntryMenu(menu: FullEntryMenu) {
  fullEntryMenu = menu;
}

/** The menu on a row of a view a language adds: open it, and what the extensions offer there. */
function NodeMenu({ panelId, node, at, onClose, onProblem }: { panelId: string; node: ViewNode; at: { x: number; y: number }; onClose(): void; onProblem(text: string): void }) {
  const Full = fullEntryMenu;
  if (Full && node.path) {
    const isDirectory = Boolean(node.isDirectory || node.children);
    const name = node.path.split('/').pop() ?? node.label;
    return <Full panelId={panelId} entry={{ name, path: node.path, isDirectory, noise: false } as DirEntry} at={at} onClose={onClose} onProblem={onProblem} />;
  }
  return <ShortNodeMenu panelId={panelId} node={node} at={at} onClose={onClose} onProblem={onProblem} />;
}

function ShortNodeMenu({ panelId, node, at, onClose, onProblem }: { panelId: string; node: ViewNode; at: { x: number; y: number }; onClose(): void; onProblem(text: string): void }) {
  const workbench = useStore((s) => s.extensions.workbench);
  const openFile = useStore((s) => s.openFile);
  const setPanelRoot = useStore((s) => s.setPanelRoot);
  const [asking, setAsking] = useState<ReturnType<typeof contributedMenu>[number] | null>(null);
  const [name, setName] = useState('');
  const isDir = Boolean(node.isDirectory || node.children);
  const entry = { name: node.label, path: node.path ?? '', isDirectory: isDir, noise: false } as DirEntry;
  const items = contributedMenu(workbench, entry);
  const run = (item: (typeof items)[number], value: string | null) => {
    onClose();
    void runContributed(item, entry, panelId, value).then((problem) => problem && onProblem(problem));
  };
  return (
    <Popover anchorPoint={at} onClose={onClose}>
      {asking ? (
        <div className="ask-name">
          <div className="menu-heading"><span>{asking.ask ?? 'Name'}</span></div>
          <input
            autoFocus
            className="files-rename"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && name.trim()) run(asking, name.trim());
              if (event.key === 'Escape') onClose();
            }}
          />
        </div>
      ) : (
        <>
          <div className="menu-heading"><span>{node.label}</span></div>
          {isDir ? (
            <button className="menu-item" onClick={() => (onClose(), node.path && setPanelRoot(panelId, node.path))}>
              <span>Open this folder here</span>
            </button>
          ) : (
            <button className="menu-item" onClick={() => (onClose(), node.path && void openFile(panelId, node.path))}>
              <span>Open</span>
            </button>
          )}
          <ContributedSections items={items} entry={entry} workbench={workbench} onPick={(item) => (item.ask ? setAsking(item) : run(item, null))} />
        </>
      )}
    </Popover>
  );
}

/* --- the extensions' part of a menu ---------------------------------------- */

/** Sections in the order an IDE puts them: what runs first, the module, then the rest. */
const SECTION_ORDER = ['Run', 'Module', 'Java'];
/** Sections shown folded, as a submenu row: they are long, and rarely the thing looked for. */
const FOLDED_SECTIONS = ['New', 'Maven'];

/**
 * What installed extensions add to a row's menu: Run and Debug first, the
 * module's builds, and New › and Maven › folded into rows that open in place.
 */
export function ContributedSections({
  items,
  entry,
  workbench,
  onPick,
}: {
  items: MenuItem[];
  entry: DirEntry;
  workbench: WorkbenchContributions | undefined;
  onPick(item: MenuItem): void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const groups = [...new Set(items.map((item) => item.group || 'More'))].sort((a, b) => {
    const rank = (g: string) => (SECTION_ORDER.includes(g) ? SECTION_ORDER.indexOf(g) : FOLDED_SECTIONS.includes(g) ? 10 : 5);
    return rank(a) - rank(b);
  });
  const iconFor = (item: MenuItem) => (item.icon && workbench?.icons[item.icon] ? <CodeIcon spec={workbench.icons[item.icon]} size={14} /> : null);
  const row = (item: MenuItem) => <MkItem key={item.id} icon={iconFor(item)} label={menuTitle(item, entry)} onClick={() => onPick(item)} />;
  void open;
  void setOpen;
  return (
    <>
      {groups.map((group, i) => {
        const inGroup = items.filter((item) => (item.group || 'More') === group);
        if (FOLDED_SECTIONS.includes(group)) {
          return (
            <MkSub key={group} icon={group === 'Maven' && workbench?.icons.maven ? <CodeIcon spec={workbench.icons.maven} size={14} /> : iconFor(inGroup[0])} label={group}>
              {inGroup.map(row)}
            </MkSub>
          );
        }
        return (
          <div key={group} style={{ display: 'contents' }}>
            {i > 0 && !FOLDED_SECTIONS.includes(groups[i - 1]) && <MkSep />}
            {inGroup.map(row)}
          </div>
        );
      })}
    </>
  );
}
