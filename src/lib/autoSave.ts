import { useStore } from '../state/store';
import type { Buffer } from '../state/types';
import { flushEdits } from './editorFlush';

/*
 * Saving without ⌘S, as Settings → Code → Editor says: a moment after typing
 * stops, or when the editor loses the focus; and in either on mode, also when
 * the window is left and when the app quits. A file that changed on disk under
 * the edit is never written over — that stays a question for the person — and
 * one whose write failed is not retried until it is edited again.
 */

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** The text whose write failed, per file: tried again only once it has changed. */
const failed = new Map<string, string>();

function style() {
  return useStore.getState().settings.codeStyle;
}
function mode(): 'off' | 'afterDelay' | 'onFocusChange' {
  return style()?.autoSave ?? 'afterDelay';
}
function delay(): number {
  const ms = Number(style()?.autoSaveDelay) || 1000;
  return Math.min(60_000, Math.max(200, ms));
}

function saveable(buffer: Buffer | undefined): buffer is Buffer {
  return Boolean(buffer && buffer.text !== buffer.savedText && !buffer.conflict && !buffer.loading && !buffer.readOnly && failed.get(buffer.path) !== buffer.text);
}

async function save(path: string) {
  const timer = timers.get(path);
  if (timer) clearTimeout(timer);
  timers.delete(path);
  flushEdits(path);
  const buffer = useStore.getState().buffers[path];
  if (!saveable(buffer)) return;
  const text = buffer.text;
  const ok = await useStore.getState().saveBuffer(path);
  if (ok) failed.delete(path);
  else if (useStore.getState().buffers[path]) failed.set(path, text);
}

/** Every edited file that can be written without asking: when the window is left, or before a quit. */
export function flushAutoSave(force = false): Promise<void> {
  if (!force && mode() === 'off') return Promise.resolve();
  flushEdits();
  return Promise.all(Object.keys(useStore.getState().buffers).map((path) => save(path))).then(() => undefined);
}

let started = false;
export function startAutoSave() {
  if (started) return;
  started = true;
  useStore.subscribe((state, prev) => {
    if (state.buffers === prev.buffers) return;
    for (const path of timers.keys()) {
      if (state.buffers[path]) continue;
      clearTimeout(timers.get(path));
      timers.delete(path);
    }
    for (const path of failed.keys()) if (!state.buffers[path]) failed.delete(path);
    if (mode() !== 'afterDelay') return;
    for (const [path, buffer] of Object.entries(state.buffers)) {
      // Only an edit restarts the wait: a save landing, a reload from disk, do not.
      if (buffer.text === prev.buffers[path]?.text) continue;
      const timer = timers.get(path);
      if (timer) clearTimeout(timer);
      timers.delete(path);
      if (saveable(buffer)) timers.set(path, setTimeout(() => void save(path), delay()));
    }
  });
  window.addEventListener('blur', () => void flushAutoSave());
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void flushAutoSave();
  });
  // The editor losing the focus — to the tree, a terminal, another file — saves what it held.
  document.addEventListener('focusout', (event) => {
    if (mode() === 'off') return;
    const from = event.target instanceof HTMLElement ? event.target.closest('.cm-editor') : null;
    if (!from) return;
    const to = event.relatedTarget;
    if (to instanceof Node && from.contains(to)) return;
    const path = from.closest('[data-editor-path]')?.getAttribute('data-editor-path');
    if (path) void save(path);
  });
}
