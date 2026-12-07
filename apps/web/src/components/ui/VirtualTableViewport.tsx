import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useElementStyle } from "@/components/ui/useElementStyle";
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
  className?: string;
  tableClassName?: string;
  footer?: ReactNode;
  empty?: ReactNode;
  sentinelRef?: Ref<HTMLDivElement>;
  scrollElementRef?: RefObject<HTMLDivElement | null>;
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
  className,
  tableClassName,
  footer,
  empty,
  sentinelRef,
  scrollElementRef,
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

  const virtualizer = useVirtualizer({
    count: windowed ? items.length : 0,
    getScrollElement: () => internalRef.current,
    getItemKey: itemKeyFn,
    estimateSize: () => estimateSize,
    observeElementRect: observeNonZeroElementRect,
    overscan,
    initialRect: { width: 800, height: 600 },
  });

  const virtualItems = windowed ? virtualizer.getVirtualItems() : [];
  const paddingTop = windowed && virtualItems.length > 0 ? virtualItems[0].start : 0;
  const paddingBottom =
    windowed && virtualItems.length > 0
      ? Math.max(0, virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1].end)
      : 0;
  const lastVisibleIndex = virtualItems.length
    ? virtualItems[virtualItems.length - 1].index
    : items.length - 1;

  useEffect(() => {
    if (!windowed || !onVisibleRangeChange || virtualItems.length === 0) return;
    onVisibleRangeChange(lastVisibleIndex, internalRef.current?.clientHeight ?? 0);
  }, [items.length, lastVisibleIndex, onVisibleRangeChange, virtualItems.length, windowed]);

  return (
    <ScrollArea
      ref={attach}
      className={cn("min-h-0 flex-1 overflow-auto overscroll-contain", className)}
    >
      <table className={cn("w-full border-collapse text-sm", tableClassName)}>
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
