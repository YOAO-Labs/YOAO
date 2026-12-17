import { useEffect, useId, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { asyncJobsApi } from "@/api/asyncJobs";
import { failedPredictionsApi, type FailedPredictionItem } from "@/api/failed-predictions";
import { projectsApi } from "@/api/projects";
import { PredictionImportWizard } from "@/components/predictions/PredictionImportWizard";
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
  const sec = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day} 天前`;
  return d.toLocaleDateString("zh-CN");
}

const MODALITY_LABELS: Record<string, string> = {
  image: "图像",
  video: "视频",
  lidar: "3D 点云",
  point_cloud: "3D 点云",
};

export default function GlobalFailuresImportPage() {
  const projectFilterId = useId();
  const searchInputId = useId();
  const importProjectSelectId = useId();
  const importProjectHintId = useId();

  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const userId = useAuthStore((s) => s.user?.id ?? null);

  const selectedProjectFilter = searchParams.get("project_id") ?? "";
  const focusBatchId = searchParams.get("batch");

  const [includeDismissed, setIncludeDismissed] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busyBulk, setBusyBulk] = useState(false);

  const [importProjectId, setImportProjectId] = useState("");
  const [importOpen, setImportOpen] = useState(false);

  const projectsQ = useQuery({
    queryKey: ["projects", "global-failures-import", userId],
    queryFn: ({ signal }) => projectsApi.list({}, { signal }),
    staleTime: 60_000,
  });

  const projects = useMemo(() => projectsQ.data ?? [], [projectsQ.data]);

  useEffect(() => {
    if (projects.length === 0) return;
    if (!importProjectId || !projects.some((p) => p.id === importProjectId)) {
      const preferred =
        (selectedProjectFilter && projects.find((p) => p.id === selectedProjectFilter)?.id) ||
        projects[0].id;
      setImportProjectId(preferred);
    }
  }, [projects, importProjectId, selectedProjectFilter]);

  const setProjectFilter = (nextProjectId: string) => {
    setSelectedIds(new Set());
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (nextProjectId) next.set("project_id", nextProjectId);
        else next.delete("project_id");
        return next;
      },
      { replace: true },
    );
  };

  const clearFocusBatch = () => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("batch");
        return next;
      },
      { replace: true },
    );
  };

  const failedQ = useInfiniteQuery({
    queryKey: ["admin", "failed-predictions", "global-page", userId, includeDismissed],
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

  const allFailedItems = useMemo<FailedPredictionItem[]>(() => {
    const seen = new Set<string>();
    const out: FailedPredictionItem[] = [];
    for (const page of failedQ.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [failedQ.data?.pages]);

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allFailedItems.filter((item) => {
      if (selectedProjectFilter && item.project_id !== selectedProjectFilter) return false;
      if (!q) return true;
      return (
        (item.project_name ?? "").toLowerCase().includes(q) ||
        (item.task_display_id ?? "").toLowerCase().includes(q) ||
        item.error_type.toLowerCase().includes(q) ||
        item.message.toLowerCase().includes(q) ||
        (item.backend_name ?? "").toLowerCase().includes(q) ||
        (item.model_version ?? "").toLowerCase().includes(q)
      );
    });
  }, [allFailedItems, selectedProjectFilter, keyword]);

  const batchJobsQ = useQuery({
    queryKey: ["global-batch-jobs-for-retry", userId, focusBatchId],
    queryFn: ({ signal }) =>
      asyncJobsApi.list(
        {
          kind: ["batch_predict"],
          limit: 50,
        },
        { signal },
      ),
    enabled: Boolean(focusBatchId),
    staleTime: 15_000,
  });

  const matchingFailedBatchJob = useMemo(() => {
    if (!focusBatchId) return null;
    for (const job of batchJobsQ.data?.items ?? []) {
      if (job.payload?.batch_id !== focusBatchId) continue;
      const failedIds = job.result?.failed_prediction_ids;
      const hasRetryable =
        Array.isArray(failedIds) && failedIds.some((id) => typeof id === "string" && id.length > 0);
      if (hasRetryable) return job;
    }
    return null;
  }, [focusBatchId, batchJobsQ.data]);

  const importJobsQ = useQuery({
    queryKey: ["global-import-jobs", userId],
    queryFn: ({ signal }) =>
      asyncJobsApi.list(
        {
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
    void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
    void queryClient.invalidateQueries({ queryKey: ["global-import-jobs"] });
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

  const hasAnyFilter = Boolean(selectedProjectFilter || keyword.trim() || includeDismissed);
  const clearFilters = () => {
    setKeyword("");
    setIncludeDismissed(false);
    setProjectFilter("");
  };

  const returnTo = currentWorkbenchReturnTo(location);
  const importJobs = importJobsQ.data?.items ?? [];
  const selectedImportProject = projects.find((p) => p.id === importProjectId) ?? null;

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
            <Button type="button" size="xs" variant="ghost" onClick={clearFocusBatch}>
              清除批次聚焦
            </Button>
          </div>
        </div>
      )}

      <section aria-label="跨项目预标失败诊断与重试" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">跨项目失败预测台账</h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              （匹配 {filteredItems.length} / 已加载 {allFailedItems.length} 条）
            </span>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1">
              <label
                htmlFor={projectFilterId}
                className="text-xs font-medium text-muted-foreground"
              >
                所属项目
              </label>
              <select
                id={projectFilterId}
                value={selectedProjectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
                className="h-(--sc-ctrl-h-sm) min-w-44 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground"
              >
                <option value="">全部项目</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={searchInputId} className="text-xs font-medium text-muted-foreground">
                检索失败记录
              </label>
              <input
                id={searchInputId}
                type="search"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="例如 T-12、Timeout…"
                className="h-(--sc-ctrl-h-sm) w-52 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <label className="inline-flex h-(--sc-ctrl-h-sm) cursor-pointer items-center gap-1.5 text-xs text-foreground">
              <SelectionCheckbox
                checked={includeDismissed}
                onChange={() => setIncludeDismissed((v) => !v)}
                aria-label="包含已忽略的失败记录"
              />
              <span>包含已忽略</span>
            </label>

            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={failedQ.isFetching}
              onClick={() => void failedQ.refetch()}
            >
              <Icon
                name="refresh"
                size={12}
                className={
                  failedQ.isFetching ? "animate-spin motion-reduce:animate-none" : undefined
                }
              />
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
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/20 p-(--sc-pad-panel)"
          >
            <div>
              <p className="text-sm font-medium text-foreground">无法读取全局失败预测台账</p>
              <p className="mt-1 text-xs text-muted-foreground">
                当前账号可能无全局失败台账权限或网络暂时异常，你也可进入具体项目的「队列与历史」页签重试对应批次作业。
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={failedQ.isFetching}
              onClick={() => void failedQ.refetch()}
            >
              重新加载
            </Button>
          </div>
        ) : filteredItems.length === 0 ? (
          hasAnyFilter && allFailedItems.length > 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-md border border-border bg-muted/20 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
              <p className="text-sm font-medium text-foreground">
                当前筛选条件下没有匹配的失败记录
              </p>
              <p className="text-xs text-muted-foreground">可清除项目或关键词筛选查看全部记录。</p>
              <Button type="button" size="sm" variant="default" onClick={clearFilters}>
                清除筛选
              </Button>
            </div>
          ) : (
            <div className="rounded-md border border-border bg-muted/20 p-(--sc-pad-panel) text-center text-sm text-muted-foreground">
              当前平台暂无未处理的单题预标失败记录。
            </div>
          )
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
                  <th className="w-40 px-(--sc-pad-box-x) py-2 font-medium">项目</th>
                  <th className="w-24 px-(--sc-pad-box-x) py-2 font-medium">任务编号</th>
                  <th className="w-36 px-(--sc-pad-box-x) py-2 font-medium">模型服务</th>
                  <th className="w-32 px-(--sc-pad-box-x) py-2 font-medium">错误类型</th>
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
                        <Link
                          to={`/projects/${encodeURIComponent(item.project_id)}/preannotate/failures`}
                          className="font-medium text-foreground underline-offset-2 hover:underline"
                        >
                          {item.project_name ?? item.project_id.slice(0, 8)}
                        </Link>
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
                      <td className="max-w-80 px-(--sc-pad-box-x) py-2 text-xs">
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
                                  buildWorkbenchUrl(item.project_id, {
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
        aria-label="跨项目外部预测离线导入"
        className="flex flex-col gap-4 border-t border-border pt-5"
      >
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-semibold text-foreground">外部预测离线导入</h2>
            <p className="text-xs text-muted-foreground">
              选择任意图像、视频或 3D 点云项目，将离线推理产出的 COCO JSON 或 YOAO 原生预测 JSON
              对齐写入待审预测层，不会覆盖人工已采纳标注。
            </p>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor={importProjectSelectId} className="text-xs font-medium text-foreground">
              目标导入项目
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <select
                id={importProjectSelectId}
                aria-describedby={selectedImportProject ? importProjectHintId : undefined}
                value={importProjectId}
                onChange={(e) => setImportProjectId(e.target.value)}
                disabled={projects.length === 0}
                className="h-(--sc-ctrl-h-sm) min-w-56 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground"
              >
                {projects.length === 0 ? (
                  <option value="" disabled hidden>
                    暂无可用项目
                  </option>
                ) : (
                  projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))
                )}
              </select>

              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={!importProjectId}
                onClick={() => setImportOpen(true)}
              >
                <Icon name="upload" size={12} />
                导入外部预测文件
              </Button>
            </div>
            {selectedImportProject && (
              <span id={importProjectHintId} className="text-xs text-muted-foreground">
                项目模态：
                {MODALITY_LABELS[selectedImportProject.data_type ?? "image"] ??
                  selectedImportProject.data_type ??
                  "图像"}
                {selectedImportProject.display_id ? ` · ${selectedImportProject.display_id}` : ""}
              </span>
            )}
          </div>
        </div>

        {importJobs.length > 0 && (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="border-b border-border bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">项目</th>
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
                      <td className="px-(--sc-pad-box-x) py-2 text-xs">
                        {job.project_id ? (
                          <Link
                            to={`/projects/${encodeURIComponent(job.project_id)}/preannotate/failures`}
                            className="font-medium text-foreground underline-offset-2 hover:underline"
                          >
                            {job.project_name ?? job.project_id.slice(0, 8)}
                          </Link>
                        ) : (
                          <span>{job.project_name ?? "—"}</span>
                        )}
                      </td>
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

      {importProjectId && (
        <PredictionImportWizard
          open={importOpen}
          onClose={() => setImportOpen(false)}
          projectId={importProjectId}
          onComplete={() => {
            invalidateFailureCaches();
            void queryClient.invalidateQueries({ queryKey: ["admin", "preannotate-queue"] });
          }}
        />
      )}
    </div>
  );
}
