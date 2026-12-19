import { Fragment, memo, useCallback, useRef } from 'react';
import { startDrag as beginDrag } from '../lib/resize';
import type { LayoutNode, SplitNode } from '../state/types';
import { useStore } from '../state/store';
import { Pane } from './Pane';

const SASH = 6;
const MIN_FRACTION = 0.06;
/** A pane can be dragged down to its tab strip and no further; past that it stays there, collapsed. */
const MIN_PIXELS = 34;

/** Memoized: the tree is rebuilt only along what changed, so the rest keeps its nodes and skips rendering. */
export const LayoutView = memo(function LayoutView({ node }: { node: LayoutNode }) {
  if (node.type === 'leaf') return <Pane leaf={node} />;
  return <Split node={node} />;
});

const Split = memo(function Split({ node }: { node: SplitNode }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const resizeSplit = useStore((s) => s.resizeSplit);

  const startDrag = useCallback(
    (index: number, event: React.PointerEvent<HTMLDivElement>) => {
      const container = containerRef.current;
      if (!container) return;
      event.preventDefault();
      (event.target as HTMLElement).setPointerCapture(event.pointerId);

      const horizontal = node.direction === 'row';
      const rect = container.getBoundingClientRect();
      const usable = (horizontal ? rect.width : rect.height) - SASH * (node.children.length - 1);
      const startPos = horizontal ? event.clientX : event.clientY;
      const startSizes = node.sizes.slice();
      const pairTotal = startSizes[index] + startSizes[index + 1];

      // Across, a pane keeps a little width; down, only its tab strip.
      const least = horizontal ? MIN_FRACTION : Math.min(MIN_FRACTION, MIN_PIXELS / Math.max(1, usable));
      const onMove = (moveEvent: PointerEvent) => {
        const delta = ((horizontal ? moveEvent.clientX : moveEvent.clientY) - startPos) / usable;
        const first = Math.min(
          Math.max(startSizes[index] + delta, least),
          pairTotal - least,
        );
        const next = startSizes.slice();
        next[index] = first;
        next[index + 1] = pairTotal - first;
        resizeSplit(node.id, next);
      };

      beginDrag(onMove);
    },
    [node, resizeSplit],
  );

  return (
    <div
      ref={containerRef}
      className={`split split-${node.direction}`}
      data-split-id={node.id}
    >
      {node.children.map((child, index) => (
        <Fragment key={child.id}>
          {index > 0 && (
            <div
              className={`sash sash-${node.direction}`}
              onPointerDown={(event) => startDrag(index - 1, event)}
              role="separator"
              aria-orientation={node.direction === 'row' ? 'vertical' : 'horizontal'}
            />
          )}
          <div
            className="split-child"
            style={{ flexGrow: node.sizes[index] ?? 1, flexBasis: 0 }}
          >
            <LayoutView node={child} />
          </div>
        </Fragment>
      ))}
    </div>
  );
});
