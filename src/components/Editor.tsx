import { useEffect, useRef, useState } from 'react';
import { markLineShown, wantedLine } from '../lib/editorReveal';
import { Annotation, EditorState, Transaction, type Extension, type Text } from '@codemirror/state';
import { docText } from '../lib/docText';
import { dropEdit, holdEdit } from '../lib/editorFlush';
import { EditorView, keymap, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import {
  HighlightStyle,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
  StreamLanguage,
} from '@codemirror/language';
import { Tag, tags } from '@lezer/highlight';
import { opensYamlBlock, xmlSpans, yamlSpans, type Span } from '../lib/preview';
import { javascript } from '@codemirror/lang-javascript';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { html } from '@codemirror/lang-html';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { useStore } from '../state/store';
import { foldGutter, codeFolding } from '@codemirror/language';
import { closeBrackets } from '@codemirror/autocomplete';
import { tokenHighlight } from '../lib/languages/lexical';
import { languageFor as extensionLanguageFor, onLanguageRules } from '../lib/languages/host';
import { languageSupport, indentGuides, flash, minimalChange } from '../lib/languages/editorSupport';
import { editorChrome } from '../lib/languages/editorChrome';
import { xmlFolding } from '../lib/xmlFolding';
import { foldMarker } from '../lib/bracketFold';
import { settingsFor } from '../lib/languages/config';
import { scrollPreview } from '../lib/scrollPreview';

/**
 * The editing surface.
 *
 * CodeMirror rather than a textarea: selection, undo, search and a cursor that
 * behaves are not things worth reimplementing, and the app already carries xterm
 * for the same reason on the terminal side.
 *
 * The component owns the view and keeps it alive across renders — a code editor
 * that is torn down and rebuilt loses the scroll position, the selection and the
 * undo history, which is most of what makes it feel like an editor.
 */

/** The app's own palette, so a file reads like part of the window and not like a guest. */
export const editorTheme = EditorView.theme(
  {
    // Every colour is the code theme's (see lib/languages/codeStyle.ts), which
    // by default is the app's own palette.
    '&': { color: 'var(--code-fg, var(--text))', backgroundColor: 'var(--code-bg, var(--bg))', height: '100%' },
    '.cm-content': {
      caretColor: 'var(--code-caret, var(--accent))',
      fontFamily: 'var(--editor-font, "JetBrains Mono", "SF Mono", Menlo, ui-monospace, monospace)',
      fontSize: 'var(--editor-size, 12.5px)',
      letterSpacing: 'var(--code-letter-spacing, 0)',
      fontVariantLigatures: 'var(--code-ligatures, none)',
      padding: '8px 0 8px 6px',
    },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--code-caret, var(--accent))' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
      backgroundColor: 'var(--code-selection, color-mix(in srgb, var(--accent) 22%, transparent))',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--code-gutter, var(--bg))',
      color: 'var(--code-line-number, var(--text-faint))',
      // The line between the gutter and the text, as IntelliJ draws it.
      border: 'none',
      borderRight: '1px solid var(--code-gutter-border, color-mix(in srgb, var(--border) 70%, transparent))',
      paddingRight: '2px',
    },
    '.cm-lineNumbers .cm-gutterElement.cm-gutter-hover': { color: 'var(--code-active-line-number, var(--text))' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--code-active-line-number, var(--text-dim))' },
    '.cm-activeLine': { backgroundColor: 'var(--code-active-line, color-mix(in srgb, var(--accent) 5%, transparent))' },
    '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--code-caret, var(--accent)) 16%, transparent)' },
    '.cm-searchMatch': { backgroundColor: 'var(--code-search, color-mix(in srgb, var(--warn) 24%, transparent))' },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'color-mix(in srgb, var(--code-search, var(--warn)) 180%, transparent)',
    },
    '.cm-run-gutter .cm-gutterElement': { padding: '0 2px 0 4px', display: 'flex', alignItems: 'center' },
    '.cm-run-marker': { color: 'var(--ok)', cursor: 'pointer', display: 'flex', alignItems: 'center', opacity: '0.9' },
    '.cm-run-marker:hover': { color: 'color-mix(in srgb, var(--ok) 80%, white)', opacity: '1' },
    '.cm-symbol-ref': { backgroundColor: 'var(--code-symbol)', borderRadius: '2px' },
    '.cm-symbol-ref.is-write': { backgroundColor: 'var(--code-symbol-write)' },
    '.cm-lintRange-warning': {
      backgroundImage: 'none',
      textDecoration: 'underline wavy var(--code-warning)',
      textDecorationSkipInk: 'none',
      textUnderlineOffset: '3px',
    },
    '.cm-lintRange-info, .cm-lintRange-hint': {
      backgroundImage: 'none',
      textDecoration: 'underline dotted var(--code-info)',
      textUnderlineOffset: '3px',
    },
    '.cm-lintRange-error': {
      backgroundImage: 'none',
      backgroundColor: 'color-mix(in srgb, var(--code-error) 12%, transparent)',
      textDecoration: 'underline wavy var(--code-error)',
      textDecorationSkipInk: 'none',
      textUnderlineOffset: '3px',
      borderRadius: '2px',
    },
    '.cm-unnecessary': { opacity: '0.5', textDecoration: 'none', backgroundColor: 'transparent' },
    // The gutter's marks in the theme's colours: a dot per line, not CodeMirror's own pictures.
    '.cm-gutter-lint': { width: '12px' },
    '.cm-gutter-lint .cm-gutterElement': { padding: '0', display: 'flex', alignItems: 'center', justifyContent: 'center' },
    '.cm-lint-marker': { width: '7px', height: '7px', borderRadius: '50%', backgroundImage: 'none', content: 'none' },
    '.cm-lint-marker-error': { backgroundColor: 'var(--code-error)', boxShadow: '0 0 0 2px color-mix(in srgb, var(--code-error) 25%, transparent)' },
    '.cm-lint-marker-warning': { backgroundColor: 'var(--code-warning)' },
    '.cm-lint-marker-info': { backgroundColor: 'var(--code-info)', opacity: '0.7' },
    '.cm-tooltip-lint': { padding: '0', border: '1px solid var(--border)', borderRadius: 'var(--r-md)', overflow: 'hidden' },
    '.cm-diagnostic': { padding: '6px 10px 6px 12px', fontSize: 'var(--fs-sm)', borderLeftWidth: '3px' },
    '.cm-diagnosticSource': { color: 'var(--text-faint)', fontSize: 'var(--fs-xs)', marginTop: '2px' },
    '.cm-tooltip': { borderRadius: 'var(--r-md)', boxShadow: '0 8px 28px rgba(0, 0, 0, 0.35)' },
    '.cm-tooltip-hover': { border: '1px solid var(--border)' },
    '.cm-tooltip-autocomplete': { border: '1px solid var(--border)', overflow: 'hidden' },
    '.cm-tooltip-autocomplete ul li': { padding: '2px 8px 2px 4px' },
    '.cm-completionIcon': { width: '1.1em', opacity: '0.9', paddingRight: '6px' },
    '.cm-completionMatchedText': { textDecoration: 'none', color: 'var(--accent)', fontWeight: '600' },
    '.cm-diagnostic-error': { borderLeftColor: 'var(--code-error)' },
    '.cm-diagnostic-warning': { borderLeftColor: 'var(--code-warning)' },
    '.cm-diagnostic-info': { borderLeftColor: 'var(--code-info)' },
    '.cm-foldGutter .cm-gutterElement': { color: 'var(--code-line-number, var(--text-faint))', cursor: 'pointer', padding: '0 2px' },
    '.cm-foldPlaceholder': {
      backgroundColor: 'color-mix(in srgb, var(--code-fg, var(--text)) 10%, transparent)',
      border: 'none',
      color: 'var(--code-line-number, var(--text-faint))',
      padding: '0 4px',
    },
    '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--editor-font, ui-monospace, monospace)', fontSize: 'var(--fs-sm)' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent-soft)', color: 'var(--text)' },
    '.cm-completionDetail': { color: 'var(--text-faint)', fontStyle: 'normal', marginLeft: '8px' },
    '.cm-completionInfo, .cm-hover': { maxWidth: '520px', padding: '6px 10px', fontSize: 'var(--fs-sm)', lineHeight: '1.5' },
    '.cm-hover-signature': {
      margin: '0 0 4px',
      fontFamily: 'var(--editor-font, ui-monospace, monospace)',
      fontSize: 'var(--fs-sm)',
      whiteSpace: 'pre-wrap',
      color: 'var(--text)',
    },
    '.cm-hover': { padding: '8px 12px', maxWidth: '560px' },
    '.cm-right-margin': { position: 'absolute', top: '0', width: '1px', background: 'color-mix(in srgb, var(--text) 10%, transparent)', pointerEvents: 'none', zIndex: '0' },
    '.cm-bookmark-gutter .cm-gutterElement': { width: '12px', display: 'flex', alignItems: 'center', justifyContent: 'center' },
    '.cm-bookmark-mark': { color: 'var(--warn)', display: 'inline-flex' },
    '.cm-blame-gutter': { borderRight: '1px solid var(--border)' },
    '.cm-blame-gutter .cm-gutterElement': { padding: '0 10px 0 8px', minWidth: '150px', textAlign: 'left' },
    '.cm-blame-mark': { color: 'var(--text-dim)', fontSize: '0.88em', cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit' },
    '.cm-blame-mark:hover': { color: 'var(--accent)', textDecoration: 'underline' },
    '.cm-menu-check': { color: 'var(--accent)', fontWeight: '700' },
    '.cm-breakpoint-gutter .cm-gutterElement': { width: '16px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' },
    '.cm-breakpoint-gutter .cm-gutterElement.cm-gutter-hover:empty::after, .cm-breakpoint-gutter .cm-gutterElement:hover:empty::after': { content: '""', width: '10px', height: '10px', borderRadius: '50%', background: 'color-mix(in srgb, var(--danger) 35%, transparent)' },
    '.cm-bp': { display: 'inline-block', width: '11px', height: '11px', borderRadius: '50%', background: 'var(--danger)', boxShadow: '0 0 0 1px rgba(0,0,0,0.25)' },
    '.cm-bp.is-off': { background: 'transparent', border: '1.5px solid var(--danger)', width: '9px', height: '9px' },
    '.cm-bp-line': { background: 'color-mix(in srgb, var(--danger) 12%, transparent)' },
    '.cm-exec-line': { background: 'color-mix(in srgb, var(--accent) 22%, transparent) !important' },
    '.cm-exec-arrow': { color: 'var(--accent)', display: 'inline-flex' },
    '.cm-lineNumbers .cm-gutterElement': { cursor: 'pointer' },
    '.cm-quick': {
      position: 'fixed', zIndex: '60', transform: 'translateY(-100%)', background: 'var(--bg-elevated)', border: '1px solid var(--border-strong)',
      borderRadius: '8px', boxShadow: '0 10px 30px rgba(0,0,0,0.35)', pointerEvents: 'none', fontSize: 'var(--fs-sm)',
    },
    '.cm-quick-origin': { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '7px', paddingTop: '6px', borderTop: '1px solid var(--border)', color: 'var(--text-dim)' },
    '.cm-quick-origin svg': { width: '13px', height: '13px' },
    '.cm-hover-where': { color: 'var(--text-faint)', fontSize: 'var(--fs-xs)', fontFamily: 'var(--editor-font, ui-monospace, monospace)', marginBottom: '3px' },
    '.cm-hover-signature span.tok-keyword': { fontWeight: '600' },
    '.cm-hover-rule': { height: '1px', background: 'var(--border)', margin: '7px -12px 6px' },
    '.cm-doc': { color: 'var(--text-dim)' },
    '.cm-doc strong': { color: 'var(--text)', fontWeight: '600' },
    '.cm-doc p': { margin: '4px 0' },
    '.cm-doc code': { fontFamily: 'var(--editor-font, ui-monospace, monospace)', color: 'var(--syn-string)' },
    '.cm-flash': {
      position: 'absolute',
      right: '14px',
      bottom: '10px',
      zIndex: '20',
      padding: '5px 9px',
      borderRadius: 'var(--r-sm)',
      background: 'var(--bg-panel)',
      border: '1px solid var(--border)',
      color: 'var(--text-dim)',
      fontSize: 'var(--fs-sm)',
    },
    '.cm-tooltip, .cm-panels': { backgroundColor: 'var(--bg-panel)', color: 'var(--text)', borderColor: 'var(--border)' },
    '.cm-panels input, .cm-panels button': {
      color: 'var(--text)',
      backgroundColor: 'var(--bg-input)',
      border: '1px solid var(--border)',
      borderRadius: 'var(--r-sm)',
    },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
      backgroundColor: 'var(--code-bracket, color-mix(in srgb, var(--accent) 20%, transparent))',
      outline: 'none',
    },
    '.cm-scroller': { overflow: 'auto', position: 'relative', lineHeight: 'var(--code-line-height, 1.6)' },
    '.cm-panels input': { fontSize: 'var(--fs-md)' },
  },
  // Everything CodeMirror would colour by itself is coloured above from the
  // theme's tokens, so its own dark-or-light defaults never show either way.
  { dark: true },
);

/**
 * The tokens YAML and XML are painted with, named the way the preview names
 * them so the two cannot drift apart.
 */
const INK = {
  key: 'var(--syn-fn)',
  str: 'var(--syn-string)',
  num: 'var(--syn-number)',
  const: 'var(--syn-keyword)',
  quiet: 'var(--syn-comment)',
  tag: 'var(--syn-tag)',
  punct: 'var(--syn-punct)',
};

const yamlTags = {
  'x-name': Tag.define(),
  'x-attr': Tag.define(),
  'x-value': Tag.define(),
  'x-comment': Tag.define(),
  'x-pi': Tag.define(),
  'y-key': Tag.define(),
  'y-colon': Tag.define(),
  'y-dash': Tag.define(),
  'y-str': Tag.define(),
  'y-num': Tag.define(),
  'y-const': Tag.define(),
  'y-anchor': Tag.define(),
  'y-block': Tag.define(),
  'y-tag': Tag.define(),
  'y-punct': Tag.define(),
  'y-comment': Tag.define(),
  'y-doc': Tag.define(),
};

/**
 * YAML and XML, tokenised by the same rules the preview paints with.
 *
 * Not a grammar: this asks `yamlSpans` where the colours go, which is the same
 * question the preview asks, so a file being edited looks like the same file
 * being read. Nothing is parsed twice and nothing can disagree — the rules live
 * in one place and both callers use them.
 */
function previewLanguage(spansFor: (line: string, state: LineState) => Span[], commentTokens: { line?: string; block?: { open: string; close: string } }) {
  return StreamLanguage.define<LineState>({
    name: 'preview',
    // What ⌘/ wraps a line in: without it, toggling a comment did nothing.
    languageData: { commentTokens },
    startState: () => ({ inBlock: false, blockIndent: -1 }),
    token(stream, state) {
      if (stream.sol()) {
        const line = stream.string;
        state.spans = spansFor(line, state);
        state.at = 0;
      }
      const spans = state.spans ?? [];
      const next = spans[state.at ?? 0];
      // Nothing coloured from here on: take the rest of the line plainly.
      if (!next) {
        stream.skipToEnd();
        return null;
      }
      if (stream.pos < next.from) {
        // The gap before the next coloured stretch, left exactly as it is.
        stream.pos = next.from;
        return null;
      }
      stream.pos = next.to;
      state.at = (state.at ?? 0) + 1;
      return next.cls;
    },
    tokenTable: yamlTags,
  });
}

type LineState = { inBlock: boolean; blockIndent: number; spans?: Span[]; at?: number };

/**
 * YAML, with the one piece of state a line cannot work out for itself:
 * everything under a `|` or a `>` is text, however much it looks like YAML.
 */
const yamlLanguage = previewLanguage((line, state) => {
  const indent = line.length - line.trimStart().length;
  if (state.inBlock && line.trim() && indent <= state.blockIndent) state.inBlock = false;
  const spans = yamlSpans(line, state.inBlock);
  if (!state.inBlock && opensYamlBlock(line)) {
    state.inBlock = true;
    state.blockIndent = indent;
  }
  return spans;
}, { line: '#' });

const xmlLanguage = previewLanguage((line, state) => {
  const answer = xmlSpans(line, state.inBlock);
  state.inBlock = answer.inComment;
  return answer.spans;
}, { block: { open: '<!--', close: '-->' } });

/*
 * Standard tags are painted by class (`tok-keyword`, `tok-string`…) by
 * `tokenHighlight`, so the code theme the person picked styles every language,
 * the ones CodeMirror ships included. These are the preview's own, in the
 * preview's colours.
 */
void tags;
export const previewHighlight = HighlightStyle.define([
  { tag: yamlTags['y-key'], color: INK.key },
  { tag: yamlTags['y-colon'], color: INK.quiet },
  { tag: yamlTags['y-dash'], color: INK.quiet },
  { tag: yamlTags['y-str'], color: INK.str },
  { tag: yamlTags['y-num'], color: INK.num },
  { tag: yamlTags['y-const'], color: INK.const },
  { tag: yamlTags['y-anchor'], color: INK.const },
  { tag: yamlTags['y-block'], color: INK.tag },
  { tag: yamlTags['y-tag'], color: INK.tag },
  { tag: yamlTags['y-punct'], color: INK.punct },
  { tag: yamlTags['y-comment'], color: INK.quiet, fontStyle: 'italic' },
  { tag: yamlTags['y-doc'], color: INK.quiet },
  { tag: yamlTags['x-name'], color: INK.key },
  { tag: yamlTags['x-attr'], color: INK.tag },
  { tag: yamlTags['x-value'], color: INK.str },
  { tag: yamlTags['x-comment'], color: INK.quiet, fontStyle: 'italic' },
  { tag: yamlTags['x-pi'], color: INK.const },
]);

/** Enough languages to cover what is actually in these repositories. */
function builtInLanguage(path: string): Extension[] {
  const name = path.toLowerCase();
  const ext = name.slice(name.lastIndexOf('.') + 1);
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts'].includes(ext)) {
    return [javascript({ typescript: ext.startsWith('t'), jsx: ext.endsWith('x') })];
  }
  if (['css', 'scss', 'less'].includes(ext)) return [css()];
  if (['json', 'jsonc'].includes(ext) || name.endsWith('.json')) return [json()];
  if (['md', 'markdown', 'mdx'].includes(ext)) return [markdown()];
  if (['html', 'htm', 'vue', 'svelte'].includes(ext)) return [html()];
  if (['py', 'pyi'].includes(ext)) return [python()];
  if (['sql'].includes(ext)) return [sql()];
  // Shell, config and everything else: no grammar, but still an editor.
  /*
   * The two the app already knows how to draw beautifully. Editing one used to
   * be a wall of grey with a shell tokenizer guessing at it, which is a strange
   * thing to offer beside a preview that reads perfectly — so the editor asks
   * the preview's own rules where the colours go.
   */
  if (['yaml', 'yml'].includes(ext)) return [yamlLanguage];
  if (['xml', 'xsd', 'xsl', 'xslt', 'svg', 'plist', 'pom'].includes(ext)) return [xmlLanguage, xmlFolding()];
  if (['sh', 'zsh', 'bash', 'env', 'conf', 'ini', 'toml', 'properties', 'gitignore', 'dockerignore'].includes(ext) || /(^|\/)(dockerfile|makefile)$/.test(name)) {
    return [StreamLanguage.define({ ...simpleShell, languageData: { commentTokens: { line: '#' } } })];
  }
  return [];
}

/**
 * What a file is edited with: the language an installed extension speaks for
 * it, when one does, and otherwise the grammars the app carries itself — with
 * folding and bracket closing either way.
 */
export function languageExtensions(
  path: string,
  root: string | null,
  run?: (debug: boolean) => void,
  hooks: { findInProject?: (text: string, target?: { declaration: number | null; qualified: string | null }) => void; renameFile?: (name: string) => Promise<string | null> } = {},
): Extension[] {
  const rule = extensionLanguageFor(path);
  if (rule && rule.source) {
    return [
      languageSupport({
        rule,
        path,
        root,
        settings: () => {
          const state = useStore.getState();
          return settingsFor(rule.from, state.extensions.workbench, state.settings.languageConfig);
        },
        look: () => {
          const style = useStore.getState().settings.codeStyle;
          return { diagnostics: style.diagnostics, symbolHighlight: style.symbolHighlight, folding: style.folding };
        },
        run,
        findInProject: hooks.findInProject,
        renameFile: hooks.renameFile,
      }),
    ];
  }
  const builtIn = builtInLanguage(path);
  const folding = useStore.getState().settings.codeStyle.folding && builtIn.length
    ? [codeFolding({ placeholderText: '⋯' }), foldGutter({ markerDOM: foldMarker })]
    : [];
  return [...builtIn, ...folding, closeBrackets()];
}

/** A deliberately small grammar: comments and quotes are most of what helps here. */
const simpleShell = {
  token(stream: { eatSpace(): boolean; skipToEnd(): void; next(): string | void; match(re: RegExp): unknown; eol(): boolean; peek(): string | void }) {
    if (stream.eatSpace()) return null;
    const ch = stream.next();
    if (ch === '#') {
      stream.skipToEnd();
      return 'comment';
    }
    if (ch === '"' || ch === "'") {
      while (!stream.eol()) if (stream.next() === ch) break;
      return 'string';
    }
    return null;
  },
};

interface Props {
  path: string;
  /** The folder this file was opened from: where a language looks for other files. */
  root?: string | null;
  /** Run what this file can run; given, the editor draws ▶ beside it. */
  onRun?: (debug: boolean) => void;
  /** Find Usages across the folder. */
  onFindInProject?: (text: string, target?: { declaration: number | null; qualified: string | null }) => void;
  /** Rename this file: a renamed class takes its file with it. */
  onRenameFile?: (name: string) => Promise<string | null>;
  /** Called on ⌘S and on Ctrl+S — both, deliberately. */
  onSave(): void;
  onSelection(from: number, to: number, text: string): void;
}

function takeWantedLine(view: EditorView, path: string, mounting = false) {
  const wanted = wantedLine(path, mounting);
  // Nothing read yet: the line waits for the text to arrive.
  if (!wanted || !view.state.doc.length) return;
  markLineShown(path);
  const doc = view.state.doc;
  const line = doc.line(Math.min(Math.max(1, wanted.line), doc.lines));
  const at = Math.min(line.to, line.from + Math.max(0, (wanted.column ?? 1) - 1));
  // A search result asks for the match itself selected, not just the caret before it.
  const head = wanted.endColumn ? Math.min(line.to, line.from + Math.max(0, wanted.endColumn - 1)) : at;
  view.dispatch({ selection: { anchor: at, head }, effects: EditorView.scrollIntoView(at, { y: 'center' }) });
  view.focus();
}

/** Marks a change this component made to match the store, rather than a keystroke. */
const fromStore = Annotation.define<boolean>();

/** From this size a document's typing reaches the store coalesced rather than per keystroke. */
const LARGE_DOC = 200_000;
const PUSH_SETTLE_MS = 150;

export function Editor({ path, root = null, onSave, onSelection, onRun, onFindInProject, onRenameFile }: Props) {
  const hooksRef = useRef({ onFindInProject, onRenameFile });
  hooksRef.current = { onFindInProject, onRenameFile };
  const runRef = useRef(onRun);
  runRef.current = onRun;
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  /** The text this editor last handed the store, so its echo is recognised without copying the document. */
  const pushedRef = useRef<string | null>(null);
  // Held in refs so the extensions built once can still reach the latest handler
  // without rebuilding the editor — rebuilding costs the undo history.
  const saveRef = useRef(onSave);
  const selectionRef = useRef(onSelection);
  saveRef.current = onSave;
  selectionRef.current = onSelection;
  const pushTimer = useRef<number | null>(null);
  /** Typing not yet handed to the store, with the file it belongs to: the editor may have moved on to another by the time it goes. */
  const pendingDoc = useRef<{ doc: Text; path: string } | null>(null);
  // One function per editor, so `dropEdit` tells its own hold from another editor's of the same file.
  const flushPush = useRef(() => {
    const held = pendingDoc.current;
    if (held) pushNow(held.doc, held.path);
  }).current;
  function pushNow(doc: Text, forPath: string) {
    if (pushTimer.current !== null) window.clearTimeout(pushTimer.current);
    pushTimer.current = null;
    pendingDoc.current = null;
    dropEdit(forPath, flushPush);
    const typed = docText(doc);
    pushedRef.current = typed;
    useStore.getState().editBuffer(forPath, typed);
  }

  const text = useStore((s) => s.buffers[path]?.text ?? '');
  const readOnly = useStore((s) => s.buffers[path]?.readOnly ?? false);
  const editBuffer = useStore((s) => s.editBuffer);
  const style = useStore((s) => s.settings.codeStyle);
  const languagesOff = useStore((s) => s.settings.languagesOff);
  /*
   * A language arriving or leaving (an extension switched on or off) is a
   * different editor: rebuilt once, for that, and never for anything less.
   */
  const [rulesVersion, setRulesVersion] = useState(0);
  useEffect(() => {
    const stop = onLanguageRules(() => setRulesVersion((n) => n + 1));
    return () => {
      stop();
    };
  }, []);
  const lookKey = `${style.indentGuides}|${style.diagnostics}|${style.folding}|${style.symbolHighlight}|${style.lineNumbers}|${style.showRightMargin}|${style.rightMargin}|${style.softWrap}|${languagesOff.join(',')}`;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: useStore.getState().buffers[path]?.text ?? '',
        extensions: [
          editorChrome(path, flash),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          history(),
          indentOnInput(),
          bracketMatching(),
          highlightSelectionMatches(),
          syntaxHighlighting(tokenHighlight),
          syntaxHighlighting(previewHighlight),
          editorTheme,
          // Hovering the scrollbar shows the code at that height, as IntelliJ does.
          scrollPreview(),
          ...languageExtensions(path, root, onRun ? (debug) => runRef.current?.(debug) : undefined, {
            findInProject: (text, target) => hooksRef.current.onFindInProject?.(text, target),
            renameFile: async (name) => (hooksRef.current.onRenameFile ? hooksRef.current.onRenameFile(name) : 'This file cannot be renamed from here.'),
          }),
          ...(useStore.getState().settings.codeStyle.indentGuides ? [indentGuides()] : []),
          /*
           * Both chords save. ⌘S is what macOS means, and Ctrl+S is what fingers
           * that have used every other editor mean — refusing the second one to
           * be correct about the platform would only ever be an obstacle.
           */
          keymap.of([
            { key: 'Mod-s', preventDefault: true, run: () => (saveRef.current(), true) },
            { key: 'Ctrl-s', preventDefault: true, run: () => (saveRef.current(), true) },
            ...searchKeymap,
            ...historyKeymap,
            ...defaultKeymap,
            indentWithTab,
          ]),
          EditorState.readOnly.of(readOnly),
          EditorView.updateListener.of((update) => {
            // A change this component made to match the store is not somebody
            // typing, and reporting it as one wiped the very thing that caused
            // it: `editBuffer` clears `reloadedAt`, so the "a session just
            // changed this file" notice was erased within a frame of appearing,
            // every time — visible only on the preview-only view, where no
            // editor is mounted to erase it.
            if (update.docChanged && !update.transactions.some((one) => one.annotation(fromStore))) {
              const doc = update.state.doc;
              const buffer = useStore.getState().buffers[path];
              /*
               * A small file, or the first edit to a clean one, goes to the store
               * at once, so the unsaved mark and the close prompt see it. In a
               * large file the later keystrokes are coalesced: one copy of the
               * text a moment after typing stops, or sooner if something saves.
               */
              if (doc.length < LARGE_DOC || !buffer || buffer.text === buffer.savedText) pushNow(doc, path);
              else {
                if (pushTimer.current !== null) window.clearTimeout(pushTimer.current);
                pendingDoc.current = { doc, path };
                holdEdit(path, flushPush);
                pushTimer.current = window.setTimeout(flushPush, PUSH_SETTLE_MS);
              }
            }
            if (update.selectionSet) {
              const { from, to } = update.state.selection.main;
              selectionRef.current(
                update.state.doc.lineAt(from).number,
                update.state.doc.lineAt(to).number,
                update.state.sliceDoc(from, to),
              );
            }
          }),
        ],
      }),
    });
    viewRef.current = view;
    view.focus();
    takeWantedLine(view, path, true);
    const onReveal = (event: Event) => {
      if ((event as CustomEvent<{ path: string }>).detail?.path === path) takeWantedLine(view, path);
    };
    window.addEventListener('editor-reveal', onReveal);
    return () => {
      window.removeEventListener('editor-reveal', onReveal);
      // Whatever was typed and not yet handed over goes before the editor does.
      flushPush();
      view.destroy();
      viewRef.current = null;
    };
    // Rebuilt only when the file, or what the editor is made of, changes — never on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, readOnly, rulesVersion, lookKey]);

  /*
   * Text that arrived from somewhere other than typing — a session rewriting the
   * file, or a revert. Written into the document only when it genuinely differs,
   * or every keystroke would be echoed back into the editor it came from.
   */
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // The editor's own typing coming back from the store: nothing to write, and no copy of the document to make.
    if (text === pushedRef.current) return;
    // Typing not yet handed over is newer than anything the store holds.
    if (pendingDoc.current) return;
    const current = docText(view.state.doc);
    if (current === text) return;
    view.dispatch({
      /*
       * Only the part that differs. One replace of the whole document dropped
       * every breakpoint and bookmark in it — they sit on positions, and a
       * replaced range takes its markers along — and the debugger then kept
       * the shorter list.
       */
      changes: minimalChange(current, text),
      // Keep the caret where it was when the new text is long enough to hold it.
      selection: { anchor: Math.min(view.state.selection.main.anchor, text.length) },
      /*
       * And it is not somebody's edit to undo either: `history` leaves a
       * transaction carrying this annotation out of the undo stack. Without it a
       * file rewritten by a session landed in that stack, so the next Cmd+Z put
       * the old text back and marked the buffer dirty against what is really on
       * disk — an undo that makes a conflict out of nothing.
       */
      annotations: [fromStore.of(true), Transaction.addToHistory.of(false)],
    });
    takeWantedLine(view, path);
  }, [text]);

  void editBuffer;
  return <div className="editor-host" ref={hostRef} data-editor-path={path} />;
}
