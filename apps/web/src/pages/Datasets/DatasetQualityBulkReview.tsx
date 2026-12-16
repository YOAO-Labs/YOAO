import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  datasetQualityReviewApi as api,
  type ReviewBatch,
  type ReviewPreview,
} from "@/api/datasetQualityReview";
import type { QualityRun } from "@/api/datasetQuality";
import { asyncJobsApi } from "@/api/asyncJobs";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Modal } from "@/components/ui/Modal";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { SelectionBar } from "@/components/ui/SelectionBar";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import {
  reviewBatchActive,
  useReviewBatch,
  useReviewBatches,
  useReviewMembers,
} from "@/hooks/useDatasetQualityReview";
import { useDatasetOwner } from "@/hooks/useDatasets";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import { formatDateTimeZh, type BadgeStatusVariant } from "./datasetPresentation";

const textareaClass =
  "w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-2 text-sm text-foreground aria-invalid:border-status-danger";
const decisions: Record<string, string> = {
  open: "待复核",
  confirmed: "已确认",
  dismissed: "已忽略",
};
const decisionVariants: Record<string, BadgeStatusVariant> = {
  open: "default",
  confirmed: "warning",
  dismissed: "outline",
};
const statuses: Record<string, { label: string; variant: BadgeStatusVariant }> = {
  preview: { label: "未确认预览", variant: "outline" },
  pending: { label: "等待执行", variant: "warning" },
  running: { label: "执行中", variant: "warning" },
  completed: { label: "已完成", variant: "success" },
  partial: { label: "部分完成", variant: "warning" },
  cancelled: { label: "已取消", variant: "default" },
  failed: { label: "已中断", variant: "danger" },
};
const outcomes: Record<string, string> = {
  pending: "等待处理",
  applied: "已复核",
  conflict: "已跳过 · 证据或复核修订变化",
  blocked: "已跳过 · 检测尚未完成",
};
const errors: Record<string, string> = {
  access_revoked: "执行权限已失效。恢复前请确认当前账号仍有访问权限。",
  worker_failed: "执行中断，可恢复尚未处理的成员。",
  cancelled: "已取消，已完成的复核和审计记录会保留。",
};

function Failure({ error }: { error: unknown }) {
  return (
    <div
      role="alert"
      className="border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
    >
      <CopyableError message={error instanceof Error ? error.message : "操作失败，请重试"} />
    </div>
  );
}

function Counts({ batch }: { batch: ReviewBatch }) {
  return (
    <StatStrip className="mb-0 lg:grid-cols-4">
      <StatCard label="固定成员" value={batch.total} />
      <StatCard label="可复核" value={batch.actionable_count} />
      <StatCard label="已复核" value={Number(batch.summary.applied_count ?? 0)} />
      <StatCard
        label="冲突 / 阻止"
        value={`${Number(batch.summary.conflict_count ?? 0)} / ${Number(batch.summary.blocked_count ?? 0)}`}
      />
    </StatStrip>
  );
}

export function useQualityBulkReviewHistory(datasetId: string, runId: string) {
  const history = useReviewBatches(datasetId, runId, 10);
  const items = useMemo(
    () => history.data?.pages.flatMap((p) => p.items) ?? [],
    [history.data?.pages],
  );
  const total = history.data?.pages[0]?.total ?? null;
  return { history, items, total };
}

export function DatasetQualityBulkReviewHistory({
  datasetId,
  runId,
  onSelectBatch,
}: {
  datasetId: string;
  runId: string;
  onSelectBatch: (batchId: string, triggerEl: HTMLElement) => void;
}) {
  const { history, items, total } = useQualityBulkReviewHistory(datasetId, runId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 48,
    hasNextPage: Boolean(history.hasNextPage),
    isFetchingNextPage: history.isFetchingNextPage,
    isFetchNextPageError: history.isFetchNextPageError,
    fetchNextPage: () => history.fetchNextPage(),
    resetKey: `${datasetId}|${runId}|bulk-history`,
    scrollElementRef: scrollRef,
    enabled: !history.isLoading,
  });

  if (history.error && !items.length) return <Failure error={history.error} />;

  return (
    <div
      role="region"
      aria-label="批量复核历史"
      tabIndex={0}
      className={cn(listStyles.pane, "border-t border-border")}
    >
      <VirtualTableViewport
        items={items}
        getItemKey={(row) => row.id}
        columnCount={5}
        estimateSize={48}
        tableAriaLabel="批量复核历史"
        tableAriaBusy={history.isLoading || history.isFetchingNextPage}
        className={cn(listStyles.viewport, "overflow-x-auto")}
        tableClassName={cn(listStyles.table, "min-w-[640px]")}
        scrollElementRef={scrollRef}
        sentinelRef={sentinelRef}
        onVisibleRangeChange={handleVisibleRange}
        header={
          <tr>
            <th scope="col">创建时间</th>
            <th scope="col">决定</th>
            <th scope="col" className="text-end">
              固定成员
            </th>
            <th scope="col">状态</th>
            <th scope="col" className="text-end">
              操作
            </th>
          </tr>
        }
        renderRow={(row) => {
          const statusMeta = statuses[row.status] ?? {
            label: row.status,
            variant: "outline" as const,
          };
          return (
            <tr key={row.id}>
              <td className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                <time dateTime={row.created_at}>{formatDateTimeZh(row.created_at)}</time>
              </td>
              <td className="whitespace-nowrap">
                <Badge variant={decisionVariants[row.decision] ?? "outline"}>
                  {decisions[row.decision] ?? row.decision}
                </Badge>
              </td>
              <td className={listStyles.numericCell}>{row.total.toLocaleString()}</td>
              <td className="whitespace-nowrap">
                <Badge variant={statusMeta.variant} dot>
                  {statusMeta.label}
                </Badge>
              </td>
              <td className="whitespace-nowrap text-end">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={(e) => onSelectBatch(row.id, e.currentTarget)}
                >
                  查看记录
                </Button>
              </td>
            </tr>
          );
        }}
        empty={
          history.isLoading ? (
            <tr>
              <td colSpan={5} className={listStyles.empty}>
                <span role="status">正在加载批量复核历史…</span>
              </td>
            </tr>
          ) : (
            <tr>
              <td colSpan={5} className={listStyles.empty}>
                当前检测轮次暂无批量复核记录。可在「检测结果」中勾选结果或直接发起批量复核。
              </td>
            </tr>
          )
        }
        footer={
          <VirtualListFooter
            loadedCount={items.length}
            total={total}
            hasNextPage={Boolean(history.hasNextPage)}
            isFetchingNextPage={history.isFetchingNextPage}
            isFetchNextPageError={history.isFetchNextPageError}
            onRetryNextPage={() => void history.fetchNextPage()}
            onLoadMore={triggerNextPage}
            loadMoreLabel="加载更多复核历史"
          />
        }
      />
    </div>
  );
}

export function DatasetQualityBulkReview({
  datasetId,
  run,
  selectedIds,
  clearSelection,
  query,
  context,
  openRequest,
  onOpenHandled,
  externalTriggerRef,
}: {
  datasetId: string;
  run: QualityRun;
  selectedIds: string[];
  clearSelection: () => void;
  query: ReviewPreview["query"];
  context: string;
  openRequest: number;
  onOpenHandled: () => void;
  externalTriggerRef: React.RefObject<HTMLElement | null>;
}) {
  const scopeId = useId();
  const decisionId = useId();
  const noteId = useId();
  const noteErrorId = useId();
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const owner = useDatasetOwner();
  const client = useQueryClient();
  const [url, setUrl] = useSearchParams();
  const batchId = url.get("quality_batch");
  const detail = useReviewBatch(datasetId, run.id, batchId);
  const members = useReviewMembers(datasetId, run.id, detail.data, 20);
  const memberItems = useMemo(
    () => members.data?.pages.flatMap((p) => p.items) ?? [],
    [members.data?.pages],
  );
  const memberTotal = members.data?.pages[0]?.total ?? null;
  const [form, setForm] = useState<{ ids: string[]; query: ReviewPreview["query"] } | null>(null);
  const [scope, setScope] = useState<"selected" | "filtered">("filtered");
  const [decision, setDecision] = useState<"open" | "confirmed" | "dismissed">("confirmed");
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState("");
  const [preview, setPreview] = useState<ReviewBatch | null>(null);
  const previewMembers = useReviewMembers(datasetId, run.id, preview ?? undefined, 20);
  const previewMemberItems = useMemo(
    () => previewMembers.data?.pages.flatMap((p) => p.items) ?? [],
    [previewMembers.data?.pages],
  );
  const previewMemberTotal = previewMembers.data?.pages[0]?.total ?? null;
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: previewSentinelRef,
    handleVisibleRange: handlePreviewVisibleRange,
    triggerNextPage: triggerPreviewNextPage,
  } = useVirtualInfiniteList({
    itemCount: previewMemberItems.length,
    estimateSize: 44,
    hasNextPage: Boolean(previewMembers.hasNextPage),
    isFetchingNextPage: previewMembers.isFetchingNextPage,
    isFetchNextPageError: previewMembers.isFetchNextPageError,
    fetchNextPage: () => previewMembers.fetchNextPage(),
    resetKey: `${preview?.id ?? ""}|preview`,
    scrollElementRef: previewScrollRef,
    enabled: Boolean(preview && !previewMembers.isLoading),
  });
  const membersScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: membersSentinelRef,
    handleVisibleRange: handleMembersVisibleRange,
    triggerNextPage: triggerMembersNextPage,
  } = useVirtualInfiniteList({
    itemCount: memberItems.length,
    estimateSize: 56,
    hasNextPage: Boolean(members.hasNextPage),
    isFetchingNextPage: members.isFetchingNextPage,
    isFetchNextPageError: members.isFetchNextPageError,
    fetchNextPage: () => members.fetchNextPage(),
    resetKey: `${detail.data?.id ?? ""}|members`,
    scrollElementRef: membersScrollRef,
    enabled: Boolean(detail.data && !members.isLoading),
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [job, setJob] = useState<string | null>(null);
  const [clock, setClock] = useState(Date.now());
  const alive = useRef(true);
  const operation = useRef(0);
  const contextRef = useRef(`${context}/${batchId ?? ""}`);
  contextRef.current = `${context}/${batchId ?? ""}`;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    operation.current++;
    setForm(null);
    setPreview(null);
    setNoteError("");
    setError(null);
    setPending(false);
    setJob(null);
  }, [context]);
  useEffect(() => {
    operation.current++;
    setError(null);
    setPending(false);
    setJob(null);
  }, [batchId]);
  useEffect(() => {
    if (!preview) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [preview]);
  useEffect(() => {
    if (detail.data && !reviewBatchActive(detail.data) && detail.data.status !== "preview") {
      void client.invalidateQueries({ queryKey: ["dataset-quality", datasetId] });
    }
  }, [client, datasetId, detail.data]);

  const active = ["pending", "running"].includes(run.status);

  useEffect(() => {
    if (!openRequest || active) return;
    setScope(selectedIds.length ? "selected" : "filtered");
    setDecision("confirmed");
    setNote("");
    setNoteError("");
    setPreview(null);
    setError(null);
    setForm({ ids: [...selectedIds], query: { ...query } });
    onOpenHandled();
  }, [active, onOpenHandled, openRequest, query, selectedIds]);

  function patchBatch(id: string | null) {
    setUrl((previous) => {
      const next = new URLSearchParams(previous);
      next.set("quality_run", run.id);
      if (id) next.set("quality_batch", id);
      else next.delete("quality_batch");
      return next;
    });
  }
  function closeForm() {
    operation.current++;
    setPending(false);
    setForm(null);
    setPreview(null);
    setNoteError("");
    setError(null);
  }
  function edit() {
    setPreview(null);
    setError(null);
  }
  async function perform(
    work: () => Promise<ReviewBatch | unknown>,
    done?: (value: ReviewBatch) => void,
  ) {
    if (pending) return;
    const token = ++operation.current,
      captured = contextRef.current;
    const current = () =>
      alive.current && token === operation.current && captured === contextRef.current;
    setPending(true);
    setError(null);
    try {
      owner.assert();
      const value = await work();
      owner.assert();
      if (!current()) return;
      await client.invalidateQueries({ queryKey: ["dataset-quality-review", datasetId, run.id] });
      owner.assert();
      if (current()) done?.(value as ReviewBatch);
    } catch (e) {
      if (current()) setError(e);
    } finally {
      if (current()) setPending(false);
    }
  }

  function handleGeneratePreview() {
    if (!form) return;
    if (!note.trim()) {
      setNoteError("请填写复核原因");
      noteInputRef.current?.focus();
      return;
    }
    if (scope === "selected" && !form.ids.length) {
      setError(new Error("当前没有已勾选的样本，请切换为「全部筛选结果」或返回勾选样本。"));
      return;
    }
    setNoteError("");
    const body: ReviewPreview = {
      scope,
      state: decision,
      note: note.trim(),
      query: form.query,
      result_ids: scope === "selected" ? form.ids : [],
    };
    void perform(
      () => api.preview(datasetId, run.id, body),
      (value) => {
        setPreview(value);
        setClock(Date.now());
      },
    );
  }

  const expired = !!preview && new Date(preview.expires_at).getTime() <= clock;
  const batch = detail.data;
  const batchStatusMeta = batch
    ? (statuses[batch.status] ?? { label: batch.status, variant: "outline" as const })
    : null;

  return (
    <>
      <SelectionBar
        placement="floating"
        count={selectedIds.length}
        label={`已选 ${selectedIds.length} / 200 项`}
        ariaLabel="质量结果批量操作"
        onClear={clearSelection}
        clearLabel="清空勾选"
      >
        <Button
          size="sm"
          variant="primary"
          disabled={active || pending}
          onClick={(e) => {
            externalTriggerRef.current = e.currentTarget;
            setScope("selected");
            setDecision("confirmed");
            setNote("");
            setNoteError("");
            setPreview(null);
            setError(null);
            setForm({ ids: [...selectedIds], query: { ...query } });
          }}
        >
          批量复核已选
        </Button>
      </SelectionBar>

      {!!(error && !form && !batchId) && <Failure error={error} />}

      <Modal
        open={!!form}
        onClose={closeForm}
        title="批量复核 · 固定范围"
        width={680}
        returnFocusRef={externalTriggerRef}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={closeForm}>
              关闭
            </Button>
            {preview ? (
              <Button
                size="sm"
                variant="primary"
                disabled={pending || expired || !preview.actionable_count}
                onClick={() => {
                  const frozen = preview;
                  void perform(
                    () => api.execute(datasetId, run.id, frozen),
                    (value) => {
                      closeForm();
                      clearSelection();
                      patchBatch(value.id);
                    },
                  );
                }}
              >
                {pending ? "正在提交…" : "按固定范围执行"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={pending}
                onClick={handleGeneratePreview}
              >
                {pending ? "正在生成…" : "生成影响预览"}
              </Button>
            )}
          </div>
        }
      >
        <div className="space-y-4">
          <p className="text-xs leading-relaxed text-muted-foreground">
            先固定本轮质量证据，再确认复核。已变化的复核修订会跳过并记录冲突；此操作仅更新复核决定与原因。
          </p>
          <div className="space-y-1.5">
            <label htmlFor={scopeId} className="block text-xs font-medium text-muted-foreground">
              选择范围
            </label>
            <NativeSelect
              id={scopeId}
              value={scope}
              disabled={pending}
              aria-describedby="bulk-scope-hint"
              wrapperClassName="w-full"
              onChange={(e) => {
                setScope(e.target.value as typeof scope);
                edit();
              }}
            >
              {!!form?.ids.length && <option value="selected">已勾选的结果</option>}
              <option value="filtered">全部筛选结果</option>
            </NativeSelect>
            <p id="bulk-scope-hint" className="text-xs leading-relaxed text-muted-foreground">
              {scope === "selected"
                ? `固定已勾选的 ${form?.ids.length ?? 0} 项，包含其他分页的勾选。`
                : "固定当前筛选命中的所有结果，包含其他分页；上限 10000 项。"}
            </p>
          </div>

          <div className="space-y-1.5">
            <label htmlFor={decisionId} className="block text-xs font-medium text-muted-foreground">
              复核决定
            </label>
            <NativeSelect
              id={decisionId}
              value={decision}
              disabled={pending}
              wrapperClassName="w-full"
              onChange={(e) => {
                setDecision(e.target.value as typeof decision);
                edit();
              }}
            >
              {Object.entries(decisions).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1.5">
            <label htmlFor={noteId} className="block text-xs font-medium text-muted-foreground">
              复核原因
            </label>
            <textarea
              ref={noteInputRef}
              id={noteId}
              className={textareaClass}
              rows={3}
              maxLength={2000}
              disabled={pending}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                if (noteError) setNoteError("");
                edit();
              }}
              aria-invalid={Boolean(noteError) || undefined}
              aria-describedby={noteError ? `${noteErrorId} bulk-note-hint` : "bulk-note-hint"}
            />
            {noteError && (
              <p id={noteErrorId} role="alert" className="text-xs text-status-danger">
                {noteError}
              </p>
            )}
            <p id="bulk-note-hint" className="text-xs text-muted-foreground">
              必填。每个成功处理的成员都会保留此原因和独立审计记录。
            </p>
          </div>

          {preview && (
            <section
              aria-label="固定范围影响预览"
              className="space-y-3 border-t border-border pt-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">固定范围影响预览</h3>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => setPreview(null)}
                >
                  重新生成预览
                </Button>
              </div>
              <Counts batch={preview} />
              <p className="text-xs tabular-nums text-muted-foreground">
                {decisions[preview.decision]} · 预览有效至 {formatDateTimeZh(preview.expires_at)}
              </p>
              {!!preview.historical_count && (
                <p className="text-xs leading-relaxed text-status-caution">
                  包含 {preview.historical_count}{" "}
                  项历史证据，其当前样本绑定已变化或删除。复核决定只关联预览固定的旧证据。
                </p>
              )}
              {!!preview.summary.blocked_count && (
                <p className="text-xs text-status-caution">
                  检测未完成的成员将保留为跳过，不会在稍后自动纳入执行。
                </p>
              )}
              {expired && (
                <p role="alert" className="text-xs text-status-caution">
                  预览已过期，请重新生成。
                </p>
              )}
              <details>
                <summary className="cursor-pointer py-1.5 text-sm font-medium text-foreground">
                  查看固定名单
                </summary>
                {!!previewMembers.error && <Failure error={previewMembers.error} />}
                {previewMembers.isLoading && (
                  <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
                    正在加载固定成员…
                  </p>
                )}
                <VirtualTableViewport
                  items={previewMemberItems}
                  getItemKey={(member) => member.id}
                  columnCount={3}
                  estimateSize={44}
                  className="mt-2 max-h-60 overflow-x-auto border-t border-border"
                  tableClassName={listStyles.table}
                  scrollElementRef={previewScrollRef}
                  sentinelRef={previewSentinelRef}
                  onVisibleRangeChange={handlePreviewVisibleRange}
                  header={
                    <tr>
                      <th scope="col">固定样本</th>
                      <th scope="col" className="text-end">
                        预期复核修订
                      </th>
                      <th scope="col">可处理性</th>
                    </tr>
                  }
                  renderRow={(member) => (
                    <tr key={member.id}>
                      <td className="max-w-64 break-all">
                        {String(member.snapshot.file_name ?? "历史样本")}
                      </td>
                      <td className={listStyles.numericCell}>
                        {String(member.snapshot.review_revision ?? 0)}
                      </td>
                      <td>
                        {member.state === "blocked" ? "检测未完成，将跳过" : "按固定证据检查"}
                      </td>
                    </tr>
                  )}
                  footer={
                    <VirtualListFooter
                      loadedCount={previewMemberItems.length}
                      total={previewMemberTotal}
                      hasNextPage={Boolean(previewMembers.hasNextPage)}
                      isFetchingNextPage={previewMembers.isFetchingNextPage}
                      isFetchNextPageError={previewMembers.isFetchNextPageError}
                      onRetryNextPage={() => void previewMembers.fetchNextPage()}
                      onLoadMore={triggerPreviewNextPage}
                      loadMoreLabel="加载更多预览成员"
                    />
                  }
                />
              </details>
            </section>
          )}
          {!!error && <Failure error={error} />}
        </div>
      </Modal>

      <Modal
        open={!!batchId}
        onClose={() => {
          operation.current++;
          setPending(false);
          setError(null);
          patchBatch(null);
        }}
        title="批量复核记录"
        width={880}
        returnFocusRef={externalTriggerRef}
      >
        <div className="space-y-4">
          {!!(detail.error || members.error || error) && (
            <Failure error={detail.error || members.error || error} />
          )}
          {detail.isLoading && (
            <p role="status" className="text-sm text-muted-foreground">
              正在加载固定范围…
            </p>
          )}
          {batch && batchStatusMeta && (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={batchStatusMeta.variant} dot>
                      {batchStatusMeta.label}
                    </Badge>
                    <Badge variant={decisionVariants[batch.decision] ?? "outline"}>
                      {decisions[batch.decision] ?? batch.decision}
                    </Badge>
                  </div>
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {formatDateTimeZh(batch.created_at)} · 已处理 {batch.processed} / {batch.total}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {batch.async_job_id && (
                    <Button size="sm" variant="ghost" onClick={() => setJob(batch.async_job_id!)}>
                      任务详情
                    </Button>
                  )}
                  {reviewBatchActive(batch) && batch.async_job_id && (
                    <Button
                      size="sm"
                      disabled={pending}
                      onClick={() => {
                        void perform(() => asyncJobsApi.cancel(batch.async_job_id!));
                      }}
                    >
                      取消执行
                    </Button>
                  )}
                  {["failed", "cancelled"].includes(batch.status) &&
                    batch.processed < batch.total && (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={pending}
                        onClick={() => {
                          void perform(() => api.resume(datasetId, run.id, batch.id));
                        }}
                      >
                        恢复未完成项
                      </Button>
                    )}
                </div>
              </div>
              <Counts batch={batch} />
              <p className="whitespace-pre-wrap break-words text-sm">{batch.note}</p>
              {batch.status === "preview" && (
                <p className="text-xs text-muted-foreground">
                  此预览尚未执行。如需操作，请关闭记录后重新生成影响预览。
                </p>
              )}
              {!!batch.error_code && (
                <p role="status" className="text-xs text-status-caution">
                  {errors[batch.error_code] ?? "执行已中断，请查看任务记录。"}
                </p>
              )}
              {batch.summary.partial === true && (
                <p className="text-xs text-status-caution">
                  冲突与检测未完成的成员已跳过；恢复只处理尚未处理的固定成员。
                </p>
              )}
              {!!batch.historical_count && (
                <p className="text-xs text-muted-foreground">
                  包含 {batch.historical_count} 项历史证据，决定不会转移到新内容。
                </p>
              )}
              <div className="border-t border-border">
                <VirtualTableViewport
                  items={memberItems}
                  getItemKey={(member) => member.id}
                  columnCount={3}
                  estimateSize={56}
                  className="max-h-80 overflow-x-auto"
                  tableClassName={cn(listStyles.table, "min-w-xl")}
                  scrollElementRef={membersScrollRef}
                  sentinelRef={membersSentinelRef}
                  onVisibleRangeChange={handleMembersVisibleRange}
                  header={
                    <tr>
                      <th scope="col">固定样本</th>
                      <th scope="col">处理结果</th>
                      <th scope="col" className="text-end">
                        复核修订
                      </th>
                    </tr>
                  }
                  renderRow={(member) => (
                    <tr key={member.id}>
                      <td>
                        <p className="max-w-64 break-all">
                          {String(member.snapshot.file_name ?? "历史样本")}
                        </p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {member.snapshot.historical === true ? "历史证据" : "预览固定证据"}
                        </p>
                      </td>
                      <td>{outcomes[member.state] ?? member.state}</td>
                      <td className={listStyles.numericCell}>
                        {String(member.snapshot.review_revision ?? 0)} →{" "}
                        {member.applied_revision ?? "—"}
                      </td>
                    </tr>
                  )}
                  footer={
                    <VirtualListFooter
                      loadedCount={memberItems.length}
                      total={memberTotal}
                      hasNextPage={Boolean(members.hasNextPage)}
                      isFetchingNextPage={members.isFetchingNextPage}
                      isFetchNextPageError={members.isFetchNextPageError}
                      onRetryNextPage={() => void members.fetchNextPage()}
                      onLoadMore={triggerMembersNextPage}
                      loadMoreLabel="加载更多固定成员"
                    />
                  }
                />
              </div>
            </>
          )}
        </div>
      </Modal>
      {job && <AsyncJobDetailModal jobId={job} onClose={() => setJob(null)} />}
    </>
  );
}
