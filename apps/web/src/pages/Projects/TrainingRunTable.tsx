import { useCallback, useRef } from "react";
import { Link } from "react-router-dom";
import type { TrainingRunOut } from "@/api/trainingRuns";
import { Badge } from "@/components/ui/Badge";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { TrainingLoading } from "../Training/TrainingFeedback";
import {
  trainingProgress,
  trainingStatusLabels,
  trainingStatusVariant,
  trainingTaskLabel,
  trainingTaskOf,
} from "../Training/trainingPresentation";

const columns = ["实验名称", "状态", "任务", "训练框架", "基础权重", "训练进度", "创建时间"];

export function TrainingRunTable({
  items,
  total,
  loading,
  failed,
  hasNextPage,
  isFetchingNextPage,
  isFetchNextPageError = false,
  onFetchNextPage,
  resetKey,
  selectedId,
  href,
}: {
  items: TrainingRunOut[];
  total?: number | null;
  loading: boolean;
  failed: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError?: boolean;
  onFetchNextPage: () => void;
  resetKey?: string;
  selectedId: string;
  href: (id: string) => string;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const infinite = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 52,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage: onFetchNextPage,
    resetKey,
    scrollElementRef: scrollRef,
    enabled: !loading,
  });
  const getItemKey = useCallback((run: TrainingRunOut) => run.id, []);

  return (
    <>
      {loading && <TrainingLoading label="正在加载训练实验…" rows={2} />}
      {!loading && (items.length > 0 || !failed) && (
        <VirtualTableViewport
          items={items}
          getItemKey={getItemKey}
          columnCount={columns.length}
          estimateSize={52}
          pinnedKey={selectedId || undefined}
          tableAriaLabel="训练实验列表"
          tableAriaBusy={loading || isFetchingNextPage}
          className="max-h-[65vh] border-t border-border"
          tableClassName={listStyles.table}
          scrollElementRef={scrollRef}
          sentinelRef={infinite.sentinelRef}
          onVisibleRangeChange={infinite.handleVisibleRange}
          header={
            <tr className="bg-muted/40 text-xs text-muted-foreground">
              {columns.map((label) => (
                <th key={label} scope="col" className="px-4 py-3 font-medium">
                  {label}
                </th>
              ))}
            </tr>
          }
          renderRow={(run) => {
            const progress = trainingProgress(run);
            return (
              <tr
                key={run.id}
                aria-selected={selectedId === run.id}
                className="border-t border-border hover:bg-muted/30 aria-selected:bg-selected"
              >
                <td className="px-4 py-3">
                  <Link
                    className="inline-block max-w-72 truncate rounded-sm align-middle text-left font-medium text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
                    title={run.name}
                    to={href(run.id)}
                  >
                    {run.name}
                  </Link>
                </td>
                <td className="px-4 py-3">
                  <Badge dot variant={trainingStatusVariant(run.status)}>
                    {trainingStatusLabels[run.status] ?? run.status}
                  </Badge>
                </td>
                <td className="px-4 py-3">
                  {trainingTaskLabel(run.task ?? trainingTaskOf(run.config))}
                </td>
                <td className="px-4 py-3">
                  {run.config.framework === "ultralytics"
                    ? "Ultralytics"
                    : run.config.framework === "libreyolo"
                      ? "LibreYOLO"
                      : String(run.config.framework ?? "—")}{" "}
                  <span className="text-muted-foreground">
                    {String(run.config.framework_version ?? "")}
                  </span>
                </td>
                <td className="px-4 py-3 font-mono">
                  {typeof run.config.base_model === "object" && run.config.base_model !== null
                    ? String((run.config.base_model as { id?: string }).id ?? "—")
                    : String(run.config.base_model ?? "—")}
                </td>
                <td className="px-4 py-3 tabular-nums">
                  {run.status === "queued"
                    ? "等待调度"
                    : `${progress.epoch} / ${progress.total} 轮`}
                </td>
                <td className="px-4 py-3 tabular-nums text-muted-foreground">
                  <time dateTime={run.created_at}>
                    {new Date(run.created_at).toLocaleString("zh-CN")}
                  </time>
                </td>
              </tr>
            );
          }}
          empty={
            !failed ? (
              <tr>
                <td
                  colSpan={columns.length}
                  className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-xs text-muted-foreground"
                >
                  没有符合条件的实验，请调整筛选或新建实验。
                </td>
              </tr>
            ) : undefined
          }
          footer={
            <VirtualListFooter
              loadedCount={items.length}
              total={total}
              hasNextPage={hasNextPage}
              isFetchingNextPage={isFetchingNextPage}
              isFetchNextPageError={isFetchNextPageError}
              onRetryNextPage={onFetchNextPage}
              onLoadMore={onFetchNextPage}
            />
          }
        />
      )}
    </>
  );
}
