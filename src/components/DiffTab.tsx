import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Annotation, EditorState, RangeSet, RangeSetBuilder, StateEffect, StateField, Transaction, type Extension } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, gutter, keymap, lineNumbers, type DecorationSet } from '@codemirror/view';
import { syntaxHighlighting } from '@codemirror/language';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { Change, MergeView, goToNextChunk, goToPreviousChunk, unifiedMergeView } from '@codemirror/merge';
import { editorTheme, languageExtensions, previewHighlight } from './Editor';
import { tokenHighlight } from '../lib/languages/lexical';
import { charChanges, chunkKey, chunksOf, kindOf, type Chunk, type Highlight, type Ignore, type Viewer } from '../lib/lineDiff';
import { minimalChange } from '../lib/languages/editorSupport';
import { revealLine } from '../lib/editorReveal';
import { usePartialCommit } from '../lib/partialCommit';
import { asFilePanel, useStore } from '../state/store';
import { DIFF_TAB } from '../state/types';

/*
 * IntelliJ's diff, as a tab of the editor, on CodeMirror's merge view: the file
 * as HEAD has it on the left, read-only, and as it is now on the right,
 * editable — the same buffer the file's own tab edits. The two sides are kept
 * aligned and scroll together; » between them takes a change back; each change
 * on the right has a checkbox that leaves it out of the next commit. Added
 * lines are green, changed ones blue with the words that changed marked,
 * removed ones grey. Above, IntelliJ's toolbar.
 */

/* --- what kind each changed line is: IntelliJ's colours ------------------------ */

interface Paint {
  chunks: Chunk[];
  side: 'a' | 'b';
  highlight: Highlight;
}

const setPaint = StateEffect.define<Paint>();
const fromOutside = Annotation.define<boolean>();

function paint(state: EditorState, look: Paint | null): DecorationSet {
  if (!look || look.highlight === 'none') return Decoration.none;
  const doc = state.doc;
  const builder = new RangeSetBuilder<Decoration>();
  for (const chunk of look.chunks) {
    const kind = kindOf(chunk);
    const from = look.side === 'a' ? chunk.aFrom : chunk.bFrom;
    const to = look.side === 'a' ? chunk.aTo : chunk.bTo;
    const tone = kind === 'change' ? 'change' : look.side === 'a' ? 'del' : 'add';
    for (let index = from; index < to && index < doc.lines; index += 1) {
      const line = doc.line(index + 1);
      builder.add(line.from, line.from, Decoration.line({ class: `dt-line is-${tone}` }));
    }
  }
  return builder.finish();
}

const paintField = StateField.define<{ look: Paint | null; decorations: DecorationSet }>({
  create: () => ({ look: null, decorations: Decoration.none }),
  update(value, tr) {
    let look = value.look;
    for (const effect of tr.effects) if (effect.is(setPaint)) look = effect.value;
    if (look === value.look) return tr.docChanged ? { look, decorations: value.decorations.map(tr.changes) } : value;
    return { look, decorations: paint(tr.state, look) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

/* --- the checkboxes: which changes go into the next commit ---------------------- */

interface Ticks {
  chunks: Chunk[];
  right: string;
  excluded: readonly string[];
}

const setTicks = StateEffect.define<Ticks>();

class TickMarker extends GutterMarker {
  constructor(readonly key: string, readonly on: boolean) {
    super();
  }
  eq(other: TickMarker) {
    return other.key === this.key && other.on === this.on;
  }
  toDOM() {
    const box = document.createElement('span');
    box.className = `dt-tick${this.on ? ' is-on' : ''}`;
    box.dataset.key = this.key;
    box.title = this.on ? 'In the next commit — click to leave this change out' : 'Left out of the next commit — click to include it';
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', String(this.on));
    return box;
  }
}

const ticksField = StateField.define<Ticks | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setTicks)) return effect.value;
    return value;
  },
});

function tickMarkers(state: EditorState) {
  const ticks = state.field(ticksField, false);
  if (!ticks) return RangeSet.empty;
  const doc = state.doc;
  const skip = new Set(ticks.excluded);
  const marks = [];
  for (const chunk of ticks.chunks) {
    const at = doc.line(Math.min(doc.lines, chunk.bFrom + 1)).from;
    const key = chunkKey(chunk, ticks.right);
    marks.push(new TickMarker(key, !skip.has(key)).range(at));
  }
  return RangeSet.of(marks, true);
}

function ticksGutter(path: string): Extension {
  return [
    ticksField,
    gutter({
      class: 'dt-ticks',
      markers: (view) => tickMarkers(view.state),
      domEventHandlers: {
        mousedown(_view, _line, event) {
          const box = (event.target as HTMLElement).closest<HTMLElement>('.dt-tick');
          if (!box?.dataset.key) return false;
          usePartialCommit.getState().toggle(path, box.dataset.key);
          return true;
        },
      },
    }),
  ];
}

/** A file name that speaks the same language but is not the file, so the left side never stands in for it. */
function headPathOf(path: string) {
  return path.replace(/(\.[^./]+)$/, '.HEAD$1');
}

/** The » between the sides: IntelliJ's arrow for taking a change back. */
function revertButton() {
  const button = document.createElement('button');
  button.className = 'dt-take';
  button.title = 'Revert: take this change back';
  button.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4l4 4-4 4M9 4l4 4-4 4"/></svg>';
  return button;
}

const DIFF_SETTLE_MS = 200;

/** `value`, once it has stopped changing for `ms`; at once whenever `key` changes. */
function useSettled<T>(value: T, ms: number, key: unknown): T {
  const last = useRef({ value, key });
  const [, bump] = useReducer((n: number) => n + 1, 0);
  if (last.current.key !== key) last.current = { value, key };
  useEffect(() => {
    if (Object.is(last.current.value, value)) return;
    const timer = window.setTimeout(() => {
      last.current = { value, key };
      bump();
    }, ms);
    return () => window.clearTimeout(timer);
  }, [value, key, ms]);
  return last.current.value;
}

/* --- the tab ------------------------------------------------------------------ */

export function DiffTab({ panelId, path }: { panelId: string; path: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const buffer = useStore((s) => s.buffers[path]);
  const excluded = usePartialCommit((s) => s.excluded[path] ?? NONE);
  const [head, setHead] = useState<{ text: string; sha: string | null; missing: boolean; repo: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [viewer, setViewer] = useState<Viewer>('side');
  const [ignore, setIgnore] = useState<Ignore>('none');
  const [highlight, setHighlight] = useState<Highlight>('words');
  const [collapse, setCollapse] = useState(false);
  const [changed, setChanged] = useState<string[]>([]);
  // How much of the width the left side takes, dragged from the middle; kept for every diff.
  const [split, setSplit] = useState(() => Math.min(80, Math.max(20, Number(localStorage.getItem(SPLIT_KEY)) || 50)));
  const tab = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const merge = useRef<MergeView | null>(null);
  const single = useRef<EditorView | null>(null);
  const pushed = useRef<string | null>(null);
  const name = path.split('/').pop() ?? path;
  const loading = !buffer || buffer.loading;
  const right = buffer?.text ?? '';
  const left = head?.text ?? '';
  /*
   * The diff follows typing once it pauses, not on every keystroke: in a large
   * file each one diffed the whole file against HEAD. A new HEAD, file or
   * option is diffed at once.
   */
  const diffed = useSettled(right, DIFF_SETTLE_MS, loading ? null : head);
  const chunks = useMemo(() => (head && !loading ? chunksOf(left, diffed, ignore) : NO_CHUNKS), [head, loading, left, diffed, ignore]);
  const editor = () => merge.current?.b ?? single.current;

  // HEAD's copy, and the repository's other changed files for ← and →.
  useEffect(() => {
    let alive = true;
    setHead(null);
    setProblem(null);
    void (async () => {
      const found = (await window.api.git.call('root', path.slice(0, path.lastIndexOf('/')) || '/')) as { ok: boolean; value?: unknown };
      const repo = found.ok && typeof found.value === 'string' ? found.value : null;
      if (!repo) {
        if (alive) setProblem('This file is not in a git repository.');
        return;
      }
      const read = (await window.api.git.call('show-file', repo, { file: path })) as { ok: boolean; text?: string; sha?: string | null; missing?: boolean; error?: string };
      if (!alive) return;
      if (!read.ok) setProblem(read.error ?? 'git could not read the file as HEAD has it.');
      else setHead({ text: read.text ?? '', sha: read.sha ?? null, missing: Boolean(read.missing), repo });
      void useStore.getState().refreshRepo(repo, 'status');
    })();
    return () => {
      alive = false;
    };
  }, [path]);

  const repoFiles = useStore((s) => (head ? s.repos[head.repo]?.files : undefined));
  useEffect(() => {
    if (!head || !repoFiles) return;
    setChanged(repoFiles.map((file: { path: string }) => `${head.repo}/${file.path}`));
  }, [head, repoFiles]);

  // The view: built again when the file, HEAD or an option changes — never on typing.
  useEffect(() => {
    const parent = host.current;
    if (!parent || !head || loading) return;
    const common = (forPath: string, editable: boolean): Extension[] => [
      lineNumbers(),
      syntaxHighlighting(tokenHighlight),
      syntaxHighlighting(previewHighlight),
      editorTheme,
      ...languageExtensions(forPath, editable ? root : null),
      paintField,
      EditorState.readOnly.of(!editable),
      EditorView.editable.of(editable),
    ];
    const current = useStore.getState().buffers[path]?.text ?? '';
    const editing: Extension[] = [
      ticksGutter(path),
      history(),
      keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => (void useStore.getState().saveBuffer(path), true) },
        { key: 'F7', preventDefault: true, run: goToNextChunk },
        { key: 'Shift-F7', preventDefault: true, run: goToPreviousChunk },
        ...historyKeymap,
        ...defaultKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !update.transactions.some((tr) => tr.annotation(fromOutside))) {
          const typed = update.state.doc.toString();
          pushed.current = typed;
          useStore.getState().editBuffer(path, typed);
        }
      }),
    ];
    // The differences are this module's own, so the colours, the checkboxes and the commit agree on them.
    const diffConfig = { override: (a: string, b: string) => charChanges(a, b, ignore).map((c) => new Change(c.fromA, c.toA, c.fromB, c.toB)) };
    const collapseUnchanged = collapse ? { margin: 3, minSize: 4 } : undefined;
    if (viewer === 'side') {
      merge.current = new MergeView({
        parent,
        a: { doc: left, extensions: common(headPathOf(path), false) },
        b: { doc: current, extensions: [...common(path, true), ...editing] },
        revertControls: 'a-to-b',
        renderRevertControl: revertButton,
        highlightChanges: highlight === 'words',
        gutter: false,
        collapseUnchanged,
        diffConfig,
      });
      // The middle, dragged left or right, gives one side the width the other gives up; its » still click.
      const gap = parent.querySelector<HTMLElement>('.cm-merge-revert');
      gap?.addEventListener('pointerdown', (event) => {
        if ((event.target as HTMLElement).closest('button')) return;
        event.preventDefault();
        const box = parent.getBoundingClientRect();
        let last = split;
        const move = (e: PointerEvent) => {
          last = Math.round(Math.min(80, Math.max(20, ((e.clientX - box.left) / box.width) * 100)) * 10) / 10;
          tab.current?.style.setProperty('--dt-split', `${last}%`);
        };
        const up = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          document.body.classList.remove('is-col-resizing');
          setSplit(last);
          localStorage.setItem(SPLIT_KEY, String(last));
        };
        document.body.classList.add('is-col-resizing');
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      });
    } else {
      single.current = new EditorView({
        parent,
        state: EditorState.create({
          doc: current,
          extensions: [
            ...common(path, true),
            ...editing,
            unifiedMergeView({ original: left, highlightChanges: highlight === 'words', gutter: false, mergeControls: true, collapseUnchanged, diffConfig }),
          ],
        }),
      });
    }
    return () => {
      merge.current?.destroy();
      single.current?.destroy();
      merge.current = null;
      single.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, head, loading, viewer, ignore, highlight, collapse, root]);

  // Text that changed elsewhere — the file's own tab, a session — comes in without losing the caret.
  useEffect(() => {
    const view = editor();
    if (!view || right === pushed.current) return;
    const now = view.state.doc.toString();
    if (now === right) return;
    view.dispatch({ changes: minimalChange(now, right), annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [right]);

  // IntelliJ's colours and the checkboxes, as the changes stand now.
  useEffect(() => {
    const look = (side: 'a' | 'b'): Paint => ({ chunks, side, highlight });
    merge.current?.a.dispatch({ effects: setPaint.of(look('a')) });
    editor()?.dispatch({ effects: [setPaint.of(look('b')), setTicks.of({ chunks, right: diffed, excluded })] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chunks, highlight, excluded, viewer, head, loading]);

  const step = useCallback((forward: boolean) => {
    const view = merge.current?.b ?? single.current;
    if (!view) return;
    (forward ? goToNextChunk : goToPreviousChunk)(view);
    // The caret at the change, not the change selected: a selection would hide its colour.
    const at = view.state.selection.main.from;
    view.dispatch({ selection: { anchor: at } });
    view.focus();
  }, []);

  const jumpToSource = useCallback(() => {
    const view = merge.current?.b ?? single.current;
    const line = view ? view.state.doc.lineAt(view.state.selection.main.head).number : 1;
    revealLine(path, line);
    void useStore.getState().openFile(panelId, path);
  }, [panelId, path]);

  /** ← and →: the previous or next changed file, in this same tab. */
  const otherFile = useCallback(
    (by: number) => {
      const at = changed.indexOf(path);
      const next = changed[at + by];
      if (at < 0 || !next) return;
      const store = useStore.getState();
      const panel = asFilePanel(store.panels[panelId]);
      if (!panel) return;
      const entry = `${DIFF_TAB}${next}`;
      const open = panel.open.includes(entry) ? panel.open.filter((one) => one !== `${DIFF_TAB}${path}`) : panel.open.map((one) => (one === `${DIFF_TAB}${path}` ? entry : one));
      store.patchPanel(panelId, { open, active: entry });
      void store.ensureBuffer(next);
    },
    [changed, panelId, path],
  );

  // ⌘↓ to the source, from anywhere in the tab.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!host.current?.closest('.dt')?.contains(document.activeElement)) return;
      if (event.metaKey && event.key === 'ArrowDown') {
        event.preventDefault();
        jumpToSource();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [jumpToSource]);

  const at = changed.indexOf(path);
  const count = chunks.length;
  const included = count - chunks.filter((chunk) => excluded.includes(chunkKey(chunk, diffed))).length;

  return (
    <div ref={tab} className={`dt${viewer === 'unified' ? ' is-unified' : ''} hl-${highlight}`} style={{ '--dt-split': `${split}%` } as React.CSSProperties}>
      <div className="dt-bar">
        <ToolButton tip="Previous Difference ⇧F7" disabled={!count} onClick={() => step(false)}>
          <path d="M8 13V3M4 7l4-4 4 4" />
        </ToolButton>
        <ToolButton tip="Next Difference F7" disabled={!count} onClick={() => step(true)}>
          <path d="M8 3v10M4 9l4 4 4-4" />
        </ToolButton>
        <ToolButton tip="Jump to Source ⌘↓" onClick={jumpToSource}>
          <path d="M10.5 3.2l2.3 2.3L6 12.3l-2.9.6.6-2.9z" />
        </ToolButton>
        <span className="dt-sep" />
        <ToolButton tip="Compare Previous File" disabled={at <= 0} onClick={() => otherFile(-1)}>
          <path d="M13 8H3M7 4 3 8l4 4" />
        </ToolButton>
        <ToolButton tip="Compare Next File" disabled={at < 0 || at >= changed.length - 1} onClick={() => otherFile(1)}>
          <path d="M3 8h10M9 4l4 4-4 4" />
        </ToolButton>
        <Choice<Viewer> value={viewer} onChange={setViewer} options={[['side', 'Side-by-side viewer'], ['unified', 'Unified viewer']]} />
        <span className="dt-sep" />
        <Choice<Ignore> value={ignore} onChange={setIgnore} options={[['none', 'Do not ignore'], ['trim', 'Trim whitespaces'], ['whitespace', 'Ignore whitespaces'], ['blank', 'Ignore whitespaces and empty lines']]} />
        <Choice<Highlight> value={highlight} onChange={setHighlight} options={[['words', 'Highlight words'], ['lines', 'Highlight lines'], ['none', 'Do not highlight']]} />
        <ToolButton tip={collapse ? 'Expand Unchanged Fragments' : 'Collapse Unchanged Fragments'} on={collapse} onClick={() => setCollapse(!collapse)}>
          <path d="M4 3l4 4 4-4M4 13l4-4 4 4" />
        </ToolButton>
        <span className="dt-spacer" />
        <span className="dt-count">
          {loading || !head ? '' : count === 0 ? 'No differences' : `${count} difference${count === 1 ? '' : 's'}, ${included} included`}
        </span>
      </div>
      {viewer === 'side' && (
        <div className="dt-titles">
          <span className="dt-title is-left">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>
            <b>{head?.missing ? 'New file' : head?.sha ?? 'HEAD'}</b>
            <span>{name}</span>
          </span>
          <span className="dt-title is-right">Current version</span>
        </div>
      )}
      {problem ? (
        <div className="files-empty"><p>{problem}</p></div>
      ) : !head || loading ? (
        <div className="files-empty"><p>Reading the changes…</p></div>
      ) : null}
      <div className="dt-body" ref={host} hidden={Boolean(problem) || !head || loading} />
    </div>
  );
}

const NONE: string[] = [];
const SPLIT_KEY = 'diff-split';
const NO_CHUNKS: Chunk[] = [];

function ToolButton({ tip, onClick, disabled, on, children }: { tip: string; onClick(): void; disabled?: boolean; on?: boolean; children: React.ReactNode }) {
  return (
    <button className={`dt-tool${on ? ' is-on' : ''}`} data-tip={tip} aria-label={tip} disabled={disabled} onClick={onClick}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </svg>
    </button>
  );
}

function Choice<T extends string>({ value, options, onChange }: { value: T; options: Array<[T, string]>; onChange(value: T): void }) {
  return (
    <span className="dt-choice">
      <select value={value} onChange={(event) => onChange(event.target.value as T)}>
        {options.map(([key, label]) => (
          <option key={key} value={key}>
            {label}
          </option>
        ))}
      </select>
      <svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><path d="M2.5 4.5h7L6 8.5z" /></svg>
    </span>
  );
}
