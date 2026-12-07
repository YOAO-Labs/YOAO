import { listStyles } from "@/components/ui/listStyles";
import { VirtualGridViewport } from "@/components/ui/VirtualGridViewport";
import { useMemo } from "react";
import type { CSSProperties } from "react";
import { Badge } from "@/components/ui/Badge";
import { Thumbnail } from "@/components/Thumbnail";
import { useElementStyle } from "@/components/ui/useElementStyle";
import type { ReviewingBatchItem } from "@/api/dashboard";
import styles from "@/pages/shared/BatchCardGrid.module.css";

interface Props {
  batches: ReviewingBatchItem[];
  onSelect: (b: ReviewingBatchItem) => void;
}

interface Group {
  project_id: string;
  project_name: string;
  items: ReviewingBatchItem[];
  pending: number;
}

function ProgressRow({
  label,
  count,
  total,
  pct,
  color,
}: {
  label: string;
  count: number;
  total: number;
  pct: number;
  color: string;
}) {
  const ref = useElementStyle<HTMLDivElement>({
    "--progress-pct": `${Math.min(100, pct)}%`,
    "--progress-color": color,
  } as CSSProperties);
  return (
    <div className={styles.progressRow}>
      <span className={styles.progressLabel}>{label}</span>
      <div className={styles.track}>
        <div ref={ref} className={styles.fill} />
      </div>
      <span className={`mono ${styles.progressValue}`}>
        {count}/{total}
      </span>
    </div>
  );
}

export function ReviewBatchCardGrid({ batches, onSelect }: Props) {
  const groups = useMemo<Group[]>(() => {
    const m = new Map<string, Group>();
    for (const b of batches) {
      const g = m.get(b.project_id) ?? {
        project_id: b.project_id,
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
    return arr;
  }, [batches]);

  const orderedBatches = useMemo(() => groups.flatMap((group) => group.items), [groups]);
  return (
    <section aria-label="审核批次列表" className={listStyles.pane}>
      <VirtualGridViewport
        items={orderedBatches}
        getItemKey={(b) => b.batch_id}
        minColumnWidth={300}
        gap={12}
        estimateRowHeight={280}
        ariaLabel="审核批次卡片"
        className={`${styles.root} ${listStyles.viewport} p-4`}
        renderItem={(b) => {
          const total = b.total_tasks;
          const pctOf = (n: number) => (total ? Math.round((n / total) * 1000) / 10 : 0);
          return (
            <button
              type="button"
              className={`${styles.card} h-full w-full`}
              onClick={() => onSelect(b)}
            >
              <div className={styles.cover}>
                <Thumbnail
                  src={b.thumbnail_url ?? undefined}
                  blurhash={b.cover_blurhash ?? undefined}
                  fillContainer
                />
              </div>
              <div className={styles.body}>
                <div className={styles.cardTop}>
                  <span className={`mono ${styles.cardId}`}>{b.batch_display_id}</span>
                  <Badge variant="warning" dot className="ms-auto">
                    审核中
                  </Badge>
                </div>
                <div className={styles.cardName}>{b.batch_name}</div>
                <div className="truncate text-xs text-muted-foreground">{b.project_name}</div>
                {b.annotator && (
                  <p className="text-xs wrap-anywhere text-muted-foreground">
                    标注员 {b.annotator.name}
                  </p>
                )}
                <div className={styles.progress}>
                  <ProgressRow
                    label="待审核"
                    count={b.review_tasks}
                    total={total}
                    pct={pctOf(b.review_tasks)}
                    color="var(--sc-status-caution)"
                  />
                  <ProgressRow
                    label="已通过"
                    count={b.completed_tasks}
                    total={total}
                    pct={pctOf(b.completed_tasks)}
                    color="var(--sc-status-positive)"
                  />
                </div>
              </div>
            </button>
          );
        }}
      />
    </section>
  );
}
