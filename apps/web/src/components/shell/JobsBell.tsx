import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { CopyableError } from "@/components/ui/CopyableError";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";

import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Progress, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress";
import { Link } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { useToastStore } from "@/components/ui/Toast";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import {
  JOB_KIND_LABEL as KIND_LABEL,
  exportDownloadState,
  jobResultSummary,
  jobProgressText,
  jobStage,
} from "@/components/jobs/asyncJobPresentation";
import {
  asyncJobsApi,
  CANCELLABLE_ASYNC_JOB_KINDS,
  type AsyncJob,
  type AsyncJobStatus,
} from "@/api/asyncJobs";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import { getAuthSessionRevision } from "@/stores/authSession";
import {
  useGlobalPreannotationJobs,
  type GlobalJobProgress,
} from "@/hooks/useGlobalPreannotationJobs";
import { useSessionRevision } from "@/hooks/useSessionGuard";
import { ApiError } from "@/api/client";
import { RailUtilityTrigger, useRailUtility, type RailUtilityState } from "./RailUtilities";
import { ShellPopover, SHELL_POPOVER_HEADER_CLASS } from "./ShellPopover";

const POLL_INTERVAL_MS = 5000;

const FILTER_KEY = "wb:jobsbell:filter";
const DISMISSED_KEY = "wb:jobsbell:dismissed";

type JobFilter = "all" | "active";

const TERMINAL_STATUSES: AsyncJobStatus[] = ["completed", "failed", "cancelled"];
const isTerminal = (s: AsyncJobStatus) => TERMINAL_STATUSES.includes(s);

function scopedStorageKey(key: string, userId: string | null): string {
  return `${key}:${userId ?? "anonymous"}`;
}

function readFilter(userId: string | null): JobFilter {
  try {
    return localStorage.getItem(scopedStorageKey(FILTER_KEY, userId)) === "active"
      ? "active"
      : "all";
  } catch {
    return "all";
  }
}

function persistFilter(filter: JobFilter, userId: string | null) {
  try {
    localStorage.setItem(scopedStorageKey(FILTER_KEY, userId), filter);
  } catch {
    /* localStorage 不可用时忽略，显示退回默认 */
  }
}

function readDismissed(userId: string | null): Set<string> {
  try {
    const raw = localStorage.getItem(scopedStorageKey(DISMISSED_KEY, userId));
    if (!raw) return new Set();
    const arr: unknown = JSON.parse(raw);
    return Array.isArray(arr)
      ? new Set(arr.filter((x): x is string => typeof x === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function persistDismissed(set: Set<string>, userId: string | null) {
  try {
    localStorage.setItem(scopedStorageKey(DISMISSED_KEY, userId), JSON.stringify([...set]));
  } catch {
    /* localStorage 不可用时忽略 */
  }
}

interface AuthOwner {
  userId: string | null;
  token: string | null;
  role: string | null;
  revision: number;
}

function captureAuthOwner(): AuthOwner {
  const auth = useAuthStore.getState();
  return {
    userId: auth.user?.id ?? null,
    token: auth.token,
    role: auth.user?.role ?? null,
    revision: getAuthSessionRevision(),
  };
}

function isCurrentOwner(owner: AuthOwner): boolean {
  return (
    !!owner.userId &&
    !!owner.token &&
    isCurrentAuthOwner(owner.userId) &&
    useAuthStore.getState().token === owner.token &&
    useAuthStore.getState().user?.role === owner.role &&
    getAuthSessionRevision() === owner.revision
  );
}

const EXPORT_TARGET_LABELS: Record<string, string> = {
  native_json: "原生 JSON",
  aap_json: "原生 JSON",
  "yolo-det": "YOLO DET",
  "yolo-obb": "YOLO OBB",
  "yolo-seg": "YOLO SEG",
  "binary-png": "BINARY PNG",
  "indexed-png": "INDEXED PNG",
  "label-studio-brush": "LABEL STUDIO",
};

function exportTargetLabel(target: string): string {
  return EXPORT_TARGET_LABELS[target] ?? target.replace(/_/g, " ").toUpperCase();
}

function jobDetail(job: AsyncJob): string | null {
  const p = job.payload || {};
  const display =
    job.project_name ??
    job.project_display_id ??
    (typeof p.project_display_id === "string" ? p.project_display_id : null);
  const dataset = typeof p.dataset_name === "string" ? p.dataset_name : null;
  const targets = Array.isArray(p.targets)
    ? p.targets.filter((target): target is string => typeof target === "string")
    : [];
  const fmt =
    targets.length > 0
      ? targets.map(exportTargetLabel).join(" + ")
      : typeof p.format === "string"
        ? exportTargetLabel(p.format)
        : null;
  const parts = [display, dataset, fmt].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

function exportResultDetail(result: Record<string, unknown>): string | null {
  const fileCount = typeof result.file_count === "number" ? result.file_count : null;
  const sizeBytes = typeof result.size_bytes === "number" ? result.size_bytes : null;
  if (fileCount === null && sizeBytes === null) return null;
  const parts = [fileCount === null ? null : `${fileCount} 个文件`];
  if (sizeBytes !== null) {
    const units = ["B", "KB", "MB", "GB"];
    let value = Math.max(0, sizeBytes);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    parts.push(`${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`);
  }
  return parts.filter(Boolean).join(" · ");
}

const STATUS_LABEL: Record<AsyncJobStatus, string> = {
  pending: "等待中",
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

function ProgressBar({ pct, status }: { pct: number; status: AsyncJobStatus }) {
  const scale = Math.min(1, Math.max(0, pct / 100));
  const ref = useElementStyle<HTMLDivElement>({
    transform: `scaleX(${scale})`,
  });
  const fillColor =
    status === "completed" || status === "running"
      ? "bg-status-positive"
      : status === "failed"
        ? "bg-status-danger"
        : "bg-muted-foreground";
  return (
    <div className="relative h-[3px] overflow-hidden rounded-[2px] bg-border">
      <div ref={ref} className={`sc-progress-fill ${fillColor}`} />
    </div>
  );
}

function StatusPill({ status }: { status: AsyncJobStatus }) {
  const cls =
    status === "running" || status === "completed"
      ? "bg-status-positive-soft text-status-positive"
      : status === "failed"
        ? "bg-status-danger-soft text-status-danger"
        : "bg-muted text-muted-foreground";
  return (
    <span
      className={`rounded-full px-1.5 py-px text-xs font-semibold uppercase ${cls}`}
      data-testid={`job-status-${status}`}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}

function JobRow({
  job,
  onDismiss,
  onCancel,
  onDetail,
  cancelPending = false,
}: {
  job: AsyncJob;
  onDismiss?: (id: string) => void;
  onCancel?: (id: string) => void;
  onDetail: (id: string) => void;
  cancelPending?: boolean;
}) {
  const kindLabel = KIND_LABEL[job.kind] ?? job.kind;
  const pct = Math.max(0, Math.min(100, job.progress_pct));
  const download =
    job.kind === "export" && job.status === "completed" ? exportDownloadState(job.result) : null;
  const downloadUrl = download?.url;
  const detail = jobDetail(job);
  const resultDetail =
    job.kind === "export" ? exportResultDetail(job.result) : jobResultSummary(job);
  const canDismiss = onDismiss && isTerminal(job.status);
  const cancelRequested = job.payload?.cancel_requested === true;
  const canCancel =
    onCancel && !isTerminal(job.status) && CANCELLABLE_ASYNC_JOB_KINDS.has(job.kind);
  return (
    <div
      className="flex w-full flex-col gap-1 rounded-sm px-2.5 py-2 text-left"
      data-testid={`job-row-${job.id}`}
    >
      <div className="flex justify-between gap-3 text-xs font-medium text-foreground">
        <span>
          {kindLabel}
          {detail && <span className="font-normal text-muted-foreground"> · {detail}</span>}
        </span>
        <div className="inline-flex flex-shrink-0 items-center gap-1">
          <StatusPill status={job.status} />
          {canDismiss && (
            <button
              type="button"
              onClick={() => onDismiss(job.id)}
              className="inline-flex h-[18px] w-[18px] cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground transition-colors duration-200 hover:bg-muted hover:text-foreground"
              title="从列表隐藏（不影响历史记录）"
              aria-label="隐藏此任务"
              data-testid={`job-dismiss-${job.id}`}
            >
              <Icon name="x" size={12} />
            </button>
          )}
        </div>
      </div>
      {!["dataset_scan", "storage_migration_inventory", "storage_migration_copy"].includes(
        job.kind,
      ) && <ProgressBar pct={pct} status={job.status} />}
      <div className="text-xs tabular-nums text-muted-foreground">
        {job.status === "running" || job.status === "pending" ? (
          `${jobStage(job)} · ${jobProgressText(job)}`
        ) : job.status === "failed" ? (
          <CopyableError message={job.error_message ?? "失败"} truncate className="w-full" />
        ) : (
          new Date(job.completed_at ?? job.updated_at).toLocaleString("zh-CN")
        )}
      </div>
      {resultDetail && (
        <div className="text-xs tabular-nums text-muted-foreground">
          {job.kind === "export" ? "ZIP · " : ""}
          {resultDetail}
        </div>
      )}
      <button
        type="button"
        onClick={() => onDetail(job.id)}
        className="self-start rounded-sm px-1 py-0.5 text-xs font-medium text-secondary-foreground hover:bg-accent"
        aria-label={`查看${kindLabel}详情`}
      >
        查看详情
      </button>
      {download?.reason && <p className="m-0 text-xs text-status-caution">{download.reason}</p>}
      {canCancel && (
        <button
          type="button"
          onClick={() => onCancel(job.id)}
          disabled={cancelPending || cancelRequested}
          className="mt-0.5 inline-flex cursor-pointer items-center gap-1 self-start rounded-sm border border-border bg-transparent px-2 py-1 text-xs font-semibold text-status-caution transition-colors duration-200 hover:border-status-caution hover:bg-status-caution-soft disabled:cursor-not-allowed disabled:opacity-50"
          data-testid={`job-cancel-${job.id}`}
        >
          <Icon name="x" size={12} />
          {cancelPending || cancelRequested ? "取消中…" : "取消"}
        </button>
      )}
      {downloadUrl && (
        <a
          href={downloadUrl}
          download
          className="mt-0.5 inline-flex cursor-pointer items-center gap-1 self-start rounded-sm border border-border bg-muted px-2 py-1 text-xs font-semibold text-foreground underline decoration-border-strong underline-offset-2 transition-colors duration-200 hover:border-strong hover:bg-popover"
          data-testid={`job-download-${job.id}`}
        >
          <Icon name="download" size={12} />
          下载
        </a>
      )}
    </div>
  );
}

function ActivePreannotationJobs({
  jobs,
  onNavigate,
}: {
  jobs: GlobalJobProgress[];
  onNavigate: () => void;
}) {
  const sorted = useMemo(() => [...jobs].sort((a, b) => b.receivedAt - a.receivedAt), [jobs]);

  return (
    <section className="border-b border-border pb-2">
      <h3 className="flex items-center gap-2 px-2.5 py-2 text-xs font-semibold">
        <Icon name="sparkles" size={14} />
        AI 预标注进行中
      </h3>
      {sorted.map((job) => {
        const percent = job.total > 0 ? Math.round((job.current / job.total) * 100) : 0;
        const label = job.project_name ?? job.project_id.slice(0, 8);
        return (
          <Link
            key={job.job_id}
            to={`/ai-pre?project_id=${encodeURIComponent(job.project_id)}`}
            onClick={(event) => {
              if (
                !event.defaultPrevented &&
                event.button === 0 &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey
              ) {
                onNavigate();
              }
            }}
            className="flex min-h-11 flex-col justify-center gap-1 rounded-sm px-2.5 py-2 text-foreground hover:bg-muted focus-visible:outline-offset-[-2px]"
          >
            <div className="flex justify-between gap-3 text-xs font-medium">
              <span className="min-w-0 break-words underline underline-offset-2">{label}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {job.current}/{job.total} · {percent}%
              </span>
            </div>
            <Progress value={percent} aria-label={`${label} 预标进度`}>
              <ProgressTrack
                ref={(element) => {
                  if (element) {
                    element.style.setProperty(
                      "--sc-progress-scale",
                      String(Math.min(1, Math.max(0, percent / 100))),
                    );
                  }
                }}
                className="relative h-[3px] overflow-hidden rounded-[2px] bg-border"
              >
                <ProgressIndicator className="sc-progress-indicator bg-status-positive" />
              </ProgressTrack>
            </Progress>
          </Link>
        );
      })}
    </section>
  );
}

export function JobsBell() {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const token = useAuthStore((state) => state.token);
  const role = useAuthStore((state) => state.user?.role);
  const revision = useSessionRevision();
  const ownerKey = `${userId ?? "anonymous"}:${token ?? "none"}:${role ?? "none"}:${revision}`;
  const utility = useRailUtility("jobs");
  const previousOwnerKey = useRef(ownerKey);
  const { setOpen } = utility;

  useEffect(() => {
    if (previousOwnerKey.current === ownerKey) return;
    previousOwnerKey.current = ownerKey;
    setOpen(false);
  }, [ownerKey, setOpen]);

  return (
    <OwnerJobsBell
      key={ownerKey}
      ownerKey={ownerKey}
      userId={userId}
      signedIn={Boolean(userId && token)}
      utility={utility}
    />
  );
}

function OwnerJobsBell({
  ownerKey,
  userId,
  signedIn,
  utility: { mode, open, setOpen, dismissNavigation },
}: {
  ownerKey: string;
  userId: string | null;
  signedIn: boolean;
  utility: RailUtilityState;
}) {
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [selectedJob, setSelectedJob] = useState<string | null>(null);
  const { runningJobs } = useGlobalPreannotationJobs();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((state) => state.push);

  const jobsQuery = useInfiniteQuery({
    queryKey: ["async-jobs", "recent", ownerKey],
    queryFn: ({ pageParam, signal }) =>
      asyncJobsApi.list({ limit: 20, offset: pageParam }, { signal }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _pages, lastOffset) =>
      lastPage.items.length > 0 && lastOffset + lastPage.items.length < lastPage.total
        ? lastOffset + lastPage.items.length
        : undefined,
    enabled: signedIn && !permissionDenied,
    refetchInterval: POLL_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
  const accessDenied =
    jobsQuery.error instanceof ApiError && [401, 403].includes(jobsQuery.error.status);
  const denied = permissionDenied || accessDenied;
  useEffect(() => {
    if (accessDenied) setPermissionDenied(true);
  }, [accessDenied]);
  const data = denied ? undefined : jobsQuery.data;

  const jobs = useMemo(
    () => [
      ...new Map(
        data?.pages.flatMap((page) => page.items).map((job) => [job.id, job]) ?? [],
      ).values(),
    ],
    [data],
  );
  const hasActiveJobs = runningJobs.length > 0 || jobs.some((job) => !isTerminal(job.status));

  const [filter, setFilter] = useState<JobFilter>(() => readFilter(userId));
  const [dismissed, setDismissed] = useState<Set<string>>(() => readDismissed(userId));
  const cancelMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.cancel(jobId),
    onMutate: () => ({ owner: captureAuthOwner() }),
    onSuccess: (result, _jobId, context) => {
      if (!context || !isCurrentOwner(context.owner)) return;
      pushToast({
        msg: result.status === "cancel_requested" ? "已请求取消后台任务" : "后台任务已取消",
        kind: "success",
      });
      queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
    },
    onError: (error, _jobId, context) => {
      if (!context || !isCurrentOwner(context.owner)) return;
      pushToast({ msg: "取消后台任务失败", sub: (error as Error).message, kind: "error" });
    },
  });

  const changeFilter = (next: JobFilter) => {
    setFilter(next);
    persistFilter(next, userId);
  };

  const dismissOne = (id: string) => {
    setDismissed((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev).add(id);
      persistDismissed(next, userId);
      return next;
    });
  };

  useEffect(() => {
    if (!data) return;
    setDismissed((prev) => {
      if (prev.size === 0) return prev;
      const windowIds = new Set(jobs.map((j) => j.id));
      const next = new Set([...prev].filter((id) => windowIds.has(id)));
      if (next.size === prev.size) return prev;
      persistDismissed(next, userId);
      return next;
    });
  }, [data, jobs, userId]);

  const visibleJobs = useMemo(() => {
    return jobs.filter((j) => {
      if (filter === "active" && isTerminal(j.status)) return false;
      if (isTerminal(j.status) && dismissed.has(j.id)) return false;
      return true;
    });
  }, [jobs, filter, dismissed]);

  const visibleTerminalIds = useMemo(
    () => visibleJobs.filter((j) => isTerminal(j.status)).map((j) => j.id),
    [visibleJobs],
  );

  const dismissAllTerminal = () => {
    if (visibleTerminalIds.length === 0) return;
    setDismissed((prev) => {
      const next = new Set(prev);
      visibleTerminalIds.forEach((id) => next.add(id));
      persistDismissed(next, userId);
      return next;
    });
  };

  return (
    <>
      <ShellPopover
        id="jobs"
        label="后台任务"
        open={open}
        onOpenChange={setOpen}
        trigger={
          <RailUtilityTrigger
            utility="jobs"
            label={hasActiveJobs ? "后台任务，有任务进行中" : "后台任务"}
            shortLabel="任务"
            open={open}
            badge={hasActiveJobs && <Icon name="clock" size={12} />}
            testId="jobs-bell-trigger"
          >
            <Icon name="listChecks" size={18} />
          </RailUtilityTrigger>
        }
      >
        {open && (
          <>
            {mode !== "drawer" && (
              <h2 className={`${SHELL_POPOVER_HEADER_CLASS} font-semibold`}>后台任务</h2>
            )}
            <ScrollArea className="min-h-0 flex-1 overflow-y-auto p-1">
              {runningJobs.length > 0 && (
                <ActivePreannotationJobs jobs={runningJobs} onNavigate={dismissNavigation} />
              )}
              <h3 className="px-2.5 py-2 text-xs font-semibold">异步任务</h3>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 pb-2">
                <SegmentedControl
                  aria-label="任务筛选"
                  value={filter}
                  onValueChange={(next) => {
                    if (next !== null) changeFilter(next);
                  }}
                >
                  <SegmentedControlItem value="all" data-testid="jobs-bell-filter-all">
                    全部
                  </SegmentedControlItem>
                  <SegmentedControlItem value="active" data-testid="jobs-bell-filter-active">
                    进行中
                  </SegmentedControlItem>
                </SegmentedControl>
                {visibleTerminalIds.length > 0 && (
                  <button
                    type="button"
                    onClick={dismissAllTerminal}
                    className="cursor-pointer appearance-none rounded-sm border border-border bg-transparent px-2 py-1 text-xs font-semibold text-muted-foreground transition-colors duration-100 hover:border-muted-foreground hover:bg-muted hover:text-foreground"
                    data-testid="jobs-bell-clear-terminal"
                  >
                    清空已结束
                  </button>
                )}
              </div>
              {jobsQuery.isError && (
                <div role="alert" className="space-y-2 px-3 py-2 text-xs text-status-danger">
                  <p className="m-0">
                    {denied
                      ? "当前账号已无权读取后台任务，请重新登录或联系管理员。"
                      : "后台任务加载失败，已有记录已保留。"}
                  </p>
                  {!denied && (
                    <button
                      type="button"
                      onClick={() => void jobsQuery.refetch()}
                      className="rounded border border-border px-2 py-1 text-foreground"
                    >
                      重新加载
                    </button>
                  )}
                </div>
              )}
              {jobsQuery.isPending ? (
                <p role="status" className="px-3 py-5 text-center text-xs text-muted-foreground">
                  {jobsQuery.fetchStatus === "paused"
                    ? "当前离线，联网后加载任务"
                    : "正在加载后台任务…"}
                </p>
              ) : !jobsQuery.isError && visibleJobs.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs text-muted-foreground">
                  {filter === "active" ? "暂无进行中任务" : "暂无后台任务"}
                </div>
              ) : (
                visibleJobs.map((j) => (
                  <JobRow
                    key={j.id}
                    job={j}
                    onDismiss={dismissOne}
                    onCancel={(jobId) => cancelMut.mutate(jobId)}
                    onDetail={(jobId) => {
                      dismissNavigation();
                      setSelectedJob(jobId);
                    }}
                    cancelPending={cancelMut.isPending && cancelMut.variables === j.id}
                  />
                ))
              )}
              {!denied && jobsQuery.hasNextPage && (
                <button
                  type="button"
                  onClick={() => void jobsQuery.fetchNextPage()}
                  disabled={jobsQuery.isFetchingNextPage}
                  className="w-full rounded-sm px-3 py-2 text-xs font-medium text-secondary-foreground enabled:hover:bg-accent disabled:opacity-50"
                >
                  {jobsQuery.isFetchingNextPage ? "正在加载…" : "加载更早任务"}
                </button>
              )}
            </ScrollArea>
          </>
        )}
      </ShellPopover>
      {selectedJob && !denied && (
        <AsyncJobDetailModal
          key={selectedJob}
          jobId={selectedJob}
          onClose={() => setSelectedJob(null)}
        />
      )}
    </>
  );
}
