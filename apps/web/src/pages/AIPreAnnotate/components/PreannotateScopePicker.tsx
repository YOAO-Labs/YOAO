import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";

import { tasksApi } from "@/api/tasks";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { SelectionCheckbox } from "@/components/ui/SelectionBar";
import { useToastStore } from "@/components/ui/Toast";
import {
  createPreannotationIdempotencyKey,
  type TriggerPreannotationPayload,
} from "@/hooks/usePreannotation";
import { BatchTaskPickerModal, type TaskPickerTarget } from "./BatchTaskPickerModal";

export const MAX_EXPLICIT_TASKS_PER_REQUEST = 200;

export type BatchScopeSelection =
  | { readonly kind: "whole" }
  | { readonly kind: "tasks"; readonly taskIds: ReadonlySet<string> };

export interface PreannotateScopeState {
  readonly batches: Readonly<Record<string, BatchScopeSelection>>;
  readonly unbatchedTaskIds: ReadonlySet<string>;
}

export const EMPTY_PREANNOTATE_SCOPE: PreannotateScopeState = {
  batches: {},
  unbatchedTaskIds: new Set(),
};

export interface EligibleBatchItem {
  id: string;
  display_id: string;
  name: string;
  status: string;
  annotator_id?: string | null;
  reviewer_id?: string | null;
  total_tasks?: number | null;
}

export interface ScopedDispatchSlice {
  label: string;
  batchId: string | null;
  explicitTaskCount: number | null;
  payload: TriggerPreannotationPayload;
  idempotencyKey: string;
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    out.push(items.slice(i, i + chunkSize));
  }
  return out;
}

export function hasAnyScopeSelection(scope: PreannotateScopeState): boolean {
  if (scope.unbatchedTaskIds.size > 0) return true;
  for (const sel of Object.values(scope.batches)) {
    if (sel.kind === "whole") return true;
    if (sel.taskIds.size > 0) return true;
  }
  return false;
}

export function summarizeScopeSelection(
  scope: PreannotateScopeState,
  batches: readonly EligibleBatchItem[],
  pendingCountByBatchId?: Readonly<Record<string, number>>,
): {
  wholeBatchCount: number;
  partialBatchCount: number;
  explicitTaskCount: number;
  estimatedTotalTasks: number;
  requestSliceCount: number;
} {
  const batchById = new Map(batches.map((b) => [b.id, b]));
  let wholeBatchCount = 0;
  let partialBatchCount = 0;
  let explicitTaskCount = scope.unbatchedTaskIds.size;
  let estimatedTotalTasks = scope.unbatchedTaskIds.size;
  let requestSliceCount =
    scope.unbatchedTaskIds.size > 0
      ? Math.ceil(scope.unbatchedTaskIds.size / MAX_EXPLICIT_TASKS_PER_REQUEST)
      : 0;

  for (const [batchId, sel] of Object.entries(scope.batches)) {
    if (sel.kind === "whole") {
      wholeBatchCount += 1;
      requestSliceCount += 1;
      const pending = pendingCountByBatchId?.[batchId];
      const fallback = batchById.get(batchId)?.total_tasks ?? 0;
      estimatedTotalTasks += pending ?? fallback;
    } else if (sel.taskIds.size > 0) {
      partialBatchCount += 1;
      explicitTaskCount += sel.taskIds.size;
      estimatedTotalTasks += sel.taskIds.size;
      requestSliceCount += Math.ceil(sel.taskIds.size / MAX_EXPLICIT_TASKS_PER_REQUEST);
    }
  }

  return {
    wholeBatchCount,
    partialBatchCount,
    explicitTaskCount,
    estimatedTotalTasks,
    requestSliceCount,
  };
}

export function buildScopedDispatchPlan(
  scope: PreannotateScopeState,
  basePayload: Omit<TriggerPreannotationPayload, "batch_id" | "task_ids">,
  batchLabelById?: Readonly<Record<string, string>>,
): ScopedDispatchSlice[] {
  const slices: ScopedDispatchSlice[] = [];

  for (const [batchId, sel] of Object.entries(scope.batches)) {
    const label = batchLabelById?.[batchId] ?? batchId.slice(0, 8);
    if (sel.kind === "whole") {
      slices.push({
        label,
        batchId,
        explicitTaskCount: null,
        payload: {
          ...basePayload,
          batch_id: batchId,
        },
        idempotencyKey: createPreannotationIdempotencyKey(),
      });
    } else if (sel.taskIds.size > 0) {
      const chunks = chunkArray(Array.from(sel.taskIds), MAX_EXPLICIT_TASKS_PER_REQUEST);
      chunks.forEach((chunk, idx) => {
        slices.push({
          label: chunks.length > 1 ? `${label} (${idx + 1}/${chunks.length})` : label,
          batchId,
          explicitTaskCount: chunk.length,
          payload: {
            ...basePayload,
            batch_id: batchId,
            task_ids: chunk,
          },
          idempotencyKey: createPreannotationIdempotencyKey(),
        });
      });
    }
  }

  if (scope.unbatchedTaskIds.size > 0) {
    const chunks = chunkArray(Array.from(scope.unbatchedTaskIds), MAX_EXPLICIT_TASKS_PER_REQUEST);
    chunks.forEach((chunk, idx) => {
      slices.push({
        label: chunks.length > 1 ? `未归批任务 (${idx + 1}/${chunks.length})` : "未归批任务",
        batchId: null,
        explicitTaskCount: chunk.length,
        payload: {
          ...basePayload,
          task_ids: chunk,
        },
        idempotencyKey: createPreannotationIdempotencyKey(),
      });
    });
  }

  return slices;
}

interface PreannotateScopePickerProps {
  projectId: string;
  batches: readonly EligibleBatchItem[];
  batchesLoading: boolean;
  sceneMode?: boolean;
  scope: PreannotateScopeState;
  onScopeChange: Dispatch<SetStateAction<PreannotateScopeState>>;
  onPendingCountsResolved?: (counts: Record<string, number>) => void;
}

export function PreannotateScopePicker({
  projectId,
  batches,
  batchesLoading,
  sceneMode = false,
  scope,
  onScopeChange,
  onPendingCountsResolved,
}: PreannotateScopePickerProps) {
  const pushToast = useToastStore((s) => s.push);
  const [pickerTarget, setPickerTarget] = useState<TaskPickerTarget | null>(null);
  const [selectingAllUnbatched, setSelectingAllUnbatched] = useState(false);
  const quickSelection = useRef<AbortController | null>(null);
  const cancelQuickSelection = () => {
    quickSelection.current?.abort();
    quickSelection.current = null;
    setSelectingAllUnbatched(false);
  };

  useEffect(() => {
    setPickerTarget(null);
    setSelectingAllUnbatched(false);
    return () => {
      quickSelection.current?.abort();
      quickSelection.current = null;
    };
  }, [projectId]);

  const unbatchedCountQ = useQuery({
    queryKey: ["preannotate-unbatched-pending-count", projectId],
    queryFn: ({ signal }) =>
      tasksApi.listByProject(
        projectId,
        { unbatched: true, status: "pending", limit: 1, include_total: true },
        { signal },
      ),
    enabled: !!projectId,
    staleTime: 20_000,
  });
  const unbatchedPendingTotal = unbatchedCountQ.data?.total ?? 0;

  const trackedBatches = batches.slice(0, 16);
  const pendingQueries = useQueries({
    queries: trackedBatches.map((b) => ({
      queryKey: ["preannotate-batch-pending-count", projectId, b.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        tasksApi.listByProject(
          projectId,
          { batch_id: b.id, status: "pending", limit: 1, include_total: true },
          { signal },
        ),
      enabled: !!projectId,
      staleTime: 20_000,
    })),
  });

  const pendingCountByBatchId = useMemo(() => {
    const map: Record<string, number> = {};
    trackedBatches.forEach((b, idx) => {
      const total = pendingQueries[idx]?.data?.total;
      if (typeof total === "number") map[b.id] = total;
    });
    return map;
  }, [trackedBatches, pendingQueries]);

  const pendingCountsKey = JSON.stringify(pendingCountByBatchId);
  useEffect(() => {
    onPendingCountsResolved?.(pendingCountByBatchId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingCountsKey, onPendingCountsResolved]);

  const allBatchesWholeSelected =
    batches.length > 0 && batches.every((b) => scope.batches[b.id]?.kind === "whole");
  const someBatchesSelected =
    batches.length > 0 && batches.some((b) => scope.batches[b.id] != null);

  const toggleAllBatches = () => {
    if (allBatchesWholeSelected) {
      onScopeChange((prev) => ({ ...prev, batches: {} }));
      return;
    }
    const nextBatches: Record<string, BatchScopeSelection> = {};
    for (const b of batches) {
      nextBatches[b.id] = { kind: "whole" };
    }
    onScopeChange((prev) => ({ ...prev, batches: nextBatches }));
  };

  const toggleBatchCheckbox = (batchId: string) => {
    onScopeChange((prev) => {
      const nextBatches = { ...prev.batches };
      if (nextBatches[batchId]) {
        delete nextBatches[batchId];
      } else {
        nextBatches[batchId] = { kind: "whole" };
      }
      return { ...prev, batches: nextBatches };
    });
  };

  const applyBatchTasks = (batchId: string, taskIds: Set<string>) => {
    onScopeChange((prev) => {
      const nextBatches = { ...prev.batches };
      if (taskIds.size === 0) {
        delete nextBatches[batchId];
      } else {
        nextBatches[batchId] = { kind: "tasks", taskIds };
      }
      return { ...prev, batches: nextBatches };
    });
  };

  const selectWholeBatch = (batchId: string) => {
    onScopeChange((prev) => ({
      ...prev,
      batches: {
        ...prev.batches,
        [batchId]: { kind: "whole" },
      },
    }));
  };

  const toggleAllUnbatchedQuick = async () => {
    if (quickSelection.current) return;
    if (scope.unbatchedTaskIds.size > 0) {
      onScopeChange((prev) => ({ ...prev, unbatchedTaskIds: new Set() }));
      return;
    }
    if (unbatchedPendingTotal === 0) return;
    const controller = new AbortController();
    quickSelection.current = controller;
    const { signal } = controller;
    setSelectingAllUnbatched(true);
    try {
      const collected = new Set<string>();
      let cursor: string | null = null;
      let truncated = false;
      for (let pageIdx = 0; pageIdx < 5; pageIdx += 1) {
        const page = await tasksApi.listByProject(
          projectId,
          {
            unbatched: true,
            status: "pending",
            limit: 200,
            cursor: cursor ?? undefined,
            include_total: false,
          },
          { signal },
        );
        if (signal.aborted) return;
        for (const item of page.items) {
          if (item.status === "pending") collected.add(item.id);
        }
        if (!page.has_more || !page.next_cursor) break;
        if (pageIdx === 4) truncated = true;
        cursor = page.next_cursor;
      }
      onScopeChange((prev) => ({ ...prev, unbatchedTaskIds: collected }));
      if (truncated) {
        pushToast({
          msg: "已快速选中前 1000 道未归批待处理任务",
          sub: "剩余任务可在本批完成后继续入队，或在弹窗中分批勾选",
          kind: "warning",
        });
      }
    } catch (err) {
      if (!signal.aborted) {
        pushToast({
          msg: "读取未归批待处理任务失败",
          sub: (err as Error)?.message,
          kind: "error",
        });
      }
    } finally {
      if (!signal.aborted) {
        quickSelection.current = null;
        setSelectingAllUnbatched(false);
      }
    }
  };

  const activePickerInitialIds = useMemo<ReadonlySet<string>>(() => {
    if (!pickerTarget) return new Set();
    if (pickerTarget.kind === "unbatched") return scope.unbatchedTaskIds;
    const sel = scope.batches[pickerTarget.batchId];
    return sel?.kind === "tasks" ? sel.taskIds : new Set();
  }, [pickerTarget, scope]);

  const activePickerWholeSelected =
    pickerTarget?.kind === "batch" && scope.batches[pickerTarget.batchId]?.kind === "whole";

  return (
    <section
      aria-label="预标目标范围"
      className="flex flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-(--sc-pad-panel) py-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">1. 选择预标范围</h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            （可预标批次 {batches.length}
            {unbatchedPendingTotal > 0 ? ` · 未归批待处理 ${unbatchedPendingTotal} 题` : ""}）
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {batches.length > 0 && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-foreground">
              <SelectionCheckbox
                checked={allBatchesWholeSelected}
                indeterminate={someBatchesSelected && !allBatchesWholeSelected}
                onChange={toggleAllBatches}
                aria-label="全选可预标批次"
              />
              <span>全选整批</span>
            </label>
          )}
          {(hasAnyScopeSelection(scope) || selectingAllUnbatched) && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                cancelQuickSelection();
                onScopeChange(EMPTY_PREANNOTATE_SCOPE);
              }}
            >
              清空范围
            </Button>
          )}
        </div>
      </div>

      {batchesLoading ? (
        <div
          className="border-t border-border px-(--sc-pad-panel) py-3 text-sm text-muted-foreground"
          role="status"
        >
          正在加载可预标批次…
        </div>
      ) : batches.length === 0 && unbatchedPendingTotal === 0 ? (
        <div className="border-t border-border px-(--sc-pad-panel) py-3 text-sm text-muted-foreground">
          当前项目暂无可预标的活跃批次、未分派草稿批次或未归批待处理任务。请先在数据管理或批次管理中导入数据并保持「待处理」状态。
        </div>
      ) : (
        <ul className="divide-y divide-border border-t border-border">
          {batches.map((b) => {
            const sel = scope.batches[b.id];
            const isChecked = sel != null;
            const isPartial = sel?.kind === "tasks";
            const pendingCount = pendingCountByBatchId[b.id];
            const totalCount = b.total_tasks ?? 0;
            const zeroPending = typeof pendingCount === "number" && pendingCount === 0;

            return (
              <li
                key={b.id}
                data-selected={isChecked || undefined}
                onClick={() => toggleBatchCheckbox(b.id)}
                className={
                  isChecked
                    ? "flex cursor-pointer flex-wrap items-center justify-between gap-3 bg-accent/45 px-(--sc-pad-panel) py-(--sc-pad-box-y)"
                    : "flex cursor-pointer flex-wrap items-center justify-between gap-3 px-(--sc-pad-panel) py-(--sc-pad-box-y) hover:bg-muted/40"
                }
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span onClick={(e) => e.stopPropagation()}>
                    <SelectionCheckbox
                      aria-label={`选择 ${b.name}`}
                      checked={isChecked}
                      indeterminate={isPartial}
                      onChange={() => toggleBatchCheckbox(b.id)}
                    />
                  </span>
                  <span className="truncate text-sm font-medium text-foreground">{b.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">({b.display_id})</span>
                  {b.status === "draft" && (
                    <Badge variant="default" dot>
                      草稿·未分派
                    </Badge>
                  )}
                  {isPartial ? (
                    <Badge variant="ai">已挑 {sel.taskIds.size} 题</Badge>
                  ) : sel?.kind === "whole" ? (
                    <Badge variant="accent">整批全跑</Badge>
                  ) : null}
                  {zeroPending && <span className="text-xs text-status-caution">无待处理题</span>}
                </div>

                <div
                  className="flex shrink-0 items-center gap-3"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {typeof pendingCount === "number"
                      ? `待处理 ${pendingCount} / 共 ${totalCount} 题`
                      : `${totalCount} 任务`}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant={isPartial ? "primary" : "default"}
                    aria-label={`挑选批次 ${b.name} 下的任务`}
                    onClick={() =>
                      setPickerTarget({
                        kind: "batch",
                        batchId: b.id,
                        batchName: b.name,
                        batchDisplayId: b.display_id,
                      })
                    }
                  >
                    <Icon name="list" size={12} />
                    {isPartial ? `改选任务 (${sel.taskIds.size})` : "挑选任务"}
                  </Button>
                </div>
              </li>
            );
          })}

          {unbatchedPendingTotal > 0 && (
            <li
              data-selected={scope.unbatchedTaskIds.size > 0 || undefined}
              onClick={() => void toggleAllUnbatchedQuick()}
              className={
                scope.unbatchedTaskIds.size > 0
                  ? "flex cursor-pointer flex-wrap items-center justify-between gap-3 bg-accent/45 px-(--sc-pad-panel) py-(--sc-pad-box-y)"
                  : "flex cursor-pointer flex-wrap items-center justify-between gap-3 px-(--sc-pad-panel) py-(--sc-pad-box-y) hover:bg-muted/40"
              }
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <span onClick={(e) => e.stopPropagation()}>
                  <SelectionCheckbox
                    aria-label="选择未归批待处理任务"
                    checked={scope.unbatchedTaskIds.size > 0}
                    indeterminate={
                      scope.unbatchedTaskIds.size > 0 &&
                      scope.unbatchedTaskIds.size < unbatchedPendingTotal
                    }
                    disabled={selectingAllUnbatched}
                    onChange={() => void toggleAllUnbatchedQuick()}
                  />
                </span>
                <span className="text-sm font-medium text-foreground">未归批待处理任务</span>
                <Badge variant="outline">未建批直跑</Badge>
                {scope.unbatchedTaskIds.size > 0 && (
                  <Badge variant="ai">已选 {scope.unbatchedTaskIds.size} 题</Badge>
                )}
              </div>

              <div
                className="flex shrink-0 items-center gap-3"
                onClick={(e) => e.stopPropagation()}
              >
                <span className="text-xs text-muted-foreground tabular-nums">
                  可预标 {unbatchedPendingTotal} 题
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant={scope.unbatchedTaskIds.size > 0 ? "primary" : "default"}
                  aria-label="挑选未归批待处理任务"
                  onClick={() => {
                    cancelQuickSelection();
                    setPickerTarget({ kind: "unbatched" });
                  }}
                >
                  <Icon name="list" size={12} />
                  {scope.unbatchedTaskIds.size > 0
                    ? `改选任务 (${scope.unbatchedTaskIds.size})`
                    : "挑选任务"}
                </Button>
              </div>
            </li>
          )}
        </ul>
      )}

      <BatchTaskPickerModal
        open={pickerTarget != null}
        onClose={() => setPickerTarget(null)}
        projectId={projectId}
        target={pickerTarget}
        sceneMode={sceneMode}
        initialSelectedIds={activePickerInitialIds}
        isWholeBatchSelected={activePickerWholeSelected}
        onApplyTasks={(taskIds) => {
          if (!pickerTarget) return;
          if (pickerTarget.kind === "unbatched") {
            onScopeChange((prev) => ({ ...prev, unbatchedTaskIds: taskIds }));
          } else {
            applyBatchTasks(pickerTarget.batchId, taskIds);
          }
        }}
        onSelectWholeBatch={
          pickerTarget?.kind === "batch" ? () => selectWholeBatch(pickerTarget.batchId) : undefined
        }
      />
    </section>
  );
}
