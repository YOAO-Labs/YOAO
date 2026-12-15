import { useCallback, useRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Database } from "lucide-react";
import type { TrainingDatasetSummary } from "@/api/trainingDatasets";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { TASKS } from "@/api/generated/capabilityVocab.gen";
import { TrainingError, TrainingLoading } from "../Training/TrainingFeedback";
import { TrainingListControls, type TrainingListFilters } from "../Training/TrainingListControls";

type DatasetAction = "retry" | "download" | "delete" | "cancel";
const statuses: Record<string, string> = {
  pending: "等待构建",
  running: "构建中",
  ready: "已就绪",
  failed: "构建失败",
  cancelled: "已取消",
};

export function ProjectTrainingDataActions({
  version,
  pending,
  onAction,
}: {
  version: TrainingDatasetSummary;
  pending: boolean;
  onAction: (kind: DatasetAction, version: TrainingDatasetSummary) => void;
}) {
  const building = ["pending", "running"].includes(version.status);
  return (
    <div className="flex items-center gap-1">
      {building && version.async_job_id && (
        <Button
          size="xs"
          variant="ghost"
          disabled={pending}
          onClick={() => onAction("cancel", version)}
        >
          取消构建
        </Button>
      )}
      {version.status === "ready" && (
        <Button size="xs" disabled={pending} onClick={() => onAction("download", version)}>
          下载训练包
        </Button>
      )}
      {["failed", "cancelled"].includes(version.status) && (
        <Button size="xs" disabled={pending} onClick={() => onAction("retry", version)}>
          重试
        </Button>
      )}
      {!building && (
        <Button
          size="xs"
          variant="ghost"
          disabled={pending}
          onClick={() => onAction("delete", version)}
        >
          删除
        </Button>
      )}
    </div>
  );
}

export function ProjectTrainingDataVersions({
  items,
  total,
  loading,
  error,
  pending,
  hasNextPage,
  isFetchingNextPage,
  isFetchNextPageError = false,
  onFetchNextPage,
  resetKey,
  onRetry,
  href,
  onAction,
  selectedId,
  filters,
  onFilter,
  onReset,
  taskFilter,
  hasExtraFilters = false,
  showTask = false,
  onPrepare,
  prepareDisabled = false,
}: {
  items: TrainingDatasetSummary[];
  total?: number | null;
  loading: boolean;
  error?: string;
  pending: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError?: boolean;
  onFetchNextPage: () => void;
  resetKey?: string;
  onRetry: () => void;
  href: (id: string) => string;
  onAction: (kind: DatasetAction, version: TrainingDatasetSummary) => void;
  selectedId?: string;
  filters: TrainingListFilters;
  onFilter: (values: Partial<TrainingListFilters>) => void;
  onReset: () => void;
  taskFilter?: ReactNode;
  hasExtraFilters?: boolean;
  showTask?: boolean;
  onPrepare?: () => void;
  prepareDisabled?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const infinite = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 56,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage: onFetchNextPage,
    resetKey,
    scrollElementRef: scrollRef,
    enabled: !loading,
  });
  const getItemKey = useCallback((version: TrainingDatasetSummary) => version.id, []);
  const columnLabels = [
    "版本名称",
    ...(showTask ? ["数据类型"] : []),
    "状态",
    "样本数",
    "类别数",
    "训练包",
    "创建时间",
    "操作",
  ];

  const hasFilter = hasExtraFilters || Object.values(filters).some(Boolean);

  return (
    <section aria-label="数据版本" className="min-w-0">
      <TrainingListControls
        kind="数据版本"
        filters={filters}
        onChange={onFilter}
        onReset={onReset}
        statuses={statuses}
        hasExtraFilters={hasExtraFilters}
      >
        {taskFilter}
      </TrainingListControls>
      <div className={listStyles.surface}>
        {loading && <TrainingLoading label="正在加载数据版本…" />}
        {error && items.length === 0 && (
          <div className="p-3">
            <TrainingError message={error} onRetry={onRetry} />
          </div>
        )}
        {!loading && (items.length > 0 || !error) && (
          <VirtualTableViewport
            items={items}
            getItemKey={getItemKey}
            columnCount={columnLabels.length}
            estimateSize={56}
            pinnedKey={selectedId}
            tableAriaLabel="训练数据版本列表"
            tableAriaBusy={loading || isFetchingNextPage}
            className="max-h-[65vh]"
            tableClassName={listStyles.table}
            scrollElementRef={scrollRef}
            sentinelRef={infinite.sentinelRef}
            onVisibleRangeChange={infinite.handleVisibleRange}
            header={
              <tr>
                {columnLabels.map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            }
            renderRow={(version) => {
              const building = ["pending", "running"].includes(version.status);
              const samples = version.summary?.samples ?? version.summary?.eligible;
              return (
                <tr key={version.id} aria-selected={selectedId === version.id}>
                  <td>
                    <div className="flex items-center gap-2">
                      {version.version_ordinal != null && (
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          V{version.version_ordinal}
                        </span>
                      )}
                      <Link
                        title={version.name}
                        className="max-w-64 truncate rounded-sm text-left font-medium text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
                        to={href(version.id)}
                      >
                        {version.name}
                      </Link>
                    </div>
                    {version.error_message && (
                      <p className="mt-1 max-w-64 text-xs text-status-danger">
                        <CopyableError message={version.error_message} truncate />
                      </p>
                    )}
                  </td>
                  {showTask && (
                    <td className="whitespace-nowrap text-muted-foreground">
                      {version.task ? (TASKS[version.task]?.label ?? version.task) : "未识别"}
                    </td>
                  )}
                  <td className="whitespace-nowrap">
                    <Badge
                      dot
                      variant={
                        version.status === "ready"
                          ? "success"
                          : version.status === "failed"
                            ? "danger"
                            : building
                              ? "warning"
                              : "default"
                      }
                    >
                      {statuses[version.status] ?? version.status}
                    </Badge>
                    {building && <ProgressBar value={version.progress_pct} />}
                  </td>
                  <td className="whitespace-nowrap tabular-nums">
                    {typeof samples === "number" ? samples : "—"}
                  </td>
                  <td className="whitespace-nowrap tabular-nums">{version.class_count ?? "—"}</td>
                  <td className="whitespace-nowrap tabular-nums text-muted-foreground">
                    {version.size_bytes == null
                      ? "—"
                      : `${(version.size_bytes / 1024 / 1024).toFixed(1)} MB`}
                  </td>
                  <td className="whitespace-nowrap tabular-nums text-muted-foreground">
                    <time dateTime={version.created_at}>
                      {new Date(version.created_at).toLocaleString("zh-CN", { hour12: false })}
                    </time>
                  </td>
                  <td className="whitespace-nowrap">
                    <ProjectTrainingDataActions
                      version={version}
                      pending={pending}
                      onAction={onAction}
                    />
                  </td>
                </tr>
              );
            }}
            empty={
              !error ? (
                <tr>
                  <td colSpan={columnLabels.length}>
                    <div className="flex flex-col items-center px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                      <Database aria-hidden="true" className="mb-3 size-6 text-muted-foreground" />
                      <h3 className="text-sm font-medium">
                        {hasFilter ? "没有符合条件的数据版本" : "尚无训练数据版本"}
                      </h3>
                      <p className="mt-1.5 text-xs text-muted-foreground">
                        {hasFilter
                          ? "调整筛选条件，或重置后查看全部数据版本。"
                          : "冻结当前项目的训练与验证数据后，即可用于创建训练实验。"}
                      </p>
                      {hasFilter ? (
                        <Button size="sm" variant="ghost" className="mt-3" onClick={onReset}>
                          重置筛选
                        </Button>
                      ) : (
                        onPrepare && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="mt-3"
                            disabled={prepareDisabled}
                            onClick={onPrepare}
                          >
                            准备新版本
                          </Button>
                        )
                      )}
                    </div>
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
      </div>
    </section>
  );
}
