import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { listStyles } from "@/components/ui/listStyles";
import { SelectionBar, SelectionCheckbox } from "@/components/ui/SelectionBar";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterGroup, FilterSelect } from "@/components/filters/FilterControls";
import { QueueSearch, matchesBatch } from "@/pages/shared/QueueSearch";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { useToastStore } from "@/components/ui/Toast";
import { flattenTaskPages, useTaskList } from "@/hooks/useTasks";
import { useReviewerStats } from "@/hooks/useDashboard";
import type { ReviewingBatchItem } from "@/api/dashboard";
import { buildReviewWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { useAuthStore } from "@/stores/authStore";
import { useRejectBatch } from "@/hooks/useBatches";
import { inputDialog } from "@/components/ui/decisionDialog";
import { promptRejectReason } from "./rejectReasonDialog";
import { useQueueDecision } from "./useQueueDecision";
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

export function ReviewPage() {
  const isPersonal = useAuthStore((s) => s.user?.edition === "personal");
  if (isPersonal) {
    return <Navigate to="/unauthorized" replace />;
  }
  return <ReviewPageContent />;
}

function ReviewPageContent() {
  const pushToast = useToastStore((s) => s.push);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const captureSession = useSessionGuard();
  const className = searchParams.get("class")?.trim() ?? "";
  const batchSearch = searchParams.get("batchSearch") ?? "";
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
  const assignees = useMemo(() => {
    const names = new Map<string, string>();
    for (const batch of sidebarBatches) {
      if (batch.project_id === projectId && batch.annotator)
        names.set(batch.annotator.id, batch.annotator.name);
    }
    return names;
  }, [sidebarBatches, projectId]);
  const authOwnerKey = useAuthStore(
    (state) => `${state.user?.id ?? "anonymous"}:${state.token ?? "none"}`,
  );
  const paginationScope = JSON.stringify([
    authOwnerKey,
    projectId,
    selectedBatchId,
    assigneeFilter,
    className,
  ]);
  const taskListParams = useMemo(
    () => ({
      status: "review" as const,
      limit: 50,
      ...(selectedBatchId ? { batch_id: selectedBatchId } : {}),
      ...(assigneeFilter ? { assignee_id: assigneeFilter } : {}),
      ...(className ? { class_name: className } : {}),
    }),
    [selectedBatchId, assigneeFilter, className],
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
    enabled: Boolean(projectId && !isLoading),
  });

  const submitDecision = useQueueDecision();
  const rejectBatchMut = useRejectBatch(projectId ?? "");

  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const queueUrlRef = useRef({ ...queueScope, authOwnerKey, className });
  const queueScopeKey = JSON.stringify([reviewQueueScopeKey(authOwnerKey, queueScope), className]);
  const queueScopeKeyRef = useRef(queueScopeKey);
  queueScopeKeyRef.current = queueScopeKey;
  const checkedIdsKey = JSON.stringify([...checkedIds].sort());
  const checkedIdsKeyRef = useRef(checkedIdsKey);
  checkedIdsKeyRef.current = checkedIdsKey;
  const queueSearch = searchParams.toString();

  useEffect(() => {
    const params = new URLSearchParams(queueSearch);
    const next = { ...readReviewQueueParams(params), authOwnerKey, className };
    const previous = queueUrlRef.current;
    queueUrlRef.current = next;
    if (previous.className !== className || !reviewQueueIsUnchanged(previous, next)) {
      setCheckedIds(new Set());
    }
  }, [authOwnerKey, queueSearch, className]);

  useEffect(() => {
    const taskIds = new Set(tasks.map((task) => task.id));
    setCheckedIds((previous) => {
      const next = new Set([...previous].filter((id) => taskIds.has(id)));
      if (next.size === previous.size) return previous;
      return next;
    });
  }, [tasks]);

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

  const [taskDecisionPending, setDeciding] = useState(false);
  const deciding = taskDecisionPending || rejectBatchMut.isPending;
  const handleBatchReject = async () => {
    if (deciding) return;
    const batchId = selectedBatchId;
    const scopeKey = queueScopeKeyRef.current;
    const isCurrent = captureSession();
    const feedback = await inputDialog({
      title: `驳回批次 ${selectedBatch?.batch_display_id ?? batchId}`,
      description:
        "批次退回后，已提交质检或已通过的任务将回到待标注状态。已有标注会保留，标注员会收到你的留言。",
      label: "驳回原因 / 留言",
      placeholder: "请说明需要标注员重做的具体问题…",
      required: true,
      maxLength: 500,
      tone: "danger",
      confirmLabel: "确认驳回",
    });
    if (!feedback) return;
    if (!isCurrent() || queueScopeKeyRef.current !== scopeKey) return;
    rejectBatchMut.mutate(
      { batchId, feedback },
      {
        onSuccess: () => pushToast({ msg: "批次已驳回，已通知被分派的标注员", kind: "success" }),
        onError: (e) => pushToast({ msg: "驳回失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  const decide = async (kind: "approve" | "reject", ids: string[]) => {
    if (deciding || !ids.length) return;
    const isCurrent = captureSession();
    const scope = queueScopeKeyRef.current;
    const selection = checkedIdsKeyRef.current;
    setDeciding(true);
    try {
      const payload =
        kind === "reject"
          ? await promptRejectReason({
              count: ids.length,
              skipReasonHint:
                ids.length === 1 ? tasks.find((task) => task.id === ids[0])?.skip_reason : null,
            })
          : null;
      if (
        (kind === "reject" && !payload) ||
        !isCurrent() ||
        queueScopeKeyRef.current !== scope ||
        checkedIdsKeyRef.current !== selection
      )
        return;
      const ownsQueue = () => isCurrent() && queueScopeKeyRef.current === scope;
      const { succeeded, firstError } = await submitDecision(ids, payload, ownsQueue);
      if (!ownsQueue()) return;
      const failed = ids.length - succeeded.size;
      pushToast({
        msg: `已${kind === "approve" ? "通过" : "退回"} ${succeeded.size}/${ids.length} 个任务`,
        sub: failed ? `${failed} 项失败：${firstError}` : undefined,
        kind: failed ? "error" : "success",
      });
      setCheckedIds((current) => new Set([...current].filter((id) => !succeeded.has(id))));
    } finally {
      setDeciding(false);
    }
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
  const visibleBatches = useMemo(
    () =>
      batchSearch ? sidebarBatches.filter((b) => matchesBatch(b, batchSearch)) : sidebarBatches,
    [sidebarBatches, batchSearch],
  );
  const showOverview = !hasQueueSelection && sidebarBatches.length > 0;

  return (
    <Page layout="fill">
      <PageHeader
        title={NAV.review.label}
        hints={[
          {
            kind: "help",
            label: "查看质检操作提示",
            content: "选择批次查看待审任务，可勾选多条任务批量通过或驳回。",
          },
        ]}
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
                    className="ms-3"
                    variant="danger"
                    onClick={() => void handleBatchReject()}
                    disabled={deciding}
                  >
                    <Icon name="x" size={14} />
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

        <div className="mb-3 flex shrink-0 flex-wrap items-end justify-between gap-2">
          <h2 className="text-sm font-semibold">{hasQueueSelection ? "任务列表" : "批次列表"}</h2>
          <div className="flex min-w-0 flex-wrap items-end gap-2">
            {projectId && (assignees.size > 0 || assigneeFilter) && (
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                指派标注员
                <FilterSelect
                  value={assigneeFilter}
                  onChange={(event) => {
                    const next = new URLSearchParams(searchParams);
                    if (event.target.value) next.set("assignee", event.target.value);
                    else next.delete("assignee");
                    setSearchParams(next);
                  }}
                >
                  <option value="">全部标注员</option>
                  {assigneeFilter && !assignees.has(assigneeFilter) && (
                    <option value={assigneeFilter}>指定标注员</option>
                  )}
                  {[...assignees].map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </FilterSelect>
              </label>
            )}
            {(showOverview || projectId) && (
              <QueueSearch by={showOverview ? "batchSearch" : "class"} />
            )}
          </div>
        </div>

        {reviewerStatsInitialError ||
        reviewerStatsInitialPaused ||
        reviewerStatsLoading ? null : showOverview ? (
          visibleBatches.length ? (
            <ReviewBatchCardGrid batches={visibleBatches} onSelect={handleSelectBatch} />
          ) : (
            <BatchQueueEmpty icon="search" title="没有匹配的批次">
              试试其他批次名、编号或项目。
            </BatchQueueEmpty>
          )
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
            title={
              className || assigneeFilter
                ? "没有符合筛选条件的任务"
                : selectedBatchId
                  ? "该批次暂无待审核任务"
                  : "暂无待审核任务"
            }
          >
            <p className="text-xs text-muted-foreground">
              {className || assigneeFilter
                ? "清除筛选或搜索其他类别。"
                : "任务提交质检后会显示在这里。"}
            </p>
          </BatchQueueEmpty>
        ) : (
          <div className={listStyles.selectionHost}>
            <div className={`${listStyles.header} flex min-h-10 shrink-0 items-center`}>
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
            <VirtualListViewport
              items={tasks}
              getItemKey={(task) => task.id}
              estimateSize={64}
              ariaLabel="待审核任务列表"
              className={`${listStyles.viewport} ${listStyles.selectionViewportPadding}`}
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
                  preview={
                    <>
                      {(task.skipped_at || task.skip_reason) && (
                        <Badge variant="warning" title={task.skip_reason ?? undefined}>
                          标注员跳过
                        </Badge>
                      )}
                      {task.reopened_count > 0 && <Badge variant="accent">返修重提</Badge>}
                    </>
                  }
                  actions={
                    <div className="sc-row-reveal-action flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={deciding}
                        aria-label={`通过 ${task.display_id}`}
                        title="通过"
                        onClick={() => void decide("approve", [task.id])}
                      >
                        <Icon name="check" size={14} />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={deciding}
                        aria-label={`退回 ${task.display_id}`}
                        title="退回"
                        onClick={() => void decide("reject", [task.id])}
                      >
                        <Icon name="x" size={14} />
                      </Button>
                    </div>
                  }
                  onOpen={() => openTask(task.id)}
                />
              )}
            </VirtualListViewport>
            <SelectionBar
              placement="dock"
              count={checkedIds.size}
              label={`已选择 ${checkedIds.size} 个任务`}
              ariaLabel="审核任务批量操作"
              onClear={() => setCheckedIds(new Set())}
              clearLabel="清除选择"
            >
              <Button
                variant="primary"
                size="sm"
                disabled={deciding}
                onClick={() => void decide("approve", [...checkedIds])}
              >
                <Icon name="check" size={14} />
                批量通过 ({checkedIds.size})
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={deciding}
                onClick={() => void decide("reject", [...checkedIds])}
              >
                <Icon name="x" size={14} />
                批量退回 ({checkedIds.size})
              </Button>
            </SelectionBar>
          </div>
        )}
      </BatchQueueLayout>
    </Page>
  );
}
