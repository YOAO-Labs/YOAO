import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { asyncJobsApi } from "@/api/asyncJobs";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import { formatDateTimeZh, type BadgeStatusVariant } from "@/pages/Datasets/datasetPresentation";
import { cachePolicyLabels, type CachePolicy } from "@/utils/cachePolicy";
import { DirectorySourceChanges } from "./DirectorySourceChanges";

const statusLabels: Record<string, { label: string; variant: BadgeStatusVariant }> = {
  pending: { label: "等待执行", variant: "warning" },
  running: { label: "进行中", variant: "warning" },
  completed: { label: "已完成", variant: "success" },
  failed: { label: "已中断", variant: "danger" },
  cancelled: { label: "已取消", variant: "default" },
  ready: { label: "已核验，待登记", variant: "accent" },
  registered: { label: "本轮已登记", variant: "success" },
  unchanged: { label: "已登记，内容相同", variant: "outline" },
  error: { label: "异常", variant: "danger" },
};
const errorLabels: Record<string, string> = {
  invalid_image: "图片损坏或无法解码",
  image_format_unsupported: "不支持的图片格式",
  invalid_video: "视频文件损坏或缺少有效视频流",
  video_format_unsupported: "不支持的视频容器格式",
  video_codec_unsupported: "视频编码无可用播放路径，入库前已拒绝",
  video_probe_failed: "视频元信息探测失败",
  invalid_point_cloud: "点云文件头或数据长度无效",
  point_cloud_format_unsupported: "不支持的点云格式（LAZ 需额外解码插件）",
  point_cloud_layout_required: "BIN 点云缺少明确的字段布局或坐标约定",
  invalid_calibration: "标定文件格式无效",
  dataset_modality_mismatch: "文件类型与当前数据集模态不匹配",
  agent_capability_unsupported: "站点 Agent 版本不支持当前大文件读取预算，请升级 Agent",
  modality_registration_not_enabled: "当前模态的登记入口尚未开放",
  source_changed: "文件已变化，请重新扫描；尚未核验的异常项可修复后重试",
  content_mismatch: "与已核验内容不同，请重新扫描，已有样本保持原身份",
  filesystem_unavailable: "文件暂不可读",
  content_too_large: "文件超过当前模态的读取大小上限",
  image_pixel_budget_exceeded: "图片像素超出限制",
  dataset_busy: "数据集繁忙，可重试",
  snapshot_capacity_exceeded: "读取繁忙，可重试",
  dispatch_unavailable: "等待后台重新派发，可手动继续",
  reference_content_changed: "内容或身份观测已变化，保留旧样本；本轮不接纳此变化",
};
const bytes = (value: number) =>
  value < 1024
    ? `${value} B`
    : value < 1024 * 1024
      ? `${(value / 1024).toFixed(2)} KiB`
      : `${(value / (1024 * 1024)).toFixed(2)} MiB`;

export function DirectoryRegistrationProgress({
  scanId,
  datasetId,
  owner,
  sourceRevision,
  readOnly = false,
  autoPreflightScanId = null,
  enablePeriodicSyncIntent = false,
  scheduleRevision = 0,
  syncTimezone,
}: {
  scanId: string;
  datasetId: string;
  owner: string;
  sourceRevision: number;
  readOnly?: boolean;
  autoPreflightScanId?: string | null;
  enablePeriodicSyncIntent?: boolean;
  scheduleRevision?: number;
  syncTimezone?: string;
}) {
  const client = useQueryClient();
  const capture = useSessionGuard();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const autoPreflightTriggeredRef = useRef<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [changeKind, setChangeKind] = useState("");
  const [enablePeriodicOnConfirm, setEnablePeriodicOnConfirm] = useState(enablePeriodicSyncIntent);

  useEffect(() => {
    setEnablePeriodicOnConfirm(enablePeriodicSyncIntent);
  }, [enablePeriodicSyncIntent, scanId]);

  const registration = useQuery({
    queryKey: ["directory-registration", owner, scanId],
    queryFn: ({ signal }) => api.registration(scanId, signal),
    refetchInterval: (q) =>
      q.state.data && ["pending", "running"].includes(q.state.data.status) ? 1500 : false,
  });
  const run = registration.data;
  const revisionMismatch = !!run && run.source_revision !== sourceRevision;
  const stale = readOnly || revisionMismatch;
  const active = !!run && ["pending", "running"].includes(run.status);

  const entries = useInfiniteQuery({
    queryKey: ["directory-registration-entries", owner, run?.id, errorsOnly],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.registrationEntries(run!.id, pageParam, errorsOnly, signal),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: !!run,
    refetchInterval: active ? 2000 : false,
  });
  const entryItems = useMemo(
    () => entries.data?.pages.flatMap((page) => page.items) ?? [],
    [entries.data?.pages],
  );
  const entryTotal = entries.data?.pages[0]?.total ?? null;
  const entriesScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: entriesSentinelRef,
    handleVisibleRange: handleEntriesVisibleRange,
    triggerNextPage: triggerEntriesNextPage,
  } = useVirtualInfiniteList({
    itemCount: entryItems.length,
    estimateSize: 48,
    hasNextPage: Boolean(entries.hasNextPage),
    isFetchingNextPage: entries.isFetchingNextPage,
    isFetchNextPageError: entries.isFetchNextPageError,
    fetchNextPage: () => entries.fetchNextPage(),
    resetKey: `${run?.id ?? ""}|${errorsOnly}`,
    scrollElementRef: entriesScrollRef,
    enabled: Boolean(run && !entries.isLoading),
  });

  const changes = useInfiniteQuery({
    queryKey: [
      "directory-source-changes",
      owner,
      run?.id,
      run?.generation,
      run?.comparison_complete,
      changeKind,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => api.changes(run!.id, changeKind, pageParam, signal),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: !!run?.comparison_complete,
    refetchInterval: active ? 2000 : false,
  });
  const changeItems = useMemo(
    () => changes.data?.pages.flatMap((page) => page.items) ?? [],
    [changes.data?.pages],
  );
  const changesMeta = changes.data?.pages[0];
  const registeredCount = (run?.counts.registered_count ?? 0) + (run?.counts.unchanged_count ?? 0);

  useEffect(() => {
    if (!autoPreflightScanId || autoPreflightScanId !== scanId) return;
    if (readOnly || stale || busyRef.current) return;
    if (!registration.isSuccess || registration.data !== null) return;
    const dedupKey = `${owner}:${scanId}`;
    if (autoPreflightTriggeredRef.current.has(dedupKey)) return;
    autoPreflightTriggeredRef.current.add(dedupKey);
    void act(() => api.preflight(scanId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    autoPreflightScanId,
    scanId,
    owner,
    readOnly,
    stale,
    registration.isSuccess,
    registration.data,
  ]);

  const hasNonPureAdditionChanges = Object.entries(changesMeta?.counts ?? {}).some(
    ([kind, count]) => kind !== "added" && kind !== "unchanged" && Number(count) > 0,
  );
  const isServerPureAdditions = Boolean(
    run &&
    run.phase === "preflight" &&
    run.status === "completed" &&
    run.comparison_complete &&
    (run.counts.error_count ?? 0) === 0 &&
    changesMeta?.complete &&
    (changesMeta.remaining_added_count ?? 0) > 0 &&
    !hasNonPureAdditionChanges,
  );
  const pureAdditionCount = changesMeta?.remaining_added_count ?? 0;
  const resolvedTz = syncTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const confirmPayload = (scope: "all_safe" | "additions_only") =>
    enablePeriodicOnConfirm
      ? {
          scope,
          enable_periodic_sync: true,
          expected_schedule_revision: scheduleRevision,
          sync_timezone: resolvedTz,
        }
      : { scope };

  useEffect(() => {
    if (!run?.id) return;
    void client.invalidateQueries({ queryKey: ["directory-registration-entries", owner, run.id] });
    void client.invalidateQueries({ queryKey: ["directory-source-changes", owner, run.id] });
  }, [client, owner, run?.id, run?.phase, run?.status, run?.counts]);
  useEffect(() => {
    setReviewed(false);
  }, [run?.phase, run?.status, run?.counts.ready_count, run?.counts.error_count]);
  useEffect(() => {
    if (!run?.id || (!registeredCount && !run.comparison_complete)) return;
    void client.invalidateQueries({ queryKey: ["dataset-items", datasetId] });
    void client.invalidateQueries({ queryKey: ["dataset-item", datasetId] });
    void client.invalidateQueries({ queryKey: ["dataset-workbench", datasetId] });
    void client.invalidateQueries({ queryKey: ["dataset", datasetId] });
    void client.invalidateQueries({ queryKey: ["datasets"] });
    void client.invalidateQueries({ queryKey: ["dataset-scan-entries", owner, scanId] });
  }, [
    registeredCount,
    run?.id,
    run?.generation,
    run?.comparison_complete,
    client,
    datasetId,
    owner,
    scanId,
  ]);

  const act = async (work: () => Promise<unknown>) => {
    if (busyRef.current) return false;
    const current = capture();
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await work();
      return current();
    } catch (e) {
      if (current()) setError(verifiedContentError(e));
      return false;
    } finally {
      try {
        if (current()) {
          await Promise.all([
            client.invalidateQueries({ queryKey: ["directory-registration", owner, scanId] }),
            client.invalidateQueries({ queryKey: ["directory-registration-entries", owner] }),
            client.invalidateQueries({ queryKey: ["dataset-scan-entries", owner] }),
            client.invalidateQueries({ queryKey: ["directory-source-changes", owner] }),
            client.invalidateQueries({ queryKey: ["dataset-items", datasetId] }),
            client.invalidateQueries({ queryKey: ["dataset-item", datasetId] }),
            client.invalidateQueries({ queryKey: ["dataset-workbench", datasetId] }),
            client.invalidateQueries({ queryKey: ["dataset", datasetId] }),
            ...[
              "datasets",
              "tasks",
              "projects",
              "project",
              "project-datasets",
              "project-stats",
              "unclassified-count",
            ].map((key) => client.invalidateQueries({ queryKey: [key] })),
          ]);
        }
      } finally {
        busyRef.current = false;
        if (current()) setBusy(false);
      }
    }
  };

  const runStatusMeta = run
    ? (statusLabels[run.status] ?? { label: run.status, variant: "outline" as const })
    : null;

  return (
    <section
      aria-label="批量预检与登记"
      className="min-w-0 space-y-4 border-t border-border pt-4 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">预检与登记</h3>
          <InfoHint
            kind="help"
            label="查看预检与登记说明"
            content="预检仅核验图片并比较差异，确认后才正式登记样本；关闭页面或取消会保留已提交结果。"
          />
          {run && runStatusMeta && (
            <Badge variant={runStatusMeta.variant} dot>
              {run.phase === "preflight" ? "接入预检" : "正式登记"} · {runStatusMeta.label}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!run && !registration.isPending && !registration.error && (
            <Button
              size="sm"
              disabled={busy || stale}
              onClick={() => void act(() => api.preflight(scanId))}
            >
              运行接入预检
            </Button>
          )}
          {run && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                void registration.refetch();
                void entries.refetch();
                if (run.comparison_complete) void changes.refetch();
              }}
            >
              刷新进度
            </Button>
          )}
          {active && run.async_job_id && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || stale}
              onClick={() => void act(() => asyncJobsApi.cancel(run.async_job_id!))}
            >
              取消当前阶段
            </Button>
          )}
          {run &&
            (["failed", "cancelled"].includes(run.status) ||
              (run.status === "pending" && run.error_code)) && (
              <Button
                size="sm"
                disabled={busy || stale}
                onClick={() => void act(() => api.resumeRegistration(run.id))}
              >
                继续执行
              </Button>
            )}
        </div>
      </div>

      {revisionMismatch && (
        <p
          role="status"
          className="border-s-2 border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
        >
          来源或位置已变更，本轮历史保留。请重新扫描和预检；旧尝试不能继续。
        </p>
      )}
      {readOnly && (
        <p className="text-xs text-muted-foreground">本轮历史仅供查看，不能继续或接纳变更。</p>
      )}
      {registration.isPending && (
        <p role="status" className="text-xs text-muted-foreground">
          正在读取登记进度…
        </p>
      )}

      {run && (
        <>
          <StatStrip className="mb-0 lg:grid-cols-4">
            <StatCard label="已索引" value={run.counts.indexed_count ?? 0} />
            <StatCard label="已核验待登记" value={run.counts.ready_count ?? 0} />
            <StatCard label="本轮登记与保留" value={registeredCount} />
            <StatCard label="异常" value={run.counts.error_count ?? 0} />
          </StatStrip>

          <details>
            <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
              详细统计与体量估算
            </summary>
            <dl className="mt-3 grid grid-cols-2 gap-3 border-t border-border pt-3 text-xs sm:grid-cols-4">
              {[
                ["待核验", String(run.counts.pending_count ?? 0)],
                ["原已登记路径", String(run.counts.existing_count ?? 0)],
                ["预计新增", String(run.counts.estimated_new_count ?? 0)],
                ["扫描排除", String(run.counts.skipped_count ?? 0)],
                ["扫描观测体量", bytes(run.counts.indexed_bytes ?? 0)],
                [
                  "原图复制（预计 / 已新增）",
                  `${bytes(run.counts.original_estimated_bytes ?? 0)} / ${bytes(run.counts.original_copy_bytes ?? 0)}`,
                ],
                [
                  "预览（预计 / 已存）",
                  `${bytes(run.counts.preview_estimated_bytes ?? 0)} / ${bytes(run.counts.preview_retained_bytes ?? 0)}`,
                ],
                [
                  "预览估算（已测 / 未知 / 失败）",
                  `${run.counts.preview_estimated_count ?? 0} / ${run.counts.preview_estimate_error_count ?? 0} / ${run.counts.preview_failed_count ?? 0}`,
                ],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="mt-1 font-medium tabular-nums text-foreground">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
              {run.ownership_mode === "managed_copy" ? "托管复制" : "原地引用"} ·{" "}
              {cachePolicyLabels[run.cache_policy as CachePolicy] ?? run.cache_policy} · 观测于{" "}
              {formatDateTimeZh(run.created_at)}
              。体量与新增数为本轮估算，正式登记时重新读取；修复重试保留已有内容身份。
            </p>
          </details>

          {run.comparison_available && (
            <DirectorySourceChanges
              key={`${owner}:${run.id}:${run.generation}:${run.phase}:${run.status}`}
              scanId={scanId}
              registrationId={run.id}
              onRelocate={
                run.phase === "preflight" && run.status === "completed" && !stale
                  ? (entry, target) =>
                      act(() =>
                        api.relocate(run.id, target.path_digest, {
                          expected_generation: run.generation,
                          before_revision_id: entry.before_revision_id!,
                          candidate_sha256: target.candidate_sha256,
                        }),
                      )
                  : undefined
              }
              busy={busy || active || stale}
              actionError={error}
              onAccept={
                run.phase === "preflight" && run.status === "completed" && !stale
                  ? (entry) =>
                      act(() =>
                        (entry.can_revalidate ? api.revalidate : api.acceptRevision)(
                          run.id,
                          entry.path_digest,
                          {
                            expected_generation: run.generation,
                            before_revision_id: entry.before_revision_id!,
                            candidate_sha256: entry.candidate_sha256!,
                          },
                        ),
                      )
                  : undefined
              }
              complete={run.comparison_complete}
              items={changeItems}
              counts={changesMeta?.counts}
              total={changesMeta?.total ?? null}
              hasNextPage={Boolean(changes.hasNextPage)}
              isFetchingNextPage={changes.isFetchingNextPage}
              isFetchNextPageError={changes.isFetchNextPageError}
              onFetchNextPage={() => void changes.fetchNextPage()}
              pending={changes.isFetching}
              error={changes.error}
              kind={changeKind}
              onKind={setChangeKind}
            />
          )}

          {run.comparison_complete && !!changesMeta?.counts.changed && (
            <p className="text-xs text-status-caution">
              接纳新内容或重新核验需在预检阶段逐项确认；如还需登记新增，请先处理变化项。开始仅新增登记后，未处理的变化需重新扫描和预检。
            </p>
          )}
          {run.phase === "preflight" &&
            run.status === "completed" &&
            run.comparison_complete &&
            changesMeta?.remaining_added_count === 0 && (
              <p className="text-xs text-muted-foreground">
                没有待登记的新增路径；已用于重定位的目标保留原样本。
              </p>
            )}
          {run.phase === "preflight" && run.status === "completed" && (
            <div className="space-y-3 border-t border-border pt-3">
              {isServerPureAdditions ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground tabular-nums">
                      预检完成：本次共发现 {pureAdditionCount} 项纯新增样本，无冲突或变更。
                    </p>
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={enablePeriodicOnConfirm}
                        onChange={(e) => setEnablePeriodicOnConfirm(e.target.checked)}
                      />
                      <span>首次确认入库后，每 24 小时同步并自动入库纯新增项</span>
                    </label>
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || stale}
                    onClick={() =>
                      void act(() =>
                        api.confirmRegistration(run.id, confirmPayload("additions_only")),
                      )
                    }
                  >
                    确认入库（{pureAdditionCount} 项）
                  </Button>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={reviewed}
                        onChange={(e) => setReviewed(e.target.checked)}
                      />
                      {run.comparison_complete
                        ? "已核对差异，仅登记新增路径，保留旧样本和标注"
                        : "已核对影响，先登记通过核验的样本"}
                    </label>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={
                        !reviewed ||
                        busy ||
                        stale ||
                        (run.comparison_complete && !changesMeta?.remaining_added_count)
                      }
                      onClick={() =>
                        void act(() =>
                          api.confirmRegistration(
                            run.id,
                            confirmPayload(run.comparison_complete ? "additions_only" : "all_safe"),
                          ),
                        )
                      }
                    >
                      {run.comparison_complete ? "确认仅登记新增" : "确认批量登记"}
                    </Button>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={enablePeriodicOnConfirm}
                      onChange={(e) => setEnablePeriodicOnConfirm(e.target.checked)}
                    />
                    <span>本轮登记全部成功后，自动开启每 24 小时纯新增增量同步</span>
                  </label>
                </div>
              )}
            </div>
          )}
          {run.phase === "registering" && run.status === "completed" && (
            <div
              role="status"
              className="space-y-1 border-s-2 border-status-positive bg-status-positive-soft px-3 py-2 text-xs text-status-positive tabular-nums"
            >
              <p>
                本轮登记结束：已登记或保留 {registeredCount}，异常 {run.counts.error_count}
                。已登记样本可关联项目并开始标注。
              </p>
              {run.periodic_sync_handoff &&
                typeof run.periodic_sync_handoff === "object" &&
                (run.periodic_sync_handoff as Record<string, unknown>).handoff_status ===
                  "enabled" && (
                  <p>
                    已启用每 24 小时纯新增同步，下次计划执行时间：
                    {formatDateTimeZh(
                      String(
                        (run.periodic_sync_handoff as Record<string, unknown>).next_run_at ?? "",
                      ),
                    )}
                    。
                  </p>
                )}
              {run.periodic_sync_handoff &&
                typeof run.periodic_sync_handoff === "object" &&
                (run.periodic_sync_handoff as Record<string, unknown>).handoff_status ===
                  "skipped" && (
                  <p className="text-status-caution">
                    已完成样本登记，但自动开启周期同步被跳过（原因：
                    {String(
                      (run.periodic_sync_handoff as Record<string, unknown>).handoff_error ??
                        "条件未满足",
                    )}
                    ），可在「规则与计划」中单独开启。
                  </p>
                )}
            </div>
          )}

          <details className="border-t border-border pt-3">
            <summary className="cursor-pointer text-sm font-medium text-foreground">
              预检与登记明细
              <span className="ms-2 text-xs font-normal text-muted-foreground">
                逐项结果与异常重试
              </span>
            </summary>
            <div className="mt-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <label className="flex items-center gap-1.5 text-foreground">
                  <input
                    type="checkbox"
                    checked={errorsOnly}
                    onChange={(e) => setErrorsOnly(e.target.checked)}
                  />
                  只看异常
                </label>
                <span className="tabular-nums">
                  {entries.isPending ? "正在加载结果…" : `${entryTotal ?? entryItems.length} 条`}
                </span>
              </div>
              <VirtualTableViewport
                items={entryItems}
                getItemKey={(entry) => entry.path_digest}
                columnCount={3}
                estimateSize={48}
                className="max-h-96 overflow-x-auto border-t border-border"
                tableClassName={cn(listStyles.table, "min-w-[540px]")}
                scrollElementRef={entriesScrollRef}
                sentinelRef={entriesSentinelRef}
                onVisibleRangeChange={handleEntriesVisibleRange}
                header={
                  <tr>
                    <th scope="col">相对路径</th>
                    <th scope="col">结果</th>
                    <th scope="col">错误与处理</th>
                  </tr>
                }
                renderRow={(entry) => {
                  const st = statusLabels[entry.state] ?? {
                    label: entry.state,
                    variant: "outline" as const,
                  };
                  return (
                    <tr key={entry.path_digest}>
                      <td className="max-w-md break-all font-mono text-xs">
                        {entry.relative_path}
                      </td>
                      <td className="whitespace-nowrap">
                        <Badge variant={st.variant} dot>
                          {st.label}
                        </Badge>
                      </td>
                      <td>
                        {entry.error_code && (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs text-status-danger">
                              {errorLabels[entry.error_code] ?? entry.error_code}
                            </span>
                            <Button
                              size="xs"
                              disabled={
                                busy ||
                                active ||
                                stale ||
                                entry.error_code === "reference_content_changed"
                              }
                              onClick={() =>
                                void act(() =>
                                  api.retryRegistrationEntry(run.id, entry.path_digest),
                                )
                              }
                            >
                              修复后重试
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                }}
                footer={
                  <VirtualListFooter
                    loadedCount={entryItems.length}
                    total={entryTotal}
                    hasNextPage={Boolean(entries.hasNextPage)}
                    isFetchingNextPage={entries.isFetchingNextPage}
                    isFetchNextPageError={entries.isFetchNextPageError}
                    onRetryNextPage={() => void entries.fetchNextPage()}
                    onLoadMore={triggerEntriesNextPage}
                    loadMoreLabel="加载更多登记结果"
                  />
                }
              />
            </div>
          </details>
        </>
      )}

      {run?.error_code && (
        <p role="status" className="text-xs text-status-caution">
          {errorLabels[run.error_code] ?? run.error_code}
        </p>
      )}
      {(error || registration.error || entries.error) && (
        <p role="alert" className="text-xs text-status-danger">
          {error || verifiedContentError(registration.error || entries.error)}
        </p>
      )}
    </section>
  );
}
