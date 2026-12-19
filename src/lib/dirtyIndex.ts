/**
 * Unsaved buffers by folder, worked out once per change to the buffers.
 *
 * Each row of the file tree used to count its own unsaved files by walking
 * every buffer, inside a store selector. A selector runs on every store
 * update, so a tree of a few hundred rows walked every buffer a few hundred
 * times for each title change, busy dot or folder listing. In a real window
 * with eleven sessions that was a tenth of a core. The rows now read one map,
 * built when the buffers object changes.
 */
type BufferLike = { text?: string; savedText?: string };

let lastBuffers: unknown = null;
let lastIndex: ReadonlyMap<string, number> = new Map();
let lastTotal = 0;

/** For every path, how many unsaved buffers are at it or under it. */
export function dirtyIndex(buffers: Record<string, BufferLike>): ReadonlyMap<string, number> {
  if (buffers === lastBuffers) return lastIndex;
  const index = new Map<string, number>();
  let total = 0;
  for (const [path, buffer] of Object.entries(buffers)) {
    if (buffer.text === buffer.savedText) continue;
    total += 1;
    let at = path;
    for (;;) {
      index.set(at, (index.get(at) ?? 0) + 1);
      const cut = at.lastIndexOf('/');
      if (cut <= 0) break;
      at = at.slice(0, cut);
    }
  }
  lastBuffers = buffers;
  lastIndex = index;
  lastTotal = total;
  return index;
}

/** How many buffers are unsaved in all: read from the same pass, not by comparing every buffer's text again. */
export function dirtyTotal(buffers: Record<string, BufferLike>): number {
  dirtyIndex(buffers);
  return lastTotal;
}

/** How many unsaved buffers are at `path` or anywhere under it. */
export function dirtyUnder(buffers: Record<string, BufferLike>, path: string): number {
  return dirtyIndex(buffers).get(path.length > 1 ? path.replace(/\/$/, '') : path) ?? 0;
}
