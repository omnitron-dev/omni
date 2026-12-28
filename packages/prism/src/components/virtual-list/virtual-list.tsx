/**
 * VirtualList — windowed list for variable-height rows.
 *
 * Wraps `@tanstack/react-virtual` with the most common ergonomic
 * defaults: a scrolling viewport, dynamic height measurement (rows
 * may expand and the list rebalances), and an optional infinite-load
 * hook that fires when the user scrolls within `loadMoreThreshold`
 * px of the bottom.
 *
 * Use cases that drove the API: audit log dialogs (rows can expand
 * to reveal payloads), chat/message histories, paginated transaction
 * tables. Items are keyed by the caller-supplied `getKey` so row
 * identity survives reorder.
 *
 * @example
 * ```tsx
 * const tradeKey = (trade: Trade) => trade.id;
 * <VirtualList
 *   items={trades}
 *   getKey={tradeKey}
 *   estimateSize={48}
 *   maxHeight={500}
 *   onEndReached={() => fetchNextPage()}
 * >
 *   {(trade) => <TradeRow trade={trade} />}
 * </VirtualList>
 * ```
 */
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import Box, { type BoxProps } from '@mui/material/Box';
import { useVirtualizer } from '@tanstack/react-virtual';

export interface VirtualListProps<T> {
  /** Source items, in render order. Replace the array when reordering rows. */
  items: readonly T[];
  /** Stable key for each row. Keep the callback stable to reuse measurements across parent renders. */
  getKey: (item: T, index: number) => string | number;
  /** Render a single row. */
  children: (item: T, index: number) => ReactNode;
  /**
   * Initial size estimate per row in px. The virtualizer will replace
   * this with the measured size once each row mounts.
   */
  estimateSize?: number;
  /**
   * Number of items to render outside the visible window on each
   * side. Higher values reduce blank flashes on fast scroll at the
   * cost of more DOM. Default 5.
   */
  overscan?: number;
  /**
   * Cap on the scroll viewport height. The Box auto-fills its parent
   * if not supplied — set this when the parent isn't height-bounded
   * (e.g. inside a Dialog without `fullHeight`).
   */
  maxHeight?: number | string;
  /** Fires once per visit within the threshold, or again when a new tail is already in range. */
  onEndReached?: () => void;
  /** Distance from the bottom (px) at which `onEndReached` fires. Default 200. */
  loadMoreThreshold?: number;
  /** Forwarded to the outer scrolling Box for layout overrides. */
  sx?: BoxProps['sx'];
  /** Inner padding (px) — applied as content offset, not scroll padding. */
  paddingY?: number;
}

export function VirtualList<T>({
  items,
  getKey,
  children,
  estimateSize = 48,
  overscan = 5,
  maxHeight,
  onEndReached,
  loadMoreThreshold = 200,
  sx,
  paddingY = 0,
}: VirtualListProps<T>): ReactNode {
  const parentRef = useRef<HTMLDivElement | null>(null);

  // TanStack keys its entire layout by getItemKey, but not by estimateSize.
  // Invalidate both together on data, key or estimate changes, not on scroll.
  const measurements = useMemo(
    () => ({
      estimateSize: () => estimateSize,
      getItemKey: (index: number) => {
        const item = items[index];
        return item === undefined ? index : getKey(item, index);
      },
    }),
    [items, getKey, estimateSize]
  );

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    ...measurements,
    overscan,
    paddingStart: paddingY,
    paddingEnd: paddingY,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const total = virtualizer.getTotalSize();
  const height = virtualizer.scrollRect?.height ?? 0;
  const reached = useRef<{ count: number; key: string | number } | null>(null);
  // Overscan can already include the last row on both sides of the threshold.
  // Check actual scroll events as well as layout changes and appends.
  const checkEnd = useCallback(() => {
    if (!onEndReached && !reached.current) return;
    const viewport = parentRef.current;
    if (!viewport || !height || !items.length || total - viewport.scrollTop - height > loadMoreThreshold) {
      reached.current = null;
      return;
    }
    if (!onEndReached) return;
    const key = measurements.getItemKey(items.length - 1);
    if (reached.current?.count === items.length && reached.current.key === key) return;
    reached.current = { count: items.length, key };
    onEndReached();
  }, [height, items.length, loadMoreThreshold, measurements, onEndReached, total]);
  useEffect(checkEnd, [checkEnd]);

  return (
    <Box
      ref={parentRef}
      onScroll={onEndReached ? checkEnd : undefined}
      sx={{
        overflow: 'auto',
        // Size containment collapses an auto-height viewport with only a maxHeight.
        contain: maxHeight === undefined ? 'strict' : 'content',
        maxHeight,
        height: maxHeight === undefined ? '100%' : undefined,
        ...sx,
      }}
    >
      <Box
        sx={{
          height: total,
          width: '100%',
          position: 'relative',
        }}
      >
        {virtualItems.map((virtualRow) => {
          const item = items[virtualRow.index];
          if (item === undefined) return null;
          return (
            <Box
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={virtualizer.measureElement}
              sx={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {children(item, virtualRow.index)}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}
