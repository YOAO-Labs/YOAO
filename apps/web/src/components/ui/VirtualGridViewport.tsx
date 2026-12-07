import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useElementStyle } from "@/components/ui/useElementStyle";
import type { VirtualListHandle } from "@/components/ui/VirtualListViewport";
import {
  createSafeMeasureElement,
  observeNonZeroElementRect,
} from "@/components/ui/virtualViewportHelpers";
import { cn } from "@/lib/utils";

export interface VirtualGridViewportProps<T> {
  items: readonly T[];
  getItemKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ReactNode;
  minColumnWidth?: number;
  gap?: number;
  estimateRowHeight?: number;
  virtualizeThreshold?: number;
  overscan?: number;
  ariaLabel?: string;
  className?: string;
  gridClassName?: string;
  footer?: ReactNode;
  sentinelRef?: Ref<HTMLDivElement>;
  scrollElementRef?: RefObject<HTMLDivElement | null>;
  handleRef?: Ref<VirtualListHandle>;
  onVisibleRangeChange?: (lastVisibleIndex: number, viewportHeight: number) => void;
}

function GridRowWrapper({
  rowIndex,
  start,
  columns,
  gap,
  measure,
  children,
}: {
  rowIndex: number;
  start?: number;
  columns: number;
  gap: number;
  measure?: (node: HTMLDivElement | null) => void;
  children: ReactNode;
}) {
  const style = useMemo(
    () => ({
      display: "grid",
      gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
      gap: `${gap}px`,
      paddingBottom: `${gap}px`,
      ...(start === undefined ? {} : { transform: `translateY(${start}px)` }),
    }),
    [columns, gap, start],
  );
  const ref = useElementStyle<HTMLDivElement>(style, measure);
  return (
    <div
      ref={ref}
      data-index={rowIndex}
      className={start === undefined ? undefined : "absolute inset-x-0 top-0"}
    >
      {children}
    </div>
  );
}

export function VirtualGridViewport<T>({
  items,
  getItemKey,
  renderItem,
  minColumnWidth = 260,
  gap = 12,
  estimateRowHeight = 220,
  virtualizeThreshold = 16,
  overscan = 3,
  ariaLabel,
  className,
  gridClassName,
  footer,
  sentinelRef,
  scrollElementRef,
  handleRef,
  onVisibleRangeChange,
}: VirtualGridViewportProps<T>) {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const [columns, setColumns] = useState(1);

  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      internalRef.current = node;
      if (scrollElementRef) {
        (scrollElementRef as { current: HTMLDivElement | null }).current = node;
      }
    },
    [scrollElementRef],
  );

  useEffect(() => {
    const node = internalRef.current;
    if (!node) return;
    const recompute = () => {
      const width = node.clientWidth;
      if (width <= 0) return;
      const next = Math.max(1, Math.floor((width + gap) / (minColumnWidth + gap)));
      setColumns((prev) => (prev === next ? prev : next));
    };
    recompute();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(recompute);
    observer.observe(node);
    return () => observer.disconnect();
  }, [gap, minColumnWidth]);

  const rowCount = Math.ceil(items.length / columns);
  const windowed = items.length > virtualizeThreshold;

  const rowHeightEstimate = estimateRowHeight + gap;
  const measureElement = useMemo(
    () => createSafeMeasureElement<HTMLDivElement, HTMLDivElement>(() => rowHeightEstimate),
    [rowHeightEstimate],
  );

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: windowed ? rowCount : 0,
    getScrollElement: () => internalRef.current,
    estimateSize: () => rowHeightEstimate,
    measureElement,
    observeElementRect: observeNonZeroElementRect,
    overscan,
    initialRect: { width: 800, height: 600 },
  });

  useImperativeHandle(
    handleRef,
    () => ({
      scrollToIndex: (index, align = "auto") => {
        if (index < 0 || index >= items.length) return;
        const targetRow = Math.floor(index / columns);
        if (windowed) {
          virtualizer.scrollToIndex(targetRow, { align });
        } else {
          const node = internalRef.current?.querySelector<HTMLElement>(
            `[data-index="${targetRow}"]`,
          );
          node?.scrollIntoView({ block: align === "auto" ? "nearest" : align });
        }
      },
      scrollToTop: () => {
        if (internalRef.current) internalRef.current.scrollTop = 0;
      },
    }),
    [columns, items.length, virtualizer, windowed],
  );

  const virtualRows = windowed ? virtualizer.getVirtualItems() : [];
  const lastVisibleRow = virtualizer.range?.endIndex ?? -1;
  const lastVisibleIndex =
    lastVisibleRow >= 0 ? Math.min(items.length - 1, (lastVisibleRow + 1) * columns - 1) : -1;

  useEffect(() => {
    if (!windowed || !onVisibleRangeChange || lastVisibleIndex < 0) return;
    onVisibleRangeChange(lastVisibleIndex, internalRef.current?.clientHeight ?? 0);
  }, [items.length, lastVisibleIndex, onVisibleRangeChange, windowed]);

  const totalHeight = windowed ? virtualizer.getTotalSize() : undefined;
  const containerRef = useElementStyle<HTMLDivElement>(
    useMemo(() => (totalHeight === undefined ? undefined : { height: totalHeight }), [totalHeight]),
  );

  function renderGridRow(rowIndex: number, start?: number) {
    const first = rowIndex * columns;
    const slice = items.slice(first, first + columns);
    return (
      <GridRowWrapper
        key={rowIndex}
        rowIndex={rowIndex}
        start={start}
        columns={columns}
        gap={gap}
        measure={windowed ? virtualizer.measureElement : undefined}
      >
        {slice.map((item, offset) => {
          const itemIndex = first + offset;
          return <div key={getItemKey(item, itemIndex)}>{renderItem(item, itemIndex)}</div>;
        })}
      </GridRowWrapper>
    );
  }

  return (
    <ScrollArea
      ref={attach}
      aria-label={ariaLabel}
      className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain", className)}
    >
      {items.length > 0 && (
        <div ref={containerRef} className={cn("relative", gridClassName)}>
          {windowed
            ? virtualRows.map(({ index, start }) => renderGridRow(index, start))
            : Array.from({ length: rowCount }, (_, rowIndex) => renderGridRow(rowIndex))}
        </div>
      )}
      {sentinelRef && <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />}
      {footer}
    </ScrollArea>
  );
}
