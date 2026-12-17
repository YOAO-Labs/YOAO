import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import type {
  BulkClearMode,
  BulkClearResponse,
  PreannotateQueueItem,
} from "@/api/adminPreannotate";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { Modal } from "@/components/ui/Modal";
import { SearchInput } from "@/components/ui/SearchInput";
import { SelectionBar, SelectionCheckbox } from "@/components/ui/SelectionBar";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { useBulkPreannotateClear } from "@/hooks/useBulkPreannotateActions";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import {
  QUEUE_SEARCH_WIDTH,
  QueueRefreshButton,
  QueueStateSurface,
  QueueToolbar,
  queueTableSurfaceClass,
} from "./PreannotateQueuePrimitives";

type SortKey = "last_run_at" | "total_tasks" | "prediction_count" | "failed_count";
type SortDir = "asc" | "desc";

type DisplayRow =
  | {
      kind: "group";
      key: string;
      id: string;
      name: string;
      displayId: string | null;
      totalBatches: number;
      totalTasks: number;
      totalFailed: number;
      isCollapsed: boolean;
    }
  | { kind: "batch"; key: string; item: PreannotateQueueItem };

interface Props {
  items: PreannotateQueueItem[];
  total?: number | null;
  isLoading: boolean;
  isError?: boolean;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  hideProjectColumn?: boolean;
  fillHeight?: boolean;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  isFetchNextPageError?: boolean;
  onFetchNextPage?: () => void;
  resetKey?: string;
  onRetryBatch?: (batchId: string, projectId: string) => void;
  headerActions?: ReactNode;
}

export function HistoryTable({
  items,
  total = null,
  isLoading,
  isError = false,
  isRefreshing = false,
  onRefresh,
  hideProjectColumn = false,
  fillHeight = false,
  hasNextPage = false,
  isFetchingNextPage = false,
  isFetchNextPageError = false,
  onFetchNextPage,
  resetKey,
  onRetryBatch,
  headerActions,
}: Props) {
  const navigate = useNavigate();
  const location = useLocation();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("last_run_at");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmMode, setConfirmMode] = useState<BulkClearMode | null>(null);
  const [reasonInput, setReasonInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [bulkResult, setBulkResult] = useState<BulkClearResponse | null>(null);
  const bulkClear = useBulkPreannotateClear();

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    if (!s) return items;
    return items.filter(
      (it) =>
        it.batch_name.toLowerCase().includes(s) ||
        it.project_name.toLowerCase().includes(s) ||
        (it.project_display_id ?? "").toLowerCase().includes(s),
    );
  }, [items, search]);

  const sorted = useMemo(() => {
    const arr = [...filtered];
    arr.sort((a, b) => {
      const av = sortValue(a, sortKey);
      const bv = sortValue(b, sortKey);
      if (av === bv) return 0;
      const cmp = av < bv ? -1 : 1;
      return sortDir === "asc" ? cmp : -cmp;
    });
    return arr;
  }, [filtered, sortKey, sortDir]);

  const grouped = useMemo(() => {
    const m = new Map<
      string,
      { name: string; displayId: string | null; batches: PreannotateQueueItem[] }
    >();
    for (const it of sorted) {
      const k = it.project_id;
      const cur = m.get(k);
      if (cur) cur.batches.push(it);
      else
        m.set(k, {
          name: it.project_name,
          displayId: it.project_display_id ?? null,
          batches: [it],
        });
    }
    return Array.from(m.entries()).map(([id, g]) => ({ id, ...g }));
  }, [sorted]);

  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const displayRows = useMemo<DisplayRow[]>(() => {
    if (hideProjectColumn) {
      return sorted.map((item) => ({ kind: "batch", key: item.batch_id, item }));
    }
    const rows: DisplayRow[] = [];
    for (const g of grouped) {
      const isCollapsed = collapsed.has(g.id);
      rows.push({
        kind: "group",
        key: `g:${g.id}`,
        id: g.id,
        name: g.name,
        displayId: g.displayId,
        totalBatches: g.batches.length,
        totalTasks: g.batches.reduce((s, b) => s + b.total_tasks, 0),
        totalFailed: g.batches.reduce((s, b) => s + b.failed_count, 0),
        isCollapsed,
      });
      if (!isCollapsed) {
        for (const item of g.batches) {
          rows.push({ kind: "batch", key: item.batch_id, item });
        }
      }
    }
    return rows;
  }, [grouped, collapsed, hideProjectColumn, sorted]);

  const infinite = useVirtualInfiniteList({
    itemCount: displayRows.length,
    estimateSize: 52,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage: () => onFetchNextPage?.(),
    resetKey: `${resetKey ?? ""}\0${search}`,
    scrollElementRef: scrollRef,
    enabled: Boolean(onFetchNextPage),
  });

  const toggleProject = (pid: string) => {
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(pid)) n.delete(pid);
      else n.add(pid);
      return n;
    });
  };

  const onSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("desc");
    }
  };

  const sortIndicator = (key: SortKey) => {
    if (sortKey !== key) return null;
    return <span className="text-foreground">{sortDir === "asc" ? "↑" : "↓"}</span>;
  };

  const toggleOne = (bid: string) => {
    setSelectedIds((s) => {
      const n = new Set(s);
      if (n.has(bid)) n.delete(bid);
      else n.add(bid);
      return n;
    });
  };

  const allBatchIds = sorted.map((it) => it.batch_id);
  const allSelected = allBatchIds.length > 0 && allBatchIds.every((id) => selectedIds.has(id));
  const someSelected = allBatchIds.length > 0 && allBatchIds.some((id) => selectedIds.has(id));
  const toggleAll = () => {
    setSelectedIds((s) => {
      const n = new Set(s);
      if (allSelected) {
        for (const id of allBatchIds) n.delete(id);
      } else {
        for (const id of allBatchIds) n.add(id);
      }
      return n;
    });
  };

  const clearSelection = () => setSelectedIds(new Set());
  const confirmTriggerRef = useRef<HTMLElement | null>(null);

  const openConfirm = (mode: BulkClearMode, triggerEl?: HTMLElement | null) => {
    confirmTriggerRef.current =
      triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setConfirmMode(mode);
    setReasonInput("");
    setBulkResult(null);
  };

  const closeConfirm = () => {
    setConfirmMode(null);
    setReasonInput("");
  };

  const submitBulk = async () => {
    if (!confirmMode) return;
    const trimmed = reasonInput.trim();
    if (trimmed.length < 10) return;
    if (submitting) return;
    setSubmitting(true);
    const batchIds = Array.from(selectedIds);
    const res: BulkClearResponse = { succeeded: [], skipped: [], failed: [] };
    try {
      for (let start = 0; start < batchIds.length; start += 50) {
        const chunk = batchIds.slice(start, start + 50);
        try {
          const next = await bulkClear.mutateAsync({
            batch_ids: chunk,
            mode: confirmMode,
            reason: trimmed,
          });
          res.succeeded.push(...next.succeeded);
          res.skipped.push(...next.skipped);
          res.failed.push(...next.failed);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "批量操作失败";
          res.failed.push(...chunk.map((batch_id) => ({ batch_id, reason })));
        }
      }
    } finally {
      setSubmitting(false);
    }
    setBulkResult(res);
    if (res.failed.length === 0 && res.skipped.length === 0) {
      setConfirmMode(null);
      setReasonInput("");
      clearSelection();
    } else {
      setSelectedIds((s) => {
        const n = new Set(s);
        for (const id of res.succeeded) n.delete(id);
        return n;
      });
    }
  };

  const columnCount = hideProjectColumn ? 7 : 8;
  const totalDisplay = total ?? items.length;
  const countText = search.trim()
    ? `匹配 ${filtered.length} / 共 ${totalDisplay} 条`
    : `共 ${totalDisplay} 条`;

  return (
    <section
      aria-label="已预标就绪批次"
      className={fillHeight ? `${listStyles.pane} gap-3` : "flex flex-col gap-3"}
    >
      <QueueToolbar
        title="已预标就绪批次"
        countText={countText}
        controls={
          <>
            <SearchInput
              type="search"
              ariaLabel="搜索已就绪批次"
              value={search}
              onChange={setSearch}
              placeholder={hideProjectColumn ? "搜索批次名称…" : "搜索批次/项目..."}
              width={QUEUE_SEARCH_WIDTH}
            />
            {headerActions}
            {onRefresh && (
              <QueueRefreshButton
                ariaLabel="刷新已就绪批次"
                isFetching={isRefreshing}
                onClick={onRefresh}
              />
            )}
          </>
        }
      />

      {isLoading ? (
        <QueueStateSurface state={{ kind: "loading", message: "正在加载已就绪批次…" }} />
      ) : isError ? (
        <QueueStateSurface
          state={{
            kind: "error",
            title: "已就绪批次加载失败",
            description: "请检查网络连接，或点击重新加载获取最新批次状态。",
            onRetry: onRefresh,
            isRetrying: isRefreshing,
          }}
        />
      ) : items.length === 0 ? (
        <QueueStateSurface
          state={{
            kind: "empty",
            icon: "sparkles",
            title: "暂无已预标就绪批次",
            description: hideProjectColumn
              ? "在「执行预标」页完成批量推理后，达到就绪状态的批次会汇总在这里。"
              : "任意项目完成批量预标后，达到就绪状态的批次会汇总在这里。",
          }}
        />
      ) : sorted.length === 0 ? (
        <QueueStateSurface
          state={{
            kind: "empty",
            title: "当前搜索条件下没有匹配的批次",
            description: "可调整批次或项目关键词后重试。",
            action: (
              <Button type="button" size="sm" variant="default" onClick={() => setSearch("")}>
                清除搜索
              </Button>
            ),
          }}
        />
      ) : (
        <div
          className={queueTableSurfaceClass({
            fillHeight,
            itemCount: displayRows.length,
          })}
        >
          <VirtualTableViewport
            items={displayRows}
            getItemKey={(row) => row.key}
            columnCount={columnCount}
            estimateSize={52}
            tableAriaLabel="AI 预标已就绪批次"
            tableClassName={listStyles.table}
            scrollElementRef={scrollRef}
            sentinelRef={infinite.sentinelRef}
            onVisibleRangeChange={infinite.handleVisibleRange}
            footer={
              onFetchNextPage ? (
                <VirtualListFooter
                  loadedCount={items.length}
                  total={total}
                  hasNextPage={hasNextPage}
                  isFetchingNextPage={isFetchingNextPage}
                  isFetchNextPageError={isFetchNextPageError}
                  onRetryNextPage={onFetchNextPage}
                  onLoadMore={infinite.triggerNextPage}
                  loadMoreLabel="加载更多批次"
                />
              ) : undefined
            }
            header={
              <tr>
                <th className="w-10">
                  <SelectionCheckbox
                    aria-label="全选"
                    checked={allSelected}
                    indeterminate={someSelected && !allSelected}
                    onChange={toggleAll}
                  />
                </th>
                {!hideProjectColumn && <th>项目</th>}
                <th>批次</th>
                <SortableNumericHeader
                  label="总数"
                  active={sortKey === "total_tasks"}
                  sortDir={sortDir}
                  indicator={sortIndicator("total_tasks")}
                  onClick={() => onSort("total_tasks")}
                />
                <SortableNumericHeader
                  label="已预标"
                  active={sortKey === "prediction_count"}
                  sortDir={sortDir}
                  indicator={sortIndicator("prediction_count")}
                  onClick={() => onSort("prediction_count")}
                />
                <SortableNumericHeader
                  label="失败"
                  active={sortKey === "failed_count"}
                  sortDir={sortDir}
                  indicator={sortIndicator("failed_count")}
                  onClick={() => onSort("failed_count")}
                />
                <SortableNumericHeader
                  label="最近预标"
                  active={sortKey === "last_run_at"}
                  sortDir={sortDir}
                  indicator={sortIndicator("last_run_at")}
                  onClick={() => onSort("last_run_at")}
                />
                <th className="text-end">操作</th>
              </tr>
            }
            renderRow={(row) => {
              if (row.kind === "group") {
                return (
                  <tr key={row.key} className="bg-muted/30">
                    <td colSpan={columnCount} className="py-2!">
                      <button
                        type="button"
                        aria-expanded={!row.isCollapsed}
                        onClick={() => toggleProject(row.id)}
                        className="inline-flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-start text-xs text-foreground [font:inherit]"
                      >
                        <Icon
                          name={row.isCollapsed ? "chevRight" : "chevDown"}
                          size={14}
                          className={cn(
                            "text-muted-foreground",
                            row.isCollapsed && "rtl:-scale-x-100",
                          )}
                        />
                        <span className="font-semibold text-foreground">{row.name}</span>
                        {row.displayId && (
                          <span className="font-mono text-xs text-muted-foreground">
                            ({row.displayId})
                          </span>
                        )}
                        <span className="text-muted-foreground tabular-nums">
                          · {row.totalBatches} 批 · {row.totalTasks} 任务
                          {row.totalFailed > 0 && (
                            <span className="ms-1.5 text-status-danger">
                              · {row.totalFailed} 失败
                            </span>
                          )}
                        </span>
                      </button>
                    </td>
                  </tr>
                );
              }
              const it = row.item;
              const isSel = selectedIds.has(it.batch_id);
              return (
                <tr key={it.batch_id} data-selected={isSel || undefined}>
                  <td className="w-10">
                    <SelectionCheckbox
                      aria-label={`选择 ${it.batch_name}`}
                      checked={isSel}
                      onChange={() => toggleOne(it.batch_id)}
                    />
                  </td>
                  {!hideProjectColumn && (
                    <td className="ps-7 text-xs text-muted-foreground" aria-hidden="true">
                      ↳
                    </td>
                  )}
                  <td className="font-medium text-foreground">{it.batch_name}</td>
                  <td className={listStyles.numericCell}>{it.total_tasks}</td>
                  <td className={listStyles.numericCell}>
                    <Badge variant="ai">{it.prediction_count}</Badge>
                  </td>
                  <td className={listStyles.numericCell}>
                    {it.failed_count > 0 ? (
                      <Badge variant="danger">{it.failed_count}</Badge>
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </td>
                  <td className={`${listStyles.numericCell} text-xs text-muted-foreground`}>
                    {formatRelative(it.last_run_at)}
                  </td>
                  <td className="whitespace-nowrap text-end">
                    <div className="inline-flex items-center justify-end gap-1">
                      {it.can_retry && (
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          aria-label={`重试 ${it.batch_name} 的失败预测`}
                          onClick={() => {
                            if (onRetryBatch) {
                              onRetryBatch(it.batch_id, it.project_id);
                              return;
                            }
                            navigate(
                              `/projects/${encodeURIComponent(it.project_id)}/preannotate?tab=failures&batch_id=${encodeURIComponent(it.batch_id)}`,
                            );
                          }}
                          title="查看并重试该批次失败预测"
                        >
                          重试失败
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={`打开工作台审核 ${it.batch_name}`}
                        onClick={() =>
                          navigate(
                            buildWorkbenchUrl(it.project_id, {
                              batchId: it.batch_id,
                              returnTo: currentWorkbenchReturnTo(location),
                            }),
                          )
                        }
                        title="打开工作台接管审核"
                      >
                        工作台
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            }}
          />
        </div>
      )}

      <SelectionBar
        placement="floating"
        count={selectedIds.size}
        label={`已选 ${selectedIds.size} 项`}
        ariaLabel="已就绪批次批量操作"
        onClear={clearSelection}
        clearLabel="清除"
      >
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={(e) => openConfirm("predictions_only", e.currentTarget)}
          title="清空预测；已预标批次恢复为进行中"
        >
          <Icon name="refresh" size={14} /> 批量重激活
        </Button>
        <Button
          type="button"
          size="sm"
          variant="danger"
          onClick={(e) => openConfirm("reset_to_draft", e.currentTarget)}
          title="重置批次状态并清理预标结果"
        >
          <Icon name="trash" size={14} /> 批量重置为草稿
        </Button>
      </SelectionBar>

      <Modal
        open={confirmMode !== null}
        onClose={() => {
          if (!submitting) closeConfirm();
        }}
        title={confirmMode === "reset_to_draft" ? "批量重置为草稿" : "批量清空预测"}
        width={520}
        returnFocusRef={confirmTriggerRef}
      >
        {bulkResult ? (
          <BulkResultView result={bulkResult} onClose={closeConfirm} />
        ) : (
          <BulkConfirmForm
            mode={confirmMode}
            count={selectedIds.size}
            reason={reasonInput}
            onReasonChange={setReasonInput}
            onCancel={closeConfirm}
            onSubmit={submitBulk}
            isPending={submitting}
            error={bulkClear.error instanceof Error ? bulkClear.error.message : null}
          />
        )}
      </Modal>
    </section>
  );
}

function SortableNumericHeader({
  label,
  active,
  sortDir,
  indicator,
  onClick,
}: {
  label: string;
  active: boolean;
  sortDir: SortDir;
  indicator: ReactNode;
  onClick: () => void;
}) {
  return (
    <th
      aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
      className="p-0! text-end"
    >
      <button
        type="button"
        className="inline-flex h-9 w-full cursor-pointer items-center justify-end gap-1 border-0 bg-transparent px-3 py-2 text-inherit [font:inherit] transition-colors hover:text-foreground"
        onClick={onClick}
      >
        <span>{label}</span>
        {indicator}
      </button>
    </th>
  );
}

function BulkConfirmForm(props: {
  mode: BulkClearMode | null;
  count: number;
  reason: string;
  onReasonChange: (v: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  isPending: boolean;
  error: string | null;
}) {
  const reasonId = useId();
  const isDestructive = props.mode === "reset_to_draft";
  const tooShort = props.reason.trim().length < 10;
  return (
    <div className="flex flex-col gap-3 text-xs">
      <p className="m-0 text-muted-foreground">
        将对 <span className="font-semibold text-foreground tabular-nums">{props.count}</span>{" "}
        个批次执行
        {isDestructive ? (
          <span className="font-semibold text-status-danger"> 重置为草稿</span>
        ) : (
          <span className="font-semibold text-status-info"> 清空预测</span>
        )}
        操作：
      </p>
      <ul className="m-0 list-disc space-y-1 ps-4 text-muted-foreground">
        {isDestructive ? (
          <>
            <li>
              批次恢复为草稿，清除批次审核意见、审核人和审核时间；非待处理任务恢复为待处理并清除审核提交信息。
            </li>
            <li>清除任务锁、预测和失败预测；取消排队中或运行中的批次预标任务并删除其记录。</li>
            <li>移除基于预测的已采纳标注；人工标注保留。</li>
            <li>保留有效分派及单独指定的分派；不再具有相应项目角色的非单独指定分派会被清除。</li>
          </>
        ) : (
          <>
            <li>清除预测和失败预测；取消排队中或运行中的批次预标任务并删除其记录。</li>
            <li>已预标批次恢复为进行中，其他批次状态不变。</li>
            <li>任务状态、分派、标注和任务锁保留；标注与预测的关联会解除。</li>
          </>
        )}
      </ul>
      <label className="flex flex-col gap-1" htmlFor={reasonId}>
        <span id={`${reasonId}-label`} className="text-xs font-medium text-muted-foreground">
          原因
        </span>
        <textarea
          id={reasonId}
          aria-labelledby={`${reasonId}-label`}
          aria-describedby={`${reasonId}-hint`}
          value={props.reason}
          onChange={(e) => props.onReasonChange(e.target.value)}
          rows={3}
          placeholder="例：批次配置错误，需要重新跑一次预标"
          className="resize-y rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) py-2 text-sm text-foreground placeholder:text-muted-foreground"
        />
        <span id={`${reasonId}-hint`} className="text-xs leading-relaxed text-muted-foreground">
          至少 10 字，将写入审计日志。
        </span>
      </label>
      {props.error && (
        <div className="text-xs text-status-danger">
          <CopyableError message={props.error} />
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={props.onCancel}
          disabled={props.isPending}
        >
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          variant={isDestructive ? "danger" : "primary"}
          onClick={props.onSubmit}
          disabled={tooShort || props.isPending}
        >
          {props.isPending ? "执行中..." : "确认"}
        </Button>
      </div>
    </div>
  );
}

function BulkResultView(props: { result: BulkClearResponse; onClose: () => void }) {
  const { succeeded, skipped, failed } = props.result;
  return (
    <div data-testid="bulk-result" className="flex flex-col gap-2.5 text-xs">
      <div className="tabular-nums">
        <span className="font-semibold text-foreground">{succeeded.length}</span> 成功 ·{" "}
        <span className="text-status-caution">{skipped.length} 跳过</span> ·{" "}
        <span className="text-status-danger">{failed.length} 失败</span>
      </div>
      {skipped.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            跳过详情 ({skipped.length})
          </summary>
          <ul className="mt-1 mb-0 list-disc space-y-1 ps-4 text-xs text-muted-foreground">
            {skipped.map((it) => (
              <li key={it.batch_id}>
                <code className="font-mono">{it.batch_id.slice(0, 8)}</code> — {it.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {failed.length > 0 && (
        <details open>
          <summary className="cursor-pointer text-status-danger">
            失败详情 ({failed.length})
          </summary>
          <ul className="mt-1 mb-0 list-disc space-y-1 ps-4 text-xs text-status-danger">
            {failed.map((it) => (
              <li key={it.batch_id}>
                <CopyableError message={`${it.batch_id} — ${it.reason}`} />
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={props.onClose}>
          关闭
        </Button>
      </div>
    </div>
  );
}

function sortValue(it: PreannotateQueueItem, key: SortKey): number | string {
  switch (key) {
    case "total_tasks":
      return it.total_tasks;
    case "prediction_count":
      return it.prediction_count;
    case "failed_count":
      return it.failed_count;
    case "last_run_at":
      return it.last_run_at ? Date.parse(it.last_run_at) : 0;
  }
}

function formatRelative(iso: string | null | undefined): string {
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
