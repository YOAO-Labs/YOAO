import { useMemo } from "react";
import type { MyBatchItem } from "@/api/dashboard";
import { listStyles } from "@/components/ui/listStyles";
import { VirtualGridViewport } from "@/components/ui/VirtualGridViewport";
import { BatchCard } from "@/pages/shared/BatchCard";

interface Props {
  batches: MyBatchItem[];
  onSelect: (b: MyBatchItem) => void;
}

interface Group {
  project_name: string;
  items: MyBatchItem[];
  remaining: number;
}

const STATUS_ORDER: Record<string, number> = {
  annotating: 0,
  rejected: 1,
  active: 2,
  reviewing: 3,
};

export function BatchCardGrid({ batches, onSelect }: Props) {
  const orderedBatches = useMemo(() => {
    const m = new Map<string, Group>();
    for (const b of batches) {
      const remaining = Math.max(0, b.total_tasks - b.review_tasks - b.completed_tasks);
      const g = m.get(b.project_id) ?? {
        project_name: b.project_name,
        items: [],
        remaining: 0,
      };
      g.items.push(b);
      g.remaining += remaining;
      m.set(b.project_id, g);
    }
    const arr = [...m.values()];
    arr.sort((a, b) => b.remaining - a.remaining || a.project_name.localeCompare(b.project_name));
    for (const g of arr) {
      g.items.sort((a, b) => {
        const ra = STATUS_ORDER[a.status] ?? 9;
        const rb = STATUS_ORDER[b.status] ?? 9;
        if (ra !== rb) return ra - rb;
        return a.batch_display_id.localeCompare(b.batch_display_id);
      });
    }
    return arr.flatMap((group) => group.items);
  }, [batches]);

  return (
    <section aria-label="标注批次列表" className={listStyles.pane}>
      <VirtualGridViewport
        items={orderedBatches}
        getItemKey={(b) => b.batch_id}
        minColumnWidth={300}
        estimateRowHeight={340}
        ariaLabel="标注批次卡片"
        className={listStyles.viewport}
        renderItem={(batch) => (
          <BatchCard area="annotate" batch={batch} onSelect={() => onSelect(batch)} />
        )}
      />
    </section>
  );
}
