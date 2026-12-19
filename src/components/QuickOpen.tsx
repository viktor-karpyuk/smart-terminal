import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { asFilePanel, useStore } from '../state/store';
import { frontFilesPanel } from '../lib/fileActions';
import { revealLine } from '../lib/editorReveal';
import { openProjectStructure } from '../lib/projectStructure';
import { FileIcon } from '../lib/fileIcons';
import { askToPush } from './PushDialog';

/**
 * One box for getting anywhere: a file by name, a command, a line, a symbol, a
 * piece of text — the prefix says which, as in VS Code (`>` commands, `:` line,
 * `@` symbol, `%` text), and plain typing finds files.
 *
 * ⌘P opens it for files, ⇧⌘P for commands, and the search pill in the title
 * bar opens it for whoever reaches for the mouse. Commands are the app's own
 * menu, the tool windows of the folder in front (Git, Services, Database…) and
 * every extension's views, so opening a "component" is a few letters away.
 */

type Mode = 'files' | 'commands' | 'line' | 'symbols' | 'text';

const PREFIX: Record<string, Mode> = { '>': 'commands', ':': 'line', '@': 'symbols', '%': 'text' };

const useQuick = create<{ open: boolean; seed: string; show(seed?: string): void; hide(): void }>((set) => ({
  open: false,
  seed: '',
  show: (seed = '') => set({ open: true, seed }),
  hide: () => set({ open: false }),
}));

/** Open the box, optionally already in a mode (`'>'` for commands). */
export function openQuickOpen(seed = '') {
  useQuick.getState().show(seed);
}

// ---- recently opened files --------------------------------------------------

const RECENT_KEY = 'st.quickOpen.recent';
const RECENT_MAX = 30;

interface Recent {
  path: string;
  root: string;
}

function readRecent(): Recent[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list.filter((one) => one && typeof one.path === 'string' && typeof one.root === 'string') : [];
  } catch {
    return [];
  }
}

function noteRecent(entry: Recent) {
  const list = [entry, ...readRecent().filter((one) => one.path !== entry.path)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    /* a full storage is no reason to stop opening files */
  }
}

/** Every file brought to the front of a folder becomes the most recent. Call once. */
export function trackRecentFiles(): () => void {
  const seen = new Map<string, string | null>();
  return useStore.subscribe((state) => {
    for (const [id, panel] of Object.entries(state.panels)) {
      const files = asFilePanel(panel);
      if (!files) continue;
      const active = files.active ?? null;
      if (seen.get(id) === active) continue;
      seen.set(id, active);
      if (active && active.startsWith('/') && active.startsWith(files.root)) noteRecent({ path: active, root: files.root });
    }
  });
}

// ---- what is in front -------------------------------------------------------

function front(): { panelId: string | null; root: string | null; file: string | null } {
  const panelId = frontFilesPanel();
  const files = panelId ? asFilePanel(useStore.getState().panels[panelId]) : null;
  const file = files?.active && files.active.startsWith('/') ? files.active : null;
  return { panelId, root: files?.root ?? null, file };
}

const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const relative = (root: string | null, p: string) => (root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);
const dirOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

/** Letters of the query in order, with a bonus for the start of the name and of words. -1 when they are not all there. */
function fuzzy(text: string, query: string): number {
  const t = text.toLowerCase();
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return 0;
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct * 2 - t.length * 0.1 + (direct === 0 ? 200 : 0);
  let at = 0;
  let score = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, at);
    if (found < 0) return -1;
    score += found === at ? 6 : 1;
    if (found === 0 || /[\s/_\-.]/.test(t[found - 1] ?? '') || (text[found] >= 'A' && text[found] <= 'Z')) score += 8;
    at = found + 1;
  }
  return score - t.length * 0.05;
}

// ---- items ------------------------------------------------------------------

interface Item {
  key: string;
  label: string;
  detail?: string;
  keys?: string;
  icon?: React.ReactNode;
  section?: string;
  /** Runs it; true keeps the box open (a mode switch). */
  run(): boolean | void;
}

const glyph = (d: string) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
const ICONS = {
  file: glyph('M4 1.8h5.2L12.5 5v9.2H4zM9 1.8V5h3.5'),
  command: glyph('M5 5 8 8l-3 3M9 11h3'),
  line: glyph('M3 4h10M3 8h10M3 12h6'),
  symbol: glyph('M5.5 2.5C4 2.5 4 4 4 5.5S3 8 2.5 8C3 8 4 8.5 4 10.5S4 13.5 5.5 13.5M10.5 2.5C12 2.5 12 4 12 5.5S13 8 13.5 8C13 8 12 8.5 12 10.5S12 13.5 10.5 13.5'),
  text: glyph('M2.5 3.5h11M8 3.5v9M5.5 12.5h5'),
  tool: glyph('M2.5 3h11v10h-11zM2.5 6h11'),
  view: glyph('M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z'),
  git: glyph('M5 3.5a1.5 1.5 0 1 1 0 .01M5 12.5a1.5 1.5 0 1 1 0 .01M11 6.5a1.5 1.5 0 1 1 0 .01M5 5v6M11 8c0 2-3 2.5-6 3'),
};

/** The app's own menu, with the keys it answers to. Run through the same handler the menu uses. */
const MENU: Array<[string, string, string?]> = [
  ['new-claude', 'New Claude Session', '⌘T'],
  ['new-shell', 'New Shell', '⇧⌘T'],
  ['duplicate', 'Duplicate Session', '⇧⌘K'],
  ['rename', 'Rename Session…', '⌘E'],
  ['restart', 'Restart Session', '⌘R'],
  ['close', 'Close Session', '⌘W'],
  ['reopen-closed', 'Reopen Closed Session', '⌥⌘T'],
  ['save', 'Save', '⌘S'],
  ['history', 'History…', '⌘Y'],
  ['groups', 'Find a Group…', '⇧⌘G'],
  ['split-right', 'Split Right', '⌘D'],
  ['split-down', 'Split Down', '⇧⌘D'],
  ['even-splits', 'Even Out Splits', '⌥⌘0'],
  ['toggle-zoom', 'Maximize Pane', '⌥⌘↩'],
  ['close-pane', 'Close Pane', '⌥⌘W'],
  ['minimize-pane', 'Set Section Aside', '⌥⌘M'],
  ['toggle-sidebar', 'Toggle Sidebar', '⌘B'],
  ['appearance', 'Settings…', '⇧⌘,'],
  ['profiles', 'Accounts…', '⌘,'],
  ['usage', 'Usage Limits…', '⌘U'],
  ['housekeeping', 'Open Housekeeping', '⇧⌘H'],
  ['updates', 'Check for Updates…'],
];

function commandItems(onAction: (id: string) => void): Item[] {
  const items: Item[] = [];
  const { panelId, root } = front();

  // The folder's tool windows, as its stripe shows them: pressing the button is what opening one means.
  if (panelId) {
    const rail = document.querySelectorAll<HTMLButtonElement>(`[data-stripe-for="${CSS.escape(panelId)}"] button`);
    const seen = new Set<string>();
    rail.forEach((button) => {
      const name = (button.getAttribute('aria-label') || button.title || button.textContent || '').trim().replace(/\s*\(.*\)$/, '');
      // "More tool windows" is the rail's overflow button, not a window.
      if (!name || seen.has(name) || /^more\b/i.test(name)) return;
      seen.add(name);
      items.push({ key: `tool:${name}`, label: `Open ${name}`, detail: 'tool window', icon: ICONS.tool, section: 'Tool windows', run: () => button.click() });
    });
  }

  // Every extension's views: Code Reviewer, Kubernetes, Docker, Jenkins, Databases…
  const state = useStore.getState();
  for (const view of state.extensions?.panels ?? []) {
    const title = view.title || view.id;
    items.push({ key: `view:${view.id}`, label: `Open ${title}`, detail: 'extension', icon: ICONS.view, section: 'Views', run: () => state.launchExtensionView(view.id) });
  }

  if (root) {
    items.push({ key: 'git:push', label: 'Git: Push…', detail: base(root), icon: ICONS.git, section: 'Git', run: () => askToPush(root) });
    items.push({ key: 'git:fetch', label: 'Git: Fetch', detail: base(root), icon: ICONS.git, section: 'Git', run: () => void state.gitDo(root, 'fetch', {}, 'Fetching') });
    items.push({ key: 'git:pull', label: 'Git: Update from origin', detail: base(root), icon: ICONS.git, section: 'Git', run: () => void state.gitDo(root, 'pull', {}, 'Updating') });
    items.push({ key: 'structure', label: 'Project Structure…', detail: base(root), keys: '⌘;', icon: ICONS.command, section: 'App', run: () => openProjectStructure(root) });
  }
  for (const [id, label, keys] of MENU) items.push({ key: `menu:${id}`, label, keys, icon: ICONS.command, section: 'App', run: () => onAction(id) });
  return items;
}

/** Classes, methods, functions, headings, top-level keys: enough of an outline to jump by name, for any language. */
function symbolsOf(text: string, file: string): Array<{ name: string; kind: string; line: number }> {
  const out: Array<{ name: string; kind: string; line: number }> = [];
  const lines = text.split('\n');
  const ext = file.slice(file.lastIndexOf('.') + 1).toLowerCase();
  const rules: Array<[RegExp, string]> =
    ext === 'md'
      ? [[/^(#{1,6})\s+(.+)$/, 'heading']]
      : ext === 'yml' || ext === 'yaml'
        ? [[/^([A-Za-z_][\w.-]*):/, 'key']]
        : [
            [/^\s*(?:export\s+)?(?:public\s+|private\s+|protected\s+)?(?:abstract\s+|final\s+|static\s+|sealed\s+)*(class|interface|enum|record|struct|trait|object)\s+([A-Za-z_$][\w$]*)/, 'type'],
            [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, 'function'],
            [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, 'function'],
            [/^\s*def\s+([A-Za-z_]\w*)/, 'function'],
            [/^\s*(?:public|private|protected|internal)?\s*(?:static\s+|final\s+|abstract\s+|synchronized\s+|override\s+|async\s+)*(?:[\w<>[\],.? ]+\s+)?([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?:throws\s+[\w.,\s]+)?\s*\{\s*$/, 'method'],
          ];
  lines.forEach((line, index) => {
    for (const [rule, kind] of rules) {
      const match = rule.exec(line);
      if (!match) continue;
      const name = kind === 'type' ? match[2] : kind === 'heading' ? match[2] : match[1];
      if (!name || /^(if|for|while|switch|catch|return|new|else)$/.test(name)) continue;
      out.push({ name, kind: kind === 'type' ? match[1] : kind, line: index + 1 });
      break;
    }
  });
  return out;
}

// ---- the box ----------------------------------------------------------------

export function QuickOpen({ onAction }: { onAction(id: string): void }) {
  const open = useQuick((s) => s.open);
  const seed = useQuick((s) => s.seed);
  const hide = useQuick((s) => s.hide);

  // ⌘P files, ⇧⌘P commands — anywhere in the window, terminals and editors included.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'p') return;
      event.preventDefault();
      event.stopPropagation();
      const state = useQuick.getState();
      if (state.open && !event.shiftKey) state.hide();
      else state.show(event.shiftKey ? '>' : '');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  useEffect(() => trackRecentFiles(), []);

  if (!open) return null;
  return <QuickOpenBox seed={seed} onClose={hide} onAction={onAction} />;
}

function QuickOpenBox({ seed, onClose, onAction }: { seed: string; onClose(): void; onAction(id: string): void }) {
  const [query, setQuery] = useState(seed);
  const [index, setIndex] = useState(0);
  const [found, setFound] = useState<Item[] | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const where = useMemo(() => front(), []);
  const commands = useMemo(() => commandItems((id) => onAction(id)), [onAction]);
  const treeStyle = useStore((s) => s.settings.fileIcons);

  const mode: Mode = PREFIX[query[0]] ?? 'files';
  const text = mode === 'files' ? query.trim() : query.slice(1).trim();

  useEffect(() => {
    inputRef.current?.focus();
    const at = seed.length;
    inputRef.current?.setSelectionRange(at, at);
  }, [seed]);

  const openFile = (root: string, path: string, line?: number, column?: number) => {
    useStore.getState().revealFile(root, path);
    if (line) revealLine(path, line, column ?? null);
  };

  // Files by name under the folder in front, and text across it: asked of the main process, a moment after typing stops.
  useEffect(() => {
    setFound(null);
    if (!where.root || !text || (mode !== 'files' && mode !== 'text')) return;
    const root = where.root;
    let alive = true;
    const timer = window.setTimeout(async () => {
      setBusy(true);
      if (mode === 'files') {
        const result = (await window.api.files.find(root, text)) as { ok?: boolean; results?: Array<{ name: string; path: string; relative: string; dir: string; isDirectory: boolean }> };
        if (!alive) return;
        const files = (result.results ?? []).filter((one) => !one.isDirectory && !/(^|\/)(node_modules|\.git|target|dist|build)\//.test(one.relative)).slice(0, 80);
        setFound(files.map((one) => ({ key: one.path, label: one.name, detail: one.dir, icon: <FileIcon name={one.name} isDirectory={false} style={treeStyle} size={14} />, run: () => openFile(root, one.path) })));
      } else {
        const result = (await window.api.files.search(root, { query: text })) as { ok?: boolean; files?: Array<{ path: string; relative: string; matches: Array<{ line: number; column: number; text: string }> }> };
        if (!alive) return;
        const items: Item[] = [];
        for (const file of result.files ?? []) {
          for (const match of file.matches.slice(0, 5)) {
            items.push({ key: `${file.path}:${match.line}`, label: match.text.trim().slice(0, 140), detail: `${file.relative}:${match.line}`, icon: <FileIcon name={base(file.path)} isDirectory={false} style={treeStyle} size={14} />, run: () => openFile(root, file.path, match.line, match.column) });
            if (items.length >= 120) break;
          }
          if (items.length >= 120) break;
        }
        setFound(items);
      }
      setBusy(false);
    }, mode === 'text' ? 220 : 90);
    return () => {
      alive = false;
      clearTimeout(timer);
      setBusy(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, text, where.root]);

  const items: Item[] = useMemo(() => {
    if (mode === 'commands') {
      return commands
        .map((item) => ({ item, score: text ? fuzzy(`${item.label} ${item.detail ?? ''}`, text) : 0 }))
        .filter((one) => one.score >= 0)
        .sort((a, b) => (text ? b.score - a.score : 0))
        .map((one) => one.item);
    }
    if (mode === 'line') {
      if (!where.file) return [{ key: 'none', label: 'Open a file first, then type a line number', run: () => true }];
      const total = useStore.getState().buffers[where.file]?.text.split('\n').length ?? null;
      const [lineText, colText] = text.split(/[:,]/);
      const line = Number(lineText);
      const column = Number(colText) || undefined;
      if (!lineText || !Number.isFinite(line) || line < 1) return [{ key: 'hint', label: `Type a line number${total ? ` between 1 and ${total}` : ''}`, detail: base(where.file), icon: ICONS.line, run: () => true }];
      return [{ key: 'go', label: `Go to line ${line}${column ? `, column ${column}` : ''}`, detail: base(where.file), icon: ICONS.line, run: () => openFile(where.root ?? '', where.file!, Math.min(line, total ?? line), column) }];
    }
    if (mode === 'symbols') {
      if (!where.file) return [{ key: 'none', label: 'Open a file first, then type a symbol', run: () => true }];
      const source = useStore.getState().buffers[where.file]?.text ?? '';
      return symbolsOf(source, where.file)
        .map((one) => ({ one, score: text ? fuzzy(one.name, text) : 0 }))
        .filter((x) => x.score >= 0)
        .sort((a, b) => (text ? b.score - a.score : a.one.line - b.one.line))
        .slice(0, 200)
        .map(({ one }) => ({ key: `${one.line}:${one.name}`, label: one.name, detail: `${one.kind} · line ${one.line}`, icon: ICONS.symbol, run: () => openFile(where.root ?? '', where.file!, one.line) }));
    }
    if (mode === 'text') {
      if (!where.root) return [{ key: 'none', label: 'Open a folder first', run: () => true }];
      if (!text) return [{ key: 'hint', label: `Type text to find in ${base(where.root)}`, icon: ICONS.text, run: () => true }];
      return found ?? [];
    }
    // Files: with nothing typed, the ways in and what was opened lately; typed, recent matches first, then the folder's.
    const recent = readRecent().filter((one) => one.path !== where.file);
    const recentItems = recent
      .map((one) => ({ one, score: text ? fuzzy(base(one.path), text) : 0 }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => (text ? b.score - a.score : 0))
      .slice(0, text ? 8 : 15)
      .map(({ one }) => ({ key: `recent:${one.path}`, label: base(one.path), detail: dirOf(relative(one.root, one.path)) || base(one.root), icon: <FileIcon name={base(one.path)} isDirectory={false} style={treeStyle} size={14} />, section: 'recently opened', run: () => openFile(one.root, one.path) }));
    if (!text) {
      const modes: Item[] = [
        { key: 'm:files', label: 'Go to File', keys: '⌘P', icon: ICONS.file, section: 'modes', run: () => true },
        { key: 'm:commands', label: 'Show and Run Commands', detail: '>', keys: '⇧⌘P', icon: ICONS.command, section: 'modes', run: () => (setQuery('>'), true) },
        { key: 'm:text', label: 'Search for Text', detail: '%', icon: ICONS.text, section: 'modes', run: () => (setQuery('%'), true) },
        { key: 'm:line', label: 'Go to Line', detail: ':', icon: ICONS.line, section: 'modes', run: () => (setQuery(':'), true) },
        { key: 'm:symbols', label: 'Go to Symbol in Editor', detail: '@', icon: ICONS.symbol, section: 'modes', run: () => (setQuery('@'), true) },
      ];
      return [...modes, ...recentItems];
    }
    const seen = new Set(recentItems.map((one) => one.key.slice(7)));
    return [...recentItems, ...(found ?? []).filter((one) => !seen.has(one.key))];
  }, [mode, text, found, commands, where]);

  useEffect(() => setIndex(0), [query, found]);
  useEffect(() => {
    listRef.current?.querySelector('.qo-item.is-on')?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const runItem = (item: Item | undefined) => {
    if (!item) return;
    const keep = item.run();
    if (keep !== true) onClose();
    else inputRef.current?.focus();
  };

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setIndex((i) => Math.min(items.length - 1, i + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      runItem(items[index]);
    }
  };

  const placeholder = where.root ? `Search files in ${base(where.root)} — > commands, : line, @ symbol, % text` : 'Type > for commands — open a folder to find files';
  let lastSection: string | undefined;

  return (
    <div className="qo-backdrop" onMouseDown={onClose}>
      <div className="qo" role="dialog" aria-label="Quick open" onMouseDown={(event) => event.stopPropagation()}>
        <div className="qo-input">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
            <circle cx="6.2" cy="6.2" r="3.9" />
            <path d="M9.2 9.2L12 12" />
          </svg>
          <input ref={inputRef} value={query} placeholder={placeholder} spellCheck={false} onChange={(event) => setQuery(event.target.value)} onKeyDown={onKey} aria-label="Search" />
          {busy && <span className="qo-busy" />}
        </div>
        <div className="qo-list" ref={listRef} role="listbox">
          {items.map((item, i) => {
            const header = item.section && item.section !== lastSection ? item.section : null;
            lastSection = item.section;
            return (
              <div key={item.key}>
                {header && i > 0 && <div className="qo-sep" />}
                <button
                  className={`qo-item${i === index ? ' is-on' : ''}`}
                  role="option"
                  aria-selected={i === index}
                  onMouseMove={() => i !== index && setIndex(i)}
                  onClick={() => runItem(item)}
                >
                  <span className="qo-icon">{item.icon}</span>
                  <span className="qo-label">{item.label}</span>
                  {item.detail && <span className="qo-detail">{item.detail}</span>}
                  <span className="qo-spacer" />
                  {header && <span className="qo-section">{header}</span>}
                  {item.keys && <kbd className="qo-keys">{item.keys}</kbd>}
                </button>
              </div>
            );
          })}
          {!items.length && <div className="qo-empty">{busy ? 'Looking…' : text ? 'Nothing matches.' : ''}</div>}
        </div>
      </div>
    </div>
  );
}
