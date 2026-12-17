import { useId, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";

import { adminPreannotateApi } from "@/api/adminPreannotate";
import { asyncJobsApi, type AsyncJob, type AsyncJobStatus } from "@/api/asyncJobs";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { PredictionPurgeModal } from "@/components/predictions/PredictionPurgeModal";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { useToastStore } from "@/components/ui/Toast";
import { VideoTrackerJobsPanel } from "@/pages/ModelMarket/VideoTrackerJobsPage";
import { useAuthStore } from "@/stores/authStore";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { HistoryTable } from "./HistoryTable";

const PROJECT_PREANNOTATE_JOB_KINDS = ["batch_predict", "prediction_retry", "predictions_import"];

type JobStatusTab = "all" | "active" | "completed" | "failed";

const KIND_LABELS: Record<string, string> = {
  batch_predict: "批量预标",
  prediction_retry: "失败重试",
  predictions_import: "外部导入",
};

function payloadString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value ? value : null;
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

function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = sec / 60;
  if (min < 60) return `${min.toFixed(1)}m`;
  return `${(min / 60).toFixed(1)}h`;
}

function formatRelative(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const sec = Math.round((Date.now() - d.getTime()) / 1000);
  if (sec < 60) return `${Math.max(0, sec)} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day} 天前`;
  return d.toLocaleDateString("zh-CN");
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

interface ProjectJobsHistoryTabProps {
  projectId: string;
  dataType: string;
  onOpenFailuresTab: (batchId?: string) => void;
}

export function ProjectJobsHistoryTab({
  projectId,
  dataType,
  onOpenFailuresTab,
}: ProjectJobsHistoryTabProps) {
  const searchInputId = useId();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const userId = useAuthStore((s) => s.user?.id ?? null);

  const [statusTab, setStatusTab] = useState<JobStatusTab>("all");
  const [keyword, setKeyword] = useState("");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);

  const statusParam: AsyncJobStatus[] | undefined = useMemo(() => {
    if (statusTab === "active") return ["pending", "running"];
    if (statusTab === "completed") return ["completed"];
    if (statusTab === "failed") return ["failed"];
    return undefined;
  }, [statusTab]);

  const jobsQ = useInfiniteQuery({
    queryKey: ["project-preannotate-jobs", userId, projectId, statusTab, keyword.trim()],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      asyncJobsApi.list(
        {
          project_id: projectId,
          kind: PROJECT_PREANNOTATE_JOB_KINDS,
          status: statusParam,
          search: keyword.trim() || undefined,
          limit: 30,
          include_total: true,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        { signal },
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    staleTime: 15_000,
    refetchInterval: (query) => {
      const hasActive = query.state.data?.pages.some((p) =>
        p.items.some((j) => j.status === "pending" || j.status === "running"),
      );
      return hasActive ? 4_000 : false;
    },
  });

  const jobs = useMemo<AsyncJob[]>(() => {
    const map = new Map<string, AsyncJob>();
    for (const page of jobsQ.data?.pages ?? []) {
      for (const job of page.items) {
        if (!map.has(job.id)) map.set(job.id, job);
      }
    }
    return Array.from(map.values());
  }, [jobsQ.data]);

  const totalJobs = jobsQ.data?.pages[0]?.total ?? jobs.length;

  const cancelMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.cancel(jobId),
    onSuccess: () => {
      pushToast({ msg: "已发送取消请求", kind: "success" });
      void queryClient.invalidateQueries({ queryKey: ["project-preannotate-jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
    },
    onError: (err) =>
      pushToast({ msg: "取消作业失败", sub: (err as Error).message, kind: "error" }),
    onSettled: () => setBusyJobId(null),
  });

  const retryJobMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.retryFailed(jobId),
    onSuccess: (res) => {
      pushToast({
        msg: `已重新入队 ${res.queued} 条失败任务`,
        sub: res.skipped > 0 ? `跳过 ${res.skipped} 条已非待处理任务` : undefined,
        kind: "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["project-preannotate-jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["admin", "failed-predictions"] });
    },
    onError: (err) =>
      pushToast({ msg: "重试失败项出错", sub: (err as Error).message, kind: "error" }),
    onSettled: () => setBusyJobId(null),
  });

  const queueQ = useInfiniteQuery({
    queryKey: ["admin", "preannotate-queue", projectId],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      adminPreannotateApi.queue(50, { projectId, cursor: pageParam, signal }),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    staleTime: 20_000,
  });

  const projectQueue = useMemo(() => {
    const seen = new Set<string>();
    const merged = [];
    for (const page of queueQ.data?.pages ?? []) {
      for (const item of page.items) {
        if (item.project_id !== projectId || seen.has(item.batch_id)) continue;
        seen.add(item.batch_id);
        merged.push(item);
      }
    }
    return merged;
  }, [queueQ.data?.pages, projectId]);
  const projectQueueTotal = queueQ.data?.pages[0]?.total ?? null;

  const returnTo = currentWorkbenchReturnTo(location);

  return (
    <div className="flex flex-col gap-6">
      <section aria-label="项目预标与导入作业队列" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">异步作业队列</h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              （共 {totalJobs} 条）
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={searchInputId} className="sr-only">
              搜索作业提示词或模型
            </label>
            <input
              id={searchInputId}
              type="search"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索提示词或批次…"
              className="h-(--sc-ctrl-h-sm) w-48 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
            />
            <SegmentedControl
              aria-label="作业状态筛选"
              value={statusTab}
              onValueChange={(v) => setStatusTab((v as JobStatusTab) || "all")}
            >
              <SegmentedControlItem value="all" className="h-(--sc-ctrl-h-sm)">
                全部
              </SegmentedControlItem>
              <SegmentedControlItem value="active" className="h-(--sc-ctrl-h-sm)">
                运行中
              </SegmentedControlItem>
              <SegmentedControlItem value="completed" className="h-(--sc-ctrl-h-sm)">
                已完成
              </SegmentedControlItem>
              <SegmentedControlItem value="failed" className="h-(--sc-ctrl-h-sm)">
                失败
              </SegmentedControlItem>
            </SegmentedControl>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="刷新作业队列"
              onClick={() => void jobsQ.refetch()}
            >
              <Icon name="refresh" size={12} />
              刷新
            </Button>
          </div>
        </div>

        {jobsQ.isLoading ? (
          <div className="py-6 text-center text-sm text-muted-foreground" role="status">
            正在加载项目作业记录…
          </div>
        ) : jobs.length === 0 ? (
          <div className="rounded-md border border-border bg-muted/20 p-(--sc-pad-panel) text-center text-sm text-muted-foreground">
            当前筛选条件下暂无预标或预测导入作业。
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="border-b border-border bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">类型</th>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">目标范围</th>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">模型 / 提示词 / 错误</th>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">状态</th>
                  <th className="w-36 px-(--sc-pad-box-x) py-2 font-medium">进度</th>
                  <th className="px-(--sc-pad-box-x) py-2 text-right font-medium">题数 / 失败</th>
                  <th className="px-(--sc-pad-box-x) py-2 text-right font-medium">耗时 / 开始</th>
                  <th className="px-(--sc-pad-box-x) py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {jobs.map((job) => {
                  const batchId = payloadString(job.payload, "batch_id");
                  const taskId = payloadString(job.payload, "task_id");
                  const scopeLabel =
                    job.kind === "prediction_retry"
                      ? (payloadString(job.payload, "task_display_id") ?? "单题重试")
                      : job.kind === "predictions_import"
                        ? (payloadString(job.payload, "file_name") ?? "外部文件导入")
                        : (payloadString(job.payload, "batch_display_id") ??
                          (batchId ? batchId.slice(0, 8) : "指定任务集"));
                  const modelLabel =
                    payloadString(job.payload, "model_label") ??
                    payloadString(job.payload, "model_id") ??
                    payloadString(job.payload, "output_mode");
                  const promptText = payloadString(job.payload, "prompt");
                  const stagesArr = Array.isArray(job.payload.pipeline_stages)
                    ? job.payload.pipeline_stages
                    : null;
                  const totalTasks =
                    job.kind === "prediction_retry"
                      ? 1
                      : (payloadNumber(job.payload, "total_tasks") ??
                        payloadNumber(job.result, "imported_tasks") ??
                        0);
                  const isTerminal =
                    job.status === "completed" ||
                    job.status === "failed" ||
                    job.status === "cancelled";
                  const failedCount = isTerminal
                    ? (payloadNumber(job.result, "failed_count") ?? 0)
                    : 0;
                  const durationMs = isTerminal ? payloadNumber(job.result, "duration_ms") : null;
                  const canCancel =
                    job.kind === "batch_predict" &&
                    (job.status === "pending" || job.status === "running");
                  const canRetryFailed =
                    job.kind === "batch_predict" &&
                    isTerminal &&
                    (failedCount > 0 || job.status === "failed");

                  return (
                    <tr key={job.id} className="hover:bg-muted/30">
                      <td className="px-(--sc-pad-box-x) py-2">
                        <Badge variant="outline">{KIND_LABELS[job.kind] ?? job.kind}</Badge>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-xs text-foreground tabular-nums">
                        {scopeLabel}
                      </td>
                      <td className="max-w-72 px-(--sc-pad-box-x) py-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {modelLabel && (
                            <span className="font-medium text-foreground">{modelLabel}</span>
                          )}
                          {stagesArr && stagesArr.length > 1 && (
                            <Badge variant="ai">{stagesArr.length} 阶段</Badge>
                          )}
                          {promptText && (
                            <span className="truncate text-muted-foreground" title={promptText}>
                              {promptText}
                            </span>
                          )}
                        </div>
                        {job.error_message && (
                          <div className="mt-0.5 text-status-danger">
                            <CopyableError message={job.error_message} truncate />
                          </div>
                        )}
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2">
                        <JobStatusBadge status={job.status} />
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2">
                        <div className="flex items-center gap-2 tabular-nums text-xs">
                          <ProgressBar value={job.progress_pct} />
                          <span className="w-9 text-right text-muted-foreground">
                            {job.progress_pct}%
                          </span>
                        </div>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-right text-xs tabular-nums">
                        <span>{totalTasks} 题</span>
                        {failedCount > 0 && (
                          <span className="ml-1.5 font-medium text-status-danger">
                            · {failedCount} 失败
                          </span>
                        )}
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-right text-xs text-muted-foreground tabular-nums">
                        <div>{formatDuration(durationMs)}</div>
                        <div>{formatRelative(job.started_at ?? job.created_at)}</div>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          {canCancel && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={busyJobId === job.id}
                              aria-label={`取消作业 ${scopeLabel}`}
                              onClick={() => {
                                setBusyJobId(job.id);
                                cancelMut.mutate(job.id);
                              }}
                            >
                              取消
                            </Button>
                          )}
                          {canRetryFailed && (
                            <Button
                              type="button"
                              size="xs"
                              variant="default"
                              disabled={busyJobId === job.id}
                              aria-label={`重试作业 ${scopeLabel} 的失败任务`}
                              onClick={() => {
                                setBusyJobId(job.id);
                                retryJobMut.mutate(job.id);
                              }}
                            >
                              重试失败
                            </Button>
                          )}
                          {(batchId || taskId) && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              aria-label={`去工作台查看 ${scopeLabel}`}
                              onClick={() =>
                                navigate(
                                  buildWorkbenchUrl(projectId, {
                                    batchId,
                                    taskId,
                                    returnTo,
                                  }),
                                )
                              }
                            >
                              工作台
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            aria-label={`查看作业 ${scopeLabel} 详情`}
                            onClick={() => setSelectedJobId(job.id)}
                          >
                            详情
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {jobsQ.hasNextPage && (
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={jobsQ.isFetchingNextPage}
              onClick={() => void jobsQ.fetchNextPage()}
            >
              {jobsQ.isFetchingNextPage ? "加载中…" : "加载更早作业"}
            </Button>
          </div>
        )}
      </section>

      {dataType === "video" && (
        <section
          aria-label="视频跨帧追踪作业历史"
          className="flex flex-col gap-3 border-t border-border pt-5"
        >
          <h2 className="text-sm font-semibold text-foreground">视频序列追踪作业</h2>
          <div className="min-h-64">
            <VideoTrackerJobsPanel projectId={projectId} />
          </div>
        </section>
      )}

      <div className="border-t border-border pt-5">
        <HistoryTable
          items={projectQueue}
          total={projectQueueTotal}
          isLoading={queueQ.isLoading}
          hasNextPage={Boolean(queueQ.hasNextPage)}
          isFetchingNextPage={queueQ.isFetchingNextPage}
          isFetchNextPageError={queueQ.isFetchNextPageError}
          onFetchNextPage={() => {
            if (queueQ.hasNextPage && !queueQ.isFetchingNextPage) {
              void queueQ.fetchNextPage();
            }
          }}
          resetKey={projectId}
          onRetryBatch={(batchId) => onOpenFailuresTab(batchId)}
          headerActions={
            <Button type="button" size="sm" variant="ghost" onClick={() => setPurgeOpen(true)}>
              <Icon name="trash" size={12} />
              按来源清理预测
            </Button>
          }
        />
      </div>

      {selectedJobId && (
        <AsyncJobDetailModal
          key={selectedJobId}
          jobId={selectedJobId}
          onClose={() => setSelectedJobId(null)}
          onRetryQueued={(queued) => {
            pushToast({ kind: "success", msg: `已排队重试 ${queued} 条失败项` });
            void queryClient.invalidateQueries({ queryKey: ["project-preannotate-jobs"] });
            void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
            void queryClient.invalidateQueries({ queryKey: ["admin", "failed-predictions"] });
          }}
        />
      )}

      <PredictionPurgeModal
        open={purgeOpen}
        projectId={projectId}
        onClose={() => setPurgeOpen(false)}
        onComplete={() => {
          void queueQ.refetch();
          void queryClient.invalidateQueries({ queryKey: ["admin", "preannotate-queue"] });
          void queryClient.invalidateQueries({ queryKey: ["preannotate-scope-tasks"] });
        }}
      />
    </div>
  );
}
