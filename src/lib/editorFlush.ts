/**
 * Typing in a large file reaches the store a moment late, coalesced, so each
 * keystroke does not hand every subscriber a new copy of a megabyte. What has
 * not reached it yet is held here, per path, for whoever reads the buffer to
 * write it: a save, an automatic save, Save All.
 */
const pending = new Map<string, () => void>();

export function holdEdit(path: string, push: () => void) {
  pending.set(path, push);
}

export function dropEdit(path: string, push?: () => void) {
  if (!push || pending.get(path) === push) pending.delete(path);
}

/** Hand the store whatever the editor of `path` (or of every path) still holds. */
export function flushEdits(path?: string) {
  if (path !== undefined) {
    const push = pending.get(path);
    pending.delete(path);
    push?.();
    return;
  }
  const all = [...pending.values()];
  pending.clear();
  for (const push of all) push();
}
