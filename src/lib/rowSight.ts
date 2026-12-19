import { useCallback, useEffect, useRef, useState } from 'react';

/*
 * Which tree rows are near the visible part of their scroll box.
 *
 * A row drawn in full holds a dozen store subscriptions, and some ask the
 * main process about their file. A large folder opened in the tree mounted
 * every one of its rows, and each of them ran its selectors on every store
 * update from then on. Rows away from the view are drawn as just their icon
 * and name, and become the full row as they come within a screen of it.
 */

/** How far beyond the visible part a row is drawn in full already: a fast scroll should not show the plain ones. */
const MARGIN = '600px 0px';

type Watch = { observer: IntersectionObserver; setters: Map<Element, (near: boolean) => void> };
const watches = new WeakMap<Element, Watch>();
let viewportWatch: Watch | null = null;

function watchFor(root: Element | null): Watch {
  if (!root) {
    if (!viewportWatch) viewportWatch = makeWatch(null);
    return viewportWatch;
  }
  let watch = watches.get(root);
  if (!watch) watches.set(root, (watch = makeWatch(root)));
  return watch;
}

function makeWatch(root: Element | null): Watch {
  const setters = new Map<Element, (near: boolean) => void>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) setters.get(entry.target)?.(entry.isIntersecting);
    },
    { root, rootMargin: MARGIN },
  );
  return { observer, setters };
}

/**
 * Whether the element given to the returned ref is within a screen of being
 * seen. `start` is the answer before the first measurement. Without
 * IntersectionObserver (tests), every row counts as near.
 */
export function useNearView(start: boolean | (() => boolean) = false): [boolean, (el: HTMLElement | null) => void] {
  const supported = typeof IntersectionObserver !== 'undefined';
  const [near, setNear] = useState(() => !supported || (typeof start === 'function' ? start() : start));
  const current = useRef<{ el: HTMLElement; watch: Watch } | null>(null);
  const ref = useCallback(
    (el: HTMLElement | null) => {
      if (!supported) return;
      const was = current.current;
      if (was?.el === el) return;
      if (was) {
        was.watch.observer.unobserve(was.el);
        was.watch.setters.delete(was.el);
        current.current = null;
      }
      if (!el) return;
      const watch = watchFor(el.closest('.files-tree-scroll'));
      watch.setters.set(el, setNear);
      watch.observer.observe(el);
      current.current = { el, watch };
    },
    [supported],
  );
  useEffect(
    () => () => {
      const was = current.current;
      if (!was) return;
      was.watch.observer.unobserve(was.el);
      was.watch.setters.delete(was.el);
    },
    [],
  );
  return [near, ref];
}

/*
 * Rows mounted together — a folder just opened, the tree first drawn — start
 * in full up to this many, so what is on screen does not first appear plain
 * and then change; the rest wait for the observer.
 */
const START_FULL = 80;
let startBudget = START_FULL;
let refill = false;

/** For `useNearView`: whether this row, mounting now, is among the first of its batch. */
export function startNear(): boolean {
  if (!refill) {
    refill = true;
    setTimeout(() => {
      startBudget = START_FULL;
      refill = false;
    }, 0);
  }
  startBudget -= 1;
  return startBudget >= 0;
}
