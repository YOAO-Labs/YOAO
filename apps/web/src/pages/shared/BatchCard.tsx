import { useId, type ComponentProps } from "react";
import type { MyBatchItem, ReviewingBatchItem } from "@/api/dashboard";
import { Thumbnail } from "@/components/Thumbnail";
import { Badge } from "@/components/ui/Badge";
import { useElementStyle } from "@/components/ui/useElementStyle";
import styles from "./BatchCardGrid.module.css";

type QueueBatch =
  | { area: "annotate"; batch: MyBatchItem }
  | { area: "review"; batch: ReviewingBatchItem };

const statusBadges: Record<
  string,
  { label: string; variant: ComponentProps<typeof Badge>["variant"] }
> = {
  active: { label: "未开始", variant: "outline" },
  annotating: { label: "标注中", variant: "accent" },
  reviewing: { label: "审核中", variant: "warning" },
  rejected: { label: "已驳回", variant: "danger" },
};

const stages = {
  completed: { label: "已通过", color: "bg-status-positive" },
  review: { label: "待审核", color: "bg-status-caution" },
  in_progress: { label: "标注中", color: "bg-status-info-alt" },
  rejected: { label: "待重做", color: "bg-status-danger" },
  pending: { label: "未开始", color: "bg-muted-foreground/50" },
  unsubmitted: { label: "待提交", color: "bg-muted-foreground/50" },
};

function taskSegments({ area, batch }: QueueBatch) {
  const { total_tasks, review_tasks, completed_tasks } = batch;
  const unsubmitted = total_tasks - completed_tasks - review_tasks;
  const counts: [keyof typeof stages, number][] = [
    ["completed", completed_tasks],
    ["review", review_tasks],
  ];
  if (area === "annotate") {
    const inProgress = batch.in_progress_tasks ?? 0;
    counts.push(
      ["in_progress", inProgress],
      ["rejected", batch.rejected_tasks],
      ["pending", unsubmitted - inProgress - batch.rejected_tasks],
    );
  } else {
    counts.push(["unsubmitted", unsubmitted]);
  }
  return counts.filter(([, count]) => count > 0);
}

export function BatchCard(props: QueueBatch & { onSelect: () => void }) {
  const { area, batch, onSelect } = props;
  const descriptionId = useId();
  const status = area === "annotate" ? batch.status : "reviewing";
  const badge = statusBadges[status];
  const feedback = area === "annotate" && batch.status === "rejected" && batch.review_feedback;
  const segments = taskSegments(props);
  const trackRef = useElementStyle<HTMLSpanElement>({
    gridTemplateColumns: segments.map(([, count]) => `${count}fr`).join(" "),
  });

  return (
    <button
      type="button"
      className={`${styles.card} sc-card-interactive`}
      aria-label={`查看批次 ${batch.batch_display_id} ${batch.batch_name}`}
      aria-describedby={descriptionId}
      onClick={onSelect}
    >
      <span className={styles.cover}>
        <Thumbnail src={batch.thumbnail_url} blurhash={batch.cover_blurhash} fillContainer />
      </span>
      <span className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-sm font-semibold wrap-anywhere">{batch.batch_name}</span>
        <span className="font-mono text-xs wrap-anywhere text-muted-foreground">
          {batch.batch_display_id}
        </span>
      </span>
      <span
        id={descriptionId}
        className="flex min-w-0 flex-col gap-1.5 text-xs text-muted-foreground"
      >
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="wrap-anywhere">{batch.project_name}</span>
          <span className="tabular-nums">共 {batch.total_tasks} 个任务</span>
          <Badge variant={badge?.variant ?? "outline"} dot className="ms-auto">
            {badge?.label ?? status}
          </Badge>
        </span>
        {area === "review" && batch.annotator && (
          <span className="wrap-anywhere">标注员 {batch.annotator.name}</span>
        )}
        {segments.length > 0 && (
          <>
            <span
              ref={trackRef}
              aria-hidden="true"
              className="grid h-1.5 overflow-hidden rounded-full"
            >
              {segments.map(([stage]) => (
                <span key={stage} className={stages[stage].color} />
              ))}
            </span>
            <span className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
              {segments.map(([stage, count]) => (
                <span key={stage} className="inline-flex items-center gap-1 whitespace-nowrap">
                  <span
                    aria-hidden="true"
                    className={`size-1.5 rounded-full ${stages[stage].color}`}
                  />
                  {stages[stage].label} {count}
                </span>
              ))}
            </span>
          </>
        )}
        {feedback && (
          <span
            className="border-s-2 border-status-danger bg-status-danger-soft px-3 py-2"
            title={feedback}
          >
            <span className="line-clamp-2 wrap-anywhere">
              <strong className="font-medium text-status-danger">驳回反馈：</strong>
              {feedback}
            </span>
          </span>
        )}
      </span>
    </button>
  );
}
