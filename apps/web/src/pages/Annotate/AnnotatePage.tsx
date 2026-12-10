import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { listStyles } from "@/components/ui/listStyles";
import { useAuthStore } from "@/stores/authStore";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { QueueSearch, matchesBatch } from "@/pages/shared/QueueSearch";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { useToastStore } from "@/components/ui/Toast";
import { flattenTaskPages, useTaskList } from "@/hooks/useTasks";
import { useMyBatches } from "@/hooks/useDashboard";
import { useSubmitBatch } from "@/hooks/useBatches";
import type { MyBatchItem } from "@/api/dashboard";
import type { TaskResponse } from "@/types";
import { AnnotateSidebar } from "./AnnotateSidebar";
import { BatchCardGrid } from "./BatchCardGrid";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import {
  isInitialQueryPaused,
  isQueryPaused,
  isRefreshQueryPaused,
  QueryPausedNotice,
  QueryPausedState,
} from "@/pages/shared/QueryState";
import {
  BatchQueueEmpty,
  BatchQueueError,
  BatchQueueHeader,
  BatchQueueLayout,
  BatchQueueLoading,
  BatchQueueOpenCanvas,
  BatchQueueProgress,
  BatchQueueTaskRow,
} from "@/pages/shared/BatchQueue";

const STATUS_BADGE: Record<
  string,
  { label: string; variant: "accent" | "warning" | "danger" | "outline" }
> = {
  active: { label: "未开始", variant: "outline" },
  annotating: { label: "标注中", variant: "accent" },
  reviewing: { label: "审核中", variant: "warning" },
  rejected: { label: "已驳回", variant: "danger" },
};

const filters = {
  all: "全部",
  in_progress: "标注中",
  rejected: "待重做",
  review: "待审核",
  completed: "已通过",
} as const;

function TaskRow({ task, onOpen }: { task: TaskResponse; onOpen: () => void }) {
  const isLocked = task.status === "review" || task.status === "completed";
  const statusLabel =
    task.status === "completed"
      ? "已完成"
      : task.status === "review"
        ? "待审核"
        : task.status === "rejected"
          ? "待重做"
          : task.total_annotations > 0
            ? "进行中"
            : task.total_predictions > 0
              ? "AI 已预标"
              : "未开始";
  const statusVariant =
    task.status === "completed"
      ? ("success" as const)
      : task.status === "review"
        ? ("warning" as const)
        : task.status === "rejected"
          ? ("danger" as const)
          : task.total_annotations > 0
            ? ("accent" as const)
            : task.total_predictions > 0
              ? ("ai" as const)
              : ("outline" as const);

  return (
    <BatchQueueTaskRow
      task={task}
      onOpen={onOpen}
      status={
        <>
          <Badge variant={statusVariant} dot>
            {statusLabel}
          </Badge>
          {isLocked && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Icon name="lock" size={12} />
              已锁定
            </span>
          )}
        </>
      }
    />
  );
}

export function AnnotatePage() {
  const pushToast = useToastStore((s) => s.push);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedBatchId = searchParams.get("batch") ?? "";
  const filter = searchParams.get("status") ?? "all";
  const status = Object.keys(filters).includes(filter) ? filter : "all";
  const className = searchParams.get("class")?.trim() ?? "";
  const batchSearch = searchParams.get("batchSearch") ?? "";

  const batchesQuery = useMyBatches();
  const batches = useMemo(() => batchesQuery.data ?? [], [batchesQuery.data]);
  const visibleBatches = useMemo(
    () =>
      batches.filter((batch) => {
        if (batchSearch && !matchesBatch(batch, batchSearch)) return false;
        switch (status) {
          case "in_progress":
            return (batch.in_progress_tasks ?? 0) > 0;
          case "review":
            return batch.review_tasks > 0;
          case "completed":
            return batch.completed_tasks > 0;
          case "rejected":
            return batch.rejected_tasks > 0;
          default:
            return true;
        }
      }),
    [batches, status, batchSearch],
  );
  const hasBatchData = batchesQuery.data !== undefined;
  const batchesLoading = batchesQuery.isLoading && !hasBatchData;
  const batchesInitialPaused = isInitialQueryPaused(batchesQuery, hasBatchData);
  const batchesRefreshPaused = isRefreshQueryPaused(batchesQuery, hasBatchData);
  const batchesInitialError = batchesQuery.isError && !hasBatchData;
  const selectedBatch = useMemo(
    () => batches.find((b) => b.batch_id === selectedBatchId) ?? null,
    [batches, selectedBatchId],
  );

  const projectId = selectedBatch?.project_id;
  const authOwnerKey = useAuthStore(
    (state) => `${state.user?.id ?? "anonymous"}:${state.token ?? "none"}`,
  );
  const paginationScope = JSON.stringify([
    authOwnerKey,
    projectId,
    selectedBatchId,
    status,
    className,
  ]);
  const taskListParams = useMemo(
    () =>
      selectedBatchId
        ? {
            batch_id: selectedBatchId,
            limit: 50,
            ...(status !== "all" ? { status } : {}),
            ...(className ? { class_name: className } : {}),
          }
        : undefined,
    [selectedBatchId, status, className],
  );
  const taskListQuery = useTaskList(projectId, taskListParams);
  const taskListData = taskListQuery.data;
  const hasTaskData = taskListData !== undefined;
  const tasksLoading = taskListQuery.isLoading && !hasTaskData;
  const tasksInitialPaused = isInitialQueryPaused(taskListQuery, hasTaskData);
  const tasksRefreshPaused = isRefreshQueryPaused(taskListQuery, hasTaskData);
  const taskListPaused = isQueryPaused(taskListQuery);
  const [loadMoreRequested, setLoadMoreRequested] = useState(false);
  useEffect(() => {
    if (!taskListPaused && !taskListQuery.isFetchingNextPage) {
      setLoadMoreRequested(false);
    }
  }, [taskListPaused, taskListQuery.isFetchingNextPage]);
  const tasks = useMemo(() => flattenTaskPages(taskListData?.pages), [taskListData?.pages]);
  const total = taskListData?.pages[0]?.total ?? tasks.length;
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: tasks.length,
    estimateSize: 64,
    hasNextPage: Boolean(taskListQuery.hasNextPage),
    isFetchingNextPage: taskListQuery.isFetchingNextPage,
    isFetchNextPageError: taskListQuery.isFetchNextPageError,
    fetchNextPage: () => {
      setLoadMoreRequested(true);
      return taskListQuery.fetchNextPage();
    },
    resetKey: paginationScope,
    scrollElementRef: listScrollRef,
    enabled: Boolean(selectedBatch && !tasksLoading),
  });

  const submitBatchMut = useSubmitBatch(projectId ?? "");
  const submitBatch = submitBatchMut.mutate;
  const handleSubmitBatch = (batch: MyBatchItem) => {
    submitBatch(batch.batch_id, {
      onSuccess: (result) => {
        pushToast({
          msg: `已提交 ${result.submitted_tasks} 个任务质检`,
          sub:
            result.remaining_tasks > 0
              ? `仍有 ${result.remaining_tasks} 个任务未送审`
              : "等待审核员处理",
          kind: "success",
        });
      },
      onError: (e) => {
        const msg = e instanceof Error ? e.message : "提交失败";
        pushToast({ msg: "提交质检失败", sub: msg, kind: "error" });
      },
    });
  };

  const handleSelectBatch = (b: MyBatchItem | null) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      if (b) next.set("batch", b.batch_id);
      else next.delete("batch");
      return next;
    });
  };

  const setStatus = (value: string) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      if (value !== "all") next.set("status", value);
      else next.delete("status");
      return next;
    });
  };

  const openWorkbench = (taskId?: string) => {
    if (!selectedBatch) return;
    navigate(
      buildWorkbenchUrl(selectedBatch.project_id, {
        batchId: selectedBatch.batch_id,
        taskId,
        returnTo: currentWorkbenchReturnTo(location),
      }),
    );
  };

  const inProgress = selectedBatch?.in_progress_tasks ?? 0;
  const startedDone = selectedBatch
    ? inProgress + selectedBatch.review_tasks + selectedBatch.completed_tasks
    : 0;
  const reviewDone = selectedBatch ? selectedBatch.review_tasks + selectedBatch.completed_tasks : 0;
  const approvedDone = selectedBatch?.completed_tasks ?? 0;
  const totalTasks = selectedBatch?.total_tasks ?? 0;
  const pendingTasks = Math.max(0, totalTasks - startedDone);
  const rejectedTasks = selectedBatch?.rejected_tasks ?? 0;
  const unsubmittedTasks = Math.max(
    0,
    totalTasks - (selectedBatch?.review_tasks ?? 0) - approvedDone - rejectedTasks,
  );
  const canSubmitBatch =
    !!selectedBatch &&
    unsubmittedTasks > 0 &&
    (selectedBatch.status === "annotating" || selectedBatch.status === "reviewing");

  const confirmSubmitBatch = async (batch: MyBatchItem, pendingCount: number) => {
    if (
      !(await confirmDialog({
        title: "提交批次质检",
        description: `批次「${batch.batch_name}」仍有 ${pendingCount} 个任务未送审，提交后将整批锁定，无法继续修改。`,
        confirmLabel: "提交质检",
      }))
    )
      return;
    handleSubmitBatch(batch);
  };

  return (
    <Page layout="fill">
      <PageHeader title={NAV.annotate.label} description="选择批次，查看标注任务和进度。" />
      <BatchQueueLayout
        sidebar={
          (visibleBatches.length > 0 || !!selectedBatchId) && (
            <AnnotateSidebar
              batches={selectedBatch ? batches : visibleBatches}
              selectedBatchId={selectedBatchId}
              onSelect={handleSelectBatch}
            />
          )
        }
      >
        {selectedBatch && (
          <BatchQueueHeader
            batch={selectedBatch}
            actions={
              <>
                <BatchQueueOpenCanvas onOpen={() => openWorkbench()} />
                {canSubmitBatch && (
                  <Button
                    size="sm"
                    disabled={submitBatchMut.isPending}
                    title={`仍有 ${unsubmittedTasks} 个任务未送审；确认后整批提交`}
                    onClick={() => void confirmSubmitBatch(selectedBatch, unsubmittedTasks)}
                  >
                    <Icon name="check" size={14} />
                    提交质检
                  </Button>
                )}
              </>
            }
          />
        )}

        {selectedBatch?.status === "rejected" && selectedBatch.review_feedback && (
          <div className="mb-4 shrink-0 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-sm">
            <strong className="font-medium text-status-danger">审核员驳回反馈</strong>
            <p className="mt-1 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
              {selectedBatch.review_feedback}
            </p>
          </div>
        )}

        {selectedBatch && (
          <BatchQueueProgress
            total={totalTasks}
            status={
              <Badge variant={STATUS_BADGE[selectedBatch.status]?.variant ?? "outline"} dot>
                {STATUS_BADGE[selectedBatch.status]?.label ?? selectedBatch.status}
              </Badge>
            }
            metrics={[
              { label: "已开始", count: startedDone, tone: "started" },
              { label: "已送审", count: reviewDone, tone: "review" },
              { label: "已通过", count: approvedDone, tone: "approved" },
            ]}
            note={
              <span className="flex flex-wrap gap-x-3">
                <span>待标 {pendingTasks}</span>
                <span>标注中 {inProgress}</span>
              </span>
            }
          />
        )}

        <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{selectedBatch ? "任务列表" : "批次列表"}</h2>
          <QueueSearch by={selectedBatch ? "class" : "batchSearch"} />
          <SegmentedControl
            aria-label="任务状态筛选"
            value={status}
            onValueChange={(value) => {
              if (value !== null) setStatus(value);
            }}
          >
            {Object.entries(filters).map(([value, label]) => (
              <SegmentedControlItem key={value} value={value}>
                {label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
        {batchesRefreshPaused && <QueryPausedNotice resource="分派批次" />}

        {batchesQuery.isError && hasBatchData && (
          <BatchQueueError
            refreshing
            resource="分派批次"
            error={batchesQuery.error}
            onRetry={() => void batchesQuery.refetch()}
          />
        )}

        {tasksRefreshPaused && (
          <QueryPausedNotice resource={loadMoreRequested ? "更多任务" : "任务列表"} />
        )}

        {selectedBatch && taskListQuery.isError && hasTaskData && (
          <BatchQueueError
            refreshing
            resource="任务列表"
            error={taskListQuery.error}
            onRetry={() => void taskListQuery.refetch()}
          />
        )}

        {!selectedBatch ? (
          batchesLoading ? (
            <BatchQueueLoading />
          ) : batchesInitialPaused ? (
            <QueryPausedState resource="分派批次" />
          ) : batchesInitialError ? (
            <BatchQueueError
              resource="分派批次"
              error={batchesQuery.error}
              onRetry={() => void batchesQuery.refetch()}
            />
          ) : visibleBatches.length === 0 ? (
            <BatchQueueEmpty
              icon={NAV.annotate.icon}
              title={batchSearch || status !== "all" ? "没有符合条件的批次" : "暂无分派批次"}
            >
              {batchSearch ? (
                <p>请清除搜索或更换关键词。</p>
              ) : status !== "all" ? (
                <Button type="button" size="sm" onClick={() => setStatus("all")}>
                  查看全部批次
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">联系项目管理员分派批次。</p>
              )}
            </BatchQueueEmpty>
          ) : (
            <BatchCardGrid batches={visibleBatches} onSelect={handleSelectBatch} />
          )
        ) : tasksLoading ? (
          <BatchQueueLoading />
        ) : tasksInitialPaused ? (
          <QueryPausedState resource="任务列表" />
        ) : taskListQuery.isError && !hasTaskData ? (
          <BatchQueueError
            resource="任务列表"
            error={taskListQuery.error}
            onRetry={() => void taskListQuery.refetch()}
          />
        ) : tasks.length === 0 ? (
          <BatchQueueEmpty
            icon={NAV.annotate.icon}
            title={className || status !== "all" ? "没有符合条件的任务" : "该批次暂无任务"}
          >
            {className ? (
              <p>请搜索完整的标注类别名，或清除搜索。</p>
            ) : (
              status !== "all" && (
                <Button type="button" size="sm" onClick={() => setStatus("all")}>
                  查看全部任务
                </Button>
              )
            )}
          </BatchQueueEmpty>
        ) : (
          <>
            <div className={`${listStyles.header} flex min-h-10 items-center`}>
              <span className="tabular-nums">共 {total} 个任务</span>
            </div>
            <VirtualListViewport
              items={tasks}
              getItemKey={(t) => t.id}
              estimateSize={64}
              ariaLabel="标注任务列表"
              className={listStyles.viewport}
              scrollElementRef={listScrollRef}
              sentinelRef={sentinelRef}
              onVisibleRangeChange={handleVisibleRange}
              footer={
                <VirtualListFooter
                  loadedCount={tasks.length}
                  total={total}
                  hasNextPage={Boolean(taskListQuery.hasNextPage)}
                  isFetchingNextPage={taskListQuery.isFetchingNextPage}
                  isFetchNextPageError={taskListQuery.isFetchNextPageError}
                  onRetryNextPage={() => {
                    setLoadMoreRequested(true);
                    void taskListQuery.fetchNextPage();
                  }}
                  onLoadMore={triggerNextPage}
                />
              }
            >
              {(t) => <TaskRow task={t} onOpen={() => openWorkbench(t.id)} />}
            </VirtualListViewport>
          </>
        )}
      </BatchQueueLayout>
    </Page>
  );
}
