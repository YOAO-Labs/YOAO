import { useId, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { asyncJobsApi } from "@/api/asyncJobs";
import { failedPredictionsApi, type FailedPredictionItem } from "@/api/failed-predictions";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { SelectionCheckbox } from "@/components/ui/SelectionBar";
import { useToastStore } from "@/components/ui/Toast";
import { useAuthStore } from "@/stores/authStore";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";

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

interface ProjectFailuresImportTabProps {
  projectId: string;
  dataType: string;
  focusBatchId?: string | null;
  onClearFocusBatch?: () => void;
  onOpenImportWizard: () => void;
}

export function ProjectFailuresImportTab({
  projectId,
  dataType,
  focusBatchId,
  onClearFocusBatch,
  onOpenImportWizard,
}: ProjectFailuresImportTabProps) {
  const searchInputId = useId();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const userId = useAuthStore((s) => s.user?.id ?? null);

  const [includeDismissed, setIncludeDismissed] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busyBulk, setBusyBulk] = useState(false);

  const failedQ = useInfiniteQuery({
    queryKey: ["admin", "failed-predictions", userId, includeDismissed],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      failedPredictionsApi.list(
        {
          limit: 200,
          cursor: pageParam ?? undefined,
          include_total: true,
          include_dismissed: includeDismissed,
        },
        signal,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    staleTime: 15_000,
    retry: false,
  });

  const projectFailedItems = useMemo<FailedPredictionItem[]>(() => {
    const seen = new Set<string>();
    const out: FailedPredictionItem[] = [];
    for (const page of failedQ.data?.pages ?? []) {
      for (const item of page.items) {
        if (item.project_id !== projectId || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [failedQ.data?.pages, projectId]);

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return projectFailedItems;
    return projectFailedItems.filter(
      (item) =>
        (item.task_display_id ?? "").toLowerCase().includes(q) ||
        item.error_type.toLowerCase().includes(q) ||
        item.message.toLowerCase().includes(q) ||
        (item.backend_name ?? "").toLowerCase().includes(q) ||
        (item.model_version ?? "").toLowerCase().includes(q),
    );
  }, [projectFailedItems, keyword]);

  const batchJobsQ = useQuery({
    queryKey: ["project-batch-jobs-for-retry", userId, projectId],
    queryFn: ({ signal }) =>
      asyncJobsApi.list(
        {
          project_id: projectId,
          kind: ["batch_predict"],
          limit: 30,
        },
        { signal },
      ),
    enabled: !!focusBatchId,
    staleTime: 15_000,
  });

  const matchingFailedBatchJob = useMemo(() => {
    if (!focusBatchId) return null;
    for (const job of batchJobsQ.data?.items ?? []) {
      if (job.payload?.batch_id !== focusBatchId) continue;
      const failedCount =
        typeof job.result?.failed_count === "number" ? job.result.failed_count : 0;
      if (job.status === "failed" || (job.status === "completed" && failedCount > 0)) {
        return job;
      }
    }
    return null;
  }, [focusBatchId, batchJobsQ.data]);

  const importJobsQ = useQuery({
    queryKey: ["project-import-jobs", userId, projectId],
    queryFn: ({ signal }) =>
      asyncJobsApi.list(
        {
          project_id: projectId,
          kind: ["predictions_import"],
          limit: 10,
          include_total: true,
        },
        { signal },
      ),
    staleTime: 15_000,
    refetchInterval: (query) => {
      const hasActive = query.state.data?.items.some(
        (j) => j.status === "pending" || j.status === "running",
      );
      return hasActive ? 3_000 : false;
    },
  });

  const invalidateFailureCaches = () => {
    void queryClient.invalidateQueries({ queryKey: ["admin", "failed-predictions"] });
    void queryClient.invalidateQueries({ queryKey: ["project-preannotate-jobs"] });
    void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
  };

  const retryOneMut = useMutation({
    mutationFn: (failedId: string) => failedPredictionsApi.retry(failedId),
    onSuccess: () => {
      pushToast({ msg: "已入队重试该任务预测", kind: "success" });
      invalidateFailureCaches();
    },
    onError: (err) =>
      pushToast({ msg: "重试失败预测出错", sub: (err as Error).message, kind: "error" }),
  });

  const dismissOneMut = useMutation({
    mutationFn: (failedId: string) => failedPredictionsApi.dismiss(failedId),
    onSuccess: () => {
      pushToast({ msg: "已忽略该失败记录", kind: "success" });
      invalidateFailureCaches();
    },
    onError: (err) =>
      pushToast({ msg: "忽略失败记录出错", sub: (err as Error).message, kind: "error" }),
  });

  const restoreOneMut = useMutation({
    mutationFn: (failedId: string) => failedPredictionsApi.restore(failedId),
    onSuccess: () => {
      pushToast({ msg: "已恢复该失败记录", kind: "success" });
      invalidateFailureCaches();
    },
    onError: (err) =>
      pushToast({ msg: "恢复失败记录出错", sub: (err as Error).message, kind: "error" }),
  });

  const retryBatchJobMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.retryFailed(jobId),
    onSuccess: (res) => {
      pushToast({
        msg: `已排队重试该批次 ${res.queued} 条失败任务`,
        sub: res.skipped > 0 ? `跳过 ${res.skipped} 条已非待处理任务` : undefined,
        kind: "success",
      });
      invalidateFailureCaches();
    },
    onError: (err) =>
      pushToast({ msg: "重试批次失败项出错", sub: (err as Error).message, kind: "error" }),
  });

  const activeItems = useMemo(() => filteredItems.filter((i) => !i.dismissed_at), [filteredItems]);
  const allActiveSelected =
    activeItems.length > 0 && activeItems.every((i) => selectedIds.has(i.id));
  const someActiveSelected = activeItems.some((i) => selectedIds.has(i.id));

  const toggleSelectAll = () => {
    if (allActiveSelected) {
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds(new Set(activeItems.map((i) => i.id)));
  };

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const runBulkAction = async (kind: "retry" | "dismiss") => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBusyBulk(true);
    let ok = 0;
    let fail = 0;
    try {
      for (const id of ids) {
        try {
          if (kind === "retry") await failedPredictionsApi.retry(id);
          else await failedPredictionsApi.dismiss(id);
          ok += 1;
        } catch {
          fail += 1;
        }
      }
      pushToast({
        msg: kind === "retry" ? `已批量重试 ${ok} 条记录` : `已批量忽略 ${ok} 条记录`,
        sub: fail > 0 ? `${fail} 条操作失败` : undefined,
        kind: fail > 0 ? "warning" : "success",
      });
      setSelectedIds(new Set());
      invalidateFailureCaches();
    } finally {
      setBusyBulk(false);
    }
  };

  const returnTo = currentWorkbenchReturnTo(location);
  const importJobs = importJobsQ.data?.items ?? [];

  return (
    <div className="flex flex-col gap-6">
      {focusBatchId && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-status-caution bg-status-caution-soft p-(--sc-pad-box) text-xs"
        >
          <div className="flex items-center gap-2 text-status-caution">
            <Icon name="warning" size={14} />
            <span>
              已定位至批次 <span className="font-mono">{focusBatchId.slice(0, 8)}</span>{" "}
              的预标失败排查视图。
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {matchingFailedBatchJob && (
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={retryBatchJobMut.isPending}
                onClick={() => retryBatchJobMut.mutate(matchingFailedBatchJob.id)}
              >
                <Icon name="refresh" size={12} />
                一键重跑该批次失败任务
              </Button>
            )}
            {onClearFocusBatch && (
              <Button type="button" size="xs" variant="ghost" onClick={onClearFocusBatch}>
                清除批次聚焦
              </Button>
            )}
          </div>
        </div>
      )}

      <section aria-label="预标失败诊断与单题重试" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">失败预测记录与重试</h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              （当前项目 {projectFailedItems.length} 条）
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label htmlFor={searchInputId} className="sr-only">
              搜索失败任务或错误类型
            </label>
            <input
              id={searchInputId}
              type="search"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索题号、错误类型或原因…"
              className="h-(--sc-ctrl-h-sm) w-56 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
            />
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
              <SelectionCheckbox
                checked={includeDismissed}
                onChange={() => setIncludeDismissed((v) => !v)}
                aria-label="包含已忽略的失败记录"
              />
              <span>包含已忽略</span>
            </label>
            <Button type="button" size="sm" variant="ghost" onClick={() => void failedQ.refetch()}>
              <Icon name="refresh" size={12} />
              刷新
            </Button>
          </div>
        </div>

        {selectedIds.size > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-accent/40 px-(--sc-pad-box-x) py-2 text-xs">
            <span className="font-medium text-foreground tabular-nums">
              已选 {selectedIds.size} 条失败记录
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={busyBulk}
                onClick={() => void runBulkAction("retry")}
              >
                批量重试 ({selectedIds.size})
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={busyBulk}
                onClick={() => void runBulkAction("dismiss")}
              >
                批量忽略 ({selectedIds.size})
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busyBulk}
                onClick={() => setSelectedIds(new Set())}
              >
                取消选择
              </Button>
            </div>
          </div>
        )}

        {failedQ.isLoading ? (
          <div className="py-6 text-center text-sm text-muted-foreground" role="status">
            正在加载失败预测记录…
          </div>
        ) : failedQ.isError ? (
          <div className="rounded-md border border-border bg-muted/20 p-(--sc-pad-panel) text-sm text-muted-foreground">
            当前账号暂无全局失败台账读取权限，可在「队列与历史」标签页中对包含失败项的预标作业直接点击「重试失败」。
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="rounded-md border border-border bg-muted/20 p-(--sc-pad-panel) text-center text-sm text-muted-foreground">
            当前项目暂无未处理的预标失败记录。
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="border-b border-border bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th className="w-10 px-(--sc-pad-box-x) py-2">
                    <SelectionCheckbox
                      checked={allActiveSelected}
                      indeterminate={someActiveSelected && !allActiveSelected}
                      disabled={activeItems.length === 0}
                      onChange={toggleSelectAll}
                      aria-label="全选当前失败记录"
                    />
                  </th>
                  <th className="w-24 px-(--sc-pad-box-x) py-2 font-medium">任务编号</th>
                  <th className="w-40 px-(--sc-pad-box-x) py-2 font-medium">模型服务</th>
                  <th className="w-36 px-(--sc-pad-box-x) py-2 font-medium">错误类型</th>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">错误详情</th>
                  <th className="w-28 px-(--sc-pad-box-x) py-2 text-right font-medium">
                    重试 / 时间
                  </th>
                  <th className="w-44 px-(--sc-pad-box-x) py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredItems.map((item) => {
                  const dismissed = Boolean(item.dismissed_at);
                  const checked = selectedIds.has(item.id);
                  return (
                    <tr
                      key={item.id}
                      className={
                        dismissed ? "bg-muted/20 text-muted-foreground" : "hover:bg-muted/30"
                      }
                    >
                      <td className="px-(--sc-pad-box-x) py-2">
                        <SelectionCheckbox
                          checked={checked}
                          disabled={dismissed}
                          onChange={() => toggleOne(item.id)}
                          aria-label={`选择失败记录 ${item.task_display_id ?? item.id.slice(0, 8)}`}
                        />
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-xs">
                        {item.task_display_id ? (
                          <span className="font-mono">{item.task_display_id}</span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-xs">
                        <div className="font-medium text-foreground">
                          {item.backend_name ?? "未知服务"}
                        </div>
                        {item.model_version && (
                          <div className="text-muted-foreground">{item.model_version}</div>
                        )}
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2">
                        <Badge variant={dismissed ? "outline" : "danger"}>{item.error_type}</Badge>
                      </td>
                      <td className="max-w-96 px-(--sc-pad-box-x) py-2 text-xs">
                        <CopyableError message={item.message} truncate />
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-right text-xs text-muted-foreground tabular-nums">
                        <div>已重试 {item.retry_count} 次</div>
                        <div>{formatRelative(item.last_retry_at ?? item.created_at)}</div>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          {!dismissed ? (
                            <>
                              <Button
                                type="button"
                                size="xs"
                                variant="default"
                                disabled={retryOneMut.isPending}
                                aria-label={`重试任务 ${item.task_display_id ?? ""} 的失败预测`}
                                onClick={() => retryOneMut.mutate(item.id)}
                              >
                                重试
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={dismissOneMut.isPending}
                                aria-label={`忽略任务 ${item.task_display_id ?? ""} 的失败记录`}
                                onClick={() => dismissOneMut.mutate(item.id)}
                              >
                                忽略
                              </Button>
                            </>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={restoreOneMut.isPending}
                              aria-label={`恢复任务 ${item.task_display_id ?? ""} 的失败记录`}
                              onClick={() => restoreOneMut.mutate(item.id)}
                            >
                              恢复
                            </Button>
                          )}
                          {item.task_id && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              aria-label={`去工作台打开任务 ${item.task_display_id ?? ""}`}
                              onClick={() =>
                                navigate(
                                  buildWorkbenchUrl(projectId, {
                                    taskId: item.task_id,
                                    returnTo,
                                  }),
                                )
                              }
                            >
                              工作台
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {failedQ.hasNextPage && (
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={failedQ.isFetchingNextPage}
              onClick={() => void failedQ.fetchNextPage()}
            >
              {failedQ.isFetchingNextPage ? "扫描更多记录…" : "扫描更早失败记录"}
            </Button>
          </div>
        )}
      </section>

      <section
        aria-label="外部模型预测文件导入"
        className="flex flex-col gap-3 border-t border-border pt-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-semibold text-foreground">外部预测离线导入</h2>
            <p className="text-xs text-muted-foreground">
              {dataType === "lidar" || dataType === "point_cloud"
                ? "支持将离线 3D 点云检测框及多相机融合 2D 预测以 YOAO 原生 JSON 导入当前项目，直接进入人工审阅与质检流转。"
                : "支持上传 COCO JSON 或 YOAO 原生预测 JSON，按文件名或任务 ID 对齐写入预测层，不会覆盖人工已采纳标注。"}
            </p>
          </div>
          <Button type="button" size="sm" variant="primary" onClick={onOpenImportWizard}>
            <Icon name="upload" size={12} />
            导入外部预测文件
          </Button>
        </div>

        {importJobs.length > 0 && (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="border-b border-border bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">导入作业</th>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">状态</th>
                  <th className="w-36 px-(--sc-pad-box-x) py-2 font-medium">进度</th>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">结果摘要 / 错误</th>
                  <th className="px-(--sc-pad-box-x) py-2 text-right font-medium">创建时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {importJobs.map((job) => {
                  const fileName =
                    typeof job.payload?.file_name === "string"
                      ? job.payload.file_name
                      : `导入 #${job.id.slice(0, 8)}`;
                  const importedCount =
                    typeof job.result?.imported_predictions === "number"
                      ? job.result.imported_predictions
                      : typeof job.result?.created === "number"
                        ? job.result.created
                        : null;
                  return (
                    <tr key={job.id}>
                      <td className="px-(--sc-pad-box-x) py-2 text-xs font-medium text-foreground">
                        {fileName}
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2">
                        <Badge
                          variant={
                            job.status === "completed"
                              ? "success"
                              : job.status === "failed"
                                ? "danger"
                                : job.status === "running"
                                  ? "ai"
                                  : "outline"
                          }
                        >
                          {job.status === "completed"
                            ? "已完成"
                            : job.status === "failed"
                              ? "失败"
                              : job.status === "running"
                                ? "导入中"
                                : "排队中"}
                        </Badge>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2">
                        <div className="flex items-center gap-2 text-xs tabular-nums">
                          <ProgressBar value={job.progress_pct} />
                          <span>{job.progress_pct}%</span>
                        </div>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-xs text-muted-foreground tabular-nums">
                        {job.error_message ? (
                          <span className="text-status-danger">
                            <CopyableError message={job.error_message} truncate />
                          </span>
                        ) : importedCount != null ? (
                          <span>已导入 {importedCount} 条预测</span>
                        ) : (
                          <span>—</span>
                        )}
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-right text-xs text-muted-foreground tabular-nums">
                        {formatRelative(job.created_at)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
