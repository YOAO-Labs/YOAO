import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useElementStyle } from "@/components/ui/useElementStyle";
import type { VirtualListHandle } from "@/components/ui/VirtualListViewport";
import { observeNonZeroElementRect } from "@/components/ui/virtualViewportHelpers";
import { cn } from "@/lib/utils";

export interface VirtualTableViewportProps<T> {
  items: readonly T[];
  getItemKey: (item: T, index: number) => string | number;
  columnCount: number;
  header: ReactNode;
  renderRow: (item: T, index: number) => ReactNode;
  estimateSize?: number;
  virtualizeThreshold?: number;
  overscan?: number;
  pinnedKey?: string | number;
  tableAriaLabel?: string;
  tableAriaBusy?: boolean;
  className?: string;
  tableClassName?: string;
  footer?: ReactNode;
  empty?: ReactNode;
  sentinelRef?: Ref<HTMLDivElement>;
  scrollElementRef?: RefObject<HTMLDivElement | null>;
  handleRef?: Ref<VirtualListHandle>;
  onVisibleRangeChange?: (lastVisibleIndex: number, viewportHeight: number) => void;
}

function SpacerRow({ height, colSpan }: { height: number; colSpan: number }) {
  const tdRef = useElementStyle<HTMLTableCellElement>(
    useMemo(() => ({ height, padding: 0, border: 0 }), [height]),
  );
  if (height <= 0) return null;
  return (
    <tr aria-hidden="true">
      <td ref={tdRef} colSpan={colSpan} />
    </tr>
  );
}

export function VirtualTableViewport<T>({
  items,
  getItemKey,
  columnCount,
  header,
  renderRow,
  estimateSize = 48,
  virtualizeThreshold = 16,
  overscan = 6,
  pinnedKey,
  tableAriaLabel,
  tableAriaBusy,
  className,
  tableClassName,
  footer,
  empty,
  sentinelRef,
  scrollElementRef,
  handleRef,
  onVisibleRangeChange,
}: VirtualTableViewportProps<T>) {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      internalRef.current = node;
      if (scrollElementRef) {
        (scrollElementRef as { current: HTMLDivElement | null }).current = node;
      }
    },
    [scrollElementRef],
  );

  const windowed = items.length > virtualizeThreshold;
  const itemKeyFn = useCallback(
    (index: number) => getItemKey(items[index], index),
    [getItemKey, items],
  );

  const rangeExtractor = useMemo(() => {
    const pinnedIndex =
      pinnedKey === undefined
        ? -1
        : items.findIndex((item, index) => getItemKey(item, index) === pinnedKey);
    if (pinnedIndex < 0) return defaultRangeExtractor;
    return (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      if (pinnedIndex >= 0 && pinnedIndex < range.count && !indexes.includes(pinnedIndex)) {
        indexes.push(pinnedIndex);
        indexes.sort((a, b) => a - b);
      }
      return indexes;
    };
  }, [getItemKey, items, pinnedKey]);

  const virtualizer = useVirtualizer({
    count: windowed ? items.length : 0,
    getScrollElement: () => internalRef.current,
    getItemKey: itemKeyFn,
    estimateSize: () => estimateSize,
    observeElementRect: observeNonZeroElementRect,
    overscan,
    initialRect: { width: 800, height: 600 },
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
          const rows = internalRef.current?.querySelectorAll<HTMLElement>("tbody > tr");
          rows?.[index]?.scrollIntoView({ block: align === "auto" ? "nearest" : align });
        }
      },
      scrollToTop: () => {
        if (internalRef.current) internalRef.current.scrollTop = 0;
      },
    }),
    [items.length, virtualizer, windowed],
  );

  const virtualItems = windowed ? virtualizer.getVirtualItems() : [];
  const paddingTop = windowed && virtualItems.length > 0 ? virtualItems[0].start : 0;
  const paddingBottom =
    windowed && virtualItems.length > 0
      ? Math.max(0, virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1].end)
      : 0;
  const lastVisibleIndex = virtualizer.range?.endIndex ?? -1;

  useEffect(() => {
    if (!windowed || !onVisibleRangeChange || lastVisibleIndex < 0) return;
    onVisibleRangeChange(lastVisibleIndex, internalRef.current?.clientHeight ?? 0);
  }, [items.length, lastVisibleIndex, onVisibleRangeChange, windowed]);

  return (
    <ScrollArea
      ref={attach}
      className={cn("min-h-0 flex-1 overflow-auto overscroll-contain", className)}
    >
      <table
        aria-label={tableAriaLabel}
        aria-busy={tableAriaBusy}
        className={cn("w-full border-collapse text-sm", tableClassName)}
      >
        <thead className="sticky top-0 z-local-1 bg-card">{header}</thead>
        <tbody>
          {items.length === 0 ? (
            (empty ?? null)
          ) : windowed ? (
            <>
              <SpacerRow height={paddingTop} colSpan={columnCount} />
              {virtualItems.map(({ index }) => renderRow(items[index], index))}
              <SpacerRow height={paddingBottom} colSpan={columnCount} />
            </>
          ) : (
            items.map((item, index) => renderRow(item, index))
          )}
        </tbody>
      </table>
      {sentinelRef && <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />}
      {footer}
    </ScrollArea>
  );
}
