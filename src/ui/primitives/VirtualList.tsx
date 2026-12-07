import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';

export interface VirtualListHandle {
  scrollToIndex: (index: number, align?: 'auto' | 'center' | 'start') => void;
  scrollToTop: () => void;
}

export interface VirtualListProps<T> {
  items: readonly T[];
  rowHeight: number;
  overscan?: number;
  className?: string;
  style?: React.CSSProperties;
  /** Optional sticky header rendered above virtualized rows (e.g. table columns). */
  header?: React.ReactNode;
  /** Height of the sticky header in px (used for scrollToIndex offset). */
  headerHeight?: number;
  /** Rendered when `items.length === 0`. */
  empty?: React.ReactNode;
  /** Row gap in pixels (added to stride: rowHeight + gap). */
  gap?: number;
  /**
   * Key of an item to reveal: when it first becomes present in `items`, the list
   * scrolls it minimally into view (used to follow external selection).
   */
  revealKey?: React.Key | null;
  getKey?: (item: T, index: number) => React.Key;
  /** Rows are memoized: replace changed items and include external state in the renderer's dependencies. */
  renderRow: (item: T, index: number) => React.ReactNode;
}

interface VirtualListRowProps<T> {
  item: T;
  index: number;
  top: number;
  height: number;
  renderRow: VirtualListProps<T>['renderRow'];
}

function VirtualListRowInner<T>({ item, index, top, height, renderRow }: VirtualListRowProps<T>) {
  return (
    <div style={{ position: 'absolute', top, left: 0, right: 0, height }}>
      {renderRow(item, index)}
    </div>
  );
}

// Adjacent windows mostly contain the same rows. Keep their JSX and event
// handlers intact while scrolling; new item/renderer props still update them.
const VirtualListRow = memo(VirtualListRowInner) as typeof VirtualListRowInner;

function VirtualListInner<T>(
  {
    items,
    rowHeight,
    overscan = 6,
    className,
    style,
    header,
    headerHeight = 0,
    empty,
    gap = 0,
    revealKey,
    getKey,
    renderRow,
  }: VirtualListProps<T>,
  ref: React.ForwardedRef<VirtualListHandle>,
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewportHeight, setViewportHeight] = useState(260);
  const [scrollTop, setScrollTop] = useState(0);

  const stride = Math.max(1, rowHeight + gap);
  const totalCount = items.length;
  const totalHeight =
    totalCount > 0 ? totalCount * stride - gap : 0;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight;
      if (h > 0) setViewportHeight((prev) => (prev === h ? prev : h));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Keep scrollTop clamped when item count shrinks (e.g. filtering)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, totalHeight + headerHeight - el.clientHeight);
    if (el.scrollTop > maxScroll) {
      el.scrollTop = maxScroll;
      setScrollTop(maxScroll);
    }
  }, [totalHeight, headerHeight]);

  // Only trigger React state update when the first visible row bucket changes
  const lastRowBucketRef = useRef(-1);
  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const nextTop = e.currentTarget.scrollTop;
      const bucket = Math.floor(nextTop / stride);
      if (bucket !== lastRowBucketRef.current) {
        lastRowBucketRef.current = bucket;
        setScrollTop(nextTop);
      }
    },
    [stride],
  );

  const scrollToIndexImpl = useCallback(
    (index: number, align: 'auto' | 'center' | 'start' = 'auto') => {
      const el = containerRef.current;
      if (!el || totalCount === 0) return;
      const clamped = Math.max(0, Math.min(totalCount - 1, index));
      const itemTop = clamped * stride;
      const itemBottom = itemTop + rowHeight;
      const visibleH = Math.max(1, el.clientHeight - headerHeight);
      const curTop = el.scrollTop;
      let targetTop = curTop;

      if (align === 'center') {
        targetTop = itemTop - (visibleH - rowHeight) * 0.5;
      } else if (align === 'start') {
        targetTop = itemTop;
      } else if (itemTop < curTop) {
        targetTop = itemTop;
      } else if (itemBottom > curTop + visibleH) {
        targetTop = itemBottom - visibleH;
      } else {
        return;
      }

      const maxScroll = Math.max(0, totalHeight - visibleH);
      const finalTop = Math.max(0, Math.min(maxScroll, targetTop));
      el.scrollTop = finalTop;
      lastRowBucketRef.current = Math.floor(finalTop / stride);
      setScrollTop(finalTop);
    },
    [totalCount, stride, rowHeight, headerHeight, totalHeight],
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex: scrollToIndexImpl,
      scrollToTop: () => {
        const el = containerRef.current;
        if (!el) return;
        el.scrollTop = 0;
        lastRowBucketRef.current = 0;
        setScrollTop(0);
      },
    }),
    [scrollToIndexImpl],
  );

  // Reveal a keyed item once it exists in `items` (the owner may need a render
  // pass first, e.g. expanding collapsed ancestors). Skips repeats so user
  // scrolling is not fought while the same item stays selected.
  const revealedRef = useRef<{ key: React.Key; found: boolean }>({
    key: '',
    found: false,
  });
  useEffect(() => {
    if (revealKey === undefined || revealKey === null) {
      revealedRef.current = { key: '', found: false };
      return;
    }
    let index = -1;
    for (let i = 0; i < items.length; i++) {
      if ((getKey ? getKey(items[i], i) : i) === revealKey) {
        index = i;
        break;
      }
    }
    const prev = revealedRef.current;
    if (index < 0) {
      revealedRef.current = { key: revealKey, found: false };
      return;
    }
    if (prev.key === revealKey && prev.found) return;
    revealedRef.current = { key: revealKey, found: true };
    scrollToIndexImpl(index, 'auto');
  }, [revealKey, items, getKey, scrollToIndexImpl]);

  const visibleBodyHeight = Math.max(1, viewportHeight - headerHeight);
  const startIdx = Math.max(0, Math.floor(scrollTop / stride) - overscan);
  const visibleCount = Math.ceil(visibleBodyHeight / stride) + overscan * 2;
  const endIdx = Math.min(totalCount, startIdx + visibleCount);

  const rows: React.ReactNode[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const item = items[i];
    const key = getKey ? getKey(item, i) : i;
    rows.push(
      <VirtualListRow
        key={key}
        item={item}
        index={i}
        top={i * stride}
        height={rowHeight}
        renderRow={renderRow}
      />,
    );
  }

  return (
    <div
      ref={containerRef}
      className={className}
      style={style}
      onScroll={handleScroll}
    >
      {header}
      {totalCount === 0 ? (
        empty ?? null
      ) : (
        <div
          style={{
            position: 'relative',
            height: totalHeight,
            width: '100%',
            flexShrink: 0,
          }}
        >
          {rows}
        </div>
      )}
    </div>
  );
}

export const VirtualList = forwardRef(VirtualListInner) as <T>(
  props: VirtualListProps<T> & { ref?: React.Ref<VirtualListHandle> },
) => React.ReactElement | null;
