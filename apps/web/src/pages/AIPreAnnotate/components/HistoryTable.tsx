import { listStyles } from "@/components/ui/listStyles";
import { CopyableError } from "@/components/ui/CopyableError";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";

import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { SelectionBar, SelectionCheckbox } from "@/components/ui/SelectionBar";
import type {
  PreannotateQueueItem,
  BulkClearMode,
  BulkClearResponse,
} from "@/api/adminPreannotate";
import { useBulkPreannotateClear } from "@/hooks/useBulkPreannotateActions";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import styles from "./HistoryTable.module.css";

type SortKey = "last_run_at" | "total_tasks" | "prediction_count" | "failed_count";
type SortDir = "asc" | "desc";

interface Props {
  items: PreannotateQueueItem[];
  total?: number | null;
  isLoading: boolean;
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
  const displayRows = useMemo(() => {
    const rows: Array<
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
      | { kind: "batch"; key: string; item: PreannotateQueueItem }
    > = [];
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
  }, [grouped, collapsed]);
  const infinite = useVirtualInfiniteList({
    itemCount: displayRows.length,
    estimateSize: 46,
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
    return <span className={styles.sortIndicator}>{sortDir === "asc" ? "↑" : "↓"}</span>;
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

  return (
    <section>
      <div className={styles.cardHeader}>
        <span>
          AI 预标已就绪批次（{search.trim() ? filtered.length : (total ?? filtered.length)}）
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            aria-label="搜索已就绪批次"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
            placeholder="搜索批次/项目..."
            className={styles.searchInput}
          />
          {headerActions}
        </div>
      </div>
      <div className={styles.cardBody}>
        {isLoading ? (
          <div className={styles.message}>加载中…</div>
        ) : items.length === 0 ? (
          <EmptyState />
        ) : sorted.length === 0 ? (
          <div className={styles.message}>无匹配批次（搜索：{search}）</div>
        ) : (
          <VirtualTableViewport
            items={displayRows}
            getItemKey={(row) => row.key}
            columnCount={8}
            estimateSize={46}
            tableAriaLabel="AI 预标已就绪批次"
            className={`${listStyles.surface} max-h-[min(60dvh,36rem)]`}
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
              <tr className={styles.headerRow}>
                <th className={`${styles.tableHeaderCell} ${styles.checkboxHeaderCell}`}>
                  <SelectionCheckbox
                    aria-label="全选"
                    checked={allSelected}
                    indeterminate={someSelected && !allSelected}
                    onChange={toggleAll}
                  />
                </th>
                <th className={styles.tableHeaderCell}>项目</th>
                <th className={styles.tableHeaderCell}>批次</th>
                <th
                  aria-sort={
                    sortKey === "total_tasks"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                  className={styles.sortableHeaderCell}
                >
                  <button
                    type="button"
                    className={styles.sortButton}
                    onClick={() => onSort("total_tasks")}
                  >
                    总数{sortIndicator("total_tasks")}
                  </button>
                </th>
                <th
                  aria-sort={
                    sortKey === "prediction_count"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                  className={styles.sortableHeaderCell}
                >
                  <button
                    type="button"
                    className={styles.sortButton}
                    onClick={() => onSort("prediction_count")}
                  >
                    已预标{sortIndicator("prediction_count")}
                  </button>
                </th>
                <th
                  aria-sort={
                    sortKey === "failed_count"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                  className={styles.sortableHeaderCell}
                >
                  <button
                    type="button"
                    className={styles.sortButton}
                    onClick={() => onSort("failed_count")}
                  >
                    失败{sortIndicator("failed_count")}
                  </button>
                </th>
                <th
                  aria-sort={
                    sortKey === "last_run_at"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                  className={styles.sortableHeaderCell}
                >
                  <button
                    type="button"
                    className={styles.sortButton}
                    onClick={() => onSort("last_run_at")}
                  >
                    最近预标{sortIndicator("last_run_at")}
                  </button>
                </th>
                <th className={styles.tableHeaderCell}>操作</th>
              </tr>
            }
            renderRow={(row) => {
              if (row.kind === "group") {
                return (
                  <tr key={row.key} className={styles.groupRow}>
                    <td colSpan={8} className={styles.groupCell}>
                      <button
                        type="button"
                        aria-expanded={!row.isCollapsed}
                        onClick={() => toggleProject(row.id)}
                        className={`${styles.groupLabel} w-full cursor-pointer border-0 bg-transparent p-0 text-left [font:inherit] text-inherit`}
                      >
                        <Icon name={row.isCollapsed ? "chevRight" : "chevDown"} size={11} />
                        <strong>{row.name}</strong>
                        {row.displayId && <span className={styles.subtle}>({row.displayId})</span>}
                        <span className={styles.mutedText}>
                          · {row.totalBatches} 批 · {row.totalTasks} 任务
                          {row.totalFailed > 0 && (
                            <span className={styles.failedCount}>· {row.totalFailed} 失败</span>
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
                <tr
                  key={it.batch_id}
                  data-selected={isSel || undefined}
                  className={isSel ? styles.selectedRow : undefined}
                >
                  <td className={styles.tableCell}>
                    <SelectionCheckbox
                      aria-label={`选择 ${it.batch_name}`}
                      checked={isSel}
                      onChange={() => toggleOne(it.batch_id)}
                    />
                  </td>
                  <td className={`${styles.tableCell} ${styles.childMarkerCell}`}>↳</td>
                  <td className={styles.tableCell}>{it.batch_name}</td>
                  <td className={`${styles.tableCell} ${styles.numeric}`}>{it.total_tasks}</td>
                  <td className={styles.tableCell}>
                    <Badge variant="ai">{it.prediction_count}</Badge>
                  </td>
                  <td className={styles.tableCell}>
                    {it.failed_count > 0 ? (
                      <Badge variant="danger">{it.failed_count}</Badge>
                    ) : (
                      <span className={styles.subtle}>0</span>
                    )}
                  </td>
                  <td className={`${styles.tableCell} ${styles.mutedCell}`}>
                    {formatRelative(it.last_run_at)}
                  </td>
                  <td className={styles.tableCell}>
                    <div className={styles.rowActions}>
                      <Button
                        size="sm"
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
                        <Icon name="chevRight" size={11} />
                      </Button>
                      {it.can_retry && (
                        <Button
                          size="sm"
                          variant="ghost"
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
                          <Icon name="refresh" size={11} />
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            }}
          />
        )}
      </div>

      <SelectionBar
        placement="floating"
        count={selectedIds.size}
        label={`已选 ${selectedIds.size} 项`}
        ariaLabel="已就绪批次批量操作"
        onClear={clearSelection}
        clearLabel="清除"
      >
        <Button
          size="sm"
          variant="ghost"
          onClick={(e) => openConfirm("predictions_only", e.currentTarget)}
          title="清空预测；已预标批次恢复为进行中"
        >
          <Icon name="refresh" size={11} /> 批量重激活
        </Button>
        <Button
          size="sm"
          variant="danger"
          onClick={(e) => openConfirm("reset_to_draft", e.currentTarget)}
          title="重置批次状态并清理预标结果"
        >
          <Icon name="trash" size={11} /> 批量重置为草稿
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
    <div className={styles.confirmForm}>
      <p className={styles.confirmCopy}>
        将对 <strong>{props.count}</strong> 个批次执行
        {isDestructive ? (
          <strong className={styles.dangerText}> 重置为草稿</strong>
        ) : (
          <strong className={styles.aiText}> 清空预测</strong>
        )}
        操作：
      </p>
      <ul className={styles.confirmList}>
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
      <label className={styles.field} htmlFor={reasonId}>
        <span id={`${reasonId}-label`} className={styles.fieldLabel}>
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
          className={styles.textarea}
        />
        <span id={`${reasonId}-hint`} className="text-xs text-muted-foreground leading-relaxed">
          至少 10 字，将写入审计日志。
        </span>
      </label>
      {props.error && (
        <div className={styles.errorText}>
          <CopyableError message={props.error} />
        </div>
      )}
      <div className={styles.formActions}>
        <Button size="sm" variant="ghost" onClick={props.onCancel} disabled={props.isPending}>
          取消
        </Button>
        <Button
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
    <div data-testid="bulk-result" className={styles.bulkResult}>
      <div>
        <strong>{succeeded.length}</strong> 成功 ·{" "}
        <span className={styles.warningText}>{skipped.length} 跳过</span> ·{" "}
        <span className={styles.dangerText}>{failed.length} 失败</span>
      </div>
      {skipped.length > 0 && (
        <details>
          <summary className={styles.mutedSummary}>跳过详情 ({skipped.length})</summary>
          <ul className={styles.resultListMuted}>
            {skipped.map((it) => (
              <li key={it.batch_id}>
                <code>{it.batch_id.slice(0, 8)}</code> — {it.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {failed.length > 0 && (
        <details open>
          <summary className={styles.dangerSummary}>失败详情 ({failed.length})</summary>
          <ul className={styles.resultListDanger}>
            {failed.map((it) => (
              <li key={it.batch_id}>
                <CopyableError message={`${it.batch_id} — ${it.reason}`} />
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className={styles.formActions}>
        <Button size="sm" variant="ghost" onClick={props.onClose}>
          关闭
        </Button>
      </div>
    </div>
  );
}

function EmptyState() {
  return (
    <div className={styles.emptyState}>
      <Icon name="sparkles" size={28} />
      <div className={styles.emptyTitle}>暂无 AI 预标已就绪的批次</div>
      <div className={styles.emptyHint}>在上方跑一次预标，结果会出现在这里。</div>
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
