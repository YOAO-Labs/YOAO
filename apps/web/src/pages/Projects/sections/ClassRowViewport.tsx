import { useCallback, type ReactNode } from "react";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import type { ClassRow } from "./ClassEditor";

interface ClassRowViewportProps {
  rows: readonly ClassRow[];
  pinnedName?: string;
  children: (row: ClassRow, index: number) => ReactNode;
}

export function ClassRowViewport({ rows, pinnedName, children }: ClassRowViewportProps) {
  const getItemKey = useCallback((row: ClassRow) => row.name, []);
  return (
    <VirtualListViewport
      items={rows}
      getItemKey={getItemKey}
      estimateSize={52}
      overscan={3}
      pinnedKey={pinnedName}
      ariaLabel="类别列表"
      className="max-h-[min(60dvh,40rem)]"
    >
      {children}
    </VirtualListViewport>
  );
}
