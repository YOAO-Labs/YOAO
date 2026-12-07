import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { listStyles } from "@/components/ui/listStyles";
import { SelectionBar, SelectionCheckbox } from "@/components/ui/SelectionBar";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterGroup } from "@/components/filters/FilterControls";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { useToastStore } from "@/components/ui/Toast";
import {
  flattenTaskPages,
  useTaskList,
  useAnnotations,
  useApproveTask,
  useRejectTask,
} from "@/hooks/useTasks";
import { useReviewerStats } from "@/hooks/useDashboard";
import type { ReviewingBatchItem } from "@/api/dashboard";
import { buildReviewWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { useAuthStore } from "@/stores/authStore";
import { useRejectBatch } from "@/hooks/useBatches";
import { inputDialog } from "@/components/ui/decisionDialog";
import { promptRejectReason } from "./rejectReasonDialog";
import type { RejectPayload } from "./rejectReasonTypes";
import { ReviewSidebar } from "./ReviewSidebar";
import { ReviewBatchCardGrid } from "./ReviewBatchCardGrid";
import {
  clearReviewAssignee,
  readReviewQueueParams,
  readReviewTaskId,
  reviewQueueIsUnchanged,
  reviewQueueScopeKey,
  selectReviewBatch,
  setReviewTaskId,
} from "./reviewUrlState";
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

function AnnotationPreview({ taskId }: { taskId: string }) {
  const { data: annotations } = useAnnotations(taskId);
  if (!annotations?.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {annotations.slice(0, 6).map((a) => (
        <Badge
          key={a.id}
          variant={a.parent_prediction_id ? "ai" : "accent"}
          className="max-w-full whitespace-normal wrap-anywhere"
        >
          {a.class_name} {a.confidence ? `${(a.confidence * 100).toFixed(0)}%` : ""}
        </Badge>
      ))}
      {annotations.length > 6 && (
        <span className="text-xs text-muted-foreground">另有 {annotations.length - 6} 个标注</span>
      )}
    </div>
  );
}

export function ReviewPage() {
  const pushToast = useToastStore((s) => s.push);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const queueScope = readReviewQueueParams(searchParams);
  const selectedProjectId = queueScope.project;
  const selectedBatchId = queueScope.batch;

  const reviewerStatsQuery = useReviewerStats();
  const reviewerStats = reviewerStatsQuery.data;
  const hasReviewerStats = reviewerStats !== undefined;
  const reviewerStatsLoading = reviewerStatsQuery.isLoading && !hasReviewerStats;
  const reviewerStatsInitialPaused = isInitialQueryPaused(reviewerStatsQuery, hasReviewerStats);
  const reviewerStatsRefreshPaused = isRefreshQueryPaused(reviewerStatsQuery, hasReviewerStats);
  const reviewerStatsInitialError = reviewerStatsQuery.isError && !hasReviewerStats;
  const sidebarBatches = useMemo<ReviewingBatchItem[]>(
    () => reviewerStats?.reviewing_batches ?? [],
    [reviewerStats?.reviewing_batches],
  );

  const selectedBatch = useMemo(
    () => sidebarBatches.find((b) => b.batch_id === selectedBatchId) ?? null,
    [sidebarBatches, selectedBatchId],
  );
  const projectId = selectedBatch?.project_id || selectedProjectId || undefined;

  const assigneeFilter = queueScope.assignee;
  const authOwnerKey = useAuthStore(
    (state) => `${state.user?.id ?? "anonymous"}:${state.token ?? "none"}`,
  );
  const paginationScope = JSON.stringify([
    authOwnerKey,
    projectId,
    selectedBatchId,
    assigneeFilter,
  ]);
  const taskListParams = useMemo(
    () => ({
      status: "review" as const,
      limit: 50,
      ...(selectedBatchId ? { batch_id: selectedBatchId } : {}),
      ...(assigneeFilter ? { assignee_id: assigneeFilter } : {}),
    }),
    [selectedBatchId, assigneeFilter],
  );
  const taskListQuery = useTaskList(projectId, taskListParams);
  const taskListData = taskListQuery.data;
  const hasTaskData = taskListData !== undefined;
  const isLoading = taskListQuery.isLoading && !hasTaskData;
  const taskListInitialPaused = isInitialQueryPaused(taskListQuery, hasTaskData);
  const taskListRefreshPaused = isRefreshQueryPaused(taskListQuery, hasTaskData);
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
    estimateSize: 88,
    hasNextPage: Boolean(taskListQuery.hasNextPage),
    isFetchingNextPage: taskListQuery.isFetchingNextPage,
    isFetchNextPageError: taskListQuery.isFetchNextPageError,
    fetchNextPage: () => {
      setLoadMoreRequested(true);
      return taskListQuery.fetchNextPage();
    },
    resetKey: paginationScope,
    scrollElementRef: listScrollRef,
    enabled: Boolean(projectId && !isLoading),
  });

  const approveMut = useApproveTask();
  const rejectMut = useRejectTask();
  const rejectBatchMut = useRejectBatch(projectId ?? "");

  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const queueUrlRef = useRef({ ...queueScope, authOwnerKey });
  const queueScopeKey = reviewQueueScopeKey(authOwnerKey, queueScope);
  const queueScopeKeyRef = useRef(queueScopeKey);
  queueScopeKeyRef.current = queueScopeKey;
  const checkedIdsKey = JSON.stringify([...checkedIds].sort());
  const checkedIdsKeyRef = useRef(checkedIdsKey);
  checkedIdsKeyRef.current = checkedIdsKey;
  const queueSearch = searchParams.toString();

  useEffect(() => {
    const params = new URLSearchParams(queueSearch);
    const next = { ...readReviewQueueParams(params), authOwnerKey };
    const previous = queueUrlRef.current;
    queueUrlRef.current = next;
    if (!reviewQueueIsUnchanged(previous, next)) {
      setCheckedIds(new Set());
    }
  }, [authOwnerKey, queueSearch]);

  useEffect(() => {
    const taskIds = new Set(flattenTaskPages(taskListData?.pages).map((task) => task.id));
    setCheckedIds((previous) => {
      const next = new Set([...previous].filter((id) => taskIds.has(id)));
      if (next.size === previous.size) return previous;
      return next;
    });
  }, [taskListData?.pages]);

  const handleSelectBatch = (b: ReviewingBatchItem | null) => {
    setSearchParams(
      selectReviewBatch(
        searchParams,
        b ? { project_id: b.project_id, batch_id: b.batch_id } : null,
      ),
    );
    setCheckedIds(new Set());
  };

  const clearAssigneeFilter = () => {
    setSearchParams(clearReviewAssignee(searchParams));
    setCheckedIds(new Set());
  };

  const openTaskId = readReviewTaskId(searchParams);
  useEffect(() => {
    if (!openTaskId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSearchParams((previous) => setReviewTaskId(previous, null));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openTaskId, setSearchParams]);

  const toggleChecked = (id: string) => {
    setCheckedIds((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };
  const allChecked = tasks.length > 0 && tasks.every((task) => checkedIds.has(task.id));
  const someChecked = tasks.length > 0 && tasks.some((task) => checkedIds.has(task.id));

  const toggleAll = () => {
    setCheckedIds((previous) => {
      const next = new Set(previous);
      for (const task of tasks) {
        if (allChecked) next.delete(task.id);
        else next.add(task.id);
      }
      return next;
    });
  };

  const openTask = (id: string) => {
    if (projectId) {
      navigate(
        buildReviewWorkbenchUrl(projectId, {
          batchId: selectedBatchId,
          taskId: id,
          returnTo: currentWorkbenchReturnTo(location),
        }),
      );
    } else {
      setSearchParams((previous) => setReviewTaskId(previous, id));
    }
  };
  const runBatchReject = (
    ids: string[],
    payload: RejectPayload,
    actionScopeKey: string,
    actionSelectionKey: string,
  ) => {
    let succeeded = 0;
    let failed = 0;
    let pending = ids.length;
    ids.forEach((id) => {
      rejectMut.mutate(
        { taskId: id, ...payload },
        {
          onSuccess: () => {
            succeeded++;
          },
          onError: () => {
            failed++;
          },
          onSettled: () => {
            pending--;
            if (
              pending === 0 &&
              queueScopeKeyRef.current === actionScopeKey &&
              checkedIdsKeyRef.current === actionSelectionKey
            ) {
              pushToast({
                msg: `已退回 ${succeeded}/${ids.length} 个任务`,
                sub: failed
                  ? `${failed} 项失败`
                  : `类型：${payload.reason_type}${payload.reason ? ` · ${payload.reason}` : ""}`,
                kind: failed ? "error" : "success",
              });
              setCheckedIds(new Set());
            }
          },
        },
      );
    });
  };

  const handleBatchReject = async () => {
    if (rejectBatchMut.isPending) return;
    const batchId = selectedBatchId;
    const scopeKey = queueScopeKeyRef.current;
    const feedback = await inputDialog({
      title: `驳回批次 ${selectedBatch?.batch_display_id ?? batchId}`,
      description:
        "驳回后批次状态变为「已退回」，被分派的标注员会收到通知。已提交质检 / 已通过的任务回退到待标注，**已有标注内容会保留**，标注员可在 reviewer 留言指引下继续修改。",
      label: "驳回原因 / 留言",
      placeholder: "请说明需要标注员重做的具体问题…",
      required: true,
      maxLength: 500,
      tone: "danger",
      confirmLabel: "确认驳回",
    });
    if (!feedback) return;
    if (queueScopeKeyRef.current !== scopeKey) return;
    rejectBatchMut.mutate(
      { batchId, feedback },
      {
        onSuccess: () => pushToast({ msg: "批次已驳回，已通知被分派的标注员", kind: "success" }),
        onError: (e) => pushToast({ msg: "驳回失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  const handleTasksReject = async () => {
    const ids = [...checkedIds];
    if (ids.length === 0) return;
    const actionScopeKey = queueScopeKeyRef.current;
    const actionSelectionKey = checkedIdsKeyRef.current;
    const skipReasonHint =
      ids.length === 1 ? (tasks.find((t) => t.id === ids[0])?.skip_reason ?? null) : null;
    const payload = await promptRejectReason({ count: ids.length, skipReasonHint });
    if (!payload) return;
    if (
      queueScopeKeyRef.current !== actionScopeKey ||
      checkedIdsKeyRef.current !== actionSelectionKey
    ) {
      return;
    }
    runBatchReject(ids, payload, actionScopeKey, actionSelectionKey);
  };

  const runBatchApprove = (actionScopeKey: string, actionSelectionKey: string) => {
    const ids = [...checkedIds];
    let succeeded = 0;
    let failed = 0;
    let pending = ids.length;
    ids.forEach((id) => {
      approveMut.mutate(id, {
        onSuccess: () => {
          succeeded++;
        },
        onError: () => {
          failed++;
        },
        onSettled: () => {
          pending--;
          if (
            pending === 0 &&
            queueScopeKeyRef.current === actionScopeKey &&
            checkedIdsKeyRef.current === actionSelectionKey
          ) {
            pushToast({
              msg: `已通过 ${succeeded}/${ids.length} 个任务`,
              sub: failed ? `${failed} 项失败` : undefined,
              kind: failed ? "error" : "success",
            });
            setCheckedIds(new Set());
          }
        },
      });
    });
  };

  const totalTasks = selectedBatch?.total_tasks ?? 0;
  const pendingReview = selectedBatch?.review_tasks ?? 0;
  const approvedDone = selectedBatch?.completed_tasks ?? 0;
  const unsubmitted = selectedBatch
    ? Math.max(
        0,
        selectedBatch.total_tasks - selectedBatch.review_tasks - selectedBatch.completed_tasks,
      )
    : 0;

  const hasQueueSelection = Boolean(selectedBatchId || selectedProjectId || assigneeFilter);
  const showOverview = !hasQueueSelection && sidebarBatches.length > 0;

  return (
    <Page layout="fill">
      <PageHeader
        title={NAV.review.label}
        description="选择批次，查看待审核任务或勾选任务批量处理。"
      />
      <BatchQueueLayout
        sidebar={
          (sidebarBatches.length > 0 || !!selectedBatchId || !!selectedProjectId) && (
            <ReviewSidebar
              batches={sidebarBatches}
              selectedProjectId={projectId}
              selectedBatchId={selectedBatchId}
              onSelect={handleSelectBatch}
            />
          )
        }
      >
        {(selectedBatchId || assigneeFilter) && (
          <BatchQueueHeader
            batch={selectedBatch}
            actions={
              selectedBatchId && (
                <>
                  <BatchQueueOpenCanvas
                    onOpen={() => tasks[0] && openTask(tasks[0].id)}
                    disabled={tasks.length === 0}
                  />
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => void handleBatchReject()}
                    disabled={rejectBatchMut.isPending}
                  >
                    <Icon name="x" size={12} />
                    整批退回
                  </Button>
                </>
              )
            }
          >
            {assigneeFilter && (
              <FilterGroup compact label="指派范围" hideLabel>
                <ActiveFilterChip label="仅看指派标注员" onRemove={clearAssigneeFilter} />
              </FilterGroup>
            )}
          </BatchQueueHeader>
        )}

        {reviewerStatsRefreshPaused && <QueryPausedNotice resource="审核批次" />}

        {reviewerStatsQuery.isError && hasReviewerStats && (
          <BatchQueueError
            refreshing
            resource="审核批次"
            error={reviewerStatsQuery.error}
            onRetry={() => void reviewerStatsQuery.refetch()}
          />
        )}

        {reviewerStatsInitialError ? (
          <BatchQueueError
            resource="审核批次"
            error={reviewerStatsQuery.error}
            onRetry={() => void reviewerStatsQuery.refetch()}
          />
        ) : reviewerStatsInitialPaused ? (
          <QueryPausedState resource="审核批次" />
        ) : reviewerStatsLoading ? (
          <BatchQueueLoading />
        ) : taskListRefreshPaused ? (
          <QueryPausedNotice resource={loadMoreRequested ? "更多任务" : "任务列表"} />
        ) : taskListQuery.isError && hasTaskData ? (
          <BatchQueueError
            refreshing
            resource="任务列表"
            error={taskListQuery.error}
            onRetry={() => void taskListQuery.refetch()}
          />
        ) : null}

        {selectedBatch && (
          <BatchQueueProgress
            total={totalTasks}
            status={
              <Badge variant="warning" dot>
                审核中
              </Badge>
            }
            metrics={[
              { label: "待审核", count: pendingReview, tone: "review" },
              { label: "已通过", count: approvedDone, tone: "approved" },
            ]}
            note={unsubmitted > 0 ? `仍有 ${unsubmitted} 个任务尚未提交质检` : undefined}
          />
        )}

        <h2 className="mb-3 shrink-0 text-sm font-semibold">
          {showOverview || (!hasQueueSelection && !hasReviewerStats) ? "批次列表" : "任务列表"}
        </h2>

        {reviewerStatsInitialError ||
        reviewerStatsInitialPaused ||
        reviewerStatsLoading ? null : showOverview ? (
          <ReviewBatchCardGrid batches={sidebarBatches} onSelect={handleSelectBatch} />
        ) : isLoading ? (
          <BatchQueueLoading />
        ) : taskListInitialPaused ? (
          <QueryPausedState resource="待审核任务" />
        ) : taskListQuery.isError && !hasTaskData ? (
          <BatchQueueError
            resource="待审核任务"
            error={taskListQuery.error}
            onRetry={() => void taskListQuery.refetch()}
          />
        ) : tasks.length === 0 ? (
          <BatchQueueEmpty
            icon={NAV.review.icon}
            title={selectedBatchId ? "该批次暂无待审核任务" : "暂无待审核任务"}
          >
            <p className="text-xs text-muted-foreground">任务提交质检后会显示在这里。</p>
          </BatchQueueEmpty>
        ) : (
          <>
            <div className={`${listStyles.header} flex min-h-10 items-center`}>
              <label className="-ms-1 inline-flex min-h-6 cursor-pointer items-center gap-2">
                <SelectionCheckbox
                  aria-label={`选择已加载任务，共 ${total} 个待审核任务`}
                  checked={allChecked}
                  indeterminate={someChecked && !allChecked}
                  onChange={toggleAll}
                  className="mx-1"
                />
                <span className="tabular-nums">共 {total} 个待审核任务</span>
              </label>
            </div>
            <SelectionBar
              placement="inline"
              count={checkedIds.size}
              label={`已选 ${checkedIds.size} 个任务`}
              ariaLabel="审核任务批量操作"
              onClear={() => setCheckedIds(new Set())}
            >
              <Button
                variant="primary"
                size="sm"
                onClick={() => runBatchApprove(queueScopeKeyRef.current, checkedIdsKeyRef.current)}
              >
                <Icon name="check" size={11} />
                批量通过 ({checkedIds.size})
              </Button>
              <Button variant="danger" size="sm" onClick={() => void handleTasksReject()}>
                <Icon name="x" size={11} />
                批量退回 ({checkedIds.size})
              </Button>
            </SelectionBar>
            <VirtualListViewport
              items={tasks}
              getItemKey={(task) => task.id}
              estimateSize={88}
              ariaLabel="待审核任务列表"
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
              {(task) => (
                <BatchQueueTaskRow
                  task={task}
                  status={
                    <Badge variant="warning" dot>
                      待审核
                    </Badge>
                  }
                  selection={{
                    checked: checkedIds.has(task.id),
                    onToggle: () => toggleChecked(task.id),
                  }}
                  preview={<AnnotationPreview taskId={task.id} />}
                  onOpen={() => openTask(task.id)}
                />
              )}
            </VirtualListViewport>
          </>
        )}
      </BatchQueueLayout>
    </Page>
  );
}
