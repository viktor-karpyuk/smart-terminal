import { EditorState, StateEffect, StateField, RangeSetBuilder, Prec, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, hoverTooltip, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { RangeSet } from '@codemirror/state';
import { bracketFoldAt, foldMarker } from '../bracketFold';
import { docText } from '../docText';
import { foldService, indentService, getIndentUnit, codeFolding, foldGutter, foldKeymap, indentUnit, foldAll, unfoldAll } from '@codemirror/language';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, snippetCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { setDiagnostics, lintGutter, lintKeymap, type Diagnostic } from '@codemirror/lint';
import type { LanguageRule } from '../../global';
import { clientFor, hasCapability, type LanguageClient } from './host';
import { lexicalLanguage } from './lexical';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MkIcon, type MkIconName } from '../../components/MenuKit';
import {
  compareWithClipboard,
  compareWithEditor,
  copyAbsolutePath,
  copyFileName,
  copyPathFromRoot,
  reloadFromDisk,
  showDiagram,
  showGitDiff,
} from '../fileActions';
import { canDiagram } from '../../components/ClassDiagram';
import { useAnalysis, navigate, pendingReveals, type OutlineSymbol } from './analysisStore';

/**
 * Everything a language provider adds to an editor, as CodeMirror extensions:
 *
 *  - the lexical grammar, for colour before the provider has spoken;
 *  - the document kept in step with the provider, change by change;
 *  - semantic colour, diagnostics, folding and the outline from one analysis,
 *    asked for after every pause in typing and never on the keystroke;
 *  - completion, hover with documentation, go to definition (⌘-click, F12,
 *    ⌘B), every use of the symbol under the caret, and formatting (⇧⌥F, ⌥⌘L).
 *
 * Nothing here knows a language: it asks the provider, by the names in the
 * contract, and paints what comes back. A provider that lacks a capability is
 * simply not asked for it.
 */

export interface SupportOptions {
  rule: LanguageRule;
  path: string;
  /** The folder the file was opened from: where "go to definition" looks for other files. */
  root: string | null;
  settings(): Record<string, unknown>;
  look(): { diagnostics: boolean; symbolHighlight: boolean; folding: boolean };
  /** Run what this file can run (a main, an application); `debug` with a debugger attached. Absent: no ▶ in the gutter. */
  run?: (debug: boolean) => void;
  /** Look for a name in every file of the folder: Find Usages beyond this file. */
  /** Find Usages: `target` says where the name is declared and, for a class, its full name. */
  findInProject?: (text: string, target?: { declaration: number | null; qualified: string | null }) => void;
  /** Rename the file itself, after renaming the type it is named after. */
  renameFile?: (newName: string) => Promise<string | null>;
}

type SemanticToken = [number, number, string, string];
interface Analysis {
  version: number;
  tokens: SemanticToken[];
  symbols: OutlineSymbol[];
  diagnostics: Array<{ from: number; to: number; severity: 'error' | 'warning' | 'info' | 'hint'; message: string; tags?: string[]; code?: string }>;
  folding: Array<{ from: number; to: number; kind?: string }>;
  runnables?: Array<{ from: number; to: number; kind: string; name: string }>;
  /** Other files the provider wants to read to answer well: a template, a tsconfig. */
  needs?: string[];
}

/* --- ▶ in the gutter, beside what can be run ------------------------------ */

const setRunnables = StateEffect.define<Array<{ from: number; kind: string; name: string }>>();
const runnablesField = StateField.define<Array<{ from: number; kind: string; name: string }>>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setRunnables)) return effect.value;
    return tr.docChanged ? value.map((r) => ({ ...r, from: tr.changes.mapPos(r.from) })) : value;
  },
});

class RunMarker extends GutterMarker {
  constructor(readonly label: string) {
    super();
  }
  eq(other: RunMarker) {
    return other.label === this.label;
  }
  toDOM() {
    const dom = document.createElement('div');
    dom.className = 'cm-run-marker';
    dom.title = `${this.label} — click to run, ⌥-click to debug`;
    dom.innerHTML = '<svg width="11" height="11" viewBox="0 0 12 12"><path d="M3 1.8 10.2 6 3 10.2z" fill="currentColor"/></svg>';
    return dom;
  }
}

function runGutter(run: (debug: boolean) => void): Extension {
  return [
    runnablesField,
    gutter({
      class: 'cm-run-gutter',
      markers: (view) => {
        const list = view.state.field(runnablesField, false) ?? [];
        // one per line: the application's line, or the main's
        const byLine = new Map<number, string>();
        for (const r of list) {
          if (r.from > view.state.doc.length) continue;
          const line = view.state.doc.lineAt(r.from).from;
          if (!byLine.has(line)) byLine.set(line, r.kind === 'application' ? `Run ${r.name}` : 'Run main()');
        }
        return RangeSet.of([...byLine.entries()].sort((a, b) => a[0] - b[0]).map(([at, label]) => new RunMarker(label).range(at)));
      },
      domEventHandlers: {
        mousedown(_view, _line, event) {
          const target = event.target as HTMLElement;
          if (!target.closest('.cm-run-marker')) return false;
          run((event as MouseEvent).altKey);
          return true;
        },
      },
    }),
  ];
}

/* --- semantic colour ----------------------------------------------------- */

const setSemantic = StateEffect.define<DecorationSet>();
const semanticField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setSemantic)) return effect.value;
    // Until the next analysis, what was painted moves with the text.
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const markCache = new Map<string, Decoration>();
function markFor(type: string, modifiers: string): Decoration {
  const key = `${type}|${modifiers}`;
  let mark = markCache.get(key);
  if (!mark) {
    const classes = [`tok-${type}`, ...modifiers.split(' ').filter(Boolean).map((m) => `tok-m-${m}`)];
    mark = Decoration.mark({ class: classes.join(' ') });
    markCache.set(key, mark);
  }
  return mark;
}

function semanticDecorations(doc: Text, tokens: SemanticToken[]): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  let last = -1;
  for (const [from, to, type, modifiers] of tokens) {
    if (from < last || to > doc.length || from >= to) continue;
    builder.add(from, to, markFor(type, modifiers ?? ''));
    last = from;
  }
  return builder.finish();
}

/* --- folding ------------------------------------------------------------- */

const setFolds = StateEffect.define<Array<{ from: number; to: number }>>();
const foldField = StateField.define<Array<{ from: number; to: number }>>({
  create: () => [],
  update(value, tr) {
    // Kept in order of where they start, so a line finds its own by bisection (mapping keeps the order).
    for (const effect of tr.effects) if (effect.is(setFolds)) return [...effect.value].sort((x, y) => x.from - y.from);
    if (!tr.docChanged) return value;
    return value
      .map((range) => ({ from: tr.changes.mapPos(range.from, 1), to: tr.changes.mapPos(range.to, -1) }))
      .filter((range) => range.to > range.from);
  },
});


/** Bracket pairs found so far in each document version, for the gutter's next line. */
const bracketClosers = new WeakMap<object, Map<number, number>>();

/** A fold that starts on this line: the provider's, or failing that, a bracket left open at its end. */
const providerFolds = foldService.of((state, lineStart, lineEnd) => {
  const ranges = state.field(foldField, false) ?? [];
  let best: { from: number; to: number } | null = null;
  /*
   * The first range starting on this line, by bisection: the gutter asks for
   * every visible line on every keystroke, and a large file has a fold for
   * each of its thousands of members.
   */
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid].from < lineStart) low = mid + 1;
    else high = mid;
  }
  for (let index = low; index < ranges.length && ranges[index].from <= lineEnd; index += 1) {
    const range = ranges[index];
    // On this line, so it spans lines when it ends past it.
    if (range.to <= lineEnd) continue;
    if (!best || range.to > best.to) best = range;
  }
  if (best) return best;
  // The language said nothing about this line: the block its brackets open, or the comment it starts.
  let closers = bracketClosers.get(state.doc);
  if (!closers) bracketClosers.set(state.doc, (closers = new Map()));
  return bracketFoldAt(docText(state.doc), lineStart, lineEnd, closers);
});

/* --- references under the caret ----------------------------------------- */

const setReferences = StateEffect.define<DecorationSet>();
const referencesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setReferences)) return effect.value;
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
const readMark = Decoration.mark({ class: 'cm-symbol-ref' });
const writeMark = Decoration.mark({ class: 'cm-symbol-ref is-write' });

/* --- indentation ---------------------------------------------------------- */

/** Indentation from the language's declared rules: deeper after an opener, shallower on a closer. */
function indentRules(rule: LanguageRule): Extension {
  let increase: RegExp | null = null;
  let decrease: RegExp | null = null;
  try {
    increase = new RegExp(rule.indent?.increase ?? '[{(\\[]\\s*(//.*)?$');
    decrease = new RegExp(rule.indent?.decrease ?? '^\\s*[}\\])]');
  } catch {
    // a manifest's bad pattern: fall back to nothing rather than to a crash
  }
  return indentService.of((context, pos) => {
    const line = context.lineAt(pos, -1);
    // the nearest line above with text on it
    let above = line.from > 0 ? context.lineAt(line.from - 1, -1) : null;
    while (above && !above.text.trim() && above.from > 0) above = context.lineAt(above.from - 1, -1);
    if (!above || !above.text.trim()) return 0;
    const unit = getIndentUnit(context.state);
    let indent = /^\s*/.exec(above.text)![0].replace(/\t/g, ' '.repeat(context.state.tabSize)).length;
    if (increase && increase.test(above.text)) indent += unit;
    const current = context.textAfterPos(pos);
    if (decrease && decrease.test(current)) indent = Math.max(0, indent - unit);
    return indent;
  });
}

/* --- the bridge ----------------------------------------------------------- */

let uriCounter = 0;

export function languageSupport(options: SupportOptions): Extension {
  const { rule, path } = options;
  const client = clientFor(rule);
  const uri = `file://${path}#${(uriCounter += 1)}`;
  const can = (name: string) => hasCapability(rule, name);

  /* --- ⌘ held over a name: underlined, the way an IDE shows it can be followed --- */
  const linkMark = Decoration.mark({ class: 'cm-nav-link' });
  const setLink = StateEffect.define<{ from: number; to: number } | null>();
  const linkField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      for (const effect of tr.effects) if (effect.is(setLink)) return effect.value ? Decoration.set([linkMark.range(effect.value.from, effect.value.to)]) : Decoration.none;
      return tr.docChanged ? Decoration.none : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
  const wordAt = (view: EditorView, pos: number) => {
    const word = view.state.wordAt(pos);
    return word && /^[A-Za-z_$]/.test(view.state.sliceDoc(word.from, word.to)) ? word : null;
  };
  /*
   * ⌘ held over a name: underlined as a link, and after a moment a card with
   * what it is — its declaration, where it lives, which module, jar or JDK —
   * the way IntelliJ shows it before the click.
   */
  let quick: { el: HTMLElement; key: string } | null = null;
  let metaHeld = false;
  let quickTimer: number | null = null;
  const hideQuick = () => {
    if (quickTimer) window.clearTimeout(quickTimer);
    quickTimer = null;
    quick?.el.remove();
    quick = null;
  };
  const showQuick = (view: EditorView, word: { from: number; to: number }) => {
    const key = `${word.from}:${word.to}`;
    if (quick?.key === key) return;
    hideQuick();
    quickTimer = window.setTimeout(async () => {
      const at = view.coordsAtPos(word.from);
      if (!at) return;
      const el = document.createElement('div');
      el.className = 'cm-quick cm-hover';
      el.textContent = '…';
      el.style.left = `${at.left}px`;
      el.style.top = `${at.top - 6}px`;
      view.dom.appendChild(el);
      view.dom.querySelectorAll('.cm-tooltip-hover').forEach((tip) => ((tip as HTMLElement).style.display = 'none'));
      quick = { el, key };
      const info = await quickInfo(view, word.from).catch(() => null);
      if (quick?.key !== key) return;
      if (!info) {
        hideQuick();
        return;
      }
      el.replaceChildren(...hoverDom(info.signature, info.doc, hoverKeywords).childNodes);
      if (info.origin) {
        const foot = document.createElement('div');
        foot.className = 'cm-quick-origin';
        foot.innerHTML = info.kind === 'library' ? iconHtml('build') : iconHtml('folder');
        const label = document.createElement('span');
        label.textContent = info.origin;
        foot.appendChild(label);
        el.appendChild(foot);
      }
    }, 320);
  };
  /** What a card says about a name: the provider's own hover for what is in the file, else the declaration found where the name leads. */
  const quickInfo = async (view: EditorView, pos: number): Promise<{ signature: string; doc: string; origin: string | null; kind: 'project' | 'library' } | null> => {
    const answer = can('definition')
      ? await client.request<{ external?: { names: string[]; simpleName: string } } | null>('definition', { uri, offset: pos, settings: options.settings(), root: options.root }).catch(() => null)
      : null;
    const external = answer && 'external' in answer ? answer.external : null;
    if (!external) {
      // Declared in this file: the provider's own hover says it best.
      const own = await client.request<{ signature: string; doc: string } | null>('hover', { uri, offset: pos, settings: options.settings(), root: options.root }).catch(() => null);
      if (!own?.signature) return null;
      const module = options.root && path.startsWith(`${options.root}/`) ? path.slice(options.root.length + 1).split('/')[0] : null;
      return { signature: own.signature, doc: own.doc, origin: module, kind: 'project' };
    }
    let file: string | null = null;
    let origin: string | null = null;
    let kind: 'project' | 'library' = 'project';
    if (options.root && can('locate')) {
      const tails = await client.request<string[]>('locate', { names: external.names }).catch(() => []);
      const found = tails.length ? await window.api.lang.locate(options.root, tails) : null;
      file = found?.paths[0] ?? null;
      if (file) origin = file.slice(options.root.length + 1).split('/')[0] ?? null;
    }
    if (!file) {
      const library = await window.api.lang.librarySource(external.names, path).catch(() => null);
      if (!library?.ok) return null;
      file = library.path;
      origin = library.kind === 'decompiled' ? `${library.origin} · compiled class` : library.origin;
      kind = 'library';
    }
    const read = await window.api.lang.heads([{ path: file }]);
    const text = read.ok ? read.files[0]?.text ?? '' : '';
    const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1] ?? '';
    const simple = external.simpleName;
    const decl = new RegExp(`^[ \\t]*((?:@[\\w.]+(?:\\([^)]*\\))?\\s+)*(?:(?:public|protected|private|abstract|final|sealed|non-sealed|static|strictfp)\\s+)*(?:class|interface|enum|record|@interface)\\s+${simple}\\b[^{;]*)`, 'm').exec(text);
    if (!decl) return { signature: `${pkg ? `${pkg}\n` : ''}${simple}`, doc: '', origin, kind };
    // The Javadoc right above the declaration, its first sentence.
    const before = text.slice(0, decl.index);
    const javadoc = /\/\*\*([\s\S]*?)\*\/\s*$/.exec(before.replace(/(\s*@[\w.]+(\([^)]*\))?)*\s*$/, ''))?.[1] ?? '';
    const doc = javadoc
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, ''))
      .filter((line) => !line.startsWith('@'))
      .join(' ')
      .replace(/<[^>]+>/g, '')
      // {@link Ref label} reads as its label; {@code x} and a bare {@link Ref} as what they name.
      .replace(/\{@link(?:plain)?\s+([^\s}]+)\s+([^}]+)\}/g, '$2')
      .replace(/\{@link(?:plain)?\s+([^}]+)\}/g, (_m, ref: string) => ref.split(/[#.]/).filter(Boolean).pop() ?? ref)
      .replace(/\{@\w+\s+([^}]*)\}/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
      .split(/(?<=\.)\s/)[0] ?? '';
    const signature = decl[1].replace(/\s+/g, ' ').replace(/\s*$/, '');
    return { signature: `${pkg ? `${pkg}\n` : ''}${signature}`, doc, origin, kind };
  };
  const linkHover = EditorView.domEventHandlers({
    mousemove(event, view) {
      metaHeld = event.metaKey || event.ctrlKey;
      if (!(event.metaKey || event.ctrlKey)) {
        if (view.state.field(linkField).size) view.dispatch({ effects: setLink.of(null) });
        hideQuick();
        return false;
      }
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      const word = pos === null ? null : wordAt(view, pos);
      const current = view.state.field(linkField);
      let same = false;
      current.between(0, view.state.doc.length, (from, to) => {
        if (word && from === word.from && to === word.to) same = true;
      });
      if (!same) view.dispatch({ effects: setLink.of(word) });
      if (word) showQuick(view, word);
      else hideQuick();
      return false;
    },
    keyup(event, view) {
      if ((event.key === 'Meta' || event.key === 'Control') && view.state.field(linkField).size) view.dispatch({ effects: setLink.of(null) });
      if (event.key === 'Meta' || event.key === 'Control') hideQuick();
      return false;
    },
    mousedown() {
      hideQuick();
      return false;
    },
    mouseleave(_event, view) {
      if (view.state.field(linkField).size) view.dispatch({ effects: setLink.of(null) });
      hideQuick();
      return false;
    },
  });

  /* --- refactoring --- */
  const rename = async (view: EditorView) => {
    if (!can('rename')) return false;
    const pos = view.state.selection.main.head;
    const word = wordAt(view, pos);
    if (!word) {
      flash(view, 'Put the caret on a name to rename it.');
      return true;
    }
    const current = view.state.sliceDoc(word.from, word.to);
    const name = await askInline(view, word.from, current, 'Rename');
    if (!name || name === current) return true;
    type Renamed = { edits?: Array<{ from: number; to: number; insert: string }>; renameFile?: string | null; error?: string };
    const asked = view.state.doc;
    const answer: Renamed | null = await client
      .request<Renamed>('rename', { uri, offset: pos, newName: name, settings: options.settings(), root: options.root })
      .catch((error): Renamed => ({ error: String(error.message) }));
    if (!answer || answer.error || !answer.edits) {
      flash(view, answer?.error ?? 'It could not be renamed.');
      return true;
    }
    // Edits are offsets into the text as it was asked about: typed over or reloaded since, they would land in the wrong places.
    if (view.state.doc !== asked) {
      flash(view, 'The file changed while renaming. Rename again.');
      return true;
    }
    view.dispatch({ changes: answer.edits, userEvent: 'rename' });
    flash(view, `Renamed ${answer.edits.length} use${answer.edits.length === 1 ? '' : 's'} of ${current}.`);
    if (answer.renameFile && options.renameFile) {
      const problem = await options.renameFile(answer.renameFile);
      if (problem) flash(view, problem);
    }
    return true;
  };

  const optimizeImports = async (view: EditorView) => {
    if (!can('optimizeImports')) return false;
    const asked = view.state.doc.toString();
    const answer = await client.request<{ text: string; removed: number } | null>('optimizeImports', { uri, settings: options.settings(), root: options.root }).catch(() => null);
    if (!answer || view.state.doc.toString() !== asked) return true;
    if (answer.text !== asked) view.dispatch({ changes: minimalChange(asked, answer.text), userEvent: 'optimizeImports' });
    flash(view, answer.removed ? `Removed ${answer.removed} unused import${answer.removed === 1 ? '' : 's'}.` : 'Imports sorted; none was unused.');
    return true;
  };

  const generate = async (view: EditorView, kind: string) => {
    type Generated = { at?: number; text?: string; error?: string };
    const answer: Generated | null = await client
      .request<Generated>('generate', { uri, offset: view.state.selection.main.head, kind, settings: options.settings(), root: options.root })
      .catch((error): Generated => ({ error: String(error.message) }));
    if (!answer || answer.error || answer.at === undefined || !answer.text) {
      flash(view, answer?.error ?? 'Nothing to generate here.');
      return;
    }
    view.dispatch({ changes: { from: answer.at, insert: answer.text }, selection: { anchor: answer.at + 1 }, effects: EditorView.scrollIntoView(answer.at, { y: 'center' }), userEvent: 'generate' });
  };

  const findUsages = (view: EditorView) => {
    const word = wordAt(view, view.state.selection.main.head);
    if (!word) return false;
    const text = view.state.sliceDoc(word.from, word.to);
    if (!options.findInProject) return true;
    void (async () => {
      // Where it is declared, so the declaration is not counted; for a class, its full name, so namesakes are not.
      const answer = can('definition')
        ? await client
            .request<{ from?: number; references?: unknown; external?: { names: string[] } } | null>('definition', { uri, offset: word.from, settings: options.settings(), root: options.root })
            .catch(() => null)
        : null;
      const declaration = answer && 'references' in answer ? word.from : answer && typeof answer.from === 'number' ? answer.from : null;
      let qualified: string | null = null;
      if (/^[A-Z]/.test(text)) {
        if (answer && 'external' in answer && answer.external) qualified = answer.external.names[0] ?? null;
        else if (can('qualifiedName')) {
          const own = await client.request<{ clipboard?: string } | null>('qualifiedName', { path, text: view.state.doc.toString() }).catch(() => null);
          if (own?.clipboard?.endsWith(`.${text}`)) qualified = own.clipboard;
        }
      }
      options.findInProject!(text, { declaration, qualified });
    })();
    return true;
  };

  const copyReference = async (view: EditorView) => {
    const answer = await client.request<{ clipboard?: string } | null>('qualifiedName', { path, text: view.state.doc.toString() }).catch(() => null);
    const word = wordAt(view, view.state.selection.main.head);
    const member = word ? view.state.sliceDoc(word.from, word.to) : '';
    const reference = answer?.clipboard ? answer.clipboard + (member && !answer.clipboard.endsWith(`.${member}`) && /^[a-z]/.test(member) ? `#${member}` : '') : path;
    await navigator.clipboard.writeText(reference);
    flash(view, `Copied ${reference}`);
  };

  /* --- the editor's own menu, on a right click --- */
  const contextMenu = EditorView.domEventHandlers({
    contextmenu(event, view) {
      // The gutter has a menu of its own (blame, bookmarks, wraps).
      if ((event.target as HTMLElement).closest('.cm-gutters')) return false;
      event.preventDefault();
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      // A right click outside the selection moves the caret there first, as every editor does.
      const sel = view.state.selection.main;
      if (pos !== null && (pos < sel.from || pos > sel.to)) view.dispatch({ selection: { anchor: pos } });
      const hasWord = Boolean(wordAt(view, view.state.selection.main.head));
      const item = (label: string, hint: string, run: () => unknown, enabled = true, icon?: MkIconName): MenuEntry => ({ label, hint, run, enabled, icon });
      const note = (fn: () => Promise<string | null> | string | null) => async () => {
        const text = await fn();
        if (text) flash(view, text);
      };
      const runnable = (view.state.field(runnablesField, false) ?? [])[0];
      const selected = !view.state.selection.main.empty;
      const fileName = path.split('/').pop() ?? path;
      const diagram = canDiagram(path, false);
      showMenu(view, event.clientX, event.clientY, [
        item('Go to Declaration', '⌘B', () => goToDefinition(view, view.state.selection.main.head), hasWord && can('definition'), 'goto'),
        item('Find Usages', '⌥F7', () => findUsages(view), hasWord && Boolean(options.findInProject), 'usages'),
        'separator',
        {
          label: 'Refactor',
          hint: '',
          enabled: can('rename'),
          icon: 'refactor',
          submenu: [item('Rename…', '⇧F6', () => rename(view), hasWord, 'rename')],
        },
        {
          label: 'Generate…',
          hint: '⌘N',
          enabled: can('generate'),
          icon: 'generate',
          submenu: [
            item('Constructor', '', () => generate(view, 'constructor')),
            item('Getter', '', () => generate(view, 'getters')),
            item('Setter', '', () => generate(view, 'setters')),
            item('Getter and Setter', '', () => generate(view, 'accessors')),
            'separator',
            item('toString()', '', () => generate(view, 'toString')),
            item('equals() and hashCode()', '', () => generate(view, 'equals')),
          ],
        },
        'separator',
        item('Reformat Code', '⌥⌘L', () => format(view), can('format'), 'format'),
        item('Optimize Imports', '⌃⌥O', () => optimizeImports(view), can('optimizeImports'), 'imports'),
        ...(options.run && runnable
          ? (['separator', item(`Run '${runnable.name}'`, '⌃R', () => options.run!(false), true, 'run'), item(`Debug '${runnable.name}'`, '⌃D', () => options.run!(true), true, 'debug')] as MenuEntry[])
          : []),
        'separator',
        item('Cut', '⌘X', () => document.execCommand('cut'), selected, 'cut'),
        item('Copy', '⌘C', () => document.execCommand('copy'), selected, 'copy'),
        {
          label: 'Copy Path/Reference',
          hint: '',
          enabled: true,
          icon: 'link',
          submenu: [
            item('Absolute Path', '⇧⌘C', note(() => copyAbsolutePath(path))),
            item('Path From Root', '', note(() => copyPathFromRoot(path, options.root))),
            item('File Name', '', note(() => copyFileName(path))),
            'separator',
            item('Reference', '⌥⇧⌘C', () => copyReference(view), can('qualifiedName')),
          ],
        },
        item('Paste', '⌘V', async () => {
          const text = await navigator.clipboard.readText();
          view.dispatch(view.state.replaceSelection(text));
        }, true, 'paste'),
        'separator',
        {
          label: 'Folding',
          hint: '',
          enabled: true,
          icon: 'fold',
          submenu: [item('Expand All', '⌘⇧+', () => unfoldAll(view)), item('Collapse All', '⌘⇧−', () => foldAll(view))],
        },
        'separator',
        {
          label: 'Git',
          hint: '',
          enabled: true,
          icon: 'git',
          submenu: [item('Show Diff', '', note(() => showGitDiff(path)), true, 'compare')],
        },
        {
          label: 'Compare',
          hint: '',
          enabled: true,
          icon: 'compare',
          submenu: [
            item('Compare with Clipboard', '', note(() => compareWithClipboard(path)), true, 'clipboard'),
            item('Compare File with Disk', '', note(() => compareWithEditor(path)), true, 'compare'),
          ],
        },
        item(`Reload ${fileName} from Disk`, '', note(() => reloadFromDisk(path)), true, 'reload'),
        ...(diagram
          ? ([
              'separator',
              {
                label: 'Diagrams',
                hint: '',
                enabled: true,
                icon: 'diagram',
                submenu: [
                  item('Show Diagram…', '⌥⇧⌘U', () => showDiagram(path, false, false), true, 'diagram'),
                  item('Show Diagram Popup…', '⌥⌘U', () => showDiagram(path, false, true), true, 'diagram'),
                ],
              },
            ] as MenuEntry[])
          : []),
      ]);
      return true;
    },
  });

  const format = async (view: EditorView) => {
    if (!can('format')) return false;
    const asked = view.state.doc.toString();
    const answer = await client.request<{ text: string } | null>('format', { uri, settings: options.settings(), root: options.root }).catch((error) => {
      flash(view, `Could not format: ${String(error.message)}`);
      return null;
    });
    if (!answer || view.state.doc.toString() !== asked || answer.text === asked) return true;
    view.dispatch({ changes: minimalChange(asked, answer.text), userEvent: 'format' });
    return true;
  };

  const sync = ViewPlugin.fromClass(
    class {
      version = 1;
      timer: number | null = null;
      refTimer: number | null = null;
      alive = true;

      constructor(readonly view: EditorView) {
        client.open(uri, path, view.state.doc.toString(), this.version, rule.id);
        editorActions.set(path, { format: () => format(view), language: rule.name });
        useAnalysis.getState().patch(path, { language: rule.id, languageName: rule.name, problem: client.lastError, busy: true });
        this.schedule(0);
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          const changes: Array<{ from: number; to: number; insert: string }> = [];
          // Applied in order inside the worker, so each one is given against the text as it is by then.
          let shift = 0;
          update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            changes.push({ from: fromA + shift, to: toA + shift, insert: inserted.toString() });
            shift += inserted.length - (toA - fromA);
          });
          this.version += 1;
          client.change(uri, this.version, changes, update.state.doc);
          this.schedule(250);
        }
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          useAnalysis.getState().patch(path, { cursor: head });
          this.scheduleReferences();
        }
      }

      schedule(delay: number) {
        if (this.timer !== null) window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void this.analyze(), delay);
      }

      async analyze(round = 0): Promise<void> {
        this.timer = null;
        const asked = this.version;
        if (!can('semanticTokens') && !can('diagnostics') && !can('symbols') && !can('folding')) return;
        let result: Analysis | null = null;
        try {
          result = await client.request<Analysis | null>('analyze', { uri, settings: options.settings(), root: options.root });
        } catch (error) {
          if (!this.alive) return;
          useAnalysis.getState().patch(path, { problem: String((error as Error).message), busy: false });
          return;
        }
        // Typing went on while it thought: this answer is about a text that is gone.
        if (!this.alive || !result || asked !== this.version) return;
        // It asked to see other files: read them, and ask again once if what it sees changed.
        if (result.needs?.length) {
          const changed = await client.provide(result.needs).catch(() => false);
          if (!this.alive || asked !== this.version) return;
          if (changed && round < 2) return this.analyze(round + 1);
        }
        const view = this.view;
        const look = options.look();
        const effects: StateEffect<unknown>[] = [setSemantic.of(semanticDecorations(view.state.doc, result.tokens ?? []))];
        effects.push(setFolds.of((result.folding ?? []).map((f) => ({ from: f.from, to: f.to }))));
        if (options.run) effects.push(setRunnables.of((result.runnables ?? []).map((r) => ({ from: r.from, kind: r.kind, name: r.name }))));
        view.dispatch({ effects });
        const diagnostics: Diagnostic[] = look.diagnostics
          ? (result.diagnostics ?? [])
              .filter((d) => d.from <= view.state.doc.length)
              .map((d) => ({
                from: Math.min(d.from, view.state.doc.length),
                to: Math.min(Math.max(d.to, d.from), view.state.doc.length),
                severity: d.severity === 'hint' ? 'info' : d.severity,
                message: d.message,
                source: rule.name,
                markClass: d.tags?.includes('unnecessary') ? 'cm-unnecessary' : undefined,
              }))
          : [];
        view.dispatch(setDiagnostics(view.state, diagnostics));
        const count = (s: string) => (result!.diagnostics ?? []).filter((d) => d.severity === s).length;
        useAnalysis.getState().patch(path, {
          symbols: result.symbols ?? [],
          errors: count('error'),
          warnings: count('warning'),
          infos: count('info') + count('hint'),
          problem: null,
          busy: false,
        });
        // A definition in this file was asked for before it was open: go there now.
        const pending = pendingReveals.get(path);
        if (pending) {
          pendingReveals.delete(path);
          let place: { from: number; to: number } | null = pending.from !== undefined ? { from: pending.from, to: pending.to ?? pending.from } : null;
          if (!place && pending.symbol && can('findSymbol')) {
            place = await client.request<{ from: number; to: number } | null>('findSymbol', { uri, name: pending.symbol }).catch(() => null);
          }
          if (place && this.alive) select(view, place.from, place.to);
        }
      }

      scheduleReferences() {
        if (this.refTimer !== null) window.clearTimeout(this.refTimer);
        if (!can('references') || !options.look().symbolHighlight) return;
        this.refTimer = window.setTimeout(() => void this.references(), 180);
      }

      async references() {
        this.refTimer = null;
        const view = this.view;
        const selection = view.state.selection.main;
        if (!selection.empty) {
          view.dispatch({ effects: setReferences.of(Decoration.none) });
          return;
        }
        const asked = this.version;
        const refs = await client
          .request<Array<{ from: number; to: number; write: boolean }>>('references', { uri, offset: selection.head, settings: options.settings(), root: options.root })
          .catch(() => []);
        if (!this.alive || asked !== this.version) return;
        const builder = new RangeSetBuilder<Decoration>();
        const sorted = (refs ?? []).filter((r) => r.to <= view.state.doc.length).sort((a, b) => a.from - b.from);
        // One occurrence is the caret's own: nothing to point at.
        if (sorted.length > 1) for (const r of sorted) builder.add(r.from, r.to, r.write ? writeMark : readMark);
        view.dispatch({ effects: setReferences.of(builder.finish()) });
      }

      destroy() {
        this.alive = false;
        if (this.timer !== null) window.clearTimeout(this.timer);
        if (this.refTimer !== null) window.clearTimeout(this.refTimer);
        client.close(uri);
        if (editorActions.get(path)?.language === rule.name) editorActions.delete(path);
        useAnalysis.getState().drop(path);
      }
    },
  );

  const extensions: Extension[] = [
    lexicalLanguage(rule.id, rule.lexical, rule.comments),
    indentUnit.of(' '.repeat(Number(rule.indent?.unit) || 4)),
    indentRules(rule),
    EditorState.languageData.of(() => [{ indentOnInput: /^\s*[}\])]$/, closeBrackets: { brackets: ['(', '[', '{', '"', "'"] } }]),
    closeBrackets(),
    // Highest, so its marks are the inner nodes and their colour wins over the lexical grammar's.
    Prec.highest(semanticField),
    foldField,
    referencesField,
    sync,
  ];

  if (options.look().folding) {
    extensions.push(providerFolds, codeFolding({ placeholderText: '⋯' }), foldGutter({ markerDOM: foldMarker }));
  }
  if (options.look().diagnostics && can('diagnostics')) extensions.push(lintGutter());
  if (options.run) extensions.push(runGutter(options.run));

  if (can('completion')) {
    extensions.push(
      autocompletion({
        override: [(context) => complete(client, uri, context, options)],
        activateOnTyping: true,
        icons: true,
        defaultKeymap: true,
      }),
    );
  }

  const hoverKeywords = new Set<string>([
    ...Object.entries(rule.lexical?.keywords ?? {}).flatMap(([, words]) => words),
  ]);
  if (can('hover')) {
    extensions.push(
      hoverTooltip(async (view, pos) => {
        // ⌘ held: the card above says it, and two would cover each other.
        if (metaHeld) return null;
        const answer = await client
          .request<{ from: number; to: number; signature: string; doc: string } | null>('hover', { uri, offset: pos, settings: options.settings(), root: options.root })
          .catch(() => null);
        if (!answer) return null;
        return {
          pos: answer.from,
          end: answer.to,
          above: true,
          create: () => ({ dom: hoverDom(answer.signature, answer.doc, hoverKeywords) }),
        };
      }, { hoverTime: 350 }),
    );
  }

  const goToDefinition = async (view: EditorView, pos: number) => {
    if (!can('definition')) return false;
    const answer = await client
      .request<
        | { from: number; to: number }
        | { external: { names: string[]; simpleName: string } }
        | { references: Array<{ from: number; to: number }> }
        | { open: { candidates: string[]; symbol?: string; from?: number; to?: number; label?: string } }
        | null
      >('definition', { uri, offset: pos, settings: options.settings(), root: options.root })
      .catch(() => null);
    if (!answer) return true;
    if ('from' in answer) {
      select(view, answer.from, answer.to);
      return true;
    }
    if ('references' in answer) {
      // already at the declaration: go to the next use, the way IntelliJ offers them
      const after = answer.references.filter((r) => r.from > pos).concat(answer.references)[0];
      const next = answer.references.find((r) => r.from > view.state.selection.main.to) ?? after;
      if (next) select(view, next.from, next.to);
      return true;
    }
    if ('open' in answer) {
      // A file by its path — a relative import, a templateUrl: the first candidate that exists.
      const candidates = (answer.open.candidates ?? []).map(String).filter((p) => p.startsWith('/')).slice(0, 24);
      const heads = candidates.length ? await window.api.lang.heads(candidates.map((p) => ({ path: p }))).catch(() => null) : null;
      const target = heads?.files.find((file) => !file.error)?.path;
      if (!target) {
        flash(view, `${answer.open.label ?? candidates[0] ?? 'That file'} is not in this folder.`);
        return true;
      }
      const reveal: { from?: number; to?: number; symbol?: string } | null =
        answer.open.from !== undefined ? { from: answer.open.from, to: answer.open.to ?? answer.open.from } : answer.open.symbol ? { symbol: answer.open.symbol } : null;
      if (target === path) {
        if (reveal && reveal.from !== undefined) select(view, reveal.from, reveal.to ?? reveal.from);
        return true;
      }
      if (reveal) pendingReveals.set(target, reveal);
      navigate({ path: target, symbol: answer.open.symbol }, path);
      return true;
    }
    if ('external' in answer) {
      const tails = can('locate') && options.root ? await client.request<string[]>('locate', { names: answer.external.names }).catch(() => []) : [];
      const found = tails.length && options.root ? await window.api.lang.locate(options.root, tails) : { ok: true, paths: [] as string[] };
      const target = found.paths[0];
      if (target) {
        pendingReveals.set(target, { symbol: answer.external.simpleName });
        navigate({ path: target, symbol: answer.external.simpleName }, path);
      } else {
        // Not in the project: the JDK's source, a dependency's, or the class read back — as IntelliJ does.
        flash(view, `Opening ${answer.external.simpleName}…`);
        const library = await window.api.lang.librarySource(answer.external.names, path).catch((error: Error) => ({ ok: false as const, error: error.message }));
        if (library.ok) {
          pendingReveals.set(library.path, { symbol: answer.external.simpleName });
          navigate({ path: library.path, symbol: answer.external.simpleName }, path);
        } else {
          flash(view, library.error);
        }
      }
    }
    return true;
  };

  extensions.push(linkField, linkHover, contextMenu);
  extensions.push(
    ViewPlugin.fromClass(
      class {
        constructor(readonly view: EditorView) {
          if (can('definition')) focusedNavigators.set(view, () => goToDefinition(view, view.state.selection.main.head));
        }
        destroy() {
          focusedNavigators.delete(this.view);
        }
      },
    ),
  );
  extensions.push(
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos === null) return false;
        event.preventDefault();
        void goToDefinition(view, pos);
        return true;
      },
    }),
  );

  extensions.push(
    Prec.high(
      keymap.of([
        { key: 'F12', run: (view) => (void goToDefinition(view, view.state.selection.main.head), true) },
        { key: 'Mod-b', run: (view) => (void goToDefinition(view, view.state.selection.main.head), true) },
        { key: 'Shift-Alt-f', run: (view) => (void format(view), true) },
        { key: 'Mod-Alt-l', run: (view) => (void format(view), true) },
        { key: 'Shift-F6', run: (view) => (void rename(view), true) },
        { key: 'Ctrl-Alt-o', run: (view) => (void optimizeImports(view), true) },
        { key: 'Alt-F7', run: (view) => findUsages(view) },
        { key: 'Alt-Shift-Mod-c', run: (view) => (void copyReference(view), true) },
        { key: 'Alt-Shift-Mod-u', run: () => (canDiagram(path, false) ? (showDiagram(path, false, false), true) : false) },
        { key: 'Alt-Mod-u', run: () => (canDiagram(path, false) ? (showDiagram(path, false, true), true) : false) },
        { key: 'Mod-Shift-=', run: (view) => unfoldAll(view) },
        { key: 'Mod-Shift--', run: (view) => foldAll(view) },
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...foldKeymap,
        ...lintKeymap,
      ]),
    ),
  );

  return extensions;
}

/**
 * Go to Declaration for the code editor that has the focus. The app's menu
 * owns ⌘B (the sidebar); when a code editor is focused it means this instead,
 * as it does in IntelliJ.
 */
export function goToDeclarationInFocusedEditor(): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (!active?.closest('.cm-editor')) return false;
  for (const [view, go] of focusedNavigators) {
    if (view.hasFocus) {
      void go();
      return true;
    }
  }
  return false;
}
const focusedNavigators = new Map<EditorView, () => Promise<boolean>>();

/** What the window around an editor can ask of it: the Format button, say. */
export const editorActions = new Map<string, { format(): Promise<boolean>; language: string }>();

async function complete(client: LanguageClient, uri: string, context: CompletionContext, options: SupportOptions): Promise<CompletionResult | null> {
  const before = context.matchBefore(/[\w$]*/);
  const charBefore = context.state.sliceDoc(Math.max(0, (before?.from ?? context.pos) - 1), before?.from ?? context.pos);
  const trigger = charBefore === '.' || charBefore === '@';
  if (!context.explicit && !trigger && (!before || before.from === before.to)) return null;
  // Not inside a comment or a string: completion there only gets in the way.
  const answer = await client
    .request<{ from: number; items: Array<{ label: string; type?: string; detail?: string; info?: string; apply?: string; snippet?: string; boost?: number }> } | null>(
      'complete',
      { uri, offset: context.pos, settings: options.settings(), root: options.root },
    )
    .catch(() => null);
  if (!answer || context.aborted) return null;
  const items: Completion[] = answer.items.slice(0, 400).map((item) => {
    const base: Completion = {
      label: item.label,
      type: item.type,
      detail: item.detail,
      info: item.info ? () => docDom(item.info!) : undefined,
      boost: item.boost,
    };
    if (item.snippet) return snippetCompletion(item.snippet, base);
    if (item.apply) base.apply = item.apply;
    return base;
  });
  return { from: answer.from, options: items, validFor: /^[\w$]*$/ };
}

function select(view: EditorView, from: number, to: number) {
  const end = Math.min(to, view.state.doc.length);
  const start = Math.min(from, end);
  view.dispatch({ selection: { anchor: start, head: end }, effects: EditorView.scrollIntoView(start, { y: 'center' }) });
  view.focus();
}

/** One change covering only what differs, so the caret and the undo stay sensible. */
export function minimalChange(before: string, after: string) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let endA = before.length;
  let endB = after.length;
  while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  return { from: start, to: endA, insert: after.slice(start, endB) };
}

/** A small, transient word in the corner of the editor. */
export function flash(view: EditorView, text: string) {
  const note = document.createElement('div');
  note.className = 'cm-flash';
  note.textContent = text;
  view.dom.appendChild(note);
  window.setTimeout(() => note.remove(), 3500);
}

/** Documentation as the provider wrote it: a little Markdown, rendered without HTML. */
function docDom(text: string): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'cm-doc';
  for (const block of text.split(/\n{2,}/)) {
    const p = document.createElement('p');
    renderInline(p, block);
    dom.appendChild(p);
  }
  return dom;
}

function renderInline(parent: HTMLElement, text: string) {
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (index > 0) parent.appendChild(document.createElement('br'));
    const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*|_[^_]+_)/);
    for (const part of parts) {
      if (!part) continue;
      let node: Node;
      if (part.startsWith('`') && part.endsWith('`')) {
        node = Object.assign(document.createElement('code'), { textContent: part.slice(1, -1) });
      } else if (part.startsWith('**')) {
        node = Object.assign(document.createElement('strong'), { textContent: part.slice(2, -2) });
      } else if (part.startsWith('_') && part.endsWith('_') && part.length > 2) {
        node = Object.assign(document.createElement('em'), { textContent: part.slice(1, -1) });
      } else {
        node = document.createTextNode(part);
      }
      parent.appendChild(node);
    }
  });
}

/**
 * The declaration, coloured by the same classes the editor uses — keywords
 * from the language's own grammar, types by their capital — then its
 * documentation under a rule. Built from text nodes only: nothing a provider
 * says can become markup.
 */
function hoverDom(signature: string, doc: string, keywords: Set<string>): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'cm-hover';
  const pre = document.createElement('pre');
  pre.className = 'cm-hover-signature';
  const lines = signature.split('\n');
  lines.forEach((line, index) => {
    // A first line that is only a qualified name is where it lives: shown quieter, above.
    if (lines.length > 1 && index === 0 && /^[\w.$]+$/.test(line)) {
      const where = document.createElement('div');
      where.className = 'cm-hover-where';
      where.textContent = line;
      dom.appendChild(where);
      return;
    }
    if (pre.childNodes.length) pre.appendChild(document.createTextNode('\n'));
    for (const part of line.split(/(\b[\w$]+\b|@[\w$]+)/)) {
      if (!part) continue;
      let cls = '';
      if (part.startsWith('@')) cls = 'tok-annotation';
      else if (keywords.has(part)) cls = 'tok-keyword';
      else if (/^[A-Z][\w$]*$/.test(part)) cls = 'tok-class';
      else if (/^\d/.test(part)) cls = 'tok-number';
      if (!cls) {
        pre.appendChild(document.createTextNode(part));
        continue;
      }
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = part;
      pre.appendChild(span);
    }
  });
  dom.appendChild(pre);
  if (doc) {
    const rule = document.createElement('div');
    rule.className = 'cm-hover-rule';
    dom.appendChild(rule);
    dom.appendChild(docDom(doc));
  }
  return dom;
}

/* --- indent guides: for every editor, whatever the language -------------- */

/**
 * Vertical guides at each indentation step, drawn as a background on the line
 * rather than as elements, so a long file costs nothing to scroll. A blank line
 * takes the guides of the lines around it, or every block would have a gap in it.
 */
export function indentGuides(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged || update.selectionSet) this.decorations = this.build(update.view);
      }
      build(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const unit = getIndentUnit(view.state) || 4;
        const tab = view.state.tabSize;
        const doc = view.state.doc;
        const widthOf = (text: string) => /^[ \t]*/.exec(text)![0].replace(/\t/g, ' '.repeat(tab)).length;
        const caretLine = doc.lineAt(view.state.selection.main.head);
        const caretLevel = Math.floor((caretLine.text.trim() ? widthOf(caretLine.text) : 0) / unit);
        for (const { from, to } of view.visibleRanges) {
          let pos = from;
          while (pos <= to) {
            const line = doc.lineAt(pos);
            let width: number;
            if (line.text.trim()) width = widthOf(line.text);
            else {
              // a blank line: the smaller of the nearest lines above and below
              let up = line.number - 1;
              while (up >= 1 && !doc.line(up).text.trim() && line.number - up < 50) up -= 1;
              let down = line.number + 1;
              while (down <= doc.lines && !doc.line(down).text.trim() && down - line.number < 50) down += 1;
              const a = up >= 1 ? widthOf(doc.line(up).text) : 0;
              const b = down <= doc.lines ? widthOf(doc.line(down).text) : 0;
              width = Math.min(a, b);
            }
            const levels = Math.floor(width / unit);
            if (levels > 0) {
              const active = caretLevel > 0 && caretLevel <= levels ? caretLevel : 0;
              builder.add(line.from, line.from, guideLine(levels, unit, active));
            }
            pos = line.to + 1;
          }
        }
        return builder.finish();
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

const guideCache = new Map<string, Decoration>();
function guideLine(levels: number, unit: number, active: number): Decoration {
  const key = `${levels}:${unit}:${active}`;
  let deco = guideCache.get(key);
  if (!deco) {
    const shown = Math.min(levels, 24);
    const images: string[] = [];
    const positions: string[] = [];
    for (let i = 0; i < shown; i += 1) {
      const colour = i + 1 === active ? 'var(--code-guide-active)' : 'var(--code-guide)';
      images.push(`linear-gradient(${colour}, ${colour})`);
      // 6px is CodeMirror's own padding at the start of a line
      positions.push(`calc(${i * unit}ch + 6px) 0`);
    }
    // Longhands only: the shorthand would reset the colour the current line is painted with.
    deco = Decoration.line({
      attributes: {
        style: `background-image: ${images.join(', ')}; background-position: ${positions.join(', ')}; background-size: 1px 100%; background-repeat: no-repeat`,
      },
    });
    guideCache.set(key, deco);
  }
  return deco;
}

/* --- a menu and a one-word question, drawn inside the editor ------------------ */

export type MenuEntry = { label: string; hint: string; run?: () => unknown; enabled: boolean; submenu?: MenuEntry[]; icon?: MkIconName; checked?: boolean } | 'separator';

const iconMarkup = new Map<string, string>();
function iconHtml(name: MkIconName | undefined): string {
  if (!name) return '';
  if (!iconMarkup.has(name)) iconMarkup.set(name, renderToStaticMarkup(createElement(MkIcon, { name })));
  return iconMarkup.get(name)!;
}

function depthOf(menu: HTMLElement) {
  return Number(menu.dataset.depth ?? 0);
}

function closeMenus() {
  document.querySelectorAll('.cm-menu').forEach((menu) => menu.remove());
}

/** The editor's context menu: the app's own menu look, in the window, closed by a click anywhere or Escape. */
export function showMenu(view: EditorView, x: number, y: number, entries: MenuEntry[], nested = false): HTMLElement {
  if (!nested) closeMenus();
  const menu = document.createElement('div');
  menu.className = 'cm-menu';
  menu.setAttribute('role', 'menu');
  // Separators at either end, or two together, are dropped: entries come and go with the file.
  const shown = entries.filter((entry, i) => entry !== 'separator' || (i > 0 && i < entries.length - 1 && entries[i - 1] !== 'separator'));
  for (const entry of shown) {
    if (entry === 'separator') {
      const line = document.createElement('div');
      line.className = 'cm-menu-sep';
      menu.appendChild(line);
      continue;
    }
    const row = document.createElement('button');
    row.className = `cm-menu-item${entry.submenu ? ' has-sub' : ''}`;
    row.disabled = !entry.enabled;
    const icon = document.createElement('span');
    icon.className = 'cm-menu-icon';
    icon.innerHTML = entry.checked ? '<span class="cm-menu-check">✓</span>' : iconHtml(entry.icon);
    const label = document.createElement('span');
    label.className = 'cm-menu-label';
    label.textContent = entry.label;
    const hint = document.createElement('kbd');
    if (entry.submenu) {
      hint.className = 'cm-menu-chevron';
      hint.innerHTML = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="m3.5 2 3 3-3 3"/></svg>';
    } else hint.textContent = entry.hint;
    row.append(icon, label, hint);
    if (entry.submenu) {
      let wait: number | null = null;
      row.addEventListener('mouseenter', () => {
        if (wait) window.clearTimeout(wait);
        wait = window.setTimeout(() => {
          if (row.classList.contains('is-open')) return;
          menu.querySelectorAll(':scope > .cm-menu-item.is-open').forEach((other) => other.classList.remove('is-open'));
          document.querySelectorAll(`.cm-menu.is-sub[data-depth="${depthOf(menu) + 1}"], .cm-menu.is-sub[data-depth="${depthOf(menu) + 2}"]`).forEach((sub) => sub.remove());
          const box = row.getBoundingClientRect();
          const sub = showMenu(view, box.right + 2, box.top - 5, entry.submenu!, true);
          sub.classList.add('is-sub');
          sub.dataset.depth = String(depthOf(menu) + 1);
          // Not enough room on the right: open to the left of the menu instead.
          const size = sub.getBoundingClientRect();
          if (box.right + 2 + size.width > window.innerWidth - 6) sub.style.left = `${Math.max(4, box.left - size.width - 2)}px`;
          row.classList.add('is-open');
        }, 110);
      });
      row.addEventListener('mouseleave', () => wait && window.clearTimeout(wait));
    } else {
      row.addEventListener('mouseenter', () => {
        menu.querySelectorAll(':scope > .cm-menu-item.is-open').forEach((other) => other.classList.remove('is-open'));
        document.querySelectorAll('.cm-menu.is-sub').forEach((sub) => {
          if (Number((sub as HTMLElement).dataset.depth) > depthOf(menu)) sub.remove();
        });
      });
      row.addEventListener('click', () => {
        closeMenus();
        void entry.run?.();
        view.focus();
      });
    }
    menu.appendChild(row);
  }
  document.body.appendChild(menu);
  // Inside the window, whichever way it has room.
  const box = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - box.width - 6))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - box.height - 6))}px`;
  if (!nested) {
    const away = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      if (event instanceof MouseEvent && (event.target as HTMLElement).closest?.('.cm-menu')) return;
      closeMenus();
      window.removeEventListener('mousedown', away, true);
      window.removeEventListener('keydown', away, true);
    };
    window.setTimeout(() => {
      window.addEventListener('mousedown', away, true);
      window.addEventListener('keydown', away, true);
    });
  }
  return menu;
}

/** A small field over a word, the way IntelliJ asks for a new name in place. Resolves to the text, or null. */
function askInline(view: EditorView, at: number, value: string, title: string): Promise<string | null> {
  return new Promise((resolve) => {
    const coords = view.coordsAtPos(at);
    const box = document.createElement('div');
    box.className = 'cm-ask';
    const label = document.createElement('span');
    label.textContent = title;
    const input = document.createElement('input');
    input.value = value;
    box.append(label, input);
    document.body.appendChild(box);
    box.style.left = `${(coords?.left ?? 100) - 4}px`;
    box.style.top = `${(coords?.bottom ?? 100) + 4}px`;
    input.focus();
    input.select();
    let done = false;
    const finish = (answer: string | null) => {
      if (done) return;
      done = true;
      box.remove();
      view.focus();
      resolve(answer);
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') finish(input.value.trim() || null);
      if (event.key === 'Escape') finish(null);
      event.stopPropagation();
    });
    input.addEventListener('blur', () => finish(null));
  });
}
