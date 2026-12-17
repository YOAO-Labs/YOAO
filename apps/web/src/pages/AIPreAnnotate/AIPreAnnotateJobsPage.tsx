import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { adminPreannotateApi } from "@/api/adminPreannotate";
import { asyncJobsApi, type AsyncJob, type AsyncJobStatus } from "@/api/asyncJobs";
import { projectsApi } from "@/api/projects";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { VideoTrackerJobsPanel } from "@/pages/ModelMarket/VideoTrackerJobsPage";
import { useAuthStore } from "@/stores/authStore";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { HistoryTable } from "./components/HistoryTable";

type StatusFilter = "" | AsyncJobStatus;

const PREANNOTATE_JOB_KINDS = ["batch_predict", "prediction_retry", "predictions_import"];
const STATUS_ORDER: AsyncJobStatus[] = ["pending", "running", "completed", "failed", "cancelled"];

const STATUS_LABEL: Record<AsyncJobStatus, string> = {
  pending: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const KIND_LABEL: Record<string, string> = {
  batch_predict: "批量预标",
  prediction_retry: "单题重试",
  predictions_import: "预测导入",
};

const STATUS_FILTER_OPTIONS: FilterComboboxOption[] = STATUS_ORDER.map((s) => ({
  value: s,
  label: STATUS_LABEL[s],
}));

const JOBS_PAGE_SIZE = 30;

type GlobalQueueSubView = "batch" | "video" | "batches";

export default function AIPreAnnotateJobsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawView = searchParams.get("tab");
  const subView: GlobalQueueSubView =
    rawView === "video" ? "video" : rawView === "batches" ? "batches" : "batch";
  const projectId = searchParams.get("project_id") ?? undefined;

  const setSubView = (next: string | null) => {
    if (next !== "batch" && next !== "video" && next !== "batches") return;
    const params = new URLSearchParams(searchParams);
    if (next === "batch") params.delete("tab");
    else params.set("tab", next);
    setSearchParams(params);
  };

  return (
    <div className={`${listStyles.pane} gap-3`}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <SegmentedControl
          aria-label="队列与历史视图切换"
          value={subView}
          onValueChange={setSubView}
        >
          <SegmentedControlItem value="batch" className="h-(--sc-ctrl-h-sm)">
            批量预标与导入
          </SegmentedControlItem>
          <SegmentedControlItem value="video" className="h-(--sc-ctrl-h-sm)">
            工作台视频追踪
          </SegmentedControlItem>
          <SegmentedControlItem value="batches" className="h-(--sc-ctrl-h-sm)">
            已预标就绪批次
          </SegmentedControlItem>
        </SegmentedControl>
      </div>

      {subView === "batch" && <PreannotateAsyncJobsPanel />}
      {subView === "video" && <VideoTrackerJobsPanel projectId={projectId} />}
      {subView === "batches" && <GlobalReadyBatchesPanel projectId={projectId} />}
    </div>
  );
}

function GlobalReadyBatchesPanel({ projectId }: { projectId?: string }) {
  const navigate = useNavigate();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const queueQ = useInfiniteQuery({
    queryKey: ["admin", "preannotate-queue", "global", userId, projectId ?? ""],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      adminPreannotateApi.queue(50, {
        projectId,
        cursor: pageParam,
        includeTotal: true,
        signal,
      }),
    getNextPageParam: (lastPage) => (lastPage.has_more ? lastPage.next_cursor : undefined),
    staleTime: 15_000,
    retry: false,
  });

  const items = useMemo(() => {
    const seen = new Set<string>();
    const out = [];
    for (const page of queueQ.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.batch_id)) continue;
        seen.add(item.batch_id);
        out.push(item);
      }
    }
    return out;
  }, [queueQ.data?.pages]);
  const total = queueQ.data?.pages[0]?.total ?? null;

  return (
    <div className={listStyles.viewport}>
      <HistoryTable
        items={items}
        total={total}
        isLoading={queueQ.isLoading}
        hasNextPage={Boolean(queueQ.hasNextPage)}
        isFetchingNextPage={queueQ.isFetchingNextPage}
        isFetchNextPageError={queueQ.isFetchNextPageError}
        onFetchNextPage={() => {
          if (queueQ.hasNextPage && !queueQ.isFetchingNextPage) {
            void queueQ.fetchNextPage();
          }
        }}
        resetKey={projectId ?? "all"}
        onRetryBatch={(batchId) =>
          navigate(`/ai-pre/failures?batch=${encodeURIComponent(batchId)}`)
        }
      />
    </div>
  );
}

export function PreannotateAsyncJobsPanel({
  fixedProjectId,
  onSwitchToRunTab,
}: {
  fixedProjectId?: string;
  onSwitchToRunTab?: () => void;
}) {
  const isProjectScoped = Boolean(fixedProjectId);
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const [searchParams, setSearchParams] = useSearchParams();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const token = useAuthStore((state) => state.token);
  const authOwnerKey = `${userId ?? "anonymous"}:${token ?? "none"}`;

  const urlStatus = searchParams.get("status");
  const normalizedUrlStatus = STATUS_ORDER.includes(urlStatus as AsyncJobStatus)
    ? (urlStatus as AsyncJobStatus)
    : ("" as StatusFilter);
  const urlProjectId = searchParams.get("project_id") ?? "";
  const rawUrlSearch = searchParams.get("q");
  const urlSearch = (rawUrlSearch ?? "").trim();

  const [localStatusFilter, setLocalStatusFilter] = useState<StatusFilter>("");
  const [searchDraft, setSearchDraft] = useState(isProjectScoped ? "" : urlSearch);
  const lastUrlSearch = useRef(urlSearch);
  const syncingSearchDraft = useRef(false);
  const debouncedSearch = useDebouncedValue(searchDraft, 250);

  const statusFilter = isProjectScoped ? localStatusFilter : normalizedUrlStatus;
  const effectiveProjectId = fixedProjectId ?? (urlProjectId || undefined);
  const effectiveSearch = isProjectScoped ? debouncedSearch.trim() : urlSearch;

  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);

  useEffect(() => {
    if (isProjectScoped) return;
    if (lastUrlSearch.current === urlSearch) return;
    lastUrlSearch.current = urlSearch;
    if (debouncedSearch.trim() !== urlSearch) syncingSearchDraft.current = true;
    if (searchDraft !== urlSearch) {
      setSearchDraft(urlSearch);
    }
  }, [debouncedSearch, isProjectScoped, searchDraft, urlSearch]);

  useEffect(() => {
    if (isProjectScoped) return;
    if (syncingSearchDraft.current) {
      if (debouncedSearch.trim() === urlSearch && debouncedSearch.trim() === searchDraft.trim()) {
        syncingSearchDraft.current = false;
      }
      return;
    }
    const nextSearch = debouncedSearch.trim();
    if (nextSearch !== searchDraft.trim()) return;
    if (nextSearch === urlSearch) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (nextSearch) next.set("q", nextSearch);
        else next.delete("q");
        next.delete("page");
        next.delete("page_size");
        return next;
      },
      { replace: true },
    );
  }, [debouncedSearch, isProjectScoped, searchDraft, setSearchParams, urlSearch]);

  useEffect(() => {
    if (isProjectScoped) return;
    const next = new URLSearchParams(searchParams);
    let changed = false;
    if (rawUrlSearch !== null && rawUrlSearch !== urlSearch) {
      if (urlSearch) next.set("q", urlSearch);
      else next.delete("q");
      changed = true;
    }
    const normalizedStatus = normalizedUrlStatus || null;
    if (urlStatus !== null && urlStatus !== normalizedStatus) {
      if (normalizedStatus) next.set("status", normalizedStatus);
      else next.delete("status");
      changed = true;
    }
    if (next.has("page")) {
      next.delete("page");
      changed = true;
    }
    if (next.has("page_size")) {
      next.delete("page_size");
      changed = true;
    }
    if (changed) setSearchParams(next, { replace: true });
  }, [
    isProjectScoped,
    normalizedUrlStatus,
    rawUrlSearch,
    searchParams,
    setSearchParams,
    urlSearch,
    urlStatus,
  ]);

  const updateFilterState = (
    patch: { status?: StatusFilter; project_id?: string; clearSearch?: boolean },
    options: { replace?: boolean } = {},
  ) => {
    if (patch.clearSearch) {
      syncingSearchDraft.current = false;
      setSearchDraft("");
    }
    if (isProjectScoped) {
      if (patch.status !== undefined) setLocalStatusFilter(patch.status);
      return;
    }
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (patch.status !== undefined) {
          if (patch.status) next.set("status", patch.status);
          else next.delete("status");
        }
        if (patch.project_id !== undefined) {
          if (patch.project_id) next.set("project_id", patch.project_id);
          else next.delete("project_id");
        }
        if (patch.clearSearch) {
          next.delete("q");
        }
        next.delete("page");
        next.delete("page_size");
        return next;
      },
      { replace: options.replace ?? true },
    );
  };

  const projectsQ = useQuery({
    queryKey: ["projects", "preannotate-async-job-filter", authOwnerKey],
    queryFn: ({ signal }) => projectsApi.list({}, { signal }),
    enabled: !isProjectScoped,
    staleTime: 60_000,
  });

  const projectFilterOptions = useMemo<FilterComboboxOption[]>(
    () =>
      (projectsQ.data ?? []).map((project) => ({
        value: project.id,
        label: `${project.name}${project.display_id ? ` (${project.display_id})` : ""}`,
        keywords: [project.name, project.display_id ?? "", project.id],
      })),
    [projectsQ.data],
  );

  const jobsQ = useInfiniteQuery({
    queryKey: [
      "async-jobs",
      "preannotate",
      authOwnerKey,
      effectiveProjectId ?? "",
      effectiveSearch,
      statusFilter,
    ],
    queryFn: ({ pageParam, signal }) =>
      asyncJobsApi.list(
        {
          kind: PREANNOTATE_JOB_KINDS,
          project_id: effectiveProjectId,
          search: effectiveSearch || undefined,
          status: statusFilter || undefined,
          limit: JOBS_PAGE_SIZE,
          include_total: true,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    staleTime: 15_000,
    refetchInterval: (query) => {
      const hasActive = query.state.data?.pages.some((p) =>
        p.items.some((j) => j.status === "pending" || j.status === "running"),
      );
      return hasActive ? 3_000 : false;
    },
  });

  const invalidateJobCaches = () => {
    void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
    void queryClient.invalidateQueries({ queryKey: ["project-preannotate-jobs"] });
    void queryClient.invalidateQueries({ queryKey: ["admin", "failed-predictions"] });
    void queryClient.invalidateQueries({ queryKey: ["admin", "preannotate-queue"] });
  };

  const cancelMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.cancel(jobId),
    onSuccess: () => {
      pushToast({ msg: "已发送取消请求", kind: "success" });
      invalidateJobCaches();
    },
    onError: (err) =>
      pushToast({ msg: "取消作业失败", sub: (err as Error).message, kind: "error" }),
    onSettled: () => setBusyJobId(null),
  });

  const retryFailedMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.retryFailed(jobId),
    onSuccess: (res) => {
      pushToast({
        msg: `已重新排队 ${res.queued} 条失败项`,
        sub: res.skipped > 0 ? `跳过 ${res.skipped} 条已非待处理任务` : undefined,
        kind: "success",
      });
      invalidateJobCaches();
    },
    onError: (err) =>
      pushToast({ msg: "重试失败项出错", sub: (err as Error).message, kind: "error" }),
    onSettled: () => setBusyJobId(null),
  });

  const items = useMemo(
    () => [
      ...new Map(
        jobsQ.data?.pages.flatMap((page) => page.items).map((job) => [job.id, job]) ?? [],
      ).values(),
    ],
    [jobsQ.data],
  );
  const firstPageTotal = jobsQ.data?.pages[0]?.total;
  const total = typeof firstPageTotal === "number" ? firstPageTotal : items.length;
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const infiniteList = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 52,
    hasNextPage: Boolean(jobsQ.hasNextPage),
    isFetchingNextPage: jobsQ.isFetchingNextPage,
    isFetchNextPageError: jobsQ.isFetchNextPageError,
    fetchNextPage: () => jobsQ.fetchNextPage(),
    resetKey: `${authOwnerKey}:${effectiveProjectId ?? ""}:${effectiveSearch}:${statusFilter}`,
    scrollElementRef,
  });

  const activeFilterCount =
    Number(Boolean(statusFilter)) + Number(Boolean(!isProjectScoped && urlProjectId));
  const hasAnyFilter = Boolean(
    statusFilter || (!isProjectScoped && urlProjectId) || effectiveSearch || searchDraft.trim(),
  );

  const clearAllFilters = () => {
    updateFilterState(
      {
        status: "",
        project_id: isProjectScoped ? undefined : "",
        clearSearch: true,
      },
      { replace: false },
    );
  };

  const columnCount = isProjectScoped ? 11 : 12;

  return (
    <section
      aria-label={isProjectScoped ? "项目预标与导入作业队列" : "批量预标与导入作业队列"}
      className={isProjectScoped ? "flex flex-col gap-3" : `${listStyles.pane} gap-3`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {isProjectScoped ? (
            <h2 className="text-sm font-semibold text-foreground">异步作业队列</h2>
          ) : (
            <span className="text-xs text-muted-foreground">
              跨图像、视频与点云项目的批量预标、单题重试及外部预测导入记录
            </span>
          )}
          <span className="text-xs text-muted-foreground tabular-nums">（共 {total} 条）</span>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <SearchInput
            type="search"
            ariaLabel="搜索提示词或目标"
            value={searchDraft}
            onChange={(value) => {
              syncingSearchDraft.current = false;
              setSearchDraft(value);
            }}
            placeholder="例如 抛洒物、car…"
            width={220}
          />
          <FilterPanel
            open={filterOpen}
            onOpenChange={setFilterOpen}
            trigger={<FilterTrigger count={activeFilterCount} />}
            title="筛选批量预标与导入作业"
            className="w-72"
            footer={
              activeFilterCount > 0 ? (
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      updateFilterState(
                        {
                          status: "",
                          project_id: isProjectScoped ? undefined : "",
                        },
                        { replace: false },
                      )
                    }
                  >
                    清除筛选
                  </Button>
                </div>
              ) : undefined
            }
          >
            <div className="space-y-3">
              {!isProjectScoped && (
                <FilterCombobox
                  label="所属项目"
                  placeholder="全部项目"
                  options={projectFilterOptions}
                  value={urlProjectId || null}
                  emptyValue=""
                  onValueChange={(next) =>
                    updateFilterState({ project_id: next ?? "" }, { replace: false })
                  }
                  className="w-full"
                />
              )}
              <FilterCombobox
                label="作业状态"
                placeholder="全部状态"
                options={STATUS_FILTER_OPTIONS}
                value={statusFilter || null}
                emptyValue=""
                onValueChange={(next) =>
                  updateFilterState({ status: (next ?? "") as StatusFilter }, { replace: false })
                }
                className="w-full"
              />
            </div>
          </FilterPanel>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="刷新作业队列"
            disabled={jobsQ.isFetching}
            onClick={() => void jobsQ.refetch()}
          >
            <Icon
              name="refresh"
              size={12}
              className={jobsQ.isFetching ? "animate-spin motion-reduce:animate-none" : undefined}
            />
            刷新
          </Button>
        </div>
      </div>

      {activeFilterCount > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {!isProjectScoped && urlProjectId && (
            <ActiveFilterChip
              label="项目"
              value={
                projectFilterOptions.find((opt) => opt.value === urlProjectId)?.label ??
                urlProjectId
              }
              onClick={() => setFilterOpen(true)}
              onRemove={() => updateFilterState({ project_id: "" }, { replace: false })}
            />
          )}
          {statusFilter && (
            <ActiveFilterChip
              label="状态"
              value={STATUS_LABEL[statusFilter]}
              onClick={() => setFilterOpen(true)}
              onRemove={() => updateFilterState({ status: "" }, { replace: false })}
            />
          )}
        </div>
      )}

      <div
        className={
          isProjectScoped
            ? "flex min-h-0 flex-col"
            : `${listStyles.viewport} flex min-h-0 flex-1 flex-col`
        }
      >
        {jobsQ.isLoading ? (
          <div
            className="p-(--sc-pad-panel) text-center text-xs text-muted-foreground"
            role="status"
          >
            正在加载作业记录…
          </div>
        ) : jobsQ.isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/20 p-(--sc-pad-panel)"
          >
            <div>
              <p className="text-sm font-medium text-status-danger">作业列表加载失败</p>
              <p className="mt-1 text-xs text-muted-foreground">
                请检查网络连接，或点击重新加载获取最新作业状态。
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={jobsQ.isFetching}
              onClick={() => void jobsQ.refetch()}
            >
              重新加载
            </Button>
          </div>
        ) : items.length === 0 ? (
          hasAnyFilter ? (
            <div className="flex flex-col items-center gap-2 rounded-md border border-border bg-muted/20 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
              <p className="text-sm font-medium text-foreground">当前筛选条件下没有匹配的作业</p>
              <p className="text-xs text-muted-foreground">
                可调整关键词、项目或作业状态筛选条件后重试。
              </p>
              <Button type="button" size="sm" variant="default" onClick={clearAllFilters}>
                清除筛选
              </Button>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 rounded-md border border-border bg-muted/20 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-muted-foreground">
              <Icon name="sparkles" size={24} />
              <p className="text-sm font-medium text-foreground">暂无批量预标或导入作业</p>
              <p className="text-xs text-muted-foreground">
                {isProjectScoped
                  ? "在「执行预标」页发起批量推理，或导入外部预测 JSON 后，运行进度与结果会展示在这里。"
                  : "选择任意项目发起批量预标或导入外部预测 JSON 后，跨项目作业记录会汇总在这里。"}
              </p>
            </div>
          )
        ) : (
          <div
            className={
              isProjectScoped
                ? `${listStyles.surface} flex ${items.length > 10 ? "max-h-[600px]" : ""} min-h-0 flex-col`
                : `${listStyles.surface} flex min-h-0 flex-1 flex-col`
            }
          >
            <VirtualTableViewport
              items={items}
              getItemKey={(job) => job.id}
              columnCount={columnCount}
              estimateSize={52}
              className={listStyles.scroll}
              tableClassName={listStyles.table}
              scrollElementRef={scrollElementRef}
              sentinelRef={infiniteList.sentinelRef}
              onVisibleRangeChange={infiniteList.handleVisibleRange}
              header={
                <tr>
                  {!isProjectScoped && <th>项目</th>}
                  <th>类型</th>
                  <th>目标范围</th>
                  <th>模型 / 提示词 / 错误</th>
                  <th>状态</th>
                  <th>进度</th>
                  <th className="text-end">总数</th>
                  <th className="text-end">失败</th>
                  <th className="text-end">成本</th>
                  <th className="text-end">耗时</th>
                  <th className="text-end">开始</th>
                  <th className="text-end">操作</th>
                </tr>
              }
              renderRow={(it) => (
                <AsyncJobRow
                  key={it.id}
                  job={it}
                  showProjectColumn={!isProjectScoped}
                  navigate={navigate}
                  returnTo={currentWorkbenchReturnTo(location)}
                  busy={busyJobId === it.id}
                  onOpenDetail={(jobId) => setSelectedJobId(jobId)}
                  onCancel={(jobId) => {
                    setBusyJobId(jobId);
                    cancelMut.mutate(jobId);
                  }}
                  onRetryFailed={(jobId) => {
                    setBusyJobId(jobId);
                    retryFailedMut.mutate(jobId);
                  }}
                  onRerunInProject={(targetProjectId) => {
                    if (isProjectScoped && onSwitchToRunTab) {
                      onSwitchToRunTab();
                    } else {
                      navigate(`/projects/${encodeURIComponent(targetProjectId)}/preannotate/run`);
                    }
                  }}
                />
              )}
              footer={
                <VirtualListFooter
                  loadedCount={items.length}
                  total={typeof firstPageTotal === "number" ? firstPageTotal : null}
                  hasNextPage={Boolean(jobsQ.hasNextPage)}
                  isFetchingNextPage={jobsQ.isFetchingNextPage}
                  isFetchNextPageError={jobsQ.isFetchNextPageError}
                  onRetryNextPage={() => void jobsQ.fetchNextPage()}
                />
              }
            />
          </div>
        )}
      </div>

      {selectedJobId && (
        <AsyncJobDetailModal
          key={selectedJobId}
          jobId={selectedJobId}
          onClose={() => setSelectedJobId(null)}
          onRetryQueued={(queued) => {
            pushToast({ kind: "success", msg: `已排队重试 ${queued} 条失败项` });
            invalidateJobCaches();
          }}
        />
      )}
    </section>
  );
}

function AsyncJobRow({
  job,
  showProjectColumn,
  navigate,
  returnTo,
  busy,
  onOpenDetail,
  onCancel,
  onRetryFailed,
  onRerunInProject,
}: {
  job: AsyncJob;
  showProjectColumn: boolean;
  navigate: (path: string) => void;
  returnTo: string;
  busy: boolean;
  onOpenDetail: (jobId: string) => void;
  onCancel: (jobId: string) => void;
  onRetryFailed: (jobId: string) => void;
  onRerunInProject: (projectId: string) => void;
}) {
  const isRetry = job.kind === "prediction_retry";
  const isImport = job.kind === "predictions_import";
  const batchId = payloadString(job.payload, "batch_id");
  const taskId = payloadString(job.payload, "task_id");
  const failedPredictionId = payloadString(job.payload, "failed_prediction_id");
  const taskDisplayId = payloadString(job.payload, "task_display_id");

  const scopeLabel = isRetry
    ? (taskDisplayId ?? failedPredictionId?.slice(0, 8) ?? "单题重试")
    : isImport
      ? (payloadString(job.payload, "file_name") ?? "外部文件导入")
      : (payloadString(job.payload, "batch_display_id") ??
        (batchId ? batchId.slice(0, 8) : "指定任务集"));

  const modelLabel =
    payloadString(job.payload, "model_label") ??
    payloadString(job.payload, "model_id") ??
    payloadString(job.payload, "output_mode");
  const promptText = isRetry
    ? (payloadString(job.payload, "error_type") ?? payloadString(job.payload, "message"))
    : payloadString(job.payload, "prompt");
  const stagesArr = Array.isArray(job.payload.pipeline_stages) ? job.payload.pipeline_stages : null;

  const totalTasks = isRetry
    ? 1
    : (payloadNumber(job.payload, "total_tasks") ??
      payloadNumber(job.result, "imported_tasks") ??
      0);
  const isTerminal =
    job.status === "completed" || job.status === "failed" || job.status === "cancelled";
  const failedCount = isTerminal ? (payloadNumber(job.result, "failed_count") ?? 0) : null;
  const failedPredictionIds = job.result.failed_prediction_ids;
  const hasRetryableItems =
    Array.isArray(failedPredictionIds) &&
    failedPredictionIds.some((id) => typeof id === "string" && id.length > 0);

  const durationMs = isTerminal ? payloadNumber(job.result, "duration_ms") : null;
  const cost = payloadNumber(job.result, "total_cost");
  const canCancel =
    job.kind === "batch_predict" && (job.status === "pending" || job.status === "running");
  const canRetryFailedItems =
    job.kind === "batch_predict" && isTerminal && (failedCount ?? 0) > 0 && hasRetryableItems;
  const canRerunWholeJob =
    job.kind === "batch_predict" &&
    job.status === "failed" &&
    !canRetryFailedItems &&
    Boolean(job.project_id);

  return (
    <tr className="cursor-pointer" onClick={() => onOpenDetail(job.id)}>
      {showProjectColumn && (
        <td className="whitespace-nowrap">
          {job.project_id ? (
            <Link
              to={`/projects/${encodeURIComponent(job.project_id)}/preannotate/jobs`}
              onClick={(e) => e.stopPropagation()}
              className="font-medium text-foreground underline-offset-2 hover:underline"
            >
              {job.project_name ?? "(已删除)"}
            </Link>
          ) : (
            <span>{job.project_name ?? "(已删除)"}</span>
          )}
          {job.project_display_id && (
            <span className="ml-1.5 font-mono text-xs text-muted-foreground">
              ({job.project_display_id})
            </span>
          )}
        </td>
      )}

      <td className="whitespace-nowrap">
        <Badge variant="outline">{KIND_LABEL[job.kind] ?? job.kind}</Badge>
      </td>

      <td className="whitespace-nowrap text-xs text-foreground tabular-nums">{scopeLabel}</td>

      <td className="max-w-60 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {modelLabel && <span className="font-medium text-foreground">{modelLabel}</span>}
          {stagesArr && stagesArr.length > 1 && <Badge variant="ai">{stagesArr.length} 阶段</Badge>}
          {promptText && <span className="truncate text-muted-foreground">{promptText}</span>}
          {!modelLabel && !promptText && !job.error_message && (
            <span className="text-muted-foreground">—</span>
          )}
        </div>
        {job.error_message && (
          <div className="mt-0.5 text-status-danger" onClick={(e) => e.stopPropagation()}>
            <CopyableError message={job.error_message} truncate />
          </div>
        )}
      </td>

      <td className="whitespace-nowrap">
        <JobStatusBadge status={job.status} />
      </td>

      <td className="w-28">
        <JobProgress job={job} />
      </td>

      <td className={listStyles.numericCell}>{totalTasks}</td>

      <td className={listStyles.numericCell}>
        {failedCount == null ? (
          <span className="text-muted-foreground">—</span>
        ) : failedCount > 0 ? (
          <Badge variant="danger">{failedCount}</Badge>
        ) : (
          <span className="text-muted-foreground">0</span>
        )}
      </td>

      <td className={listStyles.numericCell}>{formatCost(cost)}</td>

      <td className={`${listStyles.numericCell} text-muted-foreground`}>
        {formatDuration(durationMs)}
      </td>

      <td className={`${listStyles.numericCell} text-muted-foreground`}>
        {formatRelative(job.started_at ?? job.created_at)}
      </td>

      <td className="whitespace-nowrap text-end">
        <div className="inline-flex items-center justify-end gap-1">
          {canCancel && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`取消作业 ${scopeLabel}`}
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
                onCancel(job.id);
              }}
            >
              取消
            </Button>
          )}
          {canRetryFailedItems && (
            <Button
              type="button"
              size="xs"
              variant="default"
              aria-label={`重试作业 ${scopeLabel} 的失败项`}
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
                onRetryFailed(job.id);
              }}
            >
              重试失败
            </Button>
          )}
          {canRerunWholeJob && job.project_id && (
            <Button
              type="button"
              size="xs"
              variant="default"
              aria-label={`前往项目重新发起预标 ${scopeLabel}`}
              onClick={(event) => {
                event.stopPropagation();
                onRerunInProject(job.project_id!);
              }}
            >
              重新发起
            </Button>
          )}
          {job.project_id && (batchId || taskId) && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`去工作台查看 ${scopeLabel}`}
              onClick={(event) => {
                event.stopPropagation();
                navigate(
                  buildWorkbenchUrl(job.project_id!, {
                    batchId,
                    taskId,
                    returnTo,
                  }),
                );
              }}
            >
              工作台
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={`查看作业 ${scopeLabel} 详情`}
            onClick={(event) => {
              event.stopPropagation();
              onOpenDetail(job.id);
            }}
          >
            详情
          </Button>
        </div>
      </td>
    </tr>
  );
}

function JobProgress({ job }: { job: AsyncJob }) {
  const color =
    job.status === "failed"
      ? "var(--sc-destructive)"
      : job.status === "completed"
        ? "var(--sc-positive)"
        : job.status === "cancelled"
          ? "var(--sc-muted-foreground)"
          : "var(--sc-status-info)";
  return (
    <div className="grid grid-cols-[minmax(52px,1fr)_auto] items-center gap-1.5">
      <ProgressBar value={job.progress_pct} color={color} />
      <span className="text-end text-xs text-muted-foreground tabular-nums">
        {job.progress_pct}%
      </span>
    </div>
  );
}

function JobStatusBadge({ status }: { status: AsyncJobStatus }) {
  if (status === "pending") return <Badge variant="outline">排队中</Badge>;
  if (status === "running") {
    return (
      <Badge variant="ai" dot>
        运行中
      </Badge>
    );
  }
  if (status === "completed") return <Badge variant="success">已完成</Badge>;
  if (status === "failed") return <Badge variant="danger">失败</Badge>;
  return <Badge variant="default">已取消</Badge>;
}

function payloadString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value === "string" && value) return value;
  return null;
}

function payloadNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatCost(value: number | null | undefined): string {
  if (value == null) return "—";
  return `$${value.toFixed(4)}`;
}

function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = sec / 60;
  if (min < 60) return `${min.toFixed(1)}m`;
  const hr = min / 60;
  return `${hr.toFixed(1)}h`;
}

function formatRelative(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const diffMs = Date.now() - d.getTime();
  const sec = Math.max(0, Math.round(diffMs / 1000));
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day} 天前`;
  return d.toLocaleDateString("zh-CN");
}
