import { useEffect, useMemo, useRef, useState } from 'react';
import { asFilePanel, useStore } from '../state/store';
import { allLeaves } from '../state/layout';
import { FileIcon } from '../lib/fileIcons';
import { CodeIcon, badgeOverlay } from './CodeIcon';
import { describedLook, ruleLook } from '../lib/languages/explorer';
import { knownDescription } from '../lib/languages/explorer';
import { useAnalysis, type OutlineSymbol } from '../lib/languages/analysisStore';
import { languageRules } from '../lib/languages/host';
import { revealLine } from '../lib/editorReveal';
import { SymbolIcon } from './LanguageViews';

/**
 * Search Everywhere: one box for every file, every class and every symbol of
 * the folder in front of you, the way IntelliJ's double Shift and Eclipse's
 * Open Type / Open Resource work.
 *
 *   ⇧⇧        everything
 *   ⌘O        classes — by name or by their capitals: `PMS` finds ProjectsMicroService
 *   ⇧⌘O       files
 *   ⌥⌘O       symbols of the open files
 *
 * The folder is walked once (bounded, off the UI thread) and kept for a minute;
 * matching is done here, as you type, with no round trip per key.
 */

type Tab = 'all' | 'classes' | 'files' | 'symbols';
type Hit = {
  kind: 'class' | 'file' | 'symbol';
  label: string;
  detail: string;
  path: string;
  score: number;
  ranges: Array<[number, number]>;
  symbol?: OutlineSymbol & { line?: number };
};

const index = new Map<string, { at: number; files: string[] }>();
const INDEX_TTL = 60_000;

async function filesOf(root: string): Promise<string[]> {
  const held = index.get(root);
  if (held && Date.now() - held.at < INDEX_TTL) return held.files;
  const extensions = [...new Set(['java', 'kt', 'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'xml', 'yml', 'yaml', 'json', 'properties', 'md', 'sql', 'gradle', 'kts', 'sh', 'html', 'css', 'scss', 'txt', 'toml', 'env', 'conf', 'dockerfile', ...languageRules().flatMap((rule) => rule.extensions)])];
  const walked = await window.api.lang.walk(root, { extensions, names: ['Dockerfile', 'Makefile', 'pom.xml', 'mvnw', 'gradlew', 'README', 'LICENSE'] });
  const files = walked.ok ? walked.files : [];
  index.set(root, { at: Date.now(), files });
  return files;
}

/**
 * How well a name matches what was typed: a prefix beats a word start beats
 * capitals (CamelHumps) beats a run of letters anywhere. Null when it does not.
 */
export function matchName(name: string, query: string): { score: number; ranges: Array<[number, number]> } | null {
  if (!query) return { score: 1, ranges: [] };
  const lower = name.toLowerCase();
  const q = query.toLowerCase();
  if (lower.startsWith(q)) return { score: 1000 - name.length, ranges: [[0, q.length]] };
  const at = lower.indexOf(q);
  // CamelHumps: every typed capital is the start of a hump, in order.
  if (/[A-Z]/.test(query) || query.length <= 4) {
    const humps: number[] = [];
    for (let i = 0; i < name.length; i += 1) if (i === 0 || /[A-Z]/.test(name[i]) || /[_\-.]/.test(name[i - 1])) humps.push(i);
    const ranges: Array<[number, number]> = [];
    let qi = 0;
    for (const h of humps) {
      if (qi >= q.length) break;
      let n = 0;
      while (qi < q.length && h + n < name.length && lower[h + n] === q[qi] && (n === 0 || !/[A-Z]/.test(name[h + n]))) {
        n += 1;
        qi += 1;
      }
      if (n) ranges.push([h, h + n]);
    }
    if (qi === q.length) return { score: 700 - name.length + (at === 0 ? 50 : 0), ranges };
  }
  if (at >= 0) return { score: 400 - at - name.length, ranges: [[at, at + q.length]] };
  // Letters in order, anywhere.
  const ranges: Array<[number, number]> = [];
  let qi = 0;
  for (let i = 0; i < lower.length && qi < q.length; i += 1) {
    if (lower[i] === q[qi]) {
      ranges.push([i, i + 1]);
      qi += 1;
    }
  }
  return qi === q.length ? { score: 100 - name.length - ranges.length, ranges } : null;
}

function Highlighted({ text, ranges }: { text: string; ranges: Array<[number, number]> }) {
  if (!ranges.length) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([from, to], i) => {
    if (from > at) out.push(text.slice(at, from));
    out.push(<mark key={i}>{text.slice(from, to)}</mark>);
    at = to;
  });
  out.push(text.slice(at));
  return <>{out}</>;
}

/** The files panel in front: the one in the active pane, or the first there is. */
export function activeFilesPanel(): string | null {
  const state = useStore.getState();
  const leaves = allLeaves(state.layout);
  const active = leaves.find((leaf) => leaf.id === state.activeLeafId);
  const first = [active, ...leaves].flatMap((leaf) => (leaf ? [leaf.active, ...leaf.tabs] : []));
  for (const id of first) if (id && asFilePanel(state.panels[id])?.root) return id;
  return null;
}

export function SearchEverywhere() {
  const [open, setOpen] = useState<Tab | null>(null);
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<string[]>([]);
  const [picked, setPicked] = useState(0);
  const [panelId, setPanelId] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const workbench = useStore((s) => s.extensions.workbench);
  const analyses = useAnalysis((s) => s.files);
  const root = useStore((s) => (panelId ? asFilePanel(s.panels[panelId])?.root ?? null : null));

  // The keys: double Shift, ⌘O, ⇧⌘O, ⌥⌘O.
  useEffect(() => {
    let lastShift = 0;
    const mac = navigator.platform.toLowerCase().includes('mac');
    const onKey = (event: KeyboardEvent) => {
      // A terminal keeps its keys: Ctrl+O and a double Shift mean something to the program running there.
      if (event.target instanceof Element && event.target.closest('.xterm')) {
        lastShift = 0;
        return;
      }
      const mod = mac ? event.metaKey : event.ctrlKey;
      let tab: Tab | null = null;
      if (event.key === 'Shift' && !event.repeat && !mod && !event.altKey) {
        const now = Date.now();
        if (now - lastShift < 350) tab = 'all';
        lastShift = now;
      } else if (mod && event.code === 'KeyO') {
        tab = event.altKey ? 'symbols' : event.shiftKey ? 'files' : 'classes';
      } else {
        lastShift = 0;
      }
      if (!tab) return;
      const id = activeFilesPanel();
      if (!id) return;
      event.preventDefault();
      setPanelId(id);
      setOpen(tab);
      setPicked(0);
      requestAnimationFrame(() => input.current?.select());
    };
    // Asked for by a button too — the IDE window's title bar has one.
    const onAsk = () => {
      const id = activeFilesPanel();
      if (!id) return;
      setPanelId(id);
      setOpen('all');
      setPicked(0);
      requestAnimationFrame(() => input.current?.select());
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('st:search-everywhere', onAsk);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('st:search-everywhere', onAsk);
    };
  }, []);

  useEffect(() => {
    if (!open || !root) return;
    let alive = true;
    // Another folder's list is not this one's: cleared before the new one arrives.
    setFiles([]);
    void filesOf(root).then((found) => alive && setFiles(found));
    return () => {
      alive = false;
    };
  }, [open, root]);

  const hits = useMemo<Hit[]>(() => {
    if (!open || !root) return [];
    const q = query.trim();
    const out: Hit[] = [];
    if (open !== 'symbols') {
      for (const rel of files) {
        const name = rel.slice(rel.lastIndexOf('/') + 1);
        const dot = name.lastIndexOf('.');
        const ext = dot > 0 ? name.slice(dot + 1) : '';
        const isClass = ext === 'java' || ext === 'kt';
        if (open === 'classes' && !isClass) continue;
        const shown = isClass ? name.slice(0, dot) : name;
        const m = matchName(shown, q.replace(/\.(java|kt)$/i, ''));
        if (!m) continue;
        const dir = rel.slice(0, rel.length - name.length - 1);
        // For a class, the package; for a file, the folder.
        const pkg = isClass ? (/(?:^|\/)src\/[^/]+\/(?:java|kotlin)\/(.+)$/.exec(dir)?.[1] ?? dir).split('/').join('.') : dir;
        const module = /^(?:\.\.\/)?([^/]+)/.exec(rel)?.[1] ?? '';
        out.push({
          kind: isClass ? 'class' : 'file',
          label: shown,
          detail: isClass ? `${pkg}${module && !pkg.startsWith(module) ? `  ·  ${module}` : ''}` : dir || '.',
          path: `${root}/${rel}`,
          // tests and generated sources sink; the main sources float
          score: m.score + (isClass ? 60 : 0) - (/\/src\/test\//.test(`/${rel}`) ? 40 : 0) - (/\/(target|build|generated)\//.test(`/${rel}`) ? 200 : 0),
          ranges: m.ranges,
        });
      }
    }
    if (open === 'symbols' || open === 'all') {
      for (const [path, analysis] of Object.entries(analyses)) {
        const walk = (symbols: OutlineSymbol[], owner: string) => {
          for (const symbol of symbols) {
            const m = matchName(symbol.name, q);
            if (m && q) {
              out.push({ kind: 'symbol', label: symbol.name, detail: `${owner ? `${owner} · ` : ''}${path.split('/').pop()}`, path, score: m.score - 20, ranges: m.ranges, symbol });
            }
            walk(symbol.children ?? [], symbol.name);
          }
        };
        walk(analysis.symbols, '');
      }
    }
    out.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
    return out.slice(0, 200);
  }, [open, root, files, query, analyses]);

  useEffect(() => {
    list.current?.querySelector('.se-row.is-on')?.scrollIntoView({ block: 'nearest' });
  }, [picked]);

  if (!open) return null;

  const close = () => {
    setOpen(null);
    setQuery('');
  };
  const choose = (hit: Hit | undefined) => {
    if (!hit || !panelId) return;
    close();
    void useStore.getState().openFile(panelId, hit.path).then(() => {
      if (hit.symbol) {
        const text = useStore.getState().buffers[hit.path]?.text ?? '';
        const before = text.slice(0, hit.symbol.selFrom);
        const line = before.split('\n').length;
        const col = hit.symbol.selFrom - before.lastIndexOf('\n');
        revealLine(hit.path, line, col, col + hit.symbol.name.length);
      }
    });
  };
  const tabs: Array<[Tab, string, string]> = [
    ['all', 'All', '⇧⇧'],
    ['classes', 'Classes', '⌘O'],
    ['files', 'Files', '⇧⌘O'],
    ['symbols', 'Symbols', '⌥⌘O'],
  ];

  return (
    <div className="se-backdrop" onMouseDown={close}>
      <div className="se" onMouseDown={(event) => event.stopPropagation()} role="dialog" aria-label="Search Everywhere">
        <div className="se-tabs">
          {tabs.map(([id, label, key]) => (
            <button key={id} className={`se-tab${open === id ? ' is-on' : ''}`} onClick={() => (setOpen(id), setPicked(0), input.current?.focus())}>
              {label}
              <kbd>{key}</kbd>
            </button>
          ))}
          <span className="se-where" title={root ?? ''}>{root?.split('/').pop()}</span>
        </div>
        <div className="se-input">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <circle cx="6.2" cy="6.2" r="3.9" />
            <path d="M9.2 9.2L12 12" />
          </svg>
          <input
            ref={input}
            autoFocus
            value={query}
            placeholder={open === 'classes' ? 'Class name, or its capitals: PMS' : open === 'files' ? 'File name' : open === 'symbols' ? 'Method, field, class in the open files' : 'Type a name'}
            onChange={(event) => {
              setQuery(event.target.value);
              setPicked(0);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') close();
              else if (event.key === 'ArrowDown') {
                event.preventDefault();
                setPicked((n) => Math.min(hits.length - 1, n + 1));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setPicked((n) => Math.max(0, n - 1));
              } else if (event.key === 'Enter') choose(hits[picked]);
              else if (event.key === 'Tab') {
                event.preventDefault();
                const at = tabs.findIndex(([id]) => id === open);
                setOpen(tabs[(at + (event.shiftKey ? tabs.length - 1 : 1)) % tabs.length][0]);
                setPicked(0);
              }
            }}
          />
        </div>
        <div className="se-list" ref={list}>
          {!hits.length && <div className="se-empty">{files.length ? 'Nothing matches.' : 'Reading the folder…'}</div>}
          {hits.map((hit, i) => {
            const name = hit.path.split('/').pop() ?? '';
            const described = hit.kind === 'class' ? describedLook(workbench, knownDescription(hit.path)) : null;
            const rule = ruleLook(workbench, name, name, false);
            // A class not described yet is still a class: its letter, not a file's.
            const iconSpec = described?.icon ?? (hit.kind === 'class' ? workbench?.icons['java-class'] ?? null : null) ?? rule?.icon ?? null;
            const overlay = badgeOverlay(described?.badges);
            return (
              <div
                key={`${hit.kind}:${hit.path}:${hit.label}:${i}`}
                className={`se-row${i === picked ? ' is-on' : ''}`}
                onMouseEnter={() => setPicked(i)}
                onClick={() => choose(hit)}
              >
                {hit.kind === 'symbol' && hit.symbol ? (
                  <SymbolIcon kind={hit.symbol.kind} size={14} />
                ) : iconSpec ? (
                  <CodeIcon spec={overlay && !iconSpec.overlay ? { ...iconSpec, overlay } : iconSpec} size={14} />
                ) : (
                  <FileIcon name={name} isDirectory={false} style="colour" size={14} />
                )}
                <span className="se-label">
                  <Highlighted text={hit.label} ranges={hit.ranges} />
                </span>
                <span className="se-detail">{hit.detail}</span>
              </div>
            );
          })}
        </div>
        <div className="se-foot">
          <span>↑↓ to move · ⏎ to open · Tab for the next tab</span>
          <span>{hits.length >= 200 ? '200+' : hits.length} results</span>
        </div>
      </div>
    </div>
  );
}
