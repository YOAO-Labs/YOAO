import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useElementStyle } from "@/components/ui/useElementStyle";
import type { ClassRow } from "./ClassEditor";

interface ClassRowViewportProps {
  rows: readonly ClassRow[];
  pinnedName?: string;
  children: (row: ClassRow, index: number) => ReactNode;
}

function ClassListItem({
  start,
  measure,
  ...props
}: ComponentPropsWithoutRef<"li"> & {
  start?: number;
  measure?: (node: HTMLLIElement | null) => void;
}) {
  const position = useMemo(
    () => (start === undefined ? undefined : { transform: `translateY(${start}px)` }),
    [start],
  );
  const ref = useElementStyle<HTMLLIElement>(position, measure);
  return (
    <li
      {...props}
      ref={ref}
      className={start === undefined ? undefined : "absolute inset-x-0 top-0"}
    />
  );
}

export function ClassRowViewport({ rows, pinnedName, children }: ClassRowViewportProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const [focusedName, setFocusedName] = useState<string>();
  const windowed = rows.length > 16;
  const getItemKey = useCallback((index: number) => rows[index].name, [rows]);
  const rangeExtractor = useMemo(() => {
    const focusedIndex =
      focusedName === undefined ? -1 : rows.findIndex((row) => row.name === focusedName);
    const tabStops = [0, rows.length - 1, focusedIndex - 1, focusedIndex, focusedIndex + 1];
    if (pinnedName !== undefined && pinnedName !== focusedName) {
      tabStops.push(rows.findIndex((row) => row.name === pinnedName));
    }
    return (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      for (const index of tabStops) {
        if (index >= 0 && index < range.count && !indexes.includes(index)) indexes.push(index);
      }
      return indexes.sort((a, b) => a - b);
    };
  }, [focusedName, pinnedName, rows]);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: windowed ? rows.length : 0,
    getScrollElement: () => viewport.current,
    getItemKey,
    estimateSize: () => 52,
    overscan: 3,
    rangeExtractor,
  });
  const height = windowed ? virtualizer.getTotalSize() : undefined;
  const listRef = useElementStyle<HTMLOListElement>(useMemo(() => ({ height }), [height]));

  function renderRow(index: number, start?: number) {
    const row = rows[index];
    return (
      <ClassListItem
        key={row.name}
        data-index={index}
        aria-posinset={index + 1}
        aria-setsize={rows.length}
        start={start}
        measure={windowed ? virtualizer.measureElement : undefined}
        onFocus={() => setFocusedName(row.name)}
      >
        {children(row, index)}
      </ClassListItem>
    );
  }

  return (
    <ScrollArea ref={viewport} className="min-h-0 max-h-[min(60dvh,40rem)] overflow-y-auto">
      <ol ref={listRef} role="list" aria-label="类别列表" className="relative m-0 list-none p-0">
        {windowed
          ? virtualizer.getVirtualItems().map(({ index, start }) => renderRow(index, start))
          : rows.map((_, index) => renderRow(index))}
      </ol>
    </ScrollArea>
  );
}
