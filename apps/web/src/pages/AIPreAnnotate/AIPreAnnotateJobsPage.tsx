import { listStyles } from "@/components/ui/listStyles";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { SearchInput } from "@/components/ui/SearchInput";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";

import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Tabs, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";

import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Icon } from "@/components/ui/Icon";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { asyncJobsApi, type AsyncJob, type AsyncJobStatus } from "@/api/asyncJobs";
import { VideoTrackerJobsPanel } from "@/pages/ModelMarket/VideoTrackerJobsPage";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { useToastStore } from "@/components/ui/Toast";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useAuthStore } from "@/stores/authStore";
import styles from "./AIPreAnnotateJobsPage.module.css";

type StatusFilter = "" | AsyncJobStatus;

const IMAGE_JOB_KINDS = ["batch_predict", "prediction_retry"];
const STATUS_ORDER: AsyncJobStatus[] = ["pending", "running", "completed", "failed", "cancelled"];

const STATUS_LABEL: Record<AsyncJobStatus, string> = {
  pending: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const STATUS_FILTER_OPTIONS: FilterComboboxOption[] = STATUS_ORDER.map((s) => ({
  value: s,
  label: STATUS_LABEL[s],
}));

const IMAGE_JOBS_PAGE_SIZE = 30;

export default function AIPreAnnotateJobsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get("tab") === "video" ? "video" : "image";
  const projectId = searchParams.get("project_id") ?? undefined;
  const setTab = (next: typeof tab | null) => {
    if (next === null) return;
    const params = new URLSearchParams(searchParams);
    params.set("tab", next);
    setSearchParams(params);
  };

  return (
    <Tabs
      className={`${listStyles.pane} gap-4`}
      value={tab}
      activation="manual"
      onValueChange={setTab}
    >
      <TabsList aria-label="任务类型">
        <TabsTab value="image">图像</TabsTab>
        <TabsTab value="video">视频</TabsTab>
      </TabsList>
      <TabsPanel value="image" className={listStyles.pane}>
        <ImageJobsPanel projectId={projectId} />
      </TabsPanel>
      <TabsPanel value="video" className={listStyles.pane}>
        <VideoTrackerJobsPanel projectId={projectId} />
      </TabsPanel>
    </Tabs>
  );
}

function ImageJobsPanel({ projectId }: { projectId?: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const [searchParams, setSearchParams] = useSearchParams();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const token = useAuthStore((state) => state.token);
  const authOwnerKey = `${userId ?? "anonymous"}:${token ?? "none"}`;
  const rawStatus = searchParams.get("status");
  const statusFilter = STATUS_ORDER.includes(rawStatus as AsyncJobStatus)
    ? (rawStatus as AsyncJobStatus)
    : ("" as StatusFilter);
  const rawSearch = searchParams.get("q");
  const search = (rawSearch ?? "").trim();
  const [searchDraft, setSearchDraft] = useState(search);
  const lastUrlSearch = useRef(search);
  const syncingSearchDraft = useRef(false);
  const debouncedSearch = useDebouncedValue(searchDraft, 250);
  const [cancelingId, setCancelingId] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);

  useEffect(() => {
    if (lastUrlSearch.current === search) return;
    lastUrlSearch.current = search;
    if (debouncedSearch.trim() !== search) syncingSearchDraft.current = true;
    if (searchDraft !== search) {
      setSearchDraft(search);
    }
  }, [debouncedSearch, search, searchDraft]);

  useEffect(() => {
    if (syncingSearchDraft.current) {
      if (debouncedSearch.trim() === search && debouncedSearch.trim() === searchDraft.trim()) {
        syncingSearchDraft.current = false;
      }
      return;
    }
    const nextSearch = debouncedSearch.trim();
    if (nextSearch !== searchDraft.trim()) return;
    if (nextSearch === search) return;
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
  }, [debouncedSearch, search, searchDraft, setSearchParams]);

  useEffect(() => {
    const next = new URLSearchParams(searchParams);
    let changed = false;
    if (rawSearch !== null && rawSearch !== search) {
      if (search) next.set("q", search);
      else next.delete("q");
      changed = true;
    }
    const normalizedStatus = statusFilter || null;
    if (rawStatus !== null && rawStatus !== normalizedStatus) {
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
  }, [rawSearch, rawStatus, search, searchParams, setSearchParams, statusFilter]);

  const updateImageUrl = (
    patch: { status?: StatusFilter },
    options: { replace?: boolean } = {},
  ) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (patch.status !== undefined) {
          if (patch.status) next.set("status", patch.status);
          else next.delete("status");
        }
        next.delete("page");
        next.delete("page_size");
        return next;
      },
      { replace: options.replace ?? true },
    );
  };

  const jobsQ = useInfiniteQuery({
    queryKey: ["async-jobs", "image", authOwnerKey, projectId, search, statusFilter],
    queryFn: ({ pageParam, signal }) =>
      asyncJobsApi.list(
        {
          kind: IMAGE_JOB_KINDS,
          project_id: projectId || undefined,
          search: search || undefined,
          status: statusFilter || undefined,
          limit: IMAGE_JOBS_PAGE_SIZE,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    staleTime: 1000 * 30,
  });
  const cancelMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.cancel(jobId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
    },
    onSettled: () => setCancelingId(null),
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
    estimateSize: 48,
    hasNextPage: Boolean(jobsQ.hasNextPage),
    isFetchingNextPage: jobsQ.isFetchingNextPage,
    isFetchNextPageError: jobsQ.isFetchNextPageError,
    fetchNextPage: () => jobsQ.fetchNextPage(),
    resetKey: `${authOwnerKey}:${projectId ?? ""}:${search}:${statusFilter}`,
    scrollElementRef,
  });

  const [filterOpen, setFilterOpen] = useState(false);

  return (
    <section aria-label="图像任务历史" className={listStyles.pane}>
      <div className={styles.cardHeader}>
        <span className="shrink-0">图片预标任务 ({total})</span>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SearchInput
            ariaLabel="搜索提示词"
            value={searchDraft}
            onChange={(value) => {
              syncingSearchDraft.current = false;
              setSearchDraft(value);
            }}
            placeholder="搜索提示词..."
            width={220}
          />
          <FilterPanel
            open={filterOpen}
            onOpenChange={setFilterOpen}
            trigger={<FilterTrigger count={statusFilter ? 1 : 0} />}
            title="筛选图片预标任务"
            className="w-72"
            footer={
              statusFilter ? (
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => updateImageUrl({ status: "" }, { replace: false })}
                  >
                    清除筛选
                  </Button>
                </div>
              ) : undefined
            }
          >
            <FilterCombobox
              label="预标任务状态"
              placeholder="全部状态"
              options={STATUS_FILTER_OPTIONS}
              value={statusFilter || null}
              emptyValue=""
              onValueChange={(next) =>
                updateImageUrl({ status: (next ?? "") as StatusFilter }, { replace: false })
              }
              className="w-full"
            />
          </FilterPanel>
        </div>
      </div>
      {statusFilter && (
        <div className="flex flex-wrap gap-1.5 px-4 pb-2">
          <ActiveFilterChip
            label="状态"
            value={STATUS_LABEL[statusFilter]}
            onClick={() => setFilterOpen(true)}
            onRemove={() => updateImageUrl({ status: "" }, { replace: false })}
          />
        </div>
      )}
      <div className={`${listStyles.viewport} flex min-h-0 flex-1 flex-col px-4`}>
        {jobsQ.isLoading ? (
          <div className={styles.message}>加载中…</div>
        ) : items.length === 0 ? (
          <EmptyState />
        ) : (
          <div className={`${listStyles.surface} flex min-h-0 flex-1 flex-col`}>
            <VirtualTableViewport
              items={items}
              getItemKey={(job) => job.id}
              columnCount={12}
              estimateSize={48}
              className={listStyles.scroll}
              tableClassName={listStyles.table}
              scrollElementRef={scrollElementRef}
              sentinelRef={infiniteList.sentinelRef}
              onVisibleRangeChange={infiniteList.handleVisibleRange}
              header={
                <tr className={styles.headerRow}>
                  <th className={styles.tableHeaderCell}>项目</th>
                  <th className={styles.tableHeaderCell}>批次 / 任务</th>
                  <th className={styles.tableHeaderCell}>提示词 / 错误</th>
                  <th className={styles.tableHeaderCell}>模型 / 模式</th>
                  <th className={styles.tableHeaderCell}>状态</th>
                  <th className={styles.tableHeaderCell}>进度</th>
                  <th className={styles.tableHeaderCell}>总数</th>
                  <th className={styles.tableHeaderCell}>失败</th>
                  <th className={styles.tableHeaderCell}>成本</th>
                  <th className={styles.tableHeaderCell}>运行时长</th>
                  <th className={styles.tableHeaderCell}>开始</th>
                  <th className={styles.tableHeaderCell}>操作</th>
                </tr>
              }
              renderRow={(it) => (
                <JobRow
                  key={it.id}
                  job={it}
                  navigate={navigate}
                  returnTo={currentWorkbenchReturnTo(location)}
                  cancelPending={cancelingId === it.id && cancelMut.isPending}
                  onOpenDetail={(jobId) => setSelectedJobId(jobId)}
                  onCancel={(jobId) => {
                    setCancelingId(jobId);
                    cancelMut.mutate(jobId);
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
            queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
            queryClient.invalidateQueries({ queryKey: ["admin", "failed-predictions"] });
          }}
        />
      )}
    </section>
  );
}

function JobRow({
  job,
  navigate,
  returnTo,
  cancelPending,
  onOpenDetail,
  onCancel,
}: {
  job: AsyncJob;
  navigate: (path: string) => void;
  returnTo: string;
  cancelPending: boolean;
  onOpenDetail: (jobId: string) => void;
  onCancel: (jobId: string) => void;
}) {
  const isRetry = job.kind === "prediction_retry";
  const batchId = payloadString(job.payload, "batch_id");
  const taskId = payloadString(job.payload, "task_id");
  const failedPredictionId = payloadString(job.payload, "failed_prediction_id");
  const taskDisplayId = payloadString(job.payload, "task_display_id");
  const batchLabel = isRetry
    ? (taskDisplayId ?? failedPredictionId?.slice(0, 8))
    : (payloadString(job.payload, "batch_display_id") ?? batchId?.slice(0, 8));
  const prompt = isRetry
    ? (payloadString(job.payload, "error_type") ?? payloadString(job.payload, "message") ?? "")
    : (payloadString(job.payload, "prompt") ?? "");
  const promptShort = prompt.length > 50 ? prompt.slice(0, 50) + "…" : prompt;
  const modelLabel = payloadString(job.payload, "model_label");
  const outputMode = isRetry
    ? "retry"
    : (modelLabel ?? payloadString(job.payload, "output_mode") ?? "—");
  const totalTasks = isRetry ? 1 : (payloadNumber(job.payload, "total_tasks") ?? 0);
  const isTerminal = ["completed", "failed", "cancelled"].includes(job.status);
  const failedCount = isTerminal ? (payloadNumber(job.result, "failed_count") ?? 0) : null;
  const durationMs = isTerminal ? payloadNumber(job.result, "duration_ms") : null;
  const cost = payloadNumber(job.result, "total_cost");
  const canCancel =
    job.kind === "batch_predict" && (job.status === "pending" || job.status === "running");

  return (
    <tr className={styles.clickableRow} onClick={() => onOpenDetail(job.id)} title="查看作业详情">
      <td className={styles.tableCell}>
        {job.project_name ?? "(已删除)"}
        {job.project_display_id && (
          <span className={styles.projectDisplayId}>({job.project_display_id})</span>
        )}
      </td>
      <td
        className={`${styles.tableCell} ${styles.batchCell}`}
        title={isRetry ? (failedPredictionId ?? "") : (batchId ?? "")}
      >
        {batchLabel ?? "—"}
      </td>
      <td className={styles.tableCell} title={prompt || "（无文本提示词，仅图片批次）"}>
        {prompt ? promptShort : <span className={styles.subtle}>—</span>}
      </td>
      <td className={`${styles.tableCell} ${styles.mutedCell}`}>{outputMode}</td>
      <td className={styles.tableCell}>
        <StatusBadge status={job.status} />
      </td>
      <td className={styles.tableCell}>
        <JobProgress job={job} />
      </td>
      <td className={`${styles.tableCell} ${styles.numeric}`}>{totalTasks}</td>
      <td className={styles.tableCell}>
        {failedCount == null ? (
          <span className={styles.subtle}>—</span>
        ) : failedCount > 0 ? (
          <Badge variant="danger">{failedCount}</Badge>
        ) : (
          <span className={styles.subtle}>0</span>
        )}
      </td>
      <td className={`${styles.tableCell} ${styles.numeric}`}>{formatCost(cost)}</td>
      <td className={`${styles.tableCell} ${styles.mutedCell}`}>{formatDuration(durationMs)}</td>
      <td className={`${styles.tableCell} ${styles.mutedCell}`}>
        {formatRelative(job.started_at)}
      </td>
      <td className={styles.tableCell}>
        {canCancel && (
          <Button
            size="sm"
            variant="ghost"
            aria-label={`取消作业 ${batchLabel ?? job.id.slice(0, 8)}`}
            onClick={(event) => {
              event.stopPropagation();
              onCancel(job.id);
            }}
            title="取消作业"
            disabled={cancelPending}
          >
            <Icon name="x" size={11} />
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          aria-label={`去工作台查看 ${batchLabel ?? job.id.slice(0, 8)}`}
          onClick={(event) => {
            event.stopPropagation();
            if (!job.project_id) return;
            navigate(
              buildWorkbenchUrl(job.project_id, {
                batchId,
                taskId,
                returnTo,
              }),
            );
          }}
          title="去工作台"
          disabled={!job.project_id || (!batchId && !taskId)}
        >
          <Icon name="chevRight" size={11} />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`查看作业 ${batchLabel ?? job.id.slice(0, 8)} 详情`}
          onClick={(event) => {
            event.stopPropagation();
            onOpenDetail(job.id);
          }}
          title="详情"
        >
          <Icon name="info" size={11} />
        </Button>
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
          : "var(--sc-chart-4)";
  return (
    <div className={styles.progressCell}>
      <ProgressBar value={job.progress_pct} color={color} />
      <span className={styles.progressText}>{job.progress_pct}%</span>
    </div>
  );
}

function StatusBadge({ status }: { status: AsyncJobStatus }) {
  if (status === "pending") return <Badge>排队中</Badge>;
  if (status === "running")
    return (
      <Badge variant="success" dot>
        运行中
      </Badge>
    );
  if (status === "completed") return <Badge variant="success">已完成</Badge>;
  if (status === "failed") return <Badge variant="danger">失败</Badge>;
  return <Badge variant="default">已取消</Badge>;
}

function EmptyState() {
  return (
    <div className={styles.emptyState}>
      <Icon name="sparkles" size={28} />
      <div className={styles.emptyTitle}>暂无图片预标任务</div>
      <div className={styles.emptyHint}>在「执行预标」页跑一次预标，结果会出现在这里。</div>
    </div>
  );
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
  const sec = Math.round(diffMs / 1000);
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day} 天前`;
  return d.toLocaleDateString("zh-CN");
}
