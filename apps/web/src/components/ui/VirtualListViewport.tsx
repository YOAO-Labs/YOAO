import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
  type RefObject,
  type UIEvent,
} from "react";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useElementStyle } from "@/components/ui/useElementStyle";
import {
  createSafeMeasureElement,
  observeNonZeroElementRect,
} from "@/components/ui/virtualViewportHelpers";
import { cn } from "@/lib/utils";

export interface VirtualListHandle {
  scrollToIndex: (index: number, align?: "auto" | "start" | "center" | "end") => void;
  scrollToTop: () => void;
}

export interface VirtualListViewportProps<T> {
  items: readonly T[];
  getItemKey: (item: T, index: number) => string | number;
  children: (item: T, index: number) => ReactNode;
  estimateSize?: number;
  estimateItemSize?: (item: T, index: number) => number;
  virtualizeThreshold?: number;
  overscan?: number;
  pinnedKey?: string | number;
  stickyIndices?: readonly number[];
  ariaLabel?: string;
  listRole?: "list" | "region";
  className?: string;
  listClassName?: string;
  header?: ReactNode;
  footer?: ReactNode;
  sentinelRef?: Ref<HTMLDivElement>;
  scrollElementRef?: RefObject<HTMLDivElement | null>;
  initialScrollTop?: number;
  scrollTestId?: string;
  onScroll?: (event: UIEvent<HTMLDivElement>) => void;
  handleRef?: Ref<VirtualListHandle>;
  onVisibleRangeChange?: (lastVisibleIndex: number, viewportHeight: number) => void;
}

function VirtualRowItem({
  start,
  sticky,
  measure,
  className,
  ...props
}: ComponentPropsWithoutRef<"li"> & {
  start?: number;
  sticky?: boolean;
  measure?: (node: HTMLLIElement | null) => void;
}) {
  const position = useMemo(() => {
    if (sticky) return undefined;
    return start === undefined ? undefined : { transform: `translateY(${start}px)` };
  }, [start, sticky]);
  const ref = useElementStyle<HTMLLIElement>(position, measure);
  return (
    <li
      {...props}
      ref={ref}
      className={cn(
        sticky
          ? "sticky top-0 z-local-1"
          : start === undefined
            ? undefined
            : "absolute inset-x-0 top-0",
        className,
      )}
    />
  );
}

export function VirtualListViewport<T>({
  items,
  getItemKey,
  children,
  estimateSize = 56,
  estimateItemSize,
  virtualizeThreshold = 16,
  overscan = 4,
  pinnedKey,
  stickyIndices,
  ariaLabel,
  listRole = "list",
  className,
  listClassName,
  header,
  footer,
  sentinelRef,
  scrollElementRef,
  initialScrollTop,
  scrollTestId,
  onScroll,
  handleRef,
  onVisibleRangeChange,
}: VirtualListViewportProps<T>) {
  const internalViewportRef = useRef<HTMLDivElement | null>(null);
  const activeStickyRef = useRef<number>(-1);
  const [focusedKey, setFocusedKey] = useState<string | number>();

  const attachViewport = useCallback(
    (node: HTMLDivElement | null) => {
      internalViewportRef.current = node;
      if (scrollElementRef) {
        (scrollElementRef as { current: HTMLDivElement | null }).current = node;
      }
    },
    [scrollElementRef],
  );

  const windowed = items.length > virtualizeThreshold;
  const stickySet = useMemo(() => new Set(stickyIndices ?? []), [stickyIndices]);

  const itemKeyFn = useCallback(
    (index: number) => getItemKey(items[index], index),
    [getItemKey, items],
  );

  const rangeExtractor = useMemo(() => {
    const focusedIndex =
      focusedKey === undefined
        ? -1
        : items.findIndex((item, index) => getItemKey(item, index) === focusedKey);
    const pinnedIndex =
      pinnedKey === undefined || pinnedKey === focusedKey
        ? -1
        : items.findIndex((item, index) => getItemKey(item, index) === pinnedKey);
    const tabStops = [0, items.length - 1, focusedIndex - 1, focusedIndex, focusedIndex + 1];
    if (pinnedIndex >= 0) tabStops.push(pinnedIndex);

    return (range: Range) => {
      const activeSticky = stickyIndices?.length
        ? ([...stickyIndices].reverse().find((idx) => range.startIndex >= idx) ?? -1)
        : -1;
      activeStickyRef.current = activeSticky;

      const indexes = defaultRangeExtractor(range);
      if (activeSticky >= 0 && !indexes.includes(activeSticky)) {
        indexes.unshift(activeSticky);
      }
      for (const index of tabStops) {
        if (index >= 0 && index < range.count && !indexes.includes(index)) {
          indexes.push(index);
        }
      }
      return indexes.sort((a, b) => a - b);
    };
  }, [focusedKey, getItemKey, items, pinnedKey, stickyIndices]);

  const estimateRowSize = useCallback(
    (index: number) => {
      const item = items[index];
      return estimateItemSize && item !== undefined ? estimateItemSize(item, index) : estimateSize;
    },
    [estimateItemSize, estimateSize, items],
  );

  const measureElement = useMemo(
    () => createSafeMeasureElement<HTMLDivElement, HTMLLIElement>(estimateRowSize),
    [estimateRowSize],
  );

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: windowed ? items.length : 0,
    getScrollElement: () => internalViewportRef.current,
    getItemKey: itemKeyFn,
    estimateSize: estimateRowSize,
    measureElement,
    observeElementRect: observeNonZeroElementRect,
    overscan,
    initialOffset: initialScrollTop,
    initialRect: { width: 440, height: 480 },
    rangeExtractor,
  });

  useImperativeHandle(
    handleRef,
    () => ({
      scrollToIndex: (index, align = "auto") => {
        if (index < 0 || index >= items.length) return;
        if (windowed) {
          virtualizer.scrollToIndex(index, { align });
        } else {
          const node = internalViewportRef.current?.querySelector<HTMLElement>(
            `[data-index="${index}"]`,
          );
          node?.scrollIntoView({ block: align === "auto" ? "nearest" : align });
        }
      },
      scrollToTop: () => {
        if (internalViewportRef.current) internalViewportRef.current.scrollTop = 0;
      },
    }),
    [items.length, virtualizer, windowed],
  );

  const virtualItems = windowed ? virtualizer.getVirtualItems() : [];
  const lastVisibleIndex = virtualizer.range?.endIndex ?? -1;

  useEffect(() => {
    if (!windowed || !onVisibleRangeChange || lastVisibleIndex < 0) return;
    const viewportHeight = internalViewportRef.current?.clientHeight ?? 0;
    onVisibleRangeChange(lastVisibleIndex, viewportHeight);
  }, [items.length, lastVisibleIndex, onVisibleRangeChange, windowed]);

  const totalHeight = windowed ? virtualizer.getTotalSize() : undefined;
  const listRef = useElementStyle<HTMLOListElement>(
    useMemo(() => (totalHeight === undefined ? undefined : { height: totalHeight }), [totalHeight]),
  );

  function renderRow(index: number, start?: number) {
    const item = items[index];
    const key = getItemKey(item, index);
    const isSticky = windowed
      ? stickySet.has(index) && activeStickyRef.current === index
      : stickySet.has(index);
    return (
      <VirtualRowItem
        key={key}
        data-index={index}
        aria-posinset={index + 1}
        aria-setsize={items.length}
        start={start}
        sticky={isSticky}
        measure={windowed ? virtualizer.measureElement : undefined}
        onFocus={windowed ? () => setFocusedKey(key) : undefined}
      >
        {children(item, index)}
      </VirtualRowItem>
    );
  }

  return (
    <ScrollArea
      ref={attachViewport}
      data-testid={scrollTestId}
      onScroll={onScroll}
      className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain", className)}
    >
      {header}
      {items.length > 0 && (
        <ol
          ref={listRef}
          role={listRole}
          aria-label={ariaLabel}
          className={cn("relative m-0 shrink-0 list-none p-0", listClassName)}
        >
          {windowed
            ? virtualItems.map(({ index, start }) => renderRow(index, start))
            : items.map((_, index) => renderRow(index))}
        </ol>
      )}
      {sentinelRef && <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />}
      {footer}
    </ScrollArea>
  );
}
