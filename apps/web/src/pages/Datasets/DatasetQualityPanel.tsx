import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { CheckSquare, Plus, RefreshCw, ShieldCheck } from "lucide-react";
import { datasetQualityApi, type QualityConfig, type QualityResult } from "@/api/datasetQuality";
import { asyncJobsApi } from "@/api/asyncJobs";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { JOB_STATUS_LABEL } from "@/components/jobs/asyncJobPresentation";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { SelectionCheckbox } from "@/components/ui/SelectionBar";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import {
  qualityActive,
  useQualityResults,
  useQualityRun,
  useQualityRuns,
} from "@/hooks/useDatasetQuality";
import { useDatasetOwner } from "@/hooks/useDatasets";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import {
  DatasetQualityBulkReview,
  DatasetQualityBulkReviewHistory,
  useQualityBulkReviewHistory,
} from "./DatasetQualityBulkReview";
import { formatDateTimeZh, type BadgeStatusVariant } from "./datasetPresentation";

const inputClass =
  "h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground";
const textareaClass =
  "w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-2 text-sm text-foreground aria-invalid:border-status-danger";

const defaults: QualityConfig = {
  min_width: 64,
  min_height: 64,
  max_width: 8192,
  max_height: 8192,
};
const findings: Record<string, string> = {
  decode_failed: "图片无法解码",
  dimensions_out_of_range: "尺寸超出范围",
  exact_duplicate: "精确重复",
  skipped: "未检测",
};
const findingOptions: FilterComboboxOption[] = Object.entries(findings).map(([value, label]) => ({
  value,
  label,
}));
const reviews: Record<string, string> = {
  open: "待复核",
  confirmed: "已确认",
  dismissed: "已忽略",
};
const reviewVariants: Record<string, BadgeStatusVariant> = {
  open: "default",
  confirmed: "warning",
  dismissed: "outline",
};
const runStatusVariants: Record<string, BadgeStatusVariant> = {
  pending: "warning",
  running: "warning",
  completed: "success",
  failed: "danger",
  cancelled: "default",
};
const reasons: Record<string, string> = {
  path_unavailable: "源路径缺失或不可达",
  permission_denied: "源文件访问被拒绝",
  filesystem_unavailable: "文件系统不可用",
  directory_identity_changed: "目录身份已变化",
  root_identity_changed: "存储根身份已变化",
  path_changed: "源路径已变化",
  content_unverified: "尚无可信内容身份",
  media_not_supported: "本轮仅检测图片",
  item_removed: "样本已删除",
  content_mismatch: "原图字节已变化",
  source_changed: "源文件已变化",
  content_binding_changed: "内容绑定已变化",
  source_unavailable: "来源不可用",
  location_unavailable: "存储位置不可用",
  no_readable_original: "无可读原图",
  content_source_unavailable: "原图读取失败",
  source_missing: "源文件缺失",
  file_missing: "源文件缺失",
  worker_read_not_verified: "执行节点未核验此目录",
  image_format_unsupported: "图片编码暂不支持",
  image_pixel_budget_exceeded: "图片超过像素预算",
  content_too_large: "原图超过读取预算",
  content_read_timeout: "原图读取超时",
  snapshot_capacity_exceeded: "读取容量繁忙",
  access_revoked: "当前执行权限已失效",
  worker_failed: "执行中断，可恢复未完成项",
  cancelled: "已取消，保留已完成项",
};
type QualitySubTab = "results" | "runs" | "reviews";
const message = (error: unknown) => (error instanceof Error ? error.message : "操作失败，请重试");

function Failure({ error }: { error: unknown }) {
  return (
    <div
      role="alert"
      className="border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
    >
      <CopyableError message={message(error)} />
    </div>
  );
}

export function DatasetQualityPanel({
  datasetId,
  canManage,
}: {
  datasetId: string;
  canManage: boolean;
}) {
  const modalFormId = useId();
  const reviewNoteId = useId();
  const reviewNoteErrId = useId();
  const reviewNoteRef = useRef<HTMLTextAreaElement>(null);
  const [url, setUrl] = useSearchParams();
  const [filterOpen, setFilterOpen] = useState(false);
  const [bulkOpenRequest, setBulkOpenRequest] = useState(0);
  const owner = useDatasetOwner();
  const client = useQueryClient();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const rawSubTab = url.get("quality_tab");
  const subTab: QualitySubTab =
    rawSubTab === "runs" || rawSubTab === "reviews" ? rawSubTab : "results";

  const history = useQualityRuns(datasetId, 10, canManage);
  const historyItems = useMemo(
    () => history.data?.pages.flatMap((p) => p.items) ?? [],
    [history.data?.pages],
  );
  const historyTotal = history.data?.pages[0]?.total ?? null;
  const selected = url.get("quality_run") || historyItems[0]?.id;
  const run = useQualityRun(datasetId, selected, canManage);
  const bulkHistory = useQualityBulkReviewHistory(datasetId, run.data?.id ?? "");

  const params = new URLSearchParams({ limit: "20" });
  const finding = url.get("quality_finding") || "";
  const review = url.get("quality_review") || "";
  const sha = url.get("quality_sha") || "";
  if (finding) params.set("finding", finding);
  if (review) params.set("review", review);
  if (sha) params.set("sha256", sha);
  const results = useQualityResults(datasetId, run.data, params);
  const resultItems = useMemo(
    () => results.data?.pages.flatMap((p) => p.items) ?? [],
    [results.data?.pages],
  );
  const resultTotal = results.data?.pages[0]?.total ?? null;
  const resultsScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: resultsSentinelRef,
    handleVisibleRange: handleResultsVisibleRange,
    triggerNextPage: triggerResultsNextPage,
  } = useVirtualInfiniteList({
    itemCount: resultItems.length,
    estimateSize: 64,
    hasNextPage: Boolean(results.hasNextPage),
    isFetchingNextPage: results.isFetchingNextPage,
    isFetchNextPageError: results.isFetchNextPageError,
    fetchNextPage: () => results.fetchNextPage(),
    resetKey: `${datasetId}|${selected ?? ""}|${finding}|${review}|${sha}`,
    scrollElementRef: resultsScrollRef,
    enabled: Boolean(run.data && !results.isLoading),
  });
  const historyScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: historySentinelRef,
    handleVisibleRange: handleHistoryVisibleRange,
    triggerNextPage: triggerHistoryNextPage,
  } = useVirtualInfiniteList({
    itemCount: historyItems.length,
    estimateSize: 48,
    hasNextPage: Boolean(history.hasNextPage),
    isFetchingNextPage: history.isFetchingNextPage,
    isFetchNextPageError: history.isFetchNextPageError,
    fetchNextPage: () => history.fetchNextPage(),
    resetKey: `${datasetId}|quality-history`,
    scrollElementRef: historyScrollRef,
    enabled: canManage && !history.isLoading,
  });

  const [form, setForm] = useState<
    { kind: "start" } | { kind: "review"; run: string; result: QualityResult } | null
  >(null);
  const [config, setConfig] = useState<QualityConfig>({ ...defaults });
  const [decision, setDecision] = useState("confirmed");
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const context = `${datasetId}/${selected}/${finding}/${review}/${sha}/${owner.revision}`;
  const selectionContext = context;
  const [selection, setSelection] = useState<{ context: string; ids: string[] }>({
    context: selectionContext,
    ids: [],
  });
  const selectedIds = selection.context === selectionContext ? selection.ids : [];
  function toggleRows(ids: string[], checked: boolean) {
    setSelection((previous) => {
      const values = new Set(previous.context === selectionContext ? previous.ids : []);
      ids.forEach((id) => {
        if (!checked) values.delete(id);
        else if (values.size < 200) values.add(id);
      });
      return { context: selectionContext, ids: [...values] };
    });
  }
  const pageIds = resultItems.filter((row) => row.state !== "pending").map((row) => row.id);
  const allPageSelected = !!pageIds.length && pageIds.every((id) => selectedIds.includes(id));
  const somePageSelected = pageIds.some((id) => selectedIds.includes(id));
  const operation = useRef(0);
  const contextRef = useRef(context);
  contextRef.current = context;
  useEffect(() => {
    operation.current++;
    setForm(null);
    setNoteError("");
    setError(null);
    setPending(false);
  }, [context]);

  function closeForm() {
    operation.current++;
    setForm(null);
    setNoteError("");
    setError(null);
    setPending(false);
  }
  function patch(values: Record<string, string | undefined>) {
    setUrl((previous) => {
      const next = new URLSearchParams(previous);
      if (!Object.prototype.hasOwnProperty.call(values, "quality_batch")) {
        next.delete("quality_batch");
      }
      Object.entries(values).forEach(([key, value]) =>
        value ? next.set(key, value) : next.delete(key),
      );
      return next;
    });
  }
  async function perform(work: () => Promise<unknown>, done?: (value: unknown) => void) {
    if (pending) return;
    const operationContext = contextRef.current;
    const token = ++operation.current;
    const current = () =>
      alive.current && contextRef.current === operationContext && operation.current === token;
    setPending(true);
    setError(null);
    try {
      owner.assert();
      const value = await work();
      owner.assert();
      if (!current()) return;
      await client.invalidateQueries({ queryKey: ["dataset-quality", datasetId] });
      if (!current()) return;
      owner.assert();
      if (current()) done?.(value);
    } catch (e) {
      if (current()) setError(e);
    } finally {
      if (current()) setPending(false);
    }
  }
  function openStartModal(target: HTMLElement) {
    trigger.current = target;
    setConfig({ ...defaults });
    setNoteError("");
    setError(null);
    setForm({ kind: "start" });
  }
  function openReview(result: QualityResult, target: HTMLElement) {
    trigger.current = target;
    setError(null);
    setNoteError("");
    setDecision(result.review_state === "open" ? "confirmed" : result.review_state);
    setNote(result.review_note);
    setForm({ kind: "review", run: run.data!.id, result });
  }

  if (!canManage)
    return (
      <p className="py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
        需要数据集管理权限才能检测和复核质量。
      </p>
    );

  const active = qualityActive(run.data);
  const startDisabled = pending || history.isLoading || active || historyItems.some(qualityActive);

  return (
    <section aria-label="图片质量管理" className={listStyles.pane}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">图片质量检测</h2>
          <InfoHint
            kind="help"
            label="查看图片质量检测范围"
            items={[
              "检查原图解码、尺寸范围与精确重复（SHA-256 与字节数）。",
              "每轮检测固定整份数据集的成员；复核决定仅作用于本轮证据，不会删除样本。",
            ]}
          />
          {run.data && (
            <>
              <Badge variant={runStatusVariants[run.data.status] ?? "outline"} dot>
                {JOB_STATUS_LABEL[run.data.status as keyof typeof JOB_STATUS_LABEL] ??
                  run.data.status}
              </Badge>
              <span className="text-xs tabular-nums text-muted-foreground">
                {formatDateTimeZh(run.data.created_at)} · 已处理 {run.data.processed} /{" "}
                {run.data.total} · 宽 {run.data.config.min_width}–{run.data.config.max_width}，高{" "}
                {run.data.config.min_height}–{run.data.config.max_height} px
              </span>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {run.data?.async_job_id && (
            <Button size="sm" variant="ghost" onClick={() => setJobId(run.data!.async_job_id)}>
              任务详情
            </Button>
          )}
          {run.data && active && run.data.async_job_id && (
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => void perform(() => asyncJobsApi.cancel(run.data!.async_job_id!))}
            >
              取消检测
            </Button>
          )}
          {run.data && ["failed", "cancelled"].includes(run.data.status) && (
            <Button
              size="sm"
              disabled={pending}
              onClick={() => void perform(() => datasetQualityApi.resume(datasetId, run.data!.id))}
            >
              继续未完成项
            </Button>
          )}
          {(Boolean(selected) || historyItems.length > 0) && (
            <Button
              size="sm"
              variant="primary"
              disabled={startDisabled}
              onClick={(e) => openStartModal(e.currentTarget)}
            >
              <Plus aria-hidden="true" className="size-3.5" />
              新建检测
            </Button>
          )}
        </div>
      </div>

      {!!(history.error || run.error || results.error || (error && !form)) && (
        <div className="mb-3 shrink-0">
          <Failure error={history.error || run.error || results.error || error} />
        </div>
      )}

      {run.data?.error_code && (
        <p
          role="status"
          className="mb-3 shrink-0 border-s-2 border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
        >
          {reasons[run.data.error_code] ?? run.data.error_code}
        </p>
      )}

      {(history.isLoading || run.isLoading) && !run.data && (
        <p role="status" className={listStyles.empty}>
          正在加载质量记录…
        </p>
      )}

      {!history.isLoading && !selected && !history.error && (
        <div className="sc-empty-enter flex flex-col items-center border-t border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <ShieldCheck aria-hidden="true" className="mb-2.5 size-6 text-muted-foreground" />
          <h3 className="text-sm font-medium text-foreground">尚未执行质量检测</h3>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">
            发起一轮图片质量检测，自动排查解码异常、尺寸越界与精确重复样本，并保留可追溯的复核记录。
          </p>
          <Button
            size="sm"
            variant="primary"
            className="mt-3"
            disabled={startDisabled}
            onClick={(e) => openStartModal(e.currentTarget)}
          >
            <Plus aria-hidden="true" className="size-3.5" />
            新建质量检测
          </Button>
        </div>
      )}

      {run.data && (
        <Tabs
          value={subTab}
          activation="manual"
          onValueChange={(next) => patch({ quality_tab: next === "results" ? undefined : next })}
          className={listStyles.pane}
        >
          <TabsList aria-label="质量检测视图" className="mb-3 shrink-0">
            <TabsTrigger value="results">
              检测结果
              {resultTotal != null && (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {resultTotal.toLocaleString()}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="runs">
              检测历史
              <span className="text-xs tabular-nums text-muted-foreground">
                {(historyTotal ?? historyItems.length).toLocaleString()}
              </span>
            </TabsTrigger>
            <TabsTrigger value="reviews">
              批量复核记录
              {bulkHistory.total != null && (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {bulkHistory.total.toLocaleString()}
                </span>
              )}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="results" className={listStyles.pane}>
            {!active && (
              <StatStrip className="mb-3 shrink-0 lg:grid-cols-5">
                <StatCard label="已检测" value={Number(run.data.summary.checked_count ?? 0)} />
                <StatCard
                  label="解码或尺寸异常"
                  value={Number(run.data.summary.issue_count ?? 0)}
                />
                <StatCard
                  label="重复组"
                  value={Number(run.data.summary.duplicate_group_count ?? 0)}
                />
                <StatCard
                  label="重复成员"
                  value={Number(run.data.summary.duplicate_member_count ?? 0)}
                />
                <StatCard label="未检测" value={Number(run.data.summary.skipped_count ?? 0)} />
              </StatStrip>
            )}

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <SegmentedControl
                  aria-label="复核状态"
                  value={review}
                  onValueChange={(value) =>
                    patch({ quality_review: value ?? "", quality_page: undefined })
                  }
                >
                  <SegmentedControlItem value="">全部状态</SegmentedControlItem>
                  {Object.entries(reviews).map(([key, label]) => (
                    <SegmentedControlItem key={key} value={key}>
                      {label}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
                <InfoHint
                  kind="help"
                  label="查看复核与重复说明"
                  content={
                    active
                      ? "当前结果仍在增加，重复组可能变化；检测停止后可发起批量复核。"
                      : "重复仅依据本轮完整读取的 SHA-256 与字节数。复核决定只作用于本轮证据，不删除样本；最多勾选 200 项，也可按全部筛选结果批量复核。"
                  }
                />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {sha && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => patch({ quality_sha: undefined, quality_page: undefined })}
                  >
                    退出重复组
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void run.refetch();
                    void results.refetch();
                  }}
                >
                  <RefreshCw aria-hidden="true" className="size-3.5" />
                  刷新
                </Button>
                <FilterPanel
                  open={filterOpen}
                  onOpenChange={setFilterOpen}
                  trigger={<FilterTrigger label="筛选检测结果" count={finding ? 1 : 0} />}
                  title="筛选检测结果"
                  className="w-72"
                >
                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-muted-foreground">
                      检测结果
                    </span>
                    <FilterCombobox
                      label="检测结果"
                      placeholder="全部结果"
                      options={findingOptions}
                      value={finding || null}
                      emptyValue=""
                      onValueChange={(next) =>
                        patch({ quality_finding: next ?? "", quality_page: undefined })
                      }
                      className="w-full"
                    />
                  </div>
                </FilterPanel>
                <Button
                  size="sm"
                  disabled={active || pending}
                  onClick={(e) => {
                    trigger.current = e.currentTarget;
                    setBulkOpenRequest((v) => v + 1);
                  }}
                >
                  <CheckSquare aria-hidden="true" className="size-3.5" />
                  批量复核
                </Button>
              </div>
            </div>

            <div
              role="region"
              aria-label="图片质量检测结果"
              tabIndex={0}
              className={cn(listStyles.pane, "border-t border-border")}
            >
              <VirtualTableViewport
                items={resultItems}
                getItemKey={(row) => row.id}
                columnCount={6}
                estimateSize={64}
                tableAriaLabel="图片质量检测结果"
                tableAriaBusy={results.isLoading || results.isFetchingNextPage}
                className={cn(listStyles.viewport, "overflow-x-auto")}
                tableClassName={cn(listStyles.table, "min-w-3xl")}
                scrollElementRef={resultsScrollRef}
                sentinelRef={resultsSentinelRef}
                onVisibleRangeChange={handleResultsVisibleRange}
                header={
                  <tr>
                    <th scope="col" className="w-10">
                      <SelectionCheckbox
                        aria-label="勾选已加载可复核结果"
                        disabled={active || !pageIds.length}
                        checked={allPageSelected}
                        indeterminate={somePageSelected && !allPageSelected}
                        onChange={(e) => toggleRows(pageIds, e.target.checked)}
                      />
                    </th>
                    <th scope="col">样本</th>
                    <th scope="col">检测结果</th>
                    <th scope="col" className="text-end">
                      检测尺寸
                    </th>
                    <th scope="col">复核状态</th>
                    <th scope="col" className="text-end">
                      操作
                    </th>
                  </tr>
                }
                renderRow={(row) => {
                  const isSelected = selectedIds.includes(row.id);
                  return (
                    <tr key={row.id} data-selected={isSelected || undefined}>
                      <td>
                        <SelectionCheckbox
                          aria-label={`勾选 ${row.file_name}`}
                          checked={isSelected}
                          disabled={
                            active ||
                            row.state === "pending" ||
                            (selectedIds.length >= 200 && !isSelected)
                          }
                          onChange={(e) => toggleRows([row.id], e.target.checked)}
                        />
                      </td>
                      <td className="max-w-64">
                        <button
                          type="button"
                          title={row.file_name}
                          className="max-w-full truncate rounded-sm text-start text-sm font-medium text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
                          onClick={() => patch({ item: row.item_id })}
                        >
                          {row.file_name}
                        </button>
                        <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                          {row.stale
                            ? "历史证据 · 当前绑定已变化或删除"
                            : formatDateTimeZh(row.observed_at)}
                        </p>
                      </td>
                      <td>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {row.state === "pending" ? (
                            <Badge variant="default">等待检测</Badge>
                          ) : row.state === "skipped" ? (
                            <Badge variant="outline">
                              未检测 · {reasons[row.reason_code ?? ""] ?? row.reason_code}
                            </Badge>
                          ) : row.findings.length ? (
                            row.findings.map((code) => (
                              <Badge
                                key={code}
                                variant={code === "decode_failed" ? "danger" : "warning"}
                                dot
                              >
                                {findings[code] ?? code}
                              </Badge>
                            ))
                          ) : (
                            <Badge variant="success" dot>
                              解码与尺寸正常
                            </Badge>
                          )}
                          {row.duplicate_count > 1 && (
                            <Button
                              size="xs"
                              variant="ghost"
                              className="text-status-caution hover:bg-status-caution-soft hover:text-status-caution"
                              onClick={() =>
                                patch({
                                  quality_sha: row.sha256 ?? undefined,
                                  quality_page: undefined,
                                })
                              }
                            >
                              精确重复 · {row.duplicate_count} 项
                            </Button>
                          )}
                        </div>
                      </td>
                      <td className={listStyles.numericCell}>
                        {row.width && row.height ? `${row.width} × ${row.height}` : "—"}
                      </td>
                      <td className="whitespace-nowrap">
                        <Badge variant={reviewVariants[row.review_state] ?? "outline"} dot>
                          {reviews[row.review_state] ?? row.review_state}
                        </Badge>
                      </td>
                      <td className="whitespace-nowrap text-end">
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={pending || row.state === "pending"}
                          onClick={(e) => openReview(row, e.currentTarget)}
                        >
                          复核详情
                        </Button>
                      </td>
                    </tr>
                  );
                }}
                empty={
                  !results.isLoading ? (
                    <tr>
                      <td colSpan={6} className={listStyles.empty}>
                        没有符合条件的质量结果
                      </td>
                    </tr>
                  ) : null
                }
                footer={
                  <VirtualListFooter
                    loadedCount={resultItems.length}
                    total={resultTotal}
                    hasNextPage={Boolean(results.hasNextPage)}
                    isFetchingNextPage={results.isFetchingNextPage}
                    isFetchNextPageError={results.isFetchNextPageError}
                    errorMessage={message(results.error)}
                    onRetryNextPage={() => void results.fetchNextPage()}
                    onLoadMore={triggerResultsNextPage}
                    loadMoreLabel="加载更多质量结果"
                  />
                }
              />
            </div>
          </TabsContent>

          <TabsContent value="runs" className={listStyles.pane}>
            <div
              role="region"
              aria-label="质量检测历史"
              tabIndex={0}
              className={cn(listStyles.pane, "border-t border-border")}
            >
              <VirtualTableViewport
                items={historyItems}
                getItemKey={(row) => row.id}
                columnCount={4}
                estimateSize={48}
                tableAriaLabel="质量检测历史"
                tableAriaBusy={history.isLoading || history.isFetchingNextPage}
                className={cn(listStyles.viewport, "overflow-x-auto")}
                tableClassName={cn(listStyles.table, "min-w-[540px]")}
                scrollElementRef={historyScrollRef}
                sentinelRef={historySentinelRef}
                onVisibleRangeChange={handleHistoryVisibleRange}
                header={
                  <tr>
                    <th scope="col">提交时间</th>
                    <th scope="col">状态</th>
                    <th scope="col" className="text-end">
                      固定成员
                    </th>
                    <th scope="col" className="text-end">
                      操作
                    </th>
                  </tr>
                }
                renderRow={(row) => {
                  const isCurrent = selected === row.id;
                  return (
                    <tr key={row.id} data-selected={isCurrent || undefined}>
                      <td className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                        <time dateTime={row.created_at}>{formatDateTimeZh(row.created_at)}</time>
                      </td>
                      <td className="whitespace-nowrap">
                        <Badge variant={runStatusVariants[row.status] ?? "outline"} dot>
                          {JOB_STATUS_LABEL[row.status as keyof typeof JOB_STATUS_LABEL] ??
                            row.status}
                        </Badge>
                      </td>
                      <td className={listStyles.numericCell}>{row.total.toLocaleString()}</td>
                      <td className="whitespace-nowrap text-end">
                        <div className="inline-flex items-center gap-2">
                          {isCurrent && <Badge variant="outline">当前查看</Badge>}
                          <Button
                            size="xs"
                            variant="ghost"
                            aria-current={isCurrent ? "true" : undefined}
                            onClick={() =>
                              patch({
                                quality_run: row.id,
                                quality_tab: undefined,
                                quality_page: undefined,
                                quality_sha: undefined,
                              })
                            }
                          >
                            查看结果
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                }}
                footer={
                  <VirtualListFooter
                    loadedCount={historyItems.length}
                    total={historyTotal}
                    hasNextPage={Boolean(history.hasNextPage)}
                    isFetchingNextPage={history.isFetchingNextPage}
                    isFetchNextPageError={history.isFetchNextPageError}
                    errorMessage={message(history.error)}
                    onRetryNextPage={() => void history.fetchNextPage()}
                    onLoadMore={triggerHistoryNextPage}
                    loadMoreLabel="加载更多检测历史"
                  />
                }
              />
            </div>
          </TabsContent>

          <TabsContent value="reviews" className={listStyles.pane}>
            <DatasetQualityBulkReviewHistory
              datasetId={datasetId}
              runId={run.data.id}
              onSelectBatch={(id, el) => {
                trigger.current = el;
                patch({ quality_run: run.data!.id, quality_batch: id });
              }}
            />
          </TabsContent>

          <DatasetQualityBulkReview
            key={selectionContext}
            datasetId={datasetId}
            run={run.data}
            selectedIds={selectedIds}
            clearSelection={() => setSelection({ context: selectionContext, ids: [] })}
            query={{
              finding:
                (finding as
                  | "decode_failed"
                  | "dimensions_out_of_range"
                  | "exact_duplicate"
                  | "skipped") || undefined,
              review: (review as "open" | "confirmed" | "dismissed") || undefined,
              sha256: sha || undefined,
            }}
            context={context}
            openRequest={bulkOpenRequest}
            onOpenHandled={() => setBulkOpenRequest(0)}
            externalTriggerRef={trigger}
          />
        </Tabs>
      )}

      {form && (
        <Modal
          open
          onClose={closeForm}
          title={form.kind === "start" ? "新建图片质量检测" : "复核质量证据"}
          returnFocusRef={trigger}
          width={560}
          footer={
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={closeForm}>
                关闭
              </Button>
              <Button
                type="submit"
                form={modalFormId}
                size="sm"
                variant="primary"
                disabled={pending}
              >
                {pending ? "正在提交…" : form.kind === "start" ? "开始检测" : "保存复核"}
              </Button>
            </div>
          }
        >
          <form
            id={modalFormId}
            noValidate
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              const frozen = form;
              if (frozen.kind === "start") {
                void perform(
                  () => datasetQualityApi.start(datasetId, config),
                  (value) => {
                    setForm(null);
                    patch({
                      quality_run: (value as { id: string }).id,
                      quality_tab: undefined,
                      quality_page: undefined,
                      quality_sha: undefined,
                    });
                  },
                );
              } else {
                if (!note.trim()) {
                  setNoteError("请填写复核原因");
                  reviewNoteRef.current?.focus();
                  return;
                }
                setNoteError("");
                void perform(
                  () =>
                    datasetQualityApi.review(datasetId, frozen.run, frozen.result.id, {
                      state: decision as "open" | "confirmed" | "dismissed",
                      note: note.trim(),
                      expected_revision: frozen.result.review_revision,
                    }),
                  () => setForm(null),
                );
              }
            }}
          >
            {form.kind === "start" ? (
              <>
                <p className="text-sm leading-relaxed">
                  提交时固定整份数据集，最多 10000
                  个成员。未核验内容和非图片将标为未检测。完成后可按结果筛选与复核。
                </p>
                <details>
                  <summary className="cursor-pointer text-sm font-medium">自定义尺寸规则</summary>
                  <div className="mt-3 grid grid-cols-2 gap-3">
                    {Object.entries({
                      min_width: "最小宽度",
                      max_width: "最大宽度",
                      min_height: "最小高度",
                      max_height: "最大高度",
                    }).map(([key, label]) => (
                      <label key={key} className="space-y-1.5 text-xs text-muted-foreground">
                        <span className="block font-medium">{label}（px）</span>
                        <input
                          className={inputClass}
                          type="number"
                          min={1}
                          max={100000}
                          required
                          value={config[key as keyof QualityConfig]}
                          onChange={(e) =>
                            setConfig((v) => ({ ...v, [key]: Number(e.target.value) }))
                          }
                        />
                      </label>
                    ))}
                  </div>
                </details>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  默认宽高各 64–8192 px；原图读取最多 64 MiB，解码最多 3200
                  万像素。检测和复核均不会删除、合并样本或改变训练资格。
                </p>
              </>
            ) : (
              <>
                <div className="space-y-2 text-sm">
                  <p className="break-all font-medium">{form.result.file_name}</p>
                  <p className="text-xs text-muted-foreground">
                    {form.result.findings.map((code) => findings[code] ?? code).join(" · ") ||
                      (form.result.state === "skipped"
                        ? `未检测 · ${reasons[form.result.reason_code ?? ""] ?? form.result.reason_code}`
                        : "解码与尺寸正常")}
                    {form.result.duplicate_count > 1 &&
                      ` · 精确重复 ${form.result.duplicate_count} 个成员`}
                  </p>
                  <dl className="space-y-2 border-y border-border py-3 text-xs text-muted-foreground">
                    <div>
                      <dt>内容 SHA-256</dt>
                      <dd
                        className={
                          form.result.sha256 ? "mt-1 break-all font-mono text-foreground" : "mt-1"
                        }
                      >
                        {form.result.sha256 ?? "尚无可信身份"}
                      </dd>
                    </div>
                    <div>
                      <dt>完整字节核验</dt>
                      <dd className="mt-1 tabular-nums text-foreground">
                        {form.result.bytes_verified
                          ? `本轮已核验 · ${formatDateTimeZh(form.result.observed_at)}`
                          : "本轮未完成核验"}
                      </dd>
                    </div>
                  </dl>
                  {form.result.stale && (
                    <p className="text-xs text-status-caution">
                      这是历史证据，当前样本绑定已变化或删除。
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-muted-foreground">
                    复核决定
                  </label>
                  <NativeSelect
                    value={decision}
                    onChange={(e) => setDecision(e.target.value)}
                    aria-describedby="quality-review-hint"
                    wrapperClassName="w-full"
                  >
                    {Object.entries(reviews).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </NativeSelect>
                  <p id="quality-review-hint" className="text-xs text-muted-foreground">
                    决定只记录在这份内容与本轮规则的证据上，不应用到其他运行。
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor={reviewNoteId}
                    className="block text-xs font-medium text-muted-foreground"
                  >
                    复核原因
                  </label>
                  <textarea
                    ref={reviewNoteRef}
                    id={reviewNoteId}
                    className={textareaClass}
                    maxLength={2000}
                    value={note}
                    aria-invalid={Boolean(noteError) || undefined}
                    aria-describedby={noteError ? reviewNoteErrId : undefined}
                    onChange={(e) => {
                      setNote(e.target.value);
                      if (noteError) setNoteError("");
                    }}
                    rows={3}
                  />
                  {noteError && (
                    <p id={reviewNoteErrId} role="alert" className="text-xs text-status-danger">
                      {noteError}
                    </p>
                  )}
                </div>
                {form.result.reviewed_at && (
                  <p className="text-xs tabular-nums text-muted-foreground">
                    上次复核：{formatDateTimeZh(form.result.reviewed_at)} · 修订{" "}
                    {form.result.review_revision}
                  </p>
                )}
              </>
            )}
            {!!error && <Failure error={error} />}
          </form>
        </Modal>
      )}
      {jobId && <AsyncJobDetailModal jobId={jobId} onClose={() => setJobId(null)} />}
    </section>
  );
}
