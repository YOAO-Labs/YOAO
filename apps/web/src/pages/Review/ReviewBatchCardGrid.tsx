import { useMemo } from "react";
import type { ReviewingBatchItem } from "@/api/dashboard";
import { listStyles } from "@/components/ui/listStyles";
import { VirtualGridViewport } from "@/components/ui/VirtualGridViewport";
import { BatchCard } from "@/pages/shared/BatchCard";

interface Props {
  batches: ReviewingBatchItem[];
  onSelect: (b: ReviewingBatchItem) => void;
}

interface Group {
  project_name: string;
  items: ReviewingBatchItem[];
  pending: number;
}

export function ReviewBatchCardGrid({ batches, onSelect }: Props) {
  const orderedBatches = useMemo(() => {
    const m = new Map<string, Group>();
    for (const b of batches) {
      const g = m.get(b.project_id) ?? {
        project_name: b.project_name,
        items: [],
        pending: 0,
      };
      g.items.push(b);
      g.pending += b.review_tasks;
      m.set(b.project_id, g);
    }
    const arr = [...m.values()];
    arr.sort((a, b) => b.pending - a.pending || a.project_name.localeCompare(b.project_name));
    for (const g of arr) {
      g.items.sort(
        (a, b) =>
          b.review_tasks - a.review_tasks || a.batch_display_id.localeCompare(b.batch_display_id),
      );
    }
    return arr.flatMap((group) => group.items);
  }, [batches]);

  return (
    <section aria-label="审核批次列表" className={listStyles.pane}>
      <VirtualGridViewport
        items={orderedBatches}
        getItemKey={(b) => b.batch_id}
        minColumnWidth={300}
        estimateRowHeight={340}
        ariaLabel="审核批次卡片"
        className={listStyles.viewport}
        renderItem={(batch) => (
          <BatchCard area="review" batch={batch} onSelect={() => onSelect(batch)} />
        )}
      />
    </section>
  );
}
