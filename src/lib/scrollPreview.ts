import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';

/** Which line the pointer is on, marked in the preview only — its own state, never the editor's. */
const markLine = StateEffect.define<number>();
const markedLine = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const effect of tr.effects) {
      if (effect.is(markLine)) return Decoration.set([Decoration.line({ class: 'cm-scroll-preview-target' }).range(effect.value)]);
    }
    return marks.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** The editor's state with the marker added: the same text, colours and gutters, plus one band. */
function previewState(state: EditorState): EditorState {
  return state.update({ effects: StateEffect.appendConfig.of(markedLine) }).state;
}

/**
 * The code under the scrollbar, before you jump there — the way IntelliJ shows
 * it: hovering the scrollbar opens a small window, beside the pointer, with the
 * lines at that height of the file, highlighted as the editor highlights them.
 *
 * Drawn by a second, read-only editor on the same state, so every language the
 * editor colours is coloured here too (a separate highlighter would be one more
 * thing to keep in step). It is made on the first hover and given the state
 * again only when the file changed since; moving along the bar only scrolls it.
 */

/** How many lines the window shows. */
const LINES = 11;
/** The band at the right edge that counts as the scrollbar, when the bar itself has no width (overlay scrollbars). */
const MIN_ZONE = 12;
const HIDE_AFTER_MS = 120;

class ScrollPreview {
  private mini: EditorView | null = null;
  private box: HTMLDivElement | null = null;
  private label: HTMLDivElement | null = null;
  private stale = true;
  private hideTimer: number | null = null;
  private frame = 0;
  private lastY = -1;

  constructor(private view: EditorView) {
    this.onMove = this.onMove.bind(this);
    this.onLeave = this.onLeave.bind(this);
    this.onDown = this.onDown.bind(this);
    view.scrollDOM.addEventListener('mousemove', this.onMove);
    view.scrollDOM.addEventListener('mouseleave', this.onLeave);
    view.scrollDOM.addEventListener('mousedown', this.onDown);
  }

  update(update: ViewUpdate) {
    // Only what changes what the lines look like: a moved caret is not a reason to rebuild the preview.
    if (update.docChanged || update.transactions.some((one) => one.reconfigured)) this.stale = true;
  }

  /** The width of the vertical scrollbar, or a band of the right edge when the bar overlays the text. */
  private zone(): number {
    const scroller = this.view.scrollDOM;
    return Math.max(scroller.offsetWidth - scroller.clientWidth, MIN_ZONE);
  }

  private onMove(event: MouseEvent) {
    const scroller = this.view.scrollDOM;
    // Nothing to preview in a file that fits.
    if (scroller.scrollHeight <= scroller.clientHeight + 2) return this.hideSoon();
    const rect = scroller.getBoundingClientRect();
    if (event.clientX < rect.right - this.zone() || event.clientX > rect.right) return this.hideSoon();
    if (event.buttons) return this.hide(); // dragging the thumb: the editor itself is moving
    this.lastY = event.clientY;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.show(this.lastY, rect);
    });
  }

  private onLeave() {
    this.hideSoon();
  }

  /** A click on the bar jumps there: the preview has done its job. */
  private onDown() {
    this.hide();
  }

  private show(clientY: number, rect: DOMRect) {
    if (this.hideTimer !== null) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    const view = this.view;
    // The bar's track maps the whole content height; where the pointer is, as a share of it.
    const share = Math.min(1, Math.max(0, (clientY - rect.top) / Math.max(1, rect.height)));
    const block = view.lineBlockAtHeight(share * view.contentHeight);
    const line = view.state.doc.lineAt(block.from);

    if (!this.box) this.build();
    const mini = this.mini!;
    if (this.stale) {
      mini.setState(previewState(view.state));
      this.stale = false;
    }
    mini.dispatch({ effects: [markLine.of(line.from), EditorView.scrollIntoView(line.from, { y: 'center' })] });
    this.label!.textContent = `Line ${line.number} of ${view.state.doc.lines}`;

    // Beside the pointer, left of the bar, kept inside the editor.
    const box = this.box!;
    const host = view.dom.getBoundingClientRect();
    const height = box.offsetHeight || 220;
    const top = Math.min(Math.max(clientY - host.top - height / 2, 4), Math.max(4, host.height - height - 4));
    box.style.top = `${top}px`;
    box.style.right = `${host.right - rect.right + this.zone() + 6}px`;
    box.classList.add('is-open');
  }

  private build() {
    const box = document.createElement('div');
    box.className = 'cm-scroll-preview';
    box.setAttribute('aria-hidden', 'true');
    const label = document.createElement('div');
    label.className = 'cm-scroll-preview-label';
    const holder = document.createElement('div');
    holder.className = 'cm-scroll-preview-code';
    box.append(holder, label);
    this.view.dom.appendChild(box);
    const lineHeight = this.view.defaultLineHeight || 18;
    holder.style.height = `${Math.round(lineHeight * LINES + 8)}px`;
    this.mini = new EditorView({ state: previewState(this.view.state), parent: holder });
    this.mini.dom.classList.add('cm-scroll-preview-view');
    this.mini.contentDOM.setAttribute('contenteditable', 'false');
    this.mini.contentDOM.tabIndex = -1;
    this.stale = false;
    this.box = box;
    this.label = label;
  }

  private hideSoon() {
    if (!this.box?.classList.contains('is-open') || this.hideTimer !== null) return;
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      this.hide();
    }, HIDE_AFTER_MS);
  }

  private hide() {
    this.box?.classList.remove('is-open');
  }

  destroy() {
    const scroller = this.view.scrollDOM;
    scroller.removeEventListener('mousemove', this.onMove);
    scroller.removeEventListener('mouseleave', this.onLeave);
    scroller.removeEventListener('mousedown', this.onDown);
    if (this.frame) cancelAnimationFrame(this.frame);
    if (this.hideTimer !== null) clearTimeout(this.hideTimer);
    this.mini?.destroy();
    this.box?.remove();
  }
}

const previewTheme = EditorView.theme({
  '.cm-scroll-preview': {
    position: 'absolute',
    zIndex: '30',
    width: 'min(560px, 70%)',
    display: 'none',
    flexDirection: 'column',
    pointerEvents: 'none',
    borderRadius: '8px',
    border: '1px solid var(--border-strong, rgba(255,255,255,0.14))',
    boxShadow: '0 10px 30px rgba(0,0,0,0.45)',
    overflow: 'hidden',
    background: 'var(--editor-bg, var(--bg-elevated, #1e1f22))',
  },
  '.cm-scroll-preview.is-open': { display: 'flex' },
  '.cm-scroll-preview-code': { overflow: 'hidden' },
  '.cm-scroll-preview-code .cm-editor': { height: '100%', fontSize: '0.92em' },
  '.cm-scroll-preview-code .cm-scroller': { overflow: 'hidden !important' },
  '.cm-scroll-preview-code .cm-cursorLayer, .cm-scroll-preview-code .cm-selectionLayer, .cm-scroll-preview-code .cm-panels, .cm-scroll-preview-code .cm-tooltip, .cm-scroll-preview-code .cm-scroll-preview': { display: 'none !important' },
  '.cm-scroll-preview-code .cm-activeLine, .cm-scroll-preview-code .cm-activeLineGutter': { background: 'transparent' },
  '.cm-scroll-preview-code .cm-scroll-preview-target': { background: 'color-mix(in srgb, var(--accent, #548af7) 16%, transparent)' },
  '.cm-scroll-preview-label': {
    padding: '3px 10px',
    fontSize: '11px',
    color: 'var(--text-faint, #8b8d93)',
    borderTop: '1px solid var(--border, rgba(255,255,255,0.08))',
    background: 'var(--bg-panel, rgba(0,0,0,0.15))',
  },
});

export function scrollPreview(): Extension {
  return [ViewPlugin.fromClass(ScrollPreview), previewTheme];
}
